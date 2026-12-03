import Foundation
import SwiftUI

/// The daemon's bounded, text-free inbox projection. An older daemon has no projection.
public struct PublishedChiefInbox: Decodable, Equatable, Sendable {
    public let items: [ChiefInboxItem]
    /// The open items the daemon left out to keep the state small. Closed ones past the most recent are never counted.
    public let more: Int
    /// Change metadata only; neither the notes nor the user's words are published here.
    public let notesChanges: [ChiefNotesChange]

    public init(items: [ChiefInboxItem], more: Int = 0, notesChanges: [ChiefNotesChange] = []) {
        self.items = items
        self.more = max(0, more)
        self.notesChanges = notesChanges
    }

    private enum Keys: String, CodingKey { case items, more, notesChanges }
    private struct Lossy<Value: Decodable>: Decodable {
        let value: Value?
        init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
    }
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        items = (try container.decode([Lossy<ChiefInboxItem>].self, forKey: .items)).compactMap(\.value)
        more = max(0, (try? container.decode(Int.self, forKey: .more)) ?? 0)
        notesChanges = ((try? container.decode([Lossy<ChiefNotesChange>].self, forKey: .notesChanges)) ?? []).compactMap(\.value)
    }
}

public struct ChiefNotesChange: Decodable, Equatable, Sendable, Identifiable {
    public let version: String
    public let at: Double
    public let refused: Bool
    public var id: String { version }
    public init(version: String, at: Double, refused: Bool) {
        self.version = version; self.at = at; self.refused = refused
    }
}

public struct ChiefInboxItem: Decodable, Equatable, Sendable, Identifiable {
    public struct ProjectTeam: Decodable, Equatable, Sendable {
        public let id: String
        public let name: String?
        public init(id: String, name: String? = nil) { self.id = id; self.name = name }
    }
    public struct Owner: Decodable, Equatable, Sendable {
        public let sessionId: String
        public let projectTeam: ProjectTeam?
        public init(sessionId: String, projectTeam: ProjectTeam? = nil) { self.sessionId = sessionId; self.projectTeam = projectTeam }
    }
    public struct Pending: Decodable, Equatable, Sendable {
        public let to: String
        public let why: String
        public let state: String
        /// When the route is tried, while a timer runs (epoch ms). The app counts down to it: the daemon never sends
        /// the seconds left, which would make every second's state a new one.
        public let dueAt: Double?
        public let waitingWhy: String?
        public init(to: String, why: String, state: String, dueAt: Double? = nil, waitingWhy: String? = nil) {
            self.to = to; self.why = why; self.state = state; self.dueAt = dueAt; self.waitingWhy = waitingWhy
        }
    }
    public struct Held: Decodable, Equatable, Sendable {
        public let to: String
        public let why: String
        public let uncertain: Bool?
        public init(to: String, why: String, uncertain: Bool? = nil) { self.to = to; self.why = why; self.uncertain = uncertain }
    }
    public struct NotTold: Decodable, Equatable, Sendable {
        public let to: String
        public let why: String
        public init(to: String, why: String) { self.to = to; self.why = why }
    }
    public struct ItemLink: Decodable, Equatable, Sendable, Hashable {
        public let kind: String
        /// An agent's words: never opened as written (`ChiefInboxPresentation.linkTarget`).
        public let ref: String
        /// False when the daemon stored it before links were checked and it isn't the shape its kind opens.
        public let openable: Bool?
        public init(kind: String, ref: String, openable: Bool? = nil) { self.kind = kind; self.ref = ref; self.openable = openable }
    }

    public let id: String
    /// Times are epoch milliseconds, as in the daemon's state.
    public let at: Double
    public let statusAt: Double?
    public let source: String
    public let unconfirmed: Bool?
    public let status: String
    public let owner: Owner?
    public let pending: Pending?
    public let held: Held?
    public let routeWhy: String?
    public let links: [ItemLink]
    public let noteCount: Int
    public let notTold: NotTold?
    public let reviewNote: String?
    public let reviewId: String?
    public let reviewed: Bool?
    public let signedOff: Bool?

