import ConchDesign
import CoreGraphics
import Foundation

struct PublishedState: Decodable, Equatable, Sendable {
    static let knownVersion = 1

    let v: Int
    /// What this daemon can do, versioned per capability and separate from `v`. Absent from a
    /// daemon older than them: this build must then show an honest latest-deliverable-only
    /// view rather than presenting its own local guesses as shared truth.
    let features: Features?

    struct Features: Decodable, Equatable, Sendable {
        let deliverables: Int?
        let viewedState: Int?
        /// `set-settings` and each row's model and effort (src/session-settings.ts). Absent from an older
        /// daemon, which has no safe way to change them: the header then shows no picker.
        let sessionSettings: Int?
        let sessionHosts: Int?
        let chiefRouteCancel: Int?
        let chiefItemApprove: Int?

        init(deliverables: Int? = nil, viewedState: Int? = nil, sessionSettings: Int? = nil, sessionHosts: Int? = nil, chiefRouteCancel: Int? = nil, chiefItemApprove: Int? = nil) {
            self.deliverables = deliverables
            self.viewedState = viewedState
            self.sessionSettings = sessionSettings
            self.sessionHosts = sessionHosts
            self.chiefRouteCancel = chiefRouteCancel
            self.chiefItemApprove = chiefItemApprove
        }
    }

    let ownerDeviceId: String
    let execution: ExecutionCatalog?
    let newerDaemon: Bool
    let ts: TimeInterval
    let mode: ModeState
    let live: LiveState
    let reply: ConversationReply?
    let preview: ConversationReply?
    let conversation: Conversation?
    /// Keyed by session id, so a viewer finds the one it is showing.
    let conversations: [String: Conversation]?
    let rows: [SessionRow]
    let dismissed: [String]
    let dismissedRows: [DismissedSessionRow]
    /// C9b Cut B: who makes this daemon's sound. Older daemons publish nothing here, which means local.
    let audioControl: AudioControl
    /// What a yielded daemon could not say itself. Presentation-irrelevant: forwarded, never drawn.
    let audioOutbox: [AudioOutboxItem]
    /// What recently became of sends, against the ids they went out with. The only way an
    /// outcome reached after `inject-accepted` closed the request can still be shown.
    let deliveries: [DeliveryOutcome]
    /// What is on screen and whose it is, as the screen context resolved it (docs/screen-context.md):
    /// where the canvas sends. Absent from an older daemon, and until something is staged.
    let showing: Showing?
    /// Window snapshots the daemon is waiting on this app to take, for the phone (`WindowPreviewer`). Absent from an
    /// older daemon, and whenever none is waiting.
    let previewRequests: [PreviewRequest]
    /// Pages the daemon is waiting on this app to draw for an agent's `conch_capture` (`PageCaptureRequests`). Only ever
    /// on this Mac's own sessions file, never sent to a phone or another Mac; absent whenever none is waiting.
    let captureRequests: [CaptureRequest]
    /// Notices for this Mac to post (daemon notify-user.ts, `NoticeDelivery`): a session or conch telling the user
    /// something. Only ever on this Mac's own sessions file; the phone gets its own from Apple. Absent whenever none is
    /// waiting.
    let notices: [ConchNotice]
    /// The Workbench, conch's in-app browser (src/browser-workbench.ts; `WorkbenchStore`): its profiles and tabs, nil from
    /// a daemon without one (which says nothing about tabs, so nothing is closed), and the commands agents are waiting
    /// on. Only ever on this Mac's own sessions file.
    let browserProfiles: [BrowserProfile]?
    let browserTabs: [BrowserTab]?
    let browserRequests: [BrowserRequest]
    /// Each agent's model and effort choices, and its own defaults (src/session-settings.ts).
    let sessionSettings: SessionSettingsCatalog?
    /// Where the natural voices stand (src/voice-env.ts): the calm line's source (`NaturalVoicesNoticeStore`).
    let naturalVoices: NaturalVoicesReport?
    /// What a runaway guard stopped conch doing because it kept failing (src/runaway.ts), until it is over.
    let guards: [RunawayGuardTrip]
    /// The sea glass approving results has earned, ever (src/panel.ts `seaGlass`, 2026-10-05). Nil from a daemon too old
    /// to approve, which is how the review pane knows not to offer Approve.
    let seaGlass: Int?
    /// Sessions brought back after the Mac restarted, and ones held for the person to bring back (src/restart-recovery.ts).
    let restore: RestoreReport?

    struct RestoreReport: Decodable, Equatable, Sendable {
        struct Session: Decodable, Equatable, Sendable {
            let conversationId: String
            let label: String
        }
        let restored: [Session]
        let offered: [Session]
    }

    /// Failure tickets' counts (src/failure-tickets.ts `digest`): the gear's dot while any open one is unseen, and the
    /// count beside Settings › Failures. Nil from an older daemon.
    let failures: FailureDigest?
    /// What sessions left running (src/resource-ledger.ts; ConchDesign/StillRunning.swift): the sidebar's Still running.
    /// Only the sessions file carries it; nil from an older daemon.
    let resources: PublishedResources?

    /// The teams running (src/team-desk.ts; ConchDesign/Teams.swift, 2026-11-12): the sidebar groups each one's members
    /// under its header. Empty from an older daemon, which has none.
    let teams: [TeamSummary]

    /// The agents running on this Mac that conch has no row for (src/elsewhere.ts): the sidebar's Not in conch. Empty
    /// from an older daemon and whenever there are none.
    let elsewhere: [ElsewhereAgent]
    /// The user's own sidebar groups and order (src/sidebar-groups.ts). Nil until he has arranged anything, and from an
    /// older daemon: the sidebar then groups by folder alone.
    let sidebarGroups: SidebarLayout?
    /// The daemon's chief and its route counts, absent when there is no chief or on an older daemon.
    let chief: ChiefJournal?
    /// The chief's inbox metadata, without item or note text; nil from an older daemon.
    let chiefInbox: PublishedChiefInbox?

    /// How many tickets are open, being fixed, and new since Settings › Failures was last shown: conch's own, which an
    /// agent's calls (`agents`) aren't. `alert` is the newest conch bug worth the window's banner (src/failure-triage.ts).
    struct FailureDigest: Decodable, Equatable, Sendable {
        let open: Int
        let fixing: Int
        let unseen: Int
        let agents: Int?
        let alert: FailureAlert?
    }

    struct FailureAlert: Decodable, Equatable, Sendable {
        let id: String
        let number: Int
        let title: String
        let operation: String
        let count: Int
    }

    struct PreviewRequest: Decodable, Equatable, Sendable {
        let id: String
        let sessionId: String
        let review: String
        /// Where the daemon wants it written: its snapshot folder (`PreviewOwner.folder` checks it).
        let folder: String
    }

    /// A page to draw (src/page-capture.ts `CaptureRequest`).
    struct CaptureRequest: Decodable, Equatable, Sendable {
        let id: String
        /// An http(s) address, or a local page's absolute path.
        let url: String
        let target: Target?
        let viewport: Viewport
        let fullPage: Bool
        /// Where to write it: conch's capture folder (`PageCapture.folder` checks it).
        let folder: String
        /// Epoch-ms by which to give up, and say so.
        let deadline: Double

        /// Exactly one of the two.
        struct Target: Decodable, Equatable, Sendable {
            let selector: String?
            let quote: String?
        }

        struct Viewport: Decodable, Equatable, Sendable {
            let width: Double
            let height: Double
        }
    }

    /// A browser profile: one per account, each with its own sign-ins (`Workbench.dataStore`).
    struct BrowserProfile: Decodable, Equatable, Sendable {
        let id: String
        let name: String
    }

    /// A Workbench tab (src/browser-workbench.ts `BrowserTab`).
    struct BrowserTab: Decodable, Equatable, Sendable {
        let id: String
        let sessionId: String
        /// Empty for a tab the user opened and hasn't sent anywhere yet.
        let url: String
        let title: String?
        let profile: String
        /// Epoch-ms.
        let openedAt: Double
        /// Epoch-ms an agent last ran a command in it. Absent from an older daemon: when it was opened stands in.
        let usedAt: Double?
        /// "user" for a tab the user opened from the Workdesk's +; absent for an agent's.
        let opener: String?
        /// The user paused agents in it.
        let paused: Bool?
        /// What its agent asked the user to do in it (`browser_ask`), while that waits.
        let ask: Ask?

        struct Ask: Decodable, Equatable, Sendable {
            let reason: String
            /// Epoch-ms.
            let at: Double
        }

        private enum CodingKeys: String, CodingKey {
            case id, sessionId, url, title, profile, openedAt, usedAt, opener, paused, ask
        }

