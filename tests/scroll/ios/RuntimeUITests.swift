#if DOMPORT_RUNTIME
import XCTest

@MainActor final class RuntimeUITests: XCTestCase {
    func testNestedNativeMomentum() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let status = app.staticTexts["scroll.status"]
        func waitFor(_ state: String) {
            let item = expectation(for: NSPredicate(format: "label == %@", state), evaluatedWith: status)
            wait(for: [item], timeout: 12)
        }
        func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 16 + x, dy: 125 + y))
        }
        func drag(_ start: CGFloat, _ end: CGFloat) {
            point(145, start).press(forDuration: 0.03, thenDragTo: point(145, end),
                                    withVelocity: .fast, thenHoldForDuration: 0)
        }
        func capture(_ state: String) {
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = state
            image.lifetime = .keepAlways
            add(image)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = state + "-hierarchy"
            tree.lifetime = .keepAlways
            add(tree)
        }
        waitFor("Ready")
        capture("first")
        point(195, 470).tap()
        point(205, 470).tap()
        point(80, 470).press(forDuration: 0.03, thenDragTo: point(25, 390),
                             withVelocity: .fast, thenHoldForDuration: 0)
        waitFor("Panel")
        drag(341, 271)
        point(235, 470).press(forDuration: 0.03, thenDragTo: point(291, 470),
                              withVelocity: .fast, thenHoldForDuration: 0)
        drag(103, 54)
        point(195, 214).press(forDuration: 0.03, thenDragTo: point(140, 135),
                              withVelocity: .fast, thenHoldForDuration: 0)
        waitFor("Nested")
        point(85, 170).tap()
        point(85, 170).tap()
        point(120, 264).tap()
        waitFor("Script")
        capture("nested")
        drag(396, 245)
        waitFor("Finished")
        capture("final")
    }
}
#endif
