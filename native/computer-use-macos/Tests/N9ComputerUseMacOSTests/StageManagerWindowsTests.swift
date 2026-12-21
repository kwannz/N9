// 职责：验证台前调度缩略图识别。
// 边界：纯几何测试。
// 不变量：标题栏造成的细小差异不能误判为舞台外。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import CoreGraphics
@testable import N9ComputerUseMacOSCore
import XCTest

final class StageManagerWindowsTests: XCTestCase {
    func testStripThumbnailIsOffStageButTitlebarDifferenceIsNot() {
        let chromeFrame = CGRect(x: 80, y: 33, width: 1280, height: 891)
        // Chrome in another stage read 174x172 from CoreGraphics, 1280x891 from accessibility.
        XCTAssertTrue(StageManagerWindows.isOffStage(windowServerBounds: CGRect(x: -271, y: 645, width: 174, height: 172), accessibilityFrame: chromeFrame))
        XCTAssertFalse(StageManagerWindows.isOffStage(windowServerBounds: chromeFrame, accessibilityFrame: chromeFrame))
        XCTAssertFalse(StageManagerWindows.isOffStage(windowServerBounds: CGRect(x: 80, y: 33, width: 1280, height: 863), accessibilityFrame: chromeFrame))
    }
}
