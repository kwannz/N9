// 职责：固化文件夹信任的全称规约：没有人答“信任”，且不是升级前就在用的原样配置，就一律判为未信任。
// 边界：用真实 git 与临时目录；Git 全局配置指向临时文件，绝不碰机主自己的 ~/.gitconfig。
// 不变量：每条“未信任”断言都配一个“已信任”的对照，避免前提从未成立而假通过。
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as fc from "fast-check";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as FolderTrust from "./FolderTrust.ts";
import * as FolderTrustWrites from "./FolderTrustWrites.ts";
import { ANTIGRAVITY_PROJECT_DIRECTORIES } from "../provider/Drivers/AntigravitySkills.ts";
import F020_FolderTrust from "../persistence/ForkMigrations/F020_FolderTrust.ts";
import { FOLDER_TRUST_DRIVERS } from "./projectAgentFiles.ts";

/** Answers go to the owner's global Git settings, so each test brings its own file for them. */
const withOwnGitConfig = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-folder-trust-config-" });
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(folder, "gitconfig"))),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    return yield* effect;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

// Built per use: what the upgrade registered is recorded once, when the service starts.
const layerBase = Layer.mergeAll(SqlitePersistence.layerMemory, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const read = (cwd: string) =>
  Effect.flatMap(FolderTrust.FolderTrust, (trust) => trust.read(cwd)).pipe(
    Effect.provide(Layer.fresh(FolderTrust.layer)),
  );
const answer = (cwd: string, trusted: boolean) =>
  Effect.flatMap(FolderTrustWrites.FolderTrustWrites, (writes) =>
    writes.set({ cwd, trusted }),
  ).pipe(Effect.provide(Layer.fresh(FolderTrustWrites.layer)));

const git = Effect.fnUntraced(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const vcs = yield* VcsProcess.VcsProcess;
  yield* vcs.run({ operation: "test.git", command: "git", cwd, args });
});

const write = Effect.fnUntraced(function* (file: string, content: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
  yield* fileSystem.writeFileString(file, content);
});

/** What the upgrade leaves behind for a folder an agent had already worked in. */
const registerInUse = (folder: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`INSERT INTO folder_trust (folder, state) VALUES (${folder}, 'in-use')`,
  );

/** A repository with a linked worktree and a subfolder; any of them can be where a thread runs. */
const makeRepository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-folder-trust-" }),
  );
  const main = path.join(root, "main");
  yield* write(path.join(main, "pkg", "a.txt"), "a");
  yield* git(main, "init", "--quiet", "--initial-branch=main");
  yield* git(main, "add", ".");
  yield* git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "a");
  yield* git(main, "worktree", "add", "--quiet", path.join(root, "linked"), "-b", "linked");
  return { root, main, linked: path.join(root, "linked"), pkg: path.join(main, "pkg") };
});

const AGENT_FILES = [
  ".mcp.json",
  ".claude/settings.json",
  // A name nobody has heard of yet is settings until proven to be text.
  ".claude/brand-new-kind.json",
  "opencode.json",
  ...ANTIGRAVITY_PROJECT_DIRECTORIES.map((name) => `${name}/hooks.json`),
];
const PLACES = ["main", "linked", "pkg"] as const;
type Step =
  | { readonly kind: "write"; readonly place: number; readonly file: number; readonly text: number }
  | { readonly kind: "answer"; readonly place: number; readonly trusted: boolean };

const steps: fc.Arbitrary<ReadonlyArray<Step>> = fc.array(
  fc.oneof(
    fc.record({
      kind: fc.constant("write" as const),
      place: fc.nat(2),
      file: fc.nat(AGENT_FILES.length - 1),
      text: fc.nat(2),
    }),
    fc.record({
      kind: fc.constant("answer" as const),
      place: fc.nat(2),
      trusted: fc.boolean(),
    }),
  ),
  { minLength: 1, maxLength: 5 },
);