    public init(id: String, at: Double, statusAt: Double? = nil, source: String = "composer", unconfirmed: Bool? = nil,
                status: String = "new", owner: Owner? = nil, pending: Pending? = nil, held: Held? = nil,
                routeWhy: String? = nil, links: [ItemLink] = [], noteCount: Int = 0, notTold: NotTold? = nil,
                reviewNote: String? = nil, reviewId: String? = nil, reviewed: Bool? = nil, signedOff: Bool? = nil) {
        self.id = id; self.at = at; self.statusAt = statusAt; self.source = source; self.unconfirmed = unconfirmed
        self.status = status; self.owner = owner; self.pending = pending; self.held = held
        self.routeWhy = routeWhy; self.links = links; self.noteCount = noteCount; self.notTold = notTold
        self.reviewNote = reviewNote; self.reviewId = reviewId; self.reviewed = reviewed; self.signedOff = signedOff
    }
}

/// Where a click on an inbox link goes (`ChiefInboxPresentation.linkTarget`).
public enum ChiefInboxLinkTarget: Equatable, Sendable {
    /// An http(s) page, in the browser.
    case browser(URL)
    /// A session, by selecting its row.
    case session(String)
    /// An Atlas page, as the app opens one: conch's saved copy.
    case atlas(AtlasLink.Page)
    /// A filed deliverable: the row holding it and the filing's id.
    case deliverable(session: String, id: String)
}

/// A filing a session holds, as much as a deliverable link is resolved against.
public struct ChiefInboxDeliverable: Equatable, Sendable {
    public let session: String
    public let id: String
    public let artifact: String?
    public let at: Double?
    public init(session: String, id: String, artifact: String? = nil, at: Double? = nil) {
        self.session = session; self.id = id; self.artifact = artifact; self.at = at
    }
}

/// Presentation is kept here so the gallery, the Mac and the tests agree about what a state means.
public enum ChiefInboxPresentation {
    public enum Status: Equatable {
        case new, pending(Int?), routing, waiting, routed, working, needsYou, review, ready, done, dropped, held(uncertain: Bool), other(String)
    }

    public enum RouteControl: Equatable, Sendable {
        case cancel(to: String, seconds: Int?)
        case takeBack(to: String)

        public var to: String {
            switch self { case let .cancel(to, _), let .takeBack(to): return to }
        }
        public var kind: String {
            switch self { case .cancel: return "chief-route-cancel"; case .takeBack: return "chief-route-take-back" }
        }
    }

    /// The countdown is informative only. The daemon decides whether a cancellation is still possible. `alreadySent` is
    /// the route as shown when the daemon answered a Cancel with `already-sent`: while the item still shows that same
    /// route, Take back stands in for Cancel; a route tried again later is another, and offers Cancel. A held route offers
    /// neither: one that may have been typed is the chief's to check, and the daemon refuses both for it.
    public static func routeControl(_ item: ChiefInboxItem, now: Date, alreadySent: ChiefInboxItem.Pending? = nil) -> RouteControl? {
        if let pending = item.pending {
            if pending.state == "routing" || pending == alreadySent { return .takeBack(to: pending.to) }
            guard pending.state == "pending" || pending.state == "waiting" else { return nil }
            let seconds = pending.dueAt.map { max(0, Int(ceil(($0 - now.timeIntervalSince1970 * 1_000) / 1_000))) }
            return .cancel(to: pending.to, seconds: seconds)
        }
        // Handed up for review, or reviewed and waiting for his sign-off, it is still with its owner, and his to take back.
        guard ["routed", "working", "needs-you", "review", "ready"].contains(item.status), let owner = item.owner else { return nil }
        return .takeBack(to: owner.sessionId)
    }

    /// The phone's strip in the chief's conversation: what he can act on there. A route he can cancel or take back, a
    /// take-back its session wasn't told of, and work ready for his sign-off.
    public static func stripItems(_ items: [ChiefInboxItem], now: Date) -> [ChiefInboxItem] {
        items.filter { routeControl($0, now: now) != nil || $0.notTold != nil || $0.status == "ready" }
    }

