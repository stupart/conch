import ConchDesign
import AppKit
import Combine
import Foundation

/// Where this Mac's unaccounted-for sends are kept between launches, the same way the phone
/// keeps its own. An outcome can arrive after the app was killed and reopened.
private let conchMacOutboxKey = "conch.mac.outbox"

enum DaemonLiveness: Equatable, Sendable {
    case checking
    case alive
    case dead
    case stalled
}

struct SessionDismissUndo: Equatable, Sendable {
    let id: String
    let label: String
}

@MainActor
final class StateStore: ObservableObject {
    /// A debug request to open the capability inspector, by session id (empty
    /// means the selected row). Cleared by the view once it acts on it.
    @Published var debugInspectRequest: String?

    @Published private(set) var state: PublishedState?
    @Published private(set) var daemonMessage: String?
    @Published private(set) var liveness = DaemonLiveness.checking
    @Published private(set) var isLedgerFrozen = false
    @Published private(set) var rowMessages: [String: String] = [:]
    @Published private(set) var startingChief = false
    @Published private(set) var chiefStartFailure: String?
    @Published private(set) var undoDismissal: SessionDismissUndo?
    @Published private(set) var newerDaemonWarningVisible = false
    /// The other half of the product. See PluginPresence — computed once at
    /// launch, because installing a plugin means restarting the editor anyway.
    @Published private(set) var pluginHintVisible = false
    /// A newer build is sitting on disk; this process is still the old one.
    @Published private(set) var staleBuild = false
    @Published private(set) var isLogDrawerOpen = false
    @Published private(set) var logLines: [String] = []
    /// Messages sent from this Mac that the transcript has not shown yet.
    ///
    /// The user reported that messages he sent didn't show in the Mac app, and asked for what the
    /// phone does: an instant response on send, confirmed with a checkmark. A send used to
    /// vanish into the composer and reappear only when the daemon next read the transcript,
    /// which can be many seconds; nothing on screen said it had gone anywhere.
    ///
    /// `ConchOutbox` is the phone's type, not a copy of it, so the two devices cannot come to
    /// disagree about what "sent" means. Persisted for the same reason the phone persists it:
    /// the answer outlives the request that carried the words.
    @Published private(set) var outbox = ConchOutbox.decode(UserDefaults.standard.data(forKey: conchMacOutboxKey)) {
        didSet { UserDefaults.standard.set(outbox.encoded(), forKey: conchMacOutboxKey) }
    }

    private static let snapshotFreshness: TimeInterval = 45
    private static let failedProbeSpacing: TimeInterval = 2
    private static let stuckMicAge: TimeInterval = 30
    private static let undoLifetimeNanoseconds: UInt64 = 6_000_000_000
    // Terminal automation plus clean-exit verification can legitimately take
    // several seconds; timing out first invites a duplicate start or a second
    // close against a session already leaving normally.
    private static let sessionLifecycleTimeout: TimeInterval = 12
    /// A close outlasts the daemon's own worst case, or a close that worked reads as
    /// "Daemon did not reply": up to 10 s for Terminal to raise the tab, 10 s for it to
    /// take Ctrl-D, 15 s for the agent to leave (`CLOSE_TIMED_STEPS_MS`), plus the
    /// lookups before them. 2026-10-05: a 41 MB session's Terminal missed the old 4 s
    /// budget, and another session left slower than the old 4 s wait.
    private static let sessionCloseTimeout: TimeInterval = 45
    /// A restart closes (up to the close's own 45 s) and then opens a Terminal window.
    private static let sessionRestartTimeout: TimeInterval = 55
    /// A session command (a send, dismiss, restore, prioritize) answers at once, unless the daemon's one thread is busy
    /// for a moment. The socket's 1 s default read a daemon a second behind as "daemon did not reply" and filed it as a
    /// failure, after the daemon had done what was asked (2026-11-11). 4 s, as the daemon's own budget for a request.
    private static let sessionCommandTimeout: TimeInterval = 4

    private let reader: StateSnapshotReader
    private let socketClient: ConchSocketClient
    /// Recorded history for the transcript (`HistoryStore`).
    let history: HistoryStore
    private var sourceState: PublishedState?
    /// The newest delivery outcome already accounted for. `nil` until the first snapshot, so
    /// opening the app never replays a failure from before it was running.
    private var lastDeliveryAt: TimeInterval?
    /// Each session's user messages at the last look, so the transcript's own copy of a message
    /// is told apart from an older line that happens to say the same thing.
    private var seenUserItems: [String: Set<String>] = [:]
    private var pollingTask: Task<Void, Never>?
    private var deliveryTask: Task<Bool, Never>?
    private var probeTask: Task<Void, Never>?
    private var sessionCommandTask: Task<Void, Never>?
    private var sessionLifecycleTask: Task<Void, Never>?
    private var undoTask: Task<Void, Never>?
    private var controlSequence = 0

    private var labelOverrides: [SessionRow.ID: LabelOverride] = [:]
    private var optimisticDismissals: [SessionRow.ID: DismissalOverlay] = [:]
    private var optimisticRestores: [SessionRow.ID: RestoreOverlay] = [:]
    private var commandGenerations: [SessionRow.ID: Int] = [:]
    private var latestEnqueuedCommands: [SessionRow.ID: EnqueuedSessionCommand] = [:]
    private var dismissCompletions: [SessionRow.ID: DismissCommandCompletion] = [:]
    private var transportErrorSessionIDs: Set<SessionRow.ID> = []
    private var dockBadgeCount = 0
    private var undoGeneration = 0
    private var dismissedNewerDaemonVersion: Int?
    private static let pluginHintDismissedKey = "conch.pluginHintDismissed"

    private var lastConfirmedAliveAt: Date?
    private var lastProbeAttemptAt: Date?
    private var probeFailure: ProbeFailure?

    init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        let snapshotURL = Self.fileURL(
            environment["CONCH_STATE_FILE"],
            defaultPath: "/tmp/conch-sessions.json"
        )
        let logURL = Self.fileURL(
            environment["CONCH_LOG_FILE"],
            defaultPath: "/tmp/conch-daemon.log"
        )
        let reader = StateSnapshotReader(
            snapshotURL: snapshotURL,
            logURL: logURL
        )
        self.reader = reader
        let socket = ConchSocketClient(environment: environment)
        socketClient = socket
        history = HistoryStore(client: socket)
        pluginHintVisible = !UserDefaults.standard.bool(forKey: Self.pluginHintDismissedKey)
            && !PluginPresence.isInstalled()

