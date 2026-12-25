// oxlint-disable effecttsgo/node-builtin-import -- hashes inputs with node:crypto and sizes the budget with node:os.
// Runs CI's fast checks for this branch's changes: format of the
// changed files, knip, generated GraphQL operations, i18n catalogs, lint and type check of the
// affected packages and their dependents, changed/sibling/direct-importer tests, incremental
// code-quality checks, and the cross-file checks those miss (agent context budget, React Compiler
// coverage of the changed client files).
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --base <ref>     same as <ref> (mutually exclusive with positional <ref>)
//   vp run check:changed --no-cache       skip reading and writing the passing-run cache
//   vp run check:changed --compact        only print failing/timed-out step output plus summary
//   vp run check:changed --format         format changed files before running checks (opt-in)
//   vp run check:changed --concurrency 1  run the steps one at a time
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs and the workspace's real tsconfig*.json files.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, and each prints its output when it finishes. A step
// running past the timeout is killed with its process group and reported as
// TIMEOUT. A rerun on exactly the files of the last passing run prints that
// run's summary.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";
import {
  CODE_FILE_PATTERN,
  GIT_SAFE_ARGS,
  TEST_FILE_PATTERN,
  buildTerminatedArgChunks,
  chunkArgv,
  chunkRegexAlternation,
  discoverTypecheckSurface,
  loadDynamicAliases,
  normalizeRepoPath,
  packageManifestHasNonScriptChange,
  parseNullDelimited,
  resolveTypecheckPlan,
  safePositionalPath,
  selectBarrelCandidateTests,
  selectImportingTests,
  selectSiblingTestsForChangedCode,
  sourceSearchTokens,
  verifyVitestJsonReport,
} from "./check-changed-helpers.ts";
import {
  formatCodeQualityReport,
  runCodeQualityChangedForBase,
} from "./check-code-quality-changed.ts";

const GiB = 1024 ** 3;

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

export type Outcome = "pass" | "FAIL" | "TIMEOUT";

// Matches ANSI CSI sequences so diagnostic detection works when FORCE_COLOR=1.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;
const PRIMARY_DIAGNOSTIC_LINE = /(?:^|\s)(?:FAIL\b|×\s|✕\s|✗\s|error\s+TS\d+:)/;
const FALLBACK_DIAGNOSTIC_LINE =
  /(?:^|\s)(?:Error:|AssertionError|SyntaxError|TypeError|ReferenceError|ERR_[A-Z0-9_]+|error:)/;

export const compactStepOutput = (output: string, maxLines = 40): string => {
  const raw = output.trimEnd().split(/\r?\n/);
  let first = 0;
  while (first < raw.length && raw[first]!.trim() === "") first += 1;
  const lines = raw.slice(first);
  if (lines.length <= maxLines) return lines.join("\n");
  const stripped = lines.map((line) => line.replace(ANSI_ESCAPE, ""));
  let firstDiag = stripped.findIndex((line) => PRIMARY_DIAGNOSTIC_LINE.test(line));
  if (firstDiag < 0) {
    firstDiag = stripped.findIndex((line) => FALLBACK_DIAGNOSTIC_LINE.test(line));
  }
  if (firstDiag >= 0) {
    const start = Math.min(Math.max(0, firstDiag - 2), Math.max(0, lines.length - maxLines));
    const end = Math.min(lines.length, start + maxLines);
    const out: Array<string> = [];
    if (start > 0) out.push(`... (${start} earlier lines omitted)`);
    out.push(...lines.slice(start, end));
    if (end < lines.length) {
      out.push(
        `... (${lines.length - end} more lines omitted; rerun without --compact for full output)`,
      );
    }
    return out.join("\n");
  }
  const head = Math.floor(maxLines / 2);
  const tail = maxLines - head;
  return [
    ...lines.slice(0, head),
    `... (${lines.length - maxLines} lines omitted; rerun without --compact for full output)`,
    ...lines.slice(lines.length - tail),
  ].join("\n");
};

export interface Step<R> {
  readonly name: string;
  readonly run: Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>;
  // Budget slots the step holds: one per worker it runs in parallel.
  readonly weight?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
}

