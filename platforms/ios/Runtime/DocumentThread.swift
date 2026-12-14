#if canImport(UIKit) && canImport(DomportCore)
import DomportCore
#if canImport(DomportTextCore)
import DomportTextCore
#endif
import Foundation
#if canImport(DomportFrameworkCore)
import DomportFrameworkCore
#endif

enum DocumentCommand: Sendable {
    case resize(HostViewport)
    case load(LocalDocument, kind: UInt32)
    case trusted(TrustedInput)
    case reply(RuntimeCall, ExtensionResponse)
    case access(UInt64, RuntimeMethod, RuntimeAccess, UInt64)
    case tap(NativeTap)
    case pointer(NativePointer)
    case edit(NativeEdit)
    case accessibility(AccessibilityRequest)
    case scroll(NativePosition)
    case ack(generation: UInt64, revision: UInt64, applied: Bool)
    case frame
#if canImport(DomportRecoveryCore)
    case recovery(RecoveryCommand)
#endif
#if canImport(DomportFrameworkCore)
    case framework(Data)
    case inspect(UInt64, Data)
#endif
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
    case app(AppCommand)
#endif
#if canImport(DomportRemoteCore)
    case remote(RemoteCommand)
    case remoteTick
#endif
}

enum DocumentOutput: Sendable {
    case cachedViews(generation: UInt64, park: UInt64, restore: UInt64)
    case trust(DocumentTrust?)
    case request(RuntimeCall)
    case event(RuntimeEvent)
    case input(InputPlan)
    case editors(EditorPlan)
    case accessibility(AccessibilityPlan)
    case processed(generation: UInt64, ScrollObservation)
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
    case registrationFailed(String)
#endif
#if canImport(DomportRemoteCore)
    case navigation(DomportNavigation)
#endif
    case batch(generation: UInt64, batch: MountBatch, images: [UInt64: DomportImage], byteCount: Int)
}

/// Only the inbox crosses threads. The surface, VM and all borrowed C pointers
/// live in the dedicated thread's stack, including during shutdown.
final class DocumentInbox: @unchecked Sendable {
    private let lock = NSCondition()
    private var commands: [DocumentCommand] = []
    private var stopped = false

    func send(_ command: DocumentCommand) {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped else { return }
        if case .resize = command, case .resize = commands.last { commands.removeLast() }
        if case .scroll(let next) = command, !next.finished,
           case .scroll(let prior) = commands.last, !prior.finished,
           prior.position.viewId == next.position.viewId,
           prior.position.generation == next.position.generation,
           prior.position.revision == next.position.revision { commands.removeLast() }
        if case .pointer(let next) = command, next.phase == DP_POINTER_MOVE,
           case .pointer(let prior) = commands.last, prior.phase == DP_POINTER_MOVE,
           prior.pointer == next.pointer, prior.hit.generation == next.hit.generation,
           prior.hit.revision == next.hit.revision { commands.removeLast() }
        commands.append(command)
        lock.signal()
    }

    func stop() {
        lock.lock()
        stopped = true
        commands.removeAll()
        lock.signal()
        lock.unlock()
    }

    private func next(until deadline: Date?) -> DocumentCommand? {
        lock.lock()
        defer { lock.unlock() }
        while !stopped && commands.isEmpty {
#if canImport(DomportRemoteCore)
            if let deadline {
                if deadline.timeIntervalSinceNow <= 0 { return .remoteTick }
                _ = lock.wait(until: deadline)
                continue
            }
#endif
            lock.wait()
        }
        return stopped ? nil : commands.removeFirst()
    }

    func start(surface: UInt64, viewport: HostViewport,
               deliver: @escaping @MainActor @Sendable (DocumentOutput) -> Void) {
        let thread = Thread { [self] in
            var session = Session(deliver: { output in
                DispatchQueue.main.async { deliver(output) }
            })
            if session.create(surface, viewport) {
                while let command = next(until: session.deadline) {
                    autoreleasepool { session.perform(command) }
                }
            }
            session.close()
            stop()
        }
        thread.name = "Domport.Document.\(surface)"
        thread.qualityOfService = .userInitiated
        // Leave headroom for UIKit adapters, DOM and CSS below QuickJS.
        thread.stackSize = 4 * 1024 * 1024
        thread.start()
    }
}