        pollingTask = Task { @MainActor [weak self, reader] in
            while !Task.isCancelled {
                guard let self else { return }
                // Cheap, and it is the difference between staring at a bug that
                // was fixed hours ago and knowing to relaunch.
                if !staleBuild, BuildFreshness.installedIsNewer { staleBuild = true }
                let result = await reader.read(includeLog: isLogDrawerOpen)
                if let snapshot = result.snapshot {
                    if result.fresh { accept(snapshot) } else { revisit(snapshot) }
                }
                if !result.logLines.isEmpty {
                    appendLogLines(result.logLines)
                }
                evaluateLiveness()
                // Opening comes before the capture: a request to photograph a
                // sheet has to reach the view a poll earlier than the shot. So does
                // showing a session (`conch parity`): the same as picking its row.
                if let wanted = DebugSnapshot.pendingSelection() {
                    NotificationCenter.default.post(name: .selectSessionFromStatusItem, object: wanted)
                }
                if let wanted = DebugSnapshot.pendingInspection() { debugInspectRequest = wanted }
                DebugSnapshot.serviceRequest()

                do {
                    try await Task.sleep(nanoseconds: 250_000_000)
                } catch {
                    return
                }
            }
        }
        frontWindow = FrontWindowObserver { [weak self] surface, app in
            self?.reportFrontWindow(surface, app: app)
        }
    }

    deinit {
        pollingTask?.cancel()
        deliveryTask?.cancel()
        probeTask?.cancel()
        sessionCommandTask?.cancel()
        sessionLifecycleTask?.cancel()
        undoTask?.cancel()
    }

    @discardableResult
    func send(_ event: ConchDaemonEvent) -> Task<Bool, Never> {
        controlSequence &+= 1
        let sequence = controlSequence
        let socketClient = socketClient
        let previousDelivery = deliveryTask
        // Read at the press, before the daemon raises anything: a send that
        // did not start with conch in front has no front to hand back.
        let refocus = event.awaitDelivery == true && NSApp.isActive
        // if/else, not a ternary: `cond ? { closure } : nil` crashes the type
        // checker here ("failed to produce diagnostic").
        let whenDelivered: (@Sendable () async -> Void)?
        if refocus {
            whenDelivered = { await StateStore.refocusAfterDelivery() }
        } else {
            whenDelivered = nil
        }

        // A send that doesn't land says why, on the row it was sent to, in the same
        // sentence the phone shows. Cleared at the press so an old cause never sits
        // under a new message.
        let failedSessionID = event.type == .inject ? event.sessionId : nil
        if let failedSessionID { rowMessages[failedSessionID] = nil }

        // The message appears the instant it is sent, as a bubble the transcript has not caught
        // up to yet.
        //
        // Begun HERE rather than in the composer because the composer is not the only sender:
        // the deliverable pane's notes type into a session too, and a bubble only one of them produced
        // would be a second behaviour to keep in step. Every inject routes through this one
        // function, so every inject gets an entry — and the id it is filed under is the one the
        // event already minted, which is what a late outcome comes back against.
        // Not an answer to a question: its card says "Submitted" itself, and its words never
        // come back as a message, so a bubble would sit there for the full ten minutes.
        if event.type == .inject, event.answers == nil, let opId = event.opId, let session = event.sessionId,
           let words = event.announce, !words.isEmpty {
            _ = outbox.begin(ConchOutboxEntry(
                id: opId,
                session: session,
                text: words,
                earlierUserItems: seenUserItems[session] ?? []
            ))
        }
        let whenNotDelivered: (@Sendable (String) -> Void)? = failedSessionID.map { id in
            { [weak self] sentence in
                Task { @MainActor in self?.rowMessages[id] = sentence }
            }
        }

        let task = Task { @MainActor [weak self] in
            // Bounded, because this chain used to be unlimited.
            //
            // Every control waits for the one before it, which is right: each
            // send opens its own socket, so without ordering a stop could
            // overtake the wake it was meant to end. But an UNBOUNDED wait
            // makes one slow send swallow every press behind it. The daemon log
            // caught it: a stop pressed at ~19:13:56 and a second one at
            // 19:14:15 both arrived in the same second, nineteen seconds after
            // the first press, with the user saying in between that it hadn't
            // stopped listening, so he was pressing again — into a mic
            // that was still open because his stop was still queued.
            //
            // A healthy send over a unix socket is sub-millisecond, so this
            // waits far longer than ordering ever needs and then proceeds. The
            // previous delivery is NOT cancelled; it finishes on its own.
            await Self.awaitDelivery(previousDelivery, within: .milliseconds(250))
            guard !Task.isCancelled else { return false }
            let delivered = await socketClient.send(event, whenDelivered: whenDelivered, whenNotDelivered: whenNotDelivered)
            if let self, !delivered {
                if controlSequence == sequence {
                    forceLivenessProbe()
                }
                reportAppError(
                    operation: "control.\(event.type.rawValue)",
                    message: "Could not deliver control to the daemon",
                    sessionId: event.sessionId
                )
            }
            return delivered
        }
        deliveryTask = task
        return task
    }

    /// Wait for a prior delivery, but never longer than `timeout`.
    ///
    /// Racing rather than cancelling: whichever finishes first releases the
    /// caller, and the delivery keeps going either way. A control that is late
    /// is still worth sending — it is a person pressing a button.
    private static func awaitDelivery(
        _ delivery: Task<Bool, Never>?,
        within timeout: Duration
    ) async {
        guard let delivery else { return }
        await withTaskGroup(of: Void.self) { group in
            group.addTask { _ = await delivery.value }
            group.addTask { try? await Task.sleep(for: timeout) }
            await group.next()
            group.cancelAll()
        }
    }

    /// Take the front back after conch typed into a session's Terminal window.
    ///
    /// The daemon activates Terminal to type (`focusSessionWindow`). "conch
    /// raised it" means: conch was active at the press (the caller checks) and
    /// Terminal is the frontmost app now the keystrokes are done. Move to any
    /// other app meanwhile and that app is in front, so it stays there.
    /// Activating restores conch's key window as it was — a sheet keeps its
    /// field, the selected session is untouched.
    // ponytail: a Cmd-Tab to Terminal by hand mid-send looks identical and is handed back too; watch NSWorkspace activations if that ever bites.
    private static func refocusAfterDelivery() {
        guard !NSApp.isActive, NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.Terminal" else { return }
        NSApp.activate(ignoringOtherApps: true)
    }

    /// The same hand-back for a session command the daemon TYPES (`/model`,
    /// the `/rename` sync), which raises Terminal just as a send does. Read at
    /// the press, before the daemon raises anything; nil when conch was not in
    /// front, and then the command does not ask to hear about delivery at all.
    private static func refocusWhenDelivered() -> SteeredDelivery? {
        guard NSApp.isActive else { return nil }
        return SteeredDelivery(whenDelivered: { await StateStore.refocusAfterDelivery() })
    }

    /// A typed session command's hand-back. 2026-11-11: it held the floating input where it was until the typing was done
    /// (`ComposerSteering`), which went with the old overlays; the hand-back is what is left.
    private struct SteeredDelivery: Sendable {
        let whenDelivered: @Sendable () async -> Void
    }

    /// Tell the daemon the machine woke.
    ///
    /// The app gets `NSWorkspace.didWakeNotification`; the daemon, being a Bun
    /// process, gets nothing. Its relay socket died during sleep without a
    /// close frame ever arriving, so without being told it sits inside a
    /// backoff of up to thirty seconds having noticed nothing — which is what
    /// "a tough time connecting" after a lid-open actually was.
    ///
    /// Fire and forget: a failed notification just means the daemon falls back
    /// to noticing the gap itself, a little later.
    func reportSystemWake() {
        Task { await socketClient.notify(["kind": "system-woke"]) }
    }

    /// Bring back the sessions conch held after a restart it wasn't watching, or let them go (`restart-recovery.ts`).
    func restoreSessions(accept: Bool) {
        Task { _ = await socketClient.request(ConchRestoreSessionsRequest(accept: accept), timeout: 5) }
    }

    /// The notice that sessions came back after a restart has been read.
    func dismissRestored() {
        Task { await socketClient.notify(["kind": "restore-dismissed"]) }
    }

    func forceLivenessProbe() {
        scheduleProbe(force: true)
    }

    func dismissNewerDaemonWarning() {
        guard let version = sourceState?.v, version > PublishedState.knownVersion else {
            return
        }
        dismissedNewerDaemonVersion = version
        updateNewerDaemonWarning()
    }

    func toggleLogDrawer() {
        isLogDrawerOpen.toggle()
    }

    func renameSession(id: SessionRow.ID, label: String) {
        rowMessages[id] = nil
        transportErrorSessionIDs.remove(id)
        enqueueSessionCommand(
            id: id,
            command: .rename,
            label: label,
            fallbackDismissedRow: nil,
            steered: Self.refocusWhenDelivered()
        )
    }

    func dismissSession(_ row: SessionRow) {
        rowMessages[row.id] = nil
        transportErrorSessionIDs.remove(row.id)
        let dismissedRow = DismissedSessionRow(id: row.id, label: row.label)
        let context = enqueueSessionCommand(
            id: row.id,
            command: .dismiss,
            label: nil,
            fallbackDismissedRow: dismissedRow
        )
        optimisticRestores[row.id] = nil
        optimisticDismissals[row.id] = DismissalOverlay(
            row: dismissedRow,
            generation: context.generation,
            baselineTimestamp: context.baselineTimestamp
        )
        showUndo(for: row.id, label: row.label)
        rebuildPresentedState()
    }

    func restoreSession(id: SessionRow.ID, label: String) {
        let fallback = optimisticDismissals[id]?.row
            ?? state?.dismissedRows.first(where: { $0.id == id })
            ?? DismissedSessionRow(id: id, label: label)

        rowMessages[id] = nil
        transportErrorSessionIDs.remove(id)
        let context = enqueueSessionCommand(
            id: id,
            command: .restore,
            label: nil,
            fallbackDismissedRow: fallback
        )
        optimisticDismissals[id] = nil
        optimisticRestores[id] = RestoreOverlay(
            generation: context.generation,
            baselineTimestamp: context.baselineTimestamp
        )
        if undoDismissal?.id == id {
            clearUndo()
        }
        rebuildPresentedState()
    }

    func undoLastDismissal() {
        guard let undoDismissal else { return }
        restoreSession(id: undoDismissal.id, label: undoDismissal.label)
    }

    /// The daemon owns launch because it is the only layer that can guarantee a
    /// new agent stays outside conch's own tmux session.
    /// Past sessions that could be restarted, newest first.
    ///
    /// Returns an empty list rather than an error on failure: this feeds a
    /// picker that already says "No past sessions found", and a modal error on
    /// top of an empty list tells you the same thing twice.
    /// Bring a session's terminal window to the front (C10). Fire and forget:
    /// the daemon answers before AppleScript has raised anything, and a
    /// session it only observes has nothing to raise — the row says so, and
    /// the title is not a button for those.
    /// Its value is the daemon's `changed`: there was a process to raise.
    @discardableResult
    func reveal(_ row: SessionRow) -> Task<Bool, Never> {
        guard row.revealable else { return Task { false } }
        let request = ConchSessionCommandRequest(sessionId: row.id, command: .reveal)
        return Task {
            guard case let .reply(data) = await socketClient.request(request),
                  case let .acknowledgement(ack)? = try? JSONDecoder().decode(ConchSessionCommandReply.self, from: data) else { return false }
            return ack.changed
        }
    }

    /// Open a background job no window is attached to in a new Terminal
    /// window (`claude attach`). Fire and forget, like reveal: the daemon
    /// answers before Terminal opens and records a failure itself. Once the
    /// window attaches, the row routes to it and this button goes away.
    /// Tell the daemon a deliverable has been looked at, so every surface agrees about it and
    /// a relaunch does not forget. Fire and forget, like reveal: whoever showed it has already
    /// greyed it, and the daemon's copy is what makes that survive and reach the phone.
    /// `path`: one of a folder deliverable's focus paths, opened in its viewer, for its mark to grey (`seen`).
    func markReviewViewed(sessionId: String, review: String, path: String? = nil) {
        let request = ConchSessionCommandRequest(sessionId: sessionId, command: .reviewViewed, review: review, path: path)
        Task { _ = await socketClient.request(request) }
    }

    /// What both observers last said, and where conch last staged something: a repeat says nothing,
    /// and the app conch staged into does not undo the staging while it gets there (ScreenReportGate).
    private var screenGate = ScreenReportGate<ConchScreenSurface>()

    /// The front-window observer, started with the store and living as long as it does.
    private var frontWindow: FrontWindowObserver?

    /// Takes the window snapshots the daemon asks for, for the phone.
    private lazy var windowPreviewer = WindowPreviewer(socket: socketClient)

    /// Draws the pages agents ask conch to capture (`conch_capture`).
    private lazy var pageCaptures = PageCaptureRequests(socket: socketClient)

    /// Posts the notices the daemon names for this Mac (`conch_notify`, conch's own alerts).
    private lazy var notices = NoticeDelivery(socket: socketClient)

    /// The conch-staged observer (docs/screen-context.md): tell the daemon what conch just put on
    /// screen and whose it is, so `showing` and `conch_on_screen` can say. Fire and forget, like
    /// markReviewViewed. Without `staged` it is conch's window showing a session, which counts only
    /// while conch is in front (a restore or a new session can move it behind another app), and not
    /// at all when it repeats the last report — the pill's own pick of what it just staged would
    /// otherwise replace the review it staged with nothing.
    func reportShowing(_ surface: ConchScreenSurface, app: ConchScreenApp? = nil, staged: ConchScreenStaged? = nil) {
        if staged != nil {
            screenGate.staged(surface, in: app?.bundleId, at: Date())
        } else if !NSApp.isActive || !screenGate.noticed(surface, in: nil, at: Date()) {
            return
        }
        let report = ConchScreenObservationReport(source: .conchStaged, surface: surface, app: app, staged: staged)
        sendScreenReport(report, of: surface)
    }

    /// The front-window observer's reading of the app in front: said when it is new, and not while
    /// the app conch just staged something into is still getting there.
    private func reportFrontWindow(_ surface: ConchScreenSurface, app: ConchScreenApp) {
        guard screenGate.noticed(surface, in: app.bundleId, at: Date()) else { return }
        let report = ConchScreenObservationReport(source: .frontWindow, surface: surface, app: app, staged: nil)
        sendScreenReport(report, of: surface)
    }

    /// A report counts as said once the daemon answers it. One it never heard — it was restarting, or didn't answer in
    /// time — is said again at the next reading, rather than dropped as a repeat of nothing. A refusal (`screen-error`)
    /// is an answer: said again, it would be refused again at every reading for as long as it showed.
    private func sendScreenReport(_ report: ConchScreenObservationReport, of surface: ConchScreenSurface) {
        let socketClient = socketClient
        Task { [weak self] in
            if case .reply = await socketClient.request(report) { return }
            self?.screenGate.unsaid(surface)
        }
    }

    /// Take an artifact — every version of it — off a session. The user had one removed by
    /// hand-editing reviews.json, because nothing else could. The daemon's own words go on the
    /// row when it refuses, so a Remove that did nothing never looks like one that worked; the
    /// tab itself goes when the next published state no longer holds it.
    func removeDeliverable(sessionId: String, artifact: String) {
        rowMessages[sessionId] = nil
        let request = ConchSessionCommandRequest(sessionId: sessionId, command: .reviewRemove, artifact: artifact)
        let socketClient = socketClient
        Task { [weak self] in
            let failure: String?
            switch await socketClient.request(request) {
            case let .reply(data):
                switch try? JSONDecoder().decode(ConchSessionCommandReply.self, from: data) {
                case .acknowledgement?: failure = nil
                case let .error(error)?: failure = error.error
                default: failure = "unexpected reply from daemon"
                }
            case .connectFailed: failure = "daemon not running"
            case .timeout: failure = "daemon did not reply"
            }
            self?.rowMessages[sessionId] = failure
        }
    }

    /// Approve a result (2026-10-05, the user's decision): the daemon marks it done, so it leaves Ready for you
    /// everywhere, and counts one piece of sea glass. Only a result whose agent asked can be (later on 2026-10-05), and
    /// its agent is sent `Approved: <label>.` once the 10 s undo window closes. The review pane, ↵ and the lagoon all
    /// come here. Answers whether the daemon approved it now (false: approved already, which changes nothing), or its
    /// refusal, which also goes on the row like a refused Remove.
    @discardableResult
    func approveReview(sessionId: String, review: String) async -> ReviewApproval.Reply {
        await approval(.reviewApprove, sessionId: sessionId, review: review)
    }

    /// ⌘Z within 10 s of approving, or the lagoon's Undo: the approval and its sea glass go back. Past 10 s the daemon
    /// refuses it, and that refusal is what this answers.
    @discardableResult
    func unapproveReview(sessionId: String, review: String) async -> ReviewApproval.Reply {
        await approval(.reviewUnapprove, sessionId: sessionId, review: review)
    }

    private func approval(_ command: ConchSessionCommand, sessionId: String, review: String) async -> ReviewApproval.Reply {
        rowMessages[sessionId] = nil
        let request = ConchSessionCommandRequest(sessionId: sessionId, command: command, review: review)
        let reply: ReviewApproval.Reply
        switch await socketClient.request(request) {
        case let .reply(data):
            switch try? JSONDecoder().decode(ConchSessionCommandReply.self, from: data) {
            case let .acknowledgement(ack)?: reply = .done(changed: ack.changed)
            case let .error(error)?: reply = .refused(error.error)
            default: reply = .refused("unexpected reply from daemon")
            }
        case .connectFailed: reply = .refused("daemon not running")
        case .timeout: reply = .refused("daemon did not reply")
        }
        if case let .refused(why) = reply { rowMessages[sessionId] = why }
        return reply
    }

    /// Both the title and its shortcut open the existing host; terminal focus keeps its established path.
    func openSessionLocation(_ row: SessionRow) {
        guard let location = row.location else { return }
        if location == .terminal { openAgentTerminal(row); return }
        rowMessages[row.id] = nil
        let socketClient = socketClient
        Task { [weak self] in
            let failure: String?
            switch await socketClient.request(SessionAppOpenRequest(sessionId: row.id), timeout: 6) {
            case let .reply(data):
                if let reply = try? JSONDecoder().decode(SessionAppOpenReply.self, from: data),
                   reply.kind == "session-open-app", reply.sessionId == row.id {
                    failure = reply.opened ? nil : (reply.reason ?? "Couldn't open this chat in Codex.")
                } else {
                    failure = (try? JSONDecoder().decode(ConchSessionErrorReply.self, from: data))?.error
                        ?? "Couldn't open this chat in Codex."
                }
            case .connectFailed: failure = "daemon not running"
            case .timeout: failure = "daemon did not reply"
            }
            self?.rowMessages[row.id] = failure
        }
    }

    /// The strip's Terminal button: bring the session's own terminal forward — its Terminal window and tab, out of the
    /// Dock, or its tmux window and pane in the terminal attached to it (`terminal-focus`, src/terminal-mirror.ts). Only
    /// on a press, and nothing else moves: the pane stays where it was and nothing is read. Why it couldn't goes on the
    /// row, in the daemon's words, like any other refused action.
    func openAgentTerminal(_ row: SessionRow) {
        guard row.hasAgentTerminal else { return }
        openStartupTerminal(row.id)
    }

    func openStartupTerminal(_ sessionId: String) {
        rowMessages[sessionId] = nil
        let request = ConchTerminalFocusRequest(sessionId: sessionId)
        let socketClient = socketClient
        Task { [weak self] in
            let failure: String?
            switch await socketClient.request(request, timeout: 6) {
            case let .reply(data):
                if let reply = try? JSONDecoder().decode(ConchTerminalFocusReply.self, from: data), reply.kind == "terminal-focus" {
                    failure = reply.focused ? nil : (reply.reason ?? "conch couldn't bring its terminal forward.")
                } else {
                    failure = (try? JSONDecoder().decode(ConchSessionErrorReply.self, from: data))?.error
                        ?? "conch couldn't bring its terminal forward."
                }
            case .connectFailed: failure = "daemon not running"
            case .timeout: failure = "daemon did not reply"
            }
            self?.rowMessages[sessionId] = failure
        }
    }

    func openInTerminal(_ row: SessionRow) {
        guard row.attachable else { return }
        let request = ConchSessionCommandRequest(sessionId: row.id, command: .attach)
        Task { _ = await socketClient.request(request) }
    }

    /// Change this session's model and/or effort, for this session only: the daemon drives the
    /// agent's own picker to it (src/session-settings.ts) and publishes how it went on the row
    /// (`settings.change`), which the header shows. A refusal before anything is typed — no
    /// daemon, a session with no terminal — lands on the row's message here, in its words.
    func setSessionSettings(id: SessionRow.ID, pick: SessionSettingsPick) {
        rowMessages[id] = nil
        let steered = Self.refocusWhenDelivered()
        let request = ConchSessionCommandRequest(
            sessionId: id,
            command: .setSettings,
            model: pick.model,
            effort: pick.effort,
            awaitDelivery: steered == nil ? nil : true
        )
        let socketClient = socketClient
        Task { [weak self] in
            let outcome = await socketClient.request(request, timeout: Self.sessionCommandTimeout, whenDelivered: steered?.whenDelivered)
            let failure: String?
            switch outcome {
            case let .reply(data):
                switch try? JSONDecoder().decode(ConchSessionCommandReply.self, from: data) {
                case let .acknowledgement(ack)?: failure = ack.changed ? nil : "not changed: the session has no terminal conch can drive"
                case let .error(error)?: failure = error.error
                default: failure = "unexpected reply from daemon"
                }
            case .connectFailed: failure = "daemon not running"
            case .timeout: failure = "daemon did not reply"
            }
            self?.rowMessages[id] = failure
        }
    }

    /// Change the session's model for this session only (B2): the same drive as
    /// `setSessionSettings`, through the agent's own picker. Returns the daemon's answer in its
    /// own words, because the inspector shows it verbatim rather than pretending to know what the
    /// agent did with it; the outcome itself arrives on the row.
    func setModel(id: SessionRow.ID, model: String) async -> String {
        let steered = Self.refocusWhenDelivered()
        let request = ConchSessionCommandRequest(
            sessionId: id,
            command: .setModel,
            model: model,
            awaitDelivery: steered == nil ? nil : true
        )
        let outcome = await socketClient.request(request, timeout: Self.sessionCommandTimeout, whenDelivered: steered?.whenDelivered)
        switch outcome {
        case let .reply(data):
            guard let reply = try? JSONDecoder().decode(ConchSessionCommandReply.self, from: data) else {
                return "invalid reply from daemon"
            }
            switch reply {
            case let .acknowledgement(acknowledgement):
                return acknowledgement.changed
                    ? "switching to \(model) for this session only…"
                    : "not sent: the session has no terminal window to type into"
            case let .error(error):
                return error.error
            case .unknown:
                return "unexpected reply from daemon"
            }
        case .connectFailed:
            return "daemon not running"
        case .timeout:
            return "daemon did not reply"
        }
    }

    /// What the daemon said to a config toggle: the plan (previewed or
    /// written), or its refusal in its own words.
    enum ConfigToggleOutcome: Equatable {
        case plan(ConchConfigToggleReply)
        case refused(String)
    }

    /// Ask the daemon to preview or write a plugin / MCP server switch (B3).
    /// The daemon owns the file; this only relays and never paraphrases.
    func toggleCapability(_ request: ConchConfigToggleRequest) async -> ConfigToggleOutcome {
        switch await socketClient.request(request, timeout: Self.sessionLifecycleTimeout) {
        case let .reply(data):
            if let error = try? JSONDecoder().decode(ConchSessionErrorReply.self, from: data) {
                return .refused(error.error)
            }
            if let reply = try? JSONDecoder().decode(ConchConfigToggleReply.self, from: data) {
                return .plan(reply)
            }
            return .refused("invalid reply from daemon")
        case .connectFailed:
            return .refused("daemon not running")
        case .timeout:
            return .refused("daemon did not reply")
        }
    }

    /// Put back the previous version of a file a switch wrote: nil once it is back, else the daemon's own words.
    func putBackConfig(file: String) async -> String? {
        struct Restored: Decodable { let kind: String }
        switch await socketClient.request(ConchConfigRollbackRequest(file: file), timeout: Self.sessionLifecycleTimeout) {
        case let .reply(data):
            if let error = try? JSONDecoder().decode(ConchSessionErrorReply.self, from: data) { return error.error }
            return (try? JSONDecoder().decode(Restored.self, from: data))?.kind == "config-rollback" ? nil : "invalid reply from daemon"
        case .connectFailed:
            return "daemon not running"
        case .timeout:
            return "daemon did not reply"
        }
    }

    func resumableSessions(query: String) async -> [ResumableSession] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let outcome = await socketClient.request(
            ConchResumableRequest(query: trimmed.isEmpty ? nil : trimmed),
            timeout: Self.sessionLifecycleTimeout
        )
        guard case let .reply(data) = outcome,
              let reply = try? JSONDecoder().decode(ConchResumableReply.self, from: data)
        else {
            reportAppError(operation: "resumable", message: "Could not read past sessions")
            return []
        }
        return reply.sessions
    }

    /// The persisted `bypass-permissions` setting: what the sheet's toggle
    /// starts from. Nil when the daemon cannot say: the sheet then says the
    /// Mac's default applies and sends nothing until the person picks.
    func bypassPermissionsDefault() async -> Bool? {
        struct Snapshot: Decodable { let snapshot: [String: ConchConfigEntry] }
        let outcome = await socketClient.request(ConchGetConfigRequest())
        guard case let .reply(data) = outcome,
              let reply = try? JSONDecoder().decode(Snapshot.self, from: data),
              case let .boolean(value)? = reply.snapshot["bypass-permissions"]?.value
        else { return nil }
        return value
    }

    /// What a session is carrying, or nil if it could not be read.
    ///
    /// Not cached: the answer changes when a config file changes, and this is
    /// opened deliberately rather than rendered continuously — 107 Codex and
    /// 205 Claude entities read in 35-48ms, so asking again is cheaper than
    /// deciding when a cache went stale.
    func capabilities(
        backend: String,
        cwd: String,
        sessionId: String?
    ) async -> (capabilities: AgentCapabilities?, install: AgentInstall?) {
        let outcome = await socketClient.request(
            ConchCapabilitiesRequest(backend: backend, cwd: cwd, sessionId: sessionId),
            timeout: Self.sessionLifecycleTimeout
        )
        guard case let .reply(data) = outcome,
              let reply = try? JSONDecoder().decode(ConchCapabilitiesReply.self, from: data),
              let inventory = reply.inventory
        else {
            reportAppError(operation: "agent-capabilities", message: "Could not read session capabilities")
            return (nil, nil)
        }
        return (inventory, reply.install)
    }

    /// What came back from asking the daemon to start a session.
    enum StartOutcome: Equatable {
        case started(sessionId: String? = nil, backgroundId: String? = nil)
        /// Codex will not run here until it is trusted, and it can be told at
        /// launch — so the person gets the choice rather than a session that
        /// silently sits on a prompt.
        case needsTrust(cwd: String)
        case failed(String)
    }

    /// Both the pinned row and a notification action share one start and the same visible result.
    func startChief() async {
        guard !startingChief else { return }
        startingChief = true
        chiefStartFailure = nil
        defer { startingChief = false }
        let host = UserDefaults.standard.string(forKey: "conch.session.host") ?? "terminal"
        switch await startSession(backend: .claude, host: host, resumeSessionId: nil,
                                  cwd: nil, trustFolder: true, chief: true) {
        case .started: break
        case let .needsTrust(cwd): chiefStartFailure = "Trust is needed for \(cwd)."
        case let .failed(message): chiefStartFailure = message
        }
    }

    func startSession(
        backend: ConchAgentBackend,
        host: String = "terminal",
        resumeSessionId: String?,
        teleportSessionId: String? = nil,
        claudeAccountId: String? = nil,
        claudeSignInId: String? = nil,
        claudeSourceAccountId: String? = nil,
        codexAccountId: String? = nil,
        cwd: String?,
        trustFolder: Bool = false,
        options: [String: ConchStartOptionValue] = [:],
        prompt: String? = nil,
        chief: Bool = false
    ) async -> StartOutcome {
        let resumed = Self.nonempty(resumeSessionId)
        let teleport = Self.nonempty(teleportSessionId)
        let workingDirectory = Self.nonempty(cwd)
        let request = ConchSessionStartRequest(
            backend: backend,
            host: host,
            resumeSessionId: resumed,
            teleportSessionId: teleport,
            claudeAccountId: claudeAccountId,
            claudeSignInId: claudeSignInId,
            claudeSourceAccountId: claudeSourceAccountId,
            codexAccountId: codexAccountId,
            cwd: workingDirectory,
            trustFolder: trustFolder ? true : nil,
            options: options.isEmpty ? nil : options,
            prompt: Self.nonempty(prompt),
            chief: chief ? true : nil
        )
        let outcome = await socketClient.request(
            request,
            timeout: chief ? 45 : claudeSourceAccountId == nil ? Self.sessionLifecycleTimeout : 25
        )

        switch outcome {
        case let .reply(data):
            guard let reply = try? JSONDecoder().decode(
                ConchSessionLifecycleReply.self,
                from: data
            ) else {
                let message = "Invalid start reply from daemon"
                reportAppError(operation: "session-start", message: message)
                return .failed(message)
            }
            switch reply {
            case let .needsTrust(needs):
                return .needsTrust(cwd: needs.cwd)
            case let .started(started)
                where started.backend == backend.rawValue
                    && started.resumed == (resumed != nil)
                    && (started.teleported == true) == (teleport != nil):
                // A teleport acknowledgement only confirms the Terminal launch. A folder
                // that needed trusting was asked about here first (`needsTrust`), and
                // the daemon answers the agent's own prompt, so a start is a start.
                if chief && started.sessionId == nil {
                    let message = "The daemon did not identify the chief of staff."
                    reportAppError(operation: "session-start", message: message)
                    return .failed(message)
                }
                return .started(sessionId: started.sessionId, backgroundId: started.backgroundId)
            case let .error(error):
                let message = Self.nonempty(error.error) ?? "Could not start session"
                reportAppError(operation: "session-start", message: message)
                return .failed(message)
            case .started, .closed, .forked, .unknown:
                let message = "Unexpected start reply from daemon"
                reportAppError(operation: "session-start", message: message)
                return .failed(message)
            }
        case .connectFailed:
            let message = "Daemon not running"
            reportAppError(operation: "session-start", message: message)
            forceLivenessProbe()
            return .failed(message)
        case .timeout:
            let message = "Daemon did not reply"
            reportAppError(operation: "session-start", message: message)
            forceLivenessProbe()
            return .failed(message)
        }
    }

    /// What a row says from the moment a restart is asked for until the daemon answers. Restarts queue behind each other
    /// (`sessionLifecycleTask`), so Settings' "Restart idle sessions" shows it on each one it has yet to reach too.
    static let restartingMessage = "Restarting…"

    /// conch is restarting it: the tools line's Restart says "Restarting…" and can't be pressed again.
    func isRestarting(_ id: SessionRow.ID) -> Bool { rowMessages[id] == Self.restartingMessage }

    /// A lifecycle close is intentionally distinct from interrupt: interrupt
    /// stops one turn, while this asks the agent to exit normally and preserve
    /// the resumable transcript.
    ///
    /// `restart` then resumes the same conversation in a new Terminal window,
    /// with the flags it was started with, so an updated Claude Code or Codex
    /// takes effect without retyping the command.
    func closeSession(_ row: SessionRow, restart: Bool = false) {
        rowMessages[row.id] = restart ? Self.restartingMessage : "Closing cleanly…"
        let socketClient = socketClient
        let previous = sessionLifecycleTask
        sessionLifecycleTask = Task { @MainActor [weak self] in
            await previous?.value
            guard !Task.isCancelled else { return }
            let outcome = await socketClient.request(
                ConchSessionCloseRequest(sessionId: row.id, restart: restart ? true : nil),
                timeout: restart ? Self.sessionRestartTimeout : Self.sessionCloseTimeout
            )
            guard let self else { return }
            finishClose(row, outcome: outcome, restart: restart)
        }
    }

    /// Fork it: the same conversation again as a new session beside this one, holding the deliverables it holds now
    /// (daemon `forkLiveSession`). 2026-10-09: the user asked for forking sessions in the app to be easier, with the fork
    /// bringing over a snapshot of the current deliverables. The original keeps running.
    /// Not in conch's action on an agent (src/elsewhere.ts), once the ledger has asked: nil when it was done, else
    /// what went wrong, for the agent's row. A resume opens where new sessions open (`conch.session.host`).
    func actOnElsewhere(_ agent: ElsewhereAgent, action: ElsewhereAgent.Action, host: String) async -> String? {
        let request = ConchElsewhereRequest(action: action == .addAccount ? "add-account" : "resume", id: agent.id,
                                            host: action == .resume ? host : nil)
        let failure: String?
        switch await socketClient.request(request, timeout: Self.sessionLifecycleTimeout) {
        case let .reply(data):
            let reply = try? JSONDecoder().decode(ConchSidebarReply.self, from: data)
            failure = reply?.kind == "elsewhere-done" ? nil : Self.nonempty(reply?.error) ?? "Unexpected reply from daemon"
        case .connectFailed:
            failure = "Daemon not running"
            forceLivenessProbe()
        case .timeout:
            failure = "Daemon did not reply"
            forceLivenessProbe()
        }
        if let failure { reportAppError(operation: "elsewhere", message: failure) }
        return failure
    }

    /// What a layout save came to: saved, with the layout as the daemon merged it (what an agent made meanwhile kept, at
    /// its new revision) when it said, or refused, with why.
    enum SidebarSaveOutcome: Sendable {
        case saved(SidebarLayout?)
        /// Why, and the layout that stands when the daemon sent it (a save built from a layout it no longer keeps).
        case refused(String, SidebarLayout?)
    }

    /// The sidebar's layout after a drag or a Move to (ConchDesign/SidebarLayout.swift), saved by the daemon with the
    /// revision it was built from (`SidebarLayoutSave`), merged with what changed since, and published back. The ledger
    /// builds its next save on the merged layout (`SidebarLayoutSaves`, one on its way at a time), or says why not.
    func saveSidebarGroups(_ layout: SidebarLayout) async -> SidebarSaveOutcome {
        let outcome: SidebarSaveOutcome
        switch await socketClient.request(SidebarLayoutSave(layout), timeout: 3) {
        case let .reply(data):
            let reply = try? JSONDecoder().decode(ConchSidebarSaveReply.self, from: data)
            outcome = reply?.kind == "sidebar-groups" ? .saved(reply?.layout)
                : .refused(Self.nonempty(reply?.error) ?? "Unexpected reply from daemon", reply?.layout)
        case .connectFailed:
            outcome = .refused("Daemon not running", nil)
        case .timeout:
            outcome = .refused("Daemon did not reply", nil)
        }
        if case let .refused(failure, _) = outcome { reportAppError(operation: "sidebar-groups", message: failure) }
        return outcome
    }

    func userRouteAction(_ kind: String, item: String, to: String) async -> ChiefRouteActionResult {
        switch await socketClient.request(["kind": kind, "item": item, "to": to], timeout: 10) {
        case let .reply(data):
            guard let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let kind = reply["kind"] as? String else {
                return .init(message: "Unexpected reply from daemon.")
            }
            if kind == "chief-route-ok" { return .init(message: reply["notTold"] as? String) }
            return .init(code: reply["code"] as? String, message: reply["error"] as? String ?? "The route could not be changed.")
        case .connectFailed: return .init(message: "Daemon not running.")
        case .timeout: return .init(message: "Daemon did not reply. Check the item before trying again.")
        }
    }

    func approveChiefItem(_ item: String, review: String) async -> ChiefRouteActionResult {
        switch await socketClient.request(["kind": "chief-item-approve", "item": item, "review": review], timeout: 10) {
        case let .reply(data):
            guard let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return .init(message: "Unexpected reply from daemon.") }
            if reply["kind"] as? String == "chief-route-ok" { return .init(message: (reply["unchecked"] ?? reply["notTold"]) as? String) }
            return .init(code: reply["code"] as? String, message: reply["error"] as? String ?? "The item could not be approved.")
        case .connectFailed: return .init(message: "Daemon not running.")
        case .timeout: return .init(message: "Daemon did not reply. Check the item before trying again.")
        }
    }

    struct TeamPausePlan: Sendable { let message: String; let ok: Bool }
    struct TeamStartRefusal: Error, Sendable { let message: String }

    /// How many sessions a team's resume or fork would start now, as the daemon's preview counts them; changes nothing.
    func teamStartCount(_ action: TeamBurst.Action, group: String, name: String?) async -> Result<Int, TeamStartRefusal> {
        let request = ConchTeamPauseRequest(action: action == .resume ? "resume" : "fork", group: group, name: name, preview: true)
        switch await socketClient.request(request, timeout: 30) {
        case let .reply(data):
            guard let reply = try? JSONDecoder().decode(ConchTeamPauseReply.self, from: data) else { return .failure(.init(message: "Unexpected reply from daemon.")) }
            if let error = reply.error { return .failure(.init(message: error)) }
            return .success(reply.planned ?? 0)
        case .connectFailed: return .failure(.init(message: "Daemon not running."))
        case .timeout: return .failure(.init(message: "The daemon did not answer in time."))
        }
    }

    func changeTeamPause(_ action: String, group: String, whenIdle: Bool = false, name: String? = nil, newWorktrees: Bool = false, host: String? = nil) async -> String {
        switch await socketClient.request(ConchTeamPauseRequest(action: action, group: group, whenIdle: whenIdle ? true : nil,
                                                               name: name, newWorktrees: newWorktrees ? true : nil, host: host), timeout: 2_800) {
        case let .reply(data):
            guard let reply = try? JSONDecoder().decode(ConchTeamPauseReply.self, from: data) else { return "Unexpected reply from daemon." }
            if let error = reply.error { return error }
            let waiting = (reply.waiting ?? []).map { "\($0.label): \($0.why)" }
            let reported = (reply.reported ?? []).map { "\($0.label): \($0.error)" }
            let invalid = reply.invalidMembers.map { "\($0) saved members couldn't be read." }
            return ([reply.done ?? "Team updated."] + waiting + reported + [invalid].compactMap { $0 }).joined(separator: "\n")
        case .connectFailed: return "Daemon not running."
        case .timeout: return "The daemon did not finish in time; check the team's sessions before trying again."
        }
    }

    /// What pausing a team would do now, as the daemon reads it, said for the Pause dialog; `ok` false is why it can't.
    func teamPausePlan(group: String) async -> TeamPausePlan {
        switch await socketClient.request(ConchTeamPauseRequest(action: "pause", group: group, preview: true), timeout: 30) {
        case let .reply(data):
            guard let reply = try? JSONDecoder().decode(ConchTeamPauseReply.self, from: data) else { return TeamPausePlan(message: "Unexpected reply from daemon.", ok: false) }
            if let error = reply.error { return TeamPausePlan(message: error, ok: false) }
            let close = (reply.close ?? []).map(\.label)
            let leave = (reply.leave ?? []).map { "\($0.label) (\($0.why))" }
            var lines = [close.isEmpty ? "Closes nothing now." : "Closes: \(close.joined(separator: ", "))."]
            if !leave.isEmpty { lines.append("Left open: \(leave.joined(separator: ", ")).") }
            lines.append("Every member is saved first, for Resume team.")
            return TeamPausePlan(message: lines.joined(separator: "\n"), ok: true)
        case .connectFailed: return TeamPausePlan(message: "Daemon not running.", ok: false)
        case .timeout: return TeamPausePlan(message: "The daemon did not answer in time.", ok: false)
        }
    }

    func forkSession(_ row: SessionRow) {
        rowMessages[row.id] = "Forking…"
        let socketClient = socketClient
        let previous = sessionLifecycleTask
        sessionLifecycleTask = Task { @MainActor [weak self] in
            await previous?.value
            guard !Task.isCancelled else { return }
            // A fork opens a Terminal window, as the second half of a restart does.
            let outcome = await socketClient.request(ConchSessionForkRequest(sessionId: row.id), timeout: Self.sessionRestartTimeout)
            guard let self else { return }
            finishFork(row, outcome: outcome)
        }
    }

    private func finishFork(_ row: SessionRow, outcome: ConchSocketRequestOutcome) {
        var notCarriedOver: [String] = []
        let failure: String?
        switch outcome {
        case let .reply(data):
            switch try? JSONDecoder().decode(ConchSessionLifecycleReply.self, from: data) {
            case let .forked(forked)?:
                failure = nil
                notCarriedOver = forked.notCarriedOver ?? []
            case let .error(error)?:
                failure = Self.nonempty(error.error) ?? "Could not fork session"
            default:
                failure = "Unexpected fork reply from daemon"
            }
        case .connectFailed:
            failure = "Daemon not running"
            forceLivenessProbe()
        case .timeout:
            failure = "Daemon did not reply"
            forceLivenessProbe()
        }
        if let failure {
            rowMessages[row.id] = failure
            reportAppError(operation: "session-fork", message: failure, sessionId: row.id)
            return
        }
        let done = notCarriedOver.isEmpty ? "Forked: it opens beside this one" : "Forked without \(notCarriedOver.joined(separator: ", "))"
        rowMessages[row.id] = done
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            if self?.rowMessages[row.id] == done { self?.rowMessages[row.id] = nil }
        }
    }

    private func finishClose(
        _ row: SessionRow,
        outcome: ConchSocketRequestOutcome,
        restart: Bool = false
    ) {
        var notCarriedOver: [String] = []
        let failure: String?
        switch outcome {
        case let .reply(data):
            guard let reply = try? JSONDecoder().decode(
                ConchSessionLifecycleReply.self,
                from: data
            ) else {
                failure = "Invalid close reply from daemon"
                break
            }
            switch reply {
            case let .closed(closed) where closed.sessionId == row.id:
                failure = nil
                notCarriedOver = closed.notCarriedOver ?? []
            case let .error(error):
                failure = Self.nonempty(error.error) ?? "Could not close session"
            case .closed, .forked, .started, .needsTrust, .unknown:
                failure = "Unexpected close reply from daemon"
            }
        case .connectFailed:
            failure = "Daemon not running"
            forceLivenessProbe()
        case .timeout:
            failure = "Daemon did not reply"
            forceLivenessProbe()
        }

        if let failure {
            rowMessages[row.id] = failure
            reportAppError(
                operation: restart ? "session-restart" : "session-close",
                message: failure,
                sessionId: row.id
            )
        } else if restart {
            // The same id comes back as the resumed session, so nothing else
            // clears this row's message the way a closed row's disappearing does.
            rowMessages[row.id] = notCarriedOver.isEmpty
                ? nil
                : "Restarted without \(notCarriedOver.joined(separator: ", "))"
        } else {
            // The row disappears on the next daemon snapshot. Keeping a quiet
            // progress label until then prevents a successful close looking
            // like a dead click while Terminal finishes its normal shutdown.
            rowMessages[row.id] = "Closing cleanly…"
        }
    }

    func reportAppError(
        operation: String,
        message: String,
        sessionId: String? = nil,
        state extra: [String: String] = [:]
    ) {
        let snapshot = errorStateSnapshot.merging(extra) { _, given in given }
        let socketClient = socketClient
        Task {
            await socketClient.reportAppError(
                operation: operation,
                message: message,
                sessionId: sessionId,
                state: snapshot
            )
        }
    }

    /// One door for every link, file or artifact the app opens.
    ///
    /// A13: a doc link in the conversation "errored" and nobody could say how,
    /// because every open site handed a URL to LaunchServices and threw the
    /// answer away — SwiftUI's default link action, a discarded `Bool`, a
    /// `Void` reveal. The next failure diagnoses itself: the OS's own words
    /// and the resolved target go back to the pane that was clicked
    /// (`onFailure`), and to `errors.jsonl` as `open-link` with the row id —
    /// the link and where it resolved to, never what the file contains.
    ///
    /// `cwd` is what a relative link is relative to: the session's folder for
    /// the agent's prose, the document's folder for a link inside a rendered
    /// deliverable. `reveal` selects a file in Finder instead of opening it.
    @MainActor
    func openLink(
        _ link: String,
        cwd: String?,
        rowId: String?,
        reveal: Bool = false,
        onOpened: @escaping @MainActor (ConchScreenApp?) -> Void = { _ in },
        onFailure: @escaping @MainActor (String) -> Void
    ) {
        // A heading in the text the link is in: the AppKit documents scroll to it themselves (`scrollToMarkdownAnchor`), and
        // there is nothing outside the text to open, least of all the folder an empty path resolves to.
        if link.hasPrefix("#") { return }
        // An Atlas page (`AtlasLink`, a wiki link in an agent's words or a page's): conch's copy of it, opened as any file
        // is, and when none is saved, why, in place of macOS's "no such file" for a copy that was never there.
        let atlasPage = AtlasLink.page(of: link)
        if let page = atlasPage, !FileManager.default.fileExists(atPath: page.copy().path) {
            onFailure("\(page.name) isn\u{2019}t saved in conch yet. conch can\u{2019}t read Atlas itself: ask the session to show you the page.")
            return
        }
        var url = atlasPage?.copy() ?? LinkTarget.url(for: link, cwd: cwd)
        // A Figma file opens in Figma when it is on this Mac, not in a browser tab that then
        // offers to open Figma: the app does not claim figma.com links, only `figma://`.
        if let app = FigmaLink.appURL(for: url), NSWorkspace.shared.urlForApplication(toOpen: app) != nil {
            url = app
        }
        let target = url.isFileURL ? url.path : url.absoluteString
        func fail(_ error: Error) {
            onFailure("\(error.localizedDescription) — \(target)")
            reportAppError(
                operation: "open-link",
                message: error.localizedDescription,
                sessionId: rowId,
                state: ["link": link, "target": target]
            )
        }
        if url.isFileURL {
            // Foundation's own wording for a missing file, before
            // LaunchServices can put up a dialog of its own.
            do { _ = try url.checkResourceIsReachable() } catch { fail(error); return }
            if reveal { NSWorkspace.shared.activateFileViewerSelecting([url]); return }
        }
        let configuration = NSWorkspace.OpenConfiguration()
        // The alert is ours to show, in the pane — not Finder's "-50".
        configuration.promptsUserIfNeeded = false
        NSWorkspace.shared.open(url, configuration: configuration) { app, error in
            // Which app took it, for the screen context; read here, since only its strings cross to the main actor.
            let opener = app.flatMap { app in
                app.bundleIdentifier.map { ConchScreenApp(bundleId: $0, pid: app.processIdentifier, name: app.localizedName) }
            }
            guard let error else { Task { @MainActor in onOpened(opener) }; return }
            Task { @MainActor in fail(error) }
        }
    }

    private var errorStateSnapshot: [String: String] {
        [
            "liveness": String(describing: liveness),
            "live": sourceState?.live.state ?? "unknown",
            "mode": sourceState?.mode.paused == true ? "manual" : "auto",
            "visibleSessions": String(sourceState?.rows.count ?? 0),
        ]
    }

    private static func nonempty(_ text: String?) -> String? {
        let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }

    @discardableResult
    private func enqueueSessionCommand(
        id: SessionRow.ID,
        command: ConchSessionCommand,
        label: String?,
        fallbackDismissedRow: DismissedSessionRow?,
        steered: SteeredDelivery? = nil
    ) -> SessionCommandContext {
        let generation = (commandGenerations[id] ?? 0) &+ 1
        commandGenerations[id] = generation
        let previousEnqueuedCommand = latestEnqueuedCommands[id]

        let request = ConchSessionCommandRequest(
            sessionId: id,
            command: command,
            label: label,
            awaitDelivery: steered == nil ? nil : true
        )
        let context = SessionCommandContext(
            id: id,
            command: command,
            generation: generation,
            fallbackDismissedRow: fallbackDismissedRow,
            baselineTimestamp: sourceState?.ts,
            predecessorDismissGeneration: command == .restore
                && previousEnqueuedCommand?.command == .dismiss
                ? previousEnqueuedCommand?.generation
                : nil
        )
        latestEnqueuedCommands[id] = EnqueuedSessionCommand(
            generation: generation,
            command: command
        )
        let socketClient = socketClient
        let previousCommand = sessionCommandTask

        sessionCommandTask = Task { @MainActor [weak self] in
            await previousCommand?.value
            guard !Task.isCancelled else { return }
            let outcome = await socketClient.request(request, timeout: Self.sessionCommandTimeout, whenDelivered: steered?.whenDelivered)
            guard let self else { return }
            finishSessionCommand(context, outcome: outcome)
        }
        return context
    }

    private func finishSessionCommand(
        _ context: SessionCommandContext,
        outcome: ConchSocketRequestOutcome
    ) {
        let isLatest = commandGenerations[context.id] == context.generation

        switch outcome {
        case let .reply(data):
            if isLatest {
                transportErrorSessionIDs.remove(context.id)
            }
            guard let reply = try? JSONDecoder().decode(
                ConchSessionCommandReply.self,
                from: data
            ) else {
                recordCompletion(.failed, for: context)
                failSessionCommand(
                    context,
                    message: "invalid reply from daemon",
                    isLatest: isLatest
                )
                return
            }

            switch reply {
            case let .acknowledgement(acknowledgement):
                guard acknowledgement.sessionId == context.id,
                      acknowledgement.command == context.command.rawValue else {
                    recordCompletion(.failed, for: context)
                    failSessionCommand(
                        context,
                        message: "unexpected reply from daemon",
                        isLatest: isLatest
                    )
                    return
                }
                if context.command == .rename, acknowledgement.label == nil {
                    recordCompletion(.failed, for: context)
                    failSessionCommand(
                        context,
                        message: "invalid reply from daemon",
                        isLatest: isLatest
                    )
                    return
                }
                recordCompletion(
                    .acknowledged(label: acknowledgement.label),
                    for: context
                )
                applyAcknowledgement(
                    acknowledgement,
                    context: context,
                    isLatest: isLatest
                )
            case let .error(error):
                let message = error.error.trimmingCharacters(in: .whitespacesAndNewlines)
                recordCompletion(.failed, for: context)
                failSessionCommand(
                    context,
                    message: message.isEmpty ? "session command failed" : message,
                    isLatest: isLatest
                )
            case .unknown:
                recordCompletion(.failed, for: context)
                failSessionCommand(
                    context,
                    message: "unexpected reply from daemon",
                    isLatest: isLatest
                )
            }
        case .connectFailed:
            recordCompletion(.failed, for: context)
            if isLatest {
                transportErrorSessionIDs.insert(context.id)
            }
            failSessionCommand(
                context,
                message: "daemon not running",
                isLatest: isLatest
            )
            forceLivenessProbe()
        case .timeout:
            recordCompletion(.failed, for: context)
            if isLatest {
                transportErrorSessionIDs.insert(context.id)
            }
            failSessionCommand(
                context,
                message: "daemon did not reply",
                isLatest: isLatest
            )
            forceLivenessProbe()
        }
    }

    private func applyAcknowledgement(
        _ acknowledgement: ConchSessionAcknowledgement,
        context: SessionCommandContext,
        isLatest: Bool
    ) {
        guard isLatest else { return }
        transportErrorSessionIDs.remove(context.id)

        switch context.command {
        case .reveal, .setModel, .setSettings, .attach, .reviewViewed, .reviewRemove, .reviewApprove, .reviewUnapprove:
            // A raise, a model change, or marking a deliverable read changes no row here: a
            // model change arrives on the row itself (`settings.change`).
            break
        case .rename:
            guard let canonicalLabel = acknowledgement.label else { return }
            labelOverrides[context.id] = LabelOverride(
                label: canonicalLabel,
                generation: context.generation,
                baselineTimestamp: sourceState?.ts
            )
        case .dismiss:
            var overlay = optimisticDismissals[context.id]
                ?? DismissalOverlay(
                    row: context.fallbackDismissedRow
                        ?? DismissedSessionRow(id: context.id, label: context.id),
                    generation: context.generation,
                    baselineTimestamp: sourceState?.ts
                )
            guard overlay.generation == context.generation else { break }
            if let canonicalLabel = acknowledgement.label {
                overlay.row = DismissedSessionRow(
                    id: context.id,
                    label: canonicalLabel
                )
                if undoDismissal?.id == context.id {
                    showUndo(for: context.id, label: canonicalLabel)
                }
            }
            overlay.baselineTimestamp = sourceState?.ts
            optimisticDismissals[context.id] = overlay
        case .restore:
            var overlay = optimisticRestores[context.id]
                ?? RestoreOverlay(
                    generation: context.generation,
                    baselineTimestamp: sourceState?.ts
                )
            guard overlay.generation == context.generation else { break }
            overlay.baselineTimestamp = sourceState?.ts
            optimisticRestores[context.id] = overlay
            if let canonicalLabel = acknowledgement.label {
                labelOverrides[context.id] = LabelOverride(
                    label: canonicalLabel,
                    generation: context.generation,
                    baselineTimestamp: sourceState?.ts
                )
            }
        }

        rowMessages[context.id] = nil
        rebuildPresentedState()
    }

    private func failSessionCommand(
        _ context: SessionCommandContext,
        message: String,
        isLatest: Bool
    ) {
        rowMessages[context.id] = message
        guard isLatest else { return }
        reportAppError(
            operation: "session-command.\(context.command.rawValue)",
            message: message,
            sessionId: context.id
        )

        switch context.command {
        case .rename, .reveal, .setModel, .setSettings, .attach, .reviewViewed, .reviewRemove, .reviewApprove, .reviewUnapprove:
            break
        case .dismiss:
            if optimisticDismissals[context.id]?.generation == context.generation {
                optimisticDismissals[context.id] = nil
            }
            if undoDismissal?.id == context.id {
                clearUndo()
            }
        case .restore:
            if optimisticRestores[context.id]?.generation == context.generation {
                optimisticRestores[context.id] = nil
            }
            if shouldRestoreDismissalFallback(for: context),
               var fallback = context.fallbackDismissedRow {
                if let predecessor = context.predecessorDismissGeneration,
                   let completion = dismissCompletions[context.id],
                   completion.generation == predecessor,
                   case let .acknowledged(canonicalLabel) = completion.result,
                   let canonicalLabel {
                    fallback = DismissedSessionRow(
                        id: fallback.id,
                        label: canonicalLabel
                    )
                }
                optimisticDismissals[context.id] = DismissalOverlay(
                    row: fallback,
                    generation: context.generation,
                    baselineTimestamp: context.baselineTimestamp
                )
            }
        }

        rebuildPresentedState()
    }

    private func recordCompletion(
        _ completion: SessionCommandCompletion,
        for context: SessionCommandContext
    ) {
        guard context.command == .dismiss else { return }
        dismissCompletions[context.id] = DismissCommandCompletion(
            generation: context.generation,
            result: completion
        )
    }

    private func shouldRestoreDismissalFallback(
        for context: SessionCommandContext
    ) -> Bool {
        guard !snapshotAdvanced(
            sourceState?.ts,
            beyond: context.baselineTimestamp
        ), !sourceShowsDismissed(context.id),
              let predecessor = context.predecessorDismissGeneration,
              let completion = dismissCompletions[context.id],
              completion.generation == predecessor,
              case .acknowledged = completion.result else {
            return false
        }
        return true
    }

    private func showUndo(for id: SessionRow.ID, label: String) {
        undoGeneration &+= 1
        let generation = undoGeneration
        undoDismissal = SessionDismissUndo(id: id, label: label)
        undoTask?.cancel()
        undoTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: Self.undoLifetimeNanoseconds)
            } catch {
                return
            }
            guard let self, undoGeneration == generation else { return }
            undoDismissal = nil
        }
    }

    private func clearUndo() {
        undoGeneration &+= 1
        undoTask?.cancel()
        undoTask = nil
        undoDismissal = nil
    }

    private func accept(_ snapshot: PublishedState) {
        let previousTimestamp = sourceState?.ts
        let timestampAdvanced = previousTimestamp == nil || snapshot.ts > (previousTimestamp ?? 0)
        if sourceState?.chief?.sessionId != snapshot.chief?.sessionId { chiefStartFailure = nil }
        sourceState = snapshot
        // A daemon that has seen nothing on screen is a new one (a restart): what the last one was told is news again.
        if snapshot.showing == nil { screenGate.forget() }
        applyDeliveryOutcomes(snapshot.deliveries)
        windowPreviewer.handle(snapshot.previewRequests, rows: snapshot.rows)
        pageCaptures.handle(snapshot.captureRequests)
        // A session or conch telling the user something: posted once, and the daemon told it showed (`NoticeDelivery`).
        notices.handle(snapshot.notices)
        // The Workbench's pages, made, closed and driven from the same file (`WorkbenchStore`).
        WorkbenchStore.shared.accept(snapshot)
        reconcileOutbox(with: snapshot)
        reconcilePresentationOverlays(with: snapshot)
        rebuildPresentedState()
        updateNewerDaemonWarning()

        let now = Date()
        if timestampAdvanced, snapshotAge(at: now) < Self.snapshotFreshness {
            markAlive(at: now, resetsBaseline: false)
        } else {
            refreshLivenessPresentation(at: now)
        }
    }

    /// The snapshot the last poll took in, polled again (`ConchStampedRead.fresh`): only what moves with the clock, or with
    /// something done here since, is looked at again.
    ///
    /// `accept` ran on every poll, four a second, the file unchanged or not, and most of what it does follows from the
    /// snapshot alone: the presented state rebuilt and compared, deeply, row by row and conversation by conversation,
    /// with the one already shown (`hasSamePresentation`); every conversation's messages read against the outbox;
    /// delivery outcomes, preview and capture requests already handled. In a 30 s sample of the live app (2026-11-02)
    /// the poll was 73 samples of the main thread, 44 of them `accept`. What is left here is what can change between two
    /// polls of one snapshot: the tabs' sleep and the commands answered since (`WorkbenchStore.accept`), a bubble's ten
    /// minutes running out (`reconcileOutbox`, which has nothing to do with no bubble), and an overlay a failed command put
    /// back with an older baseline, which completes against this same snapshot. Everything else `accept` does would come
    /// out as it did last time: an outcome, a request or a bubble's own copy can only arrive in a new publish, and every
    /// overlay change here rebuilds the presented state itself.
    private func revisit(_ snapshot: PublishedState) {
        if snapshot.showing == nil { screenGate.forget() }
        WorkbenchStore.shared.accept(snapshot)
        if !outbox.entries.isEmpty { reconcileOutbox(with: snapshot) }
        if !labelOverrides.isEmpty || !optimisticDismissals.isEmpty || !optimisticRestores.isEmpty {
            reconcilePresentationOverlays(with: snapshot)
            rebuildPresentedState()
        }
        // As `accept` does for a timestamp that has not moved.
        refreshLivenessPresentation(at: Date())
    }

    /// Say why a send didn't land, even when the answer came too late for its own socket.
    ///
    /// `whenNotDelivered` only ever fires while the request is open, and the daemon closes it
    /// after twenty seconds with the delivery still running. A failure after that reached
    /// nobody: the row went quiet and the message looked sent. The outcome is published
    /// instead, and this puts the same sentence on the same row it would have said at once.
    private func applyDeliveryOutcomes(_ deliveries: [PublishedState.DeliveryOutcome]) {
        // Settled FIRST, and against EVERY outcome rather than only ones newer than the last
        // seen. The bubbles outlive the launch that sent them, so after a relaunch the receipt
        // an entry is still waiting for arrives in the very first snapshot — exactly when
        // `lastDeliveryAt` is nil and the guard below returns. Settling under that guard would
        // leave those entries saying "Sent" forever.
        for outcome in deliveries {
            guard let entry = outbox.entries.first(where: { $0.id == outcome.opId }),
                  !entry.state.isTerminal else { continue }
            outbox.settle(outcome.opId, Self.deliveryState(of: outcome))
        }

        let newest = deliveries.map(\.at).max()
        defer { lastDeliveryAt = max(lastDeliveryAt ?? 0, newest ?? 0) }
        guard let seen = lastDeliveryAt else { return }
        for outcome in deliveries where outcome.at > seen {
            // Staged text is not a failure: it is placed and waiting for a Return.
            guard !outcome.delivered, outcome.staged != true else { continue }
            rowMessages[outcome.sessionId] = ConchSendFailure.sentence(
                reason: outcome.reason,
                onClipboard: outcome.onClipboard ?? false
            )
            // Refused for a permission: the window's notice says which, with the button that opens it.
            if let trouble = ConchPermissionTrouble(sendFailure: outcome.reason) { PermissionCenter.shared.note(trouble) }
        }
    }

    /// The same reading the phone gives a receipt (`InjectReceipt.deliveryState`), so one send
    /// can never be described differently on the two devices. Staged is not a failure: the text
    /// is placed and waiting for a Return.
    private static func deliveryState(of outcome: PublishedState.DeliveryOutcome) -> ConchDeliveryState {
        if outcome.staged == true, !outcome.delivered { return .staged }
        if outcome.delivered { return .confirmed }
        return .failed(ConchSendFailure.sentence(
            reason: outcome.reason,
            onClipboard: outcome.onClipboard ?? false
        ))
    }

    /// Read replies aloud on or off (settings `speak`), from the menu bar: the same `set-config` Settings sends. The
    /// daemon applies it live, stops a reading when it goes off, and republishes `mode.speechOff`.
    func setReadAloud(_ on: Bool) {
        let socketClient = socketClient
        Task { _ = await socketClient.request(ReadAloudSetting(value: on), timeout: 5) }
    }

    private struct ReadAloudSetting: Encodable, Sendable {
        let kind = "set-config"
        let key = "speak"
        let value: Bool
    }

    /// A send the person cleared from the conversation: one that failed, or that conch could not confirm.
    ///
    /// Remembered as dismissed (`ConchOutbox.dismiss`), so neither the outcome the daemon keeps publishing for it nor
    /// a reconcile can bring it back.
    func discardOutgoing(_ id: String) {
        outbox.dismiss(id)
    }

    /// Retire bubbles the transcript now shows for itself.
    ///
    /// The phone's rule (`TalkController.reconcile`), for the same reason: a NEW user item with
    /// the same words IS the transcript's own copy, so the bubble gives way instead of the
    /// message appearing twice. Words in the transcript are stronger evidence than a receipt
    /// that said it failed — a send reported failed that turns up anyway was delivered.
    private func reconcileOutbox(with snapshot: PublishedState) {
        var conversations = snapshot.conversations ?? [:]
        // The single-conversation field is the selected session on an older daemon, and the
        // only place its items appear. Merged in, so one shape covers both.
        if let one = snapshot.conversation, !one.sessionId.isEmpty {
            conversations[one.sessionId] = one
        }
        // Reconciled on a copy and stored only if it changed: `outbox` is @Published with a
        // UserDefaults write in its didSet, and a mutating call fires both whether or not it
        // removed anything — a republish and a defaults write on every poll, at rest (see
        // refreshLivenessPresentation for the measurement).
        var reconciled = outbox
        for (session, conversation) in conversations {
            let users = conversation.items.filter { $0.kind == .user }
            seenUserItems[session] = Set(users.map(\.id))
            for message in reconciled.entries(for: session) {
                // A canvas or a Show comes back as a receipt, which has none of its words: it names the same file.
                guard users.contains(where: {
                    !message.earlierUserItems.contains($0.id)
                        && (Self.sameMessage($0.text, message.text) || $0.receipt?.stands(for: message.text) == true)
                }) else { continue }
                reconciled.remove(message.id)
            }
            // A message of yours that landed after one that didn't: the failed one is history (`retireSuperseded`).
            if let newest = users.compactMap(\.at).max() {
                reconciled.retireSuperseded(in: session, lastUserMessageAt: Date(timeIntervalSince1970: newest / 1000))
            }
        }
        // ponytail: a confirmed bubble the transcript never shows — words the agent rewrote —
        // goes after ten minutes, the phone's cutoff. Match on something sturdier than the text
        // if that proves common.
        reconciled.prune(confirmedBefore: Date().addingTimeInterval(-600))
        // Stored over the outbox as it is NOW, not as it was copied: a Dismiss between the two stands (2026-10-05).
        let stored = reconciled.honoringDismissals(of: outbox)
        if stored != outbox { outbox = stored }
    }

    /// Whitespace-insensitive, and a suffix counts because the daemon may prepend to what it
    /// typed. The phone's rule, spelled the same way.
    static func sameMessage(_ transcript: String, _ sent: String) -> Bool {
        // Words only: a picture is a path in what was sent and gone from what the daemon shows (`SentMessageText`).
        let squash = { (text: String) in SentMessageText.withoutImages(text).split(whereSeparator: \.isWhitespace).joined(separator: " ") }
        let seen = squash(transcript)
        let words = squash(sent)
        return !words.isEmpty && (seen == words || seen.hasSuffix(words))
    }

    private func reconcilePresentationOverlays(with snapshot: PublishedState) {
        let completedLabelIDs = labelOverrides.compactMap { id, overlay in
            snapshotAdvanced(snapshot.ts, beyond: overlay.baselineTimestamp) ? id : nil
        }
        for id in completedLabelIDs {
            labelOverrides[id] = nil
        }

        let completedDismissalIDs = optimisticDismissals.compactMap { id, overlay in
            snapshotAdvanced(snapshot.ts, beyond: overlay.baselineTimestamp)
                ? id
                : nil
        }
        for id in completedDismissalIDs {
            optimisticDismissals[id] = nil
        }

        let completedRestoreIDs = optimisticRestores.compactMap { id, overlay in
            snapshotAdvanced(snapshot.ts, beyond: overlay.baselineTimestamp)
                ? id
                : nil
        }
        for id in completedRestoreIDs {
            optimisticRestores[id] = nil
        }
    }

    private func rebuildPresentedState() {
        guard let sourceState else {
            state = nil
            return
        }

        let hiddenIDs = Set(optimisticDismissals.keys)
        var seenActiveIDs: Set<SessionRow.ID> = []
        let rows = sourceState.rows.compactMap { row -> SessionRow? in
            guard seenActiveIDs.insert(row.id).inserted else { return nil }
            guard !hiddenIDs.contains(row.id) else { return nil }
            guard let override = labelOverrides[row.id]?.label,
                  override != row.label else {
                return row
            }
            return row.replacingLabel(with: override)
        }

        let activeIDs = Set(rows.map(\.id))
        var dismissedRows: [DismissedSessionRow] = []
        var seenDismissedIDs: Set<SessionRow.ID> = []

        for row in sourceState.dismissedRows {
            guard optimisticRestores[row.id] == nil,
                  !activeIDs.contains(row.id),
                  seenDismissedIDs.insert(row.id).inserted else {
                continue
            }
            let label = labelOverrides[row.id]?.label ?? row.label
            dismissedRows.append(DismissedSessionRow(id: row.id, label: label))
        }
        for id in sourceState.dismissed {
            guard optimisticRestores[id] == nil,
                  !activeIDs.contains(id),
                  seenDismissedIDs.insert(id).inserted else {
                continue
            }
            dismissedRows.append(
                DismissedSessionRow(id: id, label: labelOverrides[id]?.label ?? id)
            )
        }
        for overlay in optimisticDismissals.values {
            let row = overlay.row
            guard optimisticRestores[row.id] == nil,
                  !activeIDs.contains(row.id),
                  seenDismissedIDs.insert(row.id).inserted else {
                continue
            }
            let label = labelOverrides[row.id]?.label ?? row.label
            dismissedRows.append(DismissedSessionRow(id: row.id, label: label))
        }

        let next = PublishedState(
            v: sourceState.v,
            ownerDeviceId: sourceState.ownerDeviceId,
            execution: sourceState.execution,
            ts: sourceState.ts,
            mode: sourceState.mode,
            live: sourceState.live,
            reply: sourceState.reply,
            preview: sourceState.preview,
            // Carried explicitly. This rebuild is the reason the conversation
            // stack rendered nothing for an hour: the memberwise init defaults
            // these to nil, so adding a field to PublishedState compiles here
            // without a word and silently drops it on every poll.
            conversation: sourceState.conversation,
            conversations: sourceState.conversations,
            rows: rows,
            dismissed: sourceState.dismissed,
            dismissedRows: dismissedRows,
            audioControl: sourceState.audioControl,
            audioOutbox: sourceState.audioOutbox,
            deliveries: sourceState.deliveries,
            features: sourceState.features,
            showing: sourceState.showing,
            previewRequests: sourceState.previewRequests,
            captureRequests: sourceState.captureRequests,
            notices: sourceState.notices,
            browserProfiles: sourceState.browserProfiles,
            browserTabs: sourceState.browserTabs,
            browserRequests: sourceState.browserRequests,
            sessionSettings: sourceState.sessionSettings,
            naturalVoices: sourceState.naturalVoices,
            // What a runaway guard stopped because it kept failing (src/runaway.ts).
            guards: sourceState.guards,
            // Whether the daemon can approve at all (✓ Approve shows only then), and the lagoon's jar.
            seaGlass: sourceState.seaGlass,
            // What came back after the Mac restarted, and what waits on the person (src/restart-recovery.ts).
            restore: sourceState.restore,
            // The gear's dot and Settings › Failures' count.
            failures: sourceState.failures,
            // The sidebar's Still running (src/resource-ledger.ts).
            resources: sourceState.resources,
            // The sidebar's teams (ConchDesign/Teams.swift).
            teams: sourceState.teams,
            elsewhere: sourceState.elsewhere,
            sidebarGroups: sourceState.sidebarGroups,
            chief: sourceState.chief
        )
        if state?.hasSamePresentation(as: next) != true {
            state = next
            updateDockBadge(for: next.rows, asking: Set((next.browserTabs ?? []).filter { $0.ask != nil }.map(\.sessionId)))
        }
    }

    /// Sessions that need the user or have work for him: a question, a deliverable, or a browser tab its agent asked
    /// him to act in (`browser_ask`), as the sidebar's rows say.
    private func updateDockBadge(for rows: [SessionRow], asking: Set<String> = []) {
        let nextCount = rows.count { row in
            row.status == .needs || row.status == .review || asking.contains(row.id)
        }
        guard nextCount != dockBadgeCount else { return }

        dockBadgeCount = nextCount
        NSApp.dockTile.badgeLabel = nextCount == 0 ? nil : String(nextCount)
    }

    func dismissPluginHint() {
        UserDefaults.standard.set(true, forKey: Self.pluginHintDismissedKey)
        pluginHintVisible = false
    }

    /// Why the last Relaunch did not happen — macOS's words and the app's
    /// path — shown in the stale-build line where Relaunch was clicked (A13).
    @Published private(set) var relaunchFailure: String?

    /// conch again, as a new process: a newer build, or a permission that reaches only a process started after it. The
    /// daemon this app runs is stopped and gone first (`DaemonHost.stopForRelaunch`), so the new conch starts its own
    /// rather than adopting one that is about to stop; then the new conch opens, and this one quits once it is up. A
    /// reopen that didn't happen brings the daemon back and says why, here and to `failed`.
    func relaunchForNewBuild(failed: (@MainActor () -> Void)? = nil) {
        let bundle = Bundle.main.bundleURL
        relaunchFailure = nil
        Task { @MainActor in
            let daemon = DaemonHost.hosting
            let handedOver = await daemon?.stopForRelaunch() ?? false
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.createsNewApplicationInstance = true
            NSWorkspace.shared.openApplication(at: bundle, configuration: configuration) { _, error in
                Task { @MainActor in
                    // Quit only once the new instance is up. Quitting on a failed
                    // reopen left no conch running and nothing saying why.
                    guard let error else { NSApp.terminate(nil); return }
                    if handedOver { daemon?.start() }
                    self.relaunchFailure = "Couldn't relaunch: \(error.localizedDescription) — \(bundle.path)"
                    self.reportAppError(
                        operation: "relaunch",
                        message: error.localizedDescription,
                        state: ["target": bundle.path]
                    )
                    failed?()
                }
            }
        }
    }

    private func updateNewerDaemonWarning() {
        // Stored only on change, like every other flag the poll touches — see
        // refreshLivenessPresentation for the measurement.
        let visible = sourceState.map { $0.newerDaemon && dismissedNewerDaemonVersion != $0.v } ?? false
        if newerDaemonWarningVisible != visible { newerDaemonWarningVisible = visible }
    }

    private func evaluateLiveness(at now: Date = Date()) {
        refreshLivenessPresentation(at: now)
        guard probeTask == nil else { return }

        if probeFailure != nil {
            guard canAttemptProbe(at: now) else { return }
            scheduleProbe(force: false, now: now)
            return
        }

        guard effectiveSnapshotAge(at: now) >= Self.snapshotFreshness,
              canAttemptProbe(at: now) else {
            return
        }
        scheduleProbe(force: false, now: now)
    }

    private func scheduleProbe(force: Bool, now: Date = Date()) {
        guard probeTask == nil else { return }
        if !force {
            let needsConfirmation = probeFailure != nil
            guard needsConfirmation || effectiveSnapshotAge(at: now) >= Self.snapshotFreshness,
                  canAttemptProbe(at: now) else {
                return
            }
        }

        lastProbeAttemptAt = now
        let socketClient = socketClient
        let sourceTimestampAtStart = sourceState?.ts
        probeTask = Task { @MainActor [weak self] in
            let outcome = await socketClient.request(ConchGetConfigRequest())
            guard let self else { return }
            probeTask = nil
            handleProbeOutcome(
                outcome,
                sourceTimestampAtStart: sourceTimestampAtStart,
                at: Date()
            )
        }
    }

    private func handleProbeOutcome(
        _ outcome: ConchSocketRequestOutcome,
        sourceTimestampAtStart: TimeInterval?,
        at now: Date
    ) {
        switch outcome {
        case let .reply(data):
            guard Self.isValidJSONReply(data) else {
                registerProbeFailureUnlessSuperseded(
                    .stalled,
                    sourceTimestampAtStart: sourceTimestampAtStart,
                    at: now
                )
                return
            }
            markAlive(at: now, resetsBaseline: true)
        case .connectFailed:
            registerProbeFailureUnlessSuperseded(
                .dead,
                sourceTimestampAtStart: sourceTimestampAtStart,
                at: now
            )
        case .timeout:
            registerProbeFailureUnlessSuperseded(
                .stalled,
                sourceTimestampAtStart: sourceTimestampAtStart,
                at: now
            )
        }
    }

    private func registerProbeFailureUnlessSuperseded(
        _ kind: DaemonLiveness,
        sourceTimestampAtStart: TimeInterval?,
        at now: Date
    ) {
        if snapshotAdvanced(sourceState?.ts, beyond: sourceTimestampAtStart),
           snapshotAge(at: now) < Self.snapshotFreshness {
            markAlive(at: now, resetsBaseline: false)
            return
        }
        registerProbeFailure(kind, at: now)
    }

    private func registerProbeFailure(_ kind: DaemonLiveness, at now: Date) {
        if var failure = probeFailure {
            guard now.timeIntervalSince(failure.lastAt) >= Self.failedProbeSpacing else {
                return
            }
            failure.count += 1
            failure.lastAt = now
            failure.kind = kind
            probeFailure = failure
            if failure.count >= 2 {
                liveness = kind
            }
        } else {
            probeFailure = ProbeFailure(
                lastAt: now,
                count: 1,
                kind: kind
            )
        }
        refreshLivenessPresentation(at: now)
    }

    private func markAlive(at now: Date, resetsBaseline: Bool) {
        if resetsBaseline {
            lastConfirmedAliveAt = now
        }
        probeFailure = nil
        // A heartbeat-only snapshot (same presentation, newer ts) reaches here, and an
        // unconditional store of `.alive` republished the whole window for it — the exact
        // case hasSamePresentation exists to swallow.
        if liveness != .alive { liveness = .alive }
        for id in transportErrorSessionIDs {
            rowMessages[id] = nil
        }
        transportErrorSessionIDs.removeAll()
        refreshLivenessPresentation(at: now)
    }

    private func canAttemptProbe(at now: Date) -> Bool {
        if let probeFailure {
            return now.timeIntervalSince(probeFailure.lastAt) >= Self.failedProbeSpacing
        }
        guard let lastProbeAttemptAt else { return true }
        return now.timeIntervalSince(lastProbeAttemptAt) >= Self.failedProbeSpacing
    }

    private func snapshotAge(at now: Date) -> TimeInterval {
        guard let timestamp = sourceState?.ts,
              timestamp.isFinite,
              timestamp > 0 else {
            return .infinity
        }
        return max(0, now.timeIntervalSince1970 - timestamp / 1_000)
    }

    private func effectiveSnapshotAge(at now: Date) -> TimeInterval {
        let publishedAt = sourceState.flatMap { snapshot -> Date? in
            guard snapshot.ts.isFinite, snapshot.ts > 0 else { return nil }
            return Date(timeIntervalSince1970: snapshot.ts / 1_000)
        }
        let baseline = [publishedAt, lastConfirmedAliveAt]
            .compactMap { $0 }
            .max()
        guard let baseline else { return .infinity }
        return max(0, now.timeIntervalSince(baseline))
    }

    /// Every @Published property the poll touches is stored only when its value changes.
    ///
    /// `@Published` fires objectWillChange on assignment, equal or not, and this ran twice per
    /// poll (from accept and from evaluateLiveness) with `newerDaemonWarningVisible` and the
    /// outbox alongside it. With the snapshot file byte-for-byte unchanged, hasSamePresentation
    /// correctly kept `state` put — and these stores republished the store anyway, so every
    /// view holding it re-ran: measured on the Release app (Time Profiler, 2026-09-20), a flat
    /// 27 ms of main thread per 250 ms poll with nothing on screen changing, ~100 ms/s, 10% of
    /// the main thread at rest, and the 15 ms SwiftUI transactions under it landed on whatever
    /// happened to be animating. The Instruments attribution named the setters themselves.
    private func refreshLivenessPresentation(at now: Date) {
        let message: String?
        switch liveness {
        case .checking, .alive:
            message = nil
        case .dead:
            message = "daemon not running"
        case .stalled:
            let liveState = sourceState?.live.state ?? "idle"
            let micCanBeStuck = liveState == "speaking"
                || liveState == "listening"
                || liveState == "recording"
            message = micCanBeStuck && snapshotAge(at: now) >= Self.stuckMicAge
                ? "mic stuck open · press space to stop"
                : "daemon not responding"
        }
        if daemonMessage != message { daemonMessage = message }
        let frozen = message != nil
        if isLedgerFrozen != frozen { isLedgerFrozen = frozen }
    }

    private static func isValidJSONReply(_ data: Data) -> Bool {
        guard !data.isEmpty,
              let object = try? JSONSerialization.jsonObject(with: data) else {
            return false
        }
        return object is [String: Any]
    }

    private func snapshotAdvanced(
        _ timestamp: TimeInterval?,
        beyond baseline: TimeInterval?
    ) -> Bool {
        guard let timestamp, timestamp.isFinite, timestamp > 0 else {
            return false
        }
        guard let baseline, baseline.isFinite, baseline > 0 else {
            return true
        }
        return timestamp > baseline
    }

    private func sourceShowsDismissed(_ id: SessionRow.ID) -> Bool {
        guard let sourceState else { return false }
        return sourceState.dismissed.contains(id)
            || sourceState.dismissedRows.contains { $0.id == id }
    }

    private static func fileURL(_ override: String?, defaultPath: String) -> URL {
        let path = override?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return URL(
            fileURLWithPath: path.isEmpty ? defaultPath : path,
            isDirectory: false
        )
    }

    private func appendLogLines(_ lines: [String]) {
        guard !lines.isEmpty else { return }
        for line in lines {
            logRing.append(line)
        }
        logLines = logRing.values
    }

    private var logRing = FixedLineRing(capacity: 500)
}

