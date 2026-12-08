import ConchDesign
import SwiftUI

/// The whole app is two ideas: a glanceable ledger, and a talk surface per
/// session. Nothing else earns a place on a phone screen.
struct LedgerView: View {
    @ObservedObject var bridge: BridgeClient
    let onUnpair: () -> Void
    @ObservedObject var speech: SpeechController
    /// Passed through, deliberately NOT observed: the ledger only hands this
    /// to SessionView, and observing it would rebuild the whole list on every
    /// partial word — churning the very view whose teardown used to delete
    /// the transcript. SessionView observes it and updates on its own.
    let talk: TalkController
    @State private var confirmingUnpair = false
    // `startingHelp`: the start sheet opens as Help with conch, a Claude session that knows the app.
    #if DEBUG
    /// `-conchFixtureSheet settings|help|providers|voices|legend` opens one on arrival, for the snapshot script.
    @State private var showingSettings = UserDefaults.standard.string(forKey: "conchFixtureSheet") == "settings"
    @State private var showingStartSession = UserDefaults.standard.string(forKey: "conchFixtureSheet") == "help"
    @State private var startingHelp = UserDefaults.standard.string(forKey: "conchFixtureSheet") == "help"
    @State private var fixturePane: FixturePane? = UserDefaults.standard.string(forKey: "conchFixtureSheet").flatMap(FixturePane.init(rawValue:))
    #else
    @State private var showingSettings = false
    @State private var showingStartSession = false
    @State private var startingHelp = false
    #endif
    /// Folders folded shut, by name, one per line; remembered, as the Mac's sidebar does.
    @AppStorage("conch.collapsedFolders") private var collapsedFolders = ""
    /// Not in conch, folded away until opened, as on the Mac (2026-11-12).
    @AppStorage("conch.elsewhereOpen") private var showsElsewhere = false
    /// The session being renamed from its row's menu, and the name being typed.
    @State private var renamingRow: PublishedState.Row?
    @State private var renameDraft = ""
    /// The deliverable the Ready button opened, as the Mac's Ready pill does.
    @State private var readyReview: ReadyReview?
    /// What the user just asked for, shown until the daemon's own state agrees.
    @State private var pendingPassive: Bool?
    @State private var sessionActionError: String?
    @State private var showingSessionActionError = false
    /// The Mac's natural voices, said only when it matters (`NaturalVoicesNotices`).
    @StateObject private var voicesNotice = VoicesNoticeModel()
    /// Notices from the Mac (PushNotifications.swift): the offer to turn them on, one that came in front, and a tap's way in.
    @ObservedObject private var push = PushNotifications.shared
    /// The open session. DEBUG seeds it from a launch argument, so the
    /// snapshot script can photograph a session without anyone tapping.
    @State private var path: [String] = {
        #if DEBUG
        if let id = UserDefaults.standard.string(forKey: "conchFixtureSession") { return [id] }
        #endif
        return []
    }()

    /// The running binary's own build time — the only claim about which
    /// build this is that cannot be stale.
    static let buildStamp: String = {
        guard let path = Bundle.main.executablePath,
              let date = try? FileManager.default
                  .attributesOfItem(atPath: path)[.modificationDate] as? Date
        else { return "unknown" }
        let format = DateFormatter()
        format.dateFormat = "d MMM HH:mm"
        return format.string(from: date)
    }()

