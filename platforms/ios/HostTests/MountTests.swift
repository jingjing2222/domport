import CoreGraphics
import CoreText
import Foundation
import Testing
@testable import Domport
#if canImport(UIKit)
import UIKit
#endif

// Build independent transactions in addition to replaying the Rust fixtures.
private func le<T: FixedWidthInteger>(_ value: T) -> Data {
    withUnsafeBytes(of: value.littleEndian) { Data($0) }
}
private func packet(_ ops: [Data], surface: UInt64 = 7, generation: UInt64 = 1,
                    base: UInt64 = 0) -> Data {
    var bytes = Data("DPM1".utf8)
    bytes += le(UInt32(ops.count))
    for field in [surface, generation, base, base + 1] { bytes += le(field) }
    for op in ops { bytes += op }
    return bytes
}
private func op(_ tag: UInt8, _ id: UInt64) -> Data { Data([tag]) + le(id) }
private func insert(_ id: UInt64, _ parent: UInt64, _ index: UInt32, move: Bool = false) -> Data {
    op(move ? 4 : 2, id) + le(parent) + le(index)
}
private func frame(_ x: Float, _ y: Float, _ width: Float, _ height: Float) -> Data {
    [x, y, width, height].reduce(into: Data()) { $0 += le($1.bitPattern) }
}
private func create(_ id: UInt64, _ kind: UInt8 = 1) -> Data { op(1, id) + Data([kind, 0]) }
private func text(_ id: UInt64, _ value: String) -> Data {
    let data = Data(value.utf8)
    return op(3, id) + Data([4]) + le(UInt32(data.count)) + data
}
private func first() -> Data {
    var box = op(1, 2) + Data([1, 3])
    box += frame(0, 0, 300, 48)
    box += le(UInt32(65535))
    return packet([box, insert(2, 1, 0)])
}
private func second() -> Data { packet([op(3, 2) + Data([1]) + frame(0, 0, 200, 48)], base: 1) }
private func third() -> Data { packet([op(5, 2), op(6, 2)], base: 2) }

#if os(macOS)
@Test func binaryFixturesRemainIdentical() throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../contracts/fixtures")
    for (index, expected) in [first(), second(), third()].enumerated() {
        let actual = try Data(contentsOf: root.appendingPathComponent("mount-\(index + 1).bin"))
        #expect(actual == expected)
    }
}
#endif

@Test func rejectsMalformedPacketsAndEveryTruncation() throws {
    let data = first()
    for length in 0..<data.count {
        #expect(throws: MountError.self) { try MountBatch.decode(data.prefix(length)) }
    }
    var broken = data
    broken[0] = 0
    var hugeCount = data
    hugeCount.replaceSubrange(4..<8, with: le(UInt32.max))
    var backward = data
    backward.replaceSubrange(24..<32, with: le(UInt64(2)))
    var zero = data
    zero.replaceSubrange(32..<40, with: le(UInt64(0)))
    let invalid: [Data] = [
        data + Data([1]), broken, hugeCount, backward, zero, packet([]),
        packet([create(2)], surface: 0), packet([create(2)], generation: 0),
        packet([create(0)]), packet([create(2, 7)]), packet([op(0, 1)]),
        packet([insert(3, 3, 0)]), packet([insert(3, 0, 0)]),
        packet([op(3, 2) + Data([0x80])]),
        packet([op(3, 2) + Data([4]) + le(UInt32.max)]),
        packet([op(3, 2) + Data([4, 2, 0, 0, 0, 0xc0, 0x80])]),
        packet([op(3, 2) + Data([1]) + frame(0, 0, -1, 1)]),
        packet([op(3, 2) + Data([1]) + frame(0, 0, 1, -1)]),
        packet([op(3, 2) + Data([1]) + frame(.infinity, 0, 1, 1)]),
        packet([op(3, 2) + Data([1]) + frame(0, .nan, 1, 1)])
    ]
    for bad in invalid { #expect(throws: MountError.self) { try MountBatch.decode(bad) } }
}

@Test func foregroundRequiresASeparateOptInAndTextBearingViews() throws {
    for kind in UInt8(1)...6 {
        let bytes = packet([op(1, 2) + Data([kind, 128]) + le(UInt32(0x3152ae80))])
        #expect(throws: MountError.self) { try MountBatch.decode(bytes, layout: true, fonts: true, clipping: true) }
        if [2, 4, 5].contains(kind) {
            let batch = try MountBatch.decode(bytes, foreground: true)
            guard case let .create(_, _, props) = batch.operations.first else {
                Issue.record("missing text view")
                return
            }
            #expect(props.foreground == 0x3152ae80)
        } else {
            #expect(throws: MountError.self) { try MountBatch.decode(bytes, foreground: true) }
        }
        #expect(throws: MountError.self) { try MountBatch.decode(bytes.dropLast(), foreground: true) }
    }
}

@Test func fontNegotiationRejectsStaleOrMalformedFaces() throws {
    func font(_ kind: UInt8 = 2, revision: UInt64 = 7 << 32, size: Float = 19,
              family: Data = Data("serif".utf8)) -> Data {
        var bytes = op(1, 2) + Data([kind, 32])
        bytes += le(revision) + le(size.bitPattern)
        bytes += le(UInt32(family.count)) + family
        return packet([bytes])
    }
    let valid = font()
    #expect(throws: MountError.self) { try MountBatch.decode(valid, layout: true) }
    let batch = try MountBatch.decode(valid, layout: true, fonts: true)
    guard case let .create(_, _, props) = batch.operations.first else {
        Issue.record("expected a text creation")
        return
    }
    #expect(props.font?.family == "serif")
    #expect(props.font?.size == 19)
    for length in 0..<valid.count {
        #expect(throws: MountError.self) { try MountBatch.decode(valid.prefix(length), fonts: true) }
    }
    for bad in [font(1), font(revision: 0), font(revision: (7 << 32) + 1),
                font(size: .nan), font(size: -1), font(size: .infinity),
                font(family: Data([255])), font(family: Data(count: 4097)), font(family: Data([0]))] {
        #expect(throws: MountError.self) { try MountBatch.decode(bad, fonts: true) }
    }
}

private func styledFace(_ weight: UInt16, italic: UInt8 = 0, family: String = "system-ui",
                        revision: UInt64 = 0) -> Data {
    let data = Data(family.utf8)
    var bytes = le(revision) + le(Float(20).bitPattern)
    bytes += le(UInt32(data.count)) + data
    bytes += le(weight) + Data([italic])
    return bytes
}

private func typographyPacket(_ ops: [Data], base: UInt64 = 0) -> Data {
    var bytes = packet(ops, base: base)
    bytes[3] = 0x32
    return bytes
}

private func measurementRequest(_ weight: UInt16?, italic: UInt8 = 0, family: String = "system-ui",
                                size: Float = 20, text: String = "Search walks") -> Data {
    var bytes = Data((weight == nil ? "DPT1" : "DPT2").utf8)
    bytes += le(UInt64(0)) + le(size.bitPattern) + le(Float(1000).bitPattern) + le(UInt32(0))
    if let weight { bytes += le(weight) + Data([italic]) }
    for item in [family, "en", text] { bytes += le(UInt32(item.utf8.count)) + Data(item.utf8) }
    bytes += le(UInt32(text.count))
    var end: UInt32 = 0
    for cluster in text {
        end += UInt32(String(cluster).utf16.count)
        bytes += le(end)
    }
    return bytes
}

private func measuredWidth(_ weight: UInt16) throws -> CGFloat {
    let reply = try DomportText.measure(measurementRequest(weight))
    #expect(reply.prefix(4) == Data("DPL2".utf8))
    let value = reply.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 24, as: UInt32.self) }
    return CGFloat(Float(bitPattern: UInt32(littleEndian: value)))
}

