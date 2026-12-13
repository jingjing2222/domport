#if DOMPORT_RUNTIME && targetEnvironment(simulator)
import XCTest

@MainActor final class RuntimeUITests: XCTestCase {
    func testSimulatorInteraction() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let status = app.staticTexts["interaction.status"]
        var states = [String]()
        func observe(_ expected: String) {
            let ready = expectation(for: NSPredicate(format: "label == %@", expected), evaluatedWith: status)
            wait(for: [ready], timeout: 45)
            states.append(expected)
        }
        func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 16 + x, dy: 125 + y))
        }
        func drag(_ start: CGFloat, _ end: CGFloat) {
            point(145, start).press(forDuration: 0.03, thenDragTo: point(145, end),
                                    withVelocity: .fast, thenHoldForDuration: 0)
        }
        observe("Ready")
        drag(103, 54)
        drag(214, 135)
        observe("Nested")
        point(85, 170).tap()
        point(85, 170).tap()
        point(120, 264).tap()
        observe("Script")
        drag(396, 245)
        observe("Feedback")
        point(128, 24).tap()
        observe("Recorded")
        let receipt = XCTAttachment(string: states.joined(separator: "\n"))
        receipt.name = "interaction-states"
        receipt.lifetime = .keepAlways
        add(receipt)
    }
}
#endif
