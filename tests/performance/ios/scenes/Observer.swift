// Installed into the benchmark's private copy of DomportDocumentRuntime.
// The inbox owns this request until its single document thread answers or
// teardown drops it. No borrowed C pointers cross the thread boundary.
#if canImport(UIKit) && canImport(DomportCore)
import DomportCore
import Foundation

final class SceneReading: @unchecked Sendable {
    let generation: UInt64
    let revision: UInt64
    let selector: Data
    private var reply: CheckedContinuation<Data?, Never>?

    init(_ generation: UInt64, _ revision: UInt64, _ selector: Data, _ reply: CheckedContinuation<Data?, Never>) {
        self.generation = generation
        self.revision = revision
        self.selector = selector
        self.reply = reply
    }

    deinit { reply?.resume(returning: nil) }

    func read(_ handle: DpHandle) {
        var buffer = DpBuffer()
        let status = selector.withUnsafeBytes { raw in
            dp_scene_observe(handle, generation, revision,
                DpBytes(data: raw.bindMemory(to: UInt8.self).baseAddress, len: raw.count), &buffer)
        }
        let data: Data?
        if status == DP_OK, buffer.token != 0, let address = buffer.data,
           buffer.len > 0, buffer.len <= 4 * 1024 * 1024 {
            data = Data(bytes: address, count: buffer.len)
        } else { data = nil }
        let released = buffer.token != 0 && dp_release_buffer(buffer.token) == DP_OK
        let result = reply
        reply = nil
        result?.resume(returning: released ? data : nil)
    }
}

extension DomportDocumentRuntime {
    public func sceneObservation(generation: UInt64, revision: UInt64, selector: String) async throws -> Data? {
        try requireHost()
        guard generation > 0, revision > 0, !selector.isEmpty, selector.utf8.count <= 512 else { return nil }
        return await withCheckedContinuation { reply in
            inbox.send(.scene(SceneReading(generation, revision, Data(selector.utf8), reply)))
        }
    }
}
#endif
