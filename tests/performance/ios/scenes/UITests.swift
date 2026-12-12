import XCTest
import UIKit

@MainActor final class StartupTests: XCTestCase {
    private func point(_ raw: Any?) throws -> CGPoint {
        guard let pair = raw as? [NSNumber], pair.count == 2 else { throw ProbeError.protocolError }
        return CGPoint(x: CGFloat(truncating: pair[0]), y: CGFloat(truncating: pair[1]))
    }

    // Corroborate every mounted label from the same OS screenshot as the
    // enclosing marker. This never schedules additional capture attempts
    // after an already accepted frame or includes them in its timestamp.
    private func painted(_ scope: JSONRow, _ image: UIImage, _ origin: CGPoint,
                         _ scale: CGFloat) throws -> JSONRow? {
        guard var labels = scope["labels"] as? [JSONRow], !labels.isEmpty else { throw ProbeError.display }
        for index in labels.indices {
            let pixels = try MarkerPixels(image, labels[index], origin, scale)
            guard pixels.ink > 0, pixels.ink < pixels.area else { return nil }
            labels[index]["pixelSHA256"] = pixels.hash
            labels[index]["ink"] = pixels.ink
            labels[index]["area"] = pixels.area
        }
        var observed = scope
        observed["labels"] = labels
        return observed
    }

    private func observe(_ request: JSONRow, _ app: XCUIApplication, _ previous: UIImage?,
                         _ earlier: JSONRow?) throws -> JSONRow {
        guard let marker = request["marker"] as? JSONRow, let scale = request["scale"] as? CGFloat, scale > 0,
              let lower = request["start"] as? String, let initial = UInt64(lower) else { throw ProbeError.protocolError }
        let origin = try point(request["origin"])
        // A same-color contraction leaves every pixel *inside* the new
        // bounds unchanged. Compare the union on both sides of the input.
        var comparison = marker
        if let earlier, let before = earlier["rect"] as? [NSNumber], let after = marker["rect"] as? [NSNumber] {
            func region(_ box: [NSNumber]) throws -> CGRect {
                guard box.count == 4 else { throw ProbeError.protocolError }
                let r = box.map { CGFloat(truncating: $0) }
                return CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
            }
            let both = try region(before).union(region(after))
            comparison["rect"] = [both.minX, both.minY, both.width, both.height]
        }
        let pending = try previous.map { try MarkerPixels($0, comparison, origin, scale).hash }
        var earliest = initial
        guard let limit = request["deadline"] as? String, let expires = UInt64(limit),
              initial < expires, expires <= now() + 12_000_000_000 else { throw ProbeError.protocolError }
        var attempts = 0
        while now() < expires {
            guard app.state == .runningForeground else { throw ProbeError.lifecycle }
            let start = now()
            let shot = app.screenshot()
            let end = now()
            let pixels = try MarkerPixels(shot.image, marker, origin, scale)
            attempts += 1
            let text = marker["text"] as? String ?? ""
            let exact = (marker["rect"] as? [NSNumber]).flatMap { rect in
                pixels.pixelBounds.map { observed in
                    zip(rect, observed).allSatisfy { abs(CGFloat(truncating: $0) * scale - $1) <= 1.1 }
                }
            } ?? false
            let enough = text.isEmpty ? exact && pixels.ink * 10 >= pixels.area * 9 :
                pixels.ink > 0 && pixels.ink < pixels.area
            let changed = try pending == nil ? nil : MarkerPixels(shot.image, comparison, origin, scale).hash
            if enough && (pending == nil || changed != pending) {
                var measured = marker
                if let scope = marker["scope"] as? JSONRow {
                    guard let proof = try painted(scope, shot.image, origin, scale) else {
                        earliest = start
                        continue
                    }
                    measured["scope"] = proof
                }
                measured["observationStartNs"] = lower
                measured["deadlineNs"] = limit
                measured["earliestNs"] = String(earliest)
                measured["sampleStartNs"] = String(start)
                measured["latestNs"] = String(end)
                measured["samples"] = attempts
                measured["ink"] = pixels.ink
                if let bounds = pixels.pixelBounds { measured["pixelBounds"] = bounds }
                measured["regionSHA256"] = pixels.hash
                measured["pixelSHA256"] = changed ?? pixels.hash
                var reply: JSONRow = ["marker": measured]
                if let pending, let changed, let rect = comparison["rect"] {
                    reply["change"] = ["before": pending, "after": changed, "rect": rect]
                }
                return reply
            }
            earliest = start
        }
        throw ProbeError.display
    }

