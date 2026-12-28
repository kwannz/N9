/**
 * 职责：动态 workflow 运行的持久化（运行、重放日志、已记住的许可）与进程内的活跃运行登记。
 * 边界：只依赖传入的 SqlClient 与本模块的数据形状；不执行脚本、不接触线程服务。
 * 不变量：seq 按运行单调写入；活跃登记只用于停止与卡住判断，进程重启后由数据库状态兜底。
 */
import { NodeId } from "@n9tools/contracts";
import type {
  DynamicWorkflowAgentControlInput,
  DynamicWorkflowApproval,
  DynamicWorkflowJournalEntry,
  DynamicWorkflowRunStatus,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { consentKeyOf } from "./consent.ts";

export interface DynamicWorkflowRunRow {
  readonly runId: string;
  readonly parentThreadId: string;
  readonly projectPath: string;
  readonly name: string;
  readonly scriptPath: string;
  readonly scriptDigest: string;
  readonly script: string;
  readonly args: unknown;
  readonly status: DynamicWorkflowRunStatus;
  readonly approvalRequired: boolean;
  readonly approval: DynamicWorkflowApproval | undefined;
  readonly approvalState: "none" | "pending" | "approved" | "denied";
  readonly resumeOfRunId: string | undefined;
  readonly result: unknown;
  readonly error: string | undefined;
  readonly childThreads: ReadonlyArray<string>;
  readonly createdAt: string;
  readonly startedAt: string | undefined;
  readonly endedAt: string | undefined;
  readonly updatedAt: string;
}

interface RunDbRow {
  readonly run_id: string;
  readonly parent_thread_id: string;
  readonly project_path: string;
  readonly name: string;
  readonly script_path: string;
  readonly script_digest: string;
  readonly script: string;
  readonly args_json: string;
  readonly status: DynamicWorkflowRunStatus;
  readonly approval_required: number;
  readonly approval_json: string | null;
  readonly approval_state: "none" | "pending" | "approved" | "denied";
  readonly resume_of_run_id: string | null;
  readonly result_json: string | null;
  readonly error_json: string | null;
  readonly child_threads_json: string;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly updated_at: string;
}

interface JournalDbRow {
  readonly seq: number;
  readonly group_id: number;
  readonly kind: DynamicWorkflowJournalEntry["kind"];
  readonly signature: string;
  readonly status: DynamicWorkflowJournalEntry["status"];
  readonly prompt: string | null;
  readonly options_json: string | null;
  readonly ref: string | null;
  readonly args_json: string | null;
  readonly outcome: "ok" | "null" | null;
  readonly null_reason: string | null;
  readonly result_json: string | null;
  readonly error: string | null;
  readonly usage_json: string | null;
}

const decodeJson = (text: string | null): unknown => {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const stringifyApproval = (approval: DynamicWorkflowApproval | undefined): string | null =>
  approval === undefined ? null : encodeJson(approval);

const toRunRow = (row: RunDbRow): DynamicWorkflowRunRow => ({
  runId: row.run_id,
  parentThreadId: row.parent_thread_id,
  projectPath: row.project_path,
  name: row.name,
  scriptPath: row.script_path,
  scriptDigest: row.script_digest,
  script: row.script,
  args: decodeJson(row.args_json) ?? null,
  status: row.status,
  approvalRequired: row.approval_required === 1,
  approval: decodeJson(row.approval_json) as DynamicWorkflowApproval | undefined,
  approvalState: row.approval_state,
  resumeOfRunId: row.resume_of_run_id ?? undefined,
  result: decodeJson(row.result_json),
  error: decodeJson(row.error_json) as string | undefined,
  childThreads: (decodeJson(row.child_threads_json) as string[] | undefined) ?? [],
  createdAt: row.created_at,
  startedAt: row.started_at ?? undefined,
  endedAt: row.ended_at ?? undefined,
  updatedAt: row.updated_at,
});

export interface DynamicWorkflowStore {
  readonly insertRun: (row: DynamicWorkflowRunRow) => Effect.Effect<void, SqlError.SqlError>;
  readonly updateRun: (input: {
    readonly runId: string;
    readonly status?: DynamicWorkflowRunStatus;
    readonly approvalState?: "none" | "pending" | "approved" | "denied";
    readonly result?: unknown;
    readonly error?: string;
    readonly startedAt?: string;
    readonly endedAt?: string;
    readonly childThreads?: ReadonlyArray<string>;
  }) => Effect.Effect<void, SqlError.SqlError>;
  readonly readRun: (
    runId: string,
  ) => Effect.Effect<Option.Option<DynamicWorkflowRunRow>, SqlError.SqlError>;
  readonly readRuns: (
    parentThreadId?: string,
  ) => Effect.Effect<ReadonlyArray<DynamicWorkflowRunRow>, SqlError.SqlError>;
  readonly readUnendedRuns: Effect.Effect<
    ReadonlyArray<Pick<DynamicWorkflowRunRow, "runId" | "parentThreadId">>,
    SqlError.SqlError
  >;
  readonly upsertJournalEntry: (
    runId: string,
    entry: DynamicWorkflowJournalEntry,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly readJournal: (
    runId: string,
  ) => Effect.Effect<ReadonlyArray<DynamicWorkflowJournalEntry>, SqlError.SqlError>;
  /** 单代理重跑结束后改写存档里对应调用，让完成后的归档视图与在线投影一致。 */
  readonly updateJournalOutcome: (input: {
    readonly runId: string;
    readonly seq: number;
    readonly status: "completed" | "failed";
    readonly outcome?: "ok" | "null";
    readonly result?: unknown;
    readonly nullReason?: string;
    readonly error?: string;
    readonly usage?: unknown;
  }) => Effect.Effect<void, SqlError.SqlError>;
  readonly rememberApproval: (input: {
    readonly projectPath: string;
    readonly workflowName: string;
    readonly scriptDigest: string;
  }) => Effect.Effect<void, SqlError.SqlError>;
  readonly isApprovalRemembered: (input: {
    readonly projectPath: string;
    readonly workflowName: string;
    readonly scriptDigest: string;
  }) => Effect.Effect<boolean, SqlError.SqlError>;
}

export const makeStore = (sql: SqlClient.SqlClient): DynamicWorkflowStore => ({
  insertRun: Effect.fn("DynamicWorkflowStore.insertRun")(function* (row) {
    yield* sql`
      INSERT INTO dynamic_workflow_runs (
        run_id, parent_thread_id, project_path, name, script_path, script_digest, script,
        args_json, status, approval_required, approval_json, approval_state, resume_of_run_id,
        result_json, error_json, child_threads_json, created_at, started_at, ended_at, updated_at
      ) VALUES (
        ${row.runId}, ${row.parentThreadId}, ${row.projectPath}, ${row.name}, ${row.scriptPath},
        ${row.scriptDigest}, ${row.script}, ${encodeJson(row.args ?? null)}, ${row.status},
        ${row.approvalRequired ? 1 : 0}, ${stringifyApproval(row.approval)}, ${row.approvalState},
        ${row.resumeOfRunId ?? null},
        ${row.result === undefined ? null : encodeJson(row.result)},
        ${row.error === undefined ? null : encodeJson(row.error)},
        ${encodeJson(row.childThreads)}, ${row.createdAt}, ${row.startedAt ?? null},
        ${row.endedAt ?? null}, ${row.updatedAt}
      )
    `;
  }),
  updateRun: Effect.fn("DynamicWorkflowStore.updateRun")(function* (input) {
    const now = DateTime.formatIso(yield* DateTime.now);
    if (input.status !== undefined) {
      yield* sql`UPDATE dynamic_workflow_runs SET status = ${input.status} WHERE run_id = ${input.runId}`;
    }
    if (input.approvalState !== undefined) {
      yield* sql`UPDATE dynamic_workflow_runs SET approval_state = ${input.approvalState} WHERE run_id = ${input.runId}`;
    }
    if (input.result !== undefined) {
      yield* sql`UPDATE dynamic_workflow_runs SET result_json = ${encodeJson(input.result)} WHERE run_id = ${input.runId}`;
    }
    if (input.error !== undefined) {
      yield* sql`UPDATE dynamic_workflow_runs SET error_json = ${encodeJson(input.error)} WHERE run_id = ${input.runId}`;
    }
    if (input.startedAt !== undefined) {
      yield* sql`UPDATE dynamic_workflow_runs SET started_at = ${input.startedAt} WHERE run_id = ${input.runId}`;
    }
    if (input.endedAt !== undefined) {
      yield* sql`UPDATE dynamic_workflow_runs SET ended_at = ${input.endedAt} WHERE run_id = ${input.runId}`;
    }
    if (input.childThreads !== undefined) {
      yield* sql`UPDATE dynamic_workflow_runs SET child_threads_json = ${encodeJson(input.childThreads)} WHERE run_id = ${input.runId}`;
    }
    yield* sql`UPDATE dynamic_workflow_runs SET updated_at = ${now} WHERE run_id = ${input.runId}`;
  }),
  readRun: Effect.fn("DynamicWorkflowStore.readRun")(function* (runId) {
    const rows = yield* sql<RunDbRow>`SELECT * FROM dynamic_workflow_runs WHERE run_id = ${runId}`;
    const row = rows[0];
    return row === undefined ? Option.none() : Option.some(toRunRow(row));
  }),
  readRuns: Effect.fn("DynamicWorkflowStore.readRuns")(function* (parentThreadId) {
    const rows =
      parentThreadId === undefined
        ? yield* sql<RunDbRow>`SELECT * FROM dynamic_workflow_runs ORDER BY created_at DESC`
        : yield* sql<RunDbRow>`SELECT * FROM dynamic_workflow_runs WHERE parent_thread_id = ${parentThreadId} ORDER BY created_at DESC`;
    return rows.map(toRunRow);
  }),
  readUnendedRuns: sql`
    SELECT run_id AS "runId", parent_thread_id AS "parentThreadId" FROM dynamic_workflow_runs
    WHERE status NOT IN ('completed', 'failed', 'stopped', 'denied')
  `,
  upsertJournalEntry: Effect.fn("DynamicWorkflowStore.upsertJournalEntry")(
    function* (runId, entry) {
      yield* sql`
      INSERT INTO dynamic_workflow_journal (
        run_id, seq, group_id, kind, signature, status, prompt, options_json, ref, args_json,
        outcome, null_reason, result_json, error, usage_json
      ) VALUES (
        ${runId}, ${entry.seq}, ${entry.group}, ${entry.kind}, ${entry.signature}, ${entry.status},
        ${entry.prompt ?? null},
        ${entry.options === undefined ? null : encodeJson(entry.options)},
        ${entry.ref ?? null}, ${entry.args === undefined ? null : encodeJson(entry.args)},
        ${entry.outcome ?? null}, ${entry.nullReason ?? null},
        ${entry.result === undefined ? null : encodeJson(entry.result)},
        ${entry.error ?? null}, ${entry.usage === undefined ? null : encodeJson(entry.usage)}
      )
      ON CONFLICT(run_id, seq) DO UPDATE SET
        status = excluded.status,
        prompt = COALESCE(excluded.prompt, dynamic_workflow_journal.prompt),
        options_json = COALESCE(excluded.options_json, dynamic_workflow_journal.options_json),
        ref = COALESCE(excluded.ref, dynamic_workflow_journal.ref),
        args_json = COALESCE(excluded.args_json, dynamic_workflow_journal.args_json),
        outcome = COALESCE(excluded.outcome, dynamic_workflow_journal.outcome),
        null_reason = COALESCE(excluded.null_reason, dynamic_workflow_journal.null_reason),
        result_json = COALESCE(excluded.result_json, dynamic_workflow_journal.result_json),
        error = COALESCE(excluded.error, dynamic_workflow_journal.error),
        usage_json = COALESCE(excluded.usage_json, dynamic_workflow_journal.usage_json)
    `;
    },
  ),
  updateJournalOutcome: Effect.fn("DynamicWorkflowStore.updateJournalOutcome")(function* (input) {
    yield* sql`
      UPDATE dynamic_workflow_journal SET
        status = ${input.status},
        outcome = ${input.outcome ?? null},
        result_json = ${input.result === undefined ? null : encodeJson(input.result)},
        null_reason = ${input.nullReason ?? null},
        error = ${input.error ?? null},
        usage_json = ${input.usage === undefined ? null : encodeJson(input.usage)}
      WHERE run_id = ${input.runId} AND seq = ${input.seq}
    `;
  }),
  readJournal: Effect.fn("DynamicWorkflowStore.readJournal")(function* (runId) {
    const rows = yield* sql<JournalDbRow>`
      SELECT seq, group_id, kind, signature, status, prompt, options_json, ref, args_json, outcome,
        null_reason, result_json, error, usage_json
      FROM dynamic_workflow_journal WHERE run_id = ${runId} ORDER BY seq ASC
    `;
    return rows.map((row): DynamicWorkflowJournalEntry => ({
      seq: row.seq,
      group: row.group_id,
      kind: row.kind,
      signature: row.signature,
      status: row.status,
      ...(row.prompt === null ? {} : { prompt: row.prompt }),
      ...(row.options_json === null ? {} : { options: decodeJson(row.options_json) as never }),
      ...(row.ref === null ? {} : { ref: row.ref }),
      ...(row.args_json === null ? {} : { args: decodeJson(row.args_json) as never }),
      ...(row.usage_json === null ? {} : { usage: decodeJson(row.usage_json) as never }),
      ...(row.outcome === null ? {} : { outcome: row.outcome }),
      ...(row.null_reason === null ? {} : { nullReason: row.null_reason }),
      ...(row.result_json === null ? {} : { result: decodeJson(row.result_json) as never }),
      ...(row.error === null ? {} : { error: row.error }),
    }));
  }),
  rememberApproval: Effect.fn("DynamicWorkflowStore.rememberApproval")(function* (input) {
    const approvalId = consentKeyOf({
      projectPath: input.projectPath,
      workflowName: input.workflowName,
      scriptDigest: input.scriptDigest,
    });
    const grantedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO dynamic_workflow_approvals (approval_id, project_path, workflow_name, script_digest, granted_at)
      VALUES (${approvalId}, ${input.projectPath}, ${input.workflowName}, ${input.scriptDigest}, ${grantedAt})
      ON CONFLICT(approval_id) DO NOTHING
    `;
  }),
  isApprovalRemembered: Effect.fn("DynamicWorkflowStore.isApprovalRemembered")(function* (input) {
    const rows = yield* sql<{ readonly approval_id: string }>`
      SELECT approval_id FROM dynamic_workflow_approvals
      WHERE project_path = ${input.projectPath}
        AND workflow_name = ${input.workflowName}
        AND script_digest = ${input.scriptDigest}
      LIMIT 1
    `;
    return rows.length > 0;
  }),
});

export const subagentIdForRun = (runId: string): NodeId => NodeId.make(`dynamic-workflow:${runId}`);

/** 单代理控制的结果；失败原因带出来给 RPC 层映射成可读错误。 */
export type AgentControlOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "not-running" | "unknown-agent" | "agent-state";
      readonly detail: string;
    };

/** What stopping an active run needs from the process that owns it. */
export interface ActiveRun {
  readonly runId: string;
  readonly parentThreadId: string;
  readonly subagentId: string;
  /** 已启动、尚未结束的子线程，停止时逐个中断。 */
  readonly childThreads: Set<string>;
  stop(reason: string): void;
  /** 原位暂停（不再启动排队代理）；只由人触发，与用量上限的自动暂停分开记账。 */
  pause(): void;
  /** 原位继续；不重启脚本，也不重放日志。 */
  resume(): void;
  /** 用户是否按下了暂停；自动暂停（用量上限）不算。 */
  isPaused(): boolean;
  stopAgent(input: DynamicWorkflowAgentControlInput): Effect.Effect<AgentControlOutcome>;
  /** 用同一提示词重跑一个已停止或失败的代理；脚本已经拿到的 null 不会被改写。 */
  restartAgent(input: DynamicWorkflowAgentControlInput): Effect.Effect<AgentControlOutcome>;
  /** 等到运行落库为终态、所有子线程都已停下。 */
  readonly stopped: Effect.Effect<void>;
}

const active = new Map<string, ActiveRun>();

export const registerActiveRun = (run: ActiveRun): void => {
  active.set(run.runId, run);
};

export const unregisterActiveRun = (runId: string): void => {
  active.delete(runId);
};

export const activeRunOf = (runId: string): ActiveRun | undefined => active.get(runId);

/** The run projected as this app_owned subagent of the parent thread, when it is live here. */
export const activeRunBySubagent = (
  parentThreadId: string,
  subagentId: string,
): ActiveRun | undefined => {
  for (const run of active.values()) {
    if (run.parentThreadId === parentThreadId && run.subagentId === subagentId) return run;
  }
  return undefined;
};

/**
 * 停止一个只存在于数据库里的运行（进程重启后内存里没有 ActiveRun 的情形）。
 * 处理器由 DynamicWorkflowService 在 Layer 构造时注册，避免本模块反向依赖服务层。
 */
export type PersistedSubagentStopper = (input: {
  readonly parentThreadId: string;
  readonly subagentId: string;
  readonly runId?: string;
}) => Effect.Effect<boolean>;

let persistedSubagentStopper: PersistedSubagentStopper | undefined;

/** 注册进程内处理器；返回的注销函数只在仍是自己注册的处理器时才清空。 */
export const registerPersistedSubagentStopper = (
  handler: PersistedSubagentStopper,
): (() => void) => {
  persistedSubagentStopper = handler;
  return () => {
    if (persistedSubagentStopper === handler) persistedSubagentStopper = undefined;
  };
};

/** 未注册处理器时返回 false，调用方据此报 not-running。 */
export const stopPersistedRunBySubagent = (input: {
  readonly parentThreadId: string;
  readonly subagentId: string;
  readonly runId?: string;
}): Effect.Effect<boolean> =>
  persistedSubagentStopper === undefined ? Effect.succeed(false) : persistedSubagentStopper(input);
