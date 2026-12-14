import CoreText
import Security

@_silgen_name("dp_scene_font")
private func decodeSceneFont(_ source: UnsafePointer<UInt8>, _ length: Int,
                             _ dest: UnsafeMutablePointer<UInt8>?, _ capacity: Int) -> Int32

func checkedBlob(_ hash: String, in assets: URL) throws -> Data {
    guard hash.count == 64, hash.allSatisfy({ $0.isHexDigit }) else { throw ProbeError.preparation }
    let data = try Data(contentsOf: assets.appendingPathComponent("blobs/" + hash), options: .mappedIfSafe)
    guard fingerprint(data) == hash else { throw ProbeError.preparation }
    return data
}

@MainActor final class FontLedger {
    private var web = [String: (font: CTFont, source: String, decoded: String)]()
    private var files = [URL: String]()
    private var seen = Set<String>()
    private var rows = [JSONRow]()
    private var webRows = [JSONRow]()
    private(set) var unavailable = Set<String>()

    init(_ view: JSONRow, assets: URL) throws {
        for item in view["fonts"] as? [JSONRow] ?? [] {
            guard let hash = item["sha256"] as? String else { throw ProbeError.preparation }
            let raw = try checkedBlob(hash, in: assets)
            guard let family = item["family"] as? String else { continue }
            let decoded = try raw.withUnsafeBytes { (source: UnsafeRawBufferPointer) throws -> Data in
                guard let bytes = source.bindMemory(to: UInt8.self).baseAddress else { throw ProbeError.preparation }
                let length = Int(decodeSceneFont(bytes, raw.count, nil, 0))
                guard length > 0, length <= 32 << 20 else { throw ProbeError.preparation }
                var buffer = Data(count: length)
                let size = buffer.withUnsafeMutableBytes { ptr in
                    decodeSceneFont(bytes, raw.count, ptr.bindMemory(to: UInt8.self).baseAddress, length)
                }
                guard size == length else { throw ProbeError.preparation }
                return buffer
            }
            guard let provider = CGDataProvider(data: decoded as CFData), let graphic = CGFont(provider)
            else { throw ProbeError.preparation }
            // A private CTFont avoids changing the device's installed faces.
            web[family.lowercased()] = (CTFontCreateWithGraphicsFont(graphic, 16, nil, nil), hash, fingerprint(decoded))
        }
    }

