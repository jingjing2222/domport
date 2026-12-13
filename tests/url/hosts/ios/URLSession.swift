import Domport
import UIKit

final class RuntimePlaygroundController: UIViewController, DomportTrustedExtensions {
    let registrations = [RuntimeRegistration(method: .selectionChanged, major: 1, minor: 0)]
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 21, runtime: runtime, extensions: self)
    private let control = UIButton(type: .system)
    private let output = URL.documentsDirectory.appendingPathComponent("navigation.json")
    private var log: [[String: Any]] = []
    private var replies: [@MainActor (ExtensionResponse) -> Void] = []
    private var initialTap: NativeTap?
    private var presented: UInt64 = 0
    private var complete: UInt64 = 0
    private var pages = 0
    private var phase = "loading"
    private var retired = false
    private var failed = false
    private var before: UIView?
    private var base = ""
    private var markerSession = ""

    private func event(_ type: String, _ fields: [String: Any] = [:]) {
        precondition(Thread.isMainThread)
        var row = fields
        row["type"] = type
        row["generation"] = host.generation
        row["revision"] = host.revision
        row["timeNs"] = String(DispatchTime.now().uptimeNanoseconds)
        log.append(row)
        try! JSONSerialization.data(withJSONObject: log).write(to: output, options: .atomic)
    }

    private func inventory() -> [[String: Any]] {
        var views: [[String: Any]] = []
        func visit(_ value: UIView) {
            let rect = value.convert(value.bounds, to: nil)
            let text = (value as? UILabel)?.text ?? (value as? UIButton)?.currentTitle ?? ""
            views.append(["class": NSStringFromClass(type(of: value)), "text": text,
                          "x": rect.minX, "y": rect.minY, "w": rect.width, "h": rect.height])
            if !(value is UIControl) { value.subviews.forEach { visit($0) } }
        }
        visit(host)
        return views
    }
    private func ready(_ value: String) {
        guard !failed else { return }
        phase = value
        control.setTitle(value, for: .normal)
        event("ready", ["phase": value, "views": inventory()])
    }
    private func gate() {
        guard presented == host.generation, presented > 0 else { return }
        if presented == 1, replies.count == 2 { ready("trusted"); return }
        if complete == presented {
            complete = 0
            pages += 1
            if pages == 6 || pages == 7 { before = host.subviews.first }
            if pages == 9 {
                let generation = host.generation
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                    guard let self, generation == self.host.generation else { return }
                    self.ready("shown9")
                }
            } else { ready("shown\(pages)") }
        }
    }
    private func start(_ path: String) throws { try host.loadURL(URL(string: base + path)!) }

    private func waitForRequest(_ order: Int, deadline: DispatchTime) {
        guard !failed, phase == "waiting" else { return }
        let marker = URL.documentsDirectory.appendingPathComponent("slow-\(markerSession)-\(order)")
        if FileManager.default.fileExists(atPath: marker.path) {
            event("in-flight", ["order": order])
            do {
                if order == 1 { try host.cancel() }
                else { try start("/folder/home") }
            } catch { fail(error) }
        } else if DispatchTime.now() >= deadline {
            fail(URLError(.timedOut))
        } else {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(25)) { [weak self] in
                self?.waitForRequest(order, deadline: deadline)
            }
        }
    }

    @objc private func action() {
        let old = phase
        phase = "waiting"
        control.setTitle(phase, for: .normal)
        event("action", ["phase": old])
        do {
            switch old {
            case "trusted": try start("/start")
            case "shown2", "shown4": try host.back()
            case "shown3": try host.forward()
            case "shown6", "shown8":
                try start("/slow")
                waitForRequest(old == "shown6" ? 1 : 2, deadline: .now() + .seconds(12))
            case "cancelled": try start("/no-content")
            case "empty": try start("/download")
            case "download": try start("/missing")
            case "shown7": try start("/fail-once")
            case "failed": try host.retry()
            case "shown9": event("dispose"); host.dispose()
            default: fail(CocoaError(.fileReadCorruptFile))
            }
        } catch { fail(error) }
    }
    private func fail(_ error: Error) {
        failed = true
        event("error", ["code": String(describing: error)])
        control.setTitle("error", for: .normal)
    }
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        control.accessibilityIdentifier = "navigation"
        control.setTitle(phase, for: .normal)
        control.addTarget(self, action: #selector(action), for: .touchUpInside)
        host.accessibilityIdentifier = "document"
        for v in [control, host] { v.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(v) }
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            control.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            control.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            control.topAnchor.constraint(equalTo: safe.topAnchor),
            control.heightAnchor.constraint(equalToConstant: 52),
            host.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            host.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            host.topAnchor.constraint(equalTo: control.bottomAnchor),
            host.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        host.onError = { [weak self] error in self?.fail(error) }
        host.onFirstMount = { [weak self] event in
            self?.event("mount", ["clock": String(event.monotonicNs)])
        }
        host.onFirstContentPresented = { [weak self] frame in
            guard let self else { return }
            self.event("frame", ["clock": String(frame.monotonicNs), "views": self.inventory()])
            self.presented = frame.generation
            self.gate()
        }
        host.onTap = { [weak self] tap in
            self?.event("tap", ["id": tap.viewId])
            if self?.initialTap == nil { self?.initialTap = tap }
        }
        runtime.onNavigation = { [weak self] value in self?.navigation(value) }
        runtime.onEvent = { [weak self] value in
            switch value {
            case .staleTap(let tap): self?.event("stale", ["old": tap.generation])
            case .closed(let status):
                self?.event("closed", ["status": status])
                self?.control.setTitle("closed", for: .normal)
            default: break
            }
        }
        do {
            let config = try JSONDecoder().decode([String: String].self, from: Data(base64Encoded: "__INPUT__")!)
            base = config["baseUrl"]!
            markerSession = config["nonce"]!
            event("marker-session", ["nonce": markerSession])
            try runtime.configureRemote(directory: URL.documentsDirectory.appendingPathComponent("profile").path,
                                        account: "url", testRootPEM: Data(config["ca"]!.utf8))
            try runtime.loadTrustedTestApp(script: Data(config["trusted"]!.utf8),
                requirements: Data(config["manifest"]!.utf8),
                identity: TrustedTestIdentity(app: "urltest", origin: "https://example.test", account: "url"))
        } catch { fail(error) }
    }

    private func preserved(_ next: String) {
        guard let before, before === host.subviews.first else { fail(CocoaError(.fileReadCorruptFile)); return }
        event("preserved", ["phase": next])
        ready(next)
    }
    private func navigation(_ value: DomportNavigation) {
        event("navigation", ["kind": value.kind.rawValue, "request": value.request,
              "document": value.generation, "url": value.url, "http": value.httpStatus])
        switch value.kind {
        case .commit:
            if !retired {
                retired = true
                replies.forEach { $0(.ok(Data())) }
                event("late", ["count": replies.count])
            }
            if pages == 1, let tap = initialTap {
                runtime.click(tap)
                do { try start("/folder/next#held") } catch { fail(error) }
            }
        case .complete: complete = value.generation; gate()
        case .fragment:
            if pages != 1 { ready("fragment") }
            else if value.url.hasSuffix("#held") {
                do { try host.back() } catch { fail(error) }
            } else if !value.url.hasSuffix("/folder/next") { fail(CocoaError(.fileReadCorruptFile)) }
        case .cancelled: if pages == 6 { preserved("cancelled") }
        case .noContent: preserved("empty")
        case .download: preserved("download")
        case .failed: preserved("failed")
        case .start: break
        case .downloading: fail(CocoaError(.fileReadCorruptFile))
        }
    }
    func access(to method: RuntimeMethod, for identity: TrustedTestIdentity) -> RuntimeAccess {
        identity.app == "urltest" && identity.origin == "https://example.test" && identity.account == "url"
            ? .allowed : .policyDenied
    }
    func submit(_ request: ExtensionRequest, completion: @escaping @MainActor (ExtensionResponse) -> Void) {
        event("grant", ["name": request.capability])
        replies.append(completion)
        gate()
    }
    func cancel(generation: UInt64, requestId: UInt64) { event("revoke", ["old": generation]) }
    func close(generation: UInt64) { event("retire", ["old": generation]) }
}
