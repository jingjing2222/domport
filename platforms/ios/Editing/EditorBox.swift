#if canImport(UIKit)
import UIKit

@MainActor final class EditorCoordinator {
    private weak var host: DomportView?
    private weak var port: (any NativeEditorPort)?
    private var sequence: UInt64 = 0
    private(set) var applying = false

    init(host: DomportView, port: any NativeEditorPort) {
        self.host = host
        self.port = port
    }

    func clear() {
        applying = true
        host?.endEditing(true)
        sequence = 0
        applying = false
    }

    func apply(_ plan: EditorPlan) throws {
        guard let host, host.surfaceId == plan.surface, host.generation == plan.generation,
              host.revision == plan.revision else { return }
        let targets = try plan.rows.map { row in
            guard let box = host.mountedView(id: row.view) as? EditorBox else {
                throw MountError.malformed
            }
            return (row, box)
        }
        applying = true
        var observations: [EditorObservation] = []
        for (row, box) in targets {
            let accept = row.command > box.command && row.through == box.sequence
            if accept { box.apply(row, coordinator: self) }
            observations.append(EditorObservation(phase: accept ? "applied" : "stale",
                viewId: row.view, sequence: row.through, command: row.command, intent: 0))
        }
        applying = false
        for event in observations where host.generation == plan.generation {
            host.onEditorObservation?(event)
        }
    }

    func submit(_ box: EditorBox, _ text: EditorText, _ intent: EditIntent) {
        guard !applying, let host, let port, host.mountedView(id: box.viewId) === box,
              box.superview != nil, box.command > 0, !host.isDisposed else { return }
        sequence += 1
        box.sequence = sequence
        let hit = NativeTap(surfaceId: host.surfaceId, generation: host.generation, revision: host.revision,
                            viewId: box.viewId, x: 0, y: 0, monotonicNs: DispatchTime.now().uptimeNanoseconds)
        port.sendEdit(NativeEdit(source: hit, sequence: sequence, basedOn: box.command, intent: intent, text: text))
        host.onEditorObservation?(EditorObservation(phase: "submitted", viewId: box.viewId, sequence: sequence,
                                                     command: box.command, intent: intent.rawValue))
    }
}

/// DPM1 reserves stable identity and geometry. Only revisioned DPE1 commands
/// can change the live UITextInput. A CSS reflow never recreates its keyboard.
@MainActor final class EditorBox: UIView, UITextFieldDelegate, UITextViewDelegate, UITextPasteDelegate {
    weak var coordinator: EditorCoordinator?
    var assistiveActivate: (() -> Bool)?
    var assistiveFocus: ((Bool) -> Void)?
    private(set) var input: (UIView & UITextInput)?
    private(set) var viewId: UInt64 = 0
    private(set) var command: UInt64 = 0
    var sequence: UInt64 = 0
    private var expectedFocus = false
    private var readOnly = false
    private var previous: EditorText?
    private var depth = 0
    var mountedFont: UIFont? { didSet { applyTextStyle() } }
    var mountedColor: UIColor? { didSet { applyTextStyle() } }

    // A font patch can precede creation of the editor or arrive during
    // composition. Never replace live text, selection, or the input mode.
    private func applyTextStyle() {
        guard let input, input.markedTextRange == nil else { return }
        if let field = input as? UITextField {
            if let mountedFont, field.font != mountedFont { field.font = mountedFont }
            if let mountedColor, field.textColor != mountedColor { field.textColor = mountedColor }
        } else if let area = input as? UITextView {
            if let mountedFont, area.font != mountedFont { area.font = mountedFont }
            if let mountedColor, area.textColor != mountedColor { area.textColor = mountedColor }
        }
    }

    func retirePresentation() {
        coordinator = nil
        sequence = 0
        command = 0
        expectedFocus = false
        previous = nil
    }

