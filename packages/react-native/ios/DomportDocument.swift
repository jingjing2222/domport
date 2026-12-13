import UIKit
#if canImport(Domport)
import Domport
#endif

/// Native policy, profile, channel resolution and authorization stay with the embedder.
@MainActor public protocol DomportServices: AnyObject {
    func runtime() -> any DomportRuntime
    func attached(_ host: DomportView, runtime: any DomportRuntime)
    func open(_ host: any DocumentHost, appId: String, channel: String?) throws
    func lifecycle(_ host: DomportView, type: String, event: HostEvent, code: String?)
    func disposed(_ host: DomportView)
}

public extension DomportServices {
    func runtime() -> any DomportRuntime { DomportDocumentRuntime() }
    func attached(_ host: DomportView, runtime: any DomportRuntime) {}
    func open(_ host: any DocumentHost, appId: String, channel: String?) throws {
        guard channel == nil else { throw HostFailure(generation: 0, code: "domport.host.unsupported") }
        try host.open(appId)
    }
    func lifecycle(_ host: DomportView, type: String, event: HostEvent, code: String?) {}
    func disposed(_ host: DomportView) {}
}

@MainActor private final class DefaultServices: DomportServices {}

@MainActor @objc(DPRNDocument)
public final class DomportDocument: UIView {
    public static var services: any DomportServices = DefaultServices()
    private static var nextId: UInt64 = 1
    private let provider = DomportDocument.services
    private var host: DomportView?
    private var sequence: UInt64 = 0
    private var closed = false

    @objc public var onHostEvent: ((NSDictionary) -> Void)?
    @objc public var request: NSDictionary? {
        didSet { if let request { accept(request) } }
    }

    private func attach() -> DomportView {
        if let host { return host }
        let runtime = provider.runtime()
        let document = DomportView(surfaceId: Self.nextId, runtime: runtime)
        Self.nextId += 1
        host = document
        document.frame = bounds
        document.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(document)
        provider.attached(document, runtime: runtime)
        document.onFirstMount = { [weak self] event in self?.emit("mount", event) }
        document.onFirstContentPresented = { [weak self] event in self?.emit("presented", event) }
        document.onError = { [weak self] failure in self?.emit("error", code: failure.code) }
        return document
    }

    private func current(_ host: DomportView) -> HostEvent {
        HostEvent(surfaceId: host.surfaceId, generation: host.generation, revision: host.revision,
                  monotonicNs: DispatchTime.now().uptimeNanoseconds)
    }

    private func emit(_ type: String, _ event: HostEvent? = nil, code: String? = nil) {
        guard let host, !closed || type == "disposed" || type == "receipt" else { return }
        let e = event ?? current(host)
        provider.lifecycle(host, type: type, event: e, code: code)
        var payload = ["type": type, "sequence": String(sequence), "surfaceId": String(e.surfaceId),
                       "generation": String(e.generation), "revision": String(e.revision),
                       "monotonicNs": String(e.monotonicNs)]
        payload["code"] = code
        onHostEvent?(payload as NSDictionary)
    }

    private func accept(_ input: NSDictionary) {
        guard !closed, let raw = input["sequence"] as? String, let next = UInt64(raw), next > sequence else { return }
        sequence = next
        let document = attach()
        defer { emit("receipt") }
        let invalid = HostFailure(generation: document.generation, code: "domport.host.invalid")
        do {
            switch input["kind"] as? String {
            case "document":
                guard let base = input["baseURL"] as? String, let url = URL(string: base),
                      let bytes = input["content"] as? [NSNumber] else { throw invalid }
                var data = Data(capacity: bytes.count)
                for number in bytes {
                    guard let byte = UInt8(exactly: number.doubleValue) else { throw invalid }
                    data.append(byte)
                }
                try document.load(LocalDocument(baseURL: url, content: data))
            case "url":
                guard let raw = input["url"] as? String, let url = URL(string: raw) else { throw invalid }
                try document.loadURL(url)
            case "app":
                guard let appId = input["appId"] as? String else { throw invalid }
                try provider.open(document, appId: appId, channel: input["channel"] as? String)
            case "back": try document.back()
            case "forward": try document.forward()
            case "retry": try document.retry()
            case "cancel": try document.cancel()
            case "dispose":
                let snapshot = current(document)
                releaseHost()
                emit("disposed", snapshot)
            default: throw invalid
            }
        } catch let failure as HostFailure {
            emit("error", code: failure.code)
        } catch {
            emit("error", code: invalid.code)
        }
    }

    private func releaseHost() {
        guard let host, !closed else { return }
        closed = true
        host.dispose()
        host.removeFromSuperview()
        provider.disposed(host)
    }

    // Fabric can temporarily detach a view while reordering siblings.
    public override func didMoveToSuperview() {
        super.didMoveToSuperview()
        if superview == nil {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.superview == nil else { return }
                self.releaseHost()
            }
        }
    }

    isolated deinit { releaseHost() }
}
