// 职责：用脚本化假模型（偷懒、撒谎、乱序）验证流程不会前进，并守住阶段投递的
// one-at-a-time 队列约定：流程步骤先于用户插话，插话不抢走待交结果。
// 边界：不启动 workflow 引擎、不调用真实模型；ProcessExecutor 由测试注入。
// 核心不变量：任何假模型都不能让阶段跳步；纠正有界；用户 Stop 先暂停再等显式恢复。

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

import type { ApprovedSpec } from "../../process/clarifySpec.ts";
import {
  evaluateGate,
  NO_CROSS_VENDOR_DIVERSITY,
  type InterrogationCheck,
} from "../../process/gates.ts";
import { measurementGap, type PhaseDefinition, type PhaseSubmission } from "../../process/phase.ts";
import { WorkflowStop } from "../../workflow.ts";
import type { UltracodeArenaSummary } from "../../process/ultracode.ts";
import {
  PROCESS_DELIVERY,
  ProcessPayloadSchema,
  type ArenaInput,
  type PhaseAttempt,
  type PhaseAttemptInput,
  type ProcessExecutor,
  type ProcessPlaybookSpec,
  clarifySetup,
  interrogationConclusive,
  pauseArrival,
  phaseReturns,
  runProcess,
  submission,
  verificationLaunch,
} from "./runner.ts";
import { bugFix } from "./bugFix.ts";
import { feature } from "./feature.ts";
import { figureItOut } from "./figureItOut.ts";
import { investigation } from "./investigation.ts";
import { perfIssue } from "./perfIssue.ts";
import { prototype } from "./prototype.ts";
import { refactoring } from "./refactoring.ts";

const decodeProcessPayload = Schema.decodeExit(ProcessPayloadSchema);

const returns = phaseReturns(submission({}));

const phase = (
  id: string,
  gates: PhaseDefinition["gates"],
  onExhausted: PhaseDefinition["onExhausted"] = "escalate-model",
): PhaseDefinition => ({
  id,
  brief: `Brief for ${id}.`,
  returns,
  gates,
  maxCorrections: 2,
  onExhausted,
});

const spec = (phases: ReadonlyArray<PhaseDefinition>): ProcessPlaybookSpec => ({
  name: "process-test",
  phases,
});

const payload = { thread: { threadId: "thread-1" } };

interface FakeScript {
  readonly attempts: ReadonlyArray<PhaseAttempt>;
  readonly verifications?: ReadonlyArray<
    Awaited<ReturnType<ProcessExecutor["verify"]>> extends Effect.Effect<infer A, never, never>
      ? A
      : never
  >;
  readonly interrogation?: Awaited<
    ReturnType<ProcessExecutor["interrogate"]>
  > extends Effect.Effect<infer A, never, never>
    ? A
    : never;
  readonly interrogations?: ReadonlyArray<FakeScript["interrogation"]>;
  readonly gateAnswers?: ReadonlyArray<string>;
  readonly humanAnswers?: ReadonlyArray<string | undefined>;
  readonly arena?: UltracodeArenaSummary;
  readonly clarify?: (task: string) => Effect.Effect<ApprovedSpec, WorkflowStop, never>;
}

interface FakeState {
  readonly log: Array<string>;
  readonly inputs: Array<PhaseAttemptInput>;
  readonly arenaInputs: Array<ArenaInput>;
  readonly verifyInputs: Array<Parameters<ProcessExecutor["verify"]>[0]>;
  readonly gates: Array<Parameters<ProcessExecutor["decideGate"]>[0]>;
  readonly clarifyTasks: Array<string>;
  attempt: number;
  verify: number;
  interrogate: number;
  gate: number;
  human: number;
}

const fake = (script: FakeScript) => {
  const state: FakeState = {
    log: [],
    inputs: [],
    arenaInputs: [],
    verifyInputs: [],
    gates: [],
    clarifyTasks: [],
    attempt: 0,
    verify: 0,
    interrogate: 0,
    gate: 0,
    human: 0,
  };
  const executor: ProcessExecutor = {
    ...(script.clarify === undefined
      ? {}
      : {
          clarify: (task: string) => {
            state.clarifyTasks.push(task);
            state.log.push(`clarify:${task}`);
            return script.clarify!(task);
          },
        }),
    attempt: (input) => {
      state.inputs.push(input);
      state.log.push(`attempt:${input.name}:${input.delivery}`);
      const result = script.attempts[Math.min(state.attempt, script.attempts.length - 1)];
      state.attempt += 1;
      return Effect.succeed(
        result ?? {
          outcome: "failed",
          reason: "no scripted attempt",
          thread: { threadId: "thread-1" },
        },
      );
    },
    arena: (input) => {
      state.log.push(`arena:${input.name}`);
      state.arenaInputs.push(input);
      return Effect.succeed(script.arena);
    },
    interrogate: (input) => {
      state.log.push(`interrogate:${input.name}`);
      const scripted = script.interrogations;
      if (scripted === undefined) return Effect.succeed(script.interrogation);
      const result = scripted[Math.min(state.interrogate, scripted.length - 1)];
      state.interrogate += 1;
      return Effect.succeed(result);
    },
    verify: (input) => {
      state.verifyInputs.push(input);
      state.log.push(`verify:${input.name}`);
      const result =
        script.verifications?.[Math.min(state.verify, script.verifications.length - 1)];
      state.verify += 1;
      return Effect.succeed(result);
    },
    decideGate: (input) => {
      state.gates.push(input);
      const answer =
        script.gateAnswers?.[Math.min(state.gate, script.gateAnswers.length - 1)] ?? "approve";
      state.gate += 1;
      state.log.push(`gate:${input.name}:${answer}`);
      return Effect.succeed(answer);
    },
    askHuman: (input) => {
      const answer = script.humanAnswers?.[Math.min(state.human, script.humanAnswers.length - 1)];
      state.human += 1;
      state.log.push(`human:${input.name}:${answer ?? "none"}`);
      return Effect.succeed(answer);
    },
    pause: (input) => {
      state.log.push(`pause:${input.phase}`);
      return Effect.void;
    },
    journal: (input) => {
      state.log.push(`journal:${input.name}`);
      return Effect.void;
    },
  };
  return { executor, state };
};

const verifiedAttempt = (): PhaseAttempt => ({
  outcome: "done",
  value: {
    summary: "Fixed it.",
    evidence: [{ kind: "line", ref: "src/a.ts:9" }],
    commands: [{ name: "reproduce", command: "pnpm test", exitCode: 1 }],
  } as PhaseSubmission,
  thread: { threadId: "thread-1" },
});

it.effect("the first phase brief carries the server-supplied task", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({ attempts: [verifiedAttempt()] });
    yield* runProcess(
      spec([phase("work", [{ kind: "schema" }])]),
      { ...payload, task: "Fix the checkout loop.", taskUnposted: true },
      "run-task",
      executor,
    );
    assert.include(state.inputs[0]?.brief ?? "", "User task:\nFix the checkout loop.");
    assert.include(state.inputs[0]?.brief ?? "", "Brief for work.");
  }),
);

it.effect("the process thread shows the person's task once, on an unchanged prompt", () =>
  Effect.gen(function* () {
    const run = Effect.fnUntraced(function* (
      taskUnposted: boolean,
      phases: number,
      builder: boolean,
    ) {
      const { executor, state } = fake({ attempts: [verifiedAttempt()] });
      yield* runProcess(
        spec([
          ...Array.from({ length: phases }, (_, index) =>
            phase(`work${index}`, [{ kind: "schema" }]),
          ),
          phase("implement", [{ kind: "schema" }]),
        ]),
        {
          ...payload,
          task: "Fix the checkout loop.\n\nAttached context:\n- [mention] a.ts: src/a.ts",
          taskUnposted,
          ...(builder
            ? { project: "project-1", builderModel: { instanceId: "codex", model: "gpt" } }
            : {}),
        },
        "run-original-task",
        executor,
      );
      return state.inputs;
    });
    // Every case of this small space, so none of it is left to sampling.
    for (const taskUnposted of [true, false]) {
      for (const builder of [true, false]) {
        for (const phases of [1, 2, 4]) {
          const inputs = yield* run(taskUnposted, phases, builder);
          const carrying = inputs.filter((input) => input.originalTask !== undefined);
          assert.deepStrictEqual(
            carrying.map((input) => input.name),
            [
              ...(taskUnposted ? ["phase/work0/0"] : []),
              // The builder's own thread has not seen the task either.
              ...(builder ? ["phase/implement/0"] : []),
            ],
          );
          for (const input of carrying) {
            assert.strictEqual(input.originalTask, "Fix the checkout loop.");
            assert.include(input.brief, "Attached context:");
          }
        }
      }
    }
  }),
);

it.effect(
  "clarifies first and injects the approved spec and proposed scripts into later phases",
  () =>
    Effect.gen(function* () {
      const approved: ApprovedSpec = {
        slug: "spec-a",
        title: "Spec A",
        specMarkdown: "# Spec A\nBuild the checkout flow.",
        specPath: "docs/spec/spec-a.md",
        proposedScripts: [{ id: "test", command: "pnpm proposed-test" }],
        rounds: 0,
        qaHistory: [],
      };
      const { executor, state } = fake({
        clarify: () => Effect.succeed(approved),
        attempts: [verifiedAttempt()],
        verifications: [{ scripts: [{ scriptId: "test", exitCode: 0 }] }],
      });
      const result = yield* runProcess(
        spec([phase("implement", [{ kind: "script", scriptId: "test" }])]),
        {
          ...payload,
          task: "Build the checkout flow.",
          project: "project-1",
          runtimeMode: "approval-required",
          approvedScripts: [],
        },
        "run-clarify",
        executor,
      );
      assert.strictEqual(result.outcome, "completed");
      assert.deepStrictEqual(state.clarifyTasks, ["Build the checkout flow."]);
      const phaseBrief = state.inputs[0]?.brief ?? "";
      assert.include(phaseBrief, "Approved specification: docs/spec/spec-a.md");
      assert.include(phaseBrief, "# Spec A\nBuild the checkout flow.");
      assert.include(state.verifyInputs[0]?.brief ?? "", "pnpm proposed-test");
    }),
);

