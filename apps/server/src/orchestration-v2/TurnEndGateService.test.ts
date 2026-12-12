// 职责：回合结束门禁的单元与属性测试，覆盖中止回合不触发、低权限跳过、续跑上限与输出截断。
// 边界：通过注入的 TurnEndGateDeps 驱动 evaluateTurnEnd；终端、事件层与 effect worker 的装配不在本文件覆盖。
// 核心不变量：任意失败序列的续跑数不超过 3；命令摘要不一致绝不执行；门禁事件数不随输出行数增长。

import {
  MessageId,
  ProjectId,
  ProjectScript,
  RunId,
  ThreadId,
  T4ProjectFileScript,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ServerSettings,
  type T4ProjectFile,
} from "@t4tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  evaluateTurnEnd,
  gateAccess,
  gateContinuationMessageId,
  makeTurnEndGateState,
  selectTurnEndGateScript,
  truncateGateOutput,
  type GateContinuationCommand,
  type GateProject,
  type GateScriptRunInput,
  type GateScriptRunOutcome,
  type TurnEndGateDeps,
  type TurnEndGateState,
} from "./TurnEndGateService.ts";
import { GATE_FAILURE_BUDGET, GATE_OUTPUT_MAX_BYTES } from "./turnEndGateText.ts";

const THREAD_ID = ThreadId.make("thread-gate");
const PROJECT_ID = ProjectId.make("project-gate");
const SCRIPT: ProjectScript = {
  id: "gate-action",
  name: "Gate",
  command: "node gate.cjs",
  icon: "test",
  runOnWorktreeCreate: false,
};

const projectFile = (command = SCRIPT.command, name = SCRIPT.name): T4ProjectFile =>
  ({
    scripts: [{ name, command, runOnTurnEnd: true }],
  }) as T4ProjectFile;

const settings = {
  defaultProjectScripts: [],
  projectScriptOverrides: {},
  projectSettingsOverrides: {},
  projectSettingsFolded: false,
} as unknown as ServerSettings;

interface HarnessVars {
  latestRunId: string | null;
  activeRunId: string | null;
  nextOutcome: GateScriptRunOutcome;
  outputLines: number;
}

interface Harness {
  readonly deps: TurnEndGateDeps;
  readonly state: TurnEndGateState;
  readonly dispatches: Array<GateContinuationCommand>;
  readonly events: Array<OrchestrationV2DomainEvent>;
  readonly vars: HarnessVars;
}

interface HarnessOverrides {
  readonly runtimeMode?: OrchestrationV2AppThread["runtimeMode"];
  readonly interactionMode?: OrchestrationV2AppThread["interactionMode"];
  readonly linkOrigin?: OrchestrationV2AppThread["linkOrigin"];
  readonly project?: GateProject;
  readonly file?: T4ProjectFile | null;
  readonly scripts?: ReadonlyArray<ProjectScript>;
}

