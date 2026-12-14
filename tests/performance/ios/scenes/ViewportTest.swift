import XCTest
@MainActor final class StartupTests: XCTestCase {
    func testAll() throws {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["domport.bench.viewport"].waitForExistence(timeout: 12))
        print("DOMPORT_STARTUP_CELL 0")
    }
}
