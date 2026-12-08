import ConchDesign
import SwiftUI

/// Project teams inside project teams (2026-12-08), as the Mac's sidebar nests them: a team with two sub-teams (one with
/// its own lead, one paused), three deep, a folded parent counting what is under it, and a team's header dragged onto
/// another's (held a moment on its middle, under it: the ring; dropped at once, beside it: the line). The tree, the indents and the counts are
/// ConchDesign's (`ChiefSidebar.arrange`, `SidebarTree.outline`); the headers and rows are the gallery's drawings of the
/// Mac's (`GalleryFolderHeader`, `SidebarSessionRow`). Names are made up.
func renderNestedSidebar() throws {
    let work = "/Users/alex/Projects/atlas"
    let labels: [String: (SidebarMark, String)] = [
        "p-lead": (.waiting, "Product lead"), "p-1": (.working, "Roadmap notes"),
        "w-lead": (.working, "Web lead"), "w-1": (.working, "Landing page polish"), "w-2": (.waiting, "Pricing table"),
        "f-lead": (.working, "Forms lead"), "f-1": (.needs, "Signup form validation"),
    ]
    let items: [String: [String]] = ["p-lead": ["i-1"], "w-lead": ["i-2"], "f-lead": ["i-2", "i-3"], "f-1": ["i-4"]]
    let sessions = labels.keys.sorted().map {
        SessionGrouping.Session(id: $0, cwd: work, workDirs: nil, parentSessionId: nil, startedBySessionId: nil)
    }
    let layout = SidebarLayout(
        groups: [
            .init(id: "group:product", name: "Product", priority: .top, lead: "p-lead"),
            .init(id: "group:web", name: "Web", parent: "group:product", lead: "w-lead"),
            .init(id: "group:forms", name: "Forms", priority: .shelf, parent: "group:web", lead: "f-lead"),
            .init(id: "group:docs", name: "Docs", parent: "group:product", paused: true, pausedCount: 2),
            .init(id: "group:ops", name: "Ops"),
        ],
        placements: ["p-1": "group:product", "w-1": "group:web", "w-2": "group:web", "f-1": "group:forms"],
        sections: ["group:product", "group:web", "group:forms", "group:docs", "group:ops"]
    )
    let plan = ChiefSidebar.arrange(sessions, home: "/Users/alex", order: [], layout: layout)

    func list(collapsed: Set<String> = [], ringOn: String? = nil, lineOn: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(plan.outline(collapsed: collapsed, itemsBySession: items)) { entry in
                let indent = CGFloat(entry.depth) * 14
                GalleryFolderHeader(name: entry.title, count: entry.count, isGroup: entry.section.isGroup, isCollapsed: entry.isFolded,
                                    isDropTarget: ringOn == entry.id, priority: layout.ownPriority(of: entry.id), openItems: entry.openItems,
                                    pausedSummary: layout.pausedSummary(of: entry.id), dropsBefore: lineOn == entry.id)
                    .padding(.leading, indent)
                if !entry.isFolded {
                    if entry.section.isGroup, entry.section.sessionIDs.isEmpty, layout.group(entry.id)?.pauseState == nil {
                        Text("Drag a session here").font(.system(size: 11)).foregroundStyle(ConchColor.textTertiary)
                            .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading).padding(.leading, 20 + indent)
                    }
                    ForEach(entry.section.sessionIDs, id: \.self) { id in
                        if let (mark, label) = labels[id] {
                            SidebarSessionRow(mark: mark, label: label, isLead: plan.leads[entry.id] == id, inboxCount: items[id]?.count ?? 0)
                                .padding(.leading, indent)
                        }
                    }
                }
            }
        }
        .frame(width: 264)
    }

    let folded = plan.outline(collapsed: ["group:product"], itemsBySession: items)[0]
    try render("sidebar-nested", width: 1640) {
        Heading(title: "Teams inside teams",
                note: "Each team under its parent by its own name; its own lead, tier and pause; folded, a parent counts what is under it")
        HStack(alignment: .top, spacing: 28) {
            SidebarColumn(title: "Web (own lead), Docs (paused)") { list(collapsed: ["group:web"]) }
            SidebarColumn(title: "Three deep") { list() }
            SidebarColumn(title: "Folded: \(folded.count) sessions, \(folded.openItems) items") { list(collapsed: ["group:product"]) }
            SidebarColumn(title: "Held on Web's middle: under it") { list(collapsed: ["group:forms"], ringOn: "group:web") }
            SidebarColumn(title: "Dropped at once: beside it") { list(collapsed: ["group:forms"], lineOn: "group:web") }
        }
        HStack(alignment: .top, spacing: 28) {
            SidebarColumn(title: "A sub-team's header menu") {
                GalleryMenu(items: [("Priority ▸", true), ("Rename Project Team…", false), ("New Sub-team…", false), ("Move to Top Level", false),
                                    ("Move Under ▸", false), ("Delete Project Team", false), ("—", false), ("New Project Team…", false)],
                            submenu: layout.priorityOptions(of: "group:web").map { ($0.isCurrent ? "✓ " : "    ") + $0.title },
                            submenuTop: 0)
                    .fixedSize()
            }
        }
    }
}
