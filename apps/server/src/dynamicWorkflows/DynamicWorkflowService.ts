/**
 * 职责：动态 workflow 的服务端运行生命周期：启动、审批、停止、续跑、完成回投与进度投影。
 * 边界：脚本在 packages/dynamic-workflow 隔离解释器里运行；线程操作只经 WorkflowAgents，事件只经投影端口。
 * 不变量：Labs 关闭拒绝新启动；拒绝审批不启动子线程；续跑只命中日志前缀；
 *           并发永不超过 C（I30），旧一代代理全退出前 resume 一律拒绝（I31），代理模式不高于发起线程（I32）。
 */
// oxlint-disable effecttsgo/node-builtin-import -- 脚本落盘需要 realpath/lstat 判断符号链接逃逸
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS,
  type DynamicWorkflowAgentControlInput,
  type DynamicWorkflowApproval,
  type DynamicWorkflowJournalEntry,
  type DynamicWorkflowListResult,
  DynamicWorkflowRequestError,
  type DynamicWorkflowResumeInput,
  type DynamicWorkflowRun,
  type DynamicWorkflowRunAgent,
  type DynamicWorkflowRunDetail,
  type DynamicWorkflowRunPhase,
  type DynamicWorkflowRunStatus,
  type DynamicWorkflowSaveInput,
  type DynamicWorkflowSaveResult,
  type DynamicWorkflowSavedListInput,
  type DynamicWorkflowSavedListResult,
  type DynamicWorkflowSavedWorkflow,
  type DynamicWorkflowStartInput,
  type DynamicWorkflowStartResult,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  ProviderInstanceId,
  type RunId,
  ThreadId,
} from "@n9tools/contracts";
import type {
  AgentOutcome,
  AgentPort,
  AgentRequest,
  JsonValue,
} from "@n9tools/dynamic-workflow/hooks";
import type { JournalEntry } from "@n9tools/dynamic-workflow/journal";
import {
  computeDefaultConcurrency,
  MAX_AGENT_CALLS_PER_RUN,
} from "@n9tools/dynamic-workflow/limits";
import { preflight } from "@n9tools/dynamic-workflow/preflight";
import {
  startWorkflow,
  type DynamicWorkflowRun as RuntimeRun,
  type DynamicWorkflowRunResult,
} from "@n9tools/dynamic-workflow/runtime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { callerStanding, isLinkWork } from "../orchestration-v2/DispatchCaller.ts";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import { dynamicWorkflowInstanceConfig } from "../mcp/toolkits/dynamicWorkflow/admission.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { disarmLimitRecoveryCommand } from "../orchestration-v2/usageLimitRecovery.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AGENT_TURN_ID_PREFIX,
  type AgentModel,
  WorkflowAgents,
} from "../workflows/WorkflowAgents.ts";
import { approvalPolicy, largeRunReminder } from "./approval.ts";
import {
  builtinWorkflowSource,
  DEEP_RESEARCH_NAME,
  driverSupportsWebSearch,
  isBuiltinWorkflowName,
} from "./builtin.ts";
import { ultracodeOptionSelected } from "./permissionSource.ts";
import {
  makeAgentPort,
  parseAgentDefinition,
  type AgentTypeDefinition,
  type StartedTurn,
} from "./agentPort.ts";
import { budgetNotAppliedNote, budgetTotalForUnsettledMessages } from "./budget.ts";
import { scriptDigest } from "./consent.ts";
import {
  claudePersonalWorkflowDirectory,
  listSavedWorkflows,
  loadSavedWorkflow,
  personalWorkflowDirectory,
  preparePersonalWorkflowDirectory,
  prepareProjectWorkflowDirectory,
  resolveProjectWorkflowLocation,
  sanitizeSavedWorkflowName,
  saveWorkflowScript,
  SavedWorkflowError,
  type SavedWorkflowLocation,
} from "./savedWorkflows.ts";
import { driverSupportsPromptCache, readPromptCacheDeclaration, StaggerGate } from "./stagger.ts";
import { releaseUsageLimitPause, UsageLimitGate, type UsageLimitFailure } from "./usageLimit.ts";
import {
  cutGraphemes,
  DynamicWorkflowProjection,
  driverOrUnknown,
  resultEnvelope,
  WorkflowProjector,
  type ProjectionPhase,
} from "./projection.ts";
import {
  activeRunOf,
  makeStore,
  registerActiveRun,
  registerPersistedSubagentStopper,
  subagentIdForRun,
  unregisterActiveRun,
  type AgentControlOutcome,
  type DynamicWorkflowRunRow,
  type PersistedSubagentStopper,
} from "./runStore.ts";

export class DynamicWorkflowFailure extends Schema.TaggedError<DynamicWorkflowFailure>()(
  "DynamicWorkflowFailure",
  {
    reason: Schema.Literals([
      "disabled",
      "invalid-input",
      "script-path",
      "script-read",
      "preflight",
      "thread-not-found",
      "project-not-found",
      "not-found",
      "nothing-to-resume",
      "already-running",
      "approval-not-pending",
      "not-running",
      "unknown-agent",
      "agent-state",
      "unsupported",
    ]),
    detail: Schema.optional(Schema.String),
    runId: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ?? this.reason;
  }
}

const failure = (
  reason: DynamicWorkflowFailure["reason"],
  detail?: string,
  runId?: string,
): DynamicWorkflowFailure =>
  new DynamicWorkflowFailure({
    reason,
    ...(detail === undefined ? {} : { detail }),
    ...(runId === undefined ? {} : { runId }),
  });

const explain = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isoNow = (): string => DateTime.formatIso(DateTime.nowUnsafe());

const savedWorkflowFailure = (error: unknown): DynamicWorkflowFailure => {
  if (error instanceof SavedWorkflowError) {
    const reason: DynamicWorkflowFailure["reason"] =
      error.reason === "invalid-name" || error.reason === "not-found"
        ? "invalid-input"
        : error.reason === "symlink"
          ? "script-path"
          : error.reason === "preflight"
            ? "preflight"
            : "script-read";
    return failure(reason, error.message);
  }
  return failure("script-read", explain(error));
};

/** 脚本路径必须落在这些真实目录之一：项目工作区、线程工作区、受管目录。 */
const isWithin = (root: string, target: string): boolean =>
  target === root || target.startsWith(`${root}${NodePath.sep}`);

const realpath = (target: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.realpath(target),
    catch: (error) => failure("script-path", `Cannot resolve ${target}: ${explain(error)}`),
  });

const ensureDirectory = (directory: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.mkdir(directory, { recursive: true }),
    catch: (error) => failure("script-read", `Cannot create ${directory}: ${explain(error)}`),
  });

const readScriptSource = Effect.fn("DynamicWorkflowService.readScriptSource")(function* (input: {
  readonly scriptPath: string;
  readonly roots: ReadonlyArray<string>;
}) {
  if (!NodePath.isAbsolute(input.scriptPath)) {
    return yield* failure("script-path", "scriptPath must be an absolute path.");
  }
  if (NodePath.extname(input.scriptPath) !== ".js") {
    return yield* failure("script-path", "scriptPath must name a .js file.");
  }
  const resolved = yield* realpath(input.scriptPath);
  const allowed = yield* Effect.forEach(
    input.roots,
    (root) => realpath(root).pipe(Effect.orElseSucceed(() => undefined)),
    { discard: false },
  );
  if (!allowed.some((root) => root !== undefined && isWithin(root, resolved))) {
    return yield* failure(
      "script-path",
      `scriptPath escapes the project and managed folders: ${resolved}`,
    );
  }
  const stat = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(resolved),
    catch: (error) => failure("script-read", `Cannot stat ${resolved}: ${explain(error)}`),
  });
  if (!stat.isFile()) {
    return yield* failure("script-read", `${resolved} is not a regular file.`);
  }
  if (stat.size > DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS) {
    return yield* failure(
      "script-read",
      `Script is ${stat.size} bytes; the limit is ${DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS}.`,
    );
  }
  const source = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(resolved, "utf8"),
    catch: (error) => failure("script-read", `Cannot read ${resolved}: ${explain(error)}`),
  });
  if (source.length > DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS) {
    return yield* failure(
      "script-read",
      `Script is ${source.length} characters; the limit is ${DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS}.`,
    );
  }
  return { source, resolved };
});

/** 把脚本抄进受管目录，返回真实路径；调用方拿到的 scriptPath 永远是这份可审计的副本。 */
const persistScript = Effect.fn("DynamicWorkflowService.persistScript")(function* (input: {
  readonly managedRoot: string;
  readonly runId: string;
  readonly source: string;
}) {
  const directory = NodePath.join(input.managedRoot, input.runId);
  const target = NodePath.join(directory, "script.js");
  yield* ensureDirectory(directory);
  yield* Effect.tryPromise({
    try: () => NodeFSP.writeFile(target, input.source, { encoding: "utf8", flag: "w" }),
    catch: (error) => failure("script-read", `Cannot save the script copy: ${explain(error)}`),
  });
  return target;
});

interface PreparedScript {
  readonly source: string;
  /** 落盘的受管副本；每次运行都相同，不能用来区分来源。 */
  readonly scriptPath: string;
  /** 按名称/路径启动时解析出的来源文件；内联脚本没有来源路径。 */
  readonly sourcePath: string | undefined;
  readonly digest: string;
  readonly name: string;
  readonly description: string;
  readonly phases: ReadonlyArray<ProjectionPhase>;
  readonly canRemember: boolean;
}

const prepareScript = Effect.fn("DynamicWorkflowService.prepareScript")(function* (input: {
  readonly credentials: {
    readonly managedRoot: string;
    readonly runId: string;
    readonly roots: ReadonlyArray<string>;
    readonly savedLocations: ReadonlyArray<SavedWorkflowLocation>;
  };
  readonly script: string | undefined;
  readonly scriptPath: string | undefined;
  /** 按保存的命令运行时，从项目或个人信息位置加载脚本。 */
  readonly name: string | undefined;
  readonly fallbackSource?: string;
  readonly named: boolean;
}) {
  let source: string;
  let sourcePath: string | undefined;
  if (input.scriptPath !== undefined) {
    const read = yield* readScriptSource({
      scriptPath: input.scriptPath,
      roots: input.credentials.roots,
    });
    source = read.source;
    sourcePath = read.resolved;
  } else if (input.script !== undefined) {
    source = input.script;
  } else if (input.name !== undefined) {
    // 内置命令优先于用户同名文件：内置实现是只读的，用户文件不能顶替它（I11 同理）。
    const builtin = yield* Effect.try({
      try: () => builtinWorkflowSource(input.name as string),
      catch: (error) => failure("script-read", explain(error)),
    });
    if (builtin !== undefined) {
      source = builtin.source;
      sourcePath = builtin.scriptPath;
    } else {
      const saved = yield* Effect.tryPromise({
        try: () =>
          loadSavedWorkflow({
            name: input.name as string,
            locations: input.credentials.savedLocations,
          }),
        catch: savedWorkflowFailure,
      });
      source = saved.source;
      sourcePath = saved.path;
    }
  } else if (input.fallbackSource !== undefined) {
    source = input.fallbackSource;
  } else {
    return yield* failure(
      "invalid-input",
      "Give a script, a scriptPath, or a saved workflow name.",
    );
  }
  if (source.length > DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS) {
    return yield* failure(
      "invalid-input",
      `Script is ${source.length} characters; the limit is ${DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS}.`,
    );
  }
  const prepared = yield* Effect.try({
    try: () => preflight(source),
    catch: (error) => failure("preflight", explain(error)),
  });
  const scriptPath = yield* persistScript({
    managedRoot: input.credentials.managedRoot,
    runId: input.credentials.runId,
    source,
  });
  return {
    source,
    scriptPath,
    sourcePath,
    digest: scriptDigest(source),
    // 按名称运行时，名称就是被记住的许可与命令名；内联脚本用脚本自己的 meta.name。
    name: input.name ?? prepared.meta.name,
    description: prepared.meta.description,
    phases: prepared.meta.phases ?? [],
    canRemember: input.named || input.scriptPath !== undefined,
  } satisfies PreparedScript;
});