        init(id: String, sessionId: String, url: String, title: String?, profile: String, openedAt: Double, usedAt: Double? = nil, opener: String?, paused: Bool?, ask: Ask? = nil) {
            self.id = id
            self.sessionId = sessionId
            self.url = url
            self.title = title
            self.profile = profile
            self.openedAt = openedAt
            self.usedAt = usedAt
            self.opener = opener
            self.paused = paused
            self.ask = ask
        }

        /// Its ask read on its own: one this app can't read leaves the tab as it is, never drops it.
        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            id = try container.decode(String.self, forKey: .id)
            sessionId = try container.decode(String.self, forKey: .sessionId)
            url = try container.decode(String.self, forKey: .url)
            title = try container.decodeIfPresent(String.self, forKey: .title)
            profile = try container.decode(String.self, forKey: .profile)
            openedAt = try container.decode(Double.self, forKey: .openedAt)
            usedAt = try? container.decodeIfPresent(Double.self, forKey: .usedAt)
            opener = try container.decodeIfPresent(String.self, forKey: .opener)
            paused = try container.decodeIfPresent(Bool.self, forKey: .paused)
            ask = (try? container.decodeIfPresent(Ask.self, forKey: .ask)) ?? nil
        }
    }

    /// A command an agent gave a tab (src/browser-workbench.ts `BrowserAppRequest`). What it types isn't here: it comes
    /// in the reply to the app's ack.
    struct BrowserRequest: Decodable, Equatable, Sendable {
        let id: String
        let tab: String
        /// open, read, click, type or screenshot.
        let op: String
        /// For a reclaim, the session's candidate tabs and the latest time one may have been touched.
        let candidates: [ReclaimCandidate]?
        let reclaimBefore: Double?
        let url: String?
        let fresh: Bool?
        let target: Target?
        let submit: Bool?
        /// A read of the whole page into `<id>.read.json` in `folder`, scrolled to its bottom first when `scroll`
        /// (src/browser-workbench.ts, 2026-12-03); without it, a read answered on the socket as before.
        let whole: Bool?
        let scroll: Bool?
        /// Where a screenshot or a whole read is written: conch's capture folder (`PageCapture.folder` checks it).
        let folder: String?
        /// Epoch-ms by which to give up, and say so.
        let deadline: Double

        struct ReclaimCandidate: Decodable, Equatable, Sendable {
            let id: String
            let touched: Double
        }

        /// Exactly one of these.
        struct Target: Decodable, Equatable, Sendable {
            let ref: String?
            let selector: String?
            let text: String?
            let auto: String?
        }
    }

    struct Showing: Decodable, Equatable, Sendable {
        let sessionId: String?
        let reviewId: String?
        let surface: Surface

        /// Its path or address, published only when it resolved to a session.
        struct Surface: Decodable, Equatable, Sendable {
            let kind: String
            let path: String?
            let url: String?
        }
    }

    struct DeliveryOutcome: Decodable, Equatable, Sendable {
        let opId: String
        let sessionId: String
        /// Epoch-ms the Mac observed this outcome.
        let at: TimeInterval
        let delivered: Bool
        let staged: Bool?
        /// The daemon's own code for what stopped it, turned into a sentence by ConchSendFailure.
        let reason: String?
        let onClipboard: Bool?
    }

    private enum CodingKeys: String, CodingKey {
        case v
        case features
        case ownerDeviceId
        case execution
        case deliveries
        case ts
        case mode
        case live
        case reply
        case preview
        case conversation
        case conversations
        case rows
        case dismissed
        case dismissedRows
        case audioControl
        case audioOutbox
        case showing
        case previewRequests
        case captureRequests
        case notices
        case browserProfiles
        case browserTabs
        case browserRequests
        case sessionSettings
        case naturalVoices
        case guards
        case seaGlass
        case restore
        case failures
        case resources
        case teams
        case elsewhere
        case sidebarGroups
        case chief
        case chiefInbox
    }

    init(
        v: Int,
        ownerDeviceId: String = "",
        execution: ExecutionCatalog? = nil,
        ts: TimeInterval,
        mode: ModeState,
        live: LiveState,
        reply: ConversationReply?,
        preview: ConversationReply?,
        conversation: Conversation? = nil,
        conversations: [String: Conversation]? = nil,
        rows: [SessionRow],
        dismissed: [String],
        dismissedRows: [DismissedSessionRow],
        audioControl: AudioControl = AudioControl(),
        audioOutbox: [AudioOutboxItem] = [],
        deliveries: [DeliveryOutcome] = [],
        features: Features? = nil,
        showing: Showing? = nil,
        previewRequests: [PreviewRequest] = [],
        captureRequests: [CaptureRequest] = [],
        notices: [ConchNotice] = [],
        browserProfiles: [BrowserProfile]? = nil,
        browserTabs: [BrowserTab]? = nil,
        browserRequests: [BrowserRequest] = [],
        sessionSettings: SessionSettingsCatalog? = nil,
        naturalVoices: NaturalVoicesReport? = nil,
        guards: [RunawayGuardTrip] = [],
        seaGlass: Int? = nil,
        restore: RestoreReport? = nil,
        failures: FailureDigest? = nil,
        resources: PublishedResources? = nil,
        teams: [TeamSummary] = [],
        elsewhere: [ElsewhereAgent] = [],
        sidebarGroups: SidebarLayout? = nil,
        chief: ChiefJournal? = nil,
        chiefInbox: PublishedChiefInbox? = nil
    ) {
        self.v = v
        self.ownerDeviceId = ownerDeviceId
        self.execution = execution
        newerDaemon = v > Self.knownVersion
        self.ts = ts
        self.mode = mode
        self.live = live
        self.reply = reply
        self.conversation = conversation
        self.conversations = conversations
        self.preview = preview
        self.rows = rows
        self.dismissed = dismissed
        self.dismissedRows = dismissedRows
        self.audioControl = audioControl
        self.audioOutbox = audioOutbox
        self.deliveries = deliveries
        self.features = features
        self.showing = showing
        self.previewRequests = previewRequests
        self.captureRequests = captureRequests
        self.notices = notices
        self.browserProfiles = browserProfiles
        self.browserTabs = browserTabs
        self.browserRequests = browserRequests
        self.sessionSettings = sessionSettings
        self.naturalVoices = naturalVoices
        self.guards = guards
        self.seaGlass = seaGlass
        self.restore = restore
        self.failures = failures
        self.resources = resources
        self.teams = teams
        self.elsewhere = elsewhere
        self.sidebarGroups = sidebarGroups
        self.chief = chief
        self.chiefInbox = chiefInbox
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let version = try container.decode(Int.self, forKey: .v)

        guard version >= Self.knownVersion else {
            throw DecodingError.dataCorruptedError(
                forKey: .v,
                in: container,
                debugDescription: "Unsupported conch state version \(version)"
            )
        }

        v = version
        ownerDeviceId = (try? container.decodeIfPresent(String.self, forKey: .ownerDeviceId)) ?? ""
        execution = try? container.decodeIfPresent(ExecutionCatalog.self, forKey: .execution)
        features = try? container.decodeIfPresent(Features.self, forKey: .features)
        newerDaemon = version > Self.knownVersion
        rows = Self.decodeLossyArray(
            SessionRow.self,
            from: container,
            forKey: .rows
        )
        ts = (try? container.decodeIfPresent(TimeInterval.self, forKey: .ts)) ?? 0
        mode = (try? container.decodeIfPresent(ModeState.self, forKey: .mode)) ?? ModeState()
        live = (try? container.decodeIfPresent(LiveState.self, forKey: .live)) ?? LiveState()
        reply = try? container.decodeIfPresent(ConversationReply.self, forKey: .reply)
        conversation = try? container.decodeIfPresent(Conversation.self, forKey: .conversation)
        conversations = try? container.decodeIfPresent([String: Conversation].self, forKey: .conversations)
        preview = try? container.decodeIfPresent(ConversationReply.self, forKey: .preview)
        dismissed = (try? container.decodeIfPresent([String].self, forKey: .dismissed)) ?? []
        dismissedRows = Self.decodeLossyArray(
            DismissedSessionRow.self,
            from: container,
            forKey: .dismissedRows
        )
        audioControl = (try? container.decodeIfPresent(AudioControl.self, forKey: .audioControl)) ?? AudioControl()
        audioOutbox = Self.decodeLossyArray(AudioOutboxItem.self, from: container, forKey: .audioOutbox)
        deliveries = Self.decodeLossyArray(DeliveryOutcome.self, from: container, forKey: .deliveries)
        showing = try? container.decodeIfPresent(Showing.self, forKey: .showing)
        previewRequests = Self.decodeLossyArray(PreviewRequest.self, from: container, forKey: .previewRequests)
        captureRequests = Self.decodeLossyArray(CaptureRequest.self, from: container, forKey: .captureRequests)
        notices = Self.decodeLossyArray(ConchNotice.self, from: container, forKey: .notices)
        browserProfiles = container.contains(.browserProfiles) ? Self.decodeLossyArray(BrowserProfile.self, from: container, forKey: .browserProfiles) : nil
        browserTabs = container.contains(.browserTabs) ? Self.decodeLossyArray(BrowserTab.self, from: container, forKey: .browserTabs) : nil
        browserRequests = Self.decodeLossyArray(BrowserRequest.self, from: container, forKey: .browserRequests)
        sessionSettings = try? container.decodeIfPresent(SessionSettingsCatalog.self, forKey: .sessionSettings)
        naturalVoices = try? container.decodeIfPresent(NaturalVoicesReport.self, forKey: .naturalVoices)
        guards = Self.decodeLossyArray(RunawayGuardTrip.self, from: container, forKey: .guards)
        seaGlass = try? container.decodeIfPresent(Int.self, forKey: .seaGlass)
        restore = try? container.decodeIfPresent(RestoreReport.self, forKey: .restore)
        failures = try? container.decodeIfPresent(FailureDigest.self, forKey: .failures)
        resources = try? container.decodeIfPresent(PublishedResources.self, forKey: .resources)
        // One team this build can't read is left out, never the rest with it.
        teams = Self.decodeLossyArray(TeamSummary.self, from: container, forKey: .teams)
        elsewhere = Self.decodeLossyArray(ElsewhereAgent.self, from: container, forKey: .elsewhere)
        sidebarGroups = try? container.decodeIfPresent(SidebarLayout.self, forKey: .sidebarGroups)
        chief = try? container.decodeIfPresent(ChiefJournal.self, forKey: .chief)
        chiefInbox = try? container.decodeIfPresent(PublishedChiefInbox.self, forKey: .chiefInbox)
    }

    private static func decodeLossyArray<Element: Decodable>(
        _ type: Element.Type,
        from container: KeyedDecodingContainer<CodingKeys>,
        forKey key: CodingKeys
    ) -> [Element] {
        let elements = try? container.decodeIfPresent(
            [LossyDecodable<Element>].self,
            forKey: key
        )
        return elements?.compactMap(\.value) ?? []
    }

    /// `ts` proves the daemon is alive, but changes even when nothing a person
    /// can see has changed. StateStore keeps the fresh source snapshot for
    /// liveness and command reconciliation; this comparison keeps that heartbeat
    /// from invalidating the entire SwiftUI dashboard four times a second.
    func hasSamePresentation(as other: PublishedState) -> Bool {
        v == other.v
            && ownerDeviceId == other.ownerDeviceId
            && execution == other.execution
            && mode == other.mode
            && live == other.live
            && reply == other.reply
            && preview == other.preview
            && conversation == other.conversation
            && conversations == other.conversations
            && rows == other.rows
            && dismissed == other.dismissed
            && dismissedRows == other.dismissedRows
            // The holder decides which controls are live, so a change must
            // repaint (F13). The outbox is deliberately NOT compared: the
            // remote path forwards every frame unconditionally, and drawing
            // nothing from it keeps the heartbeat rule above intact.
            && audioControl == other.audioControl
            // Where the canvas sends: it changes only when something new is staged.
            && showing == other.showing
            // What the daemon can do (Remove, viewed receipts): a daemon upgrade flips it alone.
            && features == other.features
            // The header's model menu offers what these say.
            && sessionSettings == other.sessionSettings
            // The natural voices' calm line follows them.
            && naturalVoices == other.naturalVoices
            // A runaway guard tripping, or its trip ending, is said.
            && guards == other.guards
            // The lagoon's jar counts it.
            && seaGlass == other.seaGlass
            // What came back after a restart is said once, until read.
            && restore == other.restore
            // The gear's dot and Settings › Failures' count.
            && failures == other.failures
            // The sidebar's Still running.
            && resources == other.resources
            // The sidebar's team headers, and which rows sit under them.
            && teams == other.teams
            // The deliverables strip draws a tab for each.
            && browserTabs == other.browserTabs
            && browserProfiles == other.browserProfiles
            // The sidebar's Not in conch, and the user's groups and order.
            && elsewhere == other.elsewhere
            && sidebarGroups == other.sidebarGroups
            && chief == other.chief
            && chiefInbox == other.chiefInbox
    }
}

