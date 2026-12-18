// oxlint-disable effecttsgo/node-builtin-import -- verifies native task caching in isolated subprocesses.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  cachedTestRequestFileEnv,
  cachedTestTasks,
  createCachedTestRunEnv,
  matchesTestPath,
  readCachedTestRequest,
  readRunSummary,
} from "./cached-tests.ts";

describe("cachedTestTasks", () => {
  it("reuses individual results across unrelated directories, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    let runId = 0;
    const run = (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) =>
      new Promise<number | null>((resolve, reject) => {
        runId += 1;
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              N9_CACHED_TESTS: JSON.stringify({
                run: String(runId),
                files,
                groupSize: 1,
                uncached,
              }),
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    const summary = async () =>
      readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
        (task) => task.result.CacheHit,
      ).length;
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestInclude, cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.N9_CACHED_TESTS, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};`,
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "a.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test,expect} from "vite-plus/test"; test("independent",()=>expect(1).toBe(1));',
      );
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello");
      await NodeFSP.mkdir(NodePath.join(directory, "other"));
      expect(await run()).toBe(0);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "other/unrelated.ts"), "export {};");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await run(["b.test.ts"])).toBe(0);
      expect(await summary()).toBe(1);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello changed");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "broken");
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello again");
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
      );
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("sends large file lists through a manifest file and preserves path filters", async () => {
    const fixture = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-manifest-"));
    const request = {
      run: "manifest",
      files: Array.from({ length: 2601 }, (_, index) =>
        index % 2 === 0
          ? `packages/contracts/src/fixtures/large-${index}.test.ts`
          : `packages/shared/src/fixtures/large-${index}.test.ts`,
      ),
      groupSize: 1,
      uncached: ["packages/contracts/src/fixtures/large-0.test.ts"],
    };
    const run = createCachedTestRunEnv(request, {
      ...process.env,
      N9_CACHED_TESTS: "stale",
      [cachedTestRequestFileEnv]: "/stale/request.json",
    });
    try {
      const serialized = JSON.stringify(request);
      expect(Buffer.byteLength(serialized)).toBeGreaterThan(128 * 1024);
      expect(run.env.N9_CACHED_TESTS).toBeUndefined();
      expect(Buffer.byteLength(run.env[cachedTestRequestFileEnv]!)).toBeLessThan(1024);
      expect(readCachedTestRequest(run.env)).toBe(serialized);
      expect(readCachedTestRequest({ N9_CACHED_TESTS: "legacy" })).toBe("legacy");

      const tests = request.files.filter((file) => matchesTestPath(file, ["packages/contracts"]));
      expect(tests).toHaveLength(1301);
      expect(tests.every((file) => file.startsWith("packages/contracts/"))).toBe(true);
      expect(
        request.files.filter((file) =>
          matchesTestPath(file, ["packages/contracts/src/fixtures/large-1"]),
        ),
      ).toEqual([]);

      const root = NodePath.resolve(import.meta.dirname, "../..");
      const tasks = cachedTestTasks(readCachedTestRequest(run.env), root);
      const taskNames = Object.keys(tasks).filter(
        (name) => name !== "test-cache" && name !== "test-cache:run",
      );
      expect(taskNames).toHaveLength(request.files.length);
      expect(
        Object.values(tasks).find((task) => task.command.includes("large-0.test.ts"))?.cache,
      ).toBe(false);

      await NodeFSP.mkdir(NodePath.join(fixture, "node_modules"));
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(fixture, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(fixture, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(fixture, "vite.config.ts"),
        `import {cachedTestTasks, readCachedTestRequest} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(readCachedTestRequest(), import.meta.dirname)},test:{include:["**/*.test.ts"]}};`,
      );
      const child = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const spawned = NodeChildProcess.spawn(
            process.execPath,
            [
              NodePath.join(root, "node_modules/vite-plus/dist/bin.js"),
              "run",
              "--dry-run",
              "--json",
              "test-cache",
            ],
            {
              cwd: fixture,
              env: {
                ...run.env,
                NODE_OPTIONS: "",
                VP_REMOTE_CACHE: "off",
                N9_CACHED_TEST_INCLUDE: "",
                VITE_CACHE_PATH: NodePath.join(fixture, "cache"),
                PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let output = "";
          spawned.stdout?.on("data", (chunk) => {
            output += chunk;
          });
          spawned.once("error", reject);
          spawned.once("close", (code) => resolve({ code, output }));
        },
      );
      expect(child.code).toBe(0);
      const plan = JSON.parse(child.output) as { plan: Record<string, unknown> };
      expect(Object.keys(plan.plan)).toHaveLength(request.files.length + 2);
    } finally {
      run.cleanup();
      await NodeFSP.rm(fixture, { recursive: true, force: true });
    }
  });
});
