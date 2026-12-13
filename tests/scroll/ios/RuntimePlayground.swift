#if DOMPORT_RUNTIME
import CryptoKit
import Domport
import UIKit

/// Compiled only into the isolated scroll test. The app observes real UIKit
/// geometry and rendered output. All DOM behavior comes from the shared JS.
final class RuntimePlaygroundController: UIViewController {
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 7, runtime: runtime)
    private let status = UILabel()
    private var rows: [[String: Any]] = []
    private var panelStarted = false
    private var frames: [[String: Any]] = []
    private var taps: [UInt64] = []
    private var initial: UIView?
    private var count = 0
    private var previous: CGFloat = -1
    private var link: CADisplayLink?
    private var digest = ""
    private var result: String?
    private var failure: String?
    private var hitChecks: [Bool] = []
    private var phase = "Starting"

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        status.frame = CGRect(x: 16, y: 64, width: 350, height: 48)
        status.accessibilityIdentifier = "scroll.status"
        status.text = phase
        view.addSubview(status)
        host.frame = CGRect(x: 16, y: 125, width: 320, height: 490)
        view.addSubview(host)
        host.onTap = { [weak self] tap in self?.taps.append(tap.viewId) }
        host.onScrollObservation = { [weak self] value in self?.observe(value) }
        host.onError = { [weak self] error in self?.fail(error.code) }
        runtime.onEvent = { [weak self] event in
            guard let self else { return }
            if case .mounted = event {
                if initial == nil {
                    initial = host.mountedView(id: 2)
                    count = host.creationCount
                }
                if let title = (host.mountedView(id: 8) as? UIButton)?.currentTitle, title.hasPrefix("{") {
                    result = title
                    setPhase("Finished")
                }
            }
        }
        let link = CADisplayLink(target: self, selector: #selector(sample))
        self.link = link
        link.add(to: .main, forMode: .common)
        do {
            let source = try Data(contentsOf: Bundle.main.url(forResource: "render", withExtension: "js")!)
            digest = SHA256.hash(data: source).map { String(format: "%02x", $0) }.joined()
            try runtime.loadTestScript(LocalDocument(baseURL: URL(string: "https://fixture.invalid/scroll.js")!,
                                                     content: source))
        } catch { fail(String(describing: error)) }
    }

    private func fail(_ message: String) {
        failure = message
        setPhase("Failed")
    }

    private func setPhase(_ state: String) {
        phase = state
        status.text = state
        save()
    }

    // Exercise UIKit's hit testing on the painted hierarchy. Temporarily
    // overlap two pinned siblings, then exchange their true subview order.
    // The input plan (and its dictionary order) remains identical.
    private func pinnedHits() -> [Bool] {
        guard let lower = host.mountedView(id: 3), let upper = host.mountedView(id: 74),
              let card = host.mountedView(id: 7), let parent = lower.superview,
              upper.superview === parent, let index = parent.subviews.firstIndex(of: upper),
              lower.layer.zPosition == 1, upper.layer.zPosition == 1, card.layer.zPosition == 1
        else { return [] }
        let original = upper.center
        defer {
            upper.center = original
            parent.insertSubview(upper, at: index)
        }
        let point = CGPoint(x: 120, y: 20)
        upper.center = lower.center
        parent.bringSubviewToFront(upper)
        let front = host.hitTest(point, with: nil) === upper
        parent.sendSubviewToBack(upper)
        let back = host.hitTest(point, with: nil) === lower
        let visible = host.hitTest(CGPoint(x: 120, y: 264), with: nil) === card
        let clipped = host.hitTest(CGPoint(x: 120, y: 300), with: nil) !== card
        return [front, back, visible, clipped]
    }

    private func borderHits() -> [Bool] {
        guard let panel = host.mountedView(id: 75), let child = host.mountedView(id: 76) else { return [] }
        let points = [CGPoint(x: 85, y: 470), CGPoint(x: 94, y: 470), CGPoint(x: 6, y: 470),
                      CGPoint(x: 16, y: 456), CGPoint(x: 16, y: 485)]
        return points.enumerated().map { index, point in
            host.hitTest(point, with: nil) === (index == 0 ? child : panel)
        }
    }

    private func observe(_ event: ScrollObservation) {
        rows.append(["phase": event.phase, "view": event.viewId, "sequence": event.sequence,
                     "time": String(event.monotonicNs), "duration": String(event.durationNs),
                     "x": event.x, "y": event.y, "main": Thread.isMainThread])
        if event.phase == "plan" && phase == "Starting" {
            hitChecks = pinnedHits()
            setPhase("Ready")
        }
        if event.viewId == 75 && event.phase == "drag" { panelStarted = true }
        if event.viewId == 75 && panelStarted && event.phase == "processedEnd" { setPhase("Panel") }
        if event.viewId == 5 && event.phase == "processedEnd" && phase == "Panel" { setPhase("Nested") }
        if event.viewId == 5 && event.phase == "script" { setPhase("Script") }
        if event.phase == "processedEnd" || event.phase == "plan" { save() }
    }

    @objc private func sample() {
        guard let container = host.mountedView(id: 2),
              let viewport = container.subviews.compactMap({ $0 as? UIScrollView }).first,
              let sticky = host.mountedView(id: 3) else { return }
        let position = viewport.contentOffset.y
        guard position != previous else { return }
        previous = position
        let origin = sticky.convert(CGPoint.zero, to: host)
        frames.append(["time": String(DispatchTime.now().uptimeNanoseconds),
                       "y": position, "sticky": origin.y, "viewCount": host.creationCount,
                       "same": initial === container, "main": Thread.isMainThread,
                       "inertia": viewport.isDecelerating])
    }

    private func save() {
        let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("scroll.json")
        let trace: [String: Any] = [
            "sha": Bundle.main.infoDictionary?["DomportBuild"] as? String ?? "",
            "digest": digest, "phase": phase, "events": rows, "frames": frames, "taps": taps,
            "pinnedHits": hitChecks, "borderHits": borderHits(), "creationCount": count, "output": result ?? "", "error": failure ?? "",
            "revision": host.revision, "generation": host.generation,
            "same": initial != nil && initial === host.mountedView(id: 2)
        ]
        do {
            try JSONSerialization.data(withJSONObject: trace).write(to: file, options: .atomic)
        } catch { status.text = "Recording error" }
    }
}
#endif
