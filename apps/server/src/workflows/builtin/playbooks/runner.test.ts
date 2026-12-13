// 职责：用脚本化假模型（偷懒、撒谎、乱序）验证流程不会前进，并守住阶段投递的
// one-at-a-time 队列约定：流程步骤先于用户插话，插话不抢走待交结果。
// 边界：不启动 workflow 引擎、不调用真实模型；ProcessExecutor 由测试注入。
// 核心不变量：任何假模型都不能让阶段跳步；纠正有界；用户 Stop 先暂停再等显式恢复。

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { PhaseDefinition, PhaseSubmission } from "../../process/phase.ts";
import type { UltracodeArenaSummary } from "../../process/ultracode.ts";
import {
  PROCESS_DELIVERY,
  type PhaseAttempt,
  type PhaseAttemptInput,
  type ProcessExecutor,
  type ProcessPlaybookSpec,
  phaseReturns,
  runProcess,
  submission,
} from "./runner.ts";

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
  readonly gateAnswers?: ReadonlyArray<string>;
  readonly humanAnswers?: ReadonlyArray<string | undefined>;
  readonly arena?: UltracodeArenaSummary;
}

interface FakeState {
  readonly log: Array<string>;
  readonly inputs: Array<PhaseAttemptInput>;
  attempt: number;
  verify: number;
  gate: number;
  human: number;
}

const fake = (script: FakeScript) => {
  const state: FakeState = {
    log: [],
    inputs: [],
    attempt: 0,
    verify: 0,
    gate: 0,
    human: 0,
  };
  const executor: ProcessExecutor = {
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
      return Effect.succeed(script.arena);
    },
    interrogate: (input) => {
      state.log.push(`interrogate:${input.name}`);
      return Effect.succeed(script.interrogation);
    },
    verify: (input) => {
      state.log.push(`verify:${input.name}`);
      const result =
        script.verifications?.[Math.min(state.verify, script.verifications.length - 1)];
      state.verify += 1;
      return Effect.succeed(result);
    },
    decideGate: (input) => {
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
        },
        "run-escalate",
        executor,
      ),
    );
    assert.isTrue(Exit.isSuccess(exit));
    const fresh = state.inputs.filter((input) => input.fresh !== undefined);
    assert.strictEqual(fresh.length, 1);
    assert.strictEqual(fresh[0]?.fresh?.project, "project-1");
    assert.include(fresh[0]?.brief ?? "", "Process handoff");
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
      interrogation: { reviewers: 2, vendors: ["anthropic", "deepseek"], findings: 0 },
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