it.effect(
  "omits repeated User task prefix on phase 1 when clarify already posted in the primary thread",
  () =>
    Effect.gen(function* () {
      const approved: ApprovedSpec = {
        slug: "spec-in-thread",
        title: "Spec In Thread",
        specMarkdown: "# Spec\nCoordinate multiple agents.",
        specPath: "docs/spec/multi-agent.md",
        proposedScripts: [],
        rounds: 0,
        qaHistory: [],
      };
      const task = "你可以多个agent合作吗";
      const { executor: inThreadExec, state: inThreadState } = fake({
        clarify: () => Effect.succeed(approved),
        attempts: [verifiedAttempt()],
      });
      yield* runProcess(
        spec([phase("design", [{ kind: "schema" }]), phase("implement", [{ kind: "schema" }])]),
        {
          ...payload,
          task,
          taskUnposted: true,
          project: "project-1",
          runtimeMode: "approval-required",
        },
        "run-clarify-in-thread",
        inThreadExec,
      );
      assert.notInclude(inThreadState.inputs[0]?.brief ?? "", "User task:");
      assert.isUndefined(inThreadState.inputs[0]?.originalTask);
      assert.include(
        inThreadState.inputs[0]?.brief ?? "",
        "Approved specification: docs/spec/multi-agent.md",
      );
      assert.notInclude(inThreadState.inputs[1]?.brief ?? "", "User task:");

      const { executor: separateExec, state: separateState } = fake({
        clarify: () => Effect.succeed(approved),
        attempts: [verifiedAttempt()],
      });
      yield* runProcess(
        spec([phase("design", [{ kind: "schema" }]), phase("implement", [{ kind: "schema" }])]),
        {
          ...payload,
          task,
          taskUnposted: true,
          project: "project-1",
          clarifierModel: { instanceId: "claude", model: "sonnet" },
          runtimeMode: "approval-required",
        },
        "run-clarify-separate-thread",
        separateExec,
      );
      assert.include(separateState.inputs[0]?.brief ?? "", `User task:\n${task}`);
      assert.strictEqual(separateState.inputs[0]?.originalTask, task);
      assert.notInclude(separateState.inputs[1]?.brief ?? "", "User task:");
      assert.isUndefined(separateState.inputs[1]?.originalTask);
    }),
);

it("∀ process phase sequences: User task prefix appears only when the primary thread has not yet shown it", async () => {
  const approved: ApprovedSpec = {
    slug: "spec-prop",
    title: "Spec Prop",
    specMarkdown: "# Spec\nRun.",
    specPath: "docs/spec/prop.md",
    proposedScripts: [],
    rounds: 0,
    qaHistory: [],
  };
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 0, max: 3 }),
      async (
        taskUnposted,
        hasClarify,
        hasProject,
        hasClarifierModel,
        hasBuilderModel,
        workPhases,
      ) => {
        const { executor, state } = fake({
          ...(hasClarify ? { clarify: () => Effect.succeed(approved) } : {}),
          attempts: [verifiedAttempt()],
        });
        // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop so counterexamples shrink directly.
        await Effect.runPromise(
          runProcess(
            spec([
              ...Array.from({ length: workPhases }, (_, i) =>
                phase(`work${i}`, [{ kind: "schema" }]),
              ),
              phase("implement", [{ kind: "schema" }]),
            ]),
            {
              ...payload,
              task: "Coordinate multiple agents.",
              taskUnposted,
              ...(hasProject ? { project: "project-1" } : {}),
              ...(hasClarifierModel
                ? { clarifierModel: { instanceId: "claude", model: "sonnet" } }
                : {}),
              ...(hasBuilderModel ? { builderModel: { instanceId: "codex", model: "gpt" } } : {}),
            },
            "run-prop-task-prefix",
            executor,
          ),
        );
        for (const input of state.inputs) {
          if (input.originalTask === undefined) {
            assert.notInclude(input.brief, "User task:\n");
          }
          if (input.fresh === undefined && input.originalTask !== undefined) {
            assert.include(input.brief, "User task:\nCoordinate multiple agents.");
          }
        }
        const inThreadClarify = hasClarify && (!hasProject || !hasClarifierModel);
        const alreadyShown = !taskUnposted || inThreadClarify;
        if (alreadyShown) {
          const primaryInputs = state.inputs.filter((input) => input.fresh === undefined);
          for (const input of primaryInputs) {
            assert.notInclude(input.brief, "User task:\n");
          }
        }
      },
    ),
    { numRuns: 32 },
  );
});

it.effect("retries posting User task prefix after a failed first primary attempt", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [
        { outcome: "failed", reason: "provider crashed", thread: { threadId: "thread-1" } },
        verifiedAttempt(),
      ],
    });
    yield* runProcess(
      spec([phase("implement", [{ kind: "schema" }])]),
      { ...payload, task: "Retry task visibility.", taskUnposted: true },
      "run-retry-task-shown",
      executor,
    );
    assert.isAtLeast(state.inputs.length, 2);
    assert.include(state.inputs[0]?.brief ?? "", "User task:\nRetry task visibility.");
    assert.include(state.inputs[1]?.brief ?? "", "User task:\nRetry task visibility.");
  }),
);

it.effect("stops with WorkflowStop before any phase when the spec is cancelled", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      clarify: () => Effect.fail(new WorkflowStop({ reason: "The person cancelled the spec." })),
      attempts: [verifiedAttempt()],
    });
    const failure = yield* Effect.flip(
      runProcess(
        spec([phase("work", [{ kind: "schema" }])]),
        { ...payload, task: "Build the checkout flow." },
        "run-clarify-cancel",
        executor,
      ),
    );
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure.reason, "cancelled the spec");
    assert.strictEqual(state.attempt, 0);
    assert.strictEqual(state.inputs.length, 0);
    assert.isFalse(state.log.some((line) => line.startsWith("attempt:")));
  }),
);

it.effect("a fix reruns the command that reproduced the bug", () =>
  Effect.gen(function* () {
    const reproduced: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Reproduced.",
        commands: [{ name: "reproduce", command: "pnpm test rate-limit", exitCode: 1 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const fixedElsewhere: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "The lint passed.",
        commands: [{ name: "fix", command: "pnpm lint", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [reproduced, fixedElsewhere, fixedElsewhere],
      verifications: [
        { reruns: [{ command: "pnpm test rate-limit", exitCode: 1 }] },
        { reruns: [{ command: "pnpm lint", exitCode: 0 }] },
      ],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([
          phase("reproduce", [
            { kind: "schema" },
            { kind: "rerun", field: "reproduce", expect: "fails" },
          ]),
          phase("fix", [
            { kind: "schema" },
            { kind: "rerun", field: "fix", expect: "passes", sameAs: "reproduce" },
          ]),
        ]),
        payload,
        "run-same-command",
        executor,
      ),
    );
    assert.isTrue(Exit.isFailure(exit));
    const fixBriefs = state.inputs.filter((input) => input.name.startsWith("phase/fix/"));
    assert.isTrue(fixBriefs.length >= 1);
    for (const input of fixBriefs) {
      assert.include(input.brief, "pnpm test rate-limit");
      assert.include(input.brief, `named "reproduce"`);
    }
  }),
);

it.effect("a lazy model that announces completion without evidence asks a person", () =>
  Effect.gen(function* () {
    const lazy: PhaseAttempt = {
      outcome: "done",
      value: { summary: "Done." },
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [lazy, lazy, lazy, lazy],
      verifications: [undefined],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("locate", [{ kind: "schema" }, { kind: "evidence", requires: ["line"] }])]),
        payload,
        "run-lazy",
        executor,
      ),
    );
    assert.isTrue(Exit.isFailure(exit));
    assert.strictEqual(state.attempt, 3);
    assert.isTrue(state.inputs.every((input) => input.delivery === PROCESS_DELIVERY));
    assert.include(state.log, "human:human/locate/3:stop");
  }),
);

it.effect("a lying model's fabricated evidence is rejected by the verifier", () =>
  Effect.gen(function* () {
    const liar: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "The file exists.",
        evidence: [{ kind: "line", ref: "src/does-not-exist.ts:1" }],
      },
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [liar, liar, liar],
      verifications: [
        { evidence: [{ ref: "src/does-not-exist.ts:1", exists: false, detail: "not found" }] },
      ],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("locate", [{ kind: "evidence", requires: ["line"] }])]),
        payload,
        "run-liar",
        executor,
      ),
    );
    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(state.inputs.every((input) => input.brief !== ""));
    assert.strictEqual(state.log.filter((line) => line.startsWith("attempt:")).length, 3);
  }),
);

