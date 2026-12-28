// 职责：守住 recursive-dev 的护栏与流程：预算截断、环路拒绝、尝试上限、冲突再验证与终局合入。
// 边界：单元部分用假执行者，不启动引擎；集成部分用真引擎 + 假代理，在步骤边界注入崩溃后重放。
// 核心不变量：重放不重复派发/建 issue；深度与任务预算不越界；目标分支恒异于集成分支；full-access 自动终局合入，其余模式合入前必须人工确认。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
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
import { GitVcsDriver, type GitMergeInput, type GitMergeResult } from "../../vcs/GitVcsDriver.ts";
import { type AgentModel, type AgentResult, WorkflowAgents } from "../WorkflowAgents.ts";
import * as WorkflowEngine from "../WorkflowEngine.ts";
import { unavailable, WorkflowForge, WorkflowForgeError } from "../WorkflowForge.ts";
import * as Workflows from "../Workflows.ts";
import type { WorkflowRun } from "../WorkflowStore.ts";
import { interrogate } from "./interrogate.ts";
import {
  type ChildInput,
  type ChildOutcome,
  DEFAULT_MAX_DEPTH,
  DEFAULT_TASK_BUDGET,
  type Evaluation,
  type InterrogationOutcome,
  type IssueInput,
  type IssueOutcome,
  type MergeInput,
  type MergeOutcome,
  type RecursiveExecutor,
  type RecursivePayload,
  type RecursiveResult,
  type ScriptRunInput,
  type ScriptReport,
  type TaskRunInput,
  type TaskRunOutcome,
  allocateBudget,
  combineVerdicts,
  findDependencyCycle,
  issueMarkerOf,
  limitsOf,
  makeRecursiveDev,
  planDecision,
  realRecursiveExecutor,
  recursiveDev,
  runRecursiveDev,
  scriptVerificationBrief,
} from "./recursiveDev.ts";

const sha = (character: string) => character.repeat(40);

const decodeRecursivePayload = Schema.decodeUnknownExit(recursiveDev.payload);

const ALL_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RecursivePayload["runtimeMode"]>;

