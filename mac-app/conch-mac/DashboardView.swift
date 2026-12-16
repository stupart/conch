import AppKit
import ConchDesign
import SwiftUI
import UniformTypeIdentifiers

extension Notification.Name {
    /// ⌘B, from the menu — posted like the palette's, so the shortcut works whatever has focus.
    static let toggleSidebar = Notification.Name("com.conch.mac.toggle-sidebar")

    /// ⌘1 ⌘2 ⌘3 (§3), carrying the StageMode as its object. Posted from the menu for the
    /// same reason ⌘B is: the shortcut has to work whatever holds focus.
    static let setStage = Notification.Name("com.conch.mac.set-stage")

    /// ⌘3 — the deliverable, opened where it actually LIVES rather than filling more of
    /// conch. Posted from the menu for the same reason the others are.
    static let openDeliverableInPlace = Notification.Name("com.conch.mac.open-deliverable-in-place")
}

struct DashboardActions {
    let onStartSession: () -> Void
    let onSelectSession: (SessionRow) -> Void
    /// A row's double-click: Rename, or on the lagoon the session's conversation (ContentView `doubleClickSession`).
    let onDoubleClickSession: (SessionRow) -> Void
    let onBeginRename: (SessionRow) -> Void
    let onCommitRename: (SessionRow) -> Void
    let onCancelRename: () -> Void
    let onDismiss: (SessionRow) -> Void
    /// The same conversation again beside it, with its deliverables (StateStore `forkSession`).
    var onFork: (SessionRow) -> Void = { _ in }
    let onRestore: (DismissedSessionRow) -> Void
    let onUndoDismiss: () -> Void
    let onDismissNewerDaemonWarning: () -> Void
    let onToggleLogs: () -> Void
    /// The gear: Settings, a page of this window, where it was left (`SettingsRouter`).
    let onOpenSettings: () -> Void
    let onShowKeyboardShortcuts: () -> Void
    /// ⌘K (B4): the command palette for the selected session.
    let onShowCommandPalette: () -> Void
    let onTalkOrStop: () -> Void
    let onPauseOrResume: () -> Void
    /// A row's quiet mark, or its context menu: quiet that one session, or let it speak.
    let onToggleQuiet: (SessionRow) -> Void
    let onRecite: () -> Void
    let onMoveUp: () -> Void
    let onMoveDown: () -> Void
    let onReleaseSelection: () -> Void
    /// Open the conversation even when the lagoon is the current page.
    var onOpenConversation: (SessionRow) -> Void = { _ in }
}

struct DashboardView: View {
    let onSelectRemote: (RemoteSessionID) -> Void
    /// The conversation, or the lagoon in its place (LagoonPane.swift).
    let page: Lagoon.Page
    /// This build carries the lagoon: the title bar's lagoon switch is there.
    let lagoonAvailable: Bool
    /// Put away and brought back with ⌘B, and remembered: a window that reopens with the
    /// sidebar back after you deliberately closed it is a window arguing with you.
    @AppStorage("conch.sidebarCollapsed") private var sidebarCollapsed = false
    /// Dragged, and remembered. The user asked to collapse and reopen the left sidebar and to
    /// drag it to resize the main area, smaller when he wants. 264 was the
    /// hardcoded width; it is now only the starting one.
    @AppStorage("conch.sidebarWidth") private var storedSidebarWidth = 264.0
    /// The drag in progress, before it is banked into `storedSidebarWidth` on release.
    @State private var sidebarDrag: CGFloat = 0
    /// Opened and closed only by its own controls (the chief row's Inbox, the pane's close): never by which session
    /// is selected, so arrowing onto the chief neither opens it nor, below 860 pt, takes the sidebar's place.
    @State private var chiefInboxOpen = false
    @State private var chiefInboxLinkFailure: String?
    @EnvironmentObject private var store: StateStore
    @EnvironmentObject private var workspace: WorkspaceModel
    @EnvironmentObject private var daemon: DaemonHost
    @EnvironmentObject private var audio: AudioHolderStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let state: PublishedState?
    let selectedSessionID: SessionRow.ID?
    let renamingSessionID: SessionRow.ID?
    @Binding var renameDraft: String
    let actions: DashboardActions

    var body: some View {
        GeometryReader { proxy in
            VStack(spacing: 0) {
                DashboardHeader(
                    state: state,
                    selectedSessionID: selectedSessionID,
                    page: page,
                    lagoonAvailable: lagoonAvailable,
                    titleBarInset: proxy.safeAreaInsets.top,
                    isLogDrawerOpen: store.isLogDrawerOpen,
                    daemonMessage: store.daemonMessage,
                    newerDaemonWarningVisible: store.newerDaemonWarningVisible,
                    onDismissNewerDaemonWarning: actions.onDismissNewerDaemonWarning,
                    actions: actions
                )

                Rectangle()
                    .fill(ConchPalette.divider)
                    .frame(height: 1)

                // The app and the plugin are two halves and neither installs the
                // other, so someone who only ran the brew install never learns the
                // other half exists. Said once, dismissible, never nagged again.
                // A newer conch is on disk and this process is still the old
                // one. Nothing else on screen can tell you that, and everything
                // you see may be behaviour that has already been fixed.
                WorkspaceNotices()

                HStack(spacing: 0) {
                    // At narrow window sizes the inbox takes the sidebar's place, leaving the conversation usable.
                    if !sidebarCollapsed && !(chiefInboxOpen && state?.chiefInbox != nil && proxy.size.width < 860) {
                    // Drawn again only when something it reads changed (`SessionLedger ==`): the rows, and of the rest
                    // only what the list draws from (`PublishedState.forSidebar`).
                    SessionLedger(
                        onSelectRemote: onSelectRemote,
                        state: state?.forSidebar(),
                        selectedSessionID: selectedSessionID,
                        renamingSessionID: renamingSessionID,
                        renameDraft: $renameDraft,
                        rowMessages: store.rowMessages,
                        undoDismissal: store.undoDismissal,
                        actions: actions,
                        chiefInboxOpen: state?.chiefInbox == nil ? nil : chiefInboxOpen,
                        onToggleChiefInbox: { chiefInboxOpen.toggle() },
                        onRouteAction: { await store.userRouteAction($0, item: $1, to: $2) },
                        onSaveLayout: { await store.saveSidebarGroups($0) },
                        onTeamPause: { action, group, whenIdle, name, worktrees, host in
                            await store.changeTeamPause(action, group: group, whenIdle: whenIdle, name: name, newWorktrees: worktrees, host: host)
                        },
                        onTeamPausePlan: { await store.teamPausePlan(group: $0) },
                        onTeamStartCount: { await store.teamStartCount($0, group: $1, name: $2) },
                        onElsewhere: { await store.actOnElsewhere($0, action: $1, host: $2) },
                        startingChief: store.startingChief,
                        chiefStartFailure: store.chiefStartFailure,
                        onStartChief: { Task { await store.startChief() } }
                    )
                    .equatable()
                    .frame(width: sidebarWidth)
                    .opacity(store.isLedgerFrozen ? 0.82 : 1)
                    .grayscale(store.isLedgerFrozen ? 1 : 0)
                    .animation(
                        reduceMotion ? nil : .easeOut(duration: 0.18),
                        value: store.isLedgerFrozen
                    )

                    sidebarResizer
                    }

                    if chiefInboxOpen, let state, let inbox = state.chiefInbox {
                        let countingDown = inbox.items.contains { $0.pending?.dueAt != nil }
                        PeriodicClock(every: countingDown ? 1 : 10) { now in
                            ChiefInboxPane(inbox: inbox,
                                           labels: Dictionary(state.rows.map { ($0.id, $0.label) }, uniquingKeysWith: { first, _ in first }),
                                           now: now, onConversation: selectChiefConversation,
                                           linkTarget: chiefInboxLinkTarget(in: state),
                                           onLink: openChiefInboxLink, onClose: { chiefInboxOpen = false },
                                           onRouteAction: state.features?.chiefRouteCancel == 1 ? { await store.userRouteAction($0, item: $1, to: $2) } : nil,
                                           onApprove: state.features?.chiefItemApprove == 1 ? { await store.approveChiefItem($0, review: $1) } : nil)
                        }
                        .id(countingDown)
                        .frame(width: min(340, max(240, proxy.size.width * 0.32)))
                        .overlay(alignment: .bottom) { LinkFailureLine(message: $chiefInboxLinkFailure) }
                        Rectangle().fill(ConchPalette.divider).frame(width: 1)
                    }

                    // §3: the stage is a `surface` panel inset 8 from the window, radius 12,
                    // with a 0.5 pt hairline shadow — "No other cards." The lab's `#stage`
                    // gives the exact values: inset 8 on all four sides, `--surface`, radius
                    // 12, and `--shPanel` (a 0.5 ring at 8% plus a 1 px drop at 4%).
                    //
                    // The window ground shows through that inset, which is what makes this
                    // read as a panel ON a ground rather than one flat surface. The sidebar's
                    // 1 pt rule is gone with it: the panel's own edge is the separation, and
                    // `#stage` has no left border.
                    //
                    // `--shPanel` has its own level now: radius 1.5 / y 1 at 4% in light, and
                    // on dark the ring ALONE — the lab drops the panel's shadow there, which
                    // `.raised` (a selected segment's shadow) never could express. No
                    // ConchElevation case carries a ring, so it is drawn explicitly, the same
                    // way the composer does it.
                    //
                    // The lagoon (2026-10-04) takes the conversation's place in the same panel, and the sidebar stays
                    // (the brand repo's MAC-APP-SPEC.md §1).
                    Group {
                        if page == .lagoon {
                            LagoonPane()
                        } else {
                            // Drawn again only when something it reads changed (`ConversationPane ==`): the session
                            // it shows, and of every other only what picks that session (`PublishedState.forPane`).
                            ConversationPane(
                                state: state?.forPane(pinned: selectedSessionID),
                                store: store,
                                rowMessages: store.rowMessages,
                                outbox: store.outbox,
                                debugInspectRequest: store.debugInspectRequest,
                                onSelectSession: actions.onSelectSession
                            )
                            .equatable()
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(ConchPalette.surface)
                    .clipShape(RoundedRectangle(cornerRadius: ConchRadius.medium, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: ConchRadius.medium, style: .continuous)
                            .strokeBorder(ConchPalette.divider, lineWidth: 0.5)
                    )
                    .conchElevation(.panel)
                    .padding(8)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                if store.isLogDrawerOpen {
                    Rectangle()
                        .fill(ConchPalette.divider)
                        .frame(height: 1)

                    DaemonLogDrawer(lines: store.logLines)
                        .frame(height: min(220, max(132, proxy.size.height * 0.27)))
                }

            }
            // E1. The window hides its title bar but SwiftUI still insets
            // content below the strip the traffic lights sit in (32pt on
            // macOS 26), so the 38pt header stacked under 32pt of nothing.
            // The stack extends under the strip and the header BECOMES it:
            // wordmark, status and app controls beside the traffic lights,
            // and the ledger starts 39pt higher. The reader outside stays
            // inset on purpose — a reader that ignores the strip reports its
            // height as 0, and the header needs the number.
            .ignoresSafeArea(.container, edges: .top)
            // The dashboard owns this state, so it takes the message itself rather than
            // threading another closure down through the window.
            .onReceive(NotificationCenter.default.publisher(for: .toggleSidebar)) { _ in
                withAnimation(ConchMotion.morph.animation(reduceMotion: reduceMotion)) {
                    sidebarCollapsed.toggle()
                }
            }
        }
        .background(ConchPalette.bg)
        // No app-wide tracking. The -0.3 that sat here tightened the window's face before SF and, inherited,
        // every piece of SF in the window too; SF sets its own tracking at each size.
        .font(ConchTypography.font(size: 12.5))
    }

    private func sessionRow(_ id: String) -> SessionRow? {
        guard let rows = state?.rows, let key = ChiefInboxPresentation.uniqueSession(id, among: rows.map(\.id)) else { return nil }
        return rows.first { $0.id == key }
    }

    private var chiefRow: SessionRow? {
        guard let chief = state?.chief, chief.live != false else { return nil }
        return sessionRow(chief.sessionId)
    }

    private func selectChiefConversation() {
        guard let row = chiefRow else {
            chiefInboxLinkFailure = "The chief's conversation isn't available while its session is not running."
            return
        }
        if workspace.presentation(for: row.id).stage == .deliverable { workspace.show(stage: .conversation, for: row.id) }
        actions.onOpenConversation(row)
    }

    /// What each inbox link opens: only what this window resolves for its kind (`ChiefInboxPresentation.linkTarget`),
    /// over the rows it shows and the deliverables they hold.
    private func chiefInboxLinkTarget(in state: PublishedState) -> (ChiefInboxItem, ChiefInboxItem.ItemLink) -> ChiefInboxLinkTarget? {
        let sessions = state.rows.map(\.id)
        let deliverables = state.rows.flatMap { row in
            row.held.map { review in
                ChiefInboxDeliverable(session: row.id, id: ReviewItem(row: row, review: review).id, artifact: review.artifact, at: review.at)
            }
        }
        return { item, link in
            ChiefInboxPresentation.linkTarget(link, owner: item.owner?.sessionId, sessions: sessions, deliverables: deliverables)
        }
    }

    /// A web page in the browser, a session by selecting it, an Atlas page and a deliverable as the app opens those.
    /// Never the link's ref as written: an agent wrote it.
    private func openChiefInboxLink(_ target: ChiefInboxLinkTarget) {
        chiefInboxLinkFailure = nil
        switch target {
        case let .browser(url):
            store.openLink(url.absoluteString, cwd: nil, rowId: nil) { chiefInboxLinkFailure = $0 }
        case let .atlas(page):
            store.openLink(page.address, cwd: nil, rowId: nil) { chiefInboxLinkFailure = $0 }
        case let .session(id):
            guard let row = state?.rows.first(where: { $0.id == id }) else {
                chiefInboxLinkFailure = "That session isn't running any more."
                return
            }
            actions.onOpenConversation(row)
        case let .deliverable(session, id):
            guard let owner = state?.rows.first(where: { $0.id == session }),
                  let review = owner.held.first(where: { ReviewItem(row: owner, review: $0).id == id }) else {
                chiefInboxLinkFailure = "That deliverable isn't held any more."
                return
            }
            let filed = ReviewItem(row: owner, review: review)
            actions.onOpenConversation(owner)
            workspace.show(stage: .sideBySide, for: owner.id)
            workspace.show(work: .deliverable, for: owner.id)
            workspace.select(deliverable: filed.id, for: owner.id)
            if filed.viewedAt == nil, state?.features?.viewedState != nil { store.markReviewViewed(sessionId: owner.id, review: filed.id) }
        }
    }

    /// Fixed, at the spec's 264 (workspace-v1 §3). It used to scale with the window —
    /// min 280, max 380, 30% — so the stage's measure moved every time the window did.
    /// Between a usable ledger and half the window: a session's name needs room, and a sidebar
    /// that can eat the stage is a sidebar that can hide the work.
    private static let sidebarBounds: ClosedRange<CGFloat> = 180...520
    private var sidebarWidth: CGFloat {
        min(max(storedSidebarWidth + sidebarDrag, Self.sidebarBounds.lowerBound), Self.sidebarBounds.upperBound)
    }

    /// A grab strip on the sidebar's edge. Two points wide to look at, wider to hit — a resize you
    /// have to aim for is one nobody finds.
    private var sidebarResizer: some View {
        Rectangle()
            .fill(Color.clear)
            // 16, not 10. The user asked for a wider area where the cursor shows it can resize
            // the panels. 10 pt is the width a mouse crosses in one flick, so the cursor
            // changed shape only if you aimed at it. Not wider than 16: session rows are
            // clickable to the sidebar's edge, and a grab area that swallows a row's right
            // side trades one miss for another.
            .frame(width: 16)
            .contentShape(Rectangle())
            .onHover { inside in
                if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
            }
            .gesture(
                DragGesture(coordinateSpace: .global)
                    .onChanged { sidebarDrag = $0.translation.width }
                    .onEnded { _ in
                        storedSidebarWidth = sidebarWidth
                        sidebarDrag = 0
                    }
            )
            .accessibilityLabel("Resize the sidebar")
    }
}

private struct DashboardHeader: View {
    let state: PublishedState?
    let selectedSessionID: SessionRow.ID?
    let page: Lagoon.Page
    let lagoonAvailable: Bool
    /// The title-bar strip this row now lives in: 32pt on macOS 26 with the
    /// window's own title bar hidden, 0 in full screen where the traffic
    /// lights are gone and the row keeps a plain 28pt of its own.
    let titleBarInset: CGFloat
    let isLogDrawerOpen: Bool
    let daemonMessage: String?
    let newerDaemonWarningVisible: Bool
    let onDismissNewerDaemonWarning: () -> Void
    let actions: DashboardActions

    /// Measured on macOS 26: the zoom button ends at x=69 and the lights sit
    /// 9pt in from the edge, so the wordmark gets the same 9pt after them.
    private static let trafficLightClearance: CGFloat = 78

    private var selectedRow: SessionRow? {
        guard let selectedSessionID else { return nil }
        return state?.rows.first { $0.id == selectedSessionID }
    }

    /// Auto or manual, for what used to be called pause.
    ///
    /// These were never two features. Auto reads finished turns aloud and opens
    /// the mic on its own; manual does neither, while everything else keeps
    /// working — you read, and press recite on what you want to hear. That is
    /// exactly what pause always did, named for what it does rather than for
    /// the button being pressed.
    ///
    /// A session inside a manual conch is manual whatever its own flag says,
    /// which is why this reads the global state as well as the row's — UNLESS
    /// it holds `pauseExempt`, the one thing that changes the answer: a scoped
    /// resume issued while the conch was globally paused, exempting just that
    /// session. That rule is `SessionVoice.isQuiet` (ConchDesign), the one the
    /// press in ContentView and the row's quiet mark read too, so the label
    /// and what a click sends cannot disagree.
    ///
    /// No selection means the scope is everything, so the row is not
    /// consulted at all — a global press must read and act on global state.
    private var isManual: Bool {
        guard let selectedRow else { return state?.mode.paused == true }
        return selectedRow.voice(everythingQuiet: state?.mode.paused == true).isQuiet
    }

    /// Which sessions a click reaches, said in the tooltip: this one, or all of them. The label
    /// alone could not say it, and a press that quieted one session read as though the whole
    /// app had paused.
    private var modeHelp: String {
        let everythingQuiet = state?.mode.paused == true
        guard let selectedRow else {
            return SessionVoice.modeHelp(everythingQuiet: everythingQuiet, on: .mac)
        }
        return selectedRow.voice(everythingQuiet: everythingQuiet).modeHelp(label: selectedRow.label)
    }

    /// What conch is DOING, which is not the same as what mode it is in.
    ///
    /// The daemon's at-rest live state can be the mode itself, so reporting it
    /// verbatim prints the mode a second time, three inches from the toggle that
    /// already says it. Only genuine activity belongs here.
    private static let activityStates: Set<String> = [
        "speaking", "listening", "recording", "transcribing",
    ]

    private var doingText: String? {
        guard let state else { return nil }
        if Self.activityStates.contains(state.live.state) {
            return state.live.label.isEmpty
                ? state.live.state
                : "\(state.live.state) ‹\(state.live.label)›"
        }
        // The MODE is the toggle's job now. What it cannot show is the
        // consequence: how much work is waiting for you.
        if state.mode.paused, state.mode.holding > 0 {
            return "holding \(state.mode.holding)"
        }
        return nil
    }

    var body: some View {
        HStack(spacing: 12) {
            HStack(spacing: 5) {
                // ⌘B put the sidebar away and a menu item said so, but nothing on
                // SCREEN did — the user found the sidebar's drag but asked how to close
                // it fully. A shortcut you have to be told about is not an
                // affordance. The glyph is, and it sits where every Mac app puts it:
                // the leading edge of the strip, just inside the traffic lights.
                //
                // It posts the same notification the menu item does rather than
                // touching the flag, so the button and ⌘B are one code path and the
                // collapse animates identically whichever you use.
                HeaderButton(
                    symbol: "sidebar.leading",
                    help: "Toggle sidebar (⌘B)",
                    action: { NotificationCenter.default.post(name: .toggleSidebar, object: nil) }
                )

                Text("conch")
                    .font(ConchTypography.font(size: 12, weight: .medium))
                    .foregroundStyle(ConchPalette.textDim)

                // The lagoon switch (2026-10-11, ConchDesign/LagoonSwitch.swift), right of the title at x = 156, where the
                // design's title-bar shot puts it: off, the sessions; on, the lagoon. It posts what ⌘0 posts, so the two
                // are one path, and it is there only in a build that carries the lagoon. It replaced Debug ▸ Show Lagoon
                // and the shell button among the controls.
                if lagoonAvailable {
                    LagoonSwitch(isOn: page == .lagoon) {
                        NotificationCenter.default.post(name: .showLagoon, object: nil)
                    }
                    .padding(.leading, 4.5)
                }
            }

            Spacer(minLength: 12)

            if let daemonMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.circle")
                        .font(.system(size: 10, weight: .medium))
                    Text(daemonMessage)
                        .font(ConchTypography.font(size: 10.5))
                }
                .foregroundStyle(ConchPalette.statusNeeds.opacity(0.86))
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(2)
                .accessibilityElement(children: .combine)
            } else if newerDaemonWarningVisible {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.down.circle")
                        .font(.system(size: 10, weight: .medium))
                    Text("app is out of date")
                        .font(ConchTypography.font(size: 10.5))

                    Button(action: onDismissNewerDaemonWarning) {
                        Image(systemName: "xmark")
                            .font(.system(size: 8.5, weight: .semibold))
                            .frame(width: 24, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss")
                    .accessibilityLabel("Dismiss app out of date notice")
                }
                .foregroundStyle(ConchPalette.statusWaiting.opacity(0.88))
                .lineLimit(1)
                .layoutPriority(2)
            } else if let doingText {
                Text(doingText)
                    .font(ConchTypography.font(size: 11.5))
                    .foregroundStyle(ConchPalette.textDim)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .contentTransition(.opacity)
            }
            // The global controls, moved up out of a bar of their own.
            //
            // The bottom strip held Talk — a duplicate of the mic now sitting in
            // the composer — plus mode, Settings, Logs and ?. The session
            // actions belong beside the session; the rest belong in the app's
            // own chrome. Deleting the strip gave the ledger and composer the
            // full height of the window; E1 then folded this row into the
            // title-bar strip, so the wordmark costs no height at all.
            HeaderControls(
                isManual: isManual,
                modeHelp: modeHelp,
                isLogDrawerOpen: isLogDrawerOpen,
                audioHeldElsewhere: state?.audioControl.isLocal == false,
                newFailures: state?.failures?.unseen ?? 0,
                actions: actions
            )
        }
        .lineLimit(1)
        .padding(.leading, titleBarInset > 0 ? Self.trafficLightClearance : 16)
        .padding(.trailing, 8)
        .frame(height: max(titleBarInset, 28))
        .background(ConchPalette.bg)
    }
}

/// Mode, settings, logs, shortcuts — the things that act on conch itself rather
/// than on one session.
private struct HeaderControls: View {
    let isManual: Bool
    let modeHelp: String
    let isLogDrawerOpen: Bool
    /// C9b Cut B: another Mac holds the audio, so auto/manual is not this window's to set.
    let audioHeldElsewhere: Bool
    /// Failure tickets nobody has looked at yet (src/failure-tickets.ts): a dot on the gear, and nothing louder. Settings ›
    /// Failures, once shown, clears it.
    let newFailures: Int
    let actions: DashboardActions

    var body: some View {
        HStack(spacing: 2) {
            // One control, two modes, and the word for the mode you are IN.
            ModeToggle(
                isManual: isManual,
                scopeHelp: modeHelp,
                isDisabled: audioHeldElsewhere,
                action: actions.onPauseOrResume
            )
            // Every skill across the accounts, the indexes' to add and try, and the benchmarks beside them: two
            // sections of Settings (SkillsLibraryView.swift), opened at Skills.
            HeaderButton(
                symbol: "sparkles",
                help: "Skills — every skill in every account, and ones to add",
                action: { SettingsRouter.shared.open(.skills) }
            )
            HeaderButton(
                symbol: "gearshape",
                help: newFailures > 0
                    ? "Settings — \(newFailures == 1 ? "a new failure" : "\(newFailures) new failures") in Failures"
                    : "Settings — connect a phone, and everything else",
                badge: newFailures > 0,
                action: actions.onOpenSettings
            )
            HeaderButton(
                symbol: "text.alignleft",
                help: isLogDrawerOpen ? "Hide logs" : "Show logs",
                isSelected: isLogDrawerOpen,
                action: actions.onToggleLogs
            )
            HeaderButton(
                symbol: "command",
                help: "Command palette (⌘K)",
                action: actions.onShowCommandPalette
            )
            HeaderButton(
                symbol: "questionmark",
                help: "Keyboard shortcuts",
                action: actions.onShowKeyboardShortcuts
            )
        }
    }
}

private struct HeaderButton: View {
    let symbol: String
    let help: String
    var isSelected = false
    /// Something new behind it (a failure ticket, behind the gear): a 6-point dot in the attention ink at the glyph's
    /// top right, ringed in the strip's own ground so it reads apart from the glyph it sits on. No count, no motion.
    var badge = false
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            // `.ib{width:28px;height:28px;border-radius:7px;color:var(--text2)}`, with three
            // states the lab keeps apart and this button had collapsed into one:
            //
            //   `.ib:hover{background:var(--hover);color:var(--text)}`
            //   `.ib.on{background:var(--sel);color:var(--text)}`
            //
            // Hover and selected painted the SAME fill, so a pressed-on control (logs open)
            // was indistinguishable from the one the pointer happened to be over.
            //
            // The radius is a literal, not `ConchRadius.small`: that token is 6, the lab asks
            // for 7 here, and redefining a shared token to fix one button would move every
            // other surface that leans on it.
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .medium))
                .frame(width: 28, height: 28)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(isSelected ? ConchPalette.selection : (isHovered ? ConchPalette.hover : .clear))
                )
                .foregroundStyle(isSelected || isHovered ? ConchPalette.textPrimary : ConchPalette.textDim)
                .overlay(alignment: .topTrailing) {
                    if badge {
                        Circle()
                            .fill(ConchPalette.statusNeeds)
                            .frame(width: 6, height: 6)
                            .padding(1.5)
                            // The ring is the button's own ground: the strip's, under its hover or selected fill when it has one.
                            .background {
                                ZStack {
                                    Circle().fill(ConchPalette.bg)
                                    Circle().fill(isSelected ? ConchPalette.selection : (isHovered ? ConchPalette.hover : .clear))
                                }
                            }
                            // The 11-point glyph spans 8.5 to 19.5 of the 28: the dot's centre sits on its corner.
                            .offset(x: -4, y: 4)
                            .allowsHitTesting(false)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(help)
        .accessibilityLabel(help)
    }
}


/// The user's word on what sessions use and left running, over the socket (src/resource-ledger.ts): the sidebar's Still
/// running and Settings › Resources send the same. The app sends no pid, which is how the daemon knows the word is
/// the user's. A stop, a hold or a priority change waits for it (`colima stop` can take minutes).
enum ResourceRequests {
    static let decide: @Sendable (String, ResourceAction) async -> String? = { id, action in
        let quick = action == .keep || action == .later
        switch await ConchSocketClient().request(ResourceDecideRequest(id: id, action: action), timeout: quick ? 5 : 200) {
        case .reply(let data): return StillRunning.replyError(data)
        case .connectFailed, .timeout: return StillRunning.replyError(nil)
        }
    }

