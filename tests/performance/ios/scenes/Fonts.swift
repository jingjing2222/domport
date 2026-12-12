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

    func font(_ item: JSONRow) -> UIFont {
        let size = CGFloat(truncating: item["fontSize"] as? NSNumber ?? 16)
        let families = (item["fontFamily"] as? String ?? "system-ui").components(separatedBy: ",")
        let weight = item["fontWeight"] as? Int ?? 400
        var chosen: UIFont?
        for name in families {
            let family = name.trimmingCharacters(in: CharacterSet(charactersIn: "\"' "))
            if let match = web[family.lowercased()] {
                chosen = CTFontCreateCopyWithAttributes(match.font, size, nil, nil) as UIFont
            } else {
                switch family.lowercased() {
                case "system-ui", "-apple-system", "sans-serif": chosen = .systemFont(ofSize: size)
                case "serif": chosen = UIFont(name: "Times New Roman", size: size)
                case "monospace": chosen = UIFont(name: "Courier", size: size)
                default: chosen = UIFont(name: family, size: size)
                }
            }
            if chosen != nil { break }
        }
        let base = chosen ?? UIFont.systemFont(ofSize: size)
        var traits = base.fontDescriptor.symbolicTraits
        if weight >= 600 { traits.insert(.traitBold) }
        if item["italic"] as? Bool == true { traits.insert(.traitItalic) }
        guard let descriptor = base.fontDescriptor.withSymbolicTraits(traits) else { return base }
        return UIFont(descriptor: descriptor, size: size)
    }

    private func identify(_ font: CTFont) -> String? {
        if let local = web.values.first(where: {
            CTFontCopyPostScriptName($0.font) as String == CTFontCopyPostScriptName(font) as String
        }) {
            // Require matching actual OpenType outlines and metrics, not a
            // collision with a system font bearing the same PostScript name.
            let tags: [CTFontTableTag] = [0x68656164, 0x636d6170, 0x686d7478]
            if tags.allSatisfy({ tag in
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
            rows.append(["count": count, "glyphSHA256": glyphs.withUnsafeBytes { fingerprint(Data($0)) },
                         "fonts": [hash]])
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
        let declared = font(item)
        let size = declared.pointSize
        let names = ["Helvetica", "Arial", "Times New Roman", "Courier", "Apple SD Gothic Neo"]
        let candidates = [declared, UIFont.systemFont(ofSize: size)] + names.compactMap { UIFont(name: $0, size: size) }
        var descriptors = [JSONRow]()
        var matches = [String: NSAttributedString]()
        var tested = Set<String>()
        for candidate in candidates where tested.insert(candidate.fontName).inserted {
            let native = NSAttributedString(string: text, attributes: [.font: candidate, .foregroundColor: UIColor.black])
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
            var evidence: JSONRow = ["names": names, "files": files, "size": size, "advance": advance]
            if abs(advance-width) <= 1.0/64, !files.isEmpty && !files.contains("unavailable") {
                var bitmap = Data(count: w*h*4)
                try bitmap.withUnsafeMutableBytes { (data: UnsafeMutableRawBufferPointer) in
                    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
                          let ctx = CGContext(data: data.baseAddress, width: w, height: h, bitsPerComponent: 8,
                                              bytesPerRow: w*4, space: colorSpace,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                                CGBitmapInfo.byteOrder32Big.rawValue) else { throw ProbeError.display }
                    ctx.setAllowsFontSmoothing(false)
                    ctx.textPosition = CGPoint(x: 2, y: h-y)
                    CTLineDraw(line, ctx)
                }
                let pixels = Data(stride(from: 3, to: bitmap.count, by: 4).map { bitmap[$0] })
                evidence["pixelSHA256"] = fingerprint(pixels)
                if pixels == mask && mask.contains(where: { $0 > 0 }) && item["loaded"] as? Bool == true {
                    matches[files.joined(separator: ",")] = native
                }
            }
            descriptors.append(evidence)
        }
        let matched = matches.count == 1
        webRows.append(["pixelSHA256": fingerprint(mask), "width": w, "height": h, "advance": width,
                        "ink": mask.contains(where: { $0 > 0 }), "loaded": item["loaded"] as? Bool == true,
                        "fontSHA256": fingerprint(Data(css.utf8)), "matched": matched, "candidates": descriptors])
        if matched, let text = matches.values.first { observe(text) }
        else { unavailable.insert("WebKit glyph raster could not be bound to one native font file set") }
    }

    func publish(into environment: inout JSONRow) {
        environment["webGlyphs"] = webRows
        environment["fonts"] = seen.sorted()
        environment["faces"] = web.values.filter { seen.contains($0.source) }.map {
            ["sourceSHA256": $0.source, "decodedSHA256": $0.decoded]
        }.sorted { $0["sourceSHA256"]! < $1["sourceSHA256"]! }
        environment["glyphs"] = rows
    }
}
