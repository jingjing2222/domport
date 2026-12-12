#if DOMPORT_RUNTIME
extension RuntimePlaygroundController {
    private func observeAccess(_ value: AccessibilityObservation) {
        guard phase == "reader" else { return }
        record("access", ["operation": value.phase, "node": value.node,
                          "action": value.action, "screenReader": UIAccessibility.isVoiceOverRunning])
        if value.phase == "installed" { snapshot() }
    }

    private func snapshot() {
        let expected = ["Waiting", "Saved 7", "Updated 2 7"]
        let labels = ["Reader list", "Your name", "Save reader", "Save again", "Unavailable",
                      "Reminders", "Number of copies", "Privacy", "안녕 World שלום"] + expected
        guard !closed, stage < 3, let elements = host.accessibilityElements as? [NSObject],
              elements.contains(where: { $0.accessibilityLabel == expected[stage] }),
              let target = elements.first(where: { ["Save reader", "Save again"].contains($0.accessibilityLabel ?? "") })
                else { return }
        if stage == 0 { original = target }
        let nodes: [Row] = elements.map { item in
            let frame = item.accessibilityFrame
            let traits = item.accessibilityTraits
            var role = "text"
            if item is UITextField { role = "editor" }
            else if traits.contains(.header) { role = "heading" }
            else if traits.contains(.link) { role = "link" }
            else if traits.contains(.adjustable) { role = "slider" }
            else if traits.contains(.button) { role = "button" }
            if #available(iOS 17, *), traits.contains(.toggleButton) { role = "checkbox" }
            let label = item.accessibilityLabel ?? ""
            return ["name": labels.contains(label) ? label : "", "role": role,
                    "disabled": traits.contains(.notEnabled), "selected": traits.contains(.selected),
                    "checked": item.accessibilityValue == "Checked", "value7": item.accessibilityValue == "7",
                    "value3": item.accessibilityValue == "3", "frame": [frame.minX, frame.minY, frame.width, frame.height]]
        }
        record("hierarchy", ["stage": stage, "nodes": nodes, "screenReader": UIAccessibility.isVoiceOverRunning,
                             "same": target === original, "hasView": host.mountedView(id: 5) != nil,
                             "focused": host.accessibilityFocusedNode ?? 0, "revision": host.revision])
        stage += 1
        if stage == 3 {
            status.text = "Confirm you used VoiceOver to find the field, enter 7 and save twice."
            button("I used VoiceOver") { [weak self] in
                self?.record("confirmed", ["service": "VoiceOver", "enabled": UIAccessibility.isVoiceOverRunning])
                self?.stop("complete")
            }
        }
    }
}
#endif
