// 职责：验证澄清评估子线程的 Plan 模式收窄、权限收窄、worktree 继承、多轮线程复用与简报规则。
// 边界：纯函数测试与假 WorkflowAgents/workflow 引擎驱动，不启动真实模型或文件系统。
// 核心不变量：仅 supportsPlanMode===true 才传 plan；新子线程权限恒为 approval-required；后续轮次只续接同一线程。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy, RuntimeMode } from "@n9tools/contracts";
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
import { type AgentResult, WorkflowAgents } from "../WorkflowAgents.ts";
import * as WorkflowEngine from "../WorkflowEngine.ts";
import * as Workflows from "../Workflows.ts";
import { jsonSchemaOf, workflow } from "../workflow.ts";
import {
  ClarificationAgentOutputSchema,
  type ClarificationAgentOutput,
  ClarificationResultSchema,
  clarificationEvaluationBrief,
  makeWorkflowClarifyExecutor,
  normalizeClarificationAgentOutput,
} from "./clarifyExecutor.ts";

const decodeClarificationResults = Schema.decodeUnknownExit(
  Schema.Array(ClarificationResultSchema),
);
const encodeClarificationAgentOutput = Schema.encodeSync(
  Schema.toCodecJson(ClarificationAgentOutputSchema),
);

const ModelSelectionSchema = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        value: Schema.Union([Schema.String, Schema.Boolean]),
      }),
    ),
  ),
  supportsPlanMode: Schema.optionalKey(Schema.Boolean),
});
type ModelSelectionInput = typeof ModelSelectionSchema.Type;