private extension NativeTap {
    var native: DpClick {
        DpClick(surface_id: surfaceId, generation: generation, revision: revision,
                view_id: viewId, x: x, y: y, monotonic_ns: monotonicNs)
    }
}

private extension HostViewport {
    var native: DpViewport {
        DpViewport(width: Float(size.width), height: Float(size.height), scale: Float(scale))
    }
}

private struct Session {
    let deliver: (DocumentOutput) -> Void
    var handle: DpHandle = 0
    var generation: UInt64 = 0
#if canImport(DomportRemoteCore)
    var navigation = RemoteNavigation()
    var deadline: Date? { navigation.wake }
#else
    var deadline: Date? { nil }
#endif
    var lastRead: UInt64 = 0
    var awaitingAck = false
    var requestedFrame = false
    var trust: DocumentTrust?
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
    var principals = [String: TrustedTestIdentity]()
#endif
    var accessRevisions: [RuntimeMethod: UInt64] = [:]

    func emit(_ event: RuntimeEvent) { deliver(.event(event)) }

    func check(_ status: DpStatus, _ operation: String) -> Bool {
        guard status == DP_OK else {
            emit(.failed(generation: generation, operation: operation, status: status))
            return false
        }
        return true
    }

    mutating func create(_ id: UInt64, _ viewport: HostViewport) -> Bool {
        precondition(!Thread.isMainThread)
        guard dp_abi_version() == DP_ABI_VERSION else {
            emit(.failed(generation: 0, operation: "abi", status: DP_INCOMPATIBLE))
            return false
        }
        let status = dp_create(id, viewport.native, &handle)
        guard check(status, "create") else { return false }
#if canImport(DomportTextCore)
        guard check(DomportText.register(handle: handle), "text") else { return false }
#endif
#if canImport(DomportImageCore)
        guard check(DomportImages.register(handle: handle), "layout") else { return false }
#endif
        emit(.started(documentThread: pthread_mach_thread_np(pthread_self())))
        return true
    }

