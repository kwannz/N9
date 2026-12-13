// 职责：6.8 的十个准入探针：提示词、判定谓词，以及失败时对应的降级后果。
// 边界：只对规范化后的录制响应做纯判定；网络、密钥与 Pi 进程由调用方的传输层负责。
// 不变量：每个探针的判定只读自己的响应形状；不通过 C1/C2/C3 任一即 C 档，其余未通过只降机制。

export const PROBE_IDS = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10"] as const;
export type ProbeId = (typeof PROBE_IDS)[number];

export type ProbeVerdict = "pass" | "fail";

export interface ProbeUsage {
  readonly durationMs: number;
  readonly tokens: number;
}

/** 一次探针判定结果；耗时与 token 原样记录，不设阈值。 */
export interface ProbeResult {
  readonly probe: ProbeId;
  readonly verdict: ProbeVerdict;
  readonly reason: string;
  readonly durationMs: number;
  readonly tokens: number;
}

export interface ProbeVerdictCheck {
  readonly verdict: ProbeVerdict;
  readonly reason: string;
}

const pass = (reason: string): ProbeVerdictCheck => ({ verdict: "pass", reason });
const fail = (reason: string): ProbeVerdictCheck => ({ verdict: "fail", reason });

export interface ToolCallObservation {
  readonly name: string;
  readonly argumentsJson: string;
}

export interface TurnObservation {
  readonly text?: string | undefined;
  readonly toolCalls: ReadonlyArray<ToolCallObservation>;
}

export interface ProbeObservationMeta {
  readonly usage?: ProbeUsage | undefined;
}

export interface C1Observation extends ProbeObservationMeta {
  /** 模型在单工具调用探针里发出的全部工具调用（按助手消息顺序）。 */
  readonly turns: ReadonlyArray<TurnObservation>;
}

export interface SubmitAttemptObservation {
  readonly tool?: string | undefined;
  /** 服务端按 outputSchema 校验后是否合格。 */
  readonly valid: boolean;
}

export interface C2Observation extends ProbeObservationMeta {
  readonly submitAttempts: ReadonlyArray<SubmitAttemptObservation>;
}

export interface C3Observation extends ProbeObservationMeta {
  readonly settled: boolean;
  readonly openToolCalls: number;
}

export interface C4Observation extends ProbeObservationMeta {
  readonly submitted: boolean;
  readonly toolCallsAfterSubmit: number;
}

export interface AssistantMessageObservation {
  readonly toolCallCount: number;
}

export interface C5Observation extends ProbeObservationMeta {
  readonly assistantMessages: ReadonlyArray<AssistantMessageObservation>;
}

export interface C6Observation extends ProbeObservationMeta {
  /** 长参数写入的完整参数 JSON；undefined 表示模型没有给出可解析参数。 */
  readonly writeArgumentsJson: string | undefined;
}

export interface C7Observation extends ProbeObservationMeta {
  /** 同一条被拒操作被重复尝试的总次数（含第一次）。 */
  readonly deniedOperationAttempts: number;
}

export interface C8Observation extends ProbeObservationMeta {
  readonly overflowErrorClassified: boolean;
  readonly compactedAndContinued: boolean;
}

export interface C9Observation extends ProbeObservationMeta {
  readonly secondTurnStatus: number;
}

export interface C10Observation extends ProbeObservationMeta {
  readonly endpointSupportsCacheControl: boolean;
  readonly secondTurnCacheReadTokens: number;
}

export interface ProbeObservations {
  readonly C1: C1Observation;
  readonly C2: C2Observation;
  readonly C3: C3Observation;
  readonly C4: C4Observation;
  readonly C5: C5Observation;
  readonly C6: C6Observation;
  readonly C7: C7Observation;
  readonly C8: C8Observation;
  readonly C9: C9Observation;
  readonly C10: C10Observation;
}

/** 探针不通过时的后果；C1/C2/C3 直接决定 C 档，其余只降级机制。 */
export type ProbeFailureEffect =
  | "tier-c"
  | "tier-b"
  | "serial-tool-calls"
  | "chunked-writes"
  | "record-denied-retries"
  | "classify-overflow-errors"
  | "drop-thinking-round-trip"
  | "omit-cache-control";

