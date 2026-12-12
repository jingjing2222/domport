import CryptoKit
import Domport
import UIKit

@main final class AppDelegate: UIResponder, UIApplicationDelegate {}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
#if DOMPORT_RUNTIME
        window.rootViewController = ProcessInfo.processInfo.arguments.contains("--contract-replay")
            ? FixtureController() : RuntimePlaygroundController()
#else
        window.rootViewController = FixtureController()
#endif
        self.window = window
        window.makeKeyAndVisible()
    }
}

/// A contract replay, deliberately separate from the real document runtime.
final class FixtureController: UIViewController {
    private let host = DomportView(surfaceId: 7)
    private let status = UILabel()
    private let instruction = UILabel()
    private let remove = UIButton(type: .system)
    private var buffers: [Data] = []
    private weak var original: UIView?
    private var taps = 0
    private var trace: [[String: Any]] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let title = UILabel()
        title.text = "Domport"
        title.font = .preferredFont(forTextStyle: .largeTitle)
        let subtitle = UILabel()
        subtitle.text = "Provisional UIKit host · DPM1 replay"
        subtitle.font = .preferredFont(forTextStyle: .subheadline)
        subtitle.textColor = .secondaryLabel
        instruction.text = "Tap the blue view to resize it."
        instruction.font = .preferredFont(forTextStyle: .body)
        status.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        status.numberOfLines = 0
        status.accessibilityIdentifier = "mount.status"
        remove.setTitle("Remove view", for: .normal)
        remove.configuration = .bordered()
        remove.accessibilityIdentifier = "mount.remove"
        remove.isEnabled = false
        remove.addTarget(self, action: #selector(detach), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [title, subtitle, instruction, host, status, remove])
        stack.axis = .vertical
        stack.alignment = .leading
        stack.spacing = 16
        stack.setCustomSpacing(4, after: title)
        stack.setCustomSpacing(32, after: subtitle)
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: safe.topAnchor, constant: 28),
            host.widthAnchor.constraint(equalTo: stack.widthAnchor),
            host.heightAnchor.constraint(equalToConstant: 48)
        ])
        host.onTap = { [weak self] tap in self?.resize(tap) }
        do {
            buffers = try (1...3).map { index in
                guard let url = Bundle.main.url(forResource: "mount-\(index)", withExtension: "bin") else {
                    throw CocoaError(.fileNoSuchFile)
                }
                return try Data(contentsOf: url)
            }
            try host.commit(generation: 1)
            try host.apply(buffers[0])
            guard let box = host.mountedView(id: 2) else { throw MountError.hierarchy }
            original = box
            box.isAccessibilityElement = true
            box.accessibilityTraits = .button
            box.accessibilityIdentifier = "mount.box"
            box.accessibilityLabel = "Blue view"
            try record("created")
        } catch { failed(error) }
    }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: nil) { [weak self] transition in
            guard let self, !transition.isCancelled else { return }
            self.view.layoutIfNeeded()
            self.status.accessibilityValue = size.width > size.height ? "landscape ready" : "portrait ready"
        }
    }

    private func resize(_ tap: NativeTap) {
        if tap.viewId == 1 {
            status.accessibilityValue = "root tap"
            return
        }
        do {
            taps += 1
            try record("tap", tap: tap)
            guard tap.viewId == 2, tap.revision == 1 else { throw MountError.stale }
            try host.apply(buffers[1])
            instruction.text = "Remove the resized view to finish."
            original?.isUserInteractionEnabled = false
            try record("updated")
            remove.isEnabled = true
        } catch { failed(error) }
    }

    @objc private func detach() {
        do {
            try host.apply(buffers[2])
            instruction.text = "Replay complete."
            try record("destroyed")
            remove.isEnabled = false
        } catch { failed(error) }
    }

    private func failed(_ error: Error) {
        status.text = "Replay failed · \(error)"
        remove.isEnabled = false
    }

    private func record(_ event: String, tap: NativeTap? = nil) throws {
        let child = host.mountedView(id: 2)
        let same = child != nil && original === child
        let width = child?.frame.width ?? 0
        let size = "\(Int(width)) × \(Int(child?.frame.height ?? 0)) pt"
        status.text = "\(size) · \(host.subviews.count) attached\n" +
            "\(host.creationCount) created · \(taps) \(taps == 1 ? "tap" : "taps")\n" +
            (child == nil ? "Detached and destroyed" : same ? "Original UIView" : "Replaced UIView")
        var details: [String: Any] = [
            "provisional": true, "revision": String(tap?.revision ?? host.revision),
            "created": host.creationCount, "attached": host.subviews.count,
            "sameObject": same, "width": width, "height": child?.frame.height ?? 0,
            "class": child.map { String(describing: type(of: $0)) } ?? "none",
            "tapCount": taps, "registered": child != nil,
            "fixtureSha256": digest(buffers[Int(host.revision) - 1])
        ]
        if let tap {
            details["x"] = tap.x
            details["y"] = tap.y
        }
        let info = Bundle.main.infoDictionary ?? [:]
        let environment = ProcessInfo.processInfo.environment
        let now = tap?.monotonicNs ?? DispatchTime.now().uptimeNanoseconds
        trace.append([
            "sha": info["DomportBuild"] as? String ?? "",
            "bundleSha256": digest(buffers.reduce(Data(), +)),
            "runner": info["DomportRunner"] as? String ?? "",
            "device": environment["SIMULATOR_MODEL_IDENTIFIER"] ?? UIDevice.current.model,
            "osBuild": ProcessInfo.processInfo.operatingSystemVersionString,
            "surfaceId": String(tap?.surfaceId ?? host.surfaceId),
            "generation": String(tap?.generation ?? host.generation),
            "requestId": NSNull(), "elementId": String(tap?.viewId ?? 2),
            "type": event, "sequence": trace.count + 1, "monotonicNs": String(now),
            "origin": "domport-fixture://contracts", "engine": "contract",
            "adapter": "uikit", "data": details
        ])
        let output = URL.documentsDirectory.appendingPathComponent("mount-trace.json")
        try JSONSerialization.data(withJSONObject: trace, options: [.prettyPrinted, .sortedKeys])
            .write(to: output, options: .atomic)
    }

    private func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
