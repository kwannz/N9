// 职责：授权引导窗口的英文、简体与繁体中文文案。
// 边界：只有文案与语言选择，界面布局在 main.swift。
// 不变量：只有中文有译文，其余语言一律回落到英文；繁体是 N9 在 Orca 之外加的，因为 N9 的界面提供 zh-Hant。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import Foundation

public struct PermissionWindowCopy: Equatable, Sendable {
    public let windowTitle: String
    public let checkingTitle: String
    public let readyTitle: String
    public let enableTitle: String
    public let checkingSubtitle: String
    public let readySubtitle: String
    public let permissionSubtitle: String
    public let accessibilityTitle: String
    public let accessibilityDetail: String
    public let screenshotsTitle: String
    public let screenshotsDetail: String
    public let screenRecordingDescription: String
    public let allowButton: String
    public let doneButton: String
    public let dragWindowTitle: String
    public let dragAccessibilityInstruction: String
    public let dragScreenshotsInstruction: String
    public let closeButtonDescription: String

    public init(localeIdentifier: String?) {
        let normalized = (localeIdentifier ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        if normalized == "zh" || normalized.hasPrefix("zh-cn") || normalized.hasPrefix("zh-hans") {
            self = Self.chinese
        } else if ["zh-hant", "zh-tw", "zh-hk", "zh-mo"].contains(where: normalized.hasPrefix) {
            self = Self.traditionalChinese
        } else {
            self = Self.english
        }
    }

    private static let english = PermissionWindowCopy(
        windowTitle: "Enable N9 Computer Use",
        checkingTitle: "Checking Computer Use",
        readyTitle: "Computer Use is Ready",
        enableTitle: "Enable N9 Computer Use",
        checkingSubtitle: "Checking Accessibility and Screenshots.",
        readySubtitle: "N9 can use local apps when you ask.",
        permissionSubtitle: "Grant permissions so N9 can use apps when you ask.",
        accessibilityTitle: "Accessibility",
        accessibilityDetail: "Read and control app interfaces",
        screenshotsTitle: "Screenshots",
        screenshotsDetail: "Capture windows for visual state",
        screenRecordingDescription: "Screen Recording",
        allowButton: "Allow",
        doneButton: "Done",
        dragWindowTitle: "Drag N9 Computer Use",
        dragAccessibilityInstruction: "Drag N9 Computer Use into the list above to allow Accessibility.",
        dragScreenshotsInstruction: "Drag N9 Computer Use into the list above to allow Screenshots.",
        closeButtonDescription: "Close"
    )

    private static let chinese = PermissionWindowCopy(
        windowTitle: "启用 N9 计算机使用功能",
        checkingTitle: "正在检查计算机使用权限",
        readyTitle: "计算机使用功能已就绪",
        enableTitle: "启用 N9 计算机使用功能",
        checkingSubtitle: "正在检查辅助功能和屏幕截图权限",
        readySubtitle: "当你提出要求时，N9 可以使用本地应用",
        permissionSubtitle: "授予权限，以便 N9 在你提出要求时使用应用",
        accessibilityTitle: "辅助功能",
        accessibilityDetail: "读取并控制应用界面",
        screenshotsTitle: "屏幕截图",
        screenshotsDetail: "捕获窗口以识别视觉状态",
        screenRecordingDescription: "屏幕录制",
        allowButton: "允许",
        doneButton: "完成",
        dragWindowTitle: "拖入 N9 Computer Use",
        dragAccessibilityInstruction: "将 N9 Computer Use 拖入上方列表以允许辅助功能",
        dragScreenshotsInstruction: "将 N9 Computer Use 拖入上方列表以允许屏幕截图",
        closeButtonDescription: "关闭"
    )

    private static let traditionalChinese = PermissionWindowCopy(
        windowTitle: "啟用 N9 電腦使用功能",
        checkingTitle: "正在檢查電腦使用權限",
        readyTitle: "電腦使用功能已就緒",
        enableTitle: "啟用 N9 電腦使用功能",
        checkingSubtitle: "正在檢查輔助使用和螢幕截圖權限",
        readySubtitle: "當你提出要求時，N9 可以使用本機應用程式",
        permissionSubtitle: "授予權限，讓 N9 在你提出要求時使用應用程式",
        accessibilityTitle: "輔助使用",
        accessibilityDetail: "讀取並控制應用程式介面",
        screenshotsTitle: "螢幕截圖",
        screenshotsDetail: "擷取視窗以辨識畫面狀態",
        screenRecordingDescription: "螢幕錄製",
        allowButton: "允許",
        doneButton: "完成",
        dragWindowTitle: "拖入 N9 Computer Use",
        dragAccessibilityInstruction: "將 N9 Computer Use 拖入上方列表以允許輔助使用",
        dragScreenshotsInstruction: "將 N9 Computer Use 拖入上方列表以允許螢幕截圖",
        closeButtonDescription: "關閉"
    )

    private init(
        windowTitle: String,
        checkingTitle: String,
        readyTitle: String,
        enableTitle: String,
        checkingSubtitle: String,
        readySubtitle: String,
        permissionSubtitle: String,
        accessibilityTitle: String,
        accessibilityDetail: String,
        screenshotsTitle: String,
        screenshotsDetail: String,
        screenRecordingDescription: String,
        allowButton: String,
        doneButton: String,
        dragWindowTitle: String,
        dragAccessibilityInstruction: String,
        dragScreenshotsInstruction: String,
        closeButtonDescription: String
    ) {
        self.windowTitle = windowTitle
        self.checkingTitle = checkingTitle
        self.readyTitle = readyTitle
        self.enableTitle = enableTitle
        self.checkingSubtitle = checkingSubtitle
        self.readySubtitle = readySubtitle
        self.permissionSubtitle = permissionSubtitle
        self.accessibilityTitle = accessibilityTitle
        self.accessibilityDetail = accessibilityDetail
        self.screenshotsTitle = screenshotsTitle
        self.screenshotsDetail = screenshotsDetail
        self.screenRecordingDescription = screenRecordingDescription
        self.allowButton = allowButton
        self.doneButton = doneButton
        self.dragWindowTitle = dragWindowTitle
        self.dragAccessibilityInstruction = dragAccessibilityInstruction
        self.dragScreenshotsInstruction = dragScreenshotsInstruction
        self.closeButtonDescription = closeButtonDescription
    }
}