#if os(iOS)
@Test func cssScriptFallbackAndWordAdvancesMatchMobileWebKit() throws {
    // WKWebView Range, normal line box and inline marker on the pinned
    // simulator at 16 CSS pixels. Include kerning on both sides of a space,
    // combining marks and a joiner missing from the primary font.
    let cases: [(String, String, UInt16, Float, Float, Float)] = [
        ("Times New Roman", "A T", 400, 24.445312, 20, 15),
        ("Arial", "Hello, Test", 400, 74.695312, 20, 15),
        ("system-ui", "AV-AV", 400, 46.296875, 20, 16),
        ("serif", "مرحبا", 400, 31.341772, 24, 16),
        ("serif", "A語ب", 400, 35.629768, 24, 16),
        ("serif", "نَحْنُ فِي", 700, 51.059677, 24, 16),
        ("system-ui", "עברית ABC", 700, 83.121094, 20, 16),
        ("Georgia", "A\u{200d}BC", 400, 31.46875, 19, 15)
    ]
    for (family, sample, weight, width, line, baseline) in cases {
        let request = measurementRequest(weight, family: family, size: 16, text: sample)
        let bytes = try DomportText.measure(request)
        func read(_ offset: Int) -> Float {
            let word = bytes.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self) }
            return Float(bitPattern: UInt32(littleEndian: word))
        }
        #expect(abs(read(24) - width) < 0.01, "\(family) \(sample)")
        #expect(read(28) == line)
        #expect(read(32) == baseline)
    }
}

