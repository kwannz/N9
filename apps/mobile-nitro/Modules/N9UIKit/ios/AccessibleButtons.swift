// 职责：给渲染器的可点视图补上 VoiceOver 的名称、按钮角色和禁用/选中状态；渲染器自己没有读屏属性。
// 边界：只用 UIKit 从外部设置，不改第三方渲染器；是否可点、名称和状态由 JS 的 Pressable 决定。
// 不变量：视图里还有别的控件时不合并成一个元素，那些控件必须能单独读到。
internal import UIKit

@MainActor
enum AccessibleButtons {
  /// Views marked here, so an outer one knows it holds buttons of its own.
  private static let buttons = NSHashTable<UIView>.weakObjects()
  /// The element standing for a row that also holds buttons. VoiceOver keeps its place by identity.
  private static let rows = NSMapTable<UIView, RowElement>.weakToStrongObjects()

  /// An empty `label` reads the text inside the view.
  static func mark(_ view: UIView, as button: ButtonAccessibility) {
    buttons.add(view)
    var traits: UIAccessibilityTraits = .button
    if button.disabled { traits.insert(.notEnabled) }
    if button.selected { traits.insert(.selected) }
    if button.checked != nil { traits.insert(.toggleButton) }
    let value = button.checked.map { $0 ? "1" : "0" }
    let name = { [weak view] in button.label.isEmpty ? view.map(text(in:)) : button.label }
    let isOneElement = { [weak view] in view.map { controls(in: $0).isEmpty } ?? false }
    view.accessibilityElementsHidden = button.hidden
    view.isAccessibilityElementBlock = { !button.hidden && isOneElement() }
    view.accessibilityLabelBlock = { isOneElement() ? name() : nil }
    view.accessibilityValueBlock = { isOneElement() ? value : nil }
    view.accessibilityTraitsBlock = { isOneElement() ? traits : .none }
    view.accessibilityElementsBlock = { [weak view] in
      guard let view else { return nil }
      let inner = controls(in: view)
      guard !inner.isEmpty else { return nil }
      // A native menu laid over the whole button is that button.
      if inner.count == 1, inner[0].convert(inner[0].bounds, to: view).contains(view.bounds) {
        return inner
      }
      let row = rows.object(forKey: view) ?? RowElement(accessibilityContainer: view)
      rows.setObject(row, forKey: view)
      row.accessibilityLabel = name()
      row.accessibilityTraits = traits
      row.accessibilityValue = value
      return [row] + inner
    }
  }

  /// The outermost controls inside `view`.
  private static func controls(in view: UIView) -> [UIView] {
    view.subviews.flatMap { child -> [UIView] in
      if child.isHidden || child.alpha == 0 || child.accessibilityElementsHidden { return [] }
      let isControl = buttons.contains(child) || child is UIControl || child is UITextView
      return isControl ? [child] : controls(in: child)
    }
  }

  /// What the labels in `view` say, top to bottom, leaving out those of its inner controls.
  static func text(in view: UIView) -> String {
    func labels(_ view: UIView) -> [String] {
      view.subviews.flatMap { child -> [String] in
        if child.isHidden || child.alpha == 0 || buttons.contains(child) || child is UIControl { return [] }
        if let label = child as? UILabel { return [label.accessibilityLabel ?? ""] }
        return labels(child)
      }
    }
    return labels(view).filter { !$0.isEmpty }.joined(separator: ", ")
  }

  /// The largest part of the row beside its inner controls, so a touch on one of them reads that one.
  private final class RowElement: UIAccessibilityElement {
    override var accessibilityFrame: CGRect {
      get {
        guard let row = accessibilityContainer as? UIView else { return .zero }
        let all = row.bounds
        let inner = AccessibleButtons.controls(in: row)
          .reduce(CGRect.null) { $0.union($1.convert($1.bounds, to: row)) }
          .intersection(all)
        let beside = [
          CGRect(x: 0, y: 0, width: inner.minX, height: all.height),
          CGRect(x: inner.maxX, y: 0, width: all.width - inner.maxX, height: all.height),
          CGRect(x: 0, y: 0, width: all.width, height: inner.minY),
          CGRect(x: 0, y: inner.maxY, width: all.width, height: all.height - inner.maxY),
        ]
        let free = inner.isNull ? all : beside.max { $0.width * $0.height < $1.width * $1.height } ?? all
        return UIAccessibility.convertToScreenCoordinates(free, in: row)
      }
      set {}
    }
  }
}
