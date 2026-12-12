#if DOMPORT_RUNTIME
import CryptoKit
import Domport
import UIKit

/// The linked example observes the host and the VM independently. Only the
/// script changes the mounted view's geometry and color.
final class RuntimePlaygroundController: UIViewController {
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 7, runtime: runtime)
    private let status = UILabel()
    private let reload = UIButton(type: .system)
    private let dispose = UIButton(type: .system)
    private var script: LocalDocument?
    private var digest = ""
    private var trace: [[String: Any]] = []
    private var node: UInt64?
    private var previousTap: NativeTap?
    // Retain the original just for the identity and detachment assertions.
    private var initial: UIView?
    private var current: UIView?
    private var bytesInFlight = 0
    private var frameNs: UInt64 = 0
    private var identity = ""
    private var generation: UInt64 = 0
    private var documentThread: UInt32 = 0
    private var batches = 0
    private var taps = 0
    private var previousCreations = 0
    private var frameStartBatches = 0
    private var frameLink: CADisplayLink?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let heading = UILabel()
        heading.font = .preferredFont(forTextStyle: .largeTitle)
        heading.text = "Domport"
        let subtitle = UILabel()
        subtitle.text = "QuickJS · Rust DOM · UIKit"
        subtitle.textColor = .secondaryLabel
        subtitle.font = .preferredFont(forTextStyle: .subheadline)
        let instruction = UILabel()
        instruction.text = "Tap the view to run its click handler."
        status.accessibilityIdentifier = "runtime.status"
        status.numberOfLines = 0
        status.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        status.text = "Loading document"
        reload.configuration = .borderedProminent()
        reload.setTitle("Reload document", for: .normal)
        reload.accessibilityIdentifier = "runtime.reload"
        reload.addTarget(self, action: #selector(replaceDocument), for: .touchUpInside)
        reload.isEnabled = false
        dispose.configuration = .bordered()
        dispose.setTitle("Dispose", for: .normal)
        dispose.accessibilityIdentifier = "runtime.dispose"
        dispose.addTarget(self, action: #selector(close), for: .touchUpInside)
        dispose.isEnabled = false
        let buttons = UIStackView(arrangedSubviews: [reload, dispose])
        buttons.spacing = 12
        let column = UIStackView(arrangedSubviews: [heading, subtitle, instruction, host, status, buttons])
        column.axis = .vertical
        column.spacing = 16
        column.alignment = .leading
        column.setCustomSpacing(4, after: heading)
        column.setCustomSpacing(32, after: subtitle)
        column.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(column)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            column.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 20),
            column.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -20),
            column.topAnchor.constraint(equalTo: safe.topAnchor, constant: 28),
            host.widthAnchor.constraint(equalTo: column.widthAnchor),
            host.heightAnchor.constraint(equalToConstant: 64)
        ])
        host.onTap = { [weak self] tap in self?.previousTap = tap }
        runtime.onEvent = { [weak self] event in self?.observe(event) }
        do {
            let input = ProcessInfo.processInfo.arguments.contains("--variant") ? "variant" : "render"
            guard let file = Bundle.main.url(forResource: input, withExtension: "js") else {
                throw CocoaError(.fileNoSuchFile)
            }
            let bytes = try Data(contentsOf: file)
            digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            let source = LocalDocument(baseURL: URL(string: "https://fixture.invalid/\(input).js")!, content: bytes)
            script = source
            try runtime.loadTestScript(source)
        } catch { fail("Unable to load the script: \(error)") }
    }

    private func observe(_ event: RuntimeEvent) {
        precondition(Thread.isMainThread)
        switch event {
        case .started(let thread):
            documentThread = thread
        case .committed(let id):
            let first = generation == 0
            generation = id
            batches = 0
            previousCreations = 0
            node = nil
            record(first ? "execution-start" : "reload-start", ["registry": "empty", "documentThread": documentThread,
                                                              "uiThread": pthread_mach_thread_np(pthread_self())])
        case let .widthRead(_, id, sequence, width):
            node = id
            let name = batches == 0 ? (taps == 0 ? "render-read" : "reload-read") : "input-read"
            record(name, ["width": width, "synchronous": true, "readSequence": String(sequence)])
        case .deliveredTap(let tap):
            guard let input = previousTap, input.monotonicNs == tap.monotonicNs,
                  input.viewId == tap.viewId, input.generation == generation else {
                return fail("Unexpected click")
            }
            taps += 1
            record("render-tap", ["source": "native", "deliveries": taps, "x": tap.x, "y": tap.y,
                                  "revision": String(tap.revision), "target": String(tap.viewId), "inputNs": String(tap.monotonicNs)])
        case .released(_, let bytes):
            bytesInFlight = bytes
        case .mounted(_, let revision, let bytes):
            guard bytes == bytesInFlight else { return fail("Unreleased bytes") }
            guard let node, let child = host.mountedView(id: node) else { return fail("No mounted node") }
            batches += 1
            if batches == 1 {
                if let initial {
                    guard initial !== child, initial.superview == nil else { return fail("Replacement retained the old view") }
                } else { initial = child }
                current = child
                identity = UUID().uuidString
                child.isAccessibilityElement = true
                child.accessibilityTraits = .button
                child.accessibilityIdentifier = "runtime.box"
                child.accessibilityLabel = "Mounted view"
                record(taps == 0 ? "render-first" : "reload-first", geometry(child, bytes))
                if let stale = previousTap { runtime.click(stale) }
            } else {
                guard child === initial else { return fail("The native object changed") }
                record("render-update", geometry(child, bytes))
            }
            guard revision == host.revision else { return fail("Revision mismatch") }
        case let .acknowledged(_, revision, applied):
            record("ack", ["applied": applied, "revision": String(revision), "bytes": bytesInFlight,
                           "released": bytesInFlight > 0])
            bytesInFlight = 0
            // A real rendering opportunity after each acknowledged transaction.
            frameStartBatches = batches
            frameLink?.invalidate()
            frameLink = CADisplayLink(target: self, selector: #selector(checkFrame))
            frameLink?.add(to: .main, forMode: .common)
        case .idle:
            let name = taps == 0 ? "initial-idle" : (batches == 1 ? "reload-idle" : "render-idle")
            record(name, ["batches": batches - frameStartBatches, "totalBatches": batches,
                          "frameNs": String(frameNs), "revision": String(host.revision),
                          "created": host.creationCount])
            if taps == 0, let current {
                status.text = "Mounted · \(current.frame.width) pt"
            } else if batches == 1 {
                status.text = "Reloaded · Stale tap ignored"
                dispose.isEnabled = true
            } else {
                status.text = "Updated · Same UIView\nNo work on the next frame"
                reload.isEnabled = true
            }
        case .staleTap(let tap):
            guard tap.generation != generation, let node, let child = host.mountedView(id: node) else {
                return fail("Input was not stale")
            }
            record("stale-input", ["oldGeneration": String(tap.generation), "width": child.frame.width,
                                   "status": -3, "batches": batches, "created": host.creationCount])
        case let .failed(_, operation, code):
            fail("\(operation) failed (\(code))")
        case .closed(let code):
            guard code == 0, host.isDisposed, host.subviews.isEmpty else { return fail("Close failed") }
            record("closed", ["status": code, "children": host.subviews.count,
                              "detached": current?.superview == nil && initial?.superview == nil])
            current = nil
            initial = nil
            record("execution-complete", ["exit": code, "attached": host.subviews.count,
                                          "disposed": host.isDisposed, "taps": taps])
            status.text = "Disposed · No attached views"
        }
    }

    private func geometry(_ child: UIView, _ bytes: Int) -> [String: Any] {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        _ = child.backgroundColor?.getRed(&r, green: &g, blue: &b, alpha: &a)
        let rgba = [r, g, b, a].map { Int(($0 * 255).rounded()) }
        let scale = child.window?.screen.scale ?? 0
        defer { previousCreations = host.creationCount }
        return [
            "nativeObject": child === current ? identity : "different",
            "sameObject": child === initial, "class": String(describing: type(of: child)),
            "attached": child.window != nil && child.superview === host, "children": host.subviews.count,
            "batches": batches, "totalCreations": host.creationCount,
            "density": scale, "widthPx": child.frame.width * scale, "heightPx": child.frame.height * scale,
            "creations": host.creationCount - previousCreations,
            "width": child.frame.width, "height": child.frame.height, "rgba": rgba,
            "revision": String(host.revision), "byteCount": bytes
        ]
    }

    @objc private func checkFrame() {
        frameLink?.invalidate()
        frameLink = nil
        frameNs = DispatchTime.now().uptimeNanoseconds
        runtime.requestFrame()
    }

    @objc private func replaceDocument() {
        reload.isEnabled = false
        guard let script else { return fail("Missing input") }
        do { try runtime.loadTestScript(script) }
        catch { fail("Reload failed") }
    }

    @objc private func close() {
        dispose.isEnabled = false
        host.dispose()
        host.dispose()
    }

    private func fail(_ reason: String) {
        status.text = "Failed · " + reason
        reload.isEnabled = false
        dispose.isEnabled = false
    }

    private func record(_ type: String, _ details: [String: Any]) {
        let info = Bundle.main.infoDictionary ?? [:]
        let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? UIDevice.current.model
        let hardware = model == "iPhone18,1" ? "iPhone 17 Pro" : model
        var data = details
        data["modelIdentifier"] = model
        data["mainThread"] = Thread.isMainThread
        trace.append([
            "sha": info["DomportBuild"] as? String ?? "",
            "runner": info["DomportRunner"] as? String ?? "",
            "bundleSha256": digest, "device": hardware,
            "osBuild": ProcessInfo.processInfo.operatingSystemVersionString,
            "type": type, "engine": "domport", "adapter": "uikit", "sequence": trace.count + 1,
            "surfaceId": String(host.surfaceId), "generation": String(generation),
            "requestId": NSNull(), "elementId": node.map(String.init) as Any? ?? NSNull(),
            "origin": "https://fixture.invalid", "data": data,
            "monotonicNs": String(DispatchTime.now().uptimeNanoseconds)
        ])
        do {
            let file = URL.documentsDirectory.appendingPathComponent("runtime-trace.json")
            try JSONSerialization.data(withJSONObject: trace, options: [.prettyPrinted, .sortedKeys])
                .write(to: file, options: .atomic)
        } catch { fail("Unable to write trace") }
    }
}
#endif
