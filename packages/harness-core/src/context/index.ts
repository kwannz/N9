// 职责：context 模块的公开纯函数面：静态前缀、提醒通道、指令与路径门控、缓存观测。
// 边界：只做 re-export，不承载逻辑；provider-t4 的绑定层只从这里导入。
// 不变量：导出的 API 不读写 Pi 类型、文件系统或网络；I/O 一律由调用方注入。

export * from "./staticPrefix.ts";
export * from "./reminder.ts";
export * from "./instructions.ts";
export * from "./globalInstructions.ts";
export * from "./cacheObservation.ts";
