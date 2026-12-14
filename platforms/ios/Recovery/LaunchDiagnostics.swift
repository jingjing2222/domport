#if canImport(UIKit) && canImport(DomportRecoveryCore)
import DomportCore
import DomportRecoveryCore
import Foundation

/// Delivered synchronously on the document thread before candidate evaluation.
/// Store privately with native crash diagnostics. A nil ticket retires it.
public struct DomportLaunchMarker: Sendable {
    public let appId: String
    public let surfaceId: UInt64
    public let generation: UInt64
    public let ticket: String?
}

public typealias DomportLaunchObserver = @Sendable (DomportLaunchMarker) throws -> Void

private final class Observer {
    let record: DomportLaunchObserver
    init(_ record: @escaping DomportLaunchObserver) { self.record = record }
}

private func text(_ value: DpBytes) -> String? {
    guard value.len > 0, let bytes = value.data else { return nil }
    return String(bytes: UnsafeBufferPointer(start: bytes, count: value.len), encoding: .utf8)
}

private func bytes<T>(_ string: String, _ fn: (DpBytes) -> T) -> T {
    Data(string.utf8).withUnsafeBytes { data in
        fn(DpBytes(data: data.bindMemory(to: UInt8.self).baseAddress, len: data.count))
    }
}

enum RecoveryCommand: Sendable {
    case observer(DomportLaunchObserver?)
    case crash(String, String)
    case background(UInt64)
    case log(String, @MainActor @Sendable (Data?) -> Void)

    func perform(_ handle: DpHandle) -> DpStatus {
        switch self {
        case .observer(let callback):
            guard let callback else { return dp_recovery_observe(handle, DpRecoveryObserver()) }
            let reference = Unmanaged.passRetained(Observer(callback))
            var observer = DpRecoveryObserver()
            observer.context = reference.toOpaque()
            observer.notify = { context, surface, generation, name, ticket in
                guard let context, let app = text(name) else { return DP_INVALID }
                do {
                    try Unmanaged<Observer>.fromOpaque(context).takeUnretainedValue().record(
                        DomportLaunchMarker(appId: app, surfaceId: surface, generation: generation,
                                             ticket: text(ticket)))
                    return DP_OK
                } catch { return DP_IO }
            }
            observer.release = { context in
                if let context { Unmanaged<Observer>.fromOpaque(context).release() }
            }
            let status = dp_recovery_observe(handle, observer)
            if status != DP_OK { reference.release() }
            return status
        case .crash(let appId, let ticket):
            return bytes(appId) { name in
                bytes(ticket) { dp_recovery_crash(handle, name, $0) }
            }
        case .background(let generation):
            let status = dp_recovery_background(handle, generation)
            return status == DP_EMPTY ? DP_OK : status
        case .log(let appId, let completion):
            var buffer = DpBuffer()
            let status = bytes(appId) { dp_recovery_history(handle, $0, &buffer) }
            let result: Data?
            if status == DP_OK {
                defer { _ = dp_release_buffer(buffer.token) }
                result = buffer.data.map { Data(bytes: $0, count: buffer.len) }
            } else {
                result = nil
            }
            DispatchQueue.main.async { completion(result) }
            return status
        }
    }
}
#endif