@Test func cssFontSpanAndLineMetricsRemainDistinct() throws {
    func metrics(_ family: String, _ size: Float, _ weight: UInt16, _ text: String) throws -> [Float] {
        let request = measurementRequest(weight, family: family, size: size, text: text)
        let bytes = try DomportText.measure(request)
        try #require(bytes.prefix(4) == Data("DPL2".utf8) && bytes.count >= 44)
        return [28, 32, 36, 40].map { offset in
            let bits = bytes.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self) }
            return Float(bitPattern: UInt32(littleEndian: bits))
        }
    }
    // Mobile WebKit normal line height, baseline, top and bottom insets.
    // The two fallback faces enlarge different sides of the line box.
    #expect(try metrics("serif", 16, 400, "Ridge") == [20, 15, 0, 1])
    #expect(try metrics("Times", 32, 700, "Hill walks") == [38, 30, 1, 1])
    #expect(try metrics("sans-serif", 16, 400, "Ridge") == [20, 16, 0, 0])
    #expect(try metrics("Georgia", 16, 400, "가나다") == [20, 15, 0, 1])
    #expect(try metrics("Georgia", 16, 400, "A語ب") == [24, 16, 1, 4])
    #expect(try metrics("serif", 16, 400, "A🙂") == [27, 20, 5, 3])

    // Legacy DPT1 callers still receive fractional Core Text bounds and
    // the unextended cluster count at byte 36.
    let legacy = try DomportText.measure(measurementRequest(nil, family: "serif", size: 16, text: "Ridge"))
    #expect(legacy.prefix(4) == Data("DPL1".utf8))
    let height = legacy.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 28, as: UInt32.self) }
    let clusters = legacy.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 36, as: UInt32.self) }
    #expect(abs(Float(bitPattern: UInt32(littleEndian: height)) - 18.3984375) < 0.001)
    #expect(UInt32(littleEndian: clusters) == 5)
}
#endif

private func fontAdvance(_ font: CTFont) -> CGFloat {
    let text = NSAttributedString(string: "Search walks",
                                  attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font])
    return CGFloat(CTLineGetTypographicBounds(CTLineCreateWithAttributedString(text), nil, nil, nil))
}

private func languagePacket(_ ops: [Data], base: UInt64 = 0) -> Data {
    var bytes = packet(ops, base: base)
    bytes[3] = 0x33
    return bytes
}

private func languageFace(_ language: String, weight: UInt16 = 400) -> Data {
    let tag = Data(language.utf8)
    return styledFace(weight) + Data([UInt8(tag.count)]) + tag
}

@Test func languageRequiresDPM3AndSurvivesIndependentPatches() throws {
    func decode(_ data: Data) throws -> MountBatch {
        try MountBatch.decode(data, fonts: true, foreground: true, typography: true, language: true)
    }
    let create = op(1, 2) + Data([2, 160])
    let color = le(UInt32(0x123456ff))
    func first(_ tag: String) -> Data {
        languagePacket([create + languageFace(tag) + color, insert(2, 1, 0)])
    }
    let full = first("ko-KR")
    let onlyText = languagePacket([text(2, "plain")])
    #expect(throws: MountError.self) { try MountBatch.decode(onlyText, fonts: true, language: true) }
    #expect(throws: MountError.self) { try MountBatch.decode(onlyText, fonts: true, typography: true) }
    #expect(throws: MountError.self) { try decode(typographyPacket([text(2, "plain")])) }
    _ = try decode(onlyText)
    #expect(throws: MountError.self) { try MountBatch.decode(full, fonts: true, foreground: true, typography: true) }
    #expect(throws: MountError.self) { try MountBatch.decode(full, fonts: true, foreground: true, language: true) }
    #expect(throws: MountError.self) { try decode(typographyPacket([create + styledFace(400) + color])) }
    #expect(throws: MountError.self) { try decode(packet([text(2, "legacy")])) }
    for end in 0..<full.count {
        #expect(throws: MountError.self) { try decode(full.prefix(end)) }
    }
    for tag in ["ko-", "-ko", "ko--KR", "1ko", "ko_KR", "한", "ko\0", "ko-123456789"] {
        #expect(throws: MountError.self) { try decode(first(tag)) }
    }
    for tag in ["", "ko-KR", "es-419", "zh-Hant-TW", "eng" + String(repeating: "-ab", count: 84)] {
        let batch = try decode(first(tag))
        guard case let .create(_, _, props) = batch.operations.first else { throw MountError.malformed }
        #expect(props.foreground == 0x123456ff)
        #expect(props.font?.locale == tag)
    }
    var tree = MountTree()
    func accept(_ bytes: Data) throws {
        try tree.accept(decode(bytes), surface: 7, generation: 1)
    }
    try accept(full)
    try accept(languagePacket([text(2, "漢")], base: 1))
    let style = try #require(tree.nodes[2]?.style)
    #expect(style.locale == "ko-KR")
    let key = NSAttributedString.Key(kCTLanguageAttributeName as String)
    let run = try #require(style.attributed("漢"))
    #expect(run.attribute(key, at: 0, effectiveRange: nil) as? String == "ko-KR")
    let update = op(3, 2) + Data([32])
    let bad = languagePacket([update + languageFace("ja"), update + styledFace(400) + Data([2, 106])], base: 2)
    #expect(throws: MountError.self) { try accept(bad) }
    #expect(tree.revision == 2)
    #expect(tree.nodes[2]?.style?.locale == "ko-KR")
    try accept(languagePacket([update + languageFace("")], base: 2))
    #expect(tree.nodes[2]?.style?.locale == "")
    try accept(languagePacket([update + languageFace("ja")], base: 3))
    #expect(tree.nodes[2]?.style?.locale == "ja")
}

