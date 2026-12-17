#!/usr/bin/env node
// Fans matrix rows out over isolated Berserk lanes with bounded concurrency, then prints one table.
// `node --env-file=.env scripts/sim/run-all.ts N1 F3 --concurrency 4 --repeat 3`
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { run } from "../scenarios/shell.ts";
import { FaultKind } from "./faultProxy.ts";
import { isScenarioId, SCENARIO_IDS, type ScenarioId } from "./scenarios.ts";
import { failsStreak, formatTable, summarize, type Verdict, VerdictJson } from "./verdict.ts";

const decodeVerdict = Schema.decodeUnknownEffect(VerdictJson);

const runOne = Effect.fn("runAll.lane")(function* (input: {
  readonly repoRoot: string;
  readonly scenario: ScenarioId;
  readonly lane: string;
  readonly fault: Option.Option<FaultKind>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const startedAt = yield* Clock.currentTimeMillis;
  const verdictFile = path.join(input.repoRoot, "runs", "sim", input.lane, "verdict.json");
  yield* fs.remove(verdictFile, { force: true });
  const args = [
    "scripts/sim/berserkLane.ts",
    "--lane",
    input.lane,
    "--scenario",
    input.scenario,
    ...Option.match(input.fault, { onNone: () => [], onSome: (fault) => ["--fault", fault] }),
  ];
  const result = yield* run(yield* HostProcess.ExecutablePath, args, {
    cwd: input.repoRoot,
    allowExit: [0, 1],
  }).pipe(Effect.result);
  const read = yield* fs
    .readFileString(verdictFile)
    .pipe(Effect.flatMap(decodeVerdict), Effect.option);
  if (Option.isSome(read)) return read.value;
  const tail =
    result._tag === "Failure" ? result.failure.message : result.success.stderr.trim().slice(-400);
  return {
    scenario: input.scenario,
    lane: input.lane,
    pass: false,
    skipped: false,
    reason: `The lane wrote no verdict: ${tail}`,
    errorClass: "internal",
    fault: Option.getOrElse(input.fault, () => "default"),
    timelineExcerpt: [],
    notes: [],
    proxy: { requests: 0, modelCalls: 0, injected: 0 },
    durationMs: (yield* Clock.currentTimeMillis) - startedAt,
  } satisfies Verdict;
});

const command = Command.make(
  "sim-run-all",
  {
    scenarios: Argument.String("scenario").pipe(
      Argument.withDescription(`Rows to run; none runs all: ${SCENARIO_IDS.join(", ")}.`),
      Argument.variadic(),
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription("Lanes at once. Berserk's rate limits are unknown, so keep it low."),
      Flag.withDefault(4),
    ),
    repeat: Flag.Int("repeat").pipe(
      Flag.withDescription("Runs per row; the production gate wants every row to pass 3 in a row."),
      Flag.withDefault(1),
    ),
    fault: Flag.Literals("fault", FaultKind.literals).pipe(
      Flag.withDescription("Fault every lane injects instead of its row's own."),
      Flag.optional,
    ),
    prefix: Flag.String("prefix").pipe(
      Flag.withDescription("Lane id prefix, so separate runs keep separate output folders."),
      Flag.withDefault("sim"),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = path.resolve(import.meta.dirname, "..", "..");
      const unknown = input.scenarios.filter((id) => !isScenarioId(id));
      if (unknown.length > 0) {
        yield* Console.error(`Unknown scenarios: ${unknown.join(", ")}`);
        process.exitCode = 2;
        return;
      }
      const chosen =
        input.scenarios.length === 0 ? SCENARIO_IDS : input.scenarios.filter(isScenarioId);
      const lanes = chosen.flatMap((scenario) =>
        Array.from({ length: Math.max(1, input.repeat) }, (_, attempt) => ({
          scenario,
          lane: `${input.prefix}-${scenario}-${attempt + 1}`,
        })),
      );
      const verdicts: ReadonlyArray<Verdict> = yield* Effect.forEach(
        lanes,
        (lane) =>
          runOne({ repoRoot, fault: input.fault, ...lane }).pipe(
            Effect.tap((verdict) =>
              Console.log(
                `${verdict.skipped ? "SKIP" : verdict.pass ? "PASS" : "FAIL"} ${verdict.lane}: ${verdict.reason}`,
              ),
            ),
          ),
        { concurrency: Math.max(1, input.concurrency) },
      );
      yield* Console.log(`\n${formatTable(verdicts)}`);
      const summary = summarize(verdicts);
      yield* Console.log(
        `\n${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped`,
      );
      if (input.repeat > 1) {
        const gate = failsStreak(verdicts, input.repeat);
        yield* Console.log(
          gate.length === 0
            ? `Production gate: every row passed ${input.repeat} times in a row.`
            : `Production gate not met by: ${gate.join(", ")}`,
        );
      }
      process.exitCode = summary.ok ? 0 : 1;
    }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