    private func rows(of folder: SessionFolder, in state: PublishedState) -> [PublishedState.Row] {
        let byID = Dictionary(state.rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return folder.sessionIDs.compactMap { byID[$0] }
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if let state = bridge.state, let sidebar = state.phoneSidebar,
                   !state.rows.isEmpty || !state.dismissedRows.isEmpty || (state.sidebarGroups?.groups.contains { $0.pauseState != nil } ?? false) {
                    let plan = sidebar.arrangement
                    List {
                        // A dead connection must be LEGIBLE, not a private 8px
                        // dot: these rows are a snapshot, and their ages keep
                        // counting as if live. Say so, and dim what's stale.
                        if bridge.pairingRejected {
                            PairingRejectedCard(onPairAgain: onUnpair)
                                .frame(maxWidth: .infinity)
                                .listRowBackground(Palette.bg)
                                .listRowSeparator(.hidden)
                        } else if !bridge.isConnected {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(staleLine(state))
                                    .font(Type.caption)
                                    .foregroundStyle(Palette.caution)
                            }
                            .listRowBackground(Palette.bg)
                            .listRowSeparator(.hidden)
                        }
                        // Notifications, offered once the Mac can push and iOS hasn't been asked: never at launch, and
                        // never before the Mac could send one (PushOffer).
                        if push.showsOffer, bridge.isConnected {
                            PushOfferRow(
                                onTurnOn: { Task { await push.turnOn() } },
                                onDismiss: { withAnimation { push.dismissOffer() } }
                            )
                            .listRowBackground(Palette.bg)
                            .listRowSeparator(.hidden)
                        }
                        // The Mac's natural voices: setting up or coming back (quiet), stopped (why), back (briefly).
                        // Nothing while they're healthy.
                        if let notice = voicesNotice.notice {
                            VoicesNoticeRow(notice: notice, detail: voicesNotice.detail, onDismiss: voicesNotice.dismiss)
                                .listRowBackground(Palette.bg)
                                .listRowSeparator(.hidden)
                        }
                        // What happened to the sessions that were running when the Mac went down (restart-recovery.ts).
                        if let restore = state.restore, !restore.restored.isEmpty || !restore.offered.isEmpty {
                            RestoreNoticeRow(
                                restore: restore,
                                onBringBack: { Task { _ = await bridge.restoreSessions(accept: true) } },
                                onNotNow: { Task { _ = await bridge.restoreSessions(accept: false) } },
                                onDismiss: { Task { _ = await bridge.dismissRestored() } }
                            )
                            .disabled(!bridge.isConnected)
                            .listRowBackground(Palette.bg)
                            .listRowSeparator(.hidden)
                        }
                        ForEach(plan.chiefChildren) { child in
                            if let row = state.rows.first(where: { $0.id == child.id }) {
                                sessionLink(row, state: state, depth: child.depth)
                            }
                        }
                        // A team under another is drawn under it, indented, by its own name (2026-12-08), and folding
                        // a team folds the teams under it (ConchDesign/SidebarTree.swift). Read-only: the Mac edits them.
                        ForEach(sidebar.outline(in: plan, collapsedNames: collapsedNames)) { entry in
                            let folder = entry.section
                            Section {
                                ForEach(entry.isFolded ? [] : rows(of: folder, in: state)) { row in
                                    sessionLink(row, state: state, depth: entry.depth + (plan.topLevel.contains(row.id) ? 0 : 1),
                                                isLead: plan.leads[folder.id] == row.id, canDismiss: plan.canDismiss(row.id))
                                }
                            } header: {
                                if !folder.name.isEmpty {
                                    // Tap to fold a folder away, as the Mac's sidebar header does.
                                    Button { toggleCollapsed(folder) } label: {
                                        HStack(spacing: 6) {
                                            Text(entry.title)
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                            if let summary = state.sidebarGroups?.pausedSummary(of: folder.id) {
                                                Text(summary).lineLimit(1)
                                            }
                                            // A project team's Top or Shelf, as the Mac's header says it (2026-11-23);
                                            // set on the Mac, read here. A sub-team's parent's tier isn't its own to show.
                                            if let priority = state.sidebarGroups?.ownPriority(of: folder.id) {
                                                FocusPriorityLabel(priority, font: .caption2.weight(.medium))
                                            }
                                            Spacer(minLength: 8)
                                            // Folded, what is folded away under it too.
                                            if entry.isFolded {
                                                SidebarInboxCount(entry.openItems)
                                                Text("\(entry.count)").monospacedDigit()
                                            }
                                            Image(systemName: entry.isFolded ? "chevron.right" : "chevron.down")
                                                .font(.system(size: 10, weight: .semibold))
                                        }
                                        .font(Type.caption)
                                        .foregroundStyle(Palette.textFaint)
                                        .textCase(nil)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .padding(.leading, CGFloat(entry.depth) * 16)
                                    .accessibilityLabel(entry.isFolded ? "Show \(entry.accessibilityName)" : "Hide \(entry.accessibilityName)")
                                    .accessibilityValue(state.sidebarGroups?.ownPriority(of: folder.id)?.headerLabel.map { "\($0) priority" } ?? "")
                                }
                            }
                        }

                        if !state.dismissedRows.isEmpty {
                            Section {
                                ForEach(state.dismissedRows) { row in
                                    HStack(spacing: 12) {
                                        Image(systemName: "eye.slash")
                                            .font(.system(size: 14))
                                            .foregroundStyle(Palette.textFaint)
                                            .frame(width: 22)
                                            .accessibilityHidden(true)
                                        TailFadeText(row.label)
                                            .font(Type.sessionName)
                                            .foregroundStyle(Palette.textDim)
                                        Spacer(minLength: 8)
                                        Button("Restore") {
                                            runSessionCommand(.restore, id: row.id, label: row.label)
                                        }
                                        .font(Type.caption.weight(.medium))
                                        .foregroundStyle(Palette.micOpen)
                                        .buttonStyle(.borderless)
                                        .disabled(!bridge.isConnected)
                                        .accessibilityLabel("Restore \(row.label)")
                                    }
                                    .listRowBackground(Palette.bg)
                                    .listRowSeparatorTint(Palette.divider)
                                }
                            } header: {
                                Text("Dismissed")
                                    .foregroundStyle(Palette.textFaint)
                            } footer: {
                                Text("Dismissed sessions keep running on your Mac.")
                                    .foregroundStyle(Palette.textFaint)
                            }
                        }

                        // Not in conch: agents on the Mac conch has no row for, each with why. Shown here,
                        // brought in from the Mac, which asks first (src/elsewhere.ts).
                        if !state.elsewhere.isEmpty {
                            Section {
                                ForEach(showsElsewhere ? state.elsewhere : []) { agent in
                                    ElsewhereRow(agent, mark: Image(agent.backend == "codex" ? "AgentCodex" : "AgentClaude").renderingMode(.template),
                                                 nameFont: Type.sessionName, lineFont: Type.caption)
                                        .listRowBackground(Palette.bg)
                                        .listRowSeparatorTint(Palette.divider)
                                }
                            } header: {
                                Button { showsElsewhere.toggle() } label: {
                                    HStack(spacing: 6) {
                                        Text(ElsewhereText.header)
                                        Spacer(minLength: 8)
                                        Text("\(state.elsewhere.count)").monospacedDigit()
                                        Image(systemName: showsElsewhere ? "chevron.down" : "chevron.right")
                                            .font(.system(size: 10, weight: .semibold))
                                    }
                                    .font(Type.caption)
                                    .foregroundStyle(Palette.textFaint)
                                    .textCase(nil)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(ElsewhereText.headerAccessibility(count: state.elsewhere.count, collapsed: !showsElsewhere))
                            } footer: {
                                if showsElsewhere {
                                    Text("Bring these into conch from Not in conch on your Mac.")
                                        .foregroundStyle(Palette.textFaint)
                                }
                            }
                        }
                    }
                    .listStyle(.plain)
                    .safeAreaInset(edge: .top, spacing: 0) {
                        VStack(spacing: 0) {
                            pinnedChief(state, plan: plan)
                                .padding(.horizontal, 16)
                            Divider().overlay(Palette.divider)
                        }
                        .background(Palette.bg)
                    }
                    .navigationDestination(for: String.self) { id in
                        SessionView(bridge: bridge, speech: speech, talk: talk, sessionId: id)
                    }
                } else {
                    // Nothing listed: the chief's place above the empty screen, as the Mac's sidebar draws it.
                    VStack(spacing: 0) {
                        if let state = bridge.state, let plan = state.phoneSidebar?.arrangement {
                            pinnedChief(state, plan: plan)
                                .padding(.horizontal, 16)
                            Divider().overlay(Palette.divider)
                        }
                        emptyState
                    }
                }
            }
            .background(Palette.bg)
            .onChange(of: bridge.state?.naturalVoices, initial: true) { _, report in voicesNotice.update(report) }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // The name alone. The shell went from both apps' headers — the
                // icon on the home screen is the mark; a second, different shell
                // beside the word was the app introducing itself twice.
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 5) {
                        Text("conch")
                            .font(Type.label(17, weight: .semibold))
                            .foregroundStyle(Palette.textPrimary)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("conch")
                }
                // Hidden rather than disabled while disconnected. A greyed-out
                // control still says "this is a thing you do here", which is
                // the wrong message when nothing can reach the Mac — the user
                // asked to remove the top-right speech and + (new session)
                // buttons when not connected. The card below is what should
                // hold attention instead.
                if bridge.isConnected {
                    // Ready for you: the deliverables nobody has looked at, oldest first, as the
                    // Mac's Ready pill and menu-bar rows step through them.
                    if let first = readyRows.first {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button { readyReview = ReadyReview(id: first.id) } label: {
                                // The count beside the mark: a toolbar Label draws its icon alone.
                                HStack(spacing: 4) {
                                    Image(systemName: "checkmark.circle.fill")
                                    Text("\(readyRows.count)").monospacedDigit()
                                }
                                .foregroundStyle(Palette.review)
                            }
                            .accessibilityLabel(readyRows.count == 1 ? "1 ready for you" : "\(readyRows.count) ready for you")
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        modeToggle
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { showingStartSession = true } label: {
                            Image(systemName: "plus")
                        }
                        .accessibilityLabel("Start a session")
                    }
                }
                ToolbarItem(placement: .topBarLeading) {
                    // Everything about THIS Mac lives here: whether we are
                    // connected, to what, how to retry, and how to forget it.
                    // The right-hand button is conch's own settings, so neither
                    // button is a grab-bag.
                    Menu {
                        Section(bridge.isConnected ? "Connected" : "Not connected") {
                            Text(bridge.pairedHost)
                            // Installing over a running app leaves the OLD
                            // process running, so "is the fix on the phone?"
                            // was guesswork three separate times. The binary's
                            // own timestamp cannot lie about which build this
                            // is — read it out and the question is settled.
                            Text("Build \(Self.buildStamp)")
                        }
                        Button("Reconnect now") { bridge.reconnectNow() }
                        Divider()
                        if speech.isSpeaking {
                            Button("Stop reading") { speech.stop() }
                            Divider()
                        }
                        Button("conch settings…") { showingSettings = true }
                        if bridge.isConnected, helpRow != nil || bridge.state?.features?.helpSession == 1 {
                            Button("Help with conch", systemImage: "questionmark.bubble") { openHelp() }
                        }
                        Divider()
                        Button("Unpair from this Mac…", role: .destructive) {
                            confirmingUnpair = true
                        }
                    } label: {
                        Image(systemName: bridge.isConnected ? "laptopcomputer" : "laptopcomputer.slash")
                            .foregroundStyle(bridge.isConnected ? Palette.textDim : Palette.needs)
                    }
                    .accessibilityLabel(
                        bridge.isConnected
                            ? "Connected to \(bridge.pairedHost)"
                            : "Not connected to \(bridge.pairedHost)"
                    )
                }
            }
        }
        .tint(Palette.micOpen)
        .onChange(of: bridge.state) { _, next in
            speech.consider(state: next)
        }
        // A notice that came with the app in front: in the app's own banner, not a second system one (PushNotifications).
        .overlay(alignment: .top) {
            if let banner = push.banner {
                NoticeBannerView(
                    banner: banner,
                    onOpen: { push.open(banner.route) },
                    onOpenLink: { push.openLink($0, route: banner.route) },
                    onDismiss: { withAnimation { if push.banner?.id == banner.id { push.banner = nil } } }
                )
            }
        }
        .animation(.easeOut(duration: 0.2), value: push.banner)
        // A tapped notice: the session it's about, or Settings for an account to sign in again.
        .onChange(of: push.pendingRoute, initial: true) { _, route in
            guard let route else { return }
            push.pendingRoute = nil
            switch route {
            case let .session(id):
                showingSettings = false
                path = [id]
            case .providers:
                path = []
                showingSettings = true
            case .app:
                break
            }
        }
        .sheet(isPresented: $showingSettings) {
            SettingsView(bridge: bridge, onPairAgain: {
                showingSettings = false
                onUnpair()
            })
        }
        .sheet(isPresented: $showingStartSession, onDismiss: { startingHelp = false }) {
            StartSessionSheet(bridge: bridge, help: startingHelp, onStarted: { path = [$0] })
        }
        .sheet(item: $readyReview) { ready in
            ReviewSheet(bridge: bridge, talk: talk, sessionId: ready.id)
        }
        #if DEBUG
        .sheet(item: $fixturePane) { pane in
            NavigationStack {
                switch pane {
                case .providers: ProvidersView(bridge: bridge)
                case .voices: VoicesView(bridge: bridge)
                case .legend: MarksLegendView()
                }
            }
        }
        #endif
        .alert("Rename session", isPresented: Binding(
            get: { renamingRow != nil }, set: { if !$0 { renamingRow = nil } }
        )) {
            TextField("Name", text: $renameDraft)
            Button("Cancel", role: .cancel) { renamingRow = nil }
            Button("Rename") { commitRename() }
        } message: {
            Text("The name you use for it. Claude Code's own label follows.")
        }
        .confirmationDialog(
            "Unpair from this Mac?",
            isPresented: $confirmingUnpair,
            titleVisibility: .visible
        ) {
            Button("Unpair", role: .destructive, action: onUnpair)
        } message: {
            Text("You'll need to run conch pair on the Mac again to reconnect.")
        }
        .alert("Couldn't update that session", isPresented: $showingSessionActionError) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(sessionActionError ?? "Your Mac may have gone away.")
        }
    }

    @ViewBuilder
    private func pinnedChief(_ state: PublishedState, plan: ChiefSidebar.Arrangement) -> some View {
        switch ChiefSidebar.pinnedRow(chief: state.chief, rowID: plan.chiefRowID, starting: false) {
        case .start:
            ChiefStoppedRow(state.chief)
        case .session(let id):
            if let row = state.rows.first(where: { $0.id == id }) {
                sessionLink(row, state: state, isChief: true, canDismiss: plan.canDismiss(row.id))
            }
        case .unavailable(let live):
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(live == nil ? "Chief of staff · status unknown" : "Chief of staff")
                        .font(Type.sessionName)
                    Spacer()
                    SidebarRoleLabel("Chief")
                }
                if let chief = state.chief { ChiefRouteSummary(chief) }
            }
            .padding(.vertical, 8)
            .accessibilityElement(children: .combine)
        }
    }

    private func sessionLink(_ row: PublishedState.Row, state: PublishedState, depth: Int = 0,
                             isChief: Bool = false, isLead: Bool = false, canDismiss: Bool = true) -> some View {
        NavigationLink(value: row.id) {
            if row.parentSessionId != nil {
                AgentRowView(row: row)
            } else {
                SessionRowView(row: row, everythingQuiet: state.mode.paused, onToggleQuiet: { toggleQuiet(row) },
                               isChief: isChief, isLead: isLead, chiefJournal: isChief ? state.chief : nil)
            }
        }
        .padding(.leading, CGFloat(depth) * 16)
        .listRowBackground(Palette.bg)
        .listRowSeparatorTint(Palette.divider)
        .opacity(bridge.isConnected ? 1 : 0.55)
        .contextMenu {
            if row.parentSessionId == nil { rowMenu(row, everythingQuiet: state.mode.paused, canDismiss: canDismiss) }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if row.parentSessionId == nil {
                let toQuiet = row.voice(everythingQuiet: state.mode.paused).togglesToQuiet
                Button { toggleQuiet(row) } label: {
                    Label(toQuiet ? "Quiet" : "Speak", systemImage: (toQuiet ? SessionVoice.Mark.quiet : .speaks).symbol)
                }
                .tint(Palette.textDim)
                .disabled(!bridge.isConnected)
                .accessibilityLabel(toQuiet ? "Quiet \(row.label)" : "Let \(row.label) speak")
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if canDismiss {
                Button(role: .destructive) {
                    runSessionCommand(.dismiss, id: row.id, label: row.label)
                } label: {
                    Label("Dismiss", systemImage: "eye.slash")
                }
                .disabled(!bridge.isConnected)
                .accessibilityLabel("Dismiss \(row.label)")
            }
        }
    }

    /// What the dimmed rows are, with their age: on a cold launch they are what
    /// an earlier launch saved, which can be hours old.
    private func staleLine(_ state: PublishedState) -> String {
        let age = relativeAge(epochMilliseconds: state.ts).map { $0 == "<1m" ? "" : ", \($0) old" } ?? ""
        return bridge.hasEverConnected
            ? "Reconnecting to your Mac — showing the last known state\(age)."
            : "Looking for your Mac — showing what it last sent\(age)."
    }

    /// A team under another is remembered by its place in the tree, "Product › Web" (`SessionFolder.name`).
    private var collapsedNames: Set<String> {
        Set(collapsedFolders.split(separator: "\n").map(String.init))
    }

    private func toggleCollapsed(_ folder: SessionFolder) {
        var names = collapsedFolders.split(separator: "\n").map(String.init)
        if let index = names.firstIndex(of: folder.name) { names.remove(at: index) } else { names.append(folder.name) }
        collapsedFolders = names.joined(separator: "\n")
    }

    /// Sessions with a deliverable waiting on you (the `.review` mark), oldest filing first.
    private var readyRows: [PublishedState.Row] {
        (bridge.state?.rows ?? [])
            .filter { StatusMark(row: $0) == .review }
            .sorted { ($0.review?.at ?? $0.at) < ($1.review?.at ?? $1.at) }
    }

    /// conch's own help session, when it is running: its label is pinned (`HELP_SESSION_LABEL`).
    private var helpRow: PublishedState.Row? {
        bridge.state?.rows.first { $0.label == "conch help" && $0.parentSessionId == nil }
    }

    /// Help with conch: open the help session, or start it, as the Mac's palette does.
    private func openHelp() {
        if let helpRow {
            path = [helpRow.id]
        } else {
            startingHelp = true
            showingStartSession = true
        }
    }

    @ViewBuilder
    private func rowMenu(_ row: PublishedState.Row, everythingQuiet: Bool, canDismiss: Bool = true) -> some View {
        let quiet = row.voice(everythingQuiet: everythingQuiet).togglesToQuiet
        Button("Rename…", systemImage: "pencil") {
            renameDraft = row.label
            renamingRow = row
        }
        Button(quiet ? "Quiet" : "Let it speak", systemImage: (quiet ? SessionVoice.Mark.quiet : .speaks).symbol) {
            toggleQuiet(row)
        }
        // The same conversation again beside it, on the Mac, holding its deliverables (2026-10-09).
        if row.canFork {
            Button("Fork", systemImage: "arrow.triangle.branch") {
                Task {
                    if let failure = await bridge.forkSession(sessionId: row.id) {
                        sessionActionError = failure
                        showingSessionActionError = true
                    }
                }
            }
        }
        if let location = row.location {
            Button("\(location.label) on Mac", systemImage: location.symbol) {
                Task {
                    if let failure = await bridge.openSessionLocation(row) {
                        sessionActionError = failure
                        showingSessionActionError = true
                    }
                }
            }
        }
        if canDismiss {
            Divider()
            Button("Dismiss", systemImage: "eye.slash", role: .destructive) {
                runSessionCommand(.dismiss, id: row.id, label: row.label)
            }
        }
    }

    private func commitRename() {
        guard let row = renamingRow else { return }
        let label = renameDraft
        renamingRow = nil
        Task {
            guard await bridge.renameSession(sessionId: row.id, label: label) else {
                sessionActionError = bridge.lastError ?? "Couldn't rename \(row.label)."
                showingSessionActionError = true
                return
            }
        }
    }

    private func runSessionCommand(
        _ command: BridgeClient.SessionCommand,
        id: String,
        label: String
    ) {
        Task {
            guard await bridge.send(sessionCommand: command, sessionId: id) else {
                let verb = command == .dismiss ? "dismiss" : "restore"
                sessionActionError = bridge.lastError
                    ?? "Couldn't \(verb) \(label). Your Mac may have gone away."
                showingSessionActionError = true
                return
            }
        }
    }

    /// One session quiet, or speaking again: its speaker mark, tapped. The Mac's P and its row's
    /// mark send the same scoped command.
    private func toggleQuiet(_ row: PublishedState.Row) {
        let voice = row.voice(everythingQuiet: bridge.state?.mode.paused ?? false)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        Task {
            _ = await bridge.send(mode: voice.togglesToQuiet ? "pause" : "resume", sessionId: row.id, label: row.label)
        }
    }

    /// Active or passive, in one tap.
    ///
    /// Active is the loop: finished turns announce themselves, get read aloud,
    /// and the mic opens for your reply — the Mac and terminal behaviour.
    /// Passive keeps every session visible and still lets you talk to one on
    /// purpose; it just stops the machine speaking first.
    ///
    /// A dot rather than a glyph: iOS's glass button already reads as pressable,
    /// so the chrome carries the affordance and the dot carries only the state.
    ///
    /// It flips IMMEDIATELY. Waiting for the daemon meant a POST, a 10Hz publish
    /// and a socket round trip before anything moved — perhaps a fifth of a
    /// second, which on a control this simple reads as broken. The optimistic
    /// state is held only until the daemon's own state agrees, so the truth
    /// still comes from one place; a failed request snaps back.
    private var modeToggle: some View {
        let passive = pendingPassive ?? (bridge.state?.mode.paused ?? false)
        return Button {
            let next = !passive
            pendingPassive = next
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task {
                // And it does NOT hand the Mac back: which machine is primary
                // is decided by whether this app is open, not by a button that
                // would then mean two things at once.
                let sent = await bridge.send(mode: next ? "pause" : "resume")
                if !sent { pendingPassive = nil }
                if next { speech.stop() }
                // If the daemon never agrees — command lost, relay blip — the
                // guess would otherwise show the wrong state indefinitely and
                // every further tap would fight it. Let the truth win back.
                try? await Task.sleep(for: .seconds(3))
                if pendingPassive == next, bridge.state?.mode.paused != next {
                    pendingPassive = nil
                }
            }
        } label: {
            // An Image, not a Circle. A Button's hit area is its label's
            // frame: a shape given .frame(10) is a 10pt target, so four of
            // the user's five taps landed on nothing. Padding it out to 44 fixed
            // the aiming and inflated the glass capsule with it, which the user
            // found ugly.
            //
            // A toolbar Image gets the platform's own button metrics, which is
            // why the laptop menu opposite has always worked first try. Same
            // 10pt dot on screen, full glass tappable, nothing added.
            // Auto or manual, not paused or playing. These were never two
            // features: auto reads finished turns aloud and opens the mic on
            // its own, manual does neither while everything else keeps working
            // — you read, and press recite on what you want to hear. A dot
            // said neither of those things; a word says both.
            Image(systemName: passive ? "hand.raised.fill" : "waveform.circle.fill")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(passive ? Palette.textDim : Palette.micOpen)
                .animation(.easeOut(duration: 0.12), value: passive)
        }
        // Every session, said so: one quiet session is its own mark in the list.
        .accessibilityLabel(SessionVoice.modeHelp(everythingQuiet: passive, on: .phone))
        .onChange(of: bridge.state?.mode.paused) { _, actual in
            // The daemon has caught up (or something else changed it); stop
            // holding the local guess so the two can never disagree for long.
            if let pendingPassive, pendingPassive == actual { self.pendingPassive = nil }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            // Not wifi.slash: this shows for BOTH transports, and over the
            // relay the Wi-Fi is fine — it is the Mac that cannot be reached.
            // Naming the wrong culprit in a glyph is the same mistake as
            // naming it in a sentence, just harder to notice.
            // Connected is a different SHAPE of message from disconnected, not
            // a different sentence in the same one. When it is working, this is
            // a nudge to start something. When it is not, it is the only screen
            // that matters, and it needs to say what is wrong and offer the
            // thing that fixes it — the user pointed out there was nothing to
            // do when it failed, not even a button to press.
            if bridge.pairingRejected {
                PairingRejectedCard(onPairAgain: onUnpair)
            } else if bridge.isConnected {
                Image(systemName: "terminal")
                    .font(.system(size: 22))
                    .foregroundStyle(Palette.textFaint)
                Text("Nothing running yet")
                    .font(Type.label(16, weight: .medium))
                    .foregroundStyle(Palette.textDim)
                Text("Start a Claude Code or Codex session here and it opens in Terminal on your Mac.")
                    .font(Type.caption)
                    .foregroundStyle(Palette.textFaint)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 260)
                Button("Start a session") { showingStartSession = true }
                    .buttonStyle(.borderedProminent)
                    .tint(Palette.micOpen)
                    .foregroundStyle(Palette.bg)
                    .padding(.top, 6)
            } else {
                DisconnectedCard(
                    hasEverConnected: bridge.hasEverConnected,
                    isRelayPaired: bridge.isRelayPaired,
                    host: bridge.pairedHost,
                    onReconnect: { bridge.reconnectNow() },
                    onSettings: { showingSettings = true }
                )
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // Geometric centre reads low; optical centre sits a little above it.
        .offset(y: -28)
    }
}

/// The Mac answered and refused this phone.
///
/// Unlike every other failure on these screens, waiting does not fix it and
/// neither does Try again, so pairing again is the one thing offered. It used to
/// be a settings sheet spinning until someone found Unpair and scanned again.
struct PairingRejectedCard: View {
    let onPairAgain: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "iphone.slash")
                .font(.system(size: 26))
                .foregroundStyle(Palette.needs)
            Text("This Mac no longer knows this phone")
                .font(Type.label(16, weight: .medium))
                .foregroundStyle(Palette.textPrimary)
                .multilineTextAlignment(.center)
            Text("Its pairing was replaced, so this phone's isn't accepted any more. Pair again with the code on your Mac.")
                .font(Type.caption)
                .foregroundStyle(Palette.textFaint)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            Button("Pair again", action: onPairAgain)
                .buttonStyle(.borderedProminent)
                .tint(Palette.micOpen)
                .foregroundStyle(Palette.bg)
                .padding(.top, 6)
        }
        .padding(20)
        .frame(maxWidth: 320)
    }
}

