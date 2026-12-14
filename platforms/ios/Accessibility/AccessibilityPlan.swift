import Foundation

struct AccessibilityPlan: Sendable {
    let surface, generation, revision, sequence: UInt64
    let entries: [Entry]

    enum Role: UInt32, Sendable {
        case text = 1, heading, button, link, image, editor, checkbox, radio, toggle, slider
        case progress, group, list, item, status, scroll, tab, option, combobox, alert
    }
    enum Action: UInt32, Sendable {
        case activate = 1, focus = 2, increment = 4, decrement = 8, forward = 16, backward = 32
    }
    struct State: OptionSet, Sendable {
        let rawValue: UInt32
        static let disabled = Self(rawValue: 1), selected = Self(rawValue: 2)
        static let checked = Self(rawValue: 4), mixed = Self(rawValue: 8)
        static let expanded = Self(rawValue: 16), collapsed = Self(rawValue: 32)
        static let required = Self(rawValue: 64), readOnly = Self(rawValue: 128)
        static let secure = Self(rawValue: 256), multiline = Self(rawValue: 512)
        static let pressed = Self(rawValue: 1024), invalid = Self(rawValue: 2048)
        static let polite = Self(rawValue: 4096), assertive = Self(rawValue: 8192)
        static let current = Self(rawValue: 16384), focused = Self(rawValue: 32768)
    }
    struct Entry: Sendable {
        let node, view: UInt64
        let role: Role
        let state: State
        let actions: UInt32
        let name, value, hint: String
        let frame: CGRect
        let fragments: [CGRect]
        func permits(_ action: Action) -> Bool { actions & action.rawValue != 0 && !state.contains(.disabled) }
    }

    static func decode(_ data: Data) throws -> Self {
        try data.withUnsafeBytes { bytes in
            var index = 0
            func read<T: FixedWidthInteger>(_ type: T.Type) throws -> T {
                let size = MemoryLayout<T>.size
                guard bytes.count - index >= size else { throw MountError.malformed }
                defer { index += size }
                return T(littleEndian: bytes.loadUnaligned(fromByteOffset: index, as: type))
            }
            func number() throws -> UInt32 { try read(UInt32.self) }
            func coordinate() throws -> CGFloat {
                let n = Float(bitPattern: try number())
                guard n.isFinite else { throw MountError.malformed }
                return CGFloat(n)
            }
            func frame() throws -> CGRect {
                let rect = try CGRect(x: coordinate(), y: coordinate(), width: coordinate(), height: coordinate())
                guard rect.size.width > 0, rect.size.height > 0 else { throw MountError.malformed }
                return rect
            }
            func text(_ count: Int) throws -> String {
                guard count <= bytes.count - index,
                      let string = String(bytes: bytes[index..<(index + count)], encoding: .utf8) else {
                    throw MountError.malformed
                }
                index += count
                return string
            }
            guard try number() == 0x31415044 else { throw MountError.malformed }
            let count = Int(try number())
            let surface = try read(UInt64.self), generation = try read(UInt64.self)
            let revision = try read(UInt64.self), sequence = try read(UInt64.self)
            guard surface > 0, generation > 0, revision > 0, sequence > 0,
                  count <= 16_384, count * 60 <= bytes.count - index else { throw MountError.malformed }
            var entries: [Entry] = []
            var nodes = Set<UInt64>()
            for _ in 0..<count {
                let node = try read(UInt64.self), view = try read(UInt64.self)
                guard node > 0, nodes.insert(node).inserted, let role = Role(rawValue: try number()) else {
                    throw MountError.malformed
                }
                let state = State(rawValue: try number()), actions = try number()
                let parts = Int(try number()), rect = try frame()
                let first = Int(try number()), second = Int(try number()), third = Int(try number())
                guard state.rawValue <= 65535, actions < 64, parts <= 4096,
                      !state.contains(.secure) || second == 0 else { throw MountError.malformed }
                let name = try text(first), value = try text(second), hint = try text(third)
                let fragments = try (0..<parts).map { _ in try frame() }
                entries.append(Entry(node: node, view: view, role: role, state: state, actions: actions,
                                     name: name, value: value, hint: hint, frame: rect, fragments: fragments))
            }
            guard index == bytes.count else { throw MountError.malformed }
            return Self(surface: surface, generation: generation, revision: revision, sequence: sequence, entries: entries)
        }
    }
}

struct AccessibilityRequest: Sendable {
    let surface, generation, revision, sequence, node, monotonicNs: UInt64
    let action: AccessibilityPlan.Action
}

@MainActor protocol NativeAccessibilityPort: AnyObject {
    func sendAccessibility(_ request: AccessibilityRequest)
}

/// Exposes logical identity for diagnostics without duplicating accessible
/// text. Query UIAccessibility on the named surface for the actual properties.
public struct AccessibilityObservation: Sendable {
    public let phase: String
    public let sequence, node, view: UInt64
    public let action: UInt32
}