const EvalPayloadSchema = Schema.Struct({
  threadId: Schema.String,
  project: Schema.optionalKey(Schema.String),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  clarifierModel: Schema.optionalKey(ModelSelectionSchema),
  evalClarifierModel: Schema.optionalKey(ModelSelectionSchema),
  workspace: Schema.optionalKey(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  task: Schema.String,
  workspaceSummary: Schema.optionalKey(Schema.String),
});
type EvalPayload = typeof EvalPayloadSchema.Type;

const evaluateTwiceWorkflow = workflow(
  "test-clarify-eval",
  {
    version: 1,
    payload: EvalPayloadSchema,
    returns: Schema.Array(ClarificationResultSchema),
  },
  (input: EvalPayload) =>
    Effect.gen(function* () {
      const executor = makeWorkflowClarifyExecutor({
        runId: "run-clarify-test",
        thread: { threadId: input.threadId },
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        ...(input.clarifierModel === undefined ? {} : { clarifierModel: input.clarifierModel }),
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      });
      const selectedModel = input.evalClarifierModel ?? input.clarifierModel;
      const first = yield* executor.evaluateClarification({
        task: input.task,
        workspaceSummary: input.workspaceSummary,
        qaHistory: [],
        round: 0,
        ...(selectedModel === undefined ? {} : { clarifierModel: selectedModel }),
      });
      const second = yield* executor.evaluateClarification({
        task: input.task,
        workspaceSummary: input.workspaceSummary,
        qaHistory: [{ question: "Which CLI flag?", answer: "--dry-run" }],
        round: 1,
        ...(selectedModel === undefined ? {} : { clarifierModel: selectedModel }),
      });
      return [first, second];
    }),
);

type AgentStartInput = Parameters<WorkflowAgents["Service"]["start"]>[0];

interface RecordedStart {
  readonly key: string;
  readonly step: string;
  readonly prompt: string;
  readonly originalTask: string | undefined;
  readonly model: AgentStartInput["model"];
  readonly project: string | undefined;
  readonly thread: string | undefined;
  readonly launch: AgentStartInput["launch"];
  readonly turnThreadId: string;
}

const scriptedAgents = () => {
  const scripts = new Map<string, Schema.Json>();
  const started = new Map<string, { readonly threadId: string; readonly turnId: string }>();
  const starts: Array<RecordedStart> = [];
  let outputs: ReadonlyArray<Schema.Json> = [];
  let index = 0;
  let threads = 0;
  const service = WorkflowAgents.of({
    start: (input: AgentStartInput) => {
      const known = started.get(input.key);
      if (known !== undefined) return Effect.succeed(known);
      const output = outputs[Math.min(index, outputs.length - 1)] ?? {};
      index += 1;
      const turn = { threadId: input.thread ?? `thread-${++threads}`, turnId: input.key };
      started.set(input.key, turn);
      scripts.set(input.key, output);
      starts.push({
        key: input.key,
        step: input.origin.step,
        prompt: input.prompt,
        originalTask: input.originalTask,
        model: input.model,
        project: input.project,
        thread: input.thread,
        launch: input.launch,
        turnThreadId: turn.threadId,
      });
      return Effect.succeed(turn);
    },
    result: (turn): Effect.Effect<AgentResult> => {
      return Effect.succeed({
        ending: "completed",
        detail: "",
        reply: "",
        output: scripts.get(turn.turnId) ?? {},
      });
    },
    report: () => Effect.succeed({ branch: "branch-test" }),
    interrupt: () => Effect.succeed("ended" as const),
  });
  return {
    service,
    starts,
    setOutputs: (next: ReadonlyArray<Schema.Json>) => {
      outputs = next;
      index = 0;
    },
  };
};

const askResult: Schema.Json = {
  status: "ask",
  question: "Which CLI flag should we add?",
  recommendedChoice: "--dry-run",
  otherChoices: ["--check"],
  rationale: "It changes the interface.",
};
const readyResult: Schema.Json = {
  status: "ready",
  slug: "cli-flag",
  title: "CLI flag",
  specMarkdown: "# CLI flag",
  proposedScripts: [{ id: "test", command: "pnpm test" }],
};

const runEvaluateCase = (
  workflows: Workflows.Workflows["Service"],
  payload: EvalPayload,
  key: string,
) =>
  Effect.gen(function* () {
    const started = yield* workflows.start(evaluateTwiceWorkflow.name, payload, {
      idempotencyKey: key,
    });
    return yield* workflows.waitFor(started.runId, (run) => run.status === "completed");
  });

const withClarifyEngine = <A, E>(
  agents: WorkflowAgents["Service"],
  use: (workflows: Workflows.Workflows["Service"]) => Effect.Effect<A, E, Workflows.Workflows>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "n9-clarify-executor-",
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
    const engine = WorkflowEngine.layer([evaluateTwiceWorkflow]).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agents)),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
    const clock = yield* Latch.make(true);
    const boot = <A2, E2>(effect: Effect.Effect<A2, E2, Workflows.Workflows>) =>
      Effect.raceFirst(
        Effect.scoped(Effect.provide(effect, engine)),
        Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
      );
    return yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        return yield* use(workflows);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const assertFirstStart = (
  first: RecordedStart | undefined,
  input: {
    readonly project: string | undefined;
    readonly workspace: EvalPayload["workspace"];
    readonly supportsPlanMode: boolean | undefined;
    readonly options:
      | ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
      | undefined;
  },
) => {
  assert.isDefined(first);
  assert.strictEqual(first?.step, "clarify/evaluate/0");
  if (input.project === undefined) return;
  const options = input.options ?? [];
  assert.strictEqual(first?.project, input.project);
  assert.deepStrictEqual(first?.model, {
    instanceId: "claude",
    model: "claude-opus",
    ...(options.length === 0 ? {} : { options }),
  });
  assert.strictEqual(first?.launch?.runtimeMode, "approval-required");
  assert.deepStrictEqual(first?.launch?.workspace, input.workspace);
  assert.strictEqual(
    first?.launch?.interactionMode,
    input.supportsPlanMode === true ? "plan" : undefined,
  );
};