/// What to do when the phone cannot reach the Mac.
///
/// This used to be one centred sentence saying it reconnects on its own, with
/// no way to make it try — true, and useless at the moment it is wrong. The
/// three situations already had three different explanations, which was the
/// hard-won part; what they lacked was an action each.
private struct DisconnectedCard: View {
    let hasEverConnected: Bool
    let isRelayPaired: Bool
    let host: String
    let onReconnect: () -> Void
    let onSettings: () -> Void
    @State private var retrying = false

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                Image(systemName: "laptopcomputer.slash")
                    .font(.system(size: 26))
                    .foregroundStyle(Palette.textFaint)
                Text(title)
                    .font(Type.label(16, weight: .medium))
                    .foregroundStyle(Palette.textDim)
                Text(explanation)
                    .font(Type.caption)
                    .foregroundStyle(Palette.textFaint)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                if !host.isEmpty {
                    Text(host)
                        .font(Type.caption.monospaced())
                        .foregroundStyle(Palette.textFaint)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 22)
            .padding(.bottom, 18)

            Divider().overlay(Palette.textFaint.opacity(0.16))

            // The action IS the point of the card. Retrying is safe, cheap and
            // the thing a person reaches for first, so it is the primary one
            // even though the connection also retries by itself.
            Button {
                retrying = true
                onReconnect()
                // The reconnect is fire-and-forget; the delay exists so the
                // button acknowledges the press rather than appearing dead.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { retrying = false }
            } label: {
                HStack(spacing: 7) {
                    if retrying { ProgressView().controlSize(.small) }
                    Text(retrying ? "Trying…" : "Try again now")
                        .font(Type.label(14, weight: .medium))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 12)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Palette.micOpen)
            .disabled(retrying)

