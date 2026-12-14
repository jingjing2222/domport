import XCTest

@MainActor final class LayoutUITests: XCTestCase {
    func testNativeLayoutAfterTapAndRotation() {
        continueAfterFailure = false
        let device = XCUIDevice.shared
        device.orientation = .portrait
        defer { device.orientation = .portrait }
        let app = XCUIApplication()
        app.launch()
        let status = app.staticTexts["layout.status"]
        let target = app.buttons["Change image"]
        var identity: String?
        func check(_ prefix: String, width: CGFloat) {
            let ready = expectation(for: NSPredicate(format: "label BEGINSWITH %@ OR label BEGINSWITH 'Failed'", prefix),
                                    evaluatedWith: status)
            wait(for: [ready], timeout: 20)
            XCTAssertTrue(status.label.hasPrefix(prefix), status.label)
            XCTAssertTrue(target.waitForExistence(timeout: 5))
            XCTAssertTrue(target.identifier.hasPrefix("domport.node."))
            if let identity { XCTAssertEqual(target.identifier, identity) }
            else { identity = target.identifier }
            XCTAssertEqual(target.frame.width, width, accuracy: 0.5)
            XCTAssertEqual(target.frame.height, 45, accuracy: 0.5)
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = status.label
            image.lifetime = .keepAlways
            add(image)
            let trace = XCTAttachment(string: app.debugDescription)
            trace.name = prefix + " native hierarchy"
            trace.lifetime = .keepAlways
            add(trace)
        }
        check("portrait initial 24x12", width: 90)
        // This lies inside the transformed view and outside its layout frame.
        target.coordinate(withNormalizedOffset: CGVector(dx: 0.82, dy: 0.85)).tap()
        check("portrait tapped 12x24", width: 120)
        device.orientation = .landscapeLeft
        check("landscape tapped 12x24", width: 120)
        XCTAssertGreaterThan(app.frame.width, app.frame.height)
        device.orientation = .portrait
        check("portrait tapped 12x24", width: 120)
        XCTAssertLessThan(app.frame.width, app.frame.height)
    }
}
