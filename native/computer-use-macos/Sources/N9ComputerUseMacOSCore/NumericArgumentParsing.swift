// 职责：把协议里的浮点数安全地收窄为整数。
// 边界：纯函数，供所有请求参数解析使用。
// 不变量：非有限值或越界值返回 nil，畸形请求不能让助手崩溃。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import Foundation

/// Truncate like Int(Double), but refuse non-finite/out-of-range values so malformed requests cannot crash the agent.
public func boundedInteger<T: BinaryInteger>(_ value: Double, as type: T.Type = T.self) -> T? {
    T(exactly: value.rounded(.towardZero))
}
