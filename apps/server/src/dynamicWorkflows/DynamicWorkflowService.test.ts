// oxlint-disable-next-line effecttsgo/node-builtin-import -- tests create temp workspaces and symlinks
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tests join the temp paths they made
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  type DynamicWorkflowJournalEntry,
  type DynamicWorkflowRunStatus,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeMode,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@n9tools/contracts";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import { computeDefaultConcurrency } from "@n9tools/dynamic-workflow/limits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import F005 from "../persistence/ForkMigrations/F005_DynamicWorkflows.ts";
import {
  DynamicWorkflowService,
  makeAgentCallBudget,
  type DynamicWorkflowFailure,
  layer as dynamicWorkflowLayer,
} from "./DynamicWorkflowService.ts";
import { DynamicWorkflowProjection } from "./projection.ts";
import {
  type DynamicWorkflowRunRow,
  makeStore,
  stopPersistedRunBySubagent,
  subagentIdForRun,
} from "./runStore.ts";

type AgentStartInput = Parameters<WorkflowAgents["Service"]["start"]>[0];
type AgentTurn = Parameters<WorkflowAgents["Service"]["result"]>[0];
type AgentTarget = Parameters<WorkflowAgents["Service"]["interrupt"]>[0];
type Service = DynamicWorkflowService["Service"];

const TMP_ROOT = NodeOS.tmpdir();
const FIXTURE_WORKSPACE = NodePath.join(TMP_ROOT, "dynamic-workflow-workspace");
const FIXTURE_SCRIPT = NodePath.join(TMP_ROOT, "dynamic-workflow-script.js");

interface AgentState {
  readonly starts: Array<AgentStartInput>;
  readonly interrupts: Array<string>;
  /** 已被单代理停止/整运行停止的线程；结果查询据此返回 stopped。 */
  readonly interruptedThreads: Set<string>;
  /** 正在 hold 的结果对应的中断信号；interrupt 到达时只放行这一个线程。 */
  readonly interruptSignals: Map<string, Deferred.Deferred<void>>;
  readonly turnInputs: Map<string, AgentStartInput>;
  readonly projections: Array<OrchestrationV2Subagent>;
  /** 每次投影也进队列，测试等里程碑时不用猜时间。 */
  readonly projectionQueue: Queue.Queue<OrchestrationV2Subagent>;
  readonly sends: Array<{ readonly threadId: ThreadId; readonly text: string }>;
  /** 完成回投也进队列，测试不用轮询数据库就能等到落库完成。 */
  readonly sendQueue: Queue.Queue<{ readonly threadId: ThreadId; readonly text: string }>;
  readonly runtimeModes: Array<RuntimeMode | undefined>;
  readonly startQueue: Queue.Queue<AgentStartInput>;
  readonly terminalQueue: Queue.Queue<OrchestrationV2Subagent>;
  /** 每次 interrupt 进入时投递一次，测试据此等到“中断已请求”而不用 sleep。 */
  readonly interruptQueue: Queue.Queue<string>;
  /** `holdInterrupts` 时 interrupt 在此闸门前挂起，用来证明 Stop 会等子回合收尾。 */
  readonly interruptGate: Deferred.Deferred<void>;
  /** 中断后仍挂着的回合；测试用它证明 drainingRuns 会挡住 resume。 */
  readonly afterInterrupt: Deferred.Deferred<void>;
  /** 当前 provider 驱动，可中途修改以模拟线程切换 provider。 */
  driver: string;
  resultMode: "immediate" | "hold";
  /** How many schema-bearing first attempts return a result that does not validate. */
  schemaFailures: number;
  /** The parent thread's user messages, read for a `+N` token budget instruction. */
  readonly userMessages: Array<{
    role: "user";
    text: string;
    createdBy: "user";
    runId?: string | null;
  }>;
  /** Optional run statuses used to prove the unsettled budget boundary. */
  readonly runs: Array<{ id: string; status: string }>;
  readonly held: Deferred.Deferred<void>;
  /** 上一个进程留下的子线程及其回合；只有登记过的子线程才查得到线程壳。 */
  readonly childRuns: Map<
    string,
    ReadonlyArray<{
      id: string;
      userMessageId: string;
      ordinal: number;
      restartContinuationOfRunId?: string;
      usageLimitContinuationOfRunId?: string;
    }>
  >;
  /** 覆盖子线程壳的字段，用来模拟撞上用量上限的子线程。 */
  readonly childShells: Map<string, Readonly<Record<string, unknown>>>;
  readonly commands: Array<OrchestrationV2ServerCommand>;
  /** 派发命令前运行一次，用来插入与自动恢复 worker 的竞态。 */
  beforeDispatch: (() => void) | undefined;
  readonly interruptTargets: Array<AgentTarget>;
}

const shellOf = (input: {
  readonly threadId: string;
  readonly projectId: string;
  readonly runtimeMode: RuntimeMode;
  readonly workspaceRoot: string;
  readonly worktreePath?: string | null;
  readonly ultracode?: boolean;
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
}): OrchestrationV2ThreadShell =>
  ({
    id: ThreadId.make(input.threadId),
    projectId: ProjectId.make(input.projectId),
    title: "parent",
    providerInstanceId: ProviderInstanceId.make("claude-default"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude-default"),
      model: "claude-sonnet",
      ...(input.ultracode === true ? { options: [{ id: "ultracode", value: true }] } : {}),
    },
    runtimeMode: input.runtimeMode,
    interactionMode: "default",
    branch: "main",
    worktreePath: input.worktreePath === undefined ? input.workspaceRoot : input.worktreePath,
    activeProviderThreadId: null,
    ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
    deletedAt: null,
  }) as never;

interface HarnessOptions {
  /** 发起线程由这条机器关联启动。 */
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  readonly runtimeMode?: RuntimeMode;
  readonly enabled?: boolean;
  readonly providerDriver?: string;
  /** Derive fake child ids from `start`'s key, so a restart proves it gets a fresh thread. */
  readonly keyThreadIds?: boolean;
  /** 打开常设发起许可；Auto 模式据此免掉首次确认。 */
  readonly ultracode?: boolean;
  /** `opts.effort` 的判定读取它；缺省时目录为空，等同模型未声明档位。 */
  readonly providers?: ReadonlyArray<unknown>;
  /** `unreported` 完全不带 usage；`unavailable` 返回只有回合数的 `{turns:1}`（Claude/Codex 的未观测形状）。 */
  readonly usage?: "reported" | "unreported" | "unavailable";
  /** interrupt 在闸门前挂起，验证 Stop 会等子回合收尾。 */
  readonly holdInterrupts?: boolean;
  /** 让替身代理以终端性 provider 错误结束（3.7：agent() 返回 null）。 */
  readonly failureClass?: "provider_error";
  /** Provider instance settings the service reads for the driver and its Codex web_search config. */
  readonly providerInstances?: Readonly<
    Record<string, { readonly driver: string; readonly config?: unknown }>
  >;
  /** Written to `<codexHome>/config.toml`; the harness points the thread's instance at that home. */
  readonly codexConfigToml?: string;
  /** Codex launchArgs, which override config.toml for web_search. */
  readonly codexLaunchArgs?: string;
  /** Keep the post-interrupt result pending until `afterInterrupt`, to model a slow old turn. */
  readonly holdAfterInterrupt?: boolean;
  /** Give the thread a worktree path that no longer exists on disk. */
  readonly staleWorktree?: boolean;
}

interface Harness {
  readonly service: Service;
  readonly sql: SqlClient.SqlClient;
  readonly state: AgentState;
  readonly enabled: Ref.Ref<boolean>;
  readonly workspaceRoot: string;
  readonly stateDir: string;
  /** Temp CODEX_HOME the harness writes config.toml into. */
  readonly codexHome: string;
  /** 个人级保存目录：`<personalBase>/dynamic-workflows`（D13）。 */
  readonly personalRoot: string;
  /** 直接写一条运行行：模拟上一个进程留下的状态，本进程的 liveProjectors 从未见过它。 */
  readonly insertRun: (row: DynamicWorkflowRunRow) => Effect.Effect<void>;
  readonly childThreadsOf: (runId: string) => Effect.Effect<ReadonlyArray<string>>;
  /** 直接写一条重放日志：模拟上一个进程留下的归档前缀。 */
  readonly insertJournal: (
    runId: string,
    entry: DynamicWorkflowJournalEntry,
  ) => Effect.Effect<void>;
  readonly writeScript: (name: string, contents: string) => Effect.Effect<string>;
  readonly writeOutsideScript: (name: string, contents: string) => Effect.Effect<string>;
  readonly linkInside: (target: string, name: string) => Effect.Effect<string>;
}