    /// A whole session to the background band, or back.
    static let lowerSession: @Sendable (String, Bool) async -> String? = { sessionId, lower in
        switch await ConchSocketClient().request(ResourceSessionRequest(sessionId: sessionId, lower: lower), timeout: 60) {
        case .reply(let data): return StillRunning.replyError(data)
        case .connectFailed, .timeout: return StillRunning.replyError(nil)
        }
    }

    /// The budget's settings, through the daemon's own (`set-config`), as any setting is changed.
    static let setBudget: @Sendable (ResourceBudgetRequest) async -> String? = { request in
        switch await ConchSocketClient().request(request, timeout: 5) {
        case .reply(let data):
            let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            return reply?["kind"] as? String == "config-error" ? (reply?["error"] as? String ?? "The daemon didn't take it.") : nil
        case .connectFailed, .timeout: return "Could not reach the conch daemon."
        }
    }
}

private struct SessionLedger: View {
    let onSelectRemote: (RemoteSessionID) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let state: PublishedState?
    let selectedSessionID: SessionRow.ID?
    let renamingSessionID: SessionRow.ID?
    @Binding var renameDraft: String
    let rowMessages: [SessionRow.ID: String]
    let undoDismissal: SessionDismissUndo?
    let actions: DashboardActions
    /// Whether the chief's inbox is open, nil when this daemon publishes none; its control is on the chief's row.
    var chiefInboxOpen: Bool? = nil
    var onToggleChiefInbox: () -> Void = {}
    var onRouteAction: (String, String, String) async -> ChiefRouteActionResult = { _, _, _ in .init(message: "Not connected to conch.") }
    /// Saves the sidebar's layout (StateStore `saveSidebarGroups`): saved, with the layout as the daemon merged it, or why not.
    var onSaveLayout: (SidebarLayout) async -> StateStore.SidebarSaveOutcome = { _ in .refused("Not connected to conch", nil) }
    var onTeamPause: (String, String, Bool, String?, Bool, String?) async -> String = { _, _, _, _, _, _ in "Not connected to conch" }
    /// What pausing a team would close and leave open now (StateStore `teamPausePlan`), for the Pause dialog to say.
    var onTeamPausePlan: (String) async -> StateStore.TeamPausePlan = { _ in StateStore.TeamPausePlan(message: "Not connected to conch", ok: false) }
    /// How many sessions a team's resume or fork would start now (StateStore `teamStartCount`): above a few, he confirms.
    var onTeamStartCount: (TeamBurst.Action, String, String?) async -> Result<Int, StateStore.TeamStartRefusal> = { _, _, _ in .failure(.init(message: "Not connected to conch")) }
    /// Not in conch's action on an agent, once asked (StateStore `actOnElsewhere`): nil when done, else why not.
    var onElsewhere: (ElsewhereAgent, ElsewhereAgent.Action, String) async -> String? = { _, _, _ in "Not connected to conch" }
    var startingChief = false
    var chiefStartFailure: String?
    var onStartChief: () -> Void = {}

    /// The session the window shows: the pick, else the work, which the list marks and scrolls to when it appears. The
    /// same question the pane answers, so it asks the same rule (ConchDesign/Workspace.swift) rather than keeping a
    /// chain — and a label match — of its own.
    private var focusID: SessionRow.ID? {
        WorkspaceFocus.viewed(in: Workspace(state), pinned: selectedSessionID)
    }

    /// Remembered like the order above, for the same reason: a folded folder is a decision
    /// about the sidebar, and a relaunch used to unfold every one.
    @AppStorage("conch.collapsedFolders") private var storedCollapsedFolders = ""
    private var collapsedFolders: Set<String> {
        get { Set(storedCollapsedFolders.split(separator: "\n").map(String.init)) }
        nonmutating set { storedCollapsedFolders = newValue.sorted().joined(separator: "\n") }
    }
    /// The folder a header drag is currently over, for the tint that says "this slot".
    @State private var dropTargetFolderID: String?
    /// The section a dragged header goes just above (the line above its header) or just after (the line below it).
    @State private var dropBeforeFolderID: String?
    @State private var dropAfterFolderID: String?
    /// Where a dragged header rests, read at each move of the pointer (`SidebarHeaderHit`).
    @State private var headerRest = HeaderDragRest()
    /// A section header's height, as `FolderHeader` draws it: its top padding, a 12 pt line and its bottom padding.
    private static let headerHeight: CGFloat = 25
    /// The section whose header is being dragged, as `draggingSessionID` is the session's.
    @State private var draggingSectionID: String?
    /// How far a team under another is drawn in, for each team above it.
    private static let nestIndent: CGFloat = 14
    /// The order the user dragged the folders into, newline-joined like the other sidebar
    /// preferences (`conch.sidebarWidth`, `conch.sidebarCollapsed`) so it survives a relaunch;
    /// `WorkspaceModel` is in-memory and forgets everything at quit. The rule for what the
    /// order means is ConchDesign/SessionGrouping.swift. Since 2026-11-12 the daemon's layout
    /// (`layout.sections`) holds the order once anything is arranged; this stands in until then.
    @AppStorage(SessionGrouping.orderKey) private var storedFolderOrder = ""
    private var folderOrder: [String] {
        get { SessionGrouping.storedOrder(storedFolderOrder) }
        nonmutating set { storedFolderOrder = newValue.joined(separator: "\n") }
    }
    /// Dismissed sessions start folded away, as the lab starts them (`showDismissed: false`).
    @State private var showsDismissed = false
    /// The user's groups and order (2026-11-12, he asked to organise by drag and drop; ConchDesign/
    /// SidebarLayout.swift): the daemon's, as published, or this list's own changes until it publishes them back. One save
    /// is on its way at a time; changes made meanwhile are made again on its answer and sent next (2026-12-08,
    /// SidebarLayoutSave.swift `SidebarLayoutSaves`), and a refused save's reason is said under the list's top.
    @State private var saves = SidebarLayoutSaves()
    @State private var pausingTeam: SessionFolder?
    /// The pause's preview for `pausingTeam`: whom it closes, and whom it leaves open mid-turn or asking.
    @State private var pausePlan = ""
    @State private var resumingTeam: SessionFolder?
    @State private var teamPauseResult: String?
    @State private var forkingTeam: SessionFolder?
    @State private var forkTeamName = ""
    /// How many sessions the resume or fork being asked about would start (`TeamBurst`).
    @State private var resumeCount = 0
    @State private var forkCount = 0
    /// The row a dragged session is over: it lands just above it, where the drop line is drawn.
    @State private var dropTargetRowID: String?
    @State private var draggingSessionID: String?
    /// A group being named, new or renamed, and the name being typed.
    @State private var naming: GroupNaming?
    @State private var groupName = ""
    /// Not in conch (2026-11-12): folded away to begin with and remembered like a folder, as the user suggested: a new
    /// section at the bottom of the left sidebar, usually collapsed.
    @AppStorage("conch.elsewhereOpen") private var showsElsewhere = false
    /// Where a resume opens: where the New session sheet opens sessions.
    @AppStorage("conch.session.host") private var sessionHost = "terminal"
    /// The agent whose action is being asked about, and conch's word on each one acted on.
    @State private var confirmingElsewhere: ElsewhereAgent?
    @State private var elsewhereMessages: [String: String] = [:]
    @State private var scroller = LedgerScroller()
    /// A session the lagoon's panel is on, to bring into view once its folder is unfolded (`reveal`).
    @State private var revealing: LedgerReveal?

    /// …except while an Undo is being offered: that button lives ON the dismissed row, so
    /// folding the group the instant you dismiss would take the undo with it.
    private var showsDismissedRows: Bool { showsDismissed || undoDismissal != nil }

    /// The rows grouped by the folder they run in, the user's project teams and running teams on top
    /// (`SessionGrouping.sidebar`), with the chief pinned above them and each group's lead first in it
    /// (ConchDesign/ChiefSidebar.swift). The lagoon's `folders`, agreed with the brand repo as folders, stay folders:
    /// it groups by `SessionGrouping.sidebar` alone. Read once per body; event handlers may read it again.
    private var arrangement: ChiefSidebar.Arrangement {
        ChiefSidebar.arrange((state?.rows ?? []).map(\.groupedAs), home: NSHomeDirectory(), order: folderOrder,
                             layout: layout, teams: Teams.sidebarTeams(state?.teams ?? []), chief: state?.chief)
    }

    /// The team whose header asked for Pass task… (ConchDesign/TeamsViews.swift `TeamTaskSheet`).
    @State private var passingTaskTo: TeamSummary?
    /// The team whose header asked to End team, while that is confirmed.
    @State private var endingTeam: TeamSummary?

    private func team(_ id: String) -> TeamSummary? {
        state?.teams.first(where: { $0.id == id })
    }

    private var layout: SidebarLayout { saves.current(published: state?.sidebarGroups) }

    /// A dragged session, as its drag carries it. A folder's header carries its path or group id, as before.
    private static let sessionDrag = "conch-session:"

    private func draggedSession(_ items: [String], plan: ChiefSidebar.Arrangement) -> String? {
        guard let item = items.first, item.hasPrefix(Self.sessionDrag) else { return nil }
        let id = String(item.dropFirst(Self.sessionDrag.count))
        return plan.canDrag(id) ? id : nil
    }

    /// A section's header dropped on another's goes beside it, before or after it as `zone` says, in the same tree, or
    /// at the top level beside a folder's or a running team's; under a team (`into`) only after the pointer rested on
    /// its header's middle (2026-12-08: `SidebarHeaderHit`, `SidebarLayout.droppingSection`). A session dropped on a
    /// header goes to the end of that section, if it may (`SidebarLayout.accepts`). Anything else that lands here as
    /// text — a dragged selection from the transcript — is refused.
    private func dropFolder(_ items: [String], onto target: String, zone: SidebarSectionDrop = .before) -> Bool {
        let plan = arrangement
        if let session = draggedSession(items, plan: plan) { return move(session, into: target, before: nil) }
        let shown = plan.underlyingSections
        let order = folderOrder
        guard let dragged = items.first, dragged != target, plan.sections.contains(where: { $0.id == dragged }),
              layout.droppingSection(dragged, onto: target, at: zone, shown: shown, fallbackOrder: order) != nil
        else { return false }
        apply { $0.droppingSection(dragged, onto: target, at: zone, shown: shown, fallbackOrder: order) }
        return true
    }

    /// What this app is dragging now, as its drag carries it: a session's or a section's, never a drag that was cancelled
    /// and left its id behind, nor text from elsewhere.
    private var draggedNow: String? {
        let payload = NSPasteboard(name: .drag).string(forType: .string)
        if let session = draggingSessionID, payload == "\(Self.sessionDrag)\(session)" { return payload }
        if let section = draggingSectionID, payload == section { return payload }
        return nil
    }

    /// Where `dragged` (a section's id, or a session's drag) lands on `target`'s header at `y`, or nil where it can't: the
    /// same rules the drop keeps (`SidebarHeaderHit`, `SidebarLayout.droppingSection`). A session goes into the section.
    /// `drawnBelow`: rows or teams are drawn under that header. `plan` is the body's: this is asked at every move.
    private func headerZone(_ dragged: String, onto target: String, y: CGFloat, drawnBelow: Bool, plan: ChiefSidebar.Arrangement) -> SidebarSectionDrop? {
        if let session = draggedSession([dragged], plan: plan) { return plan.canMove(session, into: target, before: nil) ? .into : nil }
        guard dragged != target else { return nil }
        let resting = headerRest.target == target ? max(0, Date().timeIntervalSince(headerRest.since)) : 0
        let zone = SidebarHeaderHit.zone(y: y, height: Self.headerHeight, restingFor: resting,
                                         canNest: layout.group(target) != nil && layout.canNest(dragged, under: target), drawnBelow: drawnBelow)
        return layout.droppingSection(dragged, onto: target, at: zone, shown: plan.underlyingSections, fallbackOrder: folderOrder) == nil ? nil : zone
    }

    /// A drag moved over `target`'s header: a header's rest on its middle is timed (asked again once it is long enough,
    /// since a pointer at rest asks nothing), and the line or the ring is drawn where it would land. Whether it may land.
    private func headerDragMoved(onto target: String, y: CGFloat, drawnBelow: Bool, plan: ChiefSidebar.Arrangement) -> Bool {
        if draggingSectionID != nil, SidebarHeaderHit.inMiddle(y: y, height: Self.headerHeight) {
            if headerRest.target != target {
                headerRest.target = target
                headerRest.since = Date()
                DispatchQueue.main.asyncAfter(deadline: .now() + SidebarHeaderHit.nestDelay + 0.05) {
                    guard headerRest.target == target else { return }
                    _ = headerDragMoved(onto: target, y: headerRest.y, drawnBelow: headerRest.drawnBelow, plan: arrangement)
                }
            }
        } else if headerRest.target == target {
            headerRest.target = nil
        }
        headerRest.y = y
        headerRest.drawnBelow = drawnBelow
        let zone = draggedNow.flatMap { headerZone($0, onto: target, y: y, drawnBelow: drawnBelow, plan: plan) }
        showHeaderDrop(onto: target, zone: zone)
        return zone != nil
    }

    /// The ring round a header for what goes into it (a session, or a team after a rest on its middle), or the line
    /// above or below it for a header going beside it; none when the drag has left it.
    private func showHeaderDrop(onto target: String, zone: SidebarSectionDrop?) {
        func mark(_ shown: String?, _ here: Bool) -> String? { here ? target : (shown == target ? nil : shown) }
        let ring = mark(dropTargetFolderID, zone == .into)
        let above = mark(dropBeforeFolderID, zone == .before)
        let below = mark(dropAfterFolderID, zone == .after)
        // Asked at every move of the pointer: the list is drawn again only when what it shows changes.
        if ring != dropTargetFolderID { dropTargetFolderID = ring }
        if above != dropBeforeFolderID { dropBeforeFolderID = above }
        if below != dropAfterFolderID { dropAfterFolderID = below }
    }

    /// A session dropped on a row lands just above it, in that row's section; a header dropped on a row takes the slot
    /// of the row's section, or for a team's in a team's section goes under that team.
    private func dropOnRow(_ items: [String], row: SessionRow.ID) -> Bool {
        let plan = arrangement
        guard let section = plan.sections.first(where: { $0.sessionIDs.contains(row) }) else { return false }
        guard let session = draggedSession(items, plan: plan) else { return dropFolder(items, onto: section.id) }
        return move(session, into: section.id, before: row)
    }

    private func move(_ session: String, into section: String, before: String?) -> Bool {
        let plan = arrangement
        guard plan.moving(session, into: section, before: before) != nil else { return false }
        apply { plan.moving(session, into: section, before: before, on: $0) }
        return true
    }

    /// The row's Move to, and its VoiceOver actions of the same names.
    private func perform(_ move: SidebarMove, on session: SessionRow.ID) {
        switch move.kind {
        case let .group(id), let .folder(id):
            _ = self.move(session, into: id, before: nil)
        case .newGroup:
            groupName = ""
            naming = GroupNaming(renaming: nil, placing: session)
        case .up, .down:
            let plan = arrangement
            let offset = move.kind == .up ? -1 : 1
            if plan.nudging(session, by: offset) != nil { apply { plan.nudging(session, by: offset, on: $0) } }
        }
    }

    /// A change, as a rule for any layout: shown at once, and saved, one save on its way at a time. A change made while
    /// one is on its way is made again on the daemon's answer, the layout as it merged it, and sent with that layout's
    /// revision, so two quick changes can't both name the same base (`SidebarLayoutSaves`). A refused save is undone, and
    /// why is said where the drag was, not only in Failures.
    private func apply(_ change: @escaping SidebarLayoutSaves.Change) {
        var next: SidebarLayout?
        // §4: a list changing shape is a morph, and Reduce Motion drops the bounce rather than the move.
        withAnimation(ConchMotion.morph.animation(reduceMotion: reduceMotion)) { next = saves.change(change, published: state?.sidebarGroups) }
        if let next { send(next) }
    }

    /// One save, its answer taken in, and the next one sent when changes were made meanwhile.
    private func send(_ layout: SidebarLayout) {
        Task { @MainActor in
            let outcome = await onSaveLayout(layout)
            var next: SidebarLayout?
            var refused: String?
            withAnimation(ConchMotion.morph.animation(reduceMotion: reduceMotion)) {
                switch outcome {
                case let .saved(merged):
                    next = saves.saved(as: merged)
                case let .refused(why, standing):
                    refused = why
                    next = saves.refused(why, standing: standing)
                }
            }
            if let next { send(next) }
            guard let refused else { return }
            try? await Task.sleep(for: .seconds(8))
            saves.forget(refused)
        }
    }

    private func commitNaming() {
        guard let naming else { return }
        let name = groupName
        if layout.nameProblem(name, renaming: naming.renaming) != nil {
            // Asked again, with what was wrong, once this alert has gone.
            DispatchQueue.main.async {
                self.naming = GroupNaming(renaming: naming.renaming, placing: naming.placing, under: naming.under,
                                          problem: layout.nameProblem(name, renaming: naming.renaming))
            }
            return
        }
        if let id = naming.renaming {
            apply { $0.renamingGroup(id, to: name) }
        } else {
            let id = SidebarLayout.newGroupID()
            let shown = arrangement.underlyingSections
            let order = folderOrder
            apply { $0.creatingGroup(named: name, id: id, placing: naming.placing, under: naming.under, shown: shown, fallbackOrder: order) }
        }
        self.naming = nil
    }

    /// The naming alert's title: a new team, one under another, or a rename.
    private var namingTitle: String {
        if naming?.renaming != nil { return "Rename Project Team" }
        if let under = naming?.under { return "New Sub-team of \(layout.group(under)?.name ?? "this team")" }
        return "New Project Team"
    }

    /// Not in conch's button: Resume and Add ask first (`ElsewhereText.confirmation`); Resume… opens New session.
    private func act(on agent: ElsewhereAgent) {
        switch agent.action {
        case .startSheet: actions.onStartSession()
        case .resume, .addAccount: confirmingElsewhere = agent
        case nil: break
        }
    }

    private func confirmElsewhere(_ agent: ElsewhereAgent) {
        guard let action = agent.action else { return }
        elsewhereMessages[agent.id] = action == .resume ? "Resuming in conch…" : "Adding its profile…"
        Task { @MainActor in
            let failure = await onElsewhere(agent, action, sessionHost)
            elsewhereMessages[agent.id] = failure ?? (action == .resume ? "Opening in conch" : "Added: it becomes a row in a moment")
        }
    }

