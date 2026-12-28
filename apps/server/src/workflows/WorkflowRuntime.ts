// Workflows in the running server: files in one folder define some, and the folder can change
// while the server runs; built-in definitions ship with it, and a file may not take one's name
// and version. A file that loads replaces what it defined before; one that does not keeps its
// last good version running. With no definitions there is no engine, unless runs are kept.
import * as NodeAsyncHooks from "node:async_hooks";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the CommonJS cache is cleared in the same tick as the import.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import {
  CommandId,
  ProjectId,
  type ProjectScript,
  ThreadId,
  type WorkflowDefinitionChangeResult,
  type WorkflowDefinitionFiles,
  type WorkflowDefinitionProblem,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import { randomUuidV4 } from "@n9tools/provider-core/server/randomUuid";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { watchDirectoryPath } from "../watchDirectoryReplacements.ts";
import { engineTag, text, type WorkflowDefinition } from "./workflow.ts";
import type * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import * as Workflows from "./Workflows.ts";

/** A folder of definition files, or one file, in place of the folder in the N9 home. */
const definitionsOverride = Config.String("N9CODE_WORKFLOWS").pipe(Config.option);

// An editor saves in several writes, and a save from here is followed by its own file event.
const RELOAD_SETTLE = "300 millis";
// How often a change held back by unfinished runs, or an engine that did not start, is tried
// again, so it goes in once the runs end or the failure clears.
const HELD_RETRY = "15 seconds";
// A folder that could not be listed is looked at again, since no file event may follow.
const LIST_RETRY = "30 seconds";
// A leading dot is how a file is kept out: a draft being checked, an editor's swap file.
// One name in the folder, never a path: the name is also the key a save and a removal go by.
const DEFINITION_FILE = /^[A-Za-z0-9_][\w.-]*\.(ts|mts|js|mjs)$/;
const NAMING =
  "Name the file with letters, digits, dashes, underscores and dots, ending in .ts: for example release.ts.";
// The file name the built-in definitions read as. It is no file name: `<` keeps a user file from
// ever taking this key in the definitions the runtime keeps.
const BUILTIN_FILE = "<built-in>";

export class WorkflowDefinitionsLoadError extends Schema.TaggedError<WorkflowDefinitionsLoadError>()(
  "WorkflowDefinitionsLoadError",
  { module: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not load workflow definitions from ${this.module}.`;
  }
}

/** The definition files of this server, for a person to read and change. */
export class WorkflowDefinitions extends Context.Service<
  WorkflowDefinitions,
  {
    /** The definitions as they are now, the built-ins first, and what is wrong with them. */
    readonly read: Effect.Effect<WorkflowDefinitionFiles>;
    /**
     * Verify `source` as the file `name`, and when nothing is wrong write it and run it from now
     * on. A file that was written can still fail to run, and then says why.
     */
    readonly save: (name: string, source: string) => Effect.Effect<WorkflowDefinitionChangeResult>;
    /** Take a file away, unless runs still need what it defines. */
    readonly remove: (name: string) => Effect.Effect<WorkflowDefinitionChangeResult>;
  }
>()("n9/workflows/WorkflowRuntime/WorkflowDefinitions") {}

const isDefinition = (value: unknown): value is WorkflowDefinition =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as WorkflowDefinition).name === "string" &&
  // A run stores its version in an INTEGER column and resolves by the highest one; NaN,
  // Infinity and fractions are not versions and must not register.
  Number.isInteger((value as WorkflowDefinition).version) &&
  typeof (value as WorkflowDefinition).body === "function" &&
  // The engine walks these at start, and a file can export an object that only looks like one.
  Array.isArray((value as WorkflowDefinition).triggers) &&
  Array.isArray((value as WorkflowDefinition).resumeAfter) &&
  typeof (value as WorkflowDefinition).asks === "object" &&
  (value as WorkflowDefinition).asks !== null;

// The API is handed to a file as globals, which the whole process shares, so files load one at
// a time. A load that was given up on still runs, so `N9.workflow` registers with the load whose
// code calls it, and with none once that load is over.
const loading = Semaphore.makeUnsafe(1);
// A file whose top-level code never settles would otherwise hold every later load. Real time,
// since importing a module is.
const LOAD_DEADLINE_MS = 20_000;

interface Evaluation {
  readonly registered: Array<unknown>;
  open: boolean;
}
const evaluating = new NodeAsyncHooks.AsyncLocalStorage<Evaluation>();
// Counts loads across runtimes: one started again would otherwise get back the modules of the last.
let loads = 0;
const required = NodeModule.createRequire(import.meta.url);

// A load's `?n` reaches only the file itself, so a file it imports would keep its first version.
// Packages keep theirs: they do not change while the server runs.
let reloadingImports: NodeModule.ModuleHooks | undefined;
/** The local files each load imported or failed to find, by its `?n`, so a rescan sees a helper change. */
const importsOf = new Map<string, Set<string>>();
const reloadImports = () => {
  reloadingImports ??= NodeModule.registerHooks({
    resolve(specifier, context, next) {
      const load = context.parentURL?.startsWith("file:")
        ? /\?\d+$/.exec(context.parentURL)?.[0]
        : undefined;
      let resolved: ReturnType<typeof next>;
      try {
        resolved = next(specifier, context);
      } catch (error) {
        // A local file not created yet: kept with the rest, so creating it reaches the rescan.
        if (load !== undefined && /^\.{0,2}\//.test(specifier)) {
          importsOf.get(load)?.add(NodeURL.fileURLToPath(new URL(specifier, context.parentURL)));
        }
        throw error;
      }
      if (
        load === undefined ||
        !resolved.url.startsWith("file:") ||
        resolved.url.includes("?") ||
        resolved.url.includes("/node_modules/")
      ) {
        return resolved;
      }
      importsOf.get(load)?.add(NodeURL.fileURLToPath(resolved.url));
      return { ...resolved, url: resolved.url + load };
    },
  });
};

/** A file with no `import` or `export` loads as CommonJS, which Node keeps by path, not address. */
const forget = (file: string) => {
  delete required.cache[file];
  try {
    delete required.cache[NodeFS.realpathSync(file)];
  } catch {
    // Gone already, so nothing can be kept under its real path either.
  }
};

const within = <A>(work: Promise<A>, ms: number): Promise<A | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- an import runs on real time, not a test clock.
    timer = setTimeout(resolve, ms, undefined);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

const evaluate = async (url: string, evaluation: Evaluation): Promise<ReadonlyArray<unknown>> => {
  const api = await import("./api.ts");
  const { Duration, Effect: effect, Option: option, Schedule, Schema: schema, ...n9 } = api;
  const workflow = ((...input: Parameters<typeof api.workflow>) => {
    const current = evaluating.getStore();
    if (current === undefined || !current.open) {
      throw new Error(
        "N9.workflow was called after its file finished loading. Call it at the top of the file.",
      );
    }
    const definition = api.workflow(...input);
    current.registered.push(definition);
    return definition;
  }) as typeof api.workflow;
  Object.assign(globalThis, {
    N9: { ...n9, workflow },
    Effect: effect,
    Schema: schema,
    Option: option,
    Duration,
    Schedule,
  });
  const loaded = (await evaluating.run(evaluation, () => import(url))) as {
    readonly default?: unknown;
    "module.exports"?: unknown;
  };
  // A file with no `import` or `export` loads as CommonJS, whose default is its `module.exports`:
  // an empty object unless the file set one, which says nothing about what it defines.
  const commonJs = "module.exports" in loaded;
  const exported =
    commonJs &&
    typeof loaded.default === "object" &&
    loaded.default !== null &&
    !Array.isArray(loaded.default) &&
    Object.keys(loaded.default).length === 0
      ? undefined
      : loaded.default;
  // One workflow exported by itself is as good as a list of one.
  const listed =
    exported === undefined
      ? []
      : Array.isArray(exported)
        ? exported
        : isDefinition(exported)
          ? [exported]
          : undefined;
  if (listed === undefined) {
    throw new Error(
      "The default export is not a workflow or a list of them. Call N9.workflow(…), or export what it returned.",
    );
  }
  return [...new Set([...evaluation.registered, ...listed])];
};

/**
 * The workflows a file defines: every `N9.workflow(…)` it calls, and any list it exports.
 * `load` tells one loading of a file from the next: Node keeps a module by its address, so the
 * same address would give back the file as it was the first time. `imports` collects the local
 * files it imported, including ones it could not find.
 */
export const loadDefinitions = Effect.fn("WorkflowRuntime.loadDefinitions")(function* (
  module: string,
  load = 0,
  imports = new Set<string>(),
  deadlineMs = LOAD_DEADLINE_MS,
) {
  const path = yield* Path.Path;
  const file = path.resolve(module);
  const url = NodeURL.pathToFileURL(file).href + (load === 0 ? "" : `?${load}`);
  const definitions = yield* Effect.tryPromise({
    try: () => {
      const evaluation: Evaluation = { registered: [], open: true };
      forget(file);
      reloadImports();
      importsOf.set(`?${load}`, imports);
      return within(evaluate(url, evaluation), deadlineMs).finally(() => {
        evaluation.open = false;
        importsOf.delete(`?${load}`);
        forget(file);
      });
    },
    catch: (cause) => new WorkflowDefinitionsLoadError({ module, cause }),
  }).pipe(loading.withPermits(1));
  if (definitions === undefined) {
    return yield* new WorkflowDefinitionsLoadError({
      module,
      cause: `It did not finish loading within ${deadlineMs / 1000} seconds. Something at the top of the file waits for good.`,
    });
  }
  if (!definitions.every(isDefinition)) {
    return yield* new WorkflowDefinitionsLoadError({
      module,
      cause: "Something it exports is not a workflow. Export only what `N9.workflow` returned.",
    });
  }
  return definitions;
});

/** What a load error says, with the line of `file` it points at when it names one. */
const loadProblem = (
  error: WorkflowDefinitionsLoadError,
  loadedFrom: string,
  file: string,
): WorkflowDefinitionProblem => {
  const cause = error.cause;
  const stack = cause instanceof Error ? (cause.stack ?? "") : "";
  const name = loadedFrom.split(/[\\/]/).at(-1) ?? loadedFrom;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Node names the place as `file:///…/name.ts:12` or `…/name.ts:12:5`, with a `?n` when reloaded.
  const match = new RegExp(`(?:^|[\\\\/])${escaped}(?:\\?\\d+)?:(\\d+)`).exec(stack);
  const line = match === null ? undefined : Number(match[1]);
  return { message: text(cause), file, ...(line === undefined ? {} : { line }) };
};

/**
 * What is wrong between files that each loaded, given the runs that have not ended, with the
 * files that could each be the cause.
 */
const definitionProblems = (
  files: ReadonlyArray<{
    readonly name: string;
    readonly definitions: ReadonlyArray<WorkflowDefinition>;
  }>,
  unfinished: ReadonlyArray<{ readonly workflow: string; readonly version: number }>,
  before: ReadonlyMap<string, ReadonlyArray<WorkflowDefinition>> = new Map(),
): ReadonlyArray<{
  readonly problem: WorkflowDefinitionProblem;
  readonly files: ReadonlyArray<string>;
  readonly clash: boolean;
}> => {
  const where = new Map<string, Array<string>>();
  for (const file of files) {
    for (const definition of file.definitions) {
      where.set(engineTag(definition), [...(where.get(engineTag(definition)) ?? []), file.name]);
    }
  }
  // A built-in's name is reserved at every version: a name-only start resolves the newest
  // version, so a same-named file would otherwise take the built-in's place (I11). Only the
  // tag is a clash within user files, where a higher version is how a workflow is replaced.
  const shippedNames = new Set<string>();
  for (const file of files) {
    if (file.name !== BUILTIN_FILE) continue;
    for (const definition of file.definitions) shippedNames.add(definition.name);
  }
  const redefined = new Map<string, Array<string>>();
  for (const file of files) {
    if (file.name === BUILTIN_FILE) continue;
    for (const definition of file.definitions) {
      if (!shippedNames.has(definition.name)) continue;
      redefined.set(definition.name, [...(redefined.get(definition.name) ?? []), file.name]);
    }
  }
  const waiting = new Map<string, number>();
  for (const run of unfinished) {
    const tag = engineTag({ name: run.workflow, version: run.version });
    if (!where.has(tag)) waiting.set(tag, (waiting.get(tag) ?? 0) + 1);
  }
  return [
    ...[...where]
      .filter(([, names]) => names.length > 1)
      .map(([tag, names]) => ({
        problem: {
          message: `${tag} is defined twice, in ${[...new Set(names)].join(" and ")}. A workflow's name and version name one body.`,
        },
        files: [...new Set(names)],
        clash: true,
      })),
    ...[...redefined].map(([workflowName, names]) => ({
      problem: {
        message: `${workflowName} is a built-in workflow name; a file may not define it at any version. Rename the workflow.`,
      },
      files: [BUILTIN_FILE, ...new Set(names)],
      clash: true,
    })),
    ...[...waiting].map(([tag, runs]) => ({
      problem: {
        message: `${tag} is no longer defined, and ${runs} of its runs ${runs === 1 ? "has" : "have"} not ended. Keep that version until they end, or cancel them first.`,
      },
      files: [...before]
        .filter(([, definitions]) =>
          definitions.some((definition) => engineTag(definition) === tag),
        )
        .map(([name]) => name),
      clash: false,
    })),
  ];
};

/**
 * `engine` gives the layer that runs a set of definitions. It is asked for only once there is
 * something to run or `kept` says there are runs to read, since the engine's modules are not worth
 * loading for nothing. `where` is the folder of definition files, or one file. `builtin` are the
 * definitions shipped with the product: they run like a file that no change can take away.
 */
export const make = Effect.fn("WorkflowRuntime.make")(function* <E, R>(
  engine: Effect.Effect<
    (definitions: ReadonlyArray<WorkflowDefinition>) => Layer.Layer<Workflows.Workflows, E, R>
  >,
  where: string,
  kept: Effect.Effect<boolean>,
  builtin: ReadonlyArray<WorkflowDefinition> = [],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.resolve(where);
  const single = DEFINITION_FILE.test(path.basename(target));
  const directory = single ? path.dirname(target) : target;
  yield* Effect.ignore(fileSystem.makeDirectory(directory, { recursive: true }));
  const outer = yield* Scope.Scope;
  const services = yield* Effect.context<R | Path.Path>();

  // One reload at a time, and callers during one wait for the engine that comes out of it.
  const lock = yield* Semaphore.make(1);
  let ready = Deferred.makeUnsafe<Workflows.Workflows["Service"]>();
  let engineScope: Scope.Closeable | undefined;
  let running: ReadonlyArray<WorkflowDefinition> = [];
  let imported = false;
  /** Each file and its local imports as last looked at, so one that did not change is not loaded again. */
  const seen = new Map<string, string>();
  /** The local files each file imported when it last loaded. */
  const helpers = new Map<string, ReadonlyArray<string>>();
  const snapshot = (source: string, files: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(files, (file) =>
        fileSystem.readFileString(file).pipe(Effect.option, Effect.map(Option.getOrNull)),
      ),
      (contents) => JSON.stringify([source, ...files.map((file, at) => [file, contents[at]])]),
    );
  /**
   * The last version of each file that loaded, which runs while a newer one does not, and the
   * built-in definitions as the file no change may touch.
   */
  const good = new Map<string, ReadonlyArray<WorkflowDefinition>>(
    builtin.length === 0 ? [] : [[BUILTIN_FILE, builtin] as const],
  );
  /** Files that loaded or went away since, kept apart until the change as a whole is taken. */
  const pending = new Map<string, ReadonlyArray<WorkflowDefinition> | null>();
  const broken = new Map<string, WorkflowDefinitionProblem>();
  /** Files whose change clashes with another file or drops what a run needs, and why. */
  const held = new Map<string, Array<WorkflowDefinitionProblem>>();
  let between: ReadonlyArray<WorkflowDefinitionProblem> = [];
  /** Code files in the folder that are not loaded because of their name. */
  let misnamed: ReadonlyArray<WorkflowDefinitionProblem> = [];
  let retrying = false;
  let unstarted = false;
  const state = yield* SubscriptionRef.make<{ revision: number; problem: string | null }>({
    revision: 0,
    problem: null,
  });
  const told = (problem: WorkflowDefinitionProblem) =>
    problem.file === undefined ? problem.message : `${problem.file}: ${problem.message}`;
  const report = Effect.suspend(() => {
    const problems = [...broken.values(), ...[...held.values()].flat(), ...misnamed, ...between];
    return SubscriptionRef.update(state, (current) => ({
      revision: current.revision + 1,
      problem: problems.length === 0 ? null : problems.map(told).join("\n"),
    }));
  });

  const directoryMissing = yield* Ref.make(false);
  /** Every name in the folder, or the one file. */
  const entries = Effect.gen(function* () {
    // A folder that is not there yet is empty. One that cannot be read just now is not: it
    // fails, and what was loaded stays.
    if (!(yield* fileSystem.exists(directory))) {
      yield* Ref.set(directoryMissing, true);
      return [];
    }
    if (single) {
      return (yield* fileSystem.exists(target)) ? [path.basename(target)] : [];
    }
    return (yield* fileSystem.readDirectory(directory)).toSorted();
  });
  const definitionNames = (all: ReadonlyArray<string>) =>
    all.filter((entry) => DEFINITION_FILE.test(entry));
  const names = Effect.map(entries, definitionNames);

  /** A fresh engine for these definitions in its own scope, or the failure that stopped it. */
  const build = Effect.fn("WorkflowRuntime.build")(function* (
    definitions: ReadonlyArray<WorkflowDefinition>,
  ) {
    const scope = yield* Scope.fork(outer);
    const layerEngine = yield* engine;
    imported = true;
    const built = yield* Effect.suspend(() =>
      Layer.buildWithScope(layerEngine(definitions), scope),
    ).pipe(Effect.provideContext(services), Effect.exit);
    if (Exit.isFailure(built)) yield* Scope.close(scope, Exit.void);
    else engineScope = scope;
    return built;
  });

  const boot = Effect.fn("WorkflowRuntime.boot")(
    function* (definitions: ReadonlyArray<WorkflowDefinition>) {
      const next = Deferred.makeUnsafe<Workflows.Workflows["Service"]>();
      ready = next;
      const previous = running;
      if (engineScope !== undefined) yield* Scope.close(engineScope, Exit.void);
      engineScope = undefined;
      running = [];
      if (definitions.length === 0 && !imported && !(yield* kept)) {
        yield* Deferred.succeed(next, Workflows.disabled);
        return null;
      }
      const built = yield* build(definitions);
      if (Exit.isSuccess(built)) {
        running = definitions;
        yield* Deferred.succeed(next, Context.get(built.value, Workflows.Workflows));
        if (definitions.length > 0) {
          yield* Effect.logInfo("Workflows registered", {
            directory,
            workflows: definitions.map(engineTag),
          });
        }
        return null;
      }
      // What ran before comes back, so definitions that cannot start take nothing down.
      const restored = yield* build(previous);
      if (Exit.isSuccess(restored)) {
        running = previous;
        yield* Deferred.succeed(next, Context.get(restored.value, Workflows.Workflows));
      } else {
        // Nobody may be left waiting on an engine that never came up.
        yield* Deferred.succeed(next, Workflows.disabled);
      }
      return `The workflow engine did not start: ${text(Cause.squash(built.cause))}`;
    },
    // Once `ready` is replaced it must be settled, or every caller waits on it for good.
    Effect.uninterruptible,
  );

  // With no engine up no run can move, so the runs last seen still need their versions.
  let lastUnfinished: Effect.Success<Workflows.Workflows["Service"]["unfinished"]> = [];
  const unfinished = Effect.suspend(() =>
    running.length === 0
      ? Effect.succeed(lastUnfinished)
      : Effect.flatMap(Deferred.await(ready), (service) => service.unfinished).pipe(
          Effect.tap((runs) =>
            Effect.sync(() => {
              lastUnfinished = runs;
            }),
          ),
        ),
  );
  /** The workflows the file at `from` defines, or what is wrong with it as the file `name`. */
  const load = Effect.fn("WorkflowRuntime.load")(function* (from: string, name: string) {
    const load = ++loads;
    const imports = new Set<string>();
    const definitions = yield* loadDefinitions(from, load, imports).pipe(
      Effect.provideContext(services),
      Effect.result,
    );
    const helpers = [...imports].toSorted();
    if (definitions._tag === "Failure") {
      return { problem: loadProblem(definitions.failure, from, name), helpers } as const;
    }
    // Alone and with no runs to keep, a file can only be wrong by defining a version twice.
    const twice = definitionProblems([{ name, definitions: definitions.success }], [])[0];
    return twice === undefined
      ? ({ definitions: definitions.success, helpers } as const)
      : ({ problem: { ...twice.problem, file: name }, helpers } as const);
  });
  /** What would run with these files, in the folder's order. */
  const gathered = (files: ReadonlyMap<string, ReadonlyArray<WorkflowDefinition>>) =>
    [...files]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, definitions]) => ({ name, definitions }));

  // Set once `reload` exists, which it schedules again; the indirection keeps its type inferred.
  let retryLater: Effect.Effect<void> = Effect.void;
  /** Take in what changed in the folder, and run the result unless something is wrong with it. */
  const reload = Effect.fn("WorkflowRuntime.reload")(function* () {
    const listed = yield* Effect.option(entries);
    if (Option.isNone(listed)) {
      yield* Effect.logWarning(
        "The workflows folder could not be read; its workflows stay as they are",
      );
      yield* retryLater;
      return false;
    }
    const present = definitionNames(listed.value);
    // A leading dot keeps a file out on purpose; any other code file left out is a surprise.
    const wasMisnamed = misnamed;
    misnamed = listed.value
      .filter((entry) => /^[^.].*\.(ts|mts|js|mjs)$/.test(entry) && !DEFINITION_FILE.test(entry))
      .map((entry) => ({ message: `It is not loaded. ${NAMING}`, file: entry }));
    const renamed =
      misnamed.map((problem) => problem.file).join("/") !==
      wasMisnamed.map((problem) => problem.file).join("/");
    let changed = false;
    for (const problem of misnamed) {
      if (!wasMisnamed.some((known) => known.file === problem.file)) {
        yield* Effect.logWarning(
          "A file in the workflows folder is not loaded because of its name",
          problem,
        );
      }
    }
    for (const name of present) {
      const file = path.join(directory, name);
      const source = yield* fileSystem.readFileString(file).pipe(Effect.option);
      if (Option.isNone(source)) continue;
      if (seen.get(name) === (yield* snapshot(source.value, helpers.get(name) ?? []))) continue;
      changed = true;
      const loaded = yield* load(file, name);
      helpers.set(name, loaded.helpers);
      seen.set(name, yield* snapshot(source.value, loaded.helpers));
      if (loaded.definitions === undefined) {
        broken.set(name, loaded.problem);
        pending.delete(name);
        yield* Effect.logWarning("A workflow definitions file was not loaded", loaded.problem);
        continue;
      }
      broken.delete(name);
      pending.set(name, loaded.definitions);
    }
    for (const name of [...seen.keys()].filter((known) => !present.includes(known))) {
      seen.delete(name);
      helpers.delete(name);
      pending.set(name, null);
      broken.delete(name);
      changed = true;
    }
    // Asked again while something stands between files: the runs that held a version may be over.
    if (!changed && between.length === 0 && held.size === 0) {
      if (renamed) yield* report;
      return true;
    }
    const runs = yield* unfinished;
    // A change that clashes is held back like a file that does not load: that file keeps its last
    // good version, a new one stays out, and every other change is taken.
    held.clear();
    let next = new Map(good);
    let problems: ReturnType<typeof definitionProblems> = [];
    let blamed = true;
    while (blamed) {
      blamed = false;
      next = new Map(good);
      for (const [name, definitions] of pending) {
        if (held.has(name)) continue;
        if (definitions === null) next.delete(name);
        else next.set(name, definitions);
      }
      problems = definitionProblems(gathered(next), runs, good);
      for (const { problem, files: involved, clash } of problems) {
        const changing = involved.filter((name) => pending.has(name) && !held.has(name));
        // Between new files that define the same workflow, the first in the folder's order stays.
        const culprits =
          clash && changing.length === involved.length ? changing.slice(1) : changing;
        for (const name of culprits) {
          held.set(name, [...(held.get(name) ?? []), { ...problem, file: name }]);
          blamed = true;
        }
      }
    }
    if (held.size > 0) {
      yield* Effect.logWarning("Some workflow definition changes were not taken", {
        problems: [...held.values()].flat(),
      });
    }
    // What is left was so before any of these changes, so it holds none of them back.
    const standing = problems.map((entry) => entry.problem);
    if (standing.length > 0) {
      yield* Effect.logWarning("Workflow definitions have problems", { problems: standing });
    }
    const taking = [...pending.keys()].filter((name) => !held.has(name));
    // An engine that did not start is tried again, as the runs it tripped on may have ended.
    if (taking.length === 0 && !unstarted) {
      between = standing;
      yield* report;
      return true;
    }
    const failed = yield* boot(gathered(next).flatMap((file) => file.definitions));
    unstarted = failed !== null;
    // Kept pending until an engine runs them, so a retry still checks them against the runs of
    // the definitions that came back.
    if (failed === null) {
      good.clear();
      for (const [name, definitions] of next) good.set(name, definitions);
      for (const name of taking) pending.delete(name);
    }
    between = failed === null ? standing : [...standing, { message: failed }];
    yield* report;
    return true;
  });

  retryLater = Effect.suspend(() => {
    if (retrying) return Effect.void;
    retrying = true;
    return Effect.suspend(() => {
      retrying = false;
      return lock.withPermits(1)(reload());
    }).pipe(
      Effect.delay(LIST_RETRY),
      Effect.catchCause((cause) =>
        Effect.logWarning("Reloading workflow definitions failed", Cause.pretty(cause)),
      ),
      Effect.forkIn(outer),
      Effect.asVoid,
    );
  });

  yield* lock.withPermits(1)(reload());
  // No file defines anything yet, though the built-ins and runs kept from before may still count.
  if (!(yield* Deferred.isDone(ready))) {
    yield* boot(gathered(good).flatMap((file) => file.definitions));
  }

  // The folder, not a file: an editor that saves by renaming replaces the file it was watching.
  // Its subfolders too, where shared helpers live, so a helper edit alone reaches the rescan.
  // A watch that fails ends; `watchDirectoryPath` opens it again, and its first event rescans
  // for edits made while nothing was watching.
  const watchFolder = Stream.unwrap(
    Effect.gen(function* () {
      const watching = yield* Deferred.make<void>();
      const onReady = () => Deferred.doneUnsafe(watching, Exit.void);
      return Stream.merge(
        fileSystem.watch(directory, { onReady, recursive: !single }).pipe(Stream.as(undefined)),
        Stream.fromEffect(Deferred.await(watching)),
        { haltStrategy: "left" },
      );
    }),
  ).pipe(
    Stream.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Stream.empty
        : Stream.fromEffectDrain(
            Effect.logWarning(
              "Workflow definitions are not watched for changes",
              Cause.pretty(cause),
            ),
          ),
    ),
  );
  yield* watchDirectoryPath(directory, watchFolder, Ref.getAndSet(directoryMissing, false)).pipe(
    Stream.debounce(RELOAD_SETTLE),
    Stream.runForEach(() =>
      lock
        .withPermits(1)(reload())
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Reloading workflow definitions failed", Cause.pretty(cause)),
          ),
        ),
    ),
    Effect.forkIn(outer),
  );

  yield* Effect.sleep(HELD_RETRY).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        held.size > 0 || unstarted ? lock.withPermits(1)(reload()) : Effect.void,
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Reloading workflow definitions failed", Cause.pretty(cause)),
    ),
    Effect.forever,
    Effect.forkIn(outer),
  );

  const current = Effect.suspend(() => Deferred.await(ready));
  // A watcher outlives the engine it began on: each reload hands it the next one's stream.
  const followed = <A>(pick: (service: Workflows.Workflows["Service"]) => Stream.Stream<A>) =>
    SubscriptionRef.changes(state).pipe(
      Stream.switchMap((at) =>
        Stream.unwrap(Effect.map(current, pick)).pipe(Stream.map((value) => [value, at] as const)),
      ),
    );
  const service = Workflows.Workflows.of({
    start: Effect.fn("Workflows.start")(function* (...input) {
      return yield* (yield* current).start(...input);
    }),
    started: Effect.fn("Workflows.started")(function* (...input) {
      return yield* (yield* current).started(...input);
    }),
    signal: Effect.fn("Workflows.signal")(function* (...input) {
      return yield* (yield* current).signal(...input);
    }),
    answer: Effect.fn("Workflows.answer")(function* (...input) {
      return yield* (yield* current).answer(...input);
    }),
    resume: Effect.fn("Workflows.resume")(function* (...input) {
      return yield* (yield* current).resume(...input);
    }),
    cancel: Effect.fn("Workflows.cancel")(function* (...input) {
      return yield* (yield* current).cancel(...input);
    }),
    cancelForRevokedLinks: Effect.flatMap(current, (service) => service.cancelForRevokedLinks),
    withdraw: Effect.fn("Workflows.withdraw")(function* (...input) {
      return yield* (yield* current).withdraw(...input);
    }),
    get: Effect.fn("Workflows.get")(function* (...input) {
      return yield* (yield* current).get(...input);
    }),
    list: Effect.fn("Workflows.list")(function* (...input) {
      return yield* (yield* current).list(...input);
    }),
    about: Effect.fn("Workflows.about")(function* (...input) {
      return yield* (yield* current).about(...input);
    }),
    waitFor: Effect.fn("Workflows.waitFor")(function* (...input) {
      // A reload replaces the engine, and a wait on the old one would never hear of the run again.
      while (true) {
        // Noted before the engine is read, so a reload that lands in between is still heard of.
        const { revision } = yield* SubscriptionRef.get(state);
        const live = yield* current;
        const reloaded = SubscriptionRef.changes(state).pipe(
          Stream.filter((at) => at.revision !== revision),
          Stream.runHead,
        );
        const waited = yield* live
          .waitFor(...input)
          .pipe(Effect.asSome, Effect.raceFirst(Effect.as(reloaded, Option.none())));
        if (Option.isSome(waited)) return waited.value;
      }
    }),
    questions: Effect.flatMap(current, (live) => live.questions),
    unfinished: Effect.flatMap(current, (live) => live.unfinished),
    hooks: Effect.flatMap(current, (live) => live.hooks),
    deliver: Effect.fn("Workflows.deliver")(function* (...input) {
      return yield* (yield* current).deliver(...input);
    }),
    stored: Effect.fn("Workflows.stored")(function* (...input) {
      return yield* (yield* current).stored(...input);
    }),
    storeSet: Effect.fn("Workflows.storeSet")(function* (...input) {
      return yield* (yield* current).storeSet(...input);
    }),
    storeDelete: Effect.fn("Workflows.storeDelete")(function* (...input) {
      return yield* (yield* current).storeDelete(...input);
    }),
    // Every reload starts a watcher over on a whole list, which is where the definition rides.
    watch: followed((live) => live.watch).pipe(
      Stream.map(([update, at]) => ("_tag" in update ? update : { ...update, definition: at })),
    ),
    counts: followed((live) => live.counts).pipe(Stream.map(([counts]) => counts)),
    sweep: Effect.flatMap(current, (live) => live.sweep),
  });

  const alone = { message: `This server reads its workflows from ${target} alone.` };
  /** Why `name` cannot be a file here, if it cannot. */
  const refused = (name: string): WorkflowDefinitionProblem | undefined =>
    single && name !== path.basename(target)
      ? alone
      : DEFINITION_FILE.test(name)
        ? undefined
        : { message: NAMING };
  /** What is wrong with the folder once `change` is made to the files that load. */
  const wouldBreak = Effect.fn("WorkflowRuntime.wouldBreak")(function* (
    change: (files: Map<string, ReadonlyArray<WorkflowDefinition>>) => void,
  ) {
    const files = new Map(good);
    change(files);
    return definitionProblems(gathered(files), yield* unfinished, good).map(
      (entry) => entry.problem,
    );
  });

  const refusal = (problems: ReadonlyArray<WorkflowDefinitionProblem>) => ({
    changed: false,
    problems,
  });
  /** What keeps a change to the file `name` from running, once it is made on disk. */
  const taken = Effect.fn("WorkflowRuntime.taken")(function* (name: string) {
    const listed = yield* reload();
    const problem = broken.get(name);
    return {
      changed: true,
      problems: listed
        ? [...(problem === undefined ? [] : [problem]), ...(held.get(name) ?? []), ...between]
        : [{ message: `${directory} could not be read just now, so the change does not run yet.` }],
    };
  });

  const save = Effect.fn("WorkflowRuntime.save")(function* (name: string, source: string) {
    const no = refused(name);
    if (no !== undefined) return refusal([no]);
    const file = path.join(directory, name);
    // Beside the real file, so what it imports resolves the same way. The dot keeps it out.
    const draft = path.join(directory, `.${name}.check-${loads + 1}${path.extname(name)}`);
    const checked = yield* fileSystem.writeFileString(draft, source).pipe(
      Effect.andThen(load(draft, name)),
      Effect.ensuring(Effect.ignore(fileSystem.remove(draft))),
      Effect.catchTags({
        PlatformError: (error) =>
          Effect.succeed({
            problem: { message: `Could not write in ${directory}: ${text(error)}` },
          } as const),
      }),
    );
    if (!("definitions" in checked)) return refusal([checked.problem]);
    const definitions = checked.definitions;
    const problems = yield* wouldBreak((files) => files.set(name, definitions));
    if (problems.length > 0) return refusal(problems);
    const written = yield* fileSystem.writeFileString(file, source).pipe(Effect.result);
    if (written._tag === "Failure") {
      return refusal([{ message: `Could not write ${file}: ${text(written.failure)}` }]);
    }
    return yield* taken(name);
  });

  const remove = Effect.fn("WorkflowRuntime.remove")(function* (name: string) {
    const no = single ? alone : refused(name);
    if (no !== undefined) return refusal([no]);
    const problems = yield* wouldBreak((files) => files.delete(name));
    if (problems.length > 0) return refusal(problems);
    const removed = yield* fileSystem.remove(path.join(directory, name)).pipe(Effect.result);
    if (removed._tag === "Failure") {
      return refusal([{ message: `Could not delete ${name}: ${text(removed.failure)}` }]);
    }
    return yield* taken(name);
  });

  return Context.make(Workflows.Workflows, service).pipe(
    Context.add(
      WorkflowDefinitions,
      WorkflowDefinitions.of({
        read: Effect.gen(function* () {
          const files = yield* Effect.forEach(
            yield* Effect.orElseSucceed(names, () => []),
            (name) =>
              fileSystem.readFileString(path.join(directory, name)).pipe(
                Effect.orElseSucceed(() => ""),
                Effect.map((source) => {
                  const problem = broken.get(name);
                  return {
                    name,
                    source,
                    // A change waiting on an engine that did not start is what the file defines.
                    workflows: (
                      (held.has(name) ? undefined : pending.get(name)) ??
                      good.get(name) ??
                      []
                    ).map(engineTag),
                    problems: [
                      ...(problem === undefined ? [] : [problem]),
                      ...(held.get(name) ?? []),
                    ],
                  };
                }),
              ),
          );
          const at = yield* SubscriptionRef.get(state);
          // A file held back after it was deleted has no entry of its own to say so.
          const gone = [...held]
            .filter(([name]) => !files.some((file) => file.name === name))
            .flatMap(([, problems]) => problems);
          const shipped =
            builtin.length === 0
              ? []
              : [
                  {
                    name: BUILTIN_FILE,
                    source: "",
                    readOnly: true,
                    workflows: builtin.map(engineTag),
                    problems: [],
                  },
                ];
          return {
            directory,
            single,
            files: [...shipped, ...files],
            problems: [...misnamed, ...between, ...gone],
            ...at,
          };
        }),
        save: Effect.fn("WorkflowDefinitions.save")(function* (name, source) {
          return yield* lock.withPermits(1)(save(name, source));
        }),
        remove: Effect.fn("WorkflowDefinitions.remove")(function* (name) {
          return yield* lock.withPermits(1)(remove(name));
        }),
      }),
    ),
  );
});