@Test func typographyRequiresItsOwnVersionAndValidStyleBytes() throws {
    func mounted(_ data: Data) throws -> ViewFont {
        let bytes = typographyPacket([op(1, 2) + Data([2, 32]) + data])
        #expect(throws: MountError.self) { try MountBatch.decode(bytes, fonts: true) }
        let batch = try MountBatch.decode(bytes, fonts: true, typography: true)
        guard case let .create(_, _, props) = batch.operations.first, let font = props.font else {
            throw MountError.malformed
        }
        return font
    }
    let old = try DomportText.measure(measurementRequest(nil))
    #expect(old.prefix(4) == Data("DPL1".utf8))
    #expect(throws: MountError.self) { try MountBatch.decode(first(), fonts: true, typography: true) }
    let legacy = packet([op(1, 2) + Data([2, 32]) + styledFace(400).dropLast(3)])
    #expect(throws: MountError.self) { try MountBatch.decode(legacy, fonts: true) }
    let exact = typographyPacket([op(1, 2) + Data([2, 32]) + styledFace(500)])
    for end in 0..<exact.count {
        #expect(throws: MountError.self) { try MountBatch.decode(exact.prefix(end), fonts: true, typography: true) }
    }
    let normal = try mounted(styledFace(400))
    let medium = try mounted(styledFace(500))
    let strong = try mounted(styledFace(700))
    #expect(normal != medium && medium != strong)
    for font in [normal, medium, strong] {
        let style = try #require(font.typography)
        let measured = try measuredWidth(style.weight)
        #expect(abs(measured - fontAdvance(font.face)) < 0.01)
    }
    #expect(try measuredWidth(400) != measuredWidth(700))
    let italic = try mounted(styledFace(400, italic: 1, family: "serif"))
    #expect(CTFontGetSymbolicTraits(italic.face).contains(.traitItalic))
    for bad in [styledFace(0), styledFace(1001), styledFace(400, italic: 2),
                styledFace(400, revision: 1), styledFace(400, revision: (7 << 32) + 1),
                styledFace(400).dropLast(), styledFace(400) + Data([0])] {
        #expect(throws: MountError.self) { try mounted(bad) }
    }
    for bad in [measurementRequest(0), measurementRequest(1001), measurementRequest(400, italic: 2)] {
        #expect(throws: DomportText.Failure.self) { try DomportText.measure(bad) }
    }
    let request = measurementRequest(500)
    for end in 0..<request.count {
        #expect(throws: DomportText.Failure.self) { try DomportText.measure(request.prefix(end)) }
    }
}

@Test func layoutFieldsRequireNegotiationAndValidateEveryComponent() throws {
    func image(_ key: UInt64, kind: UInt8 = 3) -> Data {
        op(1, 2) + Data([kind, 8]) + le(key)
    }
    func matrix(_ value: Float) -> Data {
        let values: [Float] = [1, 0, 0, 1, 12, value]
        return op(3, 2) + Data([16]) + values.reduce(into: Data()) { $0 += le($1.bitPattern) }
    }
    let packetBytes = packet([image(7), matrix(17)])
    #expect(throws: MountError.self) { try MountBatch.decode(packetBytes) }
    let batch = try MountBatch.decode(packetBytes, layout: true)
    #expect(batch.imageKeys == [7])
    guard case let .update(_, properties) = batch.operations.last else {
        Issue.record("missing transform")
        return
    }
    #expect(properties.transform == CGAffineTransform(translationX: 12, y: 17))
    for length in 0..<packetBytes.count {
        #expect(throws: MountError.self) { try MountBatch.decode(packetBytes.prefix(length), layout: true) }
    }
    for bad in [image(0), image(UInt64.max), image(1, kind: 1), matrix(.infinity),
                matrix(.nan), op(3, 2) + Data([32])] {
        #expect(throws: MountError.self) { try MountBatch.decode(packet([bad]), layout: true) }
    }
    let clear = try MountBatch.decode(packet([op(3, 2) + Data([8]) + le(UInt64(0))]), layout: true)
    #expect(clear.imageKeys.isEmpty)
    for axes: UInt8 in 0...3 {
        let update = packet([op(3, 2) + Data([64, axes])])
        #expect(throws: MountError.self) { try MountBatch.decode(update, layout: true) }
        let decoded = try MountBatch.decode(update, layout: true, clipping: true)
        guard case let .update(_, mask) = decoded.operations.first else {
            Issue.record("missing clip update")
            return
        }
        #expect(mask.clipping == axes)
    }
    for bad in [op(3, 2) + Data([64]), op(3, 2) + Data([64, 4]),
                op(3, 2) + Data([128, 1]), op(1, 3) + Data([2, 64, 1])] {
        #expect(throws: MountError.self) { try MountBatch.decode(packet([bad]), layout: true, clipping: true) }
    }
}

@Test func decodesUnalignedSlicesAndUnicode() throws {
    let id = UInt64.max
    let value = "한글 · 🫧\0"
    let padded = Data([0, 0, 0]) + packet([create(id, 2), text(id, value)])
    let batch = try MountBatch.decode(padded.dropFirst(3))
    guard case let .update(decoded, props) = batch.operations.last else {
        Issue.record("missing text update")
        return
    }
    #expect(decoded == id)
    #expect(props.text == value)
    #expect(props.background == nil)
}

