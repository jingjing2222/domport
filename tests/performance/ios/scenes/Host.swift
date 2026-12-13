@MainActor final class SceneHost: NSObject, WKNavigationDelegate {
    let peer: Peer
    let directory: URL
    let surface: UInt64
    private(set) var profile: WKWebsiteDataStore?
    private var board: NativeBoard?
    private var web: WKWebView?
    private var dom: DomportView?
    private var runtime: DomportDocumentRuntime?
    private var closed = false, failed = false, complete = false
    private var pointer: ScrollObservation?
    private var uiTime: UInt64?
    private var measure: CADisplayLink?
    private weak var scrollArea: UIScrollView?
    private var scrolling = [(UInt64, CGFloat, UInt64)]()
    private(set) var mounts = 0, commits = 0
    private(set) var events = [JSONRow]()
    private(set) var missing = Set<String>()
    private var container: UIView? { board ?? (web as UIView?) ?? dom }

    init(peer: Peer, surface: UInt64, directory: URL, profile: WKWebsiteDataStore?) {
        self.peer = peer
        self.directory = directory
        self.surface = surface
        self.profile = profile
    }

    func enter(_ parent: UIView, frame: CGRect) throws {
        switch peer.host {
        case "native":
            let board = try NativeBoard(peer, frame: frame)
            parent.addSubview(board)
            self.board = board
            complete = !peer.streaming
            mounts = 1
        case "domport":
            let runtime = DomportDocumentRuntime()
            let dom = DomportView(surfaceId: surface, runtime: runtime)
            self.runtime = runtime
            self.dom = dom
            dom.onError = { [weak self] _ in self?.failed = true }
            dom.onScrollObservation = { [weak self] event in
                if event.phase == "pointerDown" { self?.pointer = event }
            }
            dom.onFirstContentPresented = { [weak self] event in
                self?.events.append(["kind": "presented", "time": String(event.monotonicNs),
                                     "generation": event.generation, "revision": event.revision])
            }
            runtime.onNavigation = { [weak self] info in
                guard let self else { return }
                if info.kind == .complete { complete = true }
                if info.kind == .start { complete = false }
                if info.kind == .commit { commits += 1 }
                if info.kind == .cancelled || info.kind == .failed { failed = true }
                events.append(["kind": String(describing: info.kind), "generation": info.generation,
                               "httpStatus": info.httpStatus, "time": String(now())])
            }
            runtime.onEvent = { [weak self] event in
                guard let self else { return }
                switch event {
                case .mounted(let generation, let revision, let size):
                    mounts += 1
                    if peer.page != nil { complete = true }
                    events.append(["kind": "mount", "generation": generation, "revision": revision,
                                   "bytes": size, "time": String(now())])
                case .widthRead(let generation, let node, let sequence, let width):
                    events.append(["kind": "width", "generation": generation, "node": node,
                                   "sequence": sequence, "width": width, "time": String(now())])
                case .failed, .staleTap: failed = true
                case .closed(let status): closed = true; if status != 0 { failed = true }
                default: break
                }
            }
            dom.frame = frame
            parent.addSubview(dom)
            if let html = peer.page {
                try dom.load(LocalDocument(baseURL: peer.document, content: html))
            } else {
                guard let trust = peer.trust else { throw ProbeError.protocolError }
                try runtime.configureRemote(directory: directory.path, account: "bench", testRootPEM: trust.issued)
                try dom.loadURL(peer.document)
            }
        case "webview":
            let config = WKWebViewConfiguration()
            config.websiteDataStore = profile ?? .nonPersistent()
            config.defaultWebpagePreferences.preferredContentMode = .mobile
            profile = config.websiteDataStore
            let web = WKWebView(frame: frame, configuration: config)
            self.web = web
            web.navigationDelegate = self
            web.scrollView.contentInsetAdjustmentBehavior = .never
            web.isOpaque = true
            web.backgroundColor = .white
            parent.addSubview(web)
            if let data = peer.page {
                web.load(data, mimeType: "text/html", characterEncodingName: "utf-8", baseURL: peer.document)
            } else {
                web.load(URLRequest(url: peer.document))
            }
        default: throw ProbeError.protocolError
        }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        commits += 1
        complete = false
        events.append(["kind": "commit", "time": String(now())])
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        complete = true
        events.append(["kind": "complete", "time": String(now())])
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed = true }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed = true
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failed = true }
    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping @MainActor @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let credential = peer.trust?.credential(challenge)
        completionHandler(credential == nil ? .cancelAuthenticationChallenge : .useCredential, credential)
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let local = peer.page != nil && (url == peer.document || url?.scheme == "data")
        let allowed = local || peer.trust?.allows(url) == true || url?.absoluteString == "about:blank"
        decisionHandler(allowed ? .allow : .cancel)
    }

    private func inspect(_ script: String, objectResult: Bool = false) async throws -> JSONRow? {
        guard let web else { throw ProbeError.protocolError }
        let result: Data? = try await withCheckedThrowingContinuation { continuation in
            web.evaluateJavaScript(script) { object, error in
                if error != nil { continuation.resume(throwing: ProbeError.lifecycle) }
                else if objectResult, let object, !(object is NSNull) {
                    guard JSONSerialization.isValidJSONObject(object),
                          let encoded = try? JSONSerialization.data(withJSONObject: object) else {
                        continuation.resume(throwing: ProbeError.protocolError)
                        return
                    }
                    continuation.resume(returning: encoded)
                }
                else if let data = (object as? String)?.data(using: .utf8) { continuation.resume(returning: data) }
                else { continuation.resume(returning: nil) }
            }
        }
        guard let result else { return nil }
        return try JSONSerialization.jsonObject(with: result) as? JSONRow
    }

    private func webMarker(_ target: JSONRow, requireEnabled: Bool) async throws -> JSONRow? {
        guard let selector = target["selector"] as? String else { throw ProbeError.protocolError }
        let literal = String(decoding: try JSONEncoder().encode(selector), as: UTF8.self)
        let observation = #"""
        (() => {
          const el = document.querySelector(\#(literal))
          if (!el || !el.isConnected) return null
          const style = getComputedStyle(el), box = el.getBoundingClientRect()
          const color = s => {
            const v = s.match(/[\d.]+/g)?.map(Number)
            if (!v || v.length < 3) return null
            return '#' + [...v.slice(0,3), Math.round((v[3] ?? 1)*255)].map(c=>c.toString(16).padStart(2,'0')).join('')
          }
          if (style.visibility !== 'visible' || style.display === 'none' || !box.width || !box.height) return null
          return JSON.stringify({rect:[box.left,box.top,box.width,box.height],
            text:el.innerText.trim().replace(/\s+/g,' '),color:color(style.color),
            background:color(style.backgroundColor),viewport:[innerWidth,innerHeight],
            deviceScale:devicePixelRatio,documentScale:visualViewport.scale,
            visualViewport:[visualViewport.width,visualViewport.height],
            enabled:!el.disabled,fonts:document.fonts.status})
        })()
        """#
        guard let observed = try await inspect(observation), let web,
              let viewport = observed["viewport"] as? [Int], let screen = web.window?.windowScene?.screen,
              let visual = observed["visualViewport"] as? [NSNumber] else { return nil }
        // Wait for the authored viewport. Changing pageZoom may make the
        // layout dimensions look correct while changing CSS pixel density.
        guard viewport == [Int(web.bounds.width), Int(web.bounds.height)],
              visual.map({ Int($0.doubleValue.rounded()) }) == viewport,
              observed["deviceScale"] as? CGFloat == screen.scale,
              observed["documentScale"] as? CGFloat == 1, web.pageZoom == 1 else { return nil }
        if requireEnabled && (observed["enabled"] as? Bool != true || observed["fonts"] as? String != "loaded") {
            return nil
        }
        return observed
    }

    /// Device reference capture runs in a different application from the
    /// measured WebView. Wait for exactly the requested, settled DOM phase.
    func reference(_ expression: String, early: Bool) async throws -> JSONRow {
        guard let web, !expression.isEmpty else { throw ProbeError.preparation }
        let end = now() + 20_000_000_000
        while now() < end {
            guard !failed else { throw ProbeError.lifecycle }
            if commits > 0 && (early || complete), let result = try await inspect(expression, objectResult: true) {
                guard let viewport = result["viewport"] as? JSONRow,
                      let width = viewport["width"] as? Int, let height = viewport["height"] as? Int,
                      let scale = viewport["scale"] as? CGFloat, let screen = web.window?.windowScene?.screen,
                      result["marker"] is JSONRow,
                      result["items"] is [JSONRow] else { throw ProbeError.protocolError }
                if width == Int(web.bounds.width), height == Int(web.bounds.height), scale == screen.scale,
                   result["documentScale"] as? CGFloat == 1, web.pageZoom == 1 {
                    return result
                }
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw ProbeError.deadline
    }

    func marker(_ descriptor: JSONRow, ready: Bool, deadline: UInt64? = nil) async throws -> JSONRow {
        let end = deadline ?? (now() + 18_000_000_000)
        let expected = cleaned(descriptor["text"] as? String ?? "")
        let probe = MountedMarker()
        var last: JSONRow?
        while now() < end {
            guard let control = container, !failed, board?.failure != true else { throw ProbeError.lifecycle }
            if !ready || complete {
                let measured: JSONRow?
                if web != nil {
                    measured = try await webMarker(descriptor, requireEnabled: ready)
                } else if peer.page != nil {
                    measured = try markerIn(control, matching: descriptor)
                } else if let dom, let runtime {
                    measured = try await probe.read(dom, runtime, descriptor)
                } else if let board {
                    measured = try boardMarker(board, descriptor, tap: ready)
                } else { throw ProbeError.lifecycle }
                last = measured
                if let measured, let text = measured["text"] as? String, cleaned(text) == expected,
                   !expected.isEmpty || measured["background"] as? String == descriptor["background"] as? String {
                    let observed = try frameOf(measured["rect"])
                    let planned = try frameOf(descriptor["rect"])
                    if zip(rectValues(observed), rectValues(planned)).allSatisfy({ abs($0 - $1) <= 1 }) { return measured }
                }
            }
            try await Task.sleep(for: .milliseconds(6))
        }
        var failure = probe.details
        failure["kind"] = "markerMismatch"
        failure["reason"] = probe.fault
        failure["target"] = descriptor["rect"]
        failure["tap"] = ready
        if let last {
            if let dom { failure["geometry"] = probe.geometry(dom, reading: last) }
            failure["last"] = last["rect"]
            failure["lastSHA256"] = fingerprint(Data((last["text"] as? String ?? "").utf8))
        }
        events.append(failure)
        throw ProbeError.deadline
    }

    // A second revision in the same document can mount between marker
    // lookup and the OS screenshot. Crossing documents is never allowed.
    func superseded(_ reading: JSONRow, generation: UInt64?) throws -> (generation: UInt64, revision: UInt64)? {
        guard let dom, peer.page == nil else { return nil }
        guard let scope = reading["scope"] as? JSONRow, let element = scope["element"] as? JSONRow,
              let revision = element["revision"] as? UInt64,
              dom.generation == element["generation"] as? UInt64,
              generation == nil || generation == dom.generation,
              dom.revision >= revision else { throw ProbeError.display }
        return dom.revision == revision ? nil : (dom.generation, dom.revision)
    }

    func confirm(_ reading: JSONRow) throws {
        guard try superseded(reading, generation: nil) == nil else { throw ProbeError.display }
    }

    func visible() throws {
        try peer.signal("bodyVisible")
        if peer.streaming, let board {
            try board.show("before")
            mounts += 1
            complete = true
        }
    }

    func checkActivation() throws {
        if let board {
            guard board.activations == 1, !board.failure else { throw ProbeError.input }
            mounts += 1
        }
        guard !failed else { throw ProbeError.lifecycle }
    }

    func fonts() async throws {
        if web != nil {
            let observation = try await inspect(#"""
            (() => {
              const canvas=document.createElement('canvas')
              const ctx=canvas.getContext('2d',{willReadFrequently:true})
              const rows=[]
              let bytes=0, incomplete=false
              const scan=doc=>{
                const walker = doc.createTreeWalker(doc.body,NodeFilter.SHOW_TEXT)
                let node
                while ((node=walker.nextNode())) {
                  const text=node.data.trim().replace(/\s+/g,' ')
                  const el=node.parentElement
                  if (!text || !el) continue
                  const rect=el.getBoundingClientRect(), cs=doc.defaultView.getComputedStyle(el)
                  if (!rect.width || !rect.height || rect.bottom<=0 || rect.top>=innerHeight ||
                      cs.display==='none' || cs.visibility!=='visible' || Number(cs.opacity)===0) continue
                  const font=cs.fontStyle+' '+cs.fontWeight+' '+cs.fontSize+' '+cs.fontFamily
                  ctx.font=font
                  const fontSize=parseFloat(cs.fontSize)
                  const width=ctx.measureText(text).width
                  const w=Math.ceil(width+fontSize*2+4),h=Math.ceil(4*fontSize+4),y=Math.ceil(fontSize*2)
                  if (w>4096 || h>512 || bytes+w*h>8*1024*1024) {incomplete=true;continue}
                  canvas.width=w;canvas.height=h;ctx.font=font;ctx.fillStyle='black';ctx.fillText(text,2,y)
                  const pixels=ctx.getImageData(0,0,w,h).data
                  const alpha=new Uint8Array(w*h)
                  for(let i=0;i<alpha.length;i++) alpha[i]=pixels[i*4+3]
                  const chunks=[]
                  for(let i=0;i<alpha.length;i+=4096) chunks.push(String.fromCharCode(...alpha.subarray(i,i+4096)))
                  bytes+=alpha.length
                  rows.push({text,font,fontSize,fontFamily:cs.fontFamily,fontWeight:Number(cs.fontWeight),
                    italic:cs.fontStyle==='italic',loaded:doc.fonts.check(font,text),width,w,h,y,mask:btoa(chunks.join(''))})
                }
                for(const frame of doc.querySelectorAll('iframe')){
                  const child=frame.contentDocument
                  if(child?.body)scan(child);else incomplete=true
                }
              }
              scan(document)
              return JSON.stringify({rows,incomplete})
            })()
            """#)
            guard let observation, let runs = observation["rows"] as? [JSONRow] else { throw ProbeError.display }
            for run in runs { try peer.fonts.browserRun(run) }
            if observation["incomplete"] as? Bool != false {
                missing.insert("WebKit font capture incomplete")
            }
        } else if let host = container {
            for label in visibleSubviews(host).compactMap({ $0 as? UILabel }) {
                if let text = label.attributedText, text.length > 0 {
                    let attributed = NSMutableAttributedString(attributedString: text)
                    text.enumerateAttribute(.font, in: NSRange(location: 0, length: text.length)) { font, range, _ in
                        if font == nil { attributed.addAttribute(.font, value: label.font as Any, range: range) }
                    }
                    peer.fonts.observe(attributed)
                } else if let text = label.text, !text.isEmpty {
                    peer.fonts.observe(NSAttributedString(string: text, attributes: [.font: label.font as Any]))
                }
            }
        }
    }

    func imageFrames() async throws -> [[CGFloat]] {
        guard peer.scene == "flex-grid-images" else { return [] }
        var frames = [[CGFloat]]()
        if web != nil {
            let snapshot = try await inspect(#"""
            JSON.stringify({images:[...document.images].filter(i=>i.complete && i.naturalWidth && i.naturalHeight)
              .map(i=>{const r=i.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})})
            """#)
            guard let images = snapshot?["images"] as? [[NSNumber]] else { throw ProbeError.display }
            frames = images.map { $0.map { CGFloat(truncating: $0) } }
        } else if let host = container {
            frames = visibleSubviews(host).compactMap { child in
                guard let picture = child as? UIImageView, picture.image != nil else { return nil }
                return rectValues(picture.convert(picture.bounds, to: host))
            }
        }
        guard frames.count == 9 else { throw ProbeError.display }
        return frames
    }

    func prepareScroll(_ target: CGRect) throws {
        guard let root = container else { throw ProbeError.protocolError }
        let candidates = visibleSubviews(root).compactMap { $0 as? UIScrollView }
        guard let scrolling = candidates.first(where: { area in
            let rect = area.convert(area.bounds, to: root)
            return zip(rectValues(rect),rectValues(target)).allSatisfy { abs($0 - $1) < 2 } &&
                abs(area.contentSize.height - 2600) < 2
        }) else { throw ProbeError.display }
        scrollArea = scrolling
        pointer = nil
        uiTime = nil
        let source = CADisplayLink(target: self, selector: #selector(sample(_:)))
        source.add(to: .main, forMode: .common)
        measure = source
    }

    func recordSwipe(_ touch: UITouch) {
        if touch.phase == .began && uiTime == nil { uiTime = UInt64(touch.timestamp * 1e9) }
    }

    @objc private func sample(_ link: CADisplayLink) {
        // Only count presented positions. The model-layer offset can already
        // describe a future scroll frame while the display still shows the old one.
        guard let layer = scrollArea?.layer.presentation(), link.timestamp > 0 else { return }
        let presented = UInt64(link.timestamp * 1e9)
        let callback = now()
        guard presented <= callback, presented > (scrolling.last?.0 ?? 0) else { return }
        scrolling.append((presented, layer.bounds.origin.y, callback))
    }

    func motion() async throws -> JSONRow {
        defer { measure?.invalidate(); measure = nil }
        guard let uiTime else { throw ProbeError.input }
        let start: UInt64, end: UInt64
        var proof = JSONRow()
        if dom != nil {
            let deadline = now() + 2_000_000_000
            while pointer == nil && now() < deadline { try await Task.sleep(for: .milliseconds(8)) }
            guard let pointer else { throw ProbeError.input }
            start = pointer.monotonicNs
            end = start + pointer.durationNs
            proof = ["source": "dp_pointer", "durationNs": String(pointer.durationNs),
                     "viewId": pointer.viewId, "sequence": pointer.sequence]
        } else if web != nil {
            let lower = now()
            let record = try await inspect("JSON.stringify({sample:performance.now(),turn:window.domportBenchScroll})")
            let upper = now()
            guard let record, let sample = record["sample"] as? Double,
                  let turn = record["turn"] as? JSONRow, let first = turn["start"] as? Double,
                  let last = turn["end"] as? Double, let duration = turn["blockedMs"] as? Double,
                  sample >= last, last > first, duration >= 200, sample - first < 5000 else {
                throw ProbeError.input
            }
            // The browser and UIKit have different epochs. Bound the mapping
            // with the request/reply times and keep its uncertainty explicit.
            let midpoint = lower + (upper-lower)/2
            start = midpoint - UInt64((sample-first)*1e6)
            end = midpoint - UInt64((sample-last)*1e6)
            proof = ["source": "performance.now", "mappingStart": String(lower), "mappingEnd": String(upper),
                     "sampleMs": sample, "turn": turn]
        } else {
            start = uiTime
            end = start + 200_000_000
            proof = ["source": "native-contact", "blocked": false]
        }
        while now() < end { try await Task.sleep(for: .milliseconds(4)) }
        let frames = scrolling.filter { $0.0 >= start && $0.0 <= end }
        guard let first = frames.first, let last = frames.last, last.1 > first.1 else { throw ProbeError.display }
        let samples: [JSONRow] = frames.map { ["time": String($0.0), "offset": $0.1, "callback": String($0.2)] }
        return ["start": String(start), "end": String(end), "frames": frames.count,
                "offsetBefore": first.1, "offsetAfter": last.1, "samples": samples,
                "touchNs": String(uiTime), "receipt": proof]
    }

    func dispose() async throws {
        measure?.invalidate()
        measure = nil
        web?.navigationDelegate = nil
        web?.stopLoading()
        dom?.dispose()
        container?.removeFromSuperview()
        board = nil
        dom = nil
        web = nil
        if runtime != nil {
            let deadline = now() + 8_000_000_000
            while !closed {
                guard now() < deadline else { throw ProbeError.deadline }
                try await Task.sleep(for: .milliseconds(5))
            }
            runtime = nil
        }
        guard !failed else { throw ProbeError.lifecycle }
    }
}
