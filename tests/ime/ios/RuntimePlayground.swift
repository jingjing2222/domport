#if DOMPORT_RUNTIME
import CryptoKit
import Domport
import UIKit

/// The controlled probe drives UITextInput directly. A normal launch leaves
/// the same controls available to the device keyboard for physical review.
final class RuntimePlaygroundController: UIViewController, UITextFieldDelegate {
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 7, runtime: runtime)
    private let status = UILabel()
    private let reference = UITextField()
    private let automated = ProcessInfo.processInfo.arguments.contains("domport-ime-test")
    private var events: [[String: Any]] = []
    private var baseline: [[String: Any]] = []
    private var hosted: [[String: Any]] = []
    private var first: UITextField?
    private var second: UITextView?
    private var phase = "Starting"
    private var output = ""
    private var error = ""
    private var digest = ""
    private var taps: [UInt64] = []
    private var baselineDone = false
    private var lastSent: UInt64 = 0
    private var lastApplied: UInt64 = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.frame = CGRect(x: 16, y: 64, width: 350, height: 48)
        status.accessibilityIdentifier = "ime.status"
        status.text = phase
        view.addSubview(status)
        host.frame = CGRect(x: 16, y: 125, width: 320, height: 330)
        view.addSubview(host)
        reference.frame = CGRect(x: 16, y: 335, width: 300, height: 50)
        reference.borderStyle = .roundedRect
        reference.placeholder = "Native baseline"
        view.addSubview(reference)
        if !automated {
            reference.delegate = self
            reference.addTarget(self, action: #selector(baselineChanged), for: [.editingChanged, .editingDidEnd])
        }
        if automated { host.onTap = { [weak self] tap in self?.taps.append(tap.viewId) } }
        host.onError = { [weak self] failure in self?.fail(failure.code) }
        host.onEditorObservation = { [weak self] event in self?.observe(event) }
        runtime.onEvent = { [weak self] event in
            guard let self, case .mounted = event,
                  let title = (host.mountedView(id: 4) as? UIButton)?.currentTitle, title.hasPrefix("{") else { return }
            output = title
            setPhase("Finished")
        }
        do {
            let source = try Data(contentsOf: Bundle.main.url(forResource: "render", withExtension: "js")!)
            digest = SHA256.hash(data: source).map { String(format: "%02x", $0) }.joined()
            try runtime.loadTestScript(LocalDocument(baseURL: URL(string: "https://fixture.invalid/ime.js")!,
                                                     content: source))
        } catch { fail(String(describing: error)) }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard automated else { baselineDone = true; ready(); return }
        guard reference.becomeFirstResponder() else { fail("baseline focus"); return }
        run(reference, step: 0)
    }

    private func ready() {
        guard phase == "Starting", baselineDone, first != nil, second != nil else { return }
        setPhase(automated ? "Ready" : "Enter test text, then record")
    }

    private func observe(_ event: EditorObservation) {
        events.append(["phase": event.phase, "view": event.viewId, "sequence": event.sequence,
                       "command": event.command, "intent": event.intent, "main": Thread.isMainThread])
        if event.phase == "submitted" {
            lastSent = event.sequence
            if !automated, event.viewId == 2, let first {
                hosted.append(manualState(first))
                save()
            }
        }
        if event.phase == "applied" { lastApplied = max(lastApplied, event.sequence) }
        if first == nil { first = host.nativeEditor(id: 2) as? UITextField }
        if second == nil { second = host.nativeEditor(id: 3) as? UITextView }
        ready()
        if automated, phase == "Ready", let first, first.isFirstResponder {
            setPhase("Editing")
            after(0.25) { [weak self] in self?.run(first, step: 0) }
        }
        if automated, phase == "Next", let second, second.isFirstResponder {
            setPhase("Multiline")
            after(0.25) { [weak self] in
                guard let self, second.text == "A나Z" else { self?.fail("emoji"); return }
                second.selectedRange = NSRange(location: 2, length: 0)
                second.insertText("\n")
                after(0.15) { [weak self] in self?.setPhase("Report") }
            }
        }
    }

    private func after(_ seconds: Double, _ action: @escaping @MainActor () -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: action)
    }

    private func positions(_ field: UITextField, _ range: UITextRange?) -> [Int] {
        guard let range else { return [-1, -1] }
        return [range.start, range.end].map { field.offset(from: field.beginningOfDocument, to: $0) }
    }

    private func manualState(_ field: UITextField) -> [String: Any] {
        ["value": field.text ?? "", "selection": positions(field, field.selectedTextRange),
         "marked": positions(field, field.markedTextRange), "ns": String(DispatchTime.now().uptimeNanoseconds)]
    }

    @objc private func baselineChanged() {
        baseline.append(manualState(reference))
        save()
    }

    func textFieldDidChangeSelection(_ textField: UITextField) { baselineChanged() }

    private func run(_ field: UITextField, step: Int, retries: Int = 100) {
        guard error.isEmpty, field.isFirstResponder else { fail("lost first responder"); return }
        let plain = field === reference
        if !plain && lastApplied != lastSent {
            guard retries > 0 else { fail("missing editor acknowledgment \(lastSent)"); return }
            after(0.02) { [weak self] in self?.run(field, step: step, retries: retries - 1) }
            return
        }
        let operations = ["initial", "initial jamo", "vowel", "final", "resyllabify", "commit",
                          "middle", "delete", "paste", "end", "rapid",
                          "emoji prefix", "compound final", "split final", "compound commit", "replace vowel", "flag paste"]
        let pastePending = (step == 8 && field.text != "한가") ||
            (step == 16 && field.text != "한가ab👩🏽‍💻달🇰🇷")
        if pastePending && retries > 0 {
            after(0.02) { [weak self] in self?.run(field, step: step, retries: retries - 1) }
            return
        }
        if step < operations.count {
            let state: [String: Any] = ["step": operations[step], "value": field.text ?? "",
                "selection": positions(field, field.selectedTextRange),
                "marked": positions(field, field.markedTextRange)]
            if plain { baseline.append(state) } else { hosted.append(state) }
            save()
        }
        func caret(_ offset: Int) {
            if let position = field.position(from: field.beginningOfDocument, offset: offset) {
                field.selectedTextRange = field.textRange(from: position, to: position)
            }
        }
        switch step {
        case 0...3:
            let text = ["ㄱ", "가", "각", "가가"][step]
            field.setMarkedText(text, selectedRange: NSRange(location: text.utf16.count, length: 0))
        case 4: field.unmarkText()
        case 5: caret(1)
        case 6: field.deleteBackward()
        case 7: field.paste(itemProviders: [NSItemProvider(object: "한" as NSString)])
        case 8: caret(2)
        case 9:
            field.insertText("a")
            field.insertText("b")
        case 10: field.insertText("👩🏽‍💻")
        case 11, 12:
            let syllables = step == 11 ? "닭" : "달가"
            field.setMarkedText(syllables, selectedRange: NSRange(location: syllables.utf16.count, length: 0))
        case 13: field.unmarkText()
        case 14:
            guard let start = field.position(from: field.beginningOfDocument, offset: 12),
                  let end = field.position(from: start, offset: 1),
                  let range = field.textRange(from: start, to: end)
            else { fail("missing resyllabified range"); return }
            field.selectedTextRange = range
        case 15: field.paste(itemProviders: [NSItemProvider(object: "🇰🇷" as NSString)])
        case 16:
            guard !plain else {
                reference.resignFirstResponder()
                reference.removeFromSuperview()
                baselineDone = true
                ready()
                return
            }
            field.insertText("!")
        default:
            guard field.text == "한가ab👩🏽‍💻달🇰🇷" else { fail("cancelable beforeinput"); return }
            setPhase("Next")
            return
        }
        after(0.075) { [weak self] in self?.run(field, step: step + 1) }
    }

    private func fail(_ message: String) {
        if error.isEmpty { error = message }
        setPhase("Failed")
    }

    private func setPhase(_ value: String) {
        phase = value
        status.text = value
        save()
    }

    private func save() {
        let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("ime.json")
        let trace: [String: Any] = [
            "sha": Bundle.main.infoDictionary?["DomportBuild"] as? String ?? "",
            "digest": digest, "phase": phase, "events": events, "baseline": baseline, "hosted": hosted,
            "taps": taps, "output": output, "error": error, "automated": automated, "native": first?.text ?? "",
            "area": second?.text ?? "", "generation": host.generation, "revision": host.revision,
            "same": first != nil && first === host.nativeEditor(id: 2) && second === host.nativeEditor(id: 3)
        ]
        do { try JSONSerialization.data(withJSONObject: trace).write(to: url, options: .atomic) }
        catch { status.text = "Recording error" }
    }
}
#endif
