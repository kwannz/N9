// 职责：把 client-runtime 的房间读模型与命令接到网页的 atom runtime 上，并额外暴露一次性的时间线增量命令。
// 边界：只做实例化；RPC 形状与刷新时机由 @t4tools/client-runtime/state/rooms 决定，增量命令不建查询缓存。
// 不变量：整个网页只有这一个房间 atom 家族；增量拉取按 afterSequence 取一次，不产生每游标一个的 query atom。
import { createRoomEnvironmentAtoms } from "@t4tools/client-runtime/state/rooms";
import { createEnvironmentRpcCommand } from "@t4tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t4tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";

export const roomEnvironment = createRoomEnvironmentAtoms(connectionAtomRuntime);

/**
 * One cursor page of the room timeline. A command, not a query family: the cursor moves with every
 * delivery, so a query per cursor would keep a cache entry per message. Callers merge the page into
 * what they already show with `mergeRoomTimelineIncrement`.
 */
export const fetchTimelineIncrement = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:rooms:timeline-increment",
  tag: WS_METHODS.roomsTimeline,
});
