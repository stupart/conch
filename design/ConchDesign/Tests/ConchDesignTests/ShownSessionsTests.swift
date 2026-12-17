import XCTest
@testable import ConchDesign

final class ShownSessionsTests: XCTestCase {
    func testTheSessionOnTopIsTheOneShownHoweverTheScreenUnderItComesAndGoes() {
        var shown = ShownSessions()
        let under = UUID(), over = UUID()
        shown.show("first", key: under)
        shown.show("second", key: over)
        // The screen underneath says again what it shows, and then that it is covered: neither moves the one on top.
        shown.show("first", key: under)
        XCTAssertEqual(shown.current, "second")
        shown.hide(key: under)
        XCTAssertEqual(shown.current, "second")
        shown.hide(key: over)
        XCTAssertNil(shown.current)
    }
}