    mutating func perform(_ command: DocumentCommand) {
        switch command {
#if canImport(DomportRecoveryCore)
        case .recovery(let operation):
            _ = check(operation.perform(handle), "recovery")
#endif
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
        case .app(let app):
            let result = app.perform(handle)
            switch app {
            case .register(let identity, _):
                if result != DP_OK { deliver(.registrationFailed(identity.app)) }
                guard check(result, "registerApp") else { return }
                principals[identity.app] = identity
            case .open:
                guard check(result, "open") else { return }
                navigation.startedApp()
            case .background, .presented:
                guard result != DP_STALE && result != DP_EMPTY,
                      check(result, "appLifecycle") else { return }
            }
#endif
#if canImport(DomportRemoteCore)
        case .remote(let request):
            guard check(navigation.send(request, handle: handle), "navigation") else { return }
        case .remoteTick:
            break
#endif
        case .resize(let viewport):
            guard check(dp_resize(handle, viewport.native), "resize") else { return }
        case .load(let document, let kind):
            var next: UInt64 = 0
            let url = Data(document.baseURL.absoluteString.utf8)
            let status = document.content.withUnsafeBytes { source in
                url.withUnsafeBytes { base in
                    dp_load(handle, kind,
                            DpBytes(data: source.bindMemory(to: UInt8.self).baseAddress, len: source.count),
                            DpBytes(data: base.bindMemory(to: UInt8.self).baseAddress, len: base.count), &next)
                }
            }
            // A failed candidate leaves the old generation and pending ACK intact.
            guard check(status, "load") else { return }
            commit(next, trusted: nil)
#if canImport(DomportRemoteCore)
            navigation.replaced()
#endif
#if canImport(DomportFrameworkCore)
        case .framework(let bytes):
            var next: UInt64 = 0
            let status = bytes.withUnsafeBytes { data in
                dp_framework_load(handle, DpBytes(data: data.bindMemory(to: UInt8.self).baseAddress,
                                                  len: data.count), &next)
            }
            guard check(status, "frameworkLoad") else { return }
            commit(next, trusted: nil)
#if canImport(DomportRemoteCore)
            navigation.replaced()
#endif
        case let .inspect(target, editor):
            var raw = DpBuffer()
            let status = editor.withUnsafeBytes { data in
                dp_framework_inspect(handle, target, DpBytes(data: data.bindMemory(to: UInt8.self).baseAddress,
                                                              len: data.count), &raw)
            }
            guard check(status, "frameworkInspect") else { return }
            let data = raw.data.map { Data(bytes: $0, count: raw.len) }
            guard check(dp_release_buffer(raw.token), "frameworkRelease"), let data else { return }
            if editor.isEmpty {
                emit(.frameworkSnapshot(data: data, stackSize: pthread_get_stacksize_np(pthread_self())))
            } else {
                observeRead()
                requestedFrame = true
            }
#endif
        case .trusted(let input):
            var next: UInt64 = 0
            guard check(input.load(handle: handle, generation: &next), "trustedLoad") else { return }
            commit(next, trusted: input.trust)
#if canImport(DomportRemoteCore)
            navigation.replaced()
#endif
        case let .reply(call, response):
            guard call.raw.generation == generation, trust?.isLive == true else { return }
            let status = call.complete(response, handle: handle)
            guard status != DP_STALE, check(status, "extensionComplete") else { return }
            observeRead()
        case let .access(target, method, access, revision):
            guard target == generation, trust?.isLive == true else { return }
            let status = dp_extension_access(handle, target, method.rawValue, access.rawValue)
            guard status != DP_STALE, check(status, "extensionAccess") else { return }
            accessRevisions[method] = revision
            observeRead()
        case .accessibility(let request):
            let status = dp_accessibility_action(handle, DpAccessibilityAction(
                surface_id: request.surface, generation: request.generation, revision: request.revision,
                sequence: request.sequence, node_id: request.node, monotonic_ns: request.monotonicNs,
                action: request.action.rawValue))
            guard status != DP_STALE, check(status, "accessibilityAction") else { return }
            observeRead()
        case .edit(let edit):
            let text = edit.text
            let status = Data(text.value.utf8).withUnsafeBytes { raw in
                dp_edit(handle, DpEdit(source: edit.source.native, sequence: edit.sequence, based_on: edit.basedOn,
                    intent: edit.intent.rawValue, selection_start: UInt32(text.selection.lowerBound),
                    selection_end: UInt32(text.selection.upperBound), backward: 0,
                    marked_start: text.marked.map { UInt32($0.lowerBound) } ?? .max,
                    marked_end: text.marked.map { UInt32($0.upperBound) } ?? .max,
                    value: DpBytes(data: raw.bindMemory(to: UInt8.self).baseAddress, len: raw.count)))
            }
            guard status != DP_STALE, check(status, "edit") else { return }
            observeRead()
        case .pointer(let pointer):
            let sample = DpPointerSample(hit: pointer.hit.native, pointer: pointer.pointer,
                                        phase: pointer.phase, device: pointer.device, buttons: pointer.buttons,
                                        pressure: pointer.pressure, width: pointer.width, height: pointer.height)
            let status = dp_pointer(handle, sample)
            guard status != DP_STALE, check(status, "pointer") else { return }
            observeRead()
        case .scroll(let value):
            let tap = value.position
            let start = DispatchTime.now().uptimeNanoseconds
            let sample = DpScrollSample(position: tap.native, sequence: value.sequence, finished: value.finished ? 1 : 0)
            let status = dp_scroll(handle, sample)
            let duration = DispatchTime.now().uptimeNanoseconds - start
            guard status != DP_STALE, check(status, "scroll") else { return }
            deliver(.processed(generation: generation,
                               ScrollObservation(phase: value.finished ? "processedEnd" : "processed",
                               viewId: tap.viewId, sequence: value.sequence, monotonicNs: start,
                               durationNs: duration, x: tap.x, y: tap.y)))
            observeRead()
        case .tap(let tap):
            let status = dp_click(handle, DpClick(
                surface_id: tap.surfaceId, generation: tap.generation, revision: tap.revision,
                view_id: tap.viewId, x: tap.x, y: tap.y, monotonic_ns: tap.monotonicNs))
            if status == DP_STALE {
                emit(.staleTap(tap))
                return
            }
            guard check(status, "click") else { return }
            emit(.deliveredTap(tap))
#if canImport(DomportRemoteCore)
            navigation.pollAfterInput()
#endif
            observeRead()
        case let .ack(batchGeneration, revision, applied):
            let status = dp_ack(handle, batchGeneration, revision, applied ? 1 : 0)
            if status == DP_STALE && batchGeneration != generation { return }
            guard check(status, "ack") else { return }
            awaitingAck = false
            emit(.acknowledged(generation: batchGeneration, revision: revision, applied: applied))
            // A rejected transaction needs an explicit retry, never a tight loop.
            guard applied else { return }
        case .frame:
            requestedFrame = true
        }
#if canImport(DomportRemoteCore)
        if let wake = navigation.wake, wake <= Date() { advanceNavigation() }
#endif
        // Promise jobs may produce work with no mount or while awaiting an ACK.
        drainExtensions()
        flush()
    }

#if canImport(DomportRemoteCore)
    mutating func advanceNavigation() {
        // Yield to input and cancellation between bounded runs of ready work.
        for _ in 0..<16 {
            let (status, event) = navigation.step(handle)
            guard check(status, "remoteStep") else { return }
            if let event {
                if event.kind == .commit {
                    guard event.generation > generation else { return }
                    deliver(.cachedViews(generation: event.generation, park: event.park, restore: event.restore))
                    var next: DocumentTrust?
#if canImport(DomportAppCore) && canImport(DomportRemoteCore)
                    if !principals.isEmpty {
                        let (result, name) = AppCommand.owner(handle, generation: event.generation)
                        if result == DP_OK, let name, let principal = principals[name] {
                            next = DocumentTrust(principal)
                        } else if result != DP_EMPTY {
                            _ = check(result == DP_OK ? DP_DENIED : result, "appExtensionOwner")
                        }
                    }
#endif
                    commit(event.generation, trusted: next)
                }
                if event.generation == 0 || event.generation == generation || event.kind == .start || event.kind == .downloading {
                    deliver(.navigation(event))
                }
            }
            if navigation.wake != .distantPast { break }
        }
        if generation > 0 { observeRead() }
    }
#endif

