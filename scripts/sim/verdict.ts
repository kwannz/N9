// What one simulation lane reports, and how run-all folds the lanes into one answer.
import * as Schema from "effect/Schema";

export const ErrorClass = Schema.Literals([
  "assertion",
  "feature-missing",
  "timeout",
  "rpc",
  "login",
  "setup",
  "internal",
]);
export type ErrorClass = typeof ErrorClass.Type;

export const Verdict = Schema.Struct({
  scenario: Schema.String,
  lane: Schema.String,
  pass: Schema.Boolean,
  /** A row that could not run here, such as one whose feature is missing; never a failure. */
  skipped: Schema.Boolean,
  reason: Schema.String,
  errorClass: Schema.NullOr(ErrorClass),
  fault: Schema.String,
  timelineExcerpt: Schema.Array(Schema.String),
  /** What the scenario observed along the way, such as model calls under a fault. */
  notes: Schema.Array(Schema.String),
  /** What the fault proxy saw: every request, model calls among them, and faults it injected. */
  proxy: Schema.Struct({
    requests: Schema.Number,
    modelCalls: Schema.Number,
    injected: Schema.Number,
  }),
  durationMs: Schema.Number,
});
export type Verdict = typeof Verdict.Type;

export const VerdictJson = Schema.fromJsonString(Verdict);

export interface VerdictSummary {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly ok: boolean;
}

export function summarize(verdicts: ReadonlyArray<Verdict>): VerdictSummary {
  const skipped = verdicts.filter((verdict) => verdict.skipped).length;
  const passed = verdicts.filter((verdict) => !verdict.skipped && verdict.pass).length;
  const failed = verdicts.length - skipped - passed;
  return { passed, failed, skipped, ok: failed === 0 && verdicts.length > skipped };
}

/** A scenario passes the production gate only if its last `streak` runs all passed. */
export function failsStreak(
  verdicts: ReadonlyArray<Verdict>,
  streak: number,
): ReadonlyArray<string> {
  const byScenario = new Map<string, Array<Verdict>>();
  for (const verdict of verdicts) {
    if (verdict.skipped) continue;
    byScenario.set(verdict.scenario, [...(byScenario.get(verdict.scenario) ?? []), verdict]);
  }
  return [...byScenario]
    .filter(([, runs]) => runs.length < streak || !runs.slice(-streak).every((run) => run.pass))
    .map(([scenario]) => scenario);
}

const cell = (text: string, width: number) =>
  text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);

export function formatTable(verdicts: ReadonlyArray<Verdict>): string {
  const rows = verdicts.map((verdict) => [
    verdict.scenario,
    verdict.lane,
    verdict.skipped ? "SKIP" : verdict.pass ? "PASS" : "FAIL",
    verdict.errorClass ?? "",
    `${Math.round(verdict.durationMs / 1000)}s`,
    `${verdict.proxy.modelCalls}/${verdict.proxy.injected}`,
    verdict.reason.replaceAll(/\s+/gu, " "),
  ]);
  const header = ["scenario", "lane", "result", "class", "time", "calls/inj", "reason"];
  const widths = [8, 18, 6, 15, 6, 9, 90];
  return [header, ...rows]
    .map((row) => row.map((text, index) => cell(text, widths[index] ?? 20)).join("  "))
    .join("\n");
}
