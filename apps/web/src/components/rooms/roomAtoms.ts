// 职责：把 client-runtime 的房间读模型与命令接到网页的 atom runtime 上，供房间界面共享。
// 边界：只做实例化；RPC 形状与刷新时机由 @t4tools/client-runtime/state/rooms 决定。
// 不变量：整个网页只有这一个房间 atom 家族，避免同一房间出现两份缓存互相覆盖。
import { createRoomEnvironmentAtoms } from "@t4tools/client-runtime/state/rooms";

import { connectionAtomRuntime } from "../../connection/runtime";

export const roomEnvironment = createRoomEnvironmentAtoms(connectionAtomRuntime);