    private func rows(in folder: SessionFolder) -> [SessionRow] {
        guard let state else { return [] }
        let byID = Dictionary(state.rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return folder.sessionIDs.compactMap { byID[$0] }
    }

    private func toggleFolder(_ folderID: String) {
        if collapsedFolders.contains(folderID) {
            collapsedFolders.remove(folderID)
        } else {
            collapsedFolders.insert(folderID)
        }
    }

    private var rowOrder: [SessionRow.ID] {
        guard let state else { return [] }
        return state.rows.map(\.id) + state.dismissedRows.map { "dismissed:\($0.id)" }
    }

    /// Stop, Keep or Ask later on something a session left running (`ResourceRequests.decide`).
    static let decideResource = ResourceRequests.decide

    private func dashboardRow(_ row: SessionRow, state: PublishedState, now: Date, asks: [String: String],
                              plan: ChiefSidebar.Arrangement, isChief: Bool = false, isLead: Bool = false, projectGroup: String? = nil) -> some View {
        DashboardRow(
            row: row.needingYou(in: asks[row.id]), now: now,
            isSelected: selectedSessionID == row.id,
            isFollowing: selectedSessionID == nil && focusID == row.id,
            isRenaming: renamingSessionID == row.id, renameDraft: $renameDraft,
            rowMessage: rowMessages[row.id], everythingQuiet: state.mode.paused,
            onSelect: { actions.onSelectSession(row) }, onDoubleClick: { actions.onDoubleClickSession(row) },
            onToggleQuiet: { actions.onToggleQuiet(row) }, onBeginRename: { actions.onBeginRename(row) },
            onCommitRename: { actions.onCommitRename(row) }, onCancelRename: actions.onCancelRename,
            onDismiss: { actions.onDismiss(row) }, onFork: row.canFork ? { actions.onFork(row) } : nil,
            startedByLabel: row.startedBySessionId.flatMap { id in state.rows.first(where: { $0.id == id })?.label },
            moves: isChief ? [] : plan.moves(for: row.id), onMove: { perform($0, on: row.id) },
            isChief: isChief, isLead: isLead, role: projectGroup.flatMap { Teams.role(for: row.id, in: $0, running: state.teams) },
            chiefJournal: isChief ? state.chief : nil,
            chiefInboxOpen: isChief ? chiefInboxOpen : nil, onToggleChiefInbox: onToggleChiefInbox
        )
        .equatable()
    }

    /// The chief's own row, above the scrolling list; the sessions it started are the list's first section
    /// (`chiefFamily`). If its session has no unique row, show its journal without choosing an arbitrary window or
    /// offering an action on it.
    @ViewBuilder
    private func pinnedChief(_ state: PublishedState, now: Date, plan: ChiefSidebar.Arrangement) -> some View {
        switch ChiefSidebar.pinnedRow(chief: state.chief, rowID: plan.chiefRowID, starting: startingChief) {
            case let .start(starting):
                VStack(alignment: .leading, spacing: 0) {
                    ChiefStoppedRow(state.chief, starting: starting, failure: chiefStartFailure, onStart: onStartChief)
                    chiefRouteActions(state)
                    if let open = chiefInboxOpen {
                        ChiefInboxToggle(open: open, action: onToggleChiefInbox)
                            .padding(.horizontal, 10).padding(.bottom, 6)
                    }
                }
            case let .session(id):
                if let row = state.rows.first(where: { $0.id == id }) {
                    VStack(alignment: .leading, spacing: 3) {
                        dashboardRow(row, state: state, now: now, asks: browserAsks, plan: plan, isChief: true)
                        chiefRouteActions(state)
                        chiefFailureLine
                    }
                }
            case let .unavailable(live):
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(live == nil ? "Chief of staff · status unknown" : "Chief of staff")
                            .font(ConchTypography.font(size: 13))
                        Spacer()
                        SidebarRoleLabel("Chief")
                    }
                    if let journal = state.chief { ChiefRouteSummary(journal) }
                    chiefRouteActions(state)
                    chiefFailureLine
                    if let open = chiefInboxOpen { ChiefInboxToggle(open: open, action: onToggleChiefInbox) }
                }
                .foregroundStyle(ConchPalette.textDim)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .help(live == nil ? "Conch hasn't reported whether the chief is running." : "The chief is running, but its session is not available as a single sidebar row.")
                .accessibilityElement(children: .contain)
        }
    }

    @ViewBuilder
    private func chiefRouteActions(_ state: PublishedState) -> some View {
        if state.features?.chiefRouteCancel == 1, let inbox = state.chiefInbox {
            PeriodicClock(every: 1) { now in
                let active = inbox.items.filter { ChiefInboxPresentation.routeControl($0, now: now) != nil }
                if !active.isEmpty {
                    let rows = VStack(alignment: .leading, spacing: 4) {
                        ForEach(active) { item in
                            if let control = ChiefInboxPresentation.routeControl(item, now: now) {
                                let key = ChiefInboxPresentation.uniqueSession(control.to, among: state.rows.map(\.id))
                                let label = state.rows.first(where: { $0.id == key })?.label ?? control.to
                                ChiefRouteActionView(item: item, now: now, destination: label, action: onRouteAction)
                            }
                        }
                    }
                    if active.count > 2 { ScrollView { rows }.frame(height: 120) }
                    else { rows }
                }
            }
            .padding(.horizontal, 10)
        }
    }

    @ViewBuilder
    private var chiefFailureLine: some View {
        if let chiefStartFailure {
            Text(chiefStartFailure).font(.system(size: 11)).foregroundStyle(ConchColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 10)
        }
    }

    /// The sessions the chief started and their agents, the scrolling list's first section: directly under the pinned
    /// chief and nested under it, a family that moves only with the chief (`ChiefSidebar.canDrag`), so many of them never
    /// push the rest of the list out of the window.
    @ViewBuilder
    private func chiefFamily(_ state: PublishedState, now: Date, plan: ChiefSidebar.Arrangement, asks: [String: String]) -> some View {
        let byID = Dictionary(state.rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        ForEach(plan.chiefChildren) { child in
            if let row = byID[child.id] {
                if child.isAgent {
                    AgentGroup(agents: [row], selectedID: selectedSessionID, onSelect: { actions.onSelectSession($0) })
                        .equatable()
                        .padding(.leading, CGFloat(child.depth - 1) * 30)
                } else {
                    dashboardRow(row, state: state, now: now, asks: asks, plan: plan)
                        .padding(.leading, CGFloat(child.depth) * 30)
                        .id(row.id)
                }
            }
        }
    }

    var body: some View {
        Group {
            if let state, !state.rows.isEmpty || !state.dismissedRows.isEmpty || !(state.resources?.items.isEmpty ?? true) || (state.sidebarGroups?.groups.contains { $0.paused } ?? false) {
              let plan = arrangement
              VStack(spacing: 0) {
                PeriodicClock(every: 10) { now in pinnedChief(state, now: now, plan: plan) }
                    .padding(.horizontal, 8)
                    .padding(.top, 8)
                if let refusal = saves.refusal {
                    Text("Not saved: \(refusal)")
                        .font(.system(size: 11)).foregroundStyle(ConchPalette.textDim)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 18).padding(.top, 6)
                }
                ScrollViewReader { proxy in
                    // The rows' ages on a ten-second clock that the window's frame clock never reaches (`PeriodicClock`):
                    // under a `TimelineView` every frame of any animation in the window dirtied the whole list.
                    PeriodicClock(every: 10) { now in
                        // Once a body: read in the loop below, it mapped every browser tab again for each row.
                        let browserAsks = self.browserAsks
                        let inboxBySession = Dictionary(state.rows.map { ($0.id, $0.inboxItems) }, uniquingKeysWith: { first, _ in first })
                        // The headers, each team under its parent and none under a folded one, with their counts: once a
                        // body, never per row (ConchDesign/SidebarTree.swift).
                        let outline = plan.outline(collapsed: collapsedFolders, itemsBySession: inboxBySession)
                        ScrollView {
                            // Eager, not lazy (2026-10-05). The app froze five times, the main thread pegged
                            // in a LazyVStack that never stopped re-placing its rows (LazySubviewPlacements,
                            // measureEstimates, updateItemPhases: every frame of the loop is the lazy stack's
                            // own bookkeeping), right after a dismiss or a restore moved a row between the
                            // sessions and the Dismissed group, and once after a deliverable was filed while
                            // agents worked: any change to the rows could start it. Since the live activity lines
                            // (2026-10-03) rows change height every second, and a lazy stack estimates the
                            // rows it has not measured, so the list's height, the scroll offset and which
                            // rows are placed kept chasing one another. A few dozen rows cost nothing to lay
                            // out in full; the conversation stack dropped its lazy stack for the same reason
                            // (mac-phase1-source.test.ts). sidebar-settle.test.ts holds the list to settling.
                            VStack(spacing: 2) {
                                chiefFamily(state, now: now, plan: plan, asks: browserAsks)

                                // The way back to "everything".
                                //
                                // Escape released a selection, and Escape stops
                                // reaching the dashboard the moment a composer
                                // holds focus — which is now most of the time.
                                // With no way to deselect, manual mode stayed
                                // scoped to one session forever: the user found
                                // he could no longer pause the whole app once
                                // he had started using it. A keystroke that
                                // a text field can swallow is not an adequate
                                // home for the only exit from a mode.
                                AllSessionsRow(
                                    isSelected: selectedSessionID == nil,
                                    onSelect: actions.onReleaseSelection,
                                    onStart: actions.onStartSession
                                )

                                // Grouped by the folder each session runs in, so a dozen
                                // agents read as the two or three projects they are actually
                                // in. The rule — and the cases that make it interesting, two
                                // checkouts of one repo and a child whose folder differs from
                                // its parent's — is ConchDesign/SessionGrouping.swift; the user's
                                // own groups and order on top of it, ConchDesign/SidebarLayout.swift. A team under
                                // another is drawn under it, indented, by its own name (2026-12-08, SidebarTree.swift).
                                ForEach(outline) { entry in
                                    let folder = entry.section
                                    let indent = CGFloat(entry.depth) * Self.nestIndent
                                    // Rows, a group's "Drag a session here", or teams drawn under its header.
                                    let drawnBelow = !entry.isFolded && (folder.isGroup || !folder.sessionIDs.isEmpty || entry.hasSubTeams)
                                    if let team = folder.team {
                                        // A running team's members under its name and task, wherever each works
                                        // (2026-11-12). Dragged and dropped as a folder's header is.
                                        TeamHeader(
                                            name: team.name,
                                            task: team.task,
                                            count: folder.sessionIDs.count,
                                            isCollapsed: collapsedFolders.contains(folder.id),
                                            isDropTarget: dropTargetFolderID == folder.id,
                                            onToggle: { toggleFolder(folder.id) }
                                        )
                                        .contextMenu {
                                            Button("Pass task…") { passingTaskTo = self.team(team.id) }
                                            Button("Open Settings › Team templates") { SettingsRouter.shared.open(.teams) }
                                            Divider()
                                            Button("End the team's run…") { endingTeam = self.team(team.id) }
                                        }
                                        .onDrag {
                                            draggingSessionID = nil
                                            draggingSectionID = folder.id
                                            return NSItemProvider(object: folder.id as NSString)
                                        }
                                        .dropDestination(for: String.self) { items, _ in
                                            defer { draggingSessionID = nil; draggingSectionID = nil; dropTargetRowID = nil }
                                            return dropFolder(items, onto: folder.id)
                                        } isTargeted: { over in
                                            if over {
                                                dropTargetFolderID = folder.id
                                            } else if dropTargetFolderID == folder.id {
                                                dropTargetFolderID = nil
                                            }
                                        }
                                        .id("folder:\(folder.id)")
                                    } else if !folder.name.isEmpty {
                                        FolderHeader(
                                            name: entry.title,
                                            count: entry.count,
                                            isCollapsed: entry.isFolded,
                                            isDropTarget: dropTargetFolderID == folder.id,
                                            // A project team's Top or Shelf, quietly (2026-11-23); a folder has none, and a
                                            // sub-team that takes its parent's shows none of its own.
                                            priority: layout.ownPriority(of: folder.id),
                                            pausedSummary: layout.pausedSummary(of: folder.id),
                                            openItems: entry.openItems,
                                            subTeamOf: entry.parentTitle,
                                            dropsBefore: dropBeforeFolderID == folder.id,
                                            dropsAfter: dropAfterFolderID == folder.id,
                                            onToggle: { toggleFolder(folder.id) }
                                        )
                                        .equatable()
                                        .padding(.leading, indent)
                                        // Drag a section onto another to take its slot, and a session onto
                                        // a header to put it at the end of that section (2026-11-12): any of
                                        // the user's groups, or its own folder, never another folder, which
                                        // would contradict where it runs (`SidebarLayout.accepts`). A header
                                        // dropped at once goes beside the one it lands on; under a team, only
                                        // after a rest on its middle (2026-12-08, `SidebarHeaderHit`).
                                        // ponytail: the payload is the path as plain text;
                                        // a custom UTType if a stray text drop ever misfires.
                                        .onDrag {
                                            draggingSessionID = nil
                                            draggingSectionID = folder.id
                                            return NSItemProvider(object: folder.id as NSString)
                                        }
                                        .onDrop(of: [.text], delegate: SectionHeaderDrop(
                                            moved: { y in headerDragMoved(onto: folder.id, y: y, drawnBelow: drawnBelow, plan: plan) },
                                            left: {
                                                if headerRest.target == folder.id { headerRest.target = nil }
                                                showHeaderDrop(onto: folder.id, zone: nil)
                                            },
                                            perform: { payload, y in
                                                defer { draggingSessionID = nil; draggingSectionID = nil; dropTargetRowID = nil; headerRest.target = nil }
                                                guard let zone = headerZone(payload, onto: folder.id, y: y, drawnBelow: drawnBelow, plan: plan) else { return false }
                                                return dropFolder([payload], onto: folder.id, zone: zone)
                                            }
                                        ))
                                        .contextMenu { sectionMenu(folder, tree: plan.tree) }
                                        .accessibilityActions { sectionMenu(folder, tree: plan.tree, divided: false) }
                                        .id("folder:\(folder.id)")
                                    }

                                    if !entry.isFolded {
                                        // A session's agents fold under it as a small group
                                        // rather than rows of their own (C4).
                                        let folderRows = rows(in: folder)
                                        if folder.isGroup, folderRows.isEmpty {
                                            // A group whose sessions have all closed stays, as a place to drop into.
                                            Text("Drag a session here")
                                                .font(ConchTypography.font(size: 11))
                                                .foregroundStyle(ConchPalette.textFaint)
                                                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                                                .padding(.leading, 20 + indent)
                                        }
                                        ForEach(folderRows.filter { $0.parentSessionId == nil }, id: \.id) { row in
                                          VStack(alignment: .leading, spacing: 0) {
                                            dashboardRow(row, state: state, now: now, asks: browserAsks, plan: plan,
                                                         isLead: plan.leads[folder.id] == row.id, projectGroup: folder.isGroup ? folder.id : nil)
                                            // A started session sits under its starter (C15).
                                            .padding(.leading, row.startedBySessionId == nil || plan.leads[folder.id] == row.id ? 0 : 30)
                                            let agents = folderRows.filter { $0.parentSessionId == row.id }
                                            if !agents.isEmpty {
                                                AgentGroup(
                                                    agents: agents,
                                                    selectedID: selectedSessionID,
                                                    onSelect: { actions.onSelectSession($0) }
                                                )
                                                .equatable()
                                                .padding(.leading, row.startedBySessionId == nil ? 0 : 30)
                                            }
                                          }
                                          .padding(.leading, indent)
                                          // Drag a session to reorder it in its section, or into another group
                                          // (2026-11-12). It lands just above the row it is dropped on, where the
                                          // line is drawn; its agents and the sessions it started go with it.
                                          .overlay(alignment: .top) {
                                              if dropTargetRowID == row.id {
                                                  SidebarDropLine(color: ConchPalette.dropTarget).offset(y: -4)
                                              }
                                          }
                                          .modifier(SessionDrag(id: plan.canDrag(row.id) ? "\(Self.sessionDrag)\(row.id)" : nil,
                                                                onBegin: { draggingSessionID = row.id; draggingSectionID = nil }))
                                          .dropDestination(for: String.self) { items, _ in
                                              defer { draggingSessionID = nil; dropTargetRowID = nil }
                                              return dropOnRow(items, row: row.id)
                                          } isTargeted: { over in
                                              // Only show the line for this app's active session drag, and only where
                                              // the shared rule would accept it. A cancelled drag cannot lend its id to
                                              // unrelated text dragged later.
                                              let payload = NSPasteboard(name: .drag).string(forType: .string)
                                              if over, let dragged = draggingSessionID,
                                                 payload == "\(Self.sessionDrag)\(dragged)",
                                                 plan.canMove(dragged, into: folder.id, before: row.id) {
                                                  dropTargetRowID = row.id
                                              } else if dropTargetRowID == row.id {
                                                  dropTargetRowID = nil
                                              }
                                          }
                                          .id(row.id)
                                        }
                                    }
                                }

                                // What sessions left running, whose, and the user's word on it (src/resource-ledger.ts,
                                // ConchDesign/StillRunning.swift). 2026-11-11: the user suggested a resource ledger in
                                // conch, linking things to the sessions that made or use them, so fewer temporary things
                                // are left running as loose ends. Beside the
                                // sessions, above the dismissed ones; nothing when nothing runs. conch stops nothing itself.
                                if let resources = state.resources, !resources.items.isEmpty {
                                    StillRunningSection(resources: resources, now: now, decide: Self.decideResource)
                                        .id("still-running")
                                }

                                if !state.dismissedRows.isEmpty {
                                    // Dismissing a session is asking for it to be GONE. The app
                                    // kept every dismissed row on screen under a DISMISSED
                                    // divider, so dismissing moved a row down and greyed it
                                    // rather than removing it from the list.
                                    //
                                    // The lab folds them away and offers them back: a group
                                    // header with a reveal (line 998), `showDismissed: false` to
                                    // begin with. The same `FolderHeader` the folders use,
                                    // because this is the same gesture — a group you can fold —
                                    // and a second collapse mechanism is how two lists that
                                    // behave alike start behaving differently.
                                    FolderHeader(
                                        name: "Dismissed",
                                        count: state.dismissedRows.count,
                                        isCollapsed: !showsDismissedRows,
                                        onToggle: { showsDismissed.toggle() }
                                    )
                                    .equatable()
                                    .id("dismissed-header")

                                    if showsDismissedRows {
                                        ForEach(state.dismissedRows, id: \.id) { row in
                                            DismissedDashboardRow(
                                                row: row,
                                                rowMessage: rowMessages[row.id],
                                                showsUndo: undoDismissal?.id == row.id,
                                                onUndo: actions.onUndoDismiss,
                                                onRestore: { actions.onRestore(row) }
                                            )
                                            .id("dismissed:\(row.id)")
                                        }
                                    }
                                }
                                elsewhereSection
                                RemoteMacGroups(onSelect: onSelectRemote)
                            }
                            .padding(.horizontal, 8)
                            // Under the pinned chief the list goes on at the rows' own spacing, not a second margin.
                            .padding(.top, state.chief == nil ? 8 : 2)
                            .padding(.bottom, 8)
                        }
                        .scrollIndicators(.visible)
                        // Every scroll goes through `keepInView`: only to an id the list draws right now,
                        // once per turn, never the same target twice while one may still be moving, and
                        // animated only for a new pick while no row is changing shape. What asks for one is
                        // `SidebarScroll`'s rule: a pick, an Undo, a reveal, conch's word on a row, each once;
                        // a state the daemon publishes, which moves rows every few seconds, never does.
                        .onAppear {
                            keepInView(scroller.asks.appeared(scrollMoment) { place($0, plan: plan) }, proxy, plan: plan, animated: false)
                        }
                        .onChange(of: scrollMoment) { before, moment in
                            keepInView(scroller.asks.update(to: moment) { place($0, plan: plan) }, proxy, plan: plan,
                                       animated: moment.picked != before.picked)
                        }
                        .onChange(of: rowOrder) { _, _ in
                            scroller.rowsChanged()
                        }
                        .onChange(of: rowShape) { _, _ in
                            scroller.rowsChanged()
                        }
                        .onChange(of: undoDismissal?.id) { _, _ in
                            scroller.rowsChanged()
                        }
                        // The lagoon's panel is on a session (`focusSession`, 2026-10-13): its row unfolded and in
                        // view, though it may have been the selected one already. The user asked that looking at one
                        // session's work show him in that session on the main sidebar.
                        .onReceive(NotificationCenter.default.publisher(for: .revealSessionInSidebar)) { note in
                            guard let id = note.object as? String else { return }
                            reveal(id, plan: plan)
                        }
                        // Scrolled in the update that draws the unfolded folder, so its row is there to scroll to.
                        .onChange(of: revealing) { _, request in
                            guard let request else { return }
                            keepInView(scroller.asks.show(request.id) { place($0, plan: plan) }, proxy, plan: plan, animated: true)
                        }
                        .onChange(of: rowMessages) { previous, current in
                            // A new word on a row ("Closing cleanly…") brings that row into view, once: the
                            // next word on the same row is the same target and is not scrolled to again.
                            let changedID = current.keys.sorted().first { id in
                                current[id] != previous[id] && current[id] != nil
                            }
                            guard undoDismissal == nil, let changedID else { return }
                            keepInView(scroller.asks.show(changedID) { place($0, plan: plan) }, proxy, plan: plan, animated: false)
                        }
                    }
                }
              }
            } else {
              VStack(spacing: 0) {
                if let state {
                    let plan = arrangement
                    PeriodicClock(every: 10) { now in pinnedChief(state, now: now, plan: plan) }
                        .padding(.horizontal, 8)
                        .padding(.top, 8)
                } else if startingChief || chiefStartFailure != nil {
                    ChiefStoppedRow(nil, starting: startingChief, failure: chiefStartFailure, onStart: onStartChief)
                        .padding(.horizontal, 8)
                        .padding(.top, 8)
                }
                ScrollView {
                    VStack {
                        DashboardEmptyState(hasSnapshot: state != nil)
                        // With no session in conch is when the ones outside it matter most.
                        elsewhereSection.padding(.horizontal, 8)
                        RemoteMacGroups(onSelect: onSelectRemote)
                    }
                }
              }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ConchPalette.bg)
        .confirmationDialog(pausingTeam.map { "Pause \($0.name)?" } ?? "", isPresented: Binding(
            get: { pausingTeam != nil }, set: { if !$0 { pausingTeam = nil } }
        ), presenting: pausingTeam) { team in
            Button("Pause idle members") { Task { teamPauseResult = await onTeamPause("pause", team.id, false, nil, false, nil) } }
            Button("Pause when idle") { Task { teamPauseResult = await onTeamPause("pause", team.id, true, nil, false, nil) } }
        } message: { _ in
            Text(pausePlan)
        }
        // Asked only before a burst (`planResume`): more sessions than TeamBurst lets start without asking.
        .confirmationDialog(resumeQuestion, isPresented: Binding(
            get: { resumingTeam != nil }, set: { if !$0 { resumingTeam = nil } }
        ), presenting: resumingTeam) { team in
            Button("Resume \(resumeCount) sessions") { Task { teamPauseResult = await onTeamPause("resume", team.id, false, nil, false, sessionHost) } }
        } message: { _ in
            Text("Each is checked and started one at a time, as the agents' load budget has room.")
        }
        .alert("Team", isPresented: Binding(get: { teamPauseResult != nil }, set: { if !$0 { teamPauseResult = nil } })) {
            Button("OK") { teamPauseResult = nil }
        } message: { Text(teamPauseResult ?? "") }
        .alert(forkTitle, isPresented: Binding(get: { forkingTeam != nil }, set: { if !$0 { forkingTeam = nil } })) {
            TextField("New team name", text: $forkTeamName)
            Button("Fork") { forkTeam(newWorktrees: false) }
            Button("Fork in new worktrees") { forkTeam(newWorktrees: true) }
            Button("Cancel", role: .cancel) { forkingTeam = nil }
        } message: {
            Text("A copy of each conversation starts in a new team with no lead. New worktrees start at the original commit; uncommitted changes stay in the original.")
        }
        // A team header's Pass task…: the next task, into its lead's prompt as the user's message (src/team-desk.ts).
        .sheet(item: $passingTaskTo) { team in
            TeamTaskSheet(team: team, send: { task in
                await TeamsStore.passTask(team: team.id, task: task, transport: TeamsSocket.send)
            }, done: { passingTaskTo = nil })
        }
        // End team: the grouping ends, never the sessions, so it is confirmed but not destructive to work.
        .confirmationDialog(endingTeam.map { "End \($0.name)?" } ?? "",
                            isPresented: Binding(get: { endingTeam != nil }, set: { if !$0 { endingTeam = nil } }),
                            presenting: endingTeam) { team in
            Button("End the team's run") { Task { _ = await TeamsStore.end(team: team.id, transport: TeamsSocket.send) } }
        } message: { team in
            Text(team.group == nil ? "Its sessions keep running and return to their folders." : "Its sessions keep running. The project team and its sidebar section remain.")
        }
        // Naming a project team, new or renamed: one field, and what was wrong with the last try said under it.
        .alert(namingTitle, isPresented: Binding(
            get: { naming != nil }, set: { if !$0 { naming = nil } }
        )) {
            TextField("Name", text: $groupName)
            Button(naming?.renaming == nil ? "Create" : "Rename", action: commitNaming)
            Button("Cancel", role: .cancel) { naming = nil }
        } message: {
            Text(naming?.problem ?? (naming?.under != nil ? "A team inside this one, with a lead of its own once the chief names one. Drag sessions into it."
                : naming?.placing == nil ? "A project team in the sidebar. Drag sessions into it; they keep running where they are." : "A project team with this session in it."))
        }
        // Not in conch's Resume and Add, asked first: what happens, and that the original is never stopped.
        .alert(
            confirmingElsewhere.flatMap { ElsewhereText.confirmation($0, background: sessionHost == "background")?.title } ?? "",
            isPresented: Binding(get: { confirmingElsewhere != nil }, set: { if !$0 { confirmingElsewhere = nil } }),
            presenting: confirmingElsewhere
        ) { agent in
            Button(ElsewhereText.confirmation(agent, background: sessionHost == "background")?.confirm ?? "OK") { confirmElsewhere(agent) }
            Button("Cancel", role: .cancel) {}
        } message: { agent in
            Text(ElsewhereText.confirmation(agent, background: sessionHost == "background")?.message ?? "")
        }
        // The published layout caught up with this list's own copy, or moved on without it.
        .onChange(of: state?.sidebarGroups) { _, published in saves.published(published) }
    }

    /// A section header's menu, and its VoiceOver actions: a project team's Priority, Rename and Delete, and New Project
    /// Team on any.
    @ViewBuilder
    private func sectionMenu(_ folder: SessionFolder, tree: SidebarTree, divided: Bool = true) -> some View {
        if folder.isGroup {
            if layout.group(folder.id)?.paused == true || layout.group(folder.id)?.pausePending == true {
                Button("Resume team…") { planResume(folder) }
            }
            if layout.group(folder.id)?.paused != true {
                Button("Pause team…") { planPause(folder) }
            }
            Button("Fork team…") { planFork(folder) }
            if divided { Divider() }
            if let run = state?.teams.first(where: { $0.group == folder.id && $0.endedAt == nil }) {
                Button("Pass task…") { passingTaskTo = run }
                Button("End the team's run…") { endingTeam = run }
                if divided { Divider() }
            }
            // 2026-11-23: the user asked to go to top-priority sessions first, then working ones if all of those are
            // busy. The hand-off's order (src/event-queue.ts), never the list's: the group stays where he put it.
            if divided {
                Menu("Priority") { priorityChoices(folder) }
            } else {
                // VoiceOver's actions are flat: one each, named for what it sets.
                ForEach(priorityOptions(folder.id), id: \.title) { option in
                    if !option.isCurrent {
                        Button("Priority: \(option.title)") { apply { $0.settingPriority(option.priority, of: folder.id) } }
                    }
                }
            }
            Button("Rename Project Team…") {
                // Its own name, not the path a sub-team is shown under ("Product › Site"): a name can't hold " › ".
                groupName = layout.groups.first { $0.id == folder.id }?.name ?? folder.name
                naming = GroupNaming(renaming: folder.id, placing: nil)
            }
            // 2026-12-08: teams inside teams. Made here, under this one, as its last (never past four deep); and taken
            // back out to the top level, which dragging its header onto a folder's or a running team's does too.
            if layout.canHoldSubTeam(folder.id) {
                Button("New Sub-team…") {
                    groupName = ""
                    naming = GroupNaming(renaming: nil, placing: nil, under: folder.id)
                }
            }
            if tree.parent(of: folder.id) != nil {
                Button("Move to Top Level") {
                    let shown = arrangement.underlyingSections
                    let order = folderOrder
                    apply { $0.nesting(folder.id, under: nil, shown: shown, fallbackOrder: order) }
                }
            }
            if divided {
                // The keyboard's way to put a team under another, as dragging its header onto that team's does.
                // Built with the body, for every header: one tree for all of them (`plan.tree`), not one each.
                let targets = layout.groups.filter {
                    $0.id != tree.parent(of: folder.id) && !$0.paused && !$0.pausePending && tree.canNest(folder.id, under: $0.id)
                }
                if !targets.isEmpty {
                    Menu("Move Under") {
                        ForEach(targets) { target in
                            Button(tree.path(of: target.id) ?? target.name) {
                                let shown = arrangement.underlyingSections
                                let order = folderOrder
                                apply { $0.nesting(folder.id, under: target.id, shown: shown, fallbackOrder: order) }
                            }
                        }
                    }
                }
            }
            // Its sessions go back under their folders, and the teams under it to the top level; nothing else is lost,
            // so it isn't asked about.
            Button("Delete Project Team") { apply { $0.deletingGroup(folder.id) } }
            if divided { Divider() }
        }
        Button("New Project Team…") {
            groupName = ""
            naming = GroupNaming(renaming: nil, placing: nil)
        }
    }

    /// Ask the daemon what a pause would do before asking him: the dialog names whom it closes and whom it leaves open.
    private func planPause(_ folder: SessionFolder) {
        Task {
            let plan = await onTeamPausePlan(folder.id)
            if plan.ok { pausePlan = plan.message; pausingTeam = folder } else { teamPauseResult = plan.message }
        }
    }

    private var resumeQuestion: String {
        guard let team = resumingTeam else { return "" }
        return TeamBurst.question(.resume, count: resumeCount, team: team.name) ?? "Resume \(team.name)?"
    }

    private var forkTitle: String {
        guard let team = forkingTeam else { return "Fork team" }
        return TeamBurst.question(.fork, count: forkCount, team: team.name) ?? "Fork team"
    }

    /// Resume at once when it starts a few sessions; ask first, naming how many, when it would start more (`TeamBurst`).
    private func planResume(_ folder: SessionFolder) {
        Task {
            switch await onTeamStartCount(.resume, folder.id, nil) {
            case let .failure(refusal): teamPauseResult = refusal.message
            case let .success(count) where TeamBurst.needsConfirmation(count): resumeCount = count; resumingTeam = folder
            case .success: teamPauseResult = await onTeamPause("resume", folder.id, false, nil, false, sessionHost)
            }
        }
    }

    /// The fork's name is always asked; above a few sessions, the question names how many it starts (`TeamBurst`).
    private func planFork(_ folder: SessionFolder) {
        Task {
            // Its own name: a sub-team's section is named by its place in the tree, which no team's name may hold.
            let name = "\(layout.group(folder.id)?.name ?? folder.name) copy"
            switch await onTeamStartCount(.fork, folder.id, name) {
            case let .failure(refusal): teamPauseResult = refusal.message
            case let .success(count): forkCount = count; forkTeamName = name; forkingTeam = folder
            }
        }
    }

    private func forkTeam(newWorktrees: Bool) {
        guard let team = forkingTeam else { return }
        let name = forkTeamName
        forkingTeam = nil
        Task { teamPauseResult = await onTeamPause("fork", team.id, false, name, newWorktrees, sessionHost) }
    }

    /// Top, Working and Shelf, with a check on the group's own; for a sub-team, first its parent's to take (again), checked
    /// while it sets none of its own (`SidebarLayout.priorityOptions`).
    @ViewBuilder
    private func priorityChoices(_ folder: SessionFolder) -> some View {
        ForEach(priorityOptions(folder.id), id: \.title) { option in
            Button { apply { $0.settingPriority(option.priority, of: folder.id) } } label: {
                if option.isCurrent { Label(option.title, systemImage: "checkmark") } else { Text(option.title) }
            }
        }
    }

    private func priorityOptions(_ id: String) -> [SidebarLayout.PriorityOption] { layout.priorityOptions(of: id) }

    /// Not in conch (2026-11-12): what discovery found running on this Mac with no row, at the bottom of the list, folded
    /// away until opened, and counted on its header (src/elsewhere.ts; ConchDesign/Elsewhere.swift says what each is).
    @ViewBuilder
    private var elsewhereSection: some View {
        if let agents = state?.elsewhere, !agents.isEmpty {
            FolderHeader(
                name: ElsewhereText.header,
                count: agents.count,
                isCollapsed: !showsElsewhere,
                alwaysCounts: true,
                accessibilityName: ElsewhereText.headerAccessibility(count: agents.count, collapsed: !showsElsewhere),
                onToggle: { showsElsewhere.toggle() }
            )
            .equatable()
            .id("elsewhere-header")
            if showsElsewhere {
                ForEach(agents) { agent in
                    ElsewhereRow(
                        agent,
                        mark: Image(agent.backend == "codex" ? "AgentCodex" : "AgentClaude").renderingMode(.template),
                        nameFont: ConchTypography.font(size: 13),
                        lineFont: ConchTypography.font(size: 11),
                        message: elsewhereMessages[agent.id],
                        onAction: { act(on: agent) }
                    )
                    .id("elsewhere:\(agent.id)")
                }
            }
        }
    }

    /// Every id the list draws right now, each a `.id` a scroll can land on: a session's own row (its
    /// sub-agents are drawn inside it), the chief's started sessions' rows (the chief's own is pinned
    /// above the list), a named folder's header, and the Dismissed group's header and,
    /// while it is open, its rows. `ScrollViewProxy.scrollTo` is only ever asked for one of these.
    private func scrollTargets(_ plan: ChiefSidebar.Arrangement) -> Set<String> {
        guard let state else { return [] }
        var targets: Set<String> = Set(plan.chiefChildren.filter { !$0.isAgent }.map(\.id))
        // The headers drawn: a team folded away under another isn't.
        for entry in plan.outline(collapsed: collapsedFolders) {
            let folder = entry.section
            if !folder.name.isEmpty { targets.insert("folder:\(folder.id)") }
            guard !entry.isFolded else { continue }
            for row in rows(in: folder) where row.parentSessionId == nil {
                targets.insert(row.id)
            }
        }
        if !state.dismissedRows.isEmpty {
            targets.insert("dismissed-header")
            if showsDismissedRows {
                for row in state.dismissedRows { targets.insert("dismissed:\(row.id)") }
            }
        }
        return targets
    }

    /// Where the list shows a session, or nil when it is nowhere on it: its own row; for a sub-agent, its
    /// session's row, which draws it; its folder's header while the folder is folded, or the header of the folded team
    /// it is under; and for a dismissed session its row while the group is open, else the group's header.
    private func scrollTarget(for sessionID: SessionRow.ID, plan: ChiefSidebar.Arrangement) -> String? {
        guard let state else { return nil }
        let target: String?
        if let row = state.rows.first(where: { $0.id == sessionID }) {
            let shownID = row.parentSessionId ?? row.id
            if let folded = plan.header(showing: shownID, collapsed: collapsedFolders)?.folded {
                target = "folder:\(folded)"
            } else {
                target = shownID
            }
        } else if state.dismissedRows.contains(where: { $0.id == sessionID }) {
            target = showsDismissedRows ? "dismissed:\(sessionID)" : "dismissed-header"
        } else {
            target = nil
        }
        return target.flatMap { scrollTargets(plan).contains($0) ? $0 : nil }
    }

    /// What the list's scrolling is decided from (ConchDesign/SidebarScroll.swift).
    private var scrollMoment: SidebarScroll.Moment {
        SidebarScroll.Moment(picked: selectedSessionID, viewed: focusID, undoing: undoDismissal?.id, rows: rowOrder)
    }

    /// Where the list draws a place it was asked to bring into view, or nil while it draws it nowhere: a session where
    /// `scrollTarget` finds it, and a just-dismissed one's row once the daemon has moved it into the Dismissed group.
    private func place(_ place: SidebarScroll.Place, plan: ChiefSidebar.Arrangement) -> String? {
        switch place {
        case let .session(id):
            return scrollTarget(for: id, plan: plan)
        case let .dismissed(id):
            let row = "dismissed:\(id)"
            return scrollTargets(plan).contains(row) ? row : nil
        }
    }

    /// What decides a row's height: whether it has a second line and why. Rows change it as agents
    /// start and stop work, about once a second, and a scroll is not animated across one (`LedgerScroller`).
    private var rowShape: [String] {
        guard let state else { return [] }
        let asks = browserAsks
        return state.rows.map { row in
            "\(row.id) \(row.activity?.text.isEmpty == false) \(row.status == .needs) \(rowMessages[row.id] != nil) \(asks[row.id] != nil)"
        } + [showsDismissedRows ? "dismissed open" : "dismissed folded"]
    }

    /// What each session's agent asked the user to do in one of its browser tabs, while that waits
    /// (`Workbench.asking`): its row needs him.
    private var browserAsks: [String: String] {
        let tabs = (state?.browserTabs ?? []).map(\.workbenchTab)
        var asks: [String: String] = [:]
        for session in Set(tabs.filter { $0.ask != nil }.map(\.sessionId)) {
            asks[session] = Workbench.asking(in: tabs, session: session)?.ask?.reason
        }
        return asks
    }

    /// The folder holding a session's row unfolded, and every team above it, and the row brought into view: a sub-agent's
    /// is its session's row, which draws it. A dismissed session, or one the list doesn't hold, is left where it is.
    private func reveal(_ sessionID: SessionRow.ID, plan: ChiefSidebar.Arrangement) {
        guard let row = state?.rows.first(where: { $0.id == sessionID }) else { return }
        let shownID = row.parentSessionId ?? row.id
        if let section = plan.header(showing: shownID, collapsed: collapsedFolders)?.section {
            let folded = collapsedFolders.intersection([section] + plan.tree.ancestors(of: section))
            if !folded.isEmpty { collapsedFolders.subtract(folded) }
        }
        revealing = LedgerReveal(id: sessionID)
    }

    private func keepInView(_ target: String?, _ proxy: ScrollViewProxy, plan: ChiefSidebar.Arrangement, animated: Bool) {
        guard let target, scrollTargets(plan).contains(target) else { return }
        scroller.request(target, animated: animated && !reduceMotion, proxy: proxy)
    }
}

