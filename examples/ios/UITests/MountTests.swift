import XCTest

@MainActor final class MountTests: XCTestCase {
    func testFixtureTapAndRemoval() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let box = app.buttons["mount.box"]
        let status = app.staticTexts["mount.status"]
        XCTAssertTrue(box.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(box.frame.width, 300, accuracy: 0.01)
        XCTAssertEqual(box.frame.height, 48, accuracy: 0.01)
        XCTAssertTrue(status.label.contains("1 created · 0 taps"))
        capture("01-created", app: app)

        // Tap the same 25 × 24 CSS pixel location as contracts/fixtures/input.json.
        box.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 25, dy: 24)).tap()
        let changed = expectation(for: NSPredicate(format: "label CONTAINS %@", "1 created · 1 tap"),
                                  evaluatedWith: status)
        wait(for: [changed], timeout: 5)
        XCTAssertTrue(status.label.contains("Original UIView"))
        XCTAssertEqual(box.frame.width, 200, accuracy: 0.01)
        XCTAssertEqual(box.frame.height, 48, accuracy: 0.01)
        capture("02-updated", app: app)

        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        XCTAssertGreaterThan(app.frame.width, app.frame.height)
        XCTAssertEqual(box.frame.width, 200, accuracy: 0.01)
        XCTAssertEqual(box.frame.height, 48, accuracy: 0.01)
        XCTAssertTrue(status.label.contains("Original UIView"))
        capture("02-rotated", app: app)

        app.buttons["mount.remove"].tap()
        XCTAssertFalse(box.exists)
        XCTAssertTrue(status.label.contains("0 attached"))
        XCTAssertTrue(status.label.contains("Detached and destroyed"))
        capture("03-destroyed", app: app)
    }

    private func capture(_ name: String, app: XCUIApplication) {
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
        let tree = XCTAttachment(string: app.debugDescription)
        tree.name = name + "-hierarchy"
        tree.lifetime = .keepAlways
        add(tree)
    }
}