const payload = (overrides: Partial<RecursivePayload> = {}): RecursivePayload => ({
  task: "Add a rate-limit filter with a CLI flag and tests.",
  project: "project-1",
  baseRef: "origin/main",
  runtimeMode: "approval-required",
  builder: { vendor: "anthropic", instanceId: "claude", model: "opus" },
  evaluator: { vendor: "anthropic", instanceId: "claude", model: "opus" },
  reviewers: [
    { vendor: "anthropic", instanceId: "claude", model: "opus" },
    { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
  ],
  approvedScripts: [{ id: "test", command: "pnpm test" }],
  integration: { cwd: "/work/integration", branch: "n9/integration", humanApproved: true },
  destination: { cwd: "/work/destination", branch: "main" },
  ...overrides,
});

interface FakeOptions {
  readonly evaluations?: ReadonlyArray<Evaluation | undefined>;
  readonly implement?: (input: TaskRunInput) => TaskRunOutcome;
  readonly verifyScripts?: (input: ScriptRunInput) => ScriptReport | undefined;
  readonly interrogate?: (input: { readonly name: string }) => InterrogationOutcome | undefined;
  readonly resolve?: (input: { readonly name: string }) => TaskRunOutcome;
  readonly confirm?: (input: {
    readonly dialog: string;
    readonly choices: ReadonlyArray<string>;
  }) => string | undefined;
  readonly merge?: (input: MergeInput) => MergeOutcome;
  readonly createIssue?: (input: IssueInput) => IssueOutcome | undefined;
  readonly child?: (input: ChildInput) => ChildOutcome;
}

const fakeExecutor = (options: FakeOptions = {}) => {
  const calls = {
    evaluations: [] as Array<{ task: string; depth: number; maxDepth: number; budget: number }>,
    implements: [] as TaskRunInput[],
    verifyScripts: [] as ScriptRunInput[],
    interrogations: [] as Array<{ name: string; baseRef: string }>,
    resolves: [] as Array<{ name: string; childCommit: string; files: ReadonlyArray<string> }>,
    confirms: [] as Array<{ dialog: string; choices: ReadonlyArray<string>; title: string }>,
    merges: [] as MergeInput[],
    issues: [] as IssueInput[],
    children: [] as ChildInput[],
  };
  let evaluations = 0;
  let heads = 0;
  const executor: RecursiveExecutor = {
    evaluate: (input) => {
      calls.evaluations.push(input);
      const next = options.evaluations?.[evaluations];
      evaluations += 1;
      return Effect.succeed(next);
    },
    implement: (input) => {
      calls.implements.push(input);
      return Effect.succeed(
        options.implement?.(input) ?? {
          report: { commit: sha("a") },
          thread: { threadId: "thread-1" },
          branch: "branch-1",
        },
      );
    },
    verifyScripts: (input) => {
      calls.verifyScripts.push(input);
      return Effect.succeed(
        options.verifyScripts?.(input) ?? {
          scripts: [{ id: "test", exitCode: 0 }],
        },
      );
    },
    interrogate: (input) => {
      calls.interrogations.push({ name: input.name, baseRef: input.baseRef });
      return Effect.succeed(
        options.interrogate?.(input) ?? {
          verdict: "VERIFIED",
          findings: 0,
          reviewers: 2,
          vendors: ["anthropic", "deepseek"],
        },
      );
    },
    resolve: (input) => {
      calls.resolves.push({
        name: input.name,
        childCommit: input.childCommit,
        files: input.files,
      });
      return Effect.succeed(
        options.resolve?.(input) ?? {
          report: { commit: sha("c"), parents: [input.childCommit] },
          thread: { threadId: "resolver-1" },
          branch: "branch-resolver",
        },
      );
    },
    confirm: (input) => {
      calls.confirms.push({ dialog: input.dialog, choices: input.choices, title: input.title });
      return Effect.succeed(options.confirm?.(input) ?? "approve");
    },
    merge: (input) => {
      calls.merges.push(input);
      heads += 1;
      return Effect.succeed(
        options.merge?.(input) ?? { status: "merged", commit: `head-${heads}` },
      );
    },
    createIssue: (input) => {
      calls.issues.push(input);
      return Effect.succeed(
        options.createIssue?.(input) ?? {
          key: `LOCAL-${input.id}`,
          url: `https://local.example/issues/${input.id}`,
        },
      );
    },
    child: (input) => {
      calls.children.push(input);
      return Effect.succeed(
        options.child?.(input) ?? {
          outcome: "failed" as const,
          reason: "no child configured",
        },
      );
    },
  };
  return { executor, calls };
};

const verifiedChild = (input: ChildInput, commit: string, branch: string): ChildOutcome => ({
  outcome: "completed",
  value: {
    task: input.payload.task,
    decision: "leaf",
    depth: input.payload.depth ?? 0,
    tasks: [
      {
        id: "root",
        title: input.payload.task,
        status: "verified",
        attempts: 1,
        verifications: [],
        commit,
        branch,
      },
    ],
    issues: [],
    verdict: "VERIFIED",
  } satisfies RecursiveResult,
});

it("defaults and caps the recursion guards", () => {
  assert.deepStrictEqual(limitsOf(payload()), {
    depth: 0,
    maxDepth: DEFAULT_MAX_DEPTH,
    budget: DEFAULT_TASK_BUDGET,
  });
  // invoke 深度上限是 5（含调用方自身），深度 4 的 run 无法再起 interrogate；4/5 不可用，钳到 3。
  assert.deepStrictEqual(limitsOf(payload({ maxDepth: 9 })), {
    depth: 0,
    maxDepth: 3,
    budget: DEFAULT_TASK_BUDGET,
  });
  assert.deepStrictEqual(limitsOf(payload({ maxDepth: 1, depth: 2, budget: 4 })), {
    depth: 2,
    maxDepth: 1,
    budget: 4,
  });
});

it("rejects maxDepth 4/5 at the schema instead of starting an unverifiable run", () => {
  for (const maxDepth of [4, 5] as const) {
    assert.isTrue(Exit.isFailure(decodeRecursivePayload(payload({ maxDepth }))));
  }
  assert.isTrue(Exit.isSuccess(decodeRecursivePayload(payload())));
});

it("property: ModelRef options survive schema decoding for builder, evaluator, reviewers and resolver", () => {
  const option = fc.record({
    id: fc
      .string({ minLength: 1, maxLength: 12 })
      .filter((value) => value.trim() !== "" && value.trim() === value),
    value: fc.oneof(
      fc.string({ minLength: 1, maxLength: 12 }).filter((value) => value.trim() !== ""),
      fc.boolean(),
    ),
  });
  fc.assert(
    fc.property(
      fc.array(option, { minLength: 1, maxLength: 4 }),
      fc.array(option, { minLength: 1, maxLength: 4 }),
      fc.array(option, { minLength: 1, maxLength: 2 }),
      fc.array(option, { minLength: 1, maxLength: 2 }),
      (builderOptions, evaluatorOptions, reviewerOptions, resolverOptions) => {
        const reviewer = {
          vendor: "anthropic",
          instanceId: "claude",
          model: "opus",
          options: reviewerOptions,
        };
        const decoded = decodeRecursivePayload(
          payload({
            builder: {
              vendor: "anthropic",
              instanceId: "claude",
              model: "opus",
              options: builderOptions,
            },
            evaluator: {
              vendor: "anthropic",
              instanceId: "claude",
              model: "opus",
              options: evaluatorOptions,
            },
            reviewers: [reviewer],
            resolver: {
              vendor: "anthropic",
              instanceId: "claude",
              model: "opus",
              options: resolverOptions,
            },
          }),
        );
        assert.isTrue(Exit.isSuccess(decoded), JSON.stringify(decoded));
        if (!Exit.isSuccess(decoded)) return;
        const value = decoded.value as RecursivePayload;
        assert.deepStrictEqual(value.builder.options, builderOptions);
        assert.deepStrictEqual(value.evaluator.options, evaluatorOptions);
        assert.deepStrictEqual(value.reviewers[0]?.options, reviewerOptions);
        assert.deepStrictEqual(value.resolver?.options, resolverOptions);
      },
    ),
    { numRuns: 100 },
  );
});

it("derives a marker for every task id that is unique and never a prefix of a sibling's", () => {
  const run = "11111111-2222-3333-4444-555555555555";
  // 具体回归：`cli` 的标记曾是 `cli-tests` 标记的前缀，导致兄弟任务冒领 issue。
  assert.notInclude(issueMarkerOf(run, "cli-tests"), issueMarkerOf(run, "cli"));
  assert.notStrictEqual(issueMarkerOf(run, "a b"), issueMarkerOf(run, "a-b"));
  assert.notStrictEqual(issueMarkerOf(run, "CLI"), issueMarkerOf(run, "cli"));

  fc.assert(
    fc.property(fc.string(), fc.string(), (left, right) => {
      const first = issueMarkerOf(run, left);
      const second = issueMarkerOf(run, right);
      // 标记全部小写，正文搜索（本地 tracker 先把查询小写）才能命中。
      assert.match(first, /^[a-z0-9_~-]+$/u);
      if (left === right) {
        assert.strictEqual(first, second);
        return;
      }
      assert.notStrictEqual(first, second);
      assert.isFalse(second.includes(first));
      assert.isFalse(first.includes(second));
    }),
    { numRuns: 200 },
  );
});

it("accepts a leaf and rejects every malformed decomposition", () => {
  const limits = { depth: 0, maxDepth: 3, budget: 10 };
  assert.deepStrictEqual(planDecision({ decision: "leaf" }, limits), { kind: "leaf" });
  assert.strictEqual(planDecision(undefined, limits).kind, "rejected");
  assert.strictEqual(
    planDecision(
      { decision: "decompose", subtasks: [{ id: "a", title: "A", brief: "a" }] },
      { ...limits, depth: 3 },
    ).kind,
    "rejected",
  );
  assert.strictEqual(
    planDecision(
      {
        decision: "decompose",
        subtasks: [
          { id: "a", title: "A", brief: "a" },
          { id: "a", title: "B", brief: "b" },
        ],
      },
      limits,
    ).kind,
    "rejected",
  );
  assert.strictEqual(
    planDecision(
      { decision: "decompose", subtasks: [{ id: "a", title: "A", brief: "a", dependsOn: ["b"] }] },
      limits,
    ).kind,
    "rejected",
  );
  const cycle = planDecision(
    {
      decision: "decompose",
      subtasks: [
        { id: "a", title: "A", brief: "a", dependsOn: ["b"] },
        { id: "b", title: "B", brief: "b", dependsOn: ["a"] },
      ],
    },
    limits,
  );
  assert.strictEqual(cycle.kind, "rejected");
  assert.include(cycle.kind === "rejected" ? cycle.reason : "", "cycle");
  assert.deepStrictEqual(
    findDependencyCycle([{ id: "a", title: "A", brief: "a", dependsOn: ["a"] }]),
    ["a", "a"],
  );
  assert.strictEqual(
    planDecision(
      { decision: "decompose", subtasks: [{ id: "a", title: "A", brief: "a" }] },
      { ...limits, budget: 1 },
    ).kind,
    "rejected",
  );
});

it("truncates a decomposition by the remaining task budget", () => {
  const subtasks = [
    { id: "a", title: "A", brief: "a" },
    { id: "b", title: "B", brief: "b" },
    { id: "c", title: "C", brief: "c" },
  ];
  const plan = planDecision(
    { decision: "decompose", subtasks },
    { depth: 0, maxDepth: 3, budget: 3 },
  );
  assert.strictEqual(plan.kind, "decompose");
  if (plan.kind !== "decompose") return;
  assert.deepStrictEqual(
    plan.subtasks.map((task) => task.id),
    ["a", "b"],
  );
  assert.strictEqual(plan.truncated, 1);
});

it("splits the budget so no subtree can spend more than the parent allows", () => {
  for (let budget = 1; budget <= 8; budget++) {
    for (let count = 1; count <= 10; count++) {
      const shares = allocateBudget(budget, count);
      assert.isAtMost(shares.length, count);
      assert.isAtMost(shares.length, Math.max(0, budget - 1));
      if (shares.length > 0) {
        assert.isTrue(shares.every((share) => share >= 1));
        assert.isAtMost(
          shares.reduce((sum, share) => sum + share, 0),
          budget - 1,
        );
      }
    }
  }
});

it("combines verdicts without turning a gap into a pass", () => {
  assert.strictEqual(combineVerdicts(["VERIFIED", "VERIFIED"]), "VERIFIED");
  assert.strictEqual(combineVerdicts(["VERIFIED", "NOT VERIFIED"]), "NOT VERIFIED");
  assert.strictEqual(combineVerdicts(["VERIFIED", "INCONCLUSIVE"]), "INCONCLUSIVE");
});

it.effect("runs a leaf through verification, integration and a confirmed landing", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({ evaluations: [{ decision: "leaf" }] });
    const result = yield* runRecursiveDev(payload(), executor);

    assert.strictEqual(result.verdict, "VERIFIED");
    assert.strictEqual(result.decision, "leaf");
    assert.strictEqual(result.tasks[0]?.status, "verified");
    assert.strictEqual(result.tasks[0]?.attempts, 1);
    assert.deepStrictEqual(
      result.tasks[0]?.verifications.map((record) => record.verdict),
      ["VERIFIED"],
    );
    assert.deepStrictEqual(
      calls.merges.map((merge) => merge.commit),
      [sha("a"), "head-1"],
    );
    assert.deepStrictEqual(result.integration, { head: "head-1", merged: ["root"], resolved: [] });
    assert.deepStrictEqual(result.landing, { outcome: "merged", commit: "head-2" });
    assert.deepStrictEqual(
      calls.confirms.map((confirm) => confirm.dialog),
      ["land"],
    );
  }),
);

