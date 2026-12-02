import ConchDesign
import SwiftUI

/// Invented sessions, drawn at the Mac sidebar's width with the same role and count components as the app.
func renderChiefSidebar() throws {
    let empty = ChiefJournal(sessionId: "chief")
    let routes = ChiefJournal(sessionId: "chief", pending: [
        .init(item: "i-1", to: "lead", at: 100), .init(item: "i-2", to: "lead", at: 200),
    ], held: ["i-3"])

    try render("chief-sidebar-idle", width: 400) {
        Heading(title: "Chief at the top", note: "No routes waiting")
        SidebarColumn(title: "The chief sits above every section") {
            VStack(spacing: 2) {
                SidebarSessionRow(mark: .idle, label: "Chief of staff", isChief: true, chiefJournal: empty)
                GalleryFolderHeader(name: "Harbor", count: 1, isGroup: true)
                SidebarSessionRow(mark: .working, label: "Planning")
            }.frame(width: 264)
        }
    }

    try render("chief-sidebar-routes", width: 400) {
        Heading(title: "Routes in progress", note: "Counts only; no inbox words")
        SidebarColumn(title: "Pending and held routes") {
            VStack(spacing: 2) {
                SidebarSessionRow(mark: .working, label: "Chief of staff", isChief: true, chiefJournal: routes)
                GalleryFolderHeader(name: "Harbor", count: 1, isGroup: true)
                SidebarSessionRow(mark: .waiting, label: "Planning")
            }.frame(width: 264)
        }
    }

    let sessions = [
        SessionGrouping.Session(id: "builder", cwd: "/projects/harbor", workDirs: nil, parentSessionId: nil, startedBySessionId: nil),
        SessionGrouping.Session(id: "lead", cwd: "/projects/harbor", workDirs: nil, parentSessionId: nil, startedBySessionId: nil),
    ]
    let layout = SidebarLayout(groups: [.init(id: "group:harbor", name: "Harbor", priority: .top, lead: "lead")],
                               placements: ["builder": "group:harbor"], rows: ["group:harbor": ["builder", "lead"]])
    let arranged = ChiefSidebar.arrange(sessions, home: "/home", order: [], layout: layout)
    try render("chief-sidebar-lead", width: 400) {
        Heading(title: "A project team lead", note: "The lead comes first")
        SidebarColumn(title: "The group's other rows keep their order") {
            VStack(spacing: 2) {
                ForEach(arranged.sections) { section in
                    GalleryFolderHeader(name: section.name, count: section.sessionIDs.count, isGroup: section.isGroup,
                                        priority: layout.priority(of: section.id))
                    ForEach(section.sessionIDs, id: \.self) { id in
                        SidebarSessionRow(mark: id == "lead" ? .waiting : .working,
                                          label: id == "lead" ? "Project lead" : "Build screens",
                                          isLead: arranged.leads[section.id] == id)
                    }
                }
            }.frame(width: 264)
        }
    }

    try render("chief-sidebar-items", width: 400) {
        Heading(title: "Open inbox items", note: "A count beside the session that has them")
        SidebarColumn(title: "Two items are with this session") {
            VStack(spacing: 2) {
                GalleryFolderHeader(name: "Harbor", count: 2, isGroup: true)
                SidebarSessionRow(mark: .working, label: "Build screens", inboxCount: 2)
                SidebarSessionRow(mark: .idle, label: "Review notes")
            }.frame(width: 264)
        }
    }

    try render("chief-sidebar-stopped", width: 400) {
        Heading(title: "Chief not running", note: "The journal is kept and Start is available")
        SidebarColumn(title: "A stopped chief") {
            VStack(spacing: 2) {
                ChiefStoppedRow(ChiefJournal(sessionId: "chief", live: false, held: ["i-3"]), onStart: {})
                GalleryFolderHeader(name: "Harbor", count: 1, isGroup: true)
                SidebarSessionRow(mark: .idle, label: "Review notes")
            }.frame(width: 264)
        }
    }

    try render("chief-sidebar-none", width: 400) {
        Heading(title: "No chief yet", note: "Start, while starting, and a refused start's reason")
        SidebarColumn(title: "Never started") {
            ChiefStoppedRow(nil, onStart: {}).frame(width: 264)
        }
        SidebarColumn(title: "Starting") {
            ChiefStoppedRow(nil, starting: true, onStart: {}).frame(width: 264)
        }
        SidebarColumn(title: "Refused") {
            ChiefStoppedRow(nil, failure: "conch's chief of staff is already starting.", onStart: {}).frame(width: 264)
        }
    }

    try render("chief-sidebar-family", width: 400) {
        Heading(title: "The chief's family", note: "Only the chief is pinned; what it started is the list's first section")
        SidebarColumn(title: "The chief and its started session") {
            VStack(spacing: 2) {
                SidebarSessionRow(mark: .working, label: "Chief of staff", isChief: true, chiefJournal: empty)
                SidebarSessionRow(mark: .working, label: "Research session").padding(.leading, 30)
                GalleryFolderHeader(name: "Harbor", count: 1, isGroup: true)
                SidebarSessionRow(mark: .idle, label: "Review notes")
            }.frame(width: 264)
        }
    }

    // The list scrolled down: the chief stays at the top, and its started sessions go by under it with everything else.
    let started = ["Research session", "Draft brief", "Check sources", "Compare vendors", "Summarise notes"]
    try render("chief-sidebar-family-scrolled", width: 400) {
        Heading(title: "A large family scrolls", note: "The chief stays put; its sessions scroll with the rest")
        SidebarColumn(title: "Five started sessions, the list scrolled down") {
            VStack(spacing: 2) {
                SidebarSessionRow(mark: .working, label: "Chief of staff", isChief: true, chiefJournal: empty)
                VStack(spacing: 2) {
                    ForEach(started, id: \.self) { label in
                        SidebarSessionRow(mark: label == "Draft brief" ? .waiting : .working, label: label).padding(.leading, 30)
                    }
                    GalleryFolderHeader(name: "Harbor", count: 2, isGroup: true)
                    SidebarSessionRow(mark: .idle, label: "Review notes")
                    SidebarSessionRow(mark: .working, label: "Planning")
                }
                .offset(y: -84)
                .frame(height: 150, alignment: .top)
                .clipped()
            }.frame(width: 264)
        }
    }

    try render("chief-sidebar-folded", width: 400) {
        Heading(title: "A folded project team", note: "Its open items remain visible")
        SidebarColumn(title: "Two open items across three sessions") {
            VStack(spacing: 2) {
                GalleryFolderHeader(name: "Harbor", count: 3, isGroup: true, isCollapsed: true, openItems: 2)
                SidebarSessionRow(mark: .idle, label: "Other work")
            }.frame(width: 264)
        }
    }
}
