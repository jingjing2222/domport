#if canImport(UIKit) && canImport(DomportAppCore)
import DomportAppCore
import DomportCore
import UIKit

/// The registration belongs to the native host. Only its identifier can be
/// named by a subsequent request. Rust admits or rejects the complete value.
@MainActor final class AppRegistration: NSObject {
    private weak var host: DomportView?
    private let inbox: DocumentInbox
    private var names = Set<String>()

    init(host: DomportView, inbox: DocumentInbox) {
        self.host = host
        self.inbox = inbox
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(background(_:)),
                                               name: UIScene.didEnterBackgroundNotification, object: nil)
    }

    func register(_ data: Data) throws {
        guard data.count <= 128 << 10, let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let name = value["app"] as? String, !name.isEmpty, names.insert(name).inserted else {
            throw HostFailure(generation: host?.generation ?? 0, code: "domport.app.registration")
        }
        inbox.send(.app(.register(name, data)))
    }

    func failed(_ name: String) { names.remove(name) }

    func open(_ appId: String) throws {
        guard names.contains(appId) else {
            throw HostFailure(generation: host?.generation ?? 0, code: "domport.app.unknown")
        }
        inbox.send(.app(.open(appId)))
    }

    @objc private func background(_ note: Notification) {
        guard let scene = note.object as? UIScene, let host, host.window?.windowScene === scene,
              !names.isEmpty, host.generation > 0, !host.isDisposed else { return }
        inbox.send(.app(.background(host.generation)))
    }
}

/// Application commands are serialized with input, load, ACK and shutdown.
/// A renderer-supplied callback or a JS promise cannot enter this queue.
enum AppCommand: Sendable {
    case register(String, Data)
    case open(String)
    case presented(HostEvent)
    case background(UInt64)

    func perform(_ handle: DpHandle) -> DpStatus {
        switch self {
        case .register(_, let data):
            return data.withUnsafeBytes { raw in
                dp_register_app(handle, DpBytes(data: raw.bindMemory(to: UInt8.self).baseAddress, len: raw.count))
            }
        case .open(let appId):
            var request: UInt64 = 0
            return Data(appId.utf8).withUnsafeBytes { raw in
                dp_open_app(handle, DpBytes(data: raw.bindMemory(to: UInt8.self).baseAddress,
                                             len: raw.count), &request)
            }
        case .presented(let event):
            return dp_app_presented(handle, event.generation, event.revision, event.monotonicNs, 1)
        case .background(let generation):
            return dp_app_background(handle, generation)
        }
    }
}
#endif