/// Everything the list is handed but its actions and the rename field's own text, which it hands on: the actions are the
/// window's (`ContentView`), whose state lives in SwiftUI's storage, so a body left standing still reaches today's; and
/// the field is a binding to the window's draft.
extension SessionLedger: Equatable {
    static func == (a: Self, b: Self) -> Bool {
        a.state == b.state && a.selectedSessionID == b.selectedSessionID && a.renamingSessionID == b.renamingSessionID
            && a.rowMessages == b.rowMessages && a.undoDismissal == b.undoDismissal && a.chiefInboxOpen == b.chiefInboxOpen
            && a.startingChief == b.startingChief && a.chiefStartFailure == b.chiefStartFailure
    }
}

/// A group being named: a new one (with the session whose menu made it, if any, or under the team whose menu made it),
/// or one being renamed.
private struct GroupNaming: Equatable {
    let renaming: String?
    let placing: String?
    var under: String? = nil
    /// What was wrong with the name tried last, said in the alert asked again.
    var problem: String? = nil
}

/// A row's drag, for the rows that move: a subagent or a started session goes with the session above it, so has none.
private struct SessionDrag: ViewModifier {
    let id: String?
    let onBegin: () -> Void

    func body(content: Content) -> some View {
        if let id {
            content.onDrag {
                onBegin()
                return NSItemProvider(object: id as NSString)
            }
        } else {
            content
        }
    }
}

/// One request to bring a session's row into view: a new one each time, so the same session asked for twice scrolls twice.
private struct LedgerReveal: Equatable {
    let id: SessionRow.ID
    let token = UUID()
}

/// The session list's scrolls, one at a time (2026-10-05).
///
/// The list froze the app — the main thread pegged laying the sidebar out again and again — right after
/// a dismiss or a restore, and every one of those fired two or three animated `scrollTo`s in the same
/// update (row order, undo, focus), at a row that had just moved, in a list whose rows change height
/// every second. So a scroll here is requested, not made: the requests of one update collapse into one,
/// made on the next turn of the run loop once the list has its new shape; the same target is not asked
/// for again while the last scroll to it may still be moving; and only a change of focus, with no row
/// changing shape around it, eases. A reference, kept in `@State`, so recording a request never redraws
/// the list.
@MainActor
final class LedgerScroller {
    /// How long a scroll to one target is left alone, and how long after a row changes shape a scroll
    /// stays plain. Longer than the 0.18 s ease, shorter than a person re-reading the list.
    static let settle: TimeInterval = 0.6

    /// What asks for a scroll (2026-12-16): a pick, an Undo, a reveal, never a published state.
    var asks = SidebarScroll()
    private var pending: (target: String, animated: Bool)?
    private var lastTarget: String?
    private var lastScroll = Date.distantPast
    private var lastRowChange = Date.distantPast

    func rowsChanged(at now: Date = Date()) {
        lastRowChange = now
    }

    /// Asks for `target` to be centred. Several requests in one update collapse into one, made on the run loop's next
    /// turn, when the list has laid out the change that asked for it.
    func request(_ target: String, animated: Bool, proxy: ScrollViewProxy) {
        let first = pending == nil
        // The last request of the update wins; it eases only if every request asked to.
        pending = (target, (pending?.animated ?? true) && animated)
        guard first else { return }
        DispatchQueue.main.async { [weak self] in
            self?.flush(proxy)
        }
    }

    private func flush(_ proxy: ScrollViewProxy, now: Date = Date()) {
        guard let pending else { return }
        self.pending = nil
        // The same target again — a second word on the row being closed — is left alone while the last scroll
        // to it may still be moving, unless the rows have moved under it since.
        guard pending.target != lastTarget
            || now.timeIntervalSince(lastScroll) >= Self.settle
            || lastRowChange > lastScroll else { return }
        lastTarget = pending.target
        lastScroll = now
        var transaction = Transaction()
        if pending.animated, now.timeIntervalSince(lastRowChange) >= Self.settle {
            transaction.animation = .easeOut(duration: 0.18)
        } else {
            transaction.disablesAnimations = true
        }
        withTransaction(transaction) {
            proxy.scrollTo(pending.target, anchor: .center)
        }
    }
}

/// One folder's header in the session list.
///
/// The name is the shortest tail of the path no other folder on screen shares, so two
/// checkouts of one repo don't both read `conch`. Clicking it collapses the folder.
private struct FolderHeader: View {
    let name: String
    let count: Int
    let isCollapsed: Bool
    /// Another folder's header is being dragged over this one and will take its slot.
    var isDropTarget = false
    /// The count shows open as well as folded: Not in conch's, which says how many there are either way.
    var alwaysCounts = false
    /// What VoiceOver reads in place of the name and count.
    var accessibilityName: String? = nil
    /// A project team's priority, said after its name when it isn't Working (`FocusPriorityLabel`); nil for a folder.
    var priority: FocusPriority? = nil
    var pausedSummary: String? = nil
    /// Open inbox items in a folded project team, distinct across any shared windows.
    var openItems = 0
    /// The team a sub-team is drawn under, by name, for VoiceOver (its place is the indent on screen).
    var subTeamOf: String? = nil
    /// A header being dragged here goes just above this one, or just after it: the line there.
    var dropsBefore = false
    var dropsAfter = false
    let onToggle: () -> Void

    @State private var hovering = false

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 4) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .rotationEffect(.degrees(isCollapsed ? 0 : 90))
                    // The chevron is chrome until you need it: it shows on hover, and stays
                    // put while collapsed so a folded folder never looks like a dead heading.
                    .opacity(hovering || isCollapsed ? 1 : 0.35)
                    .frame(width: 10)
                Text(name)
                    .font(ConchTypography.font(size: 12, weight: .medium))
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let priority {
                    FocusPriorityLabel(priority, font: ConchTypography.font(size: 10, weight: .medium))
                }
                if let pausedSummary {
                    Text(pausedSummary).font(ConchTypography.font(size: 10, weight: .medium)).lineLimit(1)
                }
                Spacer(minLength: 4)
                if isCollapsed, openItems > 0 { SidebarInboxCount(openItems) }
                if isCollapsed || alwaysCounts {
                    Text("\(count)")
                        .font(ConchTypography.font(size: 10, weight: .medium))
                        .monospacedDigit()
                }
            }
            // §3: textTertiary. A folder name is a place, not a thing to read.
            .foregroundStyle(ConchPalette.textFaint)
            .padding(.horizontal, 6)
            .padding(.top, 8)
            .padding(.bottom, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The same ring the composer draws for a file drop (`ConchPalette.dropTarget`):
        // one drop colour for the whole window.
        .overlay(
            RoundedRectangle(cornerRadius: 6)
                .strokeBorder(ConchPalette.dropTarget, lineWidth: isDropTarget ? 2 : 0)
        )
        .overlay(alignment: .top) {
            if dropsBefore { SidebarDropLine(color: ConchPalette.dropTarget).offset(y: -2) }
        }
        .overlay(alignment: .bottom) {
            if dropsAfter { SidebarDropLine(color: ConchPalette.dropTarget).offset(y: 3) }
        }
        .onHover { hovering = $0 }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityName ?? [name, subTeamOf.map { "sub-team of \($0)" }, priority?.headerLabel.map { "\($0) priority" },
                                                   isCollapsed ? "\(count) sessions, collapsed" : nil,
                                                   isCollapsed && openItems > 0 ? "\(openItems) open inbox \(openItems == 1 ? "item" : "items")" : nil]
            .compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(.isHeader)
    }
}

/// What it draws; `onToggle` folds the folder through the list's stored preference, so an older one does the same.
extension FolderHeader: Equatable {
    static func == (a: Self, b: Self) -> Bool {
        a.name == b.name && a.count == b.count && a.isCollapsed == b.isCollapsed && a.isDropTarget == b.isDropTarget
            && a.alwaysCounts == b.alwaysCounts && a.accessibilityName == b.accessibilityName && a.priority == b.priority
            && a.pausedSummary == b.pausedSummary && a.openItems == b.openItems && a.subTeamOf == b.subTeamOf
            && a.dropsBefore == b.dropsBefore && a.dropsAfter == b.dropsAfter
    }
}

/// A section header's drop (2026-12-08), which, unlike a row's, says where on the header it is (`SidebarHeaderHit`): a
/// header dropped at once goes beside the one it lands on, above it on its upper half; under a team only after the
/// pointer rested on that header's middle. A session goes into the section, as it did. `moved` draws the line or the
/// ring where it will land, by the same rules the drop keeps.
private struct SectionHeaderDrop: DropDelegate {
    let moved: (CGFloat) -> Bool
    let left: () -> Void
    let perform: (String, CGFloat) -> Bool

    func dropEntered(info: DropInfo) { _ = moved(info.location.y) }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        DropProposal(operation: moved(info.location.y) ? .move : .forbidden)
    }

    func dropExited(info: DropInfo) { left() }

    func performDrop(info: DropInfo) -> Bool {
        // What this app's drags carry, read as the rows' drops read it; text from elsewhere is refused by `perform`.
        let payload = NSPasteboard(name: .drag).string(forType: .string)
        let done = payload.map { perform($0, info.location.y) } ?? false
        left()
        return done
    }
}

/// Where a dragged header rests, kept out of the view's state: read and written at every move of the pointer, which
/// must not draw the list again.
private final class HeaderDragRest {
    var target: String?
    var since = Date.distantFuture
    var y: CGFloat = 0
    var drawnBelow = true
}

private extension VerticalAlignment {
    /// The middle of a session row's name line. The row's mark and live rail centre on it, so a
    /// row that grows a second line keeps its mark beside its name.
    enum NameLine: AlignmentID {
        static func defaultValue(in dimensions: ViewDimensions) -> CGFloat {
            dimensions[VerticalAlignment.center]
        }
    }

    static let nameLine = VerticalAlignment(NameLine.self)
}

private struct DashboardRow: View {
    /// `.row{height:var(--rowH)}` with `--rowH:30px`. The row is ONE line — mark, name, then
    /// the agent, quiet mark and age small at its end — and carried 42, which is a line and a
    /// half of air. At a sidebar's usual height that is nine sessions you could not see. A row
    /// that asks something of you, or is working, grows a second line under its name (`secondLine`).
    static let rowHeight: CGFloat = 30

    let row: SessionRow
    let now: Date
    let isSelected: Bool
    let isFollowing: Bool
    let isRenaming: Bool
    @Binding var renameDraft: String
    let rowMessage: String?
    /// conch is in manual: no session is read aloud, so no row carries its own quiet mark.
    let everythingQuiet: Bool
    let onSelect: () -> Void
    /// A double-click: Rename, or on the lagoon its conversation.
    let onDoubleClick: () -> Void
    /// Its quiet mark was clicked, or Make Quiet / Let It Speak was chosen from its menu.
    let onToggleQuiet: () -> Void
    let onBeginRename: () -> Void
    let onCommitRename: () -> Void
    let onCancelRename: () -> Void
    let onDismiss: () -> Void
    /// Fork it (StateStore `forkSession`); nil where conch can't (`SessionRow.canFork`).
    var onFork: (() -> Void)? = nil
    /// The label of the session whose process started this one (C15); nil for
    /// a session nobody listed started.
    var startedByLabel: String? = nil
    /// Its Move to menu and VoiceOver actions (2026-11-12, `SidebarMove.moves`): the way to do a drag's work without
    /// one. Empty for a row that moves with the session above it.
    var moves: [SidebarMove] = []
    var onMove: (SidebarMove) -> Void = { _ in }
    var isChief = false
    var isLead = false
    var role: String? = nil
    var chiefJournal: ChiefJournal? = nil
    /// The chief's row only, when the daemon publishes an inbox: whether it is open, and its control (`ChiefInboxToggle`).
    var chiefInboxOpen: Bool? = nil
    var onToggleChiefInbox: () -> Void = {}

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isHovered = false
    @State private var reviewPulseOpacity = 0.0
    @State private var pulseTask: Task<Void, Never>?
    @FocusState private var renameFocused: Bool
    /// While renaming, a click anywhere but the field ends it (`endsRename`).
    @State private var clickAway: Any?

    private var reviewIdentity: ReviewItem.ID? {
        ReviewItem(row: row)?.id
    }

    /// Quiet, not paused: a quiet session keeps working, so its row is drawn at full strength with
    /// its real status, and a small mark by the age says conch won't read it aloud. The row used to
    /// dim and swap its status for a pause glyph, which read as stopped — the user pointed out it
    /// isn't paused: it is still working, only not speaking aloud.
    private var voice: SessionVoice {
        row.voice(everythingQuiet: everythingQuiet)
    }

    private var isLiveSession: Bool {
        row.hasPublishedLiveState
    }

    /// Everything the row knows beyond its name, as one line of words: conch's own word about it,
    /// the deliverable's summary, the question it is blocked on, or why it has no terminal. It is
    /// no longer drawn beside the name, where it left the name "Co…egy" and itself "Screen…": the
    /// tooltip and VoiceOver carry it, and the parts that ask something of you earn `secondLine`.
    private var detailLine: String {
        if let rowMessage, !rowMessage.isEmpty {
            return rowMessage
        }
        if let usageLimit = row.usageLimit { return usageLimit }
        if let review = row.review {
            return review.summary
        }
        if row.status == .needs {
            return row.parked ? SidebarRowText.parked(row.detail) : row.detail ?? ""
        }
        // Why a row has no terminal: a closed or app-server Codex thread, or
        // a background job no window is attached to.
        return row.noTerminal ?? ""
    }

    /// The agent and the age are details, not states: drawn for the row under the pointer and the
    /// selected one, and at rest the line is the name's. Drawn on every row they cost it a mark, an
    /// age and two gaps, 40-odd points: "Prime design system studio" faded at the default width
    /// with them and fits without. What the row IS doing stays at rest — the status mark, and the
    /// quiet mark and diamond beside where the age appears. VoiceOver reads both details always.
    private var showsDetails: Bool {
        isHovered || isSelected
    }

    /// What its agent is doing right now (2026-10-03), while the row's mark says working: never on
    /// an idle, waiting or blocked row, one whose turn is over while its agents run, one stopped by a
    /// usage limit, or one conch is speaking or listening for (`SidebarActivity.line`).
    private var activity: String? {
        guard LedgerVisual(row: row) == .working else { return nil }
        return SidebarActivity.line(
            row.activity?.text,
            working: row.status == .working,
            waitingOnAgents: row.waitingOnAgents,
            usageLimited: row.usageLimit != nil
        )
    }

    /// The line under the name, for the rows that have earned one: a word from conch about this
    /// row, the question it is blocked on, what its agent is doing, or who started it
    /// (`SidebarRowText.secondLine`).
    private var secondLine: SidebarRowText.SecondLine? {
        guard !isRenaming else { return nil }
        return SidebarRowText.secondLine(
            message: rowMessage,
            blockedOn: row.status == .needs ? (row.parked ? SidebarRowText.parked(row.detail) : row.detail) : nil,
            activity: activity,
            // What it left running (src/resource-ledger.ts): "3 still running", once it isn't working, after a dot
            // saying what it uses all told: green, yellow or red (src/resource-load.ts).
            stillRunning: row.stillRunning,
            stillRunningLevel: row.resourceLevel,
            startedBy: startedByLabel
        )
    }

    /// With the name faded and the summary off the line, VoiceOver is told them in words: the
    /// whole name, what the mark says and which agent it is; then the summary and age as its value.
    private var accessibilityName: String {
        let name = SidebarRowText.accessibilityLabel(
            name: row.label,
            state: LedgerVisual(row: row).accessibilityLabel,
            agent: AgentBadge.name(for: row.backend),
            voice: voice.mark,
            startedBy: startedByLabel,
            activity: activity,
            stillRunning: row.stillRunning
        )
        var parts = [name]
        if isChief { parts.append("chief of staff") }
        if isLead { parts.append("project team lead") }
        if let role, !(isLead && role.lowercased() == "lead") { parts.append(role) }
        if !row.inboxItems.isEmpty { parts.append("\(row.inboxItems.count) open inbox \(row.inboxItems.count == 1 ? "item" : "items")") }
        if let summary = chiefJournal?.routeSummary { parts.append("routes: \(summary)") }
        return parts.joined(separator: ", ")
    }


    private var age: String? {
        // A working row ages from its status; only a ready deliverable ages from its filing.
        let timestamp = (row.status != .working ? row.review?.at : nil) ?? row.at
        return timestamp.flatMap { relativeAge(epochMilliseconds: $0, now: now) }
    }

    var body: some View {
        Group {
            if isRenaming {
                rowContent
            } else {
                Button(action: onSelect) {
                    rowContent
                }
                .buttonStyle(.plain)
                // The whole name, which the row may fade, and the summary it no longer draws.
                .help(([SidebarRowText.tooltip(name: row.label, snippet: detailLine, startedBy: startedByLabel)]
                       + (row.inboxItems.isEmpty ? [] : ["\(row.inboxItems.count) open inbox \(row.inboxItems.count == 1 ? "item" : "items")"])
                       + (chiefJournal?.routeSummary.map { ["Routes: \($0)"] } ?? [])).joined(separator: "\n"))
                .accessibilityLabel(accessibilityName)
                .accessibilityValue([isFollowing ? "Currently shown in All sessions" : "", detailLine, age ?? ""].filter { !$0.isEmpty }.joined(separator: ", "))
                // The quiet mark is a button inside this one. Its toggle is an action here too, so
                // relabelling the row cannot take it from VoiceOver.
                .accessibilityAction(named: Text(voice.togglesToQuiet ? "Make Quiet" : "Let It Speak"), onToggleQuiet)
                .accessibilityActions {
                    if let open = chiefInboxOpen {
                        Button(open ? "Hide Inbox" : "Show Inbox", action: onToggleChiefInbox)
                    }
                    ForEach(moves) { move in
                        Button(move.accessibilityName) { onMove(move) }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: Self.rowHeight)
        .background {
            ZStack {
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(
                        isSelected
                            ? ConchPalette.selection
                            : isHovered ? ConchPalette.hover : .clear
                    )

                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(ConchPalette.raised)
                    .opacity(reviewPulseOpacity)

                // All sessions is still selected. Outline the row being shown without
                // borrowing the filled selection or the session's voice/status mark.
                if isFollowing && !isSelected {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(ConchPalette.textDim.opacity(0.28), lineWidth: 1)
                }
            }
        }
        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        // Double-click renames, because renaming a thing by double-clicking its
        // name is what every file list has taught. It was reachable only from
        // the context menu, which means it was reachable only by someone who
        // already suspected it existed — the user asked for a feature conch has
        // had all along.
        //
        // Before the context menu, so the gesture wins over the row's own tap. On the lagoon, where a click only moves the
        // camera, it opens the session's conversation instead (`onDoubleClick`); Rename is still in the menu.
        .onTapGesture(count: 2, perform: onDoubleClick)
        .contextMenu {
            Button("Rename", action: onBeginRename)
            if let onFork {
                Button("Fork", action: onFork)
            }
            Button(voice.togglesToQuiet ? "Make Quiet" : "Let It Speak", action: onToggleQuiet)
            let places = moves.filter { $0.kind != .up && $0.kind != .down }
            if !places.isEmpty {
                Menu("Move To") {
                    ForEach(places) { move in
                        if move.kind == .newGroup, places.count > 1 { Divider() }
                        Button(move.title) { onMove(move) }
                    }
                }
            }
            ForEach(moves.filter { $0.kind == .up || $0.kind == .down }) { move in
                Button(move.title) { onMove(move) }
            }
            Button("Dismiss", action: onDismiss)
        }
        .onHover { hovering in
            isHovered = hovering
        }
        .animation(
            reduceMotion ? nil : .easeOut(duration: 0.14),
            value: isHovered
        )
        .animation(
            reduceMotion ? nil : .easeOut(duration: 0.18),
            value: isSelected
        )
        .onChange(of: reviewIdentity) { previousIdentity, currentIdentity in
            guard previousIdentity != currentIdentity, currentIdentity != nil else {
                return
            }
            pulseForReview()
        }
        .onDisappear {
            pulseTask?.cancel()
        }
    }

    /// A click outside the field being renamed in: anywhere else in the window, or another window. Inside it the field
    /// editor has the keyboard, and the field around it is its delegate.
    private static func endsRename(_ event: NSEvent) -> Bool {
        guard let editor = event.window?.firstResponder as? NSTextView, editor.isFieldEditor else { return true }
        let field = editor.delegate as? NSView ?? editor
        return !field.convert(field.bounds, to: nil).contains(event.locationInWindow)
    }

    private var rowContent: some View {
        HStack(alignment: .nameLine, spacing: 8) {
            // Full brand cyan means "your mic is open". The rail was painting it
            // on speaking and transcribing rows too — a bigger patch of it than
            // the glyph — so it contradicted the very invariant the glyph sets.
            // Otherwise it takes its glyph's colour: transcribing's blue, speaking's
            // faint ink.
            Capsule(style: .continuous)
                .fill(
                    LedgerVisual(row: row) == .listening || LedgerVisual(row: row) == .recording
                        ? ConchPalette.statusMicOpen
                        : LedgerVisual(row: row).color
                )
                .frame(width: 3, height: 22)
                .opacity(isLiveSession ? 1 : 0)
                .frame(width: 10)
                .accessibilityHidden(true)

            // The mark leads the row, as it does in the lab (`${mark(v)}${label}`) and on the
            // phone (`SessionRowView`: the symbol, then the label). The Mac was the only one
            // of the three trailing it, hard right after the age — the user found the icons work
            // better on the left side of the sidebar's items.
            //
            // A scanning eye reads down the left edge. A verdict parked on the right is found
            // only after crossing the label and the summary, which is the wrong order for the
            // question this list answers: which of these needs me?
            //
            // `.mk{width:16px;height:16px}` — the 16 pt slot is unchanged, and so is every
            // colour and size. It is never dimmed and never swapped for a mode: dimming a manual
            // row once dropped its verdict to 2.45:1, and a pause glyph in its place hid that a
            // quiet session was still working. Quiet is its own mark, by the age.
            //
            // Centred on the name's line (`.nameLine`), so a row with a second line keeps its
            // mark beside its name rather than between the two lines.
            DashboardStatusGlyph(visual: LedgerVisual(row: row))
                .frame(width: 16)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    if isRenaming {
                        TextField("Session name", text: $renameDraft)
                            .textFieldStyle(.plain)
                            .font(ConchTypography.font(size: 13))
                            .foregroundStyle(ConchPalette.textPrimary)
                            .focused($renameFocused)
                            .onSubmit(onCommitRename)
                            .onExitCommand(perform: onCancelRename)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityLabel("Rename \(row.label)")
                            .onAppear {
                                DispatchQueue.main.async {
                                    renameFocused = true
                                }
                                // Clicking away ends it, as in Finder: a changed name is kept, an unchanged one is no
                                // rename at all (`commitRename`). Only Return or Esc did, and the field stayed open
                                // through clicks on other rows. Watched, never taken: the click goes where it was going.
                                clickAway = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { event in
                                    if Self.endsRename(event) { DispatchQueue.main.async(execute: onCommitRename) }
                                    return event
                                }
                            }
                            .onDisappear {
                                if let clickAway { NSEvent.removeMonitor(clickAway) }
                                clickAway = nil
                            }
                    } else {
                        // The name is the thing, and it has the line. 2026-09-28: the user asked to
                        // show as much of the start of the name as fits. It was middle-
                        // truncated to share the line with a summary, the agent mark and a "started
                        // by", and came out "Co…egy" for "Conch UI strategy". The start is what
                        // says which session it is; it keeps every point the line has, and a name
                        // too long even for that fades out at its end, as ChatGPT's list does,
                        // rather than spending three characters on an ellipsis. The tooltip and
                        // VoiceOver have the whole of it.
                        //
                        // The middle cut was for sibling names that share a start ("lowtide-
                        // feature-flags" and "…-rollout") when the name had 60-odd points beside a
                        // summary. With the line to itself, two names alike for its whole width
                        // are rare, and the tooltip tells them apart.
                        //
                        // Regular weight, as a list of names reads; semibold when the row wants
                        // you, the two statuses the mark draws as waiting and needs. Review is
                        // carried by its check (the user: review ready already has a big green check,
                        // so it needn't be bold too), and the selected row by its fill.
                        TailFadeText(row.label)
                            .font(ConchTypography.font(
                                size: 13,
                                weight: row.status == .waiting || row.status == .needs ? .semibold : .regular
                            ))
                            .foregroundStyle(row.usageLimit == nil ? ConchPalette.textPrimary : ConchPalette.textDim)
                            .contentTransition(.opacity)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    // Small and quiet at the end of the line: the prioritized diamond and the
                    // quiet mark, which are states and always show, and the agent and the age,
                    // which are details and show for the row under the pointer and the
                    // selected one (`showsDetails`).
                    HStack(spacing: 6) {
                        if isChief { SidebarRoleLabel("Chief") }
                        // The inbox's own control: selecting the chief only selects it.
                        if let open = chiefInboxOpen, !isRenaming {
                            ChiefInboxToggle(open: open, compact: true, action: onToggleChiefInbox)
                        }
                        if isLead { SidebarRoleLabel("Lead") }
                        if let role, !(isLead && role.lowercased() == "lead") { SidebarRoleLabel(role) }
                        SidebarInboxCount(row.inboxItems.count)
                        if row.prioritized {
                            Image(systemName: "diamond.fill")
                                .font(.system(size: 5.5, weight: .medium))
                                .foregroundStyle(ConchPalette.textDim.opacity(0.82))
                                .accessibilityLabel("Prioritized")
                                .help("Prioritized")
                        }

                        if showsDetails {
                            AgentBadge(backend: row.backend)
                        }

                        // Quiet: conch won't read it aloud. Beside the age rather than in place of
                        // the status, and a button, because the way back has to be where the state
                        // is shown — the user had quieted a session with P and asked how to
                        // resume it. Clicking it is the undo. While everything is quiet no row
                        // carries one; the session let speak through it carries `speaks` instead
                        // (`SessionVoice.mark`).
                        if let mark = voice.mark, !isRenaming {
                            Button(action: onToggleQuiet) {
                                SessionVoiceGlyph(mark, pointSize: 9.5)
                                    .frame(width: 16, height: 16)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .fixedSize()
                            .layoutPriority(4)
                            .help(mark.help(on: .mac))
                            .accessibilityLabel(mark.help(on: .mac))
                        }

                        if showsDetails, let age {
                            Text(age)
                                .font(ConchTypography.font(size: 10.5))
                                .foregroundStyle(ConchPalette.textFaint)
                                .monospacedDigit()
                                .lineLimit(1)
                                // The age had no truncationMode and lost the layout fight to
                                // a long label, so it was CLIPPED mid-string: a session that
                                // finished 10 minutes ago rendered "1". On a dashboard whose
                                // job is "who has been waiting longest", a plausible wrong
                                // number is worse than no number. It is short and fixed —
                                // it should never be the thing that gives way.
                                .truncationMode(.tail)
                                .fixedSize(horizontal: true, vertical: false)
                                .layoutPriority(4)
                        }
                    }
                    .fixedSize()
                }
                .alignmentGuide(.nameLine) { $0[VerticalAlignment.center] }

                // Only what asks something of you or says what is happening: conch's word about
                // this row in the needs colour, the question it is blocked on, what its agent is
                // doing (faintest, rewritten in place as it changes), or who started it. Under the name's
                // line, which it never moves: the name, marks and age stay where they were.
                if let secondLine {
                    SidebarSecondLine(secondLine, font: ConchTypography.font(size: 11))
                }
                if let chiefJournal, !isRenaming { ChiefRouteSummary(chiefJournal) }
            }
        }
        .padding(.trailing, 4)
        .padding(.vertical, secondLine == nil && chiefJournal?.routeSummary == nil ? 0 : 5)
        .frame(maxWidth: .infinity, minHeight: Self.rowHeight, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func pulseForReview() {
        pulseTask?.cancel()
        guard !reduceMotion else { return }

        reviewPulseOpacity = 0
        withAnimation(.easeOut(duration: 0.12)) {
            reviewPulseOpacity = 1
        }

        pulseTask = Task { @MainActor in
            do {
                try await Task.sleep(nanoseconds: 180_000_000)
            } catch {
                return
            }

            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.34)) {
                reviewPulseOpacity = 0
            }
        }
    }
}

/// A row is drawn again when something it shows changed, and only then.
///
/// Every publish redrew every row: the ledger hands each one closures, which never compare equal, so a single agent's
/// activity line moving on — about once a second for each one at work — redrew all twenty-odd. Measured offscreen on
/// the app's own window with the user's sessions file (2026-11-02, 21 rows, two publishes a second from a session not on
/// screen): the sidebar was half of what the window spent on a publish, and its row bodies went from 312 in ten seconds
/// to 20, the publishing row's alone. The closures are left out of this: each is the window's own action on this row
/// (`DashboardActions`), which reaches the same store and workspace whichever render made it, and the row it was made
/// with shows the same id, name and quiet as this one whenever the two compare equal. `renameDraft` is a binding into
/// the window's state, the field's own text; a rename beginning or ending is `isRenaming`. `now` is compared by what is
/// drawn from it, the row's age: the list's clock is a new one at each of its bodies, so `now` moves with every
/// publish, while "12m" stays "12m".
extension DashboardRow: Equatable {
    static func == (a: Self, b: Self) -> Bool {
        a.row == b.row && a.age == b.age && a.isSelected == b.isSelected && a.isFollowing == b.isFollowing
            && a.isRenaming == b.isRenaming && a.rowMessage == b.rowMessage && a.everythingQuiet == b.everythingQuiet
            && (a.onFork == nil) == (b.onFork == nil) && a.startedByLabel == b.startedByLabel && a.moves == b.moves
            && a.isChief == b.isChief && a.isLead == b.isLead && a.role == b.role && a.chiefJournal == b.chiefJournal
            && a.chiefInboxOpen == b.chiefInboxOpen
    }
}

/// Internal, not file-private: the composer's destination chip draws one too.
struct AgentBadge: View {
    let backend: String?

    private var label: String { Self.name(for: backend) }

    /// The agent's name, for a tooltip and for VoiceOver: the sidebar's row reads it into its own label.
    static func name(for backend: String?) -> String {
        switch backend?.lowercased() {
        // Claude sessions predate the backend field. Treating absence as
        // Claude keeps old live rows identified instead of making only Codex
        // earn a mark after upgrading one half of the pair.
        case nil, "", "claude": return "Claude"
        case "codex": return "Codex"
        default: return backend?.capitalized ?? "Claude"
        }
    }

    /// A mark, not a word in a box.
    ///
    /// The name in a stroked pill read as a label to be parsed — two of them in
    /// a list and you are reading "Claude" and "Codex" over and over to learn
    /// something you only need peripherally. A glyph is recognised without
    /// being read.
    ///
    /// The real marks, as template images.
    ///
    /// SF Symbols stand-ins — an asterisk and a hexagon — were close enough to
    /// describe and not close enough to recognise, which defeats the point of a
    /// glyph. These are the actual burst and knot, lifted from the installed
    /// apps' own icons and reduced to alpha, so SwiftUI tints them like any
    /// symbol and one asset serves grey here and any colour later.
    private var asset: String {
        backend?.lowercased() == "codex" ? "AgentCodex" : "AgentClaude"
    }

    var body: some View {
        Image(asset)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .foregroundStyle(ConchPalette.textFaint)
            // Fixed box so both marks occupy identical space: the burst is
            // square and the knot is not, and letting each size itself left
            // the gap to the session name visibly different per row.
            .frame(width: 11, height: 11)
            .help(label)
            .accessibilityLabel("Agent: \(label)")
    }
}

private struct SessionContextMeter: View {
    let context: SessionContext

    private var fill: Color {
        // Only two bands can reach the screen now that the meter is not drawn below 85%;
        // the quiet third colour it used to carry went with the rows it used to sit on.
        // `statusWaiting` is (0.96,0.60,0.13) against the lab's `--listening:#FF9F0A` —
        // the same orange to the eye, so the escalation at 97% stays as it is rather than
        // being flattened by a px pass that has no business picking the state colours.
        context.fraction >= 0.97 ? ConchPalette.statusNeeds : ConchPalette.statusWaiting
    }

    private var label: String {
        "\(Self.tokens(context.usedTokens)) / \(Self.tokens(context.limitTokens))"
    }

    var body: some View {
        // A number, not a bar, and only where you have already committed to
        // looking at one session.
        //
        // The user found it added clutter and gave a minor piece of data too much
        // importance. A filled capsule beside every session name
        // gave context pressure the same weight as the session itself, on the
        // one surface you scan constantly. Colour still carries the warning,
        // because that is the part worth interrupting for.
        // `.ctxwarn{font-size:12px;color:var(--listening)}`, and §5: "87% context at 85% and
        // above". Below that it is not drawn at all — which is the user's own complaint about it
        // (too much importance for a minor piece of data) carried further than
        // colour alone could.
        if context.fraction >= 0.85 {
            Text("\(Int((context.fraction * 100).rounded()))% context")
                .font(ConchTypography.font(size: 12))
                .foregroundStyle(fill)
                .monospacedDigit()
                .fixedSize()
                .help("Context \(label) tokens · \(Int((context.fraction * 100).rounded()))% full")
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Context \(label) tokens")
                .accessibilityValue("\(Int((context.fraction * 100).rounded())) percent full")
        }
    }

    private static func tokens(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fm", Double(count) / 1_000_000)
                .replacingOccurrences(of: ".0m", with: "m")
        }
        if count >= 1_000 {
            return String(format: "%.0fk", Double(count) / 1_000)
        }
        return String(count)
    }
}


private struct DismissedDashboardRow: View {
    let row: DismissedSessionRow
    let rowMessage: String?
    let showsUndo: Bool
    let onUndo: () -> Void
    let onRestore: () -> Void

    @State private var isHovered = false

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "minus")
                .font(.system(size: 8, weight: .medium))
                .frame(width: 10)
                .accessibilityHidden(true)

            Text(row.label)
                .font(ConchTypography.font(size: 12.5, weight: .medium))
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: 126, alignment: .leading)