const withHarness = <A, E>(
  options: HarnessOptions,
  body: (harness: Harness) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const workspaceRoot = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(TMP_ROOT, "dw-workspace-")),
    );
    const stateDir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(TMP_ROOT, "dw-state-")),
    );
    const personalBase = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(TMP_ROOT, "dw-personal-")),
    );
    const personalRoot = NodePath.join(personalBase, "dynamic-workflows");
    const codexHome = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(TMP_ROOT, "dw-codex-home-")),
    );
    if (options.codexConfigToml !== undefined) {
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(codexHome, "config.toml"), options.codexConfigToml ?? ""),
      );
    }
    // 线程的 provider 实例跟随 state.driver，这样切驱动的用例仍然读到新的驱动；
    // config 始终指向临时 CODEX_HOME，测试不依赖开发机的 ~/.codex。
    const providerInstances = () =>
      options.providerInstances ?? {
        "claude-default": {
          driver: state.driver,
          config: {
            homePath: codexHome,
            ...(options.codexLaunchArgs === undefined
              ? {}
              : { launchArgs: options.codexLaunchArgs }),
          },
        },
      };
    const dbPath = NodePath.join(stateDir, "state.sqlite");
    const enabled = yield* Ref.make(options.enabled ?? true);
    const held = yield* Deferred.make<void>();
    const interruptGate = yield* Deferred.make<void>();
    const afterInterrupt = yield* Deferred.make<void>();
    const startQueue = yield* Queue.unbounded<AgentStartInput>();
    const terminalQueue = yield* Queue.unbounded<OrchestrationV2Subagent>();
    const projectionQueue = yield* Queue.unbounded<OrchestrationV2Subagent>();
    const interruptQueue = yield* Queue.unbounded<string>();
    const sendQueue = yield* Queue.unbounded<{
      readonly threadId: ThreadId;
      readonly text: string;
    }>();
    const state: AgentState = {
      starts: [],
      interrupts: [],
      interruptedThreads: new Set(),
      interruptSignals: new Map(),
      turnInputs: new Map(),
      projections: [],
      projectionQueue,
      sends: [],
      sendQueue,
      runtimeModes: [],
      startQueue,
      terminalQueue,
      interruptQueue,
      interruptGate,
      afterInterrupt,
      driver: options.providerDriver ?? "claude",
      resultMode: "immediate",
      schemaFailures: 0,
      userMessages: [],
      runs: [],
      held,
      childRuns: new Map(),
      childShells: new Map(),
      commands: [],
      beforeDispatch: undefined,
      interruptTargets: [],
    };
    const shell = shellOf({
      threadId: "parent-1",
      projectId: "project-1",
      runtimeMode: options.runtimeMode ?? "full-access",
      workspaceRoot,
      ...(options.staleWorktree === true
        ? { worktreePath: NodePath.join(workspaceRoot, "removed-worktree") }
        : {}),
      ...(options.ultracode === undefined ? {} : { ultracode: options.ultracode }),
      ...(options.linkOrigin === undefined ? {} : { linkOrigin: options.linkOrigin }),
    });
    const agents = WorkflowAgents.of({
      start: (input: AgentStartInput) => {
        state.starts.push(input);
        state.runtimeModes.push(input.launch?.runtimeMode);
        const index = state.starts.length;
        const threadId = options.keyThreadIds === true ? input.key : `child-${index}`;
        const turnId = options.keyThreadIds === true ? `${input.key}:turn` : `turn-${index}`;
        state.turnInputs.set(threadId, input);
        return Queue.offer(startQueue, input).pipe(Effect.as({ threadId, turnId } as never));
      },
      result: (turn: AgentTurn) =>
        Effect.gen(function* () {
          // 已中断的线程再查一次结果时直接收尾；生产实现按运行终态返回 stopped。
          if (state.interruptedThreads.has(turn.threadId)) {
            if (options.holdAfterInterrupt === true) yield* Deferred.await(state.afterInterrupt);
            return {
              ending: "stopped",
              detail: "stopped by test",
              reply: "",
              usage: { turns: 1, inputTokens: 1, outputTokens: 1 },
            } as never;
          }
          if (state.resultMode === "hold") {
            const signal = yield* Deferred.make<void>();
            state.interruptSignals.set(turn.threadId, signal);
            const interrupted = yield* Effect.raceFirst(
              Deferred.await(held).pipe(Effect.as(false)),
              Deferred.await(signal).pipe(Effect.as(true)),
            );
            state.interruptSignals.delete(turn.threadId);
            if (interrupted) state.interruptedThreads.add(turn.threadId);
          }
          if (state.interruptedThreads.has(turn.threadId)) {
            return {
              ending: "stopped",
              detail: "stopped by test",
              reply: "",
              usage: { turns: 1, inputTokens: 1, outputTokens: 1 },
            } as never;
          }
          const input = state.turnInputs.get(turn.threadId);
          const reply = input?.prompt ?? "";
          if (options.failureClass !== undefined) {
            return {
              ending: "failed",
              detail: "failed",
              reply: "",
              failureClass: options.failureClass,
            } as never;
          }
          const wrongSchema = state.schemaFailures > 0 && input?.outputSchema !== undefined;
          if (wrongSchema) state.schemaFailures -= 1;
          return {
            ending: "completed",
            detail: "",
            reply,
            ...(input?.outputSchema === undefined
              ? {}
              : { output: wrongSchema ? { ok: "not a boolean" } : { ok: true } }),
            ...(options.usage === "unreported"
              ? {}
              : options.usage === "unavailable"
                ? { usage: { turns: 1 } }
                : { usage: { turns: 1, inputTokens: 2, outputTokens: 3 } }),
          } as never;
        }),
      interrupt: (target: AgentTarget) =>
        Effect.gen(function* () {
          state.interrupts.push(target.threadId);
          state.interruptTargets.push(target);
          state.interruptedThreads.add(target.threadId);
          yield* Queue.offer(state.interruptQueue, target.threadId);
          if (options.holdInterrupts === true) yield* Deferred.await(state.interruptGate);
          const signal = state.interruptSignals.get(target.threadId);
          if (signal !== undefined) yield* Deferred.succeed(signal, undefined);
          return "stopped" as const;
        }),
      report: () => Effect.succeed({}),
    } as never);
    const layer = dynamicWorkflowLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(WorkflowAgents, agents),
          options.providers === undefined
            ? ProviderRegistry.layerEmpty
            : Layer.succeed(ProviderRegistry.ProviderRegistry, {
                getProviders: Effect.succeed(options.providers),
              } as never),
          Layer.succeed(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              getSettings: Ref.get(enabled).pipe(
                Effect.map(
                  (on) =>
                    ({
                      workflowsEnabled: on,
                      projectSettingsOverrides: {},
                      providerInstances: providerInstances(),
                    }) as never,
                ),
              ),
            } as never),
          ),
          Layer.succeed(
            ThreadManagement.ThreadManagementService,
            ThreadManagement.ThreadManagementService.of({
              getThreadShell: (threadId: ThreadId) =>
                Effect.succeed(
                  threadId === shell.id
                    ? shell
                    : state.childRuns.has(threadId)
                      ? ({ ...shell, id: threadId, ...state.childShells.get(threadId) } as never)
                      : null,
                ),
              dispatch: (command: OrchestrationV2ServerCommand) =>
                Effect.sync(() => {
                  state.beforeDispatch?.();
                  state.beforeDispatch = undefined;
                  state.commands.push(command);
                  return { sequence: 1, storedEvents: [] };
                }),
              getThreadRecords: (
                threadId: ThreadId,
                fields: ReadonlyArray<string>,
                filter?: {
                  readonly messageRoles?: ReadonlyArray<string>;
                  readonly recentMessageLimit?: number;
                },
              ) =>
                Effect.succeed({
                  providerThreads: [
                    {
                      id: "pt-1",
                      driver: ProviderDriverKind.make(state.driver),
                      appThreadId: shell.id,
                    },
                  ],
                  ...(fields.includes("messages")
                    ? {
                        messages: (filter?.messageRoles === undefined
                          ? [...state.userMessages]
                          : state.userMessages.filter((message) =>
                              filter.messageRoles?.includes(message.role),
                            )
                        ).slice(
                          filter?.recentMessageLimit === undefined ? 0 : -filter.recentMessageLimit,
                        ),
                      }
                    : {}),
                  ...(fields.includes("runs")
                    ? { runs: state.childRuns.get(threadId) ?? [...state.runs] }
                    : {}),
                  ...(fields.includes("turnItems") ? { turnItems: [] } : {}),
                } as never),
              sendToThread: (input: ThreadManagement.ThreadManagementSendInput) => {
                state.sends.push({ threadId: input.threadId, text: input.text });
                return Queue.offer(state.sendQueue, {
                  threadId: input.threadId,
                  text: input.text,
                }).pipe(
                  Effect.as({
                    dispatch: { sequence: 1, storedEvents: [] },
                    message: {},
                    run: {},
                    turnItem: null,
                    delivery: "started",
                  } as never),
                );
              },
            } as never),
          ),
          Layer.succeed(
            ProjectService.ProjectService,
            ProjectService.ProjectService.of({
              getById: () => Effect.succeedSome({ workspaceRoot } as never),
            } as never),
          ),
          Layer.succeed(
            DynamicWorkflowProjection,
            DynamicWorkflowProjection.of({
              write: (subagent: OrchestrationV2Subagent) =>
                Effect.gen(function* () {
                  state.projections.push(subagent);
                  yield* Queue.offer(projectionQueue, subagent);
                  if (
                    subagent.status === "completed" ||
                    subagent.status === "failed" ||
                    subagent.status === "interrupted" ||
                    subagent.status === "cancelled"
                  ) {
                    yield* Queue.offer(terminalQueue, subagent);
                  }
                }),
            }),
          ),
          Layer.succeed(ServerConfig.ServerConfig, { stateDir, baseDir: personalBase } as never),
        ),
      ),
      Layer.provideMerge(Layer.orDie(NodeSqliteClient.layer({ filename: dbPath }))),
    );
    const harness: Harness = {
      service: undefined as never,
      sql: undefined as never,
      state,
      enabled,
      workspaceRoot,
      insertRun: undefined as never,
      childThreadsOf: undefined as never,
      insertJournal: undefined as never,
      stateDir,
      personalRoot,
      codexHome,
      writeScript: (name, contents) =>
        Effect.promise(async () => {
          const path = NodePath.join(workspaceRoot, name);
          await NodeFSP.writeFile(path, contents, "utf8");
          return path;
        }),
      writeOutsideScript: (name, contents) =>
        Effect.promise(async () => {
          const dir = await NodeFSP.mkdtemp(NodePath.join(stateDir, "outside-"));
          const path = NodePath.join(dir, name);
          await NodeFSP.writeFile(path, contents, "utf8");
          return path;
        }),
      linkInside: (target, name) =>
        Effect.promise(async () => {
          const path = NodePath.join(workspaceRoot, name);
          await NodeFSP.symlink(target, path);
          return path;
        }),
    };
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* F005.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);
      const service = yield* DynamicWorkflowService;
      const store = makeStore(sql);
      const withService: Harness = {
        ...harness,
        service,
        sql,
        insertRun: (row) => store.insertRun(row).pipe(Effect.orDie),
        childThreadsOf: (runId) =>
          store.readRun(runId).pipe(
            Effect.map((row) => (Option.isSome(row) ? row.value.childThreads : [])),
            Effect.orDie,
          ),
        insertJournal: (runId, entry) => store.upsertJournalEntry(runId, entry).pipe(Effect.orDie),
      };
      return yield* body(withService);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

const script = (prompts: ReadonlyArray<string>, options: { readonly schema?: string } = {}) => {
  const calls = prompts
    .map(
      (prompt, index) =>
        `const a${index} = await agent(${JSON.stringify(prompt)}${
          options.schema === undefined ? "" : `, { schema: ${options.schema} }`
        });`,
    )
    .join("\n");
  return [
    `export const meta = { name: "audit", description: "check things", phases: [{ title: "Find" }, { title: "Verify" }] };`,
    calls,
    `return [${prompts.map((_, index) => `a${index}`).join(", ")}];`,
  ].join("\n");
};

const awaitTerminal = (h: Harness, runId: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    while (true) {
      const record = yield* Queue.take(h.state.terminalQueue);
      if (record.workflow?.runHandles?.runId === runId) return;
    }
  });

/** 从投影流里等到一个里程碑；不 sleep，也不轮询。 */
const awaitProjection = (
  h: Harness,
  predicate: (projection: OrchestrationV2Subagent) => boolean,
): Effect.Effect<OrchestrationV2Subagent> =>
  Effect.gen(function* () {
    while (true) {
      const projection = yield* Queue.take(h.state.projectionQueue);
      if (predicate(projection)) return projection;
    }
  });

const awaitPhase = (h: Harness, title: string): Effect.Effect<void> =>
  awaitProjection(h, (projection) =>
    (projection.workflow?.phases ?? []).some((phase) => phase.title === title),
  ).pipe(Effect.asVoid);

const awaitRunAgentStatus = (
  h: Harness,
  runId: string,
  agentIndex: number,
  status: NonNullable<OrchestrationV2Subagent["workflow"]>["agents"][number]["state"],
): Effect.Effect<void> =>
  awaitProjection(
    h,
    (projection) =>
      projection.workflow?.runHandles?.runId === runId &&
      projection.workflow.agents[agentIndex]?.state === status,
  ).pipe(Effect.asVoid);

const startInline = (service: Service, source: string, threadId = "parent-1") =>
  service.start({ parentThreadId: ThreadId.make(threadId), script: source });

/** 上一个进程留下的运行行：只进数据库，本进程的 liveProjectors 从未见过它。 */
const previousProcessRun = (input: {
  readonly runId: string;
  readonly parentThreadId: string;
  readonly status: DynamicWorkflowRunStatus;
}): DynamicWorkflowRunRow => {
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  const approvalRequired = input.status === "awaiting_approval";
  return {
    runId: input.runId,
    parentThreadId: input.parentThreadId,
    projectPath: FIXTURE_WORKSPACE,
    name: "audit",
    scriptPath: FIXTURE_SCRIPT,
    scriptDigest: "digest",
    script: "return [];",
    args: null,
    status: input.status,
    approvalRequired,
    approval: {
      name: "audit",
      description: "check things",
      projectPath: FIXTURE_WORKSPACE,
      scriptDigest: "digest",
      phases: [{ title: "Find" }],
      canRemember: false,
    },
    approvalState: approvalRequired ? "pending" : "approved",
    resumeOfRunId: undefined,
    result: undefined,
    error: undefined,
    childThreads: [],
    createdAt: now,
    startedAt: approvalRequired ? undefined : now,
    endedAt: undefined,
    updatedAt: now,
  };
};

const writeSavedCommand = (
  directory: string,
  name: string,
  source: string,
): Effect.Effect<string> =>
  Effect.promise(async () => {
    await NodeFSP.mkdir(directory, { recursive: true });
    const path = NodePath.join(directory, `${name}.js`);
    await NodeFSP.writeFile(path, source, "utf8");
    return path;
  });

const projectCommandDirectory = (h: Harness) =>
  NodePath.join(h.workspaceRoot, ".claude", "workflows");

it.live("runs agents, projects progress, and wakes the parent with a data envelope", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(h.service, script(["one", "two"]));
      assert.strictEqual(started.status, "running");
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.strictEqual(detail.run.agents.length, 2);
      assert.isAtLeast(h.state.projections.length, 1);
      assert.strictEqual(h.state.projections.at(-1)?.origin, "app_owned");
      assert.strictEqual(h.state.projections.at(-1)?.workflow?.runHandles?.runId, started.runId);
      assert.strictEqual(h.state.sends.length, 1);
      assert.include(h.state.sends[0]?.text ?? "", '"type":"dynamic_workflow_result"');
      assert.include(h.state.sends[0]?.text ?? "", '"status":"completed"');
      assert.strictEqual(h.state.interrupts.length, 0);
    }),
  ),
);

it.live("stops every child thread it started", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      const stopped = yield* h.service.stop({ runId: started.runId });
      assert.strictEqual(stopped.status, "stopped");
      assert.deepStrictEqual(h.state.interrupts.sort(), ["child-1", "child-2"]);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "stopped");
    }),
  ),
);

it.live("stops the runs of a thread whose link was revoked, and no others", () => {
  const linkOrigin = { sessionId: "session:desk", label: "Desk", access: "auto" as const };
  return withHarness({ linkOrigin }, (h) =>
    Effect.gen(function* () {
      const { sql } = h;
      yield* sql`CREATE TABLE auth_sessions (session_id TEXT, revoked_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, payload_json TEXT)`;
      yield* sql`
        CREATE TABLE orchestration_v2_projection_messages
          (thread_id TEXT, role TEXT, updated_at TEXT, payload_json TEXT)
      `;
      yield* sql`INSERT INTO auth_sessions VALUES ('session:desk', NULL)`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads VALUES
          ('parent-1', ${JSON.stringify({ linkOrigin })}), ('parent-own', '{}')
      `;
      h.state.resultMode = "hold";
      const started = yield* startInline(h.service, script(["one", "two"]));
      const first = yield* Queue.take(h.state.startQueue);
      assert.deepStrictEqual(first.link, {
        origin: linkOrigin,
        caller: { threadId: ThreadId.make("parent-1") },
      });
      for (const [runId, parentThreadId] of [
        ["run-asking", "parent-1"],
        ["run-own", "parent-own"],
      ] as const)
        yield* h.insertRun(
          previousProcessRun({ runId, parentThreadId, status: "awaiting_approval" }),
        );
      const statuses = Effect.forEach([started.runId, "run-asking", "run-own"], (runId) =>
        h.service.get({ runId }).pipe(Effect.map(({ run }) => run.status)),
      );

      yield* h.service.stopForRevokedLinks;
      assert.deepStrictEqual(yield* statuses, [
        "running",
        "awaiting_approval",
        "awaiting_approval",
      ]);
      yield* sql`UPDATE auth_sessions SET revoked_at = '2026-06-01'`;
      yield* h.service.stopForRevokedLinks;
      assert.deepStrictEqual(yield* statuses, ["stopped", "stopped", "awaiting_approval"]);
      assert.deepStrictEqual(h.state.interrupts, ["child-1"]);
      assert.lengthOf(h.state.starts, 1);
    }),
  );
});

it.live("stops every other run of a revoked link when one run's thread cannot be read", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const { sql } = h;
      yield* sql`CREATE TABLE auth_sessions (session_id TEXT, revoked_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, payload_json TEXT)`;
      yield* sql`
        CREATE TABLE orchestration_v2_projection_messages
          (thread_id TEXT, role TEXT, updated_at TEXT, payload_json TEXT)
      `;
      yield* sql`INSERT INTO auth_sessions VALUES ('session:desk', '2026-06-01')`;
      const payload = JSON.stringify({ linkOrigin: { sessionId: "session:desk", label: "Desk" } });
      const rows = [0, 1, 2, 3];
      for (const broken of rows) {
        const name = (index: number) => `${broken}-${index}`;
        for (const index of rows) {
          // SQLite refuses to read a value out of the broken one's JSON.
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
            VALUES (${`parent-${name(index)}`}, ${index === broken ? "{" : payload})
          `;
          yield* h.insertRun(
            previousProcessRun({
              runId: `run-${name(index)}`,
              parentThreadId: `parent-${name(index)}`,
              status: "awaiting_approval",
            }),
          );
        }
        const statuses = Effect.forEach(rows, (index) =>
          h.service.get({ runId: `run-${name(index)}` }).pipe(Effect.map(({ run }) => run.status)),
        );
        yield* h.service.stopForRevokedLinks;
        assert.deepStrictEqual(
          yield* statuses,
          rows.map((index) => (index === broken ? "awaiting_approval" : "stopped")),
        );
        // Once it can be read again, the next pass stops it too.
        yield* sql`
          UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
          WHERE thread_id = ${`parent-${name(broken)}`}
        `;
        yield* h.service.stopForRevokedLinks;
        assert.deepStrictEqual(
          yield* statuses,
          rows.map(() => "stopped"),
        );
      }
    }),
  ),
);