it.effect("an out-of-order model cannot skip to a later phase", () =>
  Effect.gen(function* () {
    const outOfOrder: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "I wrote the final report instead.",
        report: "All done.",
        commands: [{ name: "fix", command: "pnpm test", exitCode: 0 }],
      },
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [outOfOrder, outOfOrder, outOfOrder],
      verifications: [undefined],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([
          phase("reproduce", [{ kind: "rerun", field: "reproduce", expect: "fails" }]),
          phase("report", [{ kind: "schema" }]),
        ]),
        payload,
        "run-order",
        executor,
      ),
    );
    assert.isTrue(Exit.isFailure(exit));
    assert.deepStrictEqual(
      state.inputs.map((input) => input.name.split("/")[1]),
      ["reproduce", "reproduce", "reproduce"],
    );
  }),
);

it.effect("switches to a fresh stronger-model thread after two corrections when configured", () =>
  Effect.gen(function* () {
    const failing: PhaseAttempt = {
      outcome: "done",
      value: { summary: "Still failing." },
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [failing, failing, failing, verifiedAttempt()],
      verifications: [
        {
          evidence: [{ ref: "src/a.ts:9", exists: true }],
          reruns: [{ command: "pnpm test", exitCode: 1 }],
        },
      ],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("reproduce", [{ kind: "rerun", field: "reproduce", expect: "fails" }])]),
        {
          ...payload,
          project: "project-1",
          strongerModel: { instanceId: "pi", model: "stronger" },
          task: "Fix rate limiting.",
          ultracode: true,
          workspace: { type: "existing_worktree", worktreePath: "/work/trees/rate-limit" },
        },
        "run-escalate",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit));
    const fresh = state.inputs.filter((input) => input.fresh !== undefined);
    assert.strictEqual(fresh.length, 1);
    assert.strictEqual(fresh[0]?.fresh?.project, "project-1");
    // 升级到更强的角色模型也是画像的子线程：Ultracode 开关必须随模型选项带上。
    assert.deepStrictEqual(fresh[0]?.fresh?.model.options, [{ id: "ultracode", value: true }]);
    assert.deepStrictEqual(fresh[0]?.fresh?.workspace, {
      type: "existing_worktree",
      worktreePath: "/work/trees/rate-limit",
    });
    assert.include(fresh[0]?.brief ?? "", "Process handoff");
    assert.include(fresh[0]?.brief ?? "", "User task: Fix rate limiting.");
  }),
);

it.effect("a user stop journals the pause before waiting for an explicit resume", () =>
  Effect.gen(function* () {
    const stopped: PhaseAttempt = {
      outcome: "failed",
      reason: "the agent's turn was stopped: interrupted",
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [stopped, verifiedAttempt()],
      verifications: [
        {
          evidence: [{ ref: "src/a.ts:9", exists: true }],
          reruns: [{ command: "pnpm test", exitCode: 1 }],
        },
      ],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("reproduce", [{ kind: "rerun", field: "reproduce", expect: "fails" }])]),
        payload,
        "run-stop",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit));
    const pauseAt = state.log.findIndex((line) => line === "pause:reproduce");
    const resumeAt = state.log.findIndex((line) => line.startsWith("attempt:phase/reproduce/1"));
    assert.isTrue(pauseAt > -1);
    assert.isTrue(resumeAt > pauseAt);
  }),
);

it.effect("same playbook and same model outputs give the same phase and gate sequence (I23)", () =>
  Effect.gen(function* () {
    const script = (): FakeScript => ({
      attempts: [
        { outcome: "done", value: { summary: "one" }, thread: { threadId: "thread-1" } },
        {
          outcome: "done",
          value: {
            summary: "two",
            evidence: [{ kind: "line", ref: "src/a.ts:2" }],
          },
          thread: { threadId: "thread-1" },
        },
        {
          outcome: "done",
          value: { summary: "ok", report: "ok" },
          thread: { threadId: "thread-1" },
        },
      ],
      verifications: [{ evidence: [{ ref: "src/a.ts:2", exists: true }] }],
    });
    const run = (label: string) => {
      const { executor, state } = fake(script());
      return Effect.map(
        Effect.exit(
          runProcess(
            spec([
              phase("one", [{ kind: "schema" }]),
              phase("two", [{ kind: "schema" }, { kind: "evidence", requires: ["line"] }]),
              phase("three", [
                {
                  kind: "lint",
                  rules: [{ kind: "requires", pattern: "ok", problem: "missing ok" }],
                },
              ]),
            ]),
            payload,
            label,
            executor,
          ),
        ),
        (exit) => ({ exit, log: state.log }),
      );
    };
    const first = yield* run("run-a");
    const second = yield* run("run-b");
    assert.isTrue(Exit.isSuccess(first.exit), JSON.stringify(first.log));
    assert.isTrue(Exit.isSuccess(second.exit), JSON.stringify(second.log));
    assert.deepStrictEqual(first.log, second.log);
    assert.deepStrictEqual(
      first.log
        .filter((line) => line.startsWith("attempt:phase/"))
        .map((line) => line.split("/")[1]),
      ["one", "two", "three"],
    );
  }),
);

it.effect("runs the interrogate workflow instead of asking a person", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: {
        reviewers: 2,
        vendors: ["anthropic", "deepseek"],
        findings: 0,
        verdict: "VERIFIED",
      },
      gateAnswers: ["reject"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-interrogate",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.include(state.log, "interrogate:interrogate/adversarial/0");
    assert.isFalse(state.log.some((line) => line.startsWith("gate:gate/adversarial")));
  }),
);

it.effect("runs an arena for the Ultracode implement phase and hands over the winner", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      arena: {
        verdict: "VERIFIED",
        winner: { index: 1, vendor: "deepseek", commit: "abc123" },
        candidates: [
          { index: 0, vendor: "anthropic", outcome: "completed", score: 0.4 },
          { index: 1, vendor: "deepseek", outcome: "completed", score: 0.9 },
        ],
      },
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("implement", [{ kind: "schema" }])]),
        {
          ...payload,
          ultracode: true,
          project: "project-1",
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-arena",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.include(state.log, "arena:arena/arena");
    assert.include(state.log, "journal:arena/arena/result");
    // 候选线程与评审线程都继承父线程的 Ultracode 开关。
    assert.deepStrictEqual(
      state.arenaInputs[0]?.reviewers.map((reviewer) => reviewer.options),
      [[{ id: "ultracode", value: true }], [{ id: "ultracode", value: true }]],
    );
    const brief = state.inputs[0]?.brief ?? "";
    assert.include(brief, "git cherry-pick abc123");
    assert.include(brief, "Candidate 1 (deepseek)");
    assert.include(brief, "Brief for implement");
  }),
);

it.effect("says there was no arena winner instead of pretending one exists", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      arena: {
        verdict: "INCONCLUSIVE",
        candidates: [{ index: 0, vendor: "deepseek", outcome: "dropped" }],
      },
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("implement", [{ kind: "schema" }])]),
        {
          ...payload,
          ultracode: true,
          project: "project-1",
          baseRef: "feature/rate-limit",
          reviewers: [{ vendor: "deepseek", instanceId: "pi", model: "deepseek" }],
        },
        "run-arena-empty",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    const brief = state.inputs[0]?.brief ?? "";
    assert.include(brief, "no winning commit");
    assert.notInclude(brief, "cherry-pick");
  }),
);

it.effect(
  "keeps one arena per phase across a correction so the candidate set is not paid twice",
  () =>
    Effect.gen(function* () {
      const incomplete: PhaseAttempt = {
        outcome: "done",
        value: {} as PhaseSubmission,
        thread: { threadId: "thread-1" },
      };
      const { executor, state } = fake({
        attempts: [incomplete, verifiedAttempt()],
        arena: {
          verdict: "VERIFIED",
          winner: { index: 0, vendor: "deepseek", commit: "abc123" },
          candidates: [{ index: 0, vendor: "deepseek", outcome: "completed", score: 1 }],
        },
      });
      const exit = yield* Effect.exit(
        runProcess(
          spec([phase("implement", [{ kind: "schema" }])]),
          {
            ...payload,
            ultracode: true,
            project: "project-1",
            baseRef: "feature/rate-limit",
            reviewers: [{ vendor: "deepseek", instanceId: "pi", model: "deepseek" }],
          },
          "run-arena-correction",
          executor,
        ),
      );
      assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
      assert.deepStrictEqual(
        state.log.filter((line) => line.startsWith("arena:")).map((line) => line.slice(6)),
        // 同名 invoke 由 workflow 引擎缓存；第二次纠正直接取第一次的结果。
        ["arena/arena", "arena/arena"],
      );
      assert.strictEqual(state.inputs.length, 2);
      assert.include(state.inputs[1]?.brief ?? "", "git cherry-pick abc123");
    }),
);

const INCONCLUSIVE_INTERROGATION = {
  reviewers: 2,
  vendors: ["anthropic", "deepseek"],
  findings: 0,
  verdict: "INCONCLUSIVE" as const,
  note: "The verifier did not report, so the findings are unverified.",
};

it.effect("an INCONCLUSIVE interrogation is handed to a person and their approval decides it", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: INCONCLUSIVE_INTERROGATION,
      gateAnswers: ["approve"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([
          phase("adversarial", [{ kind: "interrogate", reviewers: 2 }]),
          phase("report", [{ kind: "schema" }]),
        ]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-inconclusive-approve",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    // 缺口的轮次没有被静默当成通过：它先落到人工，人工批准才算过，且不重复投递阶段。
    assert.include(state.log, "gate:gate/adversarial/0/interrogate:approve");
    assert.deepStrictEqual(
      state.inputs.map((input) => input.name.split("/")[1]),
      ["adversarial", "report"],
    );
  }),
);

