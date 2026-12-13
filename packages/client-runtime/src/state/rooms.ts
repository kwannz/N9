// 职责：客户端房间状态：Bot 与房间列表、单个房间路由摘要和时间线的读模型，以及创建/发言/停止/接受提议的命令。
// 边界：只通过 WebSocket RPC 契约访问环境；不复制服务端路由逻辑，也不在本地推进移交计数或纪元。
// 不变量：每个房间的读模型按 roomId 分键；任何写成功后都刷新该房间的摘要与时间线，避免显示过期的待投或暂停状态。
import { WS_METHODS, type EnvironmentId, type RoomId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

/** One environment's rooms, bots and timelines, refreshed after every mutation. */
export function createRoomEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const bots = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:bots",
    tag: WS_METHODS.roomsListBots,
    staleTimeMs: 30_000,
  });
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:list",
    tag: WS_METHODS.roomsList,
    staleTimeMs: 5_000,
  });
  const get = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:get",
    tag: WS_METHODS.roomsGet,
    staleTimeMs: 5_000,
  });
  const timeline = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:rooms:timeline",
    tag: WS_METHODS.roomsTimeline,
    staleTimeMs: 2_000,
  });

  const refreshRoom = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    roomId: RoomId,
  ) => {
    registry.refresh(get({ environmentId, input: { roomId } }));
    registry.refresh(timeline({ environmentId, input: { roomId } }));
    registry.refresh(list({ environmentId, input: {} }));
  };

  const refreshBotList = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.refresh(bots({ environmentId, input: {} }));
  };

  return {
    bots,
    list,
    get,
    timeline,
    refreshRoom,
    createBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:create-bot",
      tag: WS_METHODS.roomsCreateBot,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBotList(registry, target.environmentId)),
    }),
    updateBot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:update-bot",
      tag: WS_METHODS.roomsUpdateBot,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshBotList(registry, target.environmentId)),
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:create",
      tag: WS_METHODS.roomsCreate,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSuccess: (target, registry, result) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, result.room.id)),
    }),
    addMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:add-member",
      tag: WS_METHODS.roomsAddMember,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    removeMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:remove-member",
      tag: WS_METHODS.roomsRemoveMember,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    postMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:post-message",
      tag: WS_METHODS.roomsPostMessage,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:stop",
      tag: WS_METHODS.roomsStop,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    resume: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:resume",
      tag: WS_METHODS.roomsResume,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
    acceptPending: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:rooms:accept-pending",
      tag: WS_METHODS.roomsAcceptPending,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: (target, registry) =>
        Effect.sync(() => refreshRoom(registry, target.environmentId, target.input.roomId)),
    }),
  };
}
