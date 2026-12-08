import ConchDesign
import Darwin
import Dispatch
import Foundation

/// One answer per question: the options picked (indexes into its options), or words of your own.
struct ConchQuestionAnswer: Encodable, Equatable, Sendable {
    var choices: [Int]? = nil
    var text: String? = nil
}

/// Allow ("once"), Always allow ("always") or Deny ("deny") the permission prompt `id`.
struct ConchApproval: Encodable, Equatable, Sendable {
    let kind: String
    let id: String
}

struct ConchDaemonEvent: Encodable, Sendable {
    enum Kind: String, Encodable, Sendable {
        case wake
        case recite
        case spacebar
        case pause
        case resume
        case inject
        case interrupt
    }

    let type: Kind
    let sessionId: String?
    let label: String?
    let announce: String?
    /// Who asked. Everything this app sends is a button someone pressed, so the
    /// daemon may act on it even in manual mode — where a wake it cannot
    /// attribute to a person is held rather than opening the mic.
    let origin: String?
    /// Ask for the transcript BACK, into the composer, rather than delivered
    /// into the session. Absent means the voice loop's own behaviour.
    let compose: Bool?
    /// Answer only once the keystrokes are done (`inject-done`), so the app
    /// can take the front back from the Terminal window conch raised to type.
    let awaitDelivery: Bool?
    /// This send's own id, echoed back with whatever it finally becomes.
    ///
    /// The answer on the socket can be `inject-accepted` — taken, still delivering — and the
    /// request then closes. Whatever it settles as is published against this id instead, which
    /// is the only way a failure arriving after that close can still reach the row that sent it.
    let opId: String?
    let answers: [ConchQuestionAnswer]?
    /// The question row `answers` were chosen for; the daemon refuses them if another is up.
    let questionId: String?
    let approve: ConchApproval?
    /// These are words the person typed or dictated in a session's composer, and nothing else. The daemon files what
    /// is said to the chief of staff as the user's own only from a send that says so (chief-inbox.ts): a prompt the app
    /// words itself (a deliverable's "start the server", an annotation, a skill's Try) never does.
    let composer: Bool?

    init(
        type: Kind,
        sessionId: String? = nil,
        label: String? = nil,
        announce: String? = nil,
        origin: String? = nil,
        compose: Bool? = nil,
        awaitDelivery: Bool? = nil,
        opId: String? = nil,
        answers: [ConchQuestionAnswer]? = nil,
        questionId: String? = nil,
        approve: ConchApproval? = nil,
        composer: Bool? = nil
    ) {
        self.type = type
        self.sessionId = sessionId
        self.label = label
        self.announce = announce
        self.origin = origin
        self.compose = compose
        self.awaitDelivery = awaitDelivery
        // Named here rather than at every call site, so no send can be built without one.
        self.opId = opId ?? (type == .inject ? UUID().uuidString : nil)
        self.answers = answers
        self.questionId = questionId
        self.approve = approve
        self.composer = composer
    }

    /// Type into a session. The daemon puts `announce` into the session's
    /// input, so this is the same path the phone and the voice loop use — one
    /// delivery route with one set of failure modes, not a third.
    /// `answers`: this send answers the question the session is waiting on, typed as its
    /// picker's own keys; `approve`: it answers the permission prompt. `text` is then only
    /// the readable summary.
    static func inject(
        sessionId: String,
        label: String,
        text: String,
        answers: [ConchQuestionAnswer]? = nil,
        questionId: String? = nil,
        approve: ConchApproval? = nil,
        composer: Bool = false
    ) -> Self {
        Self(type: .inject, sessionId: sessionId, label: label, announce: text, awaitDelivery: true, answers: answers, questionId: questionId, approve: approve, composer: composer ? true : nil)
    }

    /// Stop a session mid-turn. The daemon presses Escape in its pane, which
    /// is what a person would do — neither agent exposes a cancel an outside
    /// process could call.
    static func interrupt(sessionId: String, label: String) -> Self {
        Self(type: .interrupt, sessionId: sessionId, label: label)
    }

    /// Open the mic to REPLY to a session — the voice loop's own wake.
    static func wake(sessionId: String, label: String) -> Self {
        Self(
            type: .wake,
            sessionId: sessionId,
            label: label,
            announce: "",
            origin: "user"
        )
    }

    /// Open the mic to fill the COMPOSER. Same capture, different destination:
    /// what you say comes back as text you can edit and combine with what you
    /// had already typed, instead of going straight to the agent.
    static func dictate(sessionId: String, label: String) -> Self {
        Self(
            type: .wake,
            sessionId: sessionId,
            label: label,
            announce: "",
            origin: "user",
            compose: true
        )
    }

    static func recite(sessionId: String, label: String) -> Self {
        Self(type: .recite, sessionId: sessionId, label: label)
    }

    static func stop() -> Self {
        Self(type: .spacebar)
    }

    static func global(_ type: Kind) -> Self {
        Self(type: type)
    }