    /// Estimate the Mac's current time from a fresh transmission and the phone's receipt time.
    public static func macNow(localNow: Date, macAtReceipt: Double, receivedAt: Date) -> Date {
        Date(timeIntervalSince1970: macAtReceipt / 1_000 + localNow.timeIntervalSince(receivedAt))
    }
    public static func sorted(_ items: [ChiefInboxItem]) -> [ChiefInboxItem] {
        func rank(_ item: ChiefInboxItem) -> Int {
            if item.status == "held" || item.status == "needs-you" || item.status == "ready" { return 0 }
            if item.status == "done" || item.status == "dropped" { return 2 }
            return 1
        }
        return items.sorted { a, b in
            let left = rank(a), right = rank(b)
            if left != right { return left < right }
            let aTime = left == 2 ? a.statusAt ?? a.at : a.at
            let bTime = right == 2 ? b.statusAt ?? b.at : b.at
            return aTime == bTime ? a.id < b.id : aTime > bTime
        }
    }

    public static func statusKind(_ item: ChiefInboxItem, now: Date) -> Status {
        switch item.status {
        case "new": return .new
        case "pending":
            guard let due = item.pending?.dueAt else { return .pending(nil) }
            return .pending(max(0, Int(ceil((due - now.timeIntervalSince1970 * 1_000) / 1_000))))
        case "routing": return .routing
        case "waiting": return .waiting
        case "routed": return .routed
        case "working": return .working
        case "needs-you": return .needsYou
        case "review": return .review
        case "ready": return .ready
        case "done": return .done
        case "dropped": return .dropped
        case "held": return .held(uncertain: item.held?.uncertain == true)
        default: return .other(item.status)
        }
    }

    public static func status(_ item: ChiefInboxItem, now: Date) -> String {
        switch statusKind(item, now: now) {
        case .new: return "New"
        case let .pending(seconds): return seconds.map { "Pending · \($0)s" } ?? "Pending"
        case .routing: return "Routing"
        case .waiting: return "Waiting"
        case .routed: return "Routed"
        case .working: return "Working"
        case .needsYou: return "Needs you"
        case .review: return "In review"
        case .ready: return "Ready for you"
        case .done: return "Done"
        case .dropped: return "Dropped"
        case let .held(uncertain): return uncertain ? "Held · may have been delivered" : "Held"
        case let .other(value): return value.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }

    public static func source(_ item: ChiefInboxItem) -> String {
        let label: String
        switch item.source {
        case "voice": label = "Voice"
        case "composer": label = "Composer"
        case "phone": label = "Phone"
        case "terminal": label = "Terminal"
        default: label = item.source.capitalized
        }
        return item.unconfirmed == true ? "\(label) · unconfirmed" : label
    }

    /// What a click on an inbox link opens, or nil when it opens nothing and its row is not a button. An agent wrote
    /// the ref, so it is never opened as written: only what the app resolves for its kind. pr and url an http(s) URL
    /// with no name or password in it, as a notice's link (`NoticeRoute.link`); atlas a page's Atlas path, never a path
    /// on this Mac; session a session with one row among `sessions`; deliverable a filing held in `deliverables`, by its
    /// id or its artifact's (the owner's newest, else the newest). The same shapes the daemon stores (src/chief-inbox.ts
    /// `inboxLinkRefusal`).
    public static func linkTarget(_ link: ChiefInboxItem.ItemLink, owner: String?, sessions: [String],
                                  deliverables: [ChiefInboxDeliverable]) -> ChiefInboxLinkTarget? {
        let ref = link.ref
        guard link.openable != false, !ref.isEmpty, ref.count <= 2_048,
              ref.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)) == nil
        else { return nil }
        switch link.kind {
        case "pr", "url":
            guard let url = URL(string: ref), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
                  url.host?.isEmpty == false, url.user == nil, url.password == nil
            else { return nil }
            return .browser(url)
        case "atlas":
            guard !ref.hasPrefix("/"), !ref.hasPrefix("~"), let path = AtlasLink.normalized(ref) else { return nil }
            return .atlas(AtlasLink.Page(path: path))
        case "session":
            guard ref.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,199}(#[1-9][0-9]{0,9})?$"#, options: .regularExpression) != nil,
                  let row = uniqueSession(ref, among: sessions)
            else { return nil }
            return .session(row)
        case "deliverable":
            let ownerRow = owner.flatMap { uniqueSession($0, among: sessions) }
            let best = deliverables.filter { $0.id == ref || $0.artifact == ref }.max { a, b in
                (a.session == ownerRow) != (b.session == ownerRow) ? b.session == ownerRow : (a.at ?? 0) < (b.at ?? 0)
            }
            return best.map { .deliverable(session: $0.session, id: $0.id) }
        default:
            return nil
        }
    }

    /// A bare session may identify multiple windows; never pick one arbitrarily.
    public static func uniqueSession(_ id: String, among ids: [String]) -> String? {
        func bare(_ value: String) -> String {
            guard let hash = value.lastIndex(of: "#"), hash != value.startIndex,
                  let pid = Int(value[value.index(after: hash)...]), pid > 0 else { return value }
            return String(value[..<hash])
        }
        let matches = ids.filter { bare(id) == id ? bare($0) == id : $0 == id }
        return matches.count == 1 ? matches[0] : nil
    }
}