@Test func invalidOperationsRollBackEntireBatch() throws {
    var tree = MountTree()
    try tree.accept(.decode(first()), surface: 7, generation: 1)
    let invalid: [[Data]] = [
        [create(1)], [create(2)], [op(5, 1)], [op(6, 1)], [op(6, 2)], [op(5, 9)],
        [text(9, "invalid")], [insert(2, 1, 0)], [insert(2, 1, 1, move: true)],
        [insert(2, 3, 0, move: true)], [create(3), insert(3, 1, 0, move: true)],
        [create(3), insert(3, 1, 2)], [create(3), insert(1, 3, 0)],
        [op(5, 2), op(6, 2), create(2)], [create(3), op(6, 3), create(3)],
        [create(3), insert(3, 2, 0), insert(2, 3, 0, move: true)],
        [create(3), insert(3, 2, 0), op(5, 2), op(6, 2)]
    ]
    for bad in invalid {
        let prefix = op(3, 2) + Data([1]) + frame(0, 0, 5, 5)
        let batch = try MountBatch.decode(packet([prefix] + bad, base: 1))
        #expect(throws: MountError.hierarchy) { try tree.accept(batch, surface: 7, generation: 1) }
        #expect(tree.revision == 1)
        #expect(tree.nodes.count == 2)
        #expect(tree.nodes[2]?.frame.width == 300)
        #expect(tree.nodes[2]?.parent == 1)
        #expect(tree.nodes[1]?.children == [2])
    }
    for stale in [first(), packet([op(5, 2)], surface: 8, base: 1),
                  packet([op(5, 2)], generation: 2, base: 1), third()] {
        #expect(throws: MountError.stale) {
            try tree.accept(.decode(stale), surface: 7, generation: 1)
        }
    }
    try tree.accept(.decode(second()), surface: 7, generation: 1)
    try tree.accept(.decode(third()), surface: 7, generation: 1)
    #expect(tree.revision == 3)
    #expect(tree.nodes.count == 1)
    try tree.accept(.decode(packet([create(2), insert(2, 1, 0)], base: 3)), surface: 7, generation: 1)
    #expect(tree.nodes[2]?.parent == 1)
}

@Test func alignsAbsoluteEdgesAcrossParentsAndNegativeHalfPixels() {
    let value = CGRect(x: -0.5, y: 0, width: 0.5, height: 0.5)
    let result = MountTree.aligned(value, parent: CGPoint(x: 0.25, y: 0.25), scale: 2)
    #expect(result == CGRect(x: -1, y: 0, width: 1, height: 0.5))
}

#if canImport(UIKit)
/// These checks dispatch through actual UIKit hit testing, including the
/// mounted view order after a transaction that only moves an existing node.
@MainActor struct PaintOrderTests {
    private func scene() throws -> DomportView {
        let host = DomportView(surfaceId: 7)
        host.frame = CGRect(x: 0, y: 0, width: 200, height: 180)
        try host.commit(generation: 1)
        func box(_ id: UInt64, _ x: Float, _ y: Float, _ w: Float, _ h: Float) -> Data {
            op(1, id) + Data([1, 1]) + frame(x, y, w, h)
        }
        try host.apply(packet([
            box(2, 10, 20, 80, 48), insert(2, 1, 0),
            box(3, 0, 0, 130, 72), insert(3, 2, 0),
            box(4, 0, 0, 130, 72), insert(4, 2, 1),
            box(5, 0, 0, 130, 72), insert(5, 2, 2)
        ]))
        for id: UInt64 in [3, 4] {
            let child = try #require(host.mountedView(id: id))
            child.layer.zPosition = 1
        }
        return host
    }

    @Test func movedPinsPrecedeOverlappingFlowContent() throws {
        let host = try scene()
        let first = try #require(host.mountedView(id: 3))
        let second = try #require(host.mountedView(id: 4))
        let flow = try #require(host.mountedView(id: 5))
        let point = CGPoint(x: 30, y: 40)
        #expect(host.hitTest(point, with: nil) === second)
        try host.apply(packet([insert(4, 2, 0, move: true)], base: 1))
        #expect(host.hitTest(point, with: nil) === first)
        first.isHidden = true
        #expect(host.hitTest(point, with: nil) === second)
        second.isUserInteractionEnabled = false
        #expect(host.hitTest(point, with: nil) === flow)
    }

    @Test func pinRespectsEveryClippedAxisAndAncestorVisibility() throws {
        let host = try scene()
        let ancestor = try #require(host.mountedView(id: 2))
        let pin = try #require(host.mountedView(id: 4))
        let right = CGPoint(x: 90, y: 42)
        let bottom = CGPoint(x: 41, y: 68)
        applyCSSClip(ancestor, 2)
        #expect(host.hitTest(right, with: nil) === pin)
        #expect(host.hitTest(bottom, with: nil) === host)
        applyCSSClip(ancestor, 1)
        #expect(host.hitTest(right, with: nil) === host)
        #expect(host.hitTest(bottom, with: nil) === pin)
        applyCSSClip(ancestor, 3)
        #expect(host.hitTest(bottom, with: nil) === host)
        #expect(host.hitTest(right, with: nil) === host)
        applyCSSClip(ancestor, 0)
        #expect(host.hitTest(bottom, with: nil) === pin)
        #expect(host.hitTest(right, with: nil) === pin)
        ancestor.alpha = 0
        #expect(host.hitTest(bottom, with: nil) === host)
    }

