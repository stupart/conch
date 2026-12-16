import XCTest
@testable import ConchDesign

/// The Mac's session list scrolls itself only when asked, never for a state the daemon publishes (2026-12-16).
final class SidebarScrollTests: XCTestCase {
    /// The user picks a session at the foot of the list and scrolls back up. Sessions start and end turns, which moves
    /// rows in the daemon's order (by status), and agents come and go under them: the list stays where he scrolled it,
    /// with his pick and with none. A session he picks before its row is published is brought into view once it is.
    func testStatesPublishedAfterAPickLeaveTheListWhereTheUserScrolledIt() {
        var scroll = SidebarScroll()
        var drawn: Set<String> = ["a", "b", "c"]
        func update(picked: String?, viewed: String?, rows: [String]) -> String? {
            scroll.update(to: .init(picked: picked, viewed: viewed, undoing: nil, rows: rows)) { place in
                guard case let .session(id) = place, drawn.contains(id) else { return nil }
                return id
            }
        }

        XCTAssertEqual(update(picked: "c", viewed: "c", rows: ["a", "b", "c"]), "c")
        XCTAssertNil(update(picked: "c", viewed: "c", rows: ["b", "c", "a"]), "a ended its turn and its row moved")
        XCTAssertNil(update(picked: "c", viewed: "c", rows: ["b", "c", "a", "a-agent"]), "an agent started under a")
        XCTAssertNil(update(picked: nil, viewed: "b", rows: ["b", "c", "a"]), "he let his pick go")
        XCTAssertNil(update(picked: nil, viewed: "a", rows: ["a", "b", "c"]), "the work moved to another session")

        XCTAssertNil(update(picked: "d", viewed: "a", rows: ["a", "b", "c"]), "a session just started, not published yet")
        drawn.insert("d")
        XCTAssertEqual(update(picked: "d", viewed: "d", rows: ["d", "a", "b", "c"]), "d")
        XCTAssertNil(update(picked: "d", viewed: "d", rows: ["a", "d", "b", "c"]))
    }
}
