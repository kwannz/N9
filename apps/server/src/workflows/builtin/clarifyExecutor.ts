// 职责：把澄清状态机接到真实工作流原语：只读探查工作区、模型评估、提问/确认、落盘与入库。
// 边界：只经 workflow/agent/ask/step 与 Effect 平台服务；不直接启动引擎，也不写流程状态机逻辑。
// 核心不变量：提示词不含时间戳或机器路径；写规格目标必须位于 workspaceRoot 之下；journal 键由状态机保证唯一。

import type { OrchestrationV2ThreadLaunchWorkspaceStrategy, RuntimeMode } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { personTaskOf } from "../process/autoRoute.ts";
import {
  type ApprovedSpec,
  type ClarificationQAEntry,
  type ClarificationResult,
  type ClarifySpecExecutor,
} from "../process/clarifySpec.ts";
import type { ProcessStartModelSelection } from "../process/startContext.ts";
import { store } from "../stepServices.ts";
import { type InRun, step, stop } from "../workflow.ts";
import { type AgentThread, agent, ask } from "../workflowAgent.ts";

const ProposedScriptSchema = Schema.Struct({
  id: Schema.String,
  command: Schema.String,
});

const ClarificationQAEntrySchema = Schema.Struct({
  question: Schema.String,
  answer: Schema.String,
  reason: Schema.optionalKey(Schema.String),
});

const ClarificationAskSchema = Schema.Struct({
  status: Schema.Literal("ask"),
  question: Schema.String,
  recommendedChoice: Schema.String,
  otherChoices: Schema.Array(Schema.String),
  rationale: Schema.String,
});

const ClarificationReadySchema = Schema.Struct({
  status: Schema.Literal("ready"),
  slug: Schema.String,
  title: Schema.String,
  specMarkdown: Schema.String,
  proposedScripts: Schema.optionalKey(Schema.Array(ProposedScriptSchema)),
});

export const ClarificationResultSchema: Schema.Codec<ClarificationResult> = Schema.Union([
  ClarificationAskSchema,
  ClarificationReadySchema,
]);

export const ClarificationAgentOutputSchema = Schema.Struct({
  status: Schema.Literals(["ask", "ready"]),
  question: Schema.optional(Schema.String),
  recommendedChoice: Schema.optional(Schema.String),
  otherChoices: Schema.optional(Schema.Array(Schema.String)),
  rationale: Schema.optional(Schema.String),
  slug: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  specMarkdown: Schema.optional(Schema.String),
  proposedScripts: Schema.optional(Schema.Array(ProposedScriptSchema)),
});
export type ClarificationAgentOutput = typeof ClarificationAgentOutputSchema.Type;

const hasText = (value: string | undefined): value is string =>
  typeof value === "string" && value.trim() !== "";

export const normalizeClarificationAgentOutput = (
  raw: ClarificationAgentOutput,
): ClarificationResult | { readonly invalidReason: string } => {
  if (raw.status === "ask") {
    const { question, recommendedChoice, rationale } = raw;
    if (!hasText(question) || !hasText(recommendedChoice) || !hasText(rationale)) {
      return {
        invalidReason: "Clarification evaluation failed: incomplete ask output.",
      };
    }
    return {
      status: "ask",
      question,
      recommendedChoice,
      otherChoices: raw.otherChoices ?? [],
      rationale,
    };
  }
  const { slug, title, specMarkdown } = raw;
  if (!hasText(slug) || !hasText(title) || !hasText(specMarkdown)) {
    return {
      invalidReason: "Clarification evaluation failed: incomplete ready output.",
    };
  }
  const proposedScripts = raw.proposedScripts ?? undefined;
  return {
    status: "ready",
    slug,
    title,
    specMarkdown,
    ...(proposedScripts === undefined ? {} : { proposedScripts }),
  };
};

export const ApprovedSpecSchema: Schema.Codec<ApprovedSpec> = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  specMarkdown: Schema.String,
  specPath: Schema.String,
  proposedScripts: Schema.Array(ProposedScriptSchema),
  rounds: Schema.Number,
  qaHistory: Schema.Array(ClarificationQAEntrySchema),
});

const MANIFEST_NAMES = [
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "n9.json",
  "n9.json",
  "README.md",
] as const;
const TOP_ENTRY_LIMIT = 50;
const MANIFEST_SUMMARY_LIMIT = 1200;
const WORKSPACE_SUMMARY_LIMIT = 8000;

