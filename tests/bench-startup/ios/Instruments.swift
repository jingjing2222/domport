import UIKit
import WebKit
import MachO
import os.signpost

@_silgen_name("dp_bench")
private func dpBench(_ request: UnsafePointer<CChar>, _ dest: UnsafeMutablePointer<CChar>, _ size: Int) -> Int32

// All helper operations occur outside the timed interval. The helper is only
// linked into this benchmark and never exports credentials to the test runner.
func callProbe(_ request: JSONRow) throws -> JSONRow {
    let data = try JSONSerialization.data(withJSONObject: request)
    var bytes = [CChar](repeating: 0, count: 256 * 1024)
    let status = String(decoding: data, as: UTF8.self).withCString { pointer in
        bytes.withUnsafeMutableBufferPointer { dpBench(pointer, $0.baseAddress!, $0.count) }
    }
    guard status == 0, let end = bytes.firstIndex(of: 0) else { throw ProbeError.preparation }
    let value = try bytes.withUnsafeBytes { try JSONSerialization.jsonObject(with: Data($0.prefix(end))) }
    guard let reply = value as? JSONRow else { throw ProbeError.protocolError }
    return reply
}

private func footprint() -> UInt64? {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let status = withUnsafeMutablePointer(to: &info) { pointer in
        pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
            task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
        }
    }
    return status == KERN_SUCCESS && info.phys_footprint > 0 ? info.phys_footprint : nil
}

private let memoryLog = OSLog(subsystem: "dev.domport.startup", category: "Footprint")

func memory(web: Bool, sha: String, trial: Int, edge: String) -> JSONRow {
    let pid = ProcessInfo.processInfo.processIdentifier
    let sampled = now()
    let bytes = footprint()
    // Only public benchmark values enter this marker. The bounded host-clock
    // interval ties an Instruments event to this exact footprint sample.
    let marker = "DP1 \(sha) \(trial) \(edge) \(pid) \(sampled)" as NSString
    let before = now()
    os_signpost(.event, log: memoryLog, name: "DomportMemory", "%{public}@", marker)
    let after = now()
    // WebKit's remote content, GPU and network services use separate tasks.
    // TASK_VM_INFO here can only cover our own process.
    return ["self": bytes as Any? ?? NSNull(), "children": [Int](), "complete": bytes != nil && !web,
            "pid": pid, "time": String(sampled), "markerStartNs": String(before), "markerEndNs": String(after)]
}

// Read the public Mach-O load command of the loaded system framework. Its
// executable may reside only in the shared cache on a physical phone.
private func webKitBuild() -> String? {
    for index in 0..<_dyld_image_count() {
        guard let raw = _dyld_get_image_name(index),
              String(cString: raw).hasSuffix("/WebKit.framework/WebKit"),
              let pointer = _dyld_get_image_header(index), pointer.pointee.magic == MH_MAGIC_64 else { continue }
        var cursor = UnsafeRawPointer(pointer).advanced(by: MemoryLayout<mach_header_64>.size)
        var remaining = Int(pointer.pointee.sizeofcmds)
        for _ in 0..<pointer.pointee.ncmds {
            guard remaining >= MemoryLayout<load_command>.size else { break }
            let item = cursor.load(as: load_command.self)
            let size = Int(item.cmdsize)
            guard size >= MemoryLayout<load_command>.size && size <= remaining else { break }
            if item.cmd == LC_UUID && size >= MemoryLayout<uuid_command>.size {
                return UUID(uuid: cursor.load(as: uuid_command.self).uuid).uuidString
            }
            cursor = cursor.advanced(by: size)
            remaining -= size
        }
    }
    return nil
}

@MainActor func environment(window: UIWindow, viewport: CGRect) -> JSONRow {
    let system = ProcessInfo.processInfo
    let display = window.windowScene!.screen
    let web = Bundle(for: WKWebView.self).infoDictionary?["CFBundleVersion"] as? String
    let thermal: String
    switch system.thermalState {
    case .nominal: thermal = "nominal"
    case .fair: thermal = "fair"
    case .serious: thermal = "serious"
    case .critical: thermal = "critical"
    @unknown default: thermal = "unknown"
    }
    return ["viewport": [viewport.width, viewport.height], "scale": display.scale,
            "textScale": UIFontMetrics(forTextStyle: .body).scaledValue(for: 17) / 17,
            "contentSize": window.traitCollection.preferredContentSizeCategory.rawValue,
            "fonts": [String](), "thermal": thermal, "webKitExecutable": webKitBuild() as Any? ?? NSNull(),
            "power": system.isLowPowerModeEnabled ? "low" : "normal",
            "webview": web as Any? ?? NSNull(), "osBuild": system.operatingSystemVersionString,
            "maximumHz": display.maximumFramesPerSecond]
}

@MainActor final class Periods: NSObject {
    private var link: CADisplayLink?
    private var previous: Double?
    private var target: Double?
    private(set) var intervals = [UInt64]()
    private(set) var expected = [UInt64]()
    private(set) var jank = 0
    private(set) var calibration: [String: String]?

    func request(_ hz: Int) {
        stop()
        let source = CADisplayLink(target: self, selector: #selector(tick))
        let rate = Float(hz)
        source.preferredFrameRateRange = CAFrameRateRange(minimum: rate, maximum: rate, preferred: rate)
        source.add(to: .main, forMode: .common)
        link = source
    }

    func reset() {
        previous = nil
        target = nil
        intervals.removeAll(keepingCapacity: true)
        expected.removeAll(keepingCapacity: true)
        intervals.reserveCapacity(1024)
        expected.reserveCapacity(1024)
        jank = 0
        calibration = nil
    }

    func stop() {
        link?.invalidate()
        link = nil
        reset()
    }

    @objc private func tick(_ source: CADisplayLink) {
        if calibration == nil {
            // A same-turn bracket checks the epochs on this device, without
            // assuming a fixed frame duration or a simulated display rate.
            let first = now()
            let media = UInt64(CACurrentMediaTime() * 1e9)
            let uptime = UInt64(ProcessInfo.processInfo.systemUptime * 1e9)
            let last = now()
            calibration = ["startNs": String(first), "mediaNs": String(media), "uptimeNs": String(uptime),
                           "endNs": String(last), "displayNs": String(UInt64(source.timestamp * 1e9))]
        }
        if let previous, let target, source.timestamp > previous, target > previous {
            let actual = source.timestamp - previous
            let intended = target - previous
            if actual > intended * 1.5 { jank += 1 }
            intervals.append(UInt64((actual * 1e9).rounded()))
            expected.append(UInt64((intended * 1e9).rounded()))
        }
        previous = source.timestamp
        target = source.targetTimestamp
    }
}

// Observe the system event before dispatch to the control. No recognizer or
// overlay participates in routing the input.
@MainActor final class SampleWindow: UIWindow {
    var onContact: ((UITouch) -> Void)?
    override func sendEvent(_ event: UIEvent) {
        if event.type == .touches, let onContact {
            for touch in event.allTouches ?? [] where touch.phase == .began || touch.phase == .ended ||
                touch.phase == .cancelled { onContact(touch) }
        }
        super.sendEvent(event)
    }
}

@main final class BenchDelegate: UIResponder, UIApplicationDelegate {}
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = SampleWindow(windowScene: scene)
        window.rootViewController = StartupController()
        self.window = window
        window.makeKeyAndVisible()
    }
}
