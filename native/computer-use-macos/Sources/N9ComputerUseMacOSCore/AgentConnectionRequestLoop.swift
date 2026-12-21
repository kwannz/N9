// 职责：逐行读取并处理一条 agent 连接上的请求。
// 边界：只管循环与自动释放池，协议解析在 main.swift。
// 不变量：每个请求结束即释放临时对象，截图缓冲不会跨请求累积。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import Foundation

public enum AgentConnectionRequestLoop {
    /// Serves request lines until `readLine` returns nil or `handle` returns false.
    public static func run(readLine: () -> String?, handle: (String) -> Bool) {
        var keepServing = true
        while keepServing {
            // Why: a connection thread outlives its requests; without a per-request pool, objects
            // autoreleased while encoding a screenshot keep its WindowServer buffer until disconnect.
            keepServing = autoreleasepool {
                guard let line = readLine() else { return false }
                return handle(line)
            }
        }
    }
}
