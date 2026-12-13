// The flat UIKit peer retains provenance per actually drawn object. In
// particular, a list label and text inside an embedded document still paint
// but do not contribute to the enclosing HTML element's innerText.
struct PaintOrigin {
    let number: UInt64
    let tag: String
    let id: String
    let frameDepth: Int
    let generated: Bool
    let owner: Bool
    let root: Bool

    init(_ item: JSONRow, at index: Int) throws {
        guard let tag = item["tag"] as? String, !tag.isEmpty, let id = item["id"] as? String,
              let depth = item["frameDepth"] as? Int, depth >= 0, let member = item["owner"] as? Bool
        else { throw ProbeError.protocolError }
        number = UInt64(index + 1)
        self.tag = tag
        self.id = id
        frameDepth = depth
        generated = item["marker"] as? Bool == true
        owner = member
        root = item["ownerRoot"] as? Bool == true
        guard !root || (owner && item["kind"] as? String == "box"),
              !owner || (frameDepth == 0 && !generated) else { throw ProbeError.protocolError }
    }
}

@MainActor final class PaintedBox: UIView {
    var provenance: PaintOrigin?
    var foreground: UIColor?
}

@MainActor final class PaintedLabel: UILabel {
    var provenance: PaintOrigin?
}

// Require an attached, nonempty intersection with every clipping ancestor.
// A detached label with the right text can never satisfy a screen reading.
@MainActor private func visibleRect(_ item: UIView, in host: UIView) -> CGRect? {
    guard host.window != nil, item.isDescendant(of: host) else { return nil }
    var r = item.convert(item.bounds, to: host).intersection(host.bounds)
    var node: UIView? = item
    while let view = node {
        guard !view.isHidden, view.alpha > 0.01 else { return nil }
        if view.clipsToBounds { r = r.intersection(view.convert(view.bounds, to: host)) }
        if view === host { break }
        node = view.superview
    }
    return r.isNull || r.isEmpty ? nil : r
}

@MainActor private struct RegionReading {
    let host: UIView
    let root: UIView
    let bounds: CGRect
    let foreground: String
    var element: JSONRow
    var labels = [JSONRow]()
    var identities = Set<UInt64>()

    init?(_ host: UIView, root: UIView, id: String, tag: String, view: UInt64,
          foreground: String, target: JSONRow) {
        guard visibleRect(root, in: host) != nil, view > 0, tag == target["tag"] as? String,
              id == target["id"] as? String, let selector = target["selector"] as? String else { return nil }
        self.host = host
        self.root = root
        self.foreground = foreground
        bounds = root.convert(root.bounds, to: host)
        element = ["selector": selector, "id": id, "tag": tag, "view": String(view)]
    }

    mutating func append(_ label: UILabel, id: UInt64, owner: Bool, depth: Int, marker: Bool,
                         expected: String? = nil) -> Bool {
        guard id > 0, identities.insert(id).inserted, depth >= 0,
              owner == (depth == 0 && !marker), let rendered = label.text.map(cleaned),
              expected.map({ cleaned($0) == rendered }) ?? true,
              let visible = visibleRect(label, in: host), !visible.intersection(bounds).isEmpty else { return false }
        if rendered.isEmpty { return true }
        labels.append(["view": String(id), "text": rendered, "color": hexOf(label.textColor), "rect": rectValues(visible),
                       "owner": owner, "frameDepth": depth, "marker": marker])
        return true
    }

    func finish(_ hostName: String) -> JSONRow? {
        let members = labels.filter { $0["owner"] as? Bool == true }
        let text = cleaned(members.compactMap { $0["text"] as? String }.joined(separator: " "))
        // A container's first child may be a link with a different color.
        // Require the declared foreground on at least one real, visible run.
        guard !text.isEmpty, members.contains(where: {
            $0["color"] as? String == foreground && !($0["text"] as? String ?? "").isEmpty
        }) else { return nil }
        return ["rect": rectValues(bounds), "text": text, "background": hexOf(root.backgroundColor),
                "color": foreground, "scope": ["host": hostName, "element": element, "labels": labels] as JSONRow]
    }
}

