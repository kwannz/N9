// 职责：判断一个 AX 角色与子角色是否代表真正的窗口。
// 边界：纯判定，子角色按需读取，不做其他 AX 调用。
// 不变量：AXLayoutArea 只有带窗口子角色才算窗口，内部画布不算。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import ApplicationServices

public enum AccessibilityWindowRole {
    private static let windowSubroles: Set<String> = [
        "AXStandardWindow", "AXDialog", "AXSystemDialog", "AXFloatingWindow", "AXSystemFloatingWindow"
    ]

    public static func isWindow(role: String?, subrole: () -> String?) -> Bool {
        if role == "AXWindow" { return true }
        // Premiere exposes its windows as layout areas, a role also used for inner canvases.
        guard role == "AXLayoutArea" else { return false }
        return subrole().map(windowSubroles.contains) ?? false
    }

    static func isWindow(_ element: AXUIElement, role: String?) -> Bool {
        isWindow(role: role) {
            var subrole: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole) == .success else { return nil }
            return subrole as? String
        }
    }
}
