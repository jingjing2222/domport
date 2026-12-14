#if DOMPORT_RUNTIME
import Domport
import UIKit

/// Only reads committed UIKit views. The document alone supplies the titles,
/// text, layout, network requests and state changes.
final class RuntimePlaygroundController: UIViewController {
    private let runtime = DomportDocumentRuntime()
    private lazy var host = DomportView(surfaceId: 7, runtime: runtime)
    private let status = UILabel()
    private var original: UIButton?
    private var originalText: UILabel?
    private var oldGeneration: UInt64?
    private var planned: UInt64?
    private var readyViewports: [UIScrollView] = []
    private var failure: String?
    private var phases: [String] = []
    private var completed: [UInt64: UInt64] = [:]
    private var presented: [UInt64: HostEvent] = [:]
    private weak var activeButton: UIButton?
    private var acknowledged: [UInt64: UInt64] = [:]
    private var input: [[String: Any]] = []
    private var observations: [[String: Any]] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        status.accessibilityIdentifier = "lifecycle.status"
        status.text = "Waiting for document"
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
        host.onScrollObservation = { [weak self] observation in
            guard let self, observation.phase == "plan" else { return }
            planned = host.generation
            inspect()
        }
        host.onFirstContentPresented = { [weak self] event in
            guard let self else { return }
            guard event.generation == host.generation,
                  presented.updateValue(event, forKey: event.generation) == nil else {
                fail("duplicate or stale frame")
                return
            }
            inspect()
        }
        runtime.onNavigation = { [weak self] event in
            guard let self, event.kind == .complete else { return }
            if completed.updateValue(event.request, forKey: event.generation) != nil {
                fail("duplicate completion")
            }
            inspect()
        }
        host.onTap = { [weak self] tap in self?.record("recognized", tap) }
        runtime.onEvent = { [weak self] event in
            guard let self else { return }
            switch event {
            case let .acknowledged(generation, revision, true):
                acknowledged[generation] = revision
                inspect()
            case .deliveredTap(let tap): record("delivered", tap)
            case .staleTap(let tap):
                record("stale", tap)
                fail("stale tap")
            default: break
            }
        }
        do {
            struct Config: Decodable { let ca: String, url: URL }
            let file = Bundle.main.url(forResource: "variant", withExtension: "js")!
            let config = try JSONDecoder().decode(Config.self, from: Data(contentsOf: file))
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try runtime.configureRemote(directory: dir.path, account: "reader",
                                        testRootPEM: Data(config.ca.utf8), scripting: true)
            try host.loadURL(config.url)
        } catch { fail(String(describing: error)) }
    }

    private func record(_ stage: String, _ tap: NativeTap) {
        var row: [String: Any] = ["stage": stage, "generation": tap.generation,
            "revision": tap.revision, "view": tap.viewId, "surface": tap.surfaceId,
            "x": tap.x, "y": tap.y, "ns": String(tap.monotonicNs)]
        if stage == "recognized" {
            row["phase"] = phases.last ?? ""
            if let button = activeButton, let view = host.mountedView(id: tap.viewId) {
                row["hit"] = view === button || view.isDescendant(of: button)
                let point = button.convert(CGPoint(x: CGFloat(tap.x), y: CGFloat(tap.y)), from: host)
                row["inside"] = button.bounds.contains(point)
            }
        }
        input.append(row)
        save(input, "input.json")
    }

    private func save(_ rows: [[String: Any]], _ name: String) {
        do {
            let file = URL.documentsDirectory.appendingPathComponent(name)
            try JSONSerialization.data(withJSONObject: rows).write(to: file, options: .atomic)
        } catch { fail(String(describing: error)) }
    }

    private func fail(_ message: String) {
        failure = message
        status.text = "Failed " + message
    }

    private func inspect() {
        guard failure == nil else { return }
        host.layoutIfNeeded()
        var all: [UIView] = []
        func visit(_ node: UIView) {
            all.append(node)
            if !(node is UIButton) { node.subviews.forEach(visit) }
        }
        visit(host)
        guard let button = all.compactMap({ $0 as? UIButton }).first,
              let title = button.title(for: .normal), title != "Waiting" else { return }
        let line = all.compactMap { $0 as? UILabel }.first { $0.text == "IIII" }
        let images = all.compactMap { ($0 as? UIImageView)?.image?.cgImage }
            .filter { $0.width == 24 && $0.height == 12 }
        let names = ["Before EOF", "Interactive", "Ready", "Styled first", "Restored"]
        guard names.contains(title) else { fail("unexpected button " + title); return }
        if title == "Styled first" {
            guard oldGeneration != host.generation, button !== original,
                  abs(button.bounds.width - 123) < 1, abs(button.bounds.height - 63) < 1
            else { fail("first CSS frame unstyled or stale"); return }
        } else {
            if original == nil { original = button; oldGeneration = host.generation }
            if originalText == nil { originalText = line }
            if title == "Ready" && phases.last == "Styled first" && oldGeneration != host.generation { return }
            guard original === button, (title == "Restored") == (oldGeneration != host.generation),
                  abs(button.bounds.width - 208) < 1,
                  line == nil || line === originalText else { fail("view replaced while streaming"); return }
            if title == "Before EOF" && (line == nil || images.isEmpty) { return }
            if title == "Ready" || title == "Restored" {
                guard let line, line.font.fontName == "DomportTestSquare", images.count == 2 else { return }
            }
        }
        if title == "Restored", completed[host.generation] == nil {
            fail("missing native completion after restoration")
            return
        }
        guard let frame = presented[host.generation], phases.last != title else { return }
        guard phases.count < names.count, names[phases.count] == title else { fail("wrong transition"); return }
        // Only expose actionable frames after the document has accepted the
        // mount and UIKit has installed its input plan. Back restores a parked
        // hierarchy, which need not receive a fresh mount acknowledgment.
        if title != "Restored", acknowledged[host.generation] != host.revision { return }
        if title != "Styled first", planned != host.generation { return }
        phases.append(title)
        activeButton = button
        button.isAccessibilityElement = true
        button.accessibilityIdentifier = "lifecycle.advance"
        button.accessibilityTraits = .button
        button.accessibilityLabel = title
        var viewports: [UIScrollView] = []
        var ancestor = button.superview
        while let parent = ancestor, parent !== host {
            if let scroll = parent as? UIScrollView { viewports.append(scroll) }
            ancestor = parent.superview
        }
        if title == "Ready" { readyViewports = viewports }
        let record: [String: Any] = ["phase": title, "generation": host.generation, "revision": host.revision,
            "width": button.bounds.width, "height": button.bounds.height, "images": images.count,
            "viewports": viewports.count, "sameViewports": viewports.elementsEqual(readyViewports, by: { $0 === $1 }),
            "completeRequest": completed[host.generation] ?? 0,
            "presentationRevision": frame.revision, "presentationNs": String(frame.monotonicNs),
            "font": line?.font.fontName ?? "", "created": host.creationCount]
        observations.append(record)
        save(observations, "observations.json")
        guard failure == nil else { return }
        status.text = title + " revision " + String(host.revision)
    }
}
#endif
