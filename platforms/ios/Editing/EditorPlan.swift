import Foundation

/// UIKit and the DOM both express text positions as UTF-16 offsets.
struct EditorText: Equatable, Sendable {
    let value: String
    let selection: Range<Int>
    let marked: Range<Int>?

    // Swift String equality normalizes canonically equivalent Unicode.
    // A change from three Korean jamo to one syllable changes native offsets.
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.selection == rhs.selection && lhs.marked == rhs.marked &&
            lhs.value.utf8.elementsEqual(rhs.value.utf8)
    }
}

struct EditorPlan: Sendable {
    let surface, generation, revision: UInt64
    let rows: [Row]

    struct Row: Sendable {
        let view, command, through: UInt64
        let flags: UInt32
        let text: EditorText
        var focused: Bool { flags & 1 != 0 }
        var multiline: Bool { flags & 2 != 0 }
        var disabled: Bool { flags & 4 != 0 || flags & 64 == 0 }
        var readOnly: Bool { flags & 8 != 0 }
        var password: Bool { flags & 16 != 0 }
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
            func offset() throws -> Int { Int(try read(UInt32.self)) }
            guard try read(UInt32.self) == 0x31455044 else { throw MountError.malformed }
            let count = try offset()
            let surface = try read(UInt64.self)
            let generation = try read(UInt64.self)
            let revision = try read(UInt64.self)
            guard surface > 0, generation > 0, revision > 0, (1...16384).contains(count),
                  bytes.count - index >= count * 48 else { throw MountError.malformed }
            var rows: [Row] = []
            for _ in 0..<count {
                let id = try read(UInt64.self)
                let command = try read(UInt64.self)
                let through = try read(UInt64.self)
                let flags = try read(UInt32.self)
                let start = try offset(), end = try offset()
                let marked = try offset(), markedEnd = try offset()
                let length = try offset()
                let absent = marked == Int(UInt32.max) && markedEnd == marked
                guard id > 1, command > (rows.last?.command ?? 0), flags < 128,
                      length <= 1 << 20, length <= bytes.count - index,
                      let value = String(bytes: bytes[index..<(index + length)], encoding: .utf8),
                      start <= end, end <= value.utf16.count,
                      absent || (marked <= markedEnd && markedEnd <= value.utf16.count)
                else { throw MountError.malformed }
                index += length
                let text = EditorText(value: value, selection: start..<end,
                                      marked: absent ? nil : marked..<markedEnd)
                rows.append(Row(view: id, command: command, through: through, flags: flags, text: text))
            }
            guard index == bytes.count else { throw MountError.malformed }
            return Self(surface: surface, generation: generation, revision: revision, rows: rows)
        }
    }
}

enum EditIntent: UInt32, Sendable {
    case focus = 1, blur, selection, insert, composition, backspace, delete, paste, lineBreak, replace, undo, redo
}

struct NativeEdit: Sendable {
    let source: NativeTap
    let sequence, basedOn: UInt64
    let intent: EditIntent
    let text: EditorText
}

@MainActor protocol NativeEditorPort: AnyObject {
    func sendEdit(_ edit: NativeEdit)
}

/// Diagnostic metadata only. The application never receives editor contents,
/// passwords or clipboard bytes through a diagnostic callback.
public struct EditorObservation: Sendable {
    public let phase: String
    public let viewId, sequence, command: UInt64
    public let intent: UInt32
}