    @Test func transformedPinReceivesThePointInItsOwnCoordinates() throws {
        let host = try scene()
        let front = try #require(host.mountedView(id: 4))
        let back = try #require(host.mountedView(id: 3))
        front.transform = CGAffineTransform(translationX: 35, y: 0)
        #expect(host.hitTest(CGPoint(x: 38, y: 30), with: nil) === back)
        #expect(host.hitTest(CGPoint(x: 48, y: 30), with: nil) === front)
    }
}

@Test @MainActor func languageChangesReuseViewsAndRespectSpokenOverrides() throws {
    let host = DomportView(surfaceId: 7)
    try host.commit(generation: 1)
    func apply(_ ops: [Data]) throws {
        let data = languagePacket(ops, base: host.revision)
        let batch = try MountBatch.decode(data, fonts: true, typography: true, language: true)
        try host.apply(batch, images: [:])
    }
    try apply([op(1, 2) + Data([2, 32]) + languageFace("ko-KR"), insert(2, 1, 0)])
    let label = try #require(host.mountedView(id: 2) as? UILabel)
    try apply([text(2, "漢")])
    #expect(label.accessibilityLanguage == "ko-KR")
    let key = NSAttributedString.Key(kCTLanguageAttributeName as String)
    #expect(label.attributedText?.attribute(key, at: 0, effectiveRange: nil) as? String == "ko-KR")
    let update = op(3, 2) + Data([32])
    try apply([update + languageFace("")])
    #expect(label.accessibilityLanguage == nil)
    #expect(label.attributedText?.attribute(key, at: 0, effectiveRange: nil) == nil)
    try apply([update + languageFace("ja")])
    label.accessibilityLanguage = "fr-CA"
    try apply([update + languageFace("ja", weight: 700)])
    #expect(label.accessibilityLanguage == "fr-CA")
    try apply([update + languageFace("zh-Hant")])
    #expect(label.accessibilityLanguage == "fr-CA")
    #expect(host.mountedView(id: 2) === label)
    #expect(label.text == "漢")
    #expect(label.attributedText?.attribute(key, at: 0, effectiveRange: nil) as? String == "zh-Hant")
}

@Test @MainActor func shapedRunsSurviveIndependentTextAndStyleUpdates() throws {
    let host = DomportView(surfaceId: 7)
    try host.commit(generation: 1)
    func apply(_ ops: [Data]) throws {
        let data = typographyPacket(ops, base: host.revision)
        let batch = try MountBatch.decode(data, fonts: true, foreground: true, typography: true)
        try host.apply(batch, images: [:])
    }
    let ids: [UInt64] = [2, 3, 4]
    var rows: [Data] = []
    for (index, kind) in [UInt8(2), 5, 4].enumerated() {
        rows.append(op(1, ids[index]) + Data([kind, 32]) + styledFace(400, family: "serif"))
        rows.append(insert(ids[index], 1, UInt32(index)))
    }
    try apply(rows)
    let label = try #require(host.mountedView(id: 2) as? UILabel)
    let button = try #require(host.mountedView(id: 3) as? UIButton)
    let field = try #require(host.mountedView(id: 4) as? UITextField)
    func verify(_ sample: String, _ weight: UInt16, _ family: String) throws {
        let bytes = try DomportText.measure(measurementRequest(weight, family: family, text: sample))
        let bits = bytes.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 24, as: UInt32.self) }
        let expected = Double(Float(bitPattern: UInt32(littleEndian: bits)))
        for content in [label.attributedText, button.attributedTitle(for: .normal), field.attributedText] {
            let value = try #require(content)
            let line = CTLineCreateWithAttributedString(value)
            #expect(value.string == sample)
            #expect(abs(CTLineGetTypographicBounds(line, nil, nil, nil) - expected) < 0.01)
        }
    }

    try apply(ids.map { text($0, "A T") })
    try verify("A T", 400, "serif")
    let mixed = "A語ب"
    try apply(ids.map { text($0, mixed) })
    try verify(mixed, 400, "serif")
    try apply(ids.map { op(3, $0) + Data([32]) + styledFace(700) })
    try verify(mixed, 700, "system-ui")
    try apply(ids.map { text($0, "A کِتاب") })
    try verify("A کِتاب", 700, "system-ui")
    field.setMarkedText("한", selectedRange: NSRange(location: 1, length: 0))
    let initial = try #require(field.markedTextRange)
    #expect(field.text(in: initial) == "한")
    try apply(ids.map { text($0, "Search walks") })
    let marked = try #require(field.markedTextRange)
    #expect(field.text(in: marked) == "한")
    #expect(button.attributedTitle(for: .normal) == nil)
    #expect(label.text == "Search walks" && button.currentTitle == label.text)
    let width = try measuredWidth(700)
    #expect(abs(fontAdvance(label.font) - width) < 0.01)
    let buttonFont = try #require(button.titleLabel?.font)
    #expect(abs(fontAdvance(buttonFont) - width) < 0.01)

    try apply([op(5, 3), op(6, 3)])
    try apply([create(3, 5), insert(3, 1, 1), text(3, mixed)])
    let next = try #require(host.mountedView(id: 3) as? UIButton)
    #expect(button !== next)
    #expect(next.currentTitle == mixed && next.attributedTitle(for: .normal) == nil)
}

