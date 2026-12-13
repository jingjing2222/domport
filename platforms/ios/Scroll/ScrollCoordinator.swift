#if canImport(UIKit)
import UIKit

/// An overflow change preserves the mounted node and reparents its existing
/// children to a UIKit viewport. A plain, unscrollable page has no wrappers.
@MainActor private final class ViewportScroll: UIScrollView {
    weak var coordinator: ScrollCoordinator?
    var allowsDirectHit = true
    // Mounted frames remain relative to the border box. Translate their
    // coordinate space exactly once while keeping the scroll offset logical.
    let plane = OverflowBox()
    var pan: PanConstraint?
    private var correctingPan = false

    // Directional locking in UIKit is a heuristic. Apply CSS permissions
    // before reporting a sample, including during inertial scrolling.
    func constrainPan() -> Bool {
        guard !correctingPan else { return false }
        guard let pan else { return true }
        let target = pan.projected(contentOffset)
        if target != contentOffset {
            correctingPan = true
            contentOffset = target
            correctingPan = false
        }
        return true
    }
    let node: UInt64
    init(node: UInt64, coordinator: ScrollCoordinator) {
        self.node = node
        self.coordinator = coordinator
        super.init(frame: .zero)
        plane.allowsDirectHit = false
        addSubview(plane)
        contentInsetAdjustmentBehavior = .never
        bounces = false
        delaysContentTouches = false
        canCancelContentTouches = true
        isDirectionalLockEnabled = true
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        scrollsToTop = node == 1
        delegate = coordinator
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    override func touchesShouldCancel(in view: UIView) -> Bool { true }
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard isUserInteractionEnabled, !isHidden, alpha > 0.01 else { return nil }
        let inside = self.point(inside: point, with: event)
        // The surrounding CSS box already rejected one-axis overflow.
        guard inside || !clipsToBounds else { return nil }
        if let hit = hitPaintedChild(of: self, at: point, with: event) { return hit }
        return inside && allowsDirectHit ? self : nil
    }

    override func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
        if gesture === panGestureRecognizer {
            guard let permission = coordinator?.owner(of: panGestureRecognizer), permission.view == node,
                  super.gestureRecognizerShouldBegin(gesture) else { return false }
            pan = permission.constraint
            return true
        }
        return super.gestureRecognizerShouldBegin(gesture)
    }
}

@MainActor final class ScrollCoordinator: NSObject, UIScrollViewDelegate {
    private weak var host: DomportView?
    private weak var port: (any NativeInputPort)?
    private let gesture: InputGesture
    private var plan: InputPlan?
    private var scrolls: [UInt64: ViewportScroll] = [:]
    private var pins: [UInt64: [InputPlan.Row]] = [:]
    private var applied: [UInt64: CGPoint] = [:]
    private var last: [UInt64: UInt64] = [:]
    private var sequence: UInt64 = 0
    private var installing = false

    init(host: DomportView, port: any NativeInputPort) {
        self.host = host
        self.port = port
        gesture = InputGesture(host: host, port: port)
        super.init()
        host.isMultipleTouchEnabled = true
        host.addGestureRecognizer(gesture)
    }

    func container(_ id: UInt64) -> UIView? { scrolls[id]?.plane }

    struct Parked {
        fileprivate let containers: [UInt64: ViewportScroll]
        @MainActor var root: UIView? { containers[1] }
    }

    // Keep scroll view identities with their document. In particular, the
    // root scroller is a wrapper and has no mount ID of its own.
    func park() -> Parked {
        beforeMount()
        for scroller in scrolls.values {
            scroller.delegate = nil
            if scroller.isDecelerating { scroller.setContentOffset(scroller.contentOffset, animated: false) }
        }
        let saved = Parked(containers: scrolls)
        scrolls.removeAll()
        installing = false
        return saved
    }

    func restore(_ saved: Parked) {
        scrolls = saved.containers
        for scroller in scrolls.values { scroller.delegate = self }
    }

    func clear() {
        gesture.clear()
        for scroller in scrolls.values {
            scroller.delegate = nil
            scroller.removeFromSuperview()
        }
        scrolls.removeAll()
        pins.removeAll()
        applied.removeAll()
        last.removeAll()
        sequence = 0
        plan = nil
        if let host {
            applyCSSClip(host, 0)
            host.setDirectHit(host, enabled: true)
        }
    }

