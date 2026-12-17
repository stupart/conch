import ConchDesign
import CryptoKit
import Foundation
import Network
import UIKit

/// The phone's protocol client. Pairing selects exactly one transport; state,
/// commands, replies, settings, and scoped files above this point are identical.
@MainActor
final class BridgeClient: ObservableObject {
    @Published private(set) var state: PublishedState?
    private(set) var routeClockReceivedAt: Date?
    /// What the screen shows: true through a short blip, false after a real
    /// outage (`outageGrace`). The transport's own view is `linkUp`.
    @Published private(set) var isConnected = false
    /// The Mac answered and refused this phone's credential. Waiting will not
    /// fix that and neither will Try again, so the screens say it plainly and
    /// offer pairing again instead of a spinner.
    @Published private(set) var pairingRejected = false
    @Published private(set) var lastError: String?
    /// Recent connection history, so a failure away from the desk leaves
    /// evidence instead of a shrug.
    ///
    /// The user took the phone out, it did not work, and the only record was on
    /// the Mac — which showed its own relay healthy the whole time and the
    /// phone simply absent for three hours. Whatever the phone was doing, it
    /// was doing it unobserved. Kept in memory and shown in Settings: enough to
    /// answer "did it even try, and what did it say?"
    @Published private(set) var journal: [ConnectionEvent] = []

    struct ConnectionEvent: Identifiable, Equatable {
        let id = UUID()
        let at: Date
        let connected: Bool
        let detail: String?
    }

    private static let journalLimit = 60

    private func record(connected: Bool, detail: String?) {
        journal.append(ConnectionEvent(at: Date(), connected: connected, detail: detail))
        if journal.count > Self.journalLimit {
            journal.removeFirst(journal.count - Self.journalLimit)
        }
    }

    private let pairing: Pairing
    private let transport: BridgeTransport
    /// Fired on every (re)connection, so a claim survives daemon restarts.
    var onConnected: (() -> Void)?

    enum Pairing: Equatable {
        case lan(host: String, token: String)
        case relay(RelayPairingPayload)

        var bearer: String {
            switch self {
            case let .lan(_, token): token
            case let .relay(payload): payload.secret
            }
        }

        /// Whether this pairing reaches the Mac over the internet.
        ///
        /// It changes what a failure MEANS, so it changes what we say about
        /// one: on LAN, "same Wi-Fi" is the likely fix; over the relay it is
        /// irrelevant advice that sends you to check something correct.
        var isRelay: Bool {
            if case .relay = self { return true }
            return false
        }

        var displayHost: String {
            switch self {
            case let .lan(host, _): host
            case let .relay(payload): "Relay · \(payload.endpointURL.host ?? payload.endpoint)"
            }
        }

        /// Which Mac this reaches: the host, or the relay endpoint and room.
        /// The credential is left out on purpose — `conch pair` mints a new
        /// token for the same Mac, and that is a re-pair, not a replacement.
        var identity: String {
            switch self {
            case let .lan(host, _): "lan \(host)"
            case let .relay(payload): "relay \(payload.endpoint) \(payload.roomId)"
            }
        }
    }

    convenience init(pairing: Pairing) {
        self.init(pairing: pairing, transport: nil)
    }

