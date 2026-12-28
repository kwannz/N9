// 职责：回答“这个文件夹自带的 Agent 配置能不能加载”，是会话、文本生成和界面询问共用的唯一判断。
// 边界：只读。信任写在机主的 Git 全局配置里，由 FolderTrustWrites 记录，只有真人会话的 RPC 能导入它。
// 不变量：判断不了一律按未信任；拒绝优先于外层文件夹的信任；工作树只有在主仓库也登记了它时，才沿用主仓库的信任。
import type { FolderTrust as FolderTrustView } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  coveringTrustEntry,
  parseConfigEntries,
  TRUSTED_REPOSITORY_KEY,
} from "../vcs/repositoryPrograms.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeProjectAgentFiles } from "./projectAgentFiles.ts";

export class FolderTrust extends Context.Service<
  FolderTrust,
  {
    readonly read: (cwd: string) => Effect.Effect<FolderTrustView>;
    /** Whether `driver` may run here as in any folder: nothing for it to load, or trusted. */
    readonly isTrusted: (cwd: string, driver: string) => Effect.Effect<boolean>;
    /**
     * Marks a checkout that brings someone else's commits, such as a pull request from a fork: it
     * no longer shares its main repository's answer and is asked about by itself. Only ever takes
     * trust away, so any code may call it.
     */
    readonly keepSeparate: (checkout: string) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("n9/workspace/FolderTrust") {}

export const isTrustedState = (state: FolderTrustView["state"]) =>
  state === "trusted" || state === "in-use";

/**
 * Whether an answer for `answered` can change another folder's trust: it is that folder's own, as
 * for a worktree kept elsewhere, or a wider one around it.
 */
export const answerCovers = (
  answered: string,
  { folder }: Pick<FolderTrustView, "folder">,
  separator: string,
) => folder === answered || folder.startsWith(answered + separator);

const Fingerprints = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeFingerprints = Schema.encodeEffect(Fingerprints);

/** The folder a decision is about, and the owner's Git setting that holds a "yes". */
export const makeTrustLocator = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const home = yield* HostProcess.HomeDirectory;

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
  const readText = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));

  /** The main checkout of the repository `checkout` is a worktree of, or undefined. */
  const mainCheckout = Effect.fnUntraced(function* (checkout: string) {
    const linked = /^gitdir: ([^]+?)[\r\n]*$/.exec(
      yield* readText(path.join(checkout, ".git")),
    )?.[1];
    if (linked === undefined) return undefined;
    const gitDir = yield* realPath(path.resolve(checkout, linked));
    const common = (yield* readText(path.join(gitDir, "commondir"))).trim();
    if (common === "") return undefined;
    const commonDir = yield* realPath(path.resolve(gitDir, common));
    // Any folder can hold a `.git` file naming someone else's repository. Only that repository's
    // own record of the worktree proves the folder belongs to it.
    const recorded = (yield* readText(path.join(gitDir, "gitdir"))).trim();
    if (path.dirname(gitDir) !== path.join(commonDir, "worktrees") || recorded === "")
      return undefined;
    if ((yield* realPath(path.dirname(path.resolve(gitDir, recorded)))) !== checkout)
      return undefined;
    return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
  });

  const locate = Effect.fn("FolderTrust.locate")(function* (cwd: string) {
    const start = yield* realPath(cwd);
    let checkout = start;
    const homeReal = yield* realPath(home);
    for (let level = start; ; level = path.dirname(level)) {
      // A home folder kept in Git is not the repository of everything below it.
      if (level === homeReal && level !== start) break;
      const found = yield* fileSystem
        .exists(path.join(level, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (found) {
        checkout = level;
        break;
      }
      if (level === path.dirname(level)) break;
    }
    return { cwd: start, checkout, folder: (yield* mainCheckout(checkout)) ?? checkout };
  });

  const ownerEntries = vcs
    .run({
      operation: "FolderTrust.read",
      command: "git",
      cwd: home,
      args: ["config", "--includes", "--null", "--show-scope", "--get-regexp", TRUSTED_KEY_PATTERN],
      allowNonZeroExit: true,
    })
    .pipe(
      Effect.map(({ stdout }) => parseConfigEntries(stdout)),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read which folders are trusted.", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );

  const coveredBy = (located: { readonly checkout: string; readonly folder: string }) =>
    ownerEntries.pipe(
      Effect.flatMap((entries) =>
        coveringTrustEntry(entries, [located.folder, located.checkout], path.sep, realPath),
      ),
    );

  return { locate, ownerEntries, coveredBy, realPath, home };
});

const TRUSTED_KEY_PATTERN = `^${TRUSTED_REPOSITORY_KEY.toLowerCase().replaceAll(".", "\\.")}$`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const locator = yield* makeTrustLocator;
  const agentFiles = yield* makeProjectAgentFiles;

  const findRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      state: Schema.Literals(["undecided", "trusted", "declined", "in-use"]),
      files: Schema.NullOr(Fingerprints),
      separateFrom: Schema.NullOr(Schema.String),
    }),
    execute: (folder) =>
      sql`
        SELECT state, files, separate_from AS "separateFrom" FROM folder_trust
        WHERE folder = ${folder}
      `,
  });
  const rowOf = (folder: string) =>
    findRow(folder).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read a folder's trust.", { cause }).pipe(
          Effect.as({ state: "declined", files: null, separateFrom: null } as const),
        ),
      ),
    );

  /**
   * The upgrade registered folders whose own settings agents were already loading. What they held
   * at the first start that could read them stays usable; a file added or changed later needs an
   * answer. A folder on a drive that is away keeps its registration for the next start, so
   * settings swapped before it returns count as the ones it had.
   */
  const recordInUse = Effect.gen(function* () {
    const pending = yield* sql<{ readonly folder: string }>`
      SELECT folder FROM folder_trust WHERE state = 'in-use' AND files IS NULL
    `;
    for (const { folder: registered } of pending) {
      if (!(yield* fileSystem.exists(registered).pipe(Effect.orElseSucceed(() => false)))) continue;
      const located = yield* locator.locate(registered);
      const prints = yield* agentFiles.fingerprint(
        located.checkout,
        yield* agentFiles.list(located.cwd),
      );
      if (prints === null) continue;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM folder_trust WHERE folder = ${registered} AND files IS NULL`;
          // An empty folder has nothing to keep, and is asked about like a new one.
          if (prints.length === 0) return;
          const known = yield* findRow(located.folder);
          if (Option.isSome(known) && known.value.state !== "in-use") return;
          const all = new Set([
            ...(Option.isSome(known) ? (known.value.files ?? []) : []),
            ...prints,
          ]);
          yield* sql`
            INSERT INTO folder_trust (folder, state, files)
            VALUES (${located.folder}, 'in-use', ${yield* encodeFingerprints([...all])})
            ON CONFLICT (folder) DO UPDATE SET files = excluded.files
          `;
        }),
      );
    }
  }).pipe(
    // One folder at a time and one limit for all: an unreachable drive holds a file thread for as
    // long as it hangs, and the server starts behind this. The rest waits for the next start.
    Effect.timeoutOption("5 seconds"),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the folders agents already used.", cause),
    ),
  );
  const inUseRecorded = yield* Effect.cached(recordInUse);
  yield* Effect.forkScoped(inUseRecorded);

  const readOne = Effect.fnUntraced(function* (cwd: string) {
    const located = yield* locator.locate(cwd);
    const files = yield* agentFiles.list(located.cwd);
    const own = yield* rowOf(located.checkout);
    const separate = own !== undefined && own.separateFrom !== null;
    const folder = separate ? located.checkout : located.folder;
    const view = (state: FolderTrustView["state"]): FolderTrustView => ({
      folder,
      state,
      files: files.map(({ path, drivers }) => ({ path, drivers })),
    });
    const row = separate ? own : yield* rowOf(folder);
    if (row?.state === "declined") return view("declined");
    const covering = yield* locator.coveredBy(located);
    if (covering !== undefined && (!separate || covering.value === "*")) return view("trusted");
    if (row === undefined || row.state === "undecided") return view("undecided");
    if (row.state === "trusted") return view(separate ? "trusted" : "undecided");
    // Not recorded yet, or nothing to load now: a file that appears later must not be loaded.
    if (row.files === null || files.length === 0) return view("undecided");
    const known = new Set(row.files);
    const prints = yield* agentFiles.fingerprint(located.checkout, files);
    return view(prints?.every((print) => known.has(print)) === true ? "in-use" : "undecided");
  });

  const separateCheckoutsOf = (folder: string) =>
    sql<{ readonly folder: string }>`
      SELECT folder FROM folder_trust WHERE separate_from = ${folder} ORDER BY folder
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.filter(rows, (row) =>
          fileSystem.exists(row.folder).pipe(Effect.orElseSucceed(() => false)),
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not list the checkouts with an answer of their own.", {
          cause,
        }).pipe(Effect.as([])),
      ),
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => readOne(row.folder))),
    );

  const read = Effect.fn("FolderTrust.read")(function* (cwd: string) {
    yield* inUseRecorded;
    const own = yield* readOne(cwd);
    const separateCheckouts = yield* separateCheckoutsOf(own.folder);
    return separateCheckouts.length === 0 ? own : { ...own, separateCheckouts };
  });

  return FolderTrust.of({
    read,
    keepSeparate: Effect.fn("FolderTrust.keepSeparate")(function* (checkout) {
      const located = yield* locator.locate(checkout);
      yield* sql`
        INSERT INTO folder_trust (folder, state, separate_from)
        VALUES (${located.checkout}, 'undecided', ${located.folder})
        ON CONFLICT (folder) DO UPDATE SET
          state = CASE WHEN separate_from IS NULL THEN 'undecided' ELSE state END,
          files = NULL,
          separate_from = excluded.separate_from
      `;
    }),
    isTrusted: Effect.fn("FolderTrust.isTrusted")(function* (cwd, driver) {
      const { state, files } = yield* read(cwd);
      return isTrustedState(state) || !files.some(({ drivers }) => drivers.includes(driver));
    }),
  });
});

export const layer = Layer.effect(FolderTrust, make).pipe(Layer.provide(VcsProcess.layer));
