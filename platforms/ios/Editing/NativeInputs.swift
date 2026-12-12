#if canImport(UIKit)
import UIKit

// A single input-manager call can trigger several delegate callbacks. Publish
// only the final immutable text and marked range when the outer call returns.
@MainActor final class DomportTextField: UITextField {
    weak var box: EditorBox?
    override func accessibilityActivate() -> Bool {
        box?.assistiveActivate?() ?? super.accessibilityActivate()
    }
    override func accessibilityElementDidBecomeFocused() {
        super.accessibilityElementDidBecomeFocused()
        box?.assistiveFocus?(true)
    }
    override func accessibilityElementDidLoseFocus() {
        super.accessibilityElementDidLoseFocus()
        box?.assistiveFocus?(false)
    }


    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        box?.begin()
        defer { box?.finish(.composition) }
        super.setMarkedText(markedText, selectedRange: selectedRange)
    }

    override func unmarkText() {
        box?.begin()
        defer { box?.finish(.composition) }
        super.unmarkText()
    }

    override func insertText(_ text: String) {
        box?.begin()
        defer { box?.finish(text == "\n" ? .lineBreak : .insert) }
        super.insertText(text)
    }

    override func deleteBackward() {
        box?.begin()
        defer { box?.finish(.backspace) }
        super.deleteBackward()
    }

    override func replace(_ range: UITextRange, withText text: String) {
        box?.begin()
        defer { box?.finish(.replace) }
        super.replace(range, withText: text)
    }

    override func paste(_ sender: Any?) {
        box?.begin()
        defer { box?.finish(.paste) }
        super.paste(sender)
    }
}

@MainActor final class DomportTextView: UITextView {
    weak var box: EditorBox?
    override func accessibilityActivate() -> Bool {
        box?.assistiveActivate?() ?? super.accessibilityActivate()
    }
    override func accessibilityElementDidBecomeFocused() {
        super.accessibilityElementDidBecomeFocused()
        box?.assistiveFocus?(true)
    }
    override func accessibilityElementDidLoseFocus() {
        super.accessibilityElementDidLoseFocus()
        box?.assistiveFocus?(false)
    }


    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        box?.begin()
        defer { box?.finish(.composition) }
        super.setMarkedText(markedText, selectedRange: selectedRange)
    }

    override func unmarkText() {
        box?.begin()
        defer { box?.finish(.composition) }
        super.unmarkText()
    }

    override func insertText(_ text: String) {
        box?.begin()
        defer { box?.finish(text == "\n" ? .lineBreak : .insert) }
        super.insertText(text)
    }

    override func deleteBackward() {
        box?.begin()
        defer { box?.finish(.backspace) }
        super.deleteBackward()
    }

    override func replace(_ range: UITextRange, withText text: String) {
        box?.begin()
        defer { box?.finish(.replace) }
        super.replace(range, withText: text)
    }

    override func paste(_ sender: Any?) {
        box?.begin()
        defer { box?.finish(.paste) }
        super.paste(sender)
    }
}

#endif