    /// `injected` exists for the DEBUG fixture mode; every real pairing picks
    /// its transport from the pairing itself.
    init(pairing: Pairing, transport injected: BridgeTransport?) {
        self.pairing = pairing
        if let injected {
            transport = injected
        } else {
            switch pairing {
            case let .lan(host, token):
                transport = DirectHTTPTransport(host: host, token: token)
            case let .relay(payload):
                transport = RelayTransport(pairing: payload)
            }
        }
        transport.onStateData = { [weak self] data in
            let receivedAt = Date()
            Task { @MainActor [weak self] in
                guard let self,
                      let decoded = try? JSONDecoder().decode(PublishedState.self, from: data) else { return }
                // Teach the recogniser what the sessions are called before it
                // has to hear one. Only on a real change: the labels move far
                // less often than the state does.
                let names = decoded.rows.map(\.label).filter { !$0.isEmpty }
                if names != self.knownSessionNames {
                    self.knownSessionNames = names
                    TalkController.learnSessionNames(names)
                }
                self.routeClockReceivedAt = receivedAt
                self.state = decoded
                if !decoded.deliveries.isEmpty { self.onDeliveries?(decoded.deliveries) }
            }
        }
        transport.onConnectionChange = { [weak self] connected, error in
            Task { @MainActor [weak self] in
                self?.linkChanged(connected: connected, error: error)
            }
        }
        transport.start()
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let route = path.status == .satisfied
                ? (path.availableInterfaces.first?.name ?? "online")
                : "offline"
            Task { @MainActor [weak self] in self?.routeChanged(to: route) }
        }
        pathMonitor.start(queue: DispatchQueue(label: "conch.bridge.route"))
    }

    deinit {
        pathMonitor.cancel()
        transport.stop()
    }

    func stop() {
        pathMonitor.cancel()
        outage?.cancel()
        transport.stop()
        isConnected = false
    }

    // MARK: - Connection lifecycle

    /// A drop is shown only once it has lasted this long.
    ///
    /// Coming back to the app, a new Wi-Fi network, the Mac re-dialling the
    /// relay: each is a second or two of re-handshaking, and the banner, the
    /// dimmed rows and the hidden toolbar used to flash for every one of them.
    /// The user reported that the iPhone app lost its connection often.
    private static let outageGrace = Duration.seconds(6)
    /// The transport's own view of the link, which `isConnected` trails.
    private var linkUp = false
    private var outage: Task<Void, Never>?
    private var backgroundedAt: ContinuousClock.Instant?
    private var suspended = false
    private let pathMonitor = NWPathMonitor()
    /// The preferred interface, "offline", or "" before the first report.
    private var route = ""

    private func linkChanged(connected: Bool, error: String?) {
        if error == BridgeTransportError.unauthorized.localizedDescription { pairingRejected = true }
        // Record every TRANSITION, not every callback: a retry loop fires
        // constantly, and sixty lines of "still trying" would push out the one
        // line that says why. The journal keeps the real link, blips included.
        if connected != linkUp || (!connected && error != lastError) {
            record(connected: connected, detail: error)
        }
        let relinked = connected && !linkUp
        linkUp = connected
        lastError = connected ? nil : error
        guard connected else {
            if !suspended { beginOutageGrace() }
            return
        }
        outage?.cancel()
        outage = nil
        isConnected = true
        hasEverConnected = true
        pairingRejected = false
        // Every new link, not every change on screen: the Mac hands the audio
        // back whenever a link drops, and a blip the grace hid is still a drop.
        if relinked {
            onConnected?()
            // The Mac forgets what a phone that dropped off was showing, and a restarted one never knew.
            Task { await sendShowing(again: true) }
        }
    }

    private func beginOutageGrace() {
        guard isConnected, outage == nil else { return }
        outage = Task { [weak self] in
            try? await Task.sleep(for: Self.outageGrace)
            guard let self, !Task.isCancelled else { return }
            self.outage = nil
            if !self.linkUp { self.isConnected = false }
        }
    }

    /// The app went to the background. What happens to the link is decided
    /// once the audio hand-back has gone out, or when the app comes back.
    func enterBackground() {
        backgroundedAt = .now
    }

    /// Let the link go, unless the app has already come back.
    ///
    /// The hand-back before this is a round trip, and a quick return used to
    /// beat it: the stop then landed on the link the return had just revived,
    /// and the phone sat disconnected until someone tapped Try again.
    func suspendIfStillAway() {
        guard backgroundedAt != nil, !suspended else { return }
        suspended = true
        transport.stop()
    }

    /// The app is in front again. Re-dial only a link that cannot still be good:
    /// one that was let go, or one the Mac has expired (a silent phone's session
    /// ends after 30 s, and the heartbeat does not run in the background).
    ///
    /// Anything shorter — Control Centre, a notification, a glance at another
    /// app, which iOS reports as `.inactive` then `.active` — keeps the session
    /// it has. Re-dialling a healthy one cost a handshake and handed the Mac the
    /// audio for a moment: six of the eleven "phone disconnected — audio back on
    /// this Mac" lines in the daemon log were a live session replaced in the
    /// same second by the phone's own re-dial.
    func enterForeground() {
        guard let away = backgroundedAt else { return }
        backgroundedAt = nil
        guard suspended || away.duration(to: .now) > .seconds(20) else { return }
        suspended = false
        transport.reconnectNow()
        if !linkUp { beginOutageGrace() }
    }

    /// A different way out: Wi-Fi to cellular, or back online after none.
    ///
    /// A socket belongs to the interface it was opened on, and the only thing
    /// that noticed it had gone was the 30-second relay heartbeat (the LAN
    /// socket has none), behind a backoff that kept growing to thirty seconds
    /// while there was no network at all. Losing the route is left to the
    /// transport to discover; gaining one re-dials now.
    private func routeChanged(to next: String) {
        let previous = route
        route = next
        guard !previous.isEmpty, next != previous, next != "offline",
              backgroundedAt == nil, !suspended else { return }
        transport.reconnectNow()
    }

    /// Every request something waits on ends.
    ///
    /// The relay holds a request until a Mac answers it, and with no Mac in the
    /// room that was forever: the settings sheet spun until the phone was
    /// unpaired. The relay request is cancelled with the wait, so nothing is
    /// left queued to fire later.
    private func perform(_ request: BridgeRequest, within limit: Duration = .seconds(30)) async throws -> BridgeResponse {
        let transport = transport
        let response = try await withThrowingTaskGroup(of: BridgeResponse.self) { group in
            group.addTask { try await transport.request(request) }
            group.addTask {
                try await Task.sleep(for: limit)
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else { throw URLError(.timedOut) }
            return first
        }
        if response.status == 401 { pairingRejected = true }
        return response
    }

    /// Session labels last handed to the speech recogniser.
    private var knownSessionNames: [String] = []

    /// The Mac this phone is paired to, for the connection popover.
    var pairedHost: String { pairing.displayHost }

    /// Whether this pairing goes over the internet, which decides what a
    /// disconnection can honestly be blamed on.
    var isRelayPaired: Bool { pairing.isRelay }

    /// The relay a relay pairing reaches the Mac through, so setup can say when it's the relay that isn't answering.
    var relayEndpoint: URL? {
        if case let .relay(payload) = pairing { return payload.endpointURL }
        return nil
    }

    /// Has this pairing EVER connected?
    ///
    /// "Looking for your Mac…" is right the first time and misleading every
    /// time after: once a pairing has worked, a drop is a reconnection, not a
    /// search, and the two want different words and different advice. The user
    /// sat on that message unable to tell whether his pairing was wrong or his
    /// Mac was asleep.
    @Published private(set) var hasEverConnected = false

    /// Told what became of sends this phone is still holding, as the Mac publishes them.
    ///
    /// On the state channel rather than through a view: a phone that is not looking at that
    /// session — or not looking at anything — still has to resolve what it is holding.
    var onDeliveries: (([PublishedState.Delivery]) -> Void)?

    /// Retry now instead of waiting out the backoff — for when you know the
    /// Mac just came back and don't want to stare at a spinner.
    func reconnectNow() {
        transport.reconnectNow()
    }

    // MARK: - Commands

    typealias InjectOutcome = InjectReceipt

    /// Deliver words into a session, and hear whether they landed.
    /// `opId` is this send's own id. The Mac echoes it back with whatever the delivery finally
    /// becomes — including an outcome reached after this request was answered and closed —
    /// so the words can be held until something actually proves they landed.
    ///
    /// `answers`: this send answers the question the session is waiting on, typed as its
    /// picker's own keys; `approve`: it answers the permission prompt `id` ("once" or "deny").
    /// `text` is then only the readable summary.
    func inject(
        sessionId: String,
        label: String,
        text: String,
        opId: String? = nil,
        answers: [QuestionAnswer]? = nil,
        questionId: String? = nil,
        approve: (kind: String, id: String)? = nil
    ) async -> InjectOutcome {
        var payload: [String: Any] = [
            "type": "inject",
            "sessionId": sessionId,
            "label": label,
            "announce": text,
            "eventAt": Date().timeIntervalSince1970 * 1000,
            // Keep the draft until the Mac returns an explicit delivery receipt.
            "awaitDelivery": true,
        ]
        if let opId { payload["opId"] = opId }
        if let answers { payload["answers"] = answers.map(\.wire) }
        if let questionId { payload["questionId"] = questionId }
        if let approve { payload["approve"] = ["kind": approve.kind, "id": approve.id] }
        let body = try? JSONSerialization.data(withJSONObject: payload)
        let outcome = await deliveryOutcome(body)
        if case let .failed(reason) = outcome {
            lastError = reason
            _ = await reportAppError(
                operation: "message-delivery",
                message: reason,
                sessionId: sessionId
            )
        }
        return outcome
    }

    private func deliveryOutcome(_ body: Data?) async -> InjectOutcome {
        guard let body else { return .failed("Not delivered — the phone couldn't encode that message.") }
        let response: BridgeResponse
        do {
            // Past the Mac's own 20 s bound, with room for the relay's round trip.
            response = try await perform(
                authorizedRequest(method: "POST", path: "/control", body: body),
                within: .seconds(40)
            )
        } catch {
            // The request never came back. That says nothing about whether the Mac typed it,
            // so it must stay open to the receipt the daemon publishes afterwards.
            return .unknown("Not confirmed — \(error.localizedDescription) Your words are kept.")
        }
        return InjectOutcome.decode(status: response.status, body: response.body)
    }

    /// Send one file (a picture, a video, its contact sheet), in pieces, and get
    /// back the path it landed at.
    ///
    /// Chunked because a relay frame caps at 192 KiB. The path comes back rather
    /// than the bytes staying on the phone because Claude Code reads images by
    /// PATH — the agent needs a file on the Mac, not an attachment.
    ///
    /// Resumable: the Mac answers every piece with the pieces still missing, and
    /// this sends those and nothing else. A piece that doesn't go is sent again,
    /// a few times; and a Retry of the whole message reuses `id`, so the Mac,
    /// which keeps an unfinished upload for ten minutes after its last piece, is
    /// asked only for what it hasn't got. A 40 MB video over the relay is 700
    /// pieces: starting again from the first after a dropped link was the
    /// difference between sending and not. And it stops: past three sends a
    /// piece, a Mac that keeps asking for pieces again won't finish this one,
    /// and the phone would send it round and round on mobile data.
    func upload(data: Data, ext: String, id: String) async -> String? {
        let total = ImageUpload.chunks(data).count
        guard total > 0 else {
            _ = await reportAppError(operation: "upload", message: "The prepared \(ext) had no upload chunks.")
            return nil
        }
        var next: Int? = 0
        var tries = 0
        var sends = 0
        while let index = next {
            sends += 1
            guard sends <= total * Self.uploadSendsPerPiece + Self.uploadTries else {
                _ = await reportAppError(operation: "upload", message: "The Mac kept asking for chunks of \(ext) again; stopped after \(sends - 1) sends of \(total).")
                return nil
            }
            guard let part = ImageUpload.chunk(data, index), let body = try? JSONSerialization.data(withJSONObject: [
                "uploadId": id,
                "index": index,
                "total": total,
                "extension": ext,
                "data": part,
            ]) else {
                _ = await reportAppError(operation: "upload", message: "The phone couldn't encode chunk \(index + 1) of \(total).")
                return nil
            }
            let response: BridgeResponse
            do {
                response = try await perform(authorizedRequest(method: "POST", path: "/image", body: body))
            } catch {
                // The same piece again, after a moment: the link may be coming back.
                tries += 1
                guard tries < Self.uploadTries else {
                    _ = await reportAppError(operation: "upload", message: error.localizedDescription)
                    return nil
                }
                try? await Task.sleep(for: .seconds(tries))
                continue
            }
            let decoded = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
            guard response.status == 200 else {
                _ = await reportAppError(
                    operation: "upload",
                    message: decoded?["error"] as? String ?? "The Mac returned HTTP \(response.status) for chunk \(index + 1) of \(total)."
                )
                return nil
            }
            if let path = decoded?["path"] as? String { return path }
            tries = 0
            // What the Mac still lacks, lowest first; from an older Mac with no list, the next piece.
            next = (decoded?["missing"] as? [Int])?.first ?? (index + 1 < total ? index + 1 : nil)
        }
        _ = await reportAppError(operation: "upload", message: "The Mac accepted every chunk but returned no file path.")
        return nil
    }

    /// How many times one piece is tried before the upload gives up.
    private static let uploadTries = 4
    /// Sends an upload may make, a piece: past this it is going round, not getting there.
    private static let uploadSendsPerPiece = 3

    /// Claim (or hand back) the voice. While the phone holds it the Mac stays
    /// quiet — otherwise you hear conch from the next room and from your ear at
    /// once, which is worse than either alone.
    @discardableResult
    func claimAudio(_ mine: Bool) async -> Bool {
        await post(control: ["kind": "audio-sink", "sink": mine && !leavesAudioOnMac ? "phone" : "mac"])
    }

    /// While this phone sets itself up the voice stays on the Mac: the phone isn't where you listen yet, and the Mac's
    /// own setup speaks next (its practice turn). A claim made meanwhile leaves it there; "Open conch" takes it.
    var leavesAudioOnMac = false

    /// Tell the Mac which session THIS phone is reading, and when it stops.
    ///
    /// The Mac cannot see the end of phone speech: with the audio lease held
    /// its own speak() returns immediately, so the ledger's speaking state
    /// flashed and vanished. Only the phone knows.
    @discardableResult
    func reportSpeaking(_ speaking: Bool, label: String) async -> Bool {
        await post(control: ["kind": "phone-speaking", "speaking": speaking, "label": label])
    }

    /// Stop a session mid-turn from the phone.
    ///
    /// This is the control that most needed to exist here rather than on the
    /// Mac: noticing an agent has gone the wrong way, while away from the desk,
    /// used to mean watching it keep going.
    @discardableResult
    func interrupt(sessionId: String, label: String) async -> Bool {
        await post(control: ["type": "interrupt", "sessionId": sessionId, "label": label])
    }

    /// The session whose conversation is on this screen, or nil at the list or in the background. The Mac keeps a live
    /// conversation for a handful of sessions, by activity, and for the one it knows is being read: untold, it let the
    /// end of a quiet session's conversation here fall back to an older page until something was sent to it.
    private var shownSessions = ShownSessions()
    /// What the Mac was last told, and whether a report is on its way: one at a time, so two can't arrive out of order.
    private var reportedShowing: String??
    private var reportingShowing = false
    private var resendShowing = false

    /// The conversation screen `key` shows `sessionId`, or with nil shows nothing any more.
    func reportShowing(_ sessionId: String?, key: UUID) {
        if let sessionId { shownSessions.show(sessionId, key: key) } else { shownSessions.hide(key: key) }
        Task { await sendShowing() }
    }

    /// Best effort, and silent: a Mac from before this report refuses it, which is nothing to tell anyone. `again` for a
    /// new link, since the Mac forgets what a phone that dropped off was showing and a restarted one never knew.
    private func sendShowing(again: Bool = false) async {
        if again { resendShowing = true }
        guard !reportingShowing else { return }
        reportingShowing = true
        defer { reportingShowing = false }
        while resendShowing || reportedShowing != .some(shownSessions.current) {
            let resending = resendShowing
            let session = shownSessions.current
            var message: [String: Any] = ["kind": "phone-showing"]
            if let session { message["sessionId"] = session }
            guard await postControlRaw(message) != nil else { return }
            reportedShowing = .some(session)
            // Only once it got there: a resend that failed is still owed, at the next report or link.
            if resending { resendShowing = false }
        }
    }

    /// Report what conch is costing this phone. Fire-and-forget: a dropped
    /// sample is worth nothing and must never be retried into the send path
    /// that carries your words.
    @discardableResult
    func reportDevice(_ sample: DeviceSample) async -> Bool {
        guard let encoded = try? JSONEncoder().encode(sample),
              let fields = (try? JSONSerialization.jsonObject(with: encoded)) as? [String: Any]
        else { return false }
        var message: [String: Any] = ["kind": "phone-device"]
        message.merge(fields) { current, _ in current }
        return await post(control: message)
    }

    /// What this phone just said aloud, and why.
    ///
    /// The phone speaks through iOS's own synthesiser, so nothing it says
    /// reaches conch's log. When the user asked why conch spoke in manual mode the
    /// honest answer was that the Mac had not — and that the phone leaves no
    /// trace either way, so the question could not be settled. Same shape as
    /// the wake nobody could attribute: unanswerable until the thing doing it
    /// says so.
    func reportSpoke(_ text: String, reason: String) async -> Bool {
        await post(control: [
            "kind": "phone-spoke",
            "text": String(text.prefix(200)),
            "reason": reason,
        ])
    }

    /// What the Mac made of a report of this phone's setup (`reportSetup`).
    enum SetupReportOutcome: Equatable {
        /// Heard: the furthest stage the Mac now holds for this phone, and the Mac's own name.
        case answered(stage: PhoneSetupStage, mac: String?)
        /// A Mac from before setup has no route for it, and nothing that follows along.
        case notFollowed
        /// The Mac said no to the report itself. Sending it again won't change that.
        case refused(String)
        /// Not heard: no link, or no answer in time. Sent again once the link is back.
        case unheard
    }

    /// Tell the Mac how far this phone's own setup has got, so a Mac waiting on its iPhone step follows along and moves
    /// on at `finished`. The same authenticated route as everything else the phone sends, sealed on the relay.
    /// `install` is this install of the app (`PhoneSetupStore.install`), which the Mac keeps the progress by; `device` is
    /// only the name it shows.
    func reportSetup(
        stage: PhoneSetupStage,
        declined: Set<PhoneSetupStage>,
        device: String,
        install: String,
        within limit: Duration = .seconds(8)
    ) async -> SetupReportOutcome {
        let message: [String: Any] = [
            "kind": "setup-stage",
            "stage": stage.rawValue,
            "declined": PhoneSetupStage.allCases.filter(declined.contains).map(\.rawValue),
            "device": device,
            "install": install,
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: message) else { return .refused("unencodable") }
        let response: BridgeResponse
        do {
            response = try await perform(authorizedRequest(method: "POST", path: "/setup-stage", body: body), within: limit)
        } catch {
            return .unheard
        }
        let reply = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
        switch response.status {
        case 200:
            guard let raw = reply?["stage"] as? String, let held = PhoneSetupStage(rawValue: raw) else { return .unheard }
            return .answered(stage: held, mac: reply?["mac"] as? String)
        case 404:
            return .notFollowed
        case 400, 413:
            return .refused((reply?["error"] as? String) ?? "HTTP \(response.status)")
        default:
            return .unheard
        }
    }

    // MARK: Push (daemon notify-user.ts)

    /// Whether this Mac can push to the phone (it has an APNs key), and whether it has this install's token. Nil from a
    /// Mac without push (404) or with no answer: the phone offers nothing then (`PushNotifications`).
    func pushState(install: String, within limit: Duration = .seconds(8)) async -> (ready: Bool, registered: Bool)? {
        var components = URLComponents()
        components.path = "/push"
        components.queryItems = [URLQueryItem(name: "install", value: install)]
        guard let path = components.string,
              let response = try? await perform(authorizedRequest(method: "GET", path: path), within: limit),
              response.status == 200,
              let reply = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
        else { return nil }
        return (reply["ready"] as? Bool ?? false, reply["registered"] as? Bool ?? false)
    }

    /// This phone's APNs device token, which environment's it is, the app it's for, and whether iOS shows conch's
    /// notifications, for the Mac to push to. The same authenticated route as everything else, sealed on the relay.
    /// True once the Mac has it.
    func registerPush(
        token: String,
        environment: String,
        topic: String,
        alerts: Bool,
        device: String,
        install: String,
        within limit: Duration = .seconds(8)
    ) async -> Bool {
        let message: [String: Any] = [
            "kind": "push-token",
            "install": install,
            "device": device,
            "token": token,
            "environment": environment,
            "topic": topic,
            "alerts": alerts,
        ]
        guard let body = try? JSONSerialization.data(withJSONObject: message),
              let response = try? await perform(authorizedRequest(method: "POST", path: "/push-token", body: body), within: limit)
        else { return false }
        return response.status == 200
    }

    /// `pause` or `resume`: every session, or with `sessionId` just that one — quiet it, or let it
    /// speak (out of a global quiet, it alone). The daemon's scoped route, as the Mac's P sends it.
    func send(mode action: String, sessionId: String = "", label: String = "") async -> Bool {
        await post(control: ["type": action, "sessionId": sessionId, "label": label, "announce": ""])
    }

    enum SessionCommand: String {
        case dismiss
        case restore
        case attach
        case reviewViewed = "review-viewed"
        /// Take a deliverable off its session, on the Mac too: by `artifact`, every version, as
        /// the Mac's Remove does, else by `review`, the one filing.
        case reviewRemove = "review-remove"
    }

    enum AgentBackend: String, CaseIterable, Identifiable {
        case claude
        case codex

        var id: String { rawValue }
        var title: String { rawValue.capitalized }
    }

    /// Past sessions the daemon could restart, newest first, filtered by
    /// `query` server-side — the history is over a thousand files, so
    /// filtering belongs next to the reader, not after a full list has
    /// crossed the LAN.
    ///
    /// Returns an empty list rather than surfacing an error: this feeds a
    /// picker that already says "No past sessions found", and a modal error
    /// on top of an empty list would tell you the same thing twice.
    func resumableSessions(query: String) async -> [ResumableSession] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var message: [String: Any] = ["kind": "resumable"]
        if !trimmed.isEmpty { message["query"] = trimmed }
        guard let reply = await postControlRaw(message),
              let sessions = reply["sessions"] as? [[String: Any]],
              let data = try? JSONSerialization.data(withJSONObject: sessions),
              let decoded = try? JSONDecoder().decode([ResumableSession].self, from: data)
        else {
            _ = await reportAppError(operation: "resumable", message: "Could not read past sessions")
            return []
        }
        return decoded
    }

    /// Process launch belongs to the daemon because doing it from the phone
    /// would bypass the rule that agents never start inside conch's own tmux.
    ///
    /// `cwd` is either the fresh folder the person typed or the folder carried
    /// by a picked historical session.
    enum SessionStart {
        case started(sessionId: String? = nil, backgroundId: String? = nil)
        /// Nothing was started: Codex would stop on its trust prompt in this
        /// folder, so the daemon asks first. The same reply the Mac handles.
        case needsTrust(cwd: String)
        case failed
    }

    func startSession(
        backend: AgentBackend,
        host: String = "terminal",
        resumeSessionId: String?,
        teleportSessionId: String? = nil,
        claudeAccountId: String? = nil,
        claudeSourceAccountId: String? = nil,
        codexAccountId: String? = nil,
        cwd: String? = nil,
        trustFolder: Bool = false,
        options: [String: Any] = [:],
        help: Bool = false
    ) async -> SessionStart {
        let resumeID = resumeSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let teleportID = teleportSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let workingDirectory = cwd?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var message: [String: Any] = [
            "kind": "session-start",
            "backend": backend.rawValue,
            "host": host,
        ]
        if backend == .claude {
            message["claudeAccountId"] = claudeAccountId
            message["claudeSourceAccountId"] = claudeSourceAccountId
        } else {
            message["codexAccountId"] = codexAccountId
        }
        // Only ever true because the person answered Codex's question here.
        if trustFolder {
            message["trustFolder"] = true
        }
        // Per-session choices by the daemon's option names (`agent-adapter.ts`);
        // String or Bool values, and the daemon validates every one.
        if !options.isEmpty {
            message["options"] = options
        }
        if !resumeID.isEmpty {
            message["resumeSessionId"] = resumeID
        }
        if !teleportID.isEmpty {
            message["teleportSessionId"] = teleportID
        }
        if !workingDirectory.isEmpty {
            message["cwd"] = workingDirectory
        }
        // Help with conch names no folder: the Mac's daemon knows where its own is (`features.helpSession`).
        if help {
            message["help"] = true
            message["cwd"] = nil
        }
        guard let reply = await postControlRaw(message) else {
            let failure = "The Mac didn't confirm that \(backend.title) started."
            lastError = failure
            _ = await reportAppError(operation: "session-start", message: failure)
            return .failed
        }
        // The daemon's own words ("session directory does not exist: …"),
        // shown as they are: a folder typed on a phone is the likeliest thing
        // on this sheet to be wrong, and the daemon is the one that looked.
        if reply["kind"] as? String == "session-error",
           let failure = reply["error"] as? String {
            lastError = failure
            _ = await reportAppError(operation: "session-start", message: failure)
            return .failed
        }
        if reply["kind"] as? String == "session-needs-trust",
           let cwd = reply["cwd"] as? String {
            lastError = nil
            return .needsTrust(cwd: cwd)
        }
        guard reply["kind"] as? String == "session-started",
              reply["backend"] as? String == backend.rawValue,
              reply["resumed"] as? Bool == !resumeID.isEmpty,
              (reply["teleported"] as? Bool == true) == !teleportID.isEmpty else {
            let failure = "The Mac didn't confirm that \(backend.title) started."
            lastError = failure
            _ = await reportAppError(operation: "session-start", message: failure)
            return .failed
        }
        lastError = nil
        return .started(sessionId: reply["sessionId"] as? String, backgroundId: reply["backgroundId"] as? String)
    }

    /// Accounts belong to the paired Mac, which also owns sign-in and usage.
    func startAccounts(provider: AgentBackend, refresh: Bool = false) async -> StartAccountCatalog? {
        let kind = provider == .codex ? "codex-accounts" : "claude-accounts"
        guard let reply = await postControlRaw(["kind": kind, "action": refresh ? "usage" : "list"]),
              reply["kind"] as? String == kind, reply["error"] == nil,
              let data = try? JSONSerialization.data(withJSONObject: reply),
              let catalog = try? JSONDecoder().decode(StartAccountCatalog.self, from: data)
        else { return nil }
        return catalog
    }

    /// There is deliberately no kill fallback: a missing acknowledgement is
    /// cheaper than corrupting the resumable transcript this control protects.
    ///
    /// Waits past the Mac's own 45 s bound on a close (`injectTimeoutFor`), with
    /// room for the relay's round trip: a slow Terminal and a heavy session can
    /// take most of that, and giving up first reports a close that worked as failed.
    func closeSession(sessionId: String) async -> Bool {
        guard !sessionId.isEmpty,
              let reply = await postControlRaw([
                  "kind": "session-close",
                  "sessionId": sessionId,
              ], within: .seconds(60)) else {
            let failure = "The Mac didn't confirm a clean session exit."
            lastError = failure
            _ = await reportAppError(
                operation: "session-close",
                message: failure,
                sessionId: sessionId
            )
            return false
        }
        if reply["kind"] as? String == "session-error",
           let failure = reply["error"] as? String {
            lastError = failure
            _ = await reportAppError(
                operation: "session-close",
                message: failure,
                sessionId: sessionId
            )
            return false
        }
        guard reply["kind"] as? String == "session-closed",
              reply["sessionId"] as? String == sessionId else {
            let failure = "The Mac didn't confirm a clean session exit."
            lastError = failure
            _ = await reportAppError(
                operation: "session-close",
                message: failure,
                sessionId: sessionId
            )
            return false
        }
        lastError = nil
        return true
    }

    /// Fork it on the Mac: the same conversation again as a new session beside this one, holding its deliverables
    /// (daemon `forkLiveSession`). Nil when it's started, else what went wrong. Waits as long as a restart does, since a
    /// fork opens a Terminal window on the Mac.
    func forkSession(sessionId: String) async -> String? {
        guard !sessionId.isEmpty,
              let reply = await postControlRaw([
                  "kind": "session-fork",
                  "sessionId": sessionId,
              ], within: .seconds(70)) else {
            let failure = "The Mac didn't confirm the fork."
            lastError = failure
            _ = await reportAppError(operation: "session-fork", message: failure, sessionId: sessionId)
            return failure
        }
        if reply["kind"] as? String == "session-error" {
            let failure = (reply["error"] as? String) ?? "The Mac couldn't fork it."
            lastError = failure
            _ = await reportAppError(operation: "session-fork", message: failure, sessionId: sessionId)
            return failure
        }
        guard reply["kind"] as? String == "session-forked" else {
            let failure = "The Mac didn't confirm the fork."
            lastError = failure
            return failure
        }
        lastError = nil
        return nil
    }

    /// Failures observed only on the phone need durable evidence on the Mac.
    /// Reporting stays best effort and non-recursive because an unavailable
    /// channel is already represented by the phone's connection journal.
    @discardableResult
    func reportAppError(operation: String, message: String, sessionId: String? = nil) async -> Bool {
        var snapshot: [String: Any] = [
            "connected": isConnected,
            "pairedHost": pairedHost,
        ]
        if let state {
            snapshot["publishedAt"] = state.ts
            snapshot["liveState"] = state.live.state
            snapshot["mode"] = ["paused": state.mode.paused, "holding": state.mode.holding]
            snapshot["rowCount"] = state.rows.count
            if let sessionId,
               let row = state.rows.first(where: { $0.id == sessionId }) {
                var rowState: [String: Any] = [
                    "id": row.id,
                    "label": row.label,
                    "status": row.status,
                    "paused": row.paused,
                ]
                if let backend = row.backend { rowState["backend"] = backend }
                if let live = row.live { rowState["live"] = live }
                snapshot["row"] = rowState
            }
        }
        var control: [String: Any] = [
            "kind": "app-error",
            "source": "ios",
            "operation": operation,
            "message": message,
            "at": Date().timeIntervalSince1970 * 1000,
            "state": snapshot,
        ]
        if let sessionId { control["sessionId"] = sessionId }
        guard let reply = await postControlRaw(control) else { return false }
        return reply["kind"] as? String == "app-error-ack"
    }

    /// What `openLink` does with a tapped URL, decided in one Foundation-only
    /// place so the phone's UIKit call and its test agree on it — the same
    /// reason `MacLocalPage` lives apart from the view that uses it.
    enum LinkRoute: Equatable {
        /// No scheme at all: not a link `openLink` or iOS can act on.
        case invalid
        /// A file on the Mac (`.path`), which `/file` will serve only if it is
        /// currently published — `onFile` is the caller's chance to find out.
        case file(String)
        /// Everything else goes to iOS's own door.
        case open
        /// An Atlas page, by path: a wiki link in a page or a reply (`AtlasLink`, `atlas:<path>`). conch keeps its copies
        /// of Atlas pages on the Mac, and iOS has nothing to open the address with.
        case atlas(String)

        /// A path with no scheme is a Mac file too: a Markdown link's destination is usually written bare
        /// (`/Users/…/My%20Page.html`, `output/guide.md`), as the Mac reads them (`LinkTarget`). An absolute one is
        /// taken as written, since the Mac serves a file only under the exact path it was published at. One that
        /// isn't absolute is read against `cwd`, the folder its session runs in, and is no link without one. A `~`
        /// path names a home this phone doesn't know, and `//host/…` is a web address with its scheme left off.
        static func decide(_ url: URL, cwd: String? = nil) -> LinkRoute {
            guard let scheme = url.scheme else {
                let path = url.path
                guard url.host == nil, !path.isEmpty, !path.hasPrefix("~") else { return .invalid }
                if path.hasPrefix("/") { return .file(path) }
                guard let cwd, cwd.hasPrefix("/") else { return .invalid }
                return .file(URL(fileURLWithPath: cwd + "/" + path).standardizedFileURL.path)
            }
            if scheme.lowercased() == "atlas" {
                let address = String(url.absoluteString.dropFirst(scheme.count + 1))
                let page = (address.removingPercentEncoding ?? address).split(separator: "#", maxSplits: 1).first.map(String.init) ?? ""
                return .atlas(page.replacingOccurrences(of: #"\.(md|markdown)$"#, with: "", options: [.regularExpression, .caseInsensitive]))
            }
            return url.isFileURL ? .file(url.path) : .open
        }
    }

    /// One door for every link the phone opens (A13): the conversation, a
    /// rendered deliverable, the Settings button. A file path used to be
    /// refused outright — "the phone cannot open" a Mac file was true before
    /// `/file` and `downloadFile` existed; now it can, PROVIDED the path is
    /// something conch is currently publishing (the exact-set check the
    /// bridge enforces, never arbitrary access). `onFile` hands a caller that
    /// can show one (`DeliverableSheet`, reused, not a second renderer) the
    /// Mac path; a caller that can't (or a path that turns out unpublished,
    /// which `downloadFile`'s own 403 handling says honestly) falls back to
    /// `onFailure`. Either failure goes back to where the tap happened and to
    /// the Mac's errors.jsonl as `open-link`.
    func openLink(_ url: URL, sessionId: String?, onFile: (@MainActor (String) -> Void)? = nil, onFailure: @escaping @MainActor (String) -> Void) {
        func fail(_ message: String) {
            onFailure(message)
            Task { await reportAppError(operation: "open-link", message: message, sessionId: sessionId) }
        }
        let cwd = sessionId.flatMap { id in state?.rows.first { $0.id == id }?.cwd }
        switch LinkRoute.decide(url, cwd: cwd) {
        case .invalid:
            fail("iPhone couldn't open \(url.absoluteString).")
        case let .file(path):
            guard let onFile else {
                fail("That's a file on your Mac. Tap it in the conversation or a review to see it here.")
                return
            }
            onFile(path)
        case .open:
            UIApplication.shared.open(url) { opened in
                if !opened { fail("iPhone couldn't open \(url.absoluteString)") }
            }
        case let .atlas(page):
            fail("\(page) is an Atlas page. conch keeps its copies of those on your Mac: open it there.")
        }
    }

    /// The same door with no Mac yet to tell: an unpaired phone opening its own Settings for the camera. A failure is
    /// still said, on the phone.
    static func openUnpaired(_ url: URL, onFailure: @escaping @MainActor (String) -> Void) {
        UIApplication.shared.open(url) { opened in
            if !opened { Task { @MainActor in onFailure("iPhone couldn't open \(url.absoluteString)") } }
        }
    }

    /// Hide or restore one ledger row through the daemon's shared session
    /// command contract. The enum keeps arbitrary commands off this convenience
    /// path, and the echoed id/action prevents a mismatched response from being
    /// mistaken for confirmation.
    func send(sessionCommand command: SessionCommand, sessionId: String, review: String? = nil, artifact: String? = nil) async -> Bool {
        guard !sessionId.isEmpty,
              let reply = await postControlRaw([
                  "kind": "session-command",
                  "sessionId": sessionId,
                  "command": command.rawValue,
              ].merging(review.map { ["review": $0] } ?? artifact.map { ["artifact": $0] } ?? [:]) { current, _ in current }) else {
            lastError = "Couldn't reach your Mac."
            _ = await reportAppError(
                operation: "session-\(command.rawValue)",
                message: lastError ?? "The session command failed.",
                sessionId: sessionId
            )
            return false
        }
        if let error = reply["error"] as? String {
            lastError = error
            _ = await reportAppError(
                operation: "session-\(command.rawValue)",
                message: error,
                sessionId: sessionId
            )
            return false
        }
        guard reply["kind"] as? String == "session-ack",
              reply["sessionId"] as? String == sessionId,
              reply["command"] as? String == command.rawValue else {
            lastError = "The Mac sent something unexpected."
            _ = await reportAppError(
                operation: "session-\(command.rawValue)",
                message: lastError ?? "The session acknowledgement was invalid.",
                sessionId: sessionId
            )
            return false
        }
        lastError = nil
        return true
    }

    /// The phone asks its paired Mac to open the existing host, never opens a desktop link locally.
    func openSessionLocation(_ row: PublishedState.Row) async -> String? {
        guard let location = row.location else { return "This session has no app or terminal to open." }
        if location == .terminal { return await openAgentTerminal(sessionId: row.id) }
        let failure: String?
        if let reply = await postControlRaw(["kind": "session-open-app", "sessionId": row.id]) {
            if reply["kind"] as? String == "session-open-app", reply["sessionId"] as? String == row.id {
                failure = reply["opened"] as? Bool == true ? nil
                    : (reply["reason"] as? String ?? "Couldn't open this chat in Codex on your Mac.")
            } else {
                failure = reply["error"] as? String ?? "The Mac sent something unexpected."
            }
        } else {
            failure = "Couldn't reach your Mac."
        }
        if let failure {
            Task { await reportAppError(operation: "session-open-app", message: failure, sessionId: row.id) }
        }
        return failure
    }

    /// Focus the session's existing terminal on the Mac. Nil means it was focused;
    /// otherwise return the reason to the button, rather than a passive reveal ack.
    func openAgentTerminal(sessionId: String) async -> String? {
        let failure: String?
        if !sessionId.isEmpty, let reply = await postControlRaw([
            "kind": "terminal-focus", "sessionId": sessionId,
        ]) {
            if reply["kind"] as? String == "terminal-focus",
               reply["sessionId"] as? String == sessionId {
                failure = reply["focused"] as? Bool == true ? nil
                    : (reply["reason"] as? String ?? "The Mac couldn't bring that terminal forward.")
            } else {
                failure = reply["error"] as? String ?? "The Mac sent something unexpected."
            }
        } else {
            failure = "Couldn't reach your Mac."
        }
        if let failure {
            Task { await reportAppError(operation: "terminal-focus", message: failure, sessionId: sessionId) }
        }
        return failure
    }

    /// Change a session's model and/or effort for that session only: a session command like the
    /// others, which the Mac's daemon carries out by driving the agent's own picker
    /// (src/session-settings.ts). How it went arrives on the row (`settings.change`); false here
    /// only when the Mac refused it or couldn't be reached, with why in `lastError`.
    func setSessionSettings(sessionId: String, pick: SessionSettingsPick) async -> Bool {
        var message: [String: Any] = ["kind": "session-command", "sessionId": sessionId, "command": "set-settings"]
        if let model = pick.model { message["model"] = model }
        if let effort = pick.effort { message["effort"] = effort }
        guard !sessionId.isEmpty, pick.model != nil || pick.effort != nil,
              let reply = await postControlRaw(message) else {
            lastError = "Couldn't reach your Mac."
            return false
        }
        if let error = reply["error"] as? String {
            lastError = error
            _ = await reportAppError(operation: "session-set-settings", message: error, sessionId: sessionId)
            return false
        }
        guard reply["kind"] as? String == "session-ack", reply["sessionId"] as? String == sessionId,
              reply["command"] as? String == "set-settings" else {
            lastError = "The Mac sent something unexpected."
            return false
        }
        lastError = reply["changed"] as? Bool == false ? "That session has no terminal on the Mac to change it in." : nil
        return reply["changed"] as? Bool != false
    }

    /// Give a session the name you use for it, as the Mac's Rename does: the daemon keeps the
    /// label, and Claude Code's own follows. False with why in `lastError`.
    func renameSession(sessionId: String, label: String) async -> Bool {
        let name = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sessionId.isEmpty, !name.isEmpty else {
            lastError = "A session needs a name."
            return false
        }
        guard let reply = await postControlRaw([
            "kind": "session-command", "sessionId": sessionId, "command": "rename", "label": name,
        ]) else {
            lastError = "Couldn't reach your Mac."
            return false
        }
        if let error = reply["error"] as? String {
            lastError = error
            _ = await reportAppError(operation: "session-rename", message: error, sessionId: sessionId)
            return false
        }
        guard reply["kind"] as? String == "session-ack", reply["sessionId"] as? String == sessionId,
              reply["command"] as? String == "rename" else {
            lastError = "The Mac sent something unexpected."
            return false
        }
        lastError = nil
        return true
    }

    /// Close a session cleanly and resume the same conversation, with the flags it was started
    /// with, in a new window (the Mac's Restart session…). `notCarriedOver` names any flag the
    /// restart could not replay. Nil on failure, with why in `lastError`.
    func restartSession(sessionId: String) async -> [String]? {
        guard !sessionId.isEmpty,
              // Past the Mac's 55 s bound on a restart: a close, then a new window.
              let reply = await postControlRaw(["kind": "session-close", "sessionId": sessionId, "restart": true], within: .seconds(70)) else {
            lastError = "Couldn't reach your Mac."
            _ = await reportAppError(operation: "session-restart", message: lastError ?? "", sessionId: sessionId)
            return nil
        }
        if let failure = reply["error"] as? String {
            lastError = failure
            _ = await reportAppError(operation: "session-restart", message: failure, sessionId: sessionId)
            return nil
        }
        guard reply["kind"] as? String == "session-closed", reply["sessionId"] as? String == sessionId else {
            lastError = "The Mac didn't confirm the restart."
            _ = await reportAppError(operation: "session-restart", message: lastError ?? "", sessionId: sessionId)
            return nil
        }
        lastError = nil
        return reply["notCarriedOver"] as? [String] ?? []
    }

    /// What a session carries (plugins, skills, MCP servers and their tools) and which binary it
    /// runs, read fresh each time as the Mac's inspector does. Nil when the Mac couldn't say.
    func capabilities(backend: String, cwd: String, sessionId: String?) async -> (inventory: AgentCapabilities, install: AgentInstall?)? {
        var message: [String: Any] = ["kind": "agent-capabilities", "backend": backend, "cwd": cwd]
        if let sessionId { message["sessionId"] = sessionId }
        guard let reply = await postControlRaw(message),
              let data = try? JSONSerialization.data(withJSONObject: reply),
              let decoded = try? JSONDecoder().decode(CapabilitiesReply.self, from: data),
              let inventory = decoded.inventory
        else {
            _ = await reportAppError(operation: "agent-capabilities", message: "Could not read session capabilities", sessionId: sessionId)
            return nil
        }
        return (inventory, decoded.install)
    }

    private struct CapabilitiesReply: Decodable {
        let inventory: AgentCapabilities?
        let install: AgentInstall?
    }

    /// A plugin or MCP server switched for the NEXT session, in the agent's own file (the Mac's
    /// inspector toggle). `preview` answers with the diff and writes nothing; an apply carries the
    /// preview's hash, so a file that moved in between is refused rather than overwritten.
    struct ConfigTogglePlan: Equatable {
        let file: String
        let diff: String
        let beforeHash: String
        let applied: Bool
    }

    enum ConfigToggleOutcome: Equatable {
        case plan(ConfigTogglePlan)
        case refused(String)
        /// Only the Mac app writes the switch (the daemon's `mac-only` refusal).
        case macOnly
    }

    func toggleCapability(
        agent: String, scope: String, projectDir: String?, capability: String, id: String,
        enabled: Bool, preview: Bool, expectBeforeHash: String?
    ) async -> ConfigToggleOutcome {
        var message: [String: Any] = [
            "kind": "config-toggle", "agent": agent, "scope": scope, "capability": capability,
            "id": id, "enabled": enabled, "preview": preview,
        ]
        if let projectDir { message["projectDir"] = projectDir }
        if let expectBeforeHash { message["expectBeforeHash"] = expectBeforeHash }
        guard let reply = await postControlRaw(message) else { return .refused("Couldn't reach your Mac.") }
        if reply["code"] as? String == "mac-only" { return .macOnly }
        if let error = reply["error"] as? String { return .refused(error) }
        guard reply["kind"] as? String == "config-toggle",
              let file = reply["file"] as? String, let diff = reply["diff"] as? String,
              let beforeHash = reply["beforeHash"] as? String
        else { return .refused("The Mac sent something unexpected.") }
        return .plan(ConfigTogglePlan(file: file, diff: diff, beforeHash: beforeHash, applied: reply["applied"] as? Bool == true))
    }

    /// The accounts on the Mac, as Settings ▸ Providers there: `list`, `usage` (read every
    /// account's usage again), `refresh` (check one connection), `login` (open its sign-in in
    /// Terminal on the Mac), `add` (a new profile, then sign in), `remove`, and Codex's `cloud`.
    struct ProviderAccounts: Equatable {
        var catalog: StartAccountCatalog
        var createdAccountId: String?
        var loginOpened = false

        static func == (left: Self, right: Self) -> Bool {
            left.catalog.accounts.map(\.id) == right.catalog.accounts.map(\.id)
                && left.catalog.accounts.map(\.status) == right.catalog.accounts.map(\.status)
                && left.createdAccountId == right.createdAccountId && left.loginOpened == right.loginOpened
        }
    }

    func providerAccounts(_ provider: AgentBackend, action: String, id: String? = nil, label: String? = nil) async -> ProviderAccounts? {
        let kind = provider == .codex ? "codex-accounts" : "claude-accounts"
        var message: [String: Any] = ["kind": kind, "action": action]
        if let id { message["id"] = id }
        if let label { message["label"] = label }
        guard let reply = await postControlRaw(message) else {
            lastError = "Couldn't reach your Mac."
            return nil
        }
        if let error = reply["error"] as? String {
            lastError = error
            _ = await reportAppError(operation: "\(kind)-\(action)", message: error)
            return nil
        }
        guard reply["kind"] as? String == kind,
              let data = try? JSONSerialization.data(withJSONObject: reply),
              let catalog = try? JSONDecoder().decode(StartAccountCatalog.self, from: data)
        else {
            lastError = "The Mac sent something unexpected."
            return nil
        }
        lastError = nil
        return ProviderAccounts(
            catalog: catalog,
            createdAccountId: reply["createdAccountId"] as? String,
            loginOpened: reply["loginOpened"] as? Bool == true || reply["cloudOpened"] as? Bool == true
        )
    }

    private func post(control message: [String: Any]) async -> Bool {
        guard let body = try? JSONSerialization.data(withJSONObject: message) else {
            lastError = "The phone couldn't encode that request."
            return false
        }
        do {
            let response = try await perform(authorizedRequest(
                method: "POST",
                path: "/control",
                body: body
            ))
            guard response.status == 200 else {
                lastError = "The Mac returned HTTP \(response.status)."
                return false
            }
            // Turn-event success is an empty daemon reply. A scoped inject can
            // instead return session-error; do not tell TalkController to erase
            // the user's words when the daemon rejected the target.
            if !response.body.isEmpty,
               let decoded = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any],
               decoded["error"] != nil {
                lastError = decoded["error"] as? String
                return false
            }
            lastError = nil
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    enum SettingsResult {
        /// The settings, and what the daemon says only the Mac changes (settings and requests alike).
        case loaded([ConchSetting], access: PhoneSettingsAccess)
        case failed(String)
    }

    enum SettingMutationResult {
        case applied
        case refused(code: String?, message: String)
        case unavailable
    }

    /// The daemon's own settings registry, over the control channel the Mac
    /// and terminal already use. The phone renders it; it never redefines it.
    func fetchSettings() async -> SettingsResult {
        guard let reply = await postControlRaw(["kind": "get-config"]) else {
            return .failed("Couldn't reach your Mac.")
        }
        guard let snapshot = reply["snapshot"] as? [String: Any] else {
            return .failed((reply["error"] as? String) ?? "The Mac sent something unexpected.")
        }
        return .loaded(snapshot.compactMap(ConchSetting.init(key:raw:)), access: PhoneSettingsAccess(
            macOnlySettings: reply["macOnlySettings"] as? [String] ?? [],
            macOnlyRequests: reply["macOnlyRequests"] as? [String] ?? []
        ))
    }

    func setSetting(key: String, value: ConchSettingValue) async -> SettingMutationResult {
        let wire: Any
        switch value {
        case let .bool(on): wire = on
        case let .number(number): wire = number
        case let .string(text): wire = text
        }
        let reply = await postControlRaw(["kind": "set-config", "key": key, "value": wire])
        // The daemon acks with the resolved setting; an error carries `error`.
        return settingMutationResult(reply)
    }

    /// Back to the default: the saved value is removed, as the Mac's reset arrow does.
    /// Bring back the sessions the Mac held after a restart, or let them go (src/restart-recovery.ts).
    func restoreSessions(accept: Bool) async -> Bool {
        await post(control: ["kind": "restore-sessions", "accept": accept])
    }

    /// The notice that sessions came back after the Mac restarted has been read.
    func dismissRestored() async -> Bool {
        await post(control: ["kind": "restore-dismissed"])
    }

    func resetSetting(key: String) async -> SettingMutationResult {
        let reply = await postControlRaw(["kind": "unset-config", "key": key])
        return settingMutationResult(reply)
    }

    private func settingMutationResult(_ reply: [String: Any]?) -> SettingMutationResult {
        guard let reply else { return .unavailable }
        if let error = reply["error"] as? String {
            return .refused(code: reply["code"] as? String, message: error)
        }
        return reply["kind"] as? String == "config-ack" ? .applied : .unavailable
    }

    func accountTools(_ request: AccountToolsRequest) async throws -> Data {
        let data = try JSONEncoder().encode(request)
        guard let message = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let reply = await postControlRaw(message) else {
            throw NSError(domain: "ConchTools", code: 1, userInfo: [NSLocalizedDescriptionKey: "Could not reach your Mac."])
        }
        return try JSONSerialization.data(withJSONObject: reply)
    }

    func userRouteAction(_ kind: String, item: String, to: String) async -> ChiefRouteActionResult {
        guard let reply = await postControlRaw(["kind": kind, "item": item, "to": to]) else {
            return .init(message: "Could not reach your Mac. Check the item before trying again.")
        }
        if reply["kind"] as? String == "chief-route-ok" { return .init(message: reply["notTold"] as? String) }
        return .init(code: reply["code"] as? String, message: reply["error"] as? String ?? "The route could not be changed.")
    }

    func approveChiefItem(_ item: String, review: String) async -> ChiefRouteActionResult {
        guard let reply = await postControlRaw(["kind": "chief-item-approve", "item": item, "review": review]) else {
            return .init(message: "Could not reach your Mac. Check the item before trying again.")
        }
        if reply["kind"] as? String == "chief-route-ok" { return .init(message: (reply["unchecked"] ?? reply["notTold"]) as? String) }
        return .init(code: reply["code"] as? String, message: reply["error"] as? String ?? "The item could not be approved.")
    }

    private func postControlRaw(_ message: [String: Any], within limit: Duration = .seconds(30)) async -> [String: Any]? {
        guard let body = try? JSONSerialization.data(withJSONObject: message),
              let response = try? await perform(authorizedRequest(
                method: "POST",
                path: "/control",
                body: body
              ), within: limit),
              response.status == 200 else { return nil }
        return (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
    }

    /// Any session's latest reply, fetched on demand.
    ///
    /// Published state carries only the LAST turn's reply, so every other
    /// session rendered "No reply yet" — and a daemon restart made them all
    /// render it. The Mac app reads transcripts itself; the phone asks.
    func fetchReply(sessionId: String) async -> String? {
        var components = URLComponents()
        components.path = "/reply"
        components.queryItems = [URLQueryItem(name: "session", value: sessionId)]
        guard let path = components.string,
              let response = try? await perform(authorizedRequest(method: "GET", path: path)),
              response.status == 200,
              let body = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any],
              let markdown = body["markdown"] as? String,
              !markdown.isEmpty else {
            return nil
        }
        return markdown
    }

    /// What a history read came back with.
    enum HistoryOutcome {
        /// The Mac answered. The body is the daemon's own JSON — a page, a body
        /// chunk, the off reply, or an error — which the reader decodes.
        case reply(Data)
        /// Nothing came back to decode.
        case unreachable(String)
    }

    /// One recorded-history read (`docs/records-paging.md`), over the phone's own
    /// authenticated routes.
    ///
    /// The SAME path every other command takes: LAN or relay is the pairing's
    /// business, not this call's. The daemon answers a refused read with a JSON
    /// `history-error` under a non-200 status, so the body is decoded whenever
    /// there is one — only an empty answer is "couldn't reach your Mac".
    func readHistory(path: String, request: some Encodable) async -> HistoryOutcome {
        guard let body = try? JSONEncoder().encode(request) else {
            return .unreachable("The phone couldn't encode that history request.")
        }
        do {
            // Longer than a LAN read needs and shorter than a stuck one: a history
            // read is a SQLite query behind a worker, plus a relay round trip.
            let response = try await perform(
                authorizedRequest(method: "POST", path: path, body: body),
                within: .seconds(15)
            )
            guard !response.body.isEmpty else {
                return .unreachable("Your Mac didn't answer that history read.")
            }
            return .reply(response.body)
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }

    /// Materialize a currently-scoped local deliverable for either transport.
    /// Relay files are decrypted chunk-by-chunk to a temporary file; LAN files
    /// use URLSession's disk-backed download path. Neither is assembled in RAM.
    ///
    /// A 403 means one thing on this route — the bridge's `/file` rule refused
    /// a path conch isn't sending the phone — so it gets its own honest reason
    /// (`fileFailure`) instead of "The Mac returned HTTP 403.", which reads as
    /// a server bug rather than the deliberate refusal it is.
    func downloadFile(path: String) async -> URL? {
        do {
            return try await fetchFile(path: path)
        } catch {
            lastError = Self.fileFailure(error)
            return nil
        }
    }

    /// Every `/file` read, a page's hundredth image as much as the deliverable
    /// itself. Throws instead of setting `lastError`: a page's missing favicon
    /// is not an error for the whole app to show.
    ///
    /// The token goes in the Authorization header, attached here. A page
    /// rendered from these files (`ConchPageSchemeHandler`) only ever sees its
    /// own `conch-page://` addresses, so its JavaScript cannot read the token.
    func fetchFile(path: String) async throws -> URL {
        let authorized = authorizedRequest(method: "GET", path: Self.route("/file", ["path": path]))
        // The version this phone already holds, if any: unchanged, the Mac answers 304 and nothing
        // crosses. A reload, a reopened review and every conversation picture scrolled back into
        // view each read the whole file again.
        let held = FileCache.version(of: path)
        let request = held.map {
            BridgeRequest(method: "GET", path: authorized.path, headers: authorized.headers + [["if-none-match", $0]])
        } ?? authorized
        do {
            let download = try await gatedDownload(request)
            if let version = download.header(named: "etag") { FileCache.keep(download.file, version: version, for: path) }
            return download.file
        } catch BridgeTransportError.httpStatus(304) where held != nil {
            if let copy = try? FileCache.copy(of: path) { return copy }
            // Let go of while this read was out (`FileCache.trim`): the whole file again, asked for with no version.
            FileCache.drop(path)
            return try await fetchFile(path: path)
        }
    }

    /// Ask the Mac for a snapshot of a held deliverable the phone can't draw (`/preview`). Nil once
    /// it is taken, when it arrives on the review with the next state; else why not, in the Mac's
    /// words ("more than one Simulator is running…", "a snapshot was just taken…").
    func requestPreview(sessionId: String, review: String) async -> String? {
        guard let body = try? JSONSerialization.data(withJSONObject: ["session": sessionId, "review": review]) else {
            return "The phone couldn't ask for that."
        }
        do {
            let response = try await perform(authorizedRequest(method: "POST", path: "/preview", body: body), within: .seconds(30))
            if response.status == 200 { return nil }
            let said = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
            return said?["error"] as? String ?? "The Mac returned HTTP \(response.status)."
        } catch {
            return error.localizedDescription
        }
    }

    /// One read from a dev server a held review names, on the Mac's own localhost (`/dev`): `path`
    /// is the page's path and query as the page asked. Headers and all, since only the server can
    /// say what a route like `/src/main.tsx` is. Never cached: a dev page changes as it is worked on.
    func fetchDev(review: String, path: String) async throws -> BridgeDownload {
        try await gatedDownload(authorizedRequest(method: "GET", path: Self.route("/dev", ["review": review, "path": path])))
    }

    private func gatedDownload(_ request: BridgeRequest) async throws -> BridgeDownload {
        await Self.fileReads.enter()
        do {
            let download = try await transport.download(request)
            await Self.fileReads.leave()
            return download
        } catch {
            await Self.fileReads.leave()
            throw error
        }
    }

    /// A route with its query values encoded whole. URLComponents leaves `&`, `=`, `?` and `+`
    /// alone in a value, and the Mac reads those as a separator, another item and a space: a file
    /// named "Q&A.md" was asked for as "Q", and a dev page's "?tab=2&x=1" lost its second half.
    nonisolated static func route(_ path: String, _ items: KeyValuePairs<String, String>) -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~/")
        return path + "?" + items.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&")
    }

    /// Six file reads at a time; the rest wait here, on the phone. A page with
    /// two hundred pictures asked for them all at once, and the relay holds at
    /// most 128 requests before it refuses the next ("Too many relay requests
    /// are already waiting"), so the page came back with holes in it.
    private static let fileReads = FileReadGate(slots: 6)

    /// What to say when a page on the Mac's own dev server won't come (`/dev`'s refusals).
    /// A dev page whose server has stopped: the one failure the sheet can do something about.
    nonisolated static let devServerStopped =
        "Nothing is running on that port on your Mac any more. Ask the session to start its dev server again."

    nonisolated static func devFailure(_ error: Error) -> String {
        switch error {
        case BridgeTransportError.httpStatus(403):
            "conch opens a Mac dev server here only while it belongs to the session that published it, "
                + "and this one doesn't: another session or program is running it now."
        case BridgeTransportError.httpStatus(503):
            devServerStopped
        case BridgeTransportError.httpStatus(502):
            "The dev server on your Mac didn't answer, or sent the page somewhere off your Mac."
        case BridgeTransportError.httpStatus(404):
            "The dev server has no page at that address."
        default:
            error.localizedDescription
        }
    }

    /// What to say when a Mac file won't come: what happened, and why.
    nonisolated static func fileFailure(_ error: Error) -> String {
        switch error {
        case BridgeTransportError.httpStatus(403):
            "conch only sends your phone what a session published, from its own folder or a temp folder, "
                + "and this file isn't one of those. Ask the session to publish it."
        case BridgeTransportError.httpStatus(404):
            "It isn't on your Mac any more."
        default:
            error.localizedDescription
        }
    }

    private func authorizedRequest(method: String, path: String, body: Data = Data()) -> BridgeRequest {
        BridgeRequest(
            method: method,
            path: path,
            headers: ["authorization": "Bearer \(pairing.bearer)"],
            body: body
        )
    }
}

/// Mac files this phone has read, by path, with the version the Mac gave each
/// (its `etag`, from size and mtime). Foundation and CryptoKit only, so the bun
/// test runs it under `swift`.
enum FileCache {
    static var folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("conch-files", isDirectory: true)
    /// Past this a file is read again each time rather than kept: a video is
    /// not worth the phone's disk.
    static let maxBytes = 16 * 1024 * 1024
    /// All of them together. Every Mac file the phone read stayed until the
    /// next pairing; past this, the ones kept or used longest ago go (`trim`).
    static var totalBytes = 64 * 1024 * 1024

    private static func entry(_ path: String) -> URL {
        folder.appendingPathComponent(SHA256.hash(data: Data(path.utf8)).map { String(format: "%02x", $0) }.joined())
    }

    private static func versionFile(_ path: String) -> URL { entry(path).appendingPathExtension("etag") }

    /// The version this phone holds of `path`, if it holds one.
    static func version(of path: String) -> String? {
        try? String(contentsOf: versionFile(path), encoding: .utf8)
    }

    /// Keep `file` as `path` at `version`. The version is written last, so a
    /// copy that failed is never claimed.
    static func keep(_ file: URL, version: String, for path: String) {
        guard let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= maxBytes else { return }
        let kept = entry(path)
        try? FileManager.default.removeItem(at: versionFile(path))
        try? FileManager.default.removeItem(at: kept)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        guard (try? FileManager.default.copyItem(at: file, to: kept)) != nil else { return }
        // Work from the Mac: readable only while the phone is unlocked, like the saved state.
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: kept.path)
        // When it was kept, not when the Mac wrote it, which a copy carries: what `trim` goes by.
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: kept.path)
        try? version.write(to: versionFile(path), atomically: true, encoding: .utf8)
        trim()
    }

    /// A copy of what this phone holds, for a caller that deletes what it is handed.
    static func copy(of path: String) throws -> URL {
        let copy = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathExtension((path as NSString).pathExtension)
        try FileManager.default.copyItem(at: entry(path), to: copy)
        // Used again: the last to go.
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: entry(path).path)
        return copy
    }

    /// Let go of `path`: its version first, so a version is never held without its file.
    static func drop(_ path: String) {
        try? FileManager.default.removeItem(at: versionFile(path))
        try? FileManager.default.removeItem(at: entry(path))
    }

    /// Down to `totalBytes`, the files kept or used longest ago first, each with its version.
    static func trim() {
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys)) else { return }
        let newestFirst = files.filter { $0.pathExtension != "etag" }
            .compactMap { file -> (file: URL, bytes: Int, at: Date)? in
                guard let values = try? file.resourceValues(forKeys: keys), let bytes = values.fileSize, let at = values.contentModificationDate else { return nil }
                return (file, bytes, at)
            }
            .sorted { $0.at > $1.at }
        var total = 0
        for one in newestFirst {
            total += one.bytes
            guard total > totalBytes else { continue }
            try? FileManager.default.removeItem(at: one.file.appendingPathExtension("etag"))
            try? FileManager.default.removeItem(at: one.file)
        }
    }

    /// With the pairing: another Mac's files are not this one's.
    static func forget() {
        try? FileManager.default.removeItem(at: folder)
    }
}

