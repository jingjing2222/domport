#if DEBUG && canImport(UIKit) && canImport(DomportCore)
import CryptoKit
import Testing
import UIKit
@testable import Domport

private func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private enum Scenario: String, CaseIterable {
    case installed, production, missing, older, requiredMissing, requiredOlder
    case permission, policy, revoke, replacement

    var probes: Bool { ![.production, .missing, .requiredMissing].contains(self) }
    var haptics: Bool { ![.missing, .requiredMissing].contains(self) }
    var required: Bool { self == .requiredOlder || self == .requiredMissing }
    var delayed: Bool { self == .revoke || self == .replacement }

    func requirements(_ original: Data) throws -> Data {
        guard required || self == .older else { return original }
        var manifest = try #require(JSONSerialization.jsonObject(with: original) as? [String: Any])
        var features = try #require(manifest["features"] as? [[String: Any]])
        let index = try #require(features.firstIndex { $0["id"] as? String == "domport.haptics" })
        features[index]["required"] = required
        if self != .requiredMissing { features[index]["minMinor"] = 1 }
        manifest["features"] = features
        return try JSONSerialization.data(withJSONObject: manifest, options: [.sortedKeys])
    }
}

@MainActor private final class Trace {
    let origin = "https://example.test"
    let script: Data
    let manifest: Data
    let hash: String
    let run: [String: String]
    var sequence = 0
    private var records = Data()
    var scenario = "setup"

    init() throws {
        let assets = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../examples/web/assets/extensions")
        script = try Data(contentsOf: assets.appendingPathComponent("app.js"))
        manifest = try Data(contentsOf: assets.appendingPathComponent("domport.requires.json"))
        hash = digest(script)
        let context = assets.appendingPathComponent("../../../../native-run.json")
        if FileManager.default.fileExists(atPath: context.path) {
            run = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: context))
        } else { run = [:] }
    }

    func record(_ type: String, generation: UInt64 = 1, request: UInt64? = nil,
                _ details: [String: Any], time: UInt64 = DispatchTime.now().uptimeNanoseconds) {
        sequence += 1
        var data = details
        data["scenario"] = scenario
        data["mainThread"] = Thread.isMainThread
        let event: [String: Any] = [
            "sha": run["sha"] ?? "", "runner": run["runner"] ?? "",
            "type": type, "sequence": sequence, "monotonicNs": String(time),
            "origin": origin, "surfaceId": "7", "generation": String(generation),
            "requestId": request.map(String.init) as Any? ?? NSNull(), "elementId": NSNull(),
            "engine": "domport", "adapter": "uikit", "data": data, "bundleSha256": hash,
            "osBuild": ProcessInfo.processInfo.operatingSystemVersionString,
            "deviceModel": ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? UIDevice.current.model
        ]
        do {
            let bytes = try JSONSerialization.data(withJSONObject: event, options: [.sortedKeys])
            records.append(bytes)
            records.append(0x0a)
        } catch { Issue.record(error) }
    }

    func persist() throws {
        // Xcode multiplexes test stdout and system diagnostics, even within
        // one write. Save the actual ordered stream in this test's staging
        // directory. A missing record must still fail the verifier.
        guard run["capture"] == "extensions" else { return }
        let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        let file = directory.appendingPathComponent("../../../extension-events.jsonl")
        try records.write(to: file, options: .withoutOverwriting)
    }
}

@MainActor private final class AccessState {
    var value = RuntimeAccess.allowed
}

/// Wrap the real provider solely to observe VM requests and to hold selected
/// replies across a real replacement or permission change.
@MainActor private final class Recorder: DomportTrustedExtensions {
    let provider: UIKitExtensions
    let identity: TrustedTestIdentity
    let scenario: Scenario
    let trace: Trace
    let state = AccessState()
    let anchor = UIView()
    var invocations: [UIKitInvocation] = []
    var held: [@MainActor () -> Void] = []
    var cancellations = 0
    var closes = 0