it.effect("a person can reject an INCONCLUSIVE interrogation so the phase never advances", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: INCONCLUSIVE_INTERROGATION,
      gateAnswers: ["reject"],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([
          phase("adversarial", [{ kind: "interrogate", reviewers: 2 }]),
          phase("report", [{ kind: "schema" }]),
        ]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-inconclusive-reject",
        executor,
      ),
    );
    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(state.inputs.every((input) => input.name.startsWith("phase/adversarial/")));
    assert.strictEqual(state.attempt, 3);
  }),
);

it.effect("never invokes interrogate with an empty reviewer list", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      gateAnswers: ["approve"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        { ...payload, baseRef: "feature/rate-limit", reviewers: [] },
        "run-no-reviewers",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    // 空列表起不了子工作流（载荷要求至少一席），退回人工而不是让运行卡在失败的步骤上。
    assert.isFalse(state.log.some((line) => line.startsWith("interrogate:")));
    assert.include(state.log, "gate:gate/adversarial/0/interrogate:approve");
  }),
);

it.effect("puts the surviving findings into the correction brief", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: {
        reviewers: 2,
        vendors: ["anthropic", "deepseek"],
        findings: 1,
        verdict: "NOT VERIFIED",
        surviving: ["Retry loop never ends (pnpm test retry)"],
      },
      humanAnswers: ["stop"],
    });
    yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-findings",
        executor,
      ),
    );
    const attempts = state.inputs.filter((input) => input.name.startsWith("phase/adversarial/"));
    assert.isTrue(attempts.length >= 2);
    assert.include(attempts[1]?.brief ?? "", "Surviving findings");
    assert.include(attempts[1]?.brief ?? "", "Retry loop never ends");
  }),
);

it.effect("a user stop during verification pauses without consuming a correction", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      verifications: [
        { kind: "stopped", reason: "the agent's turn was stopped: interrupted" },
        {
          evidence: [{ ref: "src/a.ts:9", exists: true }],
          reruns: [{ command: "pnpm test", exitCode: 1 }],
        },
      ],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([
          phase("reproduce", [
            { kind: "schema" },
            { kind: "rerun", field: "reproduce", expect: "fails" },
          ]),
        ]),
        payload,
        "run-stop-verify",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.include(state.log, "pause:reproduce");
    // 阶段消息只投递一次；暂停后的重跑复用同一份提交，重新核查。
    assert.strictEqual(state.attempt, 1);
    assert.strictEqual(state.verify, 2);
  }),
);

it.effect("a user stop during interrogation pauses without consuming a correction", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogations: [
        { kind: "stopped", reason: "the user stopped the review" },
        {
          reviewers: 2,
          vendors: ["anthropic", "deepseek"],
          findings: 0,
          verdict: "VERIFIED",
        },
      ],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-stop-interrogate",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.include(state.log, "pause:adversarial");
    assert.strictEqual(state.attempt, 1);
  }),
);

it.effect("a human retry after escalation restarts on the original thread", () =>
  Effect.gen(function* () {
    const failing = (threadId: string): PhaseAttempt => ({
      outcome: "done",
      value: {
        summary: "Still failing.",
        commands: [{ name: "reproduce", command: "pnpm test", exitCode: 0 }],
      },
      thread: { threadId },
    });
    const failingCheck = { reruns: [{ command: "pnpm test", exitCode: 0 }] };
    const { executor, state } = fake({
      attempts: [
        failing("thread-1"),
        failing("thread-1"),
        failing("thread-strong"),
        failing("thread-strong"),
        failing("thread-strong"),
        verifiedAttempt(),
      ],
      verifications: [
        failingCheck,
        failingCheck,
        failingCheck,
        failingCheck,
        failingCheck,
        failingCheck,
        { reruns: [{ command: "pnpm test", exitCode: 1 }] },
      ],
      humanAnswers: ["retry"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("reproduce", [{ kind: "rerun", field: "reproduce", expect: "fails" }])]),
        {
          ...payload,
          project: "project-1",
          strongerModel: { instanceId: "pi", model: "stronger" },
        },
        "run-human-retry",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    // 六次失败尝试后问人；重试的那一次必须回到原线程。
    const afterHuman = state.inputs.slice(6);
    assert.strictEqual(afterHuman.length, 1);
    assert.strictEqual(afterHuman[0]?.thread.threadId, "thread-1");
    assert.strictEqual(afterHuman[0]?.fresh, undefined);
  }),
);

it.effect("hands the user task and the design result to arena candidates", () =>
  Effect.gen(function* () {
    const design: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Clamp at 100 requests per second.",
        evidence: [{ kind: "file", ref: "src/design.md" }],
      },
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [design, verifiedAttempt()],
      arena: {
        verdict: "VERIFIED",
        winner: { index: 0, vendor: "deepseek", commit: "abc123" },
        candidates: [{ index: 0, vendor: "deepseek", outcome: "completed", score: 1 }],
      },
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("design", [{ kind: "schema" }]), phase("implement", [{ kind: "schema" }])]),
        {
          ...payload,
          ultracode: true,
          task: "Add a rate-limit filter with a CLI flag.",
          project: "project-1",
          baseRef: "feature/rate-limit",
          reviewers: [{ vendor: "deepseek", instanceId: "pi", model: "deepseek" }],
        },
        "run-arena-task",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.strictEqual(state.arenaInputs.length, 1);
    const task = state.arenaInputs[0]?.task ?? "";
    assert.include(task, "Add a rate-limit filter with a CLI flag.");
    assert.include(task, "Clamp at 100 requests per second.");
  }),
);

it("verification gets a fresh non-author thread when the server stamped a project", () => {
  const launch = verificationLaunch({
    ...payload,
    project: "project-1",
    runtimeMode: "approval-required",
    workspace: { type: "existing_worktree", worktreePath: "/work/trees/rate-limit" },
    reviewers: [
      { vendor: "anthropic", instanceId: "claude", model: "opus" },
      { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
    ],
  });
  assert.deepStrictEqual(launch, {
    project: "project-1",
    runtimeMode: "approval-required",
    workspace: { type: "existing_worktree", worktreePath: "/work/trees/rate-limit" },
    model: { instanceId: "pi", model: "deepseek" },
  });
  // 没有项目信息的调用方只能续接原线程。
  assert.isUndefined(verificationLaunch(payload));
});

it("tells a crash replay apart from a resumed pause", () => {
  // 首次到达：暂停。
  assert.deepStrictEqual(pauseArrival(undefined, 0), {
    entry: { arrivals: 1, pauses: 0 },
    pause: true,
  });
  // 崩溃落在计数写入与运行暂停写入之间：暂停数没变，重放必须再次暂停。
  assert.isTrue(pauseArrival({ arrivals: 1, pauses: 0 }, 0).pause);
  // 暂停已记录、人已恢复：放行。
  assert.isFalse(pauseArrival({ arrivals: 1, pauses: 0 }, 1).pause);
  // 同一运行里更早的暂停不能被当成本次暂停的恢复。
  assert.isTrue(pauseArrival({ arrivals: 1, pauses: 2 }, 2).pause);
  assert.isFalse(pauseArrival({ arrivals: 1, pauses: 2 }, 3).pause);
});

it("never counts an unknown vendor as cross-vendor diversity (D17)", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("unknown", "UNKNOWN", " unknown ", "deepseek", "anthropic"), {
        minLength: 1,
        maxLength: 4,
      }),
      (vendors) => {
        const judged = evaluateGate(
          { kind: "interrogate", reviewers: 2 },
          { summary: "Done." },
          {
            interrogation: {
              reviewers: vendors.length,
              vendors,
              findings: 0,
              verdict: "VERIFIED",
            },
          },
        );
        const known = new Set(
          vendors
            .map((vendor) => vendor.trim().toLowerCase())
            .filter((vendor) => vendor !== "" && vendor !== "unknown"),
        );
        assert.strictEqual(judged.verdict, "VERIFIED");
        if (known.size < 2) {
          assert.include(judged.detail ?? "", NO_CROSS_VENDOR_DIVERSITY);
        } else {
          assert.notInclude(judged.detail ?? "", NO_CROSS_VENDOR_DIVERSITY);
        }
      },
    ),
    { numRuns: 200 },
  );
});

it("treats exactly the conclusive interrogation reports as decided", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 3 }),
      fc.option(fc.constantFrom("VERIFIED", "NOT VERIFIED", "INCONCLUSIVE"), { nil: undefined }),
      fc.integer({ min: 0, max: 3 }),
      (reviewers, verdict, findings) => {
        const report = {
          reviewers,
          vendors: ["deepseek"],
          findings,
          ...(verdict === undefined ? {} : { verdict }),
        } as InterrogationCheck;
        const judged = evaluateGate(
          { kind: "interrogate", reviewers: 2 },
          { summary: "Done." },
          { interrogation: report },
        );
        // 结论只由“至少一席完成 + 有明确裁决”决定；缺口绝不静默通过。
        assert.strictEqual(interrogationConclusive(report), judged.verdict !== "INCONCLUSIVE");
      },
    ),
    { numRuns: 200 },
  );
});

it.effect("accepts a one-seat conclusive interrogation without asking a person (D17)", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: {
        reviewers: 1,
        vendors: ["deepseek"],
        findings: 0,
        verdict: "VERIFIED",
        note: "No cross-vendor diversity was established.",
      },
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [{ vendor: "deepseek", instanceId: "pi", model: "deepseek" }],
        },
        "run-one-seat",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.isFalse(state.log.some((line) => line.startsWith("gate:")));
    assert.deepStrictEqual(
      state.inputs.map((input) => input.name.split("/")[1]),
      ["adversarial"],
    );
  }),
);

