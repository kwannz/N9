// 职责：守住 process-greenfield 的编排顺序、规格/t4.json 内容、recursive-dev 载荷、清理与取消零副作用。
// 边界：纯/假执行器驱动 runGreenfield，不启动真实引擎、模型或 git；辅助函数验证邻近 worktree 位置与分支。
// 核心不变量：Spec 取消不触发任何 git 变更；清理总在收尾发生且仅合入成功后删分支；载荷满足 recursive-dev schema。

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";
// oxlint-disable effecttsgo/node-builtin-import -- tests inspect real git state and host paths in temp fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ApprovedSpec } from "../process/clarifySpec.ts";
import { WorkflowStop } from "../workflow.ts";
import {
  GREENFIELD_WORKFLOW_NAME,
  greenfield,
  greenfieldBootstrapFiles,
  greenfieldIntegrationLocation,
  greenfieldShortRunId,
  greenfieldT4Json,
  ensureGreenfieldIntegrationSpec,
  type GreenfieldExecutor,
  type GreenfieldInvokeOutcome,
  type GreenfieldProbe,
  runGreenfield,
} from "./greenfield.ts";
import { builtinDefinitions } from "./index.ts";
import { PROCESS_PLAYBOOKS } from "./playbooks/index.ts";
import type { ProcessPayload } from "./playbooks/runner.ts";
import { type RecursivePayload, RecursiveResult, recursiveDev } from "./recursiveDev.ts";

const sha = (character: string) => character.repeat(40);
const decodeRecursivePayload = Schema.decodeExit(recursiveDev.payload);

const approvedSpec = (overrides: Partial<ApprovedSpec> = {}): ApprovedSpec => ({
  slug: "greenfield-demo",
  title: "Greenfield Demo",
  specMarkdown: "# Greenfield Demo\n\nBuild a small CLI.",
  specPath: "docs/spec/greenfield-demo.md",
  proposedScripts: [{ id: "test", command: "echo ok" }],
  rounds: 0,
  qaHistory: [],
  ...overrides,
});

const mergedResult = (task: string): RecursiveResult => ({
  task,
  decision: "leaf",
  depth: 0,
  tasks: [],
  issues: [],
  integration: { head: sha("a"), merged: [], resolved: [] },
  landing: { outcome: "merged", commit: sha("b") },
  verdict: "VERIFIED",
});

const payload = (overrides: Partial<ProcessPayload> = {}): ProcessPayload => ({
  thread: { threadId: "thread-1" },
  project: "project-1",
  runtimeMode: "auto-accept-edits",
  task: "Build a small CLI.",
  workspaceRoot: "/work/demo",
  clarifierModel: { instanceId: "claude", model: "clarifier-a" },
  builderModel: { instanceId: "pi", model: "builder-a" },
  reviewers: [{ vendor: "anthropic", instanceId: "claude", model: "clarifier-a" }],
  ...overrides,
});

interface FakeOptions {
  readonly runId?: string;
  readonly probe?: GreenfieldProbe;
  readonly spec?: ApprovedSpec;
  readonly clarifyFailure?: string;
  readonly bootstrap?: { readonly baseRef: string; readonly destinationBranch: string };
  readonly integrationBaseRef?: string;
  readonly invoke?: (payload: RecursivePayload) => GreenfieldInvokeOutcome;
}

const fakeExecutor = (options: FakeOptions = {}) => {
  const runId = options.runId ?? "run-12345678";
  const spec = options.spec ?? approvedSpec();
  const calls = {
    order: [] as string[],
    probes: [] as Array<{ readonly workspaceRoot: string }>,
    clarifies: [] as Array<{
      readonly task: string;
      readonly workspaceRoot: string;
      readonly workspaceEmpty: boolean;
      readonly writeToDisk: boolean;
    }>,
    bootstraps: [] as Array<Parameters<GreenfieldExecutor["bootstrap"]>[0]>,
    integrations: [] as Array<Parameters<GreenfieldExecutor["prepareIntegration"]>[0]>,
    invokes: [] as Array<RecursivePayload>,
    cleanups: [] as Array<Parameters<GreenfieldExecutor["cleanup"]>[0]>,
  };
  const executor: GreenfieldExecutor = {
    probeWorkspace: (input) => {
      calls.order.push("probe");
      calls.probes.push(input);
      return Effect.succeed(options.probe ?? { hasGitHead: false, isEmpty: true });
    },
    clarify: (input) => {
      calls.order.push("clarify");
      calls.clarifies.push(input);
      return options.clarifyFailure === undefined
        ? Effect.succeed(spec)
        : Effect.fail(new WorkflowStop({ reason: options.clarifyFailure }));
    },
    bootstrap: (input) => {
      calls.order.push("bootstrap");
      calls.bootstraps.push(input);
      return Effect.succeed(options.bootstrap ?? { baseRef: sha("1"), destinationBranch: "main" });
    },
    prepareIntegration: (input) => {
      calls.order.push("prepare");
      calls.integrations.push(input);
      const location = greenfieldIntegrationLocation(NodePath, input.workspaceRoot, runId);
      return Effect.succeed({
        worktreePath: location.path,
        branch: location.branch,
        baseRef: options.integrationBaseRef ?? input.baseRef ?? "HEAD",
      });
    },
    invokeRecursiveDev: (recursivePayload) => {
      calls.order.push("invoke");
      calls.invokes.push(recursivePayload);
      return Effect.succeed(
        options.invoke?.(recursivePayload) ?? {
          outcome: "completed",
          value: mergedResult(recursivePayload.task),
        },
      );
    },
    cleanup: (input) => {
      calls.order.push("cleanup");
      calls.cleanups.push(input);
      return Effect.void;
    },
  };
  return { executor, calls };
};

