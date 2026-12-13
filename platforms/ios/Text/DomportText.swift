import CoreText
import Foundation
#if canImport(DomportTextCore)
import DomportTextCore
#endif

/// CSS weights name positions on the OpenType wght axis. Named system
/// weights do not in general map to the same coordinates or advances.
struct DomportTypography: Equatable, Sendable {
    let weight: UInt16
    let italic: Bool

    init?(weight: UInt16, italic: UInt8) {
        guard (1...1000).contains(weight), italic <= 1 else { return nil }
        self.weight = weight
        self.italic = italic == 1
    }

    // Resolve one face for each connected script run. Applying a weight
    // only to the Latin face loses the requested axes during fallback.
    private static let scripts = try? NSRegularExpression(pattern:
        #"(\p{scx=Arabic}[\p{scx=Arabic}\p{M}\u200C\u200D]*)|(\p{scx=Hebrew}[\p{scx=Hebrew}\p{M}\u200C\u200D]*)"#)

    private static let latinJoiner = try? NSRegularExpression(pattern: #"(?<=\p{sc=Latin})\u200D(?=\p{sc=Latin})"#)

    func attributed(_ text: String, face: CTFont,
                    attributes: [NSAttributedString.Key: Any] = [:]) -> NSAttributedString? {
        let boundaries = text.utf8.contains { $0 == 32 || $0 == 45 || $0 == 0xA0 }
        let mayFallback = !text.utf8.allSatisfy { $0 < 128 }
        guard boundaries || mayFallback, CTFontCopyAttribute(face, kCTFontURLAttribute) != nil else { return nil }
        let fontKey = NSAttributedString.Key(kCTFontAttributeName as String)
        var attrs = attributes
        attrs[fontKey] = face
        let value = NSMutableAttributedString(string: text, attributes: attrs)
        var styled = false
        if mayFallback, let scripts = Self.scripts {
            let range = NSRange(location: 0, length: value.length)
            let source = text as CFString
            let family = CTFontCopyFamilyName(face) as String
            let size = CTFontGetSize(face)
            scripts.enumerateMatches(in: text, range: range) { result, _, _ in
                guard let result else { return }
                let r = result.range
                let arabic = result.range(at: 1).location != NSNotFound
                let language = (arabic ? "ar" : "he") as CFString
                let base: CTFont
                if arabic && (family == "Times New Roman" || family == "Arial") {
                    base = CTFontCreateWithName("Helvetica" as CFString, size, nil)
                } else if let system = CTFontCreateUIFontForLanguage(.system, size, nil),
                          family == CTFontCopyFamilyName(system) as String ||
                          family == CTFontCopyFamilyName(self.apply(to: system)) as String,
                          let localized = CTFontCreateUIFontForLanguage(.system, size, language) {
                    base = localized
                } else { return }
                let run = CTFontCreateForStringWithLanguage(base, source,
                    CFRangeMake(r.location, r.length), language)
                value.addAttribute(fontKey, value: self.apply(to: run), range: r)
                styled = true
            }
        }
        // If the base font has no joiner glyph, Core Text can substitute
        // the neighbouring Latin letters too. Bound the fallback to the
        // control without splitting cursive shaping or emoji sequences.
        if mayFallback && text.utf16.contains(0x200D), let joiners = Self.latinJoiner {
            var joiner: UniChar = 0x200D
            var glyph = CGGlyph()
            if !CTFontGetGlyphsForCharacters(face, &joiner, &glyph, 1) {
                joiners.enumerateMatches(in: text, range: NSRange(location: 0, length: value.length)) { result, _, _ in
                    guard let result else { return }
                    value.addAttribute(NSAttributedString.Key(kCTLigatureAttributeName as String),
                                       value: 1, range: result.range)
                    styled = true
                }
            }
        }
        if boundaries && Self.separateWords(value) { styled = true }
        return styled ? value : nil
    }

    // A browser word ends after its separator. Keep the shaping of the
    // preceding glyph, including any kerning against the separator. Undo
    // only the separator's own adjustment toward the next word.
    private static func separateWords(_ value: NSMutableAttributedString) -> Bool {
        let line = CTLineCreateWithAttributedString(value)
        let text = value.string as NSString
        let kern = NSAttributedString.Key(kCTKernAttributeName as String)
        var changed = false
        for run in CTLineGetGlyphRuns(line) as! [CTRun] {
            guard !CTRunGetStatus(run).contains(.rightToLeft) else { continue }
            let attrs = CTRunGetAttributes(run) as NSDictionary
            let font = attrs[kCTFontAttributeName] as! CTFont
            let count = CTRunGetGlyphCount(run)
            guard count > 0 else { continue }
            var indices = [CFIndex](repeating: 0, count: min(256, count))
            for start in stride(from: 0, to: count, by: indices.count) {
                let n = min(indices.count, count - start)
                CTRunGetStringIndices(run, CFRangeMake(start, n), &indices)
                for j in 0..<n {
                    let index = indices[j]
                    guard index >= 0, index + 1 < text.length else { continue }
                    let code = text.character(at: index)
                    guard code == 32 || code == 160 || code == 45 else { continue }
                    let range = CFRangeMake(start + j, 1)
                    var glyph = CGGlyph()
                    var actual = CGSize.zero
                    CTRunGetGlyphs(run, range, &glyph)
                    CTRunGetAdvances(run, range, &actual)
                    let nominal = CTFontGetAdvancesForGlyphs(font, .horizontal, &glyph, nil, 1)
                    let delta = CGFloat(nominal) - actual.width
                    if abs(delta) > 0.00001 {
                        value.addAttribute(kern, value: delta, range: NSRange(location: index, length: 1))
                        changed = true
                    }
                }
            }
        }
        return changed
    }

    func apply(to base: CTFont) -> CTFont {
        let axes = CTFontCopyVariationAxes(base) as? [NSDictionary] ?? []
        var coordinates = [NSNumber: NSNumber]()
        func set(_ tag: UInt32, _ position: Double) -> Bool {
            let key = NSNumber(value: tag)
            guard let axis = axes.first(where: { ($0[kCTFontVariationAxisIdentifierKey] as? NSNumber) == key }),
                  let low = axis[kCTFontVariationAxisMinimumValueKey] as? NSNumber,
                  let high = axis[kCTFontVariationAxisMaximumValueKey] as? NSNumber else { return false }
            coordinates[key] = NSNumber(value: min(high.doubleValue, max(low.doubleValue, position)))
            return true
        }

        var face = base
        var traits: CTFontSymbolicTraits = []
        if !set(0x77676874, Double(weight)) && weight >= 600 { traits.insert(.traitBold) } // wght
        if italic && !set(0x6974616c, 1) && !set(0x736c6e74, -14) { traits.insert(.traitItalic) } // ital, slnt
        if !traits.isEmpty, let variant = CTFontCreateCopyWithSymbolicTraits(base, 0, nil, traits, traits) {
            face = variant
        }
        if !coordinates.isEmpty {
            let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontVariationAttribute: coordinates] as CFDictionary)
            face = CTFontCreateCopyWithAttributes(face, CTFontGetSize(base), nil, descriptor)
        }
        // Private static fonts may provide neither italics nor a slant axis.
        if traits.contains(.traitItalic) && !CTFontGetSymbolicTraits(face).contains(.traitItalic) {
            var matrix = CGAffineTransform(a: 1, b: 0, c: tan(CGFloat.pi * 14 / 180), d: 1, tx: 0, ty: 0)
            face = CTFontCreateCopyWithAttributes(face, CTFontGetSize(base), &matrix, nil)
        }
        return face
    }
}

