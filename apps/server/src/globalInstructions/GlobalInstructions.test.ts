// 职责：守住全局指令文件读写：缺失/存在、建目录、etag 冲突、失败不留半截文件、大小上限与任意 Unicode 往返。
// 边界：只在临时 home 下读写；env 与 home 通过 HostProcess 注入，从不触碰真实 ~/.codex 或 ~/.claude。
// 不变量：写后读与写入内容逐字相同，etag 一致；冲突与失败都不改动磁盘上的旧内容。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { GLOBAL_INSTRUCTIONS_MAX_BYTES } from "@t4tools/contracts";
import * as HostProcess from "@t4tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as fc from "fast-check";

import * as GlobalInstructions from "./GlobalInstructions.ts";

const withHome = <A, E, R>(
  body: (input: {
    readonly home: string;
    readonly service: GlobalInstructions.GlobalInstructions["Service"];
  }) => Effect.Effect<A, E, R>,
  env: (home: string) => Record<string, string> = () => ({}),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t4-global-instructions-" });
    const service = yield* GlobalInstructions.make();
    return yield* body({ home, service }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, env(home)),
    );
  }).pipe(Effect.scoped);

it.layer(NodeServices.layer)("GlobalInstructions", (it) => {
  describe("read", () => {
    it.effect("reports missing files as null content and etag", () =>
      withHome(({ home, service }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const result = yield* service.read;
          assert.deepEqual(result.agents, {
            kind: "agents",
            path: path.join(home, ".codex", "AGENTS.md"),
            content: null,
            etag: null,
          });
          assert.equal(result.claude.path, path.join(home, ".claude", "CLAUDE.md"));
          assert.isNull(result.claude.content);
        }),
      ),
    );

    it.effect("reads existing files from CODEX_HOME and CLAUDE_CONFIG_DIR", () =>
      withHome(
        ({ home, service }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* fs.makeDirectory(path.join(home, "codex-home"));
            yield* fs.writeFileString(path.join(home, "codex-home", "AGENTS.md"), "codex rules");
            const result = yield* service.read;
            assert.equal(result.agents.path, path.join(home, "codex-home", "AGENTS.md"));
            assert.equal(result.agents.content, "codex rules");
            assert.isString(result.agents.etag);
            assert.equal(result.claude.path, path.join(home, "claude-home", "CLAUDE.md"));
            assert.isNull(result.claude.content);
          }),
        (home) => ({ CODEX_HOME: `${home}/codex-home`, CLAUDE_CONFIG_DIR: `${home}/claude-home` }),
      ),
    );

    it.effect("refuses files over the size cap", () =>
      withHome(({ home, service }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(home, ".claude"));
          yield* fs.writeFileString(
            path.join(home, ".claude", "CLAUDE.md"),
            "x".repeat(GLOBAL_INSTRUCTIONS_MAX_BYTES + 1),
          );
          const error = yield* Effect.flip(service.read);
          assert.equal(error.reason, "too_large");
        }),
      ),
    );
  });

  describe("write", () => {
    it.effect("creates the missing config directory with a readable file", () =>
      withHome(({ home, service }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const written = yield* service.write({
            which: "claude",
            content: "# rules\n",
            expectedEtag: null,
          });
          const filePath = path.join(home, ".claude", "CLAUDE.md");
          assert.equal(written.path, filePath);
          assert.equal(yield* fs.readFileString(filePath), "# rules\n");
          assert.equal((yield* fs.stat(filePath)).mode & 0o777, 0o644);
          assert.deepEqual(yield* fs.readDirectory(path.join(home, ".claude")), ["CLAUDE.md"]);
          assert.deepEqual((yield* service.read).claude, written);
        }),
      ),
    );

    it.effect("keeps an existing file's mode", () =>
      withHome(({ home, service }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const filePath = path.join(home, ".codex", "AGENTS.md");
          yield* fs.makeDirectory(path.dirname(filePath));
          yield* fs.writeFileString(filePath, "old");
          yield* fs.chmod(filePath, 0o600);
          const before = yield* service.read;
          yield* service.write({
            which: "agents",
            content: "new",
            expectedEtag: before.agents.etag,
          });
          assert.equal((yield* fs.stat(filePath)).mode & 0o777, 0o600);
        }),
      ),
    );

    it.effect("rejects a stale etag and leaves the newer file alone", () =>
      withHome(({ home, service }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const filePath = path.join(home, ".codex", "AGENTS.md");
          const first = yield* service.write({
            which: "agents",
            content: "v1",
            expectedEtag: null,
          });
          yield* fs.writeFileString(filePath, "edited elsewhere");
          const stale = yield* Effect.flip(
            service.write({ which: "agents", content: "v2", expectedEtag: first.etag }),
          );
          assert.equal(stale.reason, "conflict");
          // A file created behind a reader that saw none is a conflict too.
          const created = yield* Effect.flip(
            service.write({ which: "agents", content: "v2", expectedEtag: null }),
          );
          assert.equal(created.reason, "conflict");
          assert.equal(yield* fs.readFileString(filePath), "edited elsewhere");
        }),
      ),
    );

    it.effect("rejects content over the byte cap without touching the file", () =>
      withHome(({ home, service }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const first = yield* service.write({
            which: "agents",
            content: "ok",
            expectedEtag: null,
          });
          // Within the character cap but over the byte cap: each character is three UTF-8 bytes.
          const error = yield* Effect.flip(
            service.write({
              which: "agents",
              content: "界".repeat(GLOBAL_INSTRUCTIONS_MAX_BYTES / 2),
              expectedEtag: first.etag,
            }),
          );
          assert.equal(error.reason, "too_large");
          assert.equal(yield* fs.readFileString(path.join(home, ".codex", "AGENTS.md")), "ok");
        }),
      ),
    );

    it.effect.skipIf(process.getuid?.() === 0)(
      "leaves the old file whole when the write fails",
      () =>
        withHome(({ home, service }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const directory = path.join(home, ".codex");
            const first = yield* service.write({
              which: "agents",
              content: "intact",
              expectedEtag: null,
            });
            yield* fs.chmod(directory, 0o555);
            const error = yield* Effect.flip(
              service.write({ which: "agents", content: "replacement", expectedEtag: first.etag }),
            ).pipe(Effect.ensuring(fs.chmod(directory, 0o755).pipe(Effect.ignore)));
            assert.equal(error.reason, "io");
            assert.equal(yield* fs.readFileString(path.join(directory, "AGENTS.md")), "intact");
            assert.deepEqual(yield* fs.readDirectory(directory), ["AGENTS.md"]);
          }),
        ),
    );

    it.effect("round-trips arbitrary Unicode content exactly", () =>
      withHome(({ service }) =>
        Effect.forEach(
          fc.sample(
            fc.tuple(
              fc.constantFrom("agents" as const, "claude" as const),
              fc.string({ unit: "binary", maxLength: 2_000 }),
            ),
            { numRuns: 80 },
          ),
          ([which, content]) =>
            Effect.gen(function* () {
              const before = yield* service.read;
              const written = yield* service.write({
                which,
                content,
                expectedEtag: before[which].etag,
              });
              const after = yield* service.read;
              assert.equal(after[which].content, content);
              assert.equal(after[which].etag, written.etag);
            }),
          { discard: true },
        ),
      ),
    );
  });
});