/**
 * Workflows behind the Labs switch. While off, `runtime` is not run: no definition file loads and
 * no engine runs, and every request is refused. Turning on runs it in a scope of its own, which
 * turning off closes; runs stay stored and go on once it is on again. `where` is as for `make`.
 */
export const gate = Effect.fn("WorkflowRuntime.gate")(function* <E, R>(
  runtime: Effect.Effect<
    Context.Context<Workflows.Workflows | WorkflowDefinitions>,
    E,
    R | Scope.Scope
  >,
  where: string,
) {
  const path = yield* Path.Path;
  const outer = yield* Scope.Scope;
  const services = yield* Effect.context<R>();
  const target = path.resolve(where);
  const single = DEFINITION_FILE.test(path.basename(target));
  const off = { message: Workflows.OFF };
  const offDefinitions = WorkflowDefinitions.of({
    read: Effect.succeed({
      directory: single ? path.dirname(target) : target,
      single,
      files: [],
      problems: [off],
      revision: 0,
      problem: null,
    }),
    save: Effect.fn("WorkflowDefinitions.save")(function* () {
      return yield* Effect.succeed({ changed: false, problems: [off] });
    }),
    remove: Effect.fn("WorkflowDefinitions.remove")(function* () {
      return yield* Effect.succeed({ changed: false, problems: [off] });
    }),
  });
  const offContext = Context.make(Workflows.Workflows, Workflows.off).pipe(
    Context.add(WorkflowDefinitions, offDefinitions),
  );

  const lock = yield* Semaphore.make(1);
  let ready = Deferred.makeUnsafe<Context.Context<Workflows.Workflows | WorkflowDefinitions>>();
  Deferred.doneUnsafe(ready, Exit.succeed(offContext));
  let scope: Scope.Closeable | undefined;
  const turns = yield* SubscriptionRef.make(0);

  const turn = Effect.fn("WorkflowRuntime.turn")(
    function* (on: boolean) {
      if (on === (scope !== undefined)) return;
      const next =
        Deferred.makeUnsafe<Context.Context<Workflows.Workflows | WorkflowDefinitions>>();
      ready = next;
      if (scope !== undefined) yield* Scope.close(scope, Exit.void);
      scope = undefined;
      if (on) {
        const opened = yield* Scope.fork(outer);
        const started = yield* runtime.pipe(
          Effect.provideService(Scope.Scope, opened),
          Effect.provideContext(services),
          Effect.exit,
        );
        if (Exit.isSuccess(started)) {
          scope = opened;
          yield* Deferred.succeed(next, started.value);
        } else {
          yield* Scope.close(opened, Exit.void);
          yield* Effect.logWarning("Workflows did not start", Cause.pretty(started.cause));
        }
      }
      if (scope === undefined) yield* Deferred.succeed(next, offContext);
      yield* SubscriptionRef.update(turns, (count) => count + 1);
      yield* Effect.logInfo(scope === undefined ? "Workflows are off" : "Workflows are on");
    },
    // Once `ready` is replaced it must be settled, or every caller waits on it for good.
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const live = Effect.suspend(() => Deferred.await(ready));
  const current = Effect.map(live, Context.get(Workflows.Workflows));
  const definitions = Effect.map(live, Context.get(WorkflowDefinitions));
  // A watcher outlives a turn: each one hands it the next service's stream.
  const followed = <A>(pick: (service: Workflows.Workflows["Service"]) => Stream.Stream<A>) =>
    SubscriptionRef.changes(turns).pipe(
      Stream.switchMap(() => Stream.unwrap(Effect.map(current, pick))),
    );
  const service = Workflows.Workflows.of({
    start: Effect.fn("Workflows.start")(function* (...input) {
      return yield* (yield* current).start(...input);
    }),
    started: Effect.fn("Workflows.started")(function* (...input) {
      return yield* (yield* current).started(...input);
    }),
    signal: Effect.fn("Workflows.signal")(function* (...input) {
      return yield* (yield* current).signal(...input);
    }),
    answer: Effect.fn("Workflows.answer")(function* (...input) {
      return yield* (yield* current).answer(...input);
    }),
    resume: Effect.fn("Workflows.resume")(function* (...input) {
      return yield* (yield* current).resume(...input);
    }),
    cancel: Effect.fn("Workflows.cancel")(function* (...input) {
      return yield* (yield* current).cancel(...input);
    }),
    cancelForRevokedLinks: Effect.flatMap(current, (service) => service.cancelForRevokedLinks),
    withdraw: Effect.fn("Workflows.withdraw")(function* (...input) {
      return yield* (yield* current).withdraw(...input);
    }),
    get: Effect.fn("Workflows.get")(function* (...input) {
      return yield* (yield* current).get(...input);
    }),
    list: Effect.fn("Workflows.list")(function* (...input) {
      return yield* (yield* current).list(...input);
    }),
    about: Effect.fn("Workflows.about")(function* (...input) {
      return yield* (yield* current).about(...input);
    }),
    waitFor: Effect.fn("Workflows.waitFor")(function* (...input) {
      // Off, nothing changes a run; a wait goes on once workflows are on again.
      while (true) {
        const turned = yield* SubscriptionRef.get(turns);
        const service = yield* current;
        const next = SubscriptionRef.changes(turns).pipe(
          Stream.filter((count) => count !== turned),
          Stream.runHead,
        );
        const waited = yield* service
          .waitFor(...input)
          .pipe(Effect.asSome, Effect.raceFirst(Effect.as(next, Option.none())));
        if (Option.isSome(waited)) return waited.value;
      }
    }),
    questions: Effect.flatMap(current, (service) => service.questions),
    unfinished: Effect.flatMap(current, (service) => service.unfinished),
    hooks: Effect.flatMap(current, (service) => service.hooks),
    deliver: Effect.fn("Workflows.deliver")(function* (...input) {
      return yield* (yield* current).deliver(...input);
    }),
    stored: Effect.fn("Workflows.stored")(function* (...input) {
      return yield* (yield* current).stored(...input);
    }),
    storeSet: Effect.fn("Workflows.storeSet")(function* (...input) {
      return yield* (yield* current).storeSet(...input);
    }),
    storeDelete: Effect.fn("Workflows.storeDelete")(function* (...input) {
      return yield* (yield* current).storeDelete(...input);
    }),
    watch: followed((service) => service.watch),
    counts: followed((service) => service.counts),
    sweep: Effect.flatMap(current, (service) => service.sweep),
  });

  return {
    turn,
    context: Context.make(Workflows.Workflows, service).pipe(
      Context.add(
        WorkflowDefinitions,
        WorkflowDefinitions.of({
          read: Effect.flatMap(definitions, (files) => files.read),
          save: Effect.fn("WorkflowDefinitions.save")(function* (name, source) {
            return yield* (yield* definitions).save(name, source);
          }),
          remove: Effect.fn("WorkflowDefinitions.remove")(function* (name) {
            return yield* (yield* definitions).remove(name);
          }),
        }),
      ),
    ),
  };
});

const projectScriptIcon = (id: string): ProjectScript["icon"] => {
  const lower = id.trim().toLowerCase();
  return lower === "test" ||
    lower === "lint" ||
    lower === "build" ||
    lower === "debug" ||
    lower === "configure" ||
    lower === "play"
    ? lower
    : "play";
};

const PAUSED_REASON_MAX_CHARS = 1200;
const PAUSED_PARENT_WALK_LIMIT = 8;

const redactPausedWorkflowReason = (value: string): string =>
  value
    .replaceAll(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replaceAll(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]")
    .replaceAll(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\b(\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
      "$1$2[REDACTED]",
    )
    .slice(0, PAUSED_REASON_MAX_CHARS);

const readThreadIdFromRecord = (raw: string | null): string | null => {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.threadId === "string" && record.threadId.trim().length > 0) {
      return record.threadId.trim();
    }
    const thread = record.thread;
    if (thread !== null && typeof thread === "object" && !Array.isArray(thread)) {
      const nested = (thread as Record<string, unknown>).threadId;
      if (typeof nested === "string" && nested.trim().length > 0) return nested.trim();
    }
  } catch {
    return null;
  }
  return null;
};

/** 从工作流运行的 subject_json 或 payload_json 提取关联的父线程 ID。 */
export const extractWorkflowThreadId = (
  subjectJson: string | null,
  payloadJson: string | null,
): string | null => readThreadIdFromRecord(subjectJson) ?? readThreadIdFromRecord(payloadJson);

/** 生成脱敏且截断的 workflow.run_paused 父线程通知内容。 */
export const formatPausedWorkflowNotice = (input: {
  readonly workflow: string;
  readonly runId: string;
  readonly reason: string;
}): { readonly title: string; readonly text: string } => {
  const safeReason = redactPausedWorkflowReason(input.reason).trim() || "Unknown error.";
  return {
    title: `Workflow paused: ${input.workflow}`,
    text: `${safeReason}\n\nRun ID: ${input.runId}`,
  };
};

const resolveWorkflowThreadId = Effect.fn("WorkflowRuntime.resolveWorkflowThreadId")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
) {
  const visited = new Set<string>();
  let current: string | null = runId;
  for (let depth = 0; depth < PAUSED_PARENT_WALK_LIMIT && current !== null; depth += 1) {
    if (visited.has(current)) return null;
    visited.add(current);
    const rows: ReadonlyArray<{
      readonly subject_json: string | null;
      readonly payload_json: string | null;
      readonly parent_run_id: string | null;
    }> = yield* sql<{
      readonly subject_json: string | null;
      readonly payload_json: string | null;
      readonly parent_run_id: string | null;
    }>`
      SELECT subject_json, payload_json, parent_run_id
      FROM workflow_runs
      WHERE run_id = ${current}
    `.pipe(Effect.orElseSucceed(() => []));
    const row = rows[0];
    if (row === undefined) return null;
    const threadId = extractWorkflowThreadId(row.subject_json, row.payload_json);
    if (threadId !== null) return threadId;
    current = row.parent_run_id;
  }
  return null;
});

