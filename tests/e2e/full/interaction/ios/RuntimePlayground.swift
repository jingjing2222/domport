#if DOMPORT_RUNTIME
import Domport
import UIKit

/// This controller is compiled only into the temporary interaction app.
/// Like the shipped host it keeps the VM off the UI thread.
final class RuntimePlaygroundController: UIViewController, UITextFieldDelegate {
    typealias Row = [String: Any]
    private let runtime = DomportDocumentRuntime()
    private lazy var identity = TrustedTestIdentity(app: "test.app", origin: "https://example.test", account: "test-account")
    private lazy var provider = try! UIKitExtensions(view: view, surfaceId: 71, identity: identity) { _, _ in .allowed }
    private lazy var host = DomportView(surfaceId: 71, runtime: runtime, extensions: provider)
    private let status = UILabel()
    private let primary = UIButton(type: .system)
    private let alternate = UIButton(type: .system)
    private let baseline = UITextField()
    private var proceed: (() -> Void)?
    private var plan: Row = [:]
    private var rows: [Row] = []
    private var phase = "plain"
    private var expectedGeneration: UInt64 = 1
    private var practice = false
    private var automated = false
    private var softwareKeyboard = false
    private var readerStep = 0
    private var closed = false
    private var hits = 0
    private var taps: [UInt64] = []
    private var origin: UIView?
    private var started: UInt64 = 0
    private var previous: CGFloat = -1
    private var displayLink: CADisplayLink?
    private var active: UITextField?
    private var other: UITextView?
    private var locked = false
    private var reporting = false
    private var sent: UInt64 = 0
    private var applied: UInt64 = 0
    private var original: NSObject?
    private var stage = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.numberOfLines = 4
        status.font = .systemFont(ofSize: 15)
        baseline.placeholder = "Native reference"
        baseline.borderStyle = .roundedRect
        baseline.delegate = self
        baseline.autocorrectionType = .no
        baseline.addTarget(self, action: #selector(typed(_:)), for: .editingChanged)
        primary.addTarget(self, action: #selector(advance), for: .touchUpInside)
        alternate.setTitle("Did not feel", for: .normal)
        alternate.addTarget(self, action: #selector(noFeedback), for: .touchUpInside)
        for subview in [status, primary, alternate, baseline, host] { view.addSubview(subview) }
        do {
            let url = Bundle.main.url(forResource: "render", withExtension: "js")!
            plan = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! Row
            precondition(plan["appId"] as? String == Bundle.main.bundleIdentifier)
            precondition(plan["sha"] as? String == Bundle.main.infoDictionary?["DomportBuild"] as? String)
            practice = plan["mode"] as? String == "rehearsal"
#if targetEnvironment(simulator)
            softwareKeyboard = plan["mode"] as? String == "simulator-keyboard"
            automated = softwareKeyboard || plan["mode"] as? String == "simulator-auto"
            if automated { status.accessibilityIdentifier = "interaction.status" }
#endif
            host.onError = { [weak self] _ in self?.stop("sdk") }
            host.onTap = { [weak self] tap in if self?.phase == "scroll" { self?.taps.append(tap.viewId) } }
            host.onScrollObservation = { [weak self] event in self?.scroll(event) }
            host.onEditorObservation = { [weak self] event in self?.observe(event) }
            host.onAccessibilityObservation = { [weak self] event in self?.observeAccess(event) }
            runtime.onEvent = { [weak self] event in if case .mounted = event { self?.mounted() } }
            provider.onInvocation = { [weak self] call in
                guard let self, phase == "feedback" else { return }
                hits += 1
                record("haptic", ["api": call.api, "invoked": true, "returned": NSNull(),
                                    "observedNs": String(call.monotonicNs), "request": String(call.request.requestId)])
            }
            load("plain")
        } catch { stop("input") }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let y = max(18, view.safeAreaInsets.top) + 4
        let width = min(340, view.bounds.width - 24)
        status.frame = CGRect(x: 12, y: y, width: width, height: 72)
        primary.frame = CGRect(x: 12, y: y + 72, width: alternate.isHidden ? width : width / 2, height: 48)
        alternate.frame = CGRect(x: 12 + width / 2, y: y + 72, width: width / 2, height: 48)
        baseline.frame = CGRect(x: 12, y: y + 120, width: width, height: 48)
        let top = y + (baseline.isHidden ? 124 : 178)
        if automated && (phase == "scroll" || phase == "feedback") {
            // The existing nested-scroll fixture has a fixed CSS viewport.
            host.frame = CGRect(x: 16, y: 125, width: 320, height: 490)
        } else {
            host.frame = CGRect(x: 12, y: top, width: width, height: min(490, view.bounds.height - top - 12))
        }
    }

    private func button(_ label: String, _ handler: @escaping () -> Void) {
        primary.setTitle(label, for: .normal)
        primary.isHidden = false
        proceed = handler
        view.setNeedsLayout()
    }
    @objc private func advance() { if !closed { proceed?() } }
    @objc private func noFeedback() { answer(false) }

    private func record(_ name: String, _ data: Row) {
        guard !closed && host.generation == expectedGeneration else { return }
        if rows.isEmpty && name != "execution-start" { record("execution-start", ["mode": plan["mode"]!]) }
        rows.append(["name": name, "ns": String(DispatchTime.now().uptimeNanoseconds), "phase": phase,
                     "surface": String(host.surfaceId), "generation": String(host.generation),
                     "main": Thread.isMainThread, "data": data])
        if rows.count > 20000 { stop("event-limit") }
    }

    private func stop(_ reason: String) {
        guard !closed else { return }
        if reason == "complete" { record("execution-complete", ["exit": 0]) }
        closed = true
        displayLink?.invalidate()
        primary.isHidden = true
        alternate.isHidden = true
        baseline.isHidden = true
        status.text = ["complete", "rehearsal", "automated"].contains(reason) ? "Recorded" : "Stopped " + reason
#if targetEnvironment(simulator)
        let simulated = true
#else
        let simulated = false
#endif
        var output = plan
        output.removeValue(forKey: "scripts")
        output["build"] = ProcessInfo.processInfo.operatingSystemVersionString
        output["simulated"] = simulated
        output["reason"] = reason
        output["rows"] = rows
        let target = URL.documentsDirectory.appendingPathComponent("interaction.json")
        do { try JSONSerialization.data(withJSONObject: output).write(to: target, options: .atomic) }
        catch { status.text = "Evidence write error" }
    }

    private func later(_ seconds: Double, _ action: @escaping @MainActor () -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: action)
    }

    private func load(_ name: String) {
        guard !closed else { return }
        expectedGeneration = host.generation + 1
        phase = name
        if automated { view.setNeedsLayout() }
        primary.isHidden = true
        alternate.isHidden = true
        proceed = nil
        let scripts = plan["scripts"] as! [String: String]
        let bytes = Data(scripts[name]!.utf8)
        do {
            switch phase {
            case "plain", "react":
                status.text = "Preparing the document"
                active = nil
                other = nil
                applied = 0
                sent = 0
                reporting = false
            case "scroll":
                if automated {
                    view.endEditing(true)
                    status.text = "Preparing scroll"
                    view.layoutIfNeeded()
                } else {
                    status.text = "Drag green once. Flick orange up, wait, tap orange twice, then tap blue. Finally flick the stripes up."
                }
            case "reader":
                guard automated || UIAccessibility.isVoiceOverRunning else { return stop("reader-unavailable") }
                status.text = automated ? "Checking accessibility" :
                    "With VoiceOver, find Your name, enter 7, activate Save reader and then Save again."
            case "feedback":
                status.text = automated ? "Preparing feedback" :
                    "Tap Check extensions once, then report whether you felt a vibration."
                try runtime.loadTrustedTestApp(script: bytes, requirements: Data(scripts["requirements"]!.utf8),
                                               identity: identity)
                return
            default: return stop("unknown")
            }
            try runtime.loadTestScript(LocalDocument(baseURL: URL(string: "https://fixture.invalid/interaction.js")!,
                                                     content: bytes))
        } catch { stop("script") }
    }

    private func mounted() {
        guard !closed, host.generation == expectedGeneration else { return }
        if rows.isEmpty { record("execution-start", ["mode": plan["mode"]!]) }
        switch phase {
        case "plain", "react": editorMounted()
        case "scroll": scrollMounted()
        case "reader": later(0) { [weak self] in self?.snapshot() }
        case "feedback":
            if automated, hits == 0, (host.mountedView(id: 2) as? UIButton)?.currentTitle == "Check extensions" {
                status.text = "Feedback"
            }
            if hits == 2, alternate.isHidden, let text = (host.mountedView(id: 2) as? UIButton)?.currentTitle,
               text.contains(" · ") {
                if automated && status.text == "Feedback recorded" { return }
                record("haptic-result", ["statuses": text.components(separatedBy: " · ")])
                if automated {
                    status.text = "Feedback recorded"
                    later(0) { [weak self] in self?.load("reader") }
                    return
                }
                status.text = "Did you feel a vibration during the selection test?"
                alternate.isHidden = false
                button("Felt vibration") { [weak self] in self?.answer(true) }
            }
        default: break
        }
    }
    private func answer(_ felt: Bool) {
        guard !automated, phase == "feedback", hits == 2 else { return }
        record("perceived", ["felt": felt])
        load("reader")
    }

    private func scroll(_ event: ScrollObservation) {
        guard phase == "scroll" else { return }
        if automated {
            if event.phase == "plan" && status.text == "Preparing scroll" { status.text = "Ready" }
            if event.viewId == 5 && event.phase == "processedEnd" && status.text == "Ready" { status.text = "Nested" }
            if event.viewId == 5 && event.phase == "script" { status.text = "Script" }
        }
        record("scroll", ["operation": event.phase, "view": event.viewId, "sequence": event.sequence,
                          "time": String(event.monotonicNs), "duration": String(event.durationNs), "y": event.y])
    }
    private func scrollMounted() {
        if origin == nil {
            origin = host.mountedView(id: 2)
            started = UInt64(host.creationCount)
            let link = CADisplayLink(target: self, selector: #selector(frame))
            displayLink = link
            link.add(to: .main, forMode: .common)
        }
        if let text = (host.mountedView(id: 8) as? UIButton)?.currentTitle, text.hasPrefix("{"),
           let stats = try? JSONSerialization.jsonObject(with: Data(text.utf8)) {
            displayLink?.invalidate()
            record("scrolled", ["stats": stats, "count": started, "taps": taps, "same": origin === host.mountedView(id: 2)])
            later(0) { [weak self] in self?.load("feedback") }
        }
    }
    @objc private func frame() {
        guard let view = host.mountedView(id: 2), let sticky = host.mountedView(id: 3),
              let viewport = view.subviews.compactMap({ $0 as? UIScrollView }).first else { return }
        let y = viewport.contentOffset.y
        guard previous != y else { return }
        previous = y
        record("frame", ["y": y, "sticky": sticky.convert(.zero as CGPoint, to: host).y,
                         "count": host.creationCount, "same": origin === view])
    }
}
#endif
