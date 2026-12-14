import Foundation
import ImageIO
import CoreGraphics
#if canImport(DomportImageCore)
import DomportImageCore
#endif

/// Decode on the document or resource worker before crossing to UIKit. A
/// CGImage is immutable, and this value never holds a borrowed C pointer.
struct DomportImage: @unchecked Sendable {
    let pixels: CGImage
}

enum DomportImages {
    private static let maxBytes = 8 << 20
    private static let maxPixels = 16_777_216

    private static func metadata(_ data: Data) -> (CGImageSource, Int, Int)? {
        guard !data.isEmpty, data.count <= maxBytes,
              let source = CGImageSourceCreateWithData(data as CFData,
                    [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              CGImageSourceGetStatus(source) == .statusComplete,
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int,
              let height = props[kCGImagePropertyPixelHeight] as? Int,
              (1...16_384).contains(width), (1...16_384).contains(height),
              width * height <= maxPixels else { return nil }
        let turns = (5...8).contains(props[kCGImagePropertyOrientation] as? Int ?? 1)
        return (source, turns ? height : width, turns ? width : height)
    }

    static func size(_ data: Data) -> (Int, Int)? {
        // Metadata can describe a valid header followed by corrupt pixels.
        // Validate while the image request can still fail independently.
        guard let image = decode(data) else { return nil }
        return (image.pixels.width, image.pixels.height)
    }

    static func decode(_ data: Data) -> DomportImage? {
        guard let (source, w, h) = metadata(data) else { return nil }
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(w,h),
            kCGImageSourceShouldCacheImmediately: true
        ] as CFDictionary
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
              CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
              image.width == w, image.height == h else { return nil }
        return DomportImage(pixels: image)
    }

    #if canImport(DomportImageCore)
    static func register(handle: UInt64) -> Int32 {
        let status = dp_enable_layout(handle, DpImageBackend(context: nil, inspect: { _, input, out in
            guard let start = input.data, let out, input.len <= DomportImages.maxBytes,
                  let (w,h) = DomportImages.size(Data(bytes: start, count: input.len))
                  else { return DP_INVALID }
            out.pointee = DpImageSize(width: UInt32(w), height: UInt32(h))
            return Int32(DP_OK)
        }))
        return status == DP_OK ? dp_enable_clipping(handle) : status
    }

    static func resolve(handle: UInt64, generation: UInt64, key: UInt64) -> DomportImage? {
        var bytes = DpBuffer()
        guard key > 0, dp_image_bytes(handle, generation, key, &bytes) == DP_OK else { return nil }
        defer { _ = dp_release_buffer(bytes.token) }
        guard let begin = bytes.data, bytes.len <= maxBytes else { return nil }
        return decode(Data(bytes: begin, count: bytes.len))
    }
    #endif
}
