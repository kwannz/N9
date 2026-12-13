// 职责：把 client-runtime 的房间读模型与命令，以及上下文面板的只读查询，接到 Nitro 客户端的 atom runtime 上。
// 边界：只做实例化；RPC 形状与刷新时机由 @t4tools/client-runtime 与契约决定。
// 不变量：手机端只有这一份房间 atom 家族；上下文只读，没有任何写命令。
import { createEnvironmentRpcQueryAtomFamily } from "@t4tools/client-runtime/state/runtime";
import { createRoomEnvironmentAtoms } from "@t4tools/client-runtime/state/rooms";
import { WS_METHODS } from "@t4tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime.ts";

export const roomEnvironment = createRoomEnvironmentAtoms(connectionAtomRuntime);

/** Nitro 端只读的上下文视图：摘要、置顶、账本与轮换都来自一个读模型。 */
export const roomContextEnvironment = {
  context: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:rooms:context",
    tag: WS_METHODS.roomsContext,
    staleTimeMs: 4_000,
  }),
};
