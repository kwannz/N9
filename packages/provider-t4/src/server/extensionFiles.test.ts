// 职责：验证 T4 Harness 扩展物化到隔离目录的顺序与内容。
// 边界：只碰临时目录；不启动 Pi。
// 不变量：返回路径按加载顺序；文件内容与构建产物逐字节一致；重复调用不改变内容。
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { PI_HARNESS_EXTENSION_BUNDLES } from "../extension/harnessExtensions.generated.ts";
import { writeHarnessExtensions } from "./extensionFiles.ts";

it.effect("writes every harness extension in load order", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-ext-" });

    const first = yield* writeHarnessExtensions(dir);
    assert.deepStrictEqual(
      first.map((file) => path.basename(file)),
      PI_HARNESS_EXTENSION_BUNDLES.map((bundle) => bundle.name),
    );
    for (const [index, file] of first.entries()) {
      assert.strictEqual(
        yield* fs.readFileString(file),
        PI_HARNESS_EXTENSION_BUNDLES[index]!.source,
      );
    }
    const second = yield* writeHarnessExtensions(dir);
    assert.deepStrictEqual(second, first);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
