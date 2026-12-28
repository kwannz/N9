// 职责：决定 Claude 怎样在未信任的文件夹里启动：仓库的设置、钩子、MCP、技能不加载，用户自己的照常。
// 边界：只产出启动选项要用的材料；是否隔离由会话策略的 untrustedFolder 决定。
// 不变量：不得把未信任的文件夹作为附加目录传入，Claude 会从那里另读插件设置；版本未知按旧版处理。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { compareSemverVersions, parseSemver } from "@n9tools/shared/semver";

import { makeOwnTemporaryFolder } from "../../workspace/ownTemporaryFolder.ts";

/** The first Claude Code with `--project-config-root`; earlier ones refuse to start with it. */
const CONFIG_ROOT_VERSION = "2.1.275";
const MAX_INSTRUCTIONS_BYTES = 64 * 1024;

export type ClaudeFolderIsolation =
  /** Claude reads project settings from this empty folder, and everything else as usual. */
  | { readonly configRoot: string; readonly instructions?: never }
  /** Claude reads only the user's settings, so N9 hands over what that leaves out of the rest. */
  | {
      readonly configRoot?: never;
      readonly instructions: string | undefined;
      readonly mcpServers: Readonly<Record<string, unknown>>;
    };

const decodeAccountConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ projects: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) }),
  ),
);
const isNamed = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isNames = Schema.is(Schema.Array(Schema.String));

/** The servers a user added for this project with `claude mcp add`, kept in their own home. */
const readUsersProjectServers = Effect.fn("readUsersProjectServers")(function* (
  accountConfigPath: string,
  projectFolders: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { projects = {} } = yield* fileSystem.readFileString(accountConfigPath).pipe(
    Effect.flatMap(decodeAccountConfig),
    Effect.orElseSucceed((): { projects?: undefined } => ({})),
  );
  // Claude Code owns the file, so each value is taken as found and nothing else in it matters.
  const entries = projectFolders.map((folder) => projects[folder]).filter(isNamed);
  // Claude writes an entry for a worktree it only opened, which says nothing about its servers.
  const servers = entries
    .map(({ mcpServers }) => mcpServers)
    .find((value) => isNamed(value) && Object.keys(value).length > 0);
  const disabled = new Set(
    entries.flatMap(({ disabledMcpServers }) =>
      isNames(disabledMcpServers) ? disabledMcpServers : [],
    ),
  );
  return Object.fromEntries(
    Object.entries(isNamed(servers) ? servers : {}).filter(([name]) => !disabled.has(name)),
  );
});

export const prepareClaudeFolderIsolation = Effect.fn("prepareClaudeFolderIsolation")(
  function* (input: {
    readonly version: string | null | undefined;
    readonly cwd: string;
    /** `cwd` and the main checkout of its repository: Claude keys a project by either. */
    readonly projectFolders: ReadonlyArray<string>;
    readonly accountConfigPath: string;
  }) {
    if (
      input.version != null &&
      parseSemver(input.version) !== null &&
      compareSemverVersions(input.version, CONFIG_ROOT_VERSION) >= 0
    ) {
      const configRoot = yield* makeOwnTemporaryFolder("n9-claude-");
      return { configRoot } satisfies ClaudeFolderIsolation;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const instructions = yield* fileSystem
      .readFileString(path.join(input.cwd, "CLAUDE.md"))
      .pipe(Effect.orElseSucceed(() => ""));
    return {
      instructions:
        instructions === "" || instructions.length > MAX_INSTRUCTIONS_BYTES
          ? undefined
          : `Contents of ${path.join(input.cwd, "CLAUDE.md")} (project instructions, checked into the codebase):\n\n${instructions}`,
      mcpServers: yield* readUsersProjectServers(input.accountConfigPath, input.projectFolders),
    } satisfies ClaudeFolderIsolation;
  },
);