    func apply(_ row: EditorPlan.Row, coordinator: EditorCoordinator) {
        self.coordinator = coordinator
        viewId = row.view
        command = row.command
        expectedFocus = row.focused && !row.disabled
        readOnly = row.readOnly
        if input == nil {
            if row.multiline {
                let area = DomportTextView(frame: bounds, textContainer: nil)
                area.box = self
                area.delegate = self
                area.pasteDelegate = self
                area.backgroundColor = .clear
                area.font = UIFont.systemFont(ofSize: 16)
                input = area
            } else {
                let field = DomportTextField(frame: bounds)
                field.box = self
                field.delegate = self
                field.pasteDelegate = self
                field.addTarget(self, action: #selector(textChanged), for: .editingChanged)
                input = field
            }
            if let input {
                input.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                addSubview(input)
            }
        }
        guard let input else { return }
        input.isUserInteractionEnabled = !row.disabled
        if let field = input as? UITextField {
            field.isEnabled = !row.disabled
            if field.isSecureTextEntry != row.password { field.isSecureTextEntry = row.password }
        } else if let area = input as? UITextView {
            area.isEditable = !row.readOnly && !row.disabled
        }
        // Only the native input manager creates and advances marked ranges.
        // Replacing even identical text loses its private composing spans.
        if input.markedTextRange == nil || row.text.marked == nil {
            if input.markedTextRange != nil { input.unmarkText() }
            if !value.utf8.elementsEqual(row.text.value.utf8) {
                if let field = input as? UITextField { field.text = row.text.value }
                if let area = input as? UITextView { area.text = row.text.value }
            }
        }
        applyTextStyle()
        if expectedFocus && !input.isFirstResponder { input.becomeFirstResponder() }
        if !expectedFocus && input.isFirstResponder { input.resignFirstResponder() }
        if input.markedTextRange == nil, capture()?.selection != row.text.selection,
           let start = input.position(from: input.beginningOfDocument, offset: row.text.selection.lowerBound),
           let end = input.position(from: input.beginningOfDocument, offset: row.text.selection.upperBound) {
            input.selectedTextRange = input.textRange(from: start, to: end)
        }
        previous = capture()
    }

    private var value: String {
        (input as? UITextField)?.text ?? (input as? UITextView)?.text ?? ""
    }

    private func capture() -> EditorText? {
        guard let input else { return nil }
        let text = value
        let length = text.utf16.count
        func offsets(_ range: UITextRange?) -> Range<Int>? {
            guard let range else { return nil }
            let start = input.offset(from: input.beginningOfDocument, to: range.start)
            let end = input.offset(from: input.beginningOfDocument, to: range.end)
            guard start >= 0, start <= end, end <= length else { return nil }
            return start..<end
        }
        let selected = offsets(input.selectedTextRange) ?? length..<length
        return EditorText(value: text, selection: selected, marked: offsets(input.markedTextRange))
    }

    func begin() { depth += 1 }
    func finish(_ intent: EditIntent) {
        depth -= 1
        changed(intent)
    }

    private func changed(_ intent: EditIntent) {
        guard depth == 0, let coordinator, !coordinator.applying, let text = capture(),
              intent == .focus || intent == .blur || text != previous else { return }
        previous = text
        coordinator.submit(self, text, intent)
    }

    func textPasteConfigurationSupporting(_ supporting: any UITextPasteConfigurationSupporting,
        performPasteOf string: NSAttributedString, to range: UITextRange) -> UITextRange {
        guard let input, input.isFirstResponder, !readOnly else { return range }
        let start = input.offset(from: input.beginningOfDocument, to: range.start)
        let value = (input is UITextField)
            ? string.string.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
            : string.string.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        begin()
        defer { finish(.paste) }
        input.replace(range, withText: value)
        guard let lower = input.position(from: input.beginningOfDocument, offset: start),
              let upper = input.position(from: lower, offset: value.utf16.count),
              let replacement = input.textRange(from: lower, to: upper) else { return range }
        input.selectedTextRange = input.textRange(from: upper, to: upper)
        return replacement
    }

    @objc private func textChanged() { changed(.insert) }
    func textFieldShouldBeginEditing(_ textField: UITextField) -> Bool { expectedFocus }
    func textViewShouldBeginEditing(_ textView: UITextView) -> Bool { expectedFocus }
    func textFieldDidBeginEditing(_ textField: UITextField) { changed(.focus) }
    func textFieldDidEndEditing(_ textField: UITextField) { changed(.blur) }
    func textFieldDidChangeSelection(_ textField: UITextField) { changed(.selection) }
    func textViewDidBeginEditing(_ textView: UITextView) { changed(.focus) }
    func textViewDidEndEditing(_ textView: UITextView) { changed(.blur) }
    func textViewDidChange(_ textView: UITextView) { changed(.insert) }
    func textViewDidChangeSelection(_ textView: UITextView) { changed(.selection) }
    func textField(_ textField: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
        !readOnly
    }
}

// Text selection can use a recognizer that is not a UITapGestureRecognizer.
// Restrict coexistence to the path from the hit view to this exact editor.
@MainActor func allowsEditorTap(with peer: UIGestureRecognizer, input: UIView, hit: UIView) -> Bool {
    guard input.isUserInteractionEnabled, let owner = peer.view,
          owner === input || owner.isDescendant(of: input),
          hit === owner || hit.isDescendant(of: owner) else { return false }
    if let tap = peer as? UITapGestureRecognizer {
        return tap.numberOfTapsRequired == 1 && tap.numberOfTouchesRequired == 1
    }
    return !(peer is UIPanGestureRecognizer || peer is UISwipeGestureRecognizer ||
             peer is UILongPressGestureRecognizer || peer is UIPinchGestureRecognizer ||
             peer is UIRotationGestureRecognizer)
}
#endif