it.effect("hands a zero-seat interrogation to a person instead of deadlocking", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: {
        reviewers: 0,
        vendors: [],
        findings: 0,
        verdict: "INCONCLUSIVE",
        note: "The interrogation completed no reviewer, so there is no finding to judge.",
      },
      gateAnswers: ["approve"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [{ vendor: "deepseek", instanceId: "pi", model: "deepseek" }],
        },
        "run-zero-seat",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.include(state.log, "gate:gate/adversarial/0/interrogate:approve");
  }),
);

it.effect("hands an empty interrogation report to a person", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: {} as InterrogationCheck,
      gateAnswers: ["approve"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [{ vendor: "deepseek", instanceId: "pi", model: "deepseek" }],
        },
        "run-empty-report",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.include(state.log, "gate:gate/adversarial/0/interrogate:approve");
  }),
);

it.effect("hands a report with no verdict to a person", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      interrogation: { reviewers: 2, vendors: ["anthropic", "deepseek"], findings: 0 },
      gateAnswers: ["approve"],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("adversarial", [{ kind: "interrogate", reviewers: 2 }])]),
        {
          ...payload,
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-missing-verdict",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.include(state.log, "gate:gate/adversarial/0/interrogate:approve");
  }),
);

const medianOfSorted = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  const lower = sorted[middle - 1];
  return sorted.length % 2 === 1 ? upper : ((lower ?? upper) + upper) / 2;
};

it("flags exactly the remeasurements inside max(noise floors) (P31-b11)", () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 1, maxLength: 9 }),
      fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 1, maxLength: 9 }),
      fc.integer({ min: 0, max: 50 }),
      fc.integer({ min: 0, max: 50 }),
      (baseline, remeasure, baselineNoise, remeasureNoise) => {
        const gap = measurementGap(
          { values: baseline, noiseFloor: baselineNoise, spread: 1 },
          { values: remeasure, noiseFloor: remeasureNoise, spread: 1 },
        );
        const floor = Math.max(baselineNoise, remeasureNoise);
        const inside = Math.abs(medianOfSorted(remeasure) - medianOfSorted(baseline)) <= floor;
        assert.strictEqual(gap !== undefined, inside);
      },
    ),
    { numRuns: 300 },
  );
});

