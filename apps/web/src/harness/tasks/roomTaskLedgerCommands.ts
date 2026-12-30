// 职责：将房间任务账本与 Needs-you 决策卡的 7 条 WS RPC 封装为受客户端权限门控的 atom 命令，并提供跨组件轻量化刷新通知。
// 边界：只对接既有 WS_METHODS 契约与 connectionAtomRuntime；不修改服务端或 contracts。
// 不变量：所有写命令均经 createEnvironmentRpcCommand 复用 CLIENT_GUARDED_RPC_SCOPES；跨树刷新通知严格按 environmentId+roomId 作用域隔离。
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
} from "@n9tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type RoomId } from "@n9tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";

const commandScheduler = createAtomCommandScheduler();
const serialPerRoom = {
  mode: "serial" as const,
  key: ({
    environmentId,
    input,
  }: {
    readonly environmentId: string;
    readonly input: { readonly roomId: string };
  }) => `${environmentId}\u0000${input.roomId}`,
};

export const roomTaskLedgerCommands = {
  listTasks: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:tasks-list",
    tag: WS_METHODS.roomsTasksList,
  }),
  createTask: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:tasks-create",
    tag: WS_METHODS.roomsTasksCreate,
    scheduler: commandScheduler,
    concurrency: serialPerRoom,
  }),
  updateTask: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:tasks-update",
    tag: WS_METHODS.roomsTasksUpdate,
    scheduler: commandScheduler,
    concurrency: serialPerRoom,
  }),
  claimTask: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:tasks-claim",
    tag: WS_METHODS.roomsTasksClaim,
    scheduler: commandScheduler,
    concurrency: serialPerRoom,
  }),
  listDecisions: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:decisions-list",
    tag: WS_METHODS.roomsDecisionsList,
  }),
  createDecision: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:decisions-create",
    tag: WS_METHODS.roomsDecisionsCreate,
    scheduler: commandScheduler,
    concurrency: serialPerRoom,
  }),
  answerDecision: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:decisions-answer",
    tag: WS_METHODS.roomsDecisionsAnswer,
    scheduler: commandScheduler,
    concurrency: serialPerRoom,
  }),
};

const roomLedgerListeners = new Map<string, Set<() => void>>();

function roomScopeKey(environmentId: EnvironmentId, roomId: RoomId): string {
  return `${environmentId}\u0000${roomId}`;
}

export function subscribeRoomTaskLedgerChanged(
  environmentId: EnvironmentId,
  roomId: RoomId,
  listener: () => void,
): () => void {
  const key = roomScopeKey(environmentId, roomId);
  let listeners = roomLedgerListeners.get(key);
  if (listeners === undefined) {
    listeners = new Set();
    roomLedgerListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = roomLedgerListeners.get(key);
    if (current === undefined) return;
    current.delete(listener);
    if (current.size === 0) {
      roomLedgerListeners.delete(key);
    }
  };
}

export function notifyRoomTaskLedgerChanged(
  environmentId: EnvironmentId,
  roomId: RoomId,
  excludeListener?: () => void,
): void {
  const listeners = roomLedgerListeners.get(roomScopeKey(environmentId, roomId));
  if (listeners === undefined) return;
  for (const listener of listeners) {
    if (listener === excludeListener) continue;
    listener();
  }
}