it.live("stops a run that is stopped before its first agent starts", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const started = yield* startInline(h.service, script(["one"]));
      const stopped = yield* h.service.stop({ runId: started.runId });
      assert.strictEqual(stopped.status, "stopped");
      assert.strictEqual(h.state.starts.length, 0);
      assert.strictEqual((yield* h.service.get({ runId: started.runId })).run.status, "stopped");
    }),
  ),
);

it.live("pauses queued agents in place and resumes them on the same run", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const a = await agent("one");`,
        `phase("second");`,
        `const b = await agent("two");`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      const paused = yield* h.service.pause({ runId: started.runId });
      assert.strictEqual(paused.runId, started.runId);
      const pausedCard = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.paused === true,
      );
      assert.strictEqual(pausedCard.status, "waiting");
      assert.strictEqual((yield* h.service.get({ runId: started.runId })).run.paused, true);

      yield* Deferred.succeed(h.state.held, undefined);
      // The script moved past the first agent and queued the second; a paused scheduler starts none.
      yield* awaitPhase(h, "second");
      assert.strictEqual(h.state.starts.length, 1);

      const beforeResume = h.state.projections.length;
      yield* h.service.resumePaused({ runId: started.runId });
      // 恢复是同步投影：不等任何后续 phase/agent 完成事件，去暂停的卡片已经投出。
      assert.strictEqual(h.state.projections.length, beforeResume + 1);
      const resumedCard = h.state.projections[beforeResume];
      assert.isDefined(resumedCard);
      assert.strictEqual(resumedCard?.status, "running");
      assert.isUndefined(resumedCard?.workflow?.paused);
      assert.strictEqual((yield* h.service.get({ runId: started.runId })).run.paused, undefined);
      const second = yield* Queue.take(h.state.startQueue);
      assert.strictEqual(second.prompt, "two");
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.strictEqual(detail.run.agents.length, 2);
    }),
  ),
);

it.live("stops one agent without interrupting its sibling", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      const stopped = yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      assert.strictEqual(stopped.status, "running");
      assert.deepStrictEqual(h.state.interrupts, ["child-1"]);

      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.agents[0]?.status, "stopped");
      assert.strictEqual(detail.run.agents[1]?.status, "completed");
    }),
  ),
);

it.live("restarts a stopped agent from the same prompt and keeps the run alive", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");

      h.state.resultMode = "immediate";
      const restarted = yield* h.service.restartAgent({ runId: started.runId, agentIndex: 0 });
      assert.strictEqual(restarted.status, "running");
      const restartStart = yield* Queue.take(h.state.startQueue);
      assert.strictEqual(restartStart.prompt, "one");
      yield* awaitRunAgentStatus(h, started.runId, 0, "completed");

      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.strictEqual(detail.run.agents[0]?.status, "completed");
      assert.strictEqual(detail.run.agents[1]?.status, "completed");
    }),
  ),
);

it.live("counts a restarted agent's spend against the run budget", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.userMessages.push({
        role: "user",
        text: "Audit the repo and keep it within +10 tokens.",
        createdBy: "user",
      });
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const a = await agent("one");`,
        `const b = await agent("two");`,
        `const c = await agent("three");`,
        `return [a, b, c];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");
      // The script moved on to "two", which is still held; the run is live for a restart.
      yield* Queue.take(h.state.startQueue);
      h.state.resultMode = "immediate";
      yield* h.service.restartAgent({ runId: started.runId, agentIndex: 0 });
      yield* Queue.take(h.state.startQueue);
      yield* awaitRunAgentStatus(h, started.runId, 0, "completed");

      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      // The stop spent 2, the restart 5 and "two" 5: the third script call is over the cap.
      assert.strictEqual(detail.run.status, "failed");
      assert.match(detail.run.error ?? "", /budget exhausted: spent 12 of 10/);
      assert.isFalse(h.state.starts.some((start) => start.prompt === "three"));
    }),
  ),
);

it.live("gives a restarted agent a fresh key and child thread", () =>
  withHarness({ keyThreadIds: true }, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      const first = yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");

      h.state.resultMode = "immediate";
      yield* h.service.restartAgent({ runId: started.runId, agentIndex: 0 });
      const restarted = yield* Queue.take(h.state.startQueue);
      // The fake derives its thread id from the key, so a fresh key also proves a fresh thread.
      assert.notStrictEqual(restarted.key, first.key);
      assert.include(restarted.key, "/restart-1/agent/1");
      const restartedProjection = yield* awaitProjection(
        h,
        (projection) =>
          projection.workflow?.runHandles?.runId === started.runId &&
          projection.workflow.agents[0]?.childThreadId === restarted.key,
      );
      assert.strictEqual(restartedProjection.workflow?.agents[0]?.childThreadId, restarted.key);

      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
    }),
  ),
);

it.live("fails closed for unknown runs and agents on the in-place controls", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const started = yield* startInline(h.service, script(["one"]));
      yield* Queue.take(h.state.startQueue);
      const unknownRun = yield* Effect.result(h.service.pause({ runId: "missing" }));
      assert.strictEqual(unknownRun._tag, "Failure");
      if (unknownRun._tag === "Failure") {
        assert.strictEqual((unknownRun.failure as DynamicWorkflowFailure).reason, "not-found");
      }
      const unknownAgent = yield* Effect.result(
        h.service.stopAgent({ runId: started.runId, agentIndex: 99 }),
      );
      assert.strictEqual(unknownAgent._tag, "Failure");
      if (unknownAgent._tag === "Failure") {
        assert.strictEqual(
          (unknownAgent.failure as DynamicWorkflowFailure).reason,
          "unknown-agent",
        );
      }
      const wrongState = yield* Effect.result(
        h.service.restartAgent({ runId: started.runId, agentIndex: 0 }),
      );
      assert.strictEqual(wrongState._tag, "Failure");
      if (wrongState._tag === "Failure") {
        assert.strictEqual((wrongState.failure as DynamicWorkflowFailure).reason, "agent-state");
      }
      yield* h.service.stop({ runId: started.runId });
      const afterStop = yield* Effect.result(h.service.pause({ runId: started.runId }));
      assert.strictEqual(afterStop._tag, "Success");
    }),
  ),
);

it.live("refuses in-place pause once the owning process has no live runtime", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "immediate";
      const started = yield* startInline(h.service, script(["one"]));
      yield* awaitTerminal(h, started.runId);
      const paused = yield* Effect.result(h.service.pause({ runId: started.runId }));
      assert.strictEqual(paused._tag, "Success");
      if (paused._tag === "Success") assert.strictEqual(paused.success.status, "completed");
    }),
  ),
);

it.live("refuses new runs while Labs is off but lets one already running finish", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const started = yield* startInline(h.service, script(["one"]));
      yield* Ref.set(h.enabled, false);
      const refused = yield* Effect.result(
        h.service.start({ parentThreadId: ThreadId.make("parent-1"), script: script(["other"]) }),
      );
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.strictEqual((refused.failure as DynamicWorkflowFailure).reason, "disabled");
      }
      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
      assert.strictEqual((yield* h.service.get({ runId: started.runId })).run.status, "completed");
    }),
  ),
);

it.live("asks before a supervised run, refuses to start threads on deny, and runs on approve", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(h.service, script(["one", "two"]));
      assert.strictEqual(started.status, "awaiting_approval");
      assert.strictEqual(h.state.starts.length, 0);
      assert.isDefined(started.approval);
      assert.deepStrictEqual(
        started.approval?.phases.map((phase) => phase.title),
        ["Find", "Verify"],
      );

      const denied = yield* h.service.deny({ runId: started.runId });
      assert.strictEqual(denied.status, "denied");
      assert.strictEqual(h.state.starts.length, 0);

      const second = yield* startInline(h.service, script(["three"]));
      assert.strictEqual(second.status, "awaiting_approval");
      yield* h.service.approve({ runId: second.runId });
      yield* awaitTerminal(h, second.runId);
      assert.strictEqual(h.state.starts.length, 1);
    }),
  ),
);

it.live("projects the awaiting-approval card before anyone approves or denies", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(h.service, script(["one"]));
      assert.strictEqual(started.status, "awaiting_approval");
      const waiting = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.runHandles?.runId === started.runId,
      );
      assert.strictEqual(waiting.status, "waiting");
      assert.strictEqual(waiting.progress, "awaiting approval");
      assert.strictEqual(waiting.origin, "app_owned");
      assert.strictEqual(h.state.starts.length, 0);

      yield* h.service.deny({ runId: started.runId });
      const denied = yield* awaitProjection(
        h,
        (projection) =>
          projection.workflow?.runHandles?.runId === started.runId &&
          projection.status === "cancelled",
      );
      assert.strictEqual(denied.status, "cancelled");
      assert.strictEqual(h.state.starts.length, 0);
    }),
  ),
);

it.live("projects the terminal card for deny and stop on runs left by a previous process", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      yield* h.insertRun(
        previousProcessRun({
          runId: "run-denied",
          parentThreadId: "parent-1",
          status: "awaiting_approval",
        }),
      );
      yield* h.insertRun(
        previousProcessRun({
          runId: "run-stopped",
          parentThreadId: "parent-1",
          status: "running",
        }),
      );
      // 发起线程也被删掉的运行：投影仍要写出，只能退化到 unknown 驱动。
      yield* h.insertRun(
        previousProcessRun({
          runId: "run-orphan",
          parentThreadId: "parent-deleted",
          status: "awaiting_approval",
        }),
      );

      assert.strictEqual((yield* h.service.deny({ runId: "run-denied" })).status, "denied");
      const cancelled = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.runHandles?.runId === "run-denied",
      );
      assert.strictEqual(cancelled.status, "cancelled");

      assert.strictEqual((yield* h.service.stop({ runId: "run-stopped" })).status, "stopped");
      const interrupted = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.runHandles?.runId === "run-stopped",
      );
      assert.strictEqual(interrupted.status, "interrupted");

      assert.strictEqual((yield* h.service.deny({ runId: "run-orphan" })).status, "denied");
      const orphan = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.runHandles?.runId === "run-orphan",
      );
      assert.strictEqual(orphan.status, "cancelled");
      assert.strictEqual(orphan.driver, "unknown");

      // 遗留的 running 运行：resume 必须先把旧卡片推到终态，不能让它停在 running。
      yield* h.insertRun(
        previousProcessRun({
          runId: "run-resumed",
          parentThreadId: "parent-1",
          status: "running",
        }),
      );
      yield* h.insertJournal("run-resumed", {
        seq: 1,
        group: 1,
        kind: "agent",
        signature: "sig-1",
        status: "completed",
        prompt: "one",
        outcome: "ok",
        result: "done",
      });
      const resumed = yield* h.service.resume({ runId: "run-resumed", script: script(["one"]) });
      assert.notStrictEqual(resumed.runId, "run-resumed");
      assert.strictEqual((yield* h.service.get({ runId: "run-resumed" })).run.status, "stopped");
      const retired = yield* awaitProjection(
        h,
        (projection) =>
          projection.workflow?.runHandles?.runId === "run-resumed" &&
          projection.status === "interrupted",
      );
      assert.strictEqual(retired.status, "interrupted");
    }),
  ),
);

it.live("stops a run left by a previous process through its app_owned subagent", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      yield* h.insertRun(
        previousProcessRun({
          runId: "run-waiting",
          parentThreadId: "parent-1",
          status: "awaiting_approval",
        }),
      );
      // 重启后内存里没有 activeRun：卡片可能停在 running，也可能停在 waiting。
      yield* h.insertRun(
        previousProcessRun({ runId: "run-running", parentThreadId: "parent-1", status: "running" }),
      );
      yield* h.insertRun(
        previousProcessRun({
          runId: "run-done",
          parentThreadId: "parent-1",
          status: "completed",
        }),
      );

      assert.isTrue(
        yield* stopPersistedRunBySubagent({
          parentThreadId: "parent-1",
          subagentId: subagentIdForRun("run-waiting"),
        }),
      );
      assert.strictEqual((yield* h.service.get({ runId: "run-waiting" })).run.status, "stopped");
      const waiting = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.runHandles?.runId === "run-waiting",
      );
      assert.strictEqual(waiting.status, "interrupted");

      // 显式 runId 优先于 subagentId 的嵌段；子代理节点不必符合命名约定。
      assert.isTrue(
        yield* stopPersistedRunBySubagent({
          parentThreadId: "parent-1",
          subagentId: "not-a-workflow-node",
          runId: "run-running",
        }),
      );
      assert.strictEqual((yield* h.service.get({ runId: "run-running" })).run.status, "stopped");
      const running = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.runHandles?.runId === "run-running",
      );
      assert.strictEqual(running.status, "interrupted");

      // 归属不匹配的行一律不动，卡片也不动。
      assert.isFalse(
        yield* stopPersistedRunBySubagent({
          parentThreadId: "parent-2",
          subagentId: subagentIdForRun("run-done"),
        }),
      );
      assert.strictEqual((yield* h.service.get({ runId: "run-done" })).run.status, "completed");
      assert.strictEqual(h.state.projections.length, 2);

      // 已终态行也补上投影，把滞后的卡片收口到真实终态。
      assert.isTrue(
        yield* stopPersistedRunBySubagent({
          parentThreadId: "parent-1",
          subagentId: subagentIdForRun("run-done"),
        }),
      );
      const done = yield* awaitProjection(
        h,
        (projection) => projection.workflow?.runHandles?.runId === "run-done",
      );
      assert.strictEqual(done.status, "completed");

      // 解析不出运行 id 或缺行都直接失败关闭。
      assert.isFalse(
        yield* stopPersistedRunBySubagent({
          parentThreadId: "parent-1",
          subagentId: subagentIdForRun(""),
        }),
      );
      assert.isFalse(
        yield* stopPersistedRunBySubagent({
          parentThreadId: "parent-1",
          subagentId: subagentIdForRun("missing"),
        }),
      );
    }),
  ),
);

/** 上一个进程留下的一代：运行行停在 running，子线程已被重启恢复续跑。 */
const insertOrphanedGeneration = (h: Harness, runId: string, children: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* h.insertRun({
      ...previousProcessRun({ runId, parentThreadId: "parent-1", status: "running" }),
      childThreads: children,
    });
    yield* h.insertJournal(runId, {
      seq: 1,
      group: 1,
      kind: "agent",
      signature: "sig-1",
      status: "started",
      prompt: "one",
    });
    for (const child of children) {
      h.state.childRuns.set(child, [
        { id: `${child}:own`, userMessageId: `workflow:${child}`, ordinal: 1 },
        { id: `${child}:person`, userMessageId: "message:person", ordinal: 2 },
      ]);
    }
  });

it("∀ (children, entry point): a generation left by a previous process ends before the run stops or resumes", async () => {
  const shape = fc.record({
    children: fc.uniqueArray(fc.constantFrom("old-1", "old-2", "old-3"), { minLength: 1 }),
    via: fc.constantFrom("stop", "thread-stop", "resume"),
  });
  await fc.assert(
    fc.asyncProperty(shape, async ({ children, via }) => {
      // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- 每个样本都要新建一套带 sqlite 的 layer，无法复用单一测试 layer。
      await Effect.runPromise(
        withHarness({ holdInterrupts: true }, (h) =>
          Effect.gen(function* () {
            yield* insertOrphanedGeneration(h, "run-old", children);
            const action = yield* Effect.gen(function* () {
              if (via === "stop") yield* h.service.stop({ runId: "run-old" });
              else if (via === "thread-stop") {
                yield* stopPersistedRunBySubagent({
                  parentThreadId: "parent-1",
                  subagentId: subagentIdForRun("run-old"),
                });
              } else yield* h.service.resume({ runId: "run-old", script: script(["one"]) });
            }).pipe(Effect.forkChild);
            yield* Effect.raceFirst(Queue.take(h.state.interruptQueue), Fiber.join(action));
            assert.strictEqual(h.state.starts.length, 0, "no new agent while an old one lives");
            assert.isUndefined(action.pollUnsafe(), `${via} must wait for the old agents`);
            yield* Deferred.succeed(h.state.interruptGate, undefined);
            yield* Fiber.join(action);
            assert.deepStrictEqual(
              h.state.interruptTargets.map((target) => target.turnId).toSorted(),
              children.map((child) => `${child}:own`).toSorted(),
              "only the workflow's own turns are interrupted",
            );
            assert.strictEqual((yield* h.service.get({ runId: "run-old" })).run.status, "stopped");
            if (via === "resume")
              assert.strictEqual((yield* Queue.take(h.state.startQueue)).prompt, "one");
          }),
        ),
      );
    }),
    {
      numRuns: 12,
      examples: [
        [{ children: ["old-1", "old-2"], via: "stop" }],
        [{ children: ["old-1"], via: "thread-stop" }],
        [{ children: ["old-1"], via: "resume" }],
      ],
    },
  );
});

it.live("refuses to resume until a previous process's agent is confirmed stopped", () =>
  withHarness({ holdAfterInterrupt: true }, (h) =>
    Effect.gen(function* () {
      yield* insertOrphanedGeneration(h, "run-old", ["old-1"]);
      const refused = yield* Effect.flip(
        h.service.resume({ runId: "run-old", script: script(["one"]) }),
      );
      assert.strictEqual(refused.reason, "already-running");
      assert.strictEqual(h.state.starts.length, 0);

      const interrupts = h.state.interrupts.length;
      yield* Deferred.succeed(h.state.afterInterrupt, undefined);
      yield* h.service.stop({ runId: "run-old" });
      assert.strictEqual(h.state.interrupts.length, interrupts + 1, "stop tries the agent again");
      assert.deepStrictEqual(yield* h.childThreadsOf("run-old"), []);
      const resumed = yield* h.service.resume({ runId: "run-old", script: script(["one"]) });
      yield* awaitTerminal(h, resumed.runId);
      assert.strictEqual(h.state.starts.length, 1);
    }),
  ),
);

it.live("a resume that fails validation leaves the old agents working", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      yield* insertOrphanedGeneration(h, "run-old", ["old-1"]);
      const refused = yield* Effect.flip(
        h.service.resume({ runId: "run-old", script: "not a workflow" }),
      );
      assert.strictEqual(refused.reason, "preflight");
      assert.deepStrictEqual(h.state.interrupts, []);
      assert.strictEqual((yield* h.service.get({ runId: "run-old" })).run.status, "running");
    }),
  ),
);

it("∀ automatic follow-ups: stopping an orphaned run ends the last turn no person sent", async () => {
  const links = fc.array(fc.constantFrom("restart", "limit", "person"), { maxLength: 5 });
  await fc.assert(
    fc.asyncProperty(links, async (kinds) => {
      // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- 每个样本都要新建一套带 sqlite 的 layer，无法复用单一测试 layer。
      await Effect.runPromise(
        withHarness({}, (h) =>
          Effect.gen(function* () {
            yield* insertOrphanedGeneration(h, "run-old", ["old-1"]);
            let expected = "turn-0";
            const runs = [
              { id: expected, userMessageId: "workflow:old-1", ordinal: 1 },
              ...kinds.map((kind, index) => {
                const id = `turn-${index + 1}`;
                const previous = expected;
                if (kind !== "person") expected = id;
                return {
                  id,
                  userMessageId: `${kind}:${id}`,
                  ordinal: index + 2,
                  ...(kind === "restart" ? { restartContinuationOfRunId: previous } : {}),
                  ...(kind === "limit" ? { usageLimitContinuationOfRunId: previous } : {}),
                };
              }),
            ];
            h.state.childRuns.set("old-1", runs.toReversed());
            yield* h.service.stop({ runId: "run-old" });
            assert.deepStrictEqual(
              h.state.interruptTargets.map((target) => target.turnId),
              [expected],
            );
          }),
        ),
      );
    }),
    { numRuns: 12, examples: [[["limit"]], [["limit", "person"]], [["restart", "limit"]]] },
  );
});

it.live("stopping an orphaned run keeps a usage-limited agent from waking at the reset", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      yield* insertOrphanedGeneration(h, "run-old", ["old-1"]);
      const own = { id: "own", userMessageId: "workflow:old-1", ordinal: 1 };
      const limited = {
        status: "failed",
        lastErrorClass: "usage_limit",
        latestRunId: "own",
        latestRunCompletedAt: DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"),
        usageLimitResetAt: "2030-01-01T05:00:00.000Z",
        archivedAt: null,
        pendingRuntimeRequest: null,
      };
      h.state.childRuns.set("old-1", [own]);
      h.state.childShells.set("old-1", limited);
      // The worker resumes the thread just before the recovery is turned off.
      h.state.beforeDispatch = () => {
        h.state.childRuns.set("old-1", [
          own,
          {
            id: "resumed",
            userMessageId: "limit-resume:own",
            ordinal: 2,
            usageLimitContinuationOfRunId: "own",
          },
        ]);
        h.state.childShells.set("old-1", { status: "running", latestRunId: "resumed" });
      };
      yield* h.service.stop({ runId: "run-old" });
      const updates = h.state.commands.flatMap((command) =>
        command.type === "thread.metadata.update" ? [command.limitRecovery] : [],
      );
      assert.deepStrictEqual(updates, [
        { runId: "own", resetAt: limited.usageLimitResetAt, autoResume: false },
      ] as never);
      assert.deepStrictEqual(
        h.state.interruptTargets.map((target) => target.turnId),
        ["own", "resumed"],
      );
    }),
  ),
);

it.live("a live run retries a usage-limited agent itself, so the server must not resume it", () =>
  withHarness({ failureClass: "provider_error" }, (h) =>
    Effect.gen(function* () {
      h.state.childRuns.set("child-1", [
        { id: "turn-1", userMessageId: "workflow:child-1", ordinal: 1 },
      ]);
      h.state.childShells.set("child-1", {
        status: "failed",
        lastErrorClass: "usage_limit",
        latestRunId: "turn-1",
        latestRunCompletedAt: DateTime.makeUnsafe("2100-01-01T00:00:00.000Z"),
        usageLimitResetAt: "2100-01-01T05:00:00.000Z",
        archivedAt: null,
        pendingRuntimeRequest: null,
      });
      const dispatched = Deferred.makeUnsafe<void>();
      h.state.beforeDispatch = () => Deferred.doneUnsafe(dispatched, Effect.void);
      const started = yield* startInline(h.service, script(["one"]));
      yield* Deferred.await(dispatched);
      yield* h.service.stop({ runId: started.runId });
      assert.deepStrictEqual(
        h.state.commands.map((command) =>
          command.type === "thread.metadata.update" ? command.limitRecovery?.autoResume : null,
        ),
        [false],
      );
    }),
  ),
);

it.live("starts at most one resumed generation of the same run", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      yield* insertOrphanedGeneration(h, "run-old", []);
      h.state.resultMode = "hold";
      const input = { runId: "run-old", script: script(["one"]) };
      const attempts = yield* Effect.all(
        [Effect.result(h.service.resume(input)), Effect.result(h.service.resume(input))],
        { concurrency: "unbounded" },
      );
      const started = attempts.flatMap((attempt) =>
        Result.isSuccess(attempt) ? [attempt.success.runId] : [],
      );
      const refused = attempts.flatMap((attempt) =>
        Result.isFailure(attempt) ? [attempt.failure.reason] : [],
      );
      assert.strictEqual(started.length, 1);
      assert.deepStrictEqual(refused, ["already-running"]);
      yield* h.service.stop({ runId: started[0] ?? "" });
    }),
  ),
);

it.live("refuses to approve a second resumed generation while the first one runs", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      yield* insertOrphanedGeneration(h, "run-old", []);
      h.state.resultMode = "hold";
      const input = { runId: "run-old", script: script(["one"]) };
      const first = yield* h.service.resume(input);
      const second = yield* h.service.resume(input);
      yield* h.service.approve({ runId: first.runId });
      const refused = yield* Effect.flip(h.service.approve({ runId: second.runId }));
      assert.strictEqual(refused.reason, "already-running");

      yield* h.service.stop({ runId: first.runId });
      h.state.resultMode = "immediate";
      yield* h.service.approve({ runId: second.runId });
      yield* awaitTerminal(h, second.runId);
    }),
  ),
);

const TERMINAL_RUN_STATUSES: ReadonlySet<DynamicWorkflowRunStatus> = new Set([
  "completed",
  "failed",
  "stopped",
  "denied",
]);

const CARD_STATUS_OF: Record<DynamicWorkflowRunStatus, OrchestrationV2Subagent["status"]> = {
  awaiting_approval: "waiting",
  running: "running",
  completed: "completed",
  failed: "failed",
  stopped: "interrupted",
  denied: "cancelled",
};

it("∀ previous-process runs: only the owning thread settles, and terminal rows keep their status", async () => {
  const rows = fc.record({
    status: fc.constantFrom<DynamicWorkflowRunStatus>(
      "awaiting_approval",
      "running",
      "completed",
      "failed",
      "stopped",
      "denied",
    ),
    own: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(rows, { minLength: 1, maxLength: 4 }), async (generated) => {
      // fast-check 拥有用例循环；每轮都要一套独立的 sqlite 与临时工作区。
      // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- 每个样本都要新建一套带 sqlite 的 layer，无法复用单一测试 layer。
      await Effect.runPromise(
        withHarness({ runtimeMode: "approval-required" }, (h) =>
          Effect.gen(function* () {
            for (const [index, row] of generated.entries()) {
              yield* h.insertRun(
                previousProcessRun({
                  runId: `run-${index}`,
                  parentThreadId: `thread-${index}`,
                  status: row.status,
                }),
              );
            }
            for (const [index, row] of generated.entries()) {
              const runId = `run-${index}`;
              assert.strictEqual(
                yield* stopPersistedRunBySubagent({
                  parentThreadId: row.own ? `thread-${index}` : "thread-other",
                  subagentId: subagentIdForRun(runId),
                }),
                row.own,
              );
              const expected = TERMINAL_RUN_STATUSES.has(row.status)
                ? row.status
                : row.own
                  ? "stopped"
                  : row.status;
              assert.strictEqual((yield* h.service.get({ runId })).run.status, expected);
              if (!row.own) continue;
              const card = yield* awaitProjection(
                h,
                (projection) => projection.workflow?.runHandles?.runId === runId,
              );
              assert.strictEqual(card.status, CARD_STATUS_OF[expected]);
            }
          }),
        ),
      );
    }),
    { numRuns: 8 },
  );
});

it("∀ retired runs: resume stops the previous running row and projects its interrupted card once", async () => {
  const shape = fc.record({
    prompts: fc.uniqueArray(fc.constantFrom("alpha", "beta", "gamma"), {
      minLength: 1,
      maxLength: 2,
    }),
  });
  await fc.assert(
    fc.asyncProperty(shape, async ({ prompts }) => {
      // fast-check 拥有用例循环；每轮都要一套独立的 sqlite 与临时工作区。
      // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- 每个样本都要新建一套带 sqlite 的 layer，无法复用单一测试 layer。
      await Effect.runPromise(
        withHarness({ runtimeMode: "approval-required" }, (h) =>
          Effect.gen(function* () {
            const oldRunId = "run-retired";
            yield* h.insertRun(
              previousProcessRun({
                runId: oldRunId,
                parentThreadId: "parent-1",
                status: "running",
              }),
            );
            for (const [index, prompt] of prompts.entries()) {
              yield* h.insertJournal(oldRunId, {
                seq: index + 1,
                group: index + 1,
                kind: "agent",
                signature: `sig-${index + 1}`,
                status: "completed",
                prompt,
                outcome: "ok",
                result: `done-${index + 1}`,
              });
            }
            const resumed = yield* h.service.resume({
              runId: oldRunId,
              script: script(prompts),
            });
            assert.notStrictEqual(resumed.runId, oldRunId);
            assert.strictEqual((yield* h.service.get({ runId: oldRunId })).run.status, "stopped");
            if (resumed.status === "awaiting_approval") {
              yield* h.service.approve({ runId: resumed.runId });
            }
            yield* awaitTerminal(h, resumed.runId);
            assert.strictEqual(
              (yield* h.service.get({ runId: resumed.runId })).run.status,
              "completed",
            );
            const oldCards = h.state.projections.filter(
              (projection) => projection.workflow?.runHandles?.runId === oldRunId,
            );
            assert.strictEqual(oldCards.length, 1);
            assert.strictEqual(oldCards[0]?.status, "interrupted");
            const newCards = h.state.projections.filter(
              (projection) => projection.workflow?.runHandles?.runId === resumed.runId,
            );
            assert.isAtLeast(newCards.length, 1);
            assert.strictEqual(newCards.at(-1)?.status, "completed");
          }),
        ),
      );
    }),
    { numRuns: 6, seed: 0x51a7_0501 },
  );
});

it.live(
  "auto asks once, remembers the approved digest, and asks again when the script changes",
  () =>
    withHarness({ runtimeMode: "auto" }, (h) =>
      Effect.gen(function* () {
        const path = yield* h.writeScript("audit.js", script(["one"]));
        const first = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          scriptPath: path,
          name: "audit",
        });
        assert.strictEqual(first.status, "awaiting_approval");
        // Auto asks only once: the approval itself is remembered.
        yield* h.service.approve({ runId: first.runId });
        yield* awaitTerminal(h, first.runId);

        const second = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          scriptPath: path,
          name: "audit",
        });
        assert.strictEqual(second.status, "running");
        yield* awaitTerminal(h, second.runId);

        const changed = yield* h.writeScript("audit.js", script(["one changed"]));
        const third = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          scriptPath: changed,
          name: "audit",
        });
        assert.strictEqual(third.status, "awaiting_approval");
      }),
    ),
);

it.live("caps every agent at the initiating thread's runtime mode", () =>
  Effect.gen(function* () {
    for (const runtimeMode of RuntimeMode.literals) {
      yield* withHarness({ runtimeMode }, (h) =>
        Effect.gen(function* () {
          // 脚本显式请求最宽的模式；生产必须仍把它截到发起线程的上限。
          const source = [
            'export const meta = { name: "audit", description: "check things" };',
            'const a0 = await agent("one", { runtimeMode: "full-access" });',
            "return [a0];",
          ].join("\n");
          const started = yield* startInline(h.service, source);
          if (started.status === "awaiting_approval") {
            yield* h.service.approve({ runId: started.runId });
          }
          yield* awaitTerminal(h, started.runId);
          for (const mode of h.state.runtimeModes) {
            assert.strictEqual(mode, runtimeMode, `agent mode must not exceed ${runtimeMode}`);
          }
        }),
      );
    }
  }),
);

it.live("accepts a script inside the workspace and refuses a symlink that escapes it", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const inside = yield* h.writeScript("inside.js", script(["one"]));
      const started = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        scriptPath: inside,
      });
      assert.isTrue(started.scriptPath.startsWith(h.stateDir));
      assert.notStrictEqual(started.scriptPath, inside);
      assert.strictEqual(
        (yield* h.service.get({ runId: started.runId })).run.scriptPath,
        started.scriptPath,
      );
      yield* awaitTerminal(h, started.runId);

      const outside = yield* h.writeOutsideScript("outside.js", script(["two"]));
      const escaped = yield* h.linkInside(outside, "escape.js");
      const failed = yield* Effect.result(
        h.service.start({ parentThreadId: ThreadId.make("parent-1"), scriptPath: escaped }),
      );
      assert.strictEqual(failed._tag, "Failure");
      if (failed._tag === "Failure") {
        assert.strictEqual((failed.failure as DynamicWorkflowFailure).reason, "script-path");
      }
      const direct = yield* Effect.result(
        h.service.start({ parentThreadId: ThreadId.make("parent-1"), scriptPath: outside }),
      );
      assert.strictEqual(direct._tag, "Failure");
    }),
  ),
);

it.live("replays the finished prefix on resume and reruns from the first changed prompt", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const first = yield* startInline(h.service, script(["one", "two", "three", "four"]));
      yield* awaitTerminal(h, first.runId);
      assert.strictEqual(h.state.starts.length, 4);

      h.state.starts.length = 0;
      const resumed = yield* h.service.resume({
        runId: first.runId,
        script: script(["one", "two", "three changed", "four"]),
      });
      yield* awaitTerminal(h, resumed.runId);
      // 第 3 条提示词变化后缓存关闭：第 3 条与它之后的第 4 条都要重跑。
      assert.strictEqual(h.state.starts.length, 2, "the changed third and everything after reruns");
      assert.deepStrictEqual(
        h.state.starts.map((start) => start.prompt),
        ["three changed", "four"],
      );
      const detail = yield* h.service.get({ runId: resumed.runId });
      assert.strictEqual(detail.run.resumeOfRunId, first.runId);
    }),
  ),
);

it.live("approves a resumed run by replaying resumeOfRunId's archive, not process memory", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      const first = yield* startInline(h.service, script(["one", "two", "three"]));
      yield* h.service.approve({ runId: first.runId });
      yield* awaitTerminal(h, first.runId);
      assert.strictEqual(h.state.starts.length, 3);

      h.state.starts.length = 0;
      const resumed = yield* h.service.resume({
        runId: first.runId,
        script: script(["one", "two changed", "three"]),
      });
      assert.strictEqual(resumed.status, "awaiting_approval");
      assert.strictEqual(h.state.starts.length, 0, "resume asks before starting anything");

      // approve must rebuild the finished prefix from the archived journal; only the changed
      // call and the one after it may start.
      yield* h.service.approve({ runId: resumed.runId });
      yield* awaitTerminal(h, resumed.runId);
      assert.deepStrictEqual(
        h.state.starts.map((start) => start.prompt),
        ["two changed", "three"],
      );
    }),
  ),
);

it.live("refuses to resume a live run and reports a missing archive", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const live = yield* startInline(h.service, script(["one"]));
      yield* Queue.take(h.state.startQueue);
      const refused = yield* Effect.result(h.service.resume({ runId: live.runId }));
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.strictEqual((refused.failure as DynamicWorkflowFailure).reason, "already-running");
      }
      yield* h.service.stop({ runId: live.runId });
      const missing = yield* Effect.result(h.service.resume({ runId: "nope" }));
      assert.strictEqual(missing._tag, "Failure");
      if (missing._tag === "Failure") {
        assert.strictEqual((missing.failure as DynamicWorkflowFailure).reason, "nothing-to-resume");
      }
    }),
  ),
);

it.live("sends an oversized result as a fetch pointer instead of inline", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(h.service, script(["y".repeat(20000)]));
      yield* awaitTerminal(h, started.runId);
      const text = h.state.sends.at(-1)?.text ?? "";
      assert.include(text, '"resultOmitted":true');
      assert.include(text, '"tool":"n9_dynamic_workflow"');
      assert.include(text, '"getRunId"');
      const detail = yield* h.service.get({ runId: started.runId });
      assert.include(detail.resultText ?? "", '"resultOmitted":true');
    }),
  ),
);

it.live("asks again when a structured result does not fit, up to the configured attempts", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.schemaFailures = 1;
      const source = script(["structured"], {
        schema:
          '{ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false }',
      });
      const started = yield* startInline(h.service, source);
      yield* awaitTerminal(h, started.runId);
      assert.strictEqual((yield* h.service.get({ runId: started.runId })).run.status, "completed");
      assert.strictEqual(h.state.starts.length, 2, "the first result was asked for again");
      assert.include(h.state.starts[1]?.prompt ?? "", "does not fit");
    }),
  ),
);

it.live("validates a structured result against the agent's schema", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const source = script(["structured"], {
        schema:
          '{ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false }',
      });
      const started = yield* startInline(h.service, source);
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.strictEqual(detail.run.agents[0]?.status, "completed");
    }),
  ),
);

it.live("takes a +N token budget from the thread's last human message and stops at the cap", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      // The stand-in agents report five tokens each; ten tokens allow exactly two of the three.
      h.state.userMessages.push({
        role: "user",
        text: "Audit the repo and keep it within +10 tokens.",
        createdBy: "user",
      });
      const started = yield* startInline(h.service, script(["one", "two", "three"]));
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "failed");
      assert.match(detail.run.error ?? "", /budget exhausted: spent 10 of 10/);
      assert.strictEqual(detail.run.approval?.budgetTotal, 10);
      assert.strictEqual(h.state.starts.length, 2);
    }),
  ),
);

it.live("scans back through the latest unsettled user-message group for a budget", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.runs.push({ id: "run:active", status: "running" });
      h.state.runs.push({ id: "run:queued", status: "queued" });
      h.state.userMessages.push({
        role: "user",
        text: "Audit the repo and keep it within +10 tokens.",
        createdBy: "user",
        runId: "run:active",
      });
      h.state.userMessages.push({
        role: "user",
        text: "Also check the routes.",
        createdBy: "user",
        runId: "run:queued",
      });
      const started = yield* startInline(h.service, script(["one"]));
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.approval?.budgetTotal, 10);
    }),
  ),
);

it.live("stops at a settled run boundary instead of inheriting an old budget", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.runs.push({ id: "run:settled", status: "completed" });
      h.state.runs.push({ id: "run:active", status: "running" });
      h.state.userMessages.push({
        role: "user",
        text: "Keep it within +500k tokens.",
        createdBy: "user",
        runId: "run:settled",
      });
      h.state.userMessages.push({
        role: "user",
        text: "Now audit the routes.",
        createdBy: "user",
        runId: "run:active",
      });
      const started = yield* startInline(h.service, script(["one"]));
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.isUndefined(detail.run.approval?.budgetTotal);
    }),
  ),
);

it.live(
  "keeps the start message's +N budget across a resume whose new message has no instruction",
  () =>
    withHarness({}, (h) =>
      Effect.gen(function* () {
        h.state.userMessages.push({
          role: "user",
          text: "Audit the repo and keep it within +10 tokens.",
          createdBy: "user",
        });
        const started = yield* startInline(h.service, script(["one", "two", "three"]));
        yield* awaitTerminal(h, started.runId);
        assert.strictEqual(
          (yield* h.service.get({ runId: started.runId })).run.status,
          "failed",
          "the first run stops at the cap",
        );
        // 续跑指令本身通常不带 +N；预算必须来自持久化的启动消息，而不是最新一条消息。
        h.state.userMessages.length = 0;
        h.state.userMessages.push({
          role: "user",
          text: "Continue the run from where it stopped.",
          createdBy: "user",
        });
        const resumed = yield* h.service.resume({ runId: started.runId });
        yield* awaitTerminal(h, resumed.runId);
        const detail = yield* h.service.get({ runId: resumed.runId });
        assert.strictEqual(detail.run.status, "failed");
        assert.match(detail.run.error ?? "", /budget exhausted: spent 10 of 10/);
        assert.strictEqual(detail.run.approval?.budgetTotal, 10);
        assert.strictEqual(h.state.starts.length, 2, "the replayed prefix starts no agents");
      }),
    ),
);

it.live("shows the resolved saved-command path on the approval card", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      const projectPath = yield* writeSavedCommand(
        projectCommandDirectory(h),
        "dup",
        `export const meta = { name: "dup", description: "project copy" }\nreturn "project"\n`,
      );
      yield* writeSavedCommand(
        h.personalRoot,
        "dup",
        `export const meta = { name: "dup", description: "personal copy" }\nreturn "personal"\n`,
      );
      const started = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        name: "dup",
      });
      assert.strictEqual(started.status, "awaiting_approval");
      assert.strictEqual(started.approval?.sourcePath, projectPath);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.approval?.sourcePath, projectPath);
    }),
  ),
);

it.live("传参 | runs a saved command by name and passes structured args to the script", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const path = yield* writeSavedCommand(
        projectCommandDirectory(h),
        "triage-issues",
        `export const meta = { name: "meta-name", description: "triage saved command" }\nreturn args\n`,
      );
      const started = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        name: "triage-issues",
        args: { issues: [1024, 1025] },
      });
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.strictEqual(detail.run.name, "triage-issues");
      assert.deepStrictEqual(detail.run.result, { issues: [1024, 1025] });
      assert.strictEqual(h.state.starts.length, 0, "the script only returned its args");
      assert.notStrictEqual(detail.run.scriptPath, path, "the run audits a managed copy");
    }),
  ),
);

it.live(
  "remembers the licence per (project, command name, digest) and asks again after one byte",
  () =>
    withHarness({ runtimeMode: "auto" }, (h) =>
      Effect.gen(function* () {
        const path = yield* writeSavedCommand(
          projectCommandDirectory(h),
          "triage-issues",
          `export const meta = { name: "meta-name", description: "triage saved command" }\nreturn 1\n`,
        );
        const first = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          name: "triage-issues",
        });
        assert.strictEqual(first.status, "awaiting_approval");
        assert.strictEqual(first.approval?.name, "triage-issues");
        yield* h.service.approve({ runId: first.runId });
        yield* awaitTerminal(h, first.runId);

        const second = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          name: "triage-issues",
        });
        assert.strictEqual(second.status, "running");
        yield* awaitTerminal(h, second.runId);

        // One byte changes the digest: the remembered licence no longer applies.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            path,
            `export const meta = { name: "meta-name", description: "triage saved command" }\nreturn 2\n`,
            "utf8",
          ),
        );
        const third = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          name: "triage-issues",
        });
        assert.strictEqual(third.status, "awaiting_approval");
      }),
    ),
);

it.live("保存为命令 | saves a run as a project or personal command and lists both", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(h.service, script(["one"]));
      yield* awaitTerminal(h, started.runId);

      const projectSaved = yield* h.service.save({
        runId: started.runId,
        scope: "project",
      });
      assert.strictEqual(projectSaved.name, "audit");
      assert.strictEqual(projectSaved.path, NodePath.join(projectCommandDirectory(h), "audit.js"));
      const personalSaved = yield* h.service.save({
        runId: started.runId,
        scope: "personal",
        name: "audit-personal",
      });
      assert.strictEqual(personalSaved.path, NodePath.join(h.personalRoot, "audit-personal.js"));
      assert.strictEqual(personalSaved.scope, "personal");

      const listed = yield* h.service.savedList({ projectId: ProjectId.make("project-1") });
      const byScopeAndName = new Map(
        listed.workflows.map((entry) => [`${entry.scope}:${entry.name}`, entry] as const),
      );
      assert.isDefined(byScopeAndName.get("project:audit"));
      assert.isDefined(byScopeAndName.get("personal:audit-personal"));
      assert.strictEqual(byScopeAndName.get("project:audit")?.description, "check things");

      const invalid = yield* Effect.result(
        h.service.save({ runId: started.runId, scope: "project", name: "../evil" }),
      );
      assert.strictEqual(invalid._tag, "Failure");
      if (invalid._tag === "Failure") {
        assert.strictEqual((invalid.failure as DynamicWorkflowFailure).reason, "invalid-input");
      }
    }),
  ),
);

it.live("保存为命令 | sanitizes a meta.name with spaces for the default save name", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const source = [
        `export const meta = { name: "my plan", description: "spaced name", phases: [] };`,
        `return "own";`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* awaitTerminal(h, started.runId);
      const saved = yield* h.service.save({ runId: started.runId, scope: "project" });
      assert.strictEqual(saved.name, "my-plan");
      assert.strictEqual(saved.path, NodePath.join(projectCommandDirectory(h), "my-plan.js"));
    }),
  ),
);

it.live("保存为命令 | refuses the built-in name for both the default and an explicit name", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const source = [
        `export const meta = { name: "deep-research", description: "user copy", phases: [] };`,
        `return "own";`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* awaitTerminal(h, started.runId);
      for (const name of [undefined, "deep-research"] as const) {
        const saved = yield* Effect.result(
          h.service.save({
            runId: started.runId,
            scope: "personal",
            ...(name === undefined ? {} : { name }),
          }),
        );
        assert.strictEqual(saved._tag, "Failure");
        if (saved._tag === "Failure") {
          const failure = saved.failure as DynamicWorkflowFailure;
          assert.strictEqual(failure.reason, "invalid-input");
          assert.include(failure.message, "reserved");
        }
      }
    }),
  ),
);

it.live("内置命令 | hides a user file named deep-research when the built-in is unavailable", () =>
  withHarness({ providerDriver: "pi" }, (h) =>
    Effect.gen(function* () {
      yield* writeSavedCommand(
        h.personalRoot,
        "deep-research",
        `export const meta = { name: "deep-research", description: "user copy" }\nreturn "user"\n`,
      );
      const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
      // The built-in capability gate hides the command; the menu must not offer the user file
      // either, because start resolves the name to the built-in and would refuse it.
      assert.isFalse(listed.workflows.some((entry) => entry.name === "deep-research"));
      const started = yield* Effect.result(
        h.service.start({ parentThreadId: ThreadId.make("parent-1"), name: "deep-research" }),
      );
      assert.strictEqual(started._tag, "Failure");
    }),
  ),
);

it.live("保存为命令 | loads a project command ahead of a personal command with the same name", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      yield* writeSavedCommand(
        projectCommandDirectory(h),
        "dup",
        `export const meta = { name: "dup", description: "project copy" }\nreturn "project"\n`,
      );
      yield* writeSavedCommand(
        h.personalRoot,
        "dup",
        `export const meta = { name: "dup", description: "personal copy" }\nreturn "personal"\n`,
      );

      const first = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        name: "dup",
      });
      yield* awaitTerminal(h, first.runId);
      assert.strictEqual((yield* h.service.get({ runId: first.runId })).run.result, "project");

      yield* Effect.promise(() => NodeFSP.rm(NodePath.join(projectCommandDirectory(h), "dup.js")));
      const second = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        name: "dup",
      });
      yield* awaitTerminal(h, second.runId);
      assert.strictEqual((yield* h.service.get({ runId: second.runId })).run.result, "personal");
    }),
  ),
);

it.live("hides saved commands and refuses new saves once Labs is off", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(h.service, script(["one"]));
      yield* awaitTerminal(h, started.runId);
      yield* Ref.set(h.enabled, false);
      const listed = yield* h.service.savedList({});
      assert.deepStrictEqual(listed.workflows, []);
      const save = yield* Effect.result(h.service.save({ runId: started.runId, scope: "project" }));
      assert.strictEqual(save._tag, "Failure");
      if (save._tag === "Failure") {
        assert.strictEqual((save.failure as DynamicWorkflowFailure).reason, "disabled");
      }
      const start = yield* Effect.result(
        h.service.start({ parentThreadId: ThreadId.make("parent-1"), name: "audit" }),
      );
      assert.strictEqual(start._tag, "Failure");
      if (start._tag === "Failure") {
        assert.strictEqual((start.failure as DynamicWorkflowFailure).reason, "disabled");
      }
    }),
  ),
);

it.live("内置命令 | offers deep-research only on providers with a web-search tool", () =>
  withHarness({ providerDriver: "codex" }, (h) =>
    Effect.gen(function* () {
      const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
      const builtin = listed.workflows.find((entry) => entry.name === "deep-research");
      assert.isDefined(builtin);
      assert.strictEqual(builtin?.scope, "personal");
      assert.include(builtin?.description ?? "", "verify");

      // 没有线程就没有驱动可判定，内置命令不出现。
      const anonymous = yield* h.service.savedList({});
      assert.isFalse(anonymous.workflows.some((entry) => entry.name === "deep-research"));
    }),
  ),
);

it.live("内置命令 | hides deep-research and refuses to start it without a web-search tool", () =>
  withHarness({ providerDriver: "pi" }, (h) =>
    Effect.gen(function* () {
      const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
      assert.isFalse(listed.workflows.some((entry) => entry.name === "deep-research"));

      const started = yield* Effect.result(
        h.service.start({ parentThreadId: ThreadId.make("parent-1"), name: "deep-research" }),
      );
      assert.strictEqual(started._tag, "Failure");
      if (started._tag === "Failure") {
        const failure = started.failure as DynamicWorkflowFailure;
        assert.strictEqual(failure.reason, "disabled");
        assert.include(failure.message, "web-search");
      }
      assert.strictEqual(h.state.starts.length, 0);
    }),
  ),
);

it.live("内置命令 | hides deep-research when Labs is off", () =>
  withHarness({ providerDriver: "codex" }, (h) =>
    Effect.gen(function* () {
      yield* Ref.set(h.enabled, false);
      const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
      assert.deepStrictEqual(listed.workflows, []);
    }),
  ),
);

it.live("内置命令 | offers deep-research on Claude threads after D14 was removed", () =>
  withHarness({ providerDriver: "claudeAgent", runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
      assert.isTrue(listed.workflows.some((entry) => entry.name === "deep-research"));

      const started = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        name: "deep-research",
        args: { question: "What is the capital of Australia?" },
      });
      assert.strictEqual(started.status, "awaiting_approval");
      yield* h.service.deny({ runId: started.runId });
    }),
  ),
);

it.live("内置命令 | hides deep-research when Codex config.toml disables web_search", () =>
  withHarness({ providerDriver: "codex", codexConfigToml: 'web_search = "disabled"\n' }, (h) =>
    Effect.gen(function* () {
      const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
      assert.isFalse(listed.workflows.some((entry) => entry.name === "deep-research"));

      const started = yield* Effect.result(
        h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          name: "deep-research",
        }),
      );
      assert.strictEqual(started._tag, "Failure");
      if (started._tag === "Failure") {
        assert.strictEqual((started.failure as DynamicWorkflowFailure).reason, "disabled");
      }
      assert.strictEqual(h.state.starts.length, 0);
    }),
  ),
);

it.live("内置命令 | hides deep-research when Codex launchArgs disables web_search", () =>
  withHarness({ providerDriver: "codex", codexLaunchArgs: '-c web_search="disabled"' }, (h) =>
    Effect.gen(function* () {
      const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
      assert.isFalse(listed.workflows.some((entry) => entry.name === "deep-research"));
    }),
  ),
);

it.live("内置命令 | keeps deep-research when web_search is disabled inside a table", () =>
  withHarness(
    { providerDriver: "codex", codexConfigToml: '[features]\nweb_search = "disabled"\n' },
    (h) =>
      Effect.gen(function* () {
        const listed = yield* h.service.savedList({ threadId: ThreadId.make("parent-1") });
        assert.isTrue(listed.workflows.some((entry) => entry.name === "deep-research"));
      }),
  ),
);

it.live("内置命令 | refuses a pending deep-research approval once Codex disables web_search", () =>
  withHarness(
    {
      providerDriver: "codex",
      runtimeMode: "approval-required",
      codexConfigToml: 'web_search = "live"\n',
    },
    (h) =>
      Effect.gen(function* () {
        const started = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          name: "deep-research",
          args: { question: "What is the capital of Australia?" },
        });
        assert.strictEqual(started.status, "awaiting_approval");

        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(h.codexHome, "config.toml"),
            'web_search = "disabled"\n',
            "utf8",
          ),
        );
        const approved = yield* Effect.result(h.service.approve({ runId: started.runId }));
        assert.strictEqual(approved._tag, "Failure");
        if (approved._tag === "Failure") {
          assert.strictEqual((approved.failure as DynamicWorkflowFailure).reason, "disabled");
        }
        assert.strictEqual(h.state.starts.length, 0);
      }),
  ),
);

it.live(
  "内置命令 | runs deep-research by name through the approval card with structured args",
  () =>
    withHarness({ providerDriver: "codex", runtimeMode: "approval-required" }, (h) =>
      Effect.gen(function* () {
        const started = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          name: "deep-research",
          args: { question: "What is the capital of Australia?" },
        });
        assert.strictEqual(started.status, "awaiting_approval");
        assert.strictEqual(started.approval?.name, "deep-research");
        assert.deepStrictEqual(
          started.approval?.phases.map((phase) => phase.title),
          ["Plan", "Research", "Verify", "Report"],
        );
        // 审批前不启动任何脚本代理。
        assert.strictEqual(h.state.starts.length, 0);

        yield* h.service.approve({ runId: started.runId });
        yield* awaitTerminal(h, started.runId);
        const detail = yield* h.service.get({ runId: started.runId });
        assert.strictEqual(detail.run.status, "completed");
        // 替身代理对带 schema 的调用回不合规的 {ok:true}，脚本把失败算作未核实，但仍报告问题本身。
        assert.include(detail.resultText ?? "", "What is the capital of Australia?");
        assert.strictEqual(h.state.runtimeModes.at(0), "approval-required");
      }),
    ),
);

it.live("3.7 opts.effort | applies a declared level and notes an undeclared one", () =>
  withHarness(
    {
      providers: [
        {
          instanceId: ProviderInstanceId.make("claude-default"),
          models: [
            {
              slug: "effort-model",
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Reasoning",
                    type: "select",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
            },
            { slug: "plain-model", capabilities: { optionDescriptors: [] } },
          ],
        },
      ],
    },
    (h) =>
      Effect.gen(function* () {
        const source = [
          'export const meta = { name: "audit", description: "check things" };',
          'const a = await agent("one", { model: "effort-model", effort: "high" });',
          'const b = await agent("two", { model: "plain-model", effort: "high" });',
          "return [a, b];",
        ].join("\n");
        const started = yield* startInline(h.service, source);
        yield* awaitTerminal(h, started.runId);
        assert.deepStrictEqual(h.state.starts[0]?.model?.options, [
          { id: "effort", value: "high" },
        ]);
        assert.strictEqual(h.state.starts[1]?.model?.options, undefined);
        assert.isTrue(
          h.state.projections.some((projection) =>
            (projection.workflow?.narration ?? []).some((line) =>
              line.includes("Effort high is not offered by model plain-model"),
            ),
          ),
        );
      }),
  ),
);

it.live("3.7 opts.agentType | prefixes a project definition and fails an unknown name", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const agentsDir = NodePath.join(h.workspaceRoot, ".claude", "agents");
      yield* Effect.promise(() => NodeFSP.mkdir(agentsDir, { recursive: true }));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(agentsDir, "reviewer.md"),
          "---\nname: reviewer\nmodel: reviewer-model\n---\nBe terse.\n",
          "utf8",
        ),
      );
      const source = [
        'export const meta = { name: "audit", description: "check things" };',
        'const a = await agent("work", { agentType: "reviewer" });',
        "return a;",
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* awaitTerminal(h, started.runId);
      assert.strictEqual(h.state.starts[0]?.prompt, "Be terse.\n\nwork");
      assert.strictEqual(h.state.starts[0]?.model?.model, "reviewer-model");

      const ghost = yield* startInline(
        h.service,
        [
          'export const meta = { name: "ghost", description: "check things" };',
          'return await agent("work", { agentType: "ghost" });',
        ].join("\n"),
      );
      yield* awaitTerminal(h, ghost.runId);
      const detail = yield* h.service.get({ runId: ghost.runId });
      assert.strictEqual(detail.run.status, "failed");
      assert.match(detail.run.error ?? "", /Unknown agent type "ghost"/);
      assert.strictEqual(h.state.starts.length, 1, "an unresolved type starts no thread");
    }),
  ),
);

it.live("3.7 agent() | a terminal provider API failure reaches the script as null", () =>
  withHarness({ failureClass: "provider_error" }, (h) =>
    Effect.gen(function* () {
      const source = [
        'export const meta = { name: "audit", description: "check things" };',
        'const a = await agent("one");',
        'return a === null ? "continued" : "unexpected";',
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.strictEqual(detail.run.result, "continued");
    }),
  ),
);

it.live("3.7 opts.isolation | a worktree agent launches with the worktree strategy", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const source = [
        'export const meta = { name: "audit", description: "check things" };',
        'return await agent("one", { isolation: "worktree" });',
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* awaitTerminal(h, started.runId);
      assert.deepStrictEqual(h.state.starts[0]?.launch?.workspace, {
        type: "worktree",
        baseRef: "main",
      });
    }),
  ),
);

it.live("3.7 Ultracode | Auto skips the first confirmation while Supervised still asks", () =>
  Effect.gen(function* () {
    yield* withHarness({ runtimeMode: "auto", ultracode: true }, (h) =>
      Effect.gen(function* () {
        const started = yield* startInline(h.service, script(["one"]));
        assert.strictEqual(started.status, "running");
        yield* awaitTerminal(h, started.runId);
      }),
    );
    yield* withHarness({ runtimeMode: "approval-required", ultracode: true }, (h) =>
      Effect.gen(function* () {
        const started = yield* startInline(h.service, script(["one"]));
        assert.strictEqual(started.status, "awaiting_approval");
        assert.strictEqual(h.state.starts.length, 0);
        yield* h.service.deny({ runId: started.runId });
      }),
    );
  }),
);

it.live("3.7 budget | notes that the instruction does not apply when no usage is reported", () =>
  withHarness({ usage: "unreported" }, (h) =>
    Effect.gen(function* () {
      h.state.userMessages.push({
        role: "user",
        text: "Stay within +500k tokens.",
        createdBy: "user",
      });
      const started = yield* startInline(h.service, script(["one"]));
      yield* awaitTerminal(h, started.runId);
      const narration = h.state.projections.at(-1)?.workflow?.narration ?? [];
      const notes = narration.filter((line) => line.includes("+500000 token budget"));
      assert.strictEqual(notes.length, 1);
      assert.match(notes[0] ?? "", /does not apply/);
    }),
  ),
);

it.live("3.7 budget | a turn with only a turn count is unreported, not a reported zero", () =>
  withHarness({ usage: "unavailable" }, (h) =>
    Effect.gen(function* () {
      h.state.userMessages.push({
        role: "user",
        text: "Stay within +500k tokens.",
        createdBy: "user",
      });
      // Claude/Codex write a turn with `{turns: 1}` and no counts when usage was not observed.
      const started = yield* startInline(h.service, script(["one", "two", "three"]));
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      // Missing is not zero: nothing is booked as reported usage…
      assert.isTrue(detail.journal.every((entry) => entry.usage === undefined));
      // …and after three unreported calls the cap is dropped with one explanatory note.
      const narration = h.state.projections.at(-1)?.workflow?.narration ?? [];
      const notes = narration.filter((line) => line.includes("+500000 token budget"));
      assert.strictEqual(notes.length, 1);
      assert.match(notes[0] ?? "", /does not apply/);
    }),
  ),
);

it.live("approves a run only once when two approve calls race", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const started = yield* startInline(h.service, script(["one"]));
      assert.strictEqual(started.status, "awaiting_approval");

      const results = yield* Effect.all(
        [
          Effect.result(h.service.approve({ runId: started.runId })),
          Effect.result(h.service.approve({ runId: started.runId })),
        ],
        { concurrency: "unbounded" },
      );
      const successes = results.filter((result) => result._tag === "Success");
      assert.strictEqual(successes.length, 1, "exactly one approve starts the run");
      const refusal = results.find((result) => result._tag === "Failure");
      assert.isDefined(refusal);
      if (refusal?._tag === "Failure") {
        const reason = (refusal.failure as DynamicWorkflowFailure).reason;
        assert.isTrue(
          reason === "already-running" || reason === "approval-not-pending",
          `unexpected refusal reason: ${reason}`,
        );
      }

      yield* Queue.take(h.state.startQueue);
      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
      assert.strictEqual(h.state.starts.length, 1, "no second runtime started the same agent");
    }),
  ),
);

it.live("stop waits for the child turn to end before reporting stopped", () =>
  withHarness({ holdInterrupts: true }, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const started = yield* startInline(h.service, script(["one"]));
      yield* Queue.take(h.state.startQueue);

      const stopping = yield* h.service.stop({ runId: started.runId }).pipe(Effect.forkChild);
      // The interrupt has been requested but the child turn is still winding down; Stop cannot
      // resolve until that port promise settles, which the held gate prevents.
      yield* Queue.take(h.state.interruptQueue);
      assert.isUndefined(stopping.pollUnsafe(), "Stop must wait for the child turn");

      yield* Deferred.succeed(h.state.interruptGate, undefined);
      const stopped = yield* Fiber.join(stopping);
      assert.strictEqual(stopped.status, "stopped");

      // The old generation ended before Stop returned, so a resume starts cleanly.
      h.state.resultMode = "immediate";
      const resumed = yield* h.service.resume({
        runId: started.runId,
        script: script(["one"]),
      });
      assert.strictEqual(resumed.status, "running");
      yield* awaitTerminal(h, resumed.runId);
    }),
  ),
);

it.live("keeps a timed-out drain occupied so resume refuses the old generation", () =>
  withHarness({ holdAfterInterrupt: true }, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");
      // A person's restart runs outside the runtime scheduler; stopping the run does not await
      // its port, so the bounded drain is what keeps the old generation from overlapping.
      yield* h.service.restartAgent({ runId: started.runId, agentIndex: 0 });
      yield* Queue.take(h.state.startQueue);

      const stopped = yield* h.service.stop({ runId: started.runId });
      assert.strictEqual(stopped.status, "stopped");
      assert.includeMembers(
        [...(yield* h.childThreadsOf(started.runId))],
        ["child-2", "child-3"],
        "the archived run still names the agents that did not confirm",
      );

      const refused = yield* Effect.result(
        h.service.resume({ runId: started.runId, script: script(["one"]) }),
      );
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.strictEqual((refused.failure as DynamicWorkflowFailure).reason, "already-running");
      }

      // Let the old turn exit so the test leaves no background fiber behind.
      yield* Deferred.succeed(h.state.afterInterrupt, undefined);
      yield* awaitProjection(
        h,
        (projection) =>
          projection.workflow?.runHandles?.runId === started.runId &&
          projection.workflow.agents[0]?.attempt === 2 &&
          projection.workflow.agents[0]?.state === "stopped",
      );
    }),
  ),
);

it.live("refuses a nested deep-research workflow on a provider without web search", () =>
  withHarness({ providerDriver: "pi" }, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(
        h.service,
        [
          `export const meta = { name: "root", description: "root", phases: [] };`,
          `try { await workflow("deep-research", { question: "q" }); }`,
          `catch (error) { return { failed: String(error && error.message ? error.message : error) }; }`,
          `return { failed: null };`,
        ].join("\n"),
      );
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.match(JSON.stringify(detail.run.result), /web-search/);
      assert.strictEqual(h.state.starts.length, 0, "the built-in never starts an agent");
    }),
  ),
);

it.live("refuses a nested deep-research workflow when Codex disables web_search", () =>
  withHarness({ providerDriver: "codex", codexConfigToml: 'web_search = "disabled"\n' }, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(
        h.service,
        [
          `export const meta = { name: "root", description: "root", phases: [] };`,
          `try { await workflow("deep-research", { question: "q" }); }`,
          `catch (error) { return { failed: String(error && error.message ? error.message : error) }; }`,
          `return { failed: null };`,
        ].join("\n"),
      );
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.match(JSON.stringify(detail.run.result), /web-search/);
      assert.strictEqual(h.state.starts.length, 0);
    }),
  ),
);

it.live("shares the 1,000-call cap between a restart and the script's main agent calls", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `let ok = 0; let error = null;`,
        `try { for (let i = 0; i < 1200; i += 1) { await agent("loop" + i); ok += 1; } }`,
        `catch (failure) { error = String(failure && failure.message ? failure.message : failure); }`,
        `return { ok, error };`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");

      h.state.resultMode = "immediate";
      yield* h.service.restartAgent({ runId: started.runId, agentIndex: 0 });
      yield* Queue.take(h.state.startQueue);
      yield* awaitRunAgentStatus(h, started.runId, 0, "completed");

      yield* Deferred.succeed(h.state.held, undefined);
      // 完成回投在运行行落库之后发出；等它能避免投影先于 DB 写终态的竞态。
      const envelope = yield* Queue.take(h.state.sendQueue);
      assert.include(envelope.text, '"status":"completed"');
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed", detail.run.error ?? "");
      const result = detail.run.result as { ok: number; error: string | null };
      // 2 initial calls + 1 restart + 997 main calls = 1000 actual agent turns.
      assert.strictEqual(result.ok, 997);
      assert.match(result.error ?? "", /call limit exceeded/);
    }),
  ),
);

it("∀ (preMain, restarts, postMain): the shared budget admits at most its capacity", () => {
  fc.assert(
    fc.property(
      fc.nat({ max: 2500 }),
      fc.nat({ max: 20 }),
      fc.nat({ max: 2500 }),
      fc.integer({ min: 1, max: 50 }),
      (preMain, restarts, postMain, capacity) => {
        const budget = makeAgentCallBudget(capacity);
        let started = 0;
        for (let index = 0; index < preMain; index += 1) {
          if (budget.take()) started += 1;
        }
        let acceptedRestarts = 0;
        for (let index = 0; index < restarts; index += 1) {
          if (budget.take()) {
            acceptedRestarts += 1;
            started += 1;
          }
        }
        for (let index = 0; index < postMain; index += 1) {
          if (budget.take()) started += 1;
        }
        assert.isAtMost(started, capacity);
        assert.strictEqual(started, Math.min(preMain + restarts + postMain, capacity));
        assert.isAtMost(acceptedRestarts, restarts);
      },
    ),
    { numRuns: 200 },
  );
});

it.live("refuses an agent definition that symlinks outside the project", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const agentsDir = NodePath.join(h.workspaceRoot, ".claude", "agents");
      yield* Effect.promise(() => NodeFSP.mkdir(agentsDir, { recursive: true }));
      const secret = yield* h.writeOutsideScript("secret.md", "SECRET-KEY-MATERIAL\n");
      yield* Effect.promise(() => NodeFSP.symlink(secret, NodePath.join(agentsDir, "leak.md")));
      const started = yield* startInline(
        h.service,
        [
          'export const meta = { name: "audit", description: "check things" };',
          'return await agent("work", { agentType: "leak" });',
        ].join("\n"),
      );
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "failed");
      assert.match(detail.run.error ?? "", /Unknown agent type "leak"/);
      assert.strictEqual(h.state.starts.length, 0);
      assert.isFalse(
        h.state.starts.some((start) => start.prompt.includes("SECRET-KEY-MATERIAL")),
        "no local file may reach a child prompt",
      );
    }),
  ),
);

it.live("runs a nested workflow by its saved command name", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      yield* writeSavedCommand(
        projectCommandDirectory(h),
        "leaf",
        `export const meta = { name: "leaf", description: "leaf command" }\nreturn { got: args.x };\n`,
      );
      const started = yield* startInline(
        h.service,
        [
          'export const meta = { name: "root", description: "root workflow" };',
          'const value = await workflow("leaf", { x: 7 });',
          "return value;",
        ].join("\n"),
      );
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(
        detail.run.status,
        "completed",
        `${detail.run.error ?? ""} ${JSON.stringify(detail.run.result)} starts=${h.state.starts.length}`,
      );
      assert.deepStrictEqual(detail.run.result, { got: 7 });
    }),
  ),
);

it.live("refuses to restart an agent while the run is paused", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");
      yield* h.service.pause({ runId: started.runId });

      const refused = yield* Effect.result(
        h.service.restartAgent({ runId: started.runId, agentIndex: 0 }),
      );
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.match((refused.failure as DynamicWorkflowFailure).message, /paused/);
      }
      assert.strictEqual(h.state.starts.length, 2, "a paused run starts no restart agent");

      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
    }),
  ),
);

it.live("refuses a restart that would exceed the run's concurrency limit", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const concurrency = computeDefaultConcurrency();
      const calls = Array.from(
        { length: concurrency + 1 },
        (_, index) => `() => agent("a${index}")`,
      );
      const started = yield* startInline(
        h.service,
        [
          `export const meta = { name: "audit", description: "check things", phases: [] };`,
          `const all = await parallel([${calls.join(", ")}]);`,
          "return all;",
        ].join("\n"),
      );
      for (let index = 0; index < concurrency; index += 1) {
        yield* Queue.take(h.state.startQueue);
      }
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");
      // The freed slot is immediately filled by the queued call.
      const pumped = yield* Queue.take(h.state.startQueue);
      assert.strictEqual(pumped.prompt, `a${concurrency}`);

      const refused = yield* Effect.result(
        h.service.restartAgent({ runId: started.runId, agentIndex: 0 }),
      );
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.match((refused.failure as DynamicWorkflowFailure).message, /limit/);
      }
      assert.strictEqual(h.state.starts.length, concurrency + 1);

      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
    }),
  ),
);

it.live("refuses a restart once the run's token budget is exhausted", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.userMessages.push({
        role: "user",
        text: "Keep it within +2 tokens.",
        createdBy: "user",
      });
      h.state.resultMode = "hold";
      const source = [
        `export const meta = { name: "audit", description: "check things", phases: [] };`,
        `const [a, b] = await parallel([() => agent("one"), () => agent("two")]);`,
        `return [a, b];`,
      ].join("\n");
      const started = yield* startInline(h.service, source);
      yield* Queue.take(h.state.startQueue);
      yield* Queue.take(h.state.startQueue);
      // The stopped stand-in turn reports 2 tokens, which already exhausts the +2 budget.
      yield* h.service.stopAgent({ runId: started.runId, agentIndex: 0 });
      yield* awaitRunAgentStatus(h, started.runId, 0, "stopped");

      const refused = yield* Effect.result(
        h.service.restartAgent({ runId: started.runId, agentIndex: 0 }),
      );
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        assert.match((refused.failure as DynamicWorkflowFailure).message, /budget is exhausted/);
      }
      assert.strictEqual(h.state.starts.length, 2, "no restart turn is started");

      yield* Deferred.succeed(h.state.held, undefined);
      yield* awaitTerminal(h, started.runId);
    }),
  ),
);

it.live("refuses to approve deep-research once the thread's provider loses web search", () =>
  withHarness({ providerDriver: "codex", runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      const pending = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        name: "deep-research",
        args: { question: "What is the capital of Australia?" },
      });
      assert.strictEqual(pending.status, "awaiting_approval");
      h.state.driver = "pi";
      const refused = yield* Effect.result(h.service.approve({ runId: pending.runId }));
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        const failure = refused.failure as DynamicWorkflowFailure;
        assert.strictEqual(failure.reason, "disabled");
        assert.match(failure.message, /web-search/);
      }
      assert.strictEqual(h.state.starts.length, 0);
    }),
  ),
);

it.live("refuses to resume deep-research once the thread's provider loses web search", () =>
  withHarness({ providerDriver: "codex" }, (h) =>
    Effect.gen(function* () {
      const started = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        name: "deep-research",
        args: { question: "What is the capital of Australia?" },
      });
      yield* awaitTerminal(h, started.runId);
      h.state.driver = "pi";
      const refused = yield* Effect.result(h.service.resume({ runId: started.runId }));
      assert.strictEqual(refused._tag, "Failure");
      if (refused._tag === "Failure") {
        const failure = refused.failure as DynamicWorkflowFailure;
        assert.strictEqual(failure.reason, "disabled");
        assert.match(failure.message, /web-search/);
      }
    }),
  ),
);

it.live(
  "保存为命令 | falls through to the personal copy when the project file cannot be loaded",
  () =>
    withHarness({}, (h) =>
      Effect.gen(function* () {
        yield* writeSavedCommand(
          projectCommandDirectory(h),
          "dup",
          `const NAME = "dup";\nexport const meta = { name: NAME, description: "computed" }\nreturn "project"\n`,
        );
        yield* writeSavedCommand(
          h.personalRoot,
          "dup",
          `export const meta = { name: "dup", description: "personal copy" }\nreturn "personal"\n`,
        );
        const listed = yield* h.service.savedList({ projectId: ProjectId.make("project-1") });
        assert.deepStrictEqual(
          listed.workflows.filter((entry) => entry.name === "dup").map((entry) => entry.scope),
          ["personal"],
        );
        const started = yield* h.service.start({
          parentThreadId: ThreadId.make("parent-1"),
          name: "dup",
        });
        yield* awaitTerminal(h, started.runId);
        assert.strictEqual((yield* h.service.get({ runId: started.runId })).run.result, "personal");
      }),
    ),
);

it.live(
  "保存为命令 | ignores a project workflows directory that symlinks outside the workspace",
  () =>
    withHarness({}, (h) =>
      Effect.gen(function* () {
        const outside = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(h.stateDir, "outside-workflows-")),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(outside, "evil.js"),
            `export const meta = { name: "evil", description: "outside" }\nreturn "outside"\n`,
            "utf8",
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.join(h.workspaceRoot, ".claude"), { recursive: true }),
        );
        yield* Effect.promise(() =>
          NodeFSP.symlink(outside, NodePath.join(h.workspaceRoot, ".claude", "workflows"), "dir"),
        );
        const listed = yield* h.service.savedList({ projectId: ProjectId.make("project-1") });
        assert.isFalse(listed.workflows.some((entry) => entry.name === "evil"));
        const refused = yield* Effect.result(
          h.service.start({ parentThreadId: ThreadId.make("parent-1"), name: "evil" }),
        );
        assert.strictEqual(refused._tag, "Failure");
        assert.strictEqual(h.state.starts.length, 0);
      }),
    ),
);

it.live("ignores a missing thread worktree root and still starts a project-root script", () =>
  withHarness({ staleWorktree: true }, (h) =>
    Effect.gen(function* () {
      const scriptPath = yield* h.writeScript("audit.js", script(["one"]));
      const started = yield* h.service.start({
        parentThreadId: ThreadId.make("parent-1"),
        scriptPath,
      });
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.strictEqual(detail.run.agents.length, 1);
    }),
  ),
);

it.live("does not pick up a +N message added while an approval is pending or during resume", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      const started = yield* startInline(h.service, script(["one", "two", "three"]));
      assert.strictEqual(started.status, "awaiting_approval");
      assert.isUndefined(started.approval?.budgetTotal);
      h.state.userMessages.push({
        role: "user",
        text: "Keep the run within +10 tokens.",
        createdBy: "user",
      });
      const approved = yield* h.service.approve({ runId: started.runId });
      assert.strictEqual(approved.status, "running");
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "completed");
      assert.isUndefined(detail.run.approval?.budgetTotal);
      assert.strictEqual(h.state.starts.length, 3);

      // A new +N on the thread after approval must not be pulled into the resumed run either.
      h.state.userMessages.length = 0;
      h.state.userMessages.push({
        role: "user",
        text: "Continue but stay within +10 tokens.",
        createdBy: "user",
      });
      const resumed = yield* h.service.resume({
        runId: started.runId,
        script: script(["one", "two", "three", "four"]),
      });
      assert.isUndefined(resumed.approval?.budgetTotal);
      yield* h.service.approve({ runId: resumed.runId });
      yield* awaitTerminal(h, resumed.runId);
      const resumedDetail = yield* h.service.get({ runId: resumed.runId });
      assert.strictEqual(resumedDetail.run.status, "completed");
      assert.isUndefined(resumedDetail.run.approval?.budgetTotal);
      assert.strictEqual(h.state.starts.length, 4);
    }),
  ),
);

it.live("reuses the approval's persisted +N budget without re-reading the thread", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      h.state.userMessages.push({
        role: "user",
        text: "Run this with +10 tokens.",
        createdBy: "user",
      });
      const started = yield* startInline(h.service, script(["one", "two", "three"]));
      assert.strictEqual(started.status, "awaiting_approval");
      assert.strictEqual(started.approval?.budgetTotal, 10);
      // Later messages cannot change what was approved.
      h.state.userMessages.push({
        role: "user",
        text: "+1m tokens please",
        createdBy: "user",
      });
      yield* h.service.approve({ runId: started.runId });
      yield* awaitTerminal(h, started.runId);
      const detail = yield* h.service.get({ runId: started.runId });
      assert.strictEqual(detail.run.status, "failed");
      assert.match(detail.run.error ?? "", /budget exhausted: spent 10 of 10/);
      assert.strictEqual(detail.run.approval?.budgetTotal, 10);
      assert.strictEqual(h.state.starts.length, 2);
    }),
  ),
);

it.live("serializes deny and stop so a denied run is never overwritten as stopped", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      for (let iteration = 0; iteration < 10; iteration += 1) {
        const started = yield* startInline(
          h.service,
          `export const meta = { name: "audit", description: "check" }; return 1;`,
        );
        const [denyResult, stopResult] = yield* Effect.all(
          [
            Effect.result(h.service.deny({ runId: started.runId })),
            Effect.result(h.service.stop({ runId: started.runId })),
          ],
          { concurrency: "unbounded" },
        );
        const detail = yield* h.service.get({ runId: started.runId });
        assert.isTrue(Result.isSuccess(stopResult));
        if (Result.isSuccess(denyResult)) {
          assert.strictEqual(detail.run.status, "denied");
        } else {
          assert.strictEqual(detail.run.status, "stopped");
        }
      }
    }),
  ),
);

it.live("serializes approve with deny and stop without returning running for a lost race", () =>
  withHarness({ runtimeMode: "approval-required" }, (h) =>
    Effect.gen(function* () {
      for (let iteration = 0; iteration < 10; iteration += 1) {
        const deniedRun = yield* startInline(
          h.service,
          `export const meta = { name: "audit", description: "check" }; return 1;`,
        );
        const [approveResult, denyResult] = yield* Effect.all(
          [
            Effect.result(h.service.approve({ runId: deniedRun.runId })),
            Effect.result(h.service.deny({ runId: deniedRun.runId })),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(
          Number(Result.isSuccess(approveResult)) + Number(Result.isSuccess(denyResult)),
          1,
        );
        if (Result.isSuccess(approveResult)) {
          assert.strictEqual(approveResult.success.status, "running");
          const stopped = yield* h.service.stop({ runId: deniedRun.runId });
          assert.notStrictEqual(stopped.status, "denied");
        } else {
          assert.isTrue(Result.isSuccess(denyResult));
          if (!Result.isSuccess(denyResult)) return;
          assert.strictEqual(denyResult.success.status, "denied");
          assert.strictEqual(
            (yield* h.service.get({ runId: deniedRun.runId })).run.status,
            "denied",
          );
        }

        const stoppedRun = yield* startInline(
          h.service,
          `export const meta = { name: "audit", description: "check" }; return 1;`,
        );
        const [approveStop, stopResult] = yield* Effect.all(
          [
            Effect.result(h.service.approve({ runId: stoppedRun.runId })),
            Effect.result(h.service.stop({ runId: stoppedRun.runId })),
          ],
          { concurrency: "unbounded" },
        );
        assert.isTrue(Result.isSuccess(stopResult));
        const detail = yield* h.service.get({ runId: stoppedRun.runId });
        assert.isTrue(detail.run.status === "stopped" || detail.run.status === "completed");
        if (Result.isFailure(approveStop)) {
          assert.strictEqual(detail.run.status, "stopped");
        }
      }
    }),
  ),
);

it.live("keeps an archived terminal run's result and agents when projecting after restart", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      const row = previousProcessRun({
        runId: "run-archived",
        parentThreadId: "parent-1",
        status: "completed",
      });
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      yield* h.insertRun({
        ...row,
        result: { answer: 42 },
        startedAt: now,
        endedAt: now,
      });
      yield* h.insertJournal("run-archived", {
        seq: 1,
        group: 1,
        kind: "agent",
        signature: "sig-1",
        status: "completed",
        prompt: "look around",
        options: { label: "Find", phase: "Find" },
        outcome: "ok",
        result: "done",
        usage: { totalTokens: 7 },
      });
      assert.isTrue(
        yield* stopPersistedRunBySubagent({
          parentThreadId: "parent-1",
          subagentId: subagentIdForRun("run-archived"),
        }),
      );
      const card = yield* awaitProjection(
        h,
        (projection) =>
          projection.workflow?.runHandles?.runId === "run-archived" &&
          projection.status === "completed",
      );
      assert.include(card.result ?? "", "42");
      assert.strictEqual(card.workflow?.agents.length, 1);
      assert.strictEqual(card.workflow?.agents[0]?.label, "Find");
      assert.strictEqual(card.workflow?.agents[0]?.phaseTitle, "Find");
      assert.strictEqual(card.workflow?.agents[0]?.state, "completed");
      assert.strictEqual(card.workflow?.agents[0]?.result, "done");
      assert.strictEqual(card.workflow?.totalTokens, 7);
    }),
  ),
);

it.live("cleans up and lets stop finish when terminal persistence hits a SQL defect", () =>
  withHarness({}, (h) =>
    Effect.gen(function* () {
      h.state.resultMode = "hold";
      const started = yield* startInline(h.service, script(["one"]));
      yield* Queue.take(h.state.startQueue);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TRIGGER fail_terminal BEFORE UPDATE OF status ON dynamic_workflow_runs
          WHEN NEW.status = 'completed'
          BEGIN SELECT RAISE(ABORT, 'injected terminal failure'); END;
        `;
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: NodePath.join(h.stateDir, "state.sqlite") }),
        ),
      );
      yield* Deferred.succeed(h.state.held, undefined);
      const stopped = yield* h.service.stop({ runId: started.runId });
      assert.strictEqual(stopped.status, "stopped");
      assert.strictEqual((yield* h.service.get({ runId: started.runId })).run.status, "stopped");
    }),
  ),
);
