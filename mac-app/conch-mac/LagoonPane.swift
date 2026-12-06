import AppKit
import ConchDesign
import OSLog
import SwiftUI
import WebKit

// The lagoon as a page in the window (the brand repo's experiments/bridge/MAC-APP-SPEC.md): conch's sessions as hermit
// crabs on a three.js beach, in place of the conversation, in the same panel. Phase A (2026-10-04): read-only, and only in
// a build that carries the page (`Contents/Resources/Lagoon`, copied in by scripts/build-app.sh from the brand repo; never
// committed here). Since 2026-10-11 the title bar's lagoon switch (ConchDesign/LagoonSwitch.swift) shows it, in place of
// the hidden Debug ▸ Show Lagoon.
//
// LagoonWeb.swift is the web view, its scheme and its script handler; this is the app around it: when it shows, what it
// is fed, what it may do.

extension Notification.Name {
    /// ⌘0, Session ▸ Lagoon, and the title bar's switch: the lagoon, or back to the conversation. Posted, like ⌘1–⌘3
    /// (`setStage`), so the shortcut works whatever holds focus and the menu and the button are one path.
    static let showLagoon = Notification.Name("com.conch.mac.show-lagoon")
    /// The lagoon's panel is on this session (its id is the object): the sidebar unfolds the folder that holds its row
    /// and brings the row into view, even when it was already the selected one (`SessionLedger`).
    static let revealSessionInSidebar = Notification.Name("com.conch.mac.reveal-session-in-sidebar")
}

enum LagoonFeature {
    /// The app's copy of the page, when this build carries one. Read once: a bundle's resources don't change under it.
    static let bundleRoot: URL? = Bundle.main.url(forResource: Lagoon.bundleName, withExtension: nil)

    /// Whether the lagoon can be shown at all: this build carries it. A build without it never shows the switch or ⌘0.
    static var available: Bool { bundleRoot != nil }

    /// The page the window shows: the lagoon only while it is available, whatever was remembered.
    static func page(_ stored: Lagoon.Page) -> Lagoon.Page {
        available ? stored : .sessions
    }

    /// Every message the page sends, and what came of it: `log stream --predicate 'category == "lagoon"'`.
    static let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "ai.blueprintstudio.conch", category: Lagoon.logCategory)

    static func name(_ liveness: DaemonLiveness) -> String {
        switch liveness {
        case .checking: "checking"
        case .alive: "alive"
        case .dead: "dead"
        case .stalled: "stalled"
        }
    }
}

/// Session ▸ Lagoon, ⌘0: only there while the lagoon is.
struct LagoonMenuItem: View {
    var body: some View {
        if LagoonFeature.available {
            Button("Lagoon") { NotificationCenter.default.post(name: .showLagoon, object: nil) }
                .keyboardShortcut("0", modifiers: .command)
        }
    }
}

/// The window's lagoon, for as long as the window lives: going to the conversation and back finds it where it was. Its web
/// view goes after ten minutes unseen (`LagoonWebHost`), and comes back the next time it is shown.
@MainActor
final class LagoonModel: ObservableObject {
    /// Bumped when the web view is let go, so a lagoon on screen puts the new one in its place.
    @Published private(set) var webGeneration = 0
    private(set) var host: LagoonWebHost?
    private let actions = LagoonStoreActions()
    /// What conch's record store holds of the sessions the daemon published no conversation for (`LagoonRecords`), and
    /// the one read of it in flight.
    private var records = LagoonRecords()
    private var recordRead: Task<Void, Never>?
    private let recordClient = ConchSocketClient()

    /// The host, made the first time the lagoon is shown (making it makes no web view yet).
    func host(store: StateStore, workspace: WorkspaceModel) -> LagoonWebHost? {
        actions.store = store
        actions.workspace = workspace
        if let host { return host }
        guard let root = LagoonFeature.bundleRoot else { return nil }
        let made = LagoonWebHost(bundleRoot: root, environment: .init(
            source: { [weak self, weak store] in store?.state.flatMap { self?.source($0) } },
            resolveLink: { LinkTarget.url(for: $0, cwd: $1) },
            flags: { LagoonActionFlags(defaultsValue: UserDefaults.standard.object(forKey: Lagoon.actionsKey)) },
            home: NSHomeDirectory(),
            report: { [weak self] in self?.log($0) }
        ))
        made.sink = actions
        host = made
        return made
    }

    /// What the lagoon is sent of `state`: the store's state, with the record's conversation for each session the daemon
    /// published none for, and the sidebar's folders in the order the user dragged them into.
    func source(_ state: PublishedState) -> LagoonSnapshot.Source {
        LagoonSnapshot.Source(
            state,
            recorded: records.conversations,
            folderOrder: SessionGrouping.storedOrder(UserDefaults.standard.string(forKey: SessionGrouping.orderKey) ?? "")
        )
    }