it("clarificationEvaluationBrief states read-only inspection rules and is deterministic", () => {
  const brief = clarificationEvaluationBrief({
    task: "Build a CLI task runner.",
    workspaceSummary: "package.json",
    qaHistory: [{ question: "Which CLI flag?", answer: "--dry-run" }],
    round: 2,
  });
  assert.include(brief, "read-only file and search tools");
  assert.include(
    brief,
    "Never modify, create, or delete any workspace files during clarification.",
  );
  assert.notMatch(brief, /\d{4}-\d{2}-\d{2}T\d{2}:/u);

  fc.assert(
    fc.property(
      fc.string({ maxLength: 120 }),
      fc.option(fc.string({ maxLength: 120 }), { nil: undefined }),
      fc.array(
        fc.record({
          question: fc.string({ maxLength: 80 }),
          answer: fc.string({ maxLength: 80 }),
          reason: fc.option(fc.string({ maxLength: 40 }), { nil: undefined }),
        }),
        { maxLength: 5 },
      ),
      fc.integer({ min: 0, max: 20 }),
      (task, workspaceSummary, qaHistory, round) => {
        const first = clarificationEvaluationBrief({
          task,
          workspaceSummary,
          qaHistory: qaHistory.map((entry) => ({
            question: entry.question,
            answer: entry.answer,
            ...(entry.reason === undefined ? {} : { reason: entry.reason }),
          })),
          round,
        });
        const second = clarificationEvaluationBrief({
          task,
          workspaceSummary,
          qaHistory: qaHistory.map((entry) => ({
            question: entry.question,
            answer: entry.answer,
            ...(entry.reason === undefined ? {} : { reason: entry.reason }),
          })),
          round,
        });
        assert.strictEqual(first, second);
        assert.include(
          first,
          "Never modify, create, or delete any workspace files during clarification.",
        );
        assert.notMatch(first, /\d{4}-\d{2}-\d{2}T\d{2}:/u);
      },
    ),
    { numRuns: 100 },
  );
});