public struct ChiefRouteActionResult: Sendable {
    public let code: String?
    public let message: String?
    public init(code: String? = nil, message: String? = nil) { self.code = code; self.message = message }
}

/// Approval carries the item and review ids. The daemon rechecks the versions and the caller's authority.
public struct ChiefItemApproveView: View {
    private let item: ChiefInboxItem
    private let action: (String, String) async -> ChiefRouteActionResult
    @State private var busy = false
    @State private var message: String?
    public init(item: ChiefInboxItem, action: @escaping (String, String) async -> ChiefRouteActionResult) {
        self.item = item; self.action = action
    }
    public var body: some View {
        if item.status == "ready", let review = item.reviewId {
            VStack(alignment: .leading, spacing: 4) {
                Button("Approve") {
                    busy = true; message = nil
                    Task { @MainActor in
                        let result = await action(item.id, review)
                        message = result.message; busy = false
                    }
                }.disabled(busy)
                if let message { Text(message).font(ConchType.meta).foregroundStyle(ConchColor.textSecondary) }
            }
        }
    }
}

/// Shared by the inbox, the pinned chief and the phone's chief conversation.
public struct ChiefRouteActionView: View {
    private let item: ChiefInboxItem
    private let now: Date
    private let destination: String?
    private let action: (String, String, String) async -> ChiefRouteActionResult
    @State private var message: String?
    @State private var alreadySent: ChiefInboxItem.Pending?
    @State private var busy = false

    public init(item: ChiefInboxItem, now: Date, destination: String? = nil,
                action: @escaping (String, String, String) async -> ChiefRouteActionResult) {
        self.item = item; self.now = now; self.destination = destination; self.action = action
    }

    public var body: some View {
        if let selected = ChiefInboxPresentation.routeControl(item, now: now, alreadySent: alreadySent) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    if let destination {
                        Text("\(item.id) · \(item.pending == nil ? "With" : "Going to") \(destination)").lineLimit(1)
                    }
                    Button {
                        busy = true; message = nil
                        let shown = item.pending
                        Task { @MainActor in
                            let result = await action(selected.kind, item.id, selected.to)
                            if result.code == "already-sent" { alreadySent = shown }
                            message = result.message
                            busy = false
                        }
                    } label: {
                        Group {
                            switch selected {
                            case let .cancel(_, seconds): Text(seconds.map { "Cancel · \($0)s" } ?? "Cancel")
                            case .takeBack: Text("Take back")
                            }
                        }
                        .padding(.horizontal, 9).frame(minHeight: 36)
                        .background(ConchColor.fill, in: Capsule())
                    }
                    .disabled(busy)
                    .buttonStyle(.plain)
                    .fixedSize()
                    .foregroundStyle(ConchColor.textPrimary)
                }
                if let message { Text(message).fixedSize(horizontal: false, vertical: true) }
            }
            .font(ConchType.meta.monospacedDigit())
            .foregroundStyle(ConchColor.textSecondary)
        }
    }
}

/// The chief's inbox, opened and closed from the chief's row: its own control, never the row's selection. `compact` is
/// the glyph alone, for the row's name line.
public struct ChiefInboxToggle: View {
    private let open: Bool
    private let compact: Bool
    private let action: () -> Void

    public init(open: Bool, compact: Bool = false, action: @escaping () -> Void) {
        self.open = open; self.compact = compact; self.action = action
    }

