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

    /// The phone cannot drag into an empty project team, but a paused or partly paused team still has news to show.
    public func sections(in arrangement: ChiefSidebar.Arrangement) -> [SessionFolder] {
        arrangement.sections.filter {
            !($0.isGroup && $0.sessionIDs.isEmpty && sidebarGroups?.group($0.id)?.pauseState == nil)
        }
    }

    /// A project team's open items, as the Mac's folded header counts them; a folder or a running team has none.
    public func openItems(in section: SessionFolder) -> Int {
        guard section.isGroup else { return 0 }
        let items = Dictionary(rows.map { ($0.id, $0.inboxItems) }, uniquingKeysWith: { first, _ in first })
        return ChiefSidebar.openItems(in: section, itemsBySession: items)
    }
}