const lifecycleStatus = (state: string): DynamicWorkflowRunStatus | undefined => {
  switch (state) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    default:
      return undefined;
  }
};

const toJournalContract = (entry: JournalEntry): DynamicWorkflowJournalEntry => ({
  seq: entry.seq,
  group: entry.group,
  kind: entry.kind,
  signature: entry.signature,
  status: entry.status,
  ...(entry.prompt === undefined ? {} : { prompt: entry.prompt }),
  ...(entry.options === undefined ? {} : { options: entry.options as never }),
  ...(entry.ref === undefined ? {} : { ref: entry.ref }),
  ...(entry.args === undefined ? {} : { args: entry.args as never }),
  ...(entry.usage === undefined ? {} : { usage: entry.usage as never }),
  ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
  ...(entry.nullReason === undefined ? {} : { nullReason: entry.nullReason }),
  ...(entry.result === undefined ? {} : { result: entry.result as never }),
  ...(entry.error === undefined ? {} : { error: entry.error }),
});

const nonNegativeFiniteToken = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const tokensOfUsage = (usage: unknown): number | undefined => {
  if (typeof usage !== "object" || usage === null) return undefined;
  const record = usage as { totalTokens?: unknown; inputTokens?: unknown; outputTokens?: unknown };
  const total = nonNegativeFiniteToken(record.totalTokens);
  if (total !== undefined) return total;
  const input = nonNegativeFiniteToken(record.inputTokens);
  const output = nonNegativeFiniteToken(record.outputTokens);
  if (input === undefined && output === undefined) return undefined;
  const summed = (input ?? 0) + (output ?? 0);
  return Number.isFinite(summed) ? summed : Number.MAX_SAFE_INTEGER;
};

const summarizeValue = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  const text = typeof value === "string" ? value : encodeJson(value);
  return text.length > 2000 ? cutGraphemes(text, 1999) : text;
};

const agentsFromJournal = (
  journal: ReadonlyArray<DynamicWorkflowJournalEntry>,
): ReadonlyArray<DynamicWorkflowRunAgent> =>
  journal
    .filter((entry) => entry.kind === "agent" && entry.prompt !== undefined)
    .map((entry, index): DynamicWorkflowRunAgent => {
      const status: DynamicWorkflowRunAgent["status"] =
        entry.status === "completed"
          ? entry.outcome === "null"
            ? "stopped"
            : "completed"
          : entry.status === "failed"
            ? "failed"
            : "running";
      const tokens = tokensOfUsage(entry.usage);
      const options =
        typeof entry.options === "object" && entry.options !== null
          ? (entry.options as Record<string, unknown>)
          : undefined;
      const label = typeof options?.label === "string" ? options.label : undefined;
      const phase = typeof options?.phase === "string" ? options.phase : undefined;
      return {
        id: `journal-${entry.seq}-${index}`,
        status,
        ...(label === undefined ? {} : { label }),
        ...(phase === undefined ? {} : { phase }),
        ...(entry.prompt === undefined ? {} : { prompt: entry.prompt }),
        ...(entry.result === undefined ? {} : { result: summarizeValue(entry.result) }),
        ...(entry.error === undefined ? {} : { error: entry.error }),
        ...(tokens === undefined ? {} : { tokens }),
      };
    });

const phasesFromApproval = (
  approval: DynamicWorkflowApproval | undefined,
  status: DynamicWorkflowRunStatus,
): ReadonlyArray<DynamicWorkflowRunPhase> =>
  (approval?.phases ?? []).map((phase) => ({
    title: phase.title,
    ...(phase.detail === undefined ? {} : { detail: phase.detail }),
    ...(phase.model === undefined ? {} : { model: phase.model }),
    status: status === "completed" ? "completed" : "pending",
  }));

const isTerminalRunStatus = (status: DynamicWorkflowRunStatus): boolean =>
  status === "completed" || status === "failed" || status === "stopped" || status === "denied";

/**
 * 子线程里最新一个由工作流发起的回合，含重启与用量上限恢复自动续出的回合。
 * 人发的消息不归这次运行管，所以只沿自动续跑的链接往后走。
 */
const latestWorkflowTurn = (runs: ReadonlyArray<OrchestrationV2Run>): string | undefined => {
  const own = new Set<string>();
  let latest: string | undefined;
  for (const run of runs.toSorted((a, b) => a.ordinal - b.ordinal)) {
    const continued = run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId;
    if (
      !run.userMessageId.startsWith(AGENT_TURN_ID_PREFIX) &&
      (continued === undefined || !own.has(continued))
    ) {
      continue;
    }
    own.add(run.id);
    latest = run.id;
  }
  return latest;
};

/**
 * 已写终态但代理端口仍未退出的运行（I31）：resume 在这些运行清空前一律拒绝，
 * 否则旧一代的子回合会与新一代重叠。
 */
const drainingRuns = new Set<string>();
/** 正在等用量重置的运行与重置时间；投影与 get 用它显示「等待重置」。 */
const waitingForResets = new Map<string, number>();
/**
 * 已受理、尚未在 execute 里写成 running 的审批。两个并发 approve 是 check-then-act：
 * 行状态检查与 fork 之间有挂起点，同步的占用集保证同一运行只 fork 一份运行时。
 */
const beginningApprovals = new Set<string>();

/**
 * 单个运行的代理并发闸门（I30）。运行时调度器只数它自己启动的代理；人触发的重跑在调度器
 * 之外，和主端口共用这一个闸门，才能保证实际在跑的代理数永远不超过 C。
 * 等待中的请求也占着 inflight 计数，停止时由 signal 直接放行；没拿到闸门的调用不启动子线程。
 */
interface AgentGate {
  readonly acquire: (signal: AbortSignal) => Promise<boolean>;
  readonly release: () => void;
}

const makeAgentGate = (capacity: number): AgentGate => {
  let running = 0;
  interface Waiter {
    readonly signal: AbortSignal;
    readonly resume: () => void;
    readonly onAbort: () => void;
  }
  const waiting: Waiter[] = [];
  const release = (): void => {
    running = Math.max(0, running - 1);
    while (waiting.length > 0) {
      const next = waiting.shift();
      if (next === undefined) return;
      next.signal.removeEventListener("abort", next.onAbort);
      if (next.signal.aborted) continue;
      running += 1;
      next.resume();
      return;
    }
  };
  const acquire = (signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false);
    if (running < capacity) {
      running += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const entry: Waiter = {
        signal,
        resume: () => resolve(true),
        onAbort: () => {
          const index = waiting.indexOf(entry);
          if (index < 0) return;
          waiting.splice(index, 1);
          resolve(false);
        },
      };
      waiting.push(entry);
      signal.addEventListener("abort", entry.onAbort, { once: true });
    });
  };
  return { acquire, release };
};

/**
 * 一次运行的代理调用预算（I30）。主端口的实际启动与人的重跑在同一个同步计数器上取号；
 * 重跑在受理时先占号，主端口在拿到并发许可后取号，两边都不会超过 1000 次实际启动。
 */
export interface AgentCallBudget {
  readonly used: number;
  readonly take: () => boolean;
}

export const makeAgentCallBudget = (limit: number = MAX_AGENT_CALLS_PER_RUN): AgentCallBudget => {
  let used = 0;
  return {
    get used() {
      return used;
    },
    take: () => {
      if (used >= limit) return false;
      used += 1;
      return true;
    },
  };
};

/** 代理自己发起的工具调用；这些回合没有输出但不算停滞。 */
const TOOL_TURN_ITEM_TYPES = new Set<string>([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
  "dynamic_tool",
]);

export interface DynamicWorkflowServiceShape {
  readonly start: (
    input: DynamicWorkflowStartInput,
  ) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  readonly approve: (input: {
    readonly runId: string;
    readonly remember?: boolean | undefined;
  }) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  readonly deny: (input: {
    readonly runId: string;
  }) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  readonly stop: (input: {
    readonly runId: string;
  }) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  /** 原位暂停：不重启运行，只挡住排队中的代理。 */
  readonly pause: (input: {
    readonly runId: string;
  }) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  /** 原位继续：只放行被暂停挡住的代理。 */
  readonly resumePaused: (input: {
    readonly runId: string;
  }) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  readonly stopAgent: (
    input: DynamicWorkflowAgentControlInput,
  ) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  readonly restartAgent: (
    input: DynamicWorkflowAgentControlInput,
  ) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  readonly resume: (
    input: DynamicWorkflowResumeInput,
  ) => Effect.Effect<DynamicWorkflowStartResult, DynamicWorkflowFailure>;
  /** 停止发起线程所属关联已被撤销的全部未结束运行。 */
  readonly stopForRevokedLinks: Effect.Effect<void>;
  readonly get: (input: {
    readonly runId: string;
  }) => Effect.Effect<DynamicWorkflowRunDetail, DynamicWorkflowFailure>;
  readonly list: (input: {
    readonly parentThreadId?: ThreadId | undefined;
  }) => Effect.Effect<DynamicWorkflowListResult, DynamicWorkflowFailure>;
  readonly savedList: (
    input: DynamicWorkflowSavedListInput,
  ) => Effect.Effect<DynamicWorkflowSavedListResult, DynamicWorkflowFailure>;
  readonly save: (
    input: DynamicWorkflowSaveInput,
  ) => Effect.Effect<DynamicWorkflowSaveResult, DynamicWorkflowFailure>;
}

export class DynamicWorkflowService extends Context.Service<
  DynamicWorkflowService,
  DynamicWorkflowServiceShape
>()("n9/dynamicWorkflows/DynamicWorkflowService") {}

