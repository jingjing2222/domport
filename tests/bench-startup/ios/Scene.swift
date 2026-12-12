import Domport
import Security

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

// A new instance owns each entry, even when reusing the same primed URL
// profile. Helpers and certificates never enter the loaded page's globals.
@MainActor final class Scene: NSObject, WKNavigationDelegate {
    let host: String
    let scenario: String
    let version: Int
    let directory: URL
    let requestURL: URL
    let file: URL
    let ca: Data
    let registration: JSONRow?
    private var control: UIView?
    private var runtime: DomportDocumentRuntime?
    private var closed = false
    private(set) var completed = false
    private(set) var presented: UInt64?
    private(set) var presentedGenerations = [UInt64]()
    private(set) var error: String?
    private(set) var webProfile: WKWebsiteDataStore?
    private(set) var widths = [Int]()
    private(set) var delivered = 0
    private(set) var lifecycle = [JSONRow]()
    private(set) var navigation = [JSONRow]()
    private(set) var observations = [JSONRow]()
    var web: Bool { host == "webview" }
    var warm: Bool { scenario == "url-warm" && host != "native" }

    init(trial: JSONRow, stage: JSONRow, directory: URL, origin: String) throws {
        guard let host = trial["host"] as? String,
              let scenario = trial["scenario"] as? String, let version = trial["version"] as? Int,
              stage["version"] as? Int == version, (1...3).contains(version),
              let url = stage["url"] as? String, let address = URL(string: url),
              address.scheme == "https", address.host == "127.0.0.1", address.port != nil,
              url == origin + "/app/card\(version).html",
              let path = stage["html"] as? String, path.hasPrefix("/"),
              let root = stage["ca"] as? String else { throw ProbeError.preparation }
        self.host = host
        self.scenario = scenario
        self.version = version
        self.directory = directory
        self.requestURL = address
        self.file = URL(fileURLWithPath: path)
        self.ca = Data(root.utf8)
        self.registration = stage["registration"] as? JSONRow
    }

