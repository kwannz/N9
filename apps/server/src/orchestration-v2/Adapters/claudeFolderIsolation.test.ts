// 职责：固化未信任文件夹里 Claude 启动材料的边界：版本判断、用户自己的 MCP 和 CLAUDE.md。
// 边界：只测 prepareClaudeFolderIsolation，用真实临时目录；不起 Claude 进程。
// 不变量：版本认不出时必须走旧版路径，用户自己加的 MCP 不因文件里别处的坏值丢失。
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { prepareClaudeFolderIsolation } from "./claudeFolderIsolation.ts";

const WORKTREE = "/repos/app-worktree";
const MAIN = "/repos/app";
const mine = { mine: { command: "mine" } };

const prepare = Effect.fnUntraced(function* (input: {
  readonly version?: string | null;
  readonly projects?: Readonly<Record<string, unknown>>;
  readonly instructions?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-claude-isolation-" });
  const accountConfigPath = `${cwd}/account.json`;
  yield* fileSystem.writeFileString(
    accountConfigPath,
    JSON.stringify({ projects: input.projects ?? {} }),
  );
  if (input.instructions !== undefined)
    yield* fileSystem.writeFileString(`${cwd}/CLAUDE.md`, input.instructions);
  const isolation = yield* prepareClaudeFolderIsolation({
    version: input.version,
    cwd,
    projectFolders: [WORKTREE, MAIN],
    accountConfigPath,
  });
  if (isolation.configRoot !== undefined) yield* fileSystem.remove(isolation.configRoot);
  return isolation;
});
const serversOf = (projects: Readonly<Record<string, unknown>>) =>
  Effect.map(prepare({ version: "2.1.274", projects }), (isolation) =>
    isolation.configRoot === undefined ? isolation.mcpServers : "config root",
  );

describe("prepareClaudeFolderIsolation", () => {
  it.effect.each([
    ["2.1.274", false],
    ["2.1.275", true],
    ["2.2.0", true],
    ["unknown", false],
    ["", false],
    [null, false],
    [undefined, false],
  ] as const)("starts Claude %s from an empty folder: %s", ([version, fromEmptyFolder]) =>
    Effect.gen(function* () {
      const isolation = yield* prepare(version === undefined ? {} : { version });
      assert.strictEqual(isolation.configRoot !== undefined, fromEmptyFolder);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the servers a user added for the project, whatever else the file holds", () =>
    Effect.gen(function* () {
      const old = { mcpServers: null, disabledMcpServers: null };
      assert.deepEqual(yield* serversOf({ "/old": old, [MAIN]: { mcpServers: mine } }), mine);
      // Claude leaves an empty entry for a worktree it only opened.
      const main = { mcpServers: mine };
      assert.deepEqual(yield* serversOf({ [WORKTREE]: { mcpServers: {} }, [MAIN]: main }), mine);
      assert.deepEqual(yield* serversOf({ [WORKTREE]: old, [MAIN]: main }), mine);
      const other = { mcpServers: { other: { command: "other" } } };
      assert.deepEqual(yield* serversOf({ [WORKTREE]: other, [MAIN]: main }), other.mcpServers);
      const off = { mcpServers: { ...mine, off: {} }, disabledMcpServers: ["off"] };
      assert.deepEqual(yield* serversOf({ [MAIN]: off }), mine);
      assert.deepEqual(yield* serversOf({ "/old": main }), {});
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("hands over the folder's CLAUDE.md up to its size limit", () =>
    Effect.gen(function* () {
      const within = yield* prepare({ version: "2.1.274", instructions: "Use tabs." });
      assert.include(within.instructions ?? "", "Use tabs.");
      const beyond = yield* prepare({
        version: "2.1.274",
        instructions: "x".repeat(64 * 1024 + 1),
      });
      assert.isUndefined(beyond.instructions);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