    static func scoped(_ type: Kind, sessionId: String, label: String) -> Self {
        Self(type: type, sessionId: sessionId, label: label)
    }
}

enum ConchSocketRequestOutcome: Equatable, Sendable {
    case reply(Data)
    case connectFailed
    case timeout
}

/// A streamed request's end (`ConchSocketClient.stream`).
enum ConchSocketStreamOutcome: Equatable, Sendable {
    /// The line `isReply` took for the answer.
    case reply(Data)
    /// The connection ended before any reply: the daemon went away part way (it restarted, or quit).
    case dropped
    case connectFailed
    case timeout
}

/// A streamed request's socket, shut from another thread when its task is cancelled: the blocking read then ends.
final class StreamConnection: @unchecked Sendable {
    private let lock = NSLock()
    private var descriptor: Int32 = -1
    private var cancelled = false

    /// False when it was cancelled before it connected.
    func adopt(_ descriptor: Int32) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !cancelled else { return false }
        self.descriptor = descriptor
        return true
    }

    func shutdown() {
        lock.lock()
        defer { lock.unlock() }
        cancelled = true
        if descriptor >= 0 { Darwin.shutdown(descriptor, SHUT_RDWR) }
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        if descriptor >= 0 { Darwin.close(descriptor) }
        descriptor = -1
    }
}

struct ConchGetConfigRequest: Encodable, Sendable {
    let kind = "get-config"
}

enum ConchAgentBackend: String, CaseIterable, Identifiable, Encodable, Sendable {
    case claude
    case codex

    var id: String { rawValue }
    var label: String { rawValue.capitalized }
}

/// A start option's value on the wire: the daemon's `string | boolean`.
enum ConchStartOptionValue: Encodable, Sendable, Equatable {
    case string(String)
    case bool(Bool)

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(value): try container.encode(value)
        case let .bool(value): try container.encode(value)
        }
    }
}

struct ConchSessionStartRequest: Encodable, Sendable {
    let kind = "session-start"
    /// The same request `conch chief` sends, and never the phone's: the daemon chooses the chief's folder, model and permissions.
    let chief: Bool?
    let claudeAccountId: String?
    /// Which Claude subscription this one session signs in as, in Default (daemon claude-session-sign-ins.ts): an id.
    let claudeSignInId: String?
    let claudeSourceAccountId: String?
    let codexAccountId: String?
    let host: String?
    let backend: ConchAgentBackend
    let resumeSessionId: String?
    let teleportSessionId: String?
    let cwd: String?
    /// Answering Codex's trust question in advance, for this launch only. Only
    /// ever set because a person said yes in conch.
    let trustFolder: Bool?
    /// Per-session choices from the agent's own `--help`, keyed by the
    /// daemon's option names (`agent-adapter.ts`). The daemon validates.
    let options: [String: ConchStartOptionValue]?
    /// The new conversation's first message: Settings › Skills' Try (`startPromptError`, session-lifecycle.ts).
    let prompt: String?

    init(
        backend: ConchAgentBackend,
        host: String? = nil,
        resumeSessionId: String?,
        teleportSessionId: String? = nil,
        claudeAccountId: String? = nil,
        claudeSignInId: String? = nil,
        claudeSourceAccountId: String? = nil,
        codexAccountId: String? = nil,
        cwd: String?,
        trustFolder: Bool? = nil,
        options: [String: ConchStartOptionValue]? = nil,
        prompt: String? = nil,
        chief: Bool? = nil
    ) {
        self.chief = chief
        self.prompt = prompt
        self.backend = backend
        self.host = host
        self.resumeSessionId = resumeSessionId
        self.teleportSessionId = teleportSessionId
        self.claudeAccountId = claudeAccountId
        self.claudeSignInId = claudeSignInId
        self.claudeSourceAccountId = claudeSourceAccountId
        self.codexAccountId = codexAccountId
        self.cwd = cwd
        self.trustFolder = trustFolder
        self.options = options
    }
}

struct ConchSessionNeedsTrustReply: Decodable, Equatable, Sendable {
    let cwd: String
}

/// Ask the daemon what past sessions could be restarted.
///
/// `query` is matched by the daemon rather than here: the history is over a
/// thousand files, so filtering belongs next to the reader, not after a full
/// list has crossed the socket.
struct ConchResumableRequest: Encodable, Sendable {
    let kind = "resumable"
    let query: String?
}

struct ConchResumableReply: Decodable, Sendable {
    let sessions: [ResumableSession]
    /// False when the reader stopped early — the list is a page, not the truth.
    let complete: Bool?
}

/// Ask what a session is carrying. Per-session, because the answer depends on
/// the agent AND the working directory — a plugin enabled in one project is
/// not enabled everywhere.
struct ConchCapabilitiesRequest: Encodable, Sendable {
    let kind = "agent-capabilities"
    let backend: String
    let cwd: String
    let sessionId: String?
}

