import SwiftUI

/// The daemon's route journal, with ids only. An older daemon has no journal.
public struct ChiefJournal: Decodable, Equatable, Sendable {
    public struct Pending: Decodable, Equatable, Sendable {
        public let item: String
        public let to: String
        public let at: Double

        public init(item: String, to: String, at: Double) {
            self.item = item
            self.to = to
            self.at = at
        }
    }

    public let sessionId: String
    public let pending: [Pending]
    public let waiting: [String]
    public let held: [String]

    public init(sessionId: String, pending: [Pending] = [], waiting: [String] = [], held: [String] = []) {
        self.sessionId = sessionId
        self.pending = pending
        self.waiting = waiting
        self.held = held
    }

    private enum CodingKeys: String, CodingKey { case sessionId, pending, waiting, held }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        pending = (try? container.decodeIfPresent([Pending].self, forKey: .pending)) ?? []
        waiting = (try? container.decodeIfPresent([String].self, forKey: .waiting)) ?? []
        held = (try? container.decodeIfPresent([String].self, forKey: .held)) ?? []
    }

    /// Only nonzero counts are shown; the ids and routed words aren't drawn in the sidebar.
    public var routeSummary: String? {
        let counts = [(pending.count, "pending"), (waiting.count, "waiting"), (held.count, "held")]
        let parts = counts.compactMap { count, label in count > 0 ? "\(count) \(label)" : nil }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// The part of a published session row the chief's sidebar reads.
public struct ChiefSidebarRow: Decodable, Equatable, Sendable {
    public let inboxItems: [String]

    public init(inboxItems: [String] = []) { self.inboxItems = inboxItems }

    private enum CodingKeys: String, CodingKey { case inboxItems }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        inboxItems = (try? container.decodeIfPresent([String].self, forKey: .inboxItems)) ?? []
    }
}

/// The Mac's sidebar projection. This changes no placement or lead in the daemon's layout.
public enum ChiefSidebar {
    public struct Arrangement: Equatable, Sendable {
        /// Nil when the published chief has no unique row. The app can still show its journal without choosing a window.
        public let chiefRowID: String?
        public let chiefAgentIDs: [String]
        public let sessions: [SessionGrouping.Session]
        public let sections: [SessionFolder]
        /// Only leads actually drawn in their focus group, by section id.
        public let leads: [String: String]
    }

    /// A window key is `session#pid` only when a session is shared by multiple windows (src/window-key.ts).
    private static func bare(_ id: String) -> String {
        guard let hash = id.lastIndex(of: "#"), hash != id.startIndex,
              let pid = Int(id[id.index(after: hash)...]), pid > 0 else { return id }
        return String(id[..<hash])
    }

    private static func uniqueRow(for id: String, in sessions: [SessionGrouping.Session]) -> String? {
        // A named window is already specific; a bare session id may not identify one of several live windows.
        let matching = sessions.filter { bare(id) == id ? bare($0.id) == id : $0.id == id }
        return matching.count == 1 ? matching[0].id : nil
    }

    public static func arrange(
        _ sessions: [SessionGrouping.Session], home: String, order: [String], layout: SidebarLayout,
        teams: [SessionGrouping.Team] = [], chief: ChiefJournal? = nil
    ) -> Arrangement {
        let chiefRow = chief.flatMap { uniqueRow(for: $0.sessionId, in: sessions) }
        func isChief(_ id: String?) -> Bool {
            guard let id, let chiefRow else { return false }
            return id == chiefRow || bare(id) == bare(chiefRow)
        }
        let agents = sessions.filter { isChief($0.parentSessionId) }.map(\.id)
        let pinned = Set(agents + (chiefRow.map { [$0] } ?? []))
        // A session the chief started is still listed, but its parent is now outside the sections. Treat it as a root
        // for grouping so its own placement and folder work, while the row still says who started it.
        let grouped = sessions.filter { !pinned.contains($0.id) }.map { session in
            SessionGrouping.Session(id: session.id, cwd: session.cwd, workDirs: session.workDirs,
                                    parentSessionId: session.parentSessionId,
                                    startedBySessionId: isChief(session.startedBySessionId) ? nil : session.startedBySessionId)
        }
        let roots = SessionGrouping.topLevel(grouped)
        var drawing = layout
        var proposed: [String: String] = [:]
        for group in layout.groups {
            guard let lead = group.lead, let row = uniqueRow(for: lead, in: grouped), roots.contains(row) else { continue }
            // A lead can be assigned without a placement. Draw it in the group it leads, with its family, first.
            drawing.placements[row] = group.id
            drawing.rows[group.id] = [row] + (drawing.rows[group.id] ?? []).filter { $0 != row }
            proposed[group.id] = row
        }
        let sections = SessionGrouping.sidebar(grouped, home: home, order: order, layout: drawing, teams: teams)
        // A running team's members stay in their team; a missing or ambiguous lead never gets a guessed label.
        let leads = proposed.filter { group, row in sections.contains { $0.id == group && $0.sessionIDs.contains(row) } }
        return Arrangement(chiefRowID: chiefRow, chiefAgentIDs: agents, sessions: grouped, sections: sections, leads: leads)
    }
}

/// The same quiet capsule used for focus priorities, beside a session's name.
public struct SidebarRoleLabel: View {
    private let title: String
    public init(_ title: String) { self.title = title }

    public var body: some View {
        Text(title)
            .font(.system(size: 10, weight: .medium))
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(ConchColor.textTertiary)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .overlay(Capsule(style: .continuous).strokeBorder(ConchColor.hairlineStrong, lineWidth: 1))
    }
}

/// A compact count, with its meaning available to the pointer and VoiceOver.
public struct SidebarInboxCount: View {
    private let count: Int
    public init(_ count: Int) { self.count = count }

    public var body: some View {
        if count > 0 {
            Text("\(count)")
                .font(.system(size: 10, weight: .medium).monospacedDigit())
                .foregroundStyle(ConchColor.textTertiary)
                .padding(.horizontal, 5)
                .padding(.vertical, 1)
                .overlay(Capsule(style: .continuous).strokeBorder(ConchColor.hairlineStrong, lineWidth: 1))
                .help("\(count) open inbox \(count == 1 ? "item" : "items")")
                .accessibilityLabel("\(count) open inbox \(count == 1 ? "item" : "items")")
        }
    }
}

public struct ChiefRouteSummary: View {
    private let journal: ChiefJournal
    public init(_ journal: ChiefJournal) { self.journal = journal }

    public var body: some View {
        if let summary = journal.routeSummary {
            Text(summary)
                .font(.system(size: 10, weight: .medium).monospacedDigit())
                .foregroundStyle(ConchColor.textTertiary)
                .lineLimit(1)
                .accessibilityLabel("Routes: \(summary)")
        }
    }
}
