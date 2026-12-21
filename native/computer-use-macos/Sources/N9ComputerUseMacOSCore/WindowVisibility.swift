// 职责：描述窗口所处位置及其可接受的后台输入。
// 边界：纯状态与判定，由 main.swift 填充。
// 不变量：舞台外窗口上的坐标会落到缩略图，因此不接受指针输入。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

/// Where an observed window is, which decides the background input it can take.
public enum WindowVisibility: Equatable {
    case onScreen
    case minimized
    case appHidden
    case otherSpace
    /// In another Stage Manager stage; `inStrip` when CoreGraphics still reports its thumbnail on screen.
    case offStage(inStrip: Bool)

    public var reason: String {
        switch self {
        case .onScreen: "is on screen"
        case .minimized: "is minimized"
        case .appHidden: "belongs to a hidden app"
        case .otherSpace: "is on another Space"
        case .offStage: "is in another Stage Manager stage"
        }
    }

    public var isOffStage: Bool {
        if case .offStage = self { true } else { false }
    }

    /// Points on an off-stage window would land on its strip thumbnail.
    public var takesBackgroundPointer: Bool {
        self == .onScreen
    }

    /// Keys go to the window, not a point, so a window whose thumbnail is on screen takes them like an on-screen one.
    public var takesBackgroundKeys: Bool {
        switch self {
        case .onScreen, .offStage(inStrip: true): true
        case .minimized, .appHidden, .otherSpace, .offStage(inStrip: false): false
        }
    }
}
