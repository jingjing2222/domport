#if DOMPORT_RUNTIME
import CryptoKit
import Domport
import UIKit

/// Probe standard UIAccessibility APIs on the installed host. A normal device
/// launch keeps assistive focus and every action under VoiceOver's control.
final class RuntimePlaygroundController: UIViewController {
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 7, runtime: runtime)
    private let status = UILabel()
    private let advance = UIButton(type: .system)
    private let scripted = ProcessInfo.processInfo.arguments.contains("domport-accessibility-test")
    private var phase = "Starting"
    private var digest = ""
    private var error = ""
    private var observations: [[String: Any]] = []
    private var snapshots: [[String: Any]] = []
    private var original: NSObject?
    private var disabledRejected = false
    private var retiredRejected = false
    private var revision: UInt64 = 0
    private var generation: UInt64 = 0
    private var elements: [NSObject] { host.accessibilityElements as? [NSObject] ?? [] }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.frame = CGRect(x: 16, y: 64, width: 240, height: 48)
        status.accessibilityIdentifier = "access.status"
        status.text = phase
        view.addSubview(status)
        if scripted {
            advance.frame = CGRect(x: 260, y: 64, width: 110, height: 48)
            advance.setTitle("Continue", for: .normal)
            advance.accessibilityIdentifier = "access.advance"
            advance.addTarget(self, action: #selector(advanceProbe), for: .touchUpInside)
            view.addSubview(advance)
        }
        host.frame = CGRect(x: 16, y: 125, width: 320, height: 455)
        view.addSubview(host)
        host.onError = { [weak self] failure in self?.fail(failure.code) }
        host.onAccessibilityObservation = { [weak self] event in self?.observe(event) }
        do {
            let source = try Data(contentsOf: Bundle.main.url(forResource: "render", withExtension: "js")!)
            digest = SHA256.hash(data: source).map { String(format: "%02x", $0) }.joined()
            try runtime.loadTestScript(LocalDocument(baseURL: URL(string: "https://fixture.invalid/access.js")!,
                                                     content: source))
        } catch { fail(String(describing: error)) }
    }

    private func named(_ name: String) -> NSObject? { elements.first { $0.accessibilityLabel == name } }

    private func observe(_ event: AccessibilityObservation) {
        observations.append(["phase": event.phase, "node": event.node, "view": event.view, "sequence": event.sequence,
                             "action": event.action, "main": Thread.isMainThread, "voiceOver": UIAccessibility.isVoiceOverRunning])
        guard event.phase == "installed" else { save(); return }
        revision = host.revision
        generation = host.generation
        if original == nil { original = named("Save reader") }
        if !scripted { record("VoiceOver"); return }
        if phase == "Starting" { record("Ready"); return }
        DispatchQueue.main.async { [weak self] in self?.progress() }
    }

    @objc private func advanceProbe() {
        switch phase {
        case "Ready":
            guard let field = named("Your name") as? UITextField,
                  let disabled = named("Unavailable") else { fail("missing field or disabled button"); return }
            disabledRejected = !disabled.accessibilityActivate()
            phase = "Focus"
            field.accessibilityElementDidBecomeFocused()
            if !field.accessibilityActivate() { fail("activation refused") }
        case "Flattened":
            phase = "Updating"
            if original?.accessibilityActivate() != true { fail("lost action") }
        case "Finished":
            host.dispose()
            retiredRejected = original?.accessibilityActivate() == false
            phase = "Retired"
            status.text = phase
            save()
        default: fail("unexpected transition")
        }
    }

    private func progress() {
        switch phase {
        case "Focus":
            guard let field = named("Your name") as? UITextField, field.isFirstResponder else { return }
            phase = "Typing"
            field.insertText("Mina")
        case "Typing":
            guard let field = named("Your name") as? UITextField, field.text == "Mina",
                  let target = original else { return }
            field.accessibilityElementDidLoseFocus()
            target.accessibilityElementDidBecomeFocused()
            phase = "Saving"
            if !target.accessibilityActivate() { fail("save refused") }
        case "Saving":
            if named("Saved Mina") != nil { record("Flattened") }
        case "Updating":
            guard named("Updated 2 Mina") != nil, let slider = named("Number of copies") else { return }
            phase = "Adjusting"
            slider.accessibilityIncrement()
        case "Adjusting":
            if named("Number of copies")?.accessibilityValue == "5" { record("Finished") }
        default: break
        }
    }

    private func record(_ stage: String) {
        phase = stage
        status.text = stage
        let rows: [[String: Any]] = elements.map { object in
            let frame = object.accessibilityFrame
            var role = "text"
            let traits = object.accessibilityTraits
            if object is UITextField { role = "editor" }
            else if traits.contains(.header) { role = "heading" }
            else if traits.contains(.link) { role = "link" }
            else if traits.contains(.adjustable) { role = "slider" }
            else if traits.contains(.button) { role = "button" }
            if #available(iOS 17, *), traits.contains(.toggleButton) { role = "checkbox" }
            return ["name": object.accessibilityLabel ?? "", "role": role, "hint": object.accessibilityHint ?? "",
                    "value": object.accessibilityValue ?? "", "disabled": traits.contains(.notEnabled),
                    "selected": traits.contains(.selected), "frame": [frame.minX, frame.minY, frame.width, frame.height],
                    "textPath": object.accessibilityPath != nil]
        }
        snapshots.append(["phase": stage, "rows": rows, "hasView": host.mountedView(id: 5) != nil,
                          "same": original != nil && elements.contains { $0 === original },
                          "focused": host.accessibilityFocusedNode ?? 0, "revision": host.revision])
        save()
    }

    private func fail(_ message: String) { error = message; phase = "Failed"; status.text = phase; save() }
    private func save() {
        let trace: [String: Any] = [
            "sha": Bundle.main.infoDictionary?["DomportBuild"] as? String ?? "", "generation": generation,
            "revision": revision, "phase": phase, "error": error, "digest": digest, "automated": scripted,
            "events": observations, "snapshots": snapshots, "disabledRejected": disabledRejected,
            "retiredRejected": retiredRejected, "screenReader": "VoiceOver"
        ]
        let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("accessibility.json")
        do { try JSONSerialization.data(withJSONObject: trace).write(to: file, options: .atomic) }
        catch { status.text = "Recording error" }
    }
}
#endif
