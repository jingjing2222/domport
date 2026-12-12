#if canImport(UIKit) && canImport(DomportCore)
import Testing
import UIKit
@testable import Domport

@Test @MainActor func uikitRejectsForeignAndMalformedRequestsBeforeInvokingTheGenerator() throws {
    let identity = TrustedTestIdentity(app: "sample", origin: "https://sample.test", account: "tenant")
    let view = UIView()
    let provider = try UIKitExtensions(view: view, surfaceId: 10, identity: identity) { _, _ in .allowed }
    #expect(provider.registeredMethods == [.hapticsSelectionChanged])
    provider.onInvocation = { _ in Issue.record("Unexpected native API invocation") }
    let other = TrustedTestIdentity(app: identity.app, origin: identity.origin, account: "other")
    #expect(provider.access(to: .selectionChanged, for: other) == .policyDenied)
    #expect(provider.access(to: .iosProbePing, for: identity) == .policyDenied)
    func submit(_ request: UInt64, surface: UInt64 = 10, method: UInt32 = 1,
                capability: String = "domport.haptics", bytes: Data = Data()) throws -> ExtensionResponse {
        var response: ExtensionResponse?
        let item = ExtensionRequest(surfaceId: surface, generation: 1, requestId: request,
                                    capability: capability, major: 1, methodId: method, payload: bytes)
        provider.submit(item) { response = $0 }
        return try #require(response)
    }
    guard case .policyDenied = try submit(1, surface: 11),
          case .incompatible = try submit(2, method: 2),
          case .failed("domport.invalid_arguments") = try submit(3, bytes: Data([1])),
          case .cancelled = try submit(3),
          case .unsupported = try submit(4, capability: "domport.ios.probe"),
          case .unsupported = try submit(5, capability: "domport.android.probe") else {
        Issue.record("Invalid request crossed the registry boundary")
        return
    }
    provider.close(generation: 1)
    let late = ExtensionRequest(surfaceId: 10, generation: 1, requestId: 6, capability: "domport.haptics",
                                major: 1, methodId: 1, payload: Data())
    provider.submit(late) { _ in Issue.record("Reply after close") }
}

@Test @MainActor func policyChangeDuringDispatchCancelsBeforeTheSideEffect() throws {
    let identity = TrustedTestIdentity(app: "sample", origin: "https://sample.test", account: "tenant")
    let anchor = UIView()
    weak var pending: UIKitExtensions?
    let provider = try UIKitExtensions(view: anchor, surfaceId: 7, identity: identity) { _, _ in
        pending?.close(generation: 1)
        return .allowed
    }
    pending = provider
    provider.onInvocation = { _ in Issue.record("Side effect after revocation") }
    let request = ExtensionRequest(surfaceId: 7, generation: 1, requestId: 1, capability: "domport.haptics",
                                   major: 1, methodId: 1, payload: Data())
    provider.submit(request) { _ in Issue.record("Reply after policy closed the document") }
}
#endif