/// A counting gate: `enter` waits while every slot is taken, `leave` hands a
/// slot to the longest waiter.
actor FileReadGate {
    private var free: Int
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(slots: Int) { free = slots }

    func enter() async {
        if free > 0 {
            free -= 1
            return
        }
        await withCheckedContinuation { waiting.append($0) }
    }

    func leave() {
        if waiting.isEmpty { free += 1 } else { waiting.removeFirst().resume() }
    }
}

enum PairingProbeResult {
    case ok
    case badCode
    case unreachable(String)
}

/// Redeem a short pairing code for the real token.
///
/// A 32-character token is a fine secret and a terrible thing to type on a
/// phone. `conch pair` prints six digits instead, alive for two minutes and
/// good once; this trades them for the long-lived token, which the user never
/// sees or types.
enum RedeemResult {
    case token(String)
    case failed(String)
}

func redeemPairingCode(host: String, code: String) async -> RedeemResult {
    guard let base = URL(string: "http://\(host)") else {
        return .failed("That host doesn't look right.")
    }
    var request = URLRequest(url: base.appendingPathComponent("pair"))
    request.httpMethod = "POST"
    request.httpBody = try? JSONSerialization.data(withJSONObject: ["code": code])
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.timeoutInterval = 6
    do {
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        if status == 200, let token = body?["token"] as? String {
            return .token(token)
        }
        return .failed(
            (body?["error"] as? String)
                ?? "That code didn't work — run conch pair again for a fresh one."
        )
    } catch {
        return .failed("Couldn't reach \(host) — same Wi-Fi as the Mac?")
    }
}