            if let rowMessage, !rowMessage.isEmpty {
                Text(rowMessage)
                    .font(ConchTypography.font(size: 10.5))
                    .foregroundStyle(ConchPalette.statusNeeds)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityLabel(rowMessage)
            } else {
                Spacer(minLength: 0)
            }

            if showsUndo {
                Button("Undo", action: onUndo)
                    .buttonStyle(.plain)
                    .font(ConchTypography.font(size: 10.5, weight: .medium))
                    .foregroundStyle(ConchPalette.statusWaiting)
                    .padding(.horizontal, 8)
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
                    .accessibilityHint("Restores the dismissed session")
            }
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, minHeight: DashboardRow.rowHeight)
        .foregroundStyle(ConchPalette.textDim)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(isHovered ? ConchPalette.hover.opacity(0.62) : .clear)
        )
        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        .opacity(0.62)
        .grayscale(1)
        .contextMenu {
            Button("Restore", action: onRestore)
        }
        .onHover { isHovered = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Dismissed session \(row.label)")
    }
}

private struct DashboardStatusGlyph: View {
    let visual: LedgerVisual

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            ForEach(LedgerVisual.allCases) { candidate in
                Image(systemName: candidate.symbol)
                    .font(.system(size: candidate.symbolSize, weight: .medium))
                    .foregroundStyle(candidate.color)
                    // Working's dot breathes a halo, slowly: the list is alive where agents are at
                    // work. Only while it is the mark shown, so a hidden copy costs no frames; still
                    // under Reduce Motion (ConchDesign's `ActiveHalo`).
                    .activeBreath(
                        pointSize: candidate.symbolSize,
                        breathes: candidate == .working && visual == .working
                    )
                    .opacity(candidate == visual ? 1 : 0)
            }
        }
        .frame(height: 16)
        .animation(
            reduceMotion ? nil : .easeOut(duration: 0.25),
            value: visual
        )
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(visual.accessibilityLabel)
        .help(visual.accessibilityLabel)
    }
}

private enum LedgerVisual: String, CaseIterable, Identifiable {
    case usageLimit
    case idle
    case working
    case waitingOnAgents
    case waiting
    case needs
    case review
    case speaking
    case listening
    case recording
    case transcribing
    /// A sub-agent that is not running (C4).
    case agentPaused

    var id: String { rawValue }

    init(status: RowStatus?) {
        switch status {
        case .working:
            self = .working
        case .waiting:
            self = .waiting
        case .needs:
            self = .needs
        case .review:
            self = .review
        case .none, .unknown:
            self = .idle
        }
    }

    init(row: SessionRow) {
        if row.usageLimit != nil, row.live != "listening", row.live != "recording" {
            self = .usageLimit
            return
        }
        // The deliverable stays on a working row, but the mark means "waiting
        // for you to look", which a working session is not, and nor is one whose
        // work you have looked at, or approved (`ReadyForYou`): that row reads as its status.
        if ReadyForYou.isReady(working: row.status == .working, held: row.held.map { ($0.viewedAt, $0.approvedAt) }) || row.status == .review {
            self = .review
            return
        }
        // A sub-agent is working or it is paused. Nobody replies to one, so a Codex helper
        // between turns is not "finished — waiting on you", and waiting's green ("come and
        // look") was wrong on it. The user asked to make it clearer when sub-agents are working
        // and when paused. Only a question it is blocked on still asks something of him. The daemon's
        // status is unchanged; this is how the list reads it.
        if row.parentSessionId != nil, row.status != .working, row.status != .needs {
            self = .agentPaused
            return
        }
        // No mode here. Quiet (manual for this session) is its own mark beside the age
        // (`SessionVoice`), so this glyph always says what the session is DOING: a quiet
        // session still working is still blue.
        switch row.live {
        case "speaking":
            self = .speaking
        case "listening":
            self = .listening
        case "recording":
            self = .recording
        case "transcribing":
            self = .transcribing
        default:
            // Its own turn is over and only its agents are running: talk to it.
            if row.status == .working && row.waitingOnAgents {
                self = .waitingOnAgents
            } else {
                self.init(status: row.status)
            }
        }
    }

    var symbol: String {
        switch self {
        case .usageLimit:
            return "hourglass.circle"
        case .idle:
            return "circle.dotted"
        case .working:
            return "circle.fill"
        case .waitingOnAgents:
            // Two figures: the agents it handed work to, still at it.
            return "person.2.fill"
        case .listening:
            // Was identical to .working, so the ledger could not tell you
            // whether your MICROPHONE was open — the single most consequential
            // distinction in a voice product.
            return "mic.fill"
        case .waiting:
            return "circle.inset.filled"
        case .needs:
            // A bare hairline glyph carried the most urgent state while calmer
            // states were filled discs — urgency rising as ink fell.
            return "exclamationmark.circle.fill"
        case .review:
            // A CHECK, not a star. The lab draws this mark as `ic('check')` on
            // `--ready` (line 895) and §5 calls it "`ready` green circle with
            // ✓"; the star was the app's own invention, and it read as
            // "favourite" on the one surface scanned most.
            return "checkmark.circle.fill"
        case .speaking:
            return "play.fill"
        case .recording:
            return "record.circle.fill"
        case .transcribing:
            return "ellipsis"
        case .agentPaused:
            // Hollow: the working dot with the work taken out of it. A solid ring, where idle's
            // is dotted, and only ever on a sub-agent's line.
            return "circle"
        }
    }

    var symbolSize: CGFloat {
        switch self {
        case .usageLimit:
            return 12
        case .needs, .review, .recording:
            return 10.5
        case .speaking, .waitingOnAgents:
            return 9
        case .transcribing:
            return 11
        case .listening:
            return 10
        case .idle, .working, .waiting, .agentPaused:
            return 8
        }
    }

    var color: Color {
        switch self {
        case .usageLimit:
            return ConchPalette.statusNeeds
        case .working:
            // An agent at work, a session or a sub-agent: `active`'s blue (Palette.swift).
            return ConchPalette.statusActive
        case .listening:
            // Full brand cyan is reserved for "your mic is open" — the state
            // with the highest cost of being wrong about.
            return ConchPalette.statusMicOpen
        case .waiting:
            return ConchPalette.statusWaiting
        case .waitingOnAgents:
            // The waiting colour, because it is the same answer to "can I talk to it?"; the
            // glyph says why it is not finished.
            return ConchPalette.statusWaiting
        case .needs:
            return ConchPalette.statusNeeds
        case .review:
            return ConchPalette.statusReview
        case .speaking:
            // Speaking is LIVENESS, not a demand. Sharing gold with .review left
            // the one colour that means "act" claimed by a session merely
            // talking, so a real review no longer stood out. Nor is it working's
            // blue: a reply is read aloud once the turn is over, when no agent is
            // running.
            return ConchPalette.statusQuiet
        case .recording:
            return ConchPalette.statusMicOpen
        case .transcribing:
            // The machine busy on your behalf, a moment before the agent is: the
            // words you said going in. So the same blue as the working that
            // follows, and at full strength: the 78% it was drawn at measures 2.53
            // on the light ground, under a mark's 3:1.
            return ConchPalette.statusActive
        case .idle:
            return ConchPalette.textFaint
        case .agentPaused:
            // Faint, as idle is: nothing to do and nothing to look at.
            return ConchPalette.textFaint
        }
    }

    var accessibilityLabel: String {
        switch self {
        case .usageLimit:
            return "Usage limit reached"
        case .idle:
            return "Idle"
        case .working:
            return "Working"
        case .waitingOnAgents:
            return "Waiting on its agents — you can talk to it"
        // Ready for you, as the legend, the menu and the pill name it; the check says which kind.
        case .waiting:
            return "Ready for you — its turn is over"
        case .needs:
            return "Needs a response"
        case .review:
            return "Ready for you — work to look at"
        case .speaking:
            return "Speaking"
        case .listening:
            return "Mic open"
        case .recording:
            return "Recording"
        case .transcribing:
            return "Transcribing"
        case .agentPaused:
            return "Paused"
        }
    }
}