function harness(overrides: HarnessOverrides = {}): Harness {
  const dispatches: Array<GateContinuationCommand> = [];
  const events: Array<OrchestrationV2DomainEvent> = [];
  const vars: HarnessVars = {
    latestRunId: "run-1",
    activeRunId: null,
    nextOutcome: { status: "ran", exitCode: 1, timedOut: false },
    outputLines: 0,
  };
  const project: GateProject = overrides.project ?? {
    id: PROJECT_ID,
    workspaceRoot: "/repo",
    scripts: overrides.scripts ?? [SCRIPT],
  };
  const thread = (): OrchestrationV2AppThread =>
    ({
      id: THREAD_ID,
      projectId: PROJECT_ID,
      providerInstanceId: "devReplay",
      runtimeMode: overrides.runtimeMode ?? "full-access",
      interactionMode: overrides.interactionMode ?? "default",
      ...(overrides.linkOrigin === undefined ? {} : { linkOrigin: overrides.linkOrigin }),
      worktreePath: null,
      archivedAt: null,
      deletedAt: null,
    }) as unknown as OrchestrationV2AppThread;
  const deps: TurnEndGateDeps = {
    findThread: () => Effect.succeed(thread()),
    latestRunState: () =>
      vars.latestRunId === null
        ? Effect.succeed(null)
        : Effect.succeed({
            id: RunId.make(vars.latestRunId),
            status: vars.activeRunId === null ? ("completed" as const) : ("running" as const),
          }),
    getProject: () => Effect.succeed(project),
    getSettings: Effect.succeed(settings),
    maxRuntimeMode: undefined,
    readProjectFile: () =>
      Effect.succeed(overrides.file === undefined ? projectFile() : overrides.file),
    digestCommand: (command) => Effect.succeed(command),
    runGateScript: (input: GateScriptRunInput) =>
      Effect.gen(function* () {
        for (let index = 0; index < vars.outputLines; index++) {
          yield* input.onOutputLine(`line ${index}`);
        }
        return vars.nextOutcome;
      }),
    writeEvents: (written) => Effect.sync(() => void events.push(...written)),
    appendOutput: () => Effect.void,
    finishOutput: () => Effect.void,
    dispatchContinuation: (command) => Effect.sync(() => void dispatches.push(command)),
  };
  return { deps, state: makeTurnEndGateState(), dispatches, events, vars };
}

function run(
  harness: Harness,
  input: {
    readonly id: string;
    readonly messageId: string;
    readonly status?: OrchestrationV2Run["status"];
  },
): OrchestrationV2Run {
  harness.vars.latestRunId = input.id;
  return {
    id: input.id,
    threadId: THREAD_ID,
    userMessageId: MessageId.make(input.messageId),
    status: input.status ?? "completed",
  } as OrchestrationV2Run;
}

const evaluate = (harness: Harness, turn: OrchestrationV2Run) =>
  evaluateTurnEnd({ run: turn, deps: harness.deps, state: harness.state });

describe("turn-end gate output", () => {
  it("truncates to the byte cap from the end", () => {
    const text = "x".repeat(GATE_OUTPUT_MAX_BYTES + 100);
    const result = truncateGateOutput(text);
    assert.isTrue(result.truncated);
    assert.isAtMost(new TextEncoder().encode(result.text).byteLength, GATE_OUTPUT_MAX_BYTES);
    assert.isTrue(result.text.endsWith("x"));
  });

  it("never splits a multi-byte code point", () => {
    const result = truncateGateOutput(`a${"🙂".repeat(3000)}`, 4);
    assert.strictEqual(result.text, "🙂");
    assert.isAtMost(new TextEncoder().encode(result.text).byteLength, 4);
    assert.notInclude(result.text, "�");
  });

  it("keeps short output untouched", () => {
    assert.deepEqual(truncateGateOutput("FAIL src/a.test.ts"), {
      text: "FAIL src/a.test.ts",
      truncated: false,
    });
  });
});

describe("turn-end gate trigger surface", () => {
  it("is absent from the MCP-writable project script schema", () => {
    // `t4_project_update` decodes ProjectScript entries, so this field's absence is I10's guard.
    expect("runOnTurnEnd" in ProjectScript.fields).toBe(false);
    expect("runOnTurnEnd" in T4ProjectFileScript.fields).toBe(true);
  });
});