it.effect(
  "bootstraps an empty repo, validates recursive-dev payload, and cleans up after merge",
  () =>
    Effect.gen(function* () {
      const runId = "run-12345678-abcdef";
      const spec = approvedSpec();
      const { executor, calls } = fakeExecutor({ runId, spec });
      const result = yield* runGreenfield(payload(), runId, executor);

      assert.strictEqual(result.verdict, "VERIFIED");
      assert.strictEqual(result.landing?.outcome, "merged");
      assert.deepStrictEqual(calls.order, [
        "probe",
        "clarify",
        "bootstrap",
        "prepare",
        "invoke",
        "cleanup",
      ]);
      assert.deepStrictEqual(calls.clarifies, [
        {
          task: "Build a small CLI.",
          workspaceRoot: "/work/demo",
          workspaceEmpty: true,
          writeToDisk: false,
        },
      ]);
      assert.strictEqual(calls.bootstraps.length, 1);
      const bootstrap = calls.bootstraps[0]!;
      assert.strictEqual(bootstrap.workspaceRoot, "/work/demo");
      assert.strictEqual(bootstrap.project, "project-1");
      assert.strictEqual(bootstrap.spec, spec);
      assert.deepStrictEqual(bootstrap.approvedScripts, spec.proposedScripts);
      assert.deepStrictEqual(bootstrap.builderModel, payload().builderModel);

      assert.strictEqual(calls.invokes.length, 1);
      const recursive = calls.invokes[0]!;
      assert.include(recursive.task, "Approved specification: docs/spec/greenfield-demo.md");
      assert.include(recursive.task, spec.specMarkdown);
      const decoded = decodeRecursivePayload(recursive);
      assert.isTrue(Exit.isSuccess(decoded), JSON.stringify(decoded));
      const location = greenfieldIntegrationLocation(NodePath, "/work/demo", runId);
      assert.strictEqual(recursive.baseRef, sha("1"));
      assert.strictEqual(recursive.project, "project-1");
      assert.strictEqual(recursive.runtimeMode, "auto-accept-edits");
      assert.deepStrictEqual(recursive.builder, {
        vendor: "pi",
        instanceId: "pi",
        model: "builder-a",
      });
      assert.deepStrictEqual(recursive.evaluator, {
        vendor: "anthropic",
        instanceId: "claude",
        model: "clarifier-a",
      });
      assert.deepStrictEqual(recursive.reviewers, payload().reviewers);
      assert.deepStrictEqual(recursive.approvedScripts, spec.proposedScripts);
      assert.deepStrictEqual(recursive.integration, {
        cwd: location.path,
        branch: location.branch,
        humanApproved: true,
      });
      assert.deepStrictEqual(recursive.destination, { cwd: "/work/demo", branch: "main" });
      assert.strictEqual(recursive.confirmDecomposition, false);

      assert.deepStrictEqual(calls.cleanups, [
        {
          workspaceRoot: "/work/demo",
          worktreePath: location.path,
          branch: location.branch,
          merged: true,
        },
      ]);

      const files = greenfieldBootstrapFiles(spec, spec.proposedScripts);
      assert.strictEqual(files[spec.specPath], spec.specMarkdown);
      assert.strictEqual(files["t4.json"], greenfieldT4Json(spec.proposedScripts));
      const parsed = JSON.parse(files["t4.json"]!) as {
        readonly $schema: string;
        readonly scripts: ReadonlyArray<{
          readonly name: string;
          readonly command: string;
          readonly icon?: string;
        }>;
      };
      assert.strictEqual(parsed.$schema, "https://t4.codes/schema/t4.json");
      assert.deepStrictEqual(parsed.scripts, [{ name: "test", command: "echo ok", icon: "test" }]);
    }),
);

