// 职责：校验点击次数、鼠标键等动作参数。
// 边界：纯函数，不接触 AX 或事件投递。
// 不变量：非法参数在发送任何输入之前就被拒绝。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

public struct ActionArgumentValidationError: Error, Equatable {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }
}

public enum MouseButtonSelection: String, Equatable, Sendable, CaseIterable {
    case left
    case right
    case middle

    /// Why: AXPress/AXShowMenu only model primary and secondary intent, so a middle
    /// click has no accessibility equivalent and must reach the app as real events.
    public var hasAccessibilityAction: Bool {
        self != .middle
    }
}

public enum ActionArgumentValidation {
    public static func positiveInteger(
        _ value: Double?,
        defaultValue: Int,
        name: String
    ) -> Result<Int, ActionArgumentValidationError> {
        guard let value else { return .success(defaultValue) }
        guard value.isFinite, value > 0, let parsed = boundedInteger(value, as: Int.self) else {
            return .failure(ActionArgumentValidationError("\(name) must be a positive integer"))
        }
        return .success(parsed)
    }

    public static func positiveNumber(
        _ value: Double?,
        defaultValue: Double,
        name: String
    ) -> Result<Double, ActionArgumentValidationError> {
        guard let value else { return .success(defaultValue) }
        guard value.isFinite, value > 0 else {
            return .failure(ActionArgumentValidationError("\(name) must be a positive number"))
        }
        return .success(value)
    }

    public static func mouseButton(
        _ value: String?
    ) -> Result<MouseButtonSelection, ActionArgumentValidationError> {
        guard let value else { return .success(.left) }
        guard let button = MouseButtonSelection(rawValue: value) else {
            return .failure(ActionArgumentValidationError("unsupported mouse button '\(value)'"))
        }
        return .success(button)
    }

    public static func scrollDirection(_ value: String) -> Result<ScrollDirection, ActionArgumentValidationError> {
        guard let direction = ScrollDirection(rawValue: value) else {
            return .failure(ActionArgumentValidationError("unsupported scroll direction: \(value)"))
        }
        return .success(direction)
    }
}
