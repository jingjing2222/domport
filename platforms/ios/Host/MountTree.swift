import CoreGraphics
import CoreText
import Foundation

/// Keep topology and unrounded CSS frames, never a second DOM. The temporary
/// dictionary contains only nodes touched by this transaction.
struct MountTree {
    // A text-only update needs the last accepted face. Do not resolve a
    // family again against a registry that may have changed since decode.
    struct TextStyle {
        let face: CTFont
        let typography: DomportTypography
        let locale: String?

        init?(_ font: ViewFont?) {
            guard let font, let typography = font.typography,
                  font.locale != nil || UInt32(truncatingIfNeeded: font.revision) == 0 else { return nil }
            self.face = font.face
            self.typography = typography
            self.locale = font.locale
        }

        func attributed(_ text: String) -> NSAttributedString? {
            guard let locale, !locale.isEmpty else {
                return typography.attributed(text, face: face)
            }
            let attributes: [NSAttributedString.Key: Any] = [
                NSAttributedString.Key(kCTFontAttributeName as String): face,
                NSAttributedString.Key(kCTLanguageAttributeName as String): locale
            ]
            return typography.attributed(text, face: face, attributes: attributes)
                ?? NSAttributedString(string: text, attributes: attributes)
        }
    }

    struct Node {
        var kind: ViewKind = .box
        var parent: UInt64?
        var children: [UInt64] = []
        var frame: CGRect = .zero
        var style: TextStyle?
    }

    private(set) var nodes: [UInt64: Node] = [1: Node()]
    private(set) var revision: UInt64 = 0

    mutating func accept(_ batch: MountBatch, surface: UInt64, generation: UInt64) throws {
        guard batch.surface == surface, batch.generation == generation,
              batch.base == revision, batch.revision > revision else { throw MountError.stale }
        var staged: [UInt64: Node] = [:]
        var removed = Set<UInt64>()

        func find(_ id: UInt64) -> Node? {
            if removed.contains(id) { return nil }
            return staged[id] ?? nodes[id]
        }
        func require(_ id: UInt64) throws -> Node {
            guard let node = find(id) else { throw MountError.hierarchy }
            return node
        }
        func detach(_ id: UInt64) throws {
            var node = try require(id)
            guard let parent = node.parent else { throw MountError.hierarchy }
            if staged[parent] == nil { staged[parent] = try require(parent) }
            guard let index = staged[parent]?.children.firstIndex(of: id) else { throw MountError.hierarchy }
            staged[parent]?.children.remove(at: index)
            node.parent = nil
            staged[id] = node
        }
        for operation in batch.operations {
            switch operation {
            case let .create(id, kind, props):
                // A DOM node can reappear after a committed destroy. Never
                // recycle its native ID while the current batch is in flight.
                guard id > 1, !removed.contains(id), find(id) == nil else { throw MountError.hierarchy }
                guard props.clipping == nil || kind == .box else { throw MountError.malformed }
                guard props.image == nil || (kind == .image && props.image != 0) else { throw MountError.malformed }
                guard (props.font == nil && props.foreground == nil) || [.text, .editor, .button].contains(kind)
                    else { throw MountError.malformed }
                staged[id] = Node(kind: kind, frame: props.frame ?? .zero, style: TextStyle(props.font))
            case let .update(id, props):
                var node = try require(id)
                guard props.clipping == nil || node.kind == .box else { throw MountError.malformed }
                guard props.image == nil || node.kind == .image else { throw MountError.malformed }
                guard (props.font == nil && props.foreground == nil) || [.text, .editor, .button].contains(node.kind)
                    else { throw MountError.malformed }
                if let frame = props.frame { node.frame = frame }
                if let font = props.font { node.style = TextStyle(font) }
                staged[id] = node
            case let .insert(id, parent, index), let .move(id, parent, index):
                guard id != 1 else { throw MountError.hierarchy }
                if case .move = operation { try detach(id) }
                var node = try require(id)
                if staged[parent] == nil { staged[parent] = try require(parent) }
                guard node.parent == nil, index >= 0, index <= staged[parent]!.children.count else {
                    throw MountError.hierarchy
                }
                var ancestor: UInt64? = parent
                while let current = ancestor {
                    guard current != id else { throw MountError.hierarchy }
                    ancestor = try require(current).parent
                }
                staged[parent]!.children.insert(id, at: index)
                node.parent = parent
                staged[id] = node
            case let .remove(id):
                try detach(id)
            case let .destroy(id):
                let node = try require(id)
                guard id != 1, node.parent == nil, node.children.isEmpty else {
                    throw MountError.hierarchy
                }
                staged.removeValue(forKey: id)
                removed.insert(id)
            }
        }
        for id in removed { nodes.removeValue(forKey: id) }
        for (id, node) in staged { nodes[id] = node }
        revision = batch.revision
    }

    /// Round absolute edges before converting the result into parent coordinates.
    static func aligned(_ frame: CGRect, parent: CGPoint, scale: CGFloat) -> CGRect {
        func edge(_ value: CGFloat) -> CGFloat { (value * scale).rounded(.toNearestOrAwayFromZero) }
        let left = edge(parent.x + frame.minX)
        let top = edge(parent.y + frame.minY)
        return CGRect(x: (left - edge(parent.x)) / scale, y: (top - edge(parent.y)) / scale,
                      width: (edge(parent.x + frame.maxX) - left) / scale,
                      height: (edge(parent.y + frame.maxY) - top) / scale)
    }
}
