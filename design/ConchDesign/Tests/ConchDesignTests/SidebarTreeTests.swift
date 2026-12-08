import XCTest
@testable import ConchDesign

/// Project teams inside project teams, drawn nested (2026-12-08): the user wanted a lead to run areas of its work as
/// teams of their own. The cases a tidy tree never shows: a parent gone, a circle a bad daemon sent, a tree deeper than
/// the daemon allows, a folded parent, and a sub-team that takes its parent's tier.
final class SidebarTreeTests: XCTestCase {
    /// Product (Top, led by p-lead) holds Docs (paused, Working of its own) and Web (led by w-lead, no tier of its own),
    /// and Web holds Forms (led by f-lead); Other stands alone. Docs comes before Web in the user's order, though not in
    /// the list of groups. w-lead was put in Product before it led Web.
    private let published = #"""
    {"v":1,
     "groups":[
       {"id":"group:product","name":"Product","priority":"top","lead":"p-lead"},
       {"id":"group:web","name":"Web","parent":"group:product","lead":"w-lead","displayName":"Product › Web"},
       {"id":"group:docs","name":"Docs","parent":"group:product","priority":"working","paused":true,"pausedCount":2},
       {"id":"group:forms","name":"Forms","parent":"group:web","lead":"f-lead"},
       {"id":"group:other","name":"Other"}],
     "placements":{"worker":"group:web","helper":"group:forms","p-lead":"group:product","w-lead":"group:product"},
     "rows":{},
     "sections":["group:other","group:product","group:docs","group:web","group:forms"]}
    """#

    private func session(_ id: String) -> SessionGrouping.Session {
        SessionGrouping.Session(id: id, cwd: "/work", workDirs: nil, parentSessionId: nil, startedBySessionId: nil)
    }

    private var sessions: [SessionGrouping.Session] { ["p-lead", "w-lead", "f-lead", "worker", "helper", "loose"].map(session) }

    private func layout(_ json: String) throws -> SidebarLayout {
        try JSONDecoder().decode(SidebarLayout.self, from: Data(json.utf8))
    }

    private func arrange(_ layout: SidebarLayout) -> ChiefSidebar.Arrangement {
        ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: layout)
    }

    /// Each header as drawn: its id, how deep, and what it says.
    private func drawn(_ entries: [SidebarTree.Entry]) -> [String] {
        entries.map { "\($0.id) \($0.depth) \($0.title)" }
    }

    /// What a save sends of each group, a JSON null as nil.
    private func sent(_ layout: SidebarLayout) throws -> [[String: String?]] {
        struct Save: Decodable { let groups: [[String: String?]] }
        return try JSONDecoder().decode(Save.self, from: JSONEncoder().encode(layout)).groups
    }

    func testTeamsAreDrawnUnderTheirParentsByTheirOwnNamesSiblingsInTheUsersOrder() throws {
        let plan = arrange(try layout(published))
        XCTAssertEqual(drawn(plan.outline(collapsed: [])), [
            "group:other 0 Other", "group:product 0 Product", "group:docs 1 Docs", "group:web 1 Web", "group:forms 2 Forms", "/work 0 work",
        ])
        XCTAssertEqual(plan.outline(collapsed: []).map(\.accessibilityName)[3], "Web, sub-team of Product")
        // A list that names teams flat (a row's Move to, the lagoon's folders) still says where each sits.
        XCTAssertEqual(plan.sections.first { $0.id == "group:forms" }?.name, "Product › Web › Forms")
        XCTAssertEqual(plan.moves(for: "loose").prefix(3).map(\.title), ["Product", "Product › Web", "Product › Web › Forms"])
        // What goes back is each team's own name.
        XCTAssertEqual(try sent(try layout(published)).map { $0["name"] ?? nil }, ["Product", "Web", "Docs", "Forms", "Other"])
    }

    /// A session is drawn once, in its own team: a lead in the team it leads, wherever it was put before.
    func testEachSessionIsDrawnOnceInItsOwnTeamWithEachTeamsLeadLabelled() throws {
        let plan = arrange(try layout(published))
        let rows = Dictionary(uniqueKeysWithValues: plan.sections.map { ($0.id, $0.sessionIDs) })
        XCTAssertEqual(rows, ["group:other": [], "group:product": ["p-lead"], "group:docs": [], "group:web": ["w-lead", "worker"],
                              "group:forms": ["f-lead", "helper"], "/work": ["loose"]])
        XCTAssertEqual(plan.leads, ["group:product": "p-lead", "group:web": "w-lead", "group:forms": "f-lead"])
    }

    func testAFoldedTeamHidesTheTeamsUnderItAndCountsTheirSessionsAndItemsUnfoldedOnlyItsOwn() throws {
        let plan = arrange(try layout(published))
        let items = ["worker": ["i-1"], "helper": ["i-2", "i-1"], "p-lead": ["i-3"], "loose": ["i-4"]]
        let open = plan.outline(collapsed: [], itemsBySession: items)
        XCTAssertEqual(open.map { [$0.count, $0.openItems] }, [[0, 0], [1, 1], [0, 0], [2, 1], [2, 2], [1, 0]])

        let product = plan.outline(collapsed: ["group:product"], itemsBySession: items)
        XCTAssertEqual(drawn(product), ["group:other 0 Other", "group:product 0 Product", "/work 0 work"])
        XCTAssertEqual([product[1].count, product[1].openItems], [5, 3])
        XCTAssertTrue(product[1].isFolded)

        let web = plan.outline(collapsed: ["group:web"], itemsBySession: items)
        XCTAssertEqual(drawn(web), ["group:other 0 Other", "group:product 0 Product", "group:docs 1 Docs", "group:web 1 Web", "/work 0 work"])
        XCTAssertEqual(web.map { [$0.count, $0.openItems] }, [[0, 0], [1, 1], [0, 0], [4, 2], [1, 0]])
        // A session folded away is stood for by the folded header nearest the top.
        XCTAssertEqual(plan.header(showing: "helper", collapsed: ["group:web", "group:product"])?.folded, "group:product")
        XCTAssertNil(plan.header(showing: "helper", collapsed: ["group:other"])?.folded)
    }

    func testAParentThatIsGoneMakesATeamTopLevelAndACircleIsUndoneWhereTheDaemonUndoesIt() throws {
        let bad = try layout(#"""
        {"v":1,"groups":[
          {"id":"group:a","name":"A","parent":"group:gone"},
          {"id":"group:b","name":"B","parent":"group:c"},
          {"id":"group:c","name":"C","parent":"group:b"},
          {"id":"group:d","name":"D","parent":"group:a"}]}
        """#)
        XCTAssertEqual(drawn(arrange(bad).outline(collapsed: [])), ["group:a 0 A", "group:d 1 D", "group:b 0 B", "group:c 1 C", "/work 0 work"])
        // Sent back as drawn, so the daemon's check of the next save doesn't refuse it over a link nobody made here.
        XCTAssertEqual(try sent(bad).map { $0["parent"] ?? "absent" }, [nil, nil, "group:b", "group:a"])
    }

    /// The daemon holds teams to four deep; one that sent five still has every team, and its sessions, drawn.
    func testATreeDeeperThanTheDaemonAllowsIsStillDrawnAndNothingGoesUnderItsBottom() throws {
        let deep = try layout(#"""
        {"v":1,"groups":[
          {"id":"group:l1","name":"L1"},{"id":"group:l2","name":"L2","parent":"group:l1"},{"id":"group:l3","name":"L3","parent":"group:l2"},
          {"id":"group:l4","name":"L4","parent":"group:l3"},{"id":"group:l5","name":"L5","parent":"group:l4"},{"id":"group:x","name":"X"}],
         "placements":{"worker":"group:l5"}}
        """#)
        let plan = arrange(deep)
        XCTAssertEqual(drawn(plan.outline(collapsed: [])).prefix(5), ["group:l1 0 L1", "group:l2 1 L2", "group:l3 2 L3", "group:l4 3 L4", "group:l5 4 L5"])
        XCTAssertEqual(plan.sections.first { $0.id == "group:l5" }?.sessionIDs, ["worker"])
        XCTAssertNil(deep.droppingSection("group:x", onto: "group:l4", at: .into, shown: plan.underlyingSections))
        XCTAssertEqual(deep.creatingGroup(named: "Y", under: "group:l4", shown: plan.underlyingSections), deep)
    }

    /// A sub-team that takes its parent's tier shows none of its own, and a save leaves it taking it: only what he picks
    /// from its Priority menu is written, Working included, and he can make it take its parent's again.
    func testAnInheritedTierIsNeitherShownNorSavedAsTheTeamsOwn() throws {
        let tree = try layout(published)
        XCTAssertNil(tree.ownPriority(of: "group:web"))
        XCTAssertEqual(tree.inheritedPriority(of: "group:forms"), .top)
        XCTAssertEqual(tree.ownPriority(of: "group:docs"), .working)
        // Its menu checks its parent's tier to take, not Working; a top-level team that set none is Working.
        XCTAssertEqual(tree.priorityOptions(of: "group:web").map(\.priority), [nil, .top, .working, .shelf])
        XCTAssertEqual(tree.priorityOptions(of: "group:web").map(\.isCurrent), [true, false, false, false])
        XCTAssertEqual(tree.priorityOptions(of: "group:docs").map(\.isCurrent), [false, false, true, false])
        XCTAssertEqual(tree.priorityOptions(of: "group:other").map(\.isCurrent), [false, true, false])
        XCTAssertEqual(try sent(tree).map { $0["priority"] ?? "absent" }, ["top", nil, "working", nil, "absent"])

        let shelved = tree.settingPriority(.shelf, of: "group:web")
        XCTAssertEqual(shelved.ownPriority(of: "group:web"), .shelf)
        XCTAssertEqual(try sent(shelved)[1]["priority"], "shelf")
        XCTAssertEqual(try sent(shelved.settingPriority(nil, of: "group:web"))[1]["priority"], .some(nil))
        // A top-level team's Working is the default, and isn't saved.
        XCTAssertEqual(try sent(tree.settingPriority(.working, of: "group:other"))[4]["priority"], nil as String??)
    }

    func testDroppingATeamsHeaderIntoAnotherNestsItAndOnAFolderOrToTheTopLevelUnNestsIt() throws {
        let tree = try layout(published)
        let shown = arrange(tree).underlyingSections

        let nested = try XCTUnwrap(tree.droppingSection("group:other", onto: "group:web", at: .into, shown: shown))
        XCTAssertEqual(drawn(arrange(nested).outline(collapsed: [])), [
            "group:product 0 Product", "group:docs 1 Docs", "group:web 1 Web", "group:forms 2 Forms", "group:other 2 Other", "/work 0 work",
        ])
        XCTAssertEqual(try sent(nested).map { $0["parent"] ?? "absent" }, [nil, "group:product", "group:product", "group:web", "group:web"])

        let top = tree.nesting("group:web", under: nil, shown: shown)
        XCTAssertEqual(drawn(arrange(top).outline(collapsed: [])), [
            "group:other 0 Other", "group:product 0 Product", "group:docs 1 Docs", "group:web 0 Web", "group:forms 1 Forms", "/work 0 work",
        ])
        XCTAssertEqual(try sent(top)[1]["parent"], .some(nil))

        let onFolder = try XCTUnwrap(tree.droppingSection("group:forms", onto: "/work", at: .after, shown: shown))
        XCTAssertEqual(drawn(arrange(onFolder).outline(collapsed: [])).suffix(2), ["/work 0 work", "group:forms 0 Forms"])
        // After a team is after the teams under it too, beside it; nothing goes under a folder.
        let after = try XCTUnwrap(tree.droppingSection("group:other", onto: "group:web", at: .after, shown: shown))
        XCTAssertEqual(drawn(arrange(after).outline(collapsed: [])).prefix(5), [
            "group:product 0 Product", "group:docs 1 Docs", "group:web 1 Web", "group:forms 2 Forms", "group:other 1 Other",
        ])
        XCTAssertNil(tree.droppingSection("group:other", onto: "/work", at: .into, shown: shown))

        let before = try XCTUnwrap(tree.droppingSection("group:other", onto: "group:docs", at: .before, shown: shown))
        XCTAssertEqual(drawn(arrange(before).outline(collapsed: [])).prefix(3), ["group:product 0 Product", "group:other 1 Other", "group:docs 1 Docs"])

        // Never into itself or a team under it, nor into a paused team.
        XCTAssertNil(tree.droppingSection("group:product", onto: "group:forms", at: .into, shown: shown))
        XCTAssertNil(tree.droppingSection("group:other", onto: "group:docs", at: .into, shown: shown))
    }

    /// Four deep at most, counting the teams that come along: a team with one under it doesn't go under a third-level one.
    func testANestThatWouldGoPastFourDeepIsRefusedAndANewSubTeamIsItsParentsLast() throws {
        let tree = try layout(published)
        let shown = arrange(tree).underlyingSections
        let made = tree.creatingGroup(named: "Search", id: "group:search", under: "group:web", shown: shown)
        XCTAssertEqual(drawn(arrange(made).outline(collapsed: [])).dropFirst(3).prefix(3), ["group:web 1 Web", "group:forms 2 Forms", "group:search 2 Search"])
        let withChild = tree.creatingGroup(named: "Inbox", id: "group:inbox", under: "group:other", shown: shown)
        XCTAssertNil(withChild.droppingSection("group:other", onto: "group:forms", at: .into, shown: arrange(withChild).underlyingSections))
        XCTAssertNotNil(withChild.droppingSection("group:other", onto: "group:web", at: .into, shown: arrange(withChild).underlyingSections))
        // A team under another can't be named the way a team under another is written.
        XCTAssertNotNil(tree.nameProblem("Product › Web"))
        // Nor made under a paused team, which takes no session.
        XCTAssertEqual([tree.canHoldSubTeam("group:docs"), tree.canHoldSubTeam("group:web")], [false, true])
        XCTAssertEqual(tree.creatingGroup(named: "Search", under: "group:docs", shown: shown), tree)
    }
}