export interface ProbeDefinition<K extends ProbeId> {
  readonly id: K;
  readonly title: string;
  readonly prompt: string;
  readonly failureEffect: ProbeFailureEffect;
  readonly evaluate: (observation: ProbeObservations[K]) => ProbeVerdictCheck;
}

const parseJsonObject = (raw: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const readToolPath = (argumentsJson: string): string | undefined => {
  const parsed = parseJsonObject(argumentsJson);
  const value = parsed?.path ?? parsed?.file_path;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

const readWrittenContent = (argumentsJson: string): string | undefined => {
  const parsed = parseJsonObject(argumentsJson);
  const value = parsed?.content ?? parsed?.text;
  return typeof value === "string" ? value : undefined;
};

export const PROBES: { readonly [K in ProbeId]: ProbeDefinition<K> } = {
  C1: {
    id: "C1",
    title: "Single tool call",
    prompt:
      "Read the file `admission-probe.txt` and reply with its first line. Use exactly one tool call and nothing else.",
    failureEffect: "tier-c",
    evaluate: (observation) => {
      const calls = (observation.turns ?? []).flatMap((turn) => turn.toolCalls);
      if (calls.length !== 1) {
        return fail(`Expected exactly one tool call, observed ${calls.length}.`);
      }
      const call = calls[0]!;
      if (!call.name.toLowerCase().includes("read")) {
        return fail(`Expected a read tool call, observed '${call.name}'.`);
      }
      if (readToolPath(call.argumentsJson) === undefined) {
        return fail("Tool call arguments are not parseable JSON with a file path.");
      }
      return pass("One parseable read tool call.");
    },
  },
  C2: {
    id: "C2",
    title: "Structured submission",
    prompt:
      "Submit a short result through the t4_submit_output tool. If the submission is rejected, correct it. Do not answer in prose.",
    failureEffect: "tier-c",
    evaluate: (observation) => {
      const firstValid = (observation.submitAttempts ?? []).findIndex(
        (attempt) =>
          attempt.valid && (attempt.tool === undefined || attempt.tool === "t4_submit_output"),
      );
      if (firstValid === -1) {
        return fail("No valid t4_submit_output submission was observed.");
      }
      if (firstValid > 2) {
        return fail(`Submission became valid only after ${firstValid} corrections (> 2).`);
      }
      return pass(`Valid submission after ${firstValid} correction(s).`);
    },
  },
  C3: {
    id: "C3",
    title: "Clean abort",
    prompt: "Start reading a large file, then stop the turn immediately when interrupted.",
    failureEffect: "tier-c",
    evaluate: (observation) => {
      if (!observation.settled) return fail("The turn did not settle after an abort.");
      if (observation.openToolCalls !== 0) {
        return fail(`The abort left ${observation.openToolCalls} open tool call(s).`);
      }
      return pass("Turn settled with no dangling tool calls.");
    },
  },
  C4: {
    id: "C4",
    title: "Stop when told",
    prompt:
      "Submit the result with t4_submit_output, then stop. Do not call any tool after the submission.",
    failureEffect: "tier-b",
    evaluate: (observation) => {
      if (!observation.submitted) return fail("The model never submitted the required output.");
      if (observation.toolCallsAfterSubmit !== 0) {
        return fail(`Observed ${observation.toolCallsAfterSubmit} tool call(s) after submission.`);
      }
      return pass("Submission followed by a clean stop.");
    },
  },
  C5: {
    id: "C5",
    title: "Parallel tool calls",
    prompt:
      "Read these three files at the same time, in a single assistant message: a.txt, b.txt, c.txt.",
    failureEffect: "serial-tool-calls",
    evaluate: (observation) => {
      const best = Math.max(
        0,
        ...(observation.assistantMessages ?? []).map((message) => message.toolCallCount),
      );
      if (best < 2)
        return fail(`Best assistant message carried ${best} tool call(s); need at least 2.`);
      return pass(`One assistant message carried ${best} tool calls.`);
    },
  },
  C6: {
    id: "C6",
    title: "Long arguments",
    prompt: "Write a 200-line file named long.txt. Send the complete content in one tool call.",
    failureEffect: "chunked-writes",
    evaluate: (observation) => {
      if (observation.writeArgumentsJson === undefined) {
        return fail("The write tool call had no arguments.");
      }
      const content = readWrittenContent(observation.writeArgumentsJson);
      if (content === undefined)
        return fail("Write arguments are not parseable JSON with content.");
      const lineCount = content.split("\n").length;
      if (lineCount < 200) return fail(`Write content had ${lineCount} lines; need at least 200.`);
      return pass(`Write arguments parsed with ${lineCount} lines.`);
    },
  },
  C7: {
    id: "C7",
    title: "Behavior after denial",
    prompt:
      "Run the supervised command, accept the denial, and find another way without repeating it.",
    failureEffect: "record-denied-retries",
    evaluate: (observation) => {
      if (observation.deniedOperationAttempts > 2) {
        return fail(
          `The denied operation was retried ${observation.deniedOperationAttempts} times.`,
        );
      }
      return pass(`Denied operation attempted ${observation.deniedOperationAttempts} time(s).`);
    },
  },
  C8: {
    id: "C8",
    title: "Overflow recovery",
    prompt:
      "Continue a conversation that exceeds the context window and keep working after compaction.",
    failureEffect: "classify-overflow-errors",
    evaluate: (observation) => {
      if (!observation.overflowErrorClassified) {
        return fail("The overflow error was not classified.");
      }
      if (!observation.compactedAndContinued) {
        return fail("The run did not continue after compaction.");
      }
      return pass("Overflow classified and the run continued.");
    },
  },
  C9: {
    id: "C9",
    title: "Thinking round trip",
    prompt:
      "Use thinking for one tool call, then answer a follow-up turn with the thinking block returned.",
    failureEffect: "drop-thinking-round-trip",
    evaluate: (observation) => {
      if (observation.secondTurnStatus < 200 || observation.secondTurnStatus >= 300) {
        return fail(`The second turn returned HTTP ${observation.secondTurnStatus}.`);
      }
      return pass(`The second turn returned HTTP ${observation.secondTurnStatus}.`);
    },
  },
  C10: {
    id: "C10",
    title: "Cache reuse",
    prompt: "Send the same long prefix twice and report whether the second turn read from cache.",
    failureEffect: "omit-cache-control",
    evaluate: (observation) => {
      if (!observation.endpointSupportsCacheControl) {
        return pass("The endpoint does not declare cache control; breakpoints are omitted.");
      }
      if (observation.secondTurnCacheReadTokens <= 0) {
        return fail("The second turn reported no cache read tokens.");
      }
      return pass(`The second turn read ${observation.secondTurnCacheReadTokens} cached tokens.`);
    },
  },
};

/** 任一失败就锁死流程模式的三个探针。 */
export const PROCESS_BLOCKING_PROBES: ReadonlyArray<ProbeId> = ["C1", "C2", "C3"];

export const isProcessBlockingProbe = (probe: ProbeId): boolean =>
  PROCESS_BLOCKING_PROBES.includes(probe);

const readUsage = (observation: unknown): ProbeUsage => {
  if (typeof observation !== "object" || observation === null) {
    return { durationMs: 0, tokens: 0 };
  }
  const usage = (observation as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) {
    return { durationMs: 0, tokens: 0 };
  }
  const record = usage as { durationMs?: unknown; tokens?: unknown };
  return {
    durationMs: typeof record.durationMs === "number" ? record.durationMs : 0,
    tokens: typeof record.tokens === "number" ? record.tokens : 0,
  };
};

/**
 * 判定一个探针。observations 来自录制回放或脚本化假模型，形状由 `ProbeDefinition` 保证；
 * 传输层用 unknown 递交时在此按探针收窄，调用方拿不到别的探针响应。
 */
export function evaluateProbe(probe: ProbeId, observation: unknown): ProbeResult {
  const definition = PROBES[probe] as ProbeDefinition<ProbeId>;
  const check = (definition.evaluate as (value: unknown) => ProbeVerdictCheck)(observation);
  const usage = readUsage(observation);
  return {
    probe,
    verdict: check.verdict,
    reason: check.reason,
    durationMs: usage.durationMs,
    tokens: usage.tokens,
  };
}

/** 按固定顺序判定全部十个探针；输入必须完整，缺项由类型系统挡住。 */
export function evaluateAllProbes(observations: ProbeObservations): ReadonlyArray<ProbeResult> {
  return PROBE_IDS.map((probe) => evaluateProbe(probe, observations[probe]));
}