it.effect("sends a failed verification back to the same thread, up to three attempts", () =>
  Effect.gen(function* () {
    let verifications = 0;
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      implement: (input) => {
        callsN += 1;
        return {
          report: { commit: sha(String(callsN % 10)) },
          thread: { threadId: "thread-work" },
          branch: "branch-work",
          ...(input.failure === undefined ? {} : {}),
        };
      },
      verifyScripts: () => {
        verifications += 1;
        return { scripts: [{ id: "test", exitCode: verifications < 3 ? 1 : 0 }] };
      },
    });
    let callsN = 0;

    const result = yield* runRecursiveDev(payload(), executor);
    assert.strictEqual(result.verdict, "VERIFIED");
    assert.strictEqual(result.tasks[0]?.attempts, 3);
    assert.strictEqual(calls.implements.length, 3);
    assert.strictEqual(calls.implements[0]?.thread, undefined);
    assert.strictEqual(calls.implements[1]?.thread?.threadId, "thread-work");
    assert.strictEqual(calls.implements[2]?.thread?.threadId, "thread-work");
    assert.include(calls.implements[1]?.failure ?? "", "did not pass");
  }),
);

it.effect("asks the person after three failed attempts and retries only on approval", () =>
  Effect.gen(function* () {
    let verifications = 0;
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      verifyScripts: () => {
        verifications += 1;
        return { scripts: [{ id: "test", exitCode: verifications <= 3 ? 1 : 0 }] };
      },
      confirm: (input) => (input.dialog === "task-failed" ? "retry" : "approve"),
    });

    const result = yield* runRecursiveDev(payload(), executor);
    assert.strictEqual(result.verdict, "VERIFIED");
    assert.strictEqual(verifications, 4);
    assert.deepStrictEqual(
      calls.confirms
        .filter((confirm) => confirm.dialog === "task-failed")
        .map((confirm) => confirm.choices),
      [["retry", "stop"]],
    );
  }),
);

it.effect("stops without integrating when the person stops a failing task", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      verifyScripts: () => ({ scripts: [{ id: "test", exitCode: 1 }] }),
      confirm: (input) => (input.dialog === "task-failed" ? "stop" : "approve"),
    });

    const failure = yield* Effect.flip(runRecursiveDev(payload(), executor));
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure._tag === "WorkflowStop" ? failure.reason : "", "stopped task");
    assert.strictEqual(calls.merges.length, 0);
  }),
);

