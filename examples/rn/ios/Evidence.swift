import UIKit

@MainActor @objc(DPRNExample)
final class Evidence: NSObject, DomportServices {
    @objc static func configure() {
#if DP_RECOVERY
        DomportDocument.services = RecoveryProbe.services(Evidence())
#else
        DomportDocument.services = Evidence()
#endif
    }

    // The SDK reports thread shutdown asynchronously, after host disposal.
    private var retiring: [UInt64: DomportDocumentRuntime] = [:]
    private let trace = URL.documentsDirectory.appendingPathComponent("trace.jsonl")

    private func record(_ host: DomportView, _ type: String, time: UInt64 = DispatchTime.now().uptimeNanoseconds,
                        _ fields: [String: Any] = [:]) {
        var row = fields
        row["type"] = type
        row["host"] = String(describing: ObjectIdentifier(host))
        row["surfaceId"] = String(host.surfaceId)
        row["generation"] = host.generation
        row["monotonicNs"] = String(time)
        do {
            if !FileManager.default.fileExists(atPath: trace.path) {
                try Data().write(to: trace, options: .withoutOverwriting)
            }
            let file = try FileHandle(forWritingTo: trace)
            defer { try? file.close() }
            try file.seekToEnd()
            try file.write(contentsOf: JSONSerialization.data(withJSONObject: row) + Data([10]))
        } catch {
            assertionFailure("Could not record native observation")
        }
    }

    func attached(_ host: DomportView, runtime: any DomportRuntime) {
        var measured: UInt64?
        host.onTap = { [weak host] tap in
            if let host { self.record(host, "tap", time: tap.monotonicNs, ["node": tap.viewId]) }
        }
        let document = runtime as! DomportDocumentRuntime
        retiring[host.surfaceId] = document
        document.onEvent = { [weak host] event in
            guard let host else { return }
            switch event {
            case .committed:
                measured = nil
                self.record(host, "loaded")
            case let .widthRead(_, node, read, width):
                measured = node
                self.record(host, "width-read", ["node": node, "read": read, "width": width, "synchronous": true])
            case let .mounted(_, revision, _):
                guard let id = measured, let child = host.mountedView(id: id) else { return }
                let rect = child.convert(child.bounds, to: nil)
                let scale = host.window?.screen.scale ?? host.traitCollection.displayScale
                child.isAccessibilityElement = true
                child.accessibilityTraits = .button
                child.accessibilityIdentifier = "width-\(Int(rect.width.rounded()))"
                self.record(host, "frame", ["node": id, "identity": String(describing: ObjectIdentifier(child)),
                    "revision": revision, "x": rect.minX * scale, "y": rect.minY * scale,
                    "pxWidth": rect.width * scale, "pxHeight": rect.height * scale, "scale": scale,
                    "width": rect.width, "height": rect.height])
            case let .acknowledged(_, revision, applied):
                self.record(host, "ack", ["revision": revision, "applied": applied])
            case let .closed(status):
                self.record(host, "closed", ["status": status])
                self.retiring[host.surfaceId] = nil
            default: break
            }
        }
    }

    func lifecycle(_ host: DomportView, type: String, event: HostEvent, code: String?) {
        record(host, type, time: event.monotonicNs, ["revision": event.revision, "code": code ?? ""])
    }

    func disposed(_ host: DomportView) {
        record(host, "removed", ["detached": host.superview == nil, "children": host.subviews.count])
    }
}
