// 职责：判断一条 Git 命令会不会启动仓库自己配置的程序（内容过滤器、网络程序），未获信任时给出拒绝理由。
// 边界：只读配置，不改仓库；由 VcsProcess 与 GitVcsDriverCore 在启动 Git 之前调用。
// 不变量：拒绝而不绕过——跳过过滤器会让提交带出明文、让检查点存错内容；读不出配置按未信任处理。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const GLOBAL_OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace"]);

const subcommandIndex = (args: ReadonlyArray<string>): number => {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (GLOBAL_OPTIONS_WITH_VALUE.has(arg)) index++;
    else if (!arg.startsWith("-")) return index;
  }
  return -1;
};

export const gitSubcommand = (args: ReadonlyArray<string>): string | undefined =>
  args[subcommandIndex(args)];

const DIFF_SUBCOMMANDS = new Set([
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "format-patch",
  "log",
  "show",
]);

/**
 * Turns off `diff.external`, `diff.<driver>.command` and `diff.<driver>.textconv` for every command
 * that can print a patch. Unlike a content filter these only change what is shown, and N9 shows
 * Git's own patch, so nobody has to trust the folder first.
 */
export const withoutDiffPrograms = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  let index = subcommandIndex(args);
  // `stash list -p` is `git log`. `stash show` never starts them, and prints a patch in place of its
  // summary when given these options.
  if (args[index] === "stash" && args[index + 1] === "list") index++;
  else if (!DIFF_SUBCOMMANDS.has(args[index] ?? "")) return args;
  const missing = ["--no-ext-diff", "--no-textconv"].filter((option) => !args.includes(option));
  return [...args.slice(0, index + 1), ...missing, ...args.slice(index + 1)];
};

/** The user's own Git setting naming folders whose configured programs N9 may start; `*` is all. */
export const TRUSTED_REPOSITORY_KEY = "n9.trustedRepository";

/** Subcommands that read file contents through `clean` or write them through `smudge`. */
const CONTENT_SUBCOMMANDS = new Set([
  "add",
  "am",
  "apply",
  "checkout",
  "checkout-index",
  "cherry-pick",
  "commit",
  "diff",
  "diff-files",
  "diff-index",
  "hash-object",
  "merge",
  "pull",
  "read-tree",
  "rebase",
  "reset",
  "restore",
  "revert",
  "stash",
  "status",
  "submodule",
  "switch",
  "update-index",
  "worktree",
]);

const NETWORK_SUBCOMMANDS = new Set(["fetch", "ls-remote", "pull", "push", "submodule"]);

/** What a command starts: programs that see file contents, and ones that reach a remote. */
export interface ProgramUse {
  readonly content: boolean;
  readonly network: boolean;
  /** `range-diff` runs its own `git log -p`, which `--no-textconv` does not reach. */
  readonly textconv: boolean;
}

const programUse = (args: ReadonlyArray<string>): ProgramUse => {
  const subcommand = gitSubcommand(args) ?? "";
  // Listing worktrees must keep working in a folder nobody trusts yet.
  const content =
    subcommand === "worktree"
      ? args.includes("add") || args.includes("remove")
      : subcommand === "ls-files"
        ? args.includes("-m") || args.includes("--modified")
        : CONTENT_SUBCOMMANDS.has(subcommand);
  return {
    content,
    network: NETWORK_SUBCOMMANDS.has(subcommand),
    textconv: subcommand === "range-diff",
  };
};

const PROGRAM_KEYS = [
  "^(filter\\..*\\.(clean|smudge|process)",
  "|diff\\..*\\.textconv",
  "|lfs\\..*",
  "|core\\.(sshcommand|gitproxy|askpass|alternaterefscommand)",
  "|credential\\.(.*\\.)?helper",
  "|protocol\\.(ext\\.)?allow",
  "|remote\\..*\\.(uploadpack|receivepack)",
  "|submodule\\..*\\.update",
  "|n9\\.trustedrepository)$",
].join("");
// Git LFS starts these itself, whoever configured the LFS filter.
const LFS_PROGRAM_KEY = /^lfs\.(?:extension\.|customtransfer\.|(?:.*\.)?standalonetransferagent$)/;

