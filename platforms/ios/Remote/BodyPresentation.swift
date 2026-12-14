#if canImport(UIKit)
import UIKit

/// A submitted batch, VM callback or empty host background cannot establish
/// presentation. Observe visible descendants across two actual display ticks.
@MainActor final class BodyPresentation: NSObject {
    private weak var host: DomportView?
    private var link: CADisplayLink?
    private var generation: UInt64 = 0
    private var observed: UInt64?
    private var firstTick: CFTimeInterval?
    private var delivered: UInt64 = 0
    private var observer: ((HostEvent) -> Void)?

    func schedule(_ host: DomportView, observer: @escaping (HostEvent) -> Void) {
        guard host.generation > 0, host.generation != delivered else { return }
        if generation != host.generation { stop() }
        self.host = host
        self.observer = observer
        generation = host.generation
        if link == nil {
            let display = CADisplayLink(target: self, selector: #selector(tick(_:)))
            display.add(to: .main, forMode: .common)
            link = display
        }
    }

    func stop() {
        link?.invalidate()
        link = nil
        observer = nil
        host = nil
        observed = nil
        firstTick = nil
    }

    private static func visible(_ view: UIView, in host: DomportView, inside viewport: CGRect, window: UIWindow) -> Bool {
        guard !view.isHidden, view.alpha > 0.01 else { return false }
        let frame = view.convert(view.bounds, to: window).intersection(viewport)
        if !frame.isEmpty, host.isMounted(view) {
            if let label = view as? UILabel, label.textColor.cgColor.alpha > 0.01,
               !(label.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
            if let image = view as? UIImageView, image.image != nil { return true }
            if let text = view as? UITextView, text.hasText { return true }
            if let field = view as? UITextField, field.hasText || field.borderStyle != .none ||
                !(field.placeholder ?? "").isEmpty { return true }
            if let button = view as? UIButton, button.currentImage != nil ||
                !(button.currentTitle ?? "").isEmpty { return true }
            if let color = view.backgroundColor?.resolvedColor(with: view.traitCollection),
               color.cgColor.alpha > 0.01 { return true }
        }
        let clip = view.clipsToBounds ? frame : viewport
        return !clip.isEmpty && view.subviews.contains { visible($0, in: host, inside: clip, window: window) }
    }

    static func hasBody(_ host: DomportView, viewport: CGRect, window: UIWindow) -> Bool {
        !viewport.isEmpty && host.revision > 0 &&
            host.subviews.contains(where: { visible($0, in: host, inside: viewport, window: window) })
    }

    @objc private func tick(_ link: CADisplayLink) {
        guard let host, !host.isDisposed, host.generation == generation else { stop(); return }
        guard let window = host.window, !window.isHidden,
              window.windowScene?.activationState == .foregroundActive else { firstTick = nil; return }
        var viewport = window.bounds
        var parent: UIView? = host
        while let ancestor = parent {
            guard !ancestor.isHidden, ancestor.alpha > 0.01 else { firstTick = nil; return }
            if ancestor.clipsToBounds || ancestor === host {
                viewport = viewport.intersection(ancestor.convert(ancestor.bounds, to: window))
            }
            parent = ancestor.superview
        }
        guard Self.hasBody(host, viewport: viewport, window: window) else {
            // A later mount re-arms observation when the body acquires content.
            stop()
            return
        }
        if firstTick == nil || observed != host.revision {
            firstTick = link.timestamp
            observed = host.revision
            return
        }
        guard let firstTick, let revision = observed, link.timestamp > firstTick else { return }
        let event = HostEvent(surfaceId: host.surfaceId, generation: generation, revision: revision,
                              monotonicNs: DispatchTime.now().uptimeNanoseconds)
        delivered = generation
        let notify = observer
        stop()
        notify?(event)
    }
}
#endif