struct ConchCapabilitiesReply: Decodable, Sendable {
    let inventory: AgentCapabilities?
    /// This session's own binary and whether a newer copy of the same agent
    /// is running elsewhere on this Mac; absent when the process identity was
    /// never captured for it.
    let install: AgentInstall?
}

/// Flip a plugin or MCP server for the NEXT session, in the agent's own
/// file (B3). `preview` answers with the diff and writes nothing; an apply
/// carries the preview's hash so the daemon refuses if the file moved since.
struct ConchConfigToggleRequest: Encodable, Sendable {
    let kind = "config-toggle"
    let agent: String
    let scope: String
    let projectDir: String?
    let capability: String
    let id: String
    let enabled: Bool
    let preview: Bool
    let expectBeforeHash: String?
}

/// Put back the newest backup of a file a switch wrote (`config-rollback`): the Mac app's alone (src/settings.ts
/// `MAC_ONLY_REQUESTS`), offered where the inspector shows the switch it just wrote.
struct ConchConfigRollbackRequest: Encodable, Sendable {
    let kind = "config-rollback"
    let file: String
}

struct ConchConfigToggleReply: Decodable, Equatable, Sendable {
    let file: String
    /// Unified diff; empty when the file already says so.
    let diff: String
    let beforeHash: String
    let applied: Bool
    let backup: String?
}

struct ConchSessionCloseRequest: Encodable, Sendable {
    let kind = "session-close"
    let sessionId: String
    /// Close it, then resume the same conversation with the same start flags. Omitted when nil.
    var restart: Bool? = nil
}

/// Not in conch's Resume and Add (src/elsewhere.ts): an agent by the id the daemon published, never a folder.
struct ConchElsewhereRequest: Encodable, Sendable {
    let kind = "elsewhere"
    /// resume or add-account.
    let action: String
    let id: String
    /// Where a resume opens: terminal or background. Omitted when nil.
    var host: String? = nil
}


struct ConchTeamPauseRequest: Encodable, Sendable {
    let kind = "focus-groups"
    let action: String
    let group: String
    var whenIdle: Bool? = nil
    var name: String? = nil
    var newWorktrees: Bool? = nil
    var host: String? = nil
    /// A pause's preview: what it would close and leave open now, changing nothing.
    var preview: Bool? = nil
}

struct ConchTeamPauseReply: Decodable, Sendable {
    struct Waiting: Decodable, Sendable { let id: String; let label: String; let why: String }
    struct Reported: Decodable, Sendable { let id: String; let label: String; let error: String }
    struct Planned: Decodable, Sendable { let id: String; let label: String }
    let kind: String
    let done: String?
    let error: String?
    let waiting: [Waiting]?
    let reported: [Reported]?
    let invalidMembers: Int?
    /// A pause preview's members it would close, and those it would leave open with why.
    let close: [Planned]?
    let leave: [Waiting]?
    /// A resume or fork preview's count of the sessions it would start.
    let planned: Int?
}

/// The daemon's answer to either: `elsewhere-done` / `sidebar-groups`, or an error naming what was wrong.
struct ConchSidebarReply: Decodable, Sendable {
    let kind: String
    let error: String?
}

/// The daemon's answer to a layout save (src/sidebar-groups.ts `appLayoutSave`): the layout as it merged and saved it,
/// at its new revision, or why not. A layout this build can't read is none: the published one follows anyway.
struct ConchSidebarSaveReply: Decodable, Sendable {
    let kind: String
    let error: String?
    let layout: SidebarLayout?

    private enum CodingKeys: String, CodingKey { case kind, error, layout }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decode(String.self, forKey: .kind)
        error = try? container.decodeIfPresent(String.self, forKey: .error)
        layout = try? container.decodeIfPresent(SidebarLayout.self, forKey: .layout)
    }
}

/// The same conversation again as a new session beside this one, holding its deliverables (daemon `forkLiveSession`).
struct ConchSessionForkRequest: Encodable, Sendable {
    let kind = "session-fork"
    let sessionId: String
}

struct ConchSessionForkedReply: Decodable, Equatable, Sendable {
    let sessionId: String
    /// Flags on the original's command line the fork could not validate, so did not carry over.
    let notCarriedOver: [String]?
}

struct ConchSessionStartedReply: Decodable, Equatable, Sendable {
    var backgroundId: String? = nil
    var sessionId: String? = nil
    let backend: String
    let resumed: Bool
    /// Terminal opened; Claude's cloud operation may still be pending.
    let teleported: Bool?
    /// Claude Code will ask you to trust this folder before it starts, and
    /// writes no registry file until you answer — so conch cannot see the
    /// session and the app looks broken.
    let awaitingTrust: Bool?
}

struct ConchSessionClosedReply: Decodable, Equatable, Sendable {
    let sessionId: String
    let restarted: Bool?
    /// Flags on the old command line a restart could not validate, so did not replay.
    let notCarriedOver: [String]?
}

