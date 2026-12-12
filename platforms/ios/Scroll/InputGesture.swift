#if canImport(UIKit)
import UIKit
import UIKit.UIGestureRecognizerSubclass

struct NativePointer: Sendable {
    let hit: NativeTap
    let pointer, phase, device, buttons: UInt32
    let pressure, width, height: Float
}

struct NativePosition: Sendable {
    let position: NativeTap
    let sequence: UInt64
    let finished: Bool
}

/// Sampled on the main actor. A processed sample includes the exact time
/// interval spent on the document thread running its scroll event handlers.
public struct ScrollObservation: Sendable {
    public let phase: String
    public let viewId, sequence, monotonicNs: UInt64
    public let durationNs: UInt64
    public let x, y: Float
}

@MainActor protocol NativeInputPort: AnyObject {
    func sendPointer(_ pointer: NativePointer)
    func sendPosition(_ position: NativePosition)
}

/// Observe direct manipulation without preventing UIKit controls, tap
/// recognition, or a scroll view from owning its pan and deceleration.
@MainActor final class InputGesture: UIGestureRecognizer {
    private struct Contact {
        let number: UInt32
        let touch: UITouch
        let initialView: UInt64
    }
    private var contacts: [ObjectIdentifier: Contact] = [:]
    private var serial: UInt32 = 0
    private weak var host: DomportView?
    private weak var port: (any NativeInputPort)?
    private(set) var initial: UInt64?

    init(host: DomportView, port: any NativeInputPort) {
        self.host = host
        self.port = port
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
    }

    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    override func reset() {
        cancelContacts()
        super.reset()
    }

    func clear() {
        initial = nil
        contacts.removeAll()
    }

    func cancelContacts() {
        for contact in contacts.values { send(contact, phase: 4, event: nil) }
        clear()
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let host, host.revision > 0 else { state = .failed; return }
        for touch in touches {
            guard let viewId = host.inputId(touch.view) else { continue }
            serial = serial >= UInt32(Int32.max) ? 1 : serial + 1
            let contact = Contact(number: serial, touch: touch, initialView: viewId)
            if initial == nil { initial = viewId }
            contacts[ObjectIdentifier(touch)] = contact
            send(contact, phase: 1, event: event)
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        update(touches, phase: 2, event: event)
    }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        update(touches, phase: 3, event: event)
    }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        update(touches, phase: 4, event: event)
    }

    private func update(_ touches: Set<UITouch>, phase: UInt32, event: UIEvent) {
        for touch in touches {
            let key = ObjectIdentifier(touch)
            guard let contact = contacts[key] else { continue }
            send(contact, phase: phase, event: event)
            if phase >= 3 { contacts.removeValue(forKey: key) }
        }
        if contacts.isEmpty {
            initial = nil
            state = .failed
        }
    }

    private func send(_ contact: Contact, phase: UInt32, event: UIEvent?) {
        guard let host, host.revision != 0, !host.isDisposed else { return }
        let touch = contact.touch
        let point = touch.location(in: host)
        let viewId: UInt64
        if phase == 2 || phase == 3 {
            viewId = host.inputId(host.hitTest(point, with: event)) ?? 1
        } else {
            viewId = contact.initialView
        }
        let hit = NativeTap(surfaceId: host.surfaceId, generation: host.generation,
                            revision: host.revision, viewId: viewId, x: Float(point.x),
                            y: Float(point.y), monotonicNs: DispatchTime.now().uptimeNanoseconds)
        let contactSize = Float(max(1, touch.majorRadius * 2))
        let pressure = touch.maximumPossibleForce > 0 ? touch.force / touch.maximumPossibleForce : 0.5
        let device: UInt32 = touch.type == .pencil ? 2 : touch.type == .indirectPointer ? 3 : 1
        port?.sendPointer(NativePointer(hit: hit, pointer: contact.number, phase: phase, device: device,
                                        buttons: phase >= 3 ? 0 : 1,
                                        pressure: phase >= 3 ? 0 : Float(min(1, max(0, pressure))),
                                        width: contactSize, height: contactSize))
    }
}
#endif