it.effect("treats a missing cross-vendor interrogation as a failed verification", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      interrogate: () => ({
        verdict: "INCONCLUSIVE",
        findings: 0,
        reviewers: 2,
        vendors: ["anthropic"],
      }),
      confirm: (input) => (input.dialog === "task-failed" ? "stop" : "approve"),
    });

    yield* Effect.flip(runRecursiveDev(payload(), executor));
    assert.strictEqual(calls.verifyScripts.length, 3);
    const last = calls.confirms.find((confirm) => confirm.dialog === "task-failed");
    assert.isDefined(last);
  }),
);

it.effect("decomposes, files one local issue per subtask and merges only verified commits", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [
        {
          decision: "decompose",
          subtasks: [
            { id: "cli", title: "CLI flag", brief: "Add the CLI flag." },
            { id: "filter", title: "Filter", brief: "Add the filter.", dependsOn: ["cli"] },
          ],
        },
      ],
      child: (input) =>
        verifiedChild(
          input,
          sha(input.payload.task.includes("CLI") ? "b" : "c"),
          `branch-${input.payload.task.includes("CLI") ? "cli" : "filter"}`,
        ),
    });

    const result = yield* runRecursiveDev(payload(), executor);

    assert.strictEqual(result.verdict, "VERIFIED");
    assert.deepStrictEqual(
      result.tasks.map((task) => task.id),
      ["cli/root", "filter/root"],
    );
    assert.deepStrictEqual(
      result.issues.map((issue) => issue.key),
      ["LOCAL-cli", "LOCAL-filter"],
    );
    assert.deepStrictEqual(
      calls.children.map((child) => child.payload.depth),
      [1, 1],
    );
    assert.deepStrictEqual(
      calls.children.map((child) => child.payload.budget),
      [15, 14],
    );
    assert.isTrue(
      calls.children.every((child) => child.payload.runtimeMode === "approval-required"),
    );
    assert.isTrue(
      calls.children.every((child) =>
        child.payload.issue?.url.startsWith("https://local.example/issues/"),
      ),
    );
    assert.deepStrictEqual(result.integration?.merged, ["cli/root", "filter/root"]);
    assert.deepStrictEqual(
      calls.merges.map((merge) => merge.commit),
      [sha("b"), sha("c"), "head-2"],
    );
    assert.deepStrictEqual(
      calls.confirms.map((confirm) => confirm.dialog),
      ["decompose", "land"],
    );
  }),
);

it.effect("skips dependents of a failed subtask and never integrates", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [
        {
          decision: "decompose",
          subtasks: [
            { id: "a", title: "A", brief: "a" },
            { id: "b", title: "B", brief: "b", dependsOn: ["a"] },
          ],
        },
      ],
      child: (input) =>
        input.payload.task === "a"
          ? { outcome: "failed", reason: "the child run stopped" }
          : verifiedChild(input, sha("b"), "branch-b"),
    });

    const result = yield* runRecursiveDev(payload(), executor);
    assert.strictEqual(result.verdict, "NOT VERIFIED");
    assert.deepStrictEqual(
      calls.children.map((child) => child.payload.task),
      ["a"],
    );
    assert.deepStrictEqual(
      result.tasks.map((task) => [task.id, task.status]),
      [
        ["a", "failed"],
        ["b", "skipped"],
      ],
    );
    assert.strictEqual(result.integration, undefined);
    assert.strictEqual(calls.merges.length, 0);
  }),
);

it.effect("does not start when the person rejects the decomposition", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [
        {
          decision: "decompose",
          subtasks: [{ id: "a", title: "A", brief: "a" }],
        },
      ],
      confirm: () => "reject",
    });

    const failure = yield* Effect.flip(runRecursiveDev(payload(), executor));
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.strictEqual(calls.issues.length, 0);
    assert.strictEqual(calls.children.length, 0);
  }),
);

it.effect("rejects a decomposition past the depth limit before doing any work", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "decompose", subtasks: [{ id: "a", title: "A", brief: "a" }] }],
    });

    const failure = yield* Effect.flip(runRecursiveDev(payload({ depth: 3 }), executor));
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure._tag === "WorkflowStop" ? failure.reason : "", "depth");
    assert.strictEqual(calls.issues.length, 0);
  }),
);

it.effect("resolves a conflict, re-verifies the resolved commit and merges that commit", () =>
  Effect.gen(function* () {
    let merges = 0;
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      merge: () => {
        merges += 1;
        return merges === 1
          ? { status: "conflict", files: ["src/filter.ts"] }
          : { status: "merged", commit: `head-${merges}` };
      },
    });

    const result = yield* runRecursiveDev(payload(), executor);

    assert.strictEqual(result.verdict, "VERIFIED");
    assert.strictEqual(calls.resolves.length, 1);
    assert.deepStrictEqual(calls.resolves[0]?.files, ["src/filter.ts"]);
    assert.strictEqual(calls.resolves[0]?.childCommit, sha("a"));
    assert.deepStrictEqual(
      calls.merges.map((merge) => merge.commit),
      [sha("a"), sha("c"), "head-2"],
    );
    assert.deepStrictEqual(result.integration, {
      head: "head-2",
      merged: ["root"],
      resolved: ["root"],
    });
    assert.strictEqual(result.tasks[0]?.commit, sha("c"));
    assert.strictEqual(result.tasks[0]?.verifications.length, 2);
    assert.deepStrictEqual(result.landing, { outcome: "merged", commit: "head-3" });
  }),
);

it.effect("does not treat an INCONCLUSIVE interrogation with zero findings as verified", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      interrogate: () => ({
        verdict: "INCONCLUSIVE",
        findings: 1,
        reviewers: 2,
        vendors: ["anthropic", "deepseek"],
        note: "The verifier did not report, so the findings are unverified.",
        surviving: ["Still slow (pnpm bench)"],
      }),
      confirm: (input) => (input.dialog === "task-failed" ? "stop" : "approve"),
    });

    yield* Effect.flip(runRecursiveDev(payload(), executor));
    assert.strictEqual(calls.verifyScripts.length, 3);
    // 纠正说明必须点名这是验证缺口，并带上存活发现，而不是假装没有发现。
    assert.include(calls.implements[1]?.failure ?? "", "The verifier did not report");
    assert.include(calls.implements[1]?.failure ?? "", "Still slow");
  }),
);