            Divider().overlay(Palette.textFaint.opacity(0.16))

            Button(action: onSettings) {
                Text("Pairing and settings")
                    .font(Type.caption)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 11)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Palette.textDim)
        }
        .background(Color.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 16))
        .overlay(
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(Palette.textFaint.opacity(0.14), lineWidth: 1)
        )
        .frame(maxWidth: 320)
    }

    private var title: String {
        hasEverConnected ? "Can\u{2019}t reach your Mac" : "Looking for your Mac"
    }

    /// Three situations, three fixes. Naming the wrong culprit is what left
    /// the user checking Wi-Fi that was fine, for a pairing that was correct.
    private var explanation: String {
        if hasEverConnected {
            return "This usually clears on its own. If it doesn\u{2019}t, your Mac may be asleep, or conch may have stopped running on it."
        }
        return isRelayPaired
            ? "Your Mac needs to be awake with conch running. It will connect from anywhere once it is."
            : "Your Mac needs to be on the same Wi-Fi, awake, with conch running."
    }
}

/// One of a session's live agents: its mark and name on one small line. 2026-09-23: the user asked
/// for agents to show smaller underneath, as a group, and to be selectable too.
struct AgentRowView: View {
    let row: PublishedState.Row
    private var mark: StatusMark { StatusMark(row: row) }

    /// What it is doing, by its session row's rule (`SidebarActivity.line`), while its mark says working.
    private var activity: String? {
        guard mark == .working else { return nil }
        return SidebarActivity.line(row.activity?.text, working: row.status == "working", usageLimited: row.usageLimit != nil)
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            // Working breathes, as the session's own does; paused is the hollow ring (`StatusMark`).
            Image(systemName: mark.symbol)
                .font(.system(size: 11))
                .foregroundStyle(mark.color)
                .activeBreath(pointSize: 11, breathes: mark == .working)
                .frame(width: 16)
                .accessibilityLabel(mark.meaning)
            VStack(alignment: .leading, spacing: 1) {
                Text(row.label)
                    .font(Type.caption)
                    .foregroundStyle(Palette.textDim)
                    .lineLimit(1)
                    .truncationMode(.tail)
                // As the Mac's agent rows: what it is doing, a size down and faint, under its name.
                if let activity {
                    SidebarSecondLine(SidebarRowText.SecondLine(text: activity, kind: .activity), font: Type.caption)
                }
            }
            Spacer(minLength: 0)
            SidebarInboxCount(row.inboxItems.count)
        }
        .padding(.vertical, 1)
    }
}

/// The session whose deliverable the ledger's Ready button opened.
private struct ReadyReview: Identifiable {
    let id: String
}

#if DEBUG
/// A Settings pane opened straight from the ledger, for the snapshot script.
private enum FixturePane: String, Identifiable {
    case providers, voices, legend
    var id: String { rawValue }
}
#endif

/// Sessions that were running when the Mac restarted: brought back (said once, until OK), or held because conch had
/// been quit first and can't know what was closed after, for the person to decide.
struct RestoreNoticeRow: View {
    let restore: PublishedState.Restore
    let onBringBack: () -> Void
    let onNotNow: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "arrow.uturn.backward.circle")
                    .foregroundStyle(Palette.textDim)
                Text(sentence)
                    .font(Type.summary)
                    .foregroundStyle(Palette.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 16) {
                Spacer()
                if restore.offered.isEmpty {
                    Button("OK", action: onDismiss)
                } else {
                    Button("Not now", action: onNotNow).foregroundStyle(Palette.textDim)
                    Button("Bring them back", action: onBringBack).fontWeight(.semibold)
                }
            }
            .font(Type.caption)
            .buttonStyle(.borderless)
        }
        .padding(.vertical, 6)
    }

    private var sentence: String {
        if !restore.offered.isEmpty {
            let count = restore.offered.count
            return "\(count) session\(count == 1 ? " was" : "s were") running before your Mac restarted, while conch was closed."
        }
        let names = restore.restored.prefix(2).map(\.label).joined(separator: ", ")
        let more = restore.restored.count > 2 ? " and \(restore.restored.count - 2) more" : ""
        return "Brought back \(names)\(more) after your Mac restarted. They run in the background now."
    }
}

struct SessionRowView: View {
    let row: PublishedState.Row
    /// Every session is quiet, so no row carries its own quiet mark (`SessionVoice.mark`).
    var everythingQuiet = false
    /// Its speaker mark, tapped: let it speak, or quiet it again.
    var onToggleQuiet: (() -> Void)? = nil
    var isChief = false
    var isLead = false
    var chiefJournal: ChiefJournal?

    private var mark: StatusMark { StatusMark(row: row) }
    private var voice: SessionVoice { row.voice(everythingQuiet: everythingQuiet) }