// The values below are what common tools write into a repository's own config. Each names an
// installed program, never a file the repository holds. Git passes most of them to a shell, so
// the patterns leave no room for shell syntax.
const INSTALL_FOLDER = "(?:/usr/bin|/usr/local/bin|/opt/homebrew/bin|/opt/local/bin)/";
const KNOWN_FILTER = new RegExp(
  [
    "^(?:",
    "cat",
    "|git-lfs (?:clean|smudge)(?: --skip)? -- %f",
    "|git-lfs filter-process(?: --skip)?",
    `|(?:"git-crypt"|git-crypt|"${INSTALL_FOLDER}git-crypt")`,
    " (?:clean|smudge)(?: --key-name=[\\w-]+)?",
    ")?$",
  ].join(""),
);
export const KNOWN_CREDENTIAL_HELPER = new RegExp(
  `^(?:cache|store|osxkeychain|libsecret|wincred|manager(?:-core)?|!(?:${INSTALL_FOLDER})?gh auth git-credential)?$`,
);
// Choosing a key per repository. An ssh config file can name programs, so only one in `~/.ssh`.
const SHELL_PATH = `(?:[\\w./~@+-]+|"[^"$\`\\\\]+"|'[^']+')`;
const KNOWN_SSH_COMMAND = new RegExp(
  [
    `^(?:(?:${INSTALL_FOLDER})?ssh(?:`,
    ` -i ?${SHELL_PATH}`,
    "| -F ?~/\\.ssh/[\\w@+-][\\w.@+-]*",
    "| -o ?(?:IdentitiesOnly|StrictHostKeyChecking|AddKeysToAgent|ServerAliveInterval)=[\\w-]+",
    "| -p ?\\d+| -[46CTaqv]+",
    ")*)?$",
  ].join(""),
);

const isKnownProgram = (key: string, value: string, use: ProgramUse): boolean => {
  if (key.startsWith("filter.")) return !use.content || KNOWN_FILTER.test(value);
  if (key.startsWith("diff.")) return !use.textconv || value === "";
  if (key.startsWith("lfs.")) return !use.content || !LFS_PROGRAM_KEY.test(key) || value === "";
  if (key.startsWith("n9.") || !use.network) return true;
  if (key === "core.sshcommand") return KNOWN_SSH_COMMAND.test(value);
  if (key.startsWith("credential.")) return KNOWN_CREDENTIAL_HELPER.test(value);
  // Only the `ext` transport is off by default, because its address is a command.
  if (key.startsWith("protocol.")) return value === "never";
  if (key.startsWith("remote.")) return value === "git-upload-pack" || value === "git-receive-pack";
  if (key.startsWith("submodule.")) return !value.startsWith("!");
  return value === "";
};

export interface RepositoryConfigEntry {
  readonly scope: string;
  readonly key: string;
  readonly value: string;
}

/** Scopes only the machine's owner writes, so a repository cannot vouch for itself. */
const isOwnersScope = (scope: string) =>
  scope === "system" || scope === "global" || scope === "command";

/** The keys naming a program this use starts that only the repository's configuration vouches for. */
const unknownRepositoryPrograms = (
  entries: ReadonlyArray<RepositoryConfigEntry>,
  use: ProgramUse,
): ReadonlyArray<string> => {
  const owners = new Set(
    entries.filter(({ scope }) => isOwnersScope(scope)).map(({ key, value }) => `${key}\n${value}`),
  );
  // Git adds every credential helper to a list and keeps the first `uploadpack`; it starts only
  // the last value of the others.
  const last = new Map(entries.map((entry) => [entry.key, entry]));
  const unknown = entries
    .filter((entry) => /^(?:credential|remote)\./.test(entry.key) || last.get(entry.key) === entry)
    .filter(
      ({ scope, key, value }) =>
        !isOwnersScope(scope) &&
        !owners.has(`${key}\n${value}`) &&
        !isKnownProgram(key, value, use),
    );
  return [...new Set(unknown.map(({ key }) => key))];
};

/** `git config --null --show-scope` output: a scope, then `key\nvalue`, each ended by NUL. */
export const parseConfigEntries = (stdout: string): ReadonlyArray<RepositoryConfigEntry> => {
  const records = stdout.split("\0");
  const entries: Array<RepositoryConfigEntry> = [];
  for (let index = 0; index + 1 < records.length; index += 2) {
    const [key = "", ...value] = records[index + 1]!.split("\n");
    entries.push({ scope: records[index]!, key, value: value.join("\n") });
  }
  return entries;
};

