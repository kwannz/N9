// 职责：验证 N9 Harness 扩展物化到隔离目录的顺序与内容，并守住构建产物的边界。
// 边界：只碰临时目录；打包校验复用 scripts 的构建函数，不启动 Pi。
// 不变量：加载顺序等于构建入口顺序；提交的 bundle 与现打包结果逐字节一致；每个 bundle 有 default 导出且无机器路径。
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { HARNESS_ENTRIES, bundleHarnessExtension } from "../../../../scripts/build-pi-extension.ts";
import {
  buildPiRpcLaunch,
  isShortLivedCompactionExtension,
} from "../../../provider-pi/src/server/mcpInjection.ts";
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

it("keeps the committed bundles in the build entry order", () => {
  assert.deepStrictEqual(
    PI_HARNESS_EXTENSION_BUNDLES.map((bundle) => bundle.name),
    HARNESS_ENTRIES.map(([name]) => name),
  );
});

it("keeps every harness bundle loadable by Pi and free of machine paths", () => {
  for (const bundle of PI_HARNESS_EXTENSION_BUNDLES) {
    // Pi 以 default export 加载 .mjs 扩展：导出被改名或删除时这里必须红。
    assert.match(bundle.source, /\bexport\s*\{[^}]*as default[^}]*\}/u, bundle.name);
    assert.isFalse(/^\/\/ node_modules\//mu.test(bundle.source), bundle.name);
    assert.isFalse(/^import .*@n9tools\//mu.test(bundle.source), bundle.name);
    const forbiddenMachineRoot = new RegExp(
      ["Users", "home", "tmp"].map((segment) => `/${segment}/`).join("|"),
      "u",
    );
    assert.isFalse(forbiddenMachineRoot.test(bundle.source), bundle.name);
    assert.isBelow(bundle.source.length, 100_000, bundle.name);
  }
});

it.live("keeps the committed harness bundles byte-identical to a fresh build", () =>
  Effect.gen(function* () {
    for (const [index, [name, entry]] of HARNESS_ENTRIES.entries()) {
      assert.strictEqual(
        yield* Effect.promise(() => bundleHarnessExtension(entry)),
        PI_HARNESS_EXTENSION_BUNDLES[index]!.source,
        name,
      );
    }
  }),
);

it("loads only the explicit short-lived compaction extension with discovery disabled", () => {
  const compaction = "/cache/t4-harness-compaction.mjs";
  const contextExtension = "/cache/t4-harness-context.mjs";
  assert.isTrue(isShortLivedCompactionExtension(compaction));
  assert.isTrue(isShortLivedCompactionExtension("C:\\cache\\t4-harness-compaction.mjs"));
  assert.isFalse(isShortLivedCompactionExtension(contextExtension));
  const launch = buildPiRpcLaunch({
    launchArgs: [],
    environment: {},
    mcpSession: undefined,
    extensionPath: undefined,
    extraExtensions: [compaction, contextExtension],
    shortLivedExtensions: [compaction],
    shortLived: true,
    disableExtensions: true,
    disableTools: true,
  });
  assert.include(launch.args, "--no-extensions");
  assert.include(launch.args, "--no-tools");
  const explicit = launch.args.flatMap((arg, index) =>
    arg === "--extension" ? [launch.args[index + 1]] : [],
  );
  assert.deepEqual(explicit, [compaction]);
});
