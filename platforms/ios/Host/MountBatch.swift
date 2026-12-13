import CoreGraphics
import CoreText
import Foundation

/// An invalid transaction never changes the mounted revision or any native view.
public enum MountError: Error, Equatable, Sendable {
    case malformed
    case hierarchy
    case stale
    case disposed
}

enum ViewKind: UInt8, Sendable {
    case box = 1, text, image, editor, button, scroll
}

struct ViewProperties: Equatable, Sendable {
    var frame: CGRect?
    var background: UInt32?
    var text: String?
    var image: UInt64?
    var transform: CGAffineTransform?
    var clipping: UInt8?
    var font: ViewFont?
    var foreground: UInt32?
}
/// CTFont is immutable. Retain the face before the document thread releases
/// a retired registry or the next navigation replaces its family names.
struct ViewFont: Equatable, @unchecked Sendable {
    let revision: UInt64
    let family: String
    let size: CGFloat
    let face: CTFont
    let typography: DomportTypography?
    let locale: String?
    static func ==(lhs: ViewFont, rhs: ViewFont) -> Bool {
        lhs.revision == rhs.revision && lhs.family == rhs.family && lhs.size == rhs.size
            && lhs.typography == rhs.typography && lhs.locale == rhs.locale
    }
}

enum MountOperation: Sendable {
    case create(UInt64, ViewKind, ViewProperties)
    case insert(UInt64, parent: UInt64, index: Int)
    case update(UInt64, ViewProperties)
    case move(UInt64, parent: UInt64, index: Int)
    case remove(UInt64)
    case destroy(UInt64)
}

struct MountBatch: Sendable {
    let surface: UInt64
    let generation: UInt64
    let base: UInt64
    let revision: UInt64
    let operations: [MountOperation]

    /// Decode while the input is borrowed. No pointer into the buffer escapes.
    static func decode(_ data: Data, layout: Bool = false, fonts: Bool = false, clipping: Bool = false,
                       foreground: Bool = false, typography: Bool = false, language: Bool = false) throws -> Self {
        try data.withUnsafeBytes { bytes in
            guard !language || (typography && fonts) else { throw MountError.malformed }
            var cursor = Cursor(bytes: bytes, typography: typography, language: language)
            let expected: UInt32 = language ? 0x334D5044 : (typography ? 0x324D5044 : 0x314D5044)
            guard try cursor.read(UInt32.self) == expected else { throw MountError.malformed }
            let count = Int(try cursor.read(UInt32.self))
            let surface = try cursor.read(UInt64.self)
            let generation = try cursor.read(UInt64.self)
            let base = try cursor.read(UInt64.self)
            let revision = try cursor.read(UInt64.self)
            guard surface > 0, generation > 0, revision > base,
                  count > 0, count <= cursor.remaining / 9 else { throw MountError.malformed }
            var operations: [MountOperation] = []
            for _ in 0..<count {
                let tag = try cursor.read(UInt8.self)
                let id = try cursor.read(UInt64.self)
                guard id > 0 else { throw MountError.malformed }
                switch tag {
                case 1:
                    guard let kind = ViewKind(rawValue: try cursor.read(UInt8.self)) else {
                        throw MountError.malformed
                    }
                    let props = try cursor.properties(layout: layout, fonts: fonts, clipping: clipping, foreground: foreground)
                    if props.clipping != nil && kind != .box { throw MountError.malformed }
                    if let key = props.image, key == 0 || kind != .image { throw MountError.malformed }
                    if (props.font != nil || props.foreground != nil) && ![.text, .editor, .button].contains(kind) {
                        throw MountError.malformed
                    }
                    operations.append(.create(id, kind, props))
                case 2, 4:
                    let parent = try cursor.read(UInt64.self)
                    let index = Int(try cursor.read(UInt32.self))
                    guard parent > 0, parent != id else { throw MountError.hierarchy }
                    operations.append(tag == 2
                        ? .insert(id, parent: parent, index: index)
                        : .move(id, parent: parent, index: index))
                case 3: operations.append(.update(id, try cursor.properties(layout: layout, fonts: fonts,
                                                                           clipping: clipping, foreground: foreground)))
                case 5: operations.append(.remove(id))
                case 6: operations.append(.destroy(id))
                default: throw MountError.malformed
                }
            }
            guard cursor.remaining == 0 else { throw MountError.malformed }
            return Self(surface: surface, generation: generation, base: base,
                        revision: revision, operations: operations)
        }
    }
}