    mutating func commit(_ next: UInt64, trusted: DocumentTrust?) {
        trust?.revoke()
        trust = trusted
        accessRevisions.removeAll()
        generation = next
        lastRead = 0
        awaitingAck = false
        requestedFrame = false
        guard check(dp_enable_native_scroll(handle, next), "nativeScroll") else { return }
        deliver(.trust(trust))
        emit(.committed(generation: next))
        observeRead()
    }

    func drainExtensions() {
        guard trust?.isLive == true else { return }
        while true {
            var raw = DpExtensionCall()
            let status = dp_extension_next(handle, generation, &raw)
            guard status != DP_EMPTY, check(status, "extensionNext") else { return }
            guard let method = RuntimeMethod(rawValue: raw.operation) else {
                _ = check(dp_extension_cancel(handle, raw), "extensionCancel")
                continue
            }
            deliver(.request(RuntimeCall(raw: raw, method: method,
                                         accessRevision: accessRevisions[method, default: 0])))
        }
    }

    mutating func observeRead() {
        var observation = DpWidthRead()
        let status = dp_last_width_read(handle, generation, &observation)
        if status == DP_EMPTY { return }
        guard check(status, "lastWidthRead"), observation.sequence > lastRead else { return }
        lastRead = observation.sequence
        emit(.widthRead(generation: generation, viewId: observation.node_id,
                        sequence: observation.sequence, width: observation.width))
    }

