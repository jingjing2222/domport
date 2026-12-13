import XCTest

@MainActor final class LifecycleUITests: XCTestCase {
    func testProgressivePresentation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let status = app.staticTexts["lifecycle.status"]
        for phase in ["Before EOF", "Interactive", "Ready", "Styled first", "Restored"] {
            let ready = expectation(
                for: NSPredicate(format: "label BEGINSWITH %@ OR label BEGINSWITH 'Failed'", phase), evaluatedWith: status)
            wait(for: [ready], timeout: 35)
            XCTAssertTrue(status.label.hasPrefix(phase), status.label)
            // Full builds expose the semantic button. The stand-alone
            // lifecycle build exposes the mounted UIButton directly.
            let matches = app.buttons.matching(NSPredicate(format: "label == %@", phase))
            let button = matches.element
            XCTAssertTrue(button.waitForExistence(timeout: 5))
            XCTAssertEqual(matches.count, 1)
            let identifier = button.identifier
            XCTAssertTrue(identifier == "lifecycle.advance" ||
                identifier.range(of: #"^domport\.node\.[1-9][0-9]*$"#, options: .regularExpression) != nil,
                "Unexpected lifecycle control " + identifier)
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