/** The owner's trust entry that covers one of `targets`, all real paths; undefined when none does. */
export const coveringTrustEntry = Effect.fnUntraced(function* (
  entries: ReadonlyArray<RepositoryConfigEntry>,
  targets: ReadonlyArray<string>,
  separator: string,
  realPath: (target: string) => Effect.Effect<string>,
) {
  for (const { scope, key, value } of entries) {
    if (!isOwnersScope(scope) || key !== TRUSTED_REPOSITORY_KEY.toLowerCase()) continue;
    if (value === "*") return { value, resolved: value };
    const resolved = yield* realPath(value);
    if (targets.some((target) => target === resolved || target.startsWith(resolved + separator)))
      return { value, resolved };
  }
  return undefined;
});

export interface GitRead {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  /** Read in the folder itself, so the command's own repository variables do not apply. */
  readonly nested: boolean;
}

interface Repository {
  readonly gitDir: string;
  readonly commonDir: string;
  /** Where Git was found from; null when the command named its git directory. */
  readonly root: string | null;
}

/** Index bytes of a gitlink's mode, 0160000. A hash can hold them too, so Git confirms a match. */
const GITLINK_MODE = new Uint8Array([0, 0, 0xe0, 0]);
const SAFE_CACHE_CAPACITY = 256;
// Any key above, however the file spells it. Most repositories hold none and cost no process.
const MAY_NAME_PROGRAM =
  /filter|textconv|include|lfs|sshcommand|gitproxy|askpass|alternaterefscommand|helper|allow|uploadpack|receivepack|update/i;

/**
 * Returns the reason this command must not start, or null. `read` runs a Git command that reads
 * no file contents and resolves to its stdout, or null when Git failed.
 */
