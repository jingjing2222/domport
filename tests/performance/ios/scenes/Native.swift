@MainActor func colorOf(_ input: Any?) throws -> UIColor {
    guard let hex = input as? String, hex.count == 9, hex.first == "#",
          let rgba = UInt32(hex.dropFirst(), radix: 16) else { throw ProbeError.protocolError }
    func component(_ n: Int) -> CGFloat { CGFloat((rgba >> n) & 255) / 255 }
    return UIColor(red: component(24), green: component(16), blue: component(8), alpha: component(0))
}

@MainActor func hexOf(_ input: UIColor?) -> String {
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
    guard let input, input.getRed(&r, green: &g, blue: &b, alpha: &a) else { return "#00000000" }
    return "#" + [r, g, b, a].map { String(format: "%02x", Int((min(1, max(0, $0)) * 255).rounded())) }.joined()
}

func cleaned(_ text: String) -> String { text.split(whereSeparator: \.isWhitespace).joined(separator: " ") }

@MainActor func visibleSubviews(_ host: UIView) -> [UIView] {
    var views = [UIView]()
    func walk(_ parent: UIView) {
        for child in parent.subviews where !child.isHidden && child.alpha > 0.01 {
            if child.convert(child.bounds, to: host).intersects(host.bounds) { views.append(child) }
            walk(child)
        }
    }
    walk(host)
    return views
}

@MainActor func markerIn(_ host: UIView, matching target: JSONRow) throws -> JSONRow? {
    let rect = try frameOf(target["rect"])
    let text = cleaned(target["text"] as? String ?? "")
    let visible = visibleSubviews(host)
    let boxes = visible.filter { !($0 is UILabel || $0 is UIImageView || $0 is UIScrollView) }
    let labels = visible.compactMap { $0 as? UILabel }
    func distance(_ node: UIView) -> CGFloat {
        let observed = node.convert(node.bounds, to: host)
        return abs(rect.minX-observed.minX) + abs(rect.minY-observed.minY) +
            abs(rect.width-observed.width) + abs(rect.height-observed.height)
    }
    var matches = [(UIView, String, String)]()
    for box in boxes {
        let bounds = box.convert(box.bounds, to: host)
        guard bounds.width > 0, bounds.height > 0, distance(box) <= 8 else { continue }
        if text.isEmpty {
            guard hexOf(box.backgroundColor) == target["background"] as? String else { continue }
            matches.append((box, "", "#00000000"))
        } else {
            let inside = labels.filter {
                let intersection = $0.convert($0.bounds, to: host).intersection(bounds)
                return !intersection.isNull && intersection.width > 0 && intersection.height > 0
            }
            let words = inside.compactMap(\.text).map(cleaned).filter { !$0.isEmpty }
            let rendered = cleaned(words.joined(separator: " "))
            guard rendered == text, let label = inside.first else { continue }
            matches.append((box, rendered, hexOf(label.textColor)))
        }
    }
    if matches.isEmpty && !text.isEmpty {
        for label in labels where cleaned(label.text ?? "") == text && distance(label) <= 8 {
            matches.append((label, cleaned(label.text ?? ""), hexOf(label.textColor)))
        }
    }
    guard let (item, measured, foreground) = matches.min(by: { distance($0.0) < distance($1.0) }) else { return nil }
    return ["rect": rectValues(item.convert(item.bounds, to: host)), "text": measured,
            "color": foreground, "background": hexOf(item.backgroundColor)]
}

@MainActor final class NativeBoard: UIView {
    let peer: Peer
    private(set) var failure = false
    private(set) var activations = 0
    private(set) var scroller: UIScrollView?
    private let hit: CGRect
    private var showing: String?

