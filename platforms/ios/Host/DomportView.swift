#if canImport(UIKit)
import UIKit

/// Pins have zPosition 1, in-flow siblings 0. Resolve one level at a time
/// so each ancestor can reject a hidden or clipped branch before descending.
/// Within a plane, later subviews paint over earlier ones, including moves.
@MainActor func hitPaintedChild(of parent: UIView, at point: CGPoint, with event: UIEvent?) -> UIView? {
    let children = parent.subviews.reversed()
    for raised in [true, false] {
        for child in children where (child.layer.zPosition > 0) == raised {
            if let hit = child.hitTest(child.convert(point, from: parent), with: event) { return hit }
        }
    }
    return nil
}

@MainActor final class OverflowBox: UIView {
    var clipAxes: UInt8 = 0
    var allowsDirectHit = true

    func refreshClip() {
        clipsToBounds = clipAxes == 3
        guard clipAxes == 1 || clipAxes == 2 else {
            layer.mask = nil
            return
        }
        // A one-axis clip extends through the visible plane on the other
        // axis. Convert it into local space so translated and scaled boxes
        // do not clip at the edges of their untransformed frame.
        let canvas: UIView = window ?? superview ?? self
        let visible = convert(canvas.bounds, from: canvas)
        let plane = visible.isInfinite || visible.isNull ? bounds : bounds.union(visible)
        let mask = layer.mask ?? CALayer()
        mask.backgroundColor = UIColor.black.cgColor
        mask.frame = clipAxes == 1
            ? CGRect(x: bounds.minX, y: plane.minY, width: bounds.width, height: plane.height)
            : CGRect(x: plane.minX, y: bounds.minY, width: plane.width, height: bounds.height)
        layer.mask = mask
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        refreshClip()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        refreshClip()
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard !isHidden, isUserInteractionEnabled, alpha > 0.01 else { return nil }
        if clipAxes & 1 != 0 && (point.x < bounds.minX || point.x >= bounds.maxX) { return nil }
        if clipAxes & 2 != 0 && (point.y < bounds.minY || point.y >= bounds.maxY) { return nil }
        if let hit = hitPaintedChild(of: self, at: point, with: event) { return hit }
        return allowsDirectHit && self.point(inside: point, with: event) ? self : nil
    }
}

@MainActor func applyCSSClip(_ view: UIView, _ axes: UInt8) {
    guard let box = view as? OverflowBox else {
        view.clipsToBounds = axes == 3
        return
    }
    box.clipAxes = axes
    box.refreshClip()
}

/// One document surface. The document engine owns semantics and CSS geometry.
/// This view owns the last successfully applied UIKit transaction.
@MainActor public final class DomportView: UIView, DocumentHost, UIGestureRecognizerDelegate {
    public let surfaceId: UInt64
    public private(set) var generation: UInt64 = 0
    public var revision: UInt64 { tree.revision }
    public private(set) var creationCount = 0
    public private(set) var isDisposed = false
    public var onFirstMount: ((HostEvent) -> Void)?
    public var onFirstContentPresented: ((HostEvent) -> Void)?
    public var onError: ((HostFailure) -> Void)?
    public var onTap: ((NativeTap) -> Void)?
    public var onScrollObservation: ((ScrollObservation) -> Void)?
    private var scroll: ScrollCoordinator?
    private var editors: EditorCoordinator?
    private var semantics: AccessibilityCoordinator?
    public var onAccessibilityObservation: ((AccessibilityObservation) -> Void)?
    public var accessibilityFocusedNode: UInt64? { semantics?.focused }
    func installAccessibility(_ plan: AccessibilityPlan) { semantics?.apply(plan) }
    func externalAccessibilityElements() -> [NSObject] {
        views.keys.sorted().compactMap { id in
            guard let view = views[id], view.isAccessibilityElement,
                  let key = view.accessibilityIdentifier, !key.hasPrefix("domport.node.") else { return nil }
            return view
        }
    }
    public var onEditorObservation: ((EditorObservation) -> Void)?

