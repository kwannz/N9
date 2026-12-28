// 职责：守住 process-greenfield 的编排顺序、规格/n9.json 内容、recursive-dev 载荷、清理与取消零副作用。
// 边界：纯/假执行器驱动 runGreenfield，不启动真实引擎、模型或 git；辅助函数验证邻近 worktree 位置与分支。
// 核心不变量：Spec 取消不触发任何 git 变更；未合入保留 worktree/分支并补写规格；载荷满足 recursive-dev schema。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PROJECT_FILE_SCHEMA_URL } from "@n9tools/contracts";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
// oxlint-disable effecttsgo/node-builtin-import -- tests inspect real git state and host paths in temp fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import WorkflowsMigration from "../../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import AuthSessionsMigration from "../../persistence/Migrations/031_AuthAuthorizationScopes.ts";
import WorkflowRunLinkOriginMigration from "../../persistence/ForkMigrations/F017_WorkflowRunLinkOrigin.ts";
import type { ApprovedSpec } from "../process/clarifySpec.ts";
import { type AgentResult, WorkflowAgents } from "../WorkflowAgents.ts";
import * as WorkflowEngine from "../WorkflowEngine.ts";
import * as Workflows from "../Workflows.ts";
import { workflow, type WorkflowDefinition, WorkflowStop } from "../workflow.ts";
import {
  GREENFIELD_WORKFLOW_NAME,
  WorkflowProjectBridge,
  bootstrapWorkspace,
  cleanGreenfieldWorkspaceSpec,
  cleanupGreenfieldWorkspace,
  ensureGreenfieldIntegrationSpec,
  greenfield,
  greenfieldBootstrapFiles,
  greenfieldBootstrapVerificationFailure,
  greenfieldIntegrationLocation,
  greenfieldShortRunId,
  greenfieldN9Json,
  makeWorkflowGreenfieldExecutor,
  probeWorkspace,
  runGreenfield,
  type GreenfieldBootstrapInput,
  type GreenfieldCleanupInput,
  type GreenfieldExecutor,
  type GreenfieldInvokeOutcome,
  type GreenfieldProbe,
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
  readonly cleanDestinationSpec?: boolean;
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
    syncScripts: [] as Array<{
      readonly projectId: string;
      readonly scripts: ReadonlyArray<{ readonly id: string; readonly command: string }>;
    }>,
    notices: [] as Array<{
      readonly threadId: string;
      readonly stepKey: string;
      readonly title: string;
      readonly text: string;
    }>,
    cleanSpecs: [] as Array<{ readonly workspaceRoot: string; readonly spec: ApprovedSpec }>,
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
    syncProjectScripts: (input) => {
      calls.syncScripts.push(input);
      return Effect.void;
    },
    postNotice: (input) => {
      calls.notices.push(input);
      return Effect.void;
    },
    ...(options.cleanDestinationSpec === true
      ? {
          cleanDestinationSpec: (input: {
            readonly workspaceRoot: string;
            readonly spec: ApprovedSpec;
          }) => {
            calls.order.push("clean-spec");
            calls.cleanSpecs.push(input);
            return Effect.void;
          },
        }
      : {}),
  };
  return { executor, calls };
};

type AgentStartInput = Parameters<WorkflowAgents["Service"]["start"]>[0];

interface ScriptedTurn {
  readonly output?: Schema.Json;
  readonly ending?: "completed" | "failed" | "stopped";
  readonly detail?: string;
}

interface RecordedAgentStart {
  readonly key: string;
  readonly step: string;
  readonly prompt: string;
  readonly model: AgentStartInput["model"];
  readonly project: string | undefined;
  readonly thread: string | undefined;
  readonly launch: AgentStartInput["launch"];
}

