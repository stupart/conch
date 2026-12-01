import Foundation
import XCTest
@testable import ConchDesign

final class ChiefSidebarTests: XCTestCase {
    private func session(_ id: String, _ folder: String = "/work", parent: String? = nil, startedBy: String? = nil) -> SessionGrouping.Session {
        SessionGrouping.Session(id: id, cwd: folder, workDirs: nil, parentSessionId: parent, startedBySessionId: startedBy)
    }

    func testTheChiefsStartedSessionsAndTheirAgentsStayInItsFamily() {
        let sessions = [session("chief"), session("child", "/child", startedBy: "chief"),
                        session("agent", "/child", parent: "child"), session("other")]
        let result = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: .empty, chief: ChiefJournal(sessionId: "chief"))
        XCTAssertEqual(result.sections.flatMap(\.sessionIDs), ["other"])
        XCTAssertEqual(result.chiefChildren.map(\.id), ["child", "agent"])
        XCTAssertEqual(result.chiefChildren.map(\.depth), [1, 2])
        XCTAssertEqual(result.chiefChildren.map(\.isAgent), [false, true])
        XCTAssertFalse(result.canDrag("child"))
        XCTAssertFalse(result.canMove("child", into: "/work", before: nil))
    }

    func testMovingOneRowPreservesTheSavedSlotsOfRowsNotShown() {
        let section = SessionFolder(id: "group:a", name: "A", sessionIDs: ["one", "lead", "two"])
        let layout = SidebarLayout(groups: [.init(id: "group:a", name: "A")],
                                   rows: ["group:a": ["chief", "one", "lead", "two", "away"]])
        let moved = layout.moving("two", into: "group:a", before: "one", shown: [section],
                                  topLevel: Set(["one", "lead", "two"]))
        XCTAssertEqual(moved.rows["group:a"], ["chief", "two", "one", "lead", "away"])
    }

    func testPublishedFieldsDecodeAndASidebarSaveDoesNotAssignLeads() throws {
        let json = #"{"sessionId":"chief","live":true,"pending":[{"item":"i-1","to":"lead","at":1234}],"waiting":["i-2"],"held":["i-3","i-4"]}"#
        let chief = try JSONDecoder().decode(ChiefJournal.self, from: Data(json.utf8))
        XCTAssertEqual(chief, ChiefJournal(sessionId: "chief", live: true, pending: [.init(item: "i-1", to: "lead", at: 1234)], waiting: ["i-2"], held: ["i-3", "i-4"]))
        XCTAssertEqual([chief.counts.pending, chief.counts.waiting, chief.counts.held], [1, 1, 2])
        XCTAssertNotNil(chief.routeSummary)
        XCTAssertNil(ChiefJournal(sessionId: "chief").routeSummary)
        let oldChief = try JSONDecoder().decode(ChiefJournal.self, from: Data(#"{"sessionId":"chief","waiting":7}"#.utf8))
        XCTAssertEqual(oldChief, ChiefJournal(sessionId: "chief"))
        let stopped = try JSONDecoder().decode(ChiefJournal.self, from: Data(#"{"sessionId":"chief","live":false,"held":["i-1"]}"#.utf8))
        XCTAssertEqual(stopped, ChiefJournal(sessionId: "chief", live: false, held: ["i-1"]))

        let row = try JSONDecoder().decode(ChiefSidebarRow.self, from: Data(#"{"id":"lead","inboxItems":["i-1","i-2"]}"#.utf8))
        XCTAssertEqual(row.inboxItems, ["i-1", "i-2"])
        XCTAssertEqual(try JSONDecoder().decode(ChiefSidebarRow.self, from: Data(#"{"id":"old"}"#.utf8)).inboxItems, [])

        let layout = try JSONDecoder().decode(SidebarLayout.self, from: Data(#"{"groups":[{"id":"group:a","name":"A","lead":"lead"}]}"#.utf8))
        XCTAssertEqual(layout.groups.first?.lead, "lead")
        let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(layout)) as? [String: Any])
        let groups = try XCTUnwrap(encoded["groups"] as? [[String: String]])
        XCTAssertEqual(groups, [["id": "group:a", "name": "A"]])
    }

    func testChiefIsSeparateAndLeadMovesWithItsFamilyWithoutChangingSectionOrder() {
        let sessions = [
            session("chief"), session("other"), session("lead"), session("lead-agent", parent: "lead"),
            session("chief-agent", parent: "chief"), session("started", "/other", startedBy: "chief"),
        ]
        let layout = SidebarLayout(
            groups: [.init(id: "group:a", name: "A", lead: "lead"), .init(id: "group:b", name: "B")],
            placements: ["other": "group:a"], rows: ["group:a": ["other", "lead"]],
            sections: ["group:b", "group:a", "/other"]
        )
        let result = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: layout, chief: ChiefJournal(sessionId: "chief"))
        XCTAssertEqual(result.chiefRowID, "chief")
        XCTAssertEqual(result.chiefChildren.map(\.id), ["chief-agent", "started"])
        XCTAssertEqual(result.sections.map(\.id), ["group:b", "group:a"])
        XCTAssertEqual(result.sections[1].sessionIDs, ["lead", "lead-agent", "other"])
        XCTAssertEqual(result.leads, ["group:a": "lead"])
    }

    func testAmbiguousChiefAndLeadAreNeverMatchedToAGuessedWindowAndTeamsKeepTheirMembers() {
        let sessions = [session("chief#101"), session("chief#102"), session("lead#201"), session("lead#202"), session("team-lead")]
        let layout = SidebarLayout(groups: [
            .init(id: "group:a", name: "A", lead: "lead"), .init(id: "group:b", name: "B", lead: "team-lead"),
        ])
        let team = SessionGrouping.Team(id: "team", name: "Team", task: "Build", memberSessionIDs: ["team-lead"])
        let result = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: layout, teams: [team], chief: ChiefJournal(sessionId: "chief"))
        XCTAssertNil(result.chiefRowID)
        XCTAssertEqual(result.chiefChildren, [])
        XCTAssertEqual(result.leads, [:])
        XCTAssertEqual(result.sections.first(where: { $0.id == "team:team" })?.sessionIDs, ["team-lead"])
        XCTAssertEqual(Set(result.sections.flatMap(\.sessionIDs)), Set(sessions.map(\.id)))
    }

    func testLeadCannotBeDraggedAndNoRowCanBeDroppedAboveIt() throws {
        let sessions = [session("lead"), session("first"), session("second")]
        let layout = SidebarLayout(groups: [.init(id: "group:a", name: "A", lead: "lead")],
                                   placements: ["first": "group:a", "second": "group:a"])
        let result = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: layout)
        XCTAssertFalse(result.canDrag("lead"))
        XCTAssertTrue(result.canDrag("first"))
        XCTAssertFalse(result.canMove("first", into: "group:a", before: "lead"))
        XCTAssertFalse(result.canMove("first", into: "group:a", before: "first"))
        XCTAssertTrue(result.canMove("first", into: "group:a", before: nil))
        XCTAssertFalse(result.moves(for: "first").contains { $0.kind == .up })
        XCTAssertTrue(result.moves(for: "first").contains { $0.kind == .down })
        XCTAssertNil(result.nudging("first", by: -1))
        XCTAssertNotNil(result.nudging("first", by: 1))
    }

    func testMovingUsesUnderlyingOrderRatherThanThePinnedOrProjectedRows() throws {
        let sessions = [session("chief"), session("lead"), session("one"), session("two")]
        var layout = SidebarLayout(groups: [.init(id: "group:a", name: "A", lead: "lead")],
                                   placements: ["chief": "group:a", "one": "group:a", "two": "group:a"],
                                   rows: ["group:a": ["chief", "one", "two", "away"], "/work": ["lead"]])
        let result = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: layout, chief: ChiefJournal(sessionId: "chief"))
        XCTAssertEqual(result.sections.first { $0.id == "group:a" }?.sessionIDs, ["lead", "one", "two"])
        layout = try XCTUnwrap(result.moving("two", into: "group:a", before: "one"))
        XCTAssertEqual(layout.rows["group:a"], ["chief", "two", "one", "away"])
        XCTAssertEqual(layout.rows["/work"], ["lead"])
        layout.groups[0].lead = nil
        let later = ChiefSidebar.arrange(sessions.filter { $0.id != "chief" }, home: "/home", order: [], layout: layout)
        XCTAssertEqual(later.sections.first { $0.id == "group:a" }?.sessionIDs, ["two", "one"])
        XCTAssertEqual(later.sections.first { $0.id == "/work" }?.sessionIDs, ["lead"])
    }

    func testStoppedChiefIsNotTakenOutOfTheOrdinarySectionsAndCountsAreUnique() {
        let sessions = [session("chief"), session("other")]
        let result = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: .empty,
                                         chief: ChiefJournal(sessionId: "chief", live: false))
        XCTAssertNil(result.chiefRowID)
        XCTAssertEqual(result.sections.flatMap(\.sessionIDs), ["chief", "other"])
        let section = SessionFolder(id: "group:a", name: "A", sessionIDs: ["first", "second"])
        XCTAssertEqual(ChiefSidebar.openItems(in: section, itemsBySession: ["first": ["i-1", "i-2"], "second": ["i-2", "i-3"]]), 3)
        XCTAssertEqual(ChiefSidebar.openItems(in: section, itemsBySession: [:]), 0)
    }
}
