import CryptoKit
import UIKit

// Sample only the app-relative region after the peer independently found
// the marker. Screenshots stay in this test process and are never exported.
struct MarkerPixels {
    let hash: String
    let ink: Int
    let area: Int
    let pixelBounds: [CGFloat]?

    init(_ image: UIImage, _ marker: JSONRow, _ origin: CGPoint, _ scale: CGFloat) throws {
        guard let rect = marker["rect"] as? [NSNumber], rect.count == 4,
              image.imageOrientation == .up, let cg = image.cgImage,
              let profile = CGColorSpace(name: CGColorSpace.sRGB) else { throw ProbeError.display }
        let r = rect.map { CGFloat(truncating: $0) }
        let raw = CGRect(x: (origin.x + r[0]) * scale, y: (origin.y + r[1]) * scale,
                         width: r[2] * scale, height: r[3] * scale).integral
        let bounds = CGRect(x: 0, y: 0, width: cg.width, height: cg.height)
        let text = marker["text"] as? String ?? ""
        let clip = (text.isEmpty ? raw.insetBy(dx: -2, dy: -2) : raw).intersection(bounds)
        guard !clip.isNull, clip.width >= 1, clip.height >= 1,
              let region = cg.cropping(to: clip) else { throw ProbeError.display }
        let w = region.width, h = region.height
        var data = Data(count: w * h * 4)
        try data.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) in
            guard let dst = CGContext(data: raw.baseAddress, width: w, height: h, bitsPerComponent: 8,
                                      bytesPerRow: w * 4, space: profile,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                        CGBitmapInfo.byteOrder32Big.rawValue) else { throw ProbeError.display }
            dst.interpolationQuality = .none
            dst.draw(region, in: CGRect(origin: .zero, size: clip.size))
        }
        let channel = text.isEmpty ? "background" : "color"
        guard let hex = marker[channel] as? String, hex.first == "#", hex.count == 9,
              let value = UInt32(hex.dropFirst(), radix: 16) else { throw ProbeError.display }
        let r0 = Int(value >> 24), g0 = Int(value >> 16 & 255), b0 = Int(value >> 8 & 255)
        let tolerance = text.isEmpty ? 4 : 30
        ink = data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Int in
            var count = 0
            for i in stride(from: 0, to: raw.count, by: 4) {
                if abs(Int(raw[i]) - r0) <= tolerance && abs(Int(raw[i+1]) - g0) <= tolerance &&
                    abs(Int(raw[i+2]) - b0) <= tolerance { count += 1 }
            }
            return count
        }
        area = w * h
        hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        if text.isEmpty {
            // Confirm the solid panel ends where the mounted element says
            // it ends. The two-pixel border prevents an old, larger panel
            // from satisfying a narrower target after a same-color resize.
            func matches(_ x: Int, _ y: Int) -> Bool {
                let i = (y*w+x)*4
                return abs(Int(data[i])-r0) <= tolerance && abs(Int(data[i+1])-g0) <= tolerance &&
                    abs(Int(data[i+2])-b0) <= tolerance
            }
            var l = w/2, t = h/2, r = w/2, b = h/2
            while l > 0 && matches(l-1, h/2) { l -= 1 }
            while r < w && matches(r, h/2) { r += 1 }
            while t > 0 && matches(w/2, t-1) { t -= 1 }
            while b < h && matches(w/2, b) { b += 1 }
            pixelBounds = [clip.minX + CGFloat(l) - origin.x*scale, clip.minY + CGFloat(t) - origin.y*scale,
                           CGFloat(r-l), CGFloat(b-t)]
        } else { pixelBounds = nil }
    }
}
