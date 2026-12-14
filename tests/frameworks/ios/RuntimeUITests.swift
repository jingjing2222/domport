#if DOMPORT_RUNTIME
import XCTest
import UIKit

@MainActor final class RuntimeUITests: XCTestCase {
    func testFrameworks() {
        continueAfterFailure = false
        for name in ["react-client", "react-hydrate", "vue-client", "vue-hydrate"] {
            let app = XCUIApplication()
            app.launchEnvironment["FRAMEWORK_FIXTURE"] = name
            app.launch()
            let status = app.staticTexts["phase"]
            let action = app.buttons.matching(NSPredicate(
                format: "identifier BEGINSWITH 'domport.node.' AND label BEGINSWITH 'Count '")).firstMatch
            let note = app.textFields.matching(NSPredicate(
                format: "identifier BEGINSWITH 'domport.node.' AND label == 'Note'")).firstMatch
            func observe(_ label: String) {
                let ready = expectation(for: NSPredicate(format: "label == %@ OR label BEGINSWITH 'failed'", label),
                                        evaluatedWith: status)
                wait(for: [ready], timeout: 20)
                XCTAssertEqual(status.label, label, app.debugDescription)
            }
            func check(_ label: String) {
                observe(label)
                let shot = XCTAttachment(screenshot: app.screenshot())
                shot.name = "\(name)-\(label)"
                shot.lifetime = .keepAlways
                add(shot)
                let trace = XCTAttachment(string: app.debugDescription)
                trace.name = "\(name)-\(label)-hierarchy"
                trace.lifetime = .keepAlways
                add(trace)
                XCTAssertFalse(app.webViews.firstMatch.exists, "Unexpected web view")
            }
            if name.hasSuffix("-hydrate") {
                check("server")
                XCTAssertTrue(note.isHittable, app.debugDescription)
                note.tap()
                for (index, key) in "preserved".enumerated() {
                    observe("typing\(index)")
                    note.typeText(String(key))
                }
            }
            for count in 0...2 {
                if count > 0 { action.tap() }
                check("count\(count)")
                XCTAssertTrue(action.isHittable, app.debugDescription)
                XCTAssertEqual(action.frame.width, count == 1 ? 176 : 224, accuracy: 0.5)
                if name.hasSuffix("-hydrate") { XCTAssertEqual(note.value as? String, "preserved") }
            }
            app.buttons["close"].tap()
            check("closed")
            XCTAssertFalse(note.exists)
            XCTAssertFalse(action.exists)
            app.terminate()
        }
    }
}
#endif
