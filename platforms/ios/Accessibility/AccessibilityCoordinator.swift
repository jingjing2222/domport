#if canImport(UIKit)
import UIKit

private extension AccessibilityPlan.Entry {
    var traits: UIAccessibilityTraits {
        var result: UIAccessibilityTraits = []
        switch role {
        case .text, .item, .status, .alert: result.insert(.staticText)
        case .heading: result.formUnion([.header, .staticText])
        case .link: result.insert(.link)
        case .image: result.insert(.image)
        case .slider: result.insert(.adjustable)
        case .button, .tab, .option, .combobox: result.insert(.button)
        case .checkbox, .radio, .toggle:
            result.insert(.button)
            if #available(iOS 17, *) { result.insert(.toggleButton) }
        default: break
        }
        if state.contains(.disabled) { result.insert(.notEnabled) }
        if !state.intersection([.selected, .current, .pressed]).isEmpty { result.insert(.selected) }
        return result
    }

    var spokenValue: String? {
        var parts: [String] = value.isEmpty ? [] : [value]
        if state.contains(.mixed) { parts.append(NSLocalizedString("Mixed", comment: "Indeterminate control")) }
        else if [.toggle, .radio, .checkbox].contains(role) {
            parts.append(state.contains(.checked) ? NSLocalizedString("Checked", comment: "Checkbox")
                : NSLocalizedString("Unchecked", comment: "Checkbox"))
        }
        if state.contains(.expanded) { parts.append(NSLocalizedString("Expanded", comment: "Disclosure")) }
        if state.contains(.collapsed) { parts.append(NSLocalizedString("Collapsed", comment: "Disclosure")) }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    var spokenHint: String? {
        var parts: [String] = hint.isEmpty ? [] : [hint]
        if state.contains(.required) { parts.append(NSLocalizedString("Required", comment: "Form field")) }
        if state.contains(.readOnly) { parts.append(NSLocalizedString("Read only", comment: "Form field")) }
        if state.contains(.invalid) { parts.append(NSLocalizedString("Invalid", comment: "Form field")) }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }
}

/// The OS sees a stable object for a logical element with or without a UIView.
/// Native text fields stay real UITextInput objects in the same traversal.
@MainActor private final class LogicalElement: UIAccessibilityElement {
    private weak var owner: AccessibilityCoordinator?
    private(set) var entry: AccessibilityPlan.Entry
    init(_ entry: AccessibilityPlan.Entry, host: DomportView, owner: AccessibilityCoordinator) {
        self.entry = entry
        self.owner = owner
        super.init(accessibilityContainer: host)
        isAccessibilityElement = true
        accessibilityIdentifier = "domport.node.\(entry.node)"
    }

    func update(_ next: AccessibilityPlan.Entry, host: DomportView) {
        entry = next
        accessibilityTraits = next.traits
        accessibilityLabel = next.name.isEmpty ? nil : next.name
        accessibilityValue = next.spokenValue
        accessibilityHint = next.spokenHint
        accessibilityFrameInContainerSpace = next.frame
        if next.fragments.isEmpty { accessibilityPath = nil }
        else {
            let path = UIBezierPath()
            for part in next.fragments {
                path.append(UIBezierPath(rect: UIAccessibility.convertToScreenCoordinates(part, in: host)))
            }
            accessibilityPath = path
        }
    }

    func retire() { owner = nil }
    override func accessibilityElementDidBecomeFocused() { owner?.focus(entry.node) }
    override func accessibilityElementDidLoseFocus() { owner?.blur(entry.node) }
    override func accessibilityActivate() -> Bool {
        owner?.perform(entry.node, entry.permits(.focus) ? .focus : .activate) ?? false
    }
    override func accessibilityIncrement() { _ = owner?.perform(entry.node, .increment) }
    override func accessibilityDecrement() { _ = owner?.perform(entry.node, .decrement) }
    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        switch direction {
        case .down, .right, .next: return owner?.perform(entry.node, .forward) ?? false
        case .up, .left, .previous: return owner?.perform(entry.node, .backward) ?? false
        @unknown default: return false
        }
    }
}

@MainActor final class AccessibilityCoordinator {
    private weak var host: DomportView?
    private weak var port: (any NativeAccessibilityPort)?
    private var plan: AccessibilityPlan?
    private var entries: [UInt64: AccessibilityPlan.Entry] = [:]
    private var objects: [UInt64: NSObject] = [:]
    private(set) var focused: UInt64?

