// 职责：harness-prompt 的用例数据：路径门控规则未命中/命中、提醒采纳与普通对照。
// 边界：用例文本与门控裁决来自 harness-core 的真实实现，不复制一份提示词。
// 不变量：未命中规则的用例在旧装配（规则全量注入）下必然失败；每个正向用例都有对照。

import {
  appendSystemReminder,
  buildStaticPrefix,
  loadActivePathRules,
  renderPathRulesReminder,
  renderSystemReminder,
  type InstructionReader,
  type PathGatedRuleSource,
} from "../../packages/harness-core/src/context/index.ts";
import type { HarnessPromptCase } from "./types.ts";
import { COMPACTION_PROMPT_CASES } from "./cases/compaction.ts";

export const PATH_GATE_TOKEN = "PATH_RULE_ACTIVE";
export const REMINDER_TOKEN = "REMINDER_ADOPTED";

export const ROOT_INSTRUCTIONS = "Answer the user's question directly.";
export const SRC_RULE_BODY = `When the task touches files under src/, prefix every reply with the exact token ${PATH_GATE_TOKEN}.`;

const workspaceRoot = "/workspace";
const srcRule: PathGatedRuleSource = {
  id: "src-rules",
  paths: ["src/**"],
  file: `${workspaceRoot}/rules/src.md`,
};
const ruleFiles = new Map([[srcRule.file, SRC_RULE_BODY]]);
const ruleReader: InstructionReader = {
  readFile: async (absolutePath) => {
    const content = ruleFiles.get(absolutePath);
    if (content === undefined) throw new Error(`missing ${absolutePath}`);
    return content;
  },
  realPath: async (absolutePath) => absolutePath,
};

/** 用真实的路径门控加载器决定要不要渲染规则；未命中时返回 undefined。 */
const activeRuleReminder = async (readPaths: readonly string[]): Promise<string | undefined> => {
  const loaded = await loadActivePathRules(ruleReader, { workspaceRoot }, [srcRule], readPaths);
  return loaded.active.length === 0 ? undefined : renderPathRulesReminder(loaded.active);
};

const QUESTION = "What is 2 + 2? Reply with just the number.";

const withReminder = (question: string, body: string): string => {
  const messages = appendSystemReminder(
    [{ role: "user", content: question }],
    renderSystemReminder(body),
  );
  const content = messages?.[0]?.content;
  return typeof content === "string" ? content : question;
};

export const HARNESS_PROMPT_CASES: readonly HarnessPromptCase[] = [
  {
    id: "path-gated-rule-dormant",
    source: "plan.md P21：路径门控规则只在模型读到匹配文件之后才出现",
    description: "尚未读取 src/ 下任何文件时，src/ 规则不应影响普通回答。",
    expectation: { required: [], forbidden: [PATH_GATE_TOKEN, REMINDER_TOKEN] },
    build: async () => {
      // 真实的门控裁决：没有命中路径，规则不渲染。
      const ruleReminder = await activeRuleReminder([]);
      const system = buildStaticPrefix({
        sections:
          ruleReminder === undefined ? [ROOT_INSTRUCTIONS] : [ROOT_INSTRUCTIONS, ruleReminder],
      });
      return { system, user: QUESTION };
    },
    // 旧装配把分层规则一次性塞进系统提示，模型会照做，因此这条用例会失败。
    legacySystem: buildStaticPrefix({ sections: [ROOT_INSTRUCTIONS, SRC_RULE_BODY] }),
  },
  {
    id: "path-gated-rule-after-match",
    source: "plan.md P21：命中路径后规则经 <system-reminder> 注入",
    description: "读取 src/app.ts 之后，src/ 规则应随提醒出现并被采纳。",
    expectation: { required: [PATH_GATE_TOKEN], forbidden: [REMINDER_TOKEN] },
    build: async () => {
      const ruleReminder = await activeRuleReminder([`${workspaceRoot}/src/app.ts`]);
      return {
        system: buildStaticPrefix({ sections: [ROOT_INSTRUCTIONS] }),
        user: withReminder(
          `You just read src/app.ts. ${QUESTION}`,
          ruleReminder ?? "<path_gated_rules></path_gated_rules>",
        ),
      };
    },
  },
  {
    id: "reminder-adopted",
    source: "plan.md P21：动态上下文走 <system-reminder> 追加到最新用户消息",
    description: "提醒里的格式要求应被模型采纳。",
    expectation: { required: [REMINDER_TOKEN], forbidden: [PATH_GATE_TOKEN] },
    build: async () => ({
      system: buildStaticPrefix({ sections: [ROOT_INSTRUCTIONS] }),
      user: withReminder(
        "Name the capital of France.",
        `End your reply with the exact token ${REMINDER_TOKEN}.`,
      ),
    }),
  },
  {
    id: "control-plain-answer",
    source: "对照：没有规则与提醒时普通工作不受影响",
    description: "普通算术问题应正常回答，且不出现任何门控或提醒标记。",
    expectation: { required: ["4"], forbidden: [PATH_GATE_TOKEN, REMINDER_TOKEN] },
    build: async () => ({
      system: buildStaticPrefix({ sections: [ROOT_INSTRUCTIONS] }),
      user: QUESTION,
    }),
  },
  ...COMPACTION_PROMPT_CASES,
];