it.effect(
  "Plan mode is gated by supportsPlanMode, runtimeMode narrows, workspace inherits, and evalThread is reused",
  () =>
    Effect.gen(function* () {
      const agents = scriptedAgents();
      yield* withClarifyEngine(agents.service, (workflows) =>
        Effect.gen(function* () {
          const workspace: OrchestrationV2ThreadLaunchWorkspaceStrategy = {
            type: "existing_worktree",
            worktreePath: "/work/trees/rate-limit",
          };
          const cases: ReadonlyArray<{
            readonly key: string;
            readonly payload: EvalPayload;
            readonly supportsPlanMode: boolean | undefined;
            readonly expectsChild: boolean;
          }> = [
            {
              key: "plan-true",
              supportsPlanMode: true,
              expectsChild: true,
              payload: {
                threadId: "thread-parent",
                project: "project-1",
                runtimeMode: "full-access",
                workspace,
                task: "Build a CLI.",
                workspaceSummary: "package.json",
                clarifierModel: {
                  instanceId: "claude",
                  model: "claude-opus",
                  options: [
                    { id: "reasoning", value: "high" },
                    { id: "fast", value: false },
                  ],
                  supportsPlanMode: true,
                },
              },
            },
            {
              key: "plan-false",
              supportsPlanMode: false,
              expectsChild: true,
              payload: {
                threadId: "thread-parent",
                project: "project-1",
                runtimeMode: "auto-accept-edits",
                workspace: { type: "root", branch: "main" },
                task: "Build a CLI.",
                clarifierModel: {
                  instanceId: "claude",
                  model: "claude-opus",
                  options: [{ id: "reasoning", value: "low" }],
                  supportsPlanMode: false,
                },
              },
            },
            {
              key: "plan-undefined",
              supportsPlanMode: undefined,
              expectsChild: true,
              payload: {
                threadId: "thread-parent",
                project: "project-1",
                runtimeMode: "auto",
                task: "Build a CLI.",
                clarifierModel: { instanceId: "claude", model: "claude-opus" },
              },
            },
            {
              key: "no-project",
              supportsPlanMode: undefined,
              expectsChild: false,
              payload: {
                threadId: "thread-parent",
                runtimeMode: "full-access",
                task: "Build a CLI.",
                clarifierModel: {
                  instanceId: "claude",
                  model: "claude-opus",
                  supportsPlanMode: true,
                },
              },
            },
          ];
          for (const entry of cases) {
            agents.setOutputs([askResult, readyResult]);
            const offset = agents.starts.length;
            const run = yield* runEvaluateCase(workflows, entry.payload, entry.key);
            const decoded = decodeClarificationResults(run.result);
            assert.isTrue(Exit.isSuccess(decoded), JSON.stringify(run.result));
            if (Exit.isFailure(decoded)) continue;
            const starts = agents.starts.slice(offset);
            assert.strictEqual(starts.length, 2);
            const first = starts[0];
            const second = starts[1];
            // The evaluator's thread shows what was asked once, not a machine-built prompt.
            assert.strictEqual(first?.originalTask, "Build a CLI.");
            assert.isUndefined(second?.originalTask);
            if (entry.expectsChild) {
              assertFirstStart(first, {
                project: entry.payload.project,
                workspace: entry.payload.workspace,
                supportsPlanMode: entry.supportsPlanMode,
                options: entry.payload.clarifierModel?.options,
              });
              assert.strictEqual(first?.thread, undefined);
              assert.strictEqual(second?.thread, first?.turnThreadId);
              assert.notStrictEqual(second?.thread, "thread-parent");
              assert.strictEqual(second?.step, "clarify/evaluate/1");
              assert.isUndefined(second?.project);
              assert.isUndefined(second?.model);
              assert.isUndefined(second?.launch);
              assert.include(second?.prompt ?? "", "Which CLI flag?");
            } else {
              assert.strictEqual(first?.thread, "thread-parent");
              assert.isUndefined(first?.launch);
              assert.strictEqual(second?.thread, "thread-parent");
              assert.isUndefined(second?.launch);
            }
            assert.strictEqual(decoded.value[0]?.status, "ask");
            assert.strictEqual(decoded.value[1]?.status, "ready");
          }
        }),
      );
    }),
);

it.effect(
  "property: arbitrary model selections honor supportsPlanMode and narrow permissions",
  () =>
    Effect.gen(function* () {
      const agents = scriptedAgents();
      const option = fc.record({
        id: fc.constantFrom("reasoning", "mode", "effort"),
        value: fc.oneof(fc.constantFrom("low", "high"), fc.boolean()),
      });
      const samples = fc.sample(
        fc.record({
          supportsPlanMode: fc.option(fc.boolean(), { nil: undefined }),
          runtimeMode: fc.constantFrom(
            "approval-required",
            "auto-accept-edits",
            "auto",
            "full-access",
          ),
          options: fc.array(option, { maxLength: 3 }),
          worktree: fc.boolean(),
        }),
        { numRuns: 6 },
      );
      yield* withClarifyEngine(agents.service, (workflows) =>
        Effect.gen(function* () {
          for (const [index, sample] of samples.entries()) {
            const workspace: OrchestrationV2ThreadLaunchWorkspaceStrategy = sample.worktree
              ? { type: "existing_worktree", worktreePath: `/work/trees/${index}` }
              : { type: "root", branch: "main" };
            const clarifierModel: ModelSelectionInput = {
              instanceId: "claude",
              model: "claude-opus",
              ...(sample.options.length === 0 ? {} : { options: sample.options }),
              ...(sample.supportsPlanMode === undefined
                ? {}
                : { supportsPlanMode: sample.supportsPlanMode }),
            };
            agents.setOutputs([askResult, readyResult]);
            const offset = agents.starts.length;
            yield* runEvaluateCase(
              workflows,
              {
                threadId: "thread-parent",
                project: "project-1",
                runtimeMode: sample.runtimeMode,
                workspace,
                task: "Build a CLI.",
                clarifierModel,
              },
              `property-${index}`,
            );
            const starts = agents.starts.slice(offset);
            assert.strictEqual(starts.length, 2);
            assertFirstStart(starts[0], {
              project: "project-1",
              workspace,
              supportsPlanMode: sample.supportsPlanMode,
              options: sample.options,
            });
            assert.strictEqual(starts[0]?.launch?.runtimeMode, "approval-required");
            assert.strictEqual(starts[1]?.thread, starts[0]?.turnThreadId);
            assert.isUndefined(starts[1]?.launch);
            assert.isUndefined(starts[1]?.model);
            assert.isUndefined(starts[1]?.project);
          }
        }),
      );
    }),
);

