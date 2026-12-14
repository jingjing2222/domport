import Foundation
import DomportTextCore
import CoreText

let arg = CommandLine.arguments[1]
if arg == "surface" {
    for mode in Int32(0)...2 {
        var handle: UInt64 = 0
        precondition(dp_create(91 + UInt64(mode), DpViewport(width: 360, height: 780, scale: 3), &handle) == DP_OK)
        precondition(DomportText.register(handle: handle) == DP_OK)
        precondition(dp_test_text_surface(handle, mode) == 0)
    }
} else if arg.hasPrefix("font-") {
    let data = Data(base64Encoded: String(arg.dropFirst(5)))!
    precondition(!DomportWebFonts.install(scope: 41, family: "Alias", data: Data([1, 2])))
    precondition(DomportWebFonts.install(scope: 41, family: "Alias", data: data))
    let font = DomportWebFonts.font(scope: 41, family: "alias", size: 19)!
    precondition(DomportWebFonts.font(scope: 42, family: "Alias", size: 19) == nil)
    precondition(DomportWebFonts.install(scope: 41, family: "A, B", data: data))
    let fallback = try DomportText.registeredFont(family: "NotInstalledXYZ, Alias", size: 19, scope: 41)!
    let named = try DomportText.registeredFont(family: "Missing, \"A, B\"", size: 19, scope: 41)!
    let earlier = try DomportText.registeredFont(family: "Courier, Alias", size: 19, scope: 41)!
    let missing = try DomportText.registeredFont(family: "NotInstalledXYZ, Alias", size: 19, scope: 42)
    precondition(CTFontCopyPostScriptName(fallback) as String == CTFontCopyPostScriptName(font) as String)
    precondition(CTFontCopyPostScriptName(named) as String == CTFontCopyPostScriptName(font) as String)
    precondition(CTFontCopyFamilyName(earlier) as String == "Courier" && missing == nil)
    let value = NSAttributedString(string: "IIII", attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font
    ])
    let line = CTLineCreateWithAttributedString(value)
    let width = CTLineGetTypographicBounds(line, nil, nil, nil)
    precondition(abs(width - 76) < 0.1)
    DomportWebFonts.release(scope: 41)
    precondition(DomportWebFonts.font(scope: 41, family: "Alias", size: 19) == nil)
    print("PASS CoreText web font 76pt, malformed, isolation and release")
} else if arg.hasPrefix("reference-") {
    let font = arg == "reference-serif"
        ? CTFontCreateWithName("Times New Roman" as CFString, 18, nil)
        : CTFontCreateUIFontForLanguage(.system, 18, "ko-KR" as CFString)!
    let value = NSAttributedString(string: "Ab한글0123", attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTLanguageAttributeName as String): "ko-KR"
    ])
    let line = CTLineCreateWithAttributedString(value)
    func x(_ offset: Int) -> CGFloat { CTLineGetOffsetForStringIndex(line, offset, nil) }
    let point = CGPoint(x: x(2) + (x(3) - x(2)) * 0.2, y: 0)
    let hit = CTLineGetStringIndexForPosition(line, point)
    print("REF1:\(x(1)) \(x(5)) \(point.x) \(hit)")
} else {
    let raw = Array(arg.utf8)
    var request = Data()
    for i in stride(from: 0, to: raw.count, by: 2) {
        request.append(UInt8(String(decoding: raw[i...i+1], as: UTF8.self), radix: 16)!)
    }
    let result = try DomportText.measure(request)
    print("DPL1:" + result.map { String(format: "%02x", $0) }.joined())
}