    public func nativeEditor(id: UInt64) -> UIView? {
        (mountedView(id: id) as? EditorBox)?.input
    }
    func installEditors(_ plan: EditorPlan) throws { try editors?.apply(plan) }

    private var allowsDirectHit = true

    // A child may override inherited pointer-events or visibility.
    func setDirectHit(_ view: UIView, enabled: Bool) {
        if let box = view as? OverflowBox { box.allowsDirectHit = enabled }
        else if view === self { allowsDirectHit = enabled }
        else { view.isUserInteractionEnabled = enabled }
    }

    public override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        return hit === self && !allowsDirectHit ? nil : hit
    }

    func inputId(_ starting: UIView?) -> UInt64? {
        var current = starting
        while let view = current {
            if view === self { return 1 }
            if let id = ids[ObjectIdentifier(view)] { return id }
            current = view.superview
        }
        return nil
    }
    func isMounted(_ view: UIView) -> Bool { ids[ObjectIdentifier(view)] != nil }
    func inputParent(_ id: UInt64) -> UInt64? { tree.nodes[id]?.parent }
    func cancelInputTap() { touchTarget = nil }
    func installInput(_ plan: InputPlan) throws { try scroll?.apply(plan) }

    private var runtime: (any DomportRuntime)?
    private var extensions: (any DomportExtensionPort)?
    private var tree = MountTree()
    private var views: [UInt64: UIView] = [:]
    private var ids: [ObjectIdentifier: UInt64] = [:]
    private var lastViewport: HostViewport?
    private var presented = false
    private let hostTap = UITapGestureRecognizer()
    private weak var touchView: UIView?
    private var touchTarget: (id: UInt64, generation: UInt64, revision: UInt64)?
    private struct Parked {
        let generation: UInt64
        let tree: MountTree
        let views: [UInt64: UIView]
        let ids: [ObjectIdentifier: UInt64]
        let roots: [UIView]
        let viewports: ScrollCoordinator.Parked?
        let created: Int
        let background: UIColor?
    }
    private var parked: Parked?

    public init(surfaceId: UInt64, runtime: (any DomportRuntime)? = nil,
                extensions: (any DomportExtensionPort)? = nil) {
        precondition(surfaceId != 0, "Surface zero is reserved")
        self.surfaceId = surfaceId
        self.runtime = runtime
        self.extensions = extensions
        super.init(frame: .zero)
        if let port = runtime as? any NativeInputPort { scroll = ScrollCoordinator(host: self, port: port) }
        if let port = runtime as? any NativeEditorPort { editors = EditorCoordinator(host: self, port: port) }
        if let port = runtime as? any NativeAccessibilityPort {
            semantics = AccessibilityCoordinator(host: self, port: port)
        }
        hostTap.addTarget(self, action: #selector(tapped(_:)))
        hostTap.delegate = self
        hostTap.cancelsTouchesInView = false
        addGestureRecognizer(hostTap)
        runtime?.attach(to: self, extensions: extensions)
    }

    @available(*, unavailable)
    public required init?(coder: NSCoder) { fatalError("Use init(surfaceId:runtime:extensions:)") }

    public func open(_ appId: String) throws { try request(.open(appId)) }
    public func loadURL(_ url: URL) throws { try request(.navigate(url)) }
    public func load(_ document: LocalDocument) throws { try request(.load(document)) }
    public func back() throws { try request(.back) }
    public func forward() throws { try request(.forward) }
    public func retry() throws { try request(.retry) }
    public func cancel() throws { try request(.cancel) }

    private func request(_ request: HostRequest) throws {
        guard !isDisposed else { throw MountError.disposed }
        guard let runtime else {
            throw HostFailure(generation: generation, code: "domport.host.unsupported")
        }
        try runtime.enqueue(request)
    }

    /// Call only after a replacement has committed. Pending navigation keeps
    /// the old tree interactive.
    public func commit(generation next: UInt64) throws {
        try commit(generation: next, park: 0, restore: 0)
    }
    func commit(generation next: UInt64, park: UInt64, restore: UInt64) throws {
        guard !isDisposed else { throw MountError.disposed }
        guard next > generation, park == 0 || park == generation,
              restore == 0 || restore == parked?.generation else { throw MountError.stale }
        let incoming = restore == 0 ? nil : parked
        parked = nil
        if park != 0 {
            for case let editor as EditorBox in views.values { editor.retirePresentation() }
            endEditing(true)
            let viewports = scroll?.park()
            let roots = subviews.filter { ids[ObjectIdentifier($0)] != nil || $0 === viewports?.root }
            parked = Parked(generation: generation, tree: tree, views: views, ids: ids, roots: roots,
                            viewports: viewports, created: creationCount, background: backgroundColor)
            for root in roots { root.removeFromSuperview() }
            // Keep each subtree intact while detaching it from the live hit-test root.
            views = [:]
            ids = [:]
        }
        let previous = generation
        generation = next
        clearDocument()
        if let incoming {
            tree = incoming.tree
            views = incoming.views
            ids = incoming.ids
            creationCount = incoming.created
            backgroundColor = incoming.background
            for root in incoming.roots { addSubview(root) }
            if let saved = incoming.viewports { scroll?.restore(saved) }
        }
        if previous != 0 { extensions?.close(generation: previous) }
    }

    private func clearDocument() {
        touchTarget = nil
        semantics?.clear()
        editors?.clear()
        scroll?.clear()
        for view in views.values { view.removeFromSuperview() }
        views.removeAll()
        ids.removeAll()
        tree = MountTree()
        creationCount = 0
        presented = false
        backgroundColor = nil
    }

    public func dispose() {
        guard !isDisposed else { return }
        isDisposed = true
        parked = nil
        if generation != 0 { extensions?.close(generation: generation) }
        runtime?.dispose()
        runtime = nil
        extensions = nil
        clearDocument()
        onTap = nil
        onScrollObservation = nil
        scroll = nil
        onEditorObservation = nil
        editors = nil
        semantics = nil
        onAccessibilityObservation = nil
        onFirstMount = nil
        onFirstContentPresented = nil
        onError = nil
    }

    public func mountedView(id: UInt64) -> UIView? {
        if isDisposed || generation == 0 { return nil }
        return id == 1 ? self : views[id]
    }

    @discardableResult
    public func apply(_ data: Data) throws -> UInt64 {
        guard !isDisposed else { throw MountError.disposed }
        let batch = try MountBatch.decode(data)
        return try apply(batch, images: [:])
    }

    func apply(_ batch: MountBatch, images: [UInt64: DomportImage]) throws -> UInt64 {
        guard !isDisposed else { throw MountError.disposed }
        guard batch.imageKeys.allSatisfy({ images[$0] != nil }) else { throw MountError.malformed }
        // Validation and topology planning are complete before touching UIKit.
        var priorLanguages: [UInt64: String] = [:]
        for case let .update(id, props) in batch.operations where props.font?.locale != nil {
            priorLanguages[id] = tree.nodes[id]?.style?.locale
        }
        try tree.accept(batch, surface: surfaceId, generation: generation)
        UIView.performWithoutAnimation {
            scroll?.beforeMount()
            defer { scroll?.afterMount() }
            var geometry = Set<UInt64>()
            for operation in batch.operations {
                switch operation {
                case let .create(id, kind, props):
                    let view = makeView(kind)
                    views[id] = view
                    ids[ObjectIdentifier(view)] = id
                    creationCount += 1
                    configure(view, id: id, props, images)
                    geometry.insert(id)
                case let .insert(id, parent, index), let .move(id, parent, index):
                    let view = views[id]!
                    view.removeFromSuperview()
                    let container = scroll?.container(parent) ?? mountedView(id: parent)!
                    container.insertSubview(view, at: index)
                    geometry.insert(id)
                case let .update(id, props):
                    configure(mountedView(id: id)!, id: id, props, images, prior: priorLanguages[id])
                    if props.frame != nil { geometry.insert(id) }
                case let .remove(id):
                    views[id]!.removeFromSuperview()
                case let .destroy(id):
                    let released = views.removeValue(forKey: id)!
                    ids.removeValue(forKey: ObjectIdentifier(released))
                }
            }
            align(geometry)
        }
        if batch.base == 0 {
            onFirstMount?(HostEvent(surfaceId: surfaceId, generation: generation, revision: batch.revision,
                                    monotonicNs: DispatchTime.now().uptimeNanoseconds))
        }
        return batch.revision
    }

    /// A presentation observer must supply independent evidence of visible body
    /// content. Applying a buffer is insufficient to trigger this callback.
    public func contentPresented(_ event: HostEvent) {
        guard !isDisposed, !presented, event.surfaceId == surfaceId,
              event.generation == generation, event.revision > 0, event.revision <= revision else { return }
        presented = true
        onFirstContentPresented?(event)
    }

    public func report(_ failure: HostFailure) {
        guard !isDisposed, failure.generation == generation else { return }
        onError?(failure)
    }

    private func makeView(_ kind: ViewKind) -> UIView {
        let view: UIView
        switch kind {
        case .box: view = OverflowBox()
        case .text:
            let label = UILabel()
            label.numberOfLines = 0
            view = label
        case .image: view = UIImageView()
        case .editor: view = editors == nil ? UITextField() : EditorBox()
        case .button: view = UIButton(type: .custom)
        case .scroll: view = UIScrollView()
        }
        view.isUserInteractionEnabled = true
        return view
    }

    private func configure(_ view: UIView, id: UInt64, _ patch: ViewProperties, _ images: [UInt64: DomportImage],
                           prior: String? = nil) {
        if let font = patch.font {
            let face = font.face as UIFont
            if let tag = font.locale, tag != prior,
               view.accessibilityLanguage == nil || view.accessibilityLanguage == prior {
                view.accessibilityLanguage = tag.isEmpty ? nil : tag
            }
            switch view {
            case let label as UILabel: label.font = face
            case let button as UIButton: button.titleLabel?.font = face
            case let editor as UITextField where editor.markedTextRange == nil: editor.font = face
            case let box as EditorBox: box.mountedFont = face
            default: break
            }
        }
        if let key = patch.image, let image = view as? UIImageView {
            image.image = images[key].map { UIImage(cgImage: $0.pixels) }
        }
        if let matrix = patch.transform {
            view.transform = matrix
        }
        if let axes = patch.clipping {
            applyCSSClip(view, axes)
        }
        func color(_ rgba: UInt32) -> UIColor {
            func channel(_ shift: Int) -> CGFloat { CGFloat((rgba >> shift) & 255) / 255 }
            return UIColor(red: channel(24), green: channel(16), blue: channel(8), alpha: channel(0))
        }
        if let rgba = patch.background { view.backgroundColor = color(rgba) }
        if let rgba = patch.foreground {
            switch view {
            case let label as UILabel: label.textColor = color(rgba)
            case let button as UIButton: button.setTitleColor(color(rgba), for: .normal)
            case let editor as UITextField: editor.textColor = color(rgba)
            case let box as EditorBox: box.mountedColor = color(rgba)
            default: break
            }
        }
        guard patch.text != nil || patch.font != nil else { return }
        let style = tree.nodes[id]?.style
        func styled(_ text: String) -> NSAttributedString? {
            guard let style else { return nil }
            return style.attributed(text)
        }
        switch view {
        case let label as UILabel:
            guard let text = patch.text ?? label.text else { return }
            if let attributed = styled(text) {
                label.attributedText = attributed
            } else {
                label.attributedText = nil
                if let style { label.font = style.face as UIFont }
                label.text = text
            }
        case let button as UIButton:
            guard let text = patch.text ?? button.title(for: .normal) else { return }
            button.setTitle(text, for: .normal)
            button.setAttributedTitle(styled(text), for: .normal)
        case let editor as UITextField:
            guard editor.markedTextRange == nil, let text = patch.text ?? editor.text else { return }
            if let attributed = styled(text) {
                editor.attributedText = attributed
            } else if patch.text != nil || patch.font?.locale != nil {
                if let style { editor.font = style.face as UIFont }
                editor.text = text
            }
        case is EditorBox: break // Only acknowledged editor commands may set live text.
        default:
            if let text = patch.text { view.accessibilityLabel = text }
        }
    }

    private var displayScale: CGFloat { max(1, window?.screen.scale ?? traitCollection.displayScale) }

    private func align(_ changed: Set<UInt64>) {
        // A fractional parent offset affects descendants' absolute edge rounding.
        var pending: [(UInt64, CGPoint)] = []
        let scale = displayScale
        for id in changed {
            var ancestor = tree.nodes[id]?.parent
            var origin = CGPoint.zero
            while let parent = ancestor, !changed.contains(parent), let node = tree.nodes[parent] {
                origin.x += node.frame.origin.x
                origin.y += node.frame.origin.y
                ancestor = node.parent
            }
            if ancestor == nil { pending.append((id, origin)) }
        }
        while let (id, parent) = pending.popLast() {
            guard let node = tree.nodes[id] else { continue }
            if let view = views[id] {
                let frame = MountTree.aligned(node.frame, parent: parent, scale: scale)
                // CSS matrices already include transform-origin. Do not write
                // UIView.frame while a non-identity transform is installed.
                view.layer.anchorPoint = .zero
                view.bounds.size = frame.size
                view.layer.position = frame.origin
                (view as? OverflowBox)?.refreshClip()
            }
            let origin = CGPoint(x: parent.x + node.frame.origin.x, y: parent.y + node.frame.origin.y)
            for child in node.children { pending.append((child, origin)) }
        }
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        guard !isDisposed, bounds.width > 0, bounds.height > 0 else { return }
        let viewport = HostViewport(size: bounds.size, scale: displayScale, safeArea: safeAreaInsets)
        guard viewport != lastViewport else { return }
        if lastViewport?.scale != viewport.scale { align([1]) }
        lastViewport = viewport
        runtime?.resize(viewport)
    }

    public override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        setNeedsLayout()
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        setNeedsLayout()
    }

    public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        touchTarget = nil
        guard !isDisposed, revision > 0 else { return false }
        touchView = touch.view
        var current = touch.view
        while let view = current {
            if let id = ids[ObjectIdentifier(view)] {
                touchTarget = (id, generation, revision)
                return true
            }
            if view === self {
                touchTarget = (1, generation, revision)
                return true
            }
            current = view.superview
        }
        return false
    }

    // UITextInput can win recognition before its shouldBeginEditing delegate
    // accepts focus. Let our single tap reach the DOM, which still owns focus.
    public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                                  shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === hostTap, !isDisposed, let target = touchTarget,
              target.generation == generation, target.revision == revision,
              let input = nativeEditor(id: target.id), input.window != nil, input.isDescendant(of: self),
              let hit = touchView else { return false }
        return allowsEditorTap(with: other, input: input, hit: hit)
    }

    @objc private func tapped(_ sender: UITapGestureRecognizer) {
        guard sender.state == .ended, !isDisposed, let target = touchTarget,
              target.generation == generation, target.revision == revision,
              target.id == 1 || views[target.id]?.isDescendant(of: self) == true else { return }
        touchTarget = nil
        let point = sender.location(in: self)
        let tap = NativeTap(surfaceId: surfaceId, generation: generation, revision: revision,
                            viewId: target.id, x: Float(point.x), y: Float(point.y),
                            monotonicNs: DispatchTime.now().uptimeNanoseconds)
        runtime?.click(tap)
        onTap?(tap)
    }
}
#endif