enum ConchSessionLifecycleReply: Decodable, Equatable, Sendable {
    case needsTrust(ConchSessionNeedsTrustReply)
    case started(ConchSessionStartedReply)
    case closed(ConchSessionClosedReply)
    case forked(ConchSessionForkedReply)
    case error(ConchSessionErrorReply)
    case unknown(kind: String?)

    private enum CodingKeys: String, CodingKey { case kind }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try? container.decodeIfPresent(String.self, forKey: .kind)
        switch kind {
        case "session-needs-trust":
            self = .needsTrust(try ConchSessionNeedsTrustReply(from: decoder))
        case "session-started":
            self = .started(try ConchSessionStartedReply(from: decoder))
        case "session-closed":
            self = .closed(try ConchSessionClosedReply(from: decoder))
        case "session-forked":
            self = .forked(try ConchSessionForkedReply(from: decoder))
        case "session-error":
            self = .error(try ConchSessionErrorReply(from: decoder))
        default:
            self = .unknown(kind: kind)
        }
    }
}

/// Failures belong beside the daemon state that made them possible, not in a
/// transient Console line. The daemon owns the durable JSONL record; the app
/// supplies the UI state only it can see at the moment of failure.
struct ConchAppErrorReport: Encodable, Sendable {
    let kind = "app-error"
    let source = "mac"
    let operation: String
    let message: String
    let sessionId: String?
    let state: [String: String]
}

/// The app showing it: the one that took something conch opened, as `NSWorkspace.open`'s
/// completion names it, or the one in front.
struct ConchScreenApp: Encodable, Equatable, Sendable {
    let bundleId: String
    var pid: Int32? = nil
    var name: String? = nil
}

/// What is on screen: the kinds this app can report. The daemon's union (`screen-context.ts`)
/// is the contract.
enum ConchScreenSurface: Encodable, Equatable, Sendable {
    case file(path: String)
    case url(String)
    case terminal
    case simulator
    case design
    /// An app, when nothing more about what it shows can be read.
    case app(bundleId: String)
    case conch(sessionId: String, view: String)

    /// A link the pill opened: a file by its path, anything else by its address.
    init(opened url: URL) {
        self = url.isFileURL ? .file(path: url.path) : .url(url.absoluteString)
    }

    private enum Key: String, CodingKey { case kind, path, url, bundleId, sessionId, view }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Key.self)
        switch self {
        case let .file(path):
            try container.encode("file", forKey: .kind)
            try container.encode(path, forKey: .path)
        case let .url(url):
            try container.encode("url", forKey: .kind)
            try container.encode(url, forKey: .url)
        case .terminal:
            try container.encode("terminal", forKey: .kind)
        case .simulator:
            try container.encode("simulator", forKey: .kind)
        case .design:
            try container.encode("design", forKey: .kind)
        case let .app(bundleId):
            try container.encode("app", forKey: .kind)
            try container.encode(bundleId, forKey: .bundleId)
        case let .conch(sessionId, view):
            try container.encode("conch", forKey: .kind)
            try container.encode(sessionId, forKey: .sessionId)
            try container.encode(view, forKey: .view)
        }
    }
}

/// The session and deliverable a staging was for: exact, so the daemon need not infer them.
struct ConchScreenStaged: Encodable, Equatable, Sendable {
    let sessionId: String
    let reviewId: String?
    let link: String?
}

/// An observer's report (docs/screen-context.md): what is on screen, and whose it is when the
/// observer knows. Evidence, not a command; the daemon validates it strictly and answers at once.
/// There is no window title in it, on purpose: a title says what the user is doing in any app.
struct ConchScreenObservationReport: Encodable, Sendable {
    let kind = "screen-observation"
    let observation: Observation

    /// The daemon's `SCREEN_OBSERVERS`: conch-staged, what conch put on screen itself; front-window,
    /// the app in front (FrontWindowObserver).
    enum Source: String, Encodable, Sendable {
        case conchStaged = "conch-staged"
        case frontWindow = "front-window"
    }

    struct Observation: Encodable, Sendable {
        let v = 1
        let source: Source
        let at: Double
        let app: ConchScreenApp?
        let surface: ConchScreenSurface
        let staged: ConchScreenStaged?
    }

    init(source: Source, surface: ConchScreenSurface, app: ConchScreenApp?, staged: ConchScreenStaged?, at: Date = Date()) {
        observation = Observation(source: source, at: (at.timeIntervalSince1970 * 1000).rounded(), app: app, surface: surface, staged: staged)
    }
}

enum ConchSessionCommand: String, Encodable, Sendable {
    case rename
    case dismiss
    case restore
    case reveal
    case setModel = "set-model"
    /// Model and/or effort for this session only, through the agent's own picker (src/session-settings.ts).
    case setSettings = "set-settings"
    case attach
    case reviewViewed = "review-viewed"
    case reviewRemove = "review-remove"
    /// Mark a result done: out of Ready for you, one piece of sea glass (2026-10-05); only one whose agent asked, which is
    /// sent `Approved: <label>.` once the 10 s undo window closes.
    case reviewApprove = "review-approve"
    /// Take an approval back, within 10 s of it (⌘Z); the daemon refuses it in words after that.
    case reviewUnapprove = "review-unapprove"
}

