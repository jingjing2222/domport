#if canImport(UIKit) && canImport(DomportCore)
import DomportCore
import UIKit

/// Diagnostics follow document and UIKit operations without claiming a
/// presented frame. The observer always runs on the main actor.
public enum RuntimeEvent: Sendable {
    case started(documentThread: UInt32)
    case committed(generation: UInt64)
    case widthRead(generation: UInt64, viewId: UInt64, sequence: UInt64, width: Int32)
    case released(generation: UInt64, byteCount: Int)
    case mounted(generation: UInt64, revision: UInt64, byteCount: Int)
    case acknowledged(generation: UInt64, revision: UInt64, applied: Bool)
    case deliveredTap(NativeTap)
    case staleTap(NativeTap)
    case idle(generation: UInt64)
    case failed(generation: UInt64, operation: String, status: Int32)
    case closed(status: Int32)
#if canImport(DomportFrameworkCore)
    case frameworkSnapshot(data: Data, stackSize: Int)
#endif
}

/// A single-use adapter for one surface. The document thread starts when the
/// first real viewport arrives. No synchronous UI-to-document wait is needed.
@MainActor public final class DomportDocumentRuntime: DomportRuntime, NativeInputPort, NativeEditorPort, NativeAccessibilityPort {
    public var onEvent: ((RuntimeEvent) -> Void)?
    private let presentation = BodyPresentation()
    private var cachedViews: (generation: UInt64, park: UInt64, restore: UInt64)?
#if canImport(DomportRemoteCore)
    public var onNavigation: ((DomportNavigation) -> Void)?

    /// Configure only with native host state. A test CA requires an opt-in build.
    public func configureRemote(directory: String, account: String, testRootPEM: Data? = nil,
                                scripting: Bool = true) throws {
        try requireHost()
        let data = try RemoteCommand.profile(directory: directory, account: account,
                                             testRootPEM: testRootPEM, scripting: scripting)
        inbox.send(.remote(.configure(data)))
    }
#endif
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
    private var apps: AppRegistration?

    /// Supply native registration data before the first open. Host trust
    /// configuration must never be read from a page or JS request.
    public func registerApp(configJSON: Data) throws {
        try requireHost()
        guard let host else { throw MountError.disposed }
        if apps == nil { apps = AppRegistration(host: host, inbox: inbox) }
        try apps?.register(configJSON)
    }
#endif
    private weak var host: DomportView?
    private let inbox = DocumentInbox()
    private lazy var nativeDispatch = NativeDispatch(inbox: inbox)
    private var attached = false
    private var started = false
    private var disposed = false

    public init() {}
    deinit { inbox.stop() }

    public func attach(to host: DomportView, extensions: (any DomportExtensionPort)?) {
        precondition(!attached, "A document runtime belongs to exactly one surface")
        attached = true
        self.host = host
        nativeDispatch.provider = extensions as? any DomportTrustedExtensions
    }

    public func enqueue(_ request: HostRequest) throws {
        try requireHost()
        switch request {
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
        case .open(let appId):
            guard let apps else {
                throw HostFailure(generation: host?.generation ?? 0, code: "domport.app.unknown")
            }
            try apps.open(appId)
#endif
        case .load(let document):
            inbox.send(.load(document, kind: DP_HTML))
#if canImport(DomportRemoteCore)
        case .navigate(let url):
            guard ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
                  url.host?.isEmpty == false, url.user == nil, url.password == nil else {
                throw HostFailure(generation: host?.generation ?? 0, code: "domport.runtime.invalidURL")
            }
            inbox.send(.remote(.navigate(url)))
        case .back: inbox.send(.remote(.back))
        case .forward: inbox.send(.remote(.forward))
        case .retry: inbox.send(.remote(.retry))
        case .cancel: inbox.send(.remote(.cancel))
#endif
#if !canImport(DomportAppCore) || !canImport(DomportRemoteCore)
        default:
            throw HostFailure(generation: host?.generation ?? 0, code: "domport.runtime.unsupported")
#endif
        }
    }

#if canImport(DomportFrameworkCore)
    /// Fixture-only transport. This symbol is absent from ordinary SDK builds.
    public func loadFrameworkFixture(_ bytes: Data) throws {
        try requireHost()
        inbox.send(.framework(bytes))
    }

    public func inspectFramework(generation: UInt64, editor: String = "") throws {
        try requireHost()
        inbox.send(.inspect(generation, Data(editor.utf8)))
    }
#endif

    /// Explicit trusted test input. Production documents enter through load,
    /// with app and URL sources using their respective host policies.
    public func loadTestScript(_ script: LocalDocument) throws {
        try requireHost()
        inbox.send(.load(script, kind: DP_SCRIPT))
    }

    /// Explicit entry for a bundled, host-trusted test app only. Never provide
    /// downloaded content or an identity, registration or policy from a page.
    public func loadTrustedTestApp(script: Data, requirements: Data,
                                   identity: TrustedTestIdentity) throws {
        try requireHost()
        inbox.send(.trusted(nativeDispatch.input(script: script, requirements: requirements, identity: identity)))
    }

    /// Notify the document after a host policy or OS permission change.
    public func refreshAccess(_ method: RuntimeMethod) {
        guard !disposed, let host, !host.isDisposed else { return }
        nativeDispatch.refresh(method, generation: host.generation)
    }