// Interrupting a step at its timeout closes the scopes of the processes it
// spawned, which kills each one's process group.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly timeoutSeconds: number;
    readonly compact?: boolean;
  },
) {
  const budget = yield* Semaphore.make(options.concurrency);
  // Steps claim budget one at a time, in order: Semaphore lets a light request
  // take free slots ahead of a waiting heavier one, which would delay typecheck.
  const admission = yield* Semaphore.make(1);
  const serial = yield* Semaphore.make(1);
  return yield* Effect.forEach(
    steps,
    (step) => {
      const timed = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const result = yield* Effect.timeoutOption(step.run, `${options.timeoutSeconds} seconds`);
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT"
            ? `killed after ${options.timeoutSeconds}s`
            : `${seconds.toFixed(1)}s`;
        if (!options.compact || outcome !== "pass") {
          yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
          const output = Option.getOrUndefined(result)?.output.trimEnd();
          if (output) {
            yield* Console.log(options.compact ? compactStepOutput(output) : output);
          }
        }
        return { name: step.name, outcome, time };
      });
      const slots = Math.min(step.weight ?? 1, options.concurrency);
      const limited = Effect.acquireUseRelease(
        admission.withPermit(budget.take(slots)),
        () => timed,
        () => budget.release(slots),
      );
      return step.serial ? serial.withPermit(limited) : limited;
    },
    { concurrency: "unbounded" },
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", [...GIT_SAFE_ARGS, ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});

const gitGrepNullFiles = Effect.fn("checkChanged.gitGrepNullFiles")(function* (
  cwd: string,
  tokens: ReadonlyArray<string>,
) {
  if (tokens.length === 0) return [] as Array<string>;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const matched = new Set<string>();
  const pathspecs = [":(glob)**/*.test.*", ":(glob)**/*.spec.*", ":(glob)**/*.story.*"];

  // Chunk pattern flags so huge diffs never exceed OS argv limits.
  for (const tokenChunk of chunkArgv(tokens, { maxBytes: 12_000, maxItems: 80 })) {
    const grepArgs = [
      ...GIT_SAFE_ARGS,
      "grep",
      "--no-color",
      "-z",
      "-l",
      "-F",
      ...tokenChunk.flatMap((token) => ["-e", token]),
      "--",
      ...pathspecs,
    ];
    const files = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make("git", grepArgs, { cwd }));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        // git grep exits 1 when no files match; only exitCode > 1 is an actual failure.
        if (exitCode !== 0 && exitCode !== 1) {
          return yield* Effect.fail(
            `check:changed: git grep exited with ${exitCode}: ${stderr.toString().trim()}`,
          );
        }
        return exitCode === 0 ? parseNullDelimited(stdout) : [];
      }),
    );
    for (const file of files) matched.add(normalizeRepoPath(file));
  }
  return [...matched].sort();
});

export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString("utf8").split("\n").filter(Boolean)));

export const gitNullLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map(parseNullDelimited));

// Ignored files that checks read: generated sources, declarations, and env files.
const generatedInput = /(^|\/)\.(generated|astro)\//;
const declarationInput = /\.d\.ts$/;
const envInput = /(^|\/)\.env[^/]*$/;
const checkInput = new RegExp(
  `${generatedInput.source}|${declarationInput.source}|${envInput.source}`,
);
const inNodeModules = /(^|\/)node_modules\//;

const INPUT_CATEGORY_LABELS = {
  tracked: "tracked files",
  untracked: "untracked files",
  generated: "generated files",
  declarations: "declarations",
  env: "env files",
  install: "install metadata",
} as const;

type InputCategory = keyof typeof INPUT_CATEGORY_LABELS;
export type InputCategoryDigests = Readonly<Record<InputCategory, string>>;

const classifyIgnoredInput = (file: string) => {
  if (file.endsWith("/")) return "untracked" as const;
  if (generatedInput.test(file)) return "generated" as const;
  if (declarationInput.test(file)) return "declarations" as const;
  return "env" as const;
};