private struct SessionCommandContext: Sendable {
    let id: SessionRow.ID
    let command: ConchSessionCommand
    let generation: Int
    let fallbackDismissedRow: DismissedSessionRow?
    let baselineTimestamp: TimeInterval?
    let predecessorDismissGeneration: Int?
}

private struct LabelOverride: Sendable {
    let label: String
    let generation: Int
    let baselineTimestamp: TimeInterval?
}

private struct DismissalOverlay: Sendable {
    var row: DismissedSessionRow
    let generation: Int
    var baselineTimestamp: TimeInterval?
}

private struct RestoreOverlay: Sendable {
    let generation: Int
    var baselineTimestamp: TimeInterval?
}

private struct EnqueuedSessionCommand: Sendable {
    let generation: Int
    let command: ConchSessionCommand
}

private struct DismissCommandCompletion: Sendable {
    let generation: Int
    let result: SessionCommandCompletion
}

private enum SessionCommandCompletion: Sendable {
    case acknowledged(label: String?)
    case failed
}

private struct ProbeFailure: Sendable {
    var lastAt: Date
    var count: Int
    var kind: DaemonLiveness
}

private struct FixedLineRing {
    private let capacity: Int
    private var storage: [String?]
    private var start = 0
    private var count = 0

    init(capacity: Int) {
        self.capacity = max(1, capacity)
        storage = Array(repeating: nil, count: max(1, capacity))
    }

