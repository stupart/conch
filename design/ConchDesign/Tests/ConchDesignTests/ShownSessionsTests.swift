import XCTest
@testable import ConchDesign

final class ShownSessionsTests: XCTestCase {
    func testTheSessionOnTopIsTheOneShownHoweverTheScreenUnderItComesAndGoes() {
        var shown = ShownSessions()
        let under = UUID(), over = UUID()
        shown.show("first", key: under)
        shown.show("second", key: over)
        // A swipe back that is let go: the screen underneath appears and disappears again.
        shown.show("first", key: under)
        XCTAssertEqual(shown.current, "second")
        shown.hide(key: under)
        XCTAssertEqual(shown.current, "second")
        shown.hide(key: over)
        XCTAssertNil(shown.current)
    }
}
