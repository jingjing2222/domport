import Foundation

public struct LocalDocument: Sendable {
    public let baseURL: URL
    public let content: Data

    public init(baseURL: URL, content: Data) {
        self.baseURL = baseURL
        self.content = content
    }
}

public struct HostEvent: Sendable {
    public let surfaceId: UInt64
    public let monotonicNs: UInt64
    public let generation: UInt64
    public let revision: UInt64

    public init(surfaceId: UInt64, generation: UInt64, revision: UInt64, monotonicNs: UInt64) {
        self.surfaceId = surfaceId
        self.monotonicNs = monotonicNs
        self.generation = generation
        self.revision = revision
    }
}

public struct HostFailure: Error, Sendable {
    public let generation: UInt64
    public let code: String

    public init(generation: UInt64, code: String) {
        self.generation = generation
        self.code = code
    }
}

/// A mount alone does not imply content was presented.
@MainActor public protocol DocumentHost: AnyObject {
    var onFirstMount: ((HostEvent) -> Void)? { get set }
    var onFirstContentPresented: ((HostEvent) -> Void)? { get set }
    var onError: ((HostFailure) -> Void)? { get set }

    func open(_ appId: String) throws
    func loadURL(_ url: URL) throws
    func load(_ document: LocalDocument) throws
    func back() throws
    func forward() throws
    func retry() throws
    func cancel() throws
    func dispose()
}

/// Explicit failure for an unlinked host. Never emit synthetic lifecycle events.
@MainActor public final class UnsupportedHost: DocumentHost {
    public var onFirstMount: ((HostEvent) -> Void)?
    public var onFirstContentPresented: ((HostEvent) -> Void)?
    public var onError: ((HostFailure) -> Void)?

    public init() {}
    public func open(_ appId: String) throws { throw unsupported }
    public func loadURL(_ url: URL) throws { throw unsupported }
    public func load(_ document: LocalDocument) throws { throw unsupported }

    public func back() throws { throw unsupported }
    public func forward() throws { throw unsupported }
    public func retry() throws { throw unsupported }
    public func cancel() throws { throw unsupported }

    private var unsupported: HostFailure {
        HostFailure(generation: 0, code: "domport.host.unsupported")
    }

    public func dispose() {
        onFirstMount = nil
        onFirstContentPresented = nil
        onError = nil
    }
}