const scriptedAgents = () => {
  const turns = new Map<
    string,
    { readonly threadId: string; readonly turnId: string; readonly script: ScriptedTurn }
  >();
  const started = new Map<string, { readonly threadId: string; readonly turnId: string }>();
  const starts: Array<RecordedAgentStart> = [];
  let queue: ReadonlyArray<ScriptedTurn> = [];
  let index = 0;
  let threads = 0;
  const service = WorkflowAgents.of({
    start: (input: AgentStartInput) => {
      const known = started.get(input.key);
      if (known !== undefined) return Effect.succeed(known);
      const script = queue[Math.min(index, queue.length - 1)] ?? {};
      index += 1;
      const turn = { threadId: input.thread ?? `thread-${++threads}`, turnId: input.key };
      started.set(input.key, { threadId: turn.threadId, turnId: turn.turnId });
      turns.set(input.key, { ...turn, script });
      starts.push({
        key: input.key,
        step: input.origin.step,
        prompt: input.prompt,
        model: input.model,
        project: input.project,
        thread: input.thread,
        launch: input.launch,
      });
      return Effect.succeed(turn);
    },
    result: (turn): Effect.Effect<AgentResult> => {
      const script = turns.get(turn.turnId)?.script ?? {};
      return Effect.succeed({
        ending: script.ending ?? "completed",
        detail: script.detail ?? "",
        reply: "",
        ...(script.output === undefined ? {} : { output: script.output }),
      } satisfies AgentResult);
    },
    report: () => Effect.succeed({ branch: "branch-test" }),
    interrupt: () => Effect.succeed("ended" as const),
  });
  return {
    service,
    starts,
    setOutputs: (outputs: ReadonlyArray<ScriptedTurn>) => {
      queue = outputs;
      index = 0;
    },
  };
};

let engineRunCounter = 0;

const runSingleWorkflow = (
  definition: WorkflowDefinition,
  agents: WorkflowAgents["Service"],
  options: {
    readonly bridge?: WorkflowProjectBridge["Service"] | undefined;
    readonly input?: unknown;
  } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "n9-greenfield-engine-",
    });
    const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
    yield* Effect.provide(
      Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
        Effect.andThen(WorkflowRunTagsMigration),
        Effect.andThen(WorkflowMailSenderMigration),
        Effect.andThen(WorkflowPoolsMigration),
        Effect.andThen(WorkflowRunSubjectMigration),
        Effect.andThen(WorkflowOpenedRunReceiptsMigration),
        Effect.andThen(WorkflowRunTagIndexMigration),
        Effect.andThen(WorkflowRunResultPreviewsMigration),
        Effect.andThen(AuthSessionsMigration),
        Effect.andThen(WorkflowRunLinkOriginMigration),
      ),
      database,
    );
    const services =
      options.bridge === undefined
        ? Layer.succeed(WorkflowAgents, agents)
        : Layer.merge(
            Layer.succeed(WorkflowAgents, agents),
            Layer.succeed(WorkflowProjectBridge, options.bridge),
          );
    const engine = WorkflowEngine.layer([definition]).pipe(
      Layer.provide(services),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
    const clock = yield* Latch.make(true);
    const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
      Effect.raceFirst(
        Effect.scoped(Effect.provide(use, engine)),
        Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
      );
    return yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        engineRunCounter += 1;
        const started = yield* workflows.start(definition.name, options.input ?? {}, {
          idempotencyKey: `greenfield-test-${engineRunCounter}`,
        });
        return yield* workflows.waitFor(
          started.runId,
          (run) =>
            run.status === "completed" || run.status === "stopped" || run.status === "paused",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const bootstrapDefinition = (input: GreenfieldBootstrapInput) =>
  workflow(
    "test-greenfield-bootstrap",
    {
      version: 1,
      payload: Schema.Struct({}),
      returns: Schema.Struct({ baseRef: Schema.String, destinationBranch: Schema.String }),
    },
    () => bootstrapWorkspace(input),
  );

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
          writeToDisk: true,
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
        vendor: "unknown",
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
          spec,
        },
      ]);
      assert.deepStrictEqual(
        calls.notices.map((notice) => notice.stepKey),
        ["spec-approved", "summary"],
      );
      assert.include(calls.notices[1]?.title ?? "", "merged");
      assert.include(calls.notices[1]?.text ?? "", sha("b"));

      const files = greenfieldBootstrapFiles(spec, spec.proposedScripts);
      assert.strictEqual(files[spec.specPath], spec.specMarkdown);
      assert.strictEqual(files["n9.json"], greenfieldN9Json(spec.proposedScripts));
      const parsed = JSON.parse(files["n9.json"]!) as {
        readonly $schema: string;
        readonly scripts: ReadonlyArray<{
          readonly name: string;
          readonly command: string;
          readonly icon?: string;
        }>;
      };
      assert.strictEqual(parsed.$schema, PROJECT_FILE_SCHEMA_URL);
      assert.strictEqual(parsed.$schema, "n9.schema.json");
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
        writeToDisk: true,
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
        assert.strictEqual(location.branch, `n9/greenfield/${short}`);
        assert.strictEqual(NodePath.dirname(location.path), NodePath.dirname(root));
        assert.strictEqual(
          NodePath.basename(location.path),
          `${NodePath.basename(root)}.n9-integration-${short}`,
        );
        assert.isFalse(location.path.startsWith("/tmp/"));
        assert.match(location.branch, /^n9\/greenfield\/[a-z0-9]+$/u);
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
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-greenfield-spec-update-")),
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

