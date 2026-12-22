// 职责：按会话与窗口的键保存最近的窗口快照，并决定何时过期与裁剪。
// 边界：纯内存结构；键的写法与快照内容由 main.swift 决定。
// 不变量：过期快照的元素索引不得再用于动作；所有键都被更新的快照接管的旧快照立即移除，
//         因此一个会话反复读取同一窗口不会挤掉其他会话的快照。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import Foundation

public struct ComputerSnapshotCache<Snapshot> {
    public static var maxEntries: Int { 32 }
    public static var maxAge: TimeInterval { 2 * 60 }

    private struct Entry {
        let id: Int
        let keys: [String]
        let createdAt: Date
    }

    private var current: [String: (entryId: Int, snapshot: Snapshot)] = [:]
    /// Oldest first.
    private var entries: [Entry] = []
    private var nextId = 0

    public init() {}

    public subscript(key: String) -> Snapshot? { current[key]?.snapshot }

    public mutating func remember(_ snapshot: Snapshot, keys: [String], now: Date = Date()) {
        let id = nextId
        nextId += 1
        for key in keys { current[key] = (id, snapshot) }
        entries.removeAll { entry in entry.keys.allSatisfy { current[$0]?.entryId != entry.id } }
        entries.append(Entry(id: id, keys: keys, createdAt: now))
        prune(now: now)
    }

    public mutating func prune(now: Date = Date()) {
        while let oldest = entries.first,
              entries.count > Self.maxEntries || now.timeIntervalSince(oldest.createdAt) > Self.maxAge {
            entries.removeFirst()
            for key in oldest.keys where current[key]?.entryId == oldest.id {
                current.removeValue(forKey: key)
            }
        }
    }
}