struct ConchSessionCommandRequest: Encodable, Sendable {
    let kind = "session-command"
    let sessionId: String
    let command: ConchSessionCommand
    let label: String?
    let model: String?
    /// For `set-settings`: the reasoning effort, one lowercase word from the agent's own list.
    let effort: String?
    /// Which deliverable was looked at, by the identity the daemon minted when it filed it.
    let review: String?
    /// For `review-viewed`: one of a folder deliverable's `focus` paths, opened in the viewer, as it is in `focus`.
    let path: String?
    /// Every filing of this artifact, for `review-remove`.
    let artifact: String?
    /// For a command the daemon TYPES (`/model`, the `/rename` sync): after the
    /// ack, hold the socket and answer `session-delivered` once typing is done.
    let awaitDelivery: Bool?

    init(
        sessionId: String,
        command: ConchSessionCommand,
        label: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        review: String? = nil,
        path: String? = nil,
        artifact: String? = nil,
        awaitDelivery: Bool? = nil
    ) {
        self.sessionId = sessionId
        self.command = command
        self.label = label
        self.model = model
        self.effort = effort
        self.review = review
        self.path = path
        self.artifact = artifact
        self.awaitDelivery = awaitDelivery
    }
}

struct ConchSessionAcknowledgement: Decodable, Equatable, Sendable {
    let sessionId: String
    let command: String
    let label: String?
    let changed: Bool
}

struct ConchSessionErrorReply: Decodable, Equatable, Sendable {
    let error: String
}

enum ConchSessionCommandReply: Decodable, Equatable, Sendable {
    case acknowledgement(ConchSessionAcknowledgement)
    case error(ConchSessionErrorReply)
    case unknown(kind: String?)

    private enum CodingKeys: String, CodingKey {
        case kind
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try? container.decodeIfPresent(String.self, forKey: .kind)

        switch kind {
        case "session-ack":
            if let acknowledgement = try? ConchSessionAcknowledgement(from: decoder) {
                self = .acknowledgement(acknowledgement)
            } else {
                self = .unknown(kind: kind)
            }
        case "session-error":
            if let error = try? ConchSessionErrorReply(from: decoder) {
                self = .error(error)
            } else {
                self = .unknown(kind: kind)
            }
        default:
            self = .unknown(kind: kind)
        }
    }
}

/// `restore-sessions`: bring back what was held after a restart, or let it go.
struct ConchRestoreSessionsRequest: Encodable, Sendable {
    let kind = "restore-sessions"
    let accept: Bool
}

struct ConchSocketClient: Sendable {
    private static let sendTimeoutNanoseconds: UInt64 = 500_000_000
    /// Typing, confirm-by-transcript and its re-sends; the phone allows 25s.
    private static let deliveryTimeoutNanoseconds: UInt64 = 30_000_000_000
    private static let maximumReplyLineBytes = 1_048_576

    private let socketPath: String

