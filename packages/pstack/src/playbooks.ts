// 职责：把 vendor/playbooks 下的 pstack 原文解析成结构化的 playbook、intro 与编号步骤。
// 边界：纯文本解析，不读文件系统；原文由 `?raw` 在构建期内联，消费者只拿到不可变数据。
// 不变量：步骤号从 1 连续递增、标题必存在；任何偏差都抛错，绝不静默丢步骤。

import authoringASkill from "../vendor/playbooks/authoring-a-skill.md.txt?raw";
import autonomousRun from "../vendor/playbooks/autonomous-run.md.txt?raw";
import autopilotFull from "../vendor/playbooks/autopilot-full.md.txt?raw";
import autopilotStack from "../vendor/playbooks/autopilot-stack.md.txt?raw";
import babysit from "../vendor/playbooks/babysit.md.txt?raw";
import bugFix from "../vendor/playbooks/bug-fix.md.txt?raw";
import evalPlaybook from "../vendor/playbooks/eval.md.txt?raw";
import feature from "../vendor/playbooks/feature.md.txt?raw";
import hillclimb from "../vendor/playbooks/hillclimb.md.txt?raw";
import investigation from "../vendor/playbooks/investigation.md.txt?raw";
import multiPhasePlan from "../vendor/playbooks/multi-phase-plan.md.txt?raw";
import openingAPr from "../vendor/playbooks/opening-a-pr.md.txt?raw";
import pauseSafely from "../vendor/playbooks/pause-safely.md.txt?raw";
import perfIssue from "../vendor/playbooks/perf-issue.md.txt?raw";
import prototype from "../vendor/playbooks/prototype.md.txt?raw";
import refactoring from "../vendor/playbooks/refactoring.md.txt?raw";
import runtimeForensics from "../vendor/playbooks/runtime-forensics.md.txt?raw";
import sessionPickup from "../vendor/playbooks/session-pickup.md.txt?raw";
import shipping from "../vendor/playbooks/shipping.md.txt?raw";
import traceForensics from "../vendor/playbooks/trace-forensics.md.txt?raw";
import visualParity from "../vendor/playbooks/visual-parity.md.txt?raw";
import worktreeCleanup from "../vendor/playbooks/worktree-cleanup.md.txt?raw";

const TITLE_PATTERN = /^###\s+(.+?)\s*$/u;
const STEP_PATTERN = /^(\d+)\.\s+(.*)$/u;
const OWNER_PATTERN = /^\*\*(You own .+?)\*\*/u;

export interface PlaybookStep {
  readonly number: number;
  readonly text: string;
}

export interface Playbook {
  readonly id: string;
  readonly title: string;
  /** 首行的 “You own …” 契约；没有该行的 playbook（如 opening-a-pr）为 undefined。 */
  readonly owner: string | undefined;
  /** 标题与第一步骤之间的全部原文，含 owner 行。 */
  readonly intro: string;
  readonly steps: ReadonlyArray<PlaybookStep>;
  /** 归一化后的完整原文，供逐项对照与后续阶段指令引用。 */
  readonly markdown: string;
}

const parseError = (playbookId: string, reason: string): Error =>
  new Error(`Cannot parse pstack playbook '${playbookId}': ${reason}`);

export function parsePlaybook(id: string, markdown: string): Playbook {
  const text = markdown.replace(/\r\n?/gu, "\n");
  const lines = text.split("\n");
  let titleIndex = -1;
  let title = "";
  for (let index = 0; index < lines.length; index += 1) {
    const match = TITLE_PATTERN.exec(lines[index] ?? "");
    if (match?.[1] !== undefined) {
      title = match[1];
      titleIndex = index;
      break;
    }
  }
  if (titleIndex === -1) throw parseError(id, "no '### ' title line");

  const stepStarts: number[] = [];
  for (let index = titleIndex + 1; index < lines.length; index += 1) {
    if (STEP_PATTERN.test(lines[index] ?? "")) stepStarts.push(index);
  }

  const intro = lines
    .slice(titleIndex + 1, stepStarts[0] ?? lines.length)
    .join("\n")
    .trim();
  const owner = OWNER_PATTERN.exec(intro)?.[1];

  const steps = stepStarts.map((start, position): PlaybookStep => {
    const end = stepStarts[position + 1] ?? lines.length;
    const match = STEP_PATTERN.exec(lines[start] ?? "");
    if (match?.[1] === undefined) {
      throw parseError(id, `step at line ${start + 1} has no number`);
    }
    const text = [match[2] ?? "", ...lines.slice(start + 1, end)].join("\n").trim();
    return { number: Number.parseInt(match[1], 10), text };
  });
  for (const [position, step] of steps.entries()) {
    if (step.number !== position + 1) {
      throw parseError(
        id,
        `expected step ${position + 1} but found ${step.number} at the same depth`,
      );
    }
  }

  return { id, title, owner, intro, steps, markdown: text };
}

const sources: ReadonlyArray<readonly [string, string]> = [
  ["authoring-a-skill", authoringASkill],
  ["autonomous-run", autonomousRun],
  ["autopilot-full", autopilotFull],
  ["autopilot-stack", autopilotStack],
  ["babysit", babysit],
  ["bug-fix", bugFix],
  ["eval", evalPlaybook],
  ["feature", feature],
  ["hillclimb", hillclimb],
  ["investigation", investigation],
  ["multi-phase-plan", multiPhasePlan],
  ["opening-a-pr", openingAPr],
  ["pause-safely", pauseSafely],
  ["perf-issue", perfIssue],
  ["prototype", prototype],
  ["refactoring", refactoring],
  ["runtime-forensics", runtimeForensics],
  ["session-pickup", sessionPickup],
  ["shipping", shipping],
  ["trace-forensics", traceForensics],
  ["visual-parity", visualParity],
  ["worktree-cleanup", worktreeCleanup],
];

export const PLAYBOOKS: ReadonlyArray<Playbook> = sources.map(([id, markdown]) =>
  parsePlaybook(id, markdown),
);
