// 职责：房间任务账本与 Needs-you 决策卡的前端状态 Hook：按 environmentId+roomId 作用域与单调 epoch 隔离、防异步竞态与 ABA 写锁穿透、处理 VERSION_CONFLICT 与归档/只读保护。
// 边界：只通过 roomTaskLedgerCommands 调用 7 条既有 WS RPC；不包含任何 UI 渲染细节。
// 不变量：切换房间时递增 scopeEpochRef 并立即隔离旧态；写锁与 mutating 覆盖至写后 refresh() 完成并防异常卡死；服务端已落库但本地切房仍通知原房间兄弟视图。
import type {
  EnvironmentId,
  RoomDecision,
  RoomDecisionAnswerInput,
  RoomDecisionCreateInput,
  RoomId,
  RoomTask,
  RoomTaskClaimInput,
  RoomTaskCreateInput,
  RoomTaskEvent,
  RoomTaskUpdateInput,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import {
  archivedRoomLedgerFailure,
  extractRoomTaskLedgerError,
  readOnlyRoomLedgerFailure,
  settleAsync,
  sortRoomEventsDesc,
  summarizeRoomTaskLedger,
  unexpectedRoomLedgerFailure,
  type RoomTaskLedgerFailure,
  type RoomTaskLedgerSummary,
} from "./roomTaskLedger.logic";
import {
  notifyRoomTaskLedgerChanged,
  roomTaskLedgerCommands,
  subscribeRoomTaskLedgerChanged,
} from "./roomTaskLedgerCommands";

const ALWAYS_ALLOWED = Atom.make(true);

const DEFAULT_EVENTS_LIMIT = 50;

interface RoomTaskLedgerState {
  readonly tasks: ReadonlyArray<RoomTask>;
  readonly decisions: ReadonlyArray<RoomDecision>;
  readonly events: ReadonlyArray<RoomTaskEvent>;
  readonly latestSeq: number;
  readonly snapshotAtMs: number;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: RoomTaskLedgerFailure | null;
  readonly mutating: boolean;
  readonly mutationError: RoomTaskLedgerFailure | null;
}

const EMPTY_LEDGER_STATE: RoomTaskLedgerState = {
  tasks: [],
  decisions: [],
  events: [],
  latestSeq: 0,
  snapshotAtMs: 0,
  loading: false,
  loaded: false,
  error: null,
  mutating: false,
  mutationError: null,
};

export interface UseRoomTaskLedgerOptions {
  readonly environmentId: EnvironmentId | null;
  readonly roomId: RoomId | null;
  readonly archived?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly includeEvents?: boolean | undefined;
  readonly eventsLimit?: number | undefined;
  readonly enabled?: boolean | undefined;
  /** Optional external signal (e.g. room snapshot signature) that triggers a lightweight reload. */
  readonly refreshSignal?: string | number | undefined;
}

export interface RoomTaskLedgerMutationOptions {
  /** When false, caller displays the returned error inline without duplicating the top-level mutationError. */
  readonly recordMutationError?: boolean | undefined;
}

export interface RoomTaskLedgerMutationOutcome<T> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: RoomTaskLedgerFailure | null;
}

export interface UseRoomTaskLedgerResult {
  readonly tasks: ReadonlyArray<RoomTask>;
  readonly decisions: ReadonlyArray<RoomDecision>;
  readonly openDecisions: ReadonlyArray<RoomDecision>;
  readonly closedDecisions: ReadonlyArray<RoomDecision>;
  readonly events: ReadonlyArray<RoomTaskEvent>;
  readonly latestSeq: number;
  readonly snapshotAtMs: number;
  readonly summary: RoomTaskLedgerSummary;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: RoomTaskLedgerFailure | null;
  readonly mutating: boolean;
  readonly mutationError: RoomTaskLedgerFailure | null;
  readonly isReadOnly: boolean;
  readonly canWrite: boolean;
  readonly refresh: () => Promise<void>;
  readonly clearMutationError: () => void;
  readonly createTask: (
    input: Omit<RoomTaskCreateInput, "roomId">,
  ) => Promise<RoomTaskLedgerMutationOutcome<RoomTask>>;
  readonly updateTask: (
    input: Omit<RoomTaskUpdateInput, "roomId">,
  ) => Promise<RoomTaskLedgerMutationOutcome<RoomTask>>;
  readonly claimTask: (
    input: Omit<RoomTaskClaimInput, "roomId">,
  ) => Promise<RoomTaskLedgerMutationOutcome<RoomTask>>;
  readonly createDecision: (
    input: Omit<RoomDecisionCreateInput, "roomId">,
  ) => Promise<RoomTaskLedgerMutationOutcome<RoomDecision>>;
  readonly answerDecision: (
    input: Omit<RoomDecisionAnswerInput, "roomId">,
    mutationOptions?: RoomTaskLedgerMutationOptions,
  ) => Promise<RoomTaskLedgerMutationOutcome<RoomDecision>>;
}

