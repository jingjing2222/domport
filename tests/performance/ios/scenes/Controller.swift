@MainActor final class StartupController: UIViewController {
    private let periods = Periods()
    private var started = false
    private var output = JSONRow()
    private var contacts = [JSONRow]()
    private var host: SceneHost?
    private var stages = [JSONRow]()
    private var peer: Peer?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started, let window = view.window as? SampleWindow else { return }
        started = true
        Task {
            do { try await self.run(window) }
            catch { try? saveRecord(["status": "FAIL", "reason": "Scene driver stopped"], name: "failure") }
        }
    }

    private func receive(_ socket: ProbeSocket) async throws -> JSONRow {
        let bytes = try await Task.detached { try socket.receive() }.value
        guard let reply = try JSONSerialization.jsonObject(with: bytes) as? JSONRow else { throw ProbeError.protocolError }
        return reply
    }

    private func command(_ socket: ProbeSocket, _ request: JSONRow) async throws -> JSONRow {
        guard let peer else { throw ProbeError.protocolError }
        var packet = request
        packet["index"] = peer.index
        try socket.send(packet)
        let reply = try await receive(socket)
        guard reply["index"] as? Int == peer.index, reply["ok"] as? Bool == true else { throw ProbeError.display }
        return reply
    }

    private func run(_ window: SampleWindow) async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let port = environment["DP_RUN_PORT"].flatMap(UInt16.init), port != 0,
              let token = environment["DP_RUN_KEY"], UUID(uuidString: token) != nil,
              let assets = Bundle.main.url(forResource: "Startup", withExtension: nil),
              let sha = Bundle.main.infoDictionary?["DomportBuild"] as? String else { throw ProbeError.protocolError }
        func load(_ file: String) throws -> JSONRow {
            let data = try Data(contentsOf: assets.appendingPathComponent(file))
            guard let value = try JSONSerialization.jsonObject(with: data) as? JSONRow else { throw ProbeError.preparation }
            return value
        }
        let plan = try load("plan.json"), views = try load("views.json")
        guard plan["platform"] as? String == "ios", plan["sha"] as? String == sha,
              let stage = plan["stage"] as? String, plan["protocol"] as? Int == 1,
              let expected = plan["viewport"] as? JSONRow, let physical = plan["physical"] as? Bool,
              let trials = plan["trials"] as? [JSONRow], !trials.isEmpty else { throw ProbeError.protocolError }
        #if targetEnvironment(simulator)
        guard !physical && stage == "integration" else { throw ProbeError.protocolError }
        #else
        guard physical else { throw ProbeError.protocolError }
        #endif
        let socket = try ProbeSocket.open(port: port).0
        try socket.send(["key": token, "sha": sha, "count": trials.count])
        let hello = try await receive(socket)
        guard hello["key"] as? String == environment["DP_ACK_KEY"] else { throw ProbeError.transport }
        let idle = UIApplication.shared.isIdleTimerDisabled
        UIApplication.shared.isIdleTimerDisabled = true
        defer { UIApplication.shared.isIdleTimerDisabled = idle }
        let calibrating = plan["calibration"] as? Bool == true
        let expressions = calibrating ? try load("calibration.json") : nil
        if !calibrating && physical && FileManager.default.fileExists(atPath: assets.appendingPathComponent("capture.enabled").path) {
            try saveRecord(["sha": sha, "pid": ProcessInfo.processInfo.processIdentifier], name: "capture")
            try await Task.sleep(for: .seconds(30))
        }
        let root = URL.applicationSupportDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        for trial in trials {
            guard let index = trial["index"] as? Int, index >= 0, let rate = trial["hz"] as? Int,
                  [60,120].contains(rate) else { throw ProbeError.protocolError }
            let directory = root.appendingPathComponent(String(index))
            var failure: String?
            let prepareStart = now()
            output = ["sha": sha, "trial": trial, "status": "FAIL", "server": NSNull(), "primed": NSNull()]
            stages = []
            contacts = []
            do {
                guard !FileManager.default.fileExists(atPath: directory.path) else { throw ProbeError.lifecycle }
                output["cleanProfile"] = true
                let peer = try Peer(trial, assets: assets, catalog: views, sha: sha, stage: stage)
                self.peer = peer
                output["payloadSHA256"] = peer.payload
                let scripts = expressions?[trial["key"] as? String ?? ""] as? [String: String]
                guard !calibrating || (scripts != nil && peer.host == "webview" && peer.page == nil &&
                                       trial["cache"] as? String == "cold-reset" && trial["warmup"] as? Bool == false)
                else { throw ProbeError.preparation }
                try await measure(peer, trial, prepareStart, directory, expected, rate, window, socket, sha, scripts)
            } catch {
                failure = (error as? ProbeError).map { String(describing: $0) } ?? "Scene preparation failed"
            }
            window.onContact = nil
            periods.stop()
            if let host {
                output["events"] = host.events
                do { try await host.dispose() } catch { failure = failure ?? "Disposal failed" }
            }
            host = nil
            if let peer {
                do {
                    let result = try await peer.finish()
                    output["server"] = result
                    if peer.trust != nil && (result as? JSONRow)?["complete"] as? Bool != true {
                        failure = failure ?? "Unfinished web dependency"
                    }
                    output["api"] = peer.api
                    if peer.apiFailed { failure = failure ?? "API delivery failed" }
                } catch { failure = failure ?? "Trace collection failed" }
            }
            peer = nil
            if FileManager.default.fileExists(atPath: directory.path) {
                do { try FileManager.default.removeItem(at: directory) }
                catch { failure = failure ?? "Trial cleanup failed" }
            }
            output["stages"] = stages
            output["contacts"] = contacts
            if let failure { output["reason"] = failure }
            else { output["status"] = "PASS" }
            try saveRecord(output, name: "row-\(index)")
            try socket.send(["op": "end", "index": index])
        }
    }

    private func interval(_ name: String, _ start: UInt64, _ end: UInt64) {
        stages.append(["name": name, "start": String(start), "end": String(end)])
    }

    private func waitUntil(_ deadline: UInt64) async {
        while now() < deadline {
            let timer = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
            await withCheckedContinuation { (next: CheckedContinuation<Void, Never>) in
                timer.setEventHandler { next.resume() }
                timer.schedule(deadline: DispatchTime(uptimeNanoseconds: deadline), leeway: .microseconds(100))
                timer.activate()
            }
            timer.cancel()
        }
    }

    private func measure(_ peer: Peer, _ trial: JSONRow, _ prepareStart: UInt64, _ directory: URL,
                         _ expected: JSONRow, _ rate: Int, _ window: SampleWindow,
                         _ socket: ProbeSocket, _ sha: String, _ scripts: [String: String]?) async throws {
        let (frame, observed) = try measureViewport(view)
        let origin = view.convert(frame.origin, to: window)
        let scale = window.windowScene!.screen.scale
        output["observed"] = observed
        guard let w = expected["width"] as? CGFloat, let h = expected["height"] as? CGFloat,
              frame.width == w, frame.height == h, expected["scale"] as? CGFloat == scale,
              let bodyDescriptor = peer.view["body"] as? JSONRow,
              let tapDescriptor = peer.view["tap"] as? JSONRow,
              let response = peer.view["after"] as? JSONRow,
              let replyDescriptor = response["marker"] as? JSONRow else { throw ProbeError.preparation }
        func absolute(_ x: CGFloat, _ y: CGFloat) -> [CGFloat] { [origin.x+x,origin.y+y] }
        func sample(_ scene: SceneHost, _ descriptor: JSONRow, _ start: UInt64,
                    phase: String) async throws -> (JSONRow, UInt64) {
            var deadline = now() + 18_000_000_000
            var generation: UInt64?
            while now() < deadline {
                let live = try await scene.marker(descriptor, ready: false, deadline: deadline)
                // Never restart the clock or grant a new screenshot window
                // when hydration supersedes a mounted frame.
                deadline = min(deadline, now() + 12_000_000_000)
                let reply = try await command(socket, ["op": "observe", "marker": live,
                                                       "origin": absolute(0,0), "scale": scale,
                                                       "start": String(start), "deadline": String(deadline)])
                guard let evidence = reply["marker"] as? JSONRow, let stamp = evidence["latestNs"] as? String,
                      let latest = UInt64(stamp), start < latest, latest <= now(), latest <= deadline
                else { throw ProbeError.display }
                if let newer = try scene.superseded(live, generation: generation) {
                    generation = newer.generation
                    var discarded = output["discardedFrames"] as? [JSONRow] ?? []
                    discarded.append(["phase": phase, "marker": evidence, "supersededBy": newer.revision])
                    output["discardedFrames"] = discarded
                    continue
                }
                return (reply, latest)
            }
            throw ProbeError.deadline
        }
        let sid = UInt64(peer.index)*2 + 1
        var profile: WKWebsiteDataStore?
        if trial["cache"] as? String == "warm-primed" {
            let primer = SceneHost(peer: peer, surface: sid, directory: directory, profile: nil)
            host = primer
            let start = now()
            try primer.enter(view, frame: frame)
            let (proof, body) = try await sample(primer, bodyDescriptor, start, phase: "prime")
            try primer.visible()
            _ = try await primer.marker(tapDescriptor, ready: true)
            try peer.signal("primeComplete")
            profile = primer.profile
            try await primer.dispose()
            host = nil
            output["primed"] = ["complete": true, "start": String(start), "body": String(body), "end": String(now()),
                                "events": primer.events, "display": proof]
        }
        let scene = SceneHost(peer: peer, surface: sid + 1, directory: directory, profile: profile)
        host = scene
        let prepEnd = now()
        output["prepare"] = ["start": String(prepareStart), "end": String(prepEnd)]
        periods.request(rate)
        #if targetEnvironment(simulator)
        try await Task.sleep(for: .milliseconds(140))
        #else
        try await Task.sleep(for: .milliseconds(550))
        #endif
        guard window.windowScene?.activationState == .foregroundActive else { throw ProbeError.lifecycle }
        var env = environment(window: window, viewport: frame)
        let web = peer.host == "webview"
        let idle = memory(web: web, sha: sha, trial: peer.index, edge: "idle")
        periods.reset()
        let entry = now()
        try scene.enter(view, frame: frame)
        interval("entry", entry, now())
        // Collect mobile reference geometry only on a dedicated cold
        // WebView run. Measured applications do not receive this file.
        var references = [String: JSONRow]()
        var expressionDigests = [String: String]()
        func capture(_ phase: String) async throws {
            guard let scripts else { return }
            guard let expression = scripts[phase] else { throw ProbeError.protocolError }
            expressionDigests[phase] = fingerprint(Data(expression.utf8))
            output["calibrationScripts"] = expressionDigests
            references[phase] = try await scene.reference(expression, early: phase == "first")
            output["calibration"] = references
        }
        func target(_ phase: String, _ key: String, _ measured: JSONRow) throws -> JSONRow {
            guard scripts != nil else { return measured }
            guard let frame = references[phase], let descriptor = frame[key] as? JSONRow,
                  descriptor["selector"] is String else { throw ProbeError.protocolError }
            return descriptor
        }
        let bodyPhase = peer.streaming ? "first" : "before"
        try await capture(bodyPhase)
        let bodyTarget = try target(bodyPhase, "marker", bodyDescriptor)
        let (first, body) = try await sample(scene, bodyTarget, entry, phase: "body")
        try scene.visible()
        output["display"] = ["before": first]
        if peer.streaming { try await capture("before") }
        let tapTarget = try target("before", "tap", tapDescriptor)
        let tap = try await scene.marker(tapTarget, ready: true)
        let hit = try frameOf(tap["rect"])
        try await scene.fonts()
        guard CGRect(origin: .zero, size: frame.size).contains(hit) else { throw ProbeError.input }
        try scene.confirm(tap)
        output["tap"] = ["x": hit.midX, "y": hit.midY]
        window.onContact = { [weak self] touch in
            guard let self else { return }
            let location = touch.location(in: view)
            contacts.append(["phase": touch.phase.rawValue, "hardwareNs": String(UInt64(touch.timestamp*1e9)),
                             "dispatchNs": String(now()), "x": location.x-frame.minX, "y": location.y-frame.minY])
        }
        let pictures = try await scene.imageFrames()
        let commandProof = try await command(socket, ["op": "tap", "point": absolute(hit.midX,hit.midY),
                                                     "images": pictures, "origin": absolute(0,0), "scale": scale,
                                                     "marker": tap])
        if tap["scope"] != nil {
            guard let actual = commandProof["tapMarker"] as? JSONRow else { throw ProbeError.input }
            output["tapMarker"] = actual
        }
        if !pictures.isEmpty {
            guard let images = commandProof["images"] as? [JSONRow], images.count == pictures.count
            else { throw ProbeError.display }
            output["images"] = images
        }
        output["gesture"] = commandProof
        window.onContact = nil
        let lost = contacts.count != 2 || contacts.first?["phase"] as? Int != 0 || contacts.last?["phase"] as? Int != 3
        output["lostInput"] = lost ? 1 : 0
        guard !lost, let ended = contacts.last, let stamp = ended["hardwareNs"] as? String,
              let input = UInt64(stamp), let arrival = ended["dispatchNs"] as? String,
              let dispatch = UInt64(arrival), input > body, input <= dispatch else { throw ProbeError.input }
        interval("input", input, dispatch)
        try await capture("after")
        let replyTarget = try target("after", "marker", replyDescriptor)
        let (after, visible) = try await sample(scene, replyTarget, input, phase: "response")
        try scene.checkActivation()
        guard let beforeMarker = first["marker"] as? JSONRow, let afterMarker = after["marker"] as? JSONRow,
              let change = after["change"] as? JSONRow, let start = afterMarker["sampleStartNs"] as? String,
              let exposure = UInt64(start), visible > exposure else { throw ProbeError.display }
        interval("response-visible", exposure, visible)
        output["display"] = ["method": "XCUIApplication.screenshot", "quantized": true, "before": beforeMarker,
                             "after": afterMarker, "change": change]
        if let scroll = peer.view["scroll"] as? JSONRow {
            let r = try frameOf(scroll["rect"])
            try scene.prepareScroll(r)
            window.onContact = { [weak scene] touch in scene?.recordSwipe(touch) }
            output["swipe"] = try await command(socket, ["op": "swipe", "from": absolute(r.midX,r.minY+r.height*0.75),
                                                       "to": absolute(r.midX,r.minY+r.height*0.25)])
            window.onContact = nil
            output["scroll"] = try await scene.motion()
        }
        try await scene.fonts()
        let target = body + 5_000_000_000
        await waitUntil(target)
        let settled = now()
        let current = memory(web: web, sha: sha, trial: peer.index, edge: "settled")
        let settledEnd = now()
        output["memory"] = ["metric": "phys_footprint", "idle": idle, "settled": current]
        output["clock"] = ["entry": String(entry), "body": String(body), "input": stamp,
                           "inputDispatch": arrival, "response": String(visible), "settled": String(settled),
                           "settledEnd": String(settledEnd), "apiWait": "0",
                           "periods": periods.intervals.map(String.init), "expectedPeriods": periods.expected.map(String.init)]
        output["jank"] = periods.jank
        output["timebase"] = periods.calibration
        output["counters"] = ["presentedFrames": periods.intervals.count+1, "mounts": scene.mounts]
        peer.fonts.publish(into: &env)
        output["environment"] = env
        var missing = scene.missing.union(peer.fonts.unavailable)
        if web {
            missing.insert("WebKit child-process footprints require an external device collector")
            missing.insert("WebKit process recycling is not observable from a nonpersistent website data store")
        }
        if idle["self"] is NSNull || current["self"] is NSNull { missing.insert("Physical footprint unavailable") }
        if settledEnd > target + 500_000_000 { missing.insert("Late settled measurement") }
        output["unavailable"] = missing.sorted()
        #if !targetEnvironment(simulator)
        await waitUntil(target + 500_000_000)
        #endif
        guard window.windowScene?.activationState == .foregroundActive,
              try measureViewport(view).0 == frame, periods.intervals.count >= 5 else { throw ProbeError.lifecycle }
        output["memoryCaptureEnd"] = String(now())
    }
}