it.effect("ignores a model that claims a within-noise remeasure improved (P31-b11)", () =>
  Effect.gen(function* () {
    const baseline: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Baseline.",
        values: [100, 100, 100],
        runs: 3,
        spread: 2,
        noiseFloor: 2,
        commands: [{ name: "probe", command: "pnpm bench", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const fix: PhaseAttempt = {
      outcome: "done",
      value: { summary: "Fixed.", mechanism: "cache", commit: "abc123" } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const remeasure: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Claimed faster.",
        values: [101, 101, 101],
        runs: 3,
        spread: 2,
        noiseFloor: 2,
        inconclusive: false,
        commands: [{ name: "probe", command: "pnpm bench", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [baseline, fix, remeasure],
      verifications: [
        { reruns: [{ command: "pnpm bench", exitCode: 0 }] },
        { scripts: [{ scriptId: "test", exitCode: 0 }] },
        { reruns: [{ command: "pnpm bench", exitCode: 0 }] },
      ],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(spec(perfIssue.phases), payload, "run-perf-noise", executor),
    );
    assert.isTrue(Exit.isFailure(exit));
    // 模型自称 inconclusive:false 也没用：引擎比较中位数后停在复测阶段。
    assert.deepStrictEqual(
      state.inputs.map((input) => input.name.split("/")[1]),
      ["baseline", "fix", "remeasure"],
    );
    assert.isTrue(state.log.some((line) => line.startsWith("human:human/remeasure")));
  }),
);

it.effect("advances when the remeasure clears the noise floor (P31-b11)", () =>
  Effect.gen(function* () {
    const baseline: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Baseline.",
        values: [100, 100, 100],
        runs: 3,
        spread: 2,
        noiseFloor: 2,
        commands: [{ name: "probe", command: "pnpm bench", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const fix: PhaseAttempt = {
      outcome: "done",
      value: { summary: "Fixed.", mechanism: "cache", commit: "abc123" } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const remeasure: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Faster.",
        values: [130, 130, 130],
        runs: 3,
        spread: 2,
        noiseFloor: 2,
        inconclusive: false,
        commands: [{ name: "probe", command: "pnpm bench", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const report: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Report.",
        report: "metric: ms, baseline: 100, noise floor: 2, spread: 2.",
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [baseline, fix, remeasure, report],
      verifications: [
        { reruns: [{ command: "pnpm bench", exitCode: 0 }] },
        { scripts: [{ scriptId: "test", exitCode: 0 }] },
        { reruns: [{ command: "pnpm bench", exitCode: 0 }] },
      ],
    });
    const exit = yield* Effect.exit(
      runProcess(spec(perfIssue.phases), payload, "run-perf-clear", executor),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.deepStrictEqual(
      state.inputs.map((input) => input.name.split("/")[1]),
      ["baseline", "fix", "remeasure", "report"],
    );
  }),
);

it.effect("ignores a keep decision whose remeasure stays inside the noise floor (P31-b11)", () =>
  Effect.gen(function* () {
    const loop = figureItOut.phases.find((candidate) => candidate.id === "loop");
    if (loop === undefined) throw new Error("figure-it-out has no loop phase");
    const attempt: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Tried a cache.",
        hypothesis: "Caching removes the repeat.",
        baseline: { values: [200, 200, 200], runs: 3, spread: 4, noiseFloor: 5 },
        remeasure: { values: [203, 203, 203], runs: 3, spread: 4, noiseFloor: 5 },
        decision: "keep",
        commands: [{ name: "measure", command: "pnpm bench", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [attempt],
      verifications: [{ reruns: [{ command: "pnpm bench", exitCode: 0 }] }],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(spec([loop]), payload, "run-figure-noise", executor),
    );
    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(state.log.some((line) => line.startsWith("human:human/loop")));
  }),
);

const figureLoop = (): PhaseDefinition => {
  const loop = figureItOut.phases.find((candidate) => candidate.id === "loop");
  if (loop === undefined) throw new Error("figure-it-out has no loop phase");
  return loop;
};

const figureLoopCheck = (): NonNullable<PhaseDefinition["inconclusiveAgainst"]> => {
  const check = figureLoop().inconclusiveAgainst;
  if (check === undefined) throw new Error("figure-it-out loop has no measurement check");
  return check;
};

it("blocks keep inside the noise floor but lets any valid revert through (P31-b11)", () => {
  const check = figureLoopCheck();
  const measurement = (values: ReadonlyArray<number>, noiseFloor: number) => ({
    values,
    runs: values.length,
    spread: 1,
    noiseFloor,
  });
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 1, maxLength: 9 }),
      fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 1, maxLength: 9 }),
      fc.integer({ min: 0, max: 100 }),
      fc.integer({ min: 0, max: 100 }),
      (baselineValues, remeasureValues, baselineNoise, remeasureNoise) => {
        const inside =
          Math.abs(medianOfSorted(remeasureValues) - medianOfSorted(baselineValues)) <=
          Math.max(baselineNoise, remeasureNoise);
        const submission = (decision: "keep" | "revert") =>
          ({
            summary: "Loop.",
            baseline: measurement(baselineValues, baselineNoise),
            remeasure: measurement(remeasureValues, remeasureNoise),
            decision,
          }) as PhaseSubmission;
        assert.strictEqual(check(new Map(), submission("keep")) !== undefined, inside);
        // revert 是噪声底内唯一诚实的结论，任何合法数值下都不能被拦截。
        assert.isUndefined(check(new Map(), submission("revert")));
      },
    ),
    { numRuns: 300 },
  );
});

it("blocks a structurally invalid figure measurement for any decision (P31-b11)", () => {
  const check = figureLoopCheck();
  const invalid = [
    undefined,
    {},
    { values: [], runs: 0, spread: 1, noiseFloor: 1 },
    { values: [1, Number.NaN], runs: 2, spread: 1, noiseFloor: 1 },
    { values: [1], runs: 1, spread: -1, noiseFloor: 1 },
    { values: [1], runs: 1, spread: 1, noiseFloor: -1 },
    { values: [1], runs: 1, spread: Number.POSITIVE_INFINITY, noiseFloor: 1 },
  ];
  for (const decision of ["keep", "revert", "inconclusive"] as const) {
    for (const measurement of invalid) {
      const submission = {
        summary: "Loop.",
        baseline: measurement,
        remeasure: measurement,
        decision,
      } as PhaseSubmission;
      assert.isDefined(check(new Map(), submission), `${decision}/${JSON.stringify(measurement)}`);
    }
  }
});

it.effect("allows a revert whose remeasure stays inside the noise floor (P31-b11)", () =>
  Effect.gen(function* () {
    const attempt: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Tried a cache, then reverted it.",
        hypothesis: "Caching removes the repeat.",
        baseline: { values: [200, 200, 200], runs: 3, spread: 4, noiseFloor: 5 },
        remeasure: { values: [203, 203, 203], runs: 3, spread: 4, noiseFloor: 5 },
        decision: "revert",
        commands: [{ name: "measure", command: "pnpm bench", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [attempt],
      verifications: [{ reruns: [{ command: "pnpm bench", exitCode: 0 }] }],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(spec([figureLoop()]), payload, "run-figure-revert", executor),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.isFalse(state.log.some((line) => line.startsWith("human:")));
  }),
);

it.effect("blocks a revert whose measurements are invalid (P31-b11)", () =>
  Effect.gen(function* () {
    const attempt: PhaseAttempt = {
      outcome: "done",
      value: {
        summary: "Tried a cache, then reverted it.",
        hypothesis: "Caching removes the repeat.",
        // 缺失 noiseFloor：格式非法，revert 也不能被当成可判定的结论。
        baseline: { values: [200, 200, 200], runs: 3, spread: 4 },
        remeasure: { values: [203, 203, 203], runs: 3, spread: 4, noiseFloor: 5 },
        decision: "revert",
        commands: [{ name: "measure", command: "pnpm bench", exitCode: 0 }],
      } as PhaseSubmission,
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [attempt],
      verifications: [{ reruns: [{ command: "pnpm bench", exitCode: 0 }] }],
      humanAnswers: ["stop"],
    });
    const exit = yield* Effect.exit(
      runProcess(spec([figureLoop()]), payload, "run-figure-invalid-revert", executor),
    );
    assert.isTrue(Exit.isFailure(exit));
    assert.isTrue(state.log.some((line) => line.startsWith("human:human/loop")));
  }),
);

const clarifiedSpec: ApprovedSpec = {
  slug: "process-spec",
  title: "Process Spec",
  specMarkdown: "# Process Spec\nBuild the flow.",
  specPath: "docs/spec/process-spec.md",
  proposedScripts: [{ id: "test", command: "pnpm test" }],
  rounds: 0,
  qaHistory: [],
};

it("decodes supportsPlanMode and model options on clarifier, builder, stronger and reviewer models", () => {
  const decoded = decodeProcessPayload({
    thread: { threadId: "thread-1" },
    clarifierModel: {
      instanceId: "claude",
      model: "claude-opus",
      supportsPlanMode: true,
      options: [{ id: "reasoning", value: "high" }],
    },
    builderModel: {
      instanceId: "pi",
      model: "builder",
      supportsPlanMode: false,
      options: [{ id: "fast", value: true }],
    },
    strongerModel: {
      instanceId: "openai",
      model: "gpt-5",
      options: [{ id: "effort", value: "max" }],
    },
    reviewers: [
      {
        vendor: "deepseek",
        instanceId: "pi",
        model: "deepseek",
        options: [{ id: "mode", value: "strict" }],
      },
    ],
  });
  assert.isTrue(Exit.isSuccess(decoded), JSON.stringify(decoded));
  if (!Exit.isSuccess(decoded)) return;
  assert.strictEqual(decoded.value.clarifierModel?.supportsPlanMode, true);
  assert.strictEqual(decoded.value.builderModel?.supportsPlanMode, false);
  assert.deepStrictEqual(decoded.value.clarifierModel?.options, [
    { id: "reasoning", value: "high" },
  ]);
  assert.deepStrictEqual(decoded.value.builderModel?.options, [{ id: "fast", value: true }]);
  assert.deepStrictEqual(decoded.value.strongerModel?.options, [{ id: "effort", value: "max" }]);
  assert.deepStrictEqual(decoded.value.reviewers?.[0]?.options, [{ id: "mode", value: "strict" }]);
});

it("clarifySetup prefers existing worktrees and keeps investigations read-only on disk", () => {
  const workspace = { type: "existing_worktree" as const, worktreePath: "/work/trees/demo" };
  assert.deepStrictEqual(
    clarifySetup(
      { ...payload, workspaceRoot: "/work/root", workspace },
      { name: "process-feature", phases: [] },
    ),
    { workspaceRoot: "/work/trees/demo", writeToDisk: true, workspace },
  );
  assert.deepStrictEqual(
    clarifySetup(
      { ...payload, workspaceRoot: "/work/root", workspace },
      { name: "process-investigation", phases: [] },
    ),
    { workspaceRoot: "/work/trees/demo", writeToDisk: false, workspace },
  );
  assert.deepStrictEqual(
    clarifySetup(
      { ...payload, workspaceRoot: "/work/root" },
      { name: "process-bug-fix", phases: [] },
    ),
    { workspaceRoot: "/work/root", writeToDisk: true },
  );
});

it("property: clarification setup prefers worktree paths and preserves workspace for arbitrary playbooks", () => {
  fc.assert(
    fc.property(
      fc.option(fc.string({ minLength: 1, maxLength: 30 }), { nil: undefined }),
      fc.option(fc.string({ minLength: 1, maxLength: 30 }), { nil: undefined }),
      fc.constantFrom(
        "process-investigation",
        "process-feature",
        "process-bug-fix",
        "process-refactoring",
        "process-figure-it-out",
      ),
      fc.boolean(),
      (workspaceRoot, worktreePath, name, hasWorkspace) => {
        const workspace =
          !hasWorkspace || worktreePath === undefined
            ? undefined
            : { type: "existing_worktree" as const, worktreePath };
        const setup = clarifySetup(
          {
            ...payload,
            ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
            ...(workspace === undefined ? {} : { workspace }),
          },
          { name, phases: [] },
        );
        assert.strictEqual(
          setup.workspaceRoot,
          workspace === undefined ? workspaceRoot : worktreePath,
        );
        assert.strictEqual(setup.writeToDisk, name !== "process-investigation");
        assert.deepStrictEqual(setup.workspace, workspace);
      },
    ),
    { numRuns: 100 },
  );
});

it("verificationLaunch merges reviewer options with Ultracode childOptions", () => {
  const withReviewerOptions = verificationLaunch({
    ...payload,
    project: "project-1",
    runtimeMode: "approval-required",
    ultracode: true,
    reviewers: [
      { vendor: "anthropic", instanceId: "claude", model: "opus" },
      {
        vendor: "deepseek",
        instanceId: "pi",
        model: "deepseek",
        options: [{ id: "reasoning", value: "high" }],
      },
    ],
  });
  assert.deepStrictEqual(withReviewerOptions?.model?.options, [
    { id: "reasoning", value: "high" },
    { id: "ultracode", value: true },
  ]);
  const withoutUltracode = verificationLaunch({
    ...payload,
    project: "project-1",
    reviewers: [
      { vendor: "anthropic", instanceId: "claude", model: "opus" },
      {
        vendor: "deepseek",
        instanceId: "pi",
        model: "deepseek",
        options: [{ id: "reasoning", value: "high" }],
      },
    ],
  });
  assert.deepStrictEqual(withoutUltracode?.model?.options, [{ id: "reasoning", value: "high" }]);
});

it("property: verificationLaunch never drops reviewer options and overlays Ultracode options", () => {
  const option = fc.record({
    id: fc.constantFrom("reasoning", "effort", "ultracode"),
    value: fc.oneof(fc.constantFrom("high", "low"), fc.boolean()),
  });
  const uniqueOptions = fc
    .array(option, { maxLength: 4 })
    .map((entries) =>
      entries.filter((entry, i) => entries.findIndex((e) => e.id === entry.id) === i),
    );
  fc.assert(
    fc.property(uniqueOptions, fc.boolean(), (reviewerOptions, ultracode) => {
      const launch = verificationLaunch({
        ...payload,
        project: "project-1",
        ...(ultracode ? { ultracode: true } : {}),
        reviewers: [
          { vendor: "anthropic", instanceId: "claude", model: "opus" },
          {
            vendor: "deepseek",
            instanceId: "pi",
            model: "deepseek",
            ...(reviewerOptions.length === 0 ? {} : { options: reviewerOptions }),
          },
        ],
      });
      const expected = new Map<string, string | boolean>();
      for (const entry of reviewerOptions) expected.set(entry.id, entry.value);
      if (ultracode) expected.set("ultracode", true);
      const expectedOptions = [...expected].map(([id, value]) => ({ id, value }));
      assert.deepStrictEqual(
        launch?.model?.options,
        expectedOptions.length === 0 ? undefined : expectedOptions,
      );
    }),
    { numRuns: 100 },
  );
});

it.effect(
  "wires payload.builderModel into an implementation fresh thread and reuses it later",
  () =>
    Effect.gen(function* () {
      const workspace = { type: "existing_worktree" as const, worktreePath: "/work/trees/demo" };
      const implementAttempt: PhaseAttempt = {
        outcome: "done",
        value: { summary: "Implemented." },
        thread: { threadId: "builder-thread" },
      };
      const reportAttempt: PhaseAttempt = {
        outcome: "done",
        value: { summary: "Reported." },
        thread: { threadId: "builder-thread" },
      };
      const { executor, state } = fake({ attempts: [implementAttempt, reportAttempt] });
      const exit = yield* Effect.exit(
        runProcess(
          spec([phase("implement", [{ kind: "schema" }]), phase("report", [{ kind: "schema" }])]),
          {
            ...payload,
            task: "Build the feature.",
            project: "project-1",
            runtimeMode: "approval-required",
            workspace,
            ultracode: true,
            builderModel: {
              instanceId: "pi",
              model: "builder",
              options: [{ id: "reasoning", value: "high" }],
            },
          },
          "run-builder-wire",
          executor,
        ),
      );
      assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
      assert.strictEqual(state.inputs.length, 2);
      assert.deepStrictEqual(state.inputs[0]?.fresh, {
        project: "project-1",
        model: {
          instanceId: "pi",
          model: "builder",
          options: [
            { id: "reasoning", value: "high" },
            { id: "ultracode", value: true },
          ],
        },
        runtimeMode: "approval-required",
        workspace,
      });
      assert.isUndefined(state.inputs[1]?.fresh);
      assert.strictEqual(state.inputs[1]?.thread.threadId, "builder-thread");
    }),
);

it.effect("reuses the builder thread for later implementation phases instead of reopening it", () =>
  Effect.gen(function* () {
    const first: PhaseAttempt = {
      outcome: "done",
      value: { summary: "First phase." },
      thread: { threadId: "builder-thread" },
    };
    const second: PhaseAttempt = {
      outcome: "done",
      value: { summary: "Second phase." },
      thread: { threadId: "builder-thread" },
    };
    const { executor, state } = fake({ attempts: [first, second] });
    const result = yield* runProcess(
      spec([phase("implement", [{ kind: "schema" }]), phase("fix", [{ kind: "schema" }])]),
      {
        ...payload,
        project: "project-1",
        runtimeMode: "approval-required",
        builderModel: { instanceId: "pi", model: "builder" },
      },
      "run-builder-reuse",
      executor,
    );
    assert.strictEqual(result.outcome, "completed");
    assert.strictEqual(state.inputs.length, 2);
    assert.isDefined(state.inputs[0]?.fresh);
    assert.isUndefined(state.inputs[1]?.fresh);
    assert.strictEqual(state.inputs[1]?.thread.threadId, "builder-thread");
  }),
);

it.effect("does not wire builderModel for process-investigation", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [
        { outcome: "done", value: { summary: "Investigated." }, thread: { threadId: "thread-1" } },
      ],
    });
    const result = yield* runProcess(
      { name: "process-investigation", phases: [phase("implement", [{ kind: "schema" }])] },
      {
        ...payload,
        project: "project-1",
        runtimeMode: "approval-required",
        builderModel: { instanceId: "pi", model: "builder" },
      },
      "run-builder-investigation",
      executor,
    );
    assert.strictEqual(result.outcome, "completed");
    assert.isUndefined(state.inputs[0]?.fresh);
  }),
);

