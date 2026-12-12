// 职责：换模型时给下一条阶段消息附交接摘要：当前阶段、已通过门禁的证据指针、剩余阶段。
// 边界：纯文本生成；不修改流程状态，也不重新投递已通过的门禁。
// 核心不变量：换模型前后状态与证据不变（I14）；摘要只列已经 VERIFIED 的记录与现存证据指针。

import { type PhaseDefinition, type ProcessState, switchModel } from "./phase.ts";

/** 摘要上限，避免把整个运行日志塞进下一条阶段消息。 */
const MAX_HANDOFF_CHARS = 4_000;

const cut = (text: string): string =>
  text.length <= MAX_HANDOFF_CHARS ? text : `${text.slice(0, MAX_HANDOFF_CHARS - 1)}…`;

const evidenceLine = (state: ProcessState): string => {
  // Evidence recorded for the current phase may come from a failed attempt, so it is labeled
  // rather than presented as something the next model can rely on.
  const currentPhase = state.phaseIds[state.current] ?? "";
  const refs = state.evidence.map((record) =>
    record.phase === currentPhase
      ? `${record.phase}: ${record.ref.kind} ${record.ref.ref} (this attempt, not yet verified)`
      : `${record.phase}: ${record.ref.kind} ${record.ref.ref}`,
  );
  const unique = [...new Set(refs)];
  return unique.length === 0
    ? "  (none yet)"
    : unique
        .slice(-12)
        .map((ref) => `  - ${ref}`)
        .join("\n");
};

/** 已通过的门禁列表；只有当前阶段最近一次尝试的 VERIFIED 记录与已通过阶段算数。 */
const passedLine = (state: ProcessState): string => {
  const currentPhase = state.phaseIds[state.current] ?? "";
  const gateCount = state.gateCounts[state.current] ?? 0;
  const currentRecords = state.records.filter((record) => record.phase === currentPhase);
  const latestCurrent = currentRecords.slice(-gateCount);
  const passed = [
    ...state.records.filter(
      (record) => record.verdict === "VERIFIED" && record.phase !== currentPhase,
    ),
    ...latestCurrent.filter((record) => record.verdict === "VERIFIED"),
  ];
  return passed.length === 0
    ? "  (none yet)"
    : passed
        .slice(-12)
        .map(
          (record) =>
            `  - ${record.phase} gate ${record.gate}${record.kind === "gate" ? "" : ` (${record.kind})`}`,
        )
        .join("\n");
};

/**
 * 摘要给下一个模型：它在当前阶段继续，不能重做已通过的门禁。
 * `currentBrief` 是当前阶段的已渲染指令，必须原样带上。
 */
export const handoffSummary = (state: ProcessState, currentBrief: string): string => {
  const phase = state.phaseIds[state.current] ?? "(none)";
  const remaining = state.phaseIds.slice(state.current + 1);
  const lines = [
    `Process handoff: ${state.playbook}.`,
    `Current phase: ${phase} (${state.current + 1}/${state.phaseIds.length}); escalation rung: ${state.rung}; corrections used: ${state.corrections}.`,
    `The model changed. Do not redo a gate already passed; continue this phase only.`,
    "",
    "Passed gates:",
    passedLine(state),
    "",
    "Evidence on record:",
    evidenceLine(state),
    "",
    `Remaining phases: ${remaining.length === 0 ? "(none)" : remaining.join(", ")}.`,
    "",
    "Current phase instructions:",
    currentBrief,
  ];
  return cut(lines.join("\n"));
};

/** 从阶段定义里取当前指令；越界时为空。 */
const currentBrief = (phases: ReadonlyArray<PhaseDefinition>, state: ProcessState): string =>
  phases[state.current]?.brief ?? "";

/** 换模型的唯一入口：状态原样保留，只生成下一条阶段消息要附的摘要。 */
export const switchModelWithHandoff = (
  state: ProcessState,
  phases: ReadonlyArray<PhaseDefinition>,
): { readonly state: ProcessState; readonly summary: string } => ({
  state: switchModel(state),
  summary: handoffSummary(state, currentBrief(phases, state)),
});
