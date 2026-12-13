#if DOMPORT_RUNTIME
extension RuntimePlaygroundController {
    private func state(_ field: UITextField) -> Row {
        // Index into the fixture vocabulary. Arbitrary text is never serialized.
        let values = ["", "ㄱ", "가", "각", "가가", "가ㄱ", "한가", "한가a", "한가ab"]
        func position(_ range: UITextRange?) -> [Int] {
            guard let range else { return [-1, -1] }
            return [range.start, range.end].map { field.offset(from: field.beginningOfDocument, to: $0) }
        }
        return ["value": values.firstIndex(of: field.text ?? "") ?? -1,
                "selection": position(field.selectedTextRange), "marked": position(field.markedTextRange)]
    }

    @objc private func typed(_ field: UITextField) {
        guard !locked, field.isFirstResponder, field === baseline || field === active else { return }
        var row = state(field)
        row["target"] = field === baseline ? "baseline" : "document"
        record("keyboard", row)
        if softwareKeyboard, let value = row["value"] as? Int, value != 0 {
            let target = field === baseline ? "reference" : phase
            status.text = "Keyboard \(target) \(value)"
        }
    }
    func textFieldDidChangeSelection(_ field: UITextField) {
        if field === baseline { typed(field) }
    }
    private func observe(_ event: EditorObservation) {
        guard host.generation == expectedGeneration, phase == "plain" || phase == "react" else { return }
        if event.phase == "submitted" {
            sent = event.sequence
            if let field = active { typed(field) }
        }
        if event.phase == "applied" {
            applied = max(applied, event.sequence)
            if reporting { later(0) { [weak self] in self?.editorMounted() } }
        }
        record("edit", ["operation": event.phase, "view": event.viewId,
                        "sequence": event.sequence, "command": event.command, "intent": event.intent])
    }

    private func editorMounted() {
        if active == nil {
            let fields = (2...18).compactMap { host.nativeEditor(id: UInt64($0)) }
            guard let first = fields.first as? UITextField, let second = fields.last as? UITextView else {
                // Editor plans attach after the initial mount callback.
                later(0.05) { [weak self] in
                    guard let self, !closed, active == nil, phase == "plain" || phase == "react" else { return }
                    editorMounted()
                }
                return
            }
            active = first
            other = second
            first.addTarget(self, action: #selector(typed(_:)), for: .editingChanged)
            later(0.1) { [weak self] in
                guard let self else { return }
                prompt(phase == "plain" ? baseline : first)
            }
        }
        if reporting, other?.isFirstResponder == true {
            let titles = (2...18).compactMap { (host.mountedView(id: UInt64($0)) as? UIButton)?.currentTitle }
            guard let result = titles.first(where: { $0.hasPrefix("{") }),
                  let data = try? JSONSerialization.jsonObject(with: Data(result.utf8)) else { return }
            reporting = false
            record("script", ["result": data, "same": (2...18).contains {
                host.nativeEditor(id: UInt64($0)) === active }, "other": other?.isFirstResponder == true])
            later(0) { [weak self] in
                guard let self else { return }
                if phase == "plain" { load("react") }
                else if practice { stop("rehearsal") }
                else { load("scroll") }
            }
        }
    }

    private func prompt(_ field: UITextField) {
        guard !closed else { return }
        locked = false
        let target = field === baseline ? "native reference" : "\(phase) blue field"
        status.text = "Tap \(target). Type ㄱ ㅏ ㄱ ㅏ on the Korean keyboard, then tap Check."
        button("Check 가가") { [weak self, weak field] in
            guard let self, let field, field.isFirstResponder, field.text == "가가" else { return }
            if softwareKeyboard {
                guard field.textInputMode?.primaryLanguage?.hasPrefix("ko") == true else { return stop("language") }
                record("software-keyboard", ["target": field === baseline ? "baseline" : "document",
                                             "language": "ko", "value": 4])
            }
            begin(field)
        }
        if practice || automated {
            guard field === baseline ? field.becomeFirstResponder() : field.accessibilityActivate() else { return stop("focus") }
            if softwareKeyboard {
                status.text = "Keyboard " + (field === baseline ? "reference" : phase)
            } else {
                later(0.25) { [weak self] in self?.exercise(field, 0) }
            }
        }
    }

    private func exercise(_ field: UITextField, _ n: Int) {
        guard !closed else { return }
        if n == 4 { return begin(field) }
        let value = ["ㄱ", "가", "각", "가가"][n]
        field.setMarkedText(value, selectedRange: NSRange(location: value.utf16.count, length: 0))
        later(0.16) { [weak self] in self?.exercise(field, n + 1) }
    }

    private func begin(_ field: UITextField) {
        guard !closed, !locked else { return }
        locked = true
        primary.isHidden = true
        status.text = "Checking the selection, paste and rapid edits"
        change(field, 0)
    }

    private func change(_ field: UITextField, _ step: Int, _ retries: Int = 100) {
        guard !closed else { return }
        if retries > 0 && ((field !== baseline && sent != applied) || (step == 4 && field.text != "한가")) {
            later(0.025) { [weak self] in self?.change(field, step, retries - 1) }
            return
        }
        guard field.isFirstResponder && retries > 0 else { return stop("editor") }
        var row = state(field)
        row["target"] = field === baseline ? "baseline" : "document"
        row["step"] = step
        record("mutation", row)
        func caret(_ index: Int) {
            if let at = field.position(from: field.beginningOfDocument, offset: index) {
                field.selectedTextRange = field.textRange(from: at, to: at)
            }
        }
        switch step {
        case 0: field.unmarkText()
        case 1: caret(1)
        case 2: field.deleteBackward()
        case 3: field.paste(itemProviders: [NSItemProvider(object: "한" as NSString)])
        case 4: caret(2)
        case 5:
            field.insertText("a")
            field.insertText("b")
        default:
            guard field.text == "한가ab" else { return stop("lost-input") }
            if field === baseline {
                field.resignFirstResponder()
                baseline.isHidden = true
                view.setNeedsLayout()
                guard let active else { return stop("missing-input") }
                prompt(active)
            } else {
                reporting = true
                guard other?.accessibilityActivate() == true else { return stop("textarea") }
            }
            return
        }
        later(0.135) { [weak self] in self?.change(field, step + 1) }
    }
}
#endif
