// 职责：把 client-runtime 的房间读模型与命令接到 Nitro 客户端的 atom runtime 上。
// 边界：只做实例化；RPC 形状与刷新时机由 @t4tools/client-runtime/state/rooms 决定。
// 不变量：手机端只有这一个房间 atom 家族，时间线与房间摘要共享同一份缓存。
import { createRoomEnvironmentAtoms } from "@t4tools/client-runtime/state/rooms";

import { connectionAtomRuntime } from "../../connection/runtime.ts";

export const roomEnvironment = createRoomEnvironmentAtoms(connectionAtomRuntime);