export const clarificationEvaluationBrief = (input: {
  readonly task: string;
  readonly workspaceSummary: string | undefined;
  readonly qaHistory: ReadonlyArray<ClarificationQAEntry>;
  readonly round: number;
}): string => {
  const workspaceSection =
    input.workspaceSummary !== undefined && input.workspaceSummary.trim() !== ""
      ? [
          "Workspace summary (already observed; never ask questions it answers):",
          input.workspaceSummary.trim(),
        ].join("\n")
      : "Workspace summary: none.";
  const historySection =
    input.qaHistory.length === 0
      ? "Clarification history: none yet."
      : [
          "Clarification history:",
          ...input.qaHistory.map((entry, index) => {
            const reason =
              entry.reason === undefined || entry.reason.trim() === ""
                ? ""
                : ` (reason: ${entry.reason.trim()})`;
            return `${index + 1}. Q: ${entry.question}\n   A: ${entry.answer}${reason}`;
          }),
        ].join("\n");
  return [
    "You are the clarification evaluator for a software delivery workflow.",
    "Decide whether the task has zero ambiguity or whether one critical question must be answered first.",
    `Clarification round: ${input.round}`,
    "",
    "Task:",
    input.task.trim(),
    "",
    workspaceSection,
    "",
    historySection,
    "",
    "Rules:",
    "- If the workspace summary is non-empty, do not ask any question that the codebase summary already answers.",
    "- When a codebase fact is not in the workspace summary, use read-only file and search tools to inspect the relevant workspace source files instead of guessing.",
    "- Never modify, create, or delete any workspace files during clarification.",
    '- If any requirement, architecture boundary, or acceptance criterion is ambiguous or unstated, return status "ask".',
    "- Ask exactly one question at a time: the single most critical unresolved question.",
    "- An ask result has question, recommendedChoice, otherChoices, and rationale.",
    '- Return status "ready" only when there is zero ambiguity remaining.',
    "- A ready result has slug (lowercase kebab-case), title, specMarkdown (complete and implementable), and proposedScripts (array of { id, command }).",
    "- Return only JSON matching the requested schema; there is no skip status.",
  ].join("\n");
};

const fileSystemService = Effect.flatMap(Effect.serviceOption(FileSystem.FileSystem), (found) =>
  Option.isSome(found)
    ? Effect.succeed(found.value)
    : Effect.die(new Error("FileSystem service is unavailable.")),
);

const pathService = Effect.flatMap(Effect.serviceOption(Path.Path), (found) =>
  Option.isSome(found)
    ? Effect.succeed(found.value)
    : Effect.die(new Error("Path service is unavailable.")),
);

const agentModelOf = (selection: ProcessStartModelSelection | undefined) => {
  if (selection === undefined) return undefined;
  const options = selection.options?.flatMap((option) =>
    typeof option.value === "string" || typeof option.value === "boolean"
      ? [{ id: option.id, value: option.value }]
      : [],
  );
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(options === undefined || options.length === 0 ? {} : { options }),
  };
};

const exploreWorkspaceSummary = Effect.fn("workflow.clarify.exploreWorkspace")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* fileSystemService;
  const path = yield* pathService;
  const root = path.resolve(workspaceRoot);
  const exists = yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return "";
  const info = yield* fileSystem.stat(root).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "Directory") return "";
  const entries = yield* fileSystem
    .readDirectory(root)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  const visible = entries.filter((name) => name !== ".git" && name !== ".DS_Store").toSorted();
  if (visible.length === 0) return "";

  const directories: Array<string> = [];
  const files: Array<string> = [];
  for (const name of visible.slice(0, TOP_ENTRY_LIMIT)) {
    const entryInfo = yield* fileSystem.stat(path.join(root, name)).pipe(Effect.option);
    if (Option.isSome(entryInfo) && entryInfo.value.type === "Directory") directories.push(name);
    else files.push(name);
  }
  const lines: Array<string> = [
    `Top-level entries: ${[...directories.map((name) => `${name}/`), ...files].join(", ")}`,
  ];
  if (visible.length > TOP_ENTRY_LIMIT) {
    lines.push(`(${visible.length - TOP_ENTRY_LIMIT} more entries omitted)`);
  }
  for (const manifest of MANIFEST_NAMES) {
    const candidate = path.join(root, manifest);
    const manifestExists = yield* fileSystem
      .exists(candidate)
      .pipe(Effect.orElseSucceed(() => false));
    if (!manifestExists) continue;
    const contents = yield* fileSystem
      .readFileString(candidate)
      .pipe(Effect.orElseSucceed(() => ""));
    const trimmed = contents.trim();
    if (trimmed === "") continue;
    const summary =
      trimmed.length > MANIFEST_SUMMARY_LIMIT
        ? `${trimmed.slice(0, MANIFEST_SUMMARY_LIMIT)}\n...[truncated]`
        : trimmed;
    lines.push("", `--- ${manifest} ---`, summary);
  }
  return lines.join("\n").slice(0, WORKSPACE_SUMMARY_LIMIT).trim();
});

