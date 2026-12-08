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
        XCTAssertEqual(plan.chiefChildren.map(\.id), ["child"])
        XCTAssertEqual(phone.sections(in: plan).map(\.id), ["group:work", "group:paused", "group:partial", "group:empty-partial", "team:legacy-run"])
        XCTAssertEqual(plan.sections.first { $0.id == "group:work" }?.sessionIDs, ["lead", "worker"])
        XCTAssertEqual(plan.leads["group:work"], "lead")
        XCTAssertFalse(plan.canDismiss("chief"))
        XCTAssertTrue(plan.canDismiss("lead"))
        XCTAssertEqual(phone.outline(in: plan, collapsedNames: []).first { $0.id == "group:work" }?.openItems, 2)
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

        // An older Mac sends none of the new fields; a newer one may send fields this build doesn't know.
        let old = try JSONDecoder().decode(PhoneSidebar.self, from: Data(#"{"rows":[{"id":"one","cwd":"/work","later":{"x":1}}],"later":[1]}"#.utf8))
        XCTAssertNil(old.chief)
        XCTAssertTrue(old.teams.isEmpty)
        XCTAssertEqual(old.rows[0].inboxItems, [])
        XCTAssertEqual(old.sections(in: old.arrangement).flatMap(\.sessionIDs), ["one"])
    }

    /// As on the Mac, a folded project team's header counts its open items; a folder's or a running team's doesn't.
    func testOnlyAProjectTeamsHeaderCountsOpenItems() throws {
        let json = #"""
        {"rows":[{"id":"placed","cwd":"/work","inboxItems":["i-1"]},
                 {"id":"member","cwd":"/work","inboxItems":["i-2"]},
                 {"id":"loose","cwd":"/other","inboxItems":["i-3"]}],
         "sidebarGroups":{"groups":[{"id":"group:g","name":"G"}],"placements":{"placed":"group:g"}},
         "teams":[{"id":"run","name":"Run","members":[
           {"key":"lead-1","roleId":"lead","roleName":"Lead","label":"Lead","sessionId":"member","state":"running","startedAt":1}]}]}
        """#
        let phone = try JSONDecoder().decode(PhoneSidebar.self, from: Data(json.utf8))
        let counts = Dictionary(uniqueKeysWithValues: phone.outline(in: phone.arrangement, collapsedNames: []).map { ($0.id, $0.openItems) })
        XCTAssertEqual(counts, ["group:g": 1, "team:run": 0, "/other": 0])
    }

    /// The phone draws teams nested as the Mac does, read-only: an empty team is left out unless a team under it is
    /// shown, and a team is folded by the name the phone remembers it by, its place in the tree.
    func testTeamsNestOnThePhoneAndAFoldedOneCountsWhatIsUnderIt() throws {
        let json = #"""
        {"rows":[{"id":"worker","cwd":"/work","inboxItems":["i-1"]},{"id":"lead","cwd":"/work"}],
         "sidebarGroups":{"groups":[
           {"id":"group:p","name":"Product"},
           {"id":"group:w","name":"Web","parent":"group:p","lead":"lead"},
           {"id":"group:f","name":"Forms","parent":"group:w"},
           {"id":"group:d","name":"Docs","parent":"group:p","paused":true,"pausedCount":2},
           {"id":"group:e","name":"Empty"}],
          "placements":{"worker":"group:w"},
          "sections":["group:p","group:w","group:f","group:d","group:e"]}}
        """#
        let phone = try JSONDecoder().decode(PhoneSidebar.self, from: Data(json.utf8))
        let plan = phone.arrangement
        let open = phone.outline(in: plan, collapsedNames: [])
        XCTAssertEqual(open.map { "\($0.id) \($0.depth) \($0.title)" }, ["group:p 0 Product", "group:w 1 Web", "group:d 1 Docs"])
        XCTAssertEqual(plan.leads, ["group:w": "lead"])
        let folded = phone.outline(in: plan, collapsedNames: ["Product"])
        XCTAssertEqual(folded.map { [$0.count, $0.openItems] }, [[2, 1]])
        XCTAssertEqual(phone.outline(in: plan, collapsedNames: ["Product › Web"]).map(\.isFolded), [false, true, false])
    }

    func testStoppedChiefOffersStartOnlyWhereItCanBeStarted() {
        XCTAssertNil(ChiefStoppedRow.Presentation(canStart: false).startTitle)
        XCTAssertNotNil(ChiefStoppedRow.Presentation(canStart: false).hint)
        XCTAssertNotNil(ChiefStoppedRow.Presentation(canStart: true).startTitle)
        XCTAssertNotNil(ChiefStoppedRow.Presentation(canStart: true, starting: true).startTitle)
        XCTAssertNil(ChiefStoppedRow.Presentation(canStart: true).hint)
    }
}
