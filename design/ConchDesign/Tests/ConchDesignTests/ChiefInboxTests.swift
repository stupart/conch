import Foundation
import XCTest
@testable import ConchDesign

final class ChiefInboxTests: XCTestCase {
    func testDecodingKeepsTheSummaryAndSkipsAnUnreadableItem() throws {
        let json = #"""
        {"items":[{"id":"i-1","at":1000,"source":"voice","unconfirmed":true,"status":"held",
          "owner":{"sessionId":"lead","projectTeam":{"id":"group:harbor","name":"Harbor"}},
          "held":{"to":"lead","why":"No response","uncertain":true},"routeWhy":"It fits",
          "links":[{"kind":"pr","ref":"https://example.com/pr/1"}],"noteCount":2,
          "notTold":{"to":"old","why":"Not running"}},
          {"id":"bad","source":"voice"}],"more":3}
        """#
        let decoded = try JSONDecoder().decode(PublishedChiefInbox.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.more, 3)
        XCTAssertEqual(decoded.items, [ChiefInboxItem(id: "i-1", at: 1000, source: "voice", unconfirmed: true, status: "held",
            owner: .init(sessionId: "lead", projectTeam: .init(id: "group:harbor", name: "Harbor")),
            held: .init(to: "lead", why: "No response", uncertain: true), routeWhy: "It fits",
            links: [.init(kind: "pr", ref: "https://example.com/pr/1")], noteCount: 2,
            notTold: .init(to: "old", why: "Not running"))])
    }

    func testUrgentItemsComeFirstThenOpenThenRecentlyClosed() {
        let items = [ChiefInboxItem(id: "done-old", at: 90, statusAt: 100, status: "done"),
                     ChiefInboxItem(id: "open", at: 80, status: "working"),
                     ChiefInboxItem(id: "held", at: 10, status: "held"),
                     ChiefInboxItem(id: "done-new", at: 1, statusAt: 200, status: "dropped"),
                     ChiefInboxItem(id: "needs", at: 20, status: "needs-you")]
        XCTAssertEqual(ChiefInboxPresentation.sorted(items).map(\.id), ["needs", "held", "open", "done-new", "done-old"])
    }

    func testStatusDistinguishesCountdownUncertaintyAndUnknownFutureStates() {
        let now = Date(timeIntervalSince1970: 10)
        let pending = ChiefInboxItem(id: "pending", at: 0, status: "pending",
                                     pending: .init(to: "lead", why: "Fit", state: "pending", dueAt: 18_000))
        XCTAssertEqual(ChiefInboxPresentation.statusKind(pending, now: now), .pending(8))
        XCTAssertTrue(ChiefInboxPresentation.status(pending, now: now).contains("8"))
        XCTAssertEqual(ChiefInboxPresentation.statusKind(pending, now: Date(timeIntervalSince1970: 30)), .pending(0))
        let held = ChiefInboxItem(id: "held", at: 0, status: "held", held: .init(to: "lead", why: "Unknown", uncertain: true))
        let sure = ChiefInboxItem(id: "held", at: 0, status: "held", held: .init(to: "lead", why: "Unavailable"))
        XCTAssertEqual(ChiefInboxPresentation.statusKind(held, now: now), .held(uncertain: true))
        XCTAssertNotEqual(ChiefInboxPresentation.status(held, now: now), ChiefInboxPresentation.status(sure, now: now))
        XCTAssertEqual(ChiefInboxPresentation.statusKind(ChiefInboxItem(id: "x", at: 0, status: "needs-you"), now: now), .needsYou)
        XCTAssertEqual(ChiefInboxPresentation.statusKind(ChiefInboxItem(id: "x", at: 0, status: "future-status"), now: now), .other("future-status"))
    }

    func testSessionReferencesNeverChooseAmongMultipleWindows() {
        XCTAssertEqual(ChiefInboxPresentation.uniqueSession("lead", among: ["lead#10", "other"]), "lead#10")
        XCTAssertNil(ChiefInboxPresentation.uniqueSession("lead", among: ["lead#10", "lead#20"]))
        XCTAssertEqual(ChiefInboxPresentation.uniqueSession("lead#20", among: ["lead#10", "lead#20"]), "lead#20")
        XCTAssertNil(ChiefInboxPresentation.uniqueSession("gone", among: ["lead#10"]))
    }

    func testRelativeFilesNeedTheOwnersFolderButURLsAndAbsoluteFilesDoNot() {
        XCTAssertTrue(ChiefInboxPresentation.needsWorkingFolder("reviews/a%20b.md"))
        XCTAssertTrue(ChiefInboxPresentation.needsWorkingFolder("./result.png"))
        for link in ["/tmp/result.png", "~/result.png", "file:///tmp/result.png", "https://example.com/result", "atlas:projects/harbor", "#heading"] {
            XCTAssertFalse(ChiefInboxPresentation.needsWorkingFolder(link), link)
        }
    }
}