    /// The same state, with something about it changed here (a folder dragged in the sidebar): sent again, though the
    /// store's `ts` didn't move.
    func revise(_ state: PublishedState) {
        host?.revise(source(state))
    }

    /// The store's state changed, or the lagoon was shown: hand the page the newest, and read from the record what it lacks.
    func offer(_ state: PublishedState) {
        host?.offer(source(state))
        readRecords()
    }

    /// One session at a time, the one the window views first, and only while the lagoon can be seen: its newest pages in
    /// the record, for a session the daemon published no conversation for (`LagoonRecords.wanted`). The page is handed the
    /// snapshot again when that changed what it is sent.
    private func readRecords() {
        guard recordRead == nil, let host, host.isVisible, let state = actions.store?.state else { return }
        let published = LagoonSnapshot.Source(state)
        records.forget(missing: Set(published.rows.map(\.id)))
        let now = Date()
        guard let session = records.wanted(rows: published.rows, published: published.conversations, first: actions.workspace?.viewing, now: now).first,
              let row = published.rows.first(where: { $0.id == session }) else { return }
        let mark = LagoonRecords.mark(row)
        let client = recordClient
        recordRead = Task { @MainActor [weak self] in
            let read = await Self.readRecord(session, client: client)
            guard let self, !Task.isCancelled else { return }
            self.recordRead = nil
            if let items = read {
                if self.records.store(session, mark: mark, page: items, at: Date()), let state = self.actions.store?.state {
                    self.host?.revise(self.source(state))
                }
            } else {
                self.records.failed(session, mark: mark, at: Date())
            }
            self.readRecords()
        }
    }

    /// A session's newest recorded items, oldest first, read back a page at a time until there are enough messages
    /// (`LagoonRecords.wantsOlder`); nil when the record didn't answer. A record that is off, or doesn't hold the session,
    /// answered: nothing. A page further back that fails leaves what was read.
    private static func readRecord(_ session: String, client: ConchSocketClient) async -> [HistoryItem]? {
        var items: [HistoryItem] = []
        var cursor: String?
        var pages = 0
        repeat {
            let outcome = await client.request(ConchHistoryPageRequest(session: session, before: cursor, limit: LagoonRecords.pageLimit), timeout: 5)
            var reply: ConchHistoryReply?
            if case let .reply(data) = outcome { reply = try? JSONDecoder().decode(ConchHistoryReply.self, from: data) }
            guard let page = reply?.page else {
                if pages > 0 || reply?.kind == "history-off" || ["session-not-found", "ambiguous-session"].contains(reply?.code) { return items }
                return nil
            }
            items = page.items + items
            cursor = page.previousCursor
            pages += 1
        } while cursor != nil && !Task.isCancelled && LagoonRecords.wantsOlder(items, pagesRead: pages)
        return items
    }

    /// The lagoon was let go or switched off: no reads for a page nobody sees.
    private func stopReadingRecords() {
        recordRead?.cancel()
        recordRead = nil
    }

    /// The sidebar picked a session that was already picked: the camera glides to its crab (it may have wandered off).
    func focus(_ sessionId: String) {
        host?.focus(sessionId)
    }

    /// The window's selection changed. On the lagoon the camera glides to that crab, unless the page picked it itself
    /// (`focusSession`), when it is already there (`LagoonFocus`). Told whatever page shows, so a pick the page made and
    /// the window then left is forgotten either way.
    func selectionChanged(to sessionId: String?, onLagoon: Bool) {
        guard actions.focus.selectionChanged(to: sessionId), onLagoon, let sessionId else { return }
        host?.focus(sessionId)
    }

    private func log(_ report: LagoonWebHost.Report) {
        let log = LagoonFeature.log
        switch report {
        case let .refused(reason, body):
            log.notice("refused (\(reason, privacy: .public)): \(body, privacy: .private)")
        case let .routed(message, routing):
            // Ids are conch's own; what was typed is the person's, and stays out of a shared log.
            log.info("\(message.name.rawValue, privacy: .public) \(String(describing: routing), privacy: .public) session=\(message.sessionId ?? "-", privacy: .public) review=\(message.reviewId ?? "-", privacy: .public) how=\(message.how?.rawValue ?? "-", privacy: .public) readOnly=\(message.readOnly, privacy: .public) text=\(message.text ?? "", privacy: .private)")
        case let .callFailed(what):
            log.error("call into the page failed: \(what, privacy: .public)")
        case .loaded:
            log.info("page loaded")
        case .dropped:
            log.info("web view let go")
            stopReadingRecords()
            webGeneration += 1
        }
    }
}