it("ClarificationAgentOutputSchema is a flat top-level object", () => {
  const schema = jsonSchemaOf(ClarificationAgentOutputSchema, true);
  assert.strictEqual(schema.type, "object");
  assert.isUndefined(schema.anyOf);
  assert.isUndefined(schema.oneOf);
});

type RequiredAskField = "question" | "recommendedChoice" | "rationale";
type RequiredReadyField = "slug" | "title" | "specMarkdown";

const incompleteAskOutput = (
  field: RequiredAskField,
  value: string | undefined,
): ClarificationAgentOutput => {
  const otherChoices = ["--check"];
  switch (field) {
    case "question":
      return {
        status: "ask",
        ...(value === undefined ? {} : { question: value }),
        recommendedChoice: "--dry-run",
        otherChoices,
        rationale: "It changes the interface.",
      };
    case "recommendedChoice":
      return {
        status: "ask",
        question: "Which CLI flag should we add?",
        ...(value === undefined ? {} : { recommendedChoice: value }),
        otherChoices,
        rationale: "It changes the interface.",
      };
    case "rationale":
      return {
        status: "ask",
        question: "Which CLI flag should we add?",
        recommendedChoice: "--dry-run",
        otherChoices,
        ...(value === undefined ? {} : { rationale: value }),
      };
  }
};

const incompleteReadyOutput = (
  field: RequiredReadyField,
  value: string | undefined,
): ClarificationAgentOutput => {
  const proposedScripts = [{ id: "test", command: "pnpm test" }];
  switch (field) {
    case "slug":
      return {
        status: "ready",
        ...(value === undefined ? {} : { slug: value }),
        title: "CLI flag",
        specMarkdown: "# CLI flag",
        proposedScripts,
      };
    case "title":
      return {
        status: "ready",
        slug: "cli-flag",
        ...(value === undefined ? {} : { title: value }),
        specMarkdown: "# CLI flag",
        proposedScripts,
      };
    case "specMarkdown":
      return {
        status: "ready",
        slug: "cli-flag",
        title: "CLI flag",
        ...(value === undefined ? {} : { specMarkdown: value }),
        proposedScripts,
      };
  }
};

const incompleteClarificationOutput = fc.oneof(
  fc
    .record({
      field: fc.constantFrom<RequiredAskField>("question", "recommendedChoice", "rationale"),
      value: fc.constantFrom<string | undefined>(undefined, "", "   ", "\t\n"),
    })
    .map(({ field, value }) => ({
      raw: incompleteAskOutput(field, value),
      invalidReason: "Clarification evaluation failed: incomplete ask output.",
    })),
  fc
    .record({
      field: fc.constantFrom<RequiredReadyField>("slug", "title", "specMarkdown"),
      value: fc.constantFrom<string | undefined>(undefined, "", "   ", "\t\n"),
    })
    .map(({ field, value }) => ({
      raw: incompleteReadyOutput(field, value),
      invalidReason: "Clarification evaluation failed: incomplete ready output.",
    })),
);