    private func run(_ socket: ProbeSocket, _ app: XCUIApplication) throws {
        var baseline: UIImage?
        var earlier: JSONRow?
        var index: Int?
        while true {
            let request = try socket.row()
            guard let op = request["op"] as? String, let current = request["index"] as? Int,
                  index == nil || index == current else { throw ProbeError.protocolError }
            index = current
            if op == "end" {
                print("DOMPORT_STARTUP_CELL \(current)")
                return
            }
            var result = JSONRow()
            do {
                guard app.state == .runningForeground else { throw ProbeError.lifecycle }
                func coordinate(_ raw: Any?) throws -> XCUICoordinate {
                    let p = try point(raw)
                    return app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: p.x, dy: p.y))
                }
                switch op {
                case "observe":
                    result = try observe(request, app, baseline, earlier)
                    if baseline == nil { earlier = request["marker"] as? JSONRow }
                case "tap":
                    let shot = app.screenshot().image
                    baseline = shot
                    if let tap = request["marker"] as? JSONRow, let scope = tap["scope"] as? JSONRow,
                       let scale = request["scale"] as? CGFloat {
                        let origin = try point(request["origin"])
                        let pixels = try MarkerPixels(shot, tap, origin, scale)
                        guard pixels.ink > 0, pixels.ink < pixels.area,
                              let proof = try painted(scope, shot, origin, scale) else { throw ProbeError.display }
                        var receipt = tap
                        receipt["scope"] = proof
                        receipt["pixelSHA256"] = pixels.hash
                        receipt["ink"] = pixels.ink
                        result["tapMarker"] = receipt
                    }
                    if let images = request["images"] as? [[NSNumber]], !images.isEmpty,
                       let scale = request["scale"] as? CGFloat {
                        let origin = try point(request["origin"])
                        result["images"] = try images.map { rect -> JSONRow in
                            let area: JSONRow = ["rect": rect, "text": "image", "color": "#000000ff"]
                            let pixels = try MarkerPixels(shot, area, origin, scale)
                            return ["rect": rect, "pixelSHA256": pixels.hash]
                        }
                    }
                    let location = try coordinate(request["point"])
                    result["start"] = String(now())
                    location.tap()
                    result["end"] = String(now())
                case "swipe":
                    let start = try coordinate(request["from"]), end = try coordinate(request["to"])
                    result["start"] = String(now())
                    start.press(forDuration: 0.01, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
                    result["end"] = String(now())
                default: throw ProbeError.protocolError
                }
                result["ok"] = true
            } catch { result = ["ok": false] }
            result["index"] = current
            try socket.send(result)
        }
    }

    func testAll() throws {
        continueAfterFailure = false
        let (listener, port) = try ProbeSocket.open()
        let app = XCUIApplication()
        let token = UUID().uuidString, receipt = UUID().uuidString
        app.launchEnvironment = ["DP_RUN_PORT": String(port), "DP_RUN_KEY": token, "DP_ACK_KEY": receipt]
        app.launch()
        let socket = try listener.acceptApp()
        let hello = try socket.row()
        guard hello["key"] as? String == token, hello["sha"] as? String == "__BUILD_SHA__",
              let count = hello["count"] as? Int, count == __TRIAL_COUNT__ else { throw ProbeError.protocolError }
        try socket.send(["key": receipt])
        for _ in 0..<count { try autoreleasepool { try run(socket, app) } }
    }
}