it.effect(
  "prepares an adjacent integration worktree for an existing repo without bootstrapping",
  () =>
    Effect.gen(function* () {
      const runId = "run-existing";
      const spec = approvedSpec();
      const { executor, calls } = fakeExecutor({
        runId,
        spec,
        probe: { hasGitHead: true, isEmpty: false, currentBranch: "feature/cli" },
        integrationBaseRef: sha("9"),
      });
      yield* runGreenfield(
        payload({
          workspaceRoot: "/work/existing",
          baseRef: "feature/cli",
          approvedScripts: [{ id: "test", command: "pnpm test" }],
        }),
        runId,
        executor,
      );

      assert.deepStrictEqual(calls.order, ["probe", "clarify", "prepare", "invoke", "cleanup"]);
      assert.deepStrictEqual(calls.clarifies[0], {
        task: "Build a small CLI.",
        workspaceRoot: "/work/existing",
        workspaceEmpty: false,
        writeToDisk: false,
      });
      assert.strictEqual(calls.bootstraps.length, 0);
      assert.deepStrictEqual(calls.integrations[0], {
        workspaceRoot: "/work/existing",
        spec,
        hasGitHead: true,
        baseRef: "feature/cli",
      });
      const recursive = calls.invokes[0]!;
      assert.include(recursive.task, "Approved specification: docs/spec/greenfield-demo.md");
      assert.include(recursive.task, spec.specMarkdown);
      assert.strictEqual(recursive.baseRef, sha("9"));
      assert.deepStrictEqual(recursive.approvedScripts, [{ id: "test", command: "pnpm test" }]);
      assert.deepStrictEqual(recursive.destination, {
        cwd: "/work/existing",
        branch: "feature/cli",
      });
      assert.strictEqual(calls.cleanups[0]?.merged, true);
    }),
);

it.effect("cleans up without deleting the branch when recursive-dev rejects or fails", () =>
  Effect.gen(function* () {
    const rejected = fakeExecutor({
      invoke: (input) => ({
        outcome: "completed",
        value: {
          ...mergedResult(input.task),
          landing: { outcome: "rejected" },
        },
      }),
    });
    const rejectedResult = yield* runGreenfield(payload(), "run-rejected", rejected.executor);
    assert.strictEqual(rejectedResult.landing?.outcome, "rejected");
    assert.strictEqual(rejected.calls.cleanups.length, 1);
    assert.strictEqual(rejected.calls.cleanups[0]?.merged, false);

    const failed = fakeExecutor({
      invoke: () => ({ outcome: "failed", reason: "boom" }),
    });
    const failure = yield* Effect.flip(runGreenfield(payload(), "run-failed", failed.executor));
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure.reason, "recursive-dev failed: boom");
    assert.strictEqual(failed.calls.cleanups.length, 1);
    assert.strictEqual(failed.calls.cleanups[0]?.merged, false);
  }),
);

it.effect("stops on spec cancellation with zero git side effects", () =>
  Effect.gen(function* () {
    for (const probe of [
      { hasGitHead: false, isEmpty: true },
      { hasGitHead: true, isEmpty: false, currentBranch: "main" },
    ] satisfies ReadonlyArray<GreenfieldProbe>) {
      const { executor, calls } = fakeExecutor({
        probe,
        clarifyFailure: "The person cancelled the spec.",
      });
      const failure = yield* Effect.flip(runGreenfield(payload(), "run-cancelled", executor));
      assert.strictEqual(failure._tag, "WorkflowStop");
      assert.include(failure.reason, "cancelled the spec");
      assert.deepStrictEqual(calls.order, ["probe", "clarify"]);
      assert.strictEqual(calls.bootstraps.length, 0);
      assert.strictEqual(calls.integrations.length, 0);
      assert.strictEqual(calls.invokes.length, 0);
      assert.strictEqual(calls.cleanups.length, 0);
    }
  }),
);

it.effect("never mutates git when a spec is cancelled for arbitrary tasks, roots and run ids", () =>
  Effect.gen(function* () {
    const segment = fc
      .string({ minLength: 1, maxLength: 12 })
      .map((value) => value.replace(/[^a-zA-Z0-9_-]/gu, "x"))
      .filter((value) => value.length > 0);
    const cases = fc.sample(
      fc.record({
        task: fc
          .string({ minLength: 1, maxLength: 80 })
          .map((value) => (value.trim() === "" ? "Build it." : value)),
        parent: segment,
        name: segment,
        rawRunId: fc.string({ maxLength: 32 }),
      }),
      { numRuns: 60 },
    );
    for (const input of cases) {
      const runId = input.rawRunId === "" ? "run" : input.rawRunId;
      const workspaceRoot = `/workspace/${input.parent}/${input.name}`;
      const { executor, calls } = fakeExecutor({
        runId,
        clarifyFailure: "The person cancelled the spec.",
        probe: { hasGitHead: false, isEmpty: true },
      });
      const failure = yield* Effect.flip(
        runGreenfield(payload({ task: input.task, workspaceRoot }), runId, executor),
      );
      assert.strictEqual(failure._tag, "WorkflowStop");
      assert.deepStrictEqual(calls.order, ["probe", "clarify"]);
      assert.strictEqual(calls.bootstraps.length, 0);
      assert.strictEqual(calls.integrations.length, 0);
      assert.strictEqual(calls.invokes.length, 0);
      assert.strictEqual(calls.cleanups.length, 0);
    }
  }),
);