@Test @MainActor func typographyUpdatesTheSameNativeViews() throws {
    let host = DomportView(surfaceId: 7)
    try host.commit(generation: 1)
    var createOps = [Data](), updateOps = [Data]()
    for (index, kind) in [UInt8(2), 5, 4].enumerated() {
        let id = UInt64(index + 2)
        let color = le(UInt32(0x3152aeff))
        createOps.append(op(1, id) + Data([kind, 160]) + styledFace(400) + color)
        createOps.append(insert(id, 1, UInt32(index)))
        updateOps.append(op(3, id) + Data([160]) + styledFace(700) + color)
    }
    func apply(_ ops: [Data], _ base: UInt64) throws {
        let batch = try MountBatch.decode(typographyPacket(ops, base: base), fonts: true,
                                          foreground: true, typography: true)
        try host.apply(batch, images: [:])
    }
    try apply(createOps, 0)
    let label = try #require(host.mountedView(id: 2) as? UILabel)
    let button = try #require(host.mountedView(id: 3) as? UIButton)
    let editor = try #require(host.mountedView(id: 4) as? UITextField)
    let initial = try measuredWidth(400)
    #expect(abs(fontAdvance(label.font) - initial) < 0.01)
    try apply(updateOps, 1)
    #expect(host.mountedView(id: 2) === label)
    #expect(host.mountedView(id: 3) === button)
    #expect(host.mountedView(id: 4) === editor)
    let expected = try measuredWidth(700)
    for font in [label.font, button.titleLabel?.font, editor.font] {
        let mounted = try #require(font)
        #expect(abs(fontAdvance(mounted) - expected) < 0.01)
    }
    #expect(host.creationCount == 3)
}

@Test @MainActor func appliesStylesToNativeLabelsButtonsAndEditors() throws {
    let host = DomportView(surfaceId: 7)
    try host.commit(generation: 1)
    var ops: [Data] = []
    for (index, kind) in [UInt8(2), 5, 4].enumerated() {
        let id = UInt64(index + 2)
        ops.append(op(1, id) + Data([kind, 128]) + le(UInt32(0x3152ae80)))
        ops.append(insert(id, 1, UInt32(index)))
    }
    try host.apply(MountBatch.decode(packet(ops), foreground: true), images: [:])
    let label = try #require(host.mountedView(id: 2) as? UILabel)
    let button = try #require(host.mountedView(id: 3) as? UIButton)
    let editor = try #require(host.mountedView(id: 4) as? UITextField)
    let color = UIColor(red: 49/255.0, green: 82/255.0, blue: 174/255.0, alpha: 128/255.0)
    #expect(label.textColor == color)
    #expect(button.titleColor(for: .normal) == color)
    #expect(editor.textColor == color)
    let update = packet([op(3, 2) + Data([128]) + le(UInt32(255))], base: 1)
    try host.apply(MountBatch.decode(update, foreground: true), images: [:])
    #expect(host.mountedView(id: 2) === label)
    #expect(label.textColor == UIColor(red: 0, green: 0, blue: 0, alpha: 1))
}

@Test @MainActor func realViewsStayAtomicAndRetainIdentity() throws {
    let host = DomportView(surfaceId: 7)
    var mounts: [HostEvent] = []
    var presented: [HostEvent] = []
    host.onFirstMount = { mounts.append($0) }
    host.onFirstContentPresented = { presented.append($0) }
    try host.commit(generation: 1)
    try host.apply(first())
    let view = try #require(host.mountedView(id: 2))
    #expect(view.backgroundColor == UIColor(red: 0, green: 0, blue: 1, alpha: 1))
    #expect(host.subviews.count == 1)
    #expect(view.frame.width == 300)
    let bad = packet([text(2, "must not apply"), create(3), op(5, 2), op(6, 99)], base: 1)
    #expect(throws: MountError.hierarchy) { try host.apply(bad) }
    #expect(view.accessibilityLabel == nil)
    #expect(host.mountedView(id: 3) == nil)
    #expect(host.revision == 1)
    #expect(view.superview === host)
    try host.apply(second())
    #expect(host.mountedView(id: 2) === view)
    #expect(view.frame.width == 200)
    #expect(host.creationCount == 1)
    #expect(mounts.count == 1)
    #expect(presented.isEmpty)
    host.contentPresented(mounts[0])
    host.contentPresented(mounts[0])
    #expect(presented.count == 1)
    try host.apply(third())
    #expect(view.superview == nil)
    #expect(host.mountedView(id: 2) == nil)
    let red = op(3, 1) + Data([2]) + le(UInt32(0xff0000ff))
    try host.apply(packet([red, create(2), insert(2, 1, 0)], base: 3))
    #expect(host.backgroundColor == UIColor(red: 1, green: 0, blue: 0, alpha: 1))
    #expect(host.mountedView(id: 2) !== view)
    #expect(host.creationCount == 2)
    try host.commit(generation: 2)
    #expect(host.backgroundColor == nil && host.mountedView(id: 2) == nil)
    #expect(throws: MountError.stale) { try host.apply(first()) }
    #expect(throws: MountError.stale) { try host.commit(generation: 2) }
    host.contentPresented(mounts[0])
    #expect(presented.count == 1)
    host.dispose()
    host.dispose()
    #expect(throws: MountError.disposed) { try host.commit(generation: 3) }
    #expect(throws: MountError.disposed) { try host.apply(first()) }
}