/// The lagoon's actions, on the app's own paths (spec §5). Phase B and C's are compiled and never reached in phase A:
/// `LagoonIntentRouter` hands one here only when its name's flag is on in `conch.lagoon.actions`. Approve, its undo, a
/// reply, marking a result looked at and focusing a session act with no flag (`LagoonIntent.actsByDefault`).
@MainActor
final class LagoonStoreActions: LagoonActionSink {
    weak var store: StateStore?
    weak var workspace: WorkspaceModel?
    /// Which session the page picked, so the selection it moves isn't sent back to it (`LagoonModel.selectionChanged`).
    var focus = LagoonFocus()

    private func row(_ id: String) -> SessionRow? {
        store?.state?.rows.first { $0.id == id }
    }

    /// The review a lagoon key names (`LagoonSnapshot.reviewKey`), and the id the rest of the app knows it by.
    private func review(_ reviewId: String, in row: SessionRow) -> (info: ReviewInfo, item: String)? {
        let held = LagoonSnapshot.held(reviews: row.reviews, review: row.review)
        for (index, info) in held.enumerated() where LagoonSnapshot.reviewKey(id: info.id, artifact: info.artifact, index: index) == reviewId {
            return (info, ReviewItem(row: row, review: info).id)
        }
        return nil
    }

    /// The page's panel opened on a session or moved to another, or its crab was clicked (by default since 2026-10-13):
    /// the sidebar selects it and brings its row into view. The window stays on the lagoon, and the camera isn't sent
    /// back to the crab the page is already on (`LagoonFocus`).
    func focusSession(_ sessionId: String) {
        guard let workspace, row(sessionId) != nil else { return }
        if focus.pageFocused(sessionId, viewing: workspace.viewing) { workspace.viewing = sessionId }
        NotificationCenter.default.post(name: .revealSessionInSidebar, object: sessionId)
    }

    /// B: the lagoon showed the work on its glass.
    func markReviewViewed(sessionId: String, reviewId: String) {
        guard let row = row(sessionId), let found = review(reviewId, in: row), found.info.viewedAt == nil else { return }
        store?.markReviewViewed(sessionId: sessionId, review: found.item)
    }

    /// B: Open ↗. A link outside the app opens where it lives; anything else is staged as the session's deliverable, and the
    /// window leaves the lagoon for it.
    func openReview(sessionId: String, reviewId: String) {
        guard let store, let workspace, let row = row(sessionId), let found = review(reviewId, in: row) else { return }
        if let link = found.info.link {
            let url = LinkTarget.url(for: link, cwd: row.cwd)
            if !url.isFileURL, !LagoonSnapshot.isWebLink(link) {
                store.openLink(link, cwd: row.cwd, rowId: row.id) { failure in
                    LagoonFeature.log.error("open from the lagoon failed: \(failure, privacy: .public)")
                }
                return
            }
        }
        workspace.viewing = sessionId
        workspace.show(work: .deliverable, for: sessionId)
        workspace.select(deliverable: found.item, for: sessionId)
        workspace.show(stage: .deliverable, for: sessionId)
        UserDefaults.standard.set(Lagoon.Page.sessions.rawValue, forKey: Lagoon.pageKey)
    }

    /// What you typed to it on the glass, without its @name: live with no flag since 2026-10-05 (the user's go, replies
    /// only), read-only page or not. Exactly the composer's send (`SessionComposer`'s `onSend`): the same store action,
    /// so the same delivery path; the gate has checked the session is in the state and the text is at most 4,000
    /// characters.
    func reply(sessionId: String, text: String) {
        guard let row = row(sessionId), row.parentSessionId == nil else { return }
        store?.send(.inject(sessionId: row.id, label: row.label, text: text))
    }

    /// C: exactly `DashboardView`'s `onApprove`, for the prompt the row shows now.
    func answer(sessionId: String, allow: Bool, approvalId: String) {
        guard let row = row(sessionId), let approval = row.approval, approval.id == approvalId, approval.answerable != false else { return }
        store?.send(.inject(
            sessionId: row.id,
            label: row.label,
            text: "\(allow ? "Allow" : "Deny") \(approval.name)",
            approve: ConchApproval(kind: allow ? "once" : "deny", id: approval.id)
        ))
    }

    /// C: conch's Quiet for that session, as `toggleQuiet` does for one that isn't quiet; one that is stays as it is.
    func pause(sessionId: String) {
        guard let store, let row = row(sessionId),
              row.voice(everythingQuiet: store.state?.mode.paused ?? false).togglesToQuiet else { return }
        store.send(.scoped(.pause, sessionId: row.id, label: row.label))
    }