/// C9b Cut B: which device makes a daemon's sound. `local` means the daemon's own Mac.
struct AudioControl: Decodable, Equatable, Sendable {
    let holder: String
    let revision: Int
    let expiresAt: TimeInterval?

    init(holder: String = "local", revision: Int = 0, expiresAt: TimeInterval? = nil) {
        self.holder = holder
        self.revision = revision
        self.expiresAt = expiresAt
    }

    var isLocal: Bool { holder == "local" }
}

/// An announcement a yielded daemon could not make itself; the holder's app carries it over once.
struct AudioOutboxItem: Decodable, Equatable, Sendable {
    struct SessionReference: Codable, Equatable, Sendable {
        let ownerDeviceId: String
        let localSessionKey: String
    }

    let seq: Int
    let text: String
    let voice: String
    let label: String
    let session: SessionReference
    let at: TimeInterval
}

struct DismissedSessionRow: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let label: String

    private enum CodingKeys: String, CodingKey {
        case id
        case label
    }

    init(id: String, label: String) {
        self.id = id
        self.label = label
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        label = (try? container.decodeIfPresent(String.self, forKey: .label)) ?? id
    }
}

struct ModeState: Decodable, Equatable, Sendable {
    let paused: Bool
    let holding: Int
    /// Read replies aloud is off (settings `speak`): the daemon publishes this only while it is.
    let speechOff: Bool

    init(paused: Bool = false, holding: Int = 0, speechOff: Bool = false) {
        self.paused = paused
        self.holding = holding
        self.speechOff = speechOff
    }

    private enum CodingKeys: String, CodingKey {
        case paused
        case holding
        case speechOff
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        paused = (try? container.decodeIfPresent(Bool.self, forKey: .paused)) ?? false
        holding = (try? container.decodeIfPresent(Int.self, forKey: .holding)) ?? 0
        speechOff = (try? container.decodeIfPresent(Bool.self, forKey: .speechOff)) ?? false
    }
}

struct LiveState: Decodable, Equatable, Sendable {
    let state: String
    let label: String
    let partial: String
    /// How loud the mic is, 0..1, while it is open. 0 whenever it is shut.
    let level: Double
    let transcriptPrefix: String
    let reading: ReadingProgress?
    /// A finished dictation meant for the composer. Applied once, by `id`.
    let dictated: Dictation?

    init(
        state: String = "idle",
        label: String = "",
        partial: String = "",
        level: Double = 0,
        transcriptPrefix: String = "",
        reading: ReadingProgress? = nil,
        dictated: Dictation? = nil
    ) {
        self.state = state
        self.label = label
        self.partial = partial
        self.level = level
        self.transcriptPrefix = transcriptPrefix
        self.reading = reading
        self.dictated = dictated
    }

    private enum CodingKeys: String, CodingKey {
        case state
        case label
        case partial
        case level
        case transcriptPrefix
        case reading
        case dictated
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        state = (try? container.decodeIfPresent(String.self, forKey: .state)) ?? "idle"
        label = (try? container.decodeIfPresent(String.self, forKey: .label)) ?? ""
        partial = (try? container.decodeIfPresent(String.self, forKey: .partial)) ?? ""
        level = (try? container.decodeIfPresent(Double.self, forKey: .level)) ?? 0
        transcriptPrefix =
            (try? container.decodeIfPresent(String.self, forKey: .transcriptPrefix)) ?? ""
        reading = try? container.decodeIfPresent(ReadingProgress.self, forKey: .reading)
        dictated = try? container.decodeIfPresent(Dictation.self, forKey: .dictated)
    }

    var isCapturing: Bool {
        state == "listening" || state == "recording"
    }

    var isExchangeActive: Bool {
        Self.isExchangeActive(state)
    }

    /// Is something running that a press of the mic should STOP?
    ///
    /// Named as an allowlist, and deliberately so. The mic button used to ask
    /// the opposite question — "is the state neither empty nor `idle`?" — and
    /// so treated every word it had never heard of as live capture. `paused` is
    /// such a word: it is what the daemon publishes in manual mode, when the
    /// mic is shut and pressing the button should open it. The button sent
    /// `stop` instead, which had nothing to stop, so manual mode had a dead
    /// mic button that still said "Talk to this session" — and stopping is
    /// silent, so it left no log to find it by.
    ///
    /// Every other reading of this state — the symbol, the caption, the help —
    /// is already an allowlist. This makes the one that ACTS agree with them,
    /// and any state added later means "the mic is closed" until it says so.
    static func isExchangeActive(_ state: String) -> Bool {
        state == "listening" || state == "recording"
            || state == "speaking" || state == "transcribing"
    }
}