    public var body: some View {
        Button(action: action) {
            if compact {
                Image(systemName: open ? "tray.fill" : "tray")
                    .font(.system(size: 10.5, weight: .medium))
                    .frame(width: 16, height: 16)
                    .contentShape(Rectangle())
            } else {
                Label("Inbox", systemImage: open ? "tray.fill" : "tray").font(ConchType.meta)
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(open ? ConchColor.textPrimary : ConchColor.textSecondary)
        .help(open ? "Hide the chief's inbox" : "Show the chief's inbox")
        .accessibilityLabel(open ? "Hide the chief's inbox" : "Show the chief's inbox")
    }
}

/// A quiet secondary pane, beside the chief's conversation. No item or note text is present in this view's model.
public struct ChiefInboxPane: View {
    @Environment(\.conchRendersStatically) private var rendersStatically
    private let inbox: PublishedChiefInbox
    private let labels: [String: String]
    private let now: Date
    private let onConversation: () -> Void
    private let linkTarget: (ChiefInboxItem, ChiefInboxItem.ItemLink) -> ChiefInboxLinkTarget?
    private let onLink: (ChiefInboxLinkTarget) -> Void
    private let onClose: () -> Void
    private let onRouteAction: ((String, String, String) async -> ChiefRouteActionResult)?
    private let onApprove: ((String, String) async -> ChiefRouteActionResult)?

    /// `linkTarget` is what a link opens (`ChiefInboxPresentation.linkTarget` over the app's sessions); a link it has
    /// none for is drawn, but isn't a button.
    public init(inbox: PublishedChiefInbox, labels: [String: String] = [:], now: Date = Date(),
                onConversation: @escaping () -> Void,
                linkTarget: @escaping (ChiefInboxItem, ChiefInboxItem.ItemLink) -> ChiefInboxLinkTarget?,
                onLink: @escaping (ChiefInboxLinkTarget) -> Void,
                onClose: @escaping () -> Void,
                onRouteAction: ((String, String, String) async -> ChiefRouteActionResult)? = nil,
                onApprove: ((String, String) async -> ChiefRouteActionResult)? = nil) {
        self.inbox = inbox; self.labels = labels; self.now = now
        self.onConversation = onConversation; self.linkTarget = linkTarget; self.onLink = onLink; self.onClose = onClose
        self.onRouteAction = onRouteAction
        self.onApprove = onApprove
    }

    private func label(_ id: String) -> String {
        guard let key = ChiefInboxPresentation.uniqueSession(id, among: Array(labels.keys)) else { return id }
        return labels[key] ?? id
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Chief's inbox").font(.system(size: 14, weight: .semibold)).foregroundStyle(ConchColor.textPrimary)
                    Text("What you've said and where it stands").font(ConchType.meta).foregroundStyle(ConchColor.textTertiary)
                    if inbox.more > 0 {
                        Text("\(inbox.more) more open \(inbox.more == 1 ? "item" : "items") not shown")
                            .font(ConchType.meta).foregroundStyle(ConchColor.textTertiary)
                    }
                }
                Spacer()
                Button(action: onClose) { Image(systemName: "xmark").font(.system(size: 11, weight: .medium)) }
                    .buttonStyle(.plain).foregroundStyle(ConchColor.textSecondary).help("Close inbox")
                    .accessibilityLabel("Close inbox")
            }
            .padding(16)
            Rectangle().fill(ConchColor.hairline).frame(height: 1)
            if inbox.items.isEmpty && inbox.more == 0 && inbox.notesChanges.isEmpty {
                Text("The inbox tracks what you say to the chief. Say something to the chief to make the first item.")
                    .font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true).padding(16)
                Spacer(minLength: 0)
            } else if rendersStatically {
                // ImageRenderer cannot draw the platform scroll view: use the same rows, clipped to its viewport.
                GeometryReader { size in
                    itemList.frame(width: size.size.width, alignment: .topLeading).fixedSize(horizontal: false, vertical: true)
                        .frame(height: size.size.height, alignment: .top).clipped()
                }
            } else {
                ScrollView { itemList }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(ConchColor.surface)
    }

