import Foundation

// Project teams inside project teams, as the sidebar draws them (2026-12-08).
//
// The user wanted a team's lead to run areas of its work as teams of their own, each with a lead. The daemon keeps each
// team's `parent` (src/sidebar-groups.ts, at most four deep, checked on every change); the first apps to see it drew
// every team flat, titled by its place in the tree. Now a team under another is drawn under it, indented, by its own
// name, and the Mac moves a team under another, or back to the top level, by dragging its header.
//
// What is worth getting right is what a tidy tree never shows: a parent that is gone (the team is at the top level), a
// circle a bad daemon sent (undone as the daemon undoes one it reads from its file, the first team in the list found in
// it losing its parent), a tree deeper than the daemon allows (still drawn: hiding a team would hide its sessions), and
// a folded parent, whose header counts what is folded away under it.
//
// The tree is worked out once for a layout (`ChiefSidebar.arrange` holds it), never per row.

/// Each team's place in the tree, from a layout's `parent`s.
public struct SidebarTree: Equatable, Sendable {
    /// How deep teams go (src/sidebar-groups.ts `TEAM_DEPTH_MAX`): a top-level team is 1 deep.
    public static let maxDepth = 4
    /// How a team under another is written in a flat list (`TEAM_PATH_SEPARATOR`): "Product › Web".
    public static let separator = " › "

    /// Each team under another, by id: its parent as drawn.
    public let parents: [String: String]
    /// The teams directly under each, in the layout's order.
    private let children: [String: [String]]
    private let names: [String: String]

