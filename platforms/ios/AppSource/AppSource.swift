#if canImport(UIKit) && canImport(DomportCore) && canImport(DomportAppCore) && canImport(DomportRemoteCore)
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
              let origin = value["origin"] as? String, let account = value["account"] as? String,
              let name = value["app"] as? String, !name.isEmpty, names.insert(name).inserted else {
            throw HostFailure(generation: host?.generation ?? 0, code: "domport.app.registration")
        }
        let owner = TrustedTestIdentity(app: name, origin: origin, account: account)
        inbox.send(.app(.register(owner, data)))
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
    case register(TrustedTestIdentity, Data)
    case open(String)
    case presented(HostEvent)
    case background(UInt64)

    /// Query Rust for this exact committed VM. A URL, a queued open or a
    /// matching origin alone cannot establish an installed grant.
    static func owner(_ handle: DpHandle, generation: UInt64) -> (DpStatus, String?) {
        var buffer = DpBuffer()
        let result = dp_app_extension_owner(handle, generation, &buffer)
        guard result == DP_OK else { return (result, nil) }
        guard buffer.token != 0 else { return (DP_INVALID, nil) }
        let name: String?
        if let data = buffer.data, (1...128).contains(buffer.len) {
            name = String(bytes: UnsafeBufferPointer(start: data, count: buffer.len), encoding: .utf8)
        } else { name = nil }
        let released = dp_release_buffer(buffer.token)
        guard released == DP_OK else { return (released, nil) }
        return (name == nil ? DP_INVALID : DP_OK, name)
    }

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