/// Spoken text handed back for the composer.
///
/// `id` is the whole idempotency mechanism: state republishes several times a
/// second, so appending on sight of `text` would append it on every frame. The
/// app applies an id it has not seen and ignores every frame after.
struct Dictation: Decodable, Equatable, Sendable {
    let text: String
    let id: Int
    /// The session that ASKED for this. Without it the app appended to
    /// whatever happened to be focused when the result arrived, so changing
    /// session mid-transcription put your words in someone else's draft.
    let sessionId: String
}

struct ReadingProgress: Decodable, Equatable, Sendable {
    /// Speech text: markdown stripped and flattened. `spokenChars` indexes this.
    let text: String
    let spokenChars: Int
    /// The same reply with markdown intact. Absent on older daemons.
    let markdown: String?

    init(text: String = "", spokenChars: Int = 0, markdown: String? = nil) {
        self.text = text
        self.spokenChars = spokenChars
        self.markdown = markdown
    }

    private enum CodingKeys: String, CodingKey {
        case text
        case spokenChars
        case markdown
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        text = (try? container.decodeIfPresent(String.self, forKey: .text)) ?? ""
        spokenChars = Self.decodeCharacterCount(from: container)
        markdown = (try? container.decodeIfPresent(String.self, forKey: .markdown)) ?? nil
    }

    /// Text to RENDER, preferring the markdown copy when the daemon sends one.
    var displayText: String {
        guard let markdown, !markdown.isEmpty else { return text }
        return markdown
    }

    /// Reading progress as a fraction. Markdown syntax has no spoken counterpart,
    /// so a character offset from the speech text cannot index the rendered one.
    var spokenFraction: Double {
        guard !text.isEmpty else { return 0 }
        return min(1, max(0, Double(spokenChars) / Double(text.count)))
    }

    fileprivate static func decodeCharacterCount<Key: CodingKey>(
        from container: KeyedDecodingContainer<Key>,
        forKey key: Key
    ) -> Int {
        if let count = try? container.decodeIfPresent(Int.self, forKey: key) {
            return max(0, count)
        }
        if let number = try? container.decodeIfPresent(Double.self, forKey: key),
           number.isFinite {
            if number <= 0 { return 0 }
            if number >= Double(Int.max) { return Int.max }
            return Int(number)
        }
        if let text = try? container.decodeIfPresent(String.self, forKey: key),
           let count = Int(text) {
            return max(0, count)
        }
        return 0
    }

    private static func decodeCharacterCount(
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> Int {
        decodeCharacterCount(from: container, forKey: .spokenChars)
    }
}


/// One message in a session's conversation.
///
/// The daemon publishes an ordered stack of these instead of a single flattened
/// reply. `id` is stable across renders on purpose: SwiftUI rebuilds and
/// re-measures any row whose identity changes, so stable identity is what lets
/// the stack append without disturbing what is already on screen.
struct ConversationItem: Decodable, Equatable, Sendable, Identifiable {
    enum Kind: String, Decodable, Sendable {
        case user, assistant, thinking, tool, material, review
        /// A future daemon may add kinds; an unknown one renders as plain text
        /// rather than dropping the message.
        static func parse(_ raw: String?) -> Kind { Kind(rawValue: raw ?? "") ?? .assistant }
    }

    struct Tool: Decodable, Equatable, Sendable {
        /// What sort of operation this was. The daemon maps both agents' tool
        /// names onto one vocabulary, so the app never learns either — it only
        /// decides how a "file change" or a "command" should look.
        enum Kind: String, Decodable, Sendable {
            case commandExecution = "command_execution"
            case fileChange = "file_change"
            case fileRead = "file_read"
            case search
            case webSearch = "web_search"
            case subagent
            case plan
            case question
            case mcpToolCall = "mcp_tool_call"
            case unknown

            var symbol: String {
                switch self {
                case .commandExecution: return "terminal"
                case .fileChange: return "square.and.pencil"
                case .fileRead: return "doc.text"
                case .search: return "magnifyingglass"
                case .webSearch: return "globe"
                case .subagent: return "person.2"
                case .plan: return "checklist"
                case .question: return "questionmark.circle"
                case .mcpToolCall: return "wrench.adjustable"
                case .unknown: return "circle.dashed"
                }
            }
        }

        /// The subagent a Task/Agent call started (C4): its row id while it
        /// runs, and its own transcript for as long as the file exists.
        struct Subagent: Decodable, Equatable, Sendable {
            let id: String
            let transcriptPath: String?
            /// Stopped with background work of its own still running, and still out.
            let waiting: Bool
            /// Why it ended, when not by finishing: "stopped: usage limit". A resume clears it.
            let stopped: String?

            private enum CodingKeys: String, CodingKey { case id, transcriptPath, waiting, stopped }

            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                id = try c.decode(String.self, forKey: .id)
                transcriptPath = try? c.decodeIfPresent(String.self, forKey: .transcriptPath)
                waiting = (try? c.decodeIfPresent(Bool.self, forKey: .waiting)) ?? false
                stopped = try? c.decodeIfPresent(String.self, forKey: .stopped)
            }

            /// What its block says after the agent's name, when it isn't simply running or finished.
            var note: String? { stopped ?? (waiting ? "waiting on its background work" : nil) }
        }

        var name = ""
        var kind = Kind.unknown
        var status = "running"
        var result: String?
        var subagent: Subagent?

        init(name: String, kind: Kind, status: String, result: String?, subagent: Subagent? = nil) {
            self.name = name
            self.kind = kind
            self.status = status
            self.result = result
            self.subagent = subagent
        }