    public init(_ layout: SidebarLayout) {
        let ids = Set(layout.groups.map(\.id))
        var parents: [String: String] = [:]
        for group in layout.groups {
            if let parent = group.parent, parent != group.id, ids.contains(parent) { parents[group.id] = parent }
        }
        // A circle: the first team in the list found in one is at the top level, and the next pass looks again, as the
        // daemon reads a file (`validateSidebarGroups` with `repairParents`), so the two draw the same tree.
        var changed = true
        while changed {
            changed = false
            for group in layout.groups where parents[group.id] != nil && Self.inCircle(group.id, parents) {
                parents[group.id] = nil
                changed = true
            }
        }
        var children: [String: [String]] = [:]
        for group in layout.groups {
            if let parent = parents[group.id] { children[parent, default: []].append(group.id) }
        }
        self.parents = parents
        self.children = children
        names = Dictionary(layout.groups.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
    }

    private static func inCircle(_ id: String, _ parents: [String: String]) -> Bool {
        var seen: Set<String> = [id]
        var current = id
        while let above = parents[current] {
            if above == id { return true }
            guard seen.insert(above).inserted else { return false }
            current = above
        }
        return false
    }

    /// The team `id` sits under, nil at the top level (and for a folder or a running team).
    public func parent(of id: String) -> String? { parents[id] }

    /// The teams above `id`, nearest first.
    public func ancestors(of id: String) -> [String] {
        var chain: [String] = []
        var current = id
        while let above = parents[current] {
            chain.append(above)
            current = above
        }
        return chain
    }

    /// The team at the top of `id`'s tree, `id` itself at the top level.
    public func root(of id: String) -> String { ancestors(of: id).last ?? id }

    /// 1 at the top level, one more for each team above.
    public func depth(of id: String) -> Int { ancestors(of: id).count + 1 }

    /// Every team under `id`, each followed by its own.
    public func descendants(of id: String) -> [String] {
        (children[id] ?? []).flatMap { [$0] + descendants(of: $0) }
    }

    /// How many levels `id` and the teams under it take up: 1 for a team with none.
    public func height(of id: String) -> Int {
        1 + ((children[id] ?? []).map(height(of:)).max() ?? 0)
    }

    /// A team's place in the tree, "Product › Web", for a list that names teams flat (a row's Move to); nil for a
    /// section that isn't a team.
    public func path(of id: String) -> String? {
        guard let name = names[id] else { return nil }
        return (ancestors(of: id).reversed().map { names[$0] ?? $0 } + [name]).joined(separator: Self.separator)
    }

    /// Whether team `id` may sit under `parent` (nil: the top level): never under itself or a team under it, and never
    /// deeper than `maxDepth` with the teams under it.
    public func canNest(_ id: String, under parent: String?) -> Bool {
        guard names[id] != nil else { return false }
        guard let parent else { return true }
        guard names[parent] != nil, parent != id, !descendants(of: id).contains(parent) else { return false }
        return depth(of: parent) + height(of: id) <= Self.maxDepth
    }

    // MARK: drawing

    /// One section header as the nested sidebar draws it.
    public struct Entry: Equatable, Sendable, Identifiable {
        public let section: SessionFolder
        public var id: String { section.id }
        /// 0 at the top level, one more for each team it is drawn under.
        public let depth: Int
        /// What its header says: a team's own name, its place in the tree being the indent; a folder's or a running team's.
        public let title: String
        /// The team it is drawn under, by name.
        public let parentTitle: String?
        /// Whether teams are drawn under it, or folded away in it.
        public let hasSubTeams: Bool
        public let isFolded: Bool
        /// The sessions its header counts: its own, and while it is folded those of every team folded away under it.
        public let count: Int
        /// Open inbox items its header counts, the same way, distinct across shared windows; always 0 for a folder or a
        /// running team.
        public let openItems: Int

        /// What VoiceOver calls its header.
        public var accessibilityName: String {
            parentTitle.map { "\(title), sub-team of \($0)" } ?? title
        }
    }

    /// The headers to draw, in order: every section in `sections`' order, each team followed by the teams under it in
    /// that order too (siblings keep the user's order), and none under a folded one (`collapsed`, by section id). A team
    /// whose parent isn't among `sections` is drawn at the top level.
    public func outline(_ sections: [SessionFolder], collapsed: Set<String>, itemsBySession: [String: [String]] = [:]) -> [Entry] {
        let drawn = Set(sections.map(\.id))
        var under: [String: [SessionFolder]] = [:]
        var tops: [SessionFolder] = []
        for section in sections {
            if let parent = parents[section.id], drawn.contains(parent) {
                under[parent, default: []].append(section)
            } else {
                tops.append(section)
            }
        }
        func everyone(in section: SessionFolder) -> [String] {
            section.sessionIDs + (under[section.id] ?? []).flatMap(everyone(in:))
        }
        var entries: [Entry] = []
        func visit(_ section: SessionFolder, depth: Int, parent: String?) {
            let folded = collapsed.contains(section.id)
            let counted = folded ? everyone(in: section) : section.sessionIDs
            entries.append(Entry(
                section: section, depth: depth, title: names[section.id] ?? section.name,
                parentTitle: parent.flatMap { names[$0] }, hasSubTeams: !(under[section.id] ?? []).isEmpty, isFolded: folded,
                count: counted.count,
                openItems: section.isGroup ? ChiefSidebar.openItems(in: SessionFolder(id: section.id, name: section.name, sessionIDs: counted), itemsBySession: itemsBySession) : 0
            ))
            guard !folded else { return }
            for child in under[section.id] ?? [] { visit(child, depth: depth + 1, parent: section.id) }
        }
        for top in tops { visit(top, depth: 0, parent: nil) }
        return entries
    }
}

/// Where a section's header dropped on another's goes: just before it, beside it (the line above it); just after it and
/// what is under it, beside it (the line below it); or under it, a team's (the ring).
public enum SidebarSectionDrop: Equatable, Sendable {
    case before
    case after
    case into
}

/// Where on a header a dragged header lands (2026-12-08). Before teams nested, a header dropped on another's took its
/// place, and that is still what a drop does at once, so a habit never moves a team under another by surprise: on the
/// upper half it goes before that section, on the lower half after it (only when nothing is drawn under that header, so
/// the line below it is where it lands; else before). To go under a team, the pointer rests on the middle of its header
/// for `nestDelay` first: then, and only then, the ring shows and a drop nests.
public enum SidebarHeaderHit {
    /// How long the pointer rests on the middle of a team's header before a drop there goes under it.
    public static let nestDelay: TimeInterval = 0.6
    /// The middle of a header, where resting nests: this share of its height off each edge is left out.
    public static let edge: Double = 0.2

    /// `y`: from the header's top; `restingFor`: how long the pointer has stayed on that header's middle; `canNest`: the
    /// header is a team's that this one may go under; `drawnBelow`: rows or teams are drawn under the header.
    public static func zone(y: Double, height: Double, restingFor: TimeInterval, canNest: Bool, drawnBelow: Bool) -> SidebarSectionDrop {
        if canNest, inMiddle(y: y, height: height), restingFor >= nestDelay { return .into }
        return y >= height / 2 && !drawnBelow ? .after : .before
    }

    /// Whether `y` is on the middle of the header, where the pointer's rest is timed.
    public static func inMiddle(y: Double, height: Double) -> Bool {
        y >= height * edge && y <= height * (1 - edge)
    }
}

extension SidebarLayout {
    /// Whether team `id` may go under `parent` (nil: the top level): as the tree allows (`SidebarTree.canNest`), and
    /// never under a paused team or one still pausing, which takes no session either (`accepts`).
    public func canNest(_ id: String, under parent: String?) -> Bool {
        if let parent, let target = group(parent), target.paused || target.pausePending { return false }
        return SidebarTree(self).canNest(id, under: parent)
    }