private struct ConversationPane: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The state as the pane reads it (`PublishedState.forPane`).
    let state: PublishedState?
    /// Held, not watched: what the pane draws from the store comes in as the values below, so a publish that changes
    /// none of them leaves the pane alone (`==`). Watched, every publish of any session re-ran the pane's body and
    /// everything under it.
    let store: StateStore
    /// The rows' words (`StateStore.rowMessages`): the tools line's Restart says "Restarting…" from them.
    let rowMessages: [SessionRow.ID: String]
    /// What this Mac has sent that no transcript has shown yet (`StateStore.outbox`), for the stack's pending bubbles.
    let outbox: ConchOutbox
    /// A debug request to open the capability inspector (`StateStore.debugInspectRequest`).
    let debugInspectRequest: String?
    let onSelectSession: (SessionRow) -> Void

    /// The one owner of which session is being looked at, which one the voice is on, where a
    /// message goes, and how each session is presented (ConchDesign/Workspace.swift).
    @EnvironmentObject private var workspace: WorkspaceModel
    @StateObject private var transcriptContent = TranscriptContentModel()
    /// One draft per session wherever it is typed. Held, not watched: the pane only
    /// hands it a dictation and a preview's seed, and the composer that draws a draft watches it itself
    /// (`SessionComposer`). Watched here, every keystroke re-ran the whole pane's body and everything under it.
    private let composerDrafts = ComposerDraftStore.shared
    /// The Workbench's tabs and pages (`WorkbenchStore`): live browser tabs, its agents' and the user's own, in the
    /// Workdesk's strip.
    @ObservedObject private var workbench = WorkbenchStore.shared
    /// `.ib:hover` for the session-actions menu, which a `Menu` label does not get for free.
    @State private var isHoveringActions = false
    @State private var sessionPendingClose: SessionRow?
    @State private var sessionPendingRestart: SessionRow?
    /// How tall the composer is right now — it grows with lines and attachments, so this is
    /// measured rather than guessed. The transcript leaves exactly this much room beneath its
    /// last message, which is what lets the content scroll UNDER the card and still be read.
    @State private var composerHeight: CGFloat = 0
    /// Bumped when a question's "Something else…" row is pressed, so the
    /// composer takes the cursor.
    @State private var composerFocusRequest = 0
    /// Deliverables opened from their card in the conversation since launch (see
    /// `artifactOpenedHere`).
    @State private var openedDeliverables: Set<String> = []
    /// The session whose capabilities are being inspected, if any.
    @State private var inspectingSession: SessionRow?
    @State private var debugExpandInspector = false
    /// A link in the fallback (AppKit) conversation renderer that would not
    /// open, shown under it in the OS's own words (A13).
    @State private var fallbackLinkFailure: String?
    /// Why a browser tab the user asked for (the Workdesk's +) didn't open, in the daemon's words, under the session bar.
    @State private var browserTabFailure: String?
    /// The address the deliverable pane is showing, published upward by it. The arrow and ⌘3
    /// both open THIS, so neither can send you back to a page you already left.
    @State private var deliverableAddress: String?
    /// Two versions of one artifact in the deliverable pane, when the reader asked to compare them
    /// (`DeliverableCompareView`). Opening a version from the tab strip ends it.
    @State private var comparison: DeliverableComparison?
    /// The strip's order while the pointer is in it (`Workdesk.held`); nil the rest of the time.
    @State private var heldRun: [String]?
    /// §3: the header grows a hairline only once the transcript has scrolled under it.
    @State private var transcriptScrolled = false
    /// Approving the result the pane shows (`ReviewApprovals`): the session bar's ✓ Approve, ↵ and ⌘Z.
    @EnvironmentObject private var approvals: ReviewApprovals
    /// The session bar's width, for ✓ Approve to fold to ✓ when it is narrow (`ReviewApproval.isCompact`).
    @State private var sessionBarWidth: CGFloat = 0

    /// Which page this session is on: false = the deliverable in front.
    ///
    /// Per session, and moved only by an explicit choice — the perspective control, or
    /// opening the artifact from its inline preview. A newly filed artifact used to set this
    /// back to the conversation, which takes someone off the deliverable they were
    /// inspecting; new work must not replace what you are reading. It still arrives as a
    /// preview inline in the conversation, which is how it asks to be looked at.
    private func stage(for row: SessionRow?) -> StageMode {
        workspace.presentation(for: row?.id).stage
    }

    /// The session the reader PICKED, which can be a subagent the daemon no longer lists.
    private var selectedRow: SessionRow? {
        guard let id = workspace.viewing else { return nil }
        return state?.row(id) ?? subagentRow(id: id)
    }

    /// A subagent opened from the block that started it, when the daemon lists
    /// no row for it (C4). The daemon publishes rows only for agents still in
    /// flight, but the transcript of a finished one is still on disk and the
    /// tool block still names it — so the pane builds the row from that block
    /// and reads the transcript the way it reads any session's last reply.
    private func subagentRow(id: SessionRow.ID) -> SessionRow? {
        guard let conversations = state?.conversations else { return nil }
        for conversation in conversations.values {
            guard let item = conversation.items.first(where: { $0.tool?.subagent?.id == id }) else {
                continue
            }
            return SessionRow(
                id: id,
                label: item.text.isEmpty ? id : item.text,
                backend: "claude",
                status: nil,
                at: nil,
                needsResponse: false,
                detail: nil,
                review: nil,
                paused: false,
                live: nil,
                active: false,
                snippet: nil,
                transcriptPath: item.tool?.subagent?.transcriptPath,
                voice: nil,
                prioritized: false,
                navSelected: false,
                parentSessionId: conversation.sessionId
            )
        }
        return nil
    }

    /// What the pane is showing: the reader's pick, else the session the voice is on, else
    /// the work. The chain itself lives in ConchDesign/Workspace.swift, where the overlay
    /// reads it too — one decision, not two that drift.
    private var focusedRow: SessionRow? {
        selectedRow ?? workspace.viewedRow(in: state)
    }

    private var selectedReview: ReviewItem? {
        // The pane's contract is "show the FOCUSED session's content" — and a
        // review is that session's content. Requiring an explicit selection
        // here (alone of all the pane's surfaces) meant the review you were
        // just pinged about was invisible when the window opened, until you
        // clicked the row that was already in front of you.
        let held = deliverables
        guard !held.isEmpty else { return nil }
        // The reader's pick while the session still holds it, else the newest — the rule is
        // shared, because the phone will answer this the same way (ConchDesign/Workspace).
        let shown = SessionPresentation.shown(
            in: held.map(\.id),
            picked: workspace.presentation(for: focusedRow?.id).selectedDeliverable
        )
        return held.first { $0.id == shown } ?? held.last
    }

    /// The session's working folder, when it has one worth opening.
    ///
    /// A session conch merely observes may report none, and a tree rooted at nothing is a
    /// promise the pane cannot keep — the same rule the deliverable pages already follow.
    private var workingFolder: String? {
        guard let row = focusedRow else { return nil }
        // The first folder its agent declared, else where it started; never the home folder itself: a session
        // started there has no project, and a tree of everything you own beside its first message read as broken
        // (the user, 2026-09-24). A session started in ~ that declared ~/Projects/X shows Files for X. With no folder and
        // no deliverable, the conversation takes the whole stage. The rule is ConchDesign's, where it is tested.
        return ConchWorkFolder.pick(cwd: row.cwd, workDirs: row.workDirs, home: NSHomeDirectory())
    }

    /// Is there anything to put in the work half at all?
    ///
    /// This used to be "is there a deliverable", which is why Cmd-2 and Cmd-3 did nothing in a
    /// session that had not filed one — even though its files were there the whole time. The
    /// Terminal button is not something to show there; the mirror is, while the debug view is on.
    private var hasWorkPane: Bool {
        selectedReview != nil || workingFolder != nil || focusedRow.map { terminalStrip(for: $0).showsMirror } == true
            || !browserTabs.isEmpty
    }

    /// The focused session's Workbench tabs, oldest first: live pages its agent opened (`WorkbenchStore`).
    private var browserTabs: [Workbench.Tab] {
        focusedRow.map { workbench.tabs(of: $0.id) } ?? []
    }

    /// The tab the browser pane shows: the reader's pick while it is open, else the newest (`Workbench.shown`).
    private var selectedBrowserTab: Workbench.Tab? {
        Workbench.shown(in: browserTabs, picked: workspace.presentation(for: focusedRow?.id).selectedBrowserTab)
    }

    /// A tab its agent just opened comes to the front of the work half when its session is the one in view; another
    /// session's arrives quietly on its row (`Workbench.front`). The stage stays where it is: only a press moves it. With
    /// Settings › Browser's "Bring the agent's tab forward" off, it arrives quietly in the strip, as another session's does.
    private func bringBrowserTabForward(_ arrival: WorkbenchStore.Arrival?) {
        guard let arrival, let row = focusedRow, let tab = Workbench.front(of: arrival.tabs, viewing: row.id) else { return }
        guard followsAgent || tab.openedByUser, !frontNeedsYou(for: row) else { return }
        workspace.show(browserTab: tab.id, for: row.id)
    }

    /// An agent's command in another of the session's browser tabs brings that tab forward only while the user is
    /// watching, not working: the session is the one in view, the Workdesk on screen shows another of its browser tabs
    /// or a deliverable, and he hasn't touched it for a few seconds; a deliverable just put in front of him keeps it
    /// for half a minute (`Workbench.follows`). Otherwise the tab gets its dot. The stage never moves: only a press
    /// does, or a tab that needs him (`summonAsk`). Settings › Browser can turn it off.
    private func followAgent(_ activity: WorkbenchStore.AgentActivity?) {
        guard let activity, let row = focusedRow else { return }
        guard Workbench.follows(
            activity.tab, viewing: row.id, front: workdeskFront(for: row), frontNeedsYou: frontNeedsYou(for: row),
            lastTouch: workbench.lastTouch, deliverableSince: deliverableSince(for: row), enabled: followsAgent, now: Date()
        ) else { return }
        workspace.show(browserTab: activity.tab.id, for: row.id)
    }

    /// The tab in front is one whose agent asked the user to act in it: his until he answers it.
    private func frontNeedsYou(for row: SessionRow) -> Bool {
        workdeskFront(for: row) != nil && workPane(for: row) == .browser && selectedBrowserTab?.ask != nil
    }

    /// Settings › Browser's "Bring the agent's tab forward" (`Workbench.followSettingKey`), on unless he turned it off.
    @AppStorage(Workbench.followSettingKey) private var followsAgent = true
    /// Asks already brought forward, by key: each comes forward once, so going back to what he was reading isn't undone.
    @State private var presentedAsks: Set<String> = []
    /// An ask waiting for the user to be quiet: the wait, and its tick, which asks again on the view as it is then.
    @State private var askRetry: Task<Void, Never>?
    @State private var askTick = 0
    /// The deliverable the Workdesk last put in front of the user, and when: filed, opened, or come back to.
    @State private var deliverableShownAt: ShownDeliverable?

    struct ShownDeliverable: Equatable {
        let row: String
        let id: String
        let at: Date
    }

    /// What the Workdesk has in front, for an agent's tab coming forward: nil while it is off screen (the conversation
    /// alone, or nothing to show).
    private func workdeskFront(for row: SessionRow) -> Workbench.Front? {
        guard hasWorkPane, stage(for: row) != .conversation else { return nil }
        switch workPane(for: row) {
        case .browser: return selectedBrowserTab.map { .browser($0.id) } ?? .place
        case .deliverable: return .deliverable
        case .files, .shell, .terminal: return .place
        }
    }

    /// When the deliverable in front was put there: its filing, or the user's opening it, whichever is later.
    private func deliverableSince(for row: SessionRow) -> Date? {
        guard let review = selectedReview else { return nil }
        let filed = review.reviewedAt.map { Date(timeIntervalSince1970: $0 / 1000) }
        let opened = deliverableShownAt.flatMap { $0.row == row.id && $0.id == review.id ? $0.at : nil }
        return [filed, opened].compactMap { $0 }.max()
    }

    /// The deliverable on screen, by session and id, or nil: when it changes to one, that one was just put in front.
    private var shownDeliverableKey: String? {
        guard let row = focusedRow, workdeskFront(for: row) == .deliverable, let review = selectedReview else { return nil }
        return "\(row.id)\n\(review.id)"
    }

    /// The session in view's tab that needs the user, by its ask: what `summonAsk` answers to.
    private var askSignature: String {
        let tab = Workbench.asking(in: browserTabs, session: focusedRow?.id)
        return "\(focusedRow?.id ?? "")\n\(tab?.askKey ?? "")"
    }

    /// A tab whose agent asked the user to act in it takes the stage, once: to the front of the Workdesk over whatever it
    /// shows, opening it beside the conversation when it is off screen. With his hand on the Workdesk (or, with it off
    /// screen, typing), it waits until he has been quiet a few seconds (`Workbench.summons`). Asked again on the session
    /// coming into view, so a request made while he was elsewhere comes forward when he gets there.
    private func summonAsk() {
        askRetry?.cancel()
        askRetry = nil
        presentedAsks.formIntersection(workbench.tabs.compactMap(\.askKey))
        guard let row = focusedRow, let tab = Workbench.asking(in: browserTabs, session: row.id), let key = tab.askKey,
              !presentedAsks.contains(key) else { return }
        switch Workbench.summons(tab, viewing: row.id, front: workdeskFront(for: row), lastTouch: workbench.lastTouch, lastTyped: workbench.lastTyped, now: Date()) {
        case .stay:
            // In front already: seen.
            presentedAsks.insert(key)
        case let .wait(until):
            askRetry = Task { @MainActor in
                try? await Task.sleep(nanoseconds: UInt64(max(0.05, until.timeIntervalSinceNow) * 1_000_000_000))
                guard !Task.isCancelled else { return }
                askTick &+= 1
            }
        case let .bringForward(opensStage):
            presentedAsks.insert(key)
            workspace.show(browserTab: tab.id, for: row.id)
            if opensStage { workspace.show(stage: .sideBySide, for: row.id) }
        }
    }

    /// Whether the user can open a tab of his own in a session: a session's, not a subagent's.
    private func opensBrowserTabs(_ row: SessionRow) -> Bool {
        row.parentSessionId == nil
    }

    /// The Workdesk's + (and New Browser Tab): a blank tab of the user's in this session, on the profile he picked last,
    /// shown in the Workdesk with its address field waiting. A press, so from the conversation alone it opens the
    /// Workdesk beside it, as ⌘2 does.
    private func openBrowserTab(for row: SessionRow) {
        let profile = WorkbenchNewTab.profile(among: workbench.profiles)
        Task { @MainActor in
            switch await workbench.openTab(sessionId: row.id, profile: profile) {
            case let .success(id):
                comparison = nil
                browserTabFailure = nil
                workspace.show(browserTab: id, for: row.id)
                if stage(for: row) == .conversation {
                    NotificationCenter.default.post(name: .setStage, object: StageMode.sideBySide)
                }
            case let .failure(failure):
                browserTabFailure = failure.words
            }
        }
    }

    /// Debug › Show Terminal Mirror, off by default (`ConchTerminalStrip`).
    @AppStorage(TerminalMirrorDebug.key) private var showTerminalMirror = false

    /// The Terminal button wherever the session has a terminal; the mirror beside it only while the debug view is on.
    private func terminalStrip(for row: SessionRow) -> ConchTerminalStrip {
        ConchTerminalStrip(hasTerminal: row.hasAgentTerminal, mirrorOn: showTerminalMirror)
    }

    /// The narrowest conversation column the composer card sits in rather than over the stage.
    private static let composerColumnMinimum: CGFloat = 360

    /// How much of a side-by-side stage the CONVERSATION gets.
    ///
    /// This reverses "two equal claims on the width, rather than a measured fraction". Half
    /// each was right while the two halves were interchangeable; they are not any more — a
    /// file tree and a terminal want width that a transcript does not, and which one needs it
    /// changes with what you are doing. The user asked to drag the centre divider to change
    /// how much width the left and right panels get.
    ///
    /// Bounded so neither half can be dragged away to nothing, and remembered like the
    /// sidebar's width rather than per session: it is a preference about how you read, not a
    /// fact about one conversation.
    @AppStorage("conch.splitFraction") private var storedSplitFraction = 0.5
    @State private var splitDrag: CGFloat = 0
    /// All the way to either edge, on purpose.
    ///
    /// Filling the stage stopped being a MODE: the way to see only the deliverable is to pull
    /// the conversation off the left of the divider, and the way back is to pull it out again.
    /// Clamping at 0.25 made the thing the user asked for impossible by construction. He noted
    /// there was no full view of a deliverable unless the conversation half was pulled down to
    /// nothing with the sidebar closed. The resizer keeps its 10 pt grab
    /// area at either end, so a half dragged to nothing can always be dragged back.
    private static let splitBounds: ClosedRange<Double> = 0...1

    private func splitFraction(in width: CGFloat) -> Double {
        guard width > 0 else { return storedSplitFraction }
        let dragged = storedSplitFraction + Double(splitDrag / width)
        return min(max(dragged, Self.splitBounds.lowerBound), Self.splitBounds.upperBound)
    }

    /// The divider, and the ten points either side of it that answer the pointer.
    ///
    /// A one-point target is a target you miss, so the hairline draws at 1 and the grab area
    /// is 10 — the same split the sidebar's resizer already uses.
    private func splitResizer(in width: CGFloat) -> some View {
        Rectangle()
            .fill(ConchPalette.divider)
            .frame(width: 1)
            .overlay(
                Rectangle()
                    .fill(Color.clear)
                    // 16 against a 1 pt line: the visible hairline stays hairline-thin, and
                    // only the invisible target grows. Same reasoning as the sidebar's, and the
                    // same ceiling — the transcript selects text right up to this edge.
                    .frame(width: 16)
                    .contentShape(Rectangle())
                    .onHover { inside in
                        if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
                    }
                    .gesture(
                        DragGesture(coordinateSpace: .global)
                            .onChanged { splitDrag = $0.translation.width }
                            .onEnded { _ in
                                storedSplitFraction = splitFraction(in: width)
                                splitDrag = 0
                            }
                    )
            )
            .accessibilityLabel("Resize the split between the conversation and the Workdesk")
    }

    /// More than one thing to choose between, so the strip is worth drawing.
    private func hasWorkTabs(for row: SessionRow) -> Bool {
        // A working folder is worth TWO: the files in it, and a shell running in it; the Terminal
        // button is one more, and the mirror another while the debug view is on. Artifacts count, not
        // filings: six versions of one page are one tab. A lone tab with older versions under it is
        // still drawn, or those versions could not be reached.
        let groups = deliverableGroups
        let places = (workingFolder == nil ? 0 : 2) + terminalStrip(for: row).places
        // A browser tab is always drawn: it is how the page is found, and closed, as a tab.
        return groups.count + places > 1 || groups.contains(where: \.hasOlderVersions) || !browserTabs.isEmpty
    }

    /// Which content the work half is on, never trusting the remembered choice blindly: a
    /// session that has been asked for its files and then loses its folder falls back to the
    /// deliverable rather than showing an empty tree.
    private func workPane(for row: SessionRow) -> WorkPane {
        let chosen = workspace.presentation(for: row.id).work
        if chosen == .browser, selectedBrowserTab != nil { return .browser }
        if chosen == .files, workingFolder != nil { return .files }
        // A shell needs somewhere to run as much as a tree needs somewhere to read.
        if chosen == .shell, workingFolder != nil { return .shell }
        // The mirror, only while the debug view is on and only where there is a terminal: never the
        // practice session, a closed Codex thread, a background job with no window, or a subagent. Off,
        // a session remembered on it opens on its other contents; the Terminal button is never a pane.
        let strip = terminalStrip(for: row)
        if chosen == .terminal, strip.showsMirror { return .terminal }
        if selectedReview != nil { return .deliverable }
        if workingFolder != nil { return .files }
        // A session with nothing else to show shows its browser.
        if !strip.showsMirror, selectedBrowserTab != nil { return .browser }
        return strip.showsMirror ? .terminal : .deliverable
    }

    /// What this session changed, resolved against its own folder.
    ///
    /// Read from the conversation the daemon published FOR THIS ROW, with the same session
    /// check the transcript uses: the daemon publishes one conversation at a time, and marking
    /// another session's edits on this session's tree would be a confident lie about work.
    private func changedFiles(for row: SessionRow) -> ConchFileChanges {
        row.changedFiles(in: state)
    }

    /// The work half's content: the files, or the deliverable.
    ///
    /// One builder called from both stages, so side-by-side and fill-the-stage cannot drift
    /// into showing different things.
    @ViewBuilder
    private func workContent(for row: SessionRow) -> some View {
        if workPane(for: row) == .browser, let tab = selectedBrowserTab, let page = workbench.page(for: tab.id) {
            // Keyed on the tab: each page is its own live web view, moved here while it is shown (`WorkbenchPane`).
            WorkbenchPane(
                page: page,
                store: workbench,
                tab: tab,
                agent: AgentBadge.name(for: row.backend),
                openInBrowser: { url in
                    fallbackLinkFailure = nil
                    store.openLink(url.absoluteString, cwd: row.cwd, rowId: row.id) { fallbackLinkFailure = $0 }
                },
                close: { workbench.close(tab.id) }
            )
            .id(tab.id)
            .onDisappear { if workbench.shown == tab.id { workbench.show(nil) } }
        } else if workPane(for: row) == .browser, let tab = selectedBrowserTab, workbench.asleep.contains(tab.id) {
            // Asleep (`WorkbenchStore.wake`): shown, it wakes, and the pane above takes its page.
            ConchPalette.surface
                .onAppear { workbench.wake(tab.id) }
                .id(tab.id)
        } else if workPane(for: row) == .files, let folder = workingFolder {
            WorkspaceFilesView(root: folder, rowID: row.id, changed: changedFiles(for: row))
        } else if workPane(for: row) == .shell, let folder = workingFolder {
            // Keyed on the session: a shell started in one session's folder must never be
            // handed to another because SwiftUI reused the view.
            ShellPaneView(cwd: folder).id(row.id)
        } else if workPane(for: row) == .terminal {
            // The mirror, a debug view. Keyed on the session too: one session's reads and picture
            // must never go on showing under another's name.
            AgentTerminalPaneView(row: row).id(row.id)
        } else if let compared = shownComparison(for: row) {
            DeliverableCompareView(
                versions: compared.versions,
                pair: compared.pair,
                mode: comparison?.mode,
                changed: changedFiles(for: row),
                onPick: { comparison?.pair = $0 },
                onMode: { comparison?.mode = $0 },
                onOpenInPlace: { item in
                    guard let link = item.link else { return }
                    fallbackLinkFailure = nil
                    store.openLink(link, cwd: row.cwd, rowId: row.id) { fallbackLinkFailure = $0 }
                },
                onClose: { comparison = nil }
            )
        } else if let selectedReview {
            InlineReviewView(
                item: selectedReview,
                onOpenInPlace: openDeliverableInPlace,
                liveAddress: $deliverableAddress,
                // A folder deliverable's tree marks what this session changed, as the Files tab does.
                changed: changedFiles(for: row),
                // Only where the session holds another version of it: a lone deliverable's pane is unchanged.
                onCompare: VersionCompare.defaultPair(in: versions(of: selectedReview.id), from: selectedReview.id)
                    .map { pair in { startComparing(pair, in: row) } }
            )
            // Only the WEB pane publishes an address, but this state belongs to the pane, which
            // outlives the deliverable it was showing. So opening a web deliverable and then
            // switching to an image left the last URL sitting here, and the arrow opened that
            // instead of the image. The user reported it sometimes opened the browser at
            // something other than what he was looking at.
            //
            // Both hooks, because they cover different routes back: `onChange` for switching
            // between deliverable tabs, `onAppear` for returning from the Files, Shell or Mirror tab,
            // where this view was gone and onChange never fires.
            .onChange(of: selectedReview.id) { _, _ in deliverableAddress = nil }
            .onAppear { deliverableAddress = nil }
            // Where a click gives the review pane the keyboard, for ↵ to approve (DashboardInputMonitor).
            .background(ReviewPaneProbe())
        }
    }

    /// Every deliverable the focused session is still holding, oldest first: one tab each.
    /// A daemon too old to send them all yields the single newest, which is today's behaviour.
    private var deliverables: [ReviewItem] {
        guard let row = focusedRow else { return [] }
        let held = row.reviews ?? row.review.map { [$0] } ?? []
        return held.map { ReviewItem(row: row, review: $0) }
    }

    /// The same deliverables as ARTIFACTS: every filing of one link is a version of one thing.
    /// The rule is shared and tested in ConchDesign/Workspace, not decided here.
    private var deliverableGroups: [DeliverableGroup] {
        DeliverableGroups.grouped(deliverables.map { DeliverableVersion(id: $0.id, link: $0.link, artifact: $0.artifact) })
    }

    /// Every version held of the artifact `id` is a version of, newest first; empty when it isn't held.
    private func versions(of id: String) -> [String] {
        deliverableGroups.first { $0.versions.contains(id) }?.versions ?? []
    }

    /// The comparison on screen for this session: both versions still held, else none — a version taken off, or dropped
    /// past the daemon's cap, ends it rather than leaving half a comparison (`VersionCompare.resolve`).
    private func shownComparison(for row: SessionRow) -> (pair: VersionPair, versions: [ReviewItem])? {
        guard let comparison, comparison.rowID == row.id else { return nil }
        let held = versions(of: comparison.pair.after)
        guard let pair = VersionCompare.resolve(comparison.pair, in: held) else { return nil }
        let byID = Dictionary(deliverables.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        return (pair, held.compactMap { byID[$0] })
    }

    /// Put two versions in the pane. The tab stands for the after, so the strip still says which artifact this is; both
    /// are on screen, so both are looked at, by the same rule a tab's click marks one (`markReviewViewed`).
    private func startComparing(_ pair: VersionPair, in row: SessionRow) {
        workspace.show(work: .deliverable, for: row.id)
        workspace.select(deliverable: pair.after, for: row.id)
        comparison = DeliverableComparison(rowID: row.id, pair: pair)
        guard state?.features?.viewedState != nil else { return }
        for item in deliverables where (item.id == pair.before || item.id == pair.after) && item.viewedAt == nil {
            store.markReviewViewed(sessionId: row.id, review: item.id)
        }
    }

    private var watchesTranscriptForRow: SessionRow? {
        // A row keyed per window (`<id>#<pid>`) shares its transcript with
        // another window, and only the daemon can tell whose branch is whose
        // (A8). Reading the file here would show whichever wrote last, so
        // such a row shows its own snippet until the daemon's stack arrives.
        selectedReview == nil && !isFocusedSessionLive && focusedRow?.id.contains("#") != true
            ? focusedRow
            : nil
    }

    /// Is the session in front of the reader the one the voice is on? They are allowed to
    /// differ: that is what dictating to one session while reading another looks like.
    private var isFocusedSessionLive: Bool {
        workspace.isAddressed(focusedRow, in: state)
    }

    private var document: ConversationDocument {
        ConversationDocument(
            state: state,
            targetRow: focusedRow,
            isTargetLive: isFocusedSessionLive,
            staticContent: transcriptContent.content(for: focusedRow)
        )
    }

    /// The deliverable, handed to whatever actually owns it.
    ///
    /// Direction, 2026-09-19: "Full screen means the deliverable's own home, not conch's."
    /// The old third page filled the conch window, which is not leaving the app — it just
    /// made conch bigger. This opens the browser for a URL and the file's own app for a file
    /// (`openLink` resolves both, and checks a file is reachable before LaunchServices can
    /// put up a dialog of its own), and leaves the pane exactly where it was, so what you
    /// were reading is still behind it.
    ///
    /// Reuses the conversation's failure line rather than inventing a second one.
    private func openDeliverableInPlace() {
        guard let review = selectedReview, let link = review.link else { return }
        fallbackLinkFailure = nil
        // Where the pane is, falling back to what was filed for a deliverable that cannot browse.
        let target = deliverableAddress ?? link
        store.openLink(target, cwd: focusedRow?.cwd, rowId: focusedRow?.id) { fallbackLinkFailure = $0 }
    }

    /// The result ✓ Approve and ↵ would approve: the deliverable on screen, from a daemon that can approve (it publishes
    /// `seaGlass`), whose agent asked for your yes (`asksApproval`), not yet approved.
    private var shownResult: ReviewApprovals.Target? {
        guard let row = focusedRow, let review = selectedReview,
              stage(for: row) != .conversation, workPane(for: row) == .deliverable else { return nil }
        return ReviewApprovals.Target(sessionId: row.id, reviewId: review.id)
    }

    private var approvalTarget: ReviewApprovals.Target? {
        guard let shown = shownResult, state?.seaGlass != nil, selectedReview?.asksApproval == true,
              selectedReview?.approvedAt == nil else { return nil }
        return shown
    }

    private var note: String? {
        switch state?.live.state {
        case "speaking":
            // Esc, which works with the message box focused; space never reached here while it was (2026-10-08).
            return "esc to stop reading"
        case "listening", "recording":
            // "pause to send" meant a pause in your SPEECH, but conch also has
            // a pause mode, so it read as a control — the user said he didn't
            // know what "pause to send" meant.
            return "stop talking to send · space to cancel · say \"send\" to submit now"
        case "transcribing":
            return "transcribing…"
        default:
            return nil
        }
    }

    var body: some View {
        Group {
            if let reviewRow = focusedRow, hasWorkPane, stage(for: reviewRow) != .conversation {
                VStack(spacing: 0) {
                    sessionBar(for: reviewRow)
                    toolsNotice(for: reviewRow)

                    Rectangle()
                        .fill(ConchPalette.divider)
                        .frame(height: 1)

                    if hasWorkTabs(for: reviewRow) {
                        deliverableTabs(for: reviewRow)
                            .background(WorkdeskTouchArea(store: workbench))

                        Rectangle()
                            .fill(ConchPalette.divider)
                            .frame(height: 1)
                    }

                    if stage(for: reviewRow) == .sideBySide {
                        // OVER the split, the way the conversation page floats it over the
                        // transcript (#334). As a sibling under the HStack it took its own height
                        // off both halves and cut the transcript at its top edge — the user
                        // reported the input panel still left a cut-off blank space in the panels
                        // view, though it had been fixed in the conversation view.
                        //
                        // The room goes to the conversation half alone, through `bottomInset`:
                        // that is the half that can scroll under the card. The work half cannot —
                        // a terminal's prompt and a page's last lines sit on its bottom edge, and
                        // there is no inset to hand a web view or a PDF — so it ends above the
                        // card, as it did. The card stays centred on the stage rather than on the
                        // conversation column: the split reaches 0, and a card that followed the
                        // column would leave with it on the very page a deliverable is answered from.
                        //
                        // Unless the conversation column has room for the card: then the card
                        // sits over the conversation alone and the work half runs to the bottom
                        // edge. Ending the work above a centred card left a blank band across
                        // the deliverable — the user reported the bug of the prompt bar cutting
                        // off the review pane's content had come back (2026-09-24).
                        //
                        // A dragged fraction, not half each. The conversation is sized and the
                        // work takes the rest, so the two cannot disagree about the total by a
                        // rounding point and leave a seam.
                        GeometryReader { split in
                            let conversationWidth = max(0, split.size.width * splitFraction(in: split.size.width))
                            let cardOverConversation = conversationWidth >= Self.composerColumnMinimum
                            ZStack(alignment: .bottom) {
                                HStack(spacing: 0) {
                                    ZStack(alignment: .bottom) {
                                        conversationBody(for: reviewRow)
                                        if cardOverConversation {
                                            floatingComposer(for: reviewRow)
                                        }
                                    }
                                    .frame(width: conversationWidth)

                                    splitResizer(in: split.size.width)

                                    // The user's hand anywhere in it, not under the card, keeps an agent's tab from
                                    // taking it (`WorkbenchStore.watch`).
                                    workContent(for: reviewRow)
                                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                                        .background(WorkdeskTouchArea(store: workbench))
                                        .padding(.bottom, cardOverConversation ? 0 : composerHeight)
                                }

                                if !cardOverConversation {
                                    floatingComposer(for: reviewRow)
                                }
                            }
                        }
                    } else {
                        workContent(for: reviewRow)
                            .background(WorkdeskTouchArea(store: workbench))

                        Spacer(minLength: 0)

                        floatingComposer(for: reviewRow)
                    }
                }
            } else {
                VStack(spacing: 0) {
                    if let row = focusedRow {
                        sessionBar(for: row)

                        // §3: only once the transcript has scrolled. A rule under a header
                        // with nothing above it is just a line. The deliverable pages keep
                        // theirs unconditionally — there a pane IS open, which is the spec's
                        // other reason for drawing it. So does the tools line: the header has a
                        // second line then, and the rule says where the header ends.
                        if showsToolsNotice(row) {
                            toolsNotice(for: row)
                            Rectangle()
                                .fill(ConchPalette.divider)
                                .frame(height: 1)
                        } else if transcriptScrolled {
                            Rectangle()
                                .fill(ConchPalette.divider)
                                .frame(height: 1)
                        }
                    }

                    // Typing belongs where you are reading. Putting the composer
                    // here rather than in a separate panel means the reply you
                    // are answering is directly above the field you answer in.
                    // A subagent has no pane of its own to type into (C4).
                    //
                    // OVER the transcript rather than above it: the card is narrower than the
                    // pane, so the text either side of it stays readable and the rule across
                    // its top reads as the page continuing behind it rather than stopping at
                    // it. The user asked to see the content wherever the input box doesn't
                    // cover it. The room it needs is handed to the stack as
                    // `bottomInset`, so nothing is hidden — it is scrolled past, not cut off.
                    ZStack(alignment: .bottom) {
                        conversationBody(for: focusedRow)

                        if let row = focusedRow, row.parentSessionId == nil {
                            floatingComposer(for: row)
                        }
                    }
                }
            }
        }
        // §4: the stage's pages are a big view changing shape, so they move on `morph`
        // (bounce 0.12, response 0.46). They did not move at all before — the deliverable
        // replaced the conversation between one frame and the next.
        .animation(ConchMotion.morph.animation(reduceMotion: reduceMotion), value: stage(for: focusedRow))
        // Inside the stage panel, so it paints the panel's surface. Painting the window ground
        // here covered the panel's own fill: right shape, wrong colour.
        .background(ConchPalette.surface)
        .onReceive(NotificationCenter.default.publisher(for: .setStage)) { note in
            // Only where there is somewhere to go: with no deliverable filed, side by side is
            // a promise the pane cannot keep — the same reason the perspective bar draws
            // nothing until there is one.
            guard let mode = note.object as? StageMode, let row = focusedRow else { return }
            guard mode == .conversation || hasWorkPane else { return }
            workspace.show(stage: mode, for: row.id)
        }
        .onReceive(NotificationCenter.default.publisher(for: .openDeliverableInPlace)) { _ in
            openDeliverableInPlace()
        }
        .onChange(of: workbench.arrival) { _, arrival in bringBrowserTabForward(arrival) }
        .onChange(of: workbench.agentActivity) { _, activity in followAgent(activity) }
        // A tab that needs the user, asked for while its session is in view or found when it comes into view.
        .onChange(of: askSignature, initial: true) { _, _ in summonAsk() }
        .onChange(of: askTick) { _, _ in summonAsk() }
        // A deliverable put in front of him, by its filing or his opening it: an agent's browsing leaves it be a while.
        .onChange(of: shownDeliverableKey, initial: true) { _, key in
            guard let key else { return }
            let parts = key.components(separatedBy: "\n")
            deliverableShownAt = ShownDeliverable(row: parts[0], id: parts.count > 1 ? parts[1] : "", at: Date())
        }
        .onDisappear { askRetry?.cancel() }
        // Under the session bar (52 tall) and its tools line when it has one, over whichever page the stage is on.
        .overlay(alignment: .top) {
            LinkFailureLine(message: $browserTabFailure)
                .padding(.top, 60 + (showsToolsNotice(focusedRow) ? SessionToolsNotice.height : 0))
                .padding(.horizontal, 14)
        }
        // What ↵ approves, while the review pane has the keyboard (ContentView, `ReviewApproval.returnKey`).
        .onChange(of: approvalTarget, initial: true) { _, target in
            approvals.approvable = target
        }
        // The lagoon in its place: no review pane, nothing for ↵ to approve.
        .onDisappear { approvals.approvable = nil }
        .task(id: TranscriptWatchID(row: watchesTranscriptForRow)) {
            await transcriptContent.monitor(row: watchesTranscriptForRow)
        }
        .onChange(of: state?.live.dictated?.id) { _, _ in
            // Spoken words land in the composer, added to whatever was typed.
            // Keyed on the dictation's id for the same reason the review above
            // is keyed on identity: the daemon republishes constantly, and
            // anything keyed on the TEXT would re-append it every frame.
            //
            // Delivered to the session that ASKED, never to whatever is focused
            // now. Transcription takes seconds; a person who starts dictating
            // to one session and clicks another while it runs was addressing
            // the first one, and putting the words in the second is worse than
            // losing them.
            composerDrafts.apply(state?.live.dictated)
        }
        .alert(
            "Close \(sessionPendingClose?.label ?? "session")?",
            isPresented: Binding(
                get: { sessionPendingClose != nil },
                set: { if !$0 { sessionPendingClose = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) {
                sessionPendingClose = nil
            }
            Button("Close Session", role: .destructive) {
                guard let row = sessionPendingClose else { return }
                sessionPendingClose = nil
                store.closeSession(row)
            }
        } message: {
            Text("conch will ask the agent to exit cleanly. Its transcript stays available to resume later.")
        }
        .alert(
            "Restart \(sessionPendingRestart?.label ?? "session")?",
            isPresented: Binding(
                get: { sessionPendingRestart != nil },
                set: { if !$0 { sessionPendingRestart = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) {
                sessionPendingRestart = nil
            }
            Button("Restart") {
                guard let row = sessionPendingRestart else { return }
                sessionPendingRestart = nil
                store.closeSession(row, restart: true)
            }
        } message: {
            Text(SessionRestartWords.confirmation)
        }
        .sheet(item: $inspectingSession) { row in
            CapabilityInspectorSheet(row: row, expandAll: debugExpandInspector) {
                inspectingSession = nil
                debugExpandInspector = false
            }
        }
        .onChange(of: debugInspectRequest) { _, wanted in
            guard let wanted else { return }
            store.debugInspectRequest = nil
            // A trailing "!" asks for every row open — a capture proving what
            // the detail renders, not a state any click can reach.
            let expand = wanted.hasSuffix("!")
            debugExpandInspector = expand
            let target = expand ? String(wanted.dropLast()) : wanted
            let rows = store.state?.rows ?? []
            inspectingSession = target.isEmpty
                ? selectedRow ?? rows.first
                : rows.first { $0.id == target || $0.id.hasPrefix(target) || $0.label == target }
        }
    }

    /// Whether the session's header has the tools line under it: a top-level session whose conch MCP server can't get
    /// conch's current tools (`rows[].toolsStale`).
    private func showsToolsNotice(_ row: SessionRow?) -> Bool {
        guard let row else { return false }
        return row.parentSessionId == nil && row.toolsStale != nil
    }

    /// "conch's tools are out of date · missing the browser tools, fork and Atlas pages", with Restart, under the header
    /// (ConchDesign `SessionToolsNotice`). Restart is the session menu's Restart session: it keeps the conversation.
    @ViewBuilder
    private func toolsNotice(for row: SessionRow) -> some View {
        if showsToolsNotice(row), let stale = row.toolsStale {
            SessionToolsNotice(
                stale,
                isRestarting: rowMessages[row.id] == StateStore.restartingMessage,
                restart: row.canRestart ? { restartForTools(row) } : nil
            )
        }
    }

    /// At once for an idle session: its turn is over and nothing of it is running, so a restart loses nothing, and the
    /// line already says it keeps the conversation. A session at work (or waiting on its agents, or on an answer) gets
    /// the session menu's confirmation first, because a turn in progress stops.
    private func restartForTools(_ row: SessionRow) {
        if row.isIdleForRestart {
            store.closeSession(row, restart: true)
        } else {
            sessionPendingRestart = row
        }
    }

    private func sessionTitle(_ row: SessionRow) -> some View {
        Text(row.label)
            // `.ttl{font:600 14px;letter-spacing:-.01em}` — it was 12.5 medium, a size the
            // header's own meta text could match. This is the line that says what you are
            // looking at, so it outranks everything beside it.
            .font(ConchTypography.font(size: 14, weight: .semibold))
            .tracking(-0.14)
            .foregroundStyle(ConchPalette.textPrimary)
            .lineLimit(1)
            .truncationMode(.middle)
    }

    /// Close lives behind the least accidental control in the pane, while the
    /// identity and context pressure remain visible without interaction.
    private func sessionBar(for row: SessionRow) -> some View {
        HStack(spacing: 8) {
            // The way back from a subagent to the session it runs inside (C4).
            if let parentID = row.parentSessionId,
               let parent = state?.rows.first(where: { $0.id == parentID }) {
                Button { onSelectSession(parent) } label: {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ConchPalette.textDim)
                        .frame(width: 20, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Back to \(parent.label)")
                .accessibilityLabel("Back to \(parent.label)")
            }

            if let location = row.location {
                Button { store.openSessionLocation(row) } label: { sessionTitle(row) }
                    .buttonStyle(.plain)
                    .help(location.help)
                    .accessibilityLabel("\(location.label): \(row.label)")
            } else {
                sessionTitle(row)
            }

            if let location = row.location {
                Button { store.openSessionLocation(row) } label: {
                    Image(systemName: location.symbol)
                        .font(.system(size: 12))
                        .frame(width: 26, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(ConchPalette.textDim)
                .help(location.help)
                .accessibilityLabel("\(location.label): \(row.label)")
            }

            AgentBadge(backend: row.backend)
            if let account = row.accountLabel {
                Text(account)
                    .font(ConchTypography.font(size: 11))
                    .foregroundStyle(ConchPalette.textDim)
                    .lineLimit(1)
                    .help("Account: \(account)")
            }

            // What it runs, and a menu to change model or effort for this session only
            // (src/session-settings.ts). Not on a subagent, which runs inside its parent.
            if row.parentSessionId == nil, row.backend != "conch" {
                SessionSettingsHeaderControl(
                    row: row,
                    catalog: state?.sessionSettings?.agent(row.backend, accountId: row.claudeAccountId ?? row.codexAccountId),
                    canChange: state?.features?.sessionSettings != nil && row.revealable && row.noTerminal == nil,
                    onPick: { store.setSessionSettings(id: row.id, pick: $0) }
                )
            }

            Spacer(minLength: 8)

            if let context = row.context, context.limitTokens > 0 {
                SessionContextMeter(context: context)
                    .fixedSize(horizontal: true, vertical: false)
            }

            // The view switch, and only when there is a deliverable (§3). With nothing on
            // the other side the control is a promise the header cannot keep.
            //
            // Icons alone here, where the bar below could afford words: labelled segments
            // measure far too wide for a header whose job is the title. The old lone-control
            // worry does not apply to a track where the selected position is filled — you can
            // see where you are without decoding anything, which was the actual point.
            //
            // TWO positions now, not three. Filling the conch window was never leaving it, so
            // it stopped being a page you switch to and became an arrow on the deliverable
            // itself. Chat and panel are the in-app toggles; the third door leads OUT.
            if hasWorkPane {
                // `.seg{padding:2px;border-radius:8px;background:var(--fill);gap:1px;margin-right:4px}`.
                // Loose buttons read as unrelated controls; one track with the selected
                // position filled reads as one control that knows where it is.
                HStack(spacing: 1) {
                    PerspectiveOption(
                        label: "Conversation",
                        symbol: "text.bubble",
                        isSelected: stage(for: row) == .conversation,
                        help: "The exchange that produced it (⌘1)",
                        action: { workspace.show(stage: .conversation, for: row.id) }
                    )
                    PerspectiveOption(
                        label: "Side by side",
                        symbol: "rectangle.split.2x1",
                        isSelected: stage(for: row) == .sideBySide,
                        help: "The Workdesk and the conversation together (⌘2)",
                        action: { workspace.show(stage: .sideBySide, for: row.id) }
                    )
                }
                .padding(2)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(ConchPalette.fill)
                )
                .padding(.trailing, 4)
            }

            // ✓ Approve (2026-10-05, the user's decision): marks the result on screen done. It leaves Ready for you
            // everywhere and earns a piece of sea glass. Later that day, after using it (the user didn't see the point
            // of the button and suggested showing it only when the agent flags in the review that it wants his
            // approval): only a result whose agent asked has one, it reads "✓ <the agent's label>" (else "✓ Approve"),
            // and the agent is sent `Approved: <label>.` once the 10 s undo window closes. With no request there is no
            // button: the result leaves Ready for you by being looked at. After the track, styled as one; "✓" alone
            // when the bar is narrow. ↵ does the same from the review pane, and ⌘Z takes it back for ten seconds.
            approveControl

            // A subagent is not a session: nothing to inspect, no process to
            // close (C4).
            if row.parentSessionId == nil {
                Menu {
                    Button("What this session carries…") {
                        inspectingSession = row
                    }
                    // A browser tab of the user's own in its Workdesk, to sign in or to watch its agents browse: the
                    // strip's +, reachable from the conversation too.
                    Button("New Browser Tab") {
                        openBrowserTab(for: row)
                    }
                    .disabled(!opensBrowserTabs(row))
                    Divider()
                    // Picks up an updated Claude Code or Codex without retyping the command.
                    Button("Restart session…") {
                        sessionPendingRestart = row
                    }
                    .disabled(row.noTerminal != nil)
                    // The same conversation again beside this one, holding its deliverables; this one keeps running.
                    Button("Fork session") {
                        store.forkSession(row)
                    }
                    .disabled(!row.canFork)
                    Button("Close session…", role: .destructive) {
                        sessionPendingClose = row
                    }
                    // Close is a clean exit typed into the terminal, or
                    // `claude stop` for a background job, which needs none.
                    .disabled(row.noTerminal != nil && !row.attachable)
                } label: {
                    // The same `.ib` as the controls opposite it: 28 square at radius 7. It
                    // was 28x26 — two points shorter than its siblings — and the only icon
                    // button in the header that never answered the pointer at all.
                    Image(systemName: "ellipsis")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(isHoveringActions ? ConchPalette.textPrimary : ConchPalette.textDim)
                        .frame(width: 28, height: 28)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(isHoveringActions ? ConchPalette.hover : .clear)
                        )
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .onHover { isHoveringActions = $0 }
                .help("Session actions")
                .accessibilityLabel("Actions for \(row.label)")
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        // §3: the header is 52 tall. It had been 36, which is a toolbar's height — fine for a
        // strip of buttons, mean for the line that names what you are looking at and now also
        // carries the view switch.
        .frame(height: 52)
        .background(
            GeometryReader { proxy in
                Color.clear
                    .onAppear { sessionBarWidth = proxy.size.width }
                    .onChange(of: proxy.size.width) { _, width in sessionBarWidth = width }
            }
        )
        .background(ConchPalette.surface)
    }

    @ViewBuilder
    private var approveControl: some View {
        let control = ReviewApproval.control(
            showing: shownResult != nil,
            daemonCanApprove: state?.seaGlass != nil,
            asksApproval: selectedReview?.asksApproval == true,
            approvedAt: selectedReview?.approvedAt,
            confirming: shownResult != nil && approvals.confirming == shownResult
        )
        if control != .hidden, let shown = shownResult {
            ApproveButton(
                control: control,
                approvalLabel: selectedReview?.approvalLabel,
                compact: ReviewApproval.isCompact(headerWidth: sessionBarWidth),
                action: { approvals.approve(shown, store: store) }
            )
            .padding(2)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(ConchPalette.fill)
            )
            .padding(.trailing, 4)
            .transition(.opacity)
        }
    }

    /// One tab per ARTIFACT the session holds, oldest first, so a new one arrives on the right
    /// and what you have already reviewed stays where you left it. Drawn only when there is more
    /// than one: with a single deliverable this pane is exactly what it always was.
    ///
    /// Per artifact, not per filing. Measured on 2026-09-20: one session held six deliverables
    /// with one link between them — six tabs for one page, each republish a competing tab. Now
    /// the filings of one link are one tab standing for its newest, with the older ones a menu
    /// away, and every tab carries its age so old and new are told apart at a glance. The
    /// grouping rule is `DeliverableGroups` (ConchDesign/Workspace), where it is tested.
    private func deliverableTabs(for row: SessionRow) -> some View {
        let held = deliverables
        let byID = Dictionary(held.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let picked = workspace.presentation(for: row.id).selectedDeliverable
        // Nothing is the shown deliverable while the files are up, or two tabs would read as
        // selected at once.
        let shown = workPane(for: row) == .deliverable ? selectedReview?.id : nil
        // The ages tick on the ledger's own clock, ten seconds, for the same reason: "3h" is
        // a claim about now, and a tab left open all afternoon must not still say "2m". The same
        // clock, too (`PeriodicClock`): under a timeline every frame of any animation in the window
        // dirtied the strip.
        return PeriodicClock(every: 10) { now in
            HStack(spacing: 2) {
                // The working folder LEADS, and is pinned outside the scroller.
                //
                // It is not one of the outputs, competing for room with however many there are:
                // it is the place the session works in, so its position must not drift as
                // deliverables accumulate. Found by looking rather than by reasoning — a session
                // holding six deliverables filled this strip edge to edge and pushed the folder
                // clean off the right of the pane, where nothing could reach it.
                if workingFolder != nil {
                    FilesTab(
                        isSelected: workPane(for: row) == .files,
                        action: { workspace.show(work: .files, for: row.id) }
                    )

                    ShellTab(
                        isSelected: workPane(for: row) == .shell,
                        action: { workspace.show(work: .shell, for: row.id) }
                    )
                }

                // The agent's own terminal: a button that brings it forward, only where it has one. It
                // changes no pane and reads nothing. Option on it opens the mirror, the debug view.
                let strip = terminalStrip(for: row)
                if strip.showsButton {
                    TerminalButton {
                        switch strip.press(option: NSEvent.modifierFlags.contains(.option)) {
                        case .reveal:
                            store.openAgentTerminal(row)
                        case .openMirror:
                            showTerminalMirror = true
                            TerminalMirrorAsk.mirrorOpened()
                            workspace.show(work: .terminal, for: row.id)
                        }
                    }
                }

                // The mirror: Debug › Show Terminal Mirror only.
                if strip.showsMirror {
                    TerminalMirrorTab(
                        isSelected: workPane(for: row) == .terminal,
                        action: {
                            TerminalMirrorAsk.mirrorOpened()
                            workspace.show(work: .terminal, for: row.id)
                        }
                    )
                }

                if workingFolder != nil || strip.showsButton, !held.isEmpty || !browserTabs.isEmpty {
                    // The place, and the work that came out of it, are different kinds of
                    // thing. A hairline says so without a word.
                    Rectangle()
                        .fill(ConchPalette.divider)
                        .frame(width: 1, height: 14)
                        .padding(.horizontal, 2)
                }

                // The filed work scrolls, because there can be any number of it. It used to be a
                // plain row that simply ran out of pane: the sixth tab reached the edge and
                // everything after it was laid out where no one could see or click it.
                //
                // ConchDesign's `WorkdeskTabRun`: an edge with more beyond it fades, the tab shown is kept in view
                // (one just opened included), and the + ends the run outside the scroll, a fixed gutter on, as a
                // browser's is, so however many tabs there are it is never scrolled away or run into (2026-10-16:
                // a full strip cut its last tab mid-letter against the +).
                let shownTab = workPane(for: row) == .browser ? selectedBrowserTab?.id : nil
                let shownGroup = shown.flatMap { id in deliverableGroups.first { $0.versions.contains(id) }?.id }
                // Pages and filed work in one line, what an agent last touched at the right end (`Workdesk.run`), and
                // held as it is while the pointer is in it, so no tab moves out from under a click.
                let liveRun = Workdesk.run(tabs: browserTabs, groups: deliverableGroups) { byID[$0.newest]?.reviewedAt }
                let run = Workdesk.held(liveRun, order: heldRun)
                WorkdeskTabRun(
                    shown: shownTab.map { AnyHashable("browser:" + $0) } ?? shownGroup.map { AnyHashable("deliverable:" + $0) },
                    // A tab that needs the user is scrolled into view, shown or not (2026-10-18: he missed one because
                    // it was all the way on the left).
                    attention: Workbench.asking(in: browserTabs, session: row.id).map { AnyHashable("browser:" + $0.id) },
                    newest: liveRun.last.map { Workdesk.RunEnd(id: $0.id, at: $0.agentAt) },
                    hovering: { heldRun = $0 ? run.map(\.id) : nil },
                    newTab: opensBrowserTabs(row) ? { openBrowserTab(for: row) } : nil
                ) {
                    ForEach(run) { entry in
                        switch entry {
                        // The live pages, the agent's and the user's own, as tabs among its work (2026-10-09: the user
                        // asked for agents' pages to be tabs in the deliverables pane, like the deliverables).
                        // An agent at work in one says so; one it acted in unseen has a dot; one asleep is quieter
                        // (ConchDesign `WorkbenchTabButton`), and wakes as it is pressed.
                        case let .browser(tab):
                            WorkbenchTabButton(
                                tab: tab,
                                isSelected: tab.id == shownTab,
                                agentWorking: workbench.working[tab.id] != nil,
                                hasActivity: Workbench.showsActivity(tab.id, actedIn: workbench.actedIn, shown: shownTab),
                                isAsleep: workbench.asleep.contains(tab.id),
                                open: {
                                    workbench.touched()
                                    workbench.wake(tab.id)
                                    comparison = nil
                                    workspace.show(browserTab: tab.id, for: row.id)
                                },
                                close: { workbench.close(tab.id) }
                            )
                            .workdeskTab(entry.id)
                        case let .deliverable(group, _):
                            let versions = group.versions.compactMap { byID[$0] }
                            DeliverableTab(
                                versions: versions,
                                current: byID[group.shown(picked: picked)] ?? versions[0],
                                isSelected: shown.map(group.versions.contains) ?? false,
                                now: now,
                                open: { item in
                                    // A version opened from the strip is a look at that one: any comparison ends.
                                    comparison = nil
                                    workspace.show(work: .deliverable, for: row.id)
                                    workspace.select(deliverable: item.id, for: row.id)
                                    // Looking at it is what marks it, and only the daemon's copy
                                    // makes that survive a relaunch and reach the phone. The
                                    // version actually opened is the one marked — never the whole
                                    // group — so `markReviewViewed`'s rules hold as they are: no
                                    // restamping, and no id the session does not hold.
                                    if item.viewedAt == nil, state?.features?.viewedState != nil {
                                        store.markReviewViewed(sessionId: row.id, review: item.id)
                                    }
                                },
                                // The whole artifact, every version: the tab is the artifact. The
                                // group's id is the daemon's artifact, which is what it removes by.
                                // Only a daemon that can remove one is offered the item.
                                remove: (state?.features?.deliverables ?? 0) >= 2
                                    ? { store.removeDeliverable(sessionId: row.id, artifact: group.id) }
                                    : nil,
                                compare: { pair in startComparing(pair, in: row) },
                                cwd: row.cwd,
                                revealInFinder: { path in
                                    store.openLink(path, cwd: row.cwd, rowId: row.id, reveal: true, onFailure: { _ in })
                                }
                            )
                            .workdeskTab(entry.id)
                        }
                    }
                }
                .animation(.easeOut(duration: 0.22), value: run.map(\.id))
            }
            // The strip is the Workdesk's, one item a tab (ConchDesign `Workdesk`), and says so to VoiceOver.
            .accessibilityElement(children: .contain)
            .accessibilityLabel(Workdesk.name)
            // 6 in, so the first tab's mark starts on the pane's left axis, 15 points in: where the session's name above it
            // starts (14.5), and a page's globe and the Workbench's back arrow below it. At 8 it started 2.5 points right
            // of the name. The right keeps 8, the header's, but for the +: its 24-point square 6 in puts its centre 18
            // from the edge, on the Workbench bar's close button below it.
            .padding(.leading, 6)
            .padding(.trailing, opensBrowserTabs(row) ? 6 : 8)
            .padding(.vertical, 5)
        }
    }

    /// The exchange itself, drawn the same way wherever it appears.
    ///
    /// Side by side shows this and the deliverable at once (§3), so it cannot be a second,
    /// smaller rendering of the conversation — two renderings of one exchange is how they
    /// drift apart. The deliverable page used to keep exactly that: a bounded strip of the
    /// old single-reply document, which side by side now replaces properly.
    @ViewBuilder
    private func conversationBody(for row: SessionRow?) -> some View {
        // The stack when the daemon has one FOR THIS SESSION, and
        // the old single-reply document otherwise. The session check
        // is not paranoia: the daemon publishes one conversation at
        // a time, so without it, focusing a second session would
        // show it the first one's messages under its own name.
        // Look up THIS row's conversation. The daemon publishes
        // one per visible session precisely so the app never has to
        // agree with it about which session is "showing" — the
        // terminal dashboard holds its own cursor, and every attempt
        // to reconcile them left the stack silently falling back.
        //
        // And when the daemon has none for this session, still the stack, drawn from the record
        // (`ConversationSource`). The daemon publishes the busiest eight sessions' windows, so the
        // one in front of you can have none while its record holds every message — and the old
        // document's sentence for that was "Nothing from … yet" (2026-09-28: the user reported it
        // said nothing was there with a whole conversation in the terminal). The document is
        // only for a record that is off or holds nothing.
        if let row {
            SessionConversationGate(history: store.history, sessionId: row.id, published: publishedConversation(for: row)) { conversation in
            ConversationStackView(
                conversation: conversation,
                store: store,
                pending: outbox.entries(for: conversation.sessionId),
                rowMessage: rowMessages[conversation.sessionId],
                history: store.history,
                onAnswer: { summary, answers, questionID in
                    store.send(
                        .inject(
                            sessionId: row.id,
                            label: row.label,
                            text: summary,
                            answers: answers,
                            questionId: questionID
                        )
                    )
                },
                artifact: row.review,
                // An older daemon never reports viewedAt, so every deliverable would look
                // unviewed and the card would show exactly as it does today.
                reportsViewedState: state?.features?.viewedState != nil,
                // Not twice. With the work half already showing a deliverable, the card at the
                // end of the transcript is the same thing again three inches away — the user
                // noted that with the artifact open on the other side, the conversation needn't
                // show it too. It comes back the moment the pane is closed, which is what
                // makes the card the way IN rather than a duplicate.
                //
                // After `reportsViewedState`, not before: a memberwise init takes its arguments
                // in declaration order, and the compiler says so.
                // THIS deliverable, not any: with another one open beside, the card is still the
                // way into its own.
                artifactShownBeside: stage(for: row) != .conversation && workPane(for: row) == .deliverable
                    && row.review.map { selectedReview?.id == ReviewItem(row: row, review: $0).id } == true,
                artifactOpenedHere: row.review.map { openedDeliverables.contains(ReviewItem(row: row, review: $0).id) } == true,
                cwd: row.cwd,
                onOpenArtifact: {
                    // BESIDE the conversation, not instead of it. Clicking the card used to
                    // replace the exchange with the artifact, so the thing that explains the
                    // deliverable vanished at the moment you went to look at it. The user asked
                    // that clicking the artifact in the conversation view open the panel view,
                    // not the artifact-only view.
                    //
                    // Seeing it alone is still reachable — drag the conversation off the left
                    // of the divider — but it is a WIDTH now, not a mode to find the way out of.
                    workspace.show(stage: .sideBySide, for: row.id)
                    // And showing THIS one. The side opened on whatever it last held — the files,
                    // or another deliverable's tab — so the card opened a panel, not the thing
                    // clicked. The user asked for it to open the side panel showing that exact
                    // thing.
                    workspace.show(work: .deliverable, for: row.id)
                    if let review = row.review {
                        let id = ReviewItem(row: row, review: review).id
                        workspace.select(deliverable: id, for: row.id)
                        openedDeliverables.insert(id)
                    }
                    // Opening it IS looking at it. Only the tab strip marked anything before,
                    // so the commonest way in — the card in the conversation — left the dot on
                    // forever: every deliverable on this Mac still read as unviewed.
                    if let review = row.review, review.viewedAt == nil,
                       state?.features?.viewedState != nil {
                        store.markReviewViewed(
                            sessionId: row.id,
                            review: ReviewItem(row: row, review: review).id
                        )
                    }
                },
                onFreeform: { composerFocusRequest += 1 },
                onScrolled: { transcriptScrolled = $0 },
                bottomInset: composerHeight,
                onOpenSubagent: { agent in
                    // Its live row when the daemon lists one, else
                    // a row built from the block — the same pane
                    // either way, and the parent's row is the way
                    // back (C4).
                    if let target = state?.rows.first(where: { $0.id == agent.id })
                        ?? subagentRow(id: agent.id) {
                        onSelectSession(target)
                    }
                },
                // The session a message between sessions came from or went to: its row, in this same pane.
                onOpenSession: { id in
                    if let target = state?.rows.first(where: { $0.id == id }) ?? subagentRow(id: id) {
                        onSelectSession(target)
                    }
                },
                sessionLabel: { id in state?.rows.first(where: { $0.id == id })?.label },
                noTerminal: row.noTerminal,
                onOpenInTerminal: row.attachable ? { store.openInTerminal(row) } : nil,
                approval: row.approval,
                onApprove: { kind in
                    guard let approval = row.approval else { return }
                    let said = ["once": "Allow", "always": "Always allow", "deny": "Deny"][kind] ?? kind
                    store.send(.inject(
                        sessionId: row.id,
                        label: row.label,
                        text: "\(said) \(approval.name)",
                        approve: ConchApproval(kind: kind, id: approval.id)
                    ))
                }
            )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } fallback: {
                fallbackDocument
            }
        } else {
            fallbackDocument
        }
    }

    /// The live window the daemon published for THIS session, if it published one.
    ///
    /// The session check is not paranoia: an older daemon publishes one conversation at a time
    /// in `conversation`, so without it, focusing a second session would show it the first one's
    /// messages under its own name.
    private func publishedConversation(for row: SessionRow) -> Conversation? {
        guard let conversation = state?.conversations?[row.id] ?? state?.conversation,
              conversation.sessionId == row.id else { return nil }
        return conversation
    }

    /// The old single-reply document: for no session, or one whose record is off or empty.
    private var fallbackDocument: some View {
        ConversationTextView(
            attributedText: document.text,
            scrollTarget: document.scrollTarget,
            contentID: document.contentID,
            onOpenLink: { link in
                fallbackLinkFailure = nil
                store.openLink(link, cwd: focusedRow?.cwd, rowId: focusedRow?.id) {
                    fallbackLinkFailure = $0
                }
            }
        )
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .bottom) {
            LinkFailureLine(message: $fallbackLinkFailure)
        }
    }

    /// The composer, wherever you are.
    ///
    /// It used to exist only on the conversation pane, so opening an artifact
    /// left you looking at work you could not respond to — no text field, no
    /// mic, and no way back. That inverts the product: conch is meant to hand
    /// you something and let you react to it. As the user put it, he is shown
    /// artifacts and reacts to them by voice or in writing, and that is all.
    @ViewBuilder
    /// The composer, floating over the transcript and reporting its own height.
    ///
    /// The height comes back through a preference rather than being written during layout:
    /// assigning state inside a layout pass is how SwiftUI gets told a view changed while it is
    /// drawing it. Rounded up to whole points so a fractional height cannot oscillate the inset.
    ///
    /// 2026-11-11: always here. The input left this window with the user for the panel's reply line (ComposerDock) until
    /// that went with the old overlays.
    private func floatingComposer(for row: SessionRow) -> some View {
        composer(for: row)
            .background(
                GeometryReader { proxy in
                    Color.clear.preference(key: ComposerHeight.self, value: proxy.size.height.rounded(.up))
                }
            )
            .onPreferenceChange(ComposerHeight.self) { height in
                guard composerHeight != height else { return }
                composerHeight = height
            }
    }

    private func composer(for row: SessionRow) -> some View {
        // The one construction of a session's composer (`SessionComposer`).
        SessionComposer(
            row: row,
            state: state,
            store: store,
            // A question's "Something else…" row.
            focusRequest: composerFocusRequest,
            onDraftStarted: {
                // Selecting is what pins the pane: `focusedRow` prefers an
                // explicit selection over the live session, so this is the
                // existing mechanism rather than a new one.
                onSelectSession(row)
            }
        )
        .onAppear {
            composerDrafts.claimPreviewSeed(for: row.id)
        }
        .overlay(alignment: .top) {
            noteOverlay.offset(y: -26)
        }
    }

    /// The hint, floating over the conversation rather than under the composer.
    ///
    /// Reserving a row stopped the layout jumping but left a permanent empty
    /// black bar — the user called out the clumsy black bar under the input box. Both
    /// problems come from the same premise, that a transient hint deserves
    /// permanent layout. It does not: it now sits ON the conversation's bottom
    /// edge, so it costs no space when silent and displaces nothing when it
    /// appears.
    ///
    /// The state it describes also has a home now — the mic button in the
    /// composer changes shape and colour — so this line is a detail, not the
    /// only signal.
    private var noteOverlay: some View {
        Group {
            if let note {
                Text(note)
                    .font(ConchTypography.font(size: 10.5))
                    .foregroundStyle(ConchPalette.textFaint)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(
                        Capsule().fill(ConchPalette.raised.opacity(0.92))
                    )
                    .padding(.bottom, 6)
                    .transition(.opacity)
                    .accessibilityLabel(note)
            }
        }
        .animation(.easeOut(duration: 0.15), value: note)
    }

}

/// The pane is drawn again when what it reads changed, and only then: its state (`PublishedState.forPane`) and the store's
/// values it is handed. Its closure is the window's `selectSession`, which reaches the same workspace and settings whichever
/// render it came from, so it is left out, as the conversation's rows leave theirs (`MemoRow`). What the pane watches
/// itself (the workspace, the Workbench, the approvals) still redraws it as it always did.
extension ConversationPane: Equatable {
    static func == (a: Self, b: Self) -> Bool {
        a.store === b.store && a.rowMessages == b.rowMessages && a.outbox == b.outbox
            && a.debugInspectRequest == b.debugInspectRequest && a.state == b.state
    }
}

extension PublishedState {
    /// The state as the conversation pane reads it: whole for the session it shows (`WorkspaceFocus.shown`), and of every
    /// other session only what decides which session that is.
    ///
    /// The pane was handed the whole state, so every publish redrew it and everything under it, whatever changed: with
    /// eight agents at work that is another session's activity line or its conversation's next message several times a
    /// second, none of which the pane draws. Offscreen on the app's own window with the user's sessions file
    /// (2026-11-02, two publishes a second from a session not on screen), the pane's body ran 24 times in ten seconds,
    /// now none; with the sidebar's rows (`DashboardRow ==`) the main thread on those publishes went from ~29 ms a
    /// second to ~22 (medians of five runs). Of another session it reads only what the focus rules read (`Workspace`):
    /// its row without the activity line, the sidebar's alone. Of the rest it reads the voice (`live`), the reply, the
    /// mode, whose audio this is, what the daemon can do, and the model menus; nothing else — not `ts`, which moves on
    /// every publish, nor the screen, the deliveries, the Workbench's requests or the dismissed rows. A pick the daemon
    /// lists no row for is a subagent the pane builds from whichever conversation started it (`subagentRow`): that gets
    /// the whole state, as before.
    func forPane(pinned: SessionRow.ID?) -> PublishedState {
        if let pinned, row(pinned) == nil { return self }
        let shown = WorkspaceFocus.shown(in: Workspace(self), pinned: pinned)
        return PublishedState(
            v: v,
            ownerDeviceId: ownerDeviceId,
            ts: 0,
            mode: mode,
            live: live,
            reply: reply,
            preview: preview,
            conversation: conversation.flatMap { shown.contains($0.sessionId) ? $0 : nil },
            conversations: conversations?.filter { shown.contains($0.key) },
            rows: rows.map { shown.contains($0.id) ? $0 : $0.withoutActivity() },
            dismissed: [],
            dismissedRows: [],
            audioControl: audioControl,
            features: features,
            sessionSettings: sessionSettings,
            seaGlass: seaGlass
        )
    }

    /// The state as the session list reads it: every row whole and the dismissed ones, the mode, the browser tabs that ask
    /// for someone (a row that needs him), and of the voice and the reply only what decides which session is in front
    /// (`Workspace`): the voice's state, whose reply it is.
    ///
    /// The list was handed the whole state, and its actions are closures, so every publish ran its body and every folder
    /// header's: a conversation's next message or a reply read on further, none of which it draws. Offscreen on the app's
    /// own window with the user's sessions file (2026-11-11), ten publishes of a subagent's conversation ran the list's
    /// body ten times and the folder headers' 110, now none. Not `ts`, which moves on every publish.
    func forSidebar() -> PublishedState {
        PublishedState(
            v: v,
            ts: 0,
            mode: mode,
            live: LiveState(state: live.state),
            reply: reply.map { ConversationReply(sessionId: $0.sessionId) },
            preview: nil,
            rows: rows,
            dismissed: [],
            dismissedRows: dismissedRows,
            features: features,
            browserTabs: browserTabs?.filter { $0.ask != nil },
            // What sessions left running: the list draws it beside them (`StillRunningSection`).
            resources: resources,
            // The teams at work: the list groups each one's members under its header.
            teams: teams,
            // Not in conch, and the user's own groups and order: both drawn in the list.
            elsewhere: elsewhere,
            sidebarGroups: sidebarGroups,
            chief: chief,
            chiefInbox: chiefInbox
        )
    }
}

/// One deliverable in the strip above the pane.
///
/// Three states and only three: one nobody has looked at carries the mark at full strength,
/// one that has been looked at greys, and whichever is on screen is filled. "Looked at" is the
/// daemon's record, so it is the same answer on the phone and after a relaunch.
/// The working folder, as a tab beside the deliverables.
///
/// Deliberately not a DeliverableTab with a fake ReviewItem: that type's whole vocabulary is
/// "filed, and not yet looked at", and a folder is neither.
private struct FilesTab: View {
    let isSelected: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: "folder")
                    .font(.system(size: 10))
                Text("Files")
                    .font(ConchTypography.font(size: 11))
            }
            .foregroundStyle(isSelected ? ConchPalette.textPrimary : ConchPalette.textDim)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isSelected ? ConchPalette.selection : (isHovered ? ConchPalette.hover : .clear))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help("This session's working folder, and what it changed")
        .accessibilityLabel("Files")
    }
}

/// Commands run in the session's folder, beside the folder itself.
///
/// Both of these are the PLACE the session works, which is why they sit together ahead of the
/// hairline and the outputs scroll on the far side of it.
///
/// "Shell", not "Terminal": it was Terminal until the agent's own terminal became a tab beside it,
/// and two tabs of one name — one yours to type commands in, one the agent's to watch — would be
/// taken for each other. This one is a shell prompt in the folder; that one is the terminal.
private struct ShellTab: View {
    let isSelected: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: "chevron.left.forwardslash.chevron.right")
                    .font(.system(size: 10))
                Text("Shell")
                    .font(ConchTypography.font(size: 11))
            }
            .foregroundStyle(isSelected ? ConchPalette.textPrimary : ConchPalette.textDim)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isSelected ? ConchPalette.selection : (isHovered ? ConchPalette.hover : .clear))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help("Run a command in this session's folder")
        .accessibilityLabel("Shell")
    }
}