/// The Core Text typesetter, glyph runs and all scratch storage are local to
/// one measurement on the document thread. No UIView or main queue is needed.
public enum DomportText {
    public enum Failure: Error { case malformed, oversized, unavailable }

    struct Family {
        let name: String
        let quoted: Bool
        var generic: Bool {
            !quoted && ["system-ui", "sans-serif", "serif", "monospace"].contains(name.lowercased())
        }
    }

    // CSS escapes have already been normalized by the document engine.
    // A comma in a quoted family is part of the name.
    static func families(_ list: String) -> [Family] {
        var names = [Family]()
        var token = ""
        var quote: Character?
        var quoted = false
        var escaped = false
        func emit() {
            let name = token.trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty { names.append(Family(name: name, quoted: quoted)) }
            token = ""
            quoted = false
        }
        for ch in list {
            if escaped { token.append(ch); escaped = false }
            else if ch == "\\" { escaped = true }
            else if let end = quote {
                if ch == end { quote = nil } else { token.append(ch) }
            } else if ch == "\"" || ch == "'" { quote = ch; quoted = true }
            else if ch == "," { emit() }
            else { token.append(ch) }
        }
        guard quote == nil, !escaped else { return [] }
        emit()
        return names
    }

    static func registeredFont(family: String, size: CGFloat, scope: UInt32, locale: String = "",
                               typography: DomportTypography? = nil) throws -> CTFont? {
        guard let last = families(family).last, !last.generic,
              DomportWebFonts.font(scope: scope, family: last.name, size: size) != nil else { return nil }
        return try resolvedFont(family: family, size: size, locale: locale, scope: scope, typography: typography)
    }

