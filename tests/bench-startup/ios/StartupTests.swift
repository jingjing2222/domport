import XCTest
import UIKit

// The runner looks at application screenshots from outside the host process.
// It retains only the card's dimensions, edge colors and acquisition times.
private struct Pixels {
    let bytes: [UInt8]
    let w: Int
    let h: Int
    let scale: CGFloat

    init(_ image: UIImage, x: CGFloat, y: CGFloat, scale: CGFloat) throws {
        guard let cg = image.cgImage, image.imageOrientation == .up else { throw ProbeError.display }
        let width = Int((254 * scale).rounded())
        let height = Int((56 * scale).rounded())
        let crop = CGRect(x: (x * scale).rounded(), y: (y * scale).rounded(),
                          width: CGFloat(width), height: CGFloat(height))
        guard crop.maxX <= CGFloat(cg.width), crop.maxY <= CGFloat(cg.height),
              let region = cg.cropping(to: crop), let color = CGColorSpace(name: CGColorSpace.sRGB) else {
            throw ProbeError.display
        }
        var data = [UInt8](repeating: 0, count: width * height * 4)
        try data.withUnsafeMutableBytes { raw in
            guard let ctx = CGContext(data: raw.baseAddress, width: width, height: height,
                                      bitsPerComponent: 8, bytesPerRow: width * 4, space: color,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                        CGBitmapInfo.byteOrder32Big.rawValue) else { throw ProbeError.display }
            ctx.interpolationQuality = .none
            ctx.draw(region, in: CGRect(origin: .zero, size: crop.size))
        }
        self.bytes = data
        self.w = width
        self.h = height
        self.scale = scale
    }

    private func value(_ x: Int, _ y: Int) -> Int {
        let i = (y * w + x) * 4
        return (Int(bytes[i]) << 16) | (Int(bytes[i + 1]) << 8) | Int(bytes[i + 2])
    }

    private func matches(_ x: Int, _ y: Int, _ rgb: Int) -> Bool {
        let c = value(x, y)
        for shift in [0, 8, 16] {
            if abs((c >> shift & 255) - (rgb >> shift & 255)) > 2 { return false }
        }
        return bytes[(y * w + x) * 4 + 3] == 255
    }

    private func hex(_ x: Int, _ y: Int) -> String {
        String(format: "#%06x", value(x, y))
    }

    func dimensions(width: Int, color: Int) -> JSONRow? {
        let x = Int(scale * 16)
        let y = Int(scale * 24)
        var right = 0
        var bottom = 0
        while right < w && matches(right, y, color) { right += 1 }
        while bottom < h && matches(x, bottom, color) { bottom += 1 }
        guard right == Int(CGFloat(width) * scale), bottom == Int(48 * scale),
              matches(0, 0, color), matches(right - 1, 0, color), matches(0, bottom - 1, color),
              matches(right - 1, bottom - 1, color),
              matches(right, y, 0xffffff), matches(w - 1, y, 0xffffff),
              matches(x, bottom, 0xffffff), matches(x, h - 1, 0xffffff) else { return nil }
        return ["width": CGFloat(right) / scale, "height": CGFloat(bottom) / scale,
                "color": hex(x, y), "edge": [hex(right - 1, y), hex(right, y)],
                "bottom": [hex(x, bottom - 1), hex(x, bottom)]]
    }
}

@MainActor final class StartupTests: XCTestCase {
    private func observe(_ app: XCUIApplication, x: CGFloat, y: CGFloat, scale: CGFloat,
                         width: Int, color: Int, lowerBound: UInt64) throws -> JSONRow {
        let deadline = now() + 20_000_000_000
        var lower = lowerBound
        var samples = 0
        while now() < deadline {
            guard app.state == .runningForeground else { throw ProbeError.lifecycle }
            let start = now()
            let shot = app.screenshot()
            let end = now()
            samples += 1
            let pixels = try Pixels(shot.image, x: x, y: y, scale: scale)
            if var hit = pixels.dimensions(width: width, color: color) {
                // The first matching exposure may be later than the first
                // compositor frame. A miss constrains the lower bound only
                // to the *start* of that preceding exposure.
                hit["earliestNs"] = String(lower)
                hit["sampleStartNs"] = String(start)
                hit["latestNs"] = String(end)
                hit["samples"] = samples
                return hit
            }
            lower = start
        }
        throw ProbeError.display
    }

    private func run(_ socket: ProbeSocket, _ app: XCUIApplication, _ index: Int) throws -> JSONRow {
        let ready = try socket.row()
        if ready["op"] as? String == "end" { return ready }
        guard ready["op"] as? String == "ready", ready["index"] as? Int == index,
              let px = ready["x"] as? NSNumber, let py = ready["y"] as? NSNumber,
              let density = ready["scale"] as? NSNumber, let width = ready["width"] as? Int,
              [200, 220, 240].contains(width), app.state == .runningForeground else {
            throw ProbeError.protocolError
        }
        let x = CGFloat(truncating: px)
        let y = CGFloat(truncating: py)
        let scale = CGFloat(truncating: density)
        guard x >= 0, y >= 0, scale > 0, scale <= 4 else { throw ProbeError.display }
        try socket.send(["op": "enter", "index": index])
        let command = try socket.row()
        if command["op"] as? String == "end" { return command }
        guard command["op"] as? String == "entered", command["index"] as? Int == index,
              let start = command["entry"] as? String, let entry = UInt64(start) else {
            throw ProbeError.protocolError
        }
        do {
            let before = try observe(app, x: x, y: y, scale: scale, width: width, color: 0x0066ff, lowerBound: entry)
            guard app.state == .runningForeground else { throw ProbeError.lifecycle }
            let location = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
                .withOffset(CGVector(dx: x + 32, dy: y + 24))
            let touch = now()
            location.tap()
            let after = try observe(app, x: x, y: y, scale: scale, width: width - 50, color: 0xffaa00, lowerBound: touch)
            try socket.send(["op": "observed", "index": index, "before": before, "after": after])
        } catch {
            try socket.send(["op": "failed", "index": index])
        }
        return try socket.row()
    }

    func testAll() throws {
        continueAfterFailure = false
        let (listener, port) = try ProbeSocket.open()
        let app = XCUIApplication()
        let token = UUID().uuidString
        let receipt = UUID().uuidString
        app.launchEnvironment = ["DP_RUN_PORT": String(port), "DP_RUN_KEY": token, "DP_ACK_KEY": receipt]
        app.launch()
        let socket = try listener.acceptApp()
        let hello = try socket.row()
        guard hello["key"] as? String == token,
              hello["sha"] as? String == "__BUILD_SHA__",
              let count = hello["count"] as? Int, count == __TRIAL_COUNT__ else {
            throw ProbeError.protocolError
        }
        try socket.send(["key": receipt])
        for index in 0..<count {
            let result = try autoreleasepool { try run(socket, app, index) }
            guard result["op"] as? String == "end", result["index"] as? Int == index,
                  let last = result["last"] as? Bool, let cell = result["cell"] as? Int else {
                throw ProbeError.protocolError
            }
            if last { print("DOMPORT_STARTUP_CELL \(cell)") }
        }
    }
}