/// The session's own terminal, brought forward: a BUTTON, never a tab with content. A press asks
/// the daemon to bring its Terminal window and tab (or its tmux window and pane) to the front, and
/// nothing in conch changes — no pane switch, no reads. The ↗ says it leads out of conch.
///
/// The user found a picture of the terminal of no use and suggested the button take you to the
/// terminal session instead. Option on it opens the Terminal
/// Mirror, the debug view that picture became.
private struct TerminalButton: View {
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Text("Terminal")
                    .font(ConchTypography.font(size: 11))
                Image(systemName: "arrow.up.forward")
                    .font(.system(size: 9, weight: .semibold))
            }
            .foregroundStyle(isHovered ? ConchPalette.textPrimary : ConchPalette.textDim)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isHovered ? ConchPalette.hover : .clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help("Bring this session's terminal forward")
        .accessibilityLabel("Open this session's terminal")
    }
}

/// The Terminal Mirror: the session's own Claude Code or Codex, live in its terminal, beside
/// conch's view of the same conversation. View-only. A debug view, drawn only while Debug › Show
/// Terminal Mirror is on.
private struct TerminalMirrorTab: View {
    let isSelected: Bool
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: "terminal")
                    .font(.system(size: 10))
                Text("Mirror")
                    .font(ConchTypography.font(size: 11))
            }
            .foregroundStyle(isSelected ? ConchPalette.textPrimary : ConchPalette.textDim)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isSelected ? ConchPalette.selection : (isHovered ? ConchPalette.hover : .clear))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help("Debug: this session's agent as its terminal shows it (view only)")
        .accessibilityLabel("Terminal Mirror")
    }
}

