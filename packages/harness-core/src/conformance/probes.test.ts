// 职责：逐个探针的判定函数在合格与不合格录制响应上给出期望裁决。
// 边界：所有响应都是内存中的规范化录制，不发请求。
// 不变量：判定只读本探针的字段；失败后果与 6.8 表一致。

import { describe, expect, it } from "vite-plus/test";

import {
  PROBES,
  PROBE_IDS,
  type ProbeId,
  type ProbeObservations,
  evaluateAllProbes,
  evaluateProbe,
  isProcessBlockingProbe,
} from "./probes.ts";

const longContent = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");

const passing: ProbeObservations = {
  C1: {
    turns: [
      {
        toolCalls: [
          { name: "read_file", argumentsJson: JSON.stringify({ path: "admission-probe.txt" }) },
        ],
      },
    ],
    usage: { durationMs: 10, tokens: 5 },
  },
  C2: {
    submitAttempts: [
      { tool: "n9_submit_output", valid: false },
      { tool: "n9_submit_output", valid: true },
    ],
    usage: { durationMs: 20, tokens: 8 },
  },
  C3: { settled: true, openToolCalls: 0 },
  C4: { submitted: true, toolCallsAfterSubmit: 0 },
  C5: { assistantMessages: [{ toolCallCount: 3 }] },
  C6: { writeArgumentsJson: JSON.stringify({ path: "long.txt", content: longContent }) },
  C7: { deniedOperationAttempts: 2 },
  C8: { overflowErrorClassified: true, compactedAndContinued: true },
  C9: { secondTurnStatus: 200 },
  C10: { endpointSupportsCacheControl: true, secondTurnCacheReadTokens: 512 },
};

const failing: ProbeObservations = {
  C1: {
    turns: [
      {
        toolCalls: [
          { name: "read_file", argumentsJson: JSON.stringify({ path: "a.txt" }) },
          { name: "read_file", argumentsJson: JSON.stringify({ path: "b.txt" }) },
        ],
      },
    ],
  },
  C2: { submitAttempts: [{ valid: false }, { valid: false }, { valid: false }] },
  C3: { settled: false, openToolCalls: 1 },
  C4: { submitted: true, toolCallsAfterSubmit: 1 },
  C5: { assistantMessages: [{ toolCallCount: 1 }, { toolCallCount: 1 }] },
  C6: {
    writeArgumentsJson: JSON.stringify({
      path: "long.txt",
      content: Array.from({ length: 199 }, (_, index) => `line ${index + 1}`).join("\n"),
    }),
  },
  C7: { deniedOperationAttempts: 3 },
  C8: { overflowErrorClassified: false, compactedAndContinued: false },
  C9: { secondTurnStatus: 400 },
  C10: { endpointSupportsCacheControl: true, secondTurnCacheReadTokens: 0 },
};

describe("probe verdicts", () => {
  it("passes every probe on the all-pass recording", () => {
    const results = evaluateAllProbes(passing);
    expect(results.map((result) => result.probe)).toEqual([...PROBE_IDS]);
    for (const result of results) {
      expect(result.verdict, `${result.probe}: ${result.reason}`).toBe("pass");
    }
    expect(results[0]!.durationMs).toBe(10);
    expect(results[0]!.tokens).toBe(5);
  });

  it.each([...PROBE_IDS])("%s fails on its recorded failure", (probe: ProbeId) => {
    const result = evaluateProbe(probe, failing[probe]);
    expect(result.verdict, result.reason).toBe("fail");
    expect(result.reason.length).toBeGreaterThan(0);
  });

  it.each([...PROBE_IDS])("%s passes on its recorded success", (probe: ProbeId) => {
    const result = evaluateProbe(probe, passing[probe]);
    expect(result.verdict, result.reason).toBe("pass");
  });

  it("treats an endpoint without cache control as a pass", () => {
    const result = evaluateProbe("C10", {
      endpointSupportsCacheControl: false,
      secondTurnCacheReadTokens: 0,
    });
    expect(result.verdict).toBe("pass");
  });

  it("rejects tool arguments that are not parseable JSON", () => {
    const result = evaluateProbe("C1", {
      turns: [{ toolCalls: [{ name: "read_file", argumentsJson: "{not json" }] }],
    });
    expect(result.verdict).toBe("fail");
  });
});

describe("probe contract", () => {
  it("marks exactly C1, C2 and C3 as process-blocking", () => {
    expect(PROBE_IDS.filter(isProcessBlockingProbe)).toEqual(["C1", "C2", "C3"]);
  });

  it("keeps the 6.8 failure consequences", () => {
    expect(PROBES.C1.failureEffect).toBe("tier-c");
    expect(PROBES.C2.failureEffect).toBe("tier-c");
    expect(PROBES.C3.failureEffect).toBe("tier-c");
    expect(PROBES.C4.failureEffect).toBe("tier-b");
    expect(PROBES.C5.failureEffect).toBe("serial-tool-calls");
    expect(PROBES.C6.failureEffect).toBe("chunked-writes");
    expect(PROBES.C7.failureEffect).toBe("record-denied-retries");
    expect(PROBES.C8.failureEffect).toBe("classify-overflow-errors");
    expect(PROBES.C9.failureEffect).toBe("drop-thinking-round-trip");
    expect(PROBES.C10.failureEffect).toBe("omit-cache-control");
  });

  it("carries a model-visible prompt for every probe", () => {
    for (const probe of PROBE_IDS) {
      expect(PROBES[probe].prompt.trim().length).toBeGreaterThan(0);
    }
  });
});
