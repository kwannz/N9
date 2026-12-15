// 职责：默认数据目录规则的属性测试。
// 边界：只在临时目录里建 .n9/.t4，从不触碰真实 home。
// 不变量：~/.n9 存在即用它；只有 ~/.t4 时原地用 ~/.t4；解析过程不改动任何目录。

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as fc from "fast-check";

import { pickN9Home, resolveDefaultN9Home } from "./n9Home.ts";

it("pickN9Home prefers ~/.n9 and keeps a pre-rename ~/.t4 in place", () => {
  fc.assert(
    fc.property(fc.boolean(), fc.boolean(), (n9Exists, legacyExists) => {
      const picked = pickN9Home({ n9Home: "N", legacyHome: "L", n9Exists, legacyExists });
      assert.strictEqual(picked, !n9Exists && legacyExists ? "L" : "N");
    }),
  );
});

it.effect("resolveDefaultN9Home reads the disk without changing it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const [n9, legacy] of [
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ] as const) {
      const home = yield* fs.makeTempDirectoryScoped();
      if (n9) yield* fs.makeDirectory(path.join(home, ".n9"));
      if (legacy) yield* fs.makeDirectory(path.join(home, ".t4"));
      const before = (yield* fs.readDirectory(home)).toSorted();
      const picked = yield* resolveDefaultN9Home({ homeDirectory: home });
      assert.strictEqual(picked, path.join(home, !n9 && legacy ? ".t4" : ".n9"));
      assert.deepStrictEqual((yield* fs.readDirectory(home)).toSorted(), before);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