    /// The tier a team takes when it sets none: its nearest ancestor's own, else Working (src/sidebar-groups.ts
    /// `teamPriority`). What a sub-team's Priority menu offers to take again.
    public func inheritedPriority(of id: String) -> FocusPriority {
        for above in SidebarTree(self).ancestors(of: id) {
            if let own = group(above)?.ownPriority { return own }
        }
        return .working
    }

    /// One entry in a team header's Priority menu.
    public struct PriorityOption: Equatable, Sendable {
        /// What choosing it sets: a tier of its own, or nil to take its parent's (again).
        public let priority: FocusPriority?
        public let title: String
        public let isCurrent: Bool
    }

    /// A team's Priority menu: Top, Working and Shelf, its own checked (Working when a top-level team set none); for a
    /// team under another, first its parent's tier to take, checked while it sets none of its own, so the tier it takes
    /// is never shown as one it chose.
    public func priorityOptions(of id: String) -> [PriorityOption] {
        guard let team = group(id) else { return [] }
        guard let parent = SidebarTree(self).parent(of: id) else {
            return FocusPriority.allCases.map { PriorityOption(priority: $0, title: $0.title, isCurrent: team.priority == $0) }
        }
        let inherited = PriorityOption(priority: nil, title: "Same as \(group(parent)?.name ?? "its team") (\(inheritedPriority(of: id).title))",
                                       isCurrent: team.ownPriority == nil)
        return [inherited] + FocusPriority.allCases.map { PriorityOption(priority: $0, title: $0.title, isCurrent: team.ownPriority == $0) }
    }

    /// Team `id` under `parent`, as its last team, or at the top level (nil), just after the tree it was in; the teams
    /// under it go with it. Unchanged when it may not (`canNest`), or is at the top level already.
    public func nesting(_ id: String, under parent: String?, shown: [SessionFolder], fallbackOrder: [String] = []) -> SidebarLayout {
        let tree = SidebarTree(self)
        guard let index = groups.firstIndex(where: { $0.id == id }), canNest(id, under: parent),
              parent != nil || tree.parent(of: id) != nil else { return self }
        let anchor = parent ?? tree.root(of: id)
        var next = self
        next.groups[index].parent = parent
        var order = frozen(shown: shown, fallback: fallbackOrder)
        order.removeAll { $0 == id }
        order.insert(id, at: next.afterFamily(of: anchor, in: order, leaving: id))
        next.sections = order
        return next
    }

    /// A section's header dropped on another's (the Mac's sidebar, `SidebarHeaderHit`), or nil when it can't go there. A
    /// team dropped `into` a team goes under it, as its last; `before` or `after` a section, it goes beside it, in
    /// whatever tree that is in (at the top level beside a folder or a running team), and after it means after the teams
    /// under it too. A folder or a running team is only ever at the top level: dropped on a team under another, it goes
    /// beside the top team of that tree.
    public func droppingSection(_ id: String, onto target: String, at zone: SidebarSectionDrop, shown: [SessionFolder], fallbackOrder: [String] = []) -> SidebarLayout? {
        guard id != target else { return nil }
        let tree = SidebarTree(self)
        let index = groups.firstIndex { $0.id == id }
        if zone == .into {
            guard index != nil, group(target) != nil, canNest(id, under: target) else { return nil }
            return nesting(id, under: target, shown: shown, fallbackOrder: fallbackOrder)
        }
        let beside = index == nil ? tree.root(of: target) : target
        let parent = index == nil ? nil : tree.parent(of: beside)
        guard beside != id, index == nil || canNest(id, under: parent) else { return nil }
        var next = self
        if let index { next.groups[index].parent = parent }
        var order = frozen(shown: shown, fallback: fallbackOrder)
        order.removeAll { $0 == id }
        let at = zone == .before ? order.firstIndex(of: beside) ?? order.count : next.afterFamily(of: beside, in: order, leaving: id)
        order.insert(id, at: at)
        next.sections = order
        return next
    }

    /// Whether a new team may be made under team `id` (its header's New Sub-team): not past `SidebarTree.maxDepth`, not
    /// past as many teams as conch keeps, and not under a paused team or one still pausing, which takes no session.
    public func canHoldSubTeam(_ id: String) -> Bool {
        guard let team = group(id), !team.paused, !team.pausePending else { return false }
        return SidebarTree(self).depth(of: id) < SidebarTree.maxDepth && groups.count < Self.maxGroups
    }

    /// Where in `order` a team goes to be the last in `team`'s tree: just after the last of `team` and the teams under
    /// it, leaving out `moved` and its own.
    func afterFamily(of team: String, in order: [String], leaving moved: String) -> Int {
        let tree = SidebarTree(self)
        let away = Set([moved] + tree.descendants(of: moved))
        let family = Set([team] + tree.descendants(of: team)).subtracting(away)
        return order.lastIndex { family.contains($0) }.map { $0 + 1 } ?? order.count
    }
}