describe("FolderTrust", () => {
  it.effect("trusts a repository only on a yes, or while an in-use one is unchanged", () =>
    Effect.gen(function* () {
      const seen = new Set<string>();
      const check = Effect.fnUntraced(function* (
        inUse: boolean,
        initial: ReadonlyArray<number>,
        script: ReadonlyArray<Step>,
      ) {
        const path = yield* Path.Path;
        const folders = yield* makeRepository;
        const content = new Map<string, string>();
        const put = Effect.fnUntraced(function* (place: string, file: string, text: string) {
          content.set(`${place}/${file}`, text);
          yield* write(path.join(place, file), text);
        });
        for (const file of initial) yield* put(folders.main, AGENT_FILES[file]!, "0");
        if (inUse) yield* registerInUse(folders.main);
        const atUpgrade = new Map(
          [...content].map(([file, text]) => [path.relative(folders.main, file), text]),
        );
        let answered: boolean | undefined;
        yield* read(folders.main);
        for (const step of [undefined, ...script]) {
          if (step?.kind === "write")
            yield* put(folders[PLACES[step.place]!], AGENT_FILES[step.file]!, `${step.text}`);
          if (step?.kind === "answer") {
            answered = step.trusted;
            yield* answer(folders[PLACES[step.place]!], step.trusted);
          }
          for (const place of PLACES) {
            const cwd = folders[place];
            const checkout = place === "linked" ? folders.linked : folders.main;
            const loaded = [...content].filter(
              ([file]) =>
                file.startsWith(`${cwd}/`) &&
                (place === "pkg" || !file.startsWith(`${folders.pkg}/`)),
            );
            const above =
              place === "pkg"
                ? [...content].filter(
                    ([file]) =>
                      file.startsWith(`${folders.main}/`) && !file.startsWith(`${folders.pkg}/`),
                  )
                : [];
            const files = [...loaded, ...above];
            const unchanged = files.every(
              ([file, text]) => atUpgrade.get(path.relative(checkout, file)) === text,
            );
            const expected =
              answered ?? (inUse && atUpgrade.size > 0 && files.length > 0 && unchanged);
            const view = yield* read(cwd);
            const actual = FolderTrust.isTrustedState(view.state);
            seen.add(`${String(answered)}:${String(actual)}`);
            assert.strictEqual(actual, expected, `${place} ${view.state} after ${step?.kind}`);
            assert.strictEqual(view.folder, folders.main);
            // Whatever would load is named, so the question and the notice can list it.
            assert.strictEqual(view.files.length > 0, files.length > 0);
          }
        }
      });
      const samples = fc.sample(
        fc.tuple(
          fc.boolean(),
          fc.uniqueArray(fc.nat(AGENT_FILES.length - 1), { maxLength: 2 }),
          steps,
        ),
        { numRuns: 8, seed: 20261227 },
      );
      yield* Effect.forEach(
        [
          // The cases the property is about, whatever the sample holds.
          [true, [0], [{ kind: "write", place: 0, file: 0, text: 1 }]] as const,
          [false, [0], [{ kind: "answer", place: 1, trusted: true }]] as const,
          // Every folder name Antigravity accepts, first added to a folder that was in use.
          ...ANTIGRAVITY_PROJECT_DIRECTORIES.map(
            (_, index) =>
              [true, [0], [{ kind: "write", place: 0, file: 4 + index, text: 1 }]] as const,
          ),
          ...samples,
        ],
        ([inUse, initial, script]) =>
          check(inUse, initial, script).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase))),
        { discard: true },
      );
      for (const reached of ["undefined:true", "undefined:false", "true:true", "false:false"])
        assert.isTrue(seen.has(reached), `never reached ${reached}`);
    }).pipe(withOwnGitConfig),
  );

  it.effect("does not extend trust to a folder that only claims to be a worktree", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, main, linked } = yield* makeRepository;
      yield* answer(main, true);
      assert.strictEqual((yield* read(linked)).state, "trusted");

      // Copies the pointer of a real worktree, as an archive could.
      const claimed = path.join(root, "claimed");
      yield* write(path.join(claimed, ".mcp.json"), "{}");
      yield* fileSystem.copyFile(path.join(linked, ".git"), path.join(claimed, ".git"));
      // Brings its own git directory that names the trusted repository as its main one.
      const forged = path.join(root, "forged");
      yield* write(path.join(forged, ".mcp.json"), "{}");
      yield* write(path.join(forged, ".git"), "gitdir: ./own\n");
      yield* write(path.join(forged, "own", "commondir"), `${main}/.git\n`);
      yield* write(path.join(forged, "own", "gitdir"), `${forged}/.git\n`);
      for (const folder of [claimed, forged]) {
        const view = yield* read(folder);
        assert.strictEqual(view.state, "undecided");
        assert.strictEqual(view.folder, folder);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("lets a no for one repository stand under a yes for the folder around it", () =>
    Effect.gen(function* () {
      const { root, main } = yield* makeRepository;
      yield* write(`${main}/.mcp.json`, "{}");
      const other = `${root}/other`;
      yield* write(`${other}/.mcp.json`, "{}");
      yield* answer(main, false);
      yield* answer(root, true);
      assert.strictEqual((yield* read(main)).state, "declined");
      // Everything else in the trusted folder is covered by it.
      assert.strictEqual((yield* read(other)).state, "trusted");
      yield* answer(other, false);
      assert.strictEqual((yield* read(other)).state, "declined");
      assert.strictEqual((yield* read(root)).state, "trusted");
      yield* answer(main, true);
      assert.strictEqual((yield* read(main)).state, "trusted");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("does not take a home folder kept in Git for the repository of what is in it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-folder-trust-home-" }),
      );
      yield* git(home, "init", "--quiet");
      yield* write(`${home}/notes/.mcp.json`, "{}");
      yield* write(`${home}/clone/.mcp.json`, "{}");
      yield* Effect.gen(function* () {
        yield* answer(`${home}/notes`, true);
        const notes = yield* read(`${home}/notes`);
        assert.deepStrictEqual([notes.folder, notes.state], [`${home}/notes`, "trusted"]);
        assert.strictEqual((yield* read(`${home}/clone`)).state, "undecided");
        assert.strictEqual((yield* read(home)).folder, home);
      }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("asks about a checkout of someone else's commits by itself, whatever covers it", () =>
    Effect.gen(function* () {
      const { root, main, linked } = yield* makeRepository;
      yield* write(`${linked}/.mcp.json`, "{}");
      yield* answer(main, true);
      yield* answer(root, true);
      assert.strictEqual((yield* read(linked)).state, "trusted");
      const keepSeparate = Effect.flatMap(FolderTrust.FolderTrust, (trust) =>
        trust.keepSeparate(linked),
      ).pipe(Effect.provide(Layer.fresh(FolderTrust.layer)));

      yield* keepSeparate;
      const asked = yield* read(linked);
      assert.deepStrictEqual([asked.folder, asked.state], [linked, "undecided"]);
      for (const [trusted, state] of [
        [true, "trusted"],
        [false, "declined"],
      ] as const) {
        yield* answer(linked, trusted);
        // Refreshing the checkout keeps the answer; the project's settings can change it.
        yield* keepSeparate;
        assert.strictEqual((yield* read(linked)).state, state);
        const project = yield* read(main);
        assert.strictEqual(project.state, "trusted");
        assert.deepStrictEqual(
          project.separateCheckouts?.map(({ folder, state }) => [folder, state]),
          [[linked, state]],
        );
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("keeps an unchanged folder in use whatever its agent folders are made of", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { root, main } = yield* makeRepository;
      yield* write(`${main}/.agents/skills/one/SKILL.md`, "one");
      yield* fileSystem.makeDirectory(`${main}/.claude/skills`, { recursive: true });
      yield* fileSystem.symlink("../../.agents/skills/one", `${main}/.claude/skills/one`);
      yield* fileSystem.symlink("../../.agents/skills/gone", `${main}/.claude/skills/gone`);
      // A link back up must not be followed forever.
      yield* fileSystem.symlink("..", `${main}/.claude/skills/loop`);
      yield* write(`${main}/.opencode/package.json`, "{}");
      yield* Effect.forEach(
        Array.from({ length: 520 }, (_, index) => index),
        (index) => write(`${main}/.opencode/node_modules/p/${index}.js`, ""),
        { concurrency: 32, discard: true },
      );
      yield* registerInUse(main);
      assert.strictEqual((yield* read(main)).state, "in-use");
      assert.strictEqual((yield* read(main)).state, "in-use");

      // Each kind still notices a change, or being in use would mean nothing.
      for (const [change, undo] of [
        [
          write(`${main}/.agents/skills/one/SKILL.md`, "two"),
          write(`${main}/.agents/skills/one/SKILL.md`, "one"),
        ],
        [
          write(`${main}/.agents/skills/gone/SKILL.md`, "x"),
          fileSystem.remove(`${main}/.agents/skills/gone`, { recursive: true }),
        ],
        [
          write(`${main}/.opencode/package.json`, '{"dependencies":{}}'),
          write(`${main}/.opencode/package.json`, "{}"),
        ],
        // Content that was there all along becomes hooks, or another skill, under a new name.
        [
          fileSystem.symlink("../.agents", `${main}/.claude/hooks`),
          fileSystem.remove(`${main}/.claude/hooks`),
        ],
        [
          fileSystem.symlink("../../.agents/skills/one", `${main}/.claude/skills/two`),
          fileSystem.remove(`${main}/.claude/skills/two`),
        ],
      ]) {
        yield* change!;
        assert.strictEqual((yield* read(main)).state, "undecided");
        yield* undo!;
        assert.strictEqual((yield* read(main)).state, "in-use");
      }
      yield* write(`${root}/outside/SKILL.md`, "x");
      yield* fileSystem.symlink(`${root}/outside`, `${main}/.claude/skills/outside`);
      assert.strictEqual((yield* read(main)).state, "undecided");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("never keeps a folder in use whose agent folder is a link out of it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { root, main } = yield* makeRepository;
      yield* write(`${main}/kept/SKILL.md`, "x");
      yield* write(`${root}/outside/SKILL.md`, "x");
      yield* fileSystem.symlink("kept", `${main}/.agents`);
      yield* registerInUse(main);
      assert.strictEqual((yield* read(main)).state, "in-use");
      yield* fileSystem.remove(`${main}/.agents`);
      yield* fileSystem.symlink(`${root}/outside`, `${main}/.agents`);
      assert.strictEqual((yield* read(main)).state, "undecided");

      const second = yield* makeRepository;
      yield* write(`${second.root}/outside/SKILL.md`, "x");
      yield* fileSystem.symlink(`${second.root}/outside`, `${second.main}/.agents`);
      yield* registerInUse(second.main);
      assert.strictEqual((yield* read(second.main)).state, "undecided");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("applies an answer to its folder, what is inside and worktrees kept elsewhere", () =>
    Effect.gen(function* () {
      const { root, main, linked, pkg } = yield* makeRepository;
      const { folder } = yield* read(main);
      const covers = (cwd: string) =>
        Effect.map(read(cwd), (view) => FolderTrust.answerCovers(folder, view, "/"));
      yield* write(`${root}/main-v2/a.txt`, "a");
      assert.isTrue(yield* covers(main));
      assert.isTrue(yield* covers(pkg));
      assert.isTrue(yield* covers(linked));
      assert.isFalse(yield* covers(`${root}/main-v2`));
      assert.isFalse(yield* covers(root));
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("records a folder in use once its drive is back, and never trusts it before", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { root, main } = yield* makeRepository;
      yield* write(`${main}/.mcp.json`, "{}");
      yield* registerInUse(main);
      yield* fileSystem.rename(main, `${root}/away`);
      assert.strictEqual((yield* read(root)).state, "undecided");
      yield* fileSystem.rename(`${root}/away`, main);
      assert.strictEqual((yield* read(main)).state, "in-use");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("starts within its limit when a registered folder never answers", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { main } = yield* makeRepository;
      yield* write(`${main}/.mcp.json`, "{}");
      yield* Effect.forEach([1, 2, 3, 4, 5, 6], (index) => registerInUse(`/hangs/${index}`));
      const hanging: FileSystem.FileSystem = {
        ...fileSystem,
        exists: (target) =>
          target.startsWith("/hangs/") ? Effect.never : fileSystem.exists(target),
      };
      const reading = yield* read(main).pipe(
        Effect.provideService(FileSystem.FileSystem, hanging),
        Effect.forkChild,
      );
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual((yield* Fiber.join(reading)).state, "undecided");
      // Kept for the next start.
      const sql = yield* SqlClient.SqlClient;
      const left = yield* sql`SELECT folder FROM folder_trust WHERE files IS NULL`;
      assert.strictEqual(left.length, 6);
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("registers every folder a project gave its agents before the upgrade", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-01-01T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at, tracked_folders_json)
        VALUES
          ('used', 'a', '/repos/used', '[]', ${at}, ${at},
            '[{"path":"/elsewhere/api","name":"api"},{"path":"../docs","name":"docs"}]'),
          ('idle', 'b', '/repos/idle', '[]', ${at}, ${at}, '[{"path":"/elsewhere/idle","name":"x"}]')
      `;
      for (const [project, thread, driver, worktree] of [
        ["used", "t1", "claudeAgent", null],
        ["used", "t2", "muse", "/worktrees/t2"],
        ["idle", "t3", "codex", null],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json)
          VALUES (${thread}, ${project}, 't', 'p', 'full-access', 'default', ${at}, ${at},
            ${JSON.stringify({ worktreePath: worktree })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, provider, driver, status, last_run_ordinal, updated_at,
              payload_json)
          VALUES (${`p-${thread}`}, ${thread}, 'p', ${driver}, 'idle', 1, ${at}, '{}')
        `;
      }
      yield* sql`DROP TABLE folder_trust`;
      yield* F020_FolderTrust;
      const rows = yield* sql<{ readonly folder: string }>`
        SELECT folder FROM folder_trust WHERE state = 'in-use' ORDER BY folder
      `;
      assert.deepStrictEqual(
        rows.map(({ folder }) => folder),
        ["/elsewhere/api", "/repos/used", "/repos/used/../docs", "/worktrees/t2"],
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it.effect("saves answers given at the same moment", () =>
    Effect.gen(function* () {
      const { main, root } = yield* makeRepository;
      const other = `${root}/other`;
      yield* write(`${other}/.mcp.json`, "{}");
      yield* Effect.flatMap(FolderTrustWrites.FolderTrustWrites, (writes) =>
        Effect.forEach([main, other], (cwd) => writes.set({ cwd, trusted: true }), {
          concurrency: "unbounded",
        }),
      ).pipe(Effect.provide(Layer.fresh(FolderTrustWrites.layer)));
      for (const folder of [main, other])
        assert.strictEqual((yield* read(folder)).state, "trusted");
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerBase)), withOwnGitConfig),
  );

  it("asks for exactly the agents that load a folder unasked", () => {
    assert.deepStrictEqual([...FOLDER_TRUST_DRIVERS].toSorted(), [
      "antigravity",
      "claudeAgent",
      "muse",
      "opencode",
    ]);
  });
});
