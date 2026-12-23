// 职责：判断在当前焦点上打字会不会触发控件动作。
// 边界：纯判定，角色由调用方读取。
// 不变量：列表、按钮等控件不会存储文字，必须如实提示。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

/// Where text typed at the focus goes when the focused element is not a text field.
public enum TypedTextFocus {
    /// Native controls that never store typed text: keys sent while one has focus select, press or do nothing.
    /// Not windows or tables: a terminal or canvas reports its window as focused, and a spreadsheet its grid.
    static let controlRoles: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle",
        "AXSlider", "AXTabGroup", "AXList", "AXOutline", "AXToolbar",
    ]

    /// Whether text typed while an element of this role has focus goes to the control instead of into a field.
    public static func actsOnTypedKeys(role: String?) -> Bool {
        role.map(controlRoles.contains) ?? false
    }
}