@MainActor func boardMarker(_ board: NativeBoard, _ target: JSONRow, tap: Bool) throws -> JSONRow? {
    let expected = try frameOf(target["rect"])
    let views = visibleSubviews(board)
    let candidates = views.compactMap { $0 as? PaintedBox }.filter { box in
        guard let item = box.provenance, item.frameDepth == 0 else { return false }
        if !tap { return item.root }
        let rect = box.convert(box.bounds, to: board)
        return item.tag == target["tag"] as? String && item.id == target["id"] as? String &&
            zip(rectValues(rect), rectValues(expected)).allSatisfy { abs($0 - $1) <= 1 }
    }
    guard candidates.count == 1, let box = candidates.first, let item = box.provenance,
          var result = RegionReading(board, root: box, id: item.id, tag: item.tag, view: item.number,
                                     foreground: hexOf(box.foreground), target: target) else { return nil }
    for label in views.compactMap({ $0 as? PaintedLabel }) {
        guard let source = label.provenance else { return nil }
        if tap {
            guard source.tag == item.tag, source.id == item.id, source.frameDepth == 0, !source.generated,
                  let r = visibleRect(label, in: board), !r.intersection(result.bounds).isEmpty else { continue }
        } else if !source.owner {
            guard source.frameDepth > 0 || source.generated, let r = visibleRect(label, in: board),
                  !r.intersection(result.bounds).isEmpty else { continue }
        }
        guard result.append(label, id: source.number, owner: tap || source.owner, depth: source.frameDepth,
                            marker: source.generated) else { return nil }
    }
    return result.finish("native")
}

// This diagnostic lookup is only a mapping from DOM ownership to UIKit IDs.
// Every label, title, color and coordinate below comes from the mounted views.
// A new commit or revision invalidates the mapping, including while awaiting it.
@MainActor final class MountedMarker {
    private(set) var fault = "waiting"
    private(set) var details = JSONRow()

    // Capture layout diagnostics only after the deadline. Never use this
    // traversal to select a marker, synthesize success or alter the clock.
    func geometry(_ host: DomportView, reading: JSONRow) -> [JSONRow]? {
        guard let scope = reading["scope"] as? JSONRow,
              let info = scope["element"] as? JSONRow, let labels = scope["labels"] as? [JSONRow],
              let key = info["view"] as? String, let number = UInt64(key),
              let root = host.mountedView(id: number),
              info["generation"] as? UInt64 == host.generation,
              info["revision"] as? UInt64 == host.revision else { return nil }
        var sources = [ObjectIdentifier: JSONRow]()
        for label in labels {
            if let id = label["view"] as? String, let number = UInt64(id),
               let view = host.mountedView(id: number), let rect = label["rect"],
               let text = label["text"] as? String {
                sources[ObjectIdentifier(view)] = ["view": id, "labelRect": rect,
                                                   "textSHA256": fingerprint(Data(text.utf8))]
            }
        }
        var rows = [JSONRow]()
        var stack = [(root, -1)]
        while let (view, parent) = stack.popLast(), rows.count < 256 {
            let index = rows.count
            var row = sources[ObjectIdentifier(view)] ?? JSONRow()
            row["parent"] = parent
            row["rect"] = rectValues(view.convert(view.bounds, to: host))
            switch view {
            case is UIButton: row["kind"] = "button"
            case is UILabel: row["kind"] = "label"
            case is UIImageView: row["kind"] = "image"
            case is UITextInput: row["kind"] = "editor"
            default:
                row["kind"] = "box"
                for child in view.subviews.reversed() { stack.append((child, index)) }
            }
            rows.append(row)
        }
        return rows
    }

