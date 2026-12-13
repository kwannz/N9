// 职责：守护 interrogate 运行摘要（席位、存活发现、丢弃计数）的契约与增量更新。
// 边界：只测 Schema 与 applyWorkflowRunsUpdate 纯函数；不测 workflow 运行时或评审代理。
// 不变量：摘要可省略；席位与计数原样往返；增量合并不会丢掉运行自带的摘要。
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  applyWorkflowRunsUpdate,
  WorkflowRun,
  type WorkflowInterrogateSummary,
  type WorkflowRunsChange,
  type WorkflowRunsSnapshot,
} from "./workflow.ts";

const decodeRun = Schema.decodeUnknownSync(WorkflowRun);
const decodeRunJson = Schema.decodeUnknownSync(Schema.toCodecJson(WorkflowRun));
const encodeRunJson = Schema.encodeSync(Schema.toCodecJson(WorkflowRun));

const run = (interrogate?: WorkflowInterrogateSummary) => ({
  runId: "run-1",
  workflow: "interrogate",
  version: 1,
  title: "Break this change",
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  ...(interrogate === undefined ? {} : { interrogate }),
  startedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
  endedAt: null,
});

const summary = (
  seats: ReadonlyArray<{ readonly vendor: string }>,
  survived: number,
  dropped: number,
): WorkflowInterrogateSummary => ({ seats, survived, dropped });

describe("WorkflowRun.interrogate", () => {
  it("stays absent for a run that is not an adversarial review", () => {
    const decoded = decodeRun(run());
    expect(decoded.interrogate).toBeUndefined();
    const wire = encodeRunJson(decoded) as Readonly<Record<string, unknown>>;
    expect(Object.hasOwn(wire, "interrogate")).toBe(false);
  });

  it("keeps the seats, surviving findings and dropped count through JSON", () => {
    const decoded = decodeRun(
      run(summary([{ vendor: "anthropic" }, { vendor: "deepseek" }], 3, 4)),
    );
    expect(decoded.interrogate).toEqual(
      summary([{ vendor: "anthropic" }, { vendor: "deepseek" }], 3, 4),
    );
    expect(decodeRunJson(encodeRunJson(decoded)).interrogate).toEqual({
      seats: [{ vendor: "anthropic" }, { vendor: "deepseek" }],
      survived: 3,
      dropped: 4,
    });
  });

  it("round-trips every count and seat list", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ vendor: fc.string() }), { maxLength: 4 }),
        fc.nat({ max: 1_000 }),
        fc.nat({ max: 1_000 }),
        (seats, survived, dropped) => {
          const decoded = decodeRun(run(summary(seats, survived, dropped)));
          expect(decodeRunJson(encodeRunJson(decoded)).interrogate).toEqual({
            seats,
            survived,
            dropped,
          });
        },
      ),
    );
  });

  it("carries a review's summary through an incremental list update", () => {
    const before = summary([{ vendor: "anthropic" }], 1, 0);
    const after = summary([{ vendor: "anthropic" }, { vendor: "deepseek" }], 2, 3);
    const untouched = { ...run(before), runId: "run-2", startedAt: "2026-01-01T00:00:02.000Z" };
    const snapshot: WorkflowRunsSnapshot = {
      workflows: [],
      runs: [decodeRun(run(before)), decodeRun(untouched)],
      questions: [],
    };
    const change: WorkflowRunsChange = {
      _tag: "changed",
      runs: [decodeRun(run(after))],
      removed: [],
      questions: [],
      closed: [],
    };

    const merged = applyWorkflowRunsUpdate(snapshot, change);
    expect(merged.runs.find((entry) => entry.runId === "run-1")?.interrogate).toEqual(after);
    expect(merged.runs.find((entry) => entry.runId === "run-2")?.interrogate).toEqual(before);
  });
});