    init(host: DomportView, port: any NativeAccessibilityPort) {
        self.host = host
        self.port = port
    }

    func clear() {
        for object in objects.values { (object as? LogicalElement)?.retire() }
        objects.removeAll()
        entries.removeAll()
        plan = nil
        focused = nil
        host?.accessibilityElements = nil
    }

    func apply(_ next: AccessibilityPlan) {
        guard let host, host.surfaceId == next.surface, host.generation == next.generation,
              host.revision == next.revision, next.sequence > (plan?.sequence ?? 0) else { return }
        let previous = plan?.entries ?? []
        let oldFocus = focused
        var updated: [UInt64: NSObject] = [:]
        var order: [NSObject] = []
        var announcements: [String] = []
        for row in next.entries {
            let object: NSObject
            if row.role == .editor, let box = host.mountedView(id: row.view) as? EditorBox, let input = box.input {
                input.isAccessibilityElement = true
                input.accessibilityIdentifier = "domport.node.\(row.node)"
                input.accessibilityLabel = row.name.isEmpty ? nil : row.name
                input.accessibilityHint = row.spokenHint
                box.assistiveActivate = { [weak self, weak input] in
                    guard let self, let input, objects[row.node] === input else { return false }
                    return perform(row.node, .focus)
                }
                box.assistiveFocus = { [weak self, weak input] active in
                    guard let self, let input, objects[row.node] === input else { return }
                    if active { focus(row.node) } else { blur(row.node) }
                }
                object = input
            } else {
                let element = (objects[row.node] as? LogicalElement) ?? LogicalElement(row, host: host, owner: self)
                element.update(row, host: host)
                object = element
            }
            if let old = entries[row.node], !row.state.intersection([.assertive, .polite]).isEmpty,
               (old.name != row.name || old.value != row.value) {
                announcements.append([row.name, row.value].filter { !$0.isEmpty }.joined(separator: ", "))
            }
            updated[row.node] = object
            order.append(object)
        }
        for (id, object) in objects where updated[id] !== object { (object as? LogicalElement)?.retire() }
        if let current = oldFocus, updated[current] == nil,
           let index = previous.firstIndex(where: { $0.node == current }) {
            focused = (previous.dropFirst(index + 1).first { updated[$0.node] != nil }
                ?? previous.prefix(index).last { updated[$0.node] != nil })?.node
        }
        let prior = oldFocus.flatMap { objects[$0] }
        objects = updated
        entries = Dictionary(uniqueKeysWithValues: next.entries.map { ($0.node, $0) })
        plan = next
        // Preserve explicitly supplied native host labels on otherwise
        // nonsemantic surfaces, including the provisional runtime sample.
        if order.isEmpty { order = host.externalAccessibilityElements() }
        host.accessibilityElements = order
        if UIAccessibility.isVoiceOverRunning {
            if let focused, let target = updated[focused], target !== prior {
                UIAccessibility.post(notification: .layoutChanged, argument: target)
            }
            for message in announcements where !message.isEmpty {
                UIAccessibility.post(notification: .announcement, argument: message)
            }
        }
        emit("installed", focused ?? 0)
    }

    private func emit(_ phase: String, _ node: UInt64, _ action: UInt32 = 0) {
        guard let plan, let host, host.generation == plan.generation else { return }
        host.onAccessibilityObservation?(AccessibilityObservation(phase: phase, sequence: plan.sequence,
            node: node, view: entries[node]?.view ?? 0, action: action))
    }

    func focus(_ node: UInt64) {
        guard objects[node] != nil else { return }
        focused = node
        emit("focus", node)
    }
    func blur(_ node: UInt64) {
        if focused == node { focused = nil; emit("blur", node) }
    }
    func perform(_ node: UInt64, _ action: AccessibilityPlan.Action) -> Bool {
        guard let host, let port, let plan, host.generation == plan.generation,
              host.revision == plan.revision, entries[node]?.permits(action) == true else { return false }
        port.sendAccessibility(AccessibilityRequest(surface: plan.surface, generation: plan.generation,
            revision: plan.revision, sequence: plan.sequence, node: node,
            monotonicNs: DispatchTime.now().uptimeNanoseconds, action: action))
        emit("action", node, action.rawValue)
        return true
    }
}
#endif
