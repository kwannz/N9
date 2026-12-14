// 职责：客户端 RPC 模块的公开出口，汇总传输客户端、协议类型与线程上下文封装。
// 边界：只做再导出，不包含运行时业务逻辑。
// 不变量：新增 RPC 封装通过此出口对外可见且不产生重复导出。
export * from "./client.ts";
export * from "./http.ts";
export type { WsRpcProtocolClient } from "./protocol.ts";
export { type RpcSession } from "./session.ts";
export * as BackgroundActivity from "./backgroundActivity.ts";
export * from "./threadContext.ts";