    func enter(_ parent: UIView, in rect: CGRect, surface: UInt64, reuse: WKWebsiteDataStore?) throws {
        switch host {
        case "native":
            let button = UIControl(frame: CGRect(x: rect.minX, y: rect.minY, width: CGFloat(260 - 20 * version), height: 48))
            button.backgroundColor = UIColor(red: 0, green: 102/255, blue: 1, alpha: 1)
            button.addTarget(self, action: #selector(press), for: .touchUpInside)
            parent.addSubview(button)
            control = button
        case "webview":
            let config = WKWebViewConfiguration()
            config.websiteDataStore = reuse ?? .nonPersistent()
            webProfile = config.websiteDataStore
            let browser = WKWebView(frame: rect, configuration: config)
            browser.navigationDelegate = self
            browser.scrollView.contentInsetAdjustmentBehavior = .never
            browser.isOpaque = true
            browser.backgroundColor = .white
            parent.addSubview(browser)
            control = browser
            if scenario.hasPrefix("url-") || scenario == "first-acquisition" {
                browser.load(URLRequest(url: requestURL))
            } else {
                browser.loadFileURL(file, allowingReadAccessTo: file)
            }
        case "domport":
            let runtime = DomportDocumentRuntime()
            let view = DomportView(surfaceId: surface, runtime: runtime)
            self.runtime = runtime
            control = view
            view.onError = { [weak self] _ in self?.error = "SDK host error" }
            view.onFirstContentPresented = { [weak self] event in
                self?.presented = event.monotonicNs
                self?.presentedGenerations.append(event.generation)
            }
            runtime.onNavigation = { [weak self] event in
                self?.lifecycle.append(["kind": String(describing: event.kind),
                                        "generation": event.generation, "request": event.request,
                                        "time": String(now()), "status": event.httpStatus])
                if event.kind == .complete { self?.completed = true }
                if event.kind == .cancelled || (event.kind == .failed && self?.scenario != "recovery") {
                    self?.error = "Navigation did not complete"
                }
            }
            runtime.onEvent = { [weak self] event in
                switch event {
                case .widthRead(let generation, let node, let sequence, let width):
                    self?.widths.append(Int(width))
                    self?.observations.append(["kind": "read", "generation": generation, "node": node,
                                               "sequence": sequence, "width": width, "time": String(now())])
                case .mounted(let generation, let revision, let bytes):
                    self?.observations.append(["kind": "mount", "generation": generation, "revision": revision,
                                               "bytes": bytes, "time": String(now())])
                case .deliveredTap: self?.delivered += 1
                case .staleTap: self?.error = "Stale input"
                case .closed(let status):
                    if status != 0 { self?.error = "SDK close failed" }
                    self?.closed = true
                default: break
                }
            }
            view.frame = rect
            parent.addSubview(view)
            if scenario.hasPrefix("url-") {
                guard registration == nil else { throw ProbeError.preparation }
                try runtime.configureRemote(directory: directory.appendingPathComponent("web").path,
                                            account: "bench", testRootPEM: ca)
                try view.loadURL(requestURL)
            } else {
                guard let registration else { throw ProbeError.preparation }
                try runtime.registerApp(configJSON: JSONSerialization.data(withJSONObject: registration))
                try view.open("catalog")
            }
        default: throw ProbeError.protocolError
        }
    }

    func verifyDelivery() throws {
        let kinds = lifecycle.compactMap { $0["kind"] as? String }
        var order = ["start", "commit", "complete"]
        if scenario == "first-acquisition" { order.insert("downloading", at: 0) }
        if scenario == "recovery" {
            guard version == 2 else { throw ProbeError.lifecycle }
            order = ["start", "commit", "failed", "start", "commit", "complete"]
        }
        guard kinds == order, let current = lifecycle.last?["generation"] as? UInt64,
              presentedGenerations == [current], current > 0 else { throw ProbeError.lifecycle }
        if scenario == "recovery" {
            guard let previous = lifecycle[1]["generation"] as? UInt64,
                  let failed = lifecycle[2]["generation"] as? UInt64,
                  previous == failed, current > previous,
                  !observations.contains(where: { $0["generation"] as? UInt64 == previous && $0["kind"] as? String == "mount" })
            else { throw ProbeError.lifecycle }
        }
    }

    @objc private func press(_ sender: UIControl) {
        delivered += 1
        sender.backgroundColor = UIColor(red: 1, green: 170/255, blue: 0, alpha: 1)
        sender.frame.size.width -= 50
    }

    func prime(_ parent: UIView, in frame: CGRect, surface: UInt64) async throws {
        try enter(parent, in: frame, surface: surface, reuse: nil)
        let deadline = now() + 20_000_000_000
        while !completed || (!web && presented == nil) {
            guard now() < deadline, error == nil else { throw ProbeError.preparation }
            try await Task.sleep(for: .milliseconds(16))
        }
        try await dispose()
    }

    func dispose() async throws {
        if let browser = control as? WKWebView {
            browser.navigationDelegate = nil
            browser.stopLoading()
        }
        (control as? DomportView)?.dispose()
        control?.removeFromSuperview()
        control = nil
        if runtime != nil {
            let deadline = now() + 10_000_000_000
            while !closed {
                guard now() < deadline else { throw ProbeError.deadline }
                try await Task.sleep(for: .milliseconds(8))
            }
            runtime = nil
        }
    }

    func webView(_ view: WKWebView, didCommit navigation: WKNavigation!) {
        self.navigation.append(["kind": "commit", "time": String(now())])
    }
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        self.navigation.append(["kind": "complete", "time": String(now())])
        completed = true
    }
    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.error = "WebView navigation failed"
    }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        self.error = "WebView request failed"
    }
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) { error = "WebView process terminated" }

    func webView(_ view: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping @MainActor @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == requestURL.host, space.port == requestURL.port,
              challenge.previousFailureCount == 0, let trust = space.serverTrust,
              let pem = String(data: ca, encoding: .utf8) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        let base64 = pem.components(separatedBy: .newlines).filter { !$0.hasPrefix("-----") }.joined()
        guard let der = Data(base64Encoded: base64),
              let root = SecCertificateCreateWithData(nil, der as CFData),
              SecTrustSetAnchorCertificates(trust, [root] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}