it("keeps integration worktrees adjacent and branches deterministic for arbitrary inputs", () => {
  const segment = fc
    .string({ minLength: 1, maxLength: 12 })
    .map((value) => value.replace(/[^a-zA-Z0-9_-]/gu, "x"))
    .filter((value) => value.length > 0);
  fc.assert(
    fc.property(
      fc.array(segment, { minLength: 1, maxLength: 4 }),
      fc.string({ maxLength: 32 }),
      (segments, runId) => {
        const root = NodePath.join("/workspace", ...segments);
        const location = greenfieldIntegrationLocation(NodePath, root, runId);
        const short = greenfieldShortRunId(runId);
        assert.strictEqual(location.branch, `t4/greenfield/${short}`);
        assert.strictEqual(NodePath.dirname(location.path), NodePath.dirname(root));
        assert.strictEqual(
          NodePath.basename(location.path),
          `${NodePath.basename(root)}.t4-integration-${short}`,
        );
        assert.isFalse(location.path.startsWith("/tmp/"));
        assert.match(location.branch, /^t4\/greenfield\/[a-z0-9]+$/u);
        assert.isAtMost(short.length, 8);
        assert.strictEqual(
          greenfieldIntegrationLocation(NodePath, root, runId).path,
          location.path,
        );
      },
    ),
    { numRuns: 200 },
  );
});

it.effect("updates a stale spec on the integration branch without touching workspaceRoot", () =>
  Effect.gen(function* () {
    const tempRoot = yield* Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-greenfield-spec-update-")),
    );
    yield* Effect.gen(function* () {
      const runId = "run-existing-spec";
      const workspaceRoot = NodePath.join(tempRoot, "repo");
      const location = greenfieldIntegrationLocation(NodePath, workspaceRoot, runId);
      const spec = approvedSpec();
      const stale = "# Old spec\n";
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
          encoding: "utf8",
        }).trim();
      const baseRef = yield* Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "docs", "spec"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspaceRoot, spec.specPath), stale);
        git(workspaceRoot, ["init", "-q", "-b", "main"]);
        git(workspaceRoot, ["add", "-A"]);
        git(workspaceRoot, [
          "-c",
          "user.name=T",
          "-c",
          "user.email=t@t",
          "commit",
          "-qm",
          "initial",
        ]);
        git(workspaceRoot, ["worktree", "add", "-q", "-b", location.branch, location.path, "HEAD"]);
        return git(location.path, ["rev-parse", "HEAD"]);
      });

      const updatedRef = yield* ensureGreenfieldIntegrationSpec({
        worktreePath: location.path,
        spec,
        baseRef,
        hasGitHead: true,
      });
      assert.notStrictEqual(updatedRef, baseRef);
      assert.strictEqual(
        yield* Effect.sync(() =>
          NodeFS.readFileSync(NodePath.join(location.path, spec.specPath), "utf8"),
        ),
        spec.specMarkdown,
      );
      assert.strictEqual(
        yield* Effect.sync(() =>
          NodeFS.readFileSync(NodePath.join(workspaceRoot, spec.specPath), "utf8"),
        ),
        stale,
      );
      assert.strictEqual(
        yield* Effect.sync(() => git(workspaceRoot, ["status", "--porcelain"])),
        "",
      );
      assert.strictEqual(
        yield* Effect.sync(() => git(location.path, ["log", "-1", "--pretty=%s"])),
        `Update approved specification: ${spec.title}`,
      );

      const unchangedRef = yield* ensureGreenfieldIntegrationSpec({
        worktreePath: location.path,
        spec,
        baseRef: updatedRef,
        hasGitHead: true,
      });
      assert.strictEqual(unchangedRef, updatedRef);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("registers process-greenfield without changing the seven process playbooks", () => {
  assert.strictEqual(GREENFIELD_WORKFLOW_NAME, "process-greenfield");
  assert.strictEqual(greenfield.version, 1);
  assert.deepStrictEqual(greenfield.asks, {
    process: "Process gate",
    "recursive-dev": "Recursive dev gate",
  });
  assert.deepStrictEqual(greenfield.resumeAfter, []);
  assert.isTrue(
    builtinDefinitions.some(
      (definition) => definition.name === "process-greenfield" && definition.version === 1,
    ),
  );
  assert.strictEqual(PROCESS_PLAYBOOKS.length, 7);
});