it.effect("asks before merging verified tasks into the caller's integration checkout", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      confirm: (input) => (input.dialog === "integrate" ? "reject" : "approve"),
    });

    const failure = yield* Effect.flip(
      runRecursiveDev(
        payload({ integration: { cwd: "/work/integration", branch: "n9/integration" } }),
        executor,
      ),
    );
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure._tag === "WorkflowStop" ? failure.reason : "", "declined");
    assert.deepStrictEqual(
      calls.confirms.map((confirm) => confirm.dialog),
      ["integrate"],
    );
    // 人拒绝后一个提交都没合。
    assert.strictEqual(calls.merges.length, 0);
  }),
);

it.effect("rejects a resolver commit that is not tied to the conflicting child", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      merge: () => ({ status: "conflict", files: ["src/filter.ts"] }),
      resolve: () => ({
        report: { commit: sha("e"), parents: [sha("f")] },
        thread: { threadId: "resolver-1" },
        branch: "branch-unrelated",
      }),
    });

    const failure = yield* Effect.flip(runRecursiveDev(payload(), executor));
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure._tag === "WorkflowStop" ? failure.reason : "", "parent");
    // 冲突后没有再合入任何东西。
    assert.strictEqual(calls.merges.length, 1);
  }),
);

it.effect("does not dispatch a conflict resolver past the task budget", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      merge: () => ({ status: "conflict", files: ["src/filter.ts"] }),
    });

    const failure = yield* Effect.flip(runRecursiveDev(payload({ budget: 1 }), executor));
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure._tag === "WorkflowStop" ? failure.reason : "", "budget");
    assert.strictEqual(calls.resolves.length, 0);
  }),
);

it.effect("does not land when the person rejects the final confirmation", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
      confirm: (input) => (input.dialog === "land" ? "reject" : "approve"),
    });

    const result = yield* runRecursiveDev(payload(), executor);
    assert.deepStrictEqual(result.landing, { outcome: "rejected" });
    assert.strictEqual(result.integration?.head, "head-1");
    assert.deepStrictEqual(
      calls.merges.map((merge) => merge.name),
      ["merge/root"],
    );
  }),
);

it.effect("auto-lands a verified leaf under full-access without asking for land approval", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
    });

    const result = yield* runRecursiveDev(payload({ runtimeMode: "full-access" }), executor);

    assert.strictEqual(result.verdict, "VERIFIED");
    assert.deepStrictEqual(
      calls.confirms.map((confirm) => confirm.dialog),
      [],
    );
    assert.deepStrictEqual(
      calls.merges.map((merge) => merge.name),
      ["merge/root", "land"],
    );
    assert.deepStrictEqual(calls.merges[1], {
      name: "land",
      cwd: "/work/destination",
      source: "n9/integration",
      commit: "head-1",
      target: "main",
      message: `Land recursive-dev: ${payload().task}`,
    });
    assert.deepStrictEqual(result.landing, { outcome: "merged", commit: "head-2" });
  }),
);

it.effect("rejects a full-access landing into the integration branch", () =>
  Effect.gen(function* () {
    const { executor, calls } = fakeExecutor({
      evaluations: [{ decision: "leaf" }],
    });

    const failure = yield* Effect.flip(
      runRecursiveDev(
        payload({
          runtimeMode: "full-access",
          destination: { cwd: "/work/destination", branch: "n9/integration" },
        }),
        executor,
      ),
    );
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure._tag === "WorkflowStop" ? failure.reason : "", "differ");
    assert.deepStrictEqual(
      calls.merges.map((merge) => merge.name),
      ["merge/root"],
    );
    assert.deepStrictEqual(
      calls.confirms.map((confirm) => confirm.dialog),
      [],
    );
  }),
);

it.effect("keeps the manual land confirmation for every non-full-access mode", () =>
  Effect.gen(function* () {
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      const approved = fakeExecutor({ evaluations: [{ decision: "leaf" }] });
      const merged = yield* runRecursiveDev(payload({ runtimeMode }), approved.executor);
      assert.deepStrictEqual(
        approved.calls.confirms.map((confirm) => confirm.dialog),
        ["land"],
      );
      assert.deepStrictEqual(
        approved.calls.merges.map((merge) => merge.name),
        ["merge/root", "land"],
      );
      assert.deepStrictEqual(merged.landing, { outcome: "merged", commit: "head-2" });

      const rejected = fakeExecutor({
        evaluations: [{ decision: "leaf" }],
        confirm: (input) => (input.dialog === "land" ? "reject" : "approve"),
      });
      const kept = yield* runRecursiveDev(payload({ runtimeMode }), rejected.executor);
      assert.deepStrictEqual(
        rejected.calls.confirms.map((confirm) => confirm.dialog),
        ["land"],
      );
      assert.deepStrictEqual(
        rejected.calls.merges.map((merge) => merge.name),
        ["merge/root"],
      );
      assert.deepStrictEqual(kept.landing, { outcome: "rejected" });
      assert.strictEqual(kept.integration?.head, "head-1");
    }
  }),
);

