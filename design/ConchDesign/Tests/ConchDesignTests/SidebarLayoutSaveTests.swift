import XCTest
@testable import ConchDesign

/// The Mac's layout saves name the revision they were built from, so the daemon keeps what an agent made since
/// (2026-12-08); and a header dropped on another's reorders unless the pointer rested on a team's middle first.
final class SidebarLayoutSaveTests: XCTestCase {
    private func layout(rev: Int, groups: String = #"{"id":"group:a","name":"A"},{"id":"group:b","name":"B"}"#) throws -> SidebarLayout {
        try JSONDecoder().decode(SidebarLayout.self, from: Data(#"{"v":1,"groups":[\#(groups)],"placements":{},"rows":{},"sections":["group:a","group:b"],"rev":\#(rev)}"#.utf8))
    }

    private func sent(_ layout: SidebarLayout) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(SidebarLayoutSave(layout))) as? [String: Any])
    }

    private let shown = [SessionFolder(id: "group:a", name: "A", sessionIDs: []), SessionFolder(id: "group:b", name: "B", sessionIDs: [])]

    func testASaveNamesTheRevisionItWasBuiltFromAndTheNextIsBuiltFromTheNewestLayout() throws {
        var draft = SidebarLayoutDraft()
        let seven = try layout(rev: 7)
        let moved = draft.current(published: seven).movingSection("group:b", onto: "group:a", shown: shown)
        draft.changed(to: moved)
        let first = try sent(moved)
        XCTAssertEqual(first["base"] as? Int, 7)
        XCTAssertNil((first["layout"] as? [String: Any])?["rev"])

        // The daemon's answer, merged with a team an agent made meanwhile: the next change is built from it.
        let merged = try layout(rev: 9, groups: #"{"id":"group:a","name":"A"},{"id":"group:b","name":"B"},{"id":"group:c","name":"C"}"#)
        draft.saved(moved, as: merged)
        let next = draft.current(published: seven).renamingGroup("group:a", to: "Alpha")
        XCTAssertEqual(try sent(next)["base"] as? Int, 9)
        XCTAssertEqual(next.groups.map(\.id), ["group:a", "group:b", "group:c"])

        // A layout published later replaces both.
        draft.published()
        XCTAssertEqual(draft.current(published: try layout(rev: 10)).rev, 10)
    }

    /// An answer to a change already overtaken by the next one is left alone; a refused change shows the published one.
    func testAnAnswerToAnOvertakenChangeIsLeftAloneAndARefusedOneIsUndone() throws {
        var draft = SidebarLayoutDraft()
        let seven = try layout(rev: 7)
        let first = seven.renamingGroup("group:a", to: "One")
        let second = first.renamingGroup("group:b", to: "Two")
        draft.changed(to: first)
        draft.changed(to: second)
        draft.saved(first, as: try layout(rev: 8))
        XCTAssertEqual(draft.current(published: seven), second)
        draft.refused(second)
        XCTAssertEqual(draft.current(published: seven), seven)
    }

    /// A quick drop takes its place beside the header, as before teams nested; only a rest on a team's middle nests.
    func testAQuickDropReordersAndOnlyARestOnATeamsMiddleNests() {
        let height = 26.0
        func zone(_ y: Double, resting: TimeInterval = 0, team: Bool = true, below: Bool = true) -> SidebarSectionDrop {
            SidebarHeaderHit.zone(y: y, height: height, restingFor: resting, canNest: team, drawnBelow: below)
        }
        XCTAssertEqual(zone(13), .before)
        XCTAssertEqual(zone(4, resting: 2), .before)
        XCTAssertEqual(zone(13, resting: 0.3), .before)
        XCTAssertEqual(zone(13, resting: 0.6), .into)
        XCTAssertEqual(zone(24, resting: 2), .before)
        XCTAssertEqual(zone(13, resting: 2, team: false), .before)
        // The lower half goes after the header only when nothing is drawn under it, so the line below it is where it lands.
        XCTAssertEqual(zone(20, below: false), .after)
        XCTAssertEqual(zone(8, below: false), .before)
    }
}
