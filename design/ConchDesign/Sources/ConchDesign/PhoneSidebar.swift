import Foundation

/// The parts of published state the phone's list needs. Older daemons omit the chief, teams and item ids.
public struct PhoneSidebar: Decodable, Equatable, Sendable {
    public struct Row: Decodable, Equatable, Sendable {
        public let id: String
        public let cwd: String?
        public let workDirs: [String]?
        public let parentSessionId: String?
        public let startedBySessionId: String?
        public let inboxItems: [String]

        private enum CodingKeys: String, CodingKey { case id, cwd, workDirs, parentSessionId, startedBySessionId, inboxItems }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
            cwd = try? c.decodeIfPresent(String.self, forKey: .cwd)
            workDirs = try? c.decodeIfPresent([String].self, forKey: .workDirs)
            parentSessionId = try? c.decodeIfPresent(String.self, forKey: .parentSessionId)
            startedBySessionId = try? c.decodeIfPresent(String.self, forKey: .startedBySessionId)
            inboxItems = (try? c.decodeIfPresent([String].self, forKey: .inboxItems)) ?? []
        }

        fileprivate var session: SessionGrouping.Session {
            SessionGrouping.Session(id: id, cwd: cwd, workDirs: workDirs, parentSessionId: parentSessionId,
                                    startedBySessionId: startedBySessionId)
        }
    }

    public let rows: [Row]
    public let chief: ChiefJournal?
    public let teams: [TeamSummary]
    public let sidebarGroups: SidebarLayout?

    private enum CodingKeys: String, CodingKey { case rows, chief, teams, sidebarGroups }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        rows = Self.readArray(Row.self, from: c, forKey: .rows)
        chief = try? c.decodeIfPresent(ChiefJournal.self, forKey: .chief)
        teams = Self.readArray(TeamSummary.self, from: c, forKey: .teams)
        sidebarGroups = try? c.decodeIfPresent(SidebarLayout.self, forKey: .sidebarGroups)
    }

    /// One malformed row or team must not hide the others, as with the phone's full row decoder.
    private static func readArray<T: Decodable>(_ type: T.Type, from c: KeyedDecodingContainer<CodingKeys>, forKey key: CodingKeys) -> [T] {
        guard var array = try? c.nestedUnkeyedContainer(forKey: key) else { return [] }
        var values: [T] = []
        while !array.isAtEnd {
            guard let element = try? array.superDecoder() else { break }
            if let value = try? T(from: element) { values.append(value) }
        }
        return values
    }

    public var arrangement: ChiefSidebar.Arrangement {
        ChiefSidebar.arrange(rows.map(\.session), home: "", order: [], layout: sidebarGroups ?? .empty,
                             teams: Teams.sidebarTeams(teams), chief: chief)
    }

    /// The phone cannot drag into an empty project team, but a paused or partly paused team still has news to show, and
    /// one with teams under it that are shown holds them.
    public func sections(in arrangement: ChiefSidebar.Arrangement) -> [SessionFolder] {
        let shown = Set(arrangement.sections.filter { !$0.isGroup || !$0.sessionIDs.isEmpty || sidebarGroups?.group($0.id)?.pauseState != nil }
            .flatMap { [$0.id] + arrangement.tree.ancestors(of: $0.id) })
        return arrangement.sections.filter { shown.contains($0.id) }
    }

    /// The headers the phone draws, nested as the Mac's are (`SidebarTree.outline`), with their counts. `collapsedNames`:
    /// the sections the user folded, by name, as the phone remembers them (a team under another by its place in the
    /// tree, "Product › Web", which `SessionFolder.name` is).
    public func outline(in arrangement: ChiefSidebar.Arrangement, collapsedNames: Set<String>) -> [SidebarTree.Entry] {
        let sections = sections(in: arrangement)
        let collapsed = Set(sections.filter { !$0.name.isEmpty && collapsedNames.contains($0.name) }.map(\.id))
        let items = Dictionary(rows.map { ($0.id, $0.inboxItems) }, uniquingKeysWith: { first, _ in first })
        return arrangement.tree.outline(sections, collapsed: collapsed, itemsBySession: items)
    }
}
