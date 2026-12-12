// 职责：生成回合结束验收门禁的模型可见文本与线程标题，供门禁服务、评测与模型可见面快照共用。
// 边界：只依赖契约类型与纯函数，不依赖任何 Effect 服务，便于评测与注册表以确定参数导出。
// 核心不变量：相同输入逐字节产出相同文本；输出已由调用方按 4096 字节截断，本文件不再改写字面量。

export const GATE_CONTINUATION_MESSAGE_PREFIX = "gate-continuation";

/** A thread's turn-end gate budget: the first failure plus three automatic follow-ups. */
export const GATE_MAX_CONTINUATIONS = 3;
export const GATE_FAILURE_BUDGET = GATE_MAX_CONTINUATIONS + 1;
export const GATE_OUTPUT_MAX_BYTES = 4_096;

export const GATE_ITEM_TITLE = "Acceptance gate";

export function gateAttemptTitle(attempt: number): string {
  return `${GATE_ITEM_TITLE} · attempt ${attempt} of ${GATE_FAILURE_BUDGET}`;
}

export function gatePassedTitle(attempt: number): string {
  return `${GATE_ITEM_TITLE} passed · attempt ${attempt} of ${GATE_FAILURE_BUDGET}`;
}

export function gateFailedTitle(attempt: number): string {
  return `${GATE_ITEM_TITLE} failed · attempt ${attempt} of ${GATE_FAILURE_BUDGET}`;
}

export const gateSkippedTitle = `${GATE_ITEM_TITLE} skipped`;

export function gateSkipText(reason: "below-full-access" | "linked-access"): string {
  return reason === "linked-access"
    ? "Skipped: a thread from a link below Full access never runs an acceptance gate."
    : "Skipped: acceptance gates run only in Full access threads.";
}

export function gateUnavailableText(reason: "no-script" | "command-not-written"): string {
  return reason === "no-script"
    ? "The acceptance gate did not start: its project action is gone."
    : "The acceptance gate did not start: its command could not be typed into the shell.";
}

export interface GateContinuationMessageInput {
  readonly scriptName: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

/**
 * The follow-up message a person would write after a failing check. Keep it short: the model
 * already has the failing output, and every byte here is paid for on each continuation.
 */
export function gateContinuationMessage(input: GateContinuationMessageInput): string {
  const ending =
    input.exitCode === null
      ? input.timedOut
        ? "did not finish before its time limit"
        : "was stopped before it finished"
      : `exited with code ${input.exitCode}`;
  const output =
    input.output.trimEnd().length === 0 ? "(the gate printed no output)" : input.output.trimEnd();
  return [
    `The acceptance gate failed: \`${input.scriptName}\` ${ending}.`,
    "",
    "Fix the failure and run the gate again before you finish this turn. Do not report the work as complete until it passes.",
    "",
    `Output (last ${GATE_OUTPUT_MAX_BYTES} bytes):`,
    output,
  ].join("\n");
}

/** Shown as a warning row when the budget is spent; it is also part of the thread's history. */
export function gateExhaustedNotice(scriptName: string): string {
  return `The acceptance gate \`${scriptName}\` failed ${GATE_FAILURE_BUDGET} times in a row. Automatic retries stopped. Fix the failure and run the gate yourself, or send another message to try again.`;
}

/** The deterministic sample parameters used by the model-visible surface snapshot. */
export const GATE_TEXT_SNAPSHOT_SAMPLE = {
  scriptName: "test",
  exitCode: 1,
  timedOut: false,
  output: "FAIL src/example.test.ts",
} as const satisfies GateContinuationMessageInput;
