import XCTest

@MainActor final class LifecycleUITests: XCTestCase {
    func testProgressivePresentation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let status = app.staticTexts["lifecycle.status"]
        let button = app.buttons["lifecycle.advance"]
        for phase in ["Before EOF", "Interactive", "Ready", "Styled first", "Restored"] {
            let ready = expectation(
                for: NSPredicate(format: "label BEGINSWITH %@ OR label BEGINSWITH 'Failed'", phase), evaluatedWith: status)
            wait(for: [ready], timeout: 35)
            XCTAssertTrue(status.label.hasPrefix(phase), status.label)
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            XCTAssertEqual(button.label, phase)
            XCTAssertTrue(button.isHittable)
            XCTAssertEqual(button.frame.width, phase == "Styled first" ? 123 : 208, accuracy: 1)
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = phase
            image.lifetime = .keepAlways
            add(image)
            let hierarchy = XCTAttachment(string: app.debugDescription)
            hierarchy.name = phase + " native hierarchy"
            hierarchy.lifetime = .keepAlways
            add(hierarchy)
            if phase != "Restored" { button.tap() }
        }
    }
}