/// One authenticated GET /state with the typed credentials, BEFORE anything is
/// saved. Committing blind meant a typo'd host and a wrong code looked
/// identical: a keychain write and an endless "Looking for your Mac…".
func probePairing(_ pairing: BridgeClient.Pairing) async -> PairingProbeResult {
    guard case let .lan(host, token) = pairing,
          let base = URL(string: "http://\(host)") else {
        return .unreachable("That host doesn't look right.")
    }
    var request = URLRequest(url: base.appendingPathComponent("state"))
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = 5
    do {
        let (_, response) = try await URLSession.shared.data(for: request)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: return .ok
        case 401: return .badCode
        default: return .unreachable("The Mac answered, but not like conch — check the host.")
        }
    } catch {
        return .unreachable("Couldn't reach \(host) — same Wi-Fi as the Mac?")
    }
}

/// The pairing lives in the Keychain: the token reads session transcripts, so
/// it gets credential storage, not UserDefaults.
enum PairingStore {
    private static let service = "ai.blueprintstudio.conch.phone"
    private static let versionedAccount = "pairing-v2"

    private struct StoredPairing: Codable {
        let version: Int
        let kind: String
        let host: String?
        let token: String?
        let relay: RelayPairingPayload?

        init(_ pairing: BridgeClient.Pairing) {
            version = 2
            switch pairing {
            case let .lan(host, token):
                kind = "lan"
                self.host = host
                self.token = token
                relay = nil
            case let .relay(payload):
                kind = "relay"
                host = nil
                token = nil
                relay = payload
            }
        }