    func beforeMount() {
        guard let host else { return }
        installing = true
        for rows in pins.values {
            for row in rows { host.mountedView(id: row.view)?.layer.zPosition = 0 }
        }
        for (viewId, delta) in applied {
            guard let view = host.mountedView(id: viewId) else { continue }
            view.center.x -= delta.x
            view.center.y -= delta.y
        }
        applied.removeAll(keepingCapacity: true)
    }

    func afterMount() {
        for scroller in scrolls.values { pin(scroller) }
        installing = false
    }

    private func remove(_ id: UInt64) {
        guard let scroll = scrolls.removeValue(forKey: id) else { return }
        scroll.delegate = nil
        if let parent = scroll.superview, host?.mountedView(id: id) === parent {
            for child in scroll.plane.subviews where host?.isMounted(child) == true { parent.addSubview(child) }
        }
        scroll.removeFromSuperview()
        last[id] = nil
    }

    func apply(_ next: InputPlan) throws {
        guard let host, host.surfaceId == next.surface, host.generation == next.generation,
              host.revision == next.revision else { return }
        guard next.rows.values.allSatisfy({
            host.mountedView(id: $0.view) != nil && ($0.owner == 0 || host.mountedView(id: $0.owner) != nil)
        }) else { throw MountError.hierarchy }
        beforeMount()
        var changes: [ViewportScroll] = []
        let old = plan
        plan = next
        pins.removeAll(keepingCapacity: true)
        for id in Array(scrolls.keys) where next.rows[id] == nil { remove(id) }
        if let old {
            for id in old.rows.keys where next.rows[id] == nil {
                guard let view = host.mountedView(id: id) else { continue }
                applyCSSClip(view, 0)
                host.setDirectHit(view, enabled: true)
            }
        }
        for row in next.rows.values {
            let id = row.view
            guard let parent = host.mountedView(id: id) else { continue }
            if row.pinned { pins[row.owner, default: []].append(row) }
            let axes = UInt8((row.flags >> 4) & 3)
            applyCSSClip(parent, axes)
            host.setDirectHit(parent, enabled: !row.skipHit)
            // An inset clip also needs a plane when the content fits, or
            // overflow:clip prevents programmatic and interactive scrolling.
            let insetClip = (axes & 1 != 0 && (row.origin.x > 0 || row.client.x + 0.5 < parent.bounds.width))
                || (axes & 2 != 0 && (row.origin.y > 0 || row.client.y + 0.5 < parent.bounds.height))
            guard row.scrolls || (id != 1 && insetClip) else { remove(id); continue }
            let scroller = scrolls[id] ?? ViewportScroll(node: id, coordinator: self)
            scroller.clipsToBounds = axes == 3
            scroller.isScrollEnabled = row.scrolls
            scroller.allowsDirectHit = row.scrolls && !row.skipHit
            if scroller.superview !== parent {
                remove(id)
                for child in parent.subviews where host.isMounted(child) { scroller.plane.addSubview(child) }
                parent.addSubview(scroller)
                scrolls[id] = scroller
            }
            scroller.frame = CGRect(origin: row.origin, size: CGSize(width: row.client.x, height: row.client.y))
            scroller.contentSize = CGSize(width: row.client.x + row.maxX, height: row.client.y + row.maxY)
            scroller.plane.bounds = CGRect(origin: row.origin, size: scroller.contentSize)
            scroller.plane.frame = CGRect(origin: .zero, size: scroller.contentSize)
            applyCSSClip(scroller.plane, axes == 3 ? 0 : axes)
            // Never let a delayed layout or script reply rewind a newer pan.
            if next.through >= last[id, default: 0],
               abs(scroller.contentOffset.x - row.offset.x) > 0.01 ||
                abs(scroller.contentOffset.y - row.offset.y) > 0.01 {
                scroller.pan?.anchor = row.offset
                scroller.setContentOffset(row.offset, animated: false)
                changes.append(scroller)
            }
        }
        afterMount()
        for scroller in changes { publish(scroller, phase: "script"); publish(scroller, phase: "end") }
        host.onScrollObservation?(ScrollObservation(phase: "plan", viewId: 1, sequence: next.through,
            monotonicNs: DispatchTime.now().uptimeNanoseconds, durationNs: 0, x: 0, y: 0))
    }