describe("turn-end gate script selection", () => {
  const digest = (command: string) => Effect.succeed<string | null>(command);

  it.effect("requires an enabled trigger, a saved action, and an equal command digest", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* selectTurnEndGateScript({ file: null, scripts: [SCRIPT], digestCommand: digest }),
        { status: "none" },
      );
      assert.deepEqual(
        yield* selectTurnEndGateScript({
          file: projectFile(),
          scripts: [],
          digestCommand: digest,
        }),
        { status: "unmatched", name: SCRIPT.name },
      );
      assert.deepEqual(
        yield* selectTurnEndGateScript({
          file: projectFile(),
          scripts: [SCRIPT],
          digestCommand: digest,
        }),
        { status: "matched", script: SCRIPT },
      );
      assert.deepEqual(
        yield* selectTurnEndGateScript({
          file: projectFile("node gate.cjs --watch"),
          scripts: [SCRIPT],
          digestCommand: digest,
        }),
        { status: "unmatched", name: SCRIPT.name },
      );
      // The repository may not rename the saved action either.
      assert.deepEqual(
        yield* selectTurnEndGateScript({
          file: projectFile(SCRIPT.command, "Renamed"),
          scripts: [SCRIPT],
          digestCommand: digest,
        }),
        { status: "unmatched", name: "Renamed" },
      );
    }),
  );

  it.effect("matches only when digests agree, for arbitrary command pairs", () =>
    Effect.gen(function* () {
      const variants = [
        SCRIPT.command,
        `${SCRIPT.command} `,
        `${SCRIPT.command}\n`,
        ` ${SCRIPT.command}`,
        "node gate.cjs --watch",
        "node gate.cjs\u0000",
        "node gate.cjs 🙂",
      ];
      for (const declared of variants) {
        for (const saved of variants) {
          const selected = yield* selectTurnEndGateScript({
            file: projectFile(declared),
            scripts: [{ ...SCRIPT, command: saved }],
            digestCommand: digest,
          });
          expect(selected.status === "matched").toBe(declared === saved);
        }
      }
    }),
  );
});

describe("turn-end gate access", () => {
  const thread = (overrides: Partial<OrchestrationV2AppThread>): OrchestrationV2AppThread =>
    overrides as OrchestrationV2AppThread;

  it("runs only in Full access default-mode threads", () => {
    assert.deepEqual(
      gateAccess(thread({ runtimeMode: "full-access", interactionMode: "default" })),
      { status: "run" },
    );
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      assert.deepEqual(gateAccess(thread({ runtimeMode, interactionMode: "default" })), {
        status: "skip",
        reason: "below-full-access",
      });
    }
    assert.deepEqual(gateAccess(thread({ runtimeMode: "full-access", interactionMode: "plan" })), {
      status: "skip",
      reason: "below-full-access",
    });
    assert.deepEqual(
      gateAccess(
        thread({
          runtimeMode: "full-access",
          interactionMode: "default",
          linkOrigin: { sessionId: "session-1", label: "linked", access: "read-only" },
        }),
      ),
      { status: "skip", reason: "linked-access" },
    );
    assert.deepEqual(
      gateAccess(thread({ runtimeMode: "full-access", interactionMode: "default" }), "auto"),
      { status: "skip", reason: "below-full-access" },
    );
  });
});

