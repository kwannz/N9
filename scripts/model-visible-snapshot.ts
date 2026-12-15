#!/usr/bin/env node
// 职责：命令行导出与对比模型可见面快照清单（来源标识、UTF-8 字节数、SHA-256）。
// 边界：薄封装 apps/server/src/provider/modelVisibleSurface.ts，由 package.json report:model-visible 调用。
// 不变量：run 输出确定性 JSON 清单；compare 仅在条目新增、删除或字节/哈希变化时报出差异。
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fromJsonStringPretty } from "@n9tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import {
  buildModelVisibleSnapshot,
  compareModelVisibleSnapshots,
  layerModelVisibleSurface,
  ModelVisibleSurfaceSnapshotSchema,
  type ModelVisibleSurfaceSnapshot,
} from "../apps/server/src/provider/modelVisibleSurface.ts";

const encodeSnapshotJson = Schema.encodeEffect(
  fromJsonStringPretty(ModelVisibleSurfaceSnapshotSchema),
);
const decodeSnapshotJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ModelVisibleSurfaceSnapshotSchema),
);

const formatSnapshotTable = (snapshot: ModelVisibleSurfaceSnapshot): string =>
  [
    "| Source | Bytes | SHA-256 |",
    "| --- | ---: | --- |",
    ...snapshot.entries.map((entry) => `| ${entry.id} | ${entry.bytes} | ${entry.sha256} |`),
  ].join("\n");

const runSubcommand = Command.make(
  "run",
  {
    out: Flag.String("out").pipe(
      Flag.optional,
      Flag.withDescription("Write the JSON snapshot manifest to this path."),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const snapshot = yield* buildModelVisibleSnapshot.pipe(
        Effect.provide(layerModelVisibleSurface),
      );
      yield* Console.log(formatSnapshotTable(snapshot));
      if (Option.isSome(input.out)) {
        const outPath = path.resolve(input.out.value);
        yield* fs.makeDirectory(path.dirname(outPath), { recursive: true });
        const encoded = yield* encodeSnapshotJson(snapshot);
        yield* fs.writeFileString(outPath, `${encoded}\n`);
        yield* Console.error(`wrote ${outPath}`);
      }
    }),
).pipe(Command.withDescription("Export the model-visible surface manifest."));

const compareSubcommand = Command.make(
  "compare",
  {
    before: Argument.String("before").pipe(Argument.withDescription("Baseline snapshot JSON.")),
    after: Argument.String("after").pipe(Argument.withDescription("Candidate snapshot JSON.")),
    failOnDiff: Flag.Boolean("fail-on-diff").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Exit non-zero if any model-visible source changed."),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const [beforeRaw, afterRaw] = yield* Effect.all([
        fs.readFileString(input.before),
        fs.readFileString(input.after),
      ]);
      const [before, after] = yield* Effect.all([
        decodeSnapshotJson(beforeRaw),
        decodeSnapshotJson(afterRaw),
      ]);
      const result = compareModelVisibleSnapshots(before, after);
      if (!result.hasDiff) {
        yield* Console.log("No model-visible surface differences.");
        return;
      }
      const lines = [
        "| Source | Change | Before (bytes / sha256) | After (bytes / sha256) |",
        "| --- | --- | --- | --- |",
        ...result.diffs.map((diff) => {
          const prev = diff.before ? `${diff.before.bytes} / ${diff.before.sha256}` : "-";
          const next = diff.after ? `${diff.after.bytes} / ${diff.after.sha256}` : "-";
          return `| ${diff.id} | ${diff.kind} | ${prev} | ${next} |`;
        }),
      ];
      yield* Console.log(lines.join("\n"));
      if (input.failOnDiff) {
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
      }
    }),
).pipe(Command.withDescription("Compare two model-visible surface snapshot JSON files."));

const modelVisibleCommand = Command.make("model-visible-snapshot").pipe(
  Command.withDescription("Export and compare N9's model-visible surface snapshots."),
  Command.withSubcommands([runSubcommand, compareSubcommand]),
);

if (import.meta.main) {
  Command.run(modelVisibleCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