        var pairing: BridgeClient.Pairing? {
            guard version == 2 else { return nil }
            if kind == "lan", let host, let token { return .lan(host: host, token: token) }
            if kind == "relay", let relay { return .relay(relay) }
            return nil
        }
    }

    static func load() -> BridgeClient.Pairing? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnData as String: true,
            kSecReturnAttributes as String: true,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let existing = item as? [String: Any],
              let account = existing[kSecAttrAccount as String] as? String,
              let data = existing[kSecValueData as String] as? Data else {
            return nil
        }
        if account == versionedAccount,
           let stored = try? JSONDecoder().decode(StoredPairing.self, from: data) {
            return stored.pairing
        }
        // Legacy installs stored account=host and value=raw token. Loading it
        // remains side-effect free and selects the LAN transport exactly.
        guard let token = String(data: data, encoding: .utf8) else { return nil }
        return .lan(host: account, token: token)
    }

    /// One pairing per phone: this replaces whatever is stored. PairingView
    /// asks before it lets a different Mac in here.
    static func save(_ pairing: BridgeClient.Pairing) {
        guard let data = try? JSONEncoder().encode(StoredPairing(pairing)) else { return }
        delete()
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: versionedAccount,
            kSecValueData as String: data,
        ]
        SecItemAdd(add as CFDictionary, nil)
    }

    static func delete() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

