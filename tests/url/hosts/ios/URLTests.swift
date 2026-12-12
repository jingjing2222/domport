import XCTest

@MainActor final class URLTests: XCTestCase {
    func testNavigation() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let control = app.buttons["navigation"]
        func wait(_ label: String) {
            let ready = expectation(for: NSPredicate(format: "label == %@ OR label == 'error'", label), evaluatedWith: control)
            self.wait(for: [ready], timeout: 18)
            XCTAssertEqual(control.label, label, app.debugDescription)
        }
        func capture(_ label: String) {
            let screenshot = XCTAttachment(screenshot: app.screenshot())
            screenshot.name = label
            screenshot.lifetime = .keepAlways
            add(screenshot)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = label + "-hierarchy"
            tree.lifetime = .keepAlways
            add(tree)
        }
        func documentTap(_ text: String) {
            let node = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", text)).firstMatch
            XCTAssertTrue(node.exists, app.debugDescription)
            XCTAssertGreaterThan(node.frame.height, 0)
            node.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.5)).tap()
        }
        wait("trusted")
        control.tap()
        wait("shown1")
        capture("home")
        documentTap("Next page")
        wait("shown2")
        capture("next")
        for n in 3...5 { control.tap(); wait("shown" + String(n)) }
        documentTap("Jump")
        wait("fragment")
        documentTap("Submit")
        wait("shown6")
        capture("submitted")
        for step in ["cancelled", "empty", "download", "shown7", "failed", "shown8", "shown9"] {
            control.tap()
            wait(step)
            if ["download", "shown7", "shown8", "shown9"].contains(step) { capture(step) }
        }
        control.tap()
        wait("closed")
    }
}
