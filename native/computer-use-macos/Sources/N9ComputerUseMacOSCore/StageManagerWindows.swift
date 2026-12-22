// 职责：识别台前调度中不在当前舞台的窗口。
// 边界：只读系统设置与窗口几何。
// 不变量：仅当两个轴都明显小于 AX 尺寸时才判为缩略图。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import CoreGraphics
import Foundation

public enum StageManagerWindows {
    /// Read on every call, so it follows the user turning Stage Manager on or off; Macs without it skip the off-stage check.
    public static var isEnabled: Bool {
        CFPreferencesCopyAppValue("GloballyEnabled" as CFString, "com.apple.WindowManager" as CFString) as? Bool == true
    }

    /// Strip thumbnails measure about 80-250 pt, so only windows that small to CoreGraphics need their accessibility frame read.
    public static func mayBeThumbnail(_ windowServerBounds: CGRect) -> Bool {
        windowServerBounds.width <= 400 && windowServerBounds.height <= 400
    }

    /// Off stage when CoreGraphics reports a strip thumbnail well under the accessibility frame on both axes.
    public static func isOffStage(windowServerBounds: CGRect, accessibilityFrame: CGRect) -> Bool {
        windowServerBounds.width < accessibilityFrame.width * 0.8 && windowServerBounds.height < accessibilityFrame.height * 0.8
    }
}
