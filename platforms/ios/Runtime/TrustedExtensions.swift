#if canImport(UIKit) && canImport(DomportCore)
import DomportCore
import Foundation

/// Host declarations for the explicit, local P08 test-app entry. Neither
/// ordinary scripts nor HTML obtain a principal or native grants.
public struct TrustedTestIdentity: Sendable {
    public let app: String
    public let origin: String
    public let account: String
    public let allowTestProbes: Bool

    public init(app: String, origin: String, account: String, allowTestProbes: Bool = false) {
        self.app = app
        self.origin = origin
        self.account = account
        self.allowTestProbes = allowTestProbes
    }
}

public enum RuntimeMethod: UInt32, Sendable {
    case selectionChanged = 1
    case iosProbePing = 2

    var capability: String {
        switch self {
        case .selectionChanged: return "domport.haptics"
        case .iosProbePing: return "domport.ios.probe"
        }
    }
}

public enum RuntimeAccess: UInt32, Sendable {
    case policyDenied = 0
    case allowed = 1
    case permissionDenied = 2
}

public struct RuntimeRegistration: Sendable {
    public let method: RuntimeMethod
    public let major, minor: UInt32

    public init(method: RuntimeMethod, major: UInt32, minor: UInt32) {
        self.method = method
        self.major = major
        self.minor = minor
    }
}

@MainActor public protocol DomportTrustedExtensions: DomportExtensionPort {
    /// Snapshot only installed, generated methods.
    var registrations: [RuntimeRegistration] { get }
    func access(to method: RuntimeMethod, for identity: TrustedTestIdentity) -> RuntimeAccess
}

/// Retire queued UI work as soon as the document thread commits a replacement.
/// The lock covers one boolean and is never held during a callback or C call.
final class DocumentTrust: @unchecked Sendable {
    let identity: TrustedTestIdentity
    private let lock = NSLock()
    private var live = true
    init(_ identity: TrustedTestIdentity) { self.identity = identity }
    func revoke() { lock.withLock { live = false } }
    var isLive: Bool { lock.withLock { live } }
}

private extension Data {
    func withBorrowedBytes<T>(_ use: (DpBytes) -> T) -> T {
        withUnsafeBytes { bytes in
            use(DpBytes(data: bytes.bindMemory(to: UInt8.self).baseAddress, len: bytes.count))
        }
    }
}

struct TrustedInput: Sendable {
    let script: Data
    let requirements: Data
    let trust: DocumentTrust
    let registrations: [(RuntimeRegistration, RuntimeAccess)]

    func load(handle: DpHandle, generation: inout UInt64) -> DpStatus {
        let table = registrations.map { info, access in
            DpExtensionRegistration(operation: info.method.rawValue, major: info.major,
                                    minor: info.minor, access: access.rawValue)
        }
        let identity = trust.identity
        return table.withUnsafeBufferPointer { records in
            Data(identity.app.utf8).withBorrowedBytes { app in
                Data(identity.origin.utf8).withBorrowedBytes { origin in
                    Data(identity.account.utf8).withBorrowedBytes { account in
                        let host = DpExtensionHost(app: app, origin: origin, account: account,
                                                   target: DP_EXT_IOS,
                                                   allow_test_probes: identity.allowTestProbes ? 1 : 0,
                                                   registrations: records.baseAddress, count: records.count)
                        return script.withBorrowedBytes { bytes in
                            requirements.withBorrowedBytes { manifest in
                                dp_load_extension_script(handle, bytes, manifest, host, &generation)
                            }
                        }
                    }
                }
            }
        }
    }
}

/// The original grant never enters the web page or the UI provider.
struct RuntimeCall: Sendable {
    let raw: DpExtensionCall
    let method: RuntimeMethod
    let accessRevision: UInt64

    var request: ExtensionRequest {
        ExtensionRequest(surfaceId: raw.surface_id, generation: raw.generation, requestId: raw.request_id,
                         capability: method.capability, major: 1, methodId: 1, payload: Data())
    }

    func complete(_ response: ExtensionResponse, handle: DpHandle) -> DpStatus {
        let result: UInt32
        var bytes = Data()
        switch response {
        case .cancelled: return dp_extension_cancel(handle, raw)
        case .ok(let data):
            result = DP_EXT_RESULT_OK
            bytes = data
        case .unsupported: result = DP_EXT_RESULT_UNSUPPORTED
        case .incompatible: result = DP_EXT_RESULT_INCOMPATIBLE
        case .policyDenied: result = DP_EXT_RESULT_POLICY
        case .permissionDenied: result = DP_EXT_RESULT_PERMISSION
        case .failed(let code):
            result = DP_EXT_RESULT_FAILED
            bytes = Data(code.utf8)
        }
        return bytes.withBorrowedBytes { dp_extension_complete(handle, raw, result, $0) }
    }
}

/// UI-side requests have a single completion owner. Duplicate, cancelled and
/// late replies are dropped before they can queue work on the document thread.
@MainActor final class NativeDispatch {
    weak var provider: (any DomportTrustedExtensions)?
    private var trust: DocumentTrust?
    private var pending: [UInt64: RuntimeCall] = [:]
    private var revisions: [RuntimeMethod: UInt64] = [:]
    private let inbox: DocumentInbox

    init(inbox: DocumentInbox) { self.inbox = inbox }

    func input(script: Data, requirements: Data, identity: TrustedTestIdentity) -> TrustedInput {
        let registrations = provider?.registrations.filter {
            $0.method != .iosProbePing || identity.allowTestProbes
        } ?? []
        return TrustedInput(script: script, requirements: requirements, trust: DocumentTrust(identity),
                            registrations: registrations.map {
            ($0, provider?.access(to: $0.method, for: identity) ?? .policyDenied)
        })
    }

    func replace(with next: DocumentTrust?) {
        trust?.revoke()
        pending.removeAll()
        revisions.removeAll()
        trust = next
    }

    func refresh(_ method: RuntimeMethod, generation: UInt64) {
        guard let trust, trust.isLive, let provider else { return }
        let access = provider.access(to: method, for: trust.identity)
        if access != .allowed { revisions[method, default: 0] += 1 }
        inbox.send(.access(generation, method, access, revisions[method, default: 0]))
        guard access != .allowed else { return }
        let cancelled = pending.values.filter { $0.method == method }
        for call in cancelled { pending.removeValue(forKey: call.raw.request_id) }
        for call in cancelled { provider.cancel(generation: generation, requestId: call.raw.request_id) }
    }

    func dispatch(_ call: RuntimeCall, host: DomportView) {
        let raw = call.raw
        guard let trust, trust.isLive, raw.generation == host.generation,
              raw.surface_id == host.surfaceId, !host.isDisposed,
              call.accessRevision == revisions[call.method, default: 0] else { return }
        guard let provider else { return inbox.send(.reply(call, .unsupported)) }
        // Authorization is read again immediately before any side effect.
        switch provider.access(to: call.method, for: trust.identity) {
        case .policyDenied: return inbox.send(.reply(call, .policyDenied))
        case .permissionDenied: return inbox.send(.reply(call, .permissionDenied))
        case .allowed: break
        }
        guard trust.isLive, !host.isDisposed else { return }
        pending[raw.request_id] = call
        provider.submit(call.request) { [weak self, weak trust] response in
            guard let self, let trust, trust.isLive, self.trust === trust,
                  let original = self.pending.removeValue(forKey: raw.request_id) else { return }
            self.inbox.send(.reply(original, response))
        }
    }
}
#endif