it.effect("property: runtime mode decides whether terminal landing needs approval", () =>
  Effect.gen(function* () {
    const cases = fc.sample(
      fc.record({
        runtimeMode: fc.constantFrom(...ALL_RUNTIME_MODES),
        approve: fc.boolean(),
        sameBranch: fc.boolean(),
      }),
      { numRuns: 128, seed: 0x5a17_2b09 },
    );
    for (const { runtimeMode, approve, sameBranch } of cases) {
      const { executor, calls } = fakeExecutor({
        evaluations: [{ decision: "leaf" }],
        confirm: (input) =>
          input.dialog === "land" ? (approve ? "approve" : "reject") : "approve",
      });
      const input = payload({
        runtimeMode,
        destination: {
          cwd: "/work/destination",
          branch: sameBranch ? "n9/integration" : "main",
        },
      });
      if (sameBranch) {
        const failure = yield* Effect.flip(runRecursiveDev(input, executor));
        assert.strictEqual(failure._tag, "WorkflowStop");
        assert.isFalse(calls.confirms.some((confirm) => confirm.dialog === "land"));
        assert.deepStrictEqual(
          calls.merges.map((merge) => merge.name),
          ["merge/root"],
        );
        continue;
      }
      const result = yield* runRecursiveDev(input, executor);
      const confirmedLand = calls.confirms.some((confirm) => confirm.dialog === "land");
      if (runtimeMode === "full-access") {
        assert.isFalse(confirmedLand);
        assert.deepStrictEqual(result.landing, { outcome: "merged", commit: "head-2" });
        assert.deepStrictEqual(
          calls.merges.map((merge) => merge.name),
          ["merge/root", "land"],
        );
        continue;
      }
      assert.isTrue(confirmedLand);
      if (approve) {
        assert.deepStrictEqual(result.landing, { outcome: "merged", commit: "head-2" });
        assert.deepStrictEqual(
          calls.merges.map((merge) => merge.name),
          ["merge/root", "land"],
        );
      } else {
        assert.deepStrictEqual(result.landing, { outcome: "rejected" });
        assert.deepStrictEqual(
          calls.merges.map((merge) => merge.name),
          ["merge/root"],
        );
      }
    }
  }),
);

it.effect("ignores commands an evaluation tries to smuggle in", () =>
  Effect.gen(function* () {
    const smuggled = {
      decision: "leaf",
      approvedScripts: [{ id: "evil", command: "rm -rf /" }],
      commands: [{ name: "test", command: "rm -rf /" }],
    } as unknown as Evaluation;
    const { executor, calls } = fakeExecutor({ evaluations: [smuggled] });

    const result = yield* runRecursiveDev(payload(), executor);
    assert.strictEqual(result.verdict, "VERIFIED");
    assert.strictEqual(calls.verifyScripts.length, 1);
    assert.notInclude(scriptVerificationBrief(payload().approvedScripts), "rm -rf /");
  }),
);

interface TurnInfo {
  readonly step: string;
  readonly prompt: string;
  readonly runtimeMode: string | undefined;
  readonly runId?: string;
  readonly model: AgentModel | undefined;
  readonly project: string | undefined;
  readonly thread: string | undefined;
  readonly launch: Parameters<WorkflowAgents["Service"]["start"]>[0]["launch"];
}

const fakeAgents = () => {
  const turns = new Map<string, TurnInfo>();
  const started = new Map<string, { readonly threadId: string; readonly turnId: string }>();
  const starts: Array<TurnInfo & { readonly key: string }> = [];
  let threads = 0;
  const outputFor = (info: TurnInfo): Schema.Json => {
    if (info.step === "evaluate") {
      const depth = Number(/Depth: (\d+)\//u.exec(info.prompt)?.[1] ?? "0");
      return depth === 0
        ? {
            decision: "decompose",
            subtasks: [
              { id: "cli", title: "CLI flag", brief: "Add the CLI flag." },
              { id: "filter", title: "Filter", brief: "Add the filter.", dependsOn: ["cli"] },
            ],
          }
        : { decision: "leaf" };
    }
    if (info.step.startsWith("implement/")) {
      return { commit: sha("a"), summary: "done" };
    }
    if (info.step.startsWith("resolve/")) {
      return { commit: sha("c"), parents: [sha("a")], summary: "resolved" };
    }
    if (info.step.startsWith("verify/")) return { scripts: [{ id: "test", exitCode: 0 }] };
    if (info.step === "intent") return { intent: "add a rate-limit filter" };
    if (info.step.startsWith("review/")) return { findings: [] };
    return {};
  };
  return {
    service: WorkflowAgents.of({
      // 与真实服务同一个契约：同一个 key 是同一个回合，引擎唤醒后的重问不再开新回合。
      start: (input) => {
        const known = started.get(input.key);
        if (known !== undefined) return Effect.succeed(known);
        const info: TurnInfo = {
          step: input.origin.step,
          prompt: input.prompt,
          runtimeMode: input.launch?.runtimeMode,
          runId: input.origin.runId,
          model: input.model,
          project: input.project,
          thread: input.thread,
          launch: input.launch,
        };
        const turn = { threadId: input.thread ?? `thread-${++threads}`, turnId: input.key };
        turns.set(input.key, info);
        started.set(input.key, turn);
        starts.push({ ...info, key: input.key });
        return Effect.succeed(turn);
      },
      result: (turn): Effect.Effect<AgentResult> => {
        const info = turns.get(turn.turnId);
        return Effect.succeed({
          ending: "completed" as const,
          detail: "",
          reply: "",
          output: info === undefined ? {} : outputFor(info),
        });
      },
      report: (thread) => Effect.succeed({ branch: `branch-${thread.threadId}` }),
      interrupt: () => Effect.succeed("ended" as const),
    }),
    starts,
    implementStarts: () => starts.filter((start) => start.step.startsWith("implement/")).length,
  };
};

const fakeForge = () => {
  const titles: Array<string> = [];
  const filed: Array<{ readonly key: string; readonly title: string; readonly body: string }> = [];
  let n = 0;
  let crashes = 0;
  let crashesAfter = 0;
  let listCalls = 0;
  const listFailureCalls = new Set<number>();
  return {
    service: WorkflowForge.of({
      ...unavailable,
      issues: {
        ...unavailable.issues,
        // 像本地 tracker 一样按 free text 搜索正文，让幂等标记在重放时能被找回。
        list: (query) => {
          listCalls += 1;
          if (listFailureCalls.delete(listCalls)) {
            return Effect.fail(
              new WorkflowForgeError({ reason: "injected list failure" }),
            ) as never;
          }
          return Effect.succeed(
            filed
              .filter((issue) => query.query === undefined || issue.body.includes(query.query))
              .map((issue) => ({
                key: issue.key,
                displayKey: issue.key,
                title: issue.title,
                url: `https://local.example/issues/${issue.key}`,
              })) as never,
          );
        },
        read: (issue) =>
          Effect.succeed({
            key: "key" in issue ? issue.key : "unknown",
            body:
              filed.find((entry) => entry.key === ("key" in issue ? issue.key : ""))?.body ?? "",
          } as never),
        create: (input) => {
          if (crashes > 0) {
            crashes -= 1;
            return Effect.die(new Error("injected crash at the issue step"));
          }
          n += 1;
          titles.push(input.title);
          filed.push({ key: `LOCAL-${n}`, title: input.title, body: input.body ?? "" });
          const created = {
            key: `LOCAL-${n}`,
            displayKey: `LOCAL-${n}`,
            url: `https://local.example/issues/${n}`,
          };
          // 崩溃落在 create 已提交、journal 尚未写入之间：重放必须找回这个 issue。
          if (crashesAfter > 0) {
            crashesAfter -= 1;
            return Effect.die(new Error("injected crash after the issue was filed"));
          }
          return Effect.succeed(created);
        },
      },
    }),
    titles,
    crashOnce: () => {
      crashes += 1;
    },
    crashAfterOnce: () => {
      crashesAfter += 1;
    },
    failListAt: (call: number) => {
      listFailureCalls.add(call);
    },
  };
};

const fakeGit = () => {
  const merges: Array<GitMergeInput> = [];
  let heads = 0;
  let crashes = 0;
  let conflicts = 0;
  return {
    service: {
      merge: (input: GitMergeInput): Effect.Effect<GitMergeResult> => {
        merges.push(input);
        if (crashes > 0) {
          crashes -= 1;
          return Effect.die(new Error("injected crash at the merge step"));
        }
        if (conflicts > 0) {
          conflicts -= 1;
          return Effect.succeed({
            status: "conflict" as const,
            files: ["src/conflict.ts"],
            head: "head-conflict",
          });
        }
        heads += 1;
        return Effect.succeed({ status: "merged" as const, commit: `head-${heads}` });
      },
    } as unknown as GitVcsDriver["Service"],
    merges,
    crashOnce: () => {
      crashes += 1;
    },
    conflictOnce: () => {
      conflicts += 1;
    },
  };
};

const engineHarness = Effect.fn("engineHarness")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-recursive-dev-" });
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
  const agents = fakeAgents();
  const forge = fakeForge();
  const git = fakeGit();
  const definition = makeRecursiveDev(realRecursiveExecutor);
  const engine = WorkflowEngine.layer([definition, interrogate]).pipe(
    Layer.provide(Layer.succeed(WorkflowAgents, agents.service)),
    Layer.provide(Layer.succeed(WorkflowForge, forge.service)),
    Layer.provide(Layer.succeed(GitVcsDriver, git.service)),
    Layer.provide(database),
    Layer.provide(NodeCrypto.layer),
  );
  const clock = yield* Latch.make(true);
  const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
    Effect.raceFirst(
      Effect.scoped(Effect.provide(use, engine)),
      Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
    );
  return { boot, agents, forge, git };
});

