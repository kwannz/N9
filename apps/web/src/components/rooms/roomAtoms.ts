// 职责：把 client-runtime 的房间读模型与命令接到网页的 atom runtime 上，并额外暴露一次性的时间线增量命令。
// 边界：只做实例化；RPC 形状与刷新时机由 @n9tools/client-runtime/state/rooms 决定，增量命令不建查询缓存。
// 不变量：整个网页只有这一个房间 atom 家族；增量拉取按 afterSequence 取一次，不产生每游标一个的 query atom。
import { createBotTemplateEnvironmentAtoms } from "@n9tools/client-runtime/state/bot-templates";
import { createBotEnvironmentAtoms } from "@n9tools/client-runtime/state/bots";
import { createRoomEnvironmentAtoms } from "@n9tools/client-runtime/state/rooms";
import { createEnvironmentRpcCommand } from "@n9tools/client-runtime/state/runtime";
import { WS_METHODS } from "@n9tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";

export const roomEnvironment = createRoomEnvironmentAtoms(connectionAtomRuntime);
export const botTemplateEnvironment = createBotTemplateEnvironmentAtoms(connectionAtomRuntime);
export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

/**
 * One cursor page of the room timeline. A command, not a query family: the cursor moves with every
 * delivery, so a query per cursor would keep a cache entry per message. Callers merge the page into
 * what they already show with `mergeRoomTimelineIncrement`.
 */
export const fetchTimelineIncrement = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:rooms:timeline-increment",
  tag: WS_METHODS.roomsTimeline,
});

/** The environment's instantiated Bots, read once for `@` summons. */
export const fetchInstantiatedBotList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:bots:list-once",
  tag: WS_METHODS.botsList,
});

/** The legacy template list, kept as the summon fallback. */
export const fetchBotList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:rooms:bots-legacy-once",
  tag: WS_METHODS.roomsListBots,
});

/** The environment's rooms, read once: a bot's own thread sends `@Name …` as a turn, not a summon. */
export const fetchRoomList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:rooms:list-once",
  tag: WS_METHODS.roomsList,
});