function readTasksListPayload(value: unknown): {
  readonly tasks: ReadonlyArray<RoomTask>;
  readonly events: ReadonlyArray<RoomTaskEvent>;
  readonly latestSeq: number;
} {
  if (typeof value !== "object" || value === null) {
    return { tasks: [], events: [], latestSeq: 0 };
  }
  const record = value as {
    readonly tasks?: unknown;
    readonly events?: unknown;
    readonly latestSeq?: unknown;
  };
  return {
    tasks: Array.isArray(record.tasks) ? (record.tasks as ReadonlyArray<RoomTask>) : [],
    events: Array.isArray(record.events)
      ? sortRoomEventsDesc(record.events as ReadonlyArray<RoomTaskEvent>)
      : [],
    latestSeq: typeof record.latestSeq === "number" ? record.latestSeq : 0,
  };
}

function readDecisionsListPayload(value: unknown): {
  readonly decisions: ReadonlyArray<RoomDecision>;
  readonly latestSeq: number;
} {
  if (typeof value !== "object" || value === null) {
    return { decisions: [], latestSeq: 0 };
  }
  const record = value as {
    readonly decisions?: unknown;
    readonly latestSeq?: unknown;
  };
  return {
    decisions: Array.isArray(record.decisions)
      ? (record.decisions as ReadonlyArray<RoomDecision>)
      : [],
    latestSeq: typeof record.latestSeq === "number" ? record.latestSeq : 0,
  };
}