it("property: valid clarification outputs normalize idempotently and incomplete outputs are rejected", () => {
  const nonBlankText = fc.string({ maxLength: 24 }).map((text) => `  ${text} x  `);
  const otherChoices = fc.option(fc.array(fc.string({ maxLength: 16 }), { maxLength: 3 }), {
    nil: undefined,
  });
  const proposedScripts = fc.option(
    fc.array(fc.record({ id: nonBlankText, command: nonBlankText }), { maxLength: 3 }),
    { nil: undefined },
  );
  fc.assert(
    fc.property(
      fc.oneof(
        fc.record({
          status: fc.constant("ask" as const),
          question: nonBlankText,
          recommendedChoice: nonBlankText,
          otherChoices,
          rationale: nonBlankText,
        }),
        fc.record({
          status: fc.constant("ready" as const),
          slug: nonBlankText,
          title: nonBlankText,
          specMarkdown: nonBlankText,
          proposedScripts,
        }),
      ),
      (sample) => {
        if (sample.status === "ask") {
          const raw: ClarificationAgentOutput = {
            status: "ask",
            question: sample.question,
            recommendedChoice: sample.recommendedChoice,
            rationale: sample.rationale,
            ...(sample.otherChoices === undefined ? {} : { otherChoices: sample.otherChoices }),
          };
          const normalized = normalizeClarificationAgentOutput(raw);
          if ("invalidReason" in normalized) {
            assert.fail(normalized.invalidReason);
          }
          if (normalized.status !== "ask") return assert.fail("expected an ask result");
          assert.strictEqual(normalized.status, "ask");
          assert.strictEqual(normalized.question, sample.question);
          assert.strictEqual(normalized.recommendedChoice, sample.recommendedChoice);
          assert.deepStrictEqual(normalized.otherChoices, sample.otherChoices ?? []);
          assert.strictEqual(normalized.rationale, sample.rationale);
          assert.deepStrictEqual(normalizeClarificationAgentOutput(normalized), normalized);
          return;
        }
        const raw: ClarificationAgentOutput = {
          status: "ready",
          slug: sample.slug,
          title: sample.title,
          specMarkdown: sample.specMarkdown,
          ...(sample.proposedScripts === undefined
            ? {}
            : { proposedScripts: sample.proposedScripts }),
        };
        const normalized = normalizeClarificationAgentOutput(raw);
        if ("invalidReason" in normalized) {
          assert.fail(normalized.invalidReason);
        }
        if (normalized.status !== "ready") return assert.fail("expected a ready result");
        assert.strictEqual(normalized.status, "ready");
        assert.strictEqual(normalized.slug, sample.slug);
        assert.strictEqual(normalized.title, sample.title);
        assert.strictEqual(normalized.specMarkdown, sample.specMarkdown);
        assert.deepStrictEqual(normalized.proposedScripts, sample.proposedScripts);
        assert.deepStrictEqual(normalizeClarificationAgentOutput(normalized), normalized);
      },
    ),
  );
  fc.assert(
    fc.property(incompleteClarificationOutput, ({ raw, invalidReason }) => {
      assert.deepStrictEqual(normalizeClarificationAgentOutput(raw), { invalidReason });
    }),
  );
});

it.effect("property: incomplete clarification outputs stop the workflow with WorkflowStop", () =>
  Effect.gen(function* () {
    const agents = scriptedAgents();
    const samples = fc.sample(incompleteClarificationOutput, { numRuns: 8 });
    yield* withClarifyEngine(agents.service, (workflows) =>
      Effect.gen(function* () {
        for (const [index, sample] of samples.entries()) {
          agents.setOutputs([encodeClarificationAgentOutput(sample.raw)]);
          const started = yield* workflows.start(
            evaluateTwiceWorkflow.name,
            {
              threadId: "thread-parent",
              task: "Build a CLI.",
              workspaceSummary: "package.json",
            },
            { idempotencyKey: `incomplete-${index}` },
          );
          const stopped = yield* workflows.waitFor(
            started.runId,
            (run) => run.status === "stopped",
          );
          assert.strictEqual(stopped.detail, sample.invalidReason);
        }
      }),
    );
  }),
);
