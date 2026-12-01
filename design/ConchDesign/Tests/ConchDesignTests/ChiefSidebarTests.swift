import Foundation
import XCTest
@testable import ConchDesign

final class ChiefSidebarTests: XCTestCase {
    private func session(_ id: String, _ folder: String = "/work", parent: String? = nil, startedBy: String? = nil) -> SessionGrouping.Session {
        SessionGrouping.Session(id: id, cwd: folder, workDirs: nil, parentSessionId: parent, startedBySessionId: startedBy)
    }

    func testPublishedFieldsDecodeAndASidebarSaveDoesNotAssignLeads() throws {
        let json = #"{"sessionId":"chief","pending":[{"item":"i-1","to":"lead","at":1234}],"waiting":["i-2"],"held":["i-3","i-4"]}"#
        let chief = try JSONDecoder().decode(ChiefJournal.self, from: Data(json.utf8))
        XCTAssertEqual(chief, ChiefJournal(sessionId: "chief", pending: [.init(item: "i-1", to: "lead", at: 1234)], waiting: ["i-2"], held: ["i-3", "i-4"]))
        XCTAssertEqual(chief.routeSummary, "1 pending · 1 waiting · 2 held")
        XCTAssertNil(ChiefJournal(sessionId: "chief").routeSummary)
        let oldChief = try JSONDecoder().decode(ChiefJournal.self, from: Data(#"{"sessionId":"chief","waiting":7}"#.utf8))
        XCTAssertEqual(oldChief, ChiefJournal(sessionId: "chief"))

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
        XCTAssertEqual(result.chiefAgentIDs, ["chief-agent"])
        XCTAssertEqual(result.sections.map(\.id), ["group:b", "group:a", "/other"])
        XCTAssertEqual(result.sections[1].sessionIDs, ["lead", "lead-agent", "other"])
        XCTAssertEqual(result.sections[2].sessionIDs, ["started"])
        XCTAssertEqual(result.leads, ["group:a": "lead"])
        XCTAssertNil(layout.placements["lead"], "the projection never edits the saved layout")
    }

    func testAmbiguousChiefAndLeadAreNeverMatchedToAGuessedWindowAndTeamsKeepTheirMembers() {
        let sessions = [session("chief#101"), session("chief#102"), session("lead#201"), session("lead#202"), session("team-lead")]
        let layout = SidebarLayout(groups: [
            .init(id: "group:a", name: "A", lead: "lead"), .init(id: "group:b", name: "B", lead: "team-lead"),
        ])
        let team = SessionGrouping.Team(id: "team", name: "Team", task: "Build", memberSessionIDs: ["team-lead"])
        let result = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: layout, teams: [team], chief: ChiefJournal(sessionId: "chief"))
        XCTAssertNil(result.chiefRowID)
        XCTAssertEqual(result.chiefAgentIDs, [])
        XCTAssertEqual(result.leads, [:])
        XCTAssertEqual(result.sections.first(where: { $0.id == "team:team" })?.sessionIDs, ["team-lead"])
        XCTAssertEqual(Set(result.sections.flatMap(\.sessionIDs)), Set(sessions.map(\.id)))
    }
}
