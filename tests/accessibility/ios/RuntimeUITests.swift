#if DOMPORT_RUNTIME
import XCTest

@MainActor final class RuntimeUITests: XCTestCase {
    func testAssistiveTraversal() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["domport-accessibility-test"]
        app.launch()
        let status = app.staticTexts["access.status"]
        for phase in ["Ready", "Flattened", "Finished", "Retired"] {
            let step = expectation(for: NSPredicate(format: "label == %@ OR label == 'Failed'", phase),
                                   evaluatedWith: status)
            wait(for: [step], timeout: 12)
            XCTAssertEqual(status.label, phase)
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = phase
            image.lifetime = .keepAlways
            add(image)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = phase + "-hierarchy"
            tree.lifetime = .keepAlways
            add(tree)
            if phase != "Retired" {
                XCTAssertTrue(app.textFields["domport.node.4"].exists)
                XCTAssertTrue(app.buttons["domport.node.5"].exists)
                app.buttons["access.advance"].tap()
            }
        }
    }
}
#endif
