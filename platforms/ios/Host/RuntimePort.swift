#if canImport(UIKit)
import UIKit
#endif

public struct NativeTap: Sendable {
    public let surfaceId: UInt64
    public let generation: UInt64
    public let revision: UInt64
    public let viewId: UInt64
    public let x: Float
    public let y: Float
    public let monotonicNs: UInt64
}

#if canImport(UIKit)
public struct HostViewport: Equatable, Sendable {
    public let size: CGSize
    public let scale: CGFloat
    public let safeArea: UIEdgeInsets
}

public enum HostRequest: Sendable {
    case open(String)
    case navigate(URL)
    case load(LocalDocument)
    case back, forward, retry, cancel
}

public struct ExtensionRequest: Sendable {
    public let surfaceId, generation, requestId: UInt64
    public let capability: String
    public let major, methodId: UInt32
    public let payload: Data

    public init(surfaceId: UInt64, generation: UInt64, requestId: UInt64,
                capability: String, major: UInt32, methodId: UInt32, payload: Data) {
        self.surfaceId = surfaceId
        self.generation = generation
        self.requestId = requestId
        self.capability = capability
        self.major = major
        self.methodId = methodId
        self.payload = payload
    }
}

public enum ExtensionResponse: Sendable {
    case ok(Data)
    case unsupported, incompatible, policyDenied, permissionDenied, cancelled
    case failed(String)
}

/// The runtime validates document handles and permissions before dispatch.
/// Concrete providers must recheck device permissions on the UI thread.
@MainActor public protocol DomportExtensionPort: AnyObject {
    func submit(_ request: ExtensionRequest, completion: @escaping @MainActor (ExtensionResponse) -> Void)
    func cancel(generation: UInt64, requestId: UInt64)
    func close(generation: UInt64)
}

/// UI commands enqueue document work. The adapter holds the host weakly, commits
/// generations on replacement, and acknowledges or discards each buffer after
/// apply(_:) returns. Returning the borrowed bytes is independent of the ACK.
@MainActor public protocol DomportRuntime: AnyObject {
    func attach(to host: DomportView, extensions: (any DomportExtensionPort)?)
    func enqueue(_ request: HostRequest) throws
    func resize(_ viewport: HostViewport)
    func click(_ tap: NativeTap)
    func dispose()
}
#endif
