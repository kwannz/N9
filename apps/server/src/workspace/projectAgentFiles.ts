// 职责：列出文件夹里各家 Agent 会自行加载的配置，用来决定要不要问、以及告诉用户少加载了什么。
// 边界：只看有没有和内容指纹，不解析含义；列得出才隔离，所以这份清单是安全边界，拿不准的名字算配置。
// 不变量：读不出的路径算存在、指纹为 null；只看 cwd 到主目录之下的各层，机主主目录里的配置不算项目的。
import type { FolderTrustFile } from "@n9tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import { ANTIGRAVITY_PROJECT_DIRECTORIES } from "../provider/Drivers/AntigravitySkills.ts";
import * as HostProcess from "@n9tools/shared/HostProcess";

const CLAUDE = "claudeAgent";
const OPENCODE = "opencode";
const MUSE = "muse";
const ANTIGRAVITY = "antigravity";

/** Agents that load a folder's own settings, and start what those name, without asking. */
export const FOLDER_TRUST_DRIVERS: ReadonlySet<string> = new Set([
  CLAUDE,
  OPENCODE,
  MUSE,
  ANTIGRAVITY,
]);

const AGENT_FILES: ReadonlyArray<readonly [path: string, drivers: ReadonlyArray<string>]> = [
  [".mcp.json", [CLAUDE, MUSE]],
  ["opencode.json", [OPENCODE]],
  ["opencode.jsonc", [OPENCODE]],
  [".opencode", [OPENCODE]],
  [".muse", [MUSE]],
  ...[...ANTIGRAVITY_PROJECT_DIRECTORIES, ".gemini"].map((name) => [name, [ANTIGRAVITY]] as const),
];

/**
 * What a project's `.claude` can hold that only informs. Any other name counts as settings, because
 * Claude Code keeps adding kinds of files that name commands.
 */
const CLAUDE_TEXT_FILES = new Set([
  ".DS_Store",
  ".gitignore",
  "CLAUDE.local.md",
  "CLAUDE.md",
  "plans",
  "rules",
  "worktrees",
]);

/** Past this a directory is too large to fingerprint on every message, so it counts as changed. */
const MAX_FINGERPRINTED_FILES = 500;

export interface ProjectAgentFile extends FolderTrustFile {
  readonly absolutePath: string;
}

export const makeProjectAgentFiles = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const hashOf = (file: string) =>
    fileSystem.readFile(file).pipe(
      Effect.flatMap((bytes) => digest.digest(Digest.sha256, bytes)),
      Effect.map(Hex.encode),
    );

  /** `cwd` and `home` are real paths. */
  const list = Effect.fn("ProjectAgentFiles.list")(function* (cwd: string) {
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const home = yield* fileSystem
      .realPath(homeDirectory)
      .pipe(Effect.orElseSucceed(() => homeDirectory));
    const levels: Array<string> = [];
    for (let level = cwd; level !== home; level = path.dirname(level)) {
      levels.push(level);
      if (level === path.dirname(level)) break;
    }
    const fileOf = (target: string, drivers: ReadonlyArray<string>): ProjectAgentFile => ({
      path: path.relative(cwd, target).split(path.sep).join("/"),
      drivers,
      absolutePath: target,
    });
    const found = yield* Effect.forEach(
      levels.flatMap((level) =>
        AGENT_FILES.map(([name, drivers]) => ({ target: path.join(level, name), drivers })),
      ),
      ({ target, drivers }) =>
        fileSystem.exists(target).pipe(
          Effect.orElseSucceed(() => true),
          Effect.map((exists): ReadonlyArray<ProjectAgentFile> =>
            exists ? [fileOf(target, drivers)] : [],
          ),
        ),
      { concurrency: 16 },
    );
    const claude = yield* Effect.forEach(
      levels,
      (level) =>
        fileSystem.readDirectory(path.join(level, ".claude")).pipe(
          Effect.map((names) => names.filter((name) => !CLAUDE_TEXT_FILES.has(name)).toSorted()),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
          // Unreadable, so nobody can say it holds only text.
          Effect.orElseSucceed(() => [""]),
          Effect.map((names) =>
            names.map((name) => fileOf(path.join(level, ".claude", name), [CLAUDE])),
          ),
        ),
      { concurrency: 16 },
    );
    return [...found.flat(), ...claude.flat()];
  });

  /**
   * One entry per file, `path<TAB>hash`, and per link, `path<TAB>link:target`, with paths relative
   * to `root`, a real path. Null when a file is unreadable or a link leads to a folder outside
   * `root`, where nobody can say what changed.
   */
  const fingerprint = Effect.fn("ProjectAgentFiles.fingerprint")(function* (
    root: string,
    files: ReadonlyArray<ProjectAgentFile>,
  ) {
    const prints: Array<string> = [];
    let entries = 0;
    const nameOf = (target: string) => path.relative(root, target).split(path.sep).join("/");

    const visit: (
      target: string,
      ancestors: ReadonlySet<string>,
    ) => Effect.Effect<boolean, Effect.Error<ReturnType<typeof hashOf>>> = Effect.fnUntraced(
      function* (target, ancestors) {
        if (++entries > MAX_FINGERPRINTED_FILES) return false;
        const link = yield* fileSystem.readLink(target).pipe(Effect.option);
        const info = yield* fileSystem.stat(target).pipe(Effect.option);
        // The same content under a second name is loaded as something else, a hook for one, so the
        // link itself counts. A dangling one loads nothing, and says so until it points elsewhere.
        if (Option.isSome(link)) prints.push(`${nameOf(target)}\tlink:${link.value}`);
        if (Option.isNone(info)) return Option.isSome(link);
        if (info.value.type !== "Directory") {
          prints.push(`${nameOf(target)}\t${yield* hashOf(target)}`);
          return true;
        }
        const real = yield* fileSystem.realPath(target);
        // Skill installers link one skill to another folder of the same checkout. A path that is
        // not its own real one was reached through a link.
        if (real !== target && !real.startsWith(root + path.sep)) return false;
        if (ancestors.has(real)) return true;
        const chain = new Set(ancestors).add(real);
        for (const entry of (yield* fileSystem.readDirectory(target)).toSorted()) {
          // What OpenCode installed there follows from the manifest and lockfile beside it, which
          // are fingerprinted. A change inside alone does not ask again.
          if (entry === "node_modules" && target.split(path.sep).includes(".opencode")) continue;
          if (!(yield* visit(path.join(target, entry), chain))) return false;
        }
        return true;
      },
    );

    return yield* Effect.gen(function* () {
      for (const { absolutePath } of files)
        if (!(yield* visit(absolutePath, new Set()))) return null;
      return prints as ReadonlyArray<string>;
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> | null => null));
  });

  return { list, fingerprint };
});
