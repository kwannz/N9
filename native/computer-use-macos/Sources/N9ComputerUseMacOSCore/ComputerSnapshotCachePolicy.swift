// 职责：决定窗口快照缓存何时过期与裁剪。
// 边界：纯策略，缓存本身在 main.swift。
// 不变量：过期快照的元素索引不得再用于动作。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import Foundation

public enum ComputerSnapshotCachePolicy {
    public static let maxEntries = 32
    public static let maxAge: TimeInterval = 2 * 60

    public static func isExpired(createdAt: Date, now: Date = Date()) -> Bool {
        now.timeIntervalSince(createdAt) > maxAge
    }

    public static func shouldPrune(entryCount: Int, createdAt: Date, now: Date = Date()) -> Bool {
        entryCount > maxEntries || isExpired(createdAt: createdAt, now: now)
    }
}