    mutating func append(_ line: String) {
        if count < capacity {
            storage[(start + count) % capacity] = line
            count += 1
            return
        }
        storage[start] = line
        start = (start + 1) % capacity
    }

    var values: [String] {
        (0..<count).compactMap { storage[(start + $0) % capacity] }
    }
}

private struct StatePollResult: Sendable {
    let snapshot: PublishedState?
    /// `snapshot` was read from a publish just now; false when it is the one the last poll already took in.
    let fresh: Bool
    let logLines: [String]
}

private actor StateSnapshotReader {
    private let snapshotURL: URL
    private var logReader: DaemonLogTailReader
    /// The snapshot decoded only when the file was written again (`ConchStampedRead`): a `stat` a poll, and the
    /// decode — 277 KB of JSON four times a second while the daemon published once in seven — only after a publish.
    private var snapshot = ConchStampedRead<PublishedState>()

    init(snapshotURL: URL, logURL: URL) {
        self.snapshotURL = snapshotURL
        logReader = DaemonLogTailReader(sourceURL: logURL)
    }

    func read(includeLog: Bool) -> StatePollResult {
        let url = snapshotURL
        return StatePollResult(
            snapshot: snapshot.value(at: url.path) { StateSnapshotFile.read(from: url) },
            // After the read above: arguments are evaluated in order.
            fresh: snapshot.fresh,
            logLines: includeLog ? logReader.readDelta() : []
        )
    }
}