    static func resolvedFont(family: String, size: CGFloat, locale: String, scope: UInt32,
                             typography: DomportTypography? = nil) throws -> CTFont {
        let face = try baseFont(family: family, size: size, locale: locale, scope: scope, css: typography != nil)
        return typography?.apply(to: face) ?? face
    }

    private static func baseFont(family: String, size: CGFloat, locale: String, scope: UInt32, css: Bool) throws -> CTFont {
        // Passing an explicitly empty language instead of nil adds a
        // descriptor that UILabel cannot round-trip for system font axes.
        let language: CFString? = locale.isEmpty ? nil : locale as CFString
        for candidate in families(family) {
            let name = candidate.name
            if !candidate.generic, let web = DomportWebFonts.font(scope: scope, family: name, size: size) { return web }
            if css && !candidate.quoted {
                switch name.lowercased() {
                case "sans-serif": return CTFontCreateWithName("Helvetica" as CFString, size, nil)
                case "-webkit-standard", "times": return CTFontCreateWithName("TimesNewRomanPSMT" as CFString, size, nil)
                case "-apple-system", "blinkmacsystemfont":
                    if let font = CTFontCreateUIFontForLanguage(.system, size, language) { return font }
                default: break
                }
            }
            switch candidate.generic ? name.lowercased() : "" {
            case "system-ui", "sans-serif":
                if let font = CTFontCreateUIFontForLanguage(.system, size, language) { return font }
            case "serif": return CTFontCreateWithName("Times New Roman" as CFString, size, nil)
            case "monospace": return CTFontCreateWithName("Courier" as CFString, size, nil)
            default:
                let font = CTFontCreateWithName(name as CFString, size, nil)
                if [CTFontCopyFamilyName(font) as String, CTFontCopyPostScriptName(font) as String]
                    .contains(where: { $0.caseInsensitiveCompare(name) == .orderedSame }) { return font }
            }
        }
        guard let result = CTFontCreateUIFontForLanguage(.system, size, language) else {
            throw Failure.unavailable
        }
        return result
    }

    public static func measure(_ request: Data) throws -> Data {
        let paragraph = try Paragraph(request)
        return try paragraph.layout()
    }

    #if canImport(DomportTextCore)
    public static func register(handle: UInt64) -> Int32 {
        let backend = DpTextBackend(context: nil, measure: { _, request, sink, deliver in
            guard let start = request.data, let deliver else { return DP_INVALID }
            do {
                let reply = try DomportText.measure(Data(bytes: start, count: request.len))
                return reply.withUnsafeBytes { raw in
                    deliver(sink, DpBytes(data: raw.bindMemory(to: UInt8.self).baseAddress, len: raw.count))
                }
            } catch {
                return DP_INVALID
            }
        })
        let status = dp_set_text_backend_v2(handle, backend)
        guard status == DP_OK else { return status }
        let fonts = DpWebFonts(context: nil, install: { _, scope, family, bytes in
            guard let name = family.data, let input = bytes.data,
                  family.len <= 4096, bytes.len <= (8 << 20),
                  let value = String(bytes: UnsafeBufferPointer(start: name, count: family.len), encoding: .utf8)
                else { return DP_INVALID }
            return DomportWebFonts.install(scope: scope, family: value, data: Data(bytes: input, count: bytes.len))
                ? Int32(DP_OK) : DP_INVALID
        }, release: { _, scope in DomportWebFonts.release(scope: scope) })
        return dp_set_web_fonts(handle, fonts)
    }
    #endif