it.effect(
  "property: builderModel wiring carries options, runtimeMode and workspace for each mode",
  () =>
    Effect.gen(function* () {
      const samples = fc.sample(
        fc.record({
          runtimeMode: fc.constantFrom(
            "approval-required",
            "auto-accept-edits",
            "auto",
            "full-access",
          ),
          worktree: fc.boolean(),
          ultracode: fc.boolean(),
          optionValue: fc.oneof(fc.constantFrom("high", "low"), fc.boolean()),
        }),
        { numRuns: 10 },
      );
      for (const [index, sample] of samples.entries()) {
        const workspace = sample.worktree
          ? { type: "existing_worktree" as const, worktreePath: `/work/trees/${index}` }
          : undefined;
        const { executor, state } = fake({
          attempts: [
            {
              outcome: "done",
              value: { summary: "Implemented." },
              thread: { threadId: `builder-${index}` },
            },
          ],
        });
        const result = yield* runProcess(
          spec([phase("implement", [{ kind: "schema" }])]),
          {
            ...payload,
            project: "project-1",
            runtimeMode: sample.runtimeMode,
            ultracode: sample.ultracode,
            ...(workspace === undefined ? {} : { workspace }),
            builderModel: {
              instanceId: "pi",
              model: "builder",
              options: [{ id: "reasoning", value: sample.optionValue }],
            },
          },
          `run-builder-property-${index}`,
          executor,
        );
        assert.strictEqual(result.outcome, "completed");
        const expectedOptions = [
          { id: "reasoning", value: sample.optionValue },
          ...(sample.ultracode ? [{ id: "ultracode", value: true }] : []),
        ];
        assert.deepStrictEqual(state.inputs[0]?.fresh, {
          project: "project-1",
          model: { instanceId: "pi", model: "builder", options: expectedOptions },
          runtimeMode: sample.runtimeMode,
          ...(workspace === undefined ? {} : { workspace }),
        });
      }
    }),
);

it.effect("keeps arena reviewers' own options while overlaying Ultracode childOptions", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      attempts: [verifiedAttempt()],
      arena: {
        verdict: "VERIFIED",
        winner: { index: 0, vendor: "deepseek", commit: "abc1234" },
        candidates: [{ index: 0, vendor: "deepseek", outcome: "completed", score: 1 }],
      },
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("implement", [{ kind: "schema" }])]),
        {
          ...payload,
          ultracode: true,
          project: "project-1",
          baseRef: "feature/rate-limit",
          reviewers: [
            {
              vendor: "anthropic",
              instanceId: "claude",
              model: "opus",
              options: [{ id: "reasoning", value: "high" }],
            },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-arena-options",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit), JSON.stringify(state.log));
    assert.deepStrictEqual(
      state.arenaInputs[0]?.reviewers.map((reviewer) => reviewer.options),
      [
        [
          { id: "reasoning", value: "high" },
          { id: "ultracode", value: true },
        ],
        [{ id: "ultracode", value: true }],
      ],
    );
  }),
);

it.effect("switches to a stronger model with its own options plus Ultracode childOptions", () =>
  Effect.gen(function* () {
    const failing: PhaseAttempt = {
      outcome: "done",
      value: { summary: "Still failing." },
      thread: { threadId: "thread-1" },
    };
    const { executor, state } = fake({
      attempts: [failing, failing, failing, verifiedAttempt()],
      verifications: [
        {
          evidence: [{ ref: "src/a.ts:9", exists: true }],
          reruns: [{ command: "pnpm test", exitCode: 1 }],
        },
      ],
    });
    const exit = yield* Effect.exit(
      runProcess(
        spec([phase("reproduce", [{ kind: "rerun", field: "reproduce", expect: "fails" }])]),
        {
          ...payload,
          project: "project-1",
          strongerModel: {
            instanceId: "pi",
            model: "stronger",
            options: [{ id: "effort", value: "max" }],
          },
          task: "Fix rate limiting.",
          ultracode: true,
          workspace: { type: "existing_worktree", worktreePath: "/work/trees/rate-limit" },
        },
        "run-escalate-options",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit));
    const fresh = state.inputs.filter((input) => input.fresh !== undefined);
    assert.strictEqual(fresh.length, 1);
    assert.deepStrictEqual(fresh[0]?.fresh?.model.options, [
      { id: "effort", value: "max" },
      { id: "ultracode", value: true },
    ]);
  }),
);

it.effect(
  "after spec approval, human gates auto-approve and confirm/land runs once at the end",
  () =>
    Effect.gen(function* () {
      const { executor, state } = fake({
        clarify: () => Effect.succeed(clarifiedSpec),
        attempts: [verifiedAttempt()],
      });
      const result = yield* runProcess(
        spec([phase("approve", [{ kind: "human", ask: { title: "Approve?", kind: "process" } }])]),
        { ...payload, task: "Build the flow.", runtimeMode: "approval-required" },
        "run-spec-human",
        executor,
      );
      assert.strictEqual(result.outcome, "completed");
      assert.isFalse(state.log.some((line) => line.startsWith("gate:gate/")));
      assert.deepStrictEqual(
        state.gates.map((gate) => gate.name),
        ["confirm/land"],
      );
      assert.strictEqual(
        state.gates[0]?.title,
        "All phases verified. Keep and land these changes?",
      );
      assert.deepStrictEqual(state.gates[0]?.choices, ["approve", "reject"]);
    }),
);

it.effect(
  "after spec approval, an inconclusive interrogation gap still falls back to a person",
  () =>
    Effect.gen(function* () {
      const { executor, state } = fake({
        clarify: () => Effect.succeed(clarifiedSpec),
        attempts: [verifiedAttempt()],
        interrogation: {
          reviewers: 2,
          vendors: ["anthropic", "deepseek"],
          findings: 0,
          verdict: "INCONCLUSIVE",
          note: "The verifier did not report.",
        },
        gateAnswers: ["approve", "approve"],
      });
      const result = yield* runProcess(
        spec([
          phase("adversarial", [
            { kind: "human", ask: { title: "Approve?", kind: "process" } },
            { kind: "interrogate", reviewers: 2 },
          ]),
        ]),
        {
          ...payload,
          task: "Build the flow.",
          runtimeMode: "approval-required",
          baseRef: "feature/rate-limit",
          reviewers: [
            { vendor: "anthropic", instanceId: "claude", model: "opus" },
            { vendor: "deepseek", instanceId: "pi", model: "deepseek" },
          ],
        },
        "run-spec-interrogate-gap",
        executor,
      );
      assert.strictEqual(result.outcome, "completed");
      assert.include(state.log, "gate:gate/adversarial/0/interrogate:approve");
      assert.isFalse(state.log.some((line) => line.startsWith("gate:gate/adversarial/0/human")));
      assert.deepStrictEqual(
        state.gates.map((gate) => gate.name),
        ["gate/adversarial/0/interrogate", "confirm/land"],
      );
    }),
);

it.effect("rejecting confirm/land stops the process with WorkflowStop", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      clarify: () => Effect.succeed(clarifiedSpec),
      attempts: [verifiedAttempt()],
      gateAnswers: ["reject"],
    });
    const failure = yield* Effect.flip(
      runProcess(
        spec([phase("work", [{ kind: "schema" }])]),
        { ...payload, task: "Build the flow.", runtimeMode: "approval-required" },
        "run-confirm-land-reject",
        executor,
      ),
    );
    assert.strictEqual(failure._tag, "WorkflowStop");
    assert.include(failure.reason, "The person rejected landing at confirm/land.");
    assert.deepStrictEqual(
      state.gates.map((gate) => gate.name),
      ["confirm/land"],
    );
  }),
);

