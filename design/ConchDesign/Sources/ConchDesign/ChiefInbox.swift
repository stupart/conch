import Foundation
import SwiftUI

/// The daemon's bounded, text-free inbox projection. An older daemon has no projection.
public struct PublishedChiefInbox: Decodable, Equatable, Sendable {
    public let items: [ChiefInboxItem]
    public let more: Int

    public init(items: [ChiefInboxItem], more: Int = 0) {
        self.items = items
        self.more = max(0, more)
    }

    private enum Keys: String, CodingKey { case items, more }
    private struct Lossy<Value: Decodable>: Decodable {
        let value: Value?
        init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
    }
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        items = (try container.decode([Lossy<ChiefInboxItem>].self, forKey: .items)).compactMap(\.value)
        more = max(0, (try? container.decode(Int.self, forKey: .more)) ?? 0)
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
        public let dueAt: Double?
        public let inSeconds: Int?
        public let waitingWhy: String?
        public init(to: String, why: String, state: String, dueAt: Double? = nil, inSeconds: Int? = nil, waitingWhy: String? = nil) {
            self.to = to; self.why = why; self.state = state; self.dueAt = dueAt; self.inSeconds = inSeconds; self.waitingWhy = waitingWhy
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
        public let ref: String
        public init(kind: String, ref: String) { self.kind = kind; self.ref = ref }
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

    public init(id: String, at: Double, statusAt: Double? = nil, source: String = "composer", unconfirmed: Bool? = nil,
                status: String = "new", owner: Owner? = nil, pending: Pending? = nil, held: Held? = nil,
                routeWhy: String? = nil, links: [ItemLink] = [], noteCount: Int = 0, notTold: NotTold? = nil) {
        self.id = id; self.at = at; self.statusAt = statusAt; self.source = source; self.unconfirmed = unconfirmed
        self.status = status; self.owner = owner; self.pending = pending; self.held = held
        self.routeWhy = routeWhy; self.links = links; self.noteCount = noteCount; self.notTold = notTold
    }
}

/// Presentation is kept here so the gallery, the Mac and the tests agree about what a state means.
public enum ChiefInboxPresentation {
    public enum Status: Equatable {
        case new, pending(Int?), routing, waiting, routed, working, needsYou, done, dropped, held(uncertain: Bool), other(String)
    }
    public static func sorted(_ items: [ChiefInboxItem]) -> [ChiefInboxItem] {
        func rank(_ item: ChiefInboxItem) -> Int {
            if item.status == "held" || item.status == "needs-you" { return 0 }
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
            if let due = item.pending?.dueAt {
                let seconds = max(0, Int(ceil((due - now.timeIntervalSince1970 * 1_000) / 1_000)))
                return .pending(seconds)
            }
            return .pending(item.pending?.inSeconds.map { max(0, $0) })
        case "routing": return .routing
        case "waiting": return .waiting
        case "routed": return .routed
        case "working": return .working
        case "needs-you": return .needsYou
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

    /// A relative file reference needs the owner's working folder before it can be opened safely.
    public static func needsWorkingFolder(_ link: String) -> Bool {
        let value = link.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.hasPrefix("#") || URL(string: value)?.scheme != nil { return false }
        let path = NSString(string: value.removingPercentEncoding ?? value).expandingTildeInPath
        return !path.hasPrefix("/")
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

/// A quiet secondary pane, beside the chief's conversation. No item or note text is present in this view's model.
public struct ChiefInboxPane: View {
    @Environment(\.conchRendersStatically) private var rendersStatically
    private let inbox: PublishedChiefInbox
    private let labels: [String: String]
    private let now: Date
    private let onConversation: () -> Void
    private let onLink: (ChiefInboxItem, ChiefInboxItem.ItemLink) -> Void
    private let onClose: () -> Void

    public init(inbox: PublishedChiefInbox, labels: [String: String] = [:], now: Date = Date(),
                onConversation: @escaping () -> Void, onLink: @escaping (ChiefInboxItem, ChiefInboxItem.ItemLink) -> Void,
                onClose: @escaping () -> Void) {
        self.inbox = inbox; self.labels = labels; self.now = now
        self.onConversation = onConversation; self.onLink = onLink; self.onClose = onClose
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
                        Text("\(inbox.more) more \(inbox.more == 1 ? "item" : "items") not shown")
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
            if inbox.items.isEmpty && inbox.more == 0 {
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
            if !item.links.isEmpty {
                // A vertical stack keeps long or numerous links reachable in a narrow pane.
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(item.links.enumerated()), id: \.offset) { _, link in
                        Button { onLink(item, link) } label: {
                            Label("\(link.kind.uppercased()) · \(link.ref)", systemImage: "arrow.up.right")
                                .font(ConchType.meta).lineLimit(2).multilineTextAlignment(.leading)
                        }
                        .buttonStyle(.plain).foregroundStyle(ConchColor.textSecondary)
                        .help("Open \(link.ref)")
                    }
                }
            }
        }
        .padding(16)
    }
}