    init(environment: [String: String] = ProcessInfo.processInfo.environment) {
        let override = environment["CONCH_SOCKET"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let override, !override.isEmpty {
            socketPath = override
        } else {
            socketPath = "/tmp/conch.sock"
        }
    }

    /// Returns once the line is written — acceptance, as before. For an
    /// `awaitDelivery` inject, `whenDelivered` runs later, when the daemon
    /// says the keystrokes are done, and `whenNotDelivered` gets the sentence
    /// explaining why they never landed.
    func send(
        _ event: ConchDaemonEvent,
        whenDelivered: (@Sendable () async -> Void)? = nil,
        whenNotDelivered: (@Sendable (String) -> Void)? = nil
    ) async -> Bool {
        let socketPath = socketPath
        return await Task.detached(priority: .userInitiated) {
            Self.write(event, to: socketPath, whenDelivered: whenDelivered, whenNotDelivered: whenNotDelivered)
        }.value
    }

    /// Send a control message now, on this thread, bounded at `seconds`: for a moment the app may not outlive, like
    /// the Mac powering off, where a detached task could be torn down before it ran. Returns whether it was written.
    @discardableResult
    func notifyNow(_ message: [String: String], seconds: TimeInterval = 1) -> Bool {
        guard var payload = try? JSONSerialization.data(withJSONObject: message) else { return false }
        payload.append(0x0A)
        if case .connectFailed = Self.transact(payload, with: socketPath, deadline: Self.makeDeadline(after: Self.nanoseconds(for: seconds))) {
            return false
        }
        return true
    }

    /// Send a control message and don't wait for an answer.
    ///
    /// `request` expects a reply and holds a deadline open for it; a wake
    /// notification has nothing worth waiting for and must never delay the
    /// thing that woke it.
    func notify(_ message: [String: String]) async {
        guard var payload = try? JSONSerialization.data(withJSONObject: message) else { return }
        payload.append(0x0A)
        let socketPath = socketPath
        _ = await Task.detached(priority: .utility) {
            Self.transact(payload, with: socketPath, deadline: Self.makeDeadline(after: Self.nanoseconds(for: 1)))
        }.value
    }

    /// `whenDelivered` is for a session command sent with `awaitDelivery`: it
    /// runs later, if the daemon follows the reply with `session-delivered`.
    func request<Request: Encodable>(
        _ request: Request,
        timeout: TimeInterval = 1,
        whenDelivered: (@Sendable () async -> Void)? = nil
    ) async -> ConchSocketRequestOutcome {
        guard var payload = try? JSONEncoder().encode(request) else {
            return .connectFailed
        }
        payload.append(0x0A)

        let socketPath = socketPath
        let timeoutNanoseconds = Self.nanoseconds(for: timeout)
        let deadline = Self.makeDeadline(after: timeoutNanoseconds)
        return await Task.detached(priority: .userInitiated) {
            Self.transact(
                payload,
                with: socketPath,
                deadline: deadline,
                whenDelivered: whenDelivered
            )
        }.value
    }

    /// A request whose connection is a lease: the reply, and the socket, held open until the caller closes it. Show's
    /// narration (`CanvasNarration`) ends when the connection that started it goes away, so a crashed app never holds
    /// the mic. Close-on-exec, so nothing this app launches can keep it open after the app is gone.
    func open<Request: Encodable>(_ request: Request, timeout: TimeInterval) async -> (reply: Data, descriptor: Int32)? {
        guard var payload = try? JSONEncoder().encode(request) else { return nil }
        payload.append(0x0A)
        let socketPath = socketPath
        let deadline = Self.makeDeadline(after: Self.nanoseconds(for: timeout))
        return await Task.detached(priority: .userInitiated) {
            guard let descriptor = Self.connectedSocket(to: socketPath, deadline: deadline) else { return nil }
            _ = Darwin.fcntl(descriptor, F_SETFD, FD_CLOEXEC)
            guard Self.write(payload, to: descriptor, deadline: deadline) == .complete,
                  case let .reply(line) = Self.readReplyLine(from: descriptor, deadline: deadline) else {
                Darwin.close(descriptor)
                return nil
            }
            return (line, descriptor)
        }.value
    }

    /// A request answered in lines, then its reply: setup's microphone check streams its levels first, an agent's
    /// installer its last words (src/setup.ts). The reply is the first line `isReply` takes for one, by what it says,
    /// never the last line read: a connection that ends after only streamed lines is `.dropped`, never a reply.
    /// `onLine` gets each streamed line as it arrives. Cancelling the task closes the connection, which the daemon reads
    /// as the asker gone: a microphone check stops and lets go.
    func stream<Request: Encodable>(
        _ request: Request,
        timeout: TimeInterval,
        isReply: @escaping @Sendable (Data) -> Bool,
        onLine: @escaping @Sendable (Data) -> Void
    ) async -> ConchSocketStreamOutcome {
        guard var payload = try? JSONEncoder().encode(request) else { return .connectFailed }
        payload.append(0x0A)
        let socketPath = socketPath
        let deadline = Self.makeDeadline(after: Self.nanoseconds(for: timeout))
        let connection = StreamConnection()
        return await withTaskCancellationHandler {
            await Task.detached(priority: .userInitiated) {
                guard let descriptor = Self.connectedSocket(to: socketPath, deadline: deadline) else { return .connectFailed }
                _ = Darwin.fcntl(descriptor, F_SETFD, FD_CLOEXEC)
                guard connection.adopt(descriptor) else {
                    Darwin.close(descriptor)
                    return .timeout
                }
                defer { connection.close() }
                guard Self.write(payload, to: descriptor, deadline: deadline) == .complete else { return .timeout }
                var buffered = Data()
                while true {
                    switch Self.readReplyLine(from: descriptor, deadline: deadline, buffered: &buffered) {
                    case let .reply(line):
                        if isReply(line) { return .reply(line) }
                        onLine(line)
                    case .timeout, .connectFailed:
                        // No reply: out of time, or the connection ended first (the daemon restarted part way, or quit).
                        return DispatchTime.now().uptimeNanoseconds < deadline ? .dropped : .timeout
                    }
                }
            }.value
        } onCancel: {
            connection.shutdown()
        }
    }

    /// Reporting cannot itself become another user-visible failure. A daemon
    /// that is unreachable cannot record the incident, but the original action
    /// still returns its honest result to the caller.
    func reportAppError(
        operation: String,
        message: String,
        sessionId: String? = nil,
        state: [String: String] = [:]
    ) async {
        _ = await request(
            ConchAppErrorReport(
                operation: operation,
                message: message,
                sessionId: sessionId,
                state: state
            )
        )
    }

    private static func write(
        _ event: ConchDaemonEvent,
        to path: String,
        whenDelivered: (@Sendable () async -> Void)?,
        whenNotDelivered: (@Sendable (String) -> Void)? = nil
    ) -> Bool {
        guard var payload = try? JSONEncoder().encode(event) else { return false }
        payload.append(0x0A)

        let deadline = makeDeadline(after: sendTimeoutNanoseconds)
        guard let descriptor = connectedSocket(to: path, deadline: deadline) else {
            return false
        }
        guard write(payload, to: descriptor, deadline: deadline) == .complete else {
            Darwin.close(descriptor)
            return false
        }
        guard whenDelivered != nil || whenNotDelivered != nil else {
            Darwin.close(descriptor)
            return true
        }
        // The daemon holds this socket until delivery has finished — typed,
        // confirmed, re-sent or fallen back to the clipboard — then answers
        // inject-done. No answer in time, or any other answer, means no call.
        Task.detached(priority: .utility) {
            defer { Darwin.close(descriptor) }
            let outcome = readReplyLine(
                from: descriptor,
                deadline: makeDeadline(after: deliveryTimeoutNanoseconds)
            )
            guard case let .reply(data) = outcome,
                  let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  reply["kind"] as? String == "inject-done" else { return }
            // Say WHY it didn't land, in the same words the phone shows, so the two
            // surfaces never describe the same failure differently. Staged text is
            // not a failure: it is placed and waiting for a Return.
            if reply["delivered"] as? Bool != true, reply["staged"] as? Bool != true {
                whenNotDelivered?(ConchSendFailure.sentence(
                    reason: reply["reason"] as? String,
                    onClipboard: reply["onClipboard"] as? Bool ?? false
                ))
            }
            await whenDelivered?()
        }
        return true
    }

    private static func transact(
        _ payload: Data,
        with path: String,
        deadline: UInt64,
        whenDelivered: (@Sendable () async -> Void)? = nil
    ) -> ConchSocketRequestOutcome {
        guard let descriptor = connectedSocket(to: path, deadline: deadline) else {
            return .connectFailed
        }

        guard write(payload, to: descriptor, deadline: deadline) == .complete else {
            Darwin.close(descriptor)
            return .timeout
        }

        var buffered = Data()
        let outcome = readReplyLine(from: descriptor, deadline: deadline, buffered: &buffered)
        guard let whenDelivered, case .reply = outcome else {
            Darwin.close(descriptor)
            return outcome
        }
        // The ack is back and returned now. The daemon holds this socket until
        // the command's typing is done, then answers session-delivered. No
        // answer in time, or any other answer, means no call.
        let alreadyRead = buffered
        Task.detached(priority: .utility) {
            defer { Darwin.close(descriptor) }
            var pending = alreadyRead
            guard case let .reply(data) = readReplyLine(
                    from: descriptor,
                    deadline: makeDeadline(after: deliveryTimeoutNanoseconds),
                    buffered: &pending
                  ),
                  let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  reply["kind"] as? String == "session-delivered" else { return }
            await whenDelivered()
        }
        return outcome
    }

    private static func connectedSocket(
        to path: String,
        deadline: UInt64
    ) -> Int32? {
        guard var address = socketAddress(for: path) else { return nil }

        let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else { return nil }

        let currentFlags = Darwin.fcntl(descriptor, F_GETFL)
        guard currentFlags >= 0,
              Darwin.fcntl(descriptor, F_SETFL, currentFlags | O_NONBLOCK) == 0 else {
            Darwin.close(descriptor)
            return nil
        }

        var noSignal: Int32 = 1
        _ = withUnsafePointer(to: &noSignal) { pointer in
            Darwin.setsockopt(
                descriptor,
                SOL_SOCKET,
                SO_NOSIGPIPE,
                pointer,
                socklen_t(MemoryLayout<Int32>.size)
            )
        }
        let connectResult = withUnsafePointer(to: &address) { addressPointer in
            addressPointer.withMemoryRebound(
                to: sockaddr.self,
                capacity: 1
            ) { socketAddress in
                Darwin.connect(
                    descriptor,
                    socketAddress,
                    socklen_t(MemoryLayout<sockaddr_un>.size)
                )
            }
        }
        if connectResult != 0 {
            guard errno == EINPROGRESS || errno == EINTR,
                  wait(
                    for: Int16(POLLOUT),
                    on: descriptor,
                    deadline: deadline
                  ) == .ready,
                  socketError(descriptor) == 0 else {
                Darwin.close(descriptor)
                return nil
            }
        }

        return descriptor
    }

    private static func socketAddress(for path: String) -> sockaddr_un? {
        var address = sockaddr_un()
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)

        let pathBytes = Array(path.utf8CString)
        let pathCapacity = MemoryLayout.size(ofValue: address.sun_path)
        guard pathBytes.count <= pathCapacity else { return nil }

        withUnsafeMutablePointer(to: &address.sun_path) { tuplePointer in
            tuplePointer.withMemoryRebound(
                to: CChar.self,
                capacity: pathCapacity
            ) { destination in
                for index in pathBytes.indices {
                    destination[index] = pathBytes[index]
                }
            }
        }
        return address
    }