/// One artifact's tab: the version it stands for, how old that is, and — only when the
/// session holds older filings of the same link — a menu of them.
/// The composer's measured height, so the transcript can leave room for a card that floats
/// over it. A preference rather than a binding: state written during layout tells SwiftUI the
/// view changed while it is drawing it.
private struct ComposerHeight: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

private struct DeliverableTab: View {
    /// Every filing of this artifact the session still holds, newest first.
    let versions: [ReviewItem]
    /// The one the tab stands for: the reader's pick when it is one of these, else the newest.
    let current: ReviewItem
    let isSelected: Bool
    let now: Date
    /// Open one version: the tab's own click opens `current`, the menu opens the one chosen.
    let open: (ReviewItem) -> Void
    /// Take this artifact off the session, every version; nil where the daemon cannot.
    let remove: (() -> Void)?
    /// Compare two of its versions in the pane (`DeliverableCompareView`).
    let compare: (VersionPair) -> Void
    /// The session's folder: a link filed relative to it is copied and revealed from there.
    let cwd: String?
    /// Show a file in Finder, through the app's one door for links (`openLink(_:reveal:)`).
    let revealInFinder: (String) -> Void

    @State private var isHovered = false

    /// Where the version the tab stands for is, for the menu's Copy and Reveal.
    private var location: DeliverableLocation? { DeliverableLocation.of(current.link, cwd: cwd) }

    /// Unread belongs to the ARTIFACT, and the artifact's news is its newest filing. Six
    /// unviewed versions of one page are one piece of news, not six dots; and once the newest
    /// has been looked at, an older one nobody opened is superseded, not unread.
    private var isUnviewed: Bool { ReadyForYou.isWaiting(viewedAt: versions[0].viewedAt, approvedAt: versions[0].approvedAt) }

    /// The ledger's vocabulary — "<1m", "12m", "3h", "2d" — rather than a second one. The exact
    /// time is in the tooltip, where an unambiguous answer costs no width.
    private var age: String? {
        current.reviewedAt.flatMap { relativeAge(epochMilliseconds: $0, now: now) }
    }

    private static func filed(_ item: ReviewItem) -> String? {
        item.reviewedAt.map { Date(timeIntervalSince1970: $0 / 1_000).formatted(date: .abbreviated, time: .shortened) }
    }

    private var help: String {
        var lines = [current.summary]
        if let filed = Self.filed(current) { lines.append("Filed \(filed)") }
        if versions.count > 1 { lines.append("\(versions.count) versions — the newest is what a click opens") }
        return lines.joined(separator: "\n")
    }

    var body: some View {
        HStack(spacing: 0) {
            Button(action: { open(current) }) {
                HStack(spacing: 5) {
                    if isUnviewed {
                        // Ink, not the ready green. The green says the WORK is ready — the row
                        // glyph and the pill already say so — where this dot says the reader has
                        // not looked; and measured, the green is 2.41–2.72:1 on the light grounds,
                        // under the 3:1 a mark needs (RowStateTokenTests pins both numbers).
                        Circle()
                            .fill(ConchPalette.ink)
                            .frame(width: 6, height: 6)
                            .accessibilityHidden(true)
                    }
                    Text(current.summary)
                        .font(ConchTypography.font(size: 11, weight: isUnviewed ? .medium : .regular))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        // Capped, or the strip stops being scannable.
                        //
                        // Squashed into a plain row these shared the width and every tab stayed
                        // visible. Inside a scroller they take their INTRINSIC width instead, and
                        // a summary is a whole sentence — the first tab ran about a thousand
                        // points and pushed every other one out of sight, which is worse than the
                        // clipping the scroller was added to fix. The full text is still a hover
                        // away, and now so are the tabs after it.
                        .frame(maxWidth: 220, alignment: .leading)
                    if let age {
                        Text(age)
                            .font(ConchTypography.font(size: 10.5))
                            .foregroundStyle(ConchPalette.textFaint)
                            .monospacedDigit()
                            // Short and fixed: never the thing that gives way, for the reason the
                            // ledger's age records — a clipped "10m" reads as a plausible "1".
                            .fixedSize()
                    }
                }
                .foregroundStyle(isUnviewed ? ConchPalette.textPrimary : ConchPalette.textDim)
                .padding(.leading, 8)
                .padding(.trailing, versions.count > 1 ? 4 : 8)
                .frame(height: 24)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(help)
            .accessibilityLabel(
                [current.summary, age, isUnviewed ? "not yet looked at" : nil].compactMap { $0 }.joined(separator: ", ")
            )

            // The older versions, and only when there are any: with one filing there is nothing
            // to choose, so the control is simply not there. It is beside the tab's own button,
            // not inside it, so the common case — open the newest — stays one click.
            if versions.count > 1 {
                Menu {
                    ForEach(versions) { version in
                        Button {
                            open(version)
                        } label: {
                            if version.id == current.id {
                                Image(systemName: "checkmark")
                            }
                            Text(Self.menuLine(version, now: now))
                        }
                    }
                    Divider()
                    // A before and an after, in the pane: the one it stands for against another, the version before it
                    // first (`VersionCompare.partners`). The agent that hand-stitched a PIL composite to show a photo
                    // edit (2026-10-03) only had to publish the after under the same key.
                    let ids = versions.map(\.id)
                    Menu("Compare with\u{2026}") {
                        ForEach(VersionCompare.partners(of: current.id, in: ids), id: \.self) { partner in
                            if let version = versions.first(where: { $0.id == partner }),
                               let pair = VersionCompare.pair(current.id, partner, in: ids) {
                                Button(Self.menuLine(version, now: now)) { compare(pair) }
                            }
                        }
                    }
                } label: {
                    // ONE Text, with the chevron interpolated. `.borderlessButton` rebuilds its
                    // label the way an NSMenuItem is built — image first, title second, its own
                    // chrome — so an HStack of count-then-chevron came out "⌄ 3" with the pill
                    // behind it dropped. Seen in the worktree build, not reasoned about.
                    Text("\(versions.count)\u{2009}\(Image(systemName: "chevron.down"))")
                        .font(ConchTypography.font(size: 10, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(ConchPalette.textDim)
                        .padding(.horizontal, 4)
                        .frame(height: 18)
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .padding(.trailing, 5)
                .help("\(versions.count) versions of this — pick an older one")
                .accessibilityLabel("\(versions.count) versions of \(current.summary)")
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 6)
                .fill(isSelected ? ConchPalette.selection : (isHovered ? ConchPalette.hover : .clear))
        )
        .onHover { isHovered = $0 }
        // The user had a deliverable removed by hand-editing reviews.json: nothing in the app could. And its path, to
        // hand to another session or app (2026-10-16, the user asked for a right-click option on the tabs to copy the
        // path): a file's absolute path, a web link as it is, and a file shown in Finder.
        .contextMenu {
            if let location {
                Button(location.isFile ? "Copy Path" : "Copy Link") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(location.text, forType: .string)
                }
                if location.isFile {
                    Button("Reveal in Finder") { revealInFinder(location.text) }
                }
            }
            if let remove {
                if location != nil { Divider() }
                Button("Remove", role: .destructive, action: remove)
            }
        }
    }

    /// A menu row: the age first, so the versions read as a timeline, then the summary — which
    /// is what tells one version from the next. A summary can run to 200 characters and an
    /// NSMenu grows to fit, so it is cut here rather than letting the menu span the screen.
    private static func menuLine(_ item: ReviewItem, now: Date) -> String {
        let age = item.reviewedAt.flatMap { relativeAge(epochMilliseconds: $0, now: now) } ?? "—"
        let summary = item.summary.count > 72 ? String(item.summary.prefix(71)) + "…" : item.summary
        return "\(age) · \(summary)"
    }
}

private struct PerspectiveOption: View {
    let label: String
    let symbol: String
    let isSelected: Bool
    let help: String
    let action: () -> Void

    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(isSelected ? ConchPalette.textPrimary : ConchPalette.textDim)
                // `.seg button{width:30px;height:24px;border-radius:6px}` and
                // `.seg button.on{background:var(--fillSel);box-shadow:var(--shRaised)}`.
                //
                // `--shRaised` IS defined (lab line 17, and line 20 for dark); an earlier
                // grep looked for it at the start of a line and missed it in the minified
                // `:root`, so this control shipped flat. The ring is drawn at the call site
                // because no ConchElevation case carries one — the same split the composer
                // uses, and the same shape ConchDesign's own segmented thumb uses.
                //
                // The hover fill is the app's own: the lab gives `.seg button` no `:hover`
                // rule at all. Kept, because these are buttons and everything else in this
                // header answers the pointer — but it is not a value from the prototype.
                .frame(width: 30, height: 24)
                .background {
                    if isSelected {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(ConchPalette.fillSelected)
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(ConchPalette.divider, lineWidth: 0.5)
                            )
                            .conchElevation(.raised)
                    } else if isHovered {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(ConchPalette.hover)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(help)
        .accessibilityLabel(label)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
    }
}

/// The session bar's ✓ Approve (`ReviewApproval`): one segment of a track, as the Conversation / Side by side switch is
/// drawn, with words. "✓ Approved" for a moment after an approval made here, in the selected segment's fill.
private struct ApproveButton: View {
    let control: ReviewApproval.Control
    /// What a yes does, in the agent's words ("Open the PR"); nil reads "Approve".
    let approvalLabel: String?
    let compact: Bool
    let action: () -> Void

    @State private var isHovered = false

    private var approved: Bool { control == .approved }

    var body: some View {
        Button(action: action) {
            Text(ReviewApproval.label(control, compact: compact, approvalLabel: approvalLabel) ?? "")
                .font(ConchTypography.font(size: 11.5, weight: .medium))
                // Ink when approved, never the ready green: that green measures under 3:1 on the light grounds
                // (RowStateTokenTests), and the selected segment's fill already says it is done.
                .foregroundStyle(approved || isHovered ? ConchPalette.textPrimary : ConchPalette.textDim)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, compact ? 0 : 9)
                .frame(minWidth: 30)
                .frame(height: 24)
                .background {
                    if approved {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(ConchPalette.fillSelected)
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(ConchPalette.divider, lineWidth: 0.5)
                            )
                            .conchElevation(.raised)
                    } else if isHovered {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(ConchPalette.hover)
                    }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // Approved already: the click has nothing left to do.
        .disabled(approved)
        .onHover { isHovered = $0 }
        .help(ReviewApproval.help(control, approvalLabel: approvalLabel))
        .accessibilityLabel(ReviewApproval.accessibilityLabel(control, approvalLabel: approvalLabel))
        .accessibilityHint(approved ? "" : "Tells the agent to go ahead, in 10 seconds. Return does the same from the review pane.")
        .accessibilityAddTraits(approved ? [.isSelected] : [])
    }
}

/// Approving the result the review pane shows, for the window (2026-10-05, the user's decision): the session bar's
/// ✓ Approve, ↵ from the review pane, and ⌘Z for the ten seconds after (ContentView, DashboardInputMonitor). The rules are
/// ConchDesign's `ReviewApproval`; this holds what is on screen and what ⌘Z would take back. The daemon does the rest:
/// done everywhere, one piece of sea glass, and, once the 10 s are up, `Approved: <label>.` to the agent that asked
/// (later on 2026-10-05: only a result whose agent asked has a ✓ at all).
@MainActor
final class ReviewApprovals: ObservableObject {
    struct Target: Equatable {
        let sessionId: String
        let reviewId: String
    }

    /// The result on screen that ↵ would approve, kept by the pane (nil when there is none, or it's approved already).
    var approvable: Target?
    /// The one just approved here, while the control says so (`ReviewApproval.confirmation`).
    @Published private(set) var confirming: Target?
    /// The approval ⌘Z can still take back (`ReviewApproval.Undo`), from here only: one approved elsewhere is undone there.
    private(set) var undo: ReviewApproval.Undo?

    /// Approve it: the control says "✓ Approved" at once, the daemon is asked, and ⌘Z can take it back for ten seconds.
    /// A refusal puts the control back and the daemon's words on the row (`StateStore.approveReview`).
    func approve(_ target: Target, store: StateStore) {
        confirming = target
        AccessibilityNotification.Announcement(ReviewApproval.announcement).post()
        let made = ReviewApproval.Undo(sessionId: target.sessionId, reviewId: target.reviewId, at: Date())
        undo = made
        Task { @MainActor [weak self] in
            let reply = await store.approveReview(sessionId: target.sessionId, review: target.reviewId)
            guard let self else { return }
            if case .refused = reply {
                if self.confirming == target { self.confirming = nil }
                if self.undo == made { self.undo = nil }
            }
        }
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(ReviewApproval.confirmation * 1_000_000_000))
            if self?.confirming == target { self?.confirming = nil }
        }
    }

    /// ↵ from the review pane: the result on screen, if there is one to approve. False passes the key on.
    func approveShown(store: StateStore) -> Bool {
        guard let approvable else { return false }
        approve(approvable, store: store)
        return true
    }

    /// ⌘Z: the approval made here in the last ten seconds, taken back. False when there is none, so the key goes on to
    /// whatever else undoes.
    func undoLast(store: StateStore) -> Bool {
        guard let made = undo, made.isOpen(now: Date()) else {
            undo = nil
            return false
        }
        undo = nil
        if confirming?.reviewId == made.reviewId { confirming = nil }
        AccessibilityNotification.Announcement("Approval undone").post()
        Task { await store.unapproveReview(sessionId: made.sessionId, review: made.reviewId) }
        return true
    }
}

private struct DashboardEmptyState: View {
    let hasSnapshot: Bool

    var body: some View {
        // The calmest screen in the product was painted in the alarm colour, and
        // said nothing twice ("No sessions" here, "No sessions yet." in the
        // pane) without ever saying how a session gets here.
        VStack(spacing: 10) {
            Image(systemName: hasSnapshot ? "terminal" : "ellipsis")
                .font(.system(size: 15, weight: .regular))
                .foregroundStyle(ConchPalette.textFaint)

            Text(hasSnapshot ? "Nothing running yet" : "Waiting for conch")
                .font(ConchTypography.font(size: 13, weight: .medium))
                .foregroundStyle(ConchPalette.textDim)

            Text(
                hasSnapshot
                    ? "Start a Claude Code or Codex session and it appears here — conch reads its finished turns aloud."
                    : "Checking whether the conch daemon is running."
            )
            .font(ConchTypography.font(size: 11.5))
            .foregroundStyle(ConchPalette.textFaint)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 250)
        }
        .padding(.horizontal, 16)
    }
}

private func relativeAge(epochMilliseconds: Double, now: Date) -> String? {
    guard epochMilliseconds.isFinite, epochMilliseconds > 0 else { return nil }
    let elapsed = max(0, now.timeIntervalSince1970 - epochMilliseconds / 1_000)
    if elapsed < 60 {
        return "<1m"
    }
    if elapsed < 3_600 {
        return "\(Int(elapsed / 60))m"
    }
    if elapsed < 86_400 {
        return "\(Int(elapsed / 3_600))h"
    }
    return "\(Int(elapsed / 86_400))d"
}

/// "All sessions" — selected when nothing else is, and the way back when
/// something is.
private struct AllSessionsRow: View {
    let isSelected: Bool
    let onSelect: () -> Void
    let onStart: () -> Void

    @State private var isHovered = false

    var body: some View {
        HStack(spacing: 0) {
            Button(action: onSelect) {
                HStack(spacing: 8) {
                    Image(systemName: "square.stack")
                        .font(.system(size: 10.5))
                        .frame(width: 14)
                    Text("All sessions")
                        .font(ConchTypography.font(size: 12.5, weight: .medium))
                    Spacer(minLength: 8)
                }
                .foregroundStyle(isSelected ? ConchPalette.textPrimary : ConchPalette.textDim)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Act on every session: P and Manual/Auto quiet or speak them all")

            // A plus where the count was.
            //
            // The count restated something the list already shows by being a
            // list. This is the one thing you would reach for at the top of a
            // session list and could not do from here — and it sits where the
            // sessions are, not in the app's chrome beside settings and logs,
            // because starting one acts on the LIST.
            Button(action: onStart) {
                Image(systemName: "plus")
                    .font(.system(size: 11.5, weight: .semibold))
                    .frame(width: 22, height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 6)
                            .fill(isHovered ? ConchPalette.hover : .clear)
                    )
                    .foregroundStyle(isHovered ? ConchPalette.textPrimary : ConchPalette.textFaint)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { isHovered = $0 }
            .help("Start a Claude or Codex session, new or resumed")
            .accessibilityLabel("New session")
        }
        .padding(.leading, 12)
        // 7, not 12, so the plus lands on the same vertical line as the status
        // glyphs below it: those sit in a 16pt frame with 10pt of trailing
        // padding, putting their centres 18pt in. An 22pt chip needs 7 to
        // match. Two things in a column that are ALMOST aligned read as a
        // mistake in a way that being obviously apart does not.
        .padding(.trailing, 7)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 7)
                .fill(isSelected ? ConchPalette.selection : .clear)
        )
        .accessibilityElement(children: .contain)
    }
}

/// Auto ⇄ manual. Named for what conch is doing, not for what the button does.
private struct ModeToggle: View {
    let isManual: Bool
    /// What a click does and to which sessions: every one, or the selected one (`SessionVoice`).
    let scopeHelp: String
    var isDisabled = false
    let action: () -> Void

    @State private var isHovered = false

    private var help: String {
        if isDisabled { return "Controlled by another Mac — press Take it to switch modes here." }
        return scopeHelp
    }

    private var symbol: String {
        return isManual ? "hand.raised.fill" : "waveform.circle.fill"
    }

    private var tint: Color {
        return isManual ? ConchPalette.textDim : ConchPalette.brandCyan
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 11, weight: .medium))
                Text(isManual ? "Manual" : "Auto")
                    .font(ConchTypography.font(size: 11, weight: .medium))
            }
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isHovered ? ConchPalette.hover : .clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.35 : 1)
        .onHover { isHovered = $0 }
        .help(help)
        .accessibilityLabel(help)
    }
}

private extension SessionRow {
    var hasPublishedLiveState: Bool {
        switch live {
        case "listening", "recording", "speaking", "transcribing":
            return true
        default:
            return false
        }
    }
}

/// A session's live agents, one small line each under it, each opening that agent's
/// conversation. 2026-09-23: the user asked for the agents to show smaller, as a group under the
/// session, each selectable as in Claude Code's UI. No count line above
/// them: the lines and their marks already say how many there are and which are running (he
/// didn't want the extra info).
private struct AgentGroup: View {
    let agents: [SessionRow]
    let selectedID: String?
    let onSelect: (SessionRow) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            ForEach(agents, id: \.id) { agent in
                Button { onSelect(agent) } label: {
                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 7) {
                            DashboardStatusGlyph(visual: LedgerVisual(row: agent))
                                .scaleEffect(0.75)
                                .frame(width: 12, height: 12)
                            // The session rows' rules, a size down: the name has the line and fades
                            // at its end, regular unless it is blocked on you; the fill says selected.
                            TailFadeText(agent.label, fade: 24)
                                .font(ConchTypography.font(size: 11.5, weight: agent.status == .needs ? .semibold : .regular))
                                .foregroundStyle(selectedID == agent.id ? ConchPalette.textPrimary : ConchPalette.textDim)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        // What it is doing, as its session's row says it, a size down and under its
                        // name (past the 12 pt mark and its 7 pt gap).
                        if let activity = activity(of: agent) {
                            SidebarSecondLine(SidebarRowText.SecondLine(text: activity, kind: .activity), font: ConchTypography.font(size: 10.5))
                                .padding(.leading, 19)
                        }
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .fill(selectedID == agent.id ? ConchPalette.selection : .clear)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(agent.label)
                .accessibilityLabel(SidebarRowText.accessibilityLabel(
                    name: agent.label,
                    state: LedgerVisual(row: agent).accessibilityLabel,
                    agent: AgentBadge.name(for: agent.backend),
                    voice: nil,
                    startedBy: nil,
                    activity: activity(of: agent)
                ))
            }
        }
        // `.row.child{padding-left:30px}`, the lab's indent for anything under a session.
        .padding(.leading, 30)
        .padding(.bottom, 2)
    }

    /// A running agent's line, by the session rows' rule (`SidebarActivity.line`).
    private func activity(of agent: SessionRow) -> String? {
        guard LedgerVisual(row: agent) == .working else { return nil }
        return SidebarActivity.line(agent.activity?.text, working: agent.status == .working, usageLimited: agent.usageLimit != nil)
    }
}

/// Drawn again when its agents or the selection changed, as a session's row is (`DashboardRow ==`); `onSelect` is handed
/// the agent it is pressed on, so it carries nothing of the render that made it.
extension AgentGroup: Equatable {
    static func == (a: Self, b: Self) -> Bool { a.agents == b.agents && a.selectedID == b.selectedID }
}

/// Which conversation a session's pane draws (`ConversationSource`), watching the history reader
/// so the choice follows what the record answers: one that is off, or holds nothing, gives the
/// pane back to the single-reply document.
///
/// Its own view so that only this — not the whole dashboard — is redrawn when the reader moves.
/// The live and recorded cases are ONE branch, so a session whose live window comes or goes (it
/// falls out of the daemon's budget, a publish misses it) keeps its stack, its scroll position
/// and its reader instead of being torn down and rebuilt.
private struct SessionConversationGate<Stack: View, Fallback: View>: View {
    @ObservedObject var history: HistoryStore
    let sessionId: String
    let published: Conversation?
    @ViewBuilder let stack: (Conversation) -> Stack
    @ViewBuilder let fallback: () -> Fallback

    var body: some View {
        if ConversationSource.of(publishedItems: published?.items.count ?? 0, session: sessionId, reader: history.paging) == .neither {
            fallback()
        } else {
            stack(published ?? Conversation(sessionId: sessionId))
        }
    }
}