    init(_ scenario: Scenario, trace: Trace) throws {
        self.trace = trace
        self.scenario = scenario
        identity = TrustedTestIdentity(app: "test.app", origin: trace.origin, account: "test-account",
                                       allowTestProbes: scenario.probes)
        provider = try UIKitExtensions(view: anchor, surfaceId: 7, identity: identity,
                                       installHaptics: scenario.haptics) { [state] _, _ in state.value }
        provider.onInvocation = { [weak self] call in
            guard let self else { return }
            let req = call.request
            invocations.append(call)
            #expect(call.mainThread)
            trace.record("native-call", generation: req.generation, request: req.requestId, [
                "api": call.api, "capability": req.capability, "major": req.major, "methodId": req.methodId,
                "scope": call.method.info.scope, "minor": call.method.info.minor, "payloadBytes": req.payload.count
            ], time: call.monotonicNs)
        }
    }

    var registrations: [RuntimeRegistration] { provider.registrations }
    func access(to method: RuntimeMethod, for identity: TrustedTestIdentity) -> RuntimeAccess {
        provider.access(to: method, for: identity)
    }

    func submit(_ request: ExtensionRequest, completion: @escaping @MainActor (ExtensionResponse) -> Void) {
        provider.submit(request) { [self] result in
            guard case let .ok(payload) = result else {
                Issue.record("Unexpected result from the registered Swift implementation")
                return completion(result)
            }
            trace.record("native-result", generation: request.generation, request: request.requestId, [
                "capability": request.capability, "status": "ok", "payload": String(decoding: payload, as: UTF8.self)
            ])
            if scenario.delayed { held.append { completion(result) } }
            else { completion(result) }
        }
    }

    func cancel(generation: UInt64, requestId: UInt64) {
        cancellations += 1
        trace.record("cancel", generation: generation, request: requestId, [:])
        provider.cancel(generation: generation, requestId: requestId)
    }

    func close(generation: UInt64) {
        closes += 1
        trace.record("close", generation: generation, ["pending": held.count])
        provider.close(generation: generation)
    }
}

@MainActor private func label(_ host: DomportView) -> String? {
    guard let button = host.mountedView(id: 2) as? UIButton else { return nil }
    return button.currentTitle ?? button.subviews.compactMap { ($0 as? UILabel)?.text }.first
}

