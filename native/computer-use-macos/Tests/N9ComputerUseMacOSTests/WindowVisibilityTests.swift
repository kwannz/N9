// 职责：验证窗口位置对应的后台输入能力。
// 边界：纯状态测试。
// 不变量：舞台外窗口不接受指针输入。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

@testable import N9ComputerUseMacOSCore
import XCTest

final class WindowVisibilityTests: XCTestCase {
    func testOffStageWindowRefusesPointerAndTakesKeysOnlyInStrip() {
        XCTAssertFalse(WindowVisibility.offStage(inStrip: true).takesBackgroundPointer)
        XCTAssertFalse(WindowVisibility.offStage(inStrip: false).takesBackgroundPointer)
        XCTAssertTrue(WindowVisibility.offStage(inStrip: true).takesBackgroundKeys)
        XCTAssertFalse(WindowVisibility.offStage(inStrip: false).takesBackgroundKeys)
    }
}