        private enum CodingKeys: String, CodingKey { case name, kind, status, result, subagent }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
            // An unrecognised kind is not a decode failure. A newer daemon may
            // name a kind this build has never heard of, and one unknown tool
            // must not cost the whole conversation.
            kind = (try? c.decodeIfPresent(Kind.self, forKey: .kind)) ?? .unknown
            status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "running"
            result = try? c.decodeIfPresent(String.self, forKey: .result)
            subagent = try? c.decodeIfPresent(Subagent.self, forKey: .subagent)
        }
    }

    struct Material: Decodable, Equatable, Sendable {
        enum Kind: String, Decodable, Sendable {
            case image, document, systemNote = "system_note", interruption
            case commandOutput = "command_output"
            /// A message from another agent session; the item's `peer` says who (ConchDesign `PeerMessageRow`).
            case peerMessage = "peer_message"
            case task, unknown

            static func parse(_ raw: String?) -> Kind {
                Kind(rawValue: raw ?? "") ?? .unknown
            }
        }

        var kind = Kind.unknown
        var title = "Material"
        var detail: String?
        var path: String?
        var dataUrl: String?
        var status: String?

        init(kind: Kind, title: String, detail: String?, path: String? = nil, dataUrl: String? = nil, status: String? = nil) {
            self.kind = kind
            self.title = title
            self.detail = detail
            self.path = path
            self.dataUrl = dataUrl
            self.status = status
        }

        private enum CodingKeys: String, CodingKey {
            case kind, title, detail, path, dataUrl, status
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            kind = Kind.parse(try? c.decodeIfPresent(String.self, forKey: .kind))
            title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "Material"
            detail = try? c.decodeIfPresent(String.self, forKey: .detail)
            path = try? c.decodeIfPresent(String.self, forKey: .path)
            dataUrl = try? c.decodeIfPresent(String.self, forKey: .dataUrl)
            status = try? c.decodeIfPresent(String.self, forKey: .status)
        }
    }

    /// One line of a plan. Agents emit these constantly; as a generic tool row
    /// they were noise, as a checklist they are the clearest answer on screen
    /// to "what is it actually doing".
    struct PlanStep: Decodable, Equatable, Sendable, Identifiable {
        enum Status: String, Decodable, Sendable { case pending, running, done }
        var text = ""
        var status = Status.pending
        var id: String { "\(status.rawValue):\(text)" }

        private enum CodingKeys: String, CodingKey { case text, status }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
            status = (try? c.decodeIfPresent(Status.self, forKey: .status)) ?? .pending
        }
    }

    /// The lines an edit moved. Not a unified diff: in a stack you are scanning
    /// rather than reviewing, the changed lines ARE the story, and context lines
    /// would multiply what crosses the relay for something nobody reads here.
    struct FileChange: Decodable, Equatable, Sendable {
        var file = ""
        /// Where that file is, as the tool was given it — absolute in practice, and empty from
        /// a daemon too old to send it. The basename alone cannot be located, so anything that
        /// wants to OPEN the file rather than name it reads this.
        var path = ""
        var removed: [String] = []
        var added: [String] = []
        var truncated = false

        private enum CodingKeys: String, CodingKey { case file, path, removed, added, truncated }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            file = (try? c.decodeIfPresent(String.self, forKey: .file)) ?? ""
            path = (try? c.decodeIfPresent(String.self, forKey: .path)) ?? ""
            removed = (try? c.decodeIfPresent([String].self, forKey: .removed)) ?? []
            added = (try? c.decodeIfPresent([String].self, forKey: .added)) ?? []
            truncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
        }
    }

    /// Keeping options structured lets every surface answer the same prompt
    /// without scraping labels back out of rendered prose.
    struct AgentQuestion: Decodable, Equatable, Sendable {
        struct Option: Decodable, Equatable, Sendable {
            var label = ""
            var description: String?

            private enum CodingKeys: String, CodingKey { case label, description }

            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? ""
                description = try? c.decodeIfPresent(String.self, forKey: .description)
            }
        }

        var header = ""
        var question = ""
        var options: [Option] = []
        var multiSelect = false

        private enum CodingKeys: String, CodingKey {
            case header, question, options, multiSelect
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            header = (try? c.decodeIfPresent(String.self, forKey: .header)) ?? ""
            question = (try? c.decodeIfPresent(String.self, forKey: .question)) ?? ""
            options = (try? c.decodeIfPresent([Option].self, forKey: .options)) ?? []
            multiSelect = (try? c.decodeIfPresent(Bool.self, forKey: .multiSelect)) ?? false
        }
    }

    let id: String
    let rev: Int
    let kind: Kind
    let text: String
    let at: TimeInterval?
    let tool: Tool?
    let plan: [PlanStep]?
    let change: FileChange?
    let question: AgentQuestion?
    /// Every question in the call when it asks more than one; `question` is the first.
    let questions: [AgentQuestion]?
    let material: Material?
    /// Something the user sent through conch itself — a canvas, a Show, a phone video — summed up by the daemon, and
    /// drawn as one quiet row instead of its message. Nil from an older daemon, which keeps today's rows.
    let receipt: ConchSentReceipt?
    /// A message between agent sessions (2026-11-12): one another session sent this one (a material row), or one this
    /// session sent (its tool row). Drawn as `PeerMessageRow`, never as the user's bubble. Nil from an older daemon.
    let peer: ConchPeerMessage?

    /// What a question card shows: every question, or the one.
    var allQuestions: [AgentQuestion] { questions ?? question.map { [$0] } ?? [] }

    /// Built rather than decoded: an item read back from the record store is the same
    /// row as a live one, so it becomes one rather than growing a second set of rows.
    init(
        id: String,
        rev: Int,
        kind: Kind,
        text: String,
        at: TimeInterval? = nil,
        tool: Tool? = nil,
        plan: [PlanStep]? = nil,
        change: FileChange? = nil,
        question: AgentQuestion? = nil,
        questions: [AgentQuestion]? = nil,
        material: Material? = nil,
        receipt: ConchSentReceipt? = nil,
        peer: ConchPeerMessage? = nil
    ) {
        self.id = id
        self.rev = rev
        self.kind = kind
        self.text = text
        self.at = at
        self.tool = tool
        self.plan = plan
        self.change = change
        self.question = question
        self.questions = questions
        self.material = material
        self.receipt = receipt
        self.peer = peer
    }

    private enum CodingKeys: String, CodingKey {
        case id, rev, kind, text, at, tool, plan, change, question, questions, material, receipt, peer
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        rev = (try? c.decodeIfPresent(Int.self, forKey: .rev)) ?? 0
        kind = Kind.parse(try? c.decodeIfPresent(String.self, forKey: .kind))
        text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        at = try? c.decodeIfPresent(TimeInterval.self, forKey: .at)
        tool = try? c.decodeIfPresent(Tool.self, forKey: .tool)
        plan = try? c.decodeIfPresent([PlanStep].self, forKey: .plan)
        change = try? c.decodeIfPresent(FileChange.self, forKey: .change)
        question = try? c.decodeIfPresent(AgentQuestion.self, forKey: .question)
        questions = try? c.decodeIfPresent([AgentQuestion].self, forKey: .questions)
        material = try? c.decodeIfPresent(Material.self, forKey: .material)
        receipt = try? c.decodeIfPresent(ConchSentReceipt.self, forKey: .receipt)
        peer = try? c.decodeIfPresent(ConchPeerMessage.self, forKey: .peer)
    }
}

/// A session's conversation, windowed and capped by the daemon for the wire.
struct Conversation: Decodable, Equatable, Sendable {
    var sessionId = ""
    var items: [ConversationItem] = []
    /// Older messages exist above the window, so a viewer can say so.
    var truncated = false
    /// Two windows share this session and the daemon could not tell which
    /// branch is this one's, so this is both — said, rather than guessed (A8).
    var shared = false

    private enum CodingKeys: String, CodingKey { case sessionId, items, truncated, shared }

    /// A session's empty live window: what the stack draws the record's history above when the
    /// daemon published none for it (`ConversationSource.recorded`).
    init(sessionId: String) {
        self.sessionId = sessionId
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = (try? c.decodeIfPresent(String.self, forKey: .sessionId)) ?? ""
        items = (try? c.decodeIfPresent([ConversationItem].self, forKey: .items)) ?? []
        truncated = (try? c.decodeIfPresent(Bool.self, forKey: .truncated)) ?? false
        shared = (try? c.decodeIfPresent(Bool.self, forKey: .shared)) ?? false
    }
}

struct ConversationReply: Decodable, Equatable, Sendable {
    let sessionId: String
    let text: String
    let spokenChars: Int
    let markdown: String?

    private enum CodingKeys: String, CodingKey {
        case sessionId
        case text
        case spokenChars
        case markdown
    }

    /// Only whose reply it is, for what reads nothing else of it (`PublishedState.forSidebar`).
    init(sessionId: String, text: String = "", spokenChars: Int = 0, markdown: String? = nil) {
        self.sessionId = sessionId
        self.text = text
        self.spokenChars = spokenChars
        self.markdown = markdown
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = (try? container.decodeIfPresent(String.self, forKey: .sessionId)) ?? ""
        text = (try? container.decodeIfPresent(String.self, forKey: .text)) ?? ""
        spokenChars = ReadingProgress.decodeCharacterCount(
            from: container,
            forKey: .spokenChars
        )
        markdown = (try? container.decodeIfPresent(String.self, forKey: .markdown)) ?? nil
    }

    var displayText: String {
        guard let markdown, !markdown.isEmpty else { return text }
        return markdown
    }

    var spokenFraction: Double {
        guard !text.isEmpty else { return 0 }
        return min(1, max(0, Double(spokenChars) / Double(text.count)))
    }
}

enum RowStatus: Equatable, Sendable {
    case working
    case waiting
    case needs
    case review
    case unknown
}

extension RowStatus: Decodable {
    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let value = (try? container.decode(String.self))?.lowercased()

        switch value {
        case "working":
            self = .working
        case "waiting":
            self = .waiting
        case "needs":
            self = .needs
        case "review":
            self = .review
        default:
            self = .unknown
        }
    }
}

struct ReviewInfo: Decodable, Equatable, Sendable {
    let summary: String
    let link: String?
    /// Epoch milliseconds supplied by newer daemon snapshots.
    let at: Double?
    /// The identity the daemon minted when it filed this deliverable. Absent from an older
    /// daemon, which is why `ReviewIdentity` still knows how to compute the old key.
    let id: String?
    /// When this deliverable was looked at, on whichever device looked. Absent means nobody
    /// has — and absent from an older daemon too, which is what `features` disambiguates.
    let viewedAt: Double?
    /// When it was approved, which marks it done: out of Ready for you on every surface (2026-10-05, the user's
    /// decision). Absent means it wasn't, and from a daemon too old to approve (`PublishedState.seaGlass` is nil
    /// there).
    let approvedAt: Double?
    /// Its agent is waiting on your yes (`asksApproval`), and what a yes does in its words (`approvalLabel`, "Open the
    /// PR"). Only such a result offers ✓ Approve; approving it sends the agent `Approved: <label>.` once the 10 s undo
    /// window closes. 2026-10-05: the user, after using #502, suggested showing it only when the agent flags in the
    /// review that it is asking him to approve some work. False and nil from an older daemon, and on everything else.
    let asksApproval: Bool
    let approvalLabel: String?
    /// What a click on the Ready pill should bring forward (`scene.target.kind`) and the one thing to check there
    /// (`scene.inspect`). Absent from older daemons and from reviews that asked for nothing, which is `auto`.
    let sceneKind: String?
    let inspect: String?
    /// It carried a scene at all, even one with none of the parts above: the lagoon is sent `scene: {}` for it, as the
    /// brand repo's sanitize.mjs sends it (LagoonSource.swift, 2026-10-04).
    let hasScene: Bool
    /// What the agent drew over it, in order (`scene.marks`, `features.deliverables` 3). Empty from an
    /// older daemon and from a review with none.
    let marks: [AgentMark]
    /// Which artifact this filing is a version of, which version, and what kind of thing it is
    /// (`features.deliverables` 2). All absent from an older daemon; the link groups then.
    let artifact: String?
    let version: Int?
    let kind: String?
    /// A folder deliverable's paths to point at, relative to the folder (`focus`). Empty from an older daemon and for
    /// anything but a folder; one this build can't read is none, never a review that fails.
    let focus: [String]
    /// Which of `focus` were opened, by the path as it is there, epoch-ms (`seen`, src/panel.ts `SessionReview.seen`).
    /// Empty when none were, and from an older daemon.
    let seen: [String: Double]
    /// Why the link its agent gave was not published, when one was given and refused (`linkRefused`, one sentence
    /// naming the link and the reason). Nil when there was no link, and from an older daemon.
    let linkRefused: String?
    /// A live page's login-wall check (src/page-access.ts): whether conch's own look, with the review pane's sign-ins, and
    /// a look with none were shown the page or a sign-in page. Nil for anything but a live page, and from an older daemon.
    let access: PageAccess.Found?

