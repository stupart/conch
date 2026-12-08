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

    /// A published layout: teams A and B, the session s in A, at revision `rev`.
    private func published(rev: Int) throws -> SidebarLayout {
        try JSONDecoder().decode(SidebarLayout.self, from: Data(#"{"v":1,"groups":[{"id":"group:a","name":"A"},{"id":"group:b","name":"B"}],"placements":{"s":"group:a"},"rows":{},"sections":["group:a","group:b"],"rev":\#(rev)}"#.utf8))
    }

    private func move(_ into: String) -> SidebarLayoutSaves.Change {
        { $0.moving("s", into: into, before: nil, shown: [SessionFolder(id: "group:a", name: "A", sessionIDs: ["s"]), SessionFolder(id: "group:b", name: "B", sessionIDs: [])]) }
    }

    /// The daemon's answer to `sent`: saved as sent, at the next revision.
    private func answer(_ sent: SidebarLayout?) throws -> SidebarLayout {
        var merged = try XCTUnwrap(sent)
        merged.rev += 1
        return merged
    }

    /// The user drags s to B and straight back to A: the second save waits for the first's answer and is built on it,
    /// naming its revision, so the daemon reads the move back as his and s ends where it began.
    func testOneSaveAtATimeSoAChangeUndoneBeforeTheAnswerEndsWhereItBegan() throws {
        var saves = SidebarLayoutSaves()
        let five = try published(rev: 5)
        let first = try XCTUnwrap(saves.change(move("group:b"), published: five))
        XCTAssertEqual(try sent(first)["base"] as? Int, 5)
        XCTAssertNil((try sent(first)["layout"] as? [String: Any])?["rev"])
        XCTAssertNil(saves.change(move("group:a"), published: five), "waits for the first save's answer")
        XCTAssertEqual(saves.current(published: five).placements, ["s": "group:a"])

        let second = try XCTUnwrap(saves.saved(as: try answer(first), published: five))
        XCTAssertEqual(try sent(second)["base"] as? Int, 6)
        XCTAssertEqual(second.placements, ["s": "group:a"])
        XCTAssertNil(saves.saved(as: try answer(second), published: five))
        XCTAssertEqual(saves.current(published: five).placements, ["s": "group:a"])
        XCTAssertEqual(saves.current(published: five).rev, 7)
        // A layout published later is shown in place of the answer.
        saves.published(try published(rev: 8))
        XCTAssertEqual(saves.current(published: try published(rev: 8)).rev, 8)
    }

    func testThreeChangesQueuedBehindASaveAllLandInTheNext() throws {
        var saves = SidebarLayoutSaves()
        let five = try published(rev: 5)
        let first = saves.change(move("group:b"), published: five)
        XCTAssertNil(saves.change({ $0.renamingGroup("group:a", to: "Alpha") }, published: five))
        XCTAssertNil(saves.change({ $0.settingPriority(.top, of: "group:b") }, published: five))
        XCTAssertNil(saves.change({ $0.renamingGroup("group:b", to: "Beta") }, published: five))
        let next = try XCTUnwrap(saves.saved(as: try answer(first), published: five))
        XCTAssertEqual(next.groups, [SidebarLayout.Group(id: "group:a", name: "Alpha"), SidebarLayout.Group(id: "group:b", name: "Beta", priority: .top)])
        XCTAssertEqual(next.placements, ["s": "group:b"])
        XCTAssertEqual(next.rev, 6)
    }

    /// A refused save is said, and what was queued behind it is made again on the layout that stands: the daemon's, sent
    /// with the refusal, at its revision.
    func testARefusedSaveIsSaidAndTheQueuedChangeIsRebuiltOnTheLayoutThatStands() throws {
        var saves = SidebarLayoutSaves()
        let five = try published(rev: 5)
        _ = saves.change(move("group:b"), published: five)
        XCTAssertNil(saves.change({ $0.renamingGroup("group:a", to: "Alpha") }, published: five))
        let next = try XCTUnwrap(saves.refused("Not saved", standing: try published(rev: 9), published: five))
        XCTAssertEqual(saves.refusal, "Not saved")
        XCTAssertEqual(next.placements, ["s": "group:a"])
        XCTAssertEqual(next.groups.map(\.name), ["Alpha", "B"])
        XCTAssertEqual(try sent(next)["base"] as? Int, 9)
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
