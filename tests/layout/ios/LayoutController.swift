#if DOMPORT_RUNTIME
import Domport
import UIKit

/// Installed only in the isolated UI test project. The observed values come
/// from the actual mounted UIKit hierarchy, after the runtime's acknowledgement.
final class RuntimePlaygroundController: UIViewController {
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 7, runtime: runtime)
    private let status = UILabel()
    private var original: UIView?
    private var failure: String?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        status.accessibilityIdentifier = "layout.status"
        status.text = "Waiting for mount"
        status.adjustsFontSizeToFitWidth = true
        status.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        for child in [host, status] {
            child.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(child)
        }
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            status.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            status.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            status.topAnchor.constraint(equalTo: safe.topAnchor),
            status.heightAnchor.constraint(equalToConstant: 40),
            host.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            host.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            host.topAnchor.constraint(equalTo: status.bottomAnchor),
            host.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
        host.onError = { [weak self] error in self?.fail(error.code) }
        runtime.onEvent = { [weak self] event in
            if case .acknowledged(_, _, true) = event { self?.inspect() }
        }
        do {
            let url = Bundle.main.url(forResource: "variant", withExtension: "js")!
            try host.load(LocalDocument(baseURL: URL(string:"https://example.test/")!,
                                        content: Data(contentsOf: url)))
        } catch { fail(String(describing: error)) }
    }

    private func fail(_ error: String) {
        failure = error
        status.text = "Failed " + error
    }

    private func inspect() {
        guard failure == nil else { return }
        if let message = host.subviews.first as? UILabel { fail(message.text ?? "script error"); return }
        // A height change can move the three existing boxes into or out
        // of a native root scroll view. Keep testing the original target.
        let viewport = host.subviews.first as? UIScrollView
        let roots = viewport?.subviews ?? host.subviews
        guard viewport == nil || host.subviews.count == 1,
              roots.count >= 3 else { fail("missing roots"); return }
        let flex = roots[0], grid = roots[1]
        guard flex.subviews.count == 3, grid.subviews.count == 2,
              let image = grid.subviews[0] as? UIImageView,
              let bitmap = image.image?.cgImage,
              let line = grid.subviews[1].subviews.first as? UILabel else {
            fail("missing image or text"); return
        }
        let first = flex.subviews[0], target = flex.subviews[1], fill = flex.subviews[2]
        if original == nil { original = target }
        guard original === target else { fail("remounted target"); return }
        target.accessibilityIdentifier = "layout.target"
        target.isAccessibilityElement = true
        target.accessibilityTraits = .button
        target.accessibilityLabel = "Change image"
        let landscape = host.bounds.width > host.bounds.height
        let tapped = target.bounds.width > 70
        let stage = roots[2]
        guard let panel = stage.subviews.first, let paint = panel.subviews.first,
              !panel.clipsToBounds, let mask = panel.layer.mask else {
            fail("missing overflow mask"); return
        }
        for (point, visible) in [(CGPoint(x: 10, y: 10), true),
                                 (CGPoint(x: 60, y: 10), tapped),
                                 (CGPoint(x: 10, y: 60), !tapped),
                                 (CGPoint(x: 60, y: 60), false)] {
            guard mask.frame.contains(point) == visible,
                  (panel.hitTest(point, with: nil) === paint) == visible else {
                fail("overflow axis at " + String(describing: point)); return
            }
        }
        let values: [(CGFloat, CGFloat)] = [
            (flex.bounds.width, host.bounds.width),
            (first.bounds.width, landscape ? 90 : 50),
            (target.bounds.width, tapped ? 80 : 60),
            (target.frame.minX, first.bounds.width + 26),
            (target.frame.minY, 8), (target.frame.height, 45),
            (target.frame.width, tapped ? 120 : 90),
            (fill.frame.maxX, flex.bounds.width),
            (grid.frame.minY, 80),
            (grid.subviews[1].frame.minX, 60),
            (CGFloat(bitmap.width), tapped ? 12 : 24),
            (CGFloat(bitmap.height), tapped ? 24 : 12),
            (image.bounds.width, CGFloat(bitmap.width)),
            (image.bounds.height, CGFloat(bitmap.height))
        ]
        for (i, pair) in values.enumerated() where abs(pair.0 - pair.1) > 0.51 {
            fail("geometry \(i) \(pair)"); return
        }
        guard abs(line.bounds.height - 60) < 0.51, line.text == "one two three four five six" else {
            fail("line fragments \(line.bounds)"); return
        }
        let mode = landscape ? "landscape" : "portrait"
        let state = tapped ? "tapped" : "initial"
        status.text = "\(mode) \(state) \(bitmap.width)x\(bitmap.height) "
            + "text=\(Int(line.bounds.height)) width=\(Int(flex.bounds.width)) revision=\(host.revision)"
    }
}
#endif