    /// What its agent is doing right now, while its mark says working (`SidebarActivity.line`): never on an idle,
    /// waiting or blocked row, nor one whose turn is over while only its agents run.
    private var activity: String? {
        guard mark == .working else { return nil }
        return SidebarActivity.line(
            row.activity?.text,
            working: row.status == "working",
            waitingOnAgents: row.waitingOnAgents,
            usageLimited: row.usageLimit != nil
        )
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            // Working's dot breathes a halo, slowly, as on the Mac: alive, and still asking nothing.
            // Still under Reduce Motion (ConchDesign's `ActiveHalo`).
            Image(systemName: mark.symbol)
                .font(.system(size: 15))
                .foregroundStyle(mark.color)
                .activeBreath(pointSize: 15, breathes: mark == .working)
                .frame(width: 22)
                .accessibilityLabel(mark.meaning)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                    // The beginning of the name, faded at the end as the Mac's sidebar has it, never "Conch…ategy".
                    // 2026-11-06: the user asked that the mobile app stop putting an ellipsis mid-title.
                    TailFadeText(row.label)
                        .font(Type.sessionName)
                        .foregroundStyle(row.usageLimit == nil ? Palette.textPrimary : Palette.textDim)
                    if isChief { SidebarRoleLabel("Chief") }
                    if isLead { SidebarRoleLabel("Lead") }
                    SidebarInboxCount(row.inboxItems.count)
                    AgentBadge(backend: row.backend)
                    // Jumps the queue: its turns are read before the others', as the Mac's diamond says.
                    if row.prioritized {
                        Image(systemName: "diamond.fill")
                            .font(.system(size: 7))
                            .foregroundStyle(Palette.textDim)
                            .accessibilityLabel("Prioritised")
                    }
                    // Quiet: conch won't read it aloud, and it is still working, which the status
                    // mark keeps saying. Tapping it is the way back. Borderless, so a tap on it is
                    // its own and does not open the session.
                    if let quiet = voice.mark {
                        Button { onToggleQuiet?() } label: {
                            SessionVoiceGlyph(quiet, pointSize: 11)
                                .frame(width: 28, height: 22)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .disabled(onToggleQuiet == nil)
                        .accessibilityLabel(quiet.help(on: .phone))
                    }
                }

                if let chiefJournal { ChiefRouteSummary(chiefJournal) }

                // While it works on its own turn, what its agent is doing now (2026-10-03), in the summary's
                // place: one faint line, rewritten in place as it changes. A held deliverable's summary is the
                // last turn's news and comes back when this one ends; a usage limit always shows instead.
                if let activity {
                    SidebarSecondLine(SidebarRowText.SecondLine(text: activity, kind: .activity), font: Type.summary)
                } else if let summary = row.usageLimit ?? row.review?.summary
                            ?? (row.parked ? SidebarRowText.parked(row.detail) : row.detail) ?? row.noTerminal, !summary.isEmpty {
                    Text(summary)
                        .font(Type.summary)
                        .foregroundStyle(Palette.textDim)
                        .lineLimit(2)
                }

                // What it left running on the Mac (2026-11-11, src/resource-ledger.ts), once it isn't working:
                // "3 still running". The Mac's Still running lists them and stops one; the phone only says so.
                if activity == nil, let running = StillRunning.rowLine(row.stillRunning) {
                    SidebarSecondLine(SidebarRowText.SecondLine(text: running, kind: .stillRunning, level: ResourceLevel(row.resourceLevel)), font: Type.caption)
                }

                // What the agent asked you to check there, when it said (scene.inspect).
                if let inspect = row.review?.inspect {
                    Text(inspect)
                        .font(Type.caption)
                        .foregroundStyle(Palette.textFaint)
                        .lineLimit(1)
                }

                // Deliberately NOT here. A bar plus a percentage under every
                // row made the most incidental number on screen the most
                // visually loud thing in the list, competing with the labels
                // you are actually scanning. The user called it nice to have
                // when needed, but not primary data. It lives on the session
                // view, which is where the Mac puts it and where you go when
                // you want to know.
            }

            Spacer(minLength: 8)

            VStack(alignment: .trailing, spacing: 2) {
                // A working row ages from its status; only a ready deliverable ages from its filing.
                if let age = relativeAge(epochMilliseconds: (row.status != "working" ? row.review?.at : nil) ?? row.at) {
                    Text(age)
                        .font(Type.caption.monospacedDigit())
                        .foregroundStyle(Palette.textFaint)
                }
                // Say what the glyph MEANS, so the ledger answers "which one
                // wants me?" without opening three sessions to find out.
                //
                // Only when it is not the resting state. "Working" on every
                // quiet row is noise that trains you to stop reading the
                // column, which costs you the one row that did need you.
                if mark.showsMeaningInLedger {
                    Text(mark.caption)
                        .font(Type.caption)
                        .foregroundStyle(mark.color)
                        .lineLimit(1)
                }
            }
            if isChief {
                Image(systemName: "chevron.right")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Palette.textFaint.opacity(0.5))
                    .accessibilityHidden(true)
            }
        }
        .padding(.vertical, 8)
    }
}

struct AgentBadge: View {
    let backend: String?

    /// The mark, not the word.
    ///
    /// This was a text pill because the iOS asset catalog had no agent art —
    /// so the phone said "Claude" and "Codex" in capsules while the Mac showed
    /// the actual marks. The user noticed the iPhone app showed names instead
    /// of the Codex and Claude Code icons. The assets are
    /// universal and template-rendered, so they came straight across.
    ///
    /// A mark also costs a fraction of the width, which matters in a list where
    /// the label is the thing you are reading and the badge was eating it.
    var body: some View {
        if let name = backendName {
            Image(name == "Codex" ? "AgentCodex" : "AgentClaude")
                .renderingMode(.template)
                .resizable()
                .scaledToFit()
                .foregroundStyle(Palette.textFaint)
                .frame(width: 11, height: 11)
                .accessibilityLabel("\(name) session")
        }
    }

    private var backendName: String? {
        switch backend?.lowercased() {
        // Legacy Claude registry rows omit the field; absence has always been
        // the wire-level Claude value, not an unknown agent.
        case nil, "claude": "Claude"
        case "codex": "Codex"
        default: nil
        }
    }
}

/// A start option's value on the wire: the daemon's `string | boolean`.
enum StartOptionValue: Equatable {
    case bool(Bool)
    case string(String)

    var wire: Any {
        switch self {
        case let .bool(value): return value
        case let .string(value): return value
        }
    }
}

/// The daemon's per-agent start options — `startOptions` in `agent-adapter.ts`,
/// each from the agent's own `--help` — mirrored so the sheet can draw them.
/// A test pins every entry here to that table; the daemon validates what is
/// sent, so this list decides only what is shown.
struct StartOption: Identifiable {
    enum Kind {
        case toggle
        case choice([String])
        case text
    }

    let name: String
    let kind: Kind
    let help: String
    var resumeOnly = false
    var id: String { name }