#if DEBUG
/// A Mac that is only a file: the published-state JSON the daemon would send,
/// read from `-conchFixture <abs path>` so a headless simulator can render the
/// real UI without pairing (`scripts/ui-snapshot.sh ios`). It feeds the same
/// `onStateData` path the relay and LAN transports do, so the fixture goes
/// through the app's own decoder. DEBUG only: Release has no way in.
final class FixtureTransport: BridgeTransport, @unchecked Sendable {
    var onStateData: ((Data) -> Void)?
    var onConnectionChange: ((Bool, String?) -> Void)?
    private let url: URL
    /// The Mac refused this phone, through the same signal a LAN 401 raises.
    private let rejected: Bool
    /// What a recorded-history read should answer, or nil to answer nothing at all.
    /// Handed in rather than read here: this file holds the pairing secret, and
    /// nothing in it may touch defaults storage.
    private let history: String?

    init(url: URL, rejected: Bool = false, history: String? = nil) {
        self.url = url
        self.rejected = rejected
        self.history = history
    }

    func start() {
        if rejected {
            onConnectionChange?(false, BridgeTransportError.unauthorized.localizedDescription)
            return
        }
        guard let data = try? Data(contentsOf: url) else {
            onConnectionChange?(false, "Fixture unreadable: \(url.path)")
            return
        }
        onConnectionChange?(true, nil)
        onStateData?(data)
    }