    func read(_ host: DomportView, _ runtime: DomportDocumentRuntime, _ target: JSONRow) async throws -> JSONRow? {
        guard let selector = target["selector"] as? String else { throw ProbeError.protocolError }
        let generation = host.generation, revision = host.revision
        fault = "document"
        guard let bytes = try await runtime.sceneObservation(generation: generation, revision: revision,
                                                            selector: selector) else { return nil }
        fault = "revision"
        guard host.generation == generation, host.revision == revision else { return nil }
        guard let snapshot = try JSONSerialization.jsonObject(with: bytes) as? JSONRow,
              snapshot["selector"] as? String == selector, snapshot["generation"] as? UInt64 == generation,
              snapshot["revision"] as? UInt64 == revision, let info = snapshot["element"] as? JSONRow,
              let key = info["view"] as? UInt64, let tag = info["tag"] as? String, let id = info["id"] as? String,
              let color = info["color"] as? String, let content = snapshot["content"] as? [JSONRow],
              let extra = snapshot["extras"] as? [JSONRow] else { throw ProbeError.protocolError }
        let resolved = try frameOf(info["rect"])
        details = ["generation": generation, "revision": revision, "frame": rectValues(resolved),
                   "count": content.count, "extra": extra.count]
        fault = "element"
        guard let root = host.mountedView(id: key),
              var result = RegionReading(host, root: root, id: id, tag: tag, view: key, foreground: color, target: target)
        else { return nil }
        details["mounted"] = rectValues(result.bounds)
        details["foreground"] = color
        details["background"] = hexOf(root.backgroundColor)
        fault = "geometry"
        guard zip(rectValues(result.bounds), rectValues(resolved)).allSatisfy({ abs($0-$1) <= 1 }),
              hexOf(root.backgroundColor) == info["background"] as? String else { return nil }
        result.element["generation"] = generation
        result.element["revision"] = revision
        result.element["layout"] = rectValues(resolved)
        var observed = Set<ObjectIdentifier>()
        for (rows, owner) in [(content,true),(extra,false)] {
            for row in rows {
                guard let view = row["view"] as? UInt64, let text = row["text"] as? String else {
                    throw ProbeError.protocolError
                }
                fault = "subtree"
                guard let object = host.mountedView(id: view) else { return nil }
                let descendant = object === root || object.isDescendant(of: root)
                if !owner && !descendant { continue }
                guard descendant else { return nil }
                let label: UILabel
                fault = "widget"
                if let button = object as? UIButton, !owner || row["kind"] as? String == "control",
                   let title = button.titleLabel, cleaned(title.text ?? "") == cleaned(button.currentTitle ?? "") {
                    label = title
                } else if let textView = object as? UILabel, !owner || row["kind"] as? String == "text" {
                    label = textView
                } else { return nil }
                if cleaned(text).isEmpty && cleaned(label.text ?? "").isEmpty { continue }
                if !owner, visibleRect(label, in: host)?.intersects(result.bounds) != true { continue }
                fault = "label"
                details["label"] = String(view)
                details["labelRect"] = rectValues(label.convert(label.bounds, to: host))
                guard observed.insert(ObjectIdentifier(label)).inserted,
                      result.append(label, id: view, owner: owner, depth: row["frameDepth"] as? Int ?? 0,
                                    marker: row["marker"] as? Bool == true, expected: text) else { return nil }
            }
        }
        // A matching subset is insufficient. Reject extra visible text from a
        // stale mount, even if the declared labels happened to match.
        fault = "unaccounted"
        for case let label as UILabel in visibleSubviews(root) where !cleaned(label.text ?? "").isEmpty {
            guard visibleRect(label, in: host)?.intersects(result.bounds) == true else { continue }
            guard observed.contains(ObjectIdentifier(label)) else { return nil }
        }
        fault = "foreground"
        guard let measured = result.finish("domport") else { return nil }
        fault = "comparison"
        details["textSHA256"] = fingerprint(Data((measured["text"] as? String ?? "").utf8))
        return measured
    }
}
