import Foundation
import XCTest
@testable import ConchDesign

final class ChiefInboxTests: XCTestCase {
    func testReviewedRowsRemainOpenAndReadyComesFirst() throws {
        let json = #"""
        {"items":[{"id":"i-review","at":20,"source":"phone","status":"review","links":[],"noteCount":0},
        {"id":"i-ready","at":10,"source":"phone","status":"ready","links":[],"noteCount":1,
         "reviewNote":"Checked the page","reviewId":"01234567-89ab-4cde-8f01-23456789abcd","reviewed":true},
        {"id":"i-future","at":30,"source":"phone","status":"future-state","links":[],"noteCount":0},
        {"id":"i-done","at":40,"source":"phone","status":"done","links":[],"noteCount":0,"reviewed":true,"signedOff":true}],"more":0}
        """#
        let inbox = try JSONDecoder().decode(PublishedChiefInbox.self, from: Data(json.utf8))
        XCTAssertEqual(ChiefInboxPresentation.sorted(inbox.items).map(\.id), ["i-ready", "i-future", "i-review", "i-done"])
        XCTAssertEqual(inbox.items[1].reviewNote, "Checked the page")
        XCTAssertEqual(ChiefInboxPresentation.statusKind(inbox.items[0], now: .now), .review)
        XCTAssertEqual(ChiefInboxPresentation.statusKind(inbox.items[1], now: .now), .ready)
        XCTAssertEqual(ChiefInboxPresentation.statusKind(inbox.items[2], now: .now), .other("future-state"))
        XCTAssertEqual(inbox.items[3].signedOff, true)
    }

    func testThePhoneStripHoldsWhatTheUserCanActOnThereReadyWorkIncluded() {
        let now = Date(timeIntervalSince1970: 10)
        let items = [
            ChiefInboxItem(id: "i-ready", at: 1, status: "ready", owner: .init(sessionId: "lead"), reviewId: "01234567-89ab-4cde-8f01-23456789abcd"),
            ChiefInboxItem(id: "i-ready-unrouted", at: 2, status: "ready"),
            ChiefInboxItem(id: "i-routed", at: 3, status: "routed", owner: .init(sessionId: "lead")),
            ChiefInboxItem(id: "i-new", at: 4, status: "new"),
            ChiefInboxItem(id: "i-done", at: 5, status: "done", owner: .init(sessionId: "lead")),
        ]
        XCTAssertEqual(ChiefInboxPresentation.stripItems(items, now: now).map(\.id), ["i-ready", "i-ready-unrouted", "i-routed"])
    }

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

    func testNotesChangeMetadataIsDecodedWithoutItemText() throws {
        let json = #"{"items":[],"more":0,"notesChanges":[{"version":"2026-01-01T00:00:00.000Z","at":1000,"refused":true}]}"#
        let inbox = try JSONDecoder().decode(PublishedChiefInbox.self, from: Data(json.utf8))
        XCTAssertEqual(inbox.notesChanges, [.init(version: "2026-01-01T00:00:00.000Z", at: 1000, refused: true)])
        XCTAssertEqual(inbox.items, [])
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

    func testRouteControlsFollowTheDaemonState() {
        let now = Date(timeIntervalSince1970: 10)
        func pending(_ state: String, _ due: Double? = nil) -> ChiefInboxItem {
            ChiefInboxItem(id: "i-1", at: 0, status: state, pending: .init(to: "lead", why: "Fit", state: state, dueAt: due))
        }
        XCTAssertEqual(ChiefInboxPresentation.routeControl(pending("pending", 18_100), now: now), .cancel(to: "lead", seconds: 9))
        XCTAssertEqual(ChiefInboxPresentation.routeControl(pending("pending", 9_000), now: now), .cancel(to: "lead", seconds: 0))
        XCTAssertEqual(ChiefInboxPresentation.routeControl(pending("waiting"), now: now), .cancel(to: "lead", seconds: nil))
        XCTAssertEqual(ChiefInboxPresentation.routeControl(pending("routing"), now: now), .takeBack(to: "lead"))
        // The daemon refuses both controls for a route that may have been typed: the chief checks the session first.
        XCTAssertNil(ChiefInboxPresentation.routeControl(ChiefInboxItem(id: "i-1", at: 0, status: "held",
            held: .init(to: "lead", why: "Unknown", uncertain: true)), now: now))
        XCTAssertEqual(ChiefInboxPresentation.routeControl(ChiefInboxItem(id: "i-1", at: 0, status: "working", owner: .init(sessionId: "lead")), now: now), .takeBack(to: "lead"))
        XCTAssertEqual(ChiefInboxPresentation.routeControl(ChiefInboxItem(id: "i-1", at: 0, status: "review", owner: .init(sessionId: "lead")), now: now), .takeBack(to: "lead"))
        XCTAssertNil(ChiefInboxPresentation.routeControl(ChiefInboxItem(id: "i-1", at: 0, status: "done", owner: .init(sessionId: "lead")), now: now))
        XCTAssertNil(ChiefInboxPresentation.routeControl(ChiefInboxItem(id: "i-1", at: 0, status: "new"), now: now))
    }

    func testAlreadySentOffersTakeBackOnlyForTheRouteItWasAnsweredFor() {
        let now = Date(timeIntervalSince1970: 10)
        let tapped = ChiefInboxItem.Pending(to: "lead", why: "Fit", state: "pending", dueAt: 18_100)
        XCTAssertEqual(ChiefInboxPresentation.routeControl(ChiefInboxItem(id: "i-1", at: 0, status: "pending", pending: tapped),
                                                           now: now, alreadySent: tapped), .takeBack(to: "lead"))
        // Typing found the session busy, so the route waits to be tried again: nothing was typed, and Cancel is back.
        let retrying = ChiefInboxItem.Pending(to: "lead", why: "Fit", state: "waiting", dueAt: 30_000)
        XCTAssertEqual(ChiefInboxPresentation.routeControl(ChiefInboxItem(id: "i-1", at: 0, status: "waiting", pending: retrying),
                                                           now: now, alreadySent: tapped), .cancel(to: "lead", seconds: 20))
    }

    func testPhoneCountdownUsesMacClockAtReceiptEvenWhenPhoneClockDiffers() {
        let received = Date(timeIntervalSince1970: 500)
        let localNow = Date(timeIntervalSince1970: 502.2)
        let now = ChiefInboxPresentation.macNow(localNow: localNow, macAtReceipt: 10_000, receivedAt: received)
        let item = ChiefInboxItem(id: "i-1", at: 0, status: "pending",
                                  pending: .init(to: "lead", why: "Fit", state: "pending", dueAt: 18_000))
        XCTAssertEqual(ChiefInboxPresentation.routeControl(item, now: now), .cancel(to: "lead", seconds: 6))
    }

    func testSessionReferencesNeverChooseAmongMultipleWindows() {
        XCTAssertEqual(ChiefInboxPresentation.uniqueSession("lead", among: ["lead#10", "other"]), "lead#10")
        XCTAssertNil(ChiefInboxPresentation.uniqueSession("lead", among: ["lead#10", "lead#20"]))
        XCTAssertEqual(ChiefInboxPresentation.uniqueSession("lead#20", among: ["lead#10", "lead#20"]), "lead#20")
        XCTAssertNil(ChiefInboxPresentation.uniqueSession("gone", among: ["lead#10"]))
    }

    func testALinkOpensOnlyWhatTheAppResolvesForItsKindAndNeverItsRef() {
        let sessions = ["lead", "builder#10", "builder#20", "other"]
        let filing = #"["lead",1764000000000,"\#(String(repeating: "ab", count: 32))"]"#
        let deliverables = [ChiefInboxDeliverable(session: "lead", id: filing, artifact: "0123456789abcdef", at: 1),
                            ChiefInboxDeliverable(session: "lead", id: "newer", artifact: "0123456789abcdef", at: 2),
                            ChiefInboxDeliverable(session: "other", id: "elsewhere", artifact: "fedcba9876543210", at: 3),
                            ChiefInboxDeliverable(session: "other", id: "other-newest", artifact: "0123456789abcdef", at: 5)]
        func target(_ kind: String, _ ref: String, openable: Bool? = nil, owner: String? = "lead") -> ChiefInboxLinkTarget? {
            ChiefInboxPresentation.linkTarget(.init(kind: kind, ref: ref, openable: openable), owner: owner,
                                              sessions: sessions, deliverables: deliverables)
        }
        XCTAssertEqual(target("pr", "https://github.com/acme/site/pull/12"), .browser(URL(string: "https://github.com/acme/site/pull/12")!))
        XCTAssertEqual(target("url", "http://localhost:3000/review"), .browser(URL(string: "http://localhost:3000/review")!))
        XCTAssertEqual(target("atlas", "projects/conch/plan.md"), .atlas(AtlasLink.Page(path: "projects/conch/plan.md")))
        XCTAssertEqual(target("session", "lead"), .session("lead"))
        XCTAssertEqual(target("session", "builder#20"), .session("builder#20"))
        XCTAssertEqual(target("deliverable", filing), .deliverable(session: "lead", id: filing))
        // An artifact's newest filing, the owner's before another session's.
        XCTAssertEqual(target("deliverable", "0123456789abcdef"), .deliverable(session: "lead", id: "newer"))
        XCTAssertEqual(target("deliverable", "0123456789abcdef", owner: nil), .deliverable(session: "other", id: "other-newest"))
        XCTAssertEqual(target("deliverable", "fedcba9876543210"), .deliverable(session: "other", id: "elsewhere"))
        let opensNothing: [(String, String)] = [
            ("pr", "/path/to/x.command"), ("pr", "~/x.command"), ("url", "file:///tmp/x.command"), ("url", "x.command"),
            ("url", "javascript:alert(1)"), ("url", "https://user:secret@example.com/"), ("url", "https://example.com/a b"),
            ("atlas", "/etc/hosts"), ("atlas", "~/notes"), ("atlas", "projects/../../.ssh/id_rsa"), ("atlas", "https://example.com"),
            ("session", "builder"), ("session", "gone"), ("session", "/tmp/x.command"),
            ("deliverable", "/tmp/result.png"), ("deliverable", "https://example.com/result"), ("deliverable", "0000000000000000"),
            ("future-kind", "https://example.com"),
        ]
        for (kind, ref) in opensNothing { XCTAssertNil(target(kind, ref), "\(kind) \(ref)") }
        XCTAssertNil(target("pr", "https://github.com/acme/site/pull/12", openable: false))
    }
}