    func stop() {}
    func reconnectNow() { start() }

    // ponytail: every command that is not a history read answers 404. A fixture
    // is read-only, and a missing /reply leaves the fixture's own conversation as
    // the truth.
    //
    // History is the exception because its states are the thing being
    // photographed: `-conchFixtureHistory loaded|partial|loading|off|error`
    // answers a recorded-history read the way a daemon in that state would.
    func request(_ request: BridgeRequest) async throws -> BridgeResponse {
        // The reads the Mac's panes are drawn from, so the phone's copies of them can be photographed:
        // what a session carries, the accounts, the settings. Reads only; anything else is still 404.
        if request.path == "/control",
           let body = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any],
           let read = Self.controlRead(body) {
            return Self.answer(read)
        }
        guard request.path.hasPrefix("/history/") else {
            return BridgeResponse(status: 404, headers: [], body: Data())
        }
        // No history state asked for: this session has nothing recorded above its live
        // window, which is a complete answer and not a failure. Saying it as an empty
        // page is what keeps every other fixture shot looking the way it always has —
        // an unanswered read would put "your Mac didn't answer" over all of them.
        guard let mode = history else {
            let payload = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any]
            if request.path == "/history/item" {
                return Self.answer(["kind": "history-error", "code": "item-not-found",
                                    "error": "That message isn't in the record."])
            }
            return Self.answer([
                "kind": "history-page",
                "session": payload?["session"] as? String ?? "",
                "items": [],
                "changeCursor": "change",
                "epoch": "fixture-epoch",
                "coverage": ["sources": 1, "statuses": ["complete": 1], "replayRequired": false,
                             "indexedBytes": 0, "observedBytes": 0, "branch": "all", "order": "timestamp-source"],
            ])
        }
        switch mode {
        case "off":
            return Self.answer(["kind": "history-off", "error": "history is off"])
        case "error":
            return Self.answer([
                "kind": "history-error",
                "code": "unavailable",
                "error": "conch's record store isn't running.",
            ])
        case "loading":
            // Never answers, so the reader stays in its loading state for the camera.
            try await Task.sleep(for: .seconds(600))
            return BridgeResponse(status: 404, headers: [], body: Data())
        default:
            break
        }
        let payload = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any]
        if request.path == "/history/item" {
            return Self.answer(Self.recordedBody(payload))
        }
        return Self.answer(recordedPage(payload, partial: mode == "partial"))
    }

    private static func controlRead(_ body: [String: Any]) -> [String: Any]? {
        func evidence(_ available: String) -> [String: Any] {
            let fact = { (state: String, detail: String) -> [String: Any] in ["state": state, "basis": "fixture", "detail": detail] }
            return ["configured": fact("yes", "in ~/.claude/settings.json"), "available": fact(available, available == "no" ? "switched off for this project" : ""),
                    "loaded": fact("unknown", "conch can't see inside a session it didn't start"), "observed": fact("unknown", "")]
        }
        func entity(_ id: String, _ kind: String, _ name: String, parent: String? = nil, available: String = "yes", facts: [String: Any]) -> [String: Any] {
            var out: [String: Any] = ["id": id, "kind": kind, "name": name, "displayName": name, "scope": "user", "sources": [],
                                      "evidence": evidence(available), "diagnostics": []]
            if let parent { out["parentId"] = parent }
            out[kind == "mcp-server" ? "mcpServer" : (kind == "mcp-tool" ? "mcpTool" : kind)] = facts
            return out
        }
        let skill: [String: Any] = ["path": "/s", "ownerPluginId": "review-kit@market", "visibility": "on", "userInvocable": true,
                                    "modelInvocable": true, "allowedTools": ["Read", "Grep"], "argumentHint": "path", "bytes": 2048]
        switch body["kind"] as? String {
        case "agent-capabilities":
            return ["kind": "agent-capabilities", "install": [
                "backend": "claude", "executable": "/opt/homebrew/bin/claude", "version": "2.1.250", "location": "homebrew-cask",
                "packageId": "claude-code", "behind": true, "newerVersion": "2.1.260", "restartToUpdate": true,
            ], "inventory": [
                "context": ["backend": "claude", "cwd": "/Users/you/Projects/conch",
                            "projectTrust": ["projectPath": "/Users/you/Projects/conch", "trusted": true, "basis": "fixture", "detail": ""]],
                "complete": true, "diagnostics": [],
                "entities": [
                    entity("mcp:figma", "mcp-server", "figma", available: "no", facts: [
                        "transport": "http", "url": "https://mcp.figma.com", "credentialSources": ["oauth"], "enabledForNextSession": false]),
                    entity("mcp:figma:get_design", "mcp-tool", "get_design_context", parent: "mcp:figma", facts: [
                        "serverName": "figma", "approvalMode": "ask", "manifestHint": false]),
                    entity("plugin:review-kit", "plugin", "review-kit", facts: [
                        "pluginId": "review-kit@market", "marketplace": "market", "version": "1.4.0", "installed": true,
                        "enabledForNextSession": true, "components": ["skills": 2, "mcpServers": 0, "hooks": true, "apps": false]]),
                    entity("skill:audit", "skill", "audit", facts: skill),
                ],
            ]]
        case "claude-accounts", "codex-accounts":
            let codex = body["kind"] as? String == "codex-accounts"
            let reset = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3 * 3600))
            let fetched = ISO8601DateFormatter().string(from: Date())
            return ["kind": body["kind"] as? String ?? "", "accounts": [
                ["id": "default", "label": "Default", "status": "signed-in", "email": codex ? "you@example.com" : "you@example.com", "subscription": codex ? "plus" : "max"],
                ["id": "work", "label": "Work", "status": codex ? "signed-out" : "signed-in", "email": codex ? nil : "you@work.example"].compactMapValues { $0 },
            ], "usage": ["accounts": [
                ["id": "default", "status": "ok", "fetchedAt": fetched, "lastGood": false, "windows": [
                    ["name": "5 hour", "pct": 42, "resetsAt": reset], ["name": "7 day", "pct": 18, "resetsAt": reset]]],
                ["id": "work", "status": "ok", "fetchedAt": fetched, "lastGood": false, "windows": [
                    ["name": "5 hour", "pct": 100, "resetsAt": reset]]],
            ]]]
        case "get-config":
            return ["kind": "config", "snapshot": [
                "read-full": ["kind": "boolean", "value": true, "source": "file", "help": "Read the whole reply aloud, not just its summary."],
                "voice-speed": ["kind": "number", "value": 1.1, "source": "default", "help": "How fast the natural voices speak.",
                                "bounds": ["min": 0.5, "max": 2]],
            ]]
        default:
            return nil
        }
    }

    private static func answer(_ payload: [String: Any]) -> BridgeResponse {
        BridgeResponse(
            status: 200,
            headers: [["content-type", "application/json"]],
            body: (try? JSONSerialization.data(withJSONObject: payload)) ?? Data()
        )
    }

    /// A body read back in two chunks, so the chunked reader is exercised rather
    /// than mimicked.
    private static func recordedBody(_ payload: [String: Any]?) -> [String: Any] {
        let item = payload?["item"] as? String ?? ""
        guard payload?["bodyCursor"] is String else {
            return ["kind": "history-item", "item": item, "revision": 1, "encoding": "text",
                    "content": "The whole of this recorded message, ", "nextBodyCursor": "1"]
        }
        return ["kind": "history-item", "item": item, "revision": 1, "encoding": "text",
                "content": "read back from the record store in two chunks."]
    }

    /// Two real pages of recorded items, built from the fixture's own conversation
    /// so the rows above the live window read like the session they belong to. The
    /// second page has no cursor, so paging terminates instead of spinning.
    private func recordedPage(_ payload: [String: Any]?, partial: Bool) -> [String: Any] {
        let session = payload?["session"] as? String ?? ""
        // A session the daemon no longer publishes a window for still has a record,
        // and that is the case worth photographing: an empty live window above a full
        // history. The fixture has no conversation for those sessions, so the recorded
        // page is built from a short one of its own rather than from nothing.
        let published = fixtureItems(session: session)
        let live = published.isEmpty ? Self.recordedOnly : published
        let base = Date().timeIntervalSince1970 * 1_000 - 3_600_000
        let all = live.enumerated().map { index, item -> [String: Any] in
            let kind = (item["kind"] as? String) ?? "assistant"
            let text = (item["text"] as? String) ?? ""
            let preview = String(text.prefix(240))
            return [
                "id": "rec-\(index)",
                "kind": kind == "tool" ? "tool_call" : "message",
                "role": kind == "user" ? "user" : "assistant",
                "nativeId": "rec-native-\(index)",
                "toolName": ((item["tool"] as? [String: Any])?["name"] as? String) ?? "tool",
                "at": base + Double(index) * 1_000,
                "revision": 1,
                "orderKey": "\(index)",
                "preview": preview.isEmpty ? "An earlier message in this session." : preview,
                // More behind the preview than the preview shows, so a row can
                // offer the rest of itself.
                "bodyBytes": max(preview.utf8.count + 64, text.utf8.count),
            ]
        }
        let half = max(1, all.count / 2)
        let older = (payload?["before"] as? String) != nil
        let items = older ? Array(all.prefix(half)) : Array(all.suffix(from: min(half, all.count)))
        var page: [String: Any] = [
            "kind": "history-page",
            "session": session,
            "items": items,
            "changeCursor": "change",
            "epoch": "fixture-epoch",
            "coverage": partial
                ? ["sources": 2, "statuses": ["complete": 1, "partial": 1], "replayRequired": false,
                   "indexedBytes": 400, "observedBytes": 1_000, "branch": "all", "order": "timestamp-source"]
                : ["sources": 1, "statuses": ["complete": 1], "replayRequired": false,
                   "indexedBytes": 1_000, "observedBytes": 1_000, "branch": "all", "order": "timestamp-source"],
        ]
        if !older { page["previousCursor"] = "older" }
        return page
    }

    /// What the record still holds for a session whose live window is empty.
    private static let recordedOnly: [[String: Any]] = [
        ["kind": "user", "text": "Walk the relay reconnect paths and tell me which one drops the socket."],
        ["kind": "tool", "text": "", "tool": ["name": "Grep"]],
        ["kind": "assistant", "text": "Three of them reconnect; only the backoff path closes the socket first."],
    ]

    private func fixtureItems(session: String) -> [[String: Any]] {
        guard let data = try? Data(contentsOf: url),
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let conversations = root["conversations"] as? [String: Any],
              let conversation = conversations[session] as? [String: Any],
              let items = conversation["items"] as? [[String: Any]] else { return [] }
        return items
    }

    /// A COPY: the deliverable sheet deletes whatever file it is handed.
    func download(_ request: BridgeRequest) async throws -> BridgeDownload {
        guard let path = URLComponents(string: "https://fixture.invalid\(request.path)")?
            .queryItems?.first(where: { $0.name == "path" })?.value else {
            throw BridgeTransportError.invalidRequest
        }
        let copy = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathExtension((path as NSString).pathExtension)
        try FileManager.default.copyItem(at: URL(fileURLWithPath: path), to: copy)
        return BridgeDownload(file: copy, headers: [])
    }
}
#endif