    private func requireHost() throws {
        guard !disposed, let host, !host.isDisposed else { throw MountError.disposed }
    }

#if canImport(DomportRecoveryCore)
    public func observeStartup(_ observer: DomportLaunchObserver?) throws {
        try requireHost()
        inbox.send(.recovery(.observer(observer)))
    }

    /// Require an independent native crash diagnostic for this exact ticket.
    public func confirmStartupCrash(appId: String, ticket: String) throws {
        try requireHost()
        inbox.send(.recovery(.crash(appId, ticket)))
    }

    public func documentDidEnterBackground() {
        guard !disposed, let host, !host.isDisposed else { return }
        inbox.send(.recovery(.background(host.generation)))
    }

    public func readLaunchLog(appId: String, completion: @escaping @MainActor @Sendable (Data?) -> Void) throws {
        try requireHost()
        inbox.send(.recovery(.log(appId, completion)))
    }
#endif

    public func resize(_ viewport: HostViewport) {
        guard !disposed, let host else { return }
        if started {
            inbox.send(.resize(viewport))
        } else {
            started = true
            inbox.start(surface: host.surfaceId, viewport: viewport) { [weak self] output in
                self?.receive(output)
            }
        }
    }

    func sendPointer(_ pointer: NativePointer) {
        if !disposed { inbox.send(.pointer(pointer)) }
    }
    func sendAccessibility(_ request: AccessibilityRequest) {
        if !disposed { inbox.send(.accessibility(request)) }
    }
    func sendEdit(_ edit: NativeEdit) {
        if !disposed { inbox.send(.edit(edit)) }
    }
    func sendPosition(_ position: NativePosition) {
        if !disposed { inbox.send(.scroll(position)) }
    }

    public func click(_ tap: NativeTap) {
        guard !disposed else { return }
        inbox.send(.tap(tap))
    }

    /// Ask the document to check for an outstanding diff at a frame boundary.
    public func requestFrame() {
        guard !disposed else { return }
        inbox.send(.frame)
    }

    private func receive(_ output: DocumentOutput) {
        if case .event(.closed(let status)) = output {
            disposed = true
            onEvent?(.closed(status: status))
            onEvent = nil
            return
        }
        guard !disposed, let host, !host.isDisposed else { return }
        switch output {
        case .accessibility(let plan): host.installAccessibility(plan)
        case .editors(let plan):
            do { try host.installEditors(plan) }
            catch { reject("editors", host: host) }
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
        case .registrationFailed(let name): apps?.failed(name)
#endif
        case let .cachedViews(generation, park, restore):
            cachedViews = (generation, park, restore)
        case .input(let plan):
            do { try host.installInput(plan) }
            catch { reject("input", host: host) }
        case let .processed(generation, sample):
            if generation == host.generation { host.onScrollObservation?(sample) }
        case let .cachedViews(generation, park, restore):
            cachedViews = (generation, park, restore)
#if canImport(DomportRemoteCore)
        case .navigation(let event):
            onNavigation?(event)
#endif
        case .trust(let trust):
            nativeDispatch.replace(with: trust)
        case .request(let call):
            nativeDispatch.dispatch(call, host: host)
        case .event(let event):
            switch event {
            case .committed(let generation):
                let transition = cachedViews?.generation == generation ? cachedViews : nil
                cachedViews = nil
                do {
                    try host.commit(generation: generation, park: transition?.park ?? 0,
                                    restore: transition?.restore ?? 0)
                    if let transition, transition.restore != 0 {
                        schedulePresentation(host)
                    }
                }
                catch { reject("commit", host: host); return }
            case let .failed(generation, operation, status):
                host.report(HostFailure(generation: generation, code: "domport.\(operation).\(status)"))
            default:
                break
            }
            onEvent?(event)
        case let .batch(generation, batch, images, byteCount):
            let previous = host.revision
            do {
                guard generation == host.generation else { throw MountError.stale }
                let revision = try host.apply(batch, images: images)
                inbox.send(.ack(generation: generation, revision: revision, applied: true))
                schedulePresentation(host)
                if !disposed {
                    onEvent?(.mounted(generation: generation, revision: revision, byteCount: byteCount))
                }
            } catch {
                inbox.send(.ack(generation: generation, revision: previous, applied: false))
                if generation == host.generation { reject("apply", host: host) }
            }
        }
    }

    private func schedulePresentation(_ host: DomportView) {
        presentation.schedule(host) { [weak self, weak host] event in
            guard let self, let host, !self.disposed, event.generation == host.generation else { return }
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
            if self.apps != nil { self.inbox.send(.app(.presented(event))) }
#endif
            host.contentPresented(event)
        }
    }

    private func reject(_ operation: String, host: DomportView) {
        host.report(HostFailure(generation: host.generation, code: "domport.\(operation).rejected"))
        onEvent?(.failed(generation: host.generation, operation: operation, status: DP_INVALID))
    }

    public func dispose() {
        guard !disposed else { return }
        disposed = true
        presentation.stop()
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
        apps = nil
#endif
#if canImport(DomportRemoteCore)
        onNavigation = nil
#endif
        nativeDispatch.replace(with: nil)
        nativeDispatch.provider = nil
        host = nil
        inbox.stop()
        if !started { onEvent = nil }
    }
}
#endif
