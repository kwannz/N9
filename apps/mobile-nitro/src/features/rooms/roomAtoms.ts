/**
 * 职责：把 client-runtime 的房间读模型/命令、上下文面板查询、删置顶与增量时间线接到 Nitro 客户端。
 * 边界：只做实例化与串行化；RPC 形状与刷新时机由 @n9tools/client-runtime 与契约决定。
 * 核心不变量：手机端只有这一份房间 atom 家族；任何写成功后刷新对应读模型；增量读不写查询缓存。
 */
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@n9tools/client-runtime/state/runtime";
import { createBotTemplateEnvironmentAtoms } from "@n9tools/client-runtime/state/bot-templates";
import { createRoomEnvironmentAtoms } from "@n9tools/client-runtime/state/rooms";
import { WS_METHODS, type EnvironmentId, type RoomId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime.ts";

export const roomEnvironment = createRoomEnvironmentAtoms(connectionAtomRuntime);
export const botTemplateEnvironment = createBotTemplateEnvironmentAtoms(connectionAtomRuntime);

const commandScheduler = createAtomCommandScheduler();
const serialPerEnvironment = {
  mode: "serial" as const,
  key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
};

const context = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:rooms:context",
  tag: WS_METHODS.roomsContext,
  staleTimeMs: 4_000,
});

const refreshContext = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  roomId: RoomId,
) => {
  registry.refresh(context({ environmentId, input: { roomId } }));
};

/** 手机端的上下文视图：摘要、置顶、账本与轮换都来自一个读模型，删置顶成功后刷新它。 */
export const roomContextEnvironment = {
  context,
  removePin: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:rooms:remove-pin",
    tag: WS_METHODS.roomsRemovePin,
    scheduler: commandScheduler,
    concurrency: serialPerEnvironment,
    onSettled: (target, registry) =>
      Effect.sync(() => refreshContext(registry, target.environmentId, target.input.roomId)),
  }),
};

/**
 * 增量时间线：带 `afterSequence` 的读，由界面合并进已持久化时间线。
 * 用命令而不是查询，避免每个游标都在查询家族里留一份缓存。
 */
export const roomTimelineIncrement = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:rooms:timeline-increment",
  tag: WS_METHODS.roomsTimeline,
});

/**
 * One-shot bot list for a composer message that opens with `@`: a command, so ordinary threads
 * never subscribe to the bot query and only a possible summon pays for the read.
 */
export const roomBotsLookup = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:rooms:bots-lookup",
  tag: WS_METHODS.roomsListBots,
});

/** The environment's rooms, read once: a bot's own thread sends `@Name …` as a turn, not a summon. */
export const roomListLookup = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:rooms:list-lookup",
  tag: WS_METHODS.roomsList,
});