@Test @MainActor func preservesNativeObjectsAcrossMoveAndReinsert() throws {
    let host = DomportView(surfaceId: 7)
    try host.commit(generation: 1)
    var ops: [Data] = []
    for kind in UInt8(1)...6 {
        ops += [create(UInt64(kind)+1, kind), insert(UInt64(kind)+1, 1, UInt32(kind)-1)]
    }
    ops.append(text(3, "한글"))
    try host.apply(packet(ops))
    let label = try #require(host.mountedView(id: 3) as? UILabel)
    #expect(label.text == "한글")
    #expect(host.mountedView(id: 4) is UIImageView)
    #expect(host.mountedView(id: 5) is UITextField)
    #expect(host.mountedView(id: 6) is UIButton)
    #expect(host.mountedView(id: 7) is UIScrollView)
    try host.apply(packet([insert(3, 1, 5, move: true)], base: 1))
    #expect(host.subviews.last === label)
    try host.apply(packet([insert(3, 2, 0, move: true)], base: 2))
    #expect(label.superview === host.mountedView(id: 2))
    try host.apply(packet([op(5, 3)], base: 3))
    #expect(label.superview == nil)
    #expect(host.mountedView(id: 3) === label)
    try host.apply(packet([insert(3, 1, 0)], base: 4))
    #expect(host.subviews.first === label)
    #expect(host.creationCount == 6)
}


@MainActor private final class RuntimeSpy: DomportRuntime {
    weak var host: DomportView?
    var receivedPort = false
    var events: [String] = []
    var sizes: [HostViewport] = []

    func attach(to host: DomportView, extensions: (any DomportExtensionPort)?) {
        self.host = host
        receivedPort = extensions != nil
    }
    func enqueue(_ request: HostRequest) throws {
        switch request {
        case .open: events.append("open")
        case .load: events.append("load")
        case .navigate: events.append("navigate")
        case .back: events.append("back")
        case .forward: events.append("forward")
        case .retry: events.append("retry")
        case .cancel: events.append("cancel")
        }
    }
    func click(_ tap: NativeTap) { events.append("tap") }
    func resize(_ viewport: HostViewport) { sizes.append(viewport) }
    func dispose() { events.append("close") }
}

@MainActor private final class ExtensionSpy: DomportExtensionPort {
    var closed: [UInt64] = []
    func submit(_ request: ExtensionRequest, completion: @escaping @MainActor (ExtensionResponse) -> Void) {
        Issue.record("Attaching or navigating must not invoke a capability")
    }
    func cancel(generation: UInt64, requestId: UInt64) {}
    func close(generation: UInt64) { closed.append(generation) }
}

@Test @MainActor func routesDocumentCommandsAndRevokesOldGenerations() throws {
    let url = try #require(URL(string: "https://example.invalid/"))
    let missing = DomportView(surfaceId: 7)
    #expect(throws: HostFailure.self) { try missing.loadURL(url) }
    let runtime = RuntimeSpy()
    let extensions = ExtensionSpy()
    let host = DomportView(surfaceId: 7, runtime: runtime, extensions: extensions)
    #expect(runtime.host === host && runtime.receivedPort)
    host.frame = CGRect(x: 0, y: 0, width: 320, height: 600)
    host.layoutIfNeeded()
    host.setNeedsLayout()
    host.layoutIfNeeded()
    #expect(runtime.sizes.count == 1)
    #expect(runtime.sizes.first?.size == host.bounds.size)
    try host.open("app")
    try host.load(LocalDocument(baseURL: url, content: Data()))
    try host.commit(generation: 1)
    try host.apply(first())
    try host.loadURL(url)
    try host.back()
    try host.forward()
    try host.retry()
    try host.cancel()
    #expect(host.generation == 1 && host.subviews.count == 1)
    try host.commit(generation: 2)
    #expect(host.revision == 0 && host.subviews.isEmpty)
    var errors: [String] = []
    host.onError = { errors.append($0.code) }
    host.report(HostFailure(generation: 1, code: "stale"))
    host.report(HostFailure(generation: 2, code: "active"))
    #expect(errors == ["active"])
    host.dispose()
    host.dispose()
    #expect(throws: MountError.disposed) { try host.retry() }
    #expect(extensions.closed == [1, 2])
    #expect(runtime.events == ["open", "load", "navigate", "back", "forward", "retry", "cancel", "close"])
}
#endif