private struct Cursor {
    let bytes: UnsafeRawBufferPointer
    let typography: Bool
    let language: Bool
    var offset = 0
    var remaining: Int { bytes.count - offset }

    mutating func read<T: FixedWidthInteger>(_ type: T.Type) throws -> T {
        let length = MemoryLayout<T>.size
        guard remaining >= length else { throw MountError.malformed }
        let value = bytes.loadUnaligned(fromByteOffset: offset, as: type)
        offset += length
        return T(littleEndian: value)
    }

    mutating func languageTag() throws -> String {
        let length = Int(try read(UInt8.self))
        guard length > 0 else { return "" }
        guard length <= remaining else { throw MountError.malformed }
        let data = bytes[offset..<(offset + length)]
        for (index, part) in data.split(separator: 45, omittingEmptySubsequences: false).enumerated() {
            guard (1...8).contains(part.count), part.allSatisfy({ byte in
                (65...90).contains(byte) || (97...122).contains(byte) || (index > 0 && (48...57).contains(byte))
            }) else { throw MountError.malformed }
        }
        offset += length
        return String(decoding: data, as: UTF8.self)
    }

    mutating func coordinate() throws -> CGFloat {
        let value = Float(bitPattern: try read(UInt32.self))
        guard value.isFinite else { throw MountError.malformed }
        return CGFloat(value)
    }

    mutating func properties(layout: Bool, fonts: Bool, clipping: Bool, foreground: Bool) throws -> ViewProperties {
        let mask = try read(UInt8.self)
        let allowed: UInt8 = (layout ? 31 : 7) | (fonts ? 32 : 0) | (layout && clipping ? 64 : 0) | (foreground ? 128 : 0)
        guard mask & ~allowed == 0 else { throw MountError.malformed }
        var props = ViewProperties()
        if mask & 1 != 0 {
            let x = try coordinate()
            let y = try coordinate()
            let width = try coordinate()
            let height = try coordinate()
            guard width >= 0, height >= 0 else { throw MountError.malformed }
            props.frame = CGRect(x: x, y: y, width: width, height: height)
        }
        if mask & 2 != 0 { props.background = try read(UInt32.self) }
        if mask & 4 != 0 {
            let length = Int(try read(UInt32.self))
            guard length <= remaining,
                  let text = String(bytes: bytes[offset..<(offset + length)], encoding: .utf8)
            else { throw MountError.malformed }
            offset += length
            props.text = text
        }
        if mask & 8 != 0 {
            let key = try read(UInt64.self)
            guard key <= UInt64(Int64.max) else { throw MountError.malformed }
            props.image = key
        }
        if mask & 16 != 0 {
            props.transform = try CGAffineTransform(a: coordinate(), b: coordinate(), c: coordinate(),
                                                    d: coordinate(), tx: coordinate(), ty: coordinate())
        }
        if mask & 32 != 0 {
            let revision = try read(UInt64.self)
            let scope = UInt32(revision >> 32)
            let size = try coordinate()
            let length = Int(try read(UInt32.self))
            guard scope != 0 || (typography && revision == 0), (0...16384).contains(size), (1...4096).contains(length), length <= remaining,
                  let family = String(bytes: bytes[offset..<(offset + length)], encoding: .utf8),
                  !family.utf8.contains(0) else { throw MountError.malformed }
            offset += length
            var style: DomportTypography?
            if typography {
                guard let value = try DomportTypography(weight: read(UInt16.self), italic: read(UInt8.self))
                    else { throw MountError.malformed }
                style = value
            }
            let locale = language ? try languageTag() : nil
            let face: CTFont
            if UInt32(truncatingIfNeeded: revision) != 0 {
                guard let resolved = try DomportText.registeredFont(family: family, size: max(0.001, size), scope: scope,
                                                                    locale: locale ?? "", typography: style)
                    else { throw MountError.stale }
                face = resolved
            } else {
                face = try DomportText.resolvedFont(family: family, size: max(0.001, size), locale: locale ?? "", scope: 0,
                                                    typography: style)
            }
            props.font = ViewFont(revision: revision, family: family, size: size, face: face, typography: style, locale: locale)
        }
        if mask & 64 != 0 {
            let axes = try read(UInt8.self)
            guard axes <= 3 else { throw MountError.malformed }
            props.clipping = axes
        }
        if mask & 128 != 0 { props.foreground = try read(UInt32.self) }
        return props
    }
}