    private enum CodingKeys: String, CodingKey {
        case summary
        case link
        case at
        case scene
        case id
        case viewedAt
        case approvedAt
        case asksApproval
        case approvalLabel
        case artifact
        case version
        case kind
        case focus
        case seen
        case linkRefused
        case access
    }

    private struct Scene: Decodable {
        struct Target: Decodable { let kind: String? }
        let target: Target?
        let inspect: String?
        let marks: AgentMark.List?
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        summary = (try? container.decodeIfPresent(String.self, forKey: .summary)) ?? ""
        link = try? container.decodeIfPresent(String.self, forKey: .link)
        at = Self.decodeTimestamp(from: container)
        id = try? container.decodeIfPresent(String.self, forKey: .id)
        viewedAt = try? container.decodeIfPresent(Double.self, forKey: .viewedAt)
        approvedAt = try? container.decodeIfPresent(Double.self, forKey: .approvedAt)
        asksApproval = (try? container.decodeIfPresent(Bool.self, forKey: .asksApproval)) == true
        approvalLabel = asksApproval ? (try? container.decodeIfPresent(String.self, forKey: .approvalLabel)) : nil
        // A scene this build can't read is no scene: the review itself still decodes.
        let scene = try? container.decodeIfPresent(Scene.self, forKey: .scene)
        sceneKind = scene?.target?.kind
        inspect = scene?.inspect
        hasScene = scene != nil
        marks = scene?.marks?.all ?? []
        artifact = try? container.decodeIfPresent(String.self, forKey: .artifact)
        version = try? container.decodeIfPresent(Int.self, forKey: .version)
        kind = try? container.decodeIfPresent(String.self, forKey: .kind)
        focus = (try? container.decodeIfPresent([String].self, forKey: .focus)) ?? []
        seen = ((try? container.decodeIfPresent([String: Double].self, forKey: .seen)) ?? [:]).filter { $0.value.isFinite }
        linkRefused = try? container.decodeIfPresent(String.self, forKey: .linkRefused)
        access = try? container.decodeIfPresent(PageAccess.Found.self, forKey: .access)
    }

    private static func decodeTimestamp(
        from container: KeyedDecodingContainer<CodingKeys>
    ) -> Double? {
        if let number = try? container.decodeIfPresent(Double.self, forKey: .at),
           number.isFinite {
            return number
        }
        if let text = try? container.decodeIfPresent(String.self, forKey: .at) {
            let number = Double(text)
            return number?.isFinite == true ? number : nil
        }
        return nil
    }
}

/// A mark an agent drew over what it published (`scene.marks`): agent ink. The daemon checked it
/// (`checkReviewScene`); this only reads it. `frame` is what it is drawn on, and so what its
/// numbers mean: on a canvas or an image they are 0-1 of it from the top left, and a selector or a
/// quote names something in the linked page, which the renderer finds and marks itself, with no
/// numbers at all. There is no colour: every mark is drawn in the agent's own.
struct AgentMark: Decodable, Equatable, Sendable {
    enum Kind: String, Decodable, Sendable {
        case arrow, box, ellipse, highlight, text, pin, stroke
    }

    enum Frame: Equatable, Sendable {
        case canvas(String)
        case image(String)
        case selector(String)
        case quote(String)
    }

    let id: String
    let kind: Kind
    let frame: Frame
    /// An arrow's tail, or where a pin or text sits.
    let at: CGPoint?
    /// An arrow's head.
    let to: CGPoint?
    /// A box, ellipse or highlight: x, y, width, height.
    let rect: CGRect?
    /// A stroke's points; empty for every other kind.
    let pts: [CGPoint]
    /// The note beside the mark; for `text`, the text.
    let label: String?

    private enum CodingKeys: String, CodingKey { case id, kind, frame, at, to, rect, pts, label }
    private enum FrameKeys: String, CodingKey { case canvas, image, selector, quote }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        // A kind or a frame this build has no drawing for throws here, and `List` skips the mark.
        kind = try container.decode(Kind.self, forKey: .kind)
        let frames = try container.nestedContainer(keyedBy: FrameKeys.self, forKey: .frame)
        if let canvas = try frames.decodeIfPresent(String.self, forKey: .canvas) {
            frame = .canvas(canvas)
        } else if let image = try frames.decodeIfPresent(String.self, forKey: .image) {
            frame = .image(image)
        } else if let selector = try frames.decodeIfPresent(String.self, forKey: .selector) {
            frame = .selector(selector)
        } else if let quote = try frames.decodeIfPresent(String.self, forKey: .quote) {
            frame = .quote(quote)
        } else {
            throw DecodingError.dataCorruptedError(forKey: .frame, in: container, debugDescription: "no frame this build can draw on")
        }
        at = try Self.point(container.decodeIfPresent([Double].self, forKey: .at))
        to = try Self.point(container.decodeIfPresent([Double].self, forKey: .to))
        rect = try container.decodeIfPresent([Double].self, forKey: .rect).map { xywh in
            guard xywh.count == 4 else { throw DecodingError.dataCorruptedError(forKey: .rect, in: container, debugDescription: "rect is [x, y, width, height]") }
            return CGRect(x: xywh[0], y: xywh[1], width: xywh[2], height: xywh[3])
        }
        pts = try (container.decodeIfPresent([[Double]].self, forKey: .pts) ?? []).compactMap(Self.point)
        label = try container.decodeIfPresent(String.self, forKey: .label)
    }

    private static func point(_ xy: [Double]?) throws -> CGPoint? {
        guard let xy else { return nil }
        guard xy.count == 2 else { throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "a point is [x, y]")) }
        return CGPoint(x: xy[0], y: xy[1])
    }

    /// Every mark this build can read, in order. One it can't, such as a kind from a newer daemon,
    /// is skipped: never the review, and never the marks beside it.
    struct List: Decodable, Equatable, Sendable {
        let all: [AgentMark]

        init(from decoder: Decoder) throws {
            all = ((try? [Lossy](from: decoder)) ?? []).compactMap(\.mark)
        }
    }

    private struct Lossy: Decodable {
        let mark: AgentMark?

        init(from decoder: Decoder) throws {
            mark = try? AgentMark(from: decoder)
        }
    }
}

struct SessionRow: Decodable, Equatable, Identifiable, Sendable {
    let accountLabel: String?
    let claudeAccountId: String?
    let codexAccountId: String?
    let execution: SessionExecution?
    let id: String
    let label: String
    /// This is presentation metadata, not an implementation choice: it answers
    /// which agent the person is about to address.
    let backend: String?
    let context: SessionContext?
    let usageLimit: String?
    /// The model and effort it runs, from its own record, and a change conch is driving (src/session-settings.ts).
    /// Absent from an older daemon, and when nothing is known: the header then says "default".
    let settings: SessionSettingsState?
    let status: RowStatus?
    /// Epoch milliseconds for the status currently visible on this row.
    let at: Double?
    let needsResponse: Bool
    let detail: String?
    /// A var so the Ready queue can stage an older held deliverable through `ConchStatusItem.stage`, which brings
    /// forward a row's `review` (`SessionRow.holding`).
    var review: ReviewInfo?
    /// Every deliverable the session still holds, oldest first; `review` is the last of them.
    /// Empty from a daemon older than many-per-session, where `review` alone is the truth.
    let reviews: [ReviewInfo]?
    let paused: Bool
    /// Exempted from a GLOBAL pause by a scoped resume — this session is auto
    /// even while `DashboardMode.paused` is true. Never true alongside
    /// `paused`; the daemon clears one when it sets the other. Older daemons
    /// never send it, which decodes to false exactly like `paused` does.
    let pauseExempt: Bool
    let live: String?
    let active: Bool
    let snippet: String?
    let transcriptPath: String?
    let voice: String?
    let prioritized: Bool
    let navSelected: Bool
    /// The daemon knows this session's process, so a click on its title can
    /// try to raise its terminal. False for a session conch only observes.
    let revealable: Bool
    /// Why this row has no terminal to type into, raise or close: a closed
    /// Codex thread, or one an app-server hosts. Older daemons never send it.
    let noTerminal: String?
    let messageRoute: String?
    var messageUnavailableReason: String? { messageRoute == "codex-app" ? nil : noTerminal }
    var location: SessionLocation? {
        SessionLocation.resolve(backend: backend, messageRoute: messageRoute, revealable: revealable,
                                noTerminal: noTerminal, parentSessionId: parentSessionId)
    }
    /// A Claude Code background job no window is attached to: "Open in
    /// Terminal" can attach one. Older daemons never send it.
    let attachable: Bool
    /// A background agent Claude Code stopped when it asked you something (src/parked-jobs.ts): `detail` is the
    /// question, a send brings it back first, and it says "Parked" before its question. Older daemons never send it.
    let parked: Bool
    /// Working only because agents it started are still running; its own turn is over, so
    /// it can be talked to. Older daemons never send it.
    let waitingOnAgents: Bool
    /// The permission prompt a row that needs you is showing. Older daemons never send it.
    let approval: PendingApproval?
    /// Present on a subagent row (C4): the session it runs inside. Such a row
    /// is indented under that session, has no composer, and is never the one
    /// conch is speaking for. Older daemons never send it.
    let parentSessionId: String?

