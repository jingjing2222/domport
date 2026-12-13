import XCTest

@MainActor final class SourceTests: XCTestCase {
    func testEntry() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let control = app.buttons["entry"]
        func observe(_ label: String) {
            let ready = expectation(for: NSPredicate(format: "label == %@ OR label == 'error'", label), evaluatedWith: control)
            self.wait(for: [ready], timeout: 22)
            XCTAssertEqual(control.label, label, app.debugDescription)
            let screenshot = XCTAttachment(screenshot: app.screenshot())
            screenshot.name = label
            screenshot.lifetime = .keepAlways
            add(screenshot)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = label + "-hierarchy"
            tree.lifetime = .keepAlways
            add(tree)
        }
        for page in 1...4 {
            observe("shown" + String(page))
            let origin = control.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 1))
            origin.withOffset(CGVector(dx: 56, dy: 24)).tap()
            observe("edited" + String(page))
            control.tap()
        }
        observe("closed")
    }
}
