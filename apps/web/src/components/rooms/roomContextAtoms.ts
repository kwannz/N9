// 职责：把房间上下文面板的读模型（摘要/置顶/账本/轮换）与记事、置顶、摘要重建、成员轮换命令接到网页的 atom runtime。
// 边界：只通过 WebSocket RPC 契约读写；服务端持有摘要与上限逻辑，客户端不复制。
// 不变量：读查询按 roomId/botId 分键；任何写成功后刷新对应读模型；命令串行按环境执行。
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t4tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type RoomId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";

const commandScheduler = createAtomCommandScheduler();
const serialPerEnvironment = {
  mode: "serial" as const,
  key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
};

const context = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:rooms:context",
  tag: WS_METHODS.roomsContext,
  staleTimeMs: 2_000,
});

const botNotes = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:rooms:bot-notes",
  tag: WS_METHODS.roomsBotNotes,
  staleTimeMs: 2_000,
});

const refreshContext = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  roomId: RoomId,
) => {
  registry.refresh(context({ environmentId, input: { roomId } }));
};

export const roomContextEnvironment = {
  context,
  botNotes,
  addPin: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:add-pin",
    tag: WS_METHODS.roomsAddPin,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() => refreshContext(registry, target.environmentId, target.input.roomId)),
  }),
  removePin: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:remove-pin",
    tag: WS_METHODS.roomsRemovePin,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() => refreshContext(registry, target.environmentId, target.input.roomId)),
  }),
  rebuildSummary: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:rebuild-summary",
    tag: WS_METHODS.roomsRebuildSummary,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() => refreshContext(registry, target.environmentId, target.input.roomId)),
  }),
  rotateMemberSession: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:rotate-member-session",
    tag: WS_METHODS.roomsRotateMemberSession,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() => refreshContext(registry, target.environmentId, target.input.roomId)),
  }),
  addBotNote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:add-bot-note",
    tag: WS_METHODS.roomsAddBotNote,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() =>
        registry.refresh(
          botNotes({ environmentId: target.environmentId, input: { botId: target.input.botId } }),
        ),
      ),
  }),
  updateBotNote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:update-bot-note",
    tag: WS_METHODS.roomsUpdateBotNote,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() =>
        registry.refresh(
          botNotes({ environmentId: target.environmentId, input: { botId: target.input.botId } }),
        ),
      ),
  }),
  removeBotNote: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:remove-bot-note",
    tag: WS_METHODS.roomsRemoveBotNote,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() =>
        registry.refresh(
          botNotes({ environmentId: target.environmentId, input: { botId: target.input.botId } }),
        ),
      ),
  }),
};
