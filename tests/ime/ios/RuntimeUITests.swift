#if DOMPORT_RUNTIME
import XCTest

@MainActor final class RuntimeUITests: XCTestCase {
    func testHostedComposition() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["domport-ime-test"]
        app.launch()
        let status = app.staticTexts["ime.status"]
        func stage(_ name: String) {
            let item = expectation(for: NSPredicate(format: "label == %@ OR label == 'Failed'", name),
                                   evaluatedWith: status)
            wait(for: [item], timeout: 14)
            XCTAssertEqual(status.label, name)
            let image = XCTAttachment(screenshot: app.screenshot())
            image.name = name
            image.lifetime = .keepAlways
            add(image)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = name + "-hierarchy"
            tree.lifetime = .keepAlways
            add(tree)
        }
        func tap(_ y: CGFloat) {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 114, dy: 125 + y)).tap()
        }
        stage("Ready")
        XCTAssertTrue(app.textFields.firstMatch.exists)
        tap(25)
        stage("Next")
        tap(83)
        stage("Report")
        tap(154)
        stage("Finished")
    }
}
#endif
