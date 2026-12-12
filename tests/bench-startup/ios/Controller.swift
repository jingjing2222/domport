@MainActor final class StartupController: UIViewController {
    private let display = Periods()
    private var pending = [JSONRow]()
    private var touches = [JSONRow]()
    private var connected = false
    private var output = JSONRow()
    private var scene: Scene?
    private var prepared = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !connected, let window = view.window as? SampleWindow else { return }
        connected = true
        Task {
            do { try await self.drive(window) }
            catch {
                try? self.save(["status": "FAIL", "reason": category(error)], as: "failure")
            }
            display.stop()
        }
    }

    private func category(_ error: Error) -> String {
        if let failure = error as? ProbeError { return String(describing: failure) }
        return "Native setup or document failure"
    }

    private func read(_ socket: ProbeSocket) async throws -> JSONRow {
        let reply = try await Task.detached { try socket.receive() }.value
        guard let object = try JSONSerialization.jsonObject(with: reply) as? JSONRow else {
            throw ProbeError.protocolError
        }
        return object
    }

    private func save(_ object: Any, as name: String) throws {
        let file = URL.documentsDirectory.appendingPathComponent(name + ".json")
        try JSONSerialization.data(withJSONObject: object).write(to: file, options: [.atomic])
    }

    private func drive(_ window: SampleWindow) async throws {
        let env = ProcessInfo.processInfo.environment
        guard let raw = env["DP_RUN_PORT"], let port = UInt16(raw), port != 0,
              let token = env["DP_RUN_KEY"], UUID(uuidString: token) != nil,
              let assets = Bundle.main.url(forResource: "Startup", withExtension: nil),
              let plan = try JSONSerialization.jsonObject(with: Data(contentsOf:
                assets.appendingPathComponent("plan.json"))) as? JSONRow,
              let rows = plan["trials"] as? [JSONRow],
              let sha = Bundle.main.infoDictionary?["DomportBuild"] as? String,
              plan["sha"] as? String == sha,
              plan["platform"] as? String == "ios",
              plan["protocol"] as? Int == 1,
              let physical = plan["physical"] as? Bool else { throw ProbeError.protocolError }
#if targetEnvironment(simulator)
        guard !physical else { throw ProbeError.protocolError }
#else
        guard physical else { throw ProbeError.protocolError }
#endif
        let (socket, _) = try ProbeSocket.open(port: port)
        try socket.send(["key": token, "count": rows.count, "sha": sha])
        // Authenticate the runner too, before any command reaches the app.
        let hello = try await read(socket)
        guard hello["key"] as? String == env["DP_ACK_KEY"] else { throw ProbeError.transport }
        let installer = try callProbe(["op": "init", "assets": assets.path])
        guard let origin = installer["origin"] as? String else { throw ProbeError.preparation }
        let previousIdle = UIApplication.shared.isIdleTimerDisabled
        UIApplication.shared.isIdleTimerDisabled = true
        defer { UIApplication.shared.isIdleTimerDisabled = previousIdle }
        let root = URL.applicationSupportDirectory.appendingPathComponent("domport-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let capture = physical && FileManager.default.fileExists(atPath: assets.appendingPathComponent("capture.enabled").path)
        for (index, trial) in rows.enumerated() {
            guard index == trial["index"] as? Int, let cell = trial["cell"] as? Int,
                  let rate = trial["hz"] as? Int, [60, 120].contains(rate) else { throw ProbeError.protocolError }
            if capture && (index == 0 || rows[index - 1]["cell"] as? Int != cell) {
                // Publish only the test process so an authorized operator can
                // target Instruments without inspecting other running apps.
                try save(["pid": ProcessInfo.processInfo.processIdentifier, "cell": cell, "sha": sha],
                         as: "capture-\(cell)")
                try await Task.sleep(for: .seconds(30))
            }
            let directory = root.appendingPathComponent("trial-\(index)")
            scene = nil
            prepared = false
            output = ["sha": sha, "status": "FAIL", "trial": trial]
            var error: String?
            do {
                try await measure(trial, index, directory, origin, rate, window, socket, sha)
            } catch let failure {
                error = category(failure)
            }
            window.onContact = nil
            display.stop()
            if let scene {
                output["lifecycle"] = scene.lifecycle
                output["webNavigation"] = scene.navigation
                output["widths"] = scene.widths
                output["observations"] = scene.observations
                output["presentedGenerations"] = scene.presentedGenerations
                do { try await scene.dispose() } catch { self.output["cleanupFailure"] = true }
                if scene.error != nil { error = scene.error }
            }
            scene = nil
            if prepared {
                do { output["server"] = try callProbe(["op": "trace", "index": index]) }
                catch { output["traceFailure"] = true }
            }
            if FileManager.default.fileExists(atPath: directory.path) {
                do { try FileManager.default.removeItem(at: directory) }
                catch { self.output["cleanupFailure"] = true }
            }
            if let error { output["reason"] = error }
            else if output["cleanupFailure"] != nil || output["traceFailure"] != nil {
                output["reason"] = "Trace or cleanup failure"
            } else { output["status"] = "PASS" }
            pending.append(output)
            // Preserve individual completed trials even if a process stops
            // before the full cell can be sent to the host.
            try save(output, as: "row-\(index)")
            let last = index + 1 == rows.count || rows[index + 1]["cell"] as? Int != cell
            if last {
                try save(pending, as: "cell-\(cell)")
                pending.removeAll(keepingCapacity: true)
            }
            try socket.send(["op": "end", "index": index, "cell": cell, "last": last,
                             "status": output["status"] as! String])
        }
    }

    private func capture(_ touch: UITouch, in window: UIWindow) {
        let point = touch.location(in: window)
        touches.append(["phase": touch.phase.rawValue, "x": point.x, "y": point.y,
                        "time": String(now()), "hardwareNs": String(UInt64(touch.timestamp * 1e9))])
    }

    // Task.sleep may coalesce a multi-second wait by a substantial fraction
    // of the whole delay. Ask Dispatch for this exact monotonic deadline
    // and keep the actual acquisition time, even under scheduler pressure.
    private func awaitSettlement(_ deadline: UInt64) async {
        guard now() < deadline else { return }
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            timer.setEventHandler { continuation.resume() }
            timer.schedule(deadline: DispatchTime(uptimeNanoseconds: deadline), leeway: .microseconds(100))
            timer.activate()
        }
        timer.cancel()
        // Dispatch can wake just before the requested instant.
        if now() < deadline { await awaitSettlement(deadline) }
    }

    private func measure(_ trial: JSONRow, _ index: Int, _ directory: URL, _ origin: String,
                         _ rate: Int, _ window: SampleWindow, _ socket: ProbeSocket, _ sha: String) async throws {
        let prepareStart = now()
        let stage = try callProbe(["op": "prepare", "index": index, "directory": directory.path])
        let epoch = now()
        output["prepare"] = ["start": String(prepareStart), "end": String(epoch)]
        prepared = true
        var frame = view.safeAreaLayoutGuide.layoutFrame
        guard frame.width >= 260, frame.height > 60 else { throw ProbeError.display }
        let scene = try Scene(trial: trial, stage: stage, directory: directory, origin: origin)
        self.scene = scene
        var profile: WKWebsiteDataStore?
        if scene.warm {
            let peer = try Scene(trial: trial, stage: stage, directory: directory, origin: origin)
            do { try await peer.prime(view, in: frame, surface: UInt64(index) * 2 + 1) }
            catch { try? await peer.dispose(); throw ProbeError.preparation }
            profile = peer.webProfile
            output["primed"] = ["navigation": peer.navigation, "lifecycle": peer.lifecycle,
                                "widths": peer.widths, "complete": peer.completed]
        }
        display.request(rate)
        #if targetEnvironment(simulator)
        try await Task.sleep(for: .milliseconds(140))
        #else
        // Leave room for an app-scoped Instruments idle sample after priming.
        // Entry, display periods and the measured interval all start later.
        try await Task.sleep(for: .milliseconds(550))
        #endif
        view.layoutIfNeeded()
        frame = view.safeAreaLayoutGuide.layoutFrame
        let screen = environment(window: window, viewport: frame)
        output["environment"] = screen
        let offset = view.convert(frame.origin, to: window)
        try socket.send(["op": "ready", "index": index, "x": offset.x, "y": offset.y,
                         "scale": screen["scale"]!, "width": 260 - scene.version * 20])
        let command = try await read(socket)
        guard command["op"] as? String == "enter", command["index"] as? Int == index,
              window.windowScene?.activationState == .foregroundActive else { throw ProbeError.lifecycle }

        touches = []
        window.onContact = { [weak self, weak window] touch in
            if let window { self?.capture(touch, in: window) }
        }
        let idle = memory(web: scene.web, sha: sha, trial: index, edge: "idle")
        display.reset()
        let entry = now()
        try scene.enter(view, in: frame, surface: UInt64(index) * 2 + 2, reuse: profile)
        try socket.send(["op": "entered", "index": index, "entry": String(entry)])
        let image = try await read(socket)
        output["contacts"] = touches
        guard image["op"] as? String == "observed", image["index"] as? Int == index,
              let before = image["before"] as? JSONRow, var after = image["after"] as? JSONRow,
              let start = before["latestNs"] as? String, let body = UInt64(start),
              let reply = after["latestNs"] as? String, let response = UInt64(reply),
              entry <= body, body <= response, response <= now() else {
            throw ProbeError.display
        }
        if let end = touches.last?["time"] as? String, let observed = UInt64(end),
           let from = after["earliestNs"] as? String, let earliest = UInt64(from) {
            after["earliestNs"] = String(max(observed, earliest))
        }
        output["display"] = ["method": "XCUIApplication.screenshot", "quantized": true,
                             "before": before, "after": after]
        let deadline = body + 5_000_000_000
        await awaitSettlement(deadline)
        let settled = now()
        let current = memory(web: scene.web, sha: sha, trial: index, edge: "settled")
        window.onContact = nil
        output["memory"] = ["metric": "phys_footprint", "idle": idle, "settled": current]
        var unavailable = [String]()
        if scene.web {
            unavailable.append("WebKit child-process footprints require an external device collector")
            unavailable.append("WebKit process recycling is not observable from a nonpersistent website data store")
        }
        if idle["self"] is NSNull || current["self"] is NSNull {
            unavailable.append("TASK_VM_INFO could not return the application footprint")
        }
        if screen["webview"] is NSNull || screen["webKitExecutable"] is NSNull {
            unavailable.append("WebKit executable identity is unavailable")
        }
        output["unavailable"] = unavailable
        output["jank"] = display.jank
        output["contacts"] = touches
        output["delivered"] = scene.web ? NSNull() as Any : scene.delivered
        if let stamp = scene.presented { output["hostPresentation"] = String(stamp) }
        let ended = touches.filter { $0["phase"] as? Int == UITouch.Phase.ended.rawValue }
        let began = touches.filter { $0["phase"] as? Int == UITouch.Phase.began.rawValue }
        let lost = touches.count != 2 || ended.count != 1 || began.count != 1 || (!scene.web && scene.delivered != 1)
        output["lostInput"] = lost ? 1 : 0
        guard !lost, let event = ended.first, let input = event["hardwareNs"] as? String, let t = UInt64(input),
              let arrival = event["time"] as? String, let dispatched = UInt64(arrival),
              body <= t, t <= dispatched, dispatched < response, dispatched - t < 2_000_000_000
        else { throw ProbeError.input }
        guard let calibration = display.calibration else { throw ProbeError.display }
        output["timebase"] = calibration
        // The HTML and signed package contain all data for this scene. No API
        // request supplies its first-screen content.
        output["clock"] = ["entry": String(entry), "body": start, "input": input, "inputDispatch": arrival, "response": reply,
                           "settled": String(settled), "apiWait": "0", "periods": display.intervals.map(String.init),
                           "expectedPeriods": display.expected.map(String.init)]
        guard display.intervals.count >= 5, settled <= deadline + 500_000_000,
              view.safeAreaLayoutGuide.layoutFrame == frame,
              window.windowScene?.activationState == .foregroundActive else { throw ProbeError.lifecycle }
        if scene.host == "domport" {
            try scene.verifyDelivery()
            let width = 260 - scene.version * 20
            guard scene.completed, scene.widths == [width, width - 50], scene.presented != nil else {
                throw ProbeError.lifecycle
            }
        }
        if scene.web && !scene.completed { throw ProbeError.lifecycle }
        #if !targetEnvironment(simulator)
        // Keep live web tasks attributable through the end of the fixed
        // sampling window. Never extend measured frame or input intervals.
        await awaitSettlement(deadline + 500_000_000)
        guard window.windowScene?.activationState == .foregroundActive,
              view.safeAreaLayoutGuide.layoutFrame == frame else { throw ProbeError.lifecycle }
        #endif
        output["memoryCaptureEnd"] = String(now())
    }
}