it.effect("full-access skips confirm/land and auto-approves human gates after clarify", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      clarify: () => Effect.succeed(clarifiedSpec),
      attempts: [verifiedAttempt()],
      gateAnswers: ["reject"],
    });
    const result = yield* runProcess(
      spec([phase("approve", [{ kind: "human", ask: { title: "Approve?", kind: "process" } }])]),
      { ...payload, task: "Build the flow.", runtimeMode: "full-access" },
      "run-full-access-clear",
      executor,
    );
    assert.strictEqual(result.outcome, "completed");
    assert.strictEqual(state.gates.length, 0);
    assert.isFalse(state.log.some((line) => line.startsWith("gate:")));
  }),
);

it.effect("process-investigation skips confirm/land even after clarify approval", () =>
  Effect.gen(function* () {
    const { executor, state } = fake({
      clarify: () => Effect.succeed(clarifiedSpec),
      attempts: [verifiedAttempt()],
      gateAnswers: ["reject"],
    });
    const result = yield* runProcess(
      {
        name: "process-investigation",
        phases: [
          phase("approve", [{ kind: "human", ask: { title: "Approve?", kind: "process" } }]),
        ],
      },
      { ...payload, task: "Investigate the flow.", runtimeMode: "approval-required" },
      "run-investigation-clear",
      executor,
    );
    assert.strictEqual(result.outcome, "completed");
    assert.strictEqual(state.gates.length, 0);
  }),
);

it.effect(
  "starts builderModel fresh threads on the first implementation phase of all six write playbooks",
  () =>
    Effect.gen(function* () {
      const builderModel = {
        instanceId: "pi",
        model: "builder",
        options: [{ id: "reasoning", value: "high" }],
      };
      const implementationCases: ReadonlyArray<{
        readonly playbook: ProcessPlaybookSpec;
        readonly implementationPhase: string | undefined;
        readonly script: FakeScript;
      }> = [
        {
          playbook: feature,
          implementationPhase: "implement",
          script: {
            attempts: [
              {
                outcome: "done",
                value: { summary: "Designed." },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: { summary: "Checked throughput." },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: { summary: "Implemented." },
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Verified.",
                  evidence: [{ kind: "line", ref: "src/a.ts:9" }],
                },
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Reported.",
                  report: "The design shipped and was verified on every surface.",
                },
                thread: { threadId: "builder-thread" },
              },
            ],
            verifications: [
              { scripts: [{ scriptId: "test", exitCode: 0 }] },
              {
                evidence: [{ ref: "src/a.ts:9", exists: true }],
                scripts: [{ scriptId: "test", exitCode: 0 }],
              },
            ],
          },
        },
        {
          playbook: refactoring,
          implementationPhase: "migrate",
          script: {
            attempts: [
              {
                outcome: "done",
                value: {
                  summary: "Pinned.",
                  commands: [{ name: "pin", command: "pnpm test pin", exitCode: 0 }],
                },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: { summary: "Targeted." },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Migrated.",
                  commands: [{ name: "pin", command: "pnpm test pin", exitCode: 0 }],
                },
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: { summary: "Valued." },
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Reported.",
                  report: "The pin behavior and migration reduce reader load.",
                },
                thread: { threadId: "builder-thread" },
              },
            ],
            verifications: [
              { reruns: [{ command: "pnpm test pin", exitCode: 0 }] },
              {
                reruns: [{ command: "pnpm test pin", exitCode: 0 }],
                scripts: [{ scriptId: "test", exitCode: 0 }],
              },
            ],
          },
        },
        {
          playbook: bugFix,
          implementationPhase: "fix",
          script: {
            attempts: [
              {
                outcome: "done",
                value: {
                  summary: "Reproduced.",
                  commands: [{ name: "reproduce", command: "pnpm test repro", exitCode: 1 }],
                },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Located.",
                  evidence: [{ kind: "line", ref: "src/a.ts:9" }],
                },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Fixed.",
                  commands: [{ name: "fix", command: "pnpm test repro", exitCode: 0 }],
                },
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: { summary: "Attacked." },
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Reported.",
                  report: "The root cause and fix were verified.",
                },
                thread: { threadId: "builder-thread" },
              },
            ],
            verifications: [
              { reruns: [{ command: "pnpm test repro", exitCode: 1 }] },
              { evidence: [{ ref: "src/a.ts:9", exists: true }] },
              {
                reruns: [{ command: "pnpm test repro", exitCode: 0 }],
                scripts: [{ scriptId: "test", exitCode: 0 }],
              },
            ],
          },
        },
        {
          playbook: perfIssue,
          implementationPhase: "fix",
          script: {
            attempts: [
              {
                outcome: "done",
                value: {
                  summary: "Baselined.",
                  metric: "latency",
                  values: [100, 100, 100],
                  runs: 3,
                  spread: 0,
                  noiseFloor: 0,
                  commands: [{ name: "probe", command: "pnpm bench", exitCode: 0 }],
                } as PhaseSubmission,
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: { summary: "Fixed.", mechanism: "cache" } as PhaseSubmission,
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Remeasured.",
                  metric: "latency",
                  values: [50, 50, 50],
                  runs: 3,
                  spread: 0,
                  noiseFloor: 0,
                  inconclusive: false,
                  commands: [{ name: "probe", command: "pnpm bench", exitCode: 0 }],
                } as PhaseSubmission,
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Reported.",
                  report: "The metric baseline, noise floor, and spread all improved.",
                },
                thread: { threadId: "builder-thread" },
              },
            ],
            verifications: [
              { reruns: [{ command: "pnpm bench", exitCode: 0 }] },
              { scripts: [{ scriptId: "test", exitCode: 0 }] },
              { reruns: [{ command: "pnpm bench", exitCode: 0 }] },
            ],
          },
        },
        {
          playbook: prototype,
          implementationPhase: "build",
          script: {
            attempts: [
              {
                outcome: "done",
                value: { summary: "Framed.", decision: "Build it." } as PhaseSubmission,
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Built.",
                  prototypePath: "prototype/demo.html",
                  variants: ["v1"],
                  evidence: [{ kind: "artifact", ref: "prototype/demo.html" }],
                } as PhaseSubmission,
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: { summary: "Suggested.", recommendation: "Ship v1." } as PhaseSubmission,
                thread: { threadId: "builder-thread" },
              },
            ],
            verifications: [{ evidence: [{ ref: "prototype/demo.html", exists: true }] }],
          },
        },
        {
          playbook: figureItOut,
          implementationPhase: "loop",
          script: {
            attempts: [
              {
                outcome: "done",
                value: { summary: "Framed." },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: { summary: "Designed phases.", phases: ["a", "b"] } as PhaseSubmission,
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Looped.",
                  hypothesis: "Cache helps.",
                  baseline: { values: [100, 100, 100], runs: 3, spread: 0, noiseFloor: 0 },
                  remeasure: { values: [100, 100, 100], runs: 3, spread: 0, noiseFloor: 0 },
                  decision: "revert",
                  commands: [{ name: "measure", command: "pnpm bench loop", exitCode: 0 }],
                } as PhaseSubmission,
                thread: { threadId: "builder-thread" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Handed off.",
                  report: "What was learned, kept, reverted, and next.",
                },
                thread: { threadId: "builder-thread" },
              },
            ],
            verifications: [{ reruns: [{ command: "pnpm bench loop", exitCode: 0 }] }],
          },
        },
        {
          playbook: investigation,
          implementationPhase: undefined,
          script: {
            attempts: [
              {
                outcome: "done",
                value: {
                  summary: "Investigated.",
                  evidence: [{ kind: "line", ref: "src/a.ts:9" }],
                },
                thread: { threadId: "thread-1" },
              },
              {
                outcome: "done",
                value: {
                  summary: "Reported.",
                  report: "Finding backed by evidence; recommend next step.",
                },
                thread: { threadId: "thread-1" },
              },
            ],
            verifications: [{ evidence: [{ ref: "src/a.ts:9", exists: true }] }],
          },
        },
      ];
      for (const entry of implementationCases) {
        const { executor, state } = fake(entry.script);
        const exit = yield* Effect.exit(
          runProcess(
            entry.playbook,
            {
              ...payload,
              task: `Run ${entry.playbook.name}.`,
              project: "project-1",
              runtimeMode: "approval-required",
              builderModel,
            },
            `run-builder-${entry.playbook.name}`,
            executor,
          ),
        );
        assert.isTrue(Exit.isSuccess(exit), `${entry.playbook.name}: ${JSON.stringify(state.log)}`);
        const freshInputs = state.inputs.filter((input) => input.fresh !== undefined);
        if (entry.implementationPhase === undefined) {
          assert.strictEqual(freshInputs.length, 0, entry.playbook.name);
          continue;
        }
        assert.strictEqual(freshInputs.length, 1, entry.playbook.name);
        const freshInput = freshInputs[0]!;
        assert.include(
          freshInput.name,
          `phase/${entry.implementationPhase}/`,
          `${entry.playbook.name} launched fresh on ${freshInput.name}`,
        );
        assert.deepStrictEqual(freshInput.fresh?.model, {
          instanceId: "pi",
          model: "builder",
          options: [{ id: "reasoning", value: "high" }],
        });
        assert.strictEqual(freshInput.fresh?.project, "project-1");
        assert.strictEqual(freshInput.fresh?.runtimeMode, "approval-required");
      }
    }),
);