    private func styled(_ base: UIFont, _ item: JSONRow) -> UIFont {
        let weight = (item["fontWeight"] as? NSNumber)?.doubleValue ?? 400
        let italic = item["italic"] as? Bool == true
        // CSS weight is an OpenType coordinate. UIKit's named weights
        // are nearby, but differ even in the advance of a short label.
        let axes = CTFontCopyVariationAxes(base) as? [NSDictionary] ?? []
        let key = NSNumber(value: 0x77676874) // wght
        let variable = axes.contains { ($0[kCTFontVariationAxisIdentifierKey] as? NSNumber) == key }
        var selection = base
        var traits = base.fontDescriptor.symbolicTraits
        if !variable && weight >= 600 { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        if traits != base.fontDescriptor.symbolicTraits,
           let descriptor = base.fontDescriptor.withSymbolicTraits(traits) {
            selection = UIFont(descriptor: descriptor, size: base.pointSize)
        }
        guard variable else { return selection }
        let variation = [key: NSNumber(value: weight)]
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontVariationAttribute: variation] as CFDictionary)
        return CTFontCreateCopyWithAttributes(selection, base.pointSize, nil, descriptor) as UIFont
    }

    func font(_ item: JSONRow) -> UIFont {
        let size = CGFloat(truncating: item["fontSize"] as? NSNumber ?? 16)
        let families = (item["fontFamily"] as? String ?? "system-ui").components(separatedBy: ",")
        for name in families {
            let family = name.trimmingCharacters(in: CharacterSet(charactersIn: "\"' "))
            let chosen: UIFont?
            if let match = web[family.lowercased()] {
                chosen = CTFontCreateCopyWithAttributes(match.font, size, nil, nil) as UIFont
            } else {
                switch family.lowercased() {
                case "system-ui", "-apple-system", "blinkmacsystemfont": chosen = .systemFont(ofSize: size)
                case "sans-serif": chosen = UIFont(name: "Helvetica", size: size)
                case "serif", "-webkit-standard": chosen = UIFont(name: "Times New Roman", size: size)
                case "monospace": chosen = UIFont(name: "Courier", size: size)
                default: chosen = UIFont(name: family, size: size)
                }
            }
            if let chosen { return styled(chosen, item) }
        }
        return styled(.systemFont(ofSize: size), item)
    }

    private func identify(_ font: CTFont) -> String? {
        for local in web.values where CTFontCopyFamilyName(local.font) == CTFontCopyFamilyName(font) {
            // An axis selection can change PostScript names. Match the
            // underlying face by its raw outlines, metrics and character map.
            let tags: [CTFontTableTag] = [0x68656164, 0x636d6170, 0x686d7478]
            let outlines: [CTFontTableTag] = [0x676c7966, 0x43464620, 0x43464632]
            if let outline = outlines.first(where: { CTFontCopyTable(local.font, $0, []) != nil }),
                (tags + [outline]).allSatisfy({ tag in
                guard let actual = CTFontCopyTable(font, tag, []), let decoded = CTFontCopyTable(local.font, tag, [])
                else { return false }
                return CFEqual(actual, decoded)
            }) { return local.source }
        }
        guard let url = CTFontCopyAttribute(font, kCTFontURLAttribute) as? URL, url.isFileURL else { return nil }
        if let hash = files[url] { return hash }
        guard let bytes = try? Data(contentsOf: url, options: .mappedIfSafe), !bytes.isEmpty else { return nil }
        let hash = fingerprint(bytes)
        files[url] = hash
        return hash
    }

    func observe(_ text: NSAttributedString) {
        guard text.length > 0 else { return }
        let line = CTLineCreateWithAttributedString(text)
        for run in CTLineGetGlyphRuns(line) as! [CTRun] {
            let attributes = CTRunGetAttributes(run) as NSDictionary
            let count = CTRunGetGlyphCount(run)
            guard count > 0, let raw = attributes[kCTFontAttributeName] else { continue }
            let font = raw as! CTFont
            guard let hash = identify(font) else {
                unavailable.insert("CoreText did not expose an attributable font file")
                continue
            }
            var glyphs = [CGGlyph](repeating: 0, count: count)
            CTRunGetGlyphs(run, CFRange(location: 0, length: count), &glyphs)
            seen.insert(hash)
            var row: JSONRow = ["count": count, "glyphSHA256": glyphs.withUnsafeBytes { fingerprint(Data($0)) },
                                "fonts": [hash], "postScriptName": CTFontCopyPostScriptName(font),
                                "size": CTFontGetSize(font), "italic": CTFontGetSymbolicTraits(font).contains(.traitItalic)]
            if let axes = CTFontCopyVariation(font) as? [NSNumber: NSNumber],
               let weight = axes[NSNumber(value: 0x77676874)] {
                row["weightAxis"] = weight
            }
            rows.append(row)
        }
    }

    // A CSS family alone cannot identify the physical fallback. Compare the
    // shaped advance and the complete alpha mask of the actual browser
    // raster against CoreText. Keep unresolved runs visible to the gate.
    func browserRun(_ item: JSONRow) throws {
        guard let text = item["text"] as? String, !text.isEmpty,
              let css = item["font"] as? String, let width = item["width"] as? Double,
              let encoded = item["mask"] as? String, let mask = Data(base64Encoded: encoded),
              let w = item["w"] as? Int, let h = item["h"] as? Int, let y = item["y"] as? Int,
              (1...4096).contains(w), (1...512).contains(h), mask.count == w*h else { throw ProbeError.display }
        guard let weight = item["fontWeight"] as? NSNumber, (1...1000).contains(weight.doubleValue),
              let italic = item["italic"] as? Bool else { throw ProbeError.display }
        let declared = font(item)
        let size = declared.pointSize
        let names = ["Helvetica", "Arial", "Times New Roman", "Courier", "Apple SD Gothic Neo"]
        let candidates = [declared, UIFont.systemFont(ofSize: size)] + names.compactMap { UIFont(name: $0, size: size) }
        var descriptors = [JSONRow]()
        var matches = [String: NSAttributedString]()
        var tested = Set<String>()
        // WebKit can shape the whole canvas string with kerning disabled,
        // including across script boundaries. Keep the two shaping modes
        // separate and require the same full raster and advance in either.
        let loaded = item["loaded"] as? Bool == true
        @MainActor func compare(_ candidate: UIFont, kerning: String) throws {
            var attributes: [NSAttributedString.Key: Any] = [.font: candidate, .foregroundColor: UIColor.black]
            if kerning == "none" { attributes[.kern] = 0 }
            let native = NSAttributedString(string: text, attributes: attributes)
            let line = CTLineCreateWithAttributedString(native)
            let advance = CTLineGetTypographicBounds(line, nil, nil, nil)
            var files = [String]()
            var names = [String]()
            for run in CTLineGetGlyphRuns(line) as! [CTRun] {
                let attributes = CTRunGetAttributes(run) as NSDictionary
                guard let raw = attributes[kCTFontAttributeName] else { continue }
                let face = raw as! CTFont
                names.append(CTFontCopyPostScriptName(face) as String)
                files.append(identify(face) ?? "unavailable")
            }
            var evidence: JSONRow = ["names": names, "files": files, "size": size,
                                     "advance": advance, "kerning": kerning]
            if abs(advance-width) <= 1.0/64, !files.isEmpty && !files.contains("unavailable") {
                // Core Graphics owns the buffer through the synchronous draw.
                // Keep CTLine and its attributed string on the same actor.
                guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                      let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8,
                                          bytesPerRow: w*4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                            CGBitmapInfo.byteOrder32Big.rawValue) else { throw ProbeError.display }
                ctx.clear(CGRect(x: 0, y: 0, width: w, height: h))
                ctx.setAllowsFontSmoothing(false)
                ctx.textPosition = CGPoint(x: 2, y: h-y)
                CTLineDraw(line, ctx)
                ctx.flush()
                guard let base = ctx.data else { throw ProbeError.display }
                let bitmap = UnsafeRawBufferPointer(start: base, count: w*h*4)
                var pixels = Data(capacity: w*h)
                for i in stride(from: 3, to: bitmap.count, by: 4) { pixels.append(bitmap[i]) }
                withExtendedLifetime(ctx) {}
                evidence["pixelSHA256"] = fingerprint(pixels)
                if pixels == mask && mask.contains(where: { $0 > 0 }) && loaded {
                    let identity = Set(files).sorted().joined(separator: ",")
                    if matches[identity] == nil { matches[identity] = native }
                }
            }
            descriptors.append(evidence)
        }
        for candidate in candidates where tested.insert(candidate.fontName).inserted {
            try compare(candidate, kerning: "auto")
            try compare(candidate, kerning: "none")
        }
        let matched = matches.count == 1
        webRows.append(["pixelSHA256": fingerprint(mask), "width": w, "height": h, "advance": width,
                        "ink": mask.contains(where: { $0 > 0 }), "loaded": loaded,
                        "fontSHA256": fingerprint(Data(css.utf8)), "fontWeight": weight, "italic": italic,
                        "matched": matched, "candidates": descriptors])
        if matched, let text = matches.values.first { observe(text) }
        else { unavailable.insert("WebKit glyph raster could not be bound to one native font file set") }
    }

    func publish(into environment: inout JSONRow) {
        environment["webGlyphs"] = webRows
        environment["fonts"] = seen.sorted()
        // A site may declare the same file under several CSS family aliases.
        // The raw inventory is keyed by the bytes that supplied the glyphs.
        var files = [String: String]()
        for item in web.values where seen.contains(item.source) { files[item.source] = item.decoded }
        environment["faces"] = files.sorted { $0.key < $1.key }.map {
            ["sourceSHA256": $0.key, "decodedSHA256": $0.value]
        }
        environment["glyphs"] = rows
    }
}
