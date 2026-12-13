#if DOMPORT_RUNTIME
import Domport
import UIKit

/// Staged only for the framework UI tests. The controls below the status bar
/// are all created by the SDK's mount transactions.
final class RuntimePlaygroundController: UIViewController {
    private typealias Row = [String: Any]
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 73, runtime: runtime)
    private let phase = UILabel()
    private let close = UIButton(type: .system)
    private var fixture = ""
    private var initial: [String: UIView] = [:]
    private var initialField: UITextField?
    private var records: [Row] = []
    private var events: [Row] = []
    private var released = false
    private var documentThread: UInt32 = 0
    private var stackSize: Int = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        phase.text = "Loading"
        phase.textColor = .black
        phase.accessibilityIdentifier = "phase"
        close.accessibilityIdentifier = "close"
        close.setTitle("Dispose", for: .normal)
        close.addTarget(self, action: #selector(dispose), for: .touchUpInside)
        let bar = UIStackView(arrangedSubviews: [phase, close])
        let stack = UIStackView(arrangedSubviews: [bar, host])
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: guide.topAnchor),
            stack.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
            bar.heightAnchor.constraint(equalToConstant: 44)
        ])
        fixture = ProcessInfo.processInfo.environment["FRAMEWORK_FIXTURE"]!
        runtime.onEvent = { [weak self] event in self?.observe(event) }
        host.onTap = { [weak self] tap in self?.recordTap("tap", tap) }
        do {
            let url = Bundle.main.url(forResource: "variant", withExtension: "js")!
            let bytes = try JSONDecoder().decode([String: Data].self, from: Data(contentsOf: url))
            try runtime.loadFrameworkFixture(bytes[fixture]!)
        } catch { fail("\(error)") }
    }

    private func recordTap(_ event: String, _ tap: NativeTap) {
        events.append(["event": event, "id": tap.viewId, "revision": tap.revision, "generation": tap.generation,
                       "ns": String(tap.monotonicNs), "x": tap.x, "y": tap.y])
    }

    private func observe(_ event: RuntimeEvent) {
        do {
            switch event {
            case .started(let thread): documentThread = thread
            case .committed(let generation):
                events.append(["event": "commit", "generation": generation])
                runtime.requestFrame()
            case .mounted(let generation, let revision, _):
                events.append(["event": "mount", "generation": generation, "revision": revision])
            case .acknowledged(let generation, let revision, let applied):
                guard applied else { return fail("Rejected mount") }
                events.append(["event": "ack", "generation": generation, "revision": revision])
            case .idle(let generation):
                try runtime.inspectFramework(generation: generation)
            case .deliveredTap(let tap):
                recordTap("delivery", tap)
                if released || !fixture.hasSuffix("-hydrate") { runtime.requestFrame() }
            case .frameworkSnapshot(let data, let stack):
                stackSize = stack
                try inspect(data)
            case .failed(_, let op, let code): fail("\(op) \(code)")
            case .staleTap(_): fail("Stale tap")
            case .closed(let status):
                guard status == 0, host.isDisposed,
                      initial.values.allSatisfy({ !$0.isDescendant(of: host) }),
                      initialField?.isDescendant(of: host) == false else {
                    return fail("Incomplete disposal")
                }
                events.append(["event": "closed", "status": status])
                try save("closed")
            default: break
            }
        } catch { fail("\(error)") }
    }

    private func inspect(_ data: Data) throws {
        let snapshot = try JSONSerialization.jsonObject(with: data) as! Row
        let nodes = snapshot["nodes"] as! [String: Row]
        let report = snapshot["report"] as? Row
        var native: Row = [:]
        for key in ["action", "hint", "note"] {
            let id = (nodes[key]!["id"] as! NSNumber).uint64Value
            guard let view = host.mountedView(id: id) else { return fail("No view for \(key) \(id)") }
            if initial[key] == nil {
                initial[key] = view
                if key != "note" { view.accessibilityIdentifier = key }
            }
            guard initial[key] === view, view.isDescendant(of: host) else { return fail("Replaced \(key)") }
            let rect = view.convert(view.bounds, to: host)
            native[key] = ["id": id, "object": String(describing: ObjectIdentifier(view)),
                           "x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
        }
        // The editor box participates in layout. Its live text field owns
        // focus and the typed value. Both must survive hydration and updates.
        let noteID = (nodes["note"]!["id"] as! NSNumber).uint64Value
        guard initial["action"] is UIButton, let box = initial["note"],
              let note = host.nativeEditor(id: noteID) as? UITextField,
              note.isDescendant(of: box) else { return fail("Missing native form controls") }
        if initialField == nil {
            initialField = note
            note.accessibilityIdentifier = "note"
        }
        guard initialField === note else { return fail("Replaced live editor") }
        if report == nil {
            note.autocapitalizationType = .none
            note.autocorrectionType = .no
            note.addTarget(self, action: #selector(typed(_:)), for: [.editingDidBegin, .editingChanged])
        }
        let label = report.map { "count\(($0["clicks"] as! [Row]).count)" } ?? "server"
        records.append(["phase": label, "snapshot": snapshot, "revision": host.revision,
                        "native": native, "editor": note.text ?? "", "focused": note.isFirstResponder])
        try save(label)
    }

    @objc private func typed(_ editor: UITextField) {
        guard !released else { return }
        guard editor.isFirstResponder else { return fail("Lost editor focus") }
        let value = editor.text ?? ""
        let expected = "preserved"
        // Require the actual focused editor to acknowledge each keystroke
        // before XCTest issues another one. Do not synthesize or retry text.
        let index = events.lazy.filter { $0["event"] as? String == "prefix" }.count
        guard value.count == index, expected.hasPrefix(value) else { return fail("Unexpected edit at \(index)") }
        events.append(["event": "prefix", "editor": value, "focused": editor.isFirstResponder])
        do {
            try save("typing\(index)")
            guard value == expected else { return }
            released = true
            events.append(["event": "typed", "editor": value, "focused": editor.isFirstResponder])
            try runtime.inspectFramework(generation: host.generation, editor: value)
        } catch { fail("\(error)") }
    }

    @objc private func dispose() { host.dispose() }

    private func fail(_ reason: String) {
        events.append(["event": "failed", "why": reason])
        try? save("failed \(reason)")
    }

    private func save(_ label: String) throws {
        let root = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let trace: Row = ["name": fixture, "phase": label, "events": events, "records": records,
                          "uiThread": pthread_mach_thread_np(pthread_self()), "documentThread": documentThread,
                          "stackSize": stackSize]
        let bytes = try JSONSerialization.data(withJSONObject: trace, options: [.sortedKeys, .prettyPrinted])
        try bytes.write(to: root.appendingPathComponent(fixture + ".json"), options: .atomic)
        phase.text = label
    }
}
#endif