type Agents = import("../workflows/WorkflowAgents.ts").WorkflowAgents["Service"];

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const config = yield* ServerConfig.ServerConfig;
  const agents: Agents = yield* WorkflowAgents;
  const projection = yield* DynamicWorkflowProjection;
  const scope = yield* Effect.scope;
  const sql = yield* SqlClient.SqlClient;
  const store = makeStore(sql);
  const managedRoot = NodePath.join(config.stateDir, "dynamic-workflows");
  // D13：个人级写在 N9 主目录的 dynamic-workflows/；~/.claude/workflows/ 只读兼容。
  const personalRoot = personalWorkflowDirectory(
    config.baseDir ?? NodePath.dirname(config.stateDir),
  );
  const readOnlyPersonalRoots = [claudePersonalWorkflowDirectory(NodeOS.homedir())];
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const db = <A>(effect: Effect.Effect<A, SqlError.SqlError>) => effect.pipe(Effect.orDie);
  const transitionLocks = new Map<string, Semaphore.Semaphore>();
  const withRunTransition = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) => {
    let lock = transitionLocks.get(runId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      transitionLocks.set(runId, lock);
    }
    return lock.withPermits(1)(effect);
  };

  const projectionTransport = {
    send: (subagent: Parameters<typeof projection.write>[0]) =>
      void runFork(projection.write(subagent)),
  };

  /**
   * 活跃运行的投影器：让 get/list 看到与线程投影同一份聚合状态。
   * 必须与 projectionTransport 同生命周期，否则重建 Layer 时会向已关闭的 scope fork。
   */
  const liveProjectors = new Map<string, WorkflowProjector>();

  const runOf = (
    row: DynamicWorkflowRunRow,
    journal: ReadonlyArray<DynamicWorkflowJournalEntry>,
  ): DynamicWorkflowRun => {
    const snapshot = liveProjectors.get(row.runId)?.snapshot();
    const waitingForResetAt = waitingForResets.get(row.runId);
    const paused = activeRunOf(row.runId)?.isPaused() === true;
    return {
      runId: row.runId,
      parentThreadId: row.parentThreadId as ThreadId,
      name: row.name,
      ...(row.approval?.description === undefined ? {} : { description: row.approval.description }),
      status: row.status,
      scriptPath: row.scriptPath,
      scriptDigest: row.scriptDigest,
      createdAt: Date.parse(row.createdAt),
      ...(row.startedAt === undefined ? {} : { startedAt: Date.parse(row.startedAt) }),
      ...(row.endedAt === undefined ? {} : { endedAt: Date.parse(row.endedAt) }),
      ...(row.approval === undefined ? {} : { approval: row.approval }),
      phases: snapshot?.phases ?? phasesFromApproval(row.approval, row.status),
      agents: snapshot?.agents ?? agentsFromJournal(journal),
      ...(snapshot !== undefined && snapshot.totalTokens > 0
        ? { totalTokens: snapshot.totalTokens }
        : {}),
      ...(waitingForResetAt === undefined ? {} : { waitingForResetAt }),
      ...(row.result === undefined ? {} : { result: row.result as never }),
      ...(row.error === undefined ? {} : { error: row.error }),
      ...(row.resumeOfRunId === undefined ? {} : { resumeOfRunId: row.resumeOfRunId }),
      ...(paused ? { paused: true } : {}),
      subagentId: subagentIdForRun(row.runId),
    };
  };

  const detailOf = Effect.fn("DynamicWorkflowService.detailOf")(function* (
    row: DynamicWorkflowRunRow,
  ) {
    const journal = yield* db(store.readJournal(row.runId));
    const run = runOf(row, journal);
    const resultText =
      row.result !== undefined || row.error !== undefined
        ? resultEnvelope({
            runId: row.runId,
            name: row.name,
            status: row.status,
            result: row.result,
            error: row.error,
          }).text
        : undefined;
    return {
      run,
      journal,
      ...(resultText === undefined ? {} : { resultText }),
    } satisfies DynamicWorkflowRunDetail;
  });

  const shellOf = Effect.fn("DynamicWorkflowService.shellOf")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((error) => failure("thread-not-found", explain(error))));
    if (shell === null) {
      return yield* failure("thread-not-found", `Thread ${threadId} was not found.`);
    }
    return shell;
  });

  const projectOf = Effect.fn("DynamicWorkflowService.projectOf")(function* (shell: {
    readonly projectId: ProjectId;
  }) {
    const project = yield* projects
      .getById(shell.projectId)
      .pipe(Effect.mapError((error) => failure("project-not-found", explain(error))));
    if (Option.isNone(project)) {
      return yield* failure("project-not-found", `Project ${shell.projectId} was not found.`);
    }
    return project.value;
  });

  const driverOf = Effect.fn("DynamicWorkflowService.driverOf")(function* (
    threadId: ThreadId,
    activeProviderThreadId: string | null,
  ) {
    const records = yield* threads
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(Effect.orElseSucceed(() => ({ providerThreads: [] }) as never));
    const providerThread =
      records.providerThreads.find(
        (candidate) =>
          activeProviderThreadId !== null && (candidate.id as string) === activeProviderThreadId,
      ) ?? records.providerThreads.at(-1);
    return driverOrUnknown(providerThread?.driver);
  });

  /**
   * 取活跃投影器；进程重启后内存表为空，从持久化的行重建一个。
   * 发起线程或其 provider 记录可能已被删除，读不到就退化到 unknown 驱动：控制路径不因投影缺失而失败。
   */
  const ensureProjectorForRow = Effect.fn("DynamicWorkflowService.ensureProjectorForRow")(
    function* (row: DynamicWorkflowRunRow) {
      const existing = liveProjectors.get(row.runId);
      if (existing !== undefined) return existing;
      const shell = yield* threads
        .getThreadShell(row.parentThreadId as ThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      let driver = driverOrUnknown(undefined);
      if (shell !== null) driver = yield* driverOf(shell.id, shell.activeProviderThreadId);
      const projector = new WorkflowProjector({
        transport: projectionTransport,
        run: {
          runId: row.runId,
          subagentId: subagentIdForRun(row.runId),
          parentThreadId: row.parentThreadId as ThreadId,
          name: row.name,
          scriptPath: row.scriptPath,
          driver,
          providerInstanceId: shell?.providerInstanceId ?? ProviderInstanceId.make("unknown"),
          createdAt: Date.parse(row.createdAt),
        },
        phases: (row.approval?.phases ?? []).map((phase) => ({
          title: phase.title,
          ...(phase.detail === undefined ? {} : { detail: phase.detail }),
          ...(phase.model === undefined ? {} : { model: phase.model }),
        })),
      });
      const journal = yield* db(store.readJournal(row.runId));
      const agents = agentsFromJournal(journal);
      projector.restorePersisted({
        ...(row.result === undefined ? {} : { resultText: encodeJson(row.result) }),
        ...(row.error === undefined ? {} : { error: row.error }),
        ...(row.startedAt === undefined
          ? {}
          : Number.isFinite(Date.parse(row.startedAt))
            ? { startedAt: Date.parse(row.startedAt) }
            : {}),
        ...(row.endedAt === undefined
          ? {}
          : Number.isFinite(Date.parse(row.endedAt))
            ? { endedAt: Date.parse(row.endedAt) }
            : {}),
        agents,
      });
      liveProjectors.set(row.runId, projector);
      return projector;
    },
  );

  /**
   * 线程 provider 的驱动与实例配置：优先读线程 provider 实例（线程一建立就知道），
   * 读不到再退回已启动的 provider 线程记录。内置命令的可见性与 Codex 的 web_search 都按它判断。
   */
  const providerFactsForShell = Effect.fn("DynamicWorkflowService.providerFactsForShell")(
    function* (shell: OrchestrationV2ThreadShell) {
      const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      const configured = current?.providerInstances?.[shell.providerInstanceId];
      if (configured !== undefined) {
        return { driver: driverOrUnknown(configured.driver), config: configured.config };
      }
      const driver = yield* driverOf(shell.id, shell.activeProviderThreadId);
      const config =
        current === undefined
          ? undefined
          : dynamicWorkflowInstanceConfig(current, shell.providerInstanceId)?.config;
      return { driver, config };
    },
  );

  /** 内置命令的菜单项：线程存在、驱动声明了联网搜索工具、脚本可读时才返回。 */
  const builtinEntryForThread = Effect.fn("DynamicWorkflowService.builtinEntryForThread")(
    function* (threadId: ThreadId | undefined) {
      if (threadId === undefined) return undefined;
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null) return undefined;
      const facts = yield* providerFactsForShell(shell);
      if (!driverSupportsWebSearch(facts.driver, facts.config)) return undefined;
      const builtin = yield* Effect.try({
        try: () => builtinWorkflowSource(DEEP_RESEARCH_NAME),
        catch: (error) => failure("script-read", explain(error)),
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (builtin === undefined) return undefined;
      return {
        name: builtin.name,
        description: builtin.description,
        scope: "personal" as const,
        path: builtin.scriptPath,
      } satisfies DynamicWorkflowSavedWorkflow;
    },
  );

  /**
   * 内置命令的联网能力在 start 之后还可能变化：运行期间线程可以换到没有 web-search 的
   * provider。approve/resume 续跑的是归档的内置脚本，必须按当前驱动重新检查、失败关闭。
   */
  const requireWebSearchForBuiltin = Effect.fn("DynamicWorkflowService.requireWebSearchForBuiltin")(
    function* (row: DynamicWorkflowRunRow, shell: OrchestrationV2ThreadShell) {
      if (!isBuiltinWorkflowName(row.name)) return;
      const builtin = yield* Effect.try({
        try: () => builtinWorkflowSource(row.name),
        catch: (error) => failure("script-read", explain(error)),
      }).pipe(Effect.orElseSucceed(() => undefined));
      // 只有运行的确是内置脚本时才门控；同名内联脚本不受影响。
      if (builtin === undefined || builtin.source !== row.script) return;
      const facts = yield* providerFactsForShell(shell);
      if (!driverSupportsWebSearch(facts.driver, facts.config)) {
        return yield* failure(
          "disabled",
          `The ${row.name} command needs a provider with a web-search tool; this thread's provider no longer has one.`,
        );
      }
    },
  );

  const rootsOf = (shell: OrchestrationV2ThreadShell, projectRoot: string) => [
    projectRoot,
    ...(shell.worktreePath === null ? [] : [shell.worktreePath]),
    managedRoot,
  ];

  /** 线程的工作目录：worktree 在项目内时用它，否则退回项目根。 */
  const workingDirectoryOf = (shell: OrchestrationV2ThreadShell | null, projectRoot: string) =>
    shell?.worktreePath !== null &&
    shell?.worktreePath !== undefined &&
    isWithin(projectRoot, shell.worktreePath)
      ? shell.worktreePath
      : projectRoot;

  /** 代理类型名称是文件名，不接受路径分隔符或 `..`；只读项目/工作树里的 `.claude/agents`。 */
  const AGENT_TYPE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  /** 定义文件是提示词前缀，只接受普通小文件；符号链接必须仍落在本根内（I34）。 */
  const AGENT_DEFINITION_MAX_BYTES = 262144;

  const agentTypesFor = (roots: ReadonlyArray<string>) => ({
    resolve: (name: string): Effect.Effect<AgentTypeDefinition | undefined> => {
      if (!AGENT_TYPE_NAME.test(name) || name.includes("..")) return Effect.undefined;
      return Effect.gen(function* () {
        for (const root of roots) {
          const candidate = NodePath.join(root, ".claude", "agents", `${name}.md`);
          // 跟随链接后再要求目标仍在根内：仓库里的链接不能把任意本地文件读进子提示词。
          const real = yield* Effect.tryPromise({
            try: () => NodeFSP.realpath(candidate),
            catch: () => "missing" as const,
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (real === undefined) continue;
          const realRoot = yield* Effect.tryPromise({
            try: () => NodeFSP.realpath(root),
            catch: () => "missing" as const,
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (realRoot === undefined || !isWithin(realRoot, real)) continue;
          const stat = yield* Effect.tryPromise({
            try: () => NodeFSP.lstat(real),
            catch: () => "missing" as const,
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (stat === undefined || !stat.isFile() || stat.size > AGENT_DEFINITION_MAX_BYTES) {
            continue;
          }
          const source = yield* Effect.tryPromise({
            try: () => NodeFSP.readFile(real, "utf8"),
            catch: () => "missing" as const,
          }).pipe(Effect.orElseSucceed(() => undefined));
          if (source === undefined) continue;
          const definition = parseAgentDefinition(name, source);
          if (definition !== undefined) return definition;
        }
        return undefined;
      });
    },
  });

  /** 项目位置在前，个人 N9 与 `~/.claude` 在后；同名时项目级优先。 */
  const savedLocationsFor = Effect.fn("DynamicWorkflowService.savedLocationsFor")(function* (
    projectRoot: string,
    workingDirectory: string,
  ) {
    const projectLocation = yield* Effect.tryPromise({
      try: () => resolveProjectWorkflowLocation({ workingDirectory, repoRoot: projectRoot }),
      catch: savedWorkflowFailure,
    });
    const locations: SavedWorkflowLocation[] = [
      // 项目位置的真实目录必须仍在工作区内：仓库不能把 .claude/workflows 提交成外逃链接。
      { directory: projectLocation.directory, scope: "project", containRoot: projectRoot },
      { directory: personalRoot, scope: "personal" },
      ...readOnlyPersonalRoots.map((directory): SavedWorkflowLocation => ({
        directory,
        scope: "personal",
        readOnly: true,
      })),
    ];
    return locations;
  });

  /** 工作流的子线程撞上用量上限后由运行自己决定重试；不让服务器的自动恢复把旧代理再叫醒。 */
  const disarmLimitRecovery = Effect.fn("DynamicWorkflowService.disarmLimitRecovery")(function* (
    child: OrchestrationV2ThreadShell,
    turnId: string,
  ) {
    if (child.latestRunId !== turnId) return;
    const command = disarmLimitRecoveryCommand(child, yield* Clock.currentTimeMillis);
    if (command !== null) yield* threads.dispatch(command);
  });

  /** 中断一个孤儿子线程里属于本运行的回合，直到确认它既没在跑、也不会自己再醒来。 */
  const endOrphanedChild = Effect.fn("DynamicWorkflowService.endOrphanedChild")(function* (
    childThreadId: string,
  ) {
    const threadId = ThreadId.make(childThreadId);
    let endedTurnId: string | undefined;
    while (true) {
      const child = yield* threads.getThreadShell(threadId);
      if (child === null || child.deletedAt !== null) return;
      if (endedTurnId !== undefined) yield* disarmLimitRecovery(child, endedTurnId);
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      const turnId = latestWorkflowTurn(runs);
      // 解除自动恢复之前它可能刚好续跑出新回合，所以每次都重读，直到没有更新的回合。
      if (turnId === undefined || turnId === endedTurnId) return;
      const target = { threadId: childThreadId, turnId };
      yield* agents.interrupt(target).pipe(Effect.retry({ times: 2 }));
      yield* agents.result(target);
      endedTurnId = turnId;
    }
  });

  /**
   * 收掉上一个进程留下的一代（I31）：脚本随进程消失，但子线程会被重启恢复自动续跑。
   * 没能确认停下的子线程留在行上，下次 resume 再试；全部停下才返回 true。
   */
  const retireOrphanedRun = Effect.fn("DynamicWorkflowService.retireOrphanedRun")(function* (
    row: DynamicWorkflowRunRow,
  ) {
    const ended = yield* Effect.forEach(
      row.childThreads,
      (threadId) =>
        endOrphanedChild(threadId).pipe(
          Effect.timeoutOption(Duration.seconds(5)),
          Effect.map(Option.isSome),
          Effect.catch((cause) =>
            Effect.logWarning("Could not stop an agent left by a previous process", {
              runId: row.runId,
              threadId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        ),
      { concurrency: "unbounded" },
    );
    const childThreads = row.childThreads.filter((_, index) => ended[index] !== true);
    if (isTerminalRunStatus(row.status)) {
      yield* db(store.updateRun({ runId: row.runId, childThreads }));
    } else {
      yield* db(
        store.updateRun({ runId: row.runId, status: "stopped", endedAt: isoNow(), childThreads }),
      );
      // 重启后旧卡片没有存活投影器：重建一个再落终态，否则它会永远停在 running。
      const projector = yield* ensureProjectorForRow(row);
      projector.setStatus("stopped");
      liveProjectors.delete(row.runId);
    }
    return childThreads.length === 0;
  });

  /** 终态行上还记着没确认停下的子线程时再收一次；端口还在收尾的运行由端口自己处理。 */
  const retryUnconfirmedStop = (row: DynamicWorkflowRunRow) =>
    row.childThreads.length === 0 ||
    activeRunOf(row.runId) !== undefined ||
    drainingRuns.has(row.runId)
      ? Effect.void
      : retireOrphanedRun(row).pipe(Effect.asVoid);

  const agentsStillStopping = (runId: string) =>
    failure(
      "already-running",
      `The agents of run ${runId} are still stopping; try again in a moment.`,
      runId,
    );

  /** 一次运行与它的所有续跑（同一条 resumeOfRunId 链）；同一时刻至多一代在跑。 */
  const lineageOf = Effect.fn("DynamicWorkflowService.lineageOf")(function* (runId: string) {
    const row = yield* db(store.readRun(runId));
    if (Option.isNone(row)) return { rootId: runId, rows: [] };
    const rows = yield* db(store.readRuns(row.value.parentThreadId));
    const previous = new Map(rows.map((entry) => [entry.runId, entry.resumeOfRunId]));
    const rootOf = (id: string): string => {
      let root = id;
      for (let next = previous.get(root); next !== undefined; next = previous.get(root)) {
        root = next;
      }
      return root;
    };
    const rootId = rootOf(runId);
    return { rootId, rows: rows.filter((entry) => rootOf(entry.runId) === rootId) };
  });

  const withLineageTransition = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) =>
    lineageOf(runId).pipe(
      Effect.flatMap(({ rootId }) => withRunTransition(`lineage:${rootId}`, effect)),
    );

  const requireNotLive = Effect.fn("DynamicWorkflowService.requireNotLive")(function* (
    runId: string,
  ) {
    if (activeRunOf(runId) !== undefined) {
      return yield* failure(
        "already-running",
        `Run ${runId} still has agents running; stop it before resuming.`,
        runId,
      );
    }
    if (drainingRuns.has(runId)) return yield* agentsStillStopping(runId);
  });

  /** 启动新一代之前调用，且须持有 lineage 锁：其他代还活着就拒绝，孤儿先收掉。 */
  const requireNoOtherGeneration = Effect.fn("DynamicWorkflowService.requireNoOtherGeneration")(
    function* (runId: string, startingRunId?: string) {
      const { rows } = yield* lineageOf(runId);
      const others = rows.filter((row) => row.runId !== startingRunId);
      for (const row of others) yield* requireNotLive(row.runId);
      for (const row of others) {
        if (row.status !== "running" && row.childThreads.length === 0) continue;
        if (!(yield* retireOrphanedRun(row))) return yield* agentsStillStopping(row.runId);
      }
    },
  );

  const startRun = Effect.fn("DynamicWorkflowService.startRun")(function* (input: {
    readonly shell: OrchestrationV2ThreadShell;
    readonly project: { readonly workspaceRoot: string };
    readonly prepared: PreparedScript;
    readonly runId: string;
    readonly args: unknown;
    /** 启动消息里的 +N 预算；持久化在审批 JSON 里，续跑与批准都复用它。 */
    readonly budgetTotal: number | null;
    readonly resumeOfRunId?: string | undefined;
    readonly replay: ReadonlyArray<JournalEntry>;
  }) {
    const remembered = yield* db(
      store.isApprovalRemembered({
        projectPath: input.project.workspaceRoot,
        workflowName: input.prepared.name,
        scriptDigest: input.prepared.digest,
      }),
    );
    const ultracode = ultracodeOptionSelected(input.shell.modelSelection);
    // 3.7「Ultracode 设置」：Ultracode 开启时 Auto 免首次确认；其余模式照常询问。
    const policy = approvalPolicy({ runtimeMode: input.shell.runtimeMode, remembered, ultracode });
    const approval: DynamicWorkflowApproval = {
      name: input.prepared.name,
      description: input.prepared.description,
      projectPath: input.project.workspaceRoot,
      scriptDigest: input.prepared.digest,
      ...(input.prepared.sourcePath === undefined ? {} : { sourcePath: input.prepared.sourcePath }),
      ...(input.budgetTotal === null ? {} : { budgetTotal: input.budgetTotal }),
      phases: input.prepared.phases.map((phase) => ({
        title: phase.title,
        ...(phase.detail === undefined ? {} : { detail: phase.detail }),
        ...(phase.model === undefined ? {} : { model: phase.model }),
      })),
      canRemember: input.prepared.canRemember,
      largeRun: largeRunReminder({
        estimatedAgents: input.prepared.phases.length,
        ultracode,
      }),
    };
    const now = isoNow();
    const status: DynamicWorkflowRunStatus = policy === "ask" ? "awaiting_approval" : "running";
    const row: DynamicWorkflowRunRow = {
      runId: input.runId,
      parentThreadId: input.shell.id,
      projectPath: input.project.workspaceRoot,
      name: input.prepared.name,
      scriptPath: input.prepared.scriptPath,
      scriptDigest: input.prepared.digest,
      script: input.prepared.source,
      args: input.args ?? null,
      status,
      approvalRequired: policy === "ask",
      approval,
      approvalState: policy === "ask" ? "pending" : "none",
      resumeOfRunId: input.resumeOfRunId,
      result: undefined,
      error: undefined,
      childThreads: [],
      createdAt: now,
      startedAt: undefined,
      endedAt: undefined,
      updatedAt: now,
    };
    yield* db(store.insertRun(row));
    const projector = new WorkflowProjector({
      transport: projectionTransport,
      run: {
        runId: input.runId,
        subagentId: subagentIdForRun(input.runId),
        parentThreadId: input.shell.id,
        name: input.prepared.name,
        scriptPath: input.prepared.scriptPath,
        driver: yield* driverOf(input.shell.id, input.shell.activeProviderThreadId),
        providerInstanceId: input.shell.providerInstanceId,
        createdAt: Date.parse(now),
      },
      phases: input.prepared.phases,
    });
    liveProjectors.set(input.runId, projector);
    projector.setStatus(status);
    if (policy === "ask") {
      return {
        runId: input.runId,
        status,
        scriptPath: input.prepared.scriptPath,
        approval,
      } satisfies DynamicWorkflowStartResult;
    }
    const registered = Deferred.makeUnsafe<void>();
    yield* execute(input.shell, row, input.replay, projector, input.budgetTotal, registered).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Dynamic workflow run ended abnormally", { runId: input.runId, cause }),
      ),
      Effect.forkIn(scope),
    );
    yield* Deferred.await(registered);
    return {
      runId: input.runId,
      status,
      scriptPath: input.prepared.scriptPath,
    } satisfies DynamicWorkflowStartResult;
  });

  const execute = Effect.fn("DynamicWorkflowService.execute")(function* (
    shell: OrchestrationV2ThreadShell,
    row: DynamicWorkflowRunRow,
    replay: ReadonlyArray<JournalEntry>,
    projector: WorkflowProjector,
    budgetTotal: number | null,
    registered: Deferred.Deferred<void> | undefined,
  ) {
    const stopped = Deferred.makeUnsafe<void>();
    const childThreads = new Set<string>();
    // 未收尾的 agent() 调用（主端口与重跑端口都算）。端口 Promise 要等中断后的子回合真正
    // 结束（agentPort 的有界等待）才 resolve，所以 Stop 等它归零再报 stopped：运行时对停止的
    // 运行跳过调度器排空，不 join 的话 resume 会在旧代理仍在中断时启动新一代代理。
    let inflightAgents = 0;
    const agentGate = makeAgentGate(computeDefaultConcurrency());
    const agentCallBudget = makeAgentCallBudget();
    const agentIdleWaiters: Array<() => void> = [];
    const notifyIfAgentsIdle = (): void => {
      if (inflightAgents !== 0) return;
      for (const resolve of agentIdleWaiters.splice(0)) resolve();
    };
    const waitForAgentsIdle = (): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (inflightAgents === 0) return Effect.void;
        return Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              // 在同一个同步片段里复查并登记，端口刚好归零时不会丢掉唤醒。
              if (inflightAgents === 0) resolve();
              else agentIdleWaiters.push(resolve);
            }),
        );
      });
    const trackAgentPort = (
      port: AgentPort,
      options: { readonly reserveCall: boolean },
    ): AgentPort => ({
      agent: async (request) => {
        inflightAgents += 1;
        try {
          // 调度器的容量只覆盖它自己启动的调用；主端口与重跑端口共用一个闸门。
          if (!(await agentGate.acquire(request.signal))) {
            return { status: "null", reason: "workflow run stopped" };
          }
          try {
            // 重跑在受理时已经取过号；主端口在这里取号，两者共享同一个 1000 次上限。
            if (options.reserveCall && !agentCallBudget.take()) {
              return {
                status: "error",
                message: `agent() call limit exceeded: a run may start at most ${MAX_AGENT_CALLS_PER_RUN} agent turns.`,
              };
            }
            return await port.agent(request);
          } finally {
            agentGate.release();
          }
        } finally {
          inflightAgents = Math.max(0, inflightAgents - 1);
          notifyIfAgentsIdle();
        }
      },
    });
    // Register before the first yield so a Stop that lands between start returning and the
    // runtime starting still reaches it instead of being recorded against a run nobody stops.
    let stopRequested = false;
    let stopRuntime: (() => void) | undefined;
    // User pause is separate from the usage-limit gate's own pause: only the former is offered
    // back to clients as "Resume", and only it sets the projection's paused flag.
    let userPaused = false;
    // 在飞代理的纠正/停滞/用量上限重试在暂停期间等在这里；Resume 或 Stop 放行。
    const pauseWaiters = new Set<() => void>();
    const releasePauseWaiters = (): void => {
      for (const resolve of pauseWaiters) resolve();
      pauseWaiters.clear();
    };
    const runtimeRef: { current?: RuntimeRun } = {};
    const restartAborts = new Set<AbortController>();
    // 重跑结果按日志 seq 记账，等运行时写完最终日志后再落库，避免被原来的 stopped 覆盖。
    const restartOutcomes = new Map<number, AgentOutcome>();
    // 每个重跑端口用自己的键命名空间：端口内序号从 1 重新开始，沿用主端口会撞上首批键。
    let restartPortCount = 0;
    // 运行时里的 agent() 调用：排队中也算占用并发预算，所以用日志里未结算的条目计数，
    // 而不是只看投影里已经 running 的行。重跑不在运行时调度器内，单独预留名额。
    const liveAgentEntries = new Set<number>();
    let restartInFlight = 0;
    const controlRef: {
      current?: {
        stopAgent: (input: DynamicWorkflowAgentControlInput) => Effect.Effect<AgentControlOutcome>;
        restartAgent: (
          input: DynamicWorkflowAgentControlInput,
        ) => Effect.Effect<AgentControlOutcome>;
      };
    } = {};
    const noLiveControl = (detail: string): AgentControlOutcome => ({
      ok: false,
      reason: "not-running",
      detail,
    });
    registerActiveRun({
      runId: row.runId,
      parentThreadId: row.parentThreadId,
      subagentId: subagentIdForRun(row.runId),
      childThreads,
      stop: () => {
        stopRequested = true;
        stopRuntime?.();
        for (const controller of restartAborts) controller.abort();
        restartAborts.clear();
        userPaused = false;
        releasePauseWaiters();
        projector.setPaused(false);
      },
      pause: () => {
        userPaused = true;
        runtimeRef.current?.pause();
        projector.setPaused(true);
      },
      resume: () => {
        userPaused = false;
        runtimeRef.current?.resume();
        releasePauseWaiters();
        projector.setPaused(false);
      },
      isPaused: () => userPaused,
      stopAgent: (input) =>
        controlRef.current?.stopAgent(input) ??
        Effect.succeed(noLiveControl(`Run ${row.runId} has no live runtime.`)),
      restartAgent: (input) =>
        controlRef.current?.restartAgent(input) ??
        Effect.succeed(noLiveControl(`Run ${row.runId} has no live runtime.`)),
      stopped: Deferred.await(stopped),
    });
    const cleanup = Effect.gen(function* () {
      for (const controller of restartAborts) controller.abort();
      restartAborts.clear();
      beginningApprovals.delete(row.runId);
      liveProjectors.delete(row.runId);
      waitingForResets.delete(row.runId);
      unregisterActiveRun(row.runId);
      if (registered !== undefined) {
        yield* Deferred.succeed(registered, undefined).pipe(Effect.ignore);
      }
      yield* Deferred.succeed(stopped, undefined).pipe(Effect.ignore);
    });
    return yield* Effect.gen(function* () {
      if (registered !== undefined) {
        yield* Deferred.succeed(registered, undefined).pipe(Effect.ignore);
      }
      const latest = yield* db(store.readRun(row.runId));
      if (
        Option.isSome(latest) &&
        (latest.value.status === "stopped" || latest.value.status === "denied")
      ) {
        projector.setStatus("stopped");
        liveProjectors.delete(row.runId);
        waitingForResets.delete(row.runId);
        beginningApprovals.delete(row.runId);
        unregisterActiveRun(row.runId);
        yield* Deferred.succeed(stopped, undefined).pipe(Effect.ignore);
        return;
      }
      if (row.status === "awaiting_approval") {
        yield* db(
          store.updateRun({
            runId: row.runId,
            status: "running",
            approvalState: "approved",
            startedAt: isoNow(),
            childThreads: [],
          }),
        );
      } else if (row.startedAt === undefined) {
        yield* db(store.updateRun({ runId: row.runId, startedAt: isoNow() }));
      }
      projector.setStatus("running");
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const configured = currentSettings?.providerInstances?.[shell.providerInstanceId];
      const declaredByInstance = readPromptCacheDeclaration(configured);
      let promptCacheDeclaration = declaredByInstance;
      if (promptCacheDeclaration === undefined) {
        const catalog = yield* providers.getProviders.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<unknown>),
        );
        const provider = catalog.find(
          (candidate) =>
            typeof candidate === "object" &&
            candidate !== null &&
            (candidate as { readonly instanceId?: unknown }).instanceId ===
              shell.providerInstanceId,
        );
        promptCacheDeclaration = readPromptCacheDeclaration(provider);
      }
      const stagger = new StaggerGate({
        enabled: driverSupportsPromptCache(promptCacheDeclaration),
      });
      let usagePaused = false;
      const usageLimitGate = new UsageLimitGate({
        onWait: (resetAtMs) => {
          waitingForResets.set(row.runId, resetAtMs);
          projector.note(
            `Waiting for the provider's usage limit to reset at ${DateTime.formatIso(DateTime.makeUnsafe(resetAtMs))}.`,
          );
          if (!usagePaused) {
            usagePaused = true;
            runtimeRef.current?.pause();
          }
        },
        onResume: () => {
          waitingForResets.delete(row.runId);
          projector.note("The usage limit reset; continuing.");
          if (usagePaused) {
            usagePaused = false;
            releaseUsageLimitPause({ userPaused, runtime: runtimeRef.current });
          }
        },
      });
      const stallProbe = (turn: StartedTurn) => {
        let lastActivityAt: number | undefined;
        return threads
          .getThreadRecords(ThreadId.make(turn.threadId), ["turnItems"], {
            turnItemRunId: turn.turnId as RunId,
          })
          .pipe(
            Effect.map((records) => {
              let activityAt = 0;
              let waitingOnTool = false;
              for (const item of records.turnItems) {
                const updatedAt = DateTime.toEpochMillis(item.updatedAt);
                if (updatedAt > activityAt) activityAt = updatedAt;
                if (
                  TOOL_TURN_ITEM_TYPES.has(item.type) &&
                  (item.status === "pending" ||
                    item.status === "running" ||
                    item.status === "waiting")
                ) {
                  waitingOnTool = true;
                }
              }
              const activity = lastActivityAt === undefined || activityAt > lastActivityAt;
              lastActivityAt = Math.max(lastActivityAt ?? 0, activityAt);
              return { activity, waitingOnTool };
            }),
            Effect.catchCause(() => Effect.succeed({ activity: true, waitingOnTool: false })),
          );
      };
      const usageLimitDetect = Effect.fn("DynamicWorkflowService.usageLimitDetect")(function* (
        turn: StartedTurn,
      ) {
        const childShell = yield* threads
          .getThreadShell(ThreadId.make(turn.threadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (childShell === null || childShell.lastErrorClass !== "usage_limit") return undefined;
        if (childShell.latestRunId === null || String(childShell.latestRunId) !== turn.turnId) {
          return undefined;
        }
        yield* disarmLimitRecovery(childShell, turn.turnId).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not turn off usage-limit recovery for a workflow's agent", {
              runId: row.runId,
              threadId: turn.threadId,
              cause,
            }),
          ),
        );
        return {
          resetAt: childShell.usageLimitResetAt ?? null,
        } satisfies UsageLimitFailure;
      });
      let childThreadsWrite: Promise<void> = Promise.resolve();
      const persistChildThreadsSnapshot = (snapshot: ReadonlyArray<string>) =>
        new Promise<void>((resolve) => {
          runFork(
            store
              .updateRun({ runId: row.runId, childThreads: snapshot })
              .pipe(Effect.ignoreCause, Effect.ensuring(Effect.sync(() => resolve()))),
          );
        });
      const persistChildThreads = () => {
        const snapshot = [...childThreads];
        childThreadsWrite = childThreadsWrite.then(() => persistChildThreadsSnapshot(snapshot));
      };
      const drainChildThreadsWrites = () => Effect.promise(() => childThreadsWrite);
      const childStarted = (threadId: string) => {
        childThreads.add(threadId);
        persistChildThreads();
      };
      const childEnded = (threadId: string) => {
        childThreads.delete(threadId);
        persistChildThreads();
      };
      /** 运行时把预算置为 null 时也会经 onLog 送同一句旁白；末尾不再重复。 */
      let budgetNoteEmitted = false;
      const basePortOptions = {
        agents,
        runId: row.runId,
        runName: row.name,
        projectId: shell.projectId,
        parentThreadId: row.parentThreadId,
        ...(shell.linkOrigin !== undefined && isLinkWork(shell)
          ? { link: { origin: shell.linkOrigin, caller: { threadId: shell.id } } }
          : {}),
        runtimeMode: shell.runtimeMode,
        // `isolation: "worktree"` 从发起线程的分支起步；没有分支时端口退回 HEAD。
        branch: shell.branch,
        model: {
          instanceId: shell.modelSelection.instanceId,
          model: shell.modelSelection.model,
          ...(shell.modelSelection.options === undefined
            ? {}
            : { options: shell.modelSelection.options }),
        },
        // 3.7 `opts.effort`：按目标模型声明的描述符决定是否下发；目录读不到就视为未声明。
        modelCatalog: {
          optionDescriptors: (model: AgentModel) =>
            providers.getProviders.pipe(
              Effect.map((catalog) => {
                const provider = catalog.find(
                  (candidate) => candidate.instanceId === model.instanceId,
                );
                if (provider === undefined) return undefined;
                const entries = [
                  ...provider.models,
                  ...(provider.workspaceSnapshots ?? []).flatMap(
                    (snapshot) => snapshot.models ?? [],
                  ),
                ];
                return entries.find(
                  (entry) =>
                    entry.slug === model.model || entry.aliases?.includes(model.model) === true,
                )?.capabilities?.optionDescriptors;
              }),
              Effect.orElseSucceed(() => undefined),
            ),
        },
        // 3.7「代理类型」：先找线程工作目录里的 `.claude/agents`，再退回项目根。
        agentTypes: agentTypesFor([
          ...new Set([workingDirectoryOf(shell, row.projectPath), row.projectPath]),
        ]),
        stagger,
        stall: { probe: stallProbe },
        usageLimit: { gate: usageLimitGate, detect: usageLimitDetect },
        // 暂停只挡“新回合”：已在跑的回合照常收尾，但纠正/重试必须等 Resume。
        pause: {
          isPaused: () => userPaused,
          waitForResume: () =>
            userPaused
              ? Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      pauseWaiters.add(resolve);
                    }),
                )
              : Effect.void,
        },
        hooks: {
          childStarted: (threadId: string, turnId: string, request: AgentRequest) => {
            childStarted(threadId);
            projector.attachThread(
              { prompt: request.prompt, options: request.options },
              ThreadId.make(threadId),
              turnId,
            );
          },
          childEnded: (threadId: string) => childEnded(threadId),
          note: (message: string) => projector.note(message),
        },
      };
      const agentPort = trackAgentPort(makeAgentPort(basePortOptions), { reserveCall: true });
      // 单代理控制只作用于本进程里活着的运行；未知下标/线程一律失败关闭。
      const controlIndex = (input: DynamicWorkflowAgentControlInput): number | undefined => {
        const byIndex = input.agentIndex;
        const byThread =
          input.childThreadId === undefined
            ? undefined
            : projector.agentIndexByThreadId(ThreadId.make(input.childThreadId));
        if (byIndex !== undefined && byThread !== undefined && byIndex !== byThread)
          return undefined;
        return byIndex ?? byThread;
      };
      const stopAgentControl = Effect.fn("DynamicWorkflowService.stopAgentControl")(function* (
        input: DynamicWorkflowAgentControlInput,
      ) {
        const index = controlIndex(input);
        if (index === undefined) {
          return {
            ok: false as const,
            reason: "unknown-agent" as const,
            detail: "No agent of this run matches that index or child thread.",
          };
        }
        const agent = projector.agentControlAt(index);
        if (agent === undefined) {
          return {
            ok: false as const,
            reason: "unknown-agent" as const,
            detail: `Run ${row.runId} has no agent at index ${index}.`,
          };
        }
        if (agent.status !== "running") {
          return {
            ok: false as const,
            reason: "agent-state" as const,
            detail: `Agent ${index} is ${agent.status}; only a running agent can be stopped.`,
          };
        }
        if (agent.threadId === undefined) {
          return {
            ok: false as const,
            reason: "not-running" as const,
            detail: `Agent ${index} has no live child thread yet.`,
          };
        }
        const ending = yield* agents
          .interrupt({
            threadId: String(agent.threadId),
            ...(agent.turnId === undefined ? {} : { turnId: agent.turnId }),
          })
          .pipe(
            Effect.retry({ times: 2 }),
            Effect.orElseSucceed(() => "ended" as const),
          );
        if (ending === "stopped") {
          projector.note(`Agent ${agent.label} was stopped by request.`);
        }
        return { ok: true as const };
      });
      const restartAgentControl = (
        input: DynamicWorkflowAgentControlInput,
      ): Effect.Effect<AgentControlOutcome> =>
        Effect.sync(() => {
          const index = controlIndex(input);
          if (index === undefined) {
            return {
              ok: false as const,
              reason: "unknown-agent" as const,
              detail: "No agent of this run matches that index or child thread.",
            };
          }
          const agent = projector.agentControlAt(index);
          if (agent === undefined) {
            return {
              ok: false as const,
              reason: "unknown-agent" as const,
              detail: `Run ${row.runId} has no agent at index ${index}.`,
            };
          }
          if (agent.status !== "failed" && agent.status !== "stopped") {
            return {
              ok: false as const,
              reason: "agent-state" as const,
              detail: `Agent ${index} is ${agent.status}; only a failed or stopped agent can be restarted.`,
            };
          }
          // A restart runs outside the runtime scheduler (it reuses the same port), so these gates
          // keep it inside the run's invariants: stopped and paused runs start no new agent, the
          // concurrency cap counts every running row, and an exhausted budget mints no more spend.
          if (stopRequested) {
            return {
              ok: false as const,
              reason: "agent-state" as const,
              detail: `Run ${row.runId} is stopping; no agent can restart.`,
            };
          }
          if (userPaused) {
            return {
              ok: false as const,
              reason: "agent-state" as const,
              detail: `Run ${row.runId} is paused; resume it before restarting an agent.`,
            };
          }
          // 运行时的调度器同时容纳 running 与排队中的 agent()；重跑插在调度器之外，
          // 所以只要运行中的日志条目（含排队）已占满并发，就不能再起一个。
          const concurrency = computeDefaultConcurrency();
          const activeAgents = liveAgentEntries.size + restartInFlight;
          if (activeAgents >= concurrency) {
            return {
              ok: false as const,
              reason: "agent-state" as const,
              detail: `Agent ${index} cannot restart: the run already has ${activeAgents} agents started or queued (limit ${concurrency}).`,
            };
          }
          // 重跑与主端口共享同一个 1000 次总预算；受理时同步占号，主端口不能再绕开。
          if (agentCallBudget.used >= MAX_AGENT_CALLS_PER_RUN) {
            return {
              ok: false as const,
              reason: "agent-state" as const,
              detail: `Agent ${index} cannot restart: the run already started ${agentCallBudget.used} agent turns (limit ${MAX_AGENT_CALLS_PER_RUN}).`,
            };
          }
          if (budgetTotal !== null && projector.snapshot().totalTokens >= budgetTotal) {
            return {
              ok: false as const,
              reason: "agent-state" as const,
              detail: `Agent ${index} cannot restart: the run's ${budgetTotal} token budget is exhausted.`,
            };
          }
          if (!projector.restartAgentAt(index)) {
            return {
              ok: false as const,
              reason: "unknown-agent" as const,
              detail: `Run ${row.runId} has no agent at index ${index}.`,
            };
          }
          // 预留名额必须在同一个同步片段里完成，两个并发 restart 才不会都看到空闲槽位。
          restartInFlight += 1;
          // 上面的 used 检查与本行之间没有挂起点；取号一定成功，重跑端口不再重复取号。
          agentCallBudget.take();
          projector.note(`Agent ${agent.label} was restarted by request.`);
          const controller = new AbortController();
          restartAborts.add(controller);
          // 用同一份提示词与选项重跑成新的子线程；脚本此前收到的 null 无法改写（运行时语义冻结）。
          const restartPort = trackAgentPort(
            makeAgentPort({
              ...basePortOptions,
              keyNamespace: `restart-${(restartPortCount += 1)}`,
              hooks: {
                ...basePortOptions.hooks,
                childStarted: (threadId: string, turnId: string) => {
                  childStarted(threadId);
                  projector.attachThreadAt(index, ThreadId.make(threadId), turnId);
                },
                childEnded: (threadId: string) => childEnded(threadId),
              },
            }),
            { reserveCall: false },
          );
          const request: AgentRequest = {
            prompt: agent.prompt,
            options: agent.options,
            line: agent.line,
            signal: controller.signal,
          };
          void runFork(
            Effect.result(
              Effect.tryPromise({
                try: () => restartPort.agent(request),
                catch: (error) => explain(error),
              }),
            ).pipe(
              Effect.flatMap((settled) =>
                Effect.sync(() => {
                  const outcome: AgentOutcome = Result.isSuccess(settled)
                    ? settled.success
                    : { status: "error", message: settled.failure };
                  projector.finishAgentAt(index, outcome);
                  // 重跑发生在脚本的 agent() 之外；它的花费同样属于本次运行，必须进入预算账本，
                  // 否则脚本后续 agent() 仍按偏低的 spent 判断并越过 +N 上限（I36）。
                  runtimeRef.current?.recordUsage(outcome.usage);
                  const seq = projector.agentJournalSeqAt(index);
                  if (seq !== undefined) restartOutcomes.set(seq, outcome);
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  restartInFlight = Math.max(0, restartInFlight - 1);
                  restartAborts.delete(controller);
                }),
              ),
              Effect.ignore,
            ),
          );
          return { ok: true as const };
        });
      controlRef.current = {
        stopAgent: (input) => stopAgentControl(input),
        restartAgent: (input) => restartAgentControl(input),
      };
      // 嵌套 workflow(ref) 与按名称启动共用同一批保存位置；缺失时运行时会给出一条明确的失败，
      // 而不是让每次嵌套调用都以 "requires a loadWorkflow loader" 内部错误失败。
      const nestedLocations = yield* savedLocationsFor(
        row.projectPath,
        workingDirectoryOf(shell, row.projectPath),
      );
      // 嵌套 workflow("deep-research") 与按名称启动走同一套能力门禁：脚本不能绕过菜单的检查。
      const webSearchFacts = yield* providerFactsForShell(shell);
      const webSearchAvailable = driverSupportsWebSearch(
        webSearchFacts.driver,
        webSearchFacts.config,
      );
      const started = yield* Effect.try({
        try: () =>
          startWorkflow({
            script: row.script,
            args: (row.args ?? null) as JsonValue,
            filename: row.scriptPath,
            agentPort,
            runId: row.runId,
            replayJournal: replay,
            budgetTotal,
            loadWorkflow: {
              load: async (ref) => {
                const builtin = builtinWorkflowSource(ref);
                if (builtin !== undefined) {
                  if (isBuiltinWorkflowName(ref) && !webSearchAvailable) {
                    throw new Error(
                      `The ${ref} command needs a provider with a web-search tool; this thread's provider does not have one.`,
                    );
                  }
                  return { script: builtin.source, filename: builtin.scriptPath };
                }
                const saved = await loadSavedWorkflow({ name: ref, locations: nestedLocations });
                return { script: saved.source, filename: saved.path };
              },
            },
            hooks: {
              onPhase: (event) => projector.phase(event.title),
              onLog: (event) => {
                // 运行时在确认端点不上报用量后把 budget.total 改成 null 并送出这句旁白。
                if (budgetTotal !== null && event.message === budgetNotAppliedNote(budgetTotal)) {
                  budgetNoteEmitted = true;
                }
                projector.note(event.message);
              },
              onAgentStart: (event) => projector.agentStart(event),
              onAgentEnd: (event) => projector.agentEnd(event),
              onJournal: (entry) => {
                if (entry.kind === "agent") {
                  if (entry.status === "started") liveAgentEntries.add(entry.seq);
                  else liveAgentEntries.delete(entry.seq);
                }
                const contract = toJournalContract(entry);
                projector.recordAgentJournal({
                  ...contract,
                  ...(entry.replayed === true ? { replayed: true } : {}),
                });
                void runFork(store.upsertJournalEntry(row.runId, contract).pipe(Effect.ignore));
              },
              onLifecycle: (state) => {
                const status = lifecycleStatus(state);
                if (status !== undefined) projector.setStatus(status);
              },
              onUnhandledRejection: (message) => projector.note(message),
            },
          }),
        catch: (error) => explain(error),
      }).pipe(Effect.result);
      if (Result.isFailure(started)) {
        yield* drainChildThreadsWrites();
        yield* db(
          store.updateRun({
            runId: row.runId,
            status: "failed",
            error: started.failure,
            endedAt: isoNow(),
            childThreads: [],
          }),
        );
        projector.setResult(undefined, started.failure);
        projector.setStatus("failed");
        liveProjectors.delete(row.runId);
        waitingForResets.delete(row.runId);
        beginningApprovals.delete(row.runId);
        unregisterActiveRun(row.runId);
        yield* Deferred.succeed(stopped, undefined).pipe(Effect.ignore);
        return;
      }
      const run = started.success;
      runtimeRef.current = run;
      stopRuntime = () => run.stop();
      if (userPaused) run.pause();
      if (stopRequested) run.stop();
      projector.setPaused(userPaused);
      {
        const result = yield* Effect.tryPromise({
          try: () => run.result,
          catch: (error) => failure("unsupported", explain(error), row.runId),
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed<DynamicWorkflowRunResult>({
              runId: row.runId,
              status: "failed",
              meta: null,
              error: { name: "Error", message: error.message },
              journal: [],
              agentCalls: 0,
              unhandledRejections: [],
            }),
          ),
        );
        // A stopped run never drains the scheduler, so its agent ports may still be dispatching
        // interrupts. Join them (bounded) before the row becomes terminal: `stopped` then means
        // no old-generation agent is settling, so resume cannot overlap the previous generation.
        for (const controller of restartAborts) controller.abort();
        restartAborts.clear();
        const idle = yield* waitForAgentsIdle().pipe(Effect.timeoutOption(Duration.seconds(5)));
        // 超时说明子回合还活着：终态行可以写，但运行 id 留在 drainingRuns 里，直到端口真的归零。
        if (Option.isNone(idle)) {
          drainingRuns.add(row.runId);
          yield* waitForAgentsIdle().pipe(
            Effect.ensuring(Effect.sync(() => drainingRuns.delete(row.runId))),
            Effect.forkIn(scope),
          );
        }
        yield* Effect.forEach(result.journal, (entry) =>
          store
            .upsertJournalEntry(row.runId, toJournalContract(entry))
            .pipe(Effect.orDie, Effect.ignore),
        );
        // A person's restart replaces the original stopped/failed call in the archive.
        yield* Effect.forEach(
          [...restartOutcomes],
          ([seq, outcome]) =>
            store
              .updateJournalOutcome({
                runId: row.runId,
                seq,
                ...(outcome.status === "ok"
                  ? { status: "completed" as const, outcome: "ok" as const, result: outcome.value }
                  : outcome.status === "null"
                    ? {
                        status: "completed" as const,
                        outcome: "null" as const,
                        ...(outcome.reason === undefined ? {} : { nullReason: outcome.reason }),
                      }
                    : { status: "failed" as const, error: outcome.message }),
                ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
              })
              .pipe(Effect.orDie),
          { discard: true },
        );
        const status: DynamicWorkflowRunStatus =
          result.status === "completed"
            ? "completed"
            : result.status === "stopped"
              ? "stopped"
              : "failed";
        const errorText =
          result.error === undefined ? undefined : `${result.error.name}: ${result.error.message}`;
        if (
          budgetTotal !== null &&
          !budgetNoteEmitted &&
          !result.journal.some((entry) => entry.usage !== undefined)
        ) {
          projector.note(budgetNotAppliedNote(budgetTotal));
        }
        // childThreads 只由 persistChildThreads 写：没确认停下的子线程要留在终态行上，供 stop/resume 再收。
        yield* drainChildThreadsWrites();
        yield* db(
          store.updateRun({
            runId: row.runId,
            status,
            endedAt: isoNow(),
            ...(result.status === "completed" && result.value !== undefined
              ? { result: result.value }
              : {}),
            ...(errorText === undefined ? {} : { error: errorText }),
          }),
        );
        projector.setResult(
          result.status === "completed" && result.value !== undefined
            ? encodeJson(result.value)
            : undefined,
          errorText,
        );
        projector.setStatus(status);
        if (result.status !== "stopped") {
          const envelope = resultEnvelope({
            runId: row.runId,
            name: row.name,
            status,
            result: result.value,
            error: errorText,
          });
          const liveShell = yield* threads
            .getThreadShell(row.parentThreadId as ThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (liveShell !== null && liveShell.deletedAt === null) {
            yield* threads
              .sendToThread({
                projectId: liveShell.projectId,
                commandId: CommandId.make(`dynamic-workflow:${row.runId}:done`),
                threadId: liveShell.id,
                messageId: MessageId.make(`dynamic-workflow:${row.runId}:done`),
                text: envelope.text,
                attachments: [],
                mode: "queue",
                createdBy: "system",
                creationSource: "server",
              })
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not wake the thread that started a dynamic workflow", {
                    runId: row.runId,
                    cause,
                  }),
                ),
              );
          }
        }
      }
    }).pipe(Effect.ensuring(cleanup));
  });

  /**
   * 启动消息里的 +N 预算：从最新往前扫描最近一组未结算人类用户消息，遇到已结算边界即停；
   * 调用方在续跑/批准时优先复用行里持久化的 budgetTotal。
   */
  const budgetForThread = (threadId: string) =>
    threads
      .getThreadRecords(ThreadId.make(threadId), ["messages", "runs"], {
        messageRoles: ["user", "assistant"],
      })
      .pipe(
        Effect.map((records) =>
          budgetTotalForUnsettledMessages(records.messages ?? [], records.runs ?? []),
        ),
        Effect.orElseSucceed(() => null),
      );

  const start = Effect.fn("DynamicWorkflowService.start")(function* (
    input: DynamicWorkflowStartInput,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError((error) => failure("disabled", explain(error))),
    );
    if (!current.workflowsEnabled) {
      return yield* failure(
        "disabled",
        "Dynamic workflows are off on this server. Turn on Settings → Labs → Workflows.",
      );
    }
    const shell = yield* shellOf(input.parentThreadId);
    if (input.name !== undefined && isBuiltinWorkflowName(input.name)) {
      const facts = yield* providerFactsForShell(shell);
      if (!driverSupportsWebSearch(facts.driver, facts.config)) {
        // 失败关闭：能力名单外的驱动按名称也起不了内置命令，不给菜单之外的绕过路径。
        return yield* failure(
          "disabled",
          `The ${input.name} command needs a provider with a web-search tool; this thread's provider does not have one.`,
        );
      }
    }
    const project = yield* projectOf(shell);
    yield* ensureDirectory(managedRoot);
    const runId = NodeCrypto.randomUUID();
    const savedLocations = yield* savedLocationsFor(
      project.workspaceRoot,
      workingDirectoryOf(shell, project.workspaceRoot),
    );
    const prepared = yield* prepareScript({
      credentials: {
        managedRoot,
        runId,
        roots: rootsOf(shell, project.workspaceRoot),
        savedLocations,
      },
      script: input.script,
      scriptPath: input.scriptPath,
      name: input.name,
      named: input.name !== undefined,
    });
    return yield* startRun({
      shell,
      project,
      prepared,
      runId,
      args: input.args,
      budgetTotal: yield* budgetForThread(shell.id),
      replay: [],
    });
  });

  const approve = Effect.fn("DynamicWorkflowService.approve")(function* (input: {
    readonly runId: string;
    readonly remember?: boolean | undefined;
  }) {
    return yield* withRunTransition(
      input.runId,
      Effect.gen(function* () {
        const row = yield* db(store.readRun(input.runId));
        if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
        if (row.value.status !== "awaiting_approval" || row.value.approval === undefined) {
          return yield* failure(
            "approval-not-pending",
            `Run ${input.runId} is ${row.value.status}; nothing to approve.`,
            input.runId,
          );
        }
        const shell = yield* shellOf(row.value.parentThreadId as ThreadId);
        yield* requireWebSearchForBuiltin(row.value, shell);
        if (row.value.resumeOfRunId !== undefined) {
          yield* requireNoOtherGeneration(input.runId, input.runId);
        }
        // Auto asks only the first time: approving there is itself the remembered licence (I33).
        if (
          (input.remember === true || shell.runtimeMode === "auto") &&
          row.value.approval.canRemember
        ) {
          yield* db(
            store.rememberApproval({
              projectPath: row.value.projectPath,
              workflowName: row.value.name,
              scriptDigest: row.value.scriptDigest,
            }),
          );
        }
        // 批准的是启动时那一份提示词；预算随审批 JSON 持久化，缺失即按无上限，不回退读最新消息。
        const storedBudget = row.value.approval?.budgetTotal;
        const budgetTotal =
          storedBudget !== undefined && Number.isFinite(storedBudget) && storedBudget >= 0
            ? storedBudget
            : null;
        // 续跑前缀一律从 resumeOfRunId 的持久化日志重建：进程重启后内存里没有待审批的重放，
        // 但归档还在。新运行（无 resumeOfRunId）没有前缀可重放。读取放在占用运行 id 之前，
        // 占用与 fork 之间不再有挂起点。
        const replay =
          row.value.resumeOfRunId === undefined
            ? []
            : ((yield* db(
                store.readJournal(row.value.resumeOfRunId),
              )) as ReadonlyArray<JournalEntry>);
        // 行状态检查与 fork 之间有挂起点；两个并发 approve 都能读到 awaiting_approval。
        // 这里在同一个同步片段里占用运行 id，保证同一运行只 fork 一份运行时；execute 写成
        // running（或提前退出）时释放。
        if (beginningApprovals.has(input.runId)) {
          return yield* failure(
            "already-running",
            `Run ${input.runId} is already being approved.`,
            input.runId,
          );
        }
        // 投影可能还活在本进程（刚启动的待审批运行），也可能随重启消失；两种都从持久化的行取。
        const projector = yield* ensureProjectorForRow(row.value);
        const startedAt = isoNow();
        yield* db(
          store.updateRun({
            runId: input.runId,
            status: "running",
            approvalState: "approved",
            startedAt,
            childThreads: [],
          }),
        );
        const approvedRow: DynamicWorkflowRunRow = {
          ...row.value,
          status: "running",
          approvalState: "approved",
          startedAt,
          childThreads: [],
        };
        beginningApprovals.add(input.runId);
        const registered = Deferred.makeUnsafe<void>();
        yield* execute(shell, approvedRow, replay, projector, budgetTotal, registered).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Dynamic workflow run ended abnormally", {
              runId: input.runId,
              cause,
            }),
          ),
          Effect.forkIn(scope),
        );
        yield* Deferred.await(registered);
        return {
          runId: input.runId,
          status: "running" as const,
          scriptPath: row.value.scriptPath,
          ...(row.value.approval === undefined ? {} : { approval: row.value.approval }),
        };
      }).pipe((begin) => withLineageTransition(input.runId, begin)),
    );
  });

  const deny = Effect.fn("DynamicWorkflowService.deny")(function* (input: {
    readonly runId: string;
  }) {
    return yield* withRunTransition(
      input.runId,
      Effect.gen(function* () {
        const row = yield* db(store.readRun(input.runId));
        if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
        if (row.value.status !== "awaiting_approval") {
          return yield* failure(
            "approval-not-pending",
            `Run ${input.runId} is ${row.value.status}; nothing to deny.`,
            input.runId,
          );
        }
        yield* db(
          store.updateRun({
            runId: input.runId,
            status: "denied",
            approvalState: "denied",
            endedAt: isoNow(),
          }),
        );
        const projector = yield* ensureProjectorForRow(row.value);
        projector.setStatus("denied");
        liveProjectors.delete(input.runId);
        return { runId: input.runId, status: "denied" as const, scriptPath: row.value.scriptPath };
      }),
    );
  });

  const stop = Effect.fn("DynamicWorkflowService.stop")(function* (input: {
    readonly runId: string;
  }) {
    return yield* withRunTransition(
      input.runId,
      Effect.gen(function* () {
        const row = yield* db(store.readRun(input.runId));
        if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
        if (isTerminalRunStatus(row.value.status)) {
          yield* retryUnconfirmedStop(row.value);
          return { runId: input.runId, status: row.value.status, scriptPath: row.value.scriptPath };
        }
        if (row.value.status === "awaiting_approval") {
          yield* db(store.updateRun({ runId: input.runId, status: "stopped", endedAt: isoNow() }));
          const projector = yield* ensureProjectorForRow(row.value);
          projector.setStatus("stopped");
          liveProjectors.delete(input.runId);
          return {
            runId: input.runId,
            status: "stopped" as const,
            scriptPath: row.value.scriptPath,
          };
        }
        const active = activeRunOf(input.runId);
        if (active !== undefined) {
          active.stop("stopped by request");
          yield* active.stopped;
        } else {
          yield* retireOrphanedRun(row.value);
        }
        const after = yield* db(store.readRun(input.runId));
        if (Option.isSome(after) && !isTerminalRunStatus(after.value.status)) {
          // 运行在落终态前因 SQL defect/中断退出时，活动句柄已清理但行仍是非终态；
          // Stop 在这里补写 stopped，避免归档行永远停在 running。
          yield* db(store.updateRun({ runId: input.runId, status: "stopped", endedAt: isoNow() }));
          const projector = yield* ensureProjectorForRow(after.value);
          projector.setStatus("stopped");
          liveProjectors.delete(input.runId);
          return {
            runId: input.runId,
            status: "stopped" as const,
            scriptPath: row.value.scriptPath,
          };
        }
        return {
          runId: input.runId,
          status: Option.isSome(after) ? after.value.status : ("stopped" as const),
          scriptPath: row.value.scriptPath,
        };
      }),
    );
  });

  const stopForRevokedLinks = Effect.gen(function* () {
    for (const row of yield* db(store.readUnendedRuns)) {
      // Caught per run, so one that cannot be read or stopped never keeps the others going.
      yield* callerStanding({ threadId: row.parentThreadId as ThreadId }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.flatMap((standing) =>
          standing === "revoked" ? Effect.asVoid(stop({ runId: row.runId })) : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not stop a revoked link's dynamic workflow run", {
            runId: row.runId,
            cause,
          }),
        ),
      );
    }
  });

  /** 原位暂停：保留同一个运行与同一批子线程；终止态按停止的语义直接返回现状。 */
  const pause = Effect.fn("DynamicWorkflowService.pause")(function* (input: {
    readonly runId: string;
  }) {
    const row = yield* db(store.readRun(input.runId));
    if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
    if (isTerminalRunStatus(row.value.status)) {
      return { runId: input.runId, status: row.value.status, scriptPath: row.value.scriptPath };
    }
    const active = activeRunOf(input.runId);
    if (active === undefined) {
      return yield* failure(
        "not-running",
        `Run ${input.runId} has no live runtime to pause.`,
        input.runId,
      );
    }
    active.pause();
    return { runId: input.runId, status: "running" as const, scriptPath: row.value.scriptPath };
  });

  const resumePaused = Effect.fn("DynamicWorkflowService.resumePaused")(function* (input: {
    readonly runId: string;
  }) {
    const row = yield* db(store.readRun(input.runId));
    if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
    if (isTerminalRunStatus(row.value.status)) {
      return { runId: input.runId, status: row.value.status, scriptPath: row.value.scriptPath };
    }
    const active = activeRunOf(input.runId);
    if (active === undefined) {
      return yield* failure(
        "not-running",
        `Run ${input.runId} has no live runtime to resume.`,
        input.runId,
      );
    }
    active.resume();
    return { runId: input.runId, status: "running" as const, scriptPath: row.value.scriptPath };
  });

  const stopAgent = Effect.fn("DynamicWorkflowService.stopAgent")(function* (
    input: DynamicWorkflowAgentControlInput,
  ) {
    const row = yield* db(store.readRun(input.runId));
    if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
    const active = activeRunOf(input.runId);
    if (active === undefined) {
      return yield* failure(
        "not-running",
        `Run ${input.runId} has no live runtime to control.`,
        input.runId,
      );
    }
    const outcome = yield* active.stopAgent(input);
    if (!outcome.ok) return yield* failure(outcome.reason, outcome.detail, input.runId);
    return { runId: input.runId, status: row.value.status, scriptPath: row.value.scriptPath };
  });

  /** 重跑一个已停止或失败的代理；只修复进度与结果，不回滚脚本已经看到的结果。 */
  const restartAgent = Effect.fn("DynamicWorkflowService.restartAgent")(function* (
    input: DynamicWorkflowAgentControlInput,
  ) {
    const row = yield* db(store.readRun(input.runId));
    if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
    const active = activeRunOf(input.runId);
    if (active === undefined) {
      return yield* failure(
        "not-running",
        `Run ${input.runId} has no live runtime to control.`,
        input.runId,
      );
    }
    const outcome = yield* active.restartAgent(input);
    if (!outcome.ok) return yield* failure(outcome.reason, outcome.detail, input.runId);
    return { runId: input.runId, status: row.value.status, scriptPath: row.value.scriptPath };
  });

  const resume = Effect.fn("DynamicWorkflowService.resume")(function* (
    input: DynamicWorkflowResumeInput,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError((error) => failure("disabled", explain(error))),
    );
    if (!current.workflowsEnabled) {
      return yield* failure(
        "disabled",
        "Dynamic workflows are off on this server. Turn on Settings → Labs → Workflows.",
      );
    }
    return yield* withLineageTransition(input.runId, resumeInLineage(input));
  });

  const resumeInLineage = Effect.fn("DynamicWorkflowService.resumeInLineage")(function* (
    input: DynamicWorkflowResumeInput,
  ) {
    const old = yield* db(store.readRun(input.runId));
    if (Option.isNone(old)) {
      return yield* failure("nothing-to-resume", `No run ${input.runId} is archived.`, input.runId);
    }
    yield* requireNotLive(input.runId);
    const journal = yield* db(store.readJournal(input.runId));
    if (journal.length === 0) {
      return yield* failure(
        "nothing-to-resume",
        `Run ${input.runId} has no archive to replay.`,
        input.runId,
      );
    }
    const shell = yield* shellOf(old.value.parentThreadId as ThreadId);
    yield* requireWebSearchForBuiltin(old.value, shell);
    const project = yield* projectOf(shell);
    yield* ensureDirectory(managedRoot);
    const runId = NodeCrypto.randomUUID();
    const prepared = yield* prepareScript({
      credentials: {
        managedRoot,
        runId,
        roots: rootsOf(shell, project.workspaceRoot),
        savedLocations: [],
      },
      script: input.script,
      scriptPath: input.scriptPath,
      name: undefined,
      fallbackSource: old.value.script,
      named: true,
    });
    // 续跑的预算来自原始启动消息（已随审批 JSON 落库）；只有旧记录没有该字段时才回退到
    // 线程的最新消息。来源路径同理沿用归档运行的来源。
    const storedBudget = old.value.approval?.budgetTotal;
    const budgetTotal =
      storedBudget !== undefined && Number.isFinite(storedBudget) && storedBudget >= 0
        ? storedBudget
        : null;
    const resumedPrepared: PreparedScript =
      prepared.sourcePath !== undefined || old.value.approval?.sourcePath === undefined
        ? prepared
        : { ...prepared, sourcePath: old.value.approval.sourcePath };
    // 放在全部校验之后：写错脚本的 resume 不该先把还在干活的旧代理停掉。
    yield* requireNoOtherGeneration(input.runId);
    return yield* startRun({
      shell,
      project,
      prepared: resumedPrepared,
      runId,
      args: old.value.args,
      budgetTotal,
      resumeOfRunId: old.value.runId,
      replay: journal as ReadonlyArray<JournalEntry>,
    });
  });

  const get = Effect.fn("DynamicWorkflowService.get")(function* (input: {
    readonly runId: string;
  }) {
    const row = yield* db(store.readRun(input.runId));
    if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
    return yield* detailOf(row.value);
  });

  const list = Effect.fn("DynamicWorkflowService.list")(function* (input: {
    readonly parentThreadId?: ThreadId | undefined;
  }) {
    const rows = yield* db(store.readRuns(input.parentThreadId));
    const runs = yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const journal = yield* db(store.readJournal(row.runId));
        return runOf(row, journal);
      }),
    );
    return { runs };
  });

  /** 命令菜单的数据源：项目位置优先，个人随后；关闭 Labs 时没有命令。 */
  const savedList = Effect.fn("DynamicWorkflowService.savedList")(function* (
    input: DynamicWorkflowSavedListInput,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError((error) => failure("disabled", explain(error))),
    );
    if (!current.workflowsEnabled) return { workflows: [] };
    let locations: ReadonlyArray<SavedWorkflowLocation> = [
      { directory: personalRoot, scope: "personal" },
      ...readOnlyPersonalRoots.map((directory): SavedWorkflowLocation => ({
        directory,
        scope: "personal",
        readOnly: true,
      })),
    ];
    if (input.projectId !== undefined) {
      const project = yield* projects.getById(input.projectId).pipe(
        Effect.orElseSucceed(() => Option.none()),
        Effect.map((value) => value as Option.Option<{ readonly workspaceRoot: string }>),
      );
      if (Option.isSome(project)) {
        const projectRoot = project.value.workspaceRoot;
        const requested =
          input.workingDirectory === undefined
            ? projectRoot
            : NodePath.resolve(input.workingDirectory);
        locations = yield* savedLocationsFor(
          projectRoot,
          isWithin(projectRoot, requested) ? requested : projectRoot,
        );
      }
    }
    const workflows = yield* Effect.tryPromise({
      try: () => listSavedWorkflows(locations),
      catch: savedWorkflowFailure,
    });
    // 内置名永远按内置实现解析，所以同名用户文件既不能进菜单也不能被启动；
    // 菜单与 start 用同一条规则：保留名一律隐藏，只有能力门控通过时才出现内置项。
    const available = workflows.filter((entry) => !isBuiltinWorkflowName(entry.name));
    // 内置命令与保存命令并列：只有线程的驱动声明了联网搜索工具时才出现；读不到脚本就隐藏。
    const builtin = yield* builtinEntryForThread(input.threadId);
    if (builtin === undefined) return { workflows: available };
    return { workflows: [builtin, ...available] };
  });

  /** 把一次运行的脚本保存为命令；项目级写穿符号链接会被拒绝（I34）。 */
  const save = Effect.fn("DynamicWorkflowService.save")(function* (
    input: DynamicWorkflowSaveInput,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError((error) => failure("disabled", explain(error))),
    );
    if (!current.workflowsEnabled) {
      return yield* failure(
        "disabled",
        "Dynamic workflows are off on this server. Turn on Settings → Labs → Workflows.",
      );
    }
    const row = yield* db(store.readRun(input.runId));
    if (Option.isNone(row)) return yield* failure("not-found", undefined, input.runId);
    const name = input.name ?? sanitizeSavedWorkflowName(row.value.name);
    if (isBuiltinWorkflowName(name)) {
      // 内置命令按名称解析；同名保存文件永远不会被菜单提供，也永远启动不了它。
      return yield* failure(
        "invalid-input",
        `"${name}" is reserved for the built-in workflow. Choose another name.`,
      );
    }
    let directory: string;
    if (input.scope === "project") {
      const shell = yield* threads
        .getThreadShell(row.value.parentThreadId as ThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const location = yield* Effect.tryPromise({
        try: () =>
          resolveProjectWorkflowLocation({
            workingDirectory: workingDirectoryOf(shell, row.value.projectPath),
            repoRoot: row.value.projectPath,
          }),
        catch: savedWorkflowFailure,
      });
      directory = yield* Effect.tryPromise({
        try: () => prepareProjectWorkflowDirectory(location),
        catch: savedWorkflowFailure,
      });
    } else {
      directory = yield* Effect.tryPromise({
        try: () => preparePersonalWorkflowDirectory(personalRoot),
        catch: savedWorkflowFailure,
      });
    }
    return yield* Effect.tryPromise({
      try: () =>
        saveWorkflowScript({
          name,
          source: row.value.script,
          scope: input.scope,
          directory,
        }),
      catch: savedWorkflowFailure,
    });
  });

  /**
   * stopWorkflow 的数据库兜底：进程重启后内存里没有 ActiveRun，但归档行还在。
   * 只停归属本线程的行；已终态的行也补一次投影，把滞后的卡片收口到真实终态。
   */
  const stopPersistedForSubagent: PersistedSubagentStopper = Effect.fn(
    "DynamicWorkflowService.stopPersistedRunBySubagent",
  )(function* (input) {
    const prefix = subagentIdForRun("");
    const runId =
      input.runId ??
      (input.subagentId.startsWith(prefix) ? input.subagentId.slice(prefix.length) : "");
    if (runId.length === 0) return false;
    const row = yield* db(store.readRun(runId));
    if (Option.isNone(row) || row.value.parentThreadId !== input.parentThreadId) return false;
    if (isTerminalRunStatus(row.value.status)) {
      const projector = yield* ensureProjectorForRow(row.value);
      projector.setStatus(row.value.status);
      liveProjectors.delete(runId);
      yield* retryUnconfirmedStop(row.value);
      return true;
    }
    yield* retireOrphanedRun(row.value);
    return true;
  });
  // 随 Layer scope 注销；后注册的处理器不会被旧 finalizer 误清。
  const unregisterPersistedStopper = registerPersistedSubagentStopper(stopPersistedForSubagent);
  yield* Effect.addFinalizer(() => Effect.sync(unregisterPersistedStopper));

  return DynamicWorkflowService.of({
    start,
    approve,
    deny,
    stop,
    stopForRevokedLinks,
    pause,
    resumePaused,
    stopAgent,
    restartAgent,
    resume,
    get,
    list,
    savedList,
    save,
  });
});

export const layer = Layer.effect(DynamicWorkflowService, make);

export const toRequestError = (error: DynamicWorkflowFailure): DynamicWorkflowRequestError =>
  new DynamicWorkflowRequestError({
    reason: error.reason,
    detail: error.message,
    ...(error.runId === undefined ? {} : { runId: error.runId }),
  });
