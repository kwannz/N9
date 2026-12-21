// oxlint-disable effecttsgo/node-builtin-import -- Runs check:changed fixtures with spawnSync and inspects temp repositories synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  changedInputCategories,
  compactStepOutput,
  runSteps,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import {
  buildTerminatedArgChunks,
  chunkArgv,
  chunkRegexAlternation,
  discoverTypecheckSurface,
  extractModuleSpecifiers,
  loadDynamicAliases,
  packageManifestHasNonScriptChange,
  parseNullDelimited,
  resolveSpecifierCandidates,
  resolveTypecheckPlan,
  safePositionalPath,
  selectBarrelCandidateTests,
  selectImportingTests,
  selectSiblingTestsForChangedCode,
  sourceSearchTokens,
  stripJsonCommentsAndTrailingCommas,
  verifyVitestJsonReport,
} from "./check-changed-helpers.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");

describe("check:changed", () => {
  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });

  // CC-N9-01: NUL-safe -z path parsing handles spaces, quotes, tabs, and non-ASCII Unicode.
  it("parses NUL-delimited paths containing spaces, quotes, and Unicode intact", () => {
    const raw = Buffer.from(
      [
        "packages/example/plain.ts",
        'packages/example/space & "quoted" 研究.ts',
        "apps/web/src/café/日本語\tfile.tsx",
        "",
      ].join("\0"),
      "utf8",
    );
    expect(parseNullDelimited(raw)).toEqual([
      "packages/example/plain.ts",
      'packages/example/space & "quoted" 研究.ts',
      "apps/web/src/café/日本語\tfile.tsx",
    ]);
  });

  // CC-01 + CC-08: dynamic tsconfig surface discovery and real-repo consistency check.
  it("dynamically derives the typecheck surface from real repo tsconfig*.json files and workspace manifests", () => {
    const surface = discoverTypecheckSurface(REPO_ROOT);
    const packages = readWorkspace();

    // Every workspace package containing a tsconfig.json must be discovered dynamically.
    const discoveredDirs = new Set(surface.projects.map((project) => project.dir));
    for (const pkg of packages) {
      if (NodeFS.existsSync(NodePath.join(REPO_ROOT, pkg.dir, "tsconfig.json"))) {
        expect(discoveredDirs.has(pkg.dir), `missing tsconfig surface for ${pkg.dir}`).toBe(true);
      }
    }

    // Root tsconfig files must trigger workspace-wide typechecking.
    expect(surface.rootConfigs).toContain("tsconfig.base.json");
    expect(surface.rootConfigs).toContain("tsconfig.effect.json");
    const rootPlan = resolveTypecheckPlan({
      changedFiles: ["tsconfig.base.json"],
      presentCodeFiles: [],
      surface,
      packages,
      affectedPackages: [],
    });
    expect(rootPlan.runWorkspaceWide).toBe(true);
    expect(rootPlan.checkPaths).toEqual([]);

    // Cross-package tsconfig includes (apps/web/tsconfig.json -> scripts/lib/public-config.ts)
    // and newly added subdirectories under included folders map dynamically without allowlists.
    const webCrossInclude = resolveTypecheckPlan({
      changedFiles: ["scripts/lib/public-config.ts"],
      presentCodeFiles: ["scripts/lib/public-config.ts"],
      surface,
      packages,
      affectedPackages: [],
    });
    expect(webCrossInclude.matchedProjectDirs).toContain("apps/web");
    expect(webCrossInclude.matchedProjectDirs).toContain("apps/server");
    expect(webCrossInclude.checkPaths).toContain("apps/web");

    const newSubdirPlan = resolveTypecheckPlan({
      changedFiles: ["apps/web/src/brand-new-feature/widget.ts"],
      presentCodeFiles: ["apps/web/src/brand-new-feature/widget.ts"],
      surface,
      packages,
      affectedPackages: [],
    });
    expect(newSubdirPlan.matchedProjectDirs).toContain("apps/web");
    expect(newSubdirPlan.checkPaths).toContain("apps/web");

    const astroPlan = resolveTypecheckPlan({
      changedFiles: ["apps/marketing/src/pages/new-page.astro"],
      presentCodeFiles: ["apps/marketing/src/pages/new-page.astro"],
      surface,
      packages,
      affectedPackages: [],
    });
    expect(astroPlan.runAstroCheck).toBe(true);
    expect(astroPlan.runWorkspaceWide).toBe(false);
    expect(astroPlan.checkPaths).toEqual(["apps/marketing"]);
  });

  // CC-01 + CC-08: JSONC comment stripping preserves glob strings such as "~/*".
  it("strips JSONC comments and trailing commas without corrupting wildcard path aliases", () => {
    const jsonc = `{
      // leading comment
      "compilerOptions": {
        "paths": {
          "~/*": ["./src/*"], /* inline comment */
        },
      },
    }`;
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(jsonc)) as {
      compilerOptions: { paths: Record<string, Array<string>> };
    };
    expect(parsed.compilerOptions.paths["~/*"]).toEqual(["./src/*"]);
  });

  // CC-03: dynamic alias loading (including `~` from real vite.config.ts/tsconfig.json) + 1-hop importer selection.
  it("dynamically loads ~ alias from repo configs and selects 1-hop direct importing tests", () => {
    const surface = discoverTypecheckSurface(REPO_ROOT);
    const aliases = loadDynamicAliases(REPO_ROOT, surface);
    expect(aliases.some((rule) => rule.prefix === "~/" && rule.target === "apps/web/src/")).toBe(
      true,
    );

    // Build an isolated temp workspace with custom dynamic aliases (no hardcoded ~ fallback).
    const temp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-cc03-")),
    );
    try {
      const write = (rel: string, content: string) => {
        const abs = NodePath.join(temp, rel);
        NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
        NodeFS.writeFileSync(abs, content);
      };
      write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
      write("apps/web/package.json", JSON.stringify({ name: "@n9tools/web" }));
      write(
        "apps/web/tsconfig.json",
        JSON.stringify({
          compilerOptions: { paths: { "~/*": ["./src/*"], "@custom/*": ["./src/custom/*"] } },
          include: ["src"],
        }),
      );
      write(
        "vite.config.ts",
        `export default { resolve: { alias: { "~": NodeURL.fileURLToPath(new URL("./apps/web/src", import.meta.url)) } } };`,
      );
      write("apps/web/src/lib/math.ts", "export const add = (a: number, b: number) => a + b;\n");
      write("apps/web/src/custom/theme.ts", "export const accent = 'blue';\n");
      write("apps/web/src/other/unrelated.ts", "export const noop = () => {};\n");
      write(
        "apps/web/src/features/calc/calc.test.ts",
        `import { add } from "~/lib/math";\n// import { noop } from "~/other/unrelated";\nexport const x = add(1, 2);\n`,
      );
      write("apps/web/src/features/theme/theme.test.ts", `vi.mock("@custom/theme");\n`);
      write(
        "apps/web/src/features/reexport/reexport.test.ts",
        `export { add } from "../../lib/math.ts";\n`,
      );
      write(
        "apps/web/src/features/unrelated/unrelated.test.ts",
        `import { noop } from "~/other/unrelated";\nexport const y = noop;\n`,
      );

      const fixtureSurface = discoverTypecheckSurface(temp);
      const fixtureAliases = loadDynamicAliases(temp, fixtureSurface);
      const allTests = [
        "apps/web/src/features/calc/calc.test.ts",
        "apps/web/src/features/theme/theme.test.ts",
        "apps/web/src/features/reexport/reexport.test.ts",
        "apps/web/src/features/unrelated/unrelated.test.ts",
      ];

      expect(
        selectImportingTests({
          root: temp,
          changedSourceFiles: ["apps/web/src/lib/math.ts", "apps/web/src/custom/theme.ts"],
          candidateTestFiles: allTests,
          aliases: fixtureAliases,
        }),
      ).toEqual([
        "apps/web/src/features/calc/calc.test.ts",
        "apps/web/src/features/reexport/reexport.test.ts",
        "apps/web/src/features/theme/theme.test.ts",
      ]);
      // Commented-out imports must not be treated as real module specifiers.
      expect(
        extractModuleSpecifiers(`// import { a } from "./ignored";\nimport "./real";`),
      ).toEqual(["./real"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // CC-04: deleted / renamed source files still trigger sibling and importing tests.
  it("selects sibling and cross-directory importing tests for deleted and renamed source files", () => {
    const temp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-cc04-")),
    );
    try {
      const write = (rel: string, content: string) => {
        const abs = NodePath.join(temp, rel);
        NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
        NodeFS.writeFileSync(abs, content);
      };
      // Note: packages/core/src/removed.ts intentionally does NOT exist on disk.
      write("packages/core/src/removed.test.ts", `import "./removed.ts";\n`);
      write("packages/core/tests/consumer.test.ts", `import { oldApi } from "../src/removed";\n`);

      expect(selectSiblingTestsForChangedCode(temp, ["packages/core/src/removed.ts"])).toEqual([
        "packages/core/src/removed.test.ts",
      ]);
      expect(
        selectImportingTests({
          root: temp,
          changedSourceFiles: ["packages/core/src/removed.ts"],
          candidateTestFiles: [
            "packages/core/src/removed.test.ts",
            "packages/core/tests/consumer.test.ts",
          ],
          aliases: [],
        }),
      ).toEqual(["packages/core/src/removed.test.ts", "packages/core/tests/consumer.test.ts"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // CC-02: Vitest JSON report verification rejects 0-test files, 100%-skipped/todo files, suite failures, and missing files.
  it("rejects 0-test files, 100%-skipped/todo files, suite failures, and missing expected files in verifyVitestJsonReport", () => {
    const root = "/workspace/repo";
    const okReport = JSON.stringify({
      success: true,
      numTotalTests: 2,
      numFailedTests: 0,
      testResults: [
        {
          name: "/workspace/repo/scripts/a.test.ts",
          status: "passed",
          assertionResults: [{ status: "passed", title: "works" }],
        },
        {
          name: "/workspace/repo/scripts/b.test.ts",
          status: "passed",
          assertionResults: [
            { status: "passed", title: "also works" },
            { status: "skipped", title: "skipped case alongside real pass" },
          ],
        },
      ],
    });
    expect(
      verifyVitestJsonReport(okReport, ["scripts/a.test.ts", "scripts/b.test.ts"], root).ok,
    ).toBe(true);

    const skippedOnlyReport = JSON.stringify({
      success: true,
      numTotalTests: 2,
      numPassedTests: 0,
      numPendingTests: 2,
      numFailedTests: 0,
      testResults: [
        {
          name: "/workspace/repo/scripts/all-skipped.test.ts",
          status: "skipped",
          assertionResults: [
            { status: "pending", title: "pending case" },
            { status: "todo", title: "todo case" },
          ],
        },
      ],
    });
    const skippedOnlyResult = verifyVitestJsonReport(
      skippedOnlyReport,
      ["scripts/all-skipped.test.ts"],
      root,
    );
    expect(skippedOnlyResult.ok).toBe(false);
    expect(skippedOnlyResult.errors.join("\n")).toContain(
      "executed 0 assertions (all 2 skipped/pending/todo): scripts/all-skipped.test.ts",
    );

    const suiteFailedReport = JSON.stringify({
      success: true,
      numTotalTests: 1,
      numFailedTests: 0,
      testResults: [
        {
          name: "/workspace/repo/scripts/hook-fail.test.ts",
          status: "failed",
          assertionResults: [{ status: "passed", title: "case" }],
        },
      ],
    });
    const suiteFailedResult = verifyVitestJsonReport(
      suiteFailedReport,
      ["scripts/hook-fail.test.ts"],
      root,
    );
    expect(suiteFailedResult.ok).toBe(false);
    expect(suiteFailedResult.errors.join("\n")).toContain(
      "Vitest reported suite failure for scripts/hook-fail.test.ts",
    );

    const zeroCaseReport = JSON.stringify({
      success: true,
      numTotalTests: 1,
      numFailedTests: 0,
      testResults: [
        {
          name: "/workspace/repo/scripts/a.test.ts",
          assertionResults: [{ status: "passed", title: "works" }],
        },
        {
          name: "/workspace/repo/scripts/empty.test.ts",
          assertionResults: [],
        },
      ],
    });
    const zeroResult = verifyVitestJsonReport(
      zeroCaseReport,
      ["scripts/a.test.ts", "scripts/empty.test.ts"],
      root,
    );
    expect(zeroResult.ok).toBe(false);
    expect(zeroResult.errors.join("\n")).toContain("executed 0 test cases: scripts/empty.test.ts");

    const missingResult = verifyVitestJsonReport(
      okReport,
      ["scripts/a.test.ts", "scripts/never-ran.test.ts"],
      root,
    );
    expect(missingResult.ok).toBe(false);
    expect(missingResult.errors.join("\n")).toContain(
      "was not executed by Vitest: scripts/never-ran.test.ts",
    );
  });

  // R2-B2: side-effect imports after export, generic vi.importActual<T>, import attributes, regex-safe comment stripping, `.`/`..` barrels, and workspace package exports.
  it("extracts side-effect imports after export, generic vi helpers, import attributes, regex-safe comments, barrel imports, and workspace package exports", () => {
    const sample = [
      'const quoteRegex = /["]/g;',
      '// import "./commented-out";',
      "export const a = 1;",
      'import "./side-effect";',
      'import { target } from "./target";',
      'const mod = await vi.importActual<Record<string, unknown>>("./actual-mod");',
      'const mocked = await vi.importMock<{ fn: () => void }>("./mocked-mod");',
      'const data = await import("./attrs-mod", { with: { type: "json" } });',
      'export { helper } from "./reexported";',
    ].join("\n");

    const specs = extractModuleSpecifiers(sample);
    expect(specs).toContain("./side-effect");
    expect(specs).toContain("./target");
    expect(specs).toContain("./actual-mod");
    expect(specs).toContain("./mocked-mod");
    expect(specs).toContain("./attrs-mod");
    expect(specs).toContain("./reexported");
    expect(specs).not.toContain("./commented-out");

    // `..` barrel resolution
    expect(resolveSpecifierCandidates("..", "packages/core/src/sub/foo.test.ts", [])).toContain(
      "packages/core/src/index.ts",
    );

    // Real workspace package exports resolution (zero hardcoding): @n9tools/client-runtime/state/rooms and kebab-case bot-templates.
    const surface = discoverTypecheckSurface(REPO_ROOT);
    const aliases = loadDynamicAliases(REPO_ROOT, surface);
    expect(
      resolveSpecifierCandidates(
        "@n9tools/client-runtime/state/rooms",
        "apps/web/src/components/rooms/RoomView.browser.test.tsx",
        aliases,
      ),
    ).toContain("packages/client-runtime/src/state/rooms.ts");
    expect(
      resolveSpecifierCandidates(
        "@n9tools/client-runtime/state/bot-templates",
        "apps/web/src/components/rooms/BotTemplatesPage.browser.test.tsx",
        aliases,
      ),
    ).toContain("packages/client-runtime/src/state/botTemplates.ts");

    const tokens = sourceSearchTokens(
      [
        "packages/client-runtime/src/state/rooms.ts",
        "packages/client-runtime/src/state/botTemplates.ts",
      ],
      aliases,
    );
    expect(tokens).toContain("@n9tools/client-runtime/state/rooms");
    expect(tokens).toContain("@n9tools/client-runtime/state/bot-templates");

    // Barrel `.` and `..` candidate discovery & selection in an isolated fixture.
    const temp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r2b2-barrel-")),
    );
    try {
      const write = (rel: string, content: string) => {
        const abs = NodePath.join(temp, rel);
        NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
        NodeFS.writeFileSync(abs, content);
      };
      write("packages/core/src/index.ts", "export const core = 1;\n");
      write("packages/core/src/same-dir.test.ts", 'import { core } from ".";\nvoid core;\n');
      write("packages/core/src/sub/child.test.ts", 'import { core } from "..";\nvoid core;\n');
      write("packages/core/src/sub/unrelated.test.ts", "export const z = 1;\n");

      const barrelCandidates = selectBarrelCandidateTests(temp, ["packages/core/src/index.ts"]);
      expect(barrelCandidates).toEqual([
        "packages/core/src/same-dir.test.ts",
        "packages/core/src/sub/child.test.ts",
        "packages/core/src/sub/unrelated.test.ts",
      ]);
      expect(
        selectImportingTests({
          root: temp,
          changedSourceFiles: ["packages/core/src/index.ts"],
          candidateTestFiles: barrelCandidates,
          aliases: [],
        }),
      ).toEqual(["packages/core/src/same-dir.test.ts", "packages/core/src/sub/child.test.ts"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // CC-N9-02: argv chunking, `--` terminator, safe leading-dash paths, and -t pattern chunking.
  it("chunks argv lists safely, appends -- terminators, and protects leading-dash paths", () => {
    const files = ["-leading.ts", "a/one.ts", "a/two.ts", "a/three.ts", "a/four.ts"];
    const chunks = chunkArgv(files, { maxBytes: 60, maxItems: 2 });
    expect(chunks.flat()).toEqual(files);
    expect(chunks.every((chunk) => chunk.length <= 2)).toBe(true);

    const terminated = buildTerminatedArgChunks(["fmt", "--check"], files, {
      terminator: true,
      maxItems: 2,
    });
    expect(terminated).toEqual([
      ["fmt", "--check", "--", "-leading.ts", "a/one.ts"],
      ["fmt", "--check", "--", "a/two.ts", "a/three.ts"],
      ["fmt", "--check", "--", "a/four.ts"],
    ]);

    const vitestChunks = buildTerminatedArgChunks(
      ["test", "run"],
      ["-dash.test.ts", "ok.test.ts"],
      {
        terminator: false,
        maxItems: 10,
      },
    );
    expect(vitestChunks).toEqual([["test", "run", "./-dash.test.ts", "ok.test.ts"]]);
    expect(safePositionalPath("-flag.test.ts")).toBe("./-flag.test.ts");

    const patterns = ["compiles a.tsx$", "compiles b.tsx$", "compiles c.tsx$"];
    const regexChunks = chunkRegexAlternation(patterns, 32);
    expect(regexChunks).toEqual(["compiles a.tsx$|compiles b.tsx$", "compiles c.tsx$"]);
  });

  it("distinguishes scripts-only package.json edits from dependency/version edits for patch checks", () => {
    const base = JSON.stringify({
      name: "@n9tools/monorepo",
      scripts: { "check:changed": "node scripts/check-changed.ts" },
      devDependencies: { knip: "6.56.0" },
    });
    const scriptsOnly = JSON.stringify({
      name: "@n9tools/monorepo",
      scripts: {
        "check:changed": "node scripts/check-changed.ts",
        "check:code-quality:changed": "node scripts/check-code-quality-changed.ts",
      },
      devDependencies: { knip: "6.56.0" },
    });
    const depChanged = JSON.stringify({
      name: "@n9tools/monorepo",
      scripts: { "check:changed": "node scripts/check-changed.ts" },
      devDependencies: { knip: "6.57.0" },
    });
    expect(packageManifestHasNonScriptChange(base, scriptsOnly)).toBe(false);
    expect(packageManifestHasNonScriptChange(base, depChanged)).toBe(true);
    expect(packageManifestHasNonScriptChange(undefined, scriptsOnly)).toBe(true);
  });

  // CC-05: Effect timeout kills the spawned process and its grandchild process group cleanly.
  it.live("kills the spawned child and grandchild process group when a step times out", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform === "win32") return;
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-cc05-timeout-"));
      const childPidFile = NodePath.join(temp, "grandchild.pid");
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const step: Step<never> = {
            name: "hanging-step",
            run: Effect.scoped(
              Effect.gen(function* () {
                const handle = yield* spawner.spawn(
                  ChildProcess.make("sh", ["-c", `sleep 60 & echo $! > "${childPidFile}"; wait`], {
                    cwd: temp,
                    forceKillAfter: "1 second",
                  }),
                );
                const [output, exitCode] = yield* Effect.all(
                  [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
                  { concurrency: 2 },
                );
                return { ok: exitCode === 0, output };
              }),
            ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message }))),
          };

          const results = yield* runSteps([step], {
            concurrency: 1,
            timeoutSeconds: 1,
            compact: true,
          });
          expect(results).toHaveLength(1);
          expect(results[0]?.outcome).toBe("TIMEOUT");

          if (NodeFS.existsSync(childPidFile)) {
            const grandchildPid = Number.parseInt(
              NodeFS.readFileSync(childPidFile, "utf8").trim(),
              10,
            );
            expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
            const isAlive = (pid: number) => {
              try {
                process.kill(pid, 0);
                return true;
              } catch {
                return false;
              }
            };
            yield* Effect.promise(() =>
              expect.poll(() => isAlive(grandchildPid), { timeout: 2_000 }).toBe(false),
            );
          }
        }),
        Effect.sync(() => NodeFS.rmSync(temp, { recursive: true, force: true })),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "n9-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

function launcherFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/check-changed-helpers.ts",
    "scripts/check-code-quality-changed.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write(
    "vite.config.ts",
    `export default {
      lint: {
        ignorePatterns: [],
        plugins: ["eslint", "typescript"],
        rules: { "n9code/require-suppression-reason": "error" },
        options: { typeCheck: true },
      },
    };\n`,
  );
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@n9tools/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    const recordId = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, recordId + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (args[0] === 'test') {
      const outArg = args.find((arg) => arg.startsWith('--outputFile.json='));
      if (outArg) {
        const outPath = outArg.slice('--outputFile.json='.length);
        const testFiles = args.slice(2).filter((arg) => !arg.startsWith('-'));
        const zeroTarget = process.env.ZERO_TEST_FILE || '';
        const skippedOnlyTarget = process.env.SKIPPED_ONLY_TEST_FILE || '';
        const testResults = testFiles.map((file) => {
          const norm = file.replace(/^\\.\\//, '');
          const isZero = zeroTarget && norm === zeroTarget;
          const isSkippedOnly = skippedOnlyTarget && norm === skippedOnlyTarget;
          return {
            name: path.resolve(process.cwd(), norm),
            status: isSkippedOnly ? 'skipped' : 'passed',
            assertionResults: isZero
              ? []
              : isSkippedOnly
                ? [{ status: 'skipped', title: 'unmatched filter case' }]
                : [{ status: 'passed', title: 'fixture case' }],
          };
        });
        const total = testResults.reduce((sum, entry) => sum + entry.assertionResults.length, 0);
        fs.writeFileSync(
          outPath,
          JSON.stringify({ success: true, numTotalTests: total, numFailedTests: 0, testResults }),
        );
      }
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@n9tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    git,
    run(
      failStep = "",
      extraArgs: ReadonlyArray<string> = [],
      extraEnv: Record<string, string> = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("checks changed source paths through the Windows launcher with -- terminators", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toEqual({
    args: [
      "exec",
      "effect-tsgo",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      "--",
      "packages/example",
    ],
    cwd: project.root,
  });
  expect(
    calls.some(
      ({ args }) => args[0] === "fmt" && args.includes("--") && args.includes(project.source),
    ),
  ).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
});

it.each(["exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
  const short = "line 1\nline 2\n";
  expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

  const withAnsiDiag = [
    "stderr | passing test logged Error: expected transient",
    ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
    "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
    "AssertionError: expected true to be false",
    ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
  ].join("\n");
  const focused = compactStepOutput(withAnsiDiag, 6);
  expect(focused).toContain("earlier lines omitted");
  expect(focused).toContain("FAIL");
  expect(focused).toContain("AssertionError: expected true to be false");
  expect(focused).toContain("more lines omitted; rerun without --compact for full output");

  const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
  const split = compactStepOutput(plain, 6);
  expect(split).toContain("output 1");
  expect(split).toContain("output 20");
  expect(split).toContain("14 lines omitted");
});

it("names changed cache categories", () => {
  const base: InputCategoryDigests = {
    tracked: "a",
    untracked: "a",
    generated: "a",
    declarations: "a",
    env: "a",
    install: "a",
  };
  expect(changedInputCategories(base, { ...base, declarations: "b", generated: "b" })).toEqual([
    "generated files",
    "declarations",
  ]);
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("exec", ["--compact"], { NOISY_STEP: "exec" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp check  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  check");

  const passed = project.run("", ["--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    "--",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    "--",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("reports which input category changed when files mutate during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords/\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["--compact"], {
    MUTATE_STEP: "exec",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain("pass not cached: declarations changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

// CC-02 + CC-03 + CC-04 end-to-end: deleted/renamed sources select tests and 0-test files fail without --passWithNoTests.
it("runs importing tests for deleted sources without --passWithNoTests and fails on 0-test files", () => {
  using project = launcherFixture();
  project.write("packages/example/src/legacy.ts", "export const legacy = 1;\n");
  project.write(
    "packages/example/tests/uses-legacy.test.ts",
    `import { legacy } from "../src/legacy";\nexport const x = legacy;\n`,
  );
  project.git("add", ".");
  project.git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "add legacy and test",
  );

  // Delete the tracked source file; its cross-directory importing test must still run (CC-04).
  NodeFS.unlinkSync(NodePath.join(project.root, "packages/example/src/legacy.ts"));

  // Also test a tracked rename (old path deleted, new path added) selects tests for both old and new paths.
  project.write("packages/example/src/renamed-new.ts", "export const renamed = 1;\n");
  project.write(
    "packages/example/tests/uses-renamed-new.test.ts",
    `import { renamed } from "../src/renamed-new";\nexport const r = renamed;\n`,
  );

  const okRun = project.run();
  expect(okRun.status, okRun.stdout + okRun.stderr).toBe(0);
  const testCall = project.calls().find(({ args }) => args[0] === "test");
  expect(testCall?.args).toContain("packages/example/tests/uses-legacy.test.ts");
  expect(testCall?.args).toContain("packages/example/tests/uses-renamed-new.test.ts");
  expect(testCall?.args).not.toContain("--passWithNoTests");

  // If the selected test file executes 0 test cases, check:changed must fail instead of passing (CC-02).
  NodeFS.rmSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json"), {
    force: true,
  });
  const zeroRun = project.run("", [], {
    ZERO_TEST_FILE: "packages/example/tests/uses-legacy.test.ts",
  });
  expect(zeroRun.status, zeroRun.stdout + zeroRun.stderr).toBe(1);
  expect(zeroRun.stdout).toContain(
    "executed 0 test cases: packages/example/tests/uses-legacy.test.ts",
  );
});

// CC-14: running check-changed.ts through a symlink still executes the CLI (import.meta.main).
it.live("executes CLI when invoked through a symlink (import.meta.main)", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return;
    const linkDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-cc14-symlink-"));
    const linkPath = NodePath.join(linkDir, "check-changed-link.ts");
    try {
      NodeFS.symlinkSync(NodePath.join(import.meta.dirname, "check-changed.ts"), linkPath);
      const result = NodeChildProcess.spawnSync(process.execPath, [linkPath, "--help"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("check-changed");
      expect(result.stdout).toContain("--concurrency");
      expect(result.stdout).toContain("--base");
      expect(result.stdout).toContain("--no-cache");
    } finally {
      NodeFS.rmSync(linkDir, { recursive: true, force: true });
    }
  }),
);

// R2-A1 + R2-B1 + CLI flags: --base, --no-cache, color.*=always, and verified React Compiler chunks.
it("supports --base and --no-cache, resists git color.*=always, and verifies React Compiler Vitest chunks", () => {
  using project = launcherFixture();
  project.write("packages/example/src/mod.ts", "export const mod = 1;\n");
  project.write(
    "packages/example/tests/consumer.test.ts",
    'import { mod } from "../src/mod";\nexport const v = mod;\n',
  );
  project.write("apps/web/src/reactCompilerCoverage.test.ts", "export const cov = 1;\n");
  project.write("apps/web/src/Widget.tsx", "export const Widget = () => null;\n");
  project.git("add", ".");
  project.git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "add mod and web widget",
  );

  // Configure git color.*=always in a global config file so git diff/grep would emit ANSI if unguarded.
  const colorConfig = NodePath.join(project.root, ".color.gitconfig");
  NodeFS.writeFileSync(colorConfig, "[color]\n\tui = always\n\tdiff = always\n\tgrep = always\n");

  project.write("packages/example/src/mod.ts", "export const mod = 2;\n");
  project.write("apps/web/src/Widget.tsx", "export const Widget = () => 1;\n");

  // Run with --base HEAD --no-cache under color.*=always.
  const withBase = NodeChildProcess.spawnSync(
    process.execPath,
    ["scripts/check-changed.ts", "--base", "HEAD", "--no-cache"],
    {
      cwd: project.root,
      encoding: "utf8",
      env: {
        ...env,
        GIT_CONFIG_GLOBAL: colorConfig,
        TEMP: NodeOS.tmpdir(),
        RECORDS: NodePath.join(project.root, "records"),
      },
    },
  );
  expect(withBase.status, withBase.stdout + withBase.stderr).toBe(0);
  expect(withBase.stdout).toContain("cache: bypassed (--no-cache)");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);

  const calls = project.calls();
  // git grep under color.grep=always still selected the cross-directory importer test.
  expect(
    calls.some(
      ({ args }) => args[0] === "test" && args.includes("packages/example/tests/consumer.test.ts"),
    ),
  ).toBe(true);
  // React Compiler chunk ran with --reporter=json and --outputFile.json=... (verified via runVerifiedVitest).
  expect(
    calls.some(
      ({ args }) =>
        args[0] === "test" &&
        args.includes("apps/web/src/reactCompilerCoverage.test.ts") &&
        args.includes("--reporter=json") &&
        args.some((arg) => arg.startsWith("-t=")),
    ),
  ).toBe(true);

  // If React Compiler -t filter matches 0 executed tests (all skipped), check:changed MUST fail!
  const skippedCompiler = NodeChildProcess.spawnSync(
    process.execPath,
    ["scripts/check-changed.ts", "--base", "HEAD", "--no-cache"],
    {
      cwd: project.root,
      encoding: "utf8",
      env: {
        ...env,
        GIT_CONFIG_GLOBAL: colorConfig,
        TEMP: NodeOS.tmpdir(),
        RECORDS: NodePath.join(project.root, "records"),
        SKIPPED_ONLY_TEST_FILE: "apps/web/src/reactCompilerCoverage.test.ts",
      },
    },
  );
  expect(skippedCompiler.status, skippedCompiler.stdout + skippedCompiler.stderr).toBe(1);
  expect(skippedCompiler.stdout).toContain(
    "executed 0 assertions (all 1 skipped/pending/todo): apps/web/src/reactCompilerCoverage.test.ts",
  );

  // Passing both positional ref and --base fails with a clear argument error.
  const conflict = NodeChildProcess.spawnSync(
    process.execPath,
    ["scripts/check-changed.ts", "--base", "HEAD", "HEAD"],
    {
      cwd: project.root,
      encoding: "utf8",
      env: {
        ...env,
        TEMP: NodeOS.tmpdir(),
        RECORDS: NodePath.join(project.root, "records"),
      },
    },
  );
  expect(conflict.status).toBe(1);
  expect(conflict.stderr).toContain("not both");
});

// R2-B3: apps/marketing-only changes scope vp check to apps/marketing instead of falling back to all 49 packages.
it("scopes vp check to apps/marketing when only apps/marketing files change", () => {
  using project = launcherFixture();
  project.write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - apps/*\n");
  project.write("apps/marketing/package.json", JSON.stringify({ name: "@n9tools/marketing" }));
  project.write(
    "apps/marketing/tsconfig.json",
    JSON.stringify({ extends: "astro/tsconfigs/strict", include: ["src"] }),
  );
  project.write("apps/marketing/src/pages/index.astro", "---\n---\n<h1>Hi</h1>\n");
  project.git("add", ".");
  project.git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "add marketing app",
  );

  project.write("apps/marketing/src/pages/index.astro", "---\n---\n<h1>Hello</h1>\n");
  const res = project.run("", ["--no-cache"]);
  expect(res.status, res.stdout + res.stderr).toBe(0);

  const calls = project.calls();
  const checkCall = calls.find(({ args }) => args[0] === "exec");
  expect(checkCall?.args).toEqual([
    "exec",
    "effect-tsgo",
    "vp",
    "check",
    "--no-fmt",
    "--no-error-on-unmatched-pattern",
    "--",
    "apps/marketing",
  ]);
  expect(
    calls.some(
      ({ args }) =>
        args[0] === "run" && args.includes("@n9tools/marketing") && args.includes("typecheck"),
    ),
  ).toBe(true);
});

// R3-2 + R3-6: stripJsComments handles postfix `!`, control-flow `)`, and `default`, and trailing-slash relative paths resolve to index.* barrels.
it("handles postfix !, control-flow ), default regexes in extractModuleSpecifiers and trailing-slash barrel paths", () => {
  const sample = [
    'const ratio = a! / 2; // import "./commented-after-non-null";',
    "if (cond) /`/.test(s);",
    'import "./after-if-regex";',
    "export default /`/; ",
    'import "./after-default-regex";',
  ].join("\n");
  const specs = extractModuleSpecifiers(sample);
  expect(specs).toContain("./after-if-regex");
  expect(specs).toContain("./after-default-regex");
  expect(specs).not.toContain("./commented-after-non-null");

  expect(resolveSpecifierCandidates("./", "packages/core/src/foo.test.ts", [])).toContain(
    "packages/core/src/index.ts",
  );
  expect(resolveSpecifierCandidates("./", "packages/core/src/foo.test.ts", [])).not.toContain(
    "packages/core/src//index.ts",
  );
  expect(resolveSpecifierCandidates("./dir/", "packages/core/src/foo.test.ts", [])).toContain(
    "packages/core/src/dir/index.ts",
  );
  expect(resolveSpecifierCandidates("./dir/", "packages/core/src/foo.test.ts", [])).not.toContain(
    "packages/core/src/dir//index.ts",
  );
  expect(resolveSpecifierCandidates("./", "root.test.ts", [])).toContain("index.ts");
  expect(resolveSpecifierCandidates("../", "packages/core/src/sub/foo.test.ts", [])).toContain(
    "packages/core/src/index.ts",
  );
});

// R3-4: `--base=--octopus` (and any `-`-prefixed or unresolvable `--base`) fails closed with exit 1.
it("rejects option-injected --base values such as --base=--octopus fail-closed", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const injected = NodeChildProcess.spawnSync(
    process.execPath,
    ["scripts/check-changed.ts", "--base=--octopus", "--no-cache"],
    {
      cwd: project.root,
      encoding: "utf8",
      env: {
        ...env,
        TEMP: NodeOS.tmpdir(),
        RECORDS: NodePath.join(project.root, "records"),
      },
    },
  );
  expect(injected.status, injected.stdout + injected.stderr).toBe(1);
  expect(injected.stderr).toContain("must not be empty or start with '-'");

  const nonexistent = NodeChildProcess.spawnSync(
    process.execPath,
    ["scripts/check-changed.ts", "--base", "refs/heads/nonexistent-branch", "--no-cache"],
    {
      cwd: project.root,
      encoding: "utf8",
      env: {
        ...env,
        TEMP: NodeOS.tmpdir(),
        RECORDS: NodePath.join(project.root, "records"),
      },
    },
  );
  expect(nonexistent.status, nonexistent.stdout + nonexistent.stderr).toBe(1);
});

// R4: lexer/strip boundaries (ASI unary !, expression-closing }, contextual of, private names, regex </ guard, line terminators).
it("keeps lexer and comment stripping synchronized on R4 boundaries", () => {
  const sample = [
    "const foo = 1",
    '!/as any/.test(x); // import "./fake-asi";',
    'import "./real-1";',
    "const prev = 1",
    '!/["]/.test(s); // import "./fake-bang";',
    'import "./real-2";',
    'const div = {a: 1}! / 2; // import "./fake-div";',
    'function(){}! / 2; // import "./fake-func";',
    'class {}! / 2; // import "./fake-class";',
    'of! / 2; // import "./fake-of";',
    'const spread = [.../["]/.test(s)]; // import "./fake-spread";',
    'class C { #if = 1; #of = 2; #default = 3; m() { return this.#default / 2; } } // import "./fake-private";',
    'import "./real-3";',
  ].join("\n");
  const specs = extractModuleSpecifiers(sample);
  expect(specs).toContain("./real-1");
  expect(specs).toContain("./real-2");
  expect(specs).toContain("./real-3");
  expect(specs).not.toContain("./fake-asi");
  expect(specs).not.toContain("./fake-bang");
  expect(specs).not.toContain("./fake-div");
  expect(specs).not.toContain("./fake-func");
  expect(specs).not.toContain("./fake-class");
  expect(specs).not.toContain("./fake-of");
  expect(specs).not.toContain("./fake-spread");
  expect(specs).not.toContain("./fake-private");

  const tsxDefault =
    'const el = <Switch default />; // import "./fake-default";\nimport "./real-tsx";';
  expect(extractModuleSpecifiers(tsxDefault, true)).toEqual(["./real-tsx"]);

  const ltComparison = 'const ok = a</["]/.test(x); // import "./fake-lt";\nimport "./real-lt";';
  expect(extractModuleSpecifiers(ltComparison, false)).toEqual(["./real-lt"]);

  const crlf = 'const a = 1; // import "./fake-crlf";\r\nimport "./real-crlf";';
  expect(extractModuleSpecifiers(crlf)).toEqual(["./real-crlf"]);
  const u2028 = 'const a = 1; // import "./fake-u2028";\u2028import "./real-u2028";';
  expect(extractModuleSpecifiers(u2028)).toEqual(["./real-u2028"]);
  const u2029 = 'const a = 1; // import "./fake-u2029";\u2029import "./real-u2029";';
  expect(extractModuleSpecifiers(u2029)).toEqual(["./real-u2029"]);
});

// R5: helper comment stripping shares declaration/type/arrow brace classification with the quality lexer.
it("keeps export declarations and statement-closing braces synchronized in extractModuleSpecifiers", () => {
  const sample = 'export function f() {}\n/["]/.test(s); // import "./fake";\nimport "./real";';
  expect(extractModuleSpecifiers(sample, false)).toEqual(["./real"]);

  for (const declaration of [
    "type T = { a: string }",
    "export const f = () => { const x = 1; }",
    "export const f = () => {}",
    "export default class { m() {} }",
    "export default class {}",
    "export default function() {}",
    "export default async function() {}",
  ]) {
    const source = `${declaration}\n/["]/.test(s); // import "./fake";\nimport "./real";`;
    expect(extractModuleSpecifiers(source, false)).toEqual(["./real"]);
  }

  const objectDivision = 'const x = { a: 1 } / 2; // import "./fake";\nimport "./real";';
  expect(extractModuleSpecifiers(objectDivision, false)).toEqual(["./real"]);

  for (const sample of [
    'for (const x of of / 2 / 3) {}\n// import "./fake";\nimport "./real";',
    'for (let x = of / 2 / 3; x < 10; x++) {}\n// import "./fake";\nimport "./real";',
    'const z = 1;\n!function f() {} / 1 // import "./fake";\nimport "./real";',
    '"use strict"\nfunction f() {}\n/["]/.test(s); // import "./fake";\nimport "./real";',
  ]) {
    expect(extractModuleSpecifiers(sample, false)).toEqual(["./real"]);
  }

  for (const sample of [
    'const el = <div>hi</div> / 2 / 3; // import "./fake";\nimport "./real";',
    'const el = <Switch default /> / 2 / 3; // import "./fake";\nimport "./real";',
    'const C = () => <p>it\'s fine</p>; // import "./fake";\nimport "./real";',
    'const C = () => <p>Press ` key</p>; // import "./fake";\nimport "./real";',
  ]) {
    expect(extractModuleSpecifiers(sample, true)).toEqual(["./real"]);
  }
});

// R6: extractModuleSpecifiers mirrors declaration/ASI and JSX tag boundaries.
it("keeps R6 TSX generic function types and ASI boundaries synchronized", () => {
  expect(
    extractModuleSpecifiers(
      'type Fn = <T>(x: T) => T;\nvi.mock("./target");\nimport "./real";',
      true,
    ),
  ).toEqual(["./real", "./target"]);
  expect(
    extractModuleSpecifiers(
      'type T = string\n/["]/.test(s); // import "./fake";\nimport "./real";',
      false,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const C = () => <extendsFoo>(x)\n// import "./fake-comment"\ntext\n</extendsFoo>;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const C = () => <Foo<`a>import "./fake"`> x={1} />;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'type FilePostRender = <LAnnotation>(\n  fileContainer: HTMLElement,\n) => void;\nvi.mock("./target");\nimport "./real";',
      true,
    ),
  ).toEqual(["./real", "./target"]);
  expect(
    extractModuleSpecifiers(
      'function f(): void {}\n/["]/.test(s); // import "./fake";\nimport "./real";',
      false,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'declare const x: { a: string }\n/["]/.test(s); // import "./fake";\nimport "./real";',
      false,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const C = () => <extendsFoo>(x)\n  // import "./fake"\n  text\n</extendsFoo>;',
      true,
    ),
  ).toEqual([]);
  expect(
    extractModuleSpecifiers('const C = () => < div>import "./fake"</div>;\nimport "./real";', true),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers('const C = () => <É>import "./fake"</É>;\nimport "./real";', true),
  ).toEqual(["./real"]);
});

// R7: extractModuleSpecifiers stays synced on generic-arrow defaults, call signatures, and ASI JSX text.
it("closes R7 TSX generic-arrow defaults, type-angle, label, and JSX dependency gaps", () => {
  expect(
    extractModuleSpecifiers('const f = <T,>(x = /[)]/, y: T) => x;\nimport "./real";', true),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const f = <T,>(x = <Foo>/*</Foo>, y: T) => x;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'type Obj = { a: string; <T = any>(x: T): T };\n// import "./fake";\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'type Obj = { a: string; new <T = any>(x: T): T };\n// import "./fake";\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'type X = Foo\n<Foo>\n// import "./fake"\nany[]\n</Foo>;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const C = () => <Foo>(x): text</Foo>;\nconst f = (y) => y;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const C = () => <Foo text="\n// import \\"./fake\\"\n" />;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const C = () => <Foo<`${import("./target")}`> x={1} />;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real", "./target"]);
  expect(
    extractModuleSpecifiers(
      'a: b: {}\n/["]/.test(s); // import "./fake";\nimport "./real";',
      false,
    ),
  ).toEqual(["./real"]);
  expect(extractModuleSpecifiers('const s = `${`}`}`;\nimport "./real";', false)).toEqual([
    "./real",
  ]);
  expect(extractModuleSpecifiers("const s = `${`}`}`;", false)).toEqual([]);
});

// R8: helper lexer stays synchronized on division defaults, keyword JSX, and conditional-type regex.
it("keeps R8 division, JSX-keyword, and conditional-type regex cases synchronized", () => {
  for (const [source, isTsx] of [
    [
      'type T = U extends V\n  ? X\n  : Y\n/["]/.test(s); // import "./fake";\nimport "./real";',
      false,
    ],
    ['const f = <T,>(x = "a" / (b / c), y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = () => { return <Foo>)</Foo>; }, y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = () => { return <Foo>(</Foo>; }, y: T) => x;\nimport "./real";', true],
    ['const obj = { break: 1 }\n/ 2 // import "./fake";\nimport "./real";', false],
    ['const x = a == { a: 1 }\n/ 2 // import "./fake";\nimport "./real";', false],
    ['@dec class A {}\n/["]/.test(s); // import "./fake";\nimport "./real";', false],
  ] as const) {
    expect(extractModuleSpecifiers(source, isTsx)).toEqual(["./real"]);
  }
});

it("closes R9 division, comment, keyword JSX, and destructuring gaps synchronously", () => {
  for (const [source, isTsx] of [
    ['const f = <T,>(x = /a/ / (b / c), y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = { a: "}" } / (b / c), y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = { a: "{" } / (b / c), y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = cond ? 1 : { a: 1 } / (b / c), y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = function () {} / (b / c), y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = class {} / (b / c), y: T) => x;\nimport "./real";', true],
    ['const f = <T,>(x = "a" /*c*/ / (b / c), y: T) => x;\nimport "./real";', true],
    ['const { break: x } = obj\n/ 2 // import "./fake";\nimport "./real";', false],
  ] as const) {
    expect(extractModuleSpecifiers(source, isTsx)).toEqual(["./real"]);
  }
  expect(
    extractModuleSpecifiers(
      'const f = <T,>(x = () => { return /*c*/ <Foo>)</Foo>; }, y: T) => x;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const f = <T,>(x = () => { yield* <Foo>)</Foo>; }, y: T) => x;\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
});

it("closes R10 division regex, object regex, return type, for-of, and Unicode gaps", () => {
  for (const [source, isTsx] of [
    [
      'const f = <T,>(x = a / /)/.test(s), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = /a/ / /)/.test(s), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = { a: /}/ } / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = { a: /{}/ } / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = function (): number {} / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = function (): Promise<number> {} / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    ['for (const y of /)/.test(s)) {}\n// import "./fake";\nimport "./real";', false],
    [
      'const f = <T,>(x = () => { for (const y of /)/.test(s)) {} }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    ['const x = class 类<T> {} / (b / c);\n// import "./fake";\nimport "./real";', false],
    [
      'const f = <T,>(x = class 类<T> {} / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
  ] as const) {
    expect(extractModuleSpecifiers(source, isTsx)).toEqual(["./real"]);
  }
});

it("closes R10 P2 control-keyword JSX, escaped slash, comment, and object-key gaps", () => {
  for (const [source, isTsx] of [
    [
      'const f = <T,>(x = () => { if (a) {} <Foo>)</Foo>; }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = () => { while (a) <Foo>)</Foo>; }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = () => { for (const a of b) <Foo>)</Foo>; }, y: T) => x;\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = () => { with (o) <Foo>)</Foo>; }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = /\\// / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = { re: /}/ } / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = function () { return /}/; } / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = cond ? a /* ; */ : { a: 1 } / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = { default: { a: 1 } / (b / c) }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = { case: { a: 1 } / (b / c) }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = <Foo /> / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = <Foo></Foo> / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = class Foo extends (Bar) {} / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = a * <Foo>)</Foo>, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
  ] as const) {
    expect(extractModuleSpecifiers(source, isTsx)).toEqual(["./real"]);
  }
});

// R11: sentinel collision, for-of `of`, char-class regex, and astral identifier scans.
it("closes R11 keyword sentinel, of, char-class slash, and astral identifier gaps", () => {
  for (const [source, isTsx] of [
    [
      'const f = <T,>(x = delete /)/.test(s), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = () => { if (a) {} else /)/.test(s); }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = () => { switch (z) { case /)/: break; } }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const of = a;\nconst f = <T,>(x = of / /)/.test(s), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = /[//]/ / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = /[/*]/ / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    [
      'const f = <T,>(x = function 𝒙() { return /}/; } / (b / c), y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ],
    ['const 𝒙 = 1;\nconst y = 𝒙 / 2; // import "./fake";\nimport "./real";', false],
  ] as const) {
    expect(extractModuleSpecifiers(source, isTsx)).toEqual(["./real"]);
  }
  expect(
    extractModuleSpecifiers(
      'const f = <T,>(x = () => { for (const y of /)/.test(s)) {} }, y: T) => x;\n// import "./fake";\nimport "./real";',
      true,
    ),
  ).toEqual(["./real"]);
});

// R12: for-of header comments and expressions, line-comment char classes, and JSX close-tag division.
it("closes R12 for-of comment/of, line-comment char-class, and JSX close-tag gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  for (const [source, isTsx] of [
    [
      "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const y /* ( */ of /)/.test(s)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const y /* ; */ of /)/.test(s)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const y /* [ ] { } */ of /)/.test(s)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const y // )\n of /)/.test(s)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      'const f = <T,>(x = () => { for (const [a = " ) ; "] of /)/.test(s)) {} }, y: T) => x;' +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const [a = ` ) ; `] of /)/.test(s)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const [a = /) ;/] of /)/.test(s)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const of = 1;\nconst f = <T,>(x = () => { for (const y of of / (a / b)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const y of typeof of / (a / b)) {} }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { if (a)\n/[//]/.test(s); return <Foo>)</Foo> }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { if (a) {}\n/[//]/.test(s); return <Foo>)</Foo> }, y: T) => x;" +
        importTail,
      true,
    ],
    [
      "const f = <T,>(x = () => { for (const y of /[//]/.test(s)) {} return <Foo>)</Foo> }, y: T) => x;" +
        importTail,
      true,
    ],
    ["const f = <T,>(x = <Foo></Foo> / /)/.test(s), y: T) => x;" + importTail, true],
  ] as const) {
    expect(extractModuleSpecifiers(source, isTsx)).toEqual(["./real"]);
  }
  expect(
    extractModuleSpecifiers("for (const y /* ) */ of /)/.test(s)) {}" + importTail, false),
  ).toEqual(["./real"]);
});

// R13: cross-line for-of header continuation, nested templates, line continuations, and block-comment raw-open poisoning.
it("closes R13 cross-line for-of, nested template, continuation, and block-comment gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  for (const source of [
    "const f = <T,>(x = function () { for (const y\n of /[//]/.test(s)) {} } / (b / c), y: any) => x;",
    "const f = <T,>(x = class { m() { for (const y\n of /[//]/.test(s)) {} } } / (b / c), y: any) => x;",
    "const f = <T,>(x = { m() { for (const y\n of /[//]/.test(s)) {} } } / (b / c), y: any) => x;",
    "const f = <T,>(x = () => { for (\n  const y of /[//]/.test(s)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const y of { x: 1 } / (a / b)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const [a = `x ${`)`} z`] of /)/.test(s)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const [a = `x ${`(`} z`] of /)/.test(s)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const [a = `x ${`{`} z`] of /)/.test(s)) {} }, y: any) => x;",
    'const f = <T,>(x = () => { for (const [a = `x ${"`"} z`] of /)/.test(s)) {} }, y: any) => x;',
    "const f = <T,>(x = () => { for (const [a = `x\n`] // )\n of /)/.test(s)) {} }, y: any) => x;",
    'const f = <T,>(x = () => { for (const [a = "x\\\n)"] of /)/.test(s)) {} }, y: any) => x;',
    'const s = "/*";\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
    "const s = `/*`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
    "const r = /[/*]/;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
    "// /*\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
    'const f = <T,>(x = () => { for (const [a = "/*"] /* ) */ of /)/.test(s)) {} }, y: any) => x;',
  ] as const) {
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
});

// R14: block-comment matching starts from file start so multiline template/string continuations
// cannot fake a block-comment opener and poison backward for-of / generic-arrow parsing.
it("closes R14 multiline template block-comment poisoning gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  for (const source of [
    "const s = `line1\n  /* template fake`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
    "const s = `line1\n  /* template fake */`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
    'const s = "line1\\\n  /* template fake";\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
    'const s = `line1\n  ${"/*"} /* template fake`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
    "const s = `x\n/*`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
    'const s = "x\\\n/*";\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
    "const s = `line1\n  /* template fake`;\nfor (const y /* ) */ of /)/.test(s)) {}\nconst f = <T,>(x = 0, y: any) => x;",
    "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
    "const f1 = <T,>(x = () => { for (const [a = `x\n`] // ) `\n of /)/.test(s)) {} }, y: any) => x;",
    "const f2 = <T,>(x = () => { for (const [a = `x\n`] /* ` */ of /)/.test(s)) {} }, y: any) => x;",
    "const f3 = <T,>(x = () => { for (const [a = `x\n` + `y // )`] of /)/.test(s)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const [a = `x\n// )`] of /)/.test(s)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const [a = `x ${`y\n// )`}`] of /)/.test(s)) {} }, y: any) => x;",
  ]) {
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
  // F1 canonical: multiline template/string closing at line start, with same-line real block comment.
  expect(
    extractModuleSpecifiers(
      "const f = <T,>(x = () => { for (const [a = `x\n`] /* ) */\n of /)/.test(s)) {} }, y: any) => x;" +
        importTail,
      true,
    ),
  ).toEqual(["./real"]);
  expect(
    extractModuleSpecifiers(
      'const f = <T,>(x = () => { for (const [a = "x\\\n"] /* ) */\n of /)/.test(s)) {} }, y: any) => x;' +
        importTail,
      true,
    ),
  ).toEqual(["./real"]);
  // F3: function/class expressions on the for-of RHS use division after their closing brace.
  for (const header of [
    "function () { return 1; }",
    "function () {}",
    "class {}",
    "class { m() {} }",
    "async function () {}",
    "function* () {}",
    "(function () {})",
    "{ x: 1 }",
    "await {}",
  ]) {
    expect(
      extractModuleSpecifiers(
        `const f = <T,>(x = () => { for (const y of ${header} / (a / b)) {} }, y: any) => x;` +
          importTail,
        true,
      ),
    ).toEqual(["./real"]);
  }
});

// R15: JSX text must not be lexed as JS comments; statement blocks after colons and
// generic headers with arrows/strings must stay synchronized for TSX sources.
it("closes R15 JSX text, colon block, and generic header gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  const core =
    "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;";
  for (const source of [
    "const f = <T,>(x = { a: <div>// )</div>, b: 1 } / (c / d), y: any) => x;",
    "const el = <div>a /* b</div>;\n" + core,
    "const el = <div>it's</div>;\n" + core,
    'const el = <div>"</div>;\n' + core,
    "const el = <div>`</div>;\n" + core,
    "lbl: { } /[/*]/.test(s);\n" + core,
    "switch (x) { case 1: {} /[/*]/.test(s); }\n" + core,
    "switch (x) { case 1: function g() {} /[/*]/.test(s); }\n" + core,
    "switch (x) { case 1: class C {} /[/*]/.test(s); }\n" + core,
    "switch (x) { case 1: async function f() {} /[/*]/.test(s); }\n" + core,
  ]) {
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
  for (const header of [
    "function f<T extends () => void>() {}",
    'function f<T extends ">">() {}',
    'function f<T = ">">() {}',
    "function f<T /* > */>() {}",
    "function f<T extends `>`>() {}",
    'function f<T extends { a: ">" }>() {}',
    "function* f<T extends () => void>() {}",
    "async function f<T extends () => void>() {}",
    "class C<T = () => void> extends Base {}",
    "function f<T /* => */>() {}",
  ]) {
    expect(
      extractModuleSpecifiers(
        `const f = <T,>(x = () => { for (const y of ${header} / (a / b)) {} }, y: any) => x;` +
          importTail,
        true,
      ),
    ).toEqual(["./real"]);
  }
});

// R16: JSX attribute strings are literal in TSX; type/interface headers, default-export JSX,
// type-alias ASI boundaries, colon clauses, and nested generic headers must stay synchronized.
it("closes R16 JSX attribute, type/interface header, and generic header gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  const core =
    "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;";
  const tricky = "const g = <T,>(x = (\n  // x\n  /)/.test(s)\n), y: any) => x;";
  for (const source of [
    'const el = <div title="a\\" />;\n' + core,
    "const el = <div title='a\\' />;\n" + core,
    "const el = <div extends={1}>a /* b</div>;\n" + core,
    "const f = <const T = string>(x: T) => x;\n" + tricky,
    "const el = <Foo<`a`>>a /* b</Foo>;\n" + core,
    "export default <div>a /* b</div>;\n" + core,
    "type X = number\n/[/*]/.test(s);\n" + core,
    "type X = { }\n/[/*]/.test(s);\n" + core,
    "switch (x) { case a?.b: { } /[/*]/.test(s); }\n" + core,
    "switch (x) { case a ?? b: { } /[/*]/.test(s); }\n" + core,
    "x\nlbl: { } /[/*]/.test(s);\n" + core,
    "const f = <T,>(x = () => { for (const y of function f<T = (a: number // )\n) => void>() {} / (a / b)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const y of function f<T extends { a: () => void }>() {} / (a / b)) {} }, y: any) => x;",
    "const f = <T,>(x = () => { for (const y of function f<T extends [() => void]>() {} / (a / b)) {} }, y: any) => x;",
    "type X = { a: number }\nfoo(<T,>(x = { a: <div>// )</div>, b: 1 } / (c / d), y: any) => x);",
  ] as const) {
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
  expect(extractModuleSpecifiers('x\nlbl: { } /[/*]/.test(s);\nimport "./real";', true)).toEqual([
    "./real",
  ]);
});

// R17: type-alias trailing keywords, multiline block-comment line tracking, JSX tags that only
// look like generic parameter lists, template-interpolation JSX text, case ternaries, and
// comment-close slashes must keep TSX lexer synchronization intact.
it("closes R17 type-alias ASI, block-comment, JSX tag, template, and regex gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  const core =
    "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;";
  const tricky = "const g = <T,>(x = (\n  // x\n  /)/.test(s)\n), y: any) => x;";
  for (const keyword of [
    "extends",
    "abstract",
    "namespace",
    "module",
    "out",
    "is",
    "in",
    "as",
    "satisfies",
    "asserts",
    "function",
    "class",
    "implements",
  ]) {
    expect(
      extractModuleSpecifiers(`type X = ${keyword}\n/[/*]/.test(s);\n${tricky}` + importTail, true),
    ).toEqual(["./real"]);
  }
  for (const source of [
    "x /* \n */ lbl: { } /[/*]/.test(s);\n" + core,
    "x /* \r\n */ lbl: { } /[/*]/.test(s);\n" + core,
    "type X = number /*\n*/ /[/*]/.test(s);\n" + core,
    "const el = <div x extends y>a /* b</div>;\n" + core,
    "const el = <div x extends y={1}>a /* b</div>;\n" + core,
    "const el = <div x extends {...p}>a /* b</div>;\n" + core,
    "const el = <in T extends U>a /* b</in>;\n" + core,
    "const el = <out T extends U>a /* b</out>;\n" + core,
    "const el = <div in T extends U>a /* b</div>;\n" + core,
    "const f = <T // ?\nextends U>(x: T) => x;\n" + core,
    "const f = <T,>(x = `${<div>it's</div>}`) => x;\n" + core,
    'const f = <T,>(x = `${<div>"</div>}`) => x;\n' + core,
    "const f = <T,>(x = `${<div>// )</div>}`) => x;\n" + core,
    "const f = <T,>(x = `${<div>/* )</div>}`) => x;\n" + core,
    "switch (x) { case a ? b : d.e: { } /[/*]/.test(s); }\n" + core,
    "switch (x) { case a ? b : d ?? e: { } /[/*]/.test(s); }\n" + core,
    "const f = <T,>(x = /*\n*/ a / /)/.test(s)) => x;\nconst el = <div>a /* b</div>;\n" + core,
    'const of = Array; for (const x = class extends of["prototype"] {}; false; ) {}\n' + core,
    'type X = number\n(O)["constructor"]["prototype"].concat = () => ["evil"];\n' + core,
    'const x = cond\n  ?\n    foo\n  :\n    { a: 1 } / b // import "./fake";\n' + core,
    "type X = (x: unknown) => asserts x\n  is [string]\n/[/*]/.test(s);\n" + core,
    "type X = { a: number }[]\n/[/*]/.test(s);\n" + core,
  ] as const) {
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
  for (const source of [
    "const f = <T,>(x = `${<div>{foo}</div>}`, y: any) => x;",
    "const f = <T,>(x = `${<div a={1}>a'b</div>}`, y: any) => x;",
    'const f = <T,>(x = `${<div>{foo} import "./fake-text"</div>}`, y: any) => x;',
    "const f = <T,>(x = ~<div>a'b</div>, y: any) => x;",
    "const f = <T,>(x = 1 % <div>a'b</div>, y: any) => x;",
    "const f = <T,>(x = 1 ^ <div>a'b</div>, y: any) => x;",
    "const f = <T,>(x = a / <div>a'b</div>, y: any) => x;",
    "const f = <T,>(x = [...<div>a'b</div>], y: any) => x;",
    "const f = <T,>(x = `${[...<div>a'b</div>]}`, y: any) => x;",
    "const f = <T,>(x = `${a < <div>a'b</div>}`, y: any) => x;",
    "const f = <T,>(x = `${1 << <div>a'b</div>}`, y: any) => x;",
    "const v = cond ? x as\nT : { a: 1 } / /[a/*]/.test(s);\n" + core,
    "const v = cond ? x satisfies\nT : { a: 1 } / /[a/*]/.test(s);\n" + core,
    "const v = cond ? x instanceof\nFoo : { a: 1 } / /[a/*]/.test(s);\n" + core,
    "const v = cond ? typeof\nx : { a: 1 } / /[a/*]/.test(s);\n" + core,
    "const v = cond ? !\nx: { a: 1 } / /[a/*]/.test(s);\n" + core,
  ] as const) {
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
  expect(extractModuleSpecifiers(core + importTail, true)).toEqual(["./real"]);
});

// R19: literal-type for-of bindings, spread generic arrows, bang-prefixed multiline
// ternaries, and type-alias ASI boundaries must stay synchronized.
it("closes R19 literal for-of, spread generic arrow, bang ternary, and type-alias ASI gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  for (const type of [
    '"a"',
    "'a'",
    "`a`",
    "`a${string}`",
    '"a" | "b"',
    "1",
    "-1",
    "1n",
    "0x10",
    "1.5",
  ]) {
    const source = `const f = <T,>(x = () => { for (const y: ${type} of /)/.test(s)) {} }, y: any) => x;`;
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
  for (const source of [
    'const f = <T,>(x = [...<T,>(y: any) => "</T>"]) => x;',
    "const v = cond ?\n  !!\n  x: { a: 1 } / /[a/*]/.test(s);\nconst bad: any = 1;",
    "const v = cond ?\n  ! !\n  x: { a: 1 } / /[a/*]/.test(s);\nconst bad: any = 1;",
    "type X\n= number\n/[/*]/.test(s);\nconst f = <T,>(x = () => { for (const y: Array<string> of /[/*]/.test(s)) {} }, y: any) => x;",
    "type X = (x: unknown) => asserts x\n  is [string]\n/[/*]/.test(s);\nconst f = <T,>(x = () => { for (const y: Array<string> of /[/*]/.test(s)) {} }, y: any) => x;",
  ]) {
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
});

// R20: trailing-dot numeric types and contextual keyword type endpoints in typed for-of,
// plus parenthesized/function predicate types after a multiline `is`.
it("closes R20 typed for-of endpoints and multiline type predicates", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  for (const type of ["5.", "let", "const", "await", "yield", "var", "in"]) {
    const source = `const f = <T,>(x = () => { for (const y: ${type} of /[/*]/.test(s)) {} }, y: string) => x;`;
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
  for (const predicate of ["(string)", "`a=b`", "() => Function"]) {
    const source = `type X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test(s);\nconst bad: any = 1;`;
    expect(extractModuleSpecifiers(source + importTail, true)).toEqual(["./real"]);
  }
});

// R21: multiline asserts predicates accept angle, union, intersection, negative-number, and
// template type starts (including interpolation and escapes).
it("closes R21 multiline predicate type starts and config for-in bypass gaps", () => {
  const importTail = '\n// import "./fake";\nimport "./real";';
  const predicates = [
    "<T>(x: T) => T",
    "| string",
    "& string",
    ".5",
    "-.5",
    "`a${string}`",
    "`a\\`b`",
  ];
  for (const predicate of predicates) {
    const helperSource = `type X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test(s);`;
    expect(extractModuleSpecifiers(helperSource + importTail, true)).toEqual(["./real"]);
  }
  expect(
    extractModuleSpecifiers(
      `const as: any = Array;\nfor (const x: any in of / 2 / 3) {}\n// import "./fake";\nimport "./real";`,
      true,
    ),
  ).toEqual(["./real"]);
});