    private struct Reader {
        let data: Data
        var index: Int = 0
        mutating func word() throws -> UInt32 {
            guard data.count - index >= 4 else { throw Failure.malformed }
            defer { index += 4 }
            return data.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: index, as: UInt32.self)) }
        }
        mutating func typography() throws -> DomportTypography {
            guard data.count - index >= 3 else { throw Failure.malformed }
            defer { index += 3 }
            let value = data.withUnsafeBytes { bytes -> DomportTypography? in
                let word = bytes.loadUnaligned(fromByteOffset: index, as: UInt16.self)
                return DomportTypography(weight: UInt16(littleEndian: word), italic: bytes[index + 2])
            }
            guard let value else { throw Failure.malformed }
            return value
        }
        mutating func string() throws -> String {
            let count = Int(try word())
            guard count <= data.count - index else { throw Failure.malformed }
            defer { index += count }
            guard let value = String(data: data.subdata(in: index..<(index+count)), encoding: .utf8)
                else { throw Failure.malformed }
            return value
        }
    }
    private struct Writer {
        var data: Data
        mutating func word(_ value: UInt32) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        mutating func scalar(_ value: CGFloat) { word(Float(value).bitPattern) }
        mutating func string(_ name: String) {
            word(UInt32(name.utf8.count))
            data.append(contentsOf: name.utf8)
        }
    }

    private struct Cluster {
        var start: Int
        var end: Int
        var low: CGFloat = 0
        var high: CGFloat = 0
        var rtl: Bool = false
        var glyphs: [(UInt32, UInt32)] = []
    }
    private struct Faces {
        var names: [String] = []
        var indices: [String: UInt32] = [:]
        mutating func index(_ font: CTFont) -> UInt32 {
            let name = CTFontCopyPostScriptName(font) as String
            if let index = indices[name] { return index }
            let index = UInt32(names.count)
            indices[name] = index
            names.append(name)
            return index
        }
    }

    /// An inline span uses its primary face, while a normal line box must
    /// accommodate the strut and each actual fallback run. Keep the two
    /// half-leading values attached to their own face through that union.
    private struct CSSMetrics {
        let ascent, descent, above, below: CGFloat

        init(_ font: CTFont) {
            let leading = ceil(max(0, CTFontGetLeading(font)))
            let before = floor(leading / 2)
            // Mobile WebKit reserves an extra 15% em above Helvetica.
            // Its single-precision factor matters at integral thresholds.
            let helvetica = CTFontCopyFamilyName(font) as String == "Helvetica"
            let extra = helvetica ? ceil(CTFontGetSize(font) * CGFloat(Float(0.15))) : 0
            ascent = ceil(max(0, CTFontGetAscent(font))) + extra
            descent = ceil(max(0, CTFontGetDescent(font)))
            above = ascent + before
            below = descent + leading - before
        }
    }

    private struct Paragraph {
        let revision: (UInt32, UInt32)
        let size, width: CGFloat
        let rtl: Bool
        let typography: DomportTypography?
        let family, locale, text: String
        let ends: [Int]
        let chars: [UInt16]

        init(_ input: Data) throws {
            var reader = Reader(data: input)
            let magic = try reader.word()
            guard magic == 0x31545044 || magic == 0x32545044 else { throw Failure.malformed }
            revision = (try reader.word(), try reader.word())
            size = CGFloat(Float(bitPattern: try reader.word()))
            width = CGFloat(Float(bitPattern: try reader.word()))
            rtl = try reader.word() != 0
            typography = magic == 0x32545044 ? try reader.typography() : nil
            family = try reader.string()
            locale = try reader.string()
            text = try reader.string()
            chars = Array(text.utf16)
            let count = Int(try reader.word())
            guard size.isFinite, size > 0, size <= 16_384, width.isFinite,
                  width >= 0, width <= 1_000_000, count <= chars.count,
                  chars.count <= 1 << 20 else { throw Failure.oversized }
            var list: [Int] = []
            for _ in 0..<count {
                let next = Int(try reader.word())
                guard next > (list.last ?? 0), next <= chars.count else { throw Failure.malformed }
                list.append(next)
            }
            guard (list.last ?? 0) == chars.count, reader.index == input.count else { throw Failure.malformed }
            ends = list
        }

        func font() throws -> CTFont {
            try DomportText.resolvedFont(family: family, size: size, locale: locale, scope: revision.1, typography: typography)
        }
        func lineBreak(at end: Int) -> Bool {
            guard end > 0 else { return false }
            switch chars[end - 1] {
            case 10, 13, 0x2028, 0x2029: return true
            default: return false
            }
        }
        func index(containing offset: Int) -> Int {
            var low = 0, high = ends.count
            while low < high {
                let mid = (low + high) / 2
                if ends[mid] <= offset { low = mid + 1 } else { high = mid }
            }
            return low
        }

        func layout() throws -> Data {
            let font = try font()
            var direction: CTWritingDirection = rtl ? .rightToLeft : .leftToRight
            let paragraph = withUnsafePointer(to: &direction) { ptr in
                var settings = CTParagraphStyleSetting(spec: .baseWritingDirection,
                    valueSize: MemoryLayout<CTWritingDirection>.size, value: ptr)
                return CTParagraphStyleCreate(&settings, 1)
            }
            let attributes: [NSAttributedString.Key: Any] = [
                NSAttributedString.Key(kCTFontAttributeName as String): font,
                NSAttributedString.Key(kCTLanguageAttributeName as String): locale,
                NSAttributedString.Key(kCTParagraphStyleAttributeName as String): paragraph
            ]
            let value = typography?.attributed(text, face: font, attributes: attributes)
                ?? NSAttributedString(string: text, attributes: attributes)
            let typesetter = CTTypesetterCreateWithAttributedString(value)
            let strut = typography == nil ? nil : CSSMetrics(font)
            var output = Writer(data: Data((strut == nil ? "DPL1" : "DPL2").utf8))
            output.word(revision.0)
            output.word(revision.1)
            let lineCountIndex = output.data.count
            output.word(0)
            var faces = Faces()
            var lineCount: UInt32 = 0
            var y: CGFloat = 0
            var first = 0
            repeat {
                let start = first == 0 ? 0 : ends[first - 1]
                let length = start == chars.count ? 0 :
                    CTTypesetterSuggestLineBreak(typesetter, start, Double(max(width, 0.01)))
                var stop = first
                while stop < ends.count && (stop == first || ends[stop] <= start + length) {
                    stop += 1
                    if lineBreak(at: ends[stop - 1]) { break }
                }
                let end = stop == first ? start : ends[stop - 1]
                let hard = stop > first && lineBreak(at: end)
                let visibleEnd = hard ? (stop > 1 ? ends[stop-2] : 0) : end
                let line: CTLine
                if visibleEnd > start {
                    line = CTTypesetterCreateLine(typesetter, CFRange(location: start, length: visibleEnd-start))
                } else {
                    line = CTLineCreateWithAttributedString(NSAttributedString(string: ""))
                }
                var ascent: CGFloat = 0, descent: CGFloat = 0, leading: CGFloat = 0
                let natural = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
                let runs = CTLineGetGlyphRuns(line) as! [CTRun]
                let height: CGFloat
                if let strut {
                    ascent = strut.above
                    descent = strut.below
                    for run in runs {
                        let attributes = CTRunGetAttributes(run) as NSDictionary
                        let face = attributes[kCTFontAttributeName] as! CTFont
                        if face === font { continue }
                        let metrics = CSSMetrics(face)
                        ascent = max(ascent, metrics.above)
                        descent = max(descent, metrics.below)
                    }
                    height = ascent + descent
                } else {
                    ascent = max(ascent, CTFontGetAscent(font))
                    descent = max(descent, CTFontGetDescent(font))
                    height = ascent + descent + max(0, leading)
                }
                let x = rtl ? max(0, width-natural) : 0
                output.scalar(x)
                output.scalar(y)
                output.scalar(natural)
                output.scalar(height)
                output.scalar(y+ascent)
                if let strut {
                    output.scalar(ascent - strut.ascent)
                    output.scalar(descent - strut.descent)
                }
                output.word(UInt32(stop-first))
                let edge = rtl ? x : x+natural
                var clusters = (first..<stop).map { i in
                    Cluster(start: i == 0 ? 0 : ends[i-1], end: ends[i], low: edge, high: edge, rtl: rtl)
                }
                for run in runs {
                    map(run, line: line, first: first, x: x, clusters: &clusters, faces: &faces)
                }
                for cluster in clusters {
                    output.scalar(cluster.rtl ? cluster.high : cluster.low)
                    output.scalar(cluster.rtl ? cluster.low : cluster.high)
                    output.word(cluster.rtl ? 1 : 0)
                    output.word(UInt32(cluster.glyphs.count))
                    for (glyph, face) in cluster.glyphs { output.word(glyph); output.word(face) }
                }
                lineCount += 1
                y += height
                first = stop
                if output.data.count > 64 << 20 { throw Failure.oversized }
                if first == ends.count && !hard { break }
            } while true
            var count = lineCount.littleEndian
            withUnsafeBytes(of: &count) { output.data.replaceSubrange(lineCountIndex..<lineCountIndex+4, with: $0) }
            output.word(UInt32(faces.names.count))
            for name in faces.names { output.string(name) }
            return output.data
        }

        func map(_ run: CTRun, line: CTLine, first: Int, x: CGFloat,
                 clusters: inout [Cluster], faces: inout Faces) {
            let range = CTRunGetStringRange(run)
            let count = CTRunGetGlyphCount(run)
            guard count > 0, range.length > 0 else { return }
            let rightToLeft = CTRunGetStatus(run).contains(.rightToLeft)
            let attributes = CTRunGetAttributes(run) as NSDictionary
            let font = attributes[kCTFontAttributeName] as! CTFont
            let face = faces.index(font)
            var glyphs = [CGGlyph](repeating: 0, count: count)
            var indices = [CFIndex](repeating: 0, count: count)
            var origin = CGPoint.zero
            CTRunGetGlyphs(run, CFRange(location: 0, length: 0), &glyphs)
            CTRunGetStringIndices(run, CFRange(location: 0, length: 0), &indices)
            CTRunGetPositions(run, CFRange(location: 0, length: 1), &origin)
            let low = origin.x
            let high = low + CGFloat(CTRunGetTypographicBounds(run, CFRange(location: 0, length: 0), nil, nil, nil))
            let end = range.location + range.length
            func offset(_ index: Int) -> CGFloat {
                if index <= range.location { return rightToLeft ? high : low }
                if index >= end { return rightToLeft ? low : high }
                var secondary: CGFloat = 0
                let primary = CTLineGetOffsetForStringIndex(line, index, &secondary)
                return low-0.01 <= primary && primary <= high+0.01 ? primary : secondary
            }
            var cluster = index(containing: range.location) - first
            while clusters.indices.contains(cluster) && clusters[cluster].start < end {
                let a = offset(clusters[cluster].start) + x
                let b = offset(clusters[cluster].end) + x
                if clusters[cluster].start < range.location {
                    clusters[cluster].low = min(clusters[cluster].low, a, b)
                    clusters[cluster].high = max(clusters[cluster].high, a, b)
                } else {
                    clusters[cluster].low = min(a, b)
                    clusters[cluster].high = max(a, b)
                    clusters[cluster].rtl = rightToLeft
                }
                cluster += 1
            }
            for i in indices.indices {
                let at = index(containing: indices[i]) - first
                if clusters.indices.contains(at) { clusters[at].glyphs.append((UInt32(glyphs[i]), face)) }
            }
        }
    }
}
