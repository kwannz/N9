// 职责：判断当前登录会话是否锁屏。
// 边界：只读会话字典，不缓存。
// 不变量：每次调用都重新读取；锁屏时不读取也不控制任何窗口。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import CoreGraphics
import Foundation

// Why: display sleep, the screen saver and a manual lock all put the session behind the lock screen, where macOS
// reports Accessibility as untrusted and hides app windows; without this check that reads as a missing permission.
public enum SessionLockProbe {
    public static let screenIsLockedKey = "CGSSessionScreenIsLocked"
    public static let lockedMessage = "The Mac's screen is locked or asleep, so N9 can't see or control windows. Wake and unlock the Mac, then retry."

    /// Read fresh on every call: the lock can start or end at any moment.
    public static func isLocked() -> Bool {
        isLocked(session: CGSessionCopyCurrentDictionary() as? [String: Any])
    }

    /// No session dictionary (no window-server session) or no key is how an unlocked session reports itself.
    public static func isLocked(session: [String: Any]?) -> Bool {
        (session?[screenIsLockedKey] as? NSNumber)?.boolValue ?? false
    }
}