it.effect("probes an N9 template repo needing bootstrap and leaves project repos alone", () =>
  Effect.gen(function* () {
    const tempRoot = yield* Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-greenfield-probe-")),
    );
    yield* Effect.gen(function* () {
      const templateRoot = NodePath.join(tempRoot, "template");
      const projectRoot = NodePath.join(tempRoot, "project");
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      const commit = (cwd: string) =>
        git(cwd, ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "initial"]);
      yield* Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.join(templateRoot, "assets"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(templateRoot, "README.md"), "# Template\n");
        NodeFS.writeFileSync(NodePath.join(templateRoot, "assets", "icon.svg"), "<svg/>");
        NodeFS.writeFileSync(NodePath.join(templateRoot, ".gitignore"), "node_modules\n");
        git(templateRoot, ["init", "-q", "-b", "main"]);
        git(templateRoot, ["add", "-A"]);
        commit(templateRoot);

        NodeFS.mkdirSync(projectRoot, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(projectRoot, "README.md"), "# Project\n");
        NodeFS.writeFileSync(NodePath.join(projectRoot, "package.json"), "{}\n");
        git(projectRoot, ["init", "-q", "-b", "main"]);
        git(projectRoot, ["add", "-A"]);
        commit(projectRoot);
      });

      const templateProbe = yield* probeWorkspace(templateRoot);
      assert.strictEqual(templateProbe.hasGitHead, true);
      assert.strictEqual(templateProbe.needsBootstrap, true);
      assert.strictEqual(templateProbe.currentBranch, "main");

      const projectProbe = yield* probeWorkspace(projectRoot);
      assert.strictEqual(projectProbe.hasGitHead, true);
      assert.isUndefined(projectProbe.needsBootstrap);

      // A template-shaped first commit with a second commit is a real repo.
      yield* Effect.sync(() => {
        NodeFS.writeFileSync(NodePath.join(templateRoot, "notes.txt"), "second\n");
        git(templateRoot, ["add", "-A"]);
        commit(templateRoot);
      });
      const twoCommitProbe = yield* probeWorkspace(templateRoot);
      assert.isUndefined(twoCommitProbe.needsBootstrap);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "bootstrap on an N9 template repo keeps the existing branch and does not re-init git",
  () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.sync(() =>
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-greenfield-template-bootstrap-")),
      );
      yield* Effect.gen(function* () {
        const workspaceRoot = NodePath.join(tempRoot, "repo");
        const git = (cwd: string, args: ReadonlyArray<string>) =>
          NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
        yield* Effect.sync(() => {
          NodeFS.mkdirSync(NodePath.join(workspaceRoot, "assets"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(workspaceRoot, "README.md"), "# Template\n");
          NodeFS.writeFileSync(NodePath.join(workspaceRoot, "assets", "icon.svg"), "<svg/>");
          NodeFS.writeFileSync(NodePath.join(workspaceRoot, ".gitignore"), "node_modules\n");
          git(workspaceRoot, ["init", "-q", "-b", "template-branch"]);
          git(workspaceRoot, ["add", "-A"]);
          git(workspaceRoot, [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@t",
            "commit",
            "-qm",
            "template",
          ]);
        });
        const agents = scriptedAgents();
        agents.setOutputs([
          {
            output: {
              passed: true,
              results: [{ id: "test", command: "echo ok", exitCode: 0, summary: "ok" }],
            },
          },
        ]);
        const spec = approvedSpec();
        const run = yield* runSingleWorkflow(
          bootstrapDefinition({
            workspaceRoot,
            task: "Build a small CLI.",
            spec,
            approvedScripts: spec.proposedScripts,
            project: "project-1",
            runtimeMode: "auto-accept-edits",
            builderModel: {
              instanceId: "pi",
              model: "builder-a",
              options: [{ id: "reasoning", value: "high" }],
            },
          }),
          agents.service,
        );
        assert.strictEqual(run.status, "completed");
        assert.deepStrictEqual(run.result, {
          baseRef: git(workspaceRoot, ["rev-parse", "HEAD"]),
          destinationBranch: "template-branch",
        });
        assert.strictEqual(git(workspaceRoot, ["rev-list", "--count", "HEAD"]), "2");
        assert.strictEqual(
          git(workspaceRoot, ["log", "-1", "--pretty=%s"]),
          "Initial greenfield baseline",
        );
        assert.isTrue(NodeFS.existsSync(NodePath.join(workspaceRoot, spec.specPath)));
        assert.isTrue(NodeFS.existsSync(NodePath.join(workspaceRoot, "n9.json")));
        assert.strictEqual(agents.starts.length, 1);
        assert.deepStrictEqual(agents.starts[0]?.model?.options, [
          { id: "reasoning", value: "high" },
        ]);
        assert.strictEqual(agents.starts[0]?.launch?.runtimeMode, "auto-accept-edits");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tempRoot, { recursive: true, force: true });
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("Stage-0 bootstrap self-heals a failing script across three builder attempts", () =>
  Effect.gen(function* () {
    const tempRoot = yield* Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-greenfield-heal-")),
    );
    yield* Effect.gen(function* () {
      const workspaceRoot = NodePath.join(tempRoot, "repo");
      const agents = scriptedAgents();
      const failing = {
        passed: false,
        results: [{ id: "test", command: "echo ok", exitCode: 1, summary: "still failing" }],
      };
      agents.setOutputs([
        { output: failing },
        { output: failing },
        {
          output: {
            passed: true,
            results: [{ id: "test", command: "echo ok", exitCode: 0, summary: "ok" }],
          },
        },
      ]);
      const spec = approvedSpec();
      const run = yield* runSingleWorkflow(
        bootstrapDefinition({
          workspaceRoot,
          task: "Build a small CLI.",
          spec,
          approvedScripts: spec.proposedScripts,
          project: "project-1",
          runtimeMode: "approval-required",
          builderModel: { instanceId: "pi", model: "builder-a" },
        }),
        agents.service,
      );
      assert.strictEqual(run.status, "completed");
      const git = (args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", ["-C", workspaceRoot, ...args], {
          encoding: "utf8",
        }).trim();
      assert.strictEqual(git(["rev-list", "--count", "HEAD"]), "1");
      assert.strictEqual(git(["log", "-1", "--pretty=%s"]), "Initial greenfield baseline");
      assert.strictEqual(agents.starts.length, 3);
      assert.strictEqual(agents.starts[0]?.project, "project-1");
      assert.strictEqual(agents.starts[0]?.launch?.runtimeMode, "approval-required");
      assert.strictEqual(agents.starts[1]?.thread, "thread-1");
      assert.isUndefined(agents.starts[1]?.project);
      assert.isUndefined(agents.starts[1]?.model);
      assert.include(agents.starts[1]?.prompt ?? "", "exited 1");
      assert.strictEqual(agents.starts[2]?.thread, "thread-1");
      assert.include(agents.starts[2]?.prompt ?? "", "still failing");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("Stage-0 stops cleanly after three failed verification attempts instead of dying", () =>
  Effect.gen(function* () {
    const tempRoot = yield* Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-greenfield-fail-")),
    );
    yield* Effect.gen(function* () {
      const workspaceRoot = NodePath.join(tempRoot, "repo");
      const agents = scriptedAgents();
      const failing = {
        passed: true,
        results: [{ id: "test", command: "echo ok", exitCode: 2, summary: "broken" }],
      };
      agents.setOutputs([{ output: failing }, { output: failing }, { output: failing }]);
      const spec = approvedSpec();
      const run = yield* runSingleWorkflow(
        bootstrapDefinition({
          workspaceRoot,
          task: "Build a small CLI.",
          spec,
          approvedScripts: spec.proposedScripts,
          project: "project-1",
        }),
        agents.service,
      );
      assert.strictEqual(run.status, "stopped");
      assert.include(run.detail ?? "", "Greenfield bootstrap verification failed after 3 attempts");
      assert.strictEqual(agents.starts.length, 3);
      const head = NodeChildProcess.spawnSync("git", ["-C", workspaceRoot, "rev-parse", "HEAD"], {
        encoding: "utf8",
      });
      assert.notStrictEqual(head.status, 0);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("property: bootstrap verification reports exactly the missing or nonzero scripts", () => {
  const scripts = [
    { id: "test", command: "pnpm test" },
    { id: "lint", command: "pnpm lint" },
  ];
  const option = fc.record({
    passed: fc.boolean(),
    exitCode: fc.constantFrom(0, 1, 2),
  });
  fc.assert(
    fc.property(option, option, (first, second) => {
      const results = [
        { id: "test", command: "pnpm test", exitCode: first.exitCode, summary: "s" },
        { id: "lint", command: "pnpm lint", exitCode: second.exitCode, summary: "s" },
      ];
      const failure = greenfieldBootstrapVerificationFailure(
        { passed: first.passed && second.passed, results },
        scripts,
      );
      assert.strictEqual(
        failure === undefined,
        first.passed && second.passed && first.exitCode === 0 && second.exitCode === 0,
      );
      assert.strictEqual(
        greenfieldBootstrapVerificationFailure(
          { passed: true, results: [results[0]!] },
          scripts,
        )?.includes("missing"),
        true,
      );
      assert.strictEqual(
        greenfieldBootstrapVerificationFailure({ passed: false, results }, scripts) !== undefined,
        true,
      );
    }),
    { numRuns: 100 },
  );
});

it.effect("cleanup preserves worktree and branch when not merged and rewrites the spec", () =>
  Effect.gen(function* () {
    const tempRoot = yield* Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-greenfield-cleanup-")),
    );
    yield* Effect.gen(function* () {
      const workspaceRoot = NodePath.join(tempRoot, "repo");
      const worktreePath = `${workspaceRoot}.n9-integration-keep`;
      const branch = "n9/greenfield/keep";
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      yield* Effect.sync(() => {
        NodeFS.mkdirSync(workspaceRoot, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspaceRoot, "README.md"), "# Repo\n");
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
        git(workspaceRoot, ["worktree", "add", "-q", "-b", branch, worktreePath, "HEAD"]);
      });
      const spec = approvedSpec({ specMarkdown: "# Approved after unmerged stop\n" });
      const cleanupInput: GreenfieldCleanupInput = {
        workspaceRoot,
        worktreePath,
        branch,
        merged: false,
        spec,
      };
      yield* cleanupGreenfieldWorkspace(cleanupInput);
      assert.isTrue(NodeFS.existsSync(worktreePath));
      assert.include(git(workspaceRoot, ["branch", "--list", branch]), branch);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(workspaceRoot, spec.specPath), "utf8"),
        spec.specMarkdown,
      );
      assert.include(git(workspaceRoot, ["worktree", "list"]), worktreePath);

      const mergedWorktree = `${workspaceRoot}.n9-integration-merged`;
      const mergedBranch = "n9/greenfield/merged";
      yield* Effect.sync(() => {
        git(workspaceRoot, ["worktree", "add", "-q", "-b", mergedBranch, mergedWorktree, "HEAD"]);
      });
      yield* cleanupGreenfieldWorkspace({
        workspaceRoot,
        worktreePath: mergedWorktree,
        branch: mergedBranch,
        merged: true,
      });
      assert.isFalse(NodeFS.existsSync(mergedWorktree));
      assert.strictEqual(git(workspaceRoot, ["branch", "--list", mergedBranch]), "");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cleans an untracked workspace spec before merge and restores a tracked dirty spec", () =>
  Effect.gen(function* () {
    const tempRoot = yield* Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-greenfield-spec-conflict-")),
    );
    yield* Effect.gen(function* () {
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      const spec = approvedSpec();
      const workspaceRoot = NodePath.join(tempRoot, "repo");
      const worktreePath = `${workspaceRoot}.n9-integration-spec`;
      const branch = "n9/greenfield/spec";
      yield* Effect.sync(() => {
        NodeFS.mkdirSync(workspaceRoot, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspaceRoot, "README.md"), "# Repo\n");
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
        git(workspaceRoot, ["worktree", "add", "-q", "-b", branch, worktreePath, "HEAD"]);
      });
      yield* ensureGreenfieldIntegrationSpec({
        worktreePath,
        spec,
        baseRef: git(worktreePath, ["rev-parse", "HEAD"]),
        hasGitHead: true,
      });
      yield* Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.join(workspaceRoot, "docs", "spec"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(workspaceRoot, spec.specPath), spec.specMarkdown);
      });
      assert.strictEqual(
        yield* Effect.sync(
          () =>
            NodeChildProcess.spawnSync("git", ["-C", workspaceRoot, "merge", "--no-edit", branch], {
              encoding: "utf8",
            }).status,
        ),
        1,
      );
      yield* cleanGreenfieldWorkspaceSpec(workspaceRoot, spec.specPath);
      assert.isFalse(NodeFS.existsSync(NodePath.join(workspaceRoot, spec.specPath)));
      const merged = yield* Effect.sync(() =>
        NodeChildProcess.spawnSync("git", ["-C", workspaceRoot, "merge", "--no-edit", branch], {
          encoding: "utf8",
        }),
      );
      assert.strictEqual(merged.status, 0, merged.stderr);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(workspaceRoot, spec.specPath), "utf8"),
        spec.specMarkdown,
      );

      // Tracked spec with uncommitted edits is restored cleanly before a merge.
      const trackedRoot = NodePath.join(tempRoot, "tracked");
      yield* Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.join(trackedRoot, "docs", "spec"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(trackedRoot, spec.specPath), "# Old spec\n");
        git(trackedRoot, ["init", "-q", "-b", "main"]);
        git(trackedRoot, ["add", "-A"]);
        git(trackedRoot, ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "initial"]);
        NodeFS.writeFileSync(NodePath.join(trackedRoot, spec.specPath), "# Dirty spec\n");
      });
      yield* cleanGreenfieldWorkspaceSpec(trackedRoot, spec.specPath);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(trackedRoot, spec.specPath), "utf8"),
        "# Old spec\n",
      );
      assert.strictEqual(git(trackedRoot, ["status", "--porcelain"]), "");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "runGreenfield syncs approved scripts, cleans the destination spec, and posts notices",
  () =>
    Effect.gen(function* () {
      const spec = approvedSpec();
      const runId = "run-sync-notice";
      const { executor, calls } = fakeExecutor({
        runId,
        spec,
        probe: { hasGitHead: true, isEmpty: false, currentBranch: "main" },
        cleanDestinationSpec: true,
        invoke: (input) => ({
          outcome: "completed",
          value: { ...mergedResult(input.task), landing: { outcome: "rejected" } },
        }),
      });
      yield* runGreenfield(
        payload({ approvedScripts: [{ id: "lint", command: "pnpm lint" }] }),
        runId,
        executor,
      );
      assert.deepStrictEqual(calls.order, [
        "probe",
        "clarify",
        "prepare",
        "clean-spec",
        "invoke",
        "cleanup",
      ]);
      assert.deepStrictEqual(calls.cleanSpecs, [{ workspaceRoot: "/work/demo", spec }]);
      assert.deepStrictEqual(calls.syncScripts, [
        { projectId: "project-1", scripts: [{ id: "lint", command: "pnpm lint" }] },
      ]);
      assert.deepStrictEqual(
        calls.notices.map((notice) => notice.stepKey),
        ["spec-approved", "summary"],
      );
      assert.include(calls.notices[0]?.title ?? "", spec.title);
      assert.include(calls.notices[0]?.text ?? "", spec.specPath);
      assert.include(calls.notices[0]?.text ?? "", "pnpm lint");
      assert.strictEqual(calls.notices[1]?.threadId, "thread-1");
      assert.include(calls.notices[1]?.text ?? "", "not merged");
      assert.include(calls.notices[1]?.text ?? "", "Preserved worktree:");
      assert.include(calls.notices[1]?.text ?? "", "Preserved branch:");
      assert.strictEqual(calls.cleanups[0]?.merged, false);
      assert.strictEqual(calls.cleanups[0]?.spec, spec);
    }),
);

it.effect("runGreenfield posts a stopped summary notice after spec approval", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      invoke: () => ({ outcome: "failed", reason: "merge exploded" }),
    });
    const failure = yield* Effect.flip(runGreenfield(payload(), "run-stop-notice", executor));
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.deepStrictEqual(
      calls.notices.map((notice) => notice.stepKey),
      ["spec-approved", "summary"],
    );
    assert.include(calls.notices[1]?.title ?? "", "stopped");
    assert.include(calls.notices[1]?.text ?? "", "merge exploded");
    assert.include(calls.notices[1]?.text ?? "", "Preserved worktree:");
  }),
);