    private static func write(
        _ payload: Data,
        to descriptor: Int32,
        deadline: UInt64
    ) -> IOOutcome {
        payload.withUnsafeBytes { bytes in
            guard let baseAddress = bytes.baseAddress else { return .failed }
            var written = 0
            while written < bytes.count {
                guard DispatchTime.now().uptimeNanoseconds < deadline else {
                    return .timedOut
                }
                let result = Darwin.write(
                    descriptor,
                    baseAddress.advanced(by: written),
                    bytes.count - written
                )
                if result > 0 {
                    written += result
                    continue
                }
                if result < 0 && errno == EINTR {
                    continue
                }
                if result < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
                    switch wait(
                        for: Int16(POLLOUT),
                        on: descriptor,
                        deadline: deadline
                    ) {
                    case .ready:
                        continue
                    case .timedOut:
                        return .timedOut
                    case .failed:
                        return .failed
                    }
                }
                return .failed
            }
            return .complete
        }
    }

    private static func readReplyLine(
        from descriptor: Int32,
        deadline: UInt64
    ) -> ConchSocketRequestOutcome {
        var reply = Data()
        return readReplyLine(from: descriptor, deadline: deadline, buffered: &reply)
    }

    /// `reply` keeps whatever arrived after the line, so a second line that
    /// landed in the same read is not lost.
    private static func readReplyLine(
        from descriptor: Int32,
        deadline: UInt64,
        buffered reply: inout Data
    ) -> ConchSocketRequestOutcome {
        var buffer = [UInt8](repeating: 0, count: 4_096)

        while true {
            if let newline = reply.firstIndex(of: 0x0A) {
                let line = Data(reply[reply.startIndex..<newline])
                reply = Data(reply[reply.index(after: newline)...])
                return .reply(line)
            }
            guard reply.count < maximumReplyLineBytes,
                  DispatchTime.now().uptimeNanoseconds < deadline else {
                return .timeout
            }

            let maximumRead = min(buffer.count, maximumReplyLineBytes - reply.count)
            let result = buffer.withUnsafeMutableBytes { bytes in
                Darwin.read(descriptor, bytes.baseAddress, maximumRead)
            }
            if result > 0 {
                reply.append(contentsOf: buffer.prefix(Int(result)))
                continue
            }
            if result == 0 {
                return .timeout
            }
            if errno == EINTR {
                continue
            }
            if errno == EAGAIN || errno == EWOULDBLOCK {
                switch wait(
                    for: Int16(POLLIN),
                    on: descriptor,
                    deadline: deadline
                ) {
                case .ready:
                    continue
                case .timedOut, .failed:
                    return .timeout
                }
            }
            return .timeout
        }
    }

    private static func wait(
        for events: Int16,
        on descriptor: Int32,
        deadline: UInt64
    ) -> WaitOutcome {
        while true {
            let now = DispatchTime.now().uptimeNanoseconds
            guard now < deadline else { return .timedOut }

            let remainingNanoseconds = deadline - now
            let wholeMilliseconds = remainingNanoseconds / 1_000_000
            let roundedMilliseconds = max(
                1,
                wholeMilliseconds + (remainingNanoseconds % 1_000_000 == 0 ? 0 : 1)
            )
            let timeout = Int32(
                min(roundedMilliseconds, UInt64(Int32.max))
            )
            var event = pollfd(
                fd: descriptor,
                events: events,
                revents: 0
            )
            let result = Darwin.poll(&event, 1, timeout)
            if result > 0 {
                return .ready
            }
            if result == 0 {
                return .timedOut
            }
            guard errno == EINTR else { return .failed }
        }
    }

    private static func nanoseconds(for timeout: TimeInterval) -> UInt64 {
        guard timeout.isFinite, timeout > 0 else { return 0 }
        let nanoseconds = timeout * 1_000_000_000
        guard nanoseconds < Double(UInt64.max) else { return UInt64.max }
        return UInt64(nanoseconds.rounded(.up))
    }

    private static func makeDeadline(after nanoseconds: UInt64) -> UInt64 {
        let now = DispatchTime.now().uptimeNanoseconds
        let (deadline, overflow) = now.addingReportingOverflow(nanoseconds)
        return overflow ? UInt64.max : deadline
    }

    private static func socketError(_ descriptor: Int32) -> Int32 {
        var value: Int32 = 0
        var length = socklen_t(MemoryLayout.size(ofValue: value))
        let result = withUnsafeMutablePointer(to: &value) { pointer in
            Darwin.getsockopt(
                descriptor,
                SOL_SOCKET,
                SO_ERROR,
                pointer,
                &length
            )
        }
        return result == 0 ? value : errno
    }

    private enum IOOutcome {
        case complete
        case timedOut
        case failed
    }

    private enum WaitOutcome {
        case ready
        case timedOut
        case failed
    }
}
