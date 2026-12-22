// 职责：根据实际结果判断动作是否把目标带到了用户面前。
// 边界：纯判定，前后观察值由 main.swift 采集。
// 不变量：结论来自观察到的前台变化，而不是请求里的意图。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import CoreGraphics

/// Decides from what happened, not from the request, whether an action put the target in front of the user.
public enum ForegroundDelivery {
    public struct Observation: Equatable {
        public let frontmost: Bool
        /// Read only while the app is frontmost, since only then is its key window the user's.
        public let focusedWindowID: CGWindowID?

        public init(frontmost: Bool, focusedWindowID: CGWindowID?) {
            self.frontmost = frontmost
            self.focusedWindowID = focusedWindowID
        }
    }

    public static func tookForeground(
        before: Observation,
        after: Observation,
        targetWindowID: CGWindowID,
        restoreRequested: Bool
    ) -> Bool {
        guard after.frontmost else { return false }
        // Why: restoreWindow input goes through the HID tap, which lands in whatever is in front.
        if restoreRequested || !before.frontmost { return true }
        return before.focusedWindowID != targetWindowID && after.focusedWindowID == targetWindowID
    }
}
