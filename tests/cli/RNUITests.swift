import XCTest

@MainActor final class RNUITests: XCTestCase {
    func testDocument() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        for index in 1...2 {
            XCTAssertTrue(app.staticTexts["Presented \(index)"].waitForExistence(timeout: 25), app.debugDescription)
            #if DP_STANDARD
                let box = app.buttons["width-300"]
                XCTAssertTrue(box.waitForExistence(timeout: 8), app.debugDescription)
                XCTAssertEqual(box.frame.width, 300, accuracy: 1)
                capture("\(index)-before")
                box.tap()
                let changed = app.buttons["width-200"]
                XCTAssertTrue(changed.waitForExistence(timeout: 8), app.debugDescription)
                XCTAssertEqual(changed.frame.width, 200, accuracy: 1)
                capture("\(index)-after")
            #else
                capture("\(index)-document")
            #endif
            if index == 1 { app.buttons["Reload"].tap() }
        }
        app.buttons["Dispose"].tap()
        XCTAssertTrue(app.staticTexts["Closed"].waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertFalse(app.buttons["width-200"].exists)
        capture("closed")
    }

    private func capture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
        let tree = XCTAttachment(string: XCUIApplication().debugDescription)
        tree.name = name + "-hierarchy"
        tree.lifetime = .keepAlways
        add(tree)
    }
}