export function useRoomTaskLedger(options: UseRoomTaskLedgerOptions): UseRoomTaskLedgerResult {
  const environmentId = options.environmentId;
  const roomId = options.roomId;
  const archived = options.archived === true;
  const forcedReadOnly = options.readOnly === true;
  const includeEvents = options.includeEvents === true;
  const eventsLimit = options.eventsLimit ?? DEFAULT_EVENTS_LIMIT;
  const enabled = options.enabled !== false && environmentId !== null && roomId !== null;
  const scopeKey = enabled ? `${environmentId}\u0000${roomId}` : "";

  const listTasksCmd = useAtomCommand(roomTaskLedgerCommands.listTasks, { reportFailure: false });
  const createTaskCmd = useAtomCommand(roomTaskLedgerCommands.createTask, { reportFailure: false });
  const updateTaskCmd = useAtomCommand(roomTaskLedgerCommands.updateTask, { reportFailure: false });
  const claimTaskCmd = useAtomCommand(roomTaskLedgerCommands.claimTask, { reportFailure: false });
  const listDecisionsCmd = useAtomCommand(roomTaskLedgerCommands.listDecisions, {
    reportFailure: false,
  });
  const createDecisionCmd = useAtomCommand(roomTaskLedgerCommands.createDecision, {
    reportFailure: false,
  });
  const answerDecisionCmd = useAtomCommand(roomTaskLedgerCommands.answerDecision, {
    reportFailure: false,
  });

  const canOperate = useAtomValue(
    environmentId !== null
      ? (roomTaskLedgerCommands.createTask.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED)
      : ALWAYS_ALLOWED,
  );

  const [stored, setStored] = useState<{
    readonly scope: string;
    readonly state: RoomTaskLedgerState;
  }>(() => ({ scope: scopeKey, state: EMPTY_LEDGER_STATE }));

  const state = stored.scope === scopeKey ? stored.state : EMPTY_LEDGER_STATE;
  const activeScopeRef = useRef(scopeKey);
  const scopeEpochRef = useRef(0);
  const loadSeqRef = useRef(0);
  const nextMutationTokenRef = useRef(0);
  const activeMutationTokenRef = useRef(0);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- advances monotonic scope epoch so late responses and A->B->A writes cannot clobber the current room
  useEffect(() => {
    activeScopeRef.current = scopeKey;
    scopeEpochRef.current += 1;
    loadSeqRef.current += 1;
    activeMutationTokenRef.current = 0;
  }, [scopeKey]);

  const patchStateForEpoch = (
    targetScope: string,
    targetEpoch: number,
    updater: (current: RoomTaskLedgerState) => RoomTaskLedgerState,
  ) => {
    setStored((current) => {
      if (activeScopeRef.current !== targetScope || scopeEpochRef.current !== targetEpoch) {
        return current;
      }
      const base = current.scope === targetScope ? current.state : EMPTY_LEDGER_STATE;
      return {
        scope: targetScope,
        state: updater(base),
      };
    });
  };

  const refresh = async (): Promise<void> => {
    if (!enabled || environmentId === null || roomId === null) return;
    const requestScope = scopeKey;
    const requestEpoch = scopeEpochRef.current;
    loadSeqRef.current += 1;
    const requestSeq = loadSeqRef.current;

    patchStateForEpoch(requestScope, requestEpoch, (current) => ({
      ...current,
      loading: true,
      error: null,
    }));

    const settled = await settleAsync(() =>
      Promise.all([
        listTasksCmd({
          environmentId,
          input: {
            roomId,
            ...(includeEvents ? { includeEvents: true, eventsLimit } : {}),
          },
        }),
        listDecisionsCmd({
          environmentId,
          input: { roomId },
        }),
      ]),
    );

    if (
      activeScopeRef.current !== requestScope ||
      scopeEpochRef.current !== requestEpoch ||
      loadSeqRef.current !== requestSeq
    ) {
      return;
    }

    if (!settled.ok) {
      patchStateForEpoch(requestScope, requestEpoch, (current) => ({
        ...current,
        loading: false,
        loaded: true,
        error: unexpectedRoomLedgerFailure(settled.error),
      }));
      return;
    }

    const [tasksResult, decisionsResult] = settled.value;
    const tasksFailure = extractRoomTaskLedgerError(tasksResult);
    const decisionsFailure = extractRoomTaskLedgerError(decisionsResult);
    const combinedFailure = tasksFailure ?? decisionsFailure;
    if (combinedFailure !== null) {
      patchStateForEpoch(requestScope, requestEpoch, (current) => ({
        ...current,
        loading: false,
        loaded: true,
        error: combinedFailure,
      }));
      return;
    }

    const tasksData =
      tasksResult._tag === "Success"
        ? readTasksListPayload(tasksResult.value)
        : { tasks: [], events: [], latestSeq: 0 };
    const decisionsData =
      decisionsResult._tag === "Success"
        ? readDecisionsListPayload(decisionsResult.value)
        : { decisions: [], latestSeq: 0 };

    const loadedAtMs = Date.now();
    patchStateForEpoch(requestScope, requestEpoch, (current) => ({
      ...current,
      tasks: tasksData.tasks,
      decisions: decisionsData.decisions,
      events: includeEvents ? tasksData.events : current.events,
      latestSeq: Math.max(tasksData.latestSeq, decisionsData.latestSeq),
      snapshotAtMs: loadedAtMs,
      loading: false,
      loaded: true,
      error: null,
    }));
  };

  const refreshRef = useRef(refresh);
  const selfListenerRef = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- keeps subscription and initial load effect pointing at latest refresh closure
  useEffect(() => {
    refreshRef.current = refresh;
  });

  const loadKey = enabled
    ? `${scopeKey}\u0000${String(includeEvents)}\u0000${String(eventsLimit)}\u0000${String(options.refreshSignal ?? "")}`
    : "";

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- loads ledger snapshot when room scope or external snapshot signal changes
  useEffect(() => {
    if (loadKey.length === 0) return;
    void refreshRef.current();
  }, [loadKey]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- synchronizes sibling views (live strip and side panel) after room ledger mutations
  useEffect(() => {
    if (!enabled || environmentId === null || roomId === null) return;
    const listener = () => {
      void refreshRef.current();
    };
    selfListenerRef.current = listener;
    const unsubscribe = subscribeRoomTaskLedgerChanged(environmentId, roomId, listener);
    return () => {
      if (selfListenerRef.current === listener) {
        selfListenerRef.current = null;
      }
      unsubscribe();
    };
  }, [enabled, environmentId, roomId]);

  const runMutation = async <T>(
    execute: (
      envId: EnvironmentId,
      rId: RoomId,
    ) => Promise<{
      readonly data: T | null;
      readonly error: RoomTaskLedgerFailure | null;
    }>,
    mutationOptions?: RoomTaskLedgerMutationOptions,
  ): Promise<RoomTaskLedgerMutationOutcome<T>> => {
    if (!enabled || environmentId === null || roomId === null) {
      return { ok: false, data: null, error: null };
    }
    const recordMutationError = mutationOptions?.recordMutationError !== false;
    const requestScope = scopeKey;
    const requestEpoch = scopeEpochRef.current;

    if (archived) {
      const failure = archivedRoomLedgerFailure();
      if (recordMutationError) {
        patchStateForEpoch(requestScope, requestEpoch, (current) => ({
          ...current,
          mutationError: failure,
        }));
      }
      return { ok: false, data: null, error: failure };
    }
    if (forcedReadOnly || !canOperate) {
      const failure = readOnlyRoomLedgerFailure();
      if (recordMutationError) {
        patchStateForEpoch(requestScope, requestEpoch, (current) => ({
          ...current,
          mutationError: failure,
        }));
      }
      return { ok: false, data: null, error: failure };
    }
    if (activeMutationTokenRef.current !== 0) {
      return { ok: false, data: null, error: null };
    }

    nextMutationTokenRef.current += 1;
    const token = nextMutationTokenRef.current;
    activeMutationTokenRef.current = token;
    patchStateForEpoch(requestScope, requestEpoch, (current) => ({
      ...current,
      mutating: true,
      mutationError: null,
    }));

    const settled = await settleAsync(() => execute(environmentId, roomId));
    const succeeded = settled.ok && settled.value.error === null;
    const isStillCurrent =
      activeScopeRef.current === requestScope &&
      scopeEpochRef.current === requestEpoch &&
      activeMutationTokenRef.current === token;

    if (!isStillCurrent) {
      // Server committed the write even though this hook moved to another room or epoch;
      // still notify any other mounted views of the original room so they refresh.
      if (succeeded) {
        notifyRoomTaskLedgerChanged(environmentId, roomId);
      }
      return {
        ok: succeeded,
        data: succeeded ? settled.value.data : null,
        error: settled.ok ? settled.value.error : unexpectedRoomLedgerFailure(settled.error),
      };
    }

    if (!succeeded) {
      const failure = settled.ok ? settled.value.error : unexpectedRoomLedgerFailure(settled.error);
      activeMutationTokenRef.current = 0;
      patchStateForEpoch(requestScope, requestEpoch, (current) => ({
        ...current,
        mutating: false,
        mutationError: recordMutationError ? failure : current.mutationError,
      }));
      return { ok: false, data: null, error: failure };
    }

    // Hold writeLock and mutating: true through refresh() so a rapid follow-up click
    // never sends a stale expectedVersion before the new task version lands.
    await settleAsync(() => refresh());

    const stillCurrentAfterRefresh =
      activeScopeRef.current === requestScope &&
      scopeEpochRef.current === requestEpoch &&
      activeMutationTokenRef.current === token;
    if (stillCurrentAfterRefresh) {
      activeMutationTokenRef.current = 0;
      patchStateForEpoch(requestScope, requestEpoch, (current) => ({
        ...current,
        mutating: false,
        mutationError: null,
      }));
      notifyRoomTaskLedgerChanged(environmentId, roomId, selfListenerRef.current ?? undefined);
    } else {
      notifyRoomTaskLedgerChanged(environmentId, roomId);
    }

    return { ok: true, data: settled.value.data, error: null };
  };

  const createTask = (
    input: Omit<RoomTaskCreateInput, "roomId">,
  ): Promise<RoomTaskLedgerMutationOutcome<RoomTask>> =>
    runMutation(async (envId, rId) => {
      const result = await createTaskCmd({
        environmentId: envId,
        input: { ...input, roomId: rId },
      });
      const failure = extractRoomTaskLedgerError(result);
      if (failure !== null) return { data: null, error: failure };
      const task =
        result._tag === "Success" &&
        typeof result.value === "object" &&
        result.value !== null &&
        "task" in result.value
          ? (result.value.task as RoomTask)
          : null;
      return { data: task, error: null };
    });

  const updateTask = (
    input: Omit<RoomTaskUpdateInput, "roomId">,
  ): Promise<RoomTaskLedgerMutationOutcome<RoomTask>> =>
    runMutation(async (envId, rId) => {
      const result = await updateTaskCmd({
        environmentId: envId,
        input: { ...input, roomId: rId },
      });
      const failure = extractRoomTaskLedgerError(result);
      if (failure !== null) return { data: null, error: failure };
      const task =
        result._tag === "Success" &&
        typeof result.value === "object" &&
        result.value !== null &&
        "task" in result.value
          ? (result.value.task as RoomTask)
          : null;
      return { data: task, error: null };
    });

  const claimTask = (
    input: Omit<RoomTaskClaimInput, "roomId">,
  ): Promise<RoomTaskLedgerMutationOutcome<RoomTask>> =>
    runMutation(async (envId, rId) => {
      const result = await claimTaskCmd({
        environmentId: envId,
        input: { ...input, roomId: rId },
      });
      const failure = extractRoomTaskLedgerError(result);
      if (failure !== null) return { data: null, error: failure };
      const task =
        result._tag === "Success" &&
        typeof result.value === "object" &&
        result.value !== null &&
        "task" in result.value
          ? (result.value.task as RoomTask)
          : null;
      return { data: task, error: null };
    });

  const createDecision = (
    input: Omit<RoomDecisionCreateInput, "roomId">,
  ): Promise<RoomTaskLedgerMutationOutcome<RoomDecision>> =>
    runMutation(async (envId, rId) => {
      const result = await createDecisionCmd({
        environmentId: envId,
        input: { ...input, roomId: rId },
      });
      const failure = extractRoomTaskLedgerError(result);
      if (failure !== null) return { data: null, error: failure };
      const decision =
        result._tag === "Success" &&
        typeof result.value === "object" &&
        result.value !== null &&
        "decision" in result.value
          ? (result.value.decision as RoomDecision)
          : null;
      return { data: decision, error: null };
    });

  const answerDecision = (
    input: Omit<RoomDecisionAnswerInput, "roomId">,
    mutationOptions?: RoomTaskLedgerMutationOptions,
  ): Promise<RoomTaskLedgerMutationOutcome<RoomDecision>> =>
    runMutation(async (envId, rId) => {
      const result = await answerDecisionCmd({
        environmentId: envId,
        input: { ...input, roomId: rId },
      });
      const failure = extractRoomTaskLedgerError(result);
      if (failure !== null) return { data: null, error: failure };
      const decision =
        result._tag === "Success" &&
        typeof result.value === "object" &&
        result.value !== null &&
        "decision" in result.value
          ? (result.value.decision as RoomDecision)
          : null;
      return { data: decision, error: null };
    }, mutationOptions);

  const clearMutationError = () => {
    patchStateForEpoch(scopeKey, scopeEpochRef.current, (current) => ({
      ...current,
      mutationError: null,
    }));
  };

  const openDecisions = state.decisions.filter((decision) => decision.status === "open");
  const closedDecisions = state.decisions.filter((decision) => decision.status !== "open");
  const summary = summarizeRoomTaskLedger(state.tasks, state.decisions);
  const isReadOnly = archived || forcedReadOnly || !canOperate;

  return {
    tasks: state.tasks,
    decisions: state.decisions,
    openDecisions,
    closedDecisions,
    events: state.events,
    latestSeq: state.latestSeq,
    snapshotAtMs: state.snapshotAtMs,
    summary,
    loading: state.loading,
    loaded: state.loaded,
    error: state.error,
    mutating: state.mutating,
    mutationError: state.mutationError,
    isReadOnly,
    canWrite: !isReadOnly,
    refresh,
    clearMutationError,
    createTask,
    updateTask,
    claimTask,
    createDecision,
    answerDecision,
  };
}