    /// conch can fork it (daemon `forkLiveSession`, session-fork.ts): a top-level session running in a terminal or conch's
    /// own background host, Claude Code's or Codex's, or a Claude background job (from its conversation).
    var canFork: Bool {
        parentSessionId == nil && (noTerminal == nil || attachable)
    }
    /// Present when another listed session's process started this one (C15):
    /// a `codex` run from Claude's Bash tool, or a `claude` run from Codex's
    /// shell. Indented under its starter with a "started by" line; otherwise
    /// an ordinary session. Older daemons never send it.
    let startedBySessionId: String?
    /// The folder the session runs in: what a relative link in the agent's
    /// prose is relative to (A13). Older daemons never send it.
    let cwd: String?
    /// The folder(s) its agent said it actually works in (`conch_working_folders`), when not `cwd`.
    let workDirs: [String]?
    /// What its agent is doing right now, while it works on its own turn: the sidebar's second line
    /// (src/live-activity.ts; `SidebarActivity`). Older daemons never send it.
    let activity: Activity?
    /// Its conch MCP server can't get conch's current tools, and which it lacks (src/mcp-servers.ts): the line under its
    /// header with Restart (`SessionToolsNotice`). Only the sessions file carries it; older daemons never send it.
    let toolsStale: ToolsStale?
    /// How many things this session started are still running (src/resource-ledger.ts): its second line's "3 still
    /// running" (`SidebarRowText.secondLine`). Older daemons never send it.
    let stillRunning: Int?
    /// What it uses all told, its own processes and its leftovers, when yellow or red (src/resource-load.ts): the dot
    /// before its "3 still running". Older daemons never send it.
    let resourceLevel: String?
    /// The ids of open items routed here, as published by the daemon. Older daemons send none.
    let inboxItems: [String]

    /// Its turn is over and nothing of it is still running or waiting on an answer, so a restart loses nothing
    /// (`ToolsStaleRestart.isIdle`): the tools line's Restart restarts it at once, and Settings' "Restart idle sessions"
    /// takes it. Anything else gets the session menu's confirmation first.
    var isIdleForRestart: Bool {
        let name: String? = switch status {
        case .working: "working"
        case .waiting: "waiting"
        case .needs: "needs"
        case .review: "review"
        case .unknown, nil: nil
        }
        return ToolsStaleRestart.isIdle(status: name, waitingOnAgents: waitingOnAgents, approvalPending: approval != nil)
    }

    /// conch can restart it, keeping its conversation: a top-level session with a terminal to type into (the session
    /// menu's Restart session… has the same rule).
    var canRestart: Bool { parentSessionId == nil && noTerminal == nil }

    /// Where the session's work is: the first folder its agent declared, else where it started.
    /// `cwd` stays what a relative link is relative to.
    // ponytail: one root; a tree per declared folder if a session ever names two.
    var workFolder: String? { SessionGrouping.workFolder(cwd: cwd, workDirs: workDirs) }
    /// What the sidebar groups it by (`SessionGrouping.sidebar`), and the lagoon with it.
    var groupedAs: SessionGrouping.Session {
        SessionGrouping.Session(id: id, cwd: cwd, workDirs: workDirs, parentSessionId: parentSessionId, startedBySessionId: startedBySessionId)
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case label
        case accountLabel
        case claudeAccountId
        case codexAccountId
        case execution
        case backend
        case context
        case usageLimit
        case settings
        case status
        case at
        case needsResponse
        case detail
        case review
        case reviews
        case paused
        case pauseExempt
        case live
        case active
        case snippet
        case transcriptPath
        case voice
        case prioritized
        case navSelected
        case revealable
        case noTerminal, messageRoute
        case attachable
        case parked
        case waitingOnAgents
        case approval
        case parentSessionId
        case startedBySessionId
        case cwd
        case workDirs
        case activity
        case toolsStale
        case stillRunning
        case resourceLevel
        case inboxItems
    }

    init(
        id: String,
        label: String,
        backend: String? = nil,
        accountLabel: String? = nil,
        claudeAccountId: String? = nil,
        codexAccountId: String? = nil,
        execution: SessionExecution? = nil,
        context: SessionContext? = nil,
        usageLimit: String? = nil,
        settings: SessionSettingsState? = nil,
        status: RowStatus?,
        at: Double?,
        needsResponse: Bool,
        detail: String?,
        review: ReviewInfo?,
        reviews: [ReviewInfo]? = nil,
        paused: Bool,
        pauseExempt: Bool = false,
        live: String?,
        active: Bool,
        snippet: String?,
        transcriptPath: String?,
        voice: String?,
        prioritized: Bool,
        navSelected: Bool,
        revealable: Bool = false,
        noTerminal: String? = nil,
        messageRoute: String? = nil,
        attachable: Bool = false,
        parked: Bool = false,
        waitingOnAgents: Bool = false,
        approval: PendingApproval? = nil,
        parentSessionId: String? = nil,
        startedBySessionId: String? = nil,
        cwd: String? = nil,
        workDirs: [String]? = nil,
        activity: Activity? = nil,
        toolsStale: ToolsStale? = nil,
        stillRunning: Int? = nil,
        resourceLevel: String? = nil,
        inboxItems: [String] = []
    ) {
        self.id = id
        self.label = label
        self.backend = backend
        self.accountLabel = accountLabel
        self.claudeAccountId = claudeAccountId
        self.codexAccountId = codexAccountId
        self.execution = execution
        self.context = context
        self.usageLimit = usageLimit
        self.settings = settings
        self.status = status
        self.at = at
        self.needsResponse = needsResponse
        self.detail = detail
        self.review = review
        self.reviews = reviews
        self.paused = paused
        self.pauseExempt = pauseExempt
        self.live = live
        self.active = active
        self.snippet = snippet
        self.transcriptPath = transcriptPath
        self.voice = voice
        self.prioritized = prioritized
        self.navSelected = navSelected
        self.revealable = revealable
        self.noTerminal = noTerminal
        self.messageRoute = messageRoute
        self.attachable = attachable
        self.parked = parked
        self.waitingOnAgents = waitingOnAgents
        self.approval = approval
        self.parentSessionId = parentSessionId
        self.startedBySessionId = startedBySessionId
        self.cwd = cwd
        self.workDirs = workDirs
        self.activity = activity
        self.toolsStale = toolsStale
        self.stillRunning = stillRunning
        self.resourceLevel = resourceLevel
        self.inboxItems = inboxItems
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)