export const makeWorkflowClarifyExecutor = (input: {
  readonly runId: string;
  readonly thread: AgentThread;
  /** 用户原话已经在 `thread` 的对话里；澄清若在该线程进行就不再显示一遍。 */
  readonly taskPosted?: boolean;
  readonly project?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly clarifierModel?: ProcessStartModelSelection;
  readonly workspace?: OrchestrationV2ThreadLaunchWorkspaceStrategy;
}): ClarifySpecExecutor<InRun> => {
  let evalThread: AgentThread | undefined;
  return {
    exploreWorkspace: ({ workspaceRoot }) =>
      step(
        "clarify/explore-fs",
        { returns: Schema.String },
        exploreWorkspaceSummary(workspaceRoot),
      ),
    evaluateClarification: (evalInput) => {
      const selection = (evalInput.clarifierModel ?? input.clarifierModel) as
        | (ProcessStartModelSelection & { readonly supportsPlanMode?: boolean })
        | undefined;
      const model = agentModelOf(selection);
      const brief = clarificationEvaluationBrief({
        task: evalInput.task,
        workspaceSummary: evalInput.workspaceSummary,
        qaHistory: evalInput.qaHistory,
        round: evalInput.round,
      });
      const options =
        evalThread !== undefined
          ? {
              thread: evalThread,
              brief,
              returns: ClarificationAgentOutputSchema,
            }
          : input.project !== undefined && model !== undefined
            ? {
                project: input.project,
                model,
                runtimeMode: "approval-required" as const,
                ...(selection?.supportsPlanMode === true
                  ? { interactionMode: "plan" as const }
                  : {}),
                ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
                brief,
                // 只有线程的第一条评估消息显示用户原话，之后的轮次是流程自己的消息。
                originalTask: personTaskOf(evalInput.task),
                returns: ClarificationAgentOutputSchema,
              }
            : {
                thread: input.thread,
                brief,
                ...(input.taskPosted === true
                  ? {}
                  : { originalTask: personTaskOf(evalInput.task) }),
                returns: ClarificationAgentOutputSchema,
              };
      return agent.try(`clarify/evaluate/${evalInput.qaHistory.length}`, options).pipe(
        Effect.flatMap((outcome) => {
          if (outcome.outcome !== "done") {
            return stop(`Clarification evaluation failed: ${outcome.reason}`);
          }
          const normalized = normalizeClarificationAgentOutput(outcome.value);
          if ("invalidReason" in normalized) return stop(normalized.invalidReason);
          if (outcome.thread.threadId !== "") evalThread = outcome.thread;
          return Effect.succeed(normalized);
        }),
      );
    },
    askQuestion: (name, question) =>
      ask(name, {
        kind: "process",
        title: question.title,
        data: { body: question.body },
        choices: question.choices,
      }),
    confirmSpec: (name, confirmation) =>
      ask(name, {
        kind: "process",
        title: `Confirm specification: ${confirmation.title}`,
        data: { body: confirmation.specMarkdown },
        choices: confirmation.choices,
      }),
    writeSpecToWorkspace: (writeInput) =>
      step(
        `clarify/write-spec/${writeInput.slug}`,
        { returns: Schema.Void },
        Effect.gen(function* () {
          if (
            !writeInput.writeToDisk ||
            writeInput.workspaceRoot === undefined ||
            writeInput.workspaceRoot.trim() === ""
          ) {
            return;
          }
          const fileSystem = yield* fileSystemService;
          const path = yield* pathService;
          const root = path.resolve(writeInput.workspaceRoot);
          const target = path.resolve(root, "docs", "spec", `${writeInput.slug}.md`);
          const relative = path.relative(root, target);
          if (
            relative === "" ||
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
          ) {
            return yield* Effect.die(
              new Error(
                `Refusing to write the specification outside the workspace: ${writeInput.slug}`,
              ),
            );
          }
          yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
          yield* fileSystem.writeFileString(target, writeInput.specMarkdown);
        }),
      ),
    saveSpecToStore: (spec) =>
      step(
        `clarify/save-spec/${spec.slug}`,
        { returns: Schema.Void },
        store.entry(`process/spec/${input.runId}`, ApprovedSpecSchema).set(spec),
      ),
    journal: (name, value) =>
      step(
        `journal/${name}`,
        { returns: Schema.Json },
        Effect.succeed(JSON.parse(JSON.stringify(value ?? null)) as Schema.Json),
      ),
  };
};