@MainActor private func exercise(_ scenario: Scenario, trace: Trace) async throws {
    trace.scenario = scenario.rawValue
    let recorder = try Recorder(scenario, trace: trace)
    let probe = DocumentProbe(extensions: recorder)
    defer { probe.host.dispose() }
    recorder.anchor.addSubview(probe.host)
    probe.layout()
    let methods: [[String: Any]] = recorder.provider.registeredMethods.map { method in
        let info = method.info
        return ["id": info.capability, "major": info.major, "minor": info.minor, "method": info.id,
                "scope": info.scope, "thread": info.thread, "testOnly": info.testOnly]
    }
    let manifest = try scenario.requirements(trace.manifest)
    let identity = recorder.identity
    // Give failed candidates an actual committed document to preserve.
    if scenario.required {
        try probe.load("document.body.appendChild(document.createElement('div'))")
        try await probe.wait { probe.acknowledgements == 1 }
    }
    let oldView = probe.host.mountedView(id: 2)
    try probe.runtime.loadTrustedTestApp(script: trace.script, requirements: manifest, identity: identity)
    if scenario.required {
        try await probe.wait { !probe.errors.isEmpty }
        let error = try #require(probe.errors.first)
        #expect(error.code == "domport.trustedLoad.-11")
        #expect(probe.acknowledgements == 1 && probe.host.mountedView(id: 2) === oldView)
        #expect(recorder.invocations.isEmpty)
        trace.record("required-blocked", generation: probe.host.generation, [
            "code": error.code, "mounts": probe.acknowledgements, "retained": probe.host.mountedView(id: 2) === oldView,
            "methods": methods, "calls": recorder.invocations.count, "manifestSha256": digest(manifest)
        ])
    } else {
        try await probe.wait { probe.acknowledgements == 1 }
        #expect(label(probe.host) == "Check extensions")
        #expect(recorder.invocations.isEmpty)
        trace.record("imported", generation: probe.host.generation, [
            "calls": recorder.invocations.count, "methods": methods,
            "manifestSha256": digest(manifest), "label": label(probe.host) ?? ""
        ])
        // Change access after the registration snapshot to force a fresh
        // permission check immediately before any implementation could run.
        if scenario == .permission { recorder.state.value = .permissionDenied }
        if scenario == .policy { recorder.state.value = .policyDenied }
        let tap = NativeTap(surfaceId: probe.host.surfaceId, generation: probe.host.generation,
                            revision: probe.host.revision, viewId: 2, x: 25, y: 24,
                            monotonicNs: DispatchTime.now().uptimeNanoseconds)
        trace.record("invoke", generation: tap.generation, ["access": recorder.state.value.rawValue])
        probe.runtime.click(tap)
        if scenario.delayed {
            try await probe.wait { recorder.held.count == 3 }
            if scenario == .replacement {
                try probe.runtime.loadTestScript(LocalDocument(baseURL: probe.base, content: trace.script))
                try await probe.wait { probe.acknowledgements == 2 }
                #expect(probe.host.generation > tap.generation)
                probe.runtime.click(tap)
                try await probe.wait { probe.stale == 1 }
            } else {
                recorder.state.value = .permissionDenied
                probe.runtime.refreshAccess(.selectionChanged)
                probe.runtime.refreshAccess(.iosProbePing)
                try await probe.wait { probe.acknowledgements == 2 }
                #expect(recorder.cancellations == 3)
            }
            let replies = recorder.held
            recorder.held.removeAll()
            replies.forEach { $0(); $0() }
            probe.runtime.requestFrame()
            try await probe.wait { probe.idle == 1 }
            trace.record("late-replies", generation: probe.host.generation, [
                "offered": replies.count * 2, "cancellations": recorder.cancellations,
                "staleTaps": probe.stale, "mounts": probe.acknowledgements
            ])
        }
        try await probe.wait { probe.acknowledgements == 2 }
        let value = try #require(label(probe.host))
        let count = recorder.invocations.count
        trace.record("js-result", generation: probe.host.generation, [
            "label": value, "calls": count, "mounts": probe.acknowledgements
        ])
        #expect(probe.errors.isEmpty)
        switch scenario {
        case .installed:
            #expect(value == "ok · ok · ok · unavailable" && count == 3)
        case .production:
            #expect(value == "ok · ok · unavailable · unavailable" && count == 2)
        case .missing:
            #expect(value == "unavailable · unavailable · unavailable · unavailable" && count == 0)
        case .older:
            #expect(value == "unavailable · unavailable · ok · unavailable" && count == 1)
        case .permission, .policy, .revoke:
            #expect(value == "denied · denied · denied · unavailable")
            #expect(count == (scenario == .revoke ? 3 : 0))
        case .replacement:
            #expect(value == "Check extensions" && count == 3)
        default: Issue.record("Required app ran unexpectedly")
        }
    }
    let generation = probe.host.generation
    let count = recorder.invocations.count
    probe.host.dispose()
    try await probe.wait { probe.closes == 1 }
    let request = ExtensionRequest(surfaceId: 7, generation: generation, requestId: .max,
                                   capability: "domport.haptics", major: 1, methodId: 1, payload: Data())
    var lateReplies = 0
    recorder.provider.submit(request) { _ in lateReplies += 1 }
    #expect(lateReplies == 0 && recorder.invocations.count == count)
    trace.record("shutdown", generation: generation, [
        "closes": recorder.closes, "lateCalls": recorder.invocations.count - count, "lateReplies": lateReplies
    ])
}

@Test @MainActor func swiftProvidersRunTheSharedExtensionBundle() async throws {
    let trace = try Trace()
    trace.record("execution-start", ["manifestSha256": digest(trace.manifest)])
    for scenario in Scenario.allCases { try await exercise(scenario, trace: trace) }
    trace.scenario = "complete"
    trace.record("execution-complete", ["exit": 0])
    try trace.persist()
}
#endif