export const changedInputCategories = (
  before: InputCategoryDigests,
  after: InputCategoryDigests,
): ReadonlyArray<string> =>
  (Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>)
    .filter((category) => before[category] !== after[category])
    .map((category) => INPUT_CATEGORY_LABELS[category]);

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) => gitNullLines(root, ["ls-files", "-z", ...args]);
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter((file) => !inNodeModules.test(file) && (file.endsWith("/") || checkInput.test(file)))
    .sort();
});

const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/iu;

const resolveCommitSha = Effect.fn("checkChanged.resolveCommitSha")(function* (
  root: string,
  rev: string,
) {
  const trimmed = rev.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) {
    return yield* Effect.fail(
      `check:changed: invalid base ref '${rev}': ref must not be empty or start with '-'.`,
    );
  }
  const sha = (yield* git(root, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${trimmed}^{commit}`,
  ]))
    .toString("utf8")
    .trim();
  if (!COMMIT_SHA_RE.test(sha)) {
    return yield* Effect.fail(`check:changed: failed to resolve '${rev}' to a commit SHA.`);
  }
  return sha;
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  if (Option.isSome(explicitRef)) {
    const ref = explicitRef.value;
    const resolvedCommit = yield* resolveCommitSha(root, ref);
    const base = (yield* git(root, ["merge-base", "HEAD", resolvedCommit])).toString("utf8").trim();
    if (!COMMIT_SHA_RE.test(base)) {
      return yield* Effect.fail(
        `check:changed: no merge base with ${ref}. Run git fetch or pass a ref.`,
      );
    }
    const ahead = Number(
      (yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString("utf8"),
    );
    return { ref, base, ahead };
  }

  const candidates = (yield* gitLines(root, ["remote"])).map((name) => ({
    ref: name + "/main",
    rev: "refs/remotes/" + name + "/main",
  }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const resolvedCommit = yield* resolveCommitSha(root, rev).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (!resolvedCommit) continue;
    const base = yield* git(root, ["merge-base", "HEAD", resolvedCommit]).pipe(
      Effect.map((stdout) => stdout.toString("utf8").trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base || !COMMIT_SHA_RE.test(base)) continue;
    const ahead = Number(
      (yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString("utf8"),
    );
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github[/\\]scripts[/\\]/;
export const splitTests = (tests: Iterable<string>) => {
  const all = [...new Set([...tests].map(normalizeRepoPath))];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Tests that read a doc; a changed doc has no test beside it to select them.
export const docReaderTests = (files: ReadonlyArray<string>) =>
  files.includes("docs/operations/07_connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly base: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly compact: boolean;
  readonly format: boolean;
  readonly noCache: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);

  if (Option.isSome(input.ref) && Option.isSome(input.base)) {
    return yield* Effect.fail(
      "check:changed: pass either positional <ref> or --base <ref>, not both.",
    );
  }
  const explicitRef = Option.isSome(input.base) ? input.base : input.ref;

  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const timeoutSeconds = Option.getOrElse(
    yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT"),
    () => 900,
  );

  const { ref, base } = yield* comparisonBase(root, explicitRef);
  // -z + --no-renames parses spaces, quotes, and non-ASCII paths safely and lists renames as both paths.
  const changedFiles = gitNullLines(root, [
    "diff",
    "--no-color",
    "-z",
    "--name-only",
    "--no-renames",
    base,
    "--",
  ]);
  const untrackedFiles = gitNullLines(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const listChangedState = Effect.gen(function* () {
    const tracked = yield* changedFiles;
    const untracked = yield* untrackedFiles;
    return {
      tracked,
      untracked,
      all: [...new Set([...tracked, ...untracked])].sort(),
    };
  });
  let changedState = yield* listChangedState;
  let files = changedState.all;

  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return true;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);

  // Ignored generated sources, declarations, env files, and install state affect check results.
  // Hash each category separately so a post-run mismatch names which kind of input changed.
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  const hashFiles = Effect.fn("checkChanged.hashFiles")(function* (
    fileList: ReadonlyArray<string>,
    prefix?: Uint8Array,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    if (prefix) hash.update(prefix);
    for (const file of fileList) {
      hash.update(`\0${file}\0`);
      // Untracked nested repositories are listed as directories.
      const info = yield* Effect.option(fs.stat(inRoot(file)));
      if (Option.isSome(info) && info.value.type === "File") {
        hash.update(yield* fs.readFile(inRoot(file)));
      }
    }
    return hash.digest("hex");
  });
  const inputSnapshot = Effect.gen(function* () {
    const diffBytes = yield* git(root, [
      "diff",
      "--no-color",
      "--binary",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      base,
      "--",
    ]);
    // Raw bytes of changed files too: .gitattributes normalizes line endings in
    // the diff, but the formatter reads the file as it is on disk.
    const tracked = yield* hashFiles(yield* changedFiles, diffBytes);
    const ignored = yield* ignoredCheckInputs(root);
    const byCategory = {
      untracked: [...(yield* untrackedFiles)],
      generated: [] as Array<string>,
      declarations: [] as Array<string>,
      env: [] as Array<string>,
    };
    for (const file of ignored) {
      byCategory[classifyIgnoredInput(file)].push(file);
    }
    const categories: InputCategoryDigests = {
      tracked,
      untracked: yield* hashFiles(byCategory.untracked),
      generated: yield* hashFiles(byCategory.generated),
      declarations: yield* hashFiles(byCategory.declarations),
      env: yield* hashFiles(byCategory.env),
      install: yield* hashFiles(["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml"]),
    };
    const keyHash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI).
    keyHash.update(`${process.version}\0${base}\0${ci}\0`);
    for (const category of Object.keys(INPUT_CATEGORY_LABELS) as ReadonlyArray<InputCategory>) {
      keyHash.update(`${category}:${categories[category]}\0`);
    }
    return { key: keyHash.digest("hex"), categories };
  });
  let snapshot = input.noCache ? undefined : yield* inputSnapshot;
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  if (!input.noCache && snapshot !== undefined) {
    // A missing or unreadable cache is a miss, never a failure.
    const cached = yield* fs
      .readFileString(cachePath)
      .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
    if (Option.isSome(cached) && cached.value.key === snapshot.key) {
      yield* Console.log("Nothing changed since the last passing run.\n");
      for (const line of cached.value.summary) yield* Console.log(line);
      yield* Console.log("  cache: hit");
      return true;
    }
  }

  // Output is piped, so keep the colors a terminal would get.
  const env = process.stdout.isTTY ? { FORCE_COLOR: "1" } : {};
  const vp = (args: ReadonlyArray<string>, cwd = root) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [command, commandArgs] = vitePlusCommand(args, platform);
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, commandArgs, {
            cwd,
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [output, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
          { concurrency: 2 },
        );
        return { ok: exitCode === 0, output };
      }),
    ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  const runChunkedVp = Effect.fn("checkChanged.runChunkedVp")(function* (
    argChunks: ReadonlyArray<ReadonlyArray<string>>,
  ) {
    const outputs: Array<string> = [];
    for (const args of argChunks) {
      const res = yield* vp(args);
      if (res.output) outputs.push(res.output);
      if (!res.ok) return { ok: false, output: outputs.join("\n") };
    }
    return { ok: true, output: outputs.join("\n") };
  });

  const command = (name: string, args: ReadonlyArray<string>) => ({ name, run: vp(args) });

  // Format changed files before taking the cache baseline and building the check plan so any
  // concurrent edit during formatting is still checked by every step before caching.
  let preResults: Array<{
    readonly name: string;
    readonly outcome: Outcome;
    readonly time: string;
  }> = [];
  if (input.format) {
    const initialPresent = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
    if (initialPresent.length > 0) {
      const formatChunks = buildTerminatedArgChunks(
        ["fmt", "--no-error-on-unmatched-pattern"],
        initialPresent,
        { terminator: true },
      );
      const formatted = yield* runSteps([{ name: "format", run: runChunkedVp(formatChunks) }], {
        concurrency: 1,
        timeoutSeconds,
        compact: input.compact,
      });
      if (formatted.every((result) => result.outcome === "pass")) {
        if (!input.noCache) snapshot = yield* inputSnapshot;
        changedState = yield* listChangedState;
        files = changedState.all;
        if (files.length === 0) {
          yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
          return true;
        }
      } else {
        preResults = [...formatted];
      }
    }
  }

  const present = yield* Effect.filter(files, (file) => fs.exists(inRoot(file)));
  const presentSet = new Set(present.map(normalizeRepoPath));
  const code = present.filter((file) => CODE_FILE_PATTERN.test(file));
  // Retain deleted and renamed-from source paths so CC-04 selects affected sibling/importer tests.
  const allChangedCode = files.filter((file) => CODE_FILE_PATTERN.test(file));
  const changedSources = allChangedCode.filter((file) => !TEST_FILE_PATTERN.test(file));

  const packages = readWorkspace();
  const { affected, outputs } = decide(files, packages, false);
  const typecheckSurface = discoverTypecheckSurface(root);
  const typecheckPlan = resolveTypecheckPlan({
    changedFiles: files,
    presentCodeFiles: code,
    surface: typecheckSurface,
    packages,
    affectedPackages: affected,
  });
  const dynamicAliases = loadDynamicAliases(root, typecheckSurface);

  // Select changed tests (on disk), same-stem sibling tests (including deleted sources), and
  // 1-hop direct test importers across directories using dynamically loaded aliases.
  const tests = new Set<string>(code.filter((file) => TEST_FILE_PATTERN.test(file)));
  for (const sibling of selectSiblingTestsForChangedCode(root, allChangedCode)) {
    tests.add(sibling);
  }
  if (changedSources.length > 0) {
    const tokens = sourceSearchTokens(changedSources, dynamicAliases);
    const trackedCandidates = yield* gitGrepNullFiles(root, tokens);
    const barrelCandidates = selectBarrelCandidateTests(root, changedSources);
    const untrackedTestCandidates = changedState.untracked.filter(
      (file) => TEST_FILE_PATTERN.test(file) && presentSet.has(normalizeRepoPath(file)),
    );
    const candidateTestFiles = [
      ...new Set([...trackedCandidates, ...barrelCandidates, ...untrackedTestCandidates]),
    ];
    for (const importer of selectImportingTests({
      root,
      changedSourceFiles: changedSources,
      candidateTestFiles,
      aliases: dynamicAliases,
    })) {
      tests.add(importer);
    }
  }
  for (const test of docReaderTests(files)) {
    if (yield* fs.exists(inRoot(test))) tests.add(test);
  }
  // It reads files other than the ones beside it, so no changed file selects it.
  if (
    affected.includes("n9") &&
    (yield* fs.exists(inRoot("apps/server/src/provider/AgentContextBudget.test.ts")))
  ) {
    tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  }
  const { vitestTests, nodeTests } = splitTests(tests);

  // React Compiler coverage compiles every client source file, so run only the
  // changed files' cases, in one extra step: a -t filter in the main test step
  // would drop every other test. An app is skipped when the main step already
  // runs its coverage file unfiltered. File filters mirror each coverage test.
  const compilerApps = [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || tests.has(test)) return [];
    const names = changed
      .filter((file) => presentSet.has(normalizeRepoPath(file)))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });

  // knip:check cannot be scoped to a package. Any code change can leave a file,
  // export, or dependency unused (removing the last import of a helper does), so
  // it runs whenever code or a manifest changes. It reparses only what changed
  // since its last run in this checkout.
  const runKnip = files.some(
    (file) =>
      CODE_FILE_PATTERN.test(file) ||
      path.basename(file) === "package.json" ||
      file === "knip.jsonc",
  );

  // A version or dependency bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Skip when package.json changed only its `scripts` map.
  const hasDependencyConfigChange = files.some(
    (file) =>
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/mobile/deps/") ||
      file.startsWith("apps/web/deps/"),
  );
  let runPatchCheck = hasDependencyConfigChange;
  if (!runPatchCheck) {
    for (const file of files.filter((entry) => path.basename(entry) === "package.json")) {
      const baseText = yield* git(root, ["show", `${base}:${normalizeRepoPath(file)}`]).pipe(
        Effect.map((bytes) => bytes.toString("utf8")),
        Effect.orElseSucceed(() => undefined),
      );
      const currentText = yield* fs
        .readFileString(inRoot(file))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (packageManifestHasNonScriptChange(baseText, currentText)) {
        runPatchCheck = true;
        break;
      }
    }
  }

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "n9-patch-check-" });
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of yield* fs.readDirectory(inRoot(modulesDir))) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // Runs selected Vitest files in safe chunks without --passWithNoTests and verifies the
  // JSON report so 0-test files, 100%-skipped files, or unmatched filters fail loudly (CC-02).
  const runVerifiedVitest = Effect.fn("checkChanged.runVerifiedVitest")(function* (
    selectedFiles: ReadonlyArray<string>,
    extraArgs: ReadonlyArray<string> = [],
  ) {
    const chunks = chunkArgv(selectedFiles);
    const outputs: Array<string> = [];
    for (const chunk of chunks) {
      const chunkResult = yield* Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-vitest-report-" });
          const reportPath = path.join(tempDir, "report.json");
          const args = [
            "test",
            "run",
            "--reporter=default",
            "--reporter=json",
            `--outputFile.json=${reportPath}`,
            ...extraArgs,
            ...chunk.map(safePositionalPath),
          ];
          const res = yield* vp(args);
          if (!res.ok) return res;
          const reportText = yield* fs.readFileString(reportPath).pipe(Effect.option);
          if (Option.isNone(reportText)) {
            return {
              ok: false,
              output:
                `${res.output}\ncheck:changed: Vitest exited 0 without writing JSON report for ` +
                chunk.join(", "),
            };
          }
          const verified = verifyVitestJsonReport(reportText.value, chunk, root);
          if (!verified.ok) {
            return {
              ok: false,
              output:
                `${res.output}\ncheck:changed: Vitest verification failed:\n` +
                verified.errors.map((err) => `  - ${err}`).join("\n"),
            };
          }
          return res;
        }),
      ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));
      if (chunkResult.output) outputs.push(chunkResult.output);
      if (!chunkResult.ok) return { ok: false, output: outputs.join("\n") };
    }
    return { ok: true, output: outputs.join("\n") };
  });

  // CI's Lint job checks that generated GraphQL operations match their sources.
  const graphql = [
    "apps/server",
    "packages/issue-tracker-linear",
    "packages/source-control-github",
  ].filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  // CI's Lint job checks the GT catalogs, which gt generates from these apps and the
  // packages they depend on.
  const runI18n = ["@n9tools/desktop", "@n9tools/mobile", "@n9tools/web"].some((app) =>
    affected.includes(app),
  );
  const effectiveCheckPaths =
    !typecheckPlan.runWorkspaceWide &&
    typecheckPlan.checkPaths.length === 0 &&
    typecheckPlan.runAstroCheck
      ? typecheckPlan.matchedProjectDirs
      : typecheckPlan.checkPaths;
  const runTypeAndLint =
    allChangedCode.length > 0 ||
    affected.length > 0 ||
    typecheckPlan.runWorkspaceWide ||
    effectiveCheckPaths.length > 0;
  const checkArgChunks =
    typecheckPlan.runWorkspaceWide || effectiveCheckPaths.length === 0
      ? [["exec", "effect-tsgo", "vp", "check", "--no-fmt", "--no-error-on-unmatched-pattern"]]
      : buildTerminatedArgChunks(
          ["exec", "effect-tsgo", "vp", "check", "--no-fmt", "--no-error-on-unmatched-pattern"],
          effectiveCheckPaths,
          { terminator: true },
        );
  const formatCheckChunks = buildTerminatedArgChunks(
    ["fmt", "--check", "--no-error-on-unmatched-pattern"],
    present,
    { terminator: true },
  );
  const nodeTestChunks = buildTerminatedArgChunks(["exec", "node", "--test"], nodeTests, {
    terminator: true,
  });
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);
  const compilerRuns = compilerApps.flatMap((app) =>
    chunkRegexAlternation(app.pattern).map((pattern) => ({
      test: app.test,
      pattern,
    })),
  );
  const runVerifiedCompilerChecks = Effect.fn("checkChanged.runVerifiedCompilerChecks")(
    function* () {
      const outputs: Array<string> = [];
      for (const item of compilerRuns) {
        const res = yield* runVerifiedVitest([item.test], [`-t=${item.pattern}`]);
        if (res.output) outputs.push(res.output);
        if (!res.ok) return { ok: false, output: outputs.join("\n") };
      }
      return { ok: true, output: outputs.join("\n") };
    },
  );

  const runCodeQuality = runCodeQualityChangedForBase({
    root,
    base,
    trackedChangedFiles: changedState.tracked,
    untrackedFiles: changedState.untracked,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.map((result) => ({ ok: result.ok, output: formatCodeQualityReport(result) })),
    Effect.catch((message) => Effect.succeed({ ok: false, output: String(message) })),
  );

  const steps: Array<Step<never>> = [
    ...(runPatchCheck ? [{ name: "unused patches", run: checkPatches }] : []),
    ...(preResults.length === 0 && formatCheckChunks.length > 0
      ? [{ name: "format", run: runChunkedVp(formatCheckChunks) }]
      : []),
    ...(runTypeAndLint
      ? [
          {
            // Lint rules, type errors and the Effect rules, which only this build of Oxlint has.
            name: "check",
            run: runChunkedVp(checkArgChunks),
            weight: concurrency,
          },
        ]
      : []),
    ...(allChangedCode.length > 0 ? [{ name: "code quality", run: runCodeQuality }] : []),
    ...(runKnip ? [command("knip", ["run", "knip:check"])] : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    ...(runI18n ? [command("i18n", ["run", "i18n:check"])] : []),
    ...(typecheckPlan.runAstroCheck
      ? [command("astro check", ["run", "--filter", "@n9tools/marketing", "typecheck"])]
      : []),
    // From the repo root, the root vite.config.ts hands each file to its package's config.
    ...(vitestTests.length > 0
      ? [
          {
            name: `test (${vitestTests.length} files)`,
            run: runVerifiedVitest(vitestTests),
            serial: true,
          },
        ]
      : []),
    ...(nodeTestChunks.length > 0
      ? [{ name: `node --test (${nodeTests.length} files)`, run: runChunkedVp(nodeTestChunks) }]
      : []),
    ...(compilerRuns.length > 0
      ? [
          {
            name: `react compiler (${compilerFiles} files)`,
            run: runVerifiedCompilerChecks(),
            serial: true,
          },
        ]
      : []),
  ];

  const results = [
    ...preResults,
    ...(yield* runSteps(steps, { concurrency, timeoutSeconds, compact: input.compact })),
  ];

  const summary = ["check:changed summary"];
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
  }
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      `  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. ` +
        "Raise --timeout or lower --concurrency.",
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "computer use native tests": outputs.computer_use,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (!runPatchCheck) summary.push("  unused patch check skipped: no dependency files changed");
  if (!runKnip) summary.push("  knip skipped: no code or manifest changed");
  yield* Console.log(`\n${summary.join("\n")}`);

  if (results.some((result) => result.outcome !== "pass")) return false;
  if (input.noCache || snapshot === undefined) {
    yield* Console.log("  cache: bypassed (--no-cache)");
    return true;
  }
  // Recompute after a passing run so edits made during it are never cached as passing.
  const after = yield* inputSnapshot;
  if (after.key !== snapshot.key) {
    const changed = changedInputCategories(snapshot.categories, after.categories);
    yield* Console.log(`  pass not cached: ${changed.join(", ")} changed during the run`);
    return true;
  }
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  const cachedOk = yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key: snapshot.key, summary }));
    yield* fs.rename(temp, cachePath);
    return true;
  }).pipe(
    Effect.catch((error) =>
      Console.warn(`  pass not cached: ${error.message}`).pipe(Effect.as(false)),
    ),
  );
  if (cachedOk) yield* Console.log("  cache: updated");
  return true;
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    base: Flag.String("base").pipe(
      Flag.withDescription("Compare against the merge base with this ref (alias for <ref>)."),
      Flag.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers; also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900.",
      ),
      Flag.optional,
    ),
    compact: Flag.Boolean("compact").pipe(
      Flag.withDescription(
        "Print step output only for failing or timed-out steps, plus the summary and cache status.",
      ),
      Flag.withDefault(false),
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription(
        "Format changed files before running checks (opt-in; default is read-only).",
      ),
      Flag.withDefault(false),
    ),
    noCache: Flag.Boolean("no-cache").pipe(
      Flag.withDescription("Skip reading and writing the passing-run cache."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
