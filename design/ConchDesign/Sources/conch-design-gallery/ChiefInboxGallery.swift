import ConchDesign
import SwiftUI

/// All examples are invented; the projection intentionally contains no message or note text.
func renderChiefInbox() throws {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let ms = now.timeIntervalSince1970 * 1_000
    let labels = ["lead": "Harbor lead", "builder": "Build screens", "old": "Site lead"]
    let team = ChiefInboxItem.ProjectTeam(id: "group:harbor", name: "Harbor")
    let empty = PublishedChiefInbox(items: [])
    let mix = PublishedChiefInbox(items: [
        .init(id: "i-104", at: ms - 90_000, source: "voice", status: "pending",
              pending: .init(to: "lead", why: "This belongs with the Harbor team", state: "pending", dueAt: ms + 8_000),
              routeWhy: "This belongs with the Harbor team"),
        .init(id: "i-103", at: ms - 600_000, source: "composer", status: "working",
              owner: .init(sessionId: "builder", projectTeam: team), routeWhy: "The builder is already on it",
              links: [.init(kind: "pr", ref: "https://example.com/pull/12"),
                      .init(kind: "url", ref: "/Users/example/run.command", openable: false)], noteCount: 2),
        .init(id: "i-102", at: ms - 3_600_000, source: "terminal", status: "done",
              owner: .init(sessionId: "lead", projectTeam: team),
              links: [.init(kind: "atlas", ref: "projects/harbor/notes")]),
        .init(id: "i-101", at: ms - 200_000, source: "phone", status: "needs-you",
              owner: .init(sessionId: "lead", projectTeam: team), routeWhy: "A decision is needed")
    ])
    let held = PublishedChiefInbox(items: [
        .init(id: "i-201", at: ms - 420_000, source: "voice", unconfirmed: true, status: "held",
              held: .init(to: "lead", why: "The session could not be reached.", uncertain: true),
              routeWhy: "The lead knows this project"),
        .init(id: "i-202", at: ms - 240_000, source: "composer", status: "waiting",
              pending: .init(to: "builder", why: "The builder owns the task", state: "waiting",
                             dueAt: ms + 12_000, waitingWhy: "The session has a question open."),
              routeWhy: "The builder owns the task"),
        .init(id: "i-203", at: ms - 1_200_000, status: "new",
              notTold: .init(to: "old", why: "The session is no longer running."))
    ])
    let many = PublishedChiefInbox(items: (1...30).map { index in
        ChiefInboxItem(id: "i-\(300 + index)", at: ms - Double(index * 120_000),
                       source: index.isMultiple(of: 3) ? "voice" : "composer",
                       status: index.isMultiple(of: 7) ? "needs-you" : "working",
                       owner: .init(sessionId: index.isMultiple(of: 2) ? "lead" : "builder", projectTeam: team),
                       routeWhy: index.isMultiple(of: 3) ? "This team is already working on it" : nil)
    }, more: 18)
    for (name, title, data, height) in [
        ("empty", "An empty inbox", empty, 300.0),
        ("mix", "Items and their status", mix, 790.0),
        ("held", "Held and uncertain", held, 700.0),
        ("many", "A longer inbox", many, 700.0),
    ] {
        try render("chief-inbox-\(name)", width: 520) {
            Heading(title: title, note: "A text-free view beside the chief's conversation")
            ChiefInboxPane(inbox: data, labels: labels, now: now, onConversation: {},
                           linkTarget: { item, link in
                               ChiefInboxPresentation.linkTarget(link, owner: item.owner?.sessionId, sessions: Array(labels.keys), deliverables: [])
                           },
                           onLink: { _ in }, onClose: {})
                .frame(width: 440, height: height)
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(ConchColor.hairlineStrong, lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 10))
        }
    }
}
