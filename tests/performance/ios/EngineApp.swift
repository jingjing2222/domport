import CryptoKit
import Foundation
import UIKit

// Run the instrumented allocator in a separate application from the latency
// benchmark. No UI action or network input can change the packaged workloads.
private func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func capture() {
    let base = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    let report = base.appendingPathComponent("engine.json")
    let receipt = base.appendingPathComponent("engine-receipt.json")
    var result: [String: Any] = ["status": "failed"]
    defer {
        if let bytes = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) {
            try? bytes.write(to: receipt, options: .atomic)
        }
    }
    guard !Thread.isMainThread,
          !FileManager.default.fileExists(atPath: report.path),
          let source = Bundle.main.url(forResource: "engine-input", withExtension: "json"),
          let binary = Bundle.main.executableURL,
          let input = try? Data(contentsOf: source), !input.isEmpty,
          let executable = try? Data(contentsOf: binary, options: .mappedIfSafe) else { return }
    let binaryDigest = digest(executable)
    let inputDigest = digest(input)
    let started = DispatchTime.now().uptimeNanoseconds
    let code = report.path.withCString { name in
        input.withUnsafeBytes { bytes in
            dp_engine_probe(name, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
        }
    }
    let finished = DispatchTime.now().uptimeNanoseconds
    result["code"] = code
    guard code == 0, let bytes = try? Data(contentsOf: report), !bytes.isEmpty else { return }
    result["status"] = "completed"
    result["inputSHA256"] = inputDigest
    result["binarySHA256"] = binaryDigest
    result["reportSHA256"] = digest(bytes)
    result["startedNs"] = String(started)
    result["finishedNs"] = String(finished)
    result["mainThread"] = Thread.isMainThread
#if targetEnvironment(simulator)
    result["simulator"] = true
#else
    result["simulator"] = false
#endif
}

@main final class EngineApp: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = ProbeScene.self
        return configuration
    }
}

final class ProbeScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene, window == nil else { return }
        let root = UIViewController()
        let label = UILabel()
        label.text = "Domport engine measurements"
        label.textAlignment = .center
        label.textColor = .label
        label.backgroundColor = .systemBackground
        root.view = label
        let frame = UIWindow(windowScene: scene)
        frame.rootViewController = root
        window = frame
        frame.makeKeyAndVisible()
        let worker = Thread { autoreleasepool { capture() } }
        worker.name = "DomportEngine"
        worker.stackSize = 16 * 1024 * 1024
        worker.start()
    }
}