private struct DaemonLogTailReader {
    private static let maximumReadSize = 64 * 1_024
    private static let maximumCarrySize = 64 * 1_024

    private let sourceURL: URL
    private var offset: UInt64?
    private var carry = Data()
    private var discardsLeadingPartialLine = false

    init(sourceURL: URL) {
        self.sourceURL = sourceURL
    }

    mutating func readDelta() -> [String] {
        guard let attributes = try? FileManager.default.attributesOfItem(
            atPath: sourceURL.path
        ),
        let rawSize = attributes[.size] as? NSNumber else {
            return []
        }

        let size = rawSize.uint64Value
        if offset == nil {
            let initialOffset = size > UInt64(Self.maximumReadSize)
                ? size - UInt64(Self.maximumReadSize)
                : 0
            offset = initialOffset
            discardsLeadingPartialLine = initialOffset > 0
        } else if size < (offset ?? 0) {
            offset = 0
            carry.removeAll(keepingCapacity: true)
            discardsLeadingPartialLine = false
        }

        guard let currentOffset = offset, size > currentOffset else { return [] }
        let readCount = Int(
            min(UInt64(Self.maximumReadSize), size - currentOffset)
        )
        guard readCount > 0,
              let handle = try? FileHandle(forReadingFrom: sourceURL) else {
            return []
        }
        defer { try? handle.close() }

        do {
            try handle.seek(toOffset: currentOffset)
            guard let data = try handle.read(upToCount: readCount), !data.isEmpty else {
                return []
            }
            offset = currentOffset + UInt64(data.count)
            return consume(data)
        } catch {
            return []
        }
    }