describe("turn-end gate evaluation", () => {
  it.effect("an aborted turn never runs the gate", () =>
    Effect.gen(function* () {
      for (const status of ["interrupted", "cancelled", "rolled_back"] as const) {
        const test = harness();
        yield* evaluate(test, run(test, { id: `run-${status}`, messageId: "user-1", status }));
        assert.lengthOf(test.events, 0);
        assert.lengthOf(test.dispatches, 0);
      }
    }),
  );

  it.effect("a run that failed before finishing never runs the gate", () =>
    Effect.gen(function* () {
      const test = harness();
      yield* evaluate(test, run(test, { id: "run-failed", messageId: "user-1", status: "failed" }));
      assert.lengthOf(test.events, 0);
      assert.lengthOf(test.dispatches, 0);
    }),
  );

  it.effect("a thread below Full access skips and shows a status row", () =>
    Effect.gen(function* () {
      const test = harness({ runtimeMode: "approval-required" });
      yield* evaluate(test, run(test, { id: "run-1", messageId: "user-1" }));
      assert.lengthOf(test.dispatches, 0);
      assert.lengthOf(test.events, 1);
      const event = test.events[0]!;
      assert.strictEqual(event.type, "turn-item.updated");
      if (event.type === "turn-item.updated") {
        assert.strictEqual(event.payload.type, "command_execution");
        assert.strictEqual(event.payload.status, "cancelled");
      }
    }),
  );

  it.effect("continues after failures three times, then asks for a person", () =>
    Effect.gen(function* () {
      const test = harness();
      let messageId = "user-1";
      const titles: Array<string> = [];
      for (let index = 0; index < GATE_FAILURE_BUDGET; index++) {
        test.events.length = 0;
        yield* evaluate(test, run(test, { id: `run-${index + 1}`, messageId }));
        for (const event of test.events) {
          if (
            event.type === "turn-item.updated" &&
            event.payload.type === "command_execution" &&
            event.payload.title !== null
          ) {
            titles.push(event.payload.title);
          }
        }
        if (test.dispatches.length > index) {
          messageId = String(test.dispatches[index]!.messageId);
        }
      }
      assert.lengthOf(test.dispatches, GATE_FAILURE_BUDGET - 1);
      assert.deepEqual(
        test.dispatches.map((command) => String(command.messageId)),
        [1, 2, 3].map((attempt) =>
          String(gateContinuationMessageId(THREAD_ID, `run-${attempt}`, attempt)),
        ),
      );
      // The fourth failure leaves a warning notice and no continuation.
      assert.isTrue(
        test.events.some(
          (event) => event.type === "turn-item.updated" && event.payload.type === "system_notice",
        ),
      );
      assert.isTrue(titles.includes("Acceptance gate · attempt 4 of 4"));
    }),
  );

  it.effect("a passing gate resets the budget", () =>
    Effect.gen(function* () {
      const test = harness();
      yield* evaluate(test, run(test, { id: "run-1", messageId: "user-1" }));
      assert.lengthOf(test.dispatches, 1);
      test.vars.nextOutcome = { status: "ran", exitCode: 0, timedOut: false };
      yield* evaluate(
        test,
        run(test, { id: "run-2", messageId: String(test.dispatches[0]!.messageId) }),
      );
      assert.lengthOf(test.dispatches, 1);
      test.vars.nextOutcome = { status: "ran", exitCode: 1, timedOut: false };
      yield* evaluate(test, run(test, { id: "run-3", messageId: "user-2" }));
      assert.lengthOf(test.dispatches, 2);
    }),
  );

  it.effect("the gate event count does not grow with output lines", () =>
    Effect.gen(function* () {
      const few = harness();
      few.vars.outputLines = 1;
      yield* evaluate(few, run(few, { id: "run-few", messageId: "user-1" }));
      const many = harness();
      many.vars.outputLines = 200;
      yield* evaluate(many, run(many, { id: "run-many", messageId: "user-1" }));
      assert.strictEqual(few.events.length, 2);
      assert.strictEqual(many.events.length, few.events.length);
    }),
  );

  it.effect("exhaustive failure sequences never exceed three continuations per episode", () =>
    Effect.gen(function* () {
      for (let mask = 0; mask < 1 << 8; mask++) {
        const test = harness();
        let messageId = "fresh";
        let episodeContinuations = 0;
        let previousDispatches = 0;
        for (let index = 0; index < 8; index++) {
          const passed = (mask & (1 << index)) !== 0;
          test.vars.nextOutcome = passed
            ? { status: "ran", exitCode: 0, timedOut: false }
            : { status: "ran", exitCode: 1, timedOut: false };
          yield* evaluate(test, run(test, { id: `run-${mask}-${index}`, messageId }));
          const newDispatches = test.dispatches.length - previousDispatches;
          previousDispatches = test.dispatches.length;
          episodeContinuations += newDispatches;
          assert.isAtMost(episodeContinuations, 3);
          if (passed) {
            episodeContinuations = 0;
            messageId = `fresh-${index}`;
          } else if (newDispatches > 0) {
            messageId = String(test.dispatches.at(-1)!.messageId);
          }
        }
      }
    }),
  );
});