    /// Approve, from the lagoon's glass, with no flag (`LagoonIntent.byDefault`, 2026-10-05, the user's decision): the
    /// same store action as the review pane's ✓ Approve. The daemon makes a second approval of one result change
    /// nothing.
    func approveReview(sessionId: String, reviewId: String) {
        guard let store, let row = row(sessionId), let found = review(reviewId, in: row) else { return }
        Task { await store.approveReview(sessionId: row.id, review: found.item) }
    }

    /// The lagoon's Undo, within 10 s: the daemon refuses it after that, and its words go on the row.
    func unapproveReview(sessionId: String, reviewId: String) {
        guard let store, let row = row(sessionId), let found = review(reviewId, in: row) else { return }
        Task { await store.unapproveReview(sessionId: row.id, review: found.item) }
    }
}

/// The lagoon, in the stage's panel. It draws only while it can be seen: the page in front, its window visible
/// (`conchHidden`), and conch not hidden.
struct LagoonPane: View {
    @EnvironmentObject private var store: StateStore
    @EnvironmentObject private var workspace: WorkspaceModel
    @EnvironmentObject private var lagoon: LagoonModel
    @Environment(\.conchHidden) private var windowHidden
    @State private var appHidden = NSApp.isHidden
    @State private var shown = false
    /// The sidebar's folder order (`SessionGrouping.orderKey`): a drag there reorders the lagoon's `folders` too.
    @AppStorage(SessionGrouping.orderKey) private var folderOrder = ""

    /// The sand the page paints, behind it until its first frame.
    private static let sand = Color(red: 0.914, green: 0.812, blue: 0.690)

    var body: some View {
        let host = lagoon.host(store: store, workspace: workspace)
        ZStack {
            Self.sand
            if let host {
                LagoonWebContainer(host: host, generation: lagoon.webGeneration, visible: shown && !windowHidden && !appHidden)
            }
        }
        .onAppear {
            shown = true
            report(host, shown: true)
            if let state = store.state { lagoon.offer(state) }
            host?.setLiveness(LagoonFeature.name(store.liveness))
        }
        .onDisappear {
            shown = false
            report(host, shown: false)
        }
        .onChange(of: windowHidden) { _, hidden in report(host, windowHidden: hidden) }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didHideNotification)) { _ in
            appHidden = true
            report(host, appHidden: true)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
            appHidden = false
            report(host, appHidden: false)
        }
        // The store publishes `state` only when what it shows changed (`hasSamePresentation`); the pacer takes it only
        // when its `ts` moved on, at most four a second.
        .onReceive(store.$state) { state in
            guard let state else { return }
            lagoon.offer(state)
        }
        .onReceive(store.$liveness) { host?.setLiveness(LagoonFeature.name($0)) }
        .onChange(of: folderOrder) { _, _ in
            guard let state = store.state else { return }
            lagoon.revise(state)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The lagoon: your sessions as hermit crabs")
    }

    /// Whether it can be seen, with the value that just changed passed in (a `@State` written in the same closure isn't
    /// promised to read back new).
    private func report(_ host: LagoonWebHost?, shown: Bool? = nil, windowHidden: Bool? = nil, appHidden: Bool? = nil) {
        host?.setVisibility(LagoonVisibility(
            pageCurrent: shown ?? self.shown,
            windowVisible: !(windowHidden ?? self.windowHidden),
            appHidden: appHidden ?? self.appHidden
        ))
    }
}

/// The host's web view, in a plain view of its own: the web view outlives this (the window's `LagoonModel` holds it), so
/// it is put in on show, taken out on hide, and replaced when a new one was made. A web view is only ever MADE while the
/// lagoon can be seen: one let go after ten minutes behind a minimised window stays gone until the window is back.
struct LagoonWebContainer: NSViewRepresentable {
    let host: LagoonWebHost
    /// `LagoonModel.webGeneration`: a change means the web view this holds was let go.
    let generation: Int
    let visible: Bool

    func makeNSView(context: Context) -> LagoonContainerView {
        let view = LagoonContainerView()
        updateNSView(view, context: context)
        return view
    }

    func updateNSView(_ view: LagoonContainerView, context: Context) {
        if let web = visible ? host.attach() : host.webView {
            view.show(web)
        } else {
            view.subviews.forEach { $0.removeFromSuperview() }
        }
    }

    static func dismantleNSView(_ view: LagoonContainerView, coordinator: ()) {
        view.subviews.forEach { $0.removeFromSuperview() }
    }
}

final class LagoonContainerView: NSView {
    func show(_ web: WKWebView) {
        guard web.superview !== self else { return }
        subviews.forEach { $0.removeFromSuperview() }
        web.removeFromSuperview()
        web.frame = bounds
        web.autoresizingMask = [.width, .height]
        addSubview(web)
    }
}
