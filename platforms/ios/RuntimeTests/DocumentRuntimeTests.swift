#if canImport(UIKit) && canImport(DomportCore)
import Testing
import UIKit
@testable import Domport

@MainActor final class DocumentProbe {
    let runtime = DomportDocumentRuntime()
    let host: DomportView
    let base = URL(string: "https://test.invalid/")!
    var events: [RuntimeEvent] = []
    var errors: [HostFailure] = []
    var closes = 0
    var acknowledgements = 0
    var stale = 0
    var idle = 0
    var reads: [Int32] = []

    init(extensions: (any DomportExtensionPort)? = nil) {
        host = DomportView(surfaceId: 7, runtime: runtime, extensions: extensions)
        runtime.onEvent = { [weak self] event in
            guard let self else { return }
            #expect(Thread.isMainThread)
            events.append(event)
            switch event {
            case .closed(let status):
                #expect(status == 0)
                closes += 1
            case .acknowledged(_, _, let applied):
                #expect(applied)
                acknowledgements += 1
            case .widthRead(_, _, _, let width): reads.append(width)
            case .idle: idle += 1
            case .staleTap: stale += 1
            default: break
            }
        }
        host.onError = { [weak self] error in self?.errors.append(error) }
    }

    func layout(width: CGFloat = 360) {
        host.frame = CGRect(x: 0, y: 0, width: width, height: 700)
        host.setNeedsLayout()
        host.layoutIfNeeded()
    }

    func load(_ js: String) throws {
        try runtime.loadTestScript(LocalDocument(baseURL: base, content: Data(js.utf8)))
    }

    func wait(for predicate: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(8))
        while !predicate() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        try #require(predicate(), "Timed out after \(events.count) recorded events, \(errors.count) errors")
    }
}

@Test @MainActor func readEvidenceIsIndependentFromTheSubmittedFrame() async throws {
    let p = DocumentProbe()
    defer { p.host.dispose() }
    try p.load("""
    const v = document.createElement('div')
    v.style.width = '137px'
    v.style.height = '28px'
    document.body.appendChild(v)
    if (v.offsetWidth !== 137) throw Error('wrong read')
    v.style.width = '243px'
    """)
    // A load can be queued before UIKit delivers the first viewport.
    p.layout()
    try await p.wait { p.acknowledgements == 1 }
    #expect(p.reads == [137])
    #expect(p.host.creationCount == 1)
    #expect(p.host.mountedView(id: 2)?.frame.width == 243)
    p.runtime.requestFrame()
    try await p.wait { p.idle == 1 }
    #expect(p.acknowledgements == 1 && p.errors.isEmpty)
}

@Test @MainActor func failedReplacementRetainsTheRealDocumentAndOldInputDiesOnNewCommit() async throws {
    let p = DocumentProbe()
    defer { p.host.dispose() }
    p.layout()
    try p.load("""
    const el = document.createElement("div")
    el.style.width = "150px"; el.style.height = "80px"; document.body.appendChild(el)
    el.addEventListener("click", () => { el.style.width = "62px" })
    """)
    try await p.wait { p.acknowledgements == 1 }
    let original = try #require(p.host.mountedView(id: 2))
    let generation = p.host.generation
    let tap = NativeTap(surfaceId: 7, generation: generation, revision: p.host.revision,
                        viewId: 2, x: 20, y: 25, monotonicNs: DispatchTime.now().uptimeNanoseconds)
    try p.load("throw new Error('deliberate failed candidate')")
    try await p.wait { p.errors.count == 1 }
    #expect(p.errors[0].code == "domport.load.-6")
    #expect(p.host.generation == generation)
    #expect(p.host.mountedView(id: 2) === original)
    p.runtime.click(tap)
    try await p.wait { p.acknowledgements == 2 }
    #expect(original.frame.width == 62)
    p.runtime.click(tap)
    try await p.wait { p.stale == 1 }
    try p.load("""
    const v = document.createElement("div")
    v.style.width = "233px"; v.style.height = "55px"; document.body.appendChild(v)
    v.addEventListener("click", () => { v.style.width = "300px" })
    """)
    try await p.wait { p.acknowledgements == 3 }
    #expect(p.host.generation > generation)
    #expect(p.host.mountedView(id: 2) !== original && original.superview == nil)
    p.runtime.click(tap)
    try await p.wait { p.stale == 2 }
    #expect(p.host.mountedView(id: 2)?.frame.width == 233)
    #expect(p.host.creationCount == 1 && p.errors.count == 1)
    p.host.dispose()
    p.host.dispose()
    try await p.wait { p.closes == 1 }
    #expect(p.host.subviews.isEmpty)
    #expect(throws: MountError.disposed) { try p.load("true") }
}

@Test @MainActor func hostLoadsHTMLAndDoesNotGrantAppPrivileges() async throws {
    let p = DocumentProbe()
    defer { p.host.dispose() }
    p.layout()
    #expect(throws: HostFailure.self) { try p.host.open("missing") }
#if canImport(DomportRemoteCore)
    #expect(throws: HostFailure.self) { try p.host.loadURL(URL(fileURLWithPath: "/document.html")) }
    #expect(throws: HostFailure.self) { try p.host.loadURL(URL(string: "https://user@test.invalid/")!) }
#else
    #expect(throws: HostFailure.self) { try p.host.loadURL(p.base) }
#endif
    let html = "<!doctype html><div style='width:89px;height:9px'></div>"
    try p.host.load(LocalDocument(baseURL: p.base, content: Data(html.utf8)))
    try await p.wait { p.acknowledgements == 1 }
    #expect(p.host.subviews.contains { $0.frame.width == 89 && $0.frame.height == 9 })
    #expect(p.errors.isEmpty)
}

@Test @MainActor func disposalDuringInitialMountTerminatesTheOwnerThread() async throws {
    let p = DocumentProbe()
    p.layout()
    p.host.onFirstMount = { [weak host = p.host] _ in host?.dispose() }
    try p.load("document.body.appendChild(document.createElement('div'))")
    try await p.wait { p.closes == 1 }
    #expect(p.host.isDisposed && p.host.subviews.isEmpty)
    #expect(p.errors.isEmpty)
}
#endif