    static let claude: [StartOption] = [
        StartOption(name: "model", kind: .text, help: "Model for the current session. Provide an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's full name (e.g. 'claude-fable-5')."),
        StartOption(name: "permission-mode", kind: .choice(["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]), help: "Permission mode to use for the session"),
        StartOption(name: "bypass-permissions", kind: .toggle, help: "Bypass all permission checks. Recommended only for sandboxes with no internet access."),
        StartOption(name: "effort", kind: .choice(["low", "medium", "high", "xhigh", "max"]), help: "Effort level for the current session (low, medium, high, xhigh, max)"),
        StartOption(name: "fork-session", kind: .toggle, help: "When resuming, create a new session ID instead of reusing the original (use with --resume or --continue)", resumeOnly: true),
    ]

    static let codex: [StartOption] = [
        StartOption(name: "model", kind: .text, help: "Model the agent should use"),
        StartOption(name: "reasoning-effort", kind: .choice(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]), help: "Reasoning effort for this session (model_reasoning_effort); each model offers some of these"),
        StartOption(name: "sandbox", kind: .choice(["read-only", "workspace-write", "danger-full-access"]), help: "Select the sandbox policy to use when executing model-generated shell commands"),
        StartOption(name: "ask-for-approval", kind: .choice(["on-request", "never"]), help: "Configure when the model requires human approval before executing a command"),
        StartOption(name: "bypass-permissions", kind: .toggle, help: "Skip all confirmation prompts and execute commands without sandboxing. EXTREMELY DANGEROUS. Intended solely for running in environments that are externally sandboxed"),
        StartOption(name: "profile", kind: .text, help: "Layer $CODEX_HOME/<name>.config.toml on top of the base user config"),
    ]

    static func table(for backend: BridgeClient.AgentBackend) -> [StartOption] {
        backend == .codex ? codex : claude
    }
}

private struct StartSessionSheet: View {
    private enum StartMode: String, CaseIterable, Identifiable {
        case new = "New"
        case resume = "Resume"
        case teleport = "Teleport by ID…"
        var id: String { rawValue }
    }

    @ObservedObject var bridge: BridgeClient
    /// Help with conch: a fresh Claude session in conch's own folder, which the Mac names
    /// (`help: true`), so there is no agent, folder or mode to ask about.
    var help = false
    /// The session this sheet started, once it has checked in.
    let onStarted: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var backend = BridgeClient.AgentBackend.claude
    @State private var mode = StartMode.new
    @State private var teleportSessionId = ""
    @State private var openedTeleport = false
    @State private var backgroundId: String?
    @State private var terminalFailure: String?
    // The last folder this phone used is the likeliest next one.
    @State private var workingFolder = RecentFolders.load().first ?? ""
    @State private var recents = RecentFolders.load()
    @State private var starting = false
    /// Launched and waiting for it to check in: Start is spent, Cancel still closes.
    @State private var launched = false
    @State private var startTask: Task<Void, Never>?
    @State private var error: String?
    // Codex trust, the way the Mac does it: the daemon asks BEFORE launching,
    // the answer is kept for this sheet only and sent back as `trustFolder`.
    @State private var pendingTrust: String?
    /// Also for a start naming no folder (a blank field, Help): the Mac names the one it runs in (2026-10-05).
    @State private var trust = StartTrustAnswers()
    /// What the person chose this time, by option name. Unset means the
    /// agent's own default, and is not sent; `bypass-permissions` is seeded
    /// from the persisted setting once the Mac says what it is.
    @State private var optionValues: [String: StartOptionValue] = [:]
    @State private var claudeAccounts = StartAccountCatalog(accounts: [])
    @State private var codexAccounts = StartAccountCatalog(accounts: [])
    @State private var claudeAccountId = "default"
    @State private var codexAccountId = "default"
    @State private var resumeAccountId: String?
    @State private var loadingAccounts = false
    @State private var accountError: String?
    @AppStorage("conch.session.host") private var host = "terminal"
    /// Help opens in Terminal, as the Mac's does: a session you came to ask something should have a window.
    private var sessionHost: String { mode == .teleport || help ? "terminal" : host }
    @State private var advanced = false
    @State private var allowAtLimit = false
    @State private var usageNow = Date()

    // Resume
    @State private var resumeQuery = ""
    @State private var resumeSelection: ResumableSession?
    @State private var resumable: [ResumableSession] = []
    @State private var isLoadingResumable = false

    private var resuming: Bool { mode == .resume }

    private var activeAccounts: StartAccountCatalog { effectiveBackend == .codex ? codexAccounts : claudeAccounts }
    private var handoffSourceAccountId: String? {
        resuming && effectiveBackend == .claude ? (resumeSelection?.claudeAccountId ?? "default") : nil
    }
    private var selectedAccountId: String {
        if resuming {
            return effectiveBackend == .codex ? (resumeSelection?.codexAccountId ?? "default")
                : (resumeAccountId ?? resumeSelection?.claudeAccountId ?? "default")
        }
        return effectiveBackend == .codex ? codexAccountId : claudeAccountId
    }
    private var accountSelection: Binding<String> {
        Binding(get: { selectedAccountId }, set: {
            if resuming { resumeAccountId = $0 }
            else if effectiveBackend == .codex { codexAccountId = $0 }
            else { claudeAccountId = $0 }
        })
    }
    private var isAccountHandoff: Bool {
        resuming && effectiveBackend == .claude && resumeSelection != nil
            && selectedAccountId != (resumeSelection?.claudeAccountId ?? "default")
    }
    private var permissionsSummary: String {
        if case .bool(true)? = optionValues["bypass-permissions"] { return "Permission prompts bypassed" }
        if case .bool(false)? = optionValues["bypass-permissions"] { return "Permission prompts enabled" }
        return "Permissions use your Mac’s default"
    }

    private var canStart: Bool {
        guard backgroundId == nil, !starting, !launched, !openedTeleport else { return false }
        guard sessionHost != "background" || bridge.state?.features?.sessionHosts == 1 else { return false }
        guard !help || bridge.state?.features?.helpSession == 1 else { return false }
        guard !loadingAccounts,
              !activeAccounts.availability(for: selectedAccountId, now: Date(), sourceAccountId: handoffSourceAccountId).blocksStart(allowAtLimit: allowAtLimit)
        else { return false }
        switch mode {
        case .new: return true
        case .resume: return resumeSelection != nil
        case .teleport:
            return !teleportSessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && freshWorkingFolder?.hasPrefix("/") == true
        }
    }

    private var effectiveBackend: BridgeClient.AgentBackend {
        if help { return .claude }
        if mode == .teleport { return .claude }
        if resuming { return resumeSelection?.backend.lowercased() == "codex" ? .codex : .claude }
        return backend
    }

    var body: some View {
        NavigationStack {
            Form {
                if help {
                    Section {
                        Text("A Claude session that knows the app. Ask it how to do something in conch, or why it has gone quiet: it reads the daemon log, settings and errors on your Mac, runs `conch doctor`, and can see and steer your other sessions. It runs in conch\u{2019}s own folder and shows as \u{201C}conch help\u{201D}.")
                            .font(Type.summary)
                            .foregroundStyle(Palette.textDim)
                    }
                } else {
                Section {
                    Picker("Session", selection: $mode) {
                        ForEach(StartMode.allCases) { mode in
                            Text(mode.rawValue).tag(mode)
                        }
                    }
                    .pickerStyle(.segmented)
                    .disabled(starting)
                }
                }
                // A resumed session brings its own agent — asking again is a
                // question with a known answer and a wrong setting available.
                if mode == .new, !help {
                    Section("Agent") {
                        Picker("Agent", selection: $backend) {
                            ForEach(BridgeClient.AgentBackend.allCases) { backend in
                                Text(backend.title).tag(backend)
                            }
                        }
                        .pickerStyle(.segmented)
                    }
                }

                if !resuming, !help {
                    if mode == .teleport {
                        Section("Claude cloud session ID") {
                            TextField("Cloud session ID", text: $teleportSessionId)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                    }
                    Section {
                        TextField("/Users/you/project", text: $workingFolder)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        // Folders this phone has started sessions in, newest
                        // first. Typing or tapping one is the whole picker:
                        // there is no folder browser over the wire in this slice.
                        ForEach(recents, id: \.self) { folder in
                            Button {
                                workingFolder = folder
                            } label: {
                                HStack {
                                    Text(shortHomePath(folder))
                                        .foregroundStyle(Palette.textPrimary)
                                        .lineLimit(1)
                                        .truncationMode(.head)
                                    Spacer()
                                    if folder == freshWorkingFolder {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(Palette.textDim)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    } header: {
                        Text("Working folder")
                    } footer: {
                        Text(mode == .teleport
                            ? "An absolute folder on your Mac is required."
                            : "An absolute folder on your Mac. Leave blank to start in your Mac home folder.")
                    }
                }

                if resuming { resumeSection }

                if !resuming || resumeSelection != nil {
                    Section {
                        if !loadingAccounts || !activeAccounts.accounts.isEmpty {
                        StartAccountPicker(catalog: activeAccounts, provider: effectiveBackend.rawValue,
                            selection: accountSelection, now: usageNow, allowAtLimit: allowAtLimit,
                            locked: resuming && effectiveBackend == .codex, sourceAccountId: handoffSourceAccountId)
                        }
                        if loadingAccounts { ProgressView("Checking accounts…") }
                        Button("Refresh reported usage", systemImage: "arrow.clockwise") {
                            Task { await loadAccounts(refresh: true) }
                        }.disabled(loadingAccounts)
                        if let accountError { Text(accountError).foregroundStyle(Palette.needs) }
                        if isAccountHandoff {
                            Text("Creates a new conversation with this history on your Mac. Pause the original first; both sessions share your files. Account settings and tools may differ.")
                                .font(.caption).foregroundStyle(Palette.textDim)
                        }
                    } header: {
                        Text(resuming ? "Continue with" : "Account")
                    } footer: {
                        Text("Runs on your Mac. Add or sign in to accounts in Conch’s Mac settings.")
                    }
                    .disabled(starting)
                }

                if mode != .teleport, !help {
                    Section {
                        Picker("Run in", selection: $host) {
                            Label("Terminal", systemImage: "terminal").tag("terminal")
                            Label("Background", systemImage: "server.rack").tag("background")
                        }.pickerStyle(.segmented)
                        if host == "background", bridge.state?.features?.sessionHosts != 1 {
                            Text("Update Conch on your Mac to use background sessions.").foregroundStyle(Palette.needs)
                        }
                    } header: { Text("Run on your Mac") } footer: {
                        Text(host == "background"
                            ? "Runs without a window. Chat here or open its terminal on your Mac. Keeps running when Conch closes."
                            : "Opens a Terminal window on your Mac. You can also chat here.")
                    }.disabled(starting)
                }

                if !help { startOptionsSection }

                if mode == .teleport {
                    Section {
                        Text("Teleport — create a local copy.")
                            .fontWeight(.semibold)
                        Text("Opens this Claude session in Terminal on your Mac, in \(freshWorkingFolder ?? "the selected folder"). New work stays on your Mac and does not update the original Claude app session. Requires internet access and the same Claude.ai account. Claude may switch Git branches and ask to stash local changes, including untracked files.")
                    }
                } else if mode == .new {
                    Section {
                        Text(freshFootnote)
                            .foregroundStyle(Palette.textDim)
                    }
                }

                if launched, error == nil {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Starting on your Mac…").foregroundStyle(Palette.textDim)
                        }
                    }
                }
                if let backgroundId {
                    Section {
                        // Its failure under it, not in `error`, as the Mac keeps it on the row: written over the
                        // notice, even a success's nil stopped the sheet closing onto the session once it checked in.
                        Button("Open startup terminal on Mac", systemImage: "terminal") {
                            Task { terminalFailure = await bridge.openAgentTerminal(sessionId: backgroundId) }
                        }
                        if let terminalFailure {
                            Text(terminalFailure).font(.caption).foregroundStyle(Palette.needs)
                        }
                    }
                }
                if let error {
                    Section {
                        Text(error)
                            .foregroundStyle(Palette.needs)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Palette.bg)
            .navigationTitle(help ? "Help with conch" : (mode == .teleport ? "Teleport by ID…" : (resuming ? "Resume session" : "New session")))
            .disabled(starting)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(starting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(mode == .teleport ? "Open in Terminal" : (isAccountHandoff ? "Continue" : (resuming ? "Resume" : "Start"))) { start() }
                        .disabled(!canStart)
                }
            }
        }
        .task(id: effectiveBackend) { await loadAccounts() }
        // Closed while waiting: stop watching, so a late check-in doesn't open a session you walked away from.
        .onDisappear { startTask?.cancel() }
        .onChange(of: resumeSelection?.id) { _, _ in resumeAccountId = nil }
        .onReceive(Timer.publish(every: 30, on: .main, in: .common).autoconnect()) { usageNow = $0 }
        .alert("Opened in Terminal on your Mac", isPresented: $openedTeleport) {
            Button("Done") { dismiss() }
        } message: {
            Text("Continue in Terminal on your Mac to open your local copy. Claude may ask you to sign in or trust the folder. This does not confirm that the session downloaded or the workspace is ready.")
        }
        .alert(
            "Do you trust this folder?",
            isPresented: Binding(
                get: { pendingTrust != nil },
                set: { if !$0 { pendingTrust = nil } }
            )
        ) {
            // The agent's own two options, in its own words — the same alert the Mac
            // shows, because it is the agent's question, not conch's.
            Button(effectiveBackend == .codex ? "Yes, continue" : "Yes, I trust this folder") {
                guard let cwd = pendingTrust else { return }
                pendingTrust = nil
                trust.trust(cwd)
                start()
            }
            Button(effectiveBackend == .codex ? "No, cancel" : "No, exit", role: .cancel) { pendingTrust = nil }
        } message: {
            Text(effectiveBackend == .codex
                ? "\(pendingTrust ?? "")\n\nWorking with untrusted contents comes with "
                    + "higher risk of prompt injection. Trusting the directory allows "
                    + "project-local config, hooks, and exec policies to load.\n\n"
                    + "conch will tell Codex this for this session only, and will not "
                    + "change your Codex configuration."
                : "\(pendingTrust ?? "")\n\nQuick safety check: Is this a project you created "
                    + "or one you trust? (Like your own code, a well-known open source project, "
                    + "or work from your team). If not, take a moment to review what's in this "
                    + "folder first.\n\nClaude Code'll be able to read, edit, and execute files "
                    + "here.\n\nconch will give Claude Code this answer in Terminal on your Mac, "
                    + "where Claude Code remembers it for this folder."
            )
        }
        // `task(id:)` rather than `onChange`, so this fires when the sheet
        // APPEARS already in resume mode as well as when the toggle flips —
        // keying it to the toggle alone left a sheet opened straight into
        // resume mode with nothing loaded. Keyed on the query too: the daemon
        // filters server-side and answers in milliseconds, so a keystroke can
        // simply ask again rather than filtering a stale local copy.
        // The toggle starts from the persisted `bypass-permissions` setting —
        // the same default the daemon applies when nothing is sent — and only
        // seeds an untouched toggle, never one the person already flipped.
        .task {
            guard case let .loaded(settings, _) = await bridge.fetchSettings(),
                  case let .bool(value)? = settings.first(where: { $0.key == "bypass-permissions" })?.value,
                  optionValues["bypass-permissions"] == nil
            else { return }
            optionValues["bypass-permissions"] = .bool(value)
        }
        .task(id: "\(resuming):\(resumeQuery)") {
            guard resuming else { return }
            isLoadingResumable = true
            resumable = await bridge.resumableSessions(query: resumeQuery)
            isLoadingResumable = false
        }
    }

    @ViewBuilder
    private var resumeSection: some View {
        Section {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(Palette.textFaint)
                TextField(searchPrompt, text: $resumeQuery)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
            .listRowBackground(Palette.bg)

            if isLoadingResumable {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Reading your history…")
                        .foregroundStyle(Palette.textFaint)
                }
                .listRowBackground(Palette.bg)
            } else if resumable.isEmpty {
                Text(resumeQuery.isEmpty
                    ? "No past sessions found"
                    : "Nothing matches \u{201C}\(resumeQuery)\u{201D}")
                    .foregroundStyle(Palette.textFaint)
                    .listRowBackground(Palette.bg)
            } else {
                ForEach(resumable) { session in
                    Button {
                        resumeSelection = session
                    } label: {
                        ResumableRow(session: session, isSelected: resumeSelection?.id == session.id)
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(
                        resumeSelection?.id == session.id ? Palette.raised : Palette.bg
                    )
                }
            }
        } footer: {
            Text(footnote)
        }
    }

    /// The count is reassurance: it says the history is there before you've
    /// typed anything that proves it.
    private var searchPrompt: String {
        resumable.isEmpty ? "Search past sessions" : "Search \(resumable.count) past sessions"
    }

    /// Say where it will actually land — the thing a resume can silently get
    /// wrong: the same conversation reopened in the wrong folder is a
    /// conversation about files that are not there.
    private var footnote: String {
        guard let picked = resumeSelection else {
            return "Pick a session to restart. It reopens with its own agent, in its own folder."
        }
        let agent = picked.backend.lowercased() == "codex" ? "Codex" : "Claude"
        return "Restarts \(agent) in \(picked.shortCwd), \(sessionHost == "background" ? "in the background" : "in a new Terminal window") on your Mac."
    }

    /// Say where a fresh session will land, the way the resume footnote does:
    /// a blank field is not "nowhere", it is the Mac's home folder, and that
    /// is worth reading before tapping Start.
    private var freshFootnote: String {
        if help {
            return "Opens Claude in conch\u{2019}s own folder, \(sessionHost == "background" ? "in the background" : "in a new Terminal window") on your Mac."
        }
        let folder = freshWorkingFolder.map(shortHomePath) ?? "your Mac home folder"
        return "Opens \(backend.title) in \(folder), \(sessionHost == "background" ? "in the background" : "in a new Terminal window") on your Mac."
    }

    private func start() {
        guard canStart else { return }
        starting = true
        error = nil
        startTask = Task {
            let before = Set((bridge.state?.rows ?? []).map(\.id))
            let cwd = resuming ? resumeSelection?.cwd : freshWorkingFolder
            let outcome = await bridge.startSession(
                backend: effectiveBackend,
                host: sessionHost,
                resumeSessionId: resuming ? resumeSelection?.sessionId : nil,
                teleportSessionId: mode == .teleport ? teleportSessionId : nil,
                claudeAccountId: effectiveBackend == .claude ? selectedAccountId : nil,
                claudeSourceAccountId: isAccountHandoff ? (resumeSelection?.claudeAccountId ?? "default") : nil,
                codexAccountId: effectiveBackend == .codex ? selectedAccountId : nil,
                cwd: cwd,
                // For the folder sent, or, sending none, for the one the Mac said it runs in: the yes the daemon asked for.
                trustFolder: trust.trustFolder(sent: cwd, help: help),
                options: sentOptions,
                help: help
            )
            starting = false
            switch outcome {
            case .failed:
                // The daemon's words when it has them ("session directory
                // does not exist: …"); the generic line only when it has none.
                error = bridge.lastError ?? "Couldn't start that session."
            case let .needsTrust(folder):
                // A blank field and Help name no folder; the Mac just said which one it runs in, so a yes goes back for it.
                trust.asked(about: folder, sent: cwd, help: help)
                pendingTrust = folder
            case let .started(sessionId, background):
                if !resuming, let folder = freshWorkingFolder {
                    // Help's folder is conch's own, not one this phone chose.
                    if !help { recents = RecentFolders.remember(folder) }
                }
                if mode == .teleport {
                    openedTeleport = true
                    return
                }
                backgroundId = background
                launched = true
                // Started is not running: close onto the session once it checks in, as the Mac's sheet does.
                let watch = StartedSessionWatch(
                    backend: effectiveBackend.rawValue,
                    accountId: selectedAccountId,
                    expectedId: sessionId ?? (resuming ? resumeSelection?.sessionId : nil),
                    before: before
                )
                if let appeared = await waitForSession(watch, rounds: 40) {
                    open(appeared)
                    return
                }
                guard !Task.isCancelled else { return }
                let notice = StartedSessionWatch.notCheckedIn(backend: effectiveBackend.rawValue, background: background != nil, onPhone: true)
                error = notice
                // And keep watching: answered on the Mac, it checks in later, and the sheet
                // shouldn't sit on this notice over a session that is already running.
                if let id = await waitForSession(watch, rounds: 360), error == notice { open(id) }
            }
        }
    }

    /// Polls the ledger every half second for the launched session; nil once `rounds` run out or the sheet closed.
    private func waitForSession(_ watch: StartedSessionWatch, rounds: Int) async -> String? {
        for _ in 0..<rounds {
            let rows = (bridge.state?.rows ?? []).map {
                StartedSessionWatch.Row(id: $0.id, backend: $0.backend, parentSessionId: $0.parentSessionId,
                                        accountId: $0.claudeAccountId ?? $0.codexAccountId)
            }
            if let id = watch.match(in: rows) { return id }
            try? await Task.sleep(for: .milliseconds(500))
            if Task.isCancelled { return nil }
        }
        return nil
    }

    private func open(_ id: String) {
        onStarted(id)
        dismiss()
    }

    private func loadAccounts(refresh: Bool = false) async {
        let provider = effectiveBackend
        loadingAccounts = true
        accountError = nil
        let catalog = await bridge.startAccounts(provider: provider, refresh: refresh)
        guard !Task.isCancelled else { return }
        if let catalog {
            if provider == .codex { codexAccounts = catalog }
            else { claudeAccounts = catalog }
        } else {
            accountError = "Couldn’t check accounts on your Mac. Try refreshing."
        }
        loadingAccounts = false
    }

    private var freshWorkingFolder: String? {
        if help { return nil }
        let trimmed = workingFolder.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// The table for the agent this launch will run; a resume-only entry only
    /// while resuming, so the sheet never shows a switch that does nothing.
    private var shownOptions: [StartOption] {
        StartOption.table(for: effectiveBackend).filter { !$0.resumeOnly || resuming }
            .filter { !(isAccountHandoff && $0.name == "fork-session") }
    }

    /// Exactly the shown options the person set. The daemon validates them. Help is a fixed recipe.
    private var sentOptions: [String: Any] {
        guard !help else { return [:] }
        var sent: [String: Any] = [:]
        for option in shownOptions {
            if let value = optionValues[option.name] { sent[option.name] = value.wire }
        }
        return sent
    }

    private var startOptionsSection: some View {
        Section {
            DisclosureGroup("Advanced", isExpanded: $advanced) {
            Toggle("Allow accounts at their included limit", isOn: $allowAtLimit)
            Text("For accounts with extra usage already enabled. Conch doesn’t change billing settings.")
                .font(.caption).foregroundStyle(Palette.textDim)
            ForEach(shownOptions) { option in
                VStack(alignment: .leading, spacing: 4) {
                    switch option.kind {
                    case .toggle:
                        // Unset until the Mac says what the persisted default
                        // is, and if it never does the daemon applies that
                        // default: say so, rather than show a switch that is off.
                        if option.name == "bypass-permissions", optionValues[option.name] == nil {
                            HStack {
                                Text(option.name)
                                Spacer()
                                Menu("uses your Mac's default") {
                                    Button("On") { optionValues[option.name] = .bool(true) }
                                    Button("Off") { optionValues[option.name] = .bool(false) }
                                }
                            }
                        } else {
                            Toggle(option.name, isOn: toggleBinding(option.name))
                        }
                    case let .choice(choices):
                        // Segmented while the words fit a phone; a menu for
                        // the longer lists (Claude's permission modes).
                        if choices.count <= 3 {
                            Text(option.name)
                            Picker(option.name, selection: textBinding(option.name)) {
                                Text("Default").tag("")
                                ForEach(choices, id: \.self) { choice in
                                    Text(choice).tag(choice)
                                }
                            }
                            .pickerStyle(.segmented)
                            .labelsHidden()
                        } else {
                            Picker(option.name, selection: textBinding(option.name)) {
                                Text("Default").tag("")
                                ForEach(choices, id: \.self) { choice in
                                    Text(choice).tag(choice)
                                }
                            }
                            .pickerStyle(.menu)
                        }
                    case .text:
                        TextField(option.name, text: textBinding(option.name), prompt: Text("default"))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    Text(option.help)
                        .font(.caption)
                        .foregroundStyle(Palette.textDim)
                }
            }
            }
        } footer: {
            Text(permissionsSummary)
        }
        .disabled(starting)
    }

    private func toggleBinding(_ name: String) -> Binding<Bool> {
        Binding(
            get: {
                if case let .bool(on)? = optionValues[name] { return on }
                return false
            },
            set: { optionValues[name] = .bool($0) }
        )
    }

    /// Empty is the agent's default, and is not sent.
    private func textBinding(_ name: String) -> Binding<String> {
        Binding(
            get: {
                if case let .string(text)? = optionValues[name] { return text }
                return ""
            },
            set: { optionValues[name] = $0.isEmpty ? nil : .string($0) }
        )
    }
}

/// Folders this phone has started fresh sessions in, newest first, in
/// UserDefaults. The first entry is the last one used.
// ponytail: five strings in UserDefaults; a folder browser over the wire is
// the next slice, when typing a path on a phone proves too much.
enum RecentFolders {
    static let key = "recentWorkingFolders"
    static let limit = 5

    static func load() -> [String] {
        UserDefaults.standard.stringArray(forKey: key) ?? []
    }

    @discardableResult
    static func remember(_ folder: String) -> [String] {
        let updated = Array(([folder] + load().filter { $0 != folder }).prefix(limit))
        UserDefaults.standard.set(updated, forKey: key)
        return updated
    }
}

/// One row in the resume picker: agent mark, label, location under it, and
/// how long ago the session was left — the same fields the Mac's picker
/// shows, laid out with this app's own row idioms (`AgentBadge`, `Type`,
/// `Palette`) instead of transplanted AppKit chrome.
private struct ResumableRow: View {
    let session: ResumableSession
    let isSelected: Bool

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                    Text(session.label)
                        .font(Type.sessionName)
                        .foregroundStyle(Palette.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    AgentBadge(backend: session.backend)
                }
                Text(session.shortCwd)
                    .font(Type.caption)
                    .foregroundStyle(Palette.textFaint)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let account = session.accountLabel {
                    Text(account).font(Type.caption).foregroundStyle(Palette.textDim).lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            Text(session.age)
                .font(Type.caption.monospacedDigit())
                .foregroundStyle(Palette.textFaint)

            if isSelected {
                Image(systemName: "checkmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Palette.micOpen)
            }
        }
        .contentShape(Rectangle())
        .padding(.vertical, 2)
    }
}

/// The Mac's natural voices on the phone, by the same rules and words as the Mac's window (`NaturalVoicesNotices`,
/// ConchDesign): the published status stepped through them, what was dismissed remembered, the back line faded on time.
@MainActor
final class VoicesNoticeModel: ObservableObject {
    static let memoryKey = "conch.naturalVoicesNotice"

    @Published private(set) var notice: NaturalVoicesNotice?
    /// The daemon's own sentence, which Why? shows.
    @Published private(set) var detail: String?
    private var memory: NaturalVoicesNoticeMemory
    private var report: NaturalVoicesReport?
    private var fade: Task<Void, Never>?

    init() {
        memory = UserDefaults.standard.data(forKey: Self.memoryKey)
            .flatMap { try? JSONDecoder().decode(NaturalVoicesNoticeMemory.self, from: $0) } ?? NaturalVoicesNoticeMemory()
    }

    func update(_ report: NaturalVoicesReport?) {
        self.report = report
        let now = Date().timeIntervalSince1970
        let step = NaturalVoicesNotices.step(memory, report: report, now: now)
        remember(step.memory)
        if notice != step.notice { notice = step.notice }
        if detail != report?.detail { detail = report?.detail }
        fade?.cancel()
        guard let at = NaturalVoicesNotices.nextChange(memory, now: now) else { return }
        fade = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(0, at - Date().timeIntervalSince1970) * 1_000_000_000) + 50_000_000)
            guard !Task.isCancelled, let self else { return }
            self.update(self.report)
        }
    }

    func dismiss() {
        guard let key = notice?.key else { return }
        remember(NaturalVoicesNotices.dismiss(memory, key: key))
        notice = nil
    }

    private func remember(_ next: NaturalVoicesNoticeMemory) {
        guard next != memory else { return }
        memory = next
        if let data = try? JSONEncoder().encode(next) { UserDefaults.standard.set(data, forKey: Self.memoryKey) }
    }
}

/// One quiet line at the top of the list, like the connection line: the words, Why? for a line that needs you (the
/// Mac's own sentence, since the fix lives there), and a dismiss for it.
struct VoicesNoticeRow: View {
    let notice: NaturalVoicesNotice
    let detail: String?
    let onDismiss: () -> Void
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Image(systemName: notice.tone == .needsYou ? "waveform.slash" : "waveform")
                    .font(.system(size: 12))
                    .accessibilityHidden(true)
                Text(notice.text)
                    .font(Type.caption)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if notice.action != nil, detail != nil {
                    Button(expanded ? "Hide" : "Why?") { expanded.toggle() }
                        .font(Type.caption.weight(.medium))
                        .foregroundStyle(Palette.micOpen)
                        .buttonStyle(.borderless)
                }
                if notice.dismissible {
                    Button(action: onDismiss) {
                        Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(Palette.textFaint)
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Dismiss")
                }
            }
            .foregroundStyle(notice.tone == .needsYou ? Palette.caution : Palette.textDim)
            if expanded, let detail {
                Text(notice.action == .tryAgain ? "\(detail) Try again from conch on your Mac." : detail)
                    .font(Type.caption)
                    .foregroundStyle(Palette.textFaint)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
        }
        .transition(.opacity)
    }
}
