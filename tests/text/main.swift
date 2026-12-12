import Foundation
import DomportTextCore
import CoreText

let arg = CommandLine.arguments[1]
if arg == "surface" {
    var handle: UInt64 = 0
    precondition(dp_create(91, DpViewport(width: 360, height: 780, scale: 3), &handle) == DP_OK)
    precondition(DomportText.register(handle: handle) == DP_OK)
    precondition(dp_test_text_surface(handle) == 0)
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