const makeWorkflowProjectBridgeLayer = (
  WorkflowProjectBridge: typeof import("./builtin/greenfield.ts").WorkflowProjectBridge,
) =>
  Layer.effect(
    WorkflowProjectBridge,
    Effect.gen(function* () {
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const threadManagement = yield* Effect.serviceOption(
        ThreadManagementService.ThreadManagementService,
      );
      return WorkflowProjectBridge.of({
        syncProjectScripts: Effect.fn("WorkflowProjectBridge.syncProjectScripts")(
          function* (input) {
            if (Option.isNone(projectService)) return;
            yield* projectService.value.getById(ProjectId.make(input.projectId)).pipe(
              Effect.flatMap((project) => {
                if (Option.isNone(project)) return Effect.void;
                const scripts = new Map(
                  project.value.scripts.map((script) => [script.id, script] as const),
                );
                for (const script of input.scripts) {
                  scripts.set(script.id, {
                    id: script.id,
                    name: script.id,
                    command: script.command,
                    icon: projectScriptIcon(script.id),
                    runOnWorktreeCreate: false,
                  });
                }
                return Effect.gen(function* () {
                  const commandId = CommandId.make(
                    `greenfield-sync-scripts:${yield* randomUuidV4}`,
                  );
                  yield* projectService.value.update({
                    commandId,
                    projectId: ProjectId.make(input.projectId),
                    scripts: [...scripts.values()],
                  });
                });
              }),
              Effect.ignore,
            );
          },
        ),
        postThreadNotice: Effect.fn("WorkflowProjectBridge.postThreadNotice")(function* (input) {
          if (Option.isNone(threadManagement)) return;
          yield* threadManagement.value
            .dispatch({
              type: "thread.notice",
              commandId: CommandId.make(`greenfield-notice:${input.threadId}:${input.stepKey}`),
              threadId: ThreadId.make(input.threadId),
              title: input.title,
              text: input.text,
            })
            .pipe(Effect.asVoid, Effect.ignore);
        }),
      });
    }),
  );

