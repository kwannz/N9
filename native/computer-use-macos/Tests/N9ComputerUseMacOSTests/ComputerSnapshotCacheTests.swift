// 职责：验证快照缓存在多会话交错读取下不丢失仍有效的快照。
// 边界：纯内存测试，不读取真实窗口。
// 不变量：不同窗口数不超过上限时，每个会话总能取回自己最近一次读取；上限与过期仍然生效。

import Foundation
@testable import N9ComputerUseMacOSCore
import XCTest

final class ComputerSnapshotCacheTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 0)

    func testBusySessionsKeepEveryOtherSessionsLatestRead() {
        for seed in 1...50 as ClosedRange<UInt64> {
            var state = seed
            func next(_ bound: Int) -> Int {
                state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
                return Int(state >> 33) % bound
            }
            let windowCount = 2 + next(ComputerSnapshotCache<Int>.maxEntries - 1)
            var cache = ComputerSnapshotCache<Int>()
            var latest: [Int: Int] = [:]
            for read in 0..<300 {
                // Half of the reads come from one busy session.
                let window = next(2) == 0 ? 0 : next(windowCount)
                cache.remember(read, keys: ["s\(window):app", "s\(window):window"], now: start)
                latest[window] = read
                for (window, expected) in latest {
                    XCTAssertEqual(cache["s\(window):app"], expected, "seed \(seed), read \(read)")
                    XCTAssertEqual(cache["s\(window):window"], expected, "seed \(seed), read \(read)")
                }
            }
        }
    }

    func testKeepsAnOlderReadThatStillOwnsItsWindow() {
        var cache = ComputerSnapshotCache<String>()
        cache.remember("first window", keys: ["app", "app#1"], now: start)
        cache.remember("second window", keys: ["app", "app#2"], now: start)
        XCTAssertEqual(cache["app"], "second window")
        XCTAssertEqual(cache["app#1"], "first window")
    }

    func testDropsTheOldestWindowPastTheCapAndEveryExpiredRead() {
        let cap = ComputerSnapshotCache<Int>.maxEntries
        let maxAge = ComputerSnapshotCache<Int>.maxAge
        var cache = ComputerSnapshotCache<Int>()
        for window in 0...cap { cache.remember(window, keys: ["\(window)"], now: start) }
        XCTAssertNil(cache["0"])
        XCTAssertEqual(cache["1"], 1)

        cache.remember(-1, keys: ["1"], now: start.addingTimeInterval(1))
        cache.prune(now: start.addingTimeInterval(maxAge + 0.5))
        XCTAssertNil(cache["2"])
        XCTAssertEqual(cache["1"], -1)
        cache.prune(now: start.addingTimeInterval(maxAge + 1.5))
        XCTAssertNil(cache["1"])
    }
}
