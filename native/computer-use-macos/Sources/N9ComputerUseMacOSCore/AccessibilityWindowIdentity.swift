// 职责：把 AX 窗口元素解析成 CoreGraphics 窗口号。
// 边界：只读窗口身份，供 main.swift 在投递输入前比对目标。
// 不变量：返回 nil 才允许退回几何匹配；身份读取失败必须抛错，拒绝输入。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.

import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

public enum AccessibilityWindowIdentity {
    private enum Failure: Error {
        case unreadable
    }

    /// Nil permits geometry fallback; unreadable identity must refuse input.
    public static func windowID(of element: AXUIElement) throws -> CGWindowID? {
        var nativeAbsent = true
        if let getWindow {
            var windowID: CGWindowID = 0
            let status = getWindow(element, &windowID)
            if status == .success, windowID != 0 { return windowID }
            nativeAbsent = status == .attributeUnsupported || status == .noValue
        }

        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(element, "AXWindowNumber" as CFString, &value) {
        case .success:
            guard let number = value as? NSNumber,
                  CFGetTypeID(number) != CFBooleanGetTypeID(),
                  let windowID = CGWindowID(exactly: number.doubleValue), windowID != 0
            else { throw Failure.unreadable }
            return windowID
        case .attributeUnsupported, .noValue:
            guard nativeAbsent else { throw Failure.unreadable }
            return nil
        default:
            throw Failure.unreadable
        }
    }

    private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

    // AppKit and WebKit windows often omit AXWindowNumber.
    private static let getWindow: GetWindow? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
        // SAFETY: HIServices exports AXError _AXUIElementGetWindow(AXUIElementRef, CGWindowID *).
        return unsafeBitCast(symbol, to: GetWindow.self)
    }()
}
