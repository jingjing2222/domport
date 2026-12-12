import Domport
import WebKit

@_silgen_name("dp_web_scene")
private func dpWebScene(_ request: UnsafePointer<CChar>, _ output: UnsafeMutablePointer<CChar>, _ size: Int) -> Int32

private func webOperation(_ input: JSONRow) throws -> JSONRow {
    let request = try JSONSerialization.data(withJSONObject: input)
    var buffer = [CChar](repeating: 0, count: 262144)
    let size = buffer.count
    let result = String(decoding: request, as: UTF8.self).withCString { dpWebScene($0, &buffer, size) }
    guard result == 0, let n = buffer.firstIndex(of: 0),
          let object = try buffer.withUnsafeBytes({ try JSONSerialization.jsonObject(with: Data($0.prefix(n))) }) as? JSONRow
    else { throw ProbeError.transport }
    return object
}

struct Trust: Sendable {
    let issued: Data
    let origin: URL

    func allows(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "https" && url.host == "127.0.0.1" && url.port == origin.port &&
            url.password == nil && url.user == nil
    }

    func credential(_ challenge: URLAuthenticationChallenge) -> URLCredential? {
        let p = challenge.protectionSpace
        guard p.authenticationMethod == NSURLAuthenticationMethodServerTrust, p.host == "127.0.0.1",
              p.port == origin.port, challenge.previousFailureCount == 0, let trust = p.serverTrust,
              let text = String(data: issued, encoding: .utf8) else { return nil }
        let pem = text.components(separatedBy: .newlines).filter { !$0.hasPrefix("-----") }.joined()
        guard let der = Data(base64Encoded: pem), let root = SecCertificateCreateWithData(nil, der as CFData),
              SecTrustSetAnchorCertificates(trust, [root] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else { return nil }
        return URLCredential(trust: trust)
    }
}

private final class NativeSession: NSObject, URLSessionTaskDelegate {
    let trust: Trust
    init(_ trust: Trust) { self.trust = trust }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let credential = trust.credential(challenge)
        completionHandler(credential == nil ? .cancelAuthenticationChallenge : .useCredential, credential)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor final class Peer {
    let scene: String
    let host: String
    let index: Int
    let assets: URL
    let view: JSONRow
    let payload: String
    let page: Data?
    let document: URL
    let trust: Trust?
    let action: URL?
    let fonts: FontLedger
    var streaming: Bool { scene == "streaming" }
    private var stopped = false
    private(set) var api: [JSONRow] = []
    private(set) var apiFailed = false
    private var task: Task<Void, Never>?

    init(_ trial: JSONRow, assets: URL, catalog: JSONRow, sha: String, stage: String) throws {
        guard let key = trial["key"] as? String, let definition = catalog[key] as? JSONRow,
              let details = definition["view"] as? JSONRow,
              let name = trial["scene"] as? String, let kind = trial["host"] as? String,
              let number = trial["index"] as? Int, let digest = definition["payloadSHA256"] as? String,
              digest == trial["payloadSHA256"] as? String else { throw ProbeError.preparation }
        scene = name
        host = kind
        index = number
        self.assets = assets
        view = details
        fonts = try FontLedger(details, assets: assets)
        if trial["source"] as? String == "web" {
            let config = try webOperation(["op": "init", "assets": assets.path, "trial": trial,
                                           "sha": sha, "platform": "ios", "stage": stage])
            do {
                guard let source = config["url"] as? String, let link = URL(string: source),
                      let ca = config["ca"] as? String, let received = config["payloadSHA256"] as? String,
                      received == digest, link.scheme == "https", link.host == "127.0.0.1",
                      link.port != nil, config["waitsForAPI"] as? Bool == false,
                      config["key"] as? String == key else { throw ProbeError.preparation }
                let auth = Trust(issued: Data(ca.utf8), origin: link)
                let call = (config["actionURL"] as? String).flatMap { URL(string: $0) }
                guard auth.allows(link), call == nil || auth.allows(call) else { throw ProbeError.preparation }
                payload = received
                document = link
                trust = auth
                action = call
                page = nil
            } catch {
                _ = try? webOperation(["op": "finish", "index": number])
                throw error
            }
        } else {
            guard trial["source"] as? String == "local",
                  name.range(of: #"^[a-z0-9-]+$"#, options: .regularExpression) != nil else { throw ProbeError.preparation }
            let data = try Data(contentsOf: assets.appendingPathComponent("local/" + name + ".html"))
            payload = fingerprint(data)
            guard payload == digest else { throw ProbeError.preparation }
            document = URL(string: "https://sample.test/")!
            page = data
            trust = nil
            action = nil
        }
    }

    func signal(_ op: String) throws {
        if trust != nil { _ = try webOperation(["op": op, "index": index]) }
    }

    func post() {
        guard let url = action, let trust else { return }
        guard task == nil else { apiFailed = true; return }
        task = Task { [weak self] in
            let session = URLSession(configuration: .ephemeral, delegate: NativeSession(trust), delegateQueue: nil)
            defer { session.invalidateAndCancel() }
            var request = URLRequest(url: url, timeoutInterval: 6)
            request.httpMethod = "POST"
            request.httpBody = Data([49])
            request.setValue("text/plain", forHTTPHeaderField: "Content-Type")
            let start = now()
            do {
                let (bytes, reply) = try await session.data(for: request)
                let end = now()
                self?.api.append(["start": String(start), "end": String(end), "bytes": bytes.count])
                guard bytes == request.httpBody, (reply as? HTTPURLResponse)?.statusCode == 200 else {
                    throw ProbeError.transport
                }
            } catch { self?.apiFailed = true }
        }
    }

    func finish() async throws -> Any {
        guard !stopped else { throw ProbeError.protocolError }
        stopped = true
        await task?.value
        if trust == nil { return NSNull() }
        return try webOperation(["op": "finish", "index": index])
    }
}