        id = try container.decode(String.self, forKey: .id)
        label = (try? container.decodeIfPresent(String.self, forKey: .label)) ?? id
        backend = try? container.decodeIfPresent(String.self, forKey: .backend)
        accountLabel = try? container.decodeIfPresent(String.self, forKey: .accountLabel)
        codexAccountId = try? container.decodeIfPresent(String.self, forKey: .codexAccountId)
        claudeAccountId = try? container.decodeIfPresent(String.self, forKey: .claudeAccountId)
        execution = try? container.decodeIfPresent(SessionExecution.self, forKey: .execution)
        context = try? container.decodeIfPresent(SessionContext.self, forKey: .context)
        usageLimit = try? container.decodeIfPresent(String.self, forKey: .usageLimit)
        settings = try? container.decodeIfPresent(SessionSettingsState.self, forKey: .settings)
        status = try? container.decodeIfPresent(RowStatus.self, forKey: .status)
        at = Timestamp.decode(from: container, forKey: .at)
        needsResponse =
            (try? container.decodeIfPresent(Bool.self, forKey: .needsResponse)) ?? false
        detail = try? container.decodeIfPresent(String.self, forKey: .detail)
        review = try? container.decodeIfPresent(ReviewInfo.self, forKey: .review)
        reviews = try? container.decodeIfPresent([ReviewInfo].self, forKey: .reviews)
        paused = (try? container.decodeIfPresent(Bool.self, forKey: .paused)) ?? false
        pauseExempt = (try? container.decodeIfPresent(Bool.self, forKey: .pauseExempt)) ?? false
        live = try? container.decodeIfPresent(String.self, forKey: .live)
        active = (try? container.decodeIfPresent(Bool.self, forKey: .active)) ?? false
        snippet = try? container.decodeIfPresent(String.self, forKey: .snippet)
        transcriptPath = try? container.decodeIfPresent(String.self, forKey: .transcriptPath)
        voice = try? container.decodeIfPresent(String.self, forKey: .voice)
        prioritized =
            (try? container.decodeIfPresent(Bool.self, forKey: .prioritized)) ?? false
        navSelected =
            (try? container.decodeIfPresent(Bool.self, forKey: .navSelected)) ?? false
        revealable =
            (try? container.decodeIfPresent(Bool.self, forKey: .revealable)) ?? false
        noTerminal = try? container.decodeIfPresent(String.self, forKey: .noTerminal)
        messageRoute = try? container.decodeIfPresent(String.self, forKey: .messageRoute)
        attachable =
            (try? container.decodeIfPresent(Bool.self, forKey: .attachable)) ?? false
        parked = (try? container.decodeIfPresent(Bool.self, forKey: .parked)) ?? false
        waitingOnAgents =
            (try? container.decodeIfPresent(Bool.self, forKey: .waitingOnAgents)) ?? false
        approval = try? container.decodeIfPresent(PendingApproval.self, forKey: .approval)
        parentSessionId =
            try? container.decodeIfPresent(String.self, forKey: .parentSessionId)
        startedBySessionId =
            try? container.decodeIfPresent(String.self, forKey: .startedBySessionId)
        cwd = try? container.decodeIfPresent(String.self, forKey: .cwd)
        workDirs = try? container.decodeIfPresent([String].self, forKey: .workDirs)
        // A line this build can't read is no line, never a row that fails.
        activity = try? container.decodeIfPresent(Activity.self, forKey: .activity)
        // The same: a verdict this build can't read, or one naming nothing, is no line.
        toolsStale = try? container.decodeIfPresent(ToolsStale.self, forKey: .toolsStale)
        stillRunning = try? container.decodeIfPresent(Int.self, forKey: .stillRunning)
        resourceLevel = try? container.decodeIfPresent(String.self, forKey: .resourceLevel)
        inboxItems = (try? ChiefSidebarRow(from: decoder).inboxItems) ?? []
    }

    func replacingLabel(with label: String) -> SessionRow {
        SessionRow(
            id: id,
            label: label,
            backend: backend,
            accountLabel: accountLabel,
            claudeAccountId: claudeAccountId,
            codexAccountId: codexAccountId,
            execution: execution,
            context: context,
            usageLimit: usageLimit,
            settings: settings,
            status: status,
            at: at,
            needsResponse: needsResponse,
            detail: detail,
            review: review,
            reviews: reviews,
            paused: paused,
            pauseExempt: pauseExempt,
            live: live,
            active: active,
            snippet: snippet,
            transcriptPath: transcriptPath,
            voice: voice,
            prioritized: prioritized,
            navSelected: navSelected,
            revealable: revealable,
            noTerminal: noTerminal,
            messageRoute: messageRoute,
            attachable: attachable,
            parked: parked,
            waitingOnAgents: waitingOnAgents,
            approval: approval,
            parentSessionId: parentSessionId,
            startedBySessionId: startedBySessionId,
            cwd: cwd,
            workDirs: workDirs,
            activity: activity,
            toolsStale: toolsStale,
            stillRunning: stillRunning,
            resourceLevel: resourceLevel,
            inboxItems: inboxItems
        )
    }
}

extension SessionRow {
    /// This row as one that needs the user while its agent's ask waits in one of its browser tabs (`browser_ask`,
    /// `reason`): the needs status every row that asks something of him has, so the sidebar draws it as it draws a
    /// question the session is blocked on (the mark, the bold name, the second line), with the ask as what it is
    /// blocked on. A question of its own keeps its words. Itself when nothing is asked.
    func needingYou(in reason: String?) -> SessionRow {
        guard let reason else { return self }
        return SessionRow(
            id: id, label: label, backend: backend, accountLabel: accountLabel, claudeAccountId: claudeAccountId,
            codexAccountId: codexAccountId, execution: execution, context: context, usageLimit: usageLimit, settings: settings,
            status: .needs, at: at, needsResponse: true,
            detail: (status == .needs ? detail : nil) ?? Workbench.rowAskLine(reason: reason),
            review: review, reviews: reviews, paused: paused, pauseExempt: pauseExempt, live: live, active: active,
            snippet: snippet, transcriptPath: transcriptPath, voice: voice, prioritized: prioritized, navSelected: navSelected,
            revealable: revealable, noTerminal: noTerminal, messageRoute: messageRoute, attachable: attachable, parked: parked,
            waitingOnAgents: waitingOnAgents, approval: approval, parentSessionId: parentSessionId,
            startedBySessionId: startedBySessionId, cwd: cwd, workDirs: workDirs, activity: activity, toolsStale: toolsStale,
            stillRunning: stillRunning,
            resourceLevel: resourceLevel, inboxItems: inboxItems
        )
    }

    /// The row with no activity line: how the conversation pane is handed a session it isn't showing, whose line moves
    /// on every second or so while it works and is drawn only in the sidebar (`PublishedState.forPane`).
    func withoutActivity() -> SessionRow {
        guard activity != nil else { return self }
        return SessionRow(
            id: id, label: label, backend: backend, accountLabel: accountLabel, claudeAccountId: claudeAccountId,
            codexAccountId: codexAccountId, execution: execution, context: context, usageLimit: usageLimit, settings: settings,
            status: status, at: at, needsResponse: needsResponse, detail: detail,
            review: review, reviews: reviews, paused: paused, pauseExempt: pauseExempt, live: live, active: active,
            snippet: snippet, transcriptPath: transcriptPath, voice: voice, prioritized: prioritized, navSelected: navSelected,
            revealable: revealable, noTerminal: noTerminal, messageRoute: messageRoute, attachable: attachable, parked: parked,
            waitingOnAgents: waitingOnAgents, approval: approval, parentSessionId: parentSessionId,
            startedBySessionId: startedBySessionId, cwd: cwd, workDirs: workDirs, activity: nil, toolsStale: toolsStale,
            stillRunning: stillRunning,
            resourceLevel: resourceLevel, inboxItems: inboxItems
        )
    }

    /// What a working agent is doing right now (`rows[].activity`): its running step, or its words from the last minute.
    struct Activity: Decodable, Equatable, Sendable {
        let text: String
        /// "step" or "commentary"; a kind a newer daemon adds is still a line.
        let kind: String?
        /// Epoch milliseconds the step started or the words were written.
        let at: Double?
    }

    /// A permission prompt: which tool, and the one line that names what it wants to do.
    struct PendingApproval: Decodable, Equatable, Sendable {
        let id: String
        let name: String
        let summary: String
        /// False where conch can't press keys at the agent's dialog (Codex's).
        let answerable: Bool?
    }

    /// Whether conch reads this session aloud, from its own two flags and the global mode: the
    /// one rule the Manual/Auto button, P, the row's quiet mark and the palette all read.
    func voice(everythingQuiet: Bool) -> SessionVoice {
        SessionVoice(sessionQuiet: paused, exempt: pauseExempt, everythingQuiet: everythingQuiet)
    }
}

struct SessionContext: Decodable, Equatable, Sendable {
    let usedTokens: Int
    let limitTokens: Int

    var fraction: Double {
        guard limitTokens > 0 else { return 0 }
        return min(1, max(0, Double(usedTokens) / Double(limitTokens)))
    }

    private enum CodingKeys: String, CodingKey { case usedTokens, limitTokens }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        usedTokens = max(0, (try? container.decodeIfPresent(Int.self, forKey: .usedTokens)) ?? 0)
        limitTokens = max(0, (try? container.decodeIfPresent(Int.self, forKey: .limitTokens)) ?? 0)
    }
}

private struct LossyDecodable<Value: Decodable>: Decodable {
    let value: Value?

    init(from decoder: Decoder) throws {
        value = try? Value(from: decoder)
    }
}

private enum Timestamp {
    static func decode<Key: CodingKey>(
        from container: KeyedDecodingContainer<Key>,
        forKey key: Key
    ) -> Double? {
        if let number = try? container.decodeIfPresent(Double.self, forKey: key),
           number.isFinite {
            return number
        }
        if let text = try? container.decodeIfPresent(String.self, forKey: key),
           let number = Double(text),
           number.isFinite {
            return number
        }
        return nil
    }
}
