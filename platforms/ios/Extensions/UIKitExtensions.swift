#if canImport(UIKit) && canImport(DomportCore)
import UIKit

/// Emitted by the Swift implementation after the native API returns.
/// UISelectionFeedbackGenerator has a void result. A call says nothing about
/// whether the device produced a physical sensation.
public struct UIKitInvocation: Sendable {
    public let request: ExtensionRequest
    public let method: DomportMethod
    public let api: String
    public let monotonicNs: UInt64
    public let mainThread: Bool
}

@MainActor private final class SelectionFeedback: HapticsSpec {
    let feedback: UISelectionFeedbackGenerator
    let invoked: (DomportMethod, String) -> Void

    init(view: UIView, invoked: @escaping (DomportMethod, String) -> Void) {
        if #available(iOS 17.5, *) {
            feedback = UISelectionFeedbackGenerator(view: view)
        } else {
            feedback = UISelectionFeedbackGenerator()
        }
        self.invoked = invoked
    }

    func selectionChanged() -> NativeResult<Void> {
        feedback.selectionChanged()
        invoked(.hapticsSelectionChanged, "UISelectionFeedbackGenerator.selectionChanged")
        return .ok(())
    }
}

#if DEBUG
@MainActor private final class IosProbe: IosProbeSpec {
    let invoked: (DomportMethod, String) -> Void
    init(invoked: @escaping (DomportMethod, String) -> Void) { self.invoked = invoked }

    func ping() -> NativeResult<String> {
        invoked(.iosProbePing, "IosProbe.ping")
        return .ok("ios")
    }
}

#endif

private extension DomportMethod {
    var operation: RuntimeMethod {
        switch self {
        case .hapticsSelectionChanged: return .selectionChanged
        case .iosProbePing: return .iosProbePing
        }
    }
}

/// Bind one provider to one host-selected surface and principal. The caller
/// supplies the currently effective access policy, including any OS settings.
@MainActor public final class UIKitExtensions: DomportTrustedExtensions {
    public typealias Policy = @MainActor (TrustedTestIdentity, DomportMethodInfo) -> RuntimeAccess
    public var onInvocation: ((UIKitInvocation) -> Void)?
    public var registeredMethods: [DomportMethod] { registry.registeredMethods }
    public var registrations: [RuntimeRegistration] {
        registeredMethods.map { method in
            RuntimeRegistration(method: method.operation, major: method.info.major, minor: method.info.minor)
        }
    }

    private let registry: DomportExtensionRegistry
    private let surfaceId: UInt64
    private let identity: TrustedTestIdentity
    private let policy: Policy
    private var current: ExtensionRequest?
    private var retiredThrough: UInt64 = 0
    private var lastRequest: UInt64 = 0

    public init(view: UIView, surfaceId: UInt64, identity: TrustedTestIdentity,
                installHaptics: Bool = true, policy: @escaping Policy) throws {
        precondition(surfaceId > 0)
        self.surfaceId = surfaceId
        self.identity = identity
        self.policy = policy
        registry = DomportExtensionRegistry(allowTestProbes: identity.allowTestProbes)
        let record: (DomportMethod, String) -> Void = { [weak self] method, api in
            guard let self, let current else { return }
            onInvocation?(UIKitInvocation(request: current, method: method, api: api,
                                          monotonicNs: DispatchTime.now().uptimeNanoseconds,
                                          mainThread: Thread.isMainThread))
        }
        if installHaptics { try registry.registerHaptics(SelectionFeedback(view: view, invoked: record)) }
#if DEBUG
        if identity.allowTestProbes { try registry.registerIosProbe(IosProbe(invoked: record)) }
#else
        guard !identity.allowTestProbes else { throw DomportRegistrationError.testOnly }
#endif
    }

    public func access(to method: RuntimeMethod, for principal: TrustedTestIdentity) -> RuntimeAccess {
        guard principal.app == identity.app, principal.origin == identity.origin,
              principal.account == identity.account, principal.allowTestProbes == identity.allowTestProbes,
              let installed = registeredMethods.first(where: { $0.operation == method }) else {
            return .policyDenied
        }
        return policy(identity, installed.info)
    }

    public func submit(_ request: ExtensionRequest, completion: @escaping @MainActor (ExtensionResponse) -> Void) {
        guard request.generation > retiredThrough else { return }
        let response = invoke(request)
        // The host's policy or diagnostic observer may synchronously close
        // the document. No reply can escape a retired generation.
        if request.generation > retiredThrough { completion(response) }
    }

    private func invoke(_ request: ExtensionRequest) -> ExtensionResponse {
        guard request.surfaceId == surfaceId else { return .policyDenied }
        // P08 issues increasing, never recycled request IDs and drains in FIFO
        // order. Two identical arguments with different IDs are two actions.
        guard request.generation > retiredThrough, request.requestId > lastRequest else { return .cancelled }
        guard current == nil else { return .failed("domport.busy") }
        lastRequest = request.requestId
        guard let method = registeredMethods.first(where: { $0.info.capability == request.capability }) else {
            return .unsupported
        }
        guard method.info.major == request.major, method.info.id == request.methodId else { return .incompatible }
        guard request.payload.isEmpty else { return .failed("domport.invalid_arguments") }
        current = request
        defer { current = nil }
        switch access(to: method.operation, for: identity) {
        case .permissionDenied: return .permissionDenied
        case .policyDenied: return .policyDenied
        case .allowed: break
        }
        guard request.generation > retiredThrough, current != nil else { return .cancelled }
        switch registry.dispatch(method) {
        case .ok(.void): return .ok(Data())
        case .ok(.string(let value)): return .ok(Data(value.utf8))
        case .ok: return .failed("domport.invalid_result")
        case .unavailable(.unsupported): return .unsupported
        case .unavailable(.incompatible): return .incompatible
        case .denied(.permission): return .permissionDenied
        case .denied(.policy): return .policyDenied
        case .cancelled: return .cancelled
        case .failed(let code): return .failed(code)
        }
    }

    public func cancel(generation: UInt64, requestId: UInt64) {
        // The generated operations run synchronously. P09 owns queued requests
        // and their asynchronous replies, including late OS completions.
        if current?.generation == generation && current?.requestId == requestId { current = nil }
    }

    public func close(generation: UInt64) {
        retiredThrough = max(retiredThrough, generation)
        if let current, current.generation <= retiredThrough { self.current = nil }
    }
}
#endif
