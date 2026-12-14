import Security
import UIKit

/// Included only by the activation test project. Application trust is selected
/// in native code and the simulator installs into an empty data container.
@MainActor enum RecoveryProbe {
    private static func registration() throws -> Data {
        let root = URL.applicationSupportDirectory
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let secret = root.appendingPathComponent("local.key")
        if !FileManager.default.fileExists(atPath: secret.path) {
            var bytes = [UInt8](repeating: 0, count: 32)
            guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess
                else { throw CocoaError(.fileWriteUnknown) }
            try Data(bytes).write(to: secret, options: [.withoutOverwriting, .completeFileProtection])
        }
        let source = Bundle.main.url(forResource: "registration", withExtension: "json")!
        var payload = try JSONSerialization.jsonObject(with: Data(contentsOf: source)) as! [String: Any]
        payload["bundledPath"] = Bundle.main.url(forResource: "bundled", withExtension: "dpk")!.path
        payload["directory"] = root.appendingPathComponent("catalog").path
        payload["localKey"] = try Data(contentsOf: secret).map { String(format: "%02x", $0) }.joined()
        return try JSONSerialization.data(withJSONObject: payload)
    }

    // Keep only lifecycle receipts. Neither marker material nor registration
    // secrets leave their native owner.
    nonisolated private static func marker(_ value: DomportLaunchMarker) throws {
        precondition(!Thread.isMainThread)
        if let ticket = value.ticket { precondition(ticket.utf8.count == 64) }
        let path = URL.documentsDirectory.appendingPathComponent("markers.json")
        var rows = (try? JSONSerialization.jsonObject(with: Data(contentsOf: path))) as? [[String: Any]] ?? []
        rows.append(["app": value.appId, "generation": value.generation, "surface": String(value.surfaceId),
                     "active": value.ticket != nil, "timeNs": String(DispatchTime.now().uptimeNanoseconds)])
        try JSONSerialization.data(withJSONObject: rows).write(to: path, options: .atomic)
    }

    static func services(_ defaults: any DomportServices) -> RegisteredApps {
        let registered = RegisteredApps(defaults, app: "catalog", channel: "stable",
                                        observer: marker, config: registration)
        registered.didPresent = { view, runtime, frame in
            snapshot(view, runtime, generation: frame.generation)
        }
        return registered
    }

    private static func rejectSplash(_ view: DomportView) -> Bool {
        let window = view.window!
        let rect = view.convert(view.bounds, to: window).intersection(window.bounds)
        func hasBody() -> Bool { BodyPresentation.hasBody(view, viewport: rect, window: window) }
        precondition(hasBody())
        let original = view.subviews.map { ($0, $0.alpha) }
        let label = UILabel(frame: CGRect(x: 0, y: 0, width: 120, height: 48))
        label.text = "Loading"
        label.backgroundColor = .white
        view.addSubview(label)
        original.forEach { $0.0.alpha = 0 }
        precondition(label.window === window && rect.intersects(label.convert(label.bounds, to: window)))
        let rejected = !hasBody()
        label.removeFromSuperview()
        original.forEach { $0.0.alpha = $0.1 }
        precondition(hasBody())
        return rejected
    }

    private static func snapshot(_ view: DomportView, _ runtime: DomportDocumentRuntime, generation: UInt64) {
        guard !view.isDisposed, view.generation == generation else { return }
        try! runtime.readLaunchLog(appId: "catalog") { [weak view, weak runtime] bytes in
            guard let view, let runtime, !view.isDisposed, generation == view.generation else { return }
            let value = try! JSONSerialization.jsonObject(with: bytes!) as! [String: Any]
            let key = generation == 1 ? "staged" : "stable"
            if value[key] as? Int != 2 {
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(80)) {
                    snapshot(view, runtime, generation: generation)
                }
                return
            }
            let path = URL.documentsDirectory.appendingPathComponent("launches.jsonl")
            let markers = URL.documentsDirectory.appendingPathComponent("markers.json")
            let activity = (try? JSONSerialization.jsonObject(with: Data(contentsOf: markers))) as? [[String: Any]] ?? []
            let row: [String: Any] = ["generation": generation, "markers": activity,
                 "process": ProcessInfo.processInfo.processIdentifier, "splashRejected": rejectSplash(view),
                 "timeNs": String(DispatchTime.now().uptimeNanoseconds), "snapshot": value]
            let prior = (try? Data(contentsOf: path)) ?? Data()
            try! (prior + JSONSerialization.data(withJSONObject: row) + Data([10])).write(to: path, options: .atomic)
            let width = generation == 1 ? 300 : 180
            guard let target = view.accessibilityTarget(width) else { preconditionFailure("Missing native frame") }
            target.accessibilityValue = key + "-2"
        }
    }
}

private extension UIView {
    func accessibilityTarget(_ width: Int) -> UIView? {
        if accessibilityIdentifier == "width-\(width)" { return self }
        for child in subviews {
            if let found = child.accessibilityTarget(width) { return found }
        }
        return nil
    }
}