const atQuestion = (name: string) => (run: WorkflowRun) =>
  run.status === "waiting" && run.detail === name;

it.effect(
  "passes ModelRef options through evaluator, builder, verifier, reviewers and resolver threads",
  () =>
    Effect.gen(function* () {
      const { boot, agents, git } = yield* engineHarness();
      git.conflictOnce();
      const builderOptions = [
        { id: "reasoning", value: "high" },
        { id: "turbo", value: true },
      ] as const;
      const evaluatorOptions = [{ id: "reasoning", value: "low" }] as const;
      const reviewerOneOptions = [{ id: "review", value: "strict" }] as const;
      const reviewerTwoOptions = [{ id: "review", value: "fast" }] as const;
      const resolverOptions = [{ id: "resolve", value: true }] as const;
      const input = payload({
        runtimeMode: "full-access",
        confirmDecomposition: false,
        builder: {
          vendor: "anthropic",
          instanceId: "claude",
          model: "builder-model",
          options: builderOptions,
        },
        evaluator: {
          vendor: "openai",
          instanceId: "codex",
          model: "evaluator-model",
          options: evaluatorOptions,
        },
        reviewers: [
          {
            vendor: "deepseek",
            instanceId: "pi",
            model: "reviewer-one",
            options: reviewerOneOptions,
          },
          {
            vendor: "anthropic",
            instanceId: "claude",
            model: "reviewer-two",
            options: reviewerTwoOptions,
          },
        ],
        resolver: {
          vendor: "google",
          instanceId: "gemini",
          model: "resolver-model",
          options: resolverOptions,
        },
      });
      const run = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("recursive-dev", input, {
            idempotencyKey: "model-options-passthrough",
          });
          return yield* workflows.waitFor(runId, (candidate) => candidate.status === "completed");
        }),
      );
      assert.strictEqual(
        typeof run.result === "object" && run.result !== null && !Array.isArray(run.result)
          ? (run.result as { readonly verdict?: string }).verdict
          : undefined,
        "VERIFIED",
      );
      const startWith = (prefix: string) =>
        agents.starts.find((start) => start.step.startsWith(prefix));
      assert.deepStrictEqual(startWith("evaluate")?.model?.options, evaluatorOptions);
      assert.deepStrictEqual(startWith("implement/")?.model?.options, builderOptions);
      assert.deepStrictEqual(startWith("verify/")?.model?.options, reviewerOneOptions);
      assert.deepStrictEqual(startWith("review/0")?.model?.options, reviewerOneOptions);
      assert.deepStrictEqual(startWith("review/1")?.model?.options, reviewerTwoOptions);
      assert.deepStrictEqual(startWith("resolve/")?.model?.options, resolverOptions);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("replays after a crash at a merge step without repeating issues or dispatches", () =>
  Effect.gen(function* () {
    const { boot, agents, forge, git } = yield* engineHarness();
    git.crashOnce();
    const run = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("recursive-dev", payload(), {
          idempotencyKey: "crash-at-merge",
        });
        yield* workflows.waitFor(runId, atQuestion("confirm/decompose"));
        yield* workflows.answer(runId, "confirm/decompose", { choice: "approve" });
        const paused = yield* workflows.waitFor(runId, (run) => run.status === "paused");
        assert.include(paused.detail ?? "", "injected crash at the merge step");
        assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
        assert.strictEqual(agents.implementStarts(), 2);
        yield* workflows.resume(runId);
        yield* workflows.waitFor(runId, atQuestion("confirm/land"));
        // 重放没有再次建 issue，也没有再次派发实现回合。
        assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
        assert.strictEqual(agents.implementStarts(), 2);
        yield* workflows.answer(runId, "confirm/land", { choice: "approve" });
        return yield* workflows.waitFor(runId, (run) => run.status === "completed");
      }),
    );
    assert.strictEqual(
      typeof run.result === "object" && run.result !== null && !Array.isArray(run.result)
        ? (run.result as { readonly verdict?: string }).verdict
        : undefined,
      "VERIFIED",
    );
    assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
    assert.strictEqual(agents.implementStarts(), 2);
    // 每个派生线程的运行模式都不高于调用方（I8）。
    assert.isTrue(
      agents.starts.every(
        (start) => start.runtimeMode === undefined || start.runtimeMode === "approval-required",
      ),
    );
    // 崩溃的那次合并、重试、第二个叶子合并、最终合入。
    assert.strictEqual(git.merges.length, 4);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("survives an engine restart while waiting for the final confirmation", () =>
  Effect.gen(function* () {
    const { boot, agents, forge, git } = yield* engineHarness();
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const started = yield* workflows.start("recursive-dev", payload(), {
          idempotencyKey: "restart-at-land",
        });
        yield* workflows.waitFor(started.runId, atQuestion("confirm/decompose"));
        yield* workflows.answer(started.runId, "confirm/decompose", { choice: "approve" });
        yield* workflows.waitFor(started.runId, atQuestion("confirm/land"));
        return started.runId;
      }),
    );
    const before = {
      issues: forge.titles.length,
      implements: agents.implementStarts(),
      merges: git.merges.length,
    };
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.answer(runId, "confirm/land", { choice: "approve" });
        yield* workflows.waitFor(runId, (run) => run.status === "completed");
      }),
    );
    assert.deepStrictEqual(
      {
        issues: forge.titles.length,
        implements: agents.implementStarts(),
        merges: git.merges.length,
      },
      { issues: before.issues, implements: before.implements, merges: before.merges + 1 },
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("replays after a crash between filing an issue and its journal write", () =>
  Effect.gen(function* () {
    const { boot, agents, forge, git } = yield* engineHarness();
    forge.crashAfterOnce();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("recursive-dev", payload(), {
          idempotencyKey: "crash-after-issue",
        });
        yield* workflows.waitFor(runId, atQuestion("confirm/decompose"));
        yield* workflows.answer(runId, "confirm/decompose", { choice: "approve" });
        const paused = yield* workflows.waitFor(runId, (run) => run.status === "paused");
        assert.include(paused.detail ?? "", "injected crash after the issue was filed");
        yield* workflows.resume(runId);
        yield* workflows.waitFor(runId, atQuestion("confirm/land"));
        // 已提交的 issue 被标记找回，重放没有再建第三个。
        assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
        assert.strictEqual(agents.implementStarts(), 2);
        yield* workflows.answer(runId, "confirm/land", { choice: "approve" });
        yield* workflows.waitFor(runId, (run) => run.status === "completed");
      }),
    );
    assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
    assert.strictEqual(agents.implementStarts(), 2);
    assert.strictEqual(git.merges.length, 3);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("pauses instead of filing a duplicate when the replay lookup fails", () =>
  Effect.gen(function* () {
    const { boot, agents, forge, git } = yield* engineHarness();
    forge.crashAfterOnce();
    // 第一次 list 是创建前的正常查找；重放时的第二次 list 失败。
    forge.failListAt(2);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("recursive-dev", payload(), {
          idempotencyKey: "replay-list-failure",
        });
        yield* workflows.waitFor(runId, atQuestion("confirm/decompose"));
        yield* workflows.answer(runId, "confirm/decompose", { choice: "approve" });
        const crashed = yield* workflows.waitFor(runId, (run) => run.status === "paused");
        assert.include(crashed.detail ?? "", "injected crash after the issue was filed");
        // 重放时 tracker 查找失败：不能当成「没有 issue」再建一个，步骤必须失败并暂停。
        yield* workflows.resume(runId);
        const lookupFailed = yield* workflows.waitFor(runId, (run) => run.status === "paused");
        assert.include(lookupFailed.detail ?? "", "injected list failure");
        assert.deepStrictEqual(forge.titles, ["CLI flag"]);
        // tracker 恢复后重放找回已提交的 issue，接着建第二个子任务的 issue。
        yield* workflows.resume(runId);
        yield* workflows.waitFor(runId, atQuestion("confirm/land"));
        assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
        assert.strictEqual(agents.implementStarts(), 2);
        yield* workflows.answer(runId, "confirm/land", { choice: "approve" });
        yield* workflows.waitFor(runId, (run) => run.status === "completed");
      }),
    );
    assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
    assert.strictEqual(git.merges.length, 3);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("replays after a crash at the issue step without filing the issue twice", () =>
  Effect.gen(function* () {
    const { boot, agents, forge, git } = yield* engineHarness();
    forge.crashOnce();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("recursive-dev", payload(), {
          idempotencyKey: "crash-at-issue",
        });
        yield* workflows.waitFor(runId, atQuestion("confirm/decompose"));
        yield* workflows.answer(runId, "confirm/decompose", { choice: "approve" });
        const paused = yield* workflows.waitFor(runId, (run) => run.status === "paused");
        assert.include(paused.detail ?? "", "injected crash at the issue step");
        yield* workflows.resume(runId);
        yield* workflows.waitFor(runId, atQuestion("confirm/land"));
        assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
        assert.strictEqual(agents.implementStarts(), 2);
        yield* workflows.answer(runId, "confirm/land", { choice: "approve" });
        yield* workflows.waitFor(runId, (run) => run.status === "completed");
      }),
    );
    assert.deepStrictEqual(forge.titles.toSorted(), ["CLI flag", "Filter"]);
    assert.strictEqual(agents.implementStarts(), 2);
    assert.strictEqual(git.merges.length, 3);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
