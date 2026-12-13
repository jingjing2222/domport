import XCTest

@MainActor final class RecoveryUITests: XCTestCase {
    func testEntryIsolation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        func capture(_ label: String) {
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = label
            image.lifetime = .keepAlways
            add(image)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = label + "-hierarchy"
            tree.lifetime = .keepAlways
            add(tree)
        }
        for (generation, width, smaller, checkpoint) in [(1, 300, 250, "staged-2"), (2, 180, 130, "stable-2")] {
            XCTAssertTrue(app.staticTexts["Presented \(generation)"].waitForExistence(timeout: 20), app.debugDescription)
            let active = app.buttons["width-\(width)"]
            let status = expectation(for: NSPredicate(format: "value == %@", checkpoint), evaluatedWith: active)
            wait(for: [status], timeout: 25)
            XCTAssertEqual(active.frame.width, CGFloat(width), accuracy: 1)
            capture("\(generation)-before")
            active.tap()
            let changed = app.buttons["width-\(smaller)"]
            XCTAssertTrue(changed.waitForExistence(timeout: 10), app.debugDescription)
            XCTAssertEqual(changed.frame.width, CGFloat(smaller), accuracy: 1)
            capture("\(generation)-after")
            if generation == 1 { app.buttons["Reload"].tap() }
        }
        app.buttons["Dispose"].tap()
        XCTAssertTrue(app.staticTexts["Closed"].waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertFalse(app.buttons["width-130"].exists)
        capture("closed")
    }
}
