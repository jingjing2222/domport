#if canImport(UIKit) && canImport(DomportCore)
import Testing
import UIKit
@testable import Domport

// A controlled completion queue exercises the bridge against the real QuickJS
// VM, including replies the OS could deliver after cancellation. It does not
// claim to produce a haptic or implement the platform registry.
@MainActor private final class PendingProvider: DomportTrustedExtensions {
    let registrations = [
        RuntimeRegistration(method: .selectionChanged, major: 1, minor: 0),
        RuntimeRegistration(method: .iosProbePing, major: 1, minor: 0)
    ]
    var permission = RuntimeAccess.allowed
    var requests: [ExtensionRequest] = []
    var replies: [@MainActor (ExtensionResponse) -> Void] = []
    var closed: [UInt64] = []
    var cancelled: [UInt64] = []

    func access(to method: RuntimeMethod, for identity: TrustedTestIdentity) -> RuntimeAccess {
        guard identity.app == "test.app", identity.origin == "https://example.test",
              identity.account == "test-account" else { return .policyDenied }
        return method == .selectionChanged ? permission : .allowed
    }

    func submit(_ request: ExtensionRequest, completion: @escaping @MainActor (ExtensionResponse) -> Void) {
        #expect(Thread.isMainThread)
        requests.append(request)
        replies.append(completion)
    }

    func cancel(generation: UInt64, requestId: UInt64) { cancelled.append(requestId) }
    func close(generation: UInt64) { closed.append(generation) }
}

private extension DocumentProbe {
    func bundle(_ file: String) throws -> Data {
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        return try Data(contentsOf: directory.appendingPathComponent("../../../examples/web/assets/extensions/" + file))
    }

    func loadTrusted(probes: Bool = true) throws {
        let identity = TrustedTestIdentity(app: "test.app", origin: "https://example.test",
                                           account: "test-account", allowTestProbes: probes)
        try runtime.loadTrustedTestApp(script: bundle("app.js"), requirements: bundle("domport.requires.json"),
                                       identity: identity)
    }

    func buttonTap() {
        runtime.click(NativeTap(surfaceId: host.surfaceId, generation: host.generation, revision: host.revision,
                                viewId: 2, x: 25, y: 24, monotonicNs: DispatchTime.now().uptimeNanoseconds))
    }

    var buttonText: String? {
        guard let button = host.mountedView(id: 2) as? UIButton else { return nil }
        return button.currentTitle ?? button.subviews.compactMap { ($0 as? UILabel)?.text }.first
    }
}

@Test @MainActor func trustedCallsAreAsyncDistinctAndSettleExactlyOnce() async throws {
    let provider = PendingProvider()
    let p = DocumentProbe(extensions: provider)
    defer { p.host.dispose() }
    p.layout()
    try p.loadTrusted()
    try await p.wait { p.acknowledgements == 1 }
    #expect(provider.requests.isEmpty)
    #expect(p.host.mountedView(id: 2) is UIButton)
    #expect(p.buttonText == "Check extensions")
    p.buttonTap()
    try await p.wait { provider.requests.count == 3 }
    #expect(provider.requests.map(\.capability) == ["domport.haptics", "domport.haptics", "domport.ios.probe"])
    #expect(Set(provider.requests.map(\.requestId)).count == 3)
    #expect(provider.requests.allSatisfy { $0.generation == 1 && $0.surfaceId == 7 && $0.payload.isEmpty })
    provider.replies[1](.failed("haptics.setting"))
    provider.replies[1](.ok(Data()))
    provider.replies[2](.ok(Data("단말".utf8)))
    provider.replies[0](.ok(Data()))
    try await p.wait { p.acknowledgements == 2 }
    #expect(p.buttonText == "ok · failed · ok · unavailable")
    #expect(p.errors.isEmpty)
}

@Test @MainActor func revokeCancelsPendingCallsAndSuppressesLateReplies() async throws {
    let provider = PendingProvider()
    let p = DocumentProbe(extensions: provider)
    defer { p.host.dispose() }
    p.layout()
    try p.loadTrusted(probes: false)
    try await p.wait { p.acknowledgements == 1 }
    p.buttonTap()
    try await p.wait { provider.requests.count == 2 }
    provider.permission = .permissionDenied
    p.runtime.refreshAccess(.selectionChanged)
    #expect(Set(provider.cancelled) == Set(provider.requests.map(\.requestId)))
    provider.replies.forEach { $0(.ok(Data())) }
    try await p.wait { p.acknowledgements == 2 }
    #expect(p.buttonText == "denied · denied · unavailable · unavailable")
    #expect(p.errors.isEmpty)
}

@Test @MainActor func replacementIsolatesOrdinaryScriptsFromNativeProviders() async throws {
    let provider = PendingProvider()
    let p = DocumentProbe(extensions: provider)
    defer { p.host.dispose() }
    p.layout()
    try p.loadTrusted()
    try await p.wait { p.acknowledgements == 1 }
    p.buttonTap()
    try await p.wait { provider.requests.count == 3 }
    try p.runtime.loadTestScript(LocalDocument(baseURL: p.base, content: p.bundle("app.js")))
    try await p.wait { p.acknowledgements == 2 }
    #expect(provider.closed == [1])
    provider.replies.forEach { $0(.cancelled) }
    p.buttonTap()
    try await p.wait { p.acknowledgements == 3 }
    #expect(p.buttonText == "unavailable · unavailable · unavailable · unavailable")
    #expect(provider.requests.count == 3)
    #expect(p.errors.isEmpty)
    p.host.dispose()
    try await p.wait { p.closes == 1 }
    #expect(provider.closed == [1, 2])
}
#endif
