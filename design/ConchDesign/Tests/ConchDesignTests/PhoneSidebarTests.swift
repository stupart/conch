import Foundation
import XCTest
@testable import ConchDesign

final class PhoneSidebarTests: XCTestCase {
    func testPublishedChiefTeamsAndPausesArrangeThePhoneList() throws {
        let json = #"""
        {
          "chief": {"sessionId":"chief", "live":true,
                    "pending":[{"item":"i-1","to":"lead","at":1}], "waiting":["i-2"], "held":["i-3"]},
          "rows": [
            {"id":"worker", "cwd":"/work", "inboxItems":["i-1","i-2"]},
            {"id":"chief", "cwd":"/work"},
            {"id":"child", "cwd":"/work", "startedBySessionId":"chief"},
            {"id":"lead", "cwd":"/work", "startedBySessionId":"chief", "inboxItems":["i-1"]},
            {"id":"legacy", "cwd":"/elsewhere"},
            {"id":"partial", "cwd":"/work"}
          ],
          "sidebarGroups": {
            "groups": [
              {"id":"group:work", "name":"Work", "lead":"lead"},
              {"id":"group:paused", "name":"Paused", "paused":true, "pausedCount":2},
              {"id":"group:partial", "name":"Partial", "pausePending":true, "pausedRunning":1},
              {"id":"group:empty-partial", "name":"Still pausing", "pausePending":true, "pausedRunning":0}
            ],
            "placements": {"worker":"group:work", "partial":"group:partial"},
            "sections": ["group:work", "group:paused", "group:partial", "group:empty-partial", "team:legacy-run"]
          },
          "teams": [
            {"id":"work-run", "name":"Work team", "group":"group:work", "members":[
              {"key":"lead-1", "roleId":"lead", "roleName":"Lead", "label":"Lead", "sessionId":"lead", "state":"running", "startedAt":1},
              {"key":"worker-1", "roleId":"worker", "roleName":"Builder", "label":"Builder", "sessionId":"worker", "state":"running", "startedAt":1}
            ]},
            {"id":"legacy-run", "name":"Research", "members":[
              {"key":"lead-1", "roleId":"lead", "roleName":"Lead", "label":"Lead", "sessionId":"legacy", "state":"running", "startedAt":1}
            ]},
            {"id":"ended", "name":"Ended", "endedAt":2, "members":[]}
          ]
        }
        """#
        let phone = try JSONDecoder().decode(PhoneSidebar.self, from: Data(json.utf8))
        let plan = phone.arrangement
        XCTAssertEqual(ChiefSidebar.pinnedRow(chief: phone.chief, rowID: plan.chiefRowID, starting: false), .session(id: "chief"))
        XCTAssertEqual(phone.chief?.routeSummary, "1 pending · 1 waiting · 1 held")
        XCTAssertEqual(plan.chiefChildren.map(\.id), ["child"])
        XCTAssertEqual(phone.sections(in: plan).map(\.id), ["group:work", "group:paused", "group:partial", "group:empty-partial", "team:legacy-run"])
        XCTAssertEqual(plan.sections.first { $0.id == "group:work" }?.sessionIDs, ["lead", "worker"])
        XCTAssertEqual(plan.leads["group:work"], "lead")
        XCTAssertFalse(plan.canDismiss("chief"))
        XCTAssertTrue(plan.canDismiss("lead"))
        XCTAssertEqual(phone.openItems(in: try XCTUnwrap(plan.sections.first { $0.id == "group:work" })), 2)
        XCTAssertEqual(phone.sidebarGroups?.pausedSummary(of: "group:paused"), "Paused · 2 members")
        XCTAssertEqual(phone.sidebarGroups?.pausedSummary(of: "group:partial"), "Partly paused · 1 running")
        XCTAssertEqual(phone.sidebarGroups?.pausedSummary(of: "group:empty-partial"), "Partly paused · 0 running")
        XCTAssertEqual(plan.sections.first { $0.id == "team:legacy-run" }?.sessionIDs, ["legacy"])
    }

    func testOlderAndMalformedPublishedFieldsLeaveTheListUsable() throws {
        let json = #"""
        {"rows":[{"id":"one","cwd":"/work"}, null, {"id":"two","cwd":"/work","inboxItems":null}],
         "teams":[null, {"id":"run","name":"Research","members":[]}],
         "chief":{"sessionId":"chief","live":false}}
        """#
        let phone = try JSONDecoder().decode(PhoneSidebar.self, from: Data(json.utf8))
        XCTAssertEqual(phone.rows.map(\.id), ["one", "two"])
        XCTAssertEqual(phone.rows.map(\.inboxItems), [[], []])
        XCTAssertEqual(phone.teams.map(\.id), ["run"])
        XCTAssertEqual(phone.sections(in: phone.arrangement).flatMap(\.sessionIDs), ["one", "two"])
        XCTAssertEqual(ChiefSidebar.pinnedRow(chief: phone.chief, rowID: phone.arrangement.chiefRowID, starting: false), .start(starting: false))
        XCTAssertTrue(phone.arrangement.canDismiss("one"))

        let old = try JSONDecoder().decode(PhoneSidebar.self, from: Data(#"{"rows":[{"id":"one","cwd":"/work"}]}"#.utf8))
        XCTAssertNil(old.chief)
        XCTAssertTrue(old.teams.isEmpty)
        XCTAssertEqual(old.rows[0].inboxItems, [])
        XCTAssertEqual(old.sections(in: old.arrangement).flatMap(\.sessionIDs), ["one"])
    }

    func testStoppedChiefOffersStartOnlyWhereItCanBeStarted() {
        XCTAssertEqual(ChiefStoppedRow.Presentation(canStart: false).startTitle, nil)
        XCTAssertEqual(ChiefStoppedRow.Presentation(canStart: false).hint, "Start it on your Mac")
        XCTAssertEqual(ChiefStoppedRow.Presentation(canStart: true).startTitle, "Start")
        XCTAssertEqual(ChiefStoppedRow.Presentation(canStart: true, starting: true).startTitle, "Starting…")
        XCTAssertNil(ChiefStoppedRow.Presentation(canStart: true).hint)
    }
}
