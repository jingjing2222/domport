#if DOMPORT_RUNTIME
import XCTest
import UIKit

@MainActor final class RuntimeUITests: XCTestCase {
    func testStandard() { exercise(variant: false) }
    func testVariant() { exercise(variant: true) }

    private func exercise(variant: Bool) {
        continueAfterFailure = false
        let app = XCUIApplication()
        if variant { app.launchArguments += ["--variant"] }
        app.launch()
        let box = app.buttons["runtime.box"]
        let status = app.staticTexts["runtime.status"]
        func waitFor(_ label: String) {
            let ready = expectation(for: NSPredicate(format: "label BEGINSWITH %@", label), evaluatedWith: status)
            wait(for: [ready], timeout: 15)
        }
        waitFor("Mounted")
        XCTAssertTrue(box.exists, app.debugDescription)
        XCTAssertGreaterThan(box.frame.width, 25)
        XCTAssertGreaterThan(box.frame.height, 24)
        let original = box.frame.size
        capture("01-runtime-first", app: app, box: box)
        box.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 25, dy: 24)).tap()
        waitFor("Updated")
        XCTAssertTrue(box.exists)
        capture("02-runtime-updated", app: app, box: box)
        app.buttons["runtime.reload"].tap()
        waitFor("Reloaded")
        XCTAssertEqual(box.frame.size, original)
        capture("03-runtime-reloaded", app: app, box: box)
        app.buttons["runtime.dispose"].tap()
        waitFor("Disposed")
        XCTAssertFalse(box.exists)
        capture("04-runtime-closed", app: app, box: nil)
    }

    // Read a pixel back from the simulator's composited screenshot. This is
    // independent of UIColor properties and the app's own trace.
    private func centerPixel(_ box: XCUIElement) -> String {
        guard let image = box.screenshot().image.cgImage,
              let sample = image.cropping(to: CGRect(x: image.width / 2, y: image.height / 2,
                                                     width: 1, height: 1)),
              let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8,
                                      bytesPerRow: 4, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let buffer = context.data else {
            XCTFail("Unable to sample the mounted view")
            return ""
        }
        context.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return (0..<4).map { String(buffer.load(fromByteOffset: $0, as: UInt8.self)) }.joined(separator: ",")
    }

    private func capture(_ name: String, app: XCUIApplication, box: XCUIElement?) {
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
        let frame = box.map { "Observed CSS width=\($0.frame.width) height=\($0.frame.height) rgba=\(centerPixel($0))\n" } ?? ""
        let tree = XCTAttachment(string: frame + app.debugDescription)
        tree.name = name + "-hierarchy"
        tree.lifetime = .keepAlways
        add(tree)
    }
}
#endif