/**
 * The workflow service for this server, and its definition files: those in the `workflows`
 * folder of the N9 home, or wherever `N9CODE_WORKFLOWS` points instead. A file that does not
 * load is reported and never stops the server. Nothing runs until `workflowsEnabled` is on.
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const override = yield* definitionsOverride;
    const config = yield* ServerConfig.ServerConfig;
    const forge = Layer.succeed(WorkflowForge.WorkflowForge, yield* WorkflowForge.WorkflowForge);
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    const milestoneHub = yield* Effect.serviceOption(MilestoneHub.MilestoneHub);
    const threadManagement = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const where = Option.getOrElse(override, () => config.workflowsDir);
    const changes = yield* settings.subscribeChanges;
    const gated = yield* gate(
      Effect.gen(function* () {
        // Imported only once workflows are turned on, like the definition files: neither loads
        // while they are off.
        const { builtinDefinitions } = yield* Effect.promise(
          (): Promise<typeof import("./builtin/index.ts")> => import("./builtin/index.ts"),
        );
        const { WorkflowProjectBridge } = yield* Effect.promise(
          (): Promise<typeof import("./builtin/greenfield.ts")> =>
            import("./builtin/greenfield.ts"),
        );
        const workflowProjectBridgeLayer = makeWorkflowProjectBridgeLayer(WorkflowProjectBridge);
        return yield* make(
          Effect.map(
            Effect.promise((): Promise<typeof WorkflowEngine> => import("./WorkflowEngine.ts")),
            (engine) => (definitions) =>
              engine
                .layer(definitions)
                .pipe(
                  Layer.provide(WorkflowAgentThreads.layer),
                  Layer.provide(forge),
                  Layer.provide(workflowProjectBridgeLayer),
                ),
          ),
          where,
          sql`SELECT 1 FROM workflow_runs LIMIT 1`.pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orElseSucceed(() => true),
          ),
          builtinDefinitions,
        );
      }),
      where,
    );
    const enabled = yield* settings.getSettings.pipe(
      Effect.map((current) => current.workflowsEnabled),
      Effect.orElseSucceed(() => false),
    );
    yield* gated.turn(enabled);
    yield* changes.pipe(
      Stream.map((current) => current.workflowsEnabled),
      Stream.runForEach(gated.turn),
      Effect.forkScoped,
    );
    if (Option.isSome(milestoneHub) && Option.isSome(threadManagement)) {
      const pausedStream = yield* milestoneHub.value.subscribe({
        types: ["workflow.run_paused"],
        includeSubagentChildren: true,
      });
      yield* pausedStream.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type !== "workflow.run_paused" || event.workflowRunId === undefined) return;
            const threadId = yield* resolveWorkflowThreadId(sql, event.workflowRunId);
            if (threadId === null) return;
            const notice = formatPausedWorkflowNotice({
              workflow: event.workflow,
              runId: event.workflowRunId,
              reason: event.reason,
            });
            yield* threadManagement.value
              .dispatch({
                type: "thread.notice",
                commandId: CommandId.make(`workflow-paused:${event.id}`),
                threadId: ThreadId.make(threadId),
                title: notice.title,
                text: notice.text,
              })
              .pipe(Effect.asVoid, Effect.ignore);
          }),
        ),
        Effect.forkScoped,
      );
    }
    return gated.context;
  }),
);