export const makeRepositoryProgramCheck = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Config texts without an include that hold nothing to ask about.
  const safeConfigs = new Set<string>();
  const gitlinkIndexes = new Map<string, boolean>();

  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

  const openGitDir = Effect.fnUntraced(function* (gitDir: string, root: string | null) {
    const common = (yield* readText(path.join(gitDir, "commondir"))).replace(/[\r\n]+$/, "");
    return {
      gitDir,
      commonDir: common === "" ? gitDir : path.resolve(gitDir, common),
      root,
    } satisfies Repository;
  });

  const findRepository = Effect.fnUntraced(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
  ) {
    let base = cwd;
    let named = env.GIT_DIR;
    for (let index = 0; index < args.length && args[index]!.startsWith("-"); index++) {
      const arg = args[index]!;
      if (arg === "-C") base = path.resolve(base, args[++index] ?? "");
      else if (arg === "--git-dir") named = args[++index];
      else if (arg.startsWith("--git-dir=")) named = arg.slice("--git-dir=".length);
      else if (arg === "-c") index++;
    }
    if (named) return yield* openGitDir(path.resolve(base, named), null);
    let directory = yield* realPath(base);
    for (;;) {
      const candidate = path.join(directory, ".git");
      // An old-style HEAD is a symlink, dangling before the first commit.
      const head = path.join(candidate, "HEAD");
      const isGitDir = yield* fileSystem.exists(head).pipe(
        Effect.filterOrElse(
          (exists) => exists,
          () => fileSystem.readLink(head).pipe(Effect.as(true)),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (isGitDir) {
        return yield* openGitDir(candidate, directory);
      }
      const linked = /^gitdir: ([^]+?)[\r\n]*$/.exec(yield* readText(candidate))?.[1];
      if (linked !== undefined)
        return yield* openGitDir(path.resolve(directory, linked), directory);
      const parent = path.dirname(directory);
      if (parent === directory) return null;
      directory = parent;
    }
  });

  const mayHoldGitlink = Effect.fnUntraced(function* (index: string) {
    const stat = yield* fileSystem.stat(index).pipe(Effect.orElseSucceed(() => null));
    if (stat === null) return false;
    const key = `${index}\0${String(stat.size)}\0${stat.mtime._tag === "Some" ? stat.mtime.value.getTime() : ""}`;
    const known = gitlinkIndexes.get(key);
    if (known !== undefined) return known;
    const bytes = yield* fileSystem
      .readFile(index)
      .pipe(Effect.orElseSucceed(() => new Uint8Array()));
    // A split index keeps its entries in another file.
    const found =
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(GITLINK_MODE) ||
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes("link\0\0\0");
    if (gitlinkIndexes.size >= SAFE_CACHE_CAPACITY) gitlinkIndexes.clear();
    gitlinkIndexes.set(key, found);
    return found;
  });

  return Effect.fn("RepositoryPrograms.check")(function* (
    input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly env: NodeJS.ProcessEnv;
      /** The caller already replaced the repository's network programs with the owner's. */
      readonly networkPinned?: boolean | undefined;
    },
    read: (command: GitRead) => Effect.Effect<string | null>,
  ) {
    const wanted = programUse(input.args);
    const use = { ...wanted, network: wanted.network && input.networkPinned !== true };
    if (!use.content && !use.network && !use.textconv) return null;
    const top = yield* findRepository(input.cwd, input.args, input.env);
    if (top === null) return null;

    const pending: Array<{ repository: Repository; indexes: ReadonlyArray<string> }> = [
      {
        repository: top,
        indexes: [
          path.join(top.gitDir, "index"),
          ...(input.env.GIT_INDEX_FILE ? [path.resolve(input.cwd, input.env.GIT_INDEX_FILE)] : []),
        ],
      },
    ];
    const seen = new Set<string>();
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const { repository, indexes } = next;
      if (seen.has(repository.gitDir)) continue;
      seen.add(repository.gitDir);
      const cwd = repository.root ?? input.cwd;
      const nested = repository !== top;
      const located = repository.root === null ? ["--git-dir", repository.gitDir] : [];

      const texts = [
        yield* readText(path.join(repository.commonDir, "config")),
        yield* readText(path.join(repository.gitDir, "config.worktree")),
      ].join("\0");
      const safeKey = `${String(use.content)}${String(use.network)}${String(use.textconv)}${texts}`;
      if (MAY_NAME_PROGRAM.test(texts) && !safeConfigs.has(safeKey)) {
        const stdout = yield* read({
          cwd,
          nested,
          args: [
            ...located,
            "config",
            "--includes",
            "--null",
            "--show-scope",
            "--get-regexp",
            PROGRAM_KEYS,
          ],
        });
        const entries = parseConfigEntries(stdout ?? "");
        const programs = stdout === null ? ["unreadable"] : unknownRepositoryPrograms(entries, use);
        if (programs.length === 0) {
          if (!/include/i.test(texts)) {
            if (safeConfigs.size >= SAFE_CACHE_CAPACITY) safeConfigs.clear();
            safeConfigs.add(safeKey);
          }
        } else {
          const folder =
            path.basename(top.commonDir) === ".git" ? path.dirname(top.commonDir) : top.commonDir;
          const owned = yield* realPath(folder);
          const covers = yield* coveringTrustEntry(
            entries,
            [owned, top.root ?? owned],
            path.sep,
            realPath,
          );
          if (covers === undefined) {
            return `This folder's own Git configuration names programs for Git to run (${programs.slice(0, 3).join(", ")}). N9 does not start them until you trust the folder. To trust it, run where N9 runs: git config --global --add ${TRUSTED_REPOSITORY_KEY} '${owned.replaceAll("'", `'\\''`)}'`;
          }
          return null;
        }
      }

      // Git looks inside every checked-out submodule, each with a configuration of its own.
      if (!(yield* Effect.forEach(indexes, mayHoldGitlink)).includes(true)) continue;
      const root = (yield* read({
        cwd,
        nested,
        args: [...located, "rev-parse", "--show-toplevel"],
      }))?.replace(/\r?\n$/, "");
      const staged = yield* read({ cwd, nested, args: [...located, "ls-files", "--stage", "-z"] });
      if (!root || staged === null) continue;
      for (const entry of staged.split("\0")) {
        if (!entry.startsWith("160000 ")) continue;
        const directory = path.join(root, entry.slice(entry.indexOf("\t") + 1));
        const submodule = yield* findRepository(directory, [], {});
        if (submodule !== null) {
          pending.push({ repository: submodule, indexes: [path.join(submodule.gitDir, "index")] });
        }
      }
    }
    return null;
  });
});
