#if canImport(UIKit) && canImport(DomportRemoteCore)
import Foundation
import DomportCore
import DomportRemoteCore

/// A request may end without replacing the document. Only commit admits a
/// new generation. All callbacks are delivered on the main actor.
public struct DomportNavigation: Sendable {
    public enum Kind: UInt32, Sendable {
        case start = 1, commit, fragment, complete, noContent, download, failed, cancelled, downloading
    }
    public let request: UInt64
    public let generation: UInt64
    public let kind: Kind
    public let httpStatus: Int
    public let url: String
    let park: UInt64
    let restore: UInt64
}

enum RemoteCommand: Sendable {
    case configure(Data)
    case navigate(URL)
    case back, forward, retry, cancel

    static func profile(directory: String, account: String, testRootPEM: Data?, scripting: Bool) throws -> Data {
        var root: Any = NSNull()
        if let bytes = testRootPEM {
            guard let pem = String(data: bytes, encoding: .utf8) else { throw CocoaError(.fileReadCorruptFile) }
            root = pem
        }
        return try JSONSerialization.data(withJSONObject: [
            "directory": directory, "account": account, "testRootPEM": root, "scripting": scripting
        ])
    }
}

/// Owned by Session on the document thread. Never wait for a network result.
struct RemoteNavigation {
    private var configured: Bool?
    private var fromApp = false
    private var activeRequest: UInt64?
    private(set) var wake: Date?

    private func bytes(_ data: Data, _ run: (DpBytes) -> Int32) -> Int32 {
        data.withUnsafeBytes { buffer in
            run(DpBytes(data: buffer.bindMemory(to: UInt8.self).baseAddress, len: buffer.count))
        }
    }

    mutating func send(_ command: RemoteCommand, handle: DpHandle) -> Int32 {
        if case .configure(let data) = command {
            let status = bytes(data) { dp_configure_remote(handle, $0) }
            configured = status == DP_OK
            return status
        }
        // Keep app polling and cancellation live until an ordinary URL
        // has actually been admitted. Never reuse app trust for its URL.
        let needsProfile: Bool
        if case .navigate = command { needsProfile = true }
        else { needsProfile = !fromApp }
        if configured == nil && needsProfile {
            let path = URL.applicationSupportDirectory.appendingPathComponent("Domport/Remote").path
            guard let profile = try? RemoteCommand.profile(directory: path, account: "default",
                                                           testRootPEM: nil, scripting: true) else { return DP_INVALID }
            let status = send(.configure(profile), handle: handle)
            guard status == DP_OK else { return status }
        }
        guard !needsProfile || configured == true else { return DP_DENIED }
        var request: UInt64 = 0
        let status: DpStatus
        switch command {
        case .navigate(let url):
            status = bytes(Data(url.absoluteString.utf8)) { dp_load_url(handle, $0, &request) }
        case .back: status = dp_back(handle, &request)
        case .forward: status = dp_forward(handle, &request)
        case .retry: status = dp_retry(handle, &request)
        case .cancel: status = dp_cancel(handle, 0)
        case .configure: return DP_INVALID
        }
        if status == DP_OK {
            if case .navigate = command { fromApp = false }
            wake = .distantPast
        }
        return status
    }

    mutating func startedApp() {
        fromApp = true
        wake = .distantPast
    }

    mutating func pollAfterInput() {
        if configured == true || fromApp { wake = .distantPast }
    }

    mutating func replaced() {
        fromApp = false
        activeRequest = nil
        wake = nil
    }

    mutating func step(_ handle: DpHandle) -> (Int32, DomportNavigation?) {
        wake = nil
        var raw = DpRemoteEvent()
        var views = DpCachedViews()
        let result = dp_remote_step_with_cache(handle, DispatchTime.now().uptimeNanoseconds, &raw, &views)
        guard result == DP_OK else { return (result, nil) }
        var url = ""
        if raw.url.token != 0 {
            let string = raw.url.data.flatMap {
                String(bytes: UnsafeBufferPointer(start: $0, count: raw.url.len), encoding: .utf8)
            }
            let released = dp_release_buffer(raw.url.token)
            guard released == DP_OK else { return (released, nil) }
            guard let string else { return (DP_INVALID, nil) }
            url = string
        }
        if raw.work != 0 { wake = .distantPast }
        else if raw.active != 0 { wake = Date(timeIntervalSinceNow: 1.0 / 60) }
        guard raw.kind != 0 else { return (DP_OK, nil) }
        guard let kind = DomportNavigation.Kind(rawValue: raw.kind) else { return (DP_INVALID, nil) }
        // The live page can traverse locally while its response body is
        // still arriving. A fragment has its own ID and leaves that stream live.
        if kind != .fragment {
            if kind == .start || kind == .downloading { activeRequest = raw.request }
            if let request = activeRequest, request != raw.request { return (DP_OK, nil) }
            if kind != .start && kind != .commit && kind != .downloading { activeRequest = nil }
        }
        return (DP_OK, DomportNavigation(request: raw.request, generation: raw.generation, kind: kind,
                                         httpStatus: Int(raw.http_status), url: url,
                                         park: views.park, restore: views.restore))
    }
}
#endif
