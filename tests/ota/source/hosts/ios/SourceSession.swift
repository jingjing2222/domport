import CryptoKit
import Domport
import UIKit

final class RuntimePlaygroundController: UIViewController {
    private let runtime = DomportDocumentRuntime()
    private let input = try! JSONSerialization.jsonObject(with: Data(base64Encoded: "__INPUT__")!) as! [String: Any]
    private lazy var provider: UIKitExtensions = {
        let reader = input["reader"] as! [String: Any]
        let identity = TrustedTestIdentity(app: "reader", origin: reader["origin"] as! String, account: "test-profile")
        return try! UIKitExtensions(view: view, surfaceId: 22, identity: identity) { principal, method in
            principal.app == "reader" && method.capability == "domport.haptics" ? .allowed : .policyDenied
        }
    }()
    private lazy var host = DomportView(surfaceId: 22, runtime: runtime, extensions: provider)
    private let control = UIButton(type: .system)
    private let output = URL.documentsDirectory.appendingPathComponent("entry.json")
    private var log: [[String: Any]] = []
    private var frame: UInt64 = 0
    private var complete: UInt64 = 0
    private var phase = "loading"
    private var before: UIView?
    private var width = 0
    private var page = 0
    private var url: URL!
    private var ca = Data()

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

    private func card(_ view: UIView) -> UIView? {
        for child in view.subviews {
            if child.bounds.width == CGFloat(width), child.bounds.height == 48,
               !child.isHidden, child.alpha > 0, child.window != nil { return child }
            if let found = card(child) { return found }
        }
        return nil
    }

    private func gate() {
        guard frame == complete, frame == host.generation, frame > 0, width > 0,
              phase == "loading" || phase == "editing", let card = card(host) else { return }
        let changed = phase == "editing"
        let rect = card.convert(card.bounds, to: nil)
        let same = before === card
        if !changed { before = card }
        phase = (changed ? "edited" : "shown") + String(page)
        control.setTitle(phase, for: .normal)
        event("ready", ["phase": phase, "same": same, "class": String(describing: type(of: card)),
                        "x": rect.minX, "y": rect.minY, "w": rect.width, "h": rect.height, "scale": 1])
    }

    private func enter() throws {
        page += 1
        phase = "loading"
        control.setTitle(phase, for: .normal)
        frame = 0
        complete = 0
        width = 0
        event("entry", ["page": page])
        switch page {
        case 1: try host.open("catalog")
        case 2, 3: try host.open("reader")
        case 4:
            try runtime.configureRemote(directory: URL.documentsDirectory.appendingPathComponent("ordinary").path,
                                        account: "test-profile", testRootPEM: ca)
            try host.loadURL(url)
        default: preconditionFailure()
        }
    }

    @objc private func action() {
        guard phase.hasPrefix("edited") else { return }
        if page == 4 { event("dispose"); host.dispose(); return }
        do { try enter() } catch { fail(error) }
    }

    private func fail(_ error: Error) {
        phase = "error"
        event("error", ["code": String(describing: error)])
        control.setTitle(phase, for: .normal)
    }

    private func register() throws {
        ca = Data((input["ca"] as! String).utf8)
        url = URL(string: input["url"] as! String)!
        let path = URL.documentsDirectory.appendingPathComponent("bundled.dpk")
        try Data(base64Encoded: "__BUNDLE__")!.write(to: path, options: .atomic)
        for name in ["catalog", "reader"] {
            var value = input[name] as! [String: Any]
            value["directory"] = URL.documentsDirectory.appendingPathComponent(name).path
            value["localKey"] = SymmetricKey(size: .bits256).withUnsafeBytes {
                $0.map { String(format: "%02x", $0) }.joined()
            }
            if name == "catalog" { value["bundledPath"] = path.path }
            let data = try JSONSerialization.data(withJSONObject: value)
            try runtime.registerApp(configJSON: data)
            do { try runtime.registerApp(configJSON: data); preconditionFailure("duplicate registration") }
            catch { event("duplicate", ["app": name]) }
        }
        do { try host.open("missing"); preconditionFailure("unregistered entry") }
        catch { event("missing") }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        control.accessibilityIdentifier = "entry"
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
        provider.onInvocation = { [weak self] invocation in
            self?.event("native", ["api": invocation.api, "document": invocation.request.generation,
                                  "main": invocation.mainThread, "request": invocation.request.requestId])
        }
        host.onError = { [weak self] error in self?.fail(error) }
        host.onFirstMount = { [weak self] event in self?.event("mount", ["clock": String(event.monotonicNs)]) }
        host.onFirstContentPresented = { [weak self] value in
            self?.event("frame", ["clock": String(value.monotonicNs)])
            self?.frame = value.generation
            self?.gate()
        }
        host.onTap = { [weak self] tap in
            guard let self else { return }
            self.event("tap", ["id": tap.viewId, "same": self.host.mountedView(id: tap.viewId) === self.before])
            self.phase = "editing"
            self.width = 0
        }
        runtime.onNavigation = { [weak self] value in
            guard let self else { return }
            self.event("navigation", ["kind": value.kind.rawValue, "request": value.request,
                        "document": value.generation, "url": value.url, "http": value.httpStatus])
            switch value.kind {
            case .complete: self.complete = value.generation; self.gate()
            case .downloading:
                self.control.setTitle("Downloading", for: .normal)
                self.event("acquiring", ["preserved": self.before?.window != nil])
            case .start, .commit: break
            default: self.fail(CocoaError(.fileReadCorruptFile))
            }
        }
        runtime.onEvent = { [weak self] value in
            guard let self else { return }
            switch value {
            case .widthRead(_, let id, let sequence, let width):
                self.event("width", ["id": id, "read": sequence, "width": width])
                self.width = Int(width)
                self.gate()
            case .mounted: self.gate()
            case .closed(let status):
                self.event("closed", ["status": status])
                self.control.setTitle("closed", for: .normal)
            default: break
            }
        }
        do { try register(); try enter() } catch { fail(error) }
    }
}
