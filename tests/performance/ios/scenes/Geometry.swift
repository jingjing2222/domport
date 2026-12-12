import UIKit
import CryptoKit

func fingerprint(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func rectValues(_ rect: CGRect) -> [CGFloat] {
    [rect.minX, rect.minY, rect.width, rect.height]
}

func frameOf(_ data: Any?) throws -> CGRect {
    guard let values = data as? [NSNumber], values.count == 4 else { throw ProbeError.protocolError }
    let v = values.map { CGFloat(truncating: $0) }
    guard v.allSatisfy(\.isFinite), v[2] >= 0, v[3] >= 0 else { throw ProbeError.display }
    return CGRect(x: v[0], y: v[1], width: v[2], height: v[3])
}

@MainActor func measureViewport(_ view: UIView) throws -> (CGRect, JSONRow) {
    view.layoutIfNeeded()
    guard let window = view.window, let screen = window.windowScene?.screen else { throw ProbeError.display }
    let bounds = view.bounds
    let safe = view.safeAreaLayoutGuide.layoutFrame
    let css = CGRect(x: safe.minX, y: safe.minY, width: floor(safe.width), height: floor(safe.height))
    guard css.width > 0 && css.height > 0 && bounds.contains(css) else { throw ProbeError.display }
    let insets = [safe.minX, safe.minY, bounds.width - safe.maxX, bounds.height - safe.maxY]
    return (css, ["bounds": [bounds.width, bounds.height], "insets": insets,
                  "content": rectValues(css), "remainder": [safe.width - css.width, safe.height - css.height],
                  "scale": screen.scale])
}

func saveRecord(_ row: JSONRow, name: String) throws {
    let file = URL.documentsDirectory.appendingPathComponent(name + ".json")
    guard !FileManager.default.fileExists(atPath: file.path) else { throw ProbeError.lifecycle }
    try JSONSerialization.data(withJSONObject: row).write(to: file, options: .atomic)
}