it.effect(
  "WorkflowProjectBridge receives project script syncs and thread notices when provided",
  () =>
    Effect.gen(function* () {
      const syncs: Array<{
        readonly projectId: string;
        readonly scripts: ReadonlyArray<{ readonly id: string; readonly command: string }>;
      }> = [];
      const notices: Array<{
        readonly threadId: string;
        readonly stepKey: string;
        readonly title: string;
        readonly text: string;
      }> = [];
      const bridge = WorkflowProjectBridge.of({
        syncProjectScripts: (input) => {
          syncs.push(input);
          return Effect.void;
        },
        postThreadNotice: (input) => {
          notices.push(input);
          return Effect.void;
        },
      });
      const agents = scriptedAgents();
      const definition = workflow(
        "test-greenfield-bridge",
        { version: 1, payload: Schema.Struct({}), returns: Schema.Void },
        () =>
          Effect.gen(function* () {
            const executor = makeWorkflowGreenfieldExecutor(payload(), "run-bridge");
            if (executor.syncProjectScripts !== undefined) {
              yield* executor.syncProjectScripts({
                projectId: "project-1",
                scripts: [{ id: "test", command: "echo ok" }],
              });
            }
            if (executor.postNotice !== undefined) {
              yield* executor.postNotice({
                threadId: "thread-1",
                stepKey: "spec-approved",
                title: "Spec approved: Demo",
                text: "Approved specification: Demo",
              });
            }
          }),
      );
      const run = yield* runSingleWorkflow(definition, agents.service, { bridge });
      assert.strictEqual(run.status, "completed");
      assert.deepStrictEqual(syncs, [
        { projectId: "project-1", scripts: [{ id: "test", command: "echo ok" }] },
      ]);
      assert.deepStrictEqual(notices, [
        {
          threadId: "thread-1",
          stepKey: "run-bridge:spec-approved",
          title: "Spec approved: Demo",
          text: "Approved specification: Demo",
        },
      ]);
      const skipped = yield* runSingleWorkflow(definition, scriptedAgents().service);
      assert.strictEqual(skipped.status, "completed");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("property: modelRefOf keeps vendor fallback and selection options across payloads", () =>
  Effect.gen(function* () {
    const option = fc.record({
      id: fc.constantFrom("reasoning", "mode", "effort"),
      value: fc.oneof(fc.string({ minLength: 1, maxLength: 8 }), fc.boolean()),
    });
    const cases = fc.sample(
      fc.record({
        instanceId: fc.constantFrom("openai", "anthropic", "custom"),
        model: fc.constantFrom("gpt-5", "claude-opus", "deepseek-chat", "mystery"),
        options: fc.array(option, { maxLength: 3 }),
        reviewerOptions: fc.array(option, { maxLength: 3 }),
      }),
      { numRuns: 40 },
    );
    for (const sample of cases) {
      const { executor, calls } = fakeExecutor();
      yield* runGreenfield(
        payload({
          project: "project-1",
          clarifierModel: { instanceId: "claude", model: "clarifier-a" },
          builderModel: {
            instanceId: sample.instanceId,
            model: sample.model,
            ...(sample.options.length === 0 ? {} : { options: sample.options }),
          },
          reviewers: [
            {
              vendor: "matched-vendor",
              instanceId: sample.instanceId,
              model: sample.model,
              ...(sample.reviewerOptions.length === 0 ? {} : { options: sample.reviewerOptions }),
            },
          ],
        }),
        "run-property",
        executor,
      );
      const recursive = calls.invokes[0]!;
      assert.strictEqual(recursive.builder.vendor, "matched-vendor");
      const expectedOptions = sample.options.length === 0 ? sample.reviewerOptions : sample.options;
      assert.deepStrictEqual(
        recursive.builder.options,
        expectedOptions.length === 0 ? undefined : expectedOptions,
      );
      assert.strictEqual(recursive.reviewers[0]?.vendor, "matched-vendor");
    }
  }),
);

it("property: greenfield n9.json always references the shared local schema", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          id: fc.constantFrom("test", "lint", "build", "custom"),
          command: fc
            .string({ minLength: 1, maxLength: 40 })
            .filter((value) => value.trim() !== ""),
        }),
        { minLength: 1, maxLength: 5 },
      ),
      (scripts) => {
        const parsed = JSON.parse(greenfieldN9Json(scripts)) as {
          readonly $schema: string;
          readonly scripts: ReadonlyArray<{ readonly name: string; readonly command: string }>;
        };
        assert.strictEqual(parsed.$schema, PROJECT_FILE_SCHEMA_URL);
        assert.strictEqual(parsed.$schema, "n9.schema.json");
        assert.deepStrictEqual(
          parsed.scripts.map((script) => [script.name, script.command]),
          scripts.map((script) => [script.id, script.command]),
        );
      },
    ),
    { numRuns: 100 },
  );
});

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