    func accessibilityPlan() {
        var buffer = DpBuffer()
        let status = dp_accessibility_plan(handle, generation, &buffer)
        guard status != DP_EMPTY, check(status, "accessibilityPlan") else { return }
        let bytes = buffer.data.map { Data(bytes: $0, count: buffer.len) }
        guard check(dp_release_buffer(buffer.token), "accessibilityRelease") else { return }
        guard let bytes, let plan = try? AccessibilityPlan.decode(bytes) else {
            emit(.failed(generation: generation, operation: "accessibilityDecode", status: DP_INVALID))
            return
        }
        deliver(.accessibility(plan))
    }

    func editorPlan() {
        var buffer = DpBuffer()
        let status = dp_editor_plan(handle, generation, &buffer)
        guard status != DP_EMPTY, check(status, "editorPlan") else { return }
        let bytes = buffer.data.map { Data(bytes: $0, count: buffer.len) }
        guard check(dp_release_buffer(buffer.token), "editorRelease") else { return }
        guard let bytes, let plan = try? EditorPlan.decode(bytes) else {
            emit(.failed(generation: generation, operation: "editorDecode", status: DP_INVALID))
            return
        }
        deliver(.editors(plan))
    }

    func inputPlan() {
        var buffer = DpBuffer()
        let status = dp_input_plan(handle, generation, &buffer)
        guard status != DP_EMPTY, check(status, "inputPlan") else { return }
        let bytes = buffer.data.map { Data(bytes: $0, count: buffer.len) }
        guard check(dp_release_buffer(buffer.token), "inputRelease") else { return }
        guard let bytes, let plan = try? InputPlan.decode(bytes) else {
            emit(.failed(generation: generation, operation: "inputDecode", status: DP_INVALID))
            return
        }
        deliver(.input(plan))
    }

    mutating func flush() {
        guard generation > 0, !awaitingAck else { return }
        var batch = DpBuffer()
        #if canImport(DomportTextCore)
        let typography = true
        let status = dp_flush_with_language(handle, &batch)
        #else
        let typography = false
        let status = dp_flush(handle, &batch)
        #endif
        if status == DP_EMPTY {
            inputPlan()
            editorPlan()
            accessibilityPlan()
            if requestedFrame { emit(.idle(generation: generation)) }
            requestedFrame = false
            return
        }
        guard check(status, "flush") else { return }
        // Make one owned copy for the asynchronous UIKit hop. The C lease is
        // returned before posting even if disposal races this delivery.
        let bytes = batch.data.map { Data(bytes: $0, count: batch.len) }
        let released = dp_release_buffer(batch.token)
        guard check(released, "release") else { return }
        guard let bytes, !bytes.isEmpty else {
            emit(.failed(generation: generation, operation: "buffer", status: DP_INVALID))
            return
        }
        emit(.released(generation: generation, byteCount: bytes.count))
        do {
            let decoded = try MountBatch.decode(bytes, layout: true, fonts: true, clipping: true,
                                                foreground: true, typography: typography, language: typography)
            let images = try DomportImages.prepare(decoded, handle: handle)
            awaitingAck = true
            deliver(.batch(generation: generation, batch: decoded, images: images, byteCount: bytes.count))
        } catch {
            let base = (try? MountBatch.decode(bytes, layout: true, fonts: true, clipping: true,
                                               foreground: true, typography: typography, language: typography).base) ?? 0
            _ = dp_ack(handle, generation, base, 0)
            emit(.failed(generation: generation, operation: "layout", status: DP_INVALID))
        }
    }

    mutating func close() {
        trust?.revoke()
        let status = handle == 0 ? DP_OK : dp_close(handle)
        handle = 0
        emit(.closed(status: status))
    }
}
#endif
