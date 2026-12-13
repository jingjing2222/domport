import Foundation

/// Resolve the sign and dominant axis in the coordinate system of the
/// element declaring touch-action. Recheck every ancestor up to the nearest
/// scroller. Perpendicular local axes can describe the same finger motion.
struct PanIntent {
    private var singleAxis = false

    mutating func permit(action: UInt32, local: CGPoint) -> Bool {
        guard local.x.isFinite, local.y.isFinite, local != .zero else { return false }
        let horizontal = abs(local.x) > abs(local.y)
        let delta = horizontal ? local.x : local.y
        let direction: UInt32 = horizontal ? (delta < 0 ? 1 : 2) : (delta < 0 ? 4 : 8)
        guard action & direction != 0 else { return false }
        if action & 3 == 0 || action & 12 == 0 { singleAxis = true }
        return true
    }

    // A one-axis gesture stays locked to the chosen scroller's axis for
    // reversal and deceleration, regardless of which child restricted it.
    func axes(horizontal: Bool) -> UInt32 {
        singleAxis ? (horizontal ? 3 : 12) : 15
    }
}

/// Capture the intersected touch-action and overflow permissions at the
/// beginning of a pan. Reversing along an allowed axis is still possible.
/// A script may change the anchor independently of direct manipulation.
struct PanConstraint: Sendable {
    let horizontal: Bool
    let vertical: Bool
    var anchor: CGPoint

    init(action: UInt32, flags: UInt32, anchor: CGPoint) {
        horizontal = action & 3 != 0 && flags & 4 != 0
        vertical = action & 12 != 0 && flags & 8 != 0
        self.anchor = anchor
    }

    func projected(_ proposed: CGPoint) -> CGPoint {
        CGPoint(x: horizontal ? proposed.x : anchor.x,
                y: vertical ? proposed.y : anchor.y)
    }
}

/// A document-thread snapshot. Decode and validate it before the main actor
/// attaches scroll views or applies any programmatic offset.
struct InputPlan: Sendable {
    let surface, generation, revision, through: UInt64
    let rows: [UInt64: Row]

    struct Row: Sendable {
        let view, owner: UInt64
        let flags, action: UInt32
        let offset, client, extent, lower, upper, start, end, origin: CGPoint

        // A non-overflowing scroll container is already at both boundaries.
        // Its containment policy still applies without a UIScrollView.
        enum PanRoute { case outside, chain, contain, scroll }
        func route(horizontal: Bool, delta: CGFloat, offset: CGPoint) -> PanRoute {
            guard flags & (horizontal ? 1 : 2) != 0 else { return .outside }
            let limit = horizontal ? maxX : maxY
            let position = horizontal ? offset.x : offset.y
            if flags & (horizontal ? 4 : 8) != 0 && limit > 0 &&
                (delta < 0 ? position < limit : position > 0) { return .scroll }
            return flags & (horizontal ? 512 : 1024) != 0 ? .contain : .chain
        }

        var pinned: Bool { flags & 384 != 0 }
        var skipHit: Bool { flags & 64 != 0 }
        var maxX: CGFloat { flags & 1 == 0 ? 0 : max(0, extent.x - client.x) }
        var maxY: CGFloat { flags & 2 == 0 ? 0 : max(0, extent.y - client.y) }
        var scrolls: Bool { maxX > 0 || maxY > 0 }
        func correction(_ offset: CGPoint) -> CGPoint {
            if flags & 256 != 0 { return offset }
            func shift(_ delta: CGFloat, _ lower: CGFloat, _ upper: CGFloat,
                       _ start: CGFloat, _ end: CGFloat) -> CGFloat {
                min(upper, max(lower, max(delta + start, min(0, delta + end))))
            }
            return CGPoint(x: shift(offset.x, lower.x, upper.x, start.x, end.x),
                           y: shift(offset.y, lower.y, upper.y, start.y, end.y))
        }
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
            func pair() throws -> CGPoint {
                let x = Float(bitPattern: try read(UInt32.self))
                let y = Float(bitPattern: try read(UInt32.self))
                guard x.isFinite, y.isFinite else { throw MountError.malformed }
                return CGPoint(x: CGFloat(x), y: CGFloat(y))
            }
            guard try read(UInt32.self) == 0x32535044 else { throw MountError.malformed }
            let count = Int(try read(UInt32.self))
            let surface = try read(UInt64.self)
            let generation = try read(UInt64.self)
            let revision = try read(UInt64.self)
            let through = try read(UInt64.self)
            guard surface > 0, generation > 0, revision > 0, bytes.count - index == count * 88
            else { throw MountError.malformed }
            var rows: [UInt64: Row] = [:]
            for _ in 0..<count {
                let row = try Row(view: read(UInt64.self), owner: read(UInt64.self),
                                  flags: read(UInt32.self), action: read(UInt32.self),
                                  offset: pair(), client: pair(), extent: pair(), lower: pair(),
                                  upper: pair(), start: pair(), end: pair(), origin: pair())
                guard row.view > 0, row.view != row.owner, rows[row.view] == nil,
                      row.pinned == (row.owner > 0), row.flags <= 2047, row.action <= 31,
                      row.origin.x >= 0, row.origin.y >= 0,
                      row.offset.x >= 0, row.offset.y >= 0, row.client.x >= 0, row.client.y >= 0,
                      row.extent.x >= 0, row.extent.y >= 0, row.lower.x <= row.upper.x,
                      row.lower.y <= row.upper.y else { throw MountError.malformed }
                rows[row.view] = row
            }
            return Self(surface: surface, generation: generation, revision: revision, through: through, rows: rows)
        }
    }
}