    init(_ peer: Peer, frame: CGRect) throws {
        self.peer = peer
        guard let tap = peer.view["tap"] as? JSONRow else { throw ProbeError.preparation }
        hit = try frameOf(tap["rect"])
        super.init(frame: frame)
        backgroundColor = .white
        clipsToBounds = true
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(pressed(_:))))
        try show(peer.streaming ? "first" : "before")
    }
    required init?(coder: NSCoder) { nil }

    @objc private func pressed(_ gesture: UITapGestureRecognizer) {
        guard hit.contains(gesture.location(in: self)), showing == "before" else { return }
        activations += 1
        do {
            peer.post()
            try show("after")
        } catch { failure = true }
    }

    private func box(_ item: JSONRow, frame: CGRect, provenance: PaintOrigin?) throws -> UIView {
        let box = PaintedBox(frame: frame)
        box.provenance = provenance
        if provenance != nil { box.foreground = try colorOf(item["color"]) }
        box.backgroundColor = try colorOf(item["background"])
        box.layer.cornerRadius = CGFloat(truncating: item["radius"] as? NSNumber ?? 0)
        let borders = item["borders"] as? [JSONRow] ?? []
        for (edge, border) in borders.enumerated() where edge < 4 {
            let w = CGFloat(truncating: border["width"] as? NSNumber ?? 0)
            guard w > 0, border["style"] as? String != "none" else { continue }
            let line = CALayer()
            line.backgroundColor = try colorOf(border["color"]).cgColor
            let r = box.bounds
            switch edge {
            case 0: line.frame = CGRect(x: 0, y: 0, width: r.width, height: w)
            case 1: line.frame = CGRect(x: r.width-w, y: 0, width: w, height: r.height)
            case 2: line.frame = CGRect(x: 0, y: r.height-w, width: r.width, height: w)
            default: line.frame = CGRect(x: 0, y: 0, width: w, height: r.height)
            }
            box.layer.addSublayer(line)
        }
        return box
    }

    func show(_ name: String) throws {
        if name == showing { return }
        guard let frame = peer.view[name] as? JSONRow, let items = frame["items"] as? [JSONRow],
              !items.isEmpty else { throw ProbeError.preparation }
        let scroll = peer.view["scroll"] as? JSONRow
        let clip = try scroll.map { try frameOf($0["rect"]) }
        for child in subviews { child.removeFromSuperview() }
        for (index, item) in items.enumerated() {
            let source = peer.page == nil ? try PaintOrigin(item, at: index) : nil
            let r = try frameOf(item["rect"])
            if let clip, r.minY >= clip.minY && r.minX >= clip.minX && r.maxX <= clip.maxX { continue }
            let node: UIView
            switch item["kind"] as? String {
            case "text":
                let label = PaintedLabel(frame: r)
                label.provenance = source
                label.font = peer.fonts.font(item)
                label.textColor = try colorOf(item["color"])
                label.semanticContentAttribute = item["direction"] as? String == "rtl" ? .forceRightToLeft : .forceLeftToRight
                label.textAlignment = item["align"] as? String == "right" ? .right : .natural
                label.lineBreakMode = .byClipping
                let text = item["text"] as? String ?? ""
                if item["underline"] as? Bool == true {
                    label.attributedText = NSAttributedString(string: text, attributes: [.underlineStyle: NSUnderlineStyle.single.rawValue])
                } else { label.text = text }
                node = label
            case "box":
                node = try box(item, frame: r, provenance: source)
            case "image":
                guard let digest = item["sha256"] as? String,
                      let image = UIImage(data: try checkedBlob(digest,in:peer.assets)) else { throw ProbeError.preparation }
                let picture = UIImageView(frame: r)
                picture.image = image
                picture.contentMode = .scaleToFill
                node = picture
            default: throw ProbeError.protocolError
            }
            node.alpha = CGFloat(truncating: item["opacity"] as? NSNumber ?? 1)
            addSubview(node)
        }
        if let scroll, let clip, let rows = scroll["rows"] as? [JSONRow],
           let height = scroll["contentHeight"] as? NSNumber {
            let area = UIScrollView(frame: clip)
            area.contentInsetAdjustmentBehavior = .never
            area.contentSize = CGSize(width: clip.width, height: CGFloat(truncating: height))
            for row in rows {
                let stripe = UIView(frame: try frameOf(row["rect"]))
                stripe.backgroundColor = try colorOf(row["background"])
                area.addSubview(stripe)
            }
            addSubview(area)
            scroller = area
        }
        showing = name
    }
}