    private var itemList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(inbox.notesChanges.reversed()) { change in
                VStack(alignment: .leading, spacing: 6) {
                    Text(change.refused ? "Chief's notes changed · refused" : "Chief's notes changed")
                        .font(.system(size: 12, weight: .semibold)).foregroundStyle(ConchColor.textPrimary)
                    Text(change.version).font(ConchType.meta).foregroundStyle(ConchColor.textTertiary)
                    Text("Review with conch chief notes diff \(change.version)")
                        .font(ConchType.meta).foregroundStyle(ConchColor.textSecondary).textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(16)
                Rectangle().fill(ConchColor.hairline).frame(height: 1)
            }
            ForEach(ChiefInboxPresentation.sorted(inbox.items)) { item in
                itemRow(item)
                Rectangle().fill(ConchColor.hairline).frame(height: 1)
            }
        }
    }

    private func itemRow(_ item: ChiefInboxItem) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            Button(action: onConversation) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(ChiefInboxPresentation.status(item, now: now)).font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(ConchColor.textPrimary)
                        Spacer(minLength: 4)
                        Text(FailureTickets.ago(item.at, now: now)).font(ConchType.meta.monospacedDigit())
                            .foregroundStyle(ConchColor.textTertiary)
                    }
                    Text("\(item.id) · \(ChiefInboxPresentation.source(item))")
                        .font(ConchType.meta).foregroundStyle(ConchColor.textTertiary)
                    if let owner = item.owner {
                        Text("With \(label(owner.sessionId))" + (owner.projectTeam.map { " · Project team: \($0.name ?? $0.id)" } ?? ""))
                            .font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                    } else if let pending = item.pending {
                        Text("Going to \(label(pending.to))").font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                    } else if let held = item.held {
                        Text("Last attempted: \(label(held.to))").font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                    } else {
                        Text("With the chief").font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                    }
                    if let why = item.pending?.waitingWhy ?? item.held?.why, !why.isEmpty {
                        Text(why).font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let why = item.routeWhy, !why.isEmpty {
                        Text("Chief's reason: \(why)").font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let note = item.reviewNote, !note.isEmpty {
                        Text("Chief's review: \(note)").font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if item.status == "done", item.reviewed == true {
                        Text(item.signedOff == true ? "Chief reviewed · You approved" : "Chief reviewed")
                            .font(ConchType.meta).foregroundStyle(ConchColor.textSecondary)
                    }
                    if let notTold = item.notTold {
                        Text("\(label(notTold.to)) wasn't told it was taken back: \(notTold.why)")
                            .font(ConchType.secondary).foregroundStyle(ConchColor.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if item.noteCount > 0 {
                        Text("\(item.noteCount) agent \(item.noteCount == 1 ? "note" : "notes")")
                            .font(ConchType.meta).foregroundStyle(ConchColor.textTertiary)
                    }
                    Text("Your words are in the chief's conversation  ›")
                        .font(ConchType.meta).foregroundStyle(ConchColor.textSecondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if let onRouteAction {
                ChiefRouteActionView(item: item, now: now, action: onRouteAction)
            }
            if let onApprove { ChiefItemApproveView(item: item, action: onApprove) }
            if !item.links.isEmpty {
                // A vertical stack keeps long or numerous links reachable in a narrow pane.
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(item.links.enumerated()), id: \.offset) { _, link in
                        if let target = linkTarget(item, link) {
                            Button { onLink(target) } label: {
                                Label("\(link.kind.uppercased()) · \(link.ref)", systemImage: "arrow.up.right")
                                    .font(ConchType.meta).lineLimit(2).multilineTextAlignment(.leading)
                            }
                            .buttonStyle(.plain).foregroundStyle(ConchColor.textSecondary)
                            .help("Open \(link.ref)")
                        } else {
                            // Shown, so the agent's word is there to read; not a button, so nothing it names is opened.
                            Label { Text("\(link.kind.uppercased()) · \(link.ref)") } icon: { Image(systemName: "arrow.up.right").hidden() }
                                .font(ConchType.meta).lineLimit(2).multilineTextAlignment(.leading)
                                .foregroundStyle(ConchColor.textTertiary).textSelection(.enabled)
                                .help("conch can't open this link")
                                .accessibilityLabel("\(link.kind) link, not openable: \(link.ref)")
                        }
                    }
                }
            }
        }
        .padding(16)
    }
}
