// 职责：固化 OpenCode 1 隔离环境：项目配置关掉，项目说明文字仍按路径带上，机主自己的内容不丢。
// 边界：只看生成的环境变量；OpenCode 是否遵守由断网容器里的真实命令行验证。
// 不变量：机主自带的配置内容读不懂时原样保留，不得被覆盖。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { openCode1WithoutProjectConfig } from "./projectIsolation.ts";

it.layer(NodeServices.layer)("openCode1WithoutProjectConfig", (it) => {
  it.effect("turns project config off and keeps the text the project and its owner wrote", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-opencode-isolation-" });
      const cwd = path.join(root, "pkg");
      yield* fileSystem.makeDirectory(cwd);
      yield* fileSystem.makeDirectory(path.join(root, ".git"));
      yield* fileSystem.writeFileString(path.join(root, "AGENTS.md"), "read me");
      // Hidden by AGENTS.md, as in OpenCode.
      yield* fileSystem.writeFileString(path.join(cwd, "CLAUDE.md"), "not me");
      const contentWith = (content: string | undefined) =>
        openCode1WithoutProjectConfig(
          {
            OPENCODE_DISABLE_PROJECT_CONFIG: "0",
            ...(content === undefined ? {} : { OPENCODE_CONFIG_CONTENT: content }),
          },
          cwd,
        );

      const plain = yield* contentWith(undefined);
      assert.strictEqual(plain.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
      assert.deepStrictEqual(JSON.parse(plain.OPENCODE_CONFIG_CONTENT!), {
        instructions: [path.join(root, "AGENTS.md")],
      });
      const merged = yield* contentWith('{"model":"a/b","instructions":["own.md"]}');
      assert.deepStrictEqual(JSON.parse(merged.OPENCODE_CONFIG_CONTENT!), {
        model: "a/b",
        instructions: ["own.md", path.join(root, "AGENTS.md")],
      });
      const unreadable = yield* contentWith("{oops");
      assert.strictEqual(unreadable.OPENCODE_CONFIG_CONTENT, "{oops");
      assert.strictEqual(unreadable.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    }).pipe(Effect.scoped),
  );
});