    private mutating func consume(_ data: Data) -> [String] {
        var bytes = [UInt8](data)
        if discardsLeadingPartialLine {
            guard let newline = bytes.firstIndex(of: 0x0A) else { return [] }
            bytes.removeFirst(newline + 1)
            discardsLeadingPartialLine = false
        }

        carry.append(contentsOf: bytes)
        var lines: [String] = []
        while let newline = carry.firstIndex(of: 0x0A) {
            var line = Data(carry[..<newline])
            carry.removeSubrange(...newline)
            if line.last == 0x0D {
                line.removeLast()
            }
            lines.append(String(decoding: line, as: UTF8.self))
        }

        if carry.count > Self.maximumCarrySize {
            carry = Data(carry.suffix(Self.maximumCarrySize))
        }
        return lines
    }
}

private enum StateSnapshotFile {
    static func read(from sourceURL: URL) -> PublishedState? {
        guard let data = try? Data(contentsOf: sourceURL) else {
            return nil
        }
        return try? JSONDecoder().decode(PublishedState.self, from: data)
    }
}

/// Where a link in an agent's prose points.
///
/// Agents write links the way they write paths — `output/x/review-guide.md`,
/// `~/notes.md`, `/abs/file.md`, occasionally `file:///abs/with%20space.md` —
/// and only web links are URLs. SwiftUI's default link action handed every
/// schemeless one straight to LaunchServices, which answered -50 (paramErr)
/// in a Finder alert: reproduced 2026-09-11 on a relative link in a Codex
/// reply (A13). A path is relative to the session's working directory, `~`
/// is the home folder, and `URL(fileURLWithPath:)` does the percent-encoding
/// a monorepo path with spaces needs.
///
/// Foundation only, on purpose: `test/open-link.test.ts` extracts this enum
/// and runs it under `swift` with the case from that report.
enum LinkTarget {
    static func url(for link: String, cwd: String?) -> URL {
        let trimmed = link.trimmingCharacters(in: .whitespacesAndNewlines)
        var path = trimmed
        if let url = URL(string: trimmed), url.scheme != nil {
            guard url.isFileURL else { return url }
            path = url.path
        } else {
            // A markdown link destination encodes its spaces (CommonMark), so an
            // agent writes `Asset%20Generator/guide.md`. Decode a bare path here
            // too, not only in `text(of:)`, so no caller can reach the disk with
            // `%20` still in it. A literal `%` that is not an escape stays as is.
            path = trimmed.removingPercentEncoding ?? trimmed
        }
        path = NSString(string: path).expandingTildeInPath
        if !path.hasPrefix("/"), let cwd, !cwd.isEmpty {
            path = cwd + "/" + path
        }
        return URL(fileURLWithPath: path).standardizedFileURL
    }

    /// The string behind a clicked link attribute — a `URL` or a `String` —
    /// decoded, so `my%20doc.md` names the file it means. A link to a heading
    /// in the same text (`#status`) stays one: its path is empty, and as an
    /// empty path it resolved to the folder and opened Finder there.
    static func text(of link: Any) -> String {
        if let url = link as? URL {
            if url.scheme == nil, url.path.isEmpty, let fragment = url.fragment { return "#" + fragment }
            return url.scheme == nil || url.isFileURL ? url.path : url.absoluteString
        }
        return link as? String ?? String(describing: link)
    }
}