    /// Intersect touch-action up to the first scrolling element. At a boundary
    /// allow the nearest ancestor with room to handle the same initial pan.
    func owner(of recognizer: UIPanGestureRecognizer) -> (view: UInt64, constraint: PanConstraint)? {
        guard let host, let plan, let target = gesture.initial else { return nil }
        let useTranslation = recognizer.velocity(in: host) == .zero
        var intent = PanIntent()
        var cursor: UInt64? = target
        var reachedScroller = false
        while let id = cursor {
            defer { cursor = host.inputParent(id) }
            guard let row = plan.rows[id] else { continue }
            guard let element = host.mountedView(id: id) else { return nil }
            let local = useTranslation ? recognizer.translation(in: element) : recognizer.velocity(in: element)
            if !reachedScroller && !intent.permit(action: row.action, local: local) { return nil }
            guard row.scrolls, let scroller = scrolls[id] else { continue }
            reachedScroller = true
            let horizontal = abs(local.x) > abs(local.y)
            let delta = horizontal ? local.x : local.y
            guard delta.isFinite, delta != 0 else { return nil }
            let max = horizontal ? row.maxX : row.maxY
            let position = horizontal ? scroller.contentOffset.x : scroller.contentOffset.y
            if row.flags & (horizontal ? 4 : 8) != 0 && (delta < 0 ? position < max : position > 0) {
                return (id, PanConstraint(action: intent.axes(horizontal: horizontal),
                                          flags: row.flags, anchor: scroller.contentOffset))
            }
            if row.flags & (horizontal ? 512 : 1024) != 0 { return nil }
        }
        return nil
    }

    private func pin(_ scroller: ViewportScroll) {
        guard let rows = pins[scroller.node], let host else { return }
        for row in rows {
            guard let view = host.mountedView(id: row.view) else { continue }
            // Sticky boxes paint and hit-test above in-flow siblings, while
            // preserving the DOM order used by insert and move operations.
            view.layer.zPosition = 1
            let shift = row.correction(scroller.contentOffset)
            let old = applied[row.view, default: .zero]
            view.center.x += shift.x - old.x
            view.center.y += shift.y - old.y
            applied[row.view] = shift
        }
    }

    private func publish(_ scroller: ViewportScroll, phase: String) {
        guard !installing, let host, host.revision > 0, !host.isDisposed,
              scrolls[scroller.node] === scroller else { return }
        sequence += 1
        last[scroller.node] = sequence
        let offset = scroller.contentOffset
        let tap = NativeTap(surfaceId: host.surfaceId, generation: host.generation, revision: host.revision,
                            viewId: scroller.node, x: Float(max(0, offset.x)), y: Float(max(0, offset.y)),
                            monotonicNs: DispatchTime.now().uptimeNanoseconds)
        port?.sendPosition(NativePosition(position: tap, sequence: sequence, finished: phase == "end"))
        host.onScrollObservation?(ScrollObservation(phase: phase, viewId: scroller.node, sequence: sequence,
            monotonicNs: tap.monotonicNs, durationNs: 0, x: tap.x, y: tap.y))
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        gesture.cancelContacts()
        host?.cancelInputTap()
    }
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard !installing, let scroller = scrollView as? ViewportScroll, scroller.constrainPan() else { return }
        pin(scroller)
        publish(scroller, phase: scroller.isDecelerating ? "momentum" : "drag")
    }
    func scrollViewWillEndDragging(_ scrollView: UIScrollView, withVelocity velocity: CGPoint,
                                   targetContentOffset: UnsafeMutablePointer<CGPoint>) {
        guard let pan = (scrollView as? ViewportScroll)?.pan else { return }
        targetContentOffset.pointee = pan.projected(targetContentOffset.pointee)
    }

    private func finishPan(_ scroller: ViewportScroll) {
        scroller.pan = nil
        publish(scroller, phase: "end")
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate, let scroller = scrollView as? ViewportScroll { finishPan(scroller) }
    }
    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        if let scroller = scrollView as? ViewportScroll { finishPan(scroller) }
    }
}
#endif
