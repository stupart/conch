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
    /// Nil until a daemon has read the sessions, or with an older daemon that didn't publish liveness.
    public let live: Bool?
    public let pending: [Pending]
    public let waiting: [String]
    public let held: [String]
    public let needsYou: [String]

    public init(sessionId: String, live: Bool? = nil, pending: [Pending] = [], waiting: [String] = [], held: [String] = [], needsYou: [String] = []) {
        self.sessionId = sessionId
        self.live = live
        self.pending = pending
        self.waiting = waiting
        self.held = held
        self.needsYou = needsYou
    }

    private enum CodingKeys: String, CodingKey { case sessionId, live, pending, waiting, held, needsYou }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        live = try? container.decodeIfPresent(Bool.self, forKey: .live)
        pending = (try? container.decodeIfPresent([Pending].self, forKey: .pending)) ?? []
        waiting = (try? container.decodeIfPresent([String].self, forKey: .waiting)) ?? []
        held = (try? container.decodeIfPresent([String].self, forKey: .held)) ?? []
        needsYou = (try? container.decodeIfPresent([String].self, forKey: .needsYou)) ?? []
    }

    public struct RouteCounts: Equatable, Sendable {
        public let pending: Int
        public let waiting: Int
        public let held: Int
    }

    public var counts: RouteCounts { RouteCounts(pending: pending.count, waiting: waiting.count, held: held.count) }

    /// Only nonzero counts are shown; the ids and routed words aren't drawn in the sidebar.
    public var routeSummary: String? {
        let parts = [(needsYou.count, "need you"), (counts.pending, "pending"), (counts.waiting, "waiting"), (counts.held, "held")]
            .compactMap { count, label in count > 0 ? "\(count) \(label)" : nil }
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
    /// The pinned slot never guesses a window for a chief whose identity is ambiguous.
    public enum PinnedRow: Equatable, Sendable {
        case session(id: String)
        case start(starting: Bool)
        case unavailable(live: Bool?)
    }

    public static func pinnedRow(chief: ChiefJournal?, rowID: String?, starting: Bool) -> PinnedRow {
        guard let chief, chief.live != false else { return .start(starting: starting) }
        if let rowID { return .session(id: rowID) }
        return .unavailable(live: chief.live)
    }

    public struct Child: Equatable, Sendable, Identifiable {
        public let id: String
        public let depth: Int
        public let isAgent: Bool
    }

    public struct Arrangement: Equatable, Sendable {
        /// Nil when the published chief has no unique row. The app can still show its journal without choosing a window.
        public let chiefRowID: String?
        /// The chief's whole family, in parent-before-child order, to draw below its pinned row.
        public let chiefChildren: [Child]
        public let sessions: [SessionGrouping.Session]
        public let sections: [SessionFolder]
        /// The actual arrangement before the chief and leads are projected; used to save moves.
        public let underlyingSections: [SessionFolder]
        /// Only leads actually drawn in their project team, by section id.
        public let leads: [String: String]
        public let topLevel: Set<String>
        public let homes: [String: SessionFolder]
        /// The project teams' tree, worked out once for the layout: what nests `sections` (`outline`).
        public let tree: SidebarTree
        fileprivate let originalTopLevel: Set<String>
        fileprivate let layout: SidebarLayout
        fileprivate let order: [String]

        /// Dismissing the pinned chief would hide it from both devices' lists.
        public func canDismiss(_ id: String) -> Bool { id != chiefRowID }

        /// The chief's family, a lead, and a running team's members cannot be dragged away.
        public func canDrag(_ id: String) -> Bool {
            topLevel.contains(id) && !leads.values.contains(id)
                && sections.first(where: { $0.sessionIDs.contains(id) })?.team == nil
        }

        /// The same rule decides whether a drop is accepted and whether its line can be drawn. Its own folder takes a
        /// session even when that folder isn't drawn: Back to <folder>, for the only session running there.
        public func canMove(_ id: String, into section: String, before: String?) -> Bool {
            let home = homes[id]?.id
            guard canDrag(id), section == home || sections.contains(where: { $0.id == section && $0.team == nil }),
                  layout.accepts(id, into: section, folder: home) else { return false }
            guard let before else { return true }
            return before != id && before != leads[section] && topLevel.contains(before)
                && (sections.first(where: { $0.id == section })?.sessionIDs.contains(before) ?? false)
        }

        public func moves(for id: String) -> [SidebarMove] {
            guard canDrag(id) else { return [] }
            let section = sections.first { $0.sessionIDs.contains(id) }
            let siblings = section?.sessionIDs.filter(topLevel.contains) ?? []
            let behindLead = section.flatMap { leads[$0.id] }.map { lead in
                siblings.firstIndex(of: id).map { $0 > 0 && siblings[$0 - 1] == lead } ?? false
            } ?? false
            return SidebarMove.moves(for: id, layout: layout, shown: sections, topLevel: topLevel, folder: homes[id])
                .filter { !behindLead || $0.kind != .up }
        }

        /// The headers to draw, each team under its parent and none under a folded one (`SidebarTree.outline`): once a
        /// body, for every header in it.
        public func outline(collapsed: Set<String>, itemsBySession: [String: [String]] = [:]) -> [SidebarTree.Entry] {
            tree.outline(sections, collapsed: collapsed, itemsBySession: itemsBySession)
        }

        /// The section a session is drawn in, and the header that stands for it while that section, or a team above it,
        /// is folded: the folded one nearest the top. Nil when the list doesn't hold it.
        public func header(showing id: String, collapsed: Set<String>) -> (section: String, folded: String?)? {
            guard let section = sections.first(where: { $0.sessionIDs.contains(id) })?.id else { return nil }
            return (section, ([section] + tree.ancestors(of: section)).last(where: collapsed.contains))
        }

        /// `on`: the layout to make the move on, when it isn't this one's (a change made again on the daemon's answer to a
        /// save, `SidebarLayoutSaves`); whether it may move is this arrangement's to say.
        public func moving(_ id: String, into section: String, before: String?, on base: SidebarLayout? = nil) -> SidebarLayout? {
            guard canMove(id, into: section, before: before) else { return nil }
            return (base ?? layout).moving(id, into: section, before: before, shown: underlyingSections,
                                           topLevel: originalTopLevel, fallbackOrder: order)
        }

        public func nudging(_ id: String, by offset: Int, on base: SidebarLayout? = nil) -> SidebarLayout? {
            guard let section = sections.first(where: { $0.sessionIDs.contains(id) }) else { return nil }
            let siblings = section.sessionIDs.filter(topLevel.contains)
            guard let index = siblings.firstIndex(of: id) else { return nil }
            let target = index + offset
            guard target >= 0, target < siblings.count else { return nil }
            let before = offset < 0 ? siblings[target] : siblings.indices.contains(target + 1) ? siblings[target + 1] : nil
            return moving(id, into: section.id, before: before, on: base)
        }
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
        let chiefRow = chief.flatMap { $0.live == false ? nil : uniqueRow(for: $0.sessionId, in: sessions) }
        // A project lead remains owned by its starter for closing, but heads its own visible family in the sidebar.
        let leadRows = Set(layout.groups.compactMap { $0.lead.flatMap { uniqueRow(for: $0, in: sessions) } })
        let projected = sessions.map { session -> SessionGrouping.Session in
            var copy = session
            if leadRows.contains(copy.id) { copy.startedBySessionId = nil }
            return copy
        }
        // Resolve a bare parent id only when it names one row. Index once: walking a chief's whole family must not
        // scan every session again for every descendant, each time the sidebar redraws.
        let byBare = Dictionary(grouping: projected.map(\.id), by: bare)
        let ids = Set(projected.map(\.id))
        var under: [String: [SessionGrouping.Session]] = [:]
        for session in projected {
            guard let id = session.parentSessionId ?? session.startedBySessionId else { continue }
            let parent: String?
            if bare(id) != id {
                parent = ids.contains(id) ? id : nil
            } else if let candidates = byBare[id], candidates.count == 1 {
                parent = candidates[0]
            } else {
                parent = nil
            }
            if let parent { under[parent, default: []].append(session) }
        }
        var children: [Child] = []
        var pinned = Set(chiefRow.map { [$0] } ?? [])
        func visit(_ parentID: String, depth: Int) {
            for child in under[parentID] ?? [] where pinned.insert(child.id).inserted {
                children.append(Child(id: child.id, depth: depth, isAgent: child.parentSessionId != nil))
                visit(child.id, depth: depth + 1)
            }
        }
        if let chiefRow { visit(chiefRow, depth: 1) }
        let grouped = projected.filter { !pinned.contains($0.id) }
        let roots = SessionGrouping.topLevel(grouped)
        let underlying = SessionGrouping.sidebar(projected, home: home, order: order, layout: layout, teams: teams)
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
        return Arrangement(chiefRowID: chiefRow, chiefChildren: children, sessions: grouped, sections: sections,
                           underlyingSections: underlying, leads: leads, topLevel: roots,
                           homes: SessionGrouping.homeFolders(grouped, home: home), tree: SidebarTree(layout),
                           originalTopLevel: SessionGrouping.topLevel(projected), layout: layout, order: order)
    }

    /// A folded group counts items, not windows: an item published on two windows is still one item.
    public static func openItems(in section: SessionFolder, itemsBySession: [String: [String]]) -> Int {
        Set(section.sessionIDs.flatMap { itemsBySession[$0] ?? [] }).count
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

/// No chief is running; a recorded journal, if present, is still held.
public struct ChiefStoppedRow: View {
    /// The Mac can start a chief here; the phone can only say where to start it.
    public struct Presentation: Equatable, Sendable {
        public let startTitle: String?
        public let hint: String?

        public init(canStart: Bool, starting: Bool = false) {
            startTitle = canStart ? (starting ? "Starting…" : "Start") : nil
            hint = canStart ? nil : "Start it on your Mac"
        }
    }

    private let journal: ChiefJournal?
    private let starting: Bool
    private let failure: String?
    private let onStart: (() -> Void)?

    public init(_ journal: ChiefJournal?, starting: Bool = false, failure: String? = nil, onStart: (() -> Void)? = nil) {
        self.journal = journal
        self.starting = starting
        self.failure = failure
        self.onStart = onStart
    }

    public var body: some View {
        let presentation = Presentation(canStart: onStart != nil, starting: starting)
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text("Chief of staff")
                    .font(.system(size: 12))
                    .foregroundStyle(ConchColor.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let onStart, let title = presentation.startTitle {
                    Button(action: onStart) {
                        Text(title)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ConchColor.textSecondary)
                            .padding(.horizontal, 7).padding(.vertical, 3)
                            .background(ConchColor.surface, in: RoundedRectangle(cornerRadius: 5))
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(ConchColor.hairlineStrong, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(starting)
                }
            }
            if let hint = presentation.hint {
                Text(hint).font(.system(size: 11)).foregroundStyle(ConchColor.textSecondary)
            }
            if let failure {
                Text(failure).font(.system(size: 11)).foregroundStyle(ConchColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let journal { ChiefRouteSummary(journal) }
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .help(presentation.hint ?? "Start a chief of staff.")
    }
}
