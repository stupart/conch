import AppKit
import ConchDesign
import Security
import SwiftUI
import WebKit

/// The Workbench, conch's in-app browser: the Mac app's half (src/browser-workbench.ts is the daemon's). Each tab the
/// daemon publishes is a live web view here, made when the tab first appears and kept alive while it is in use, so
/// switching tabs never reloads a page and an agent can drive one nobody is looking at. Shown, a page sits in the
/// Workdesk (`WorkbenchPane`), where the user clicks and types in it directly: that is taking over. Not shown, it is
/// parked in a window of its own off every screen, still drawing, so a read or a screenshot sees it as it is.
///
/// A tab left alone sleeps (`Workbench.asleep`, `rest`): its page and its web process go, and the tab stays as it was,
/// in the strip and on the daemon's file, which is told nothing. Shown, or given an agent's command, it wakes (`wake`):
/// its page made again at its address on its profile's store, as on first sight, signed in as before, and the command
/// waits for it to load (`WorkbenchPage.woke`).
///
/// An agent's command comes the way a page capture does (`PageCaptureRequests`): named on the sessions file, acked at
/// once (the ack's reply carries what to type, which is never on the file), run against the page by `WorkbenchScript`,
/// and answered over the socket.
///
/// The user opens tabs too (`openTab`, the Workdesk's +), on a profile he picks while the tab is blank, and pauses agents
/// in one (`setPaused`), which refuses their commands there. While an agent's command runs he sees it: the tab and its
/// bar say Agent (`working`), its click or its field is marked on the page (`WorkbenchPage.mark`), and a tab he isn't
/// looking at gets a dot (`actedIn`), or comes forward when it may (`agentActivity`, `Workbench.follows`).
///
/// An agent asks him to act in a tab (`browser_ask`, the tab's `ask`): the tab says Needs you and takes the stage when
/// it may (`Workbench.summons`), and his Done there (`answer`) tells the daemon, which tells the agent. Whether he is
/// using the Workdesk is his hand in it anywhere, its strip and every pane (`watch`, `WorkdeskTouchArea`), and whether he
/// is typing (`lastTyped`). A page that offers a passkey is heard (`WorkbenchPasskeys`) and says so under its bar.
///
/// 2026-10-09: the user asked for agents' pages to be tabs in the deliverables pane, like the deliverables.
/// 2026-10-16: he asked to sign in through a browser inside conch and have agents use that browser in the app, so he
/// can watch them work.
@MainActor
final class WorkbenchStore: ObservableObject {
    static let shared = WorkbenchStore(socket: ConchSocketClient(environment: ProcessInfo.processInfo.environment))

    /// Tabs that have just appeared, for the pane to bring the one in view to the front (`Workbench.front`).
    struct Arrival: Equatable {
        let tabs: [Workbench.Tab]
        let serial: Int
    }

    /// An agent's command starting in a tab: for the pane to bring that tab forward, when it may (`Workbench.follows`).
    struct AgentActivity: Equatable {
        let tab: Workbench.Tab
        let serial: Int
    }

    /// Every open tab, oldest first, as the daemon publishes them, less any closed here and not yet gone from the file.
    @Published private(set) var tabs: [Workbench.Tab] = []
    /// Each profile's name, by id.
    @Published private(set) var profileNames: [String: String] = [:]
    /// Every profile, the default first, for a blank tab's picker.
    @Published private(set) var profiles: [WorkbenchProfileList.Profile] = []
    @Published private(set) var arrival: Arrival?
    /// The tabs an agent's command is running in, or ended in within `Workbench.agentLinger`, and what it is doing.
    @Published private(set) var working: [String: String] = [:]
    /// Tabs an agent acted in while they weren't shown: each keeps its dot until it is.
    @Published private(set) var actedIn: Set<String> = []
    /// Tabs asleep (`Workbench.asleep`): no page, until shown or given a command (`wake`).
    @Published private(set) var asleep: Set<String> = []
    @Published private(set) var agentActivity: AgentActivity?
    /// A tab whose address field takes the keyboard when it is shown: the one the user just opened.
    @Published var focusAddress: String?
    /// Per session, the host of the idle agent tab conch last closed there to make room (`reclaim`): said under its tabs'
    /// bars (`WorkbenchNotice.reclaimed`) until the user dismisses it.
    @Published private(set) var reclaimed: [String: String] = [:]

    /// The browser tab the Workdesk shows now, as its pane says.
    private(set) var shown: String?
    /// When the user last touched the Workdesk: a click, a key or a scroll anywhere in it (a shown page, a deliverable,
    /// the files, the shell, its strip), or a press of its controls.
    private(set) var lastTouch: Date?
    /// When the user last typed in conch's windows, anywhere: a tab that needs him doesn't open the Workdesk beside the
    /// conversation while he is typing there, which would move the composer under his hands (`Workbench.summons`).
    private(set) var lastTyped: Date?

    private let socket: ConchSocketClient
    private var pages: [String: WorkbenchPage] = [:]
    private var known: Set<String> = []
    /// Closed here: never made again while the daemon still names it.
    private var closed: Set<String> = []
    /// Commands already taken in hand; one is run once, however many polls name it.
    private var handled: Set<String> = []
    private var stores: [UUID: WKWebsiteDataStore] = [:]
    private var serial = 0
    /// Pause agents, set here and not yet on the file: what the tab says meanwhile.
    private var pausing: [String: Bool] = [:]
    /// Done pressed here on an ask still on the file, by its key: the tab says answered meanwhile.
    private var answering: Set<String> = []
    /// The Workdesk's own views, its strip and its pane: a click, a key or a scroll in one is a touch (`WorkdeskTouchArea`).
    private var areas: [WeakView] = []
    /// Commands under way per tab, and the linger before a tab's badge goes.
    private var running: [String: Int] = [:]
    /// Commands taken in hand per tab, from the file until answered: a tab never sleeps under one.
    private var inHand: [String: Int] = [:]
    /// When the app last saw each tab used: shown, touched in, woken, or a command of an agent's answered there.
    private var lastUse: [String: Date] = [:]
    private var lingering: [String: Task<Void, Never>] = [:]
    private var touchMonitor: Any?

    /// When this app started: pages wait for the dashboard window until `pagesWaitForWindow` after it (`accept`).
    private let launchedAt = Date()
    static let pagesWaitForWindow: TimeInterval = 8

    /// A page's parking window is on screen (invisibly) from the moment it's made, and macOS counts it as a visible
    /// window: a background launch then never built conch's own, and no Dock click would (2026-10-12, 2026-10-18).
    /// So pages wait for the dashboard window, or a few seconds when it doesn't come (closed, or a launch without it).
    private var pagesWait: Bool {
        ReviewNotifications.shared.reviewWindow == nil && Date().timeIntervalSince(launchedAt) < Self.pagesWaitForWindow
    }

    init(socket: ConchSocketClient) {
        self.socket = socket
        // The user's hand in a shown page, however it got there: what keeps an agent's work from taking the Workdesk
        // from him.
        touchMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]) { [weak self] event in
            MainActor.assumeIsolated { self?.noteTouch(event) }
            return event
        }
    }

    /// A press in the Workdesk's own controls (its strip, its bar).
    func touched() {
        lastTouch = Date()
    }

    private func noteTouch(_ event: NSEvent) {
        guard let window = event.window, !(window is WorkbenchParkingWindow) else { return }
        if event.type == .keyDown { lastTyped = Date() }
        for page in pages.values where page.isShown && page.webView.window === window {
            if event.type == .keyDown {
                // The page, or a window it opened over itself (a sign-in's), whose fields are the page's to lose.
                guard let responder = window.firstResponder as? NSView,
                      responder.isDescendant(of: page.webView) || responder.isDescendant(of: page.front) else { continue }
            } else {
                let point = page.webView.convert(event.locationInWindow, from: nil)
                guard page.webView.bounds.contains(point) else { continue }
            }
            touched()
            lastUse[page.id] = Date()
            // His hand in this page: an agent's real click or keys there wait for it to leave (`WorkbenchInput.handQuiet`).
            page.lastHand = Date()
            if event.type != .scrollWheel { page.handledSinceLoad = true }
            return
        }
        // Anywhere else in the Workdesk: a deliverable he is reading or scrolling, the files, the shell he types in, the
        // strip. A key counts where the view with the keyboard sits in it.
        areas.removeAll { $0.view == nil }
        for area in areas {
            guard let view = area.view, view.window === window else { continue }
            let bounds = view.convert(view.bounds, to: nil)
            if event.type == .keyDown {
                guard let responder = window.firstResponder as? NSView, responder.window === window else { continue }
                let frame = responder.convert(responder.bounds, to: nil)
                guard bounds.contains(CGPoint(x: frame.midX, y: frame.midY)) else { continue }
            } else {
                guard bounds.contains(event.locationInWindow) else { continue }
            }
            touched()
            return
        }
    }

    /// One of the Workdesk's own views, watched for the user's hand while it is on screen.
    func watch(_ view: NSView) {
        areas.removeAll { $0.view == nil || $0.view === view }
        areas.append(WeakView(view: view))
    }

    /// The pane's word on which browser tab it shows: that tab's dot goes. Seen is used, the tab left as much as the one
    /// come.
    func show(_ id: String?) {
        for seen in [shown, id].compactMap({ $0 }) { lastUse[seen] = Date() }
        shown = id
        if let id { actedIn.remove(id) }
    }

    /// A tab about to be shown, or wanted awake: used now, and, asleep, its page made again at its last address on its
    /// profile's store, as on first sight (`makePage`). The pane calls it for a sleeping tab it would show, and the
    /// strip as it is pressed, so the page is there by the time the pane is.
    @discardableResult
    func wake(_ id: String) -> WorkbenchPage? {
        lastUse[id] = Date()
        guard asleep.remove(id) != nil, let tab = tabs.first(where: { $0.id == id }) else { return pages[id] }
        return makePage(for: tab, woke: true)
    }

    func tabs(of sessionId: String) -> [Workbench.Tab] {
        tabs.filter { $0.sessionId == sessionId }
    }

    func page(for id: String) -> WorkbenchPage? {
        pages[id]
    }

    /// The sessions file, read: a page made for each new tab and closed for each gone, and the commands taken in hand.
    /// A daemon with no browser publishes no tabs at all, which says nothing, and closes nothing.
    ///
    /// Run on every poll, four a second, whether or not the file moved (the tabs' sleep is a matter of time), so every
    /// `@Published` here is stored only when it changed, the rule `StateStore.refreshLivenessPresentation` keeps.
    /// `@Published` fires on assignment, equal or not: `profileNames` was stored, and `actedIn` mutated in place, on every
    /// poll, and the conversation pane, which watches this store, re-ran its body and diffed everything under it four
    /// times a second with nothing on screen changing. Sampled on the live app (2026-11-02, 19 rows, nothing touched),
    /// SwiftUI transactions were 946 of the main thread's 1,240 busy samples over 15 s, a steady 40-65 ms a second
    /// whether the sessions file had moved or not; `ConversationPane.body` ran ten times as often as the window's.
    func accept(_ snapshot: PublishedState) {
        guard let published = snapshot.browserTabs else { return }
        let listed = (snapshot.browserProfiles ?? []).map { WorkbenchProfileList.Profile(id: $0.id, name: $0.name) }
        if listed != profiles {
            profiles = listed
            // Which sites each is signed in to, kept from now on (Settings › Browser, and the logins inventory's report).
            BrowserSignInsStore.shared.keep(only: listed.isEmpty ? [Workbench.defaultProfile] : listed.map(\.id))
        }
        let names = Dictionary(listed.map { ($0.id, $0.name) }, uniquingKeysWith: { _, last in last })
        if names != profileNames { profileNames = names }
        // A pause the daemon has taken is its to say again; one it hasn't yet still shows as the user set it.
        for (id, paused) in pausing where published.contains(where: { $0.id == id && ($0.paused == true) == paused }) || !published.contains(where: { $0.id == id }) {
            pausing[id] = nil
        }
        // So is a Done: once the ask he answered is off the file, there is nothing to hide.
        answering.formIntersection(published.compactMap(\.workbenchTab.askKey))
        let all = published.map(\.workbenchTab).map { tab in
            let tab = pausing[tab.id].map { tab.with(paused: $0) } ?? tab
            return tab.askKey.map(answering.contains) == true ? tab.with(ask: nil) : tab
        }
        let ids = Set(all.map(\.id))
        closed.formIntersection(ids)
        // On a copy: a mutating call on the property itself republishes whether or not it removed anything.
        let stillActedIn = actedIn.intersection(ids)
        if stillActedIn != actedIn { actedIn = stillActedIn }
        for (id, page) in pages where !ids.contains(id) {
            page.close()
            pages[id] = nil
        }
        // A blank tab moved to another profile: its page is made again on that profile's store.
        for tab in all {
            guard let page = pages[tab.id], page.profile != tab.profile else { continue }
            page.close()
            pages[tab.id] = nil
        }
        let open = all.filter { !closed.contains($0.id) }
        if open != tabs { tabs = open }
        // Before any page is made, so a tab idle since before the app opened is never made only to sleep.
        rest(busy: Set(snapshot.browserRequests.filter { $0.op != "reclaim" }.map(\.tab)))
        var made = false
        for tab in open where pages[tab.id] == nil && !asleep.contains(tab.id) { made = makePage(for: tab) != nil || made }
        // A page made for a tab already listed (the launch's wait over, `pagesWait`) changes nothing published, yet the pane
        // draws a tab's page only once it exists (`page(for:)`). Said, so it does: the republish on every poll used to.
        if made { objectWillChange.send() }
        for tab in all { pages[tab.id]?.agentsPaused = tab.paused }
        let arrived = Workbench.arrivals(open, known: known, now: Date())
        known = ids
        if !arrived.isEmpty {
            serial += 1
            arrival = Arrival(tabs: arrived, serial: serial)
        }
        handle(snapshot.browserRequests)
    }

    /// The user's ×: the page goes now, and the daemon is told, which takes the tab off the file.
    func close(_ id: String) {
        touched()
        closed.insert(id)
        asleep.remove(id)
        pages[id]?.close()
        pages[id] = nil
        tabs.removeAll { $0.id == id }
        let socket = socket
        Task { _ = await socket.request(WorkbenchTabEvent(tab: id, closed: true), timeout: 2) }
    }

    /// The Workdesk's +: a tab of the user's own in a session, blank, on a profile, its address field waiting for him.
    /// Its id once the tab is here (on the file), or why there is none.
    func openTab(sessionId: String, profile: String) async -> Result<String, WorkbenchFailure> {
        touched()
        guard case let .reply(data) = await socket.request(WorkbenchTabOpen(sessionId: sessionId, profile: profile), timeout: 5) else {
            return .failure(WorkbenchFailure(words: "conch's daemon didn't answer, so no tab was opened. Is it running?"))
        }
        guard let reply = try? JSONDecoder().decode(WorkbenchOpened.self, from: data) else {
            return .failure(WorkbenchFailure(words: "conch's daemon is older than this app and can't open a tab for you yet; restart it"))
        }
        guard reply.kind == "browser-opened", let id = reply.tabId else {
            return .failure(WorkbenchFailure(words: reply.error.map { "No tab was opened: \($0)" } ?? "conch's daemon is older than this app and can't open a tab for you yet; restart it"))
        }
        focusAddress = id
        // On the file within a poll or two: the pane shows it as soon as it is there.
        for _ in 0..<40 where !tabs.contains(where: { $0.id == id }) {
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return .success(id)
    }

    /// Pause agents in a tab, or let them back in: at once here (a command already on its way is refused too), and on
    /// the daemon, which refuses theirs from now on.
    func setPaused(_ id: String, _ paused: Bool) {
        touched()
        pausing[id] = paused
        pages[id]?.agentsPaused = paused
        tabs = tabs.map { $0.id == id ? $0.with(paused: paused) : $0 }
        let socket = socket
        Task { _ = await socket.request(WorkbenchTabEvent(tab: id, paused: paused), timeout: 2) }
    }

    /// The user's Done on what a tab's agent asked of him there: answered here at once, and the daemon told, which
    /// tells the agent and takes the ask off the file.
    func answer(_ tab: Workbench.Tab) {
        guard let key = tab.askKey else { return }
        touched()
        answering.insert(key)
        tabs = tabs.map { $0.id == tab.id ? $0.with(ask: nil) : $0 }
        let socket = socket
        Task { _ = await socket.request(WorkbenchTabEvent(tab: tab.id, askDone: true), timeout: 2) }
    }

    /// The closed-tab line's ×.
    func dismissReclaimed(_ sessionId: String) {
        touched()
        reclaimed[sessionId] = nil
    }

    /// A blank tab's profile, picked: the daemon moves it, and its page is made again on that profile's store.
    func setProfile(_ id: String, profile: String) async -> WorkbenchFailure? {
        touched()
        guard case let .reply(data) = await socket.request(WorkbenchTabEvent(tab: id, profile: profile), timeout: 5),
              let reply = try? JSONDecoder().decode(WorkbenchOpened.self, from: data)
        else { return WorkbenchFailure(words: "conch's daemon didn't answer; the tab kept its profile") }
        return reply.kind == "browser-error" ? WorkbenchFailure(words: reply.error ?? "the tab kept its profile") : nil
    }

    /// A new profile by name (`browser-profiles add`, as Settings › Browser makes one): its id, or why not.
    func createProfile(named name: String) async -> Result<String, WorkbenchFailure> {
        switch await ChromeImport.profiles("add", name: name) {
        case let .profiles(_, created):
            guard let created else { return .failure(WorkbenchFailure(words: "conch's daemon didn't say which profile it made")) }
            return .success(created.id)
        case let .refused(words):
            return .failure(WorkbenchFailure(words: words))
        case .needsUpdate:
            return .failure(WorkbenchFailure(words: ChromeImportStore.needsUpdate))
        case .unreachable:
            return .failure(WorkbenchFailure(words: "conch's daemon isn't running, so no profile was made"))
        }
    }

    /// An agent's command starting in a tab: its badge on, its dot when it isn't shown, and word for the pane to follow.
    private func began(_ request: PublishedState.BrowserRequest) {
        let id = request.tab
        running[id, default: 0] += 1
        lingering[id]?.cancel()
        lingering[id] = nil
        working[id] = Workbench.agentWords(op: request.op)
        if id != shown { actedIn.insert(id) }
        if let tab = tabs.first(where: { $0.id == id }) {
            serial += 1
            agentActivity = AgentActivity(tab: tab, serial: serial)
        }
    }

    /// Its command done: the badge stays a moment, so a run of commands reads as one stretch of work.
    private func ended(_ request: PublishedState.BrowserRequest) {
        let id = request.tab
        running[id] = max(0, (running[id] ?? 1) - 1)
        guard running[id] == 0 else { return }
        lingering[id] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Workbench.agentLinger * 1_000_000_000))
            guard let self, !Task.isCancelled, self.running[id] == 0 else { return }
            self.working[id] = nil
            self.lingering[id] = nil
        }
    }

    /// A tab's page, on its profile's store, loading its address: on first sight, and woken. Not while pages wait for
    /// the dashboard window (`pagesWait`): a tab woken then is made with the rest when they stop waiting.
    @discardableResult
    private func makePage(for tab: Workbench.Tab, woke: Bool = false) -> WorkbenchPage? {
        guard !pagesWait, let store = dataStore(for: tab.profile) else { return nil }
        let socket = socket
        let page = WorkbenchPage(tab: tab, store: store) { event in
            Task { _ = await socket.request(event, timeout: 2) }
        }
        page.woke = woke
        pages[tab.id] = page
        return page
    }

    /// Tabs left alone go to sleep, and any asleep the rule wants awake wake (`Workbench.asleep`): a command for one (on
    /// the file, `busy`, or in hand), an ask, an agent's use. Sleeping is the page closed, as a tab closed here is, and
    /// nothing else: the tab keeps its place in `tabs` and the daemon is told nothing, so its order and its `usedAt`
    /// stay as they were.
    private func rest(busy: Set<String>) {
        lastUse = lastUse.filter { entry in tabs.contains { $0.id == entry.key } }
        let sleeping = Workbench.asleep(
            tabs, shown: shown, touched: lastUse, busy: busy.union(inHand.keys),
            enabled: UserDefaults.standard.object(forKey: Workbench.sleepSettingKey) as? Bool ?? true, now: Date()
        )
        guard sleeping != asleep else { return }
        for id in asleep.subtracting(sleeping) { wake(id) }
        for id in sleeping.subtracting(asleep) {
            pages[id]?.close()
            pages[id] = nil
        }
        asleep = sleeping
    }

    /// A command answered, or never run: its tab counts as used from now.
    private func letGo(_ request: PublishedState.BrowserRequest) {
        let left = (inHand[request.tab] ?? 1) - 1
        inHand[request.tab] = left > 0 ? left : nil
        lastUse[request.tab] = Date()
    }

    /// The default store for the built-in profile; a store of its own, kept by WebKit, for any other. Each is made once
    /// and kept while the app runs, so a page made again (woken, or a profile picked) is on the very store it was, its
    /// sign-ins with it.
    private func dataStore(for profile: String) -> WKWebsiteDataStore? {
        switch Workbench.dataStore(forProfile: profile) {
        case .default:
            return .default()
        case let .identified(uuid):
            if let known = stores[uuid] { return known }
            let store = WKWebsiteDataStore(forIdentifier: uuid)
            stores[uuid] = store
            Self.copyOursMark(into: store)
            return store
        case nil:
            return nil
        }
    }

    /// Blueprint's mark, from Default's cookies into a profile's store the first time it is opened while the app runs,
    /// when the profile has no good one of its own (`OursMark`): a new profile and one made before this alike. The page
    /// starts loading meanwhile, and the copy, three quick round trips to WebKit's cookie stores, is normally in before
    /// its first request reaches a server. Nothing else is copied, nothing is logged, and a failure only leaves the
    /// profile without it.
    private static func copyOursMark(into store: WKWebsiteDataStore) {
        let from = WKWebsiteDataStore.default().httpCookieStore
        let into = store.httpCookieStore
        from.getAllCookies { defaults in
            into.getAllCookies { existing in
                guard let mark = OursMark.toCopy(from: defaults, into: existing) else { return }
                into.setCookie(mark)
            }
        }
    }

    private func handle(_ requests: [PublishedState.BrowserRequest]) {
        // A command gone from the file is answered or expired, and its id never comes back.
        handled.formIntersection(requests.map(\.id))
        for request in requests where !handled.contains(request.id) {
            handled.insert(request.id)
            if request.op == "reclaim" {
                Task { @MainActor in await self.reclaim(request) }
                continue
            }
            // In hand until answered: its tab stays awake under it. One asleep was woken for it already (`rest`).
            inHand[request.tab, default: 0] += 1
            let socket = socket
            let page = pages[request.tab]
            Task { @MainActor in
                defer { self.letGo(request) }
                // Said first, as a capture's is: how the daemon tells an app that isn't running from a page that is slow.
                // Its reply hands over what an agent types, which never goes on the sessions file.
                guard case let .reply(data) = await socket.request(WorkbenchAnswer(request: request.id, ack: true), timeout: 5),
                      let ack = try? JSONDecoder().decode(WorkbenchAck.self, from: data), ack.kind == "browser-ack"
                else { return }
                guard let page else {
                    _ = await socket.request(WorkbenchAnswer(request: request.id, error: "that tab isn't open in conch's window"), timeout: 5)
                    return
                }
                // The user's hand got there first: a command already on its way when he paused agents is refused too.
                if page.agentsPaused {
                    _ = await socket.request(WorkbenchAnswer(request: request.id, error: Workbench.pausedRefusal(tab: request.tab)), timeout: 5)
                    return
                }
                self.began(request)
                let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated], reason: "running a command an agent gave conch's browser")
                let answer = await page.run(request, text: ack.text)
                ProcessInfo.processInfo.endActivity(activity)
                self.ended(request)
                _ = await socket.request(answer, timeout: 5)
            }
        }
    }

    /// A reclaim is decided and the page closed on the main actor, together with the live view and load state. The
    /// daemon refuses commands in this session while it waits, so an agent can't start work in a candidate meanwhile.
    /// The request names no tab (`request.tab` is ""): its candidates say which session's tabs it is about.
    private func reclaim(_ request: PublishedState.BrowserRequest) async {
        guard case let .reply(data) = await socket.request(WorkbenchAnswer(request: request.id, ack: true), timeout: 5),
              let ack = try? JSONDecoder().decode(WorkbenchAck.self, from: data), ack.kind == "browser-ack" else { return }
        guard Date().timeIntervalSince1970 * 1000 < request.deadline,
              let before = request.reclaimBefore, let candidates = request.candidates,
              let session = tabs.first(where: { tab in candidates.contains { $0.id == tab.id } })?.sessionId else {
            _ = await socket.request(WorkbenchAnswer(request: request.id, result: [:]), timeout: 5)
            return
        }
        let own = tabs.filter { $0.sessionId == session }
        let loading = Set(own.compactMap { tab -> String? in
            if let page = pages[tab.id] { return page.loadingForReclaim || page.isShown ? tab.id : nil }
            return asleep.contains(tab.id) ? nil : tab.id
        })
        let offered = candidates.map { Workbench.ReclaimCandidate(id: $0.id, touched: $0.touched) }
        let handled = Set(own.compactMap { pages[$0.id]?.handledSinceLoad == true ? $0.id : nil })
        guard let id = Workbench.reclaimCandidate(offered, tabs: own, shown: shown, lastUse: lastUse,
                                                   busy: Set(inHand.keys), loading: loading, handled: handled, before: before) else {
            _ = await socket.request(WorkbenchAnswer(request: request.id, result: [:]), timeout: 5)
            return
        }
        let gone = tabs.first { $0.id == id }
        closed.insert(id)
        asleep.remove(id)
        pages[id]?.close()
        pages[id] = nil
        tabs.removeAll { $0.id == id }
        let answer = await socket.request(WorkbenchAnswer(request: request.id, result: ["reclaimed": .string(id)]), timeout: 5)
        // If the daemon didn't acknowledge it, let its next snapshot restore the page rather than hiding it forever.
        if case let .reply(data) = answer, let ack = try? JSONDecoder().decode(WorkbenchAck.self, from: data), ack.kind == "browser-ack" {
            // A tab gone without a word would look lost: a quiet line under the session's tabs says what conch did.
            if let gone { reclaimed[gone.sessionId] = URL(string: gone.url)?.host ?? "" }
            return
        }
        closed.remove(id)
    }
}

/// One tab's page: the web view, the windows it opened over itself, and where it is parked when it isn't shown.
@MainActor
final class WorkbenchPage: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    /// The same Safari user agent as Claude's sign-in sheet (`ClaudeSignInWebView`): Google's sign-in turns away
    /// browsers it takes for embedded ones, and this is Safari's engine.
    static let userAgent = SafariUserAgent.current
    /// A page never shown yet is laid out at a laptop's browser window.
    static let parkedSize = CGSize(width: 1280, height: 860)
    private static let world = WKContentWorld.world(name: WorkbenchScript.contentWorld)

    let id: String
    let webView: WKWebView
    /// The profile whose store it was made on: a blank tab moved to another is made again (`WorkbenchStore.accept`).
    let profile: String
    /// The user paused agents in it: a command reaching it is refused, even one already queued.
    var agentsPaused = false
    /// Made again after sleeping (`WorkbenchStore.wake`): the next command waits for its address to load first.
    var woke = false
    /// When the user last clicked, typed or scrolled in this page (`WorkbenchStore.noteTouch`): an agent's real input
    /// waits until his hand has left it.
    var lastHand: Date?
    /// The user typed or clicked in this page since it last loaded a document: a form there may hold what he hasn't
    /// sent, so conch never closes the tab to make room (`WorkbenchStore.reclaim`). Cleared when the page loads another
    /// document.
    var handledSinceLoad = false
    /// Where an agent's pointer last was in the page in front, in its view's points: its next click starts from there.
    private var pointer: CGPoint?
    /// Where an agent's command is landing now, marked over the page (`WorkbenchMarks`).
    @Published private(set) var mark: WorkbenchMark?
    private var markSerial = 0
    /// Where the page in front is (the newest window it opened, else itself) and what it is called.
    @Published private(set) var url: URL?
    @Published private(set) var title = ""
    @Published private(set) var isLoading = false
    @Published private(set) var canGoBack = false
    @Published private(set) var canGoForward = false
    @Published private(set) var popupCount = 0
    /// Why the last load didn't, when it didn't: said over the page.
    @Published private(set) var failure: String?
    /// When the page offered a passkey, which conch's browser can't use yet (`WorkbenchPasskeys`): said under the bar
    /// until the user dismisses it or the page goes to another site.
    @Published private(set) var passkeyAsked: Date?
    /// The site the page was on when it asked.
    private var passkeySite: String?
    private let messages = WorkbenchMessages()

    /// Windows the page opened (a "Continue with Google"), each a real web view over it, so `window.opener` works.
    private var popups: [WKWebView] = []
    private let window: WorkbenchParkingWindow
    private var observations: [NSKeyValueObservation] = []
    /// One command at a time, in order: two at once on one page would trip over each other.
    private var queue: Task<Void, Never>?
    /// The address this page was last sent to by a load of conch's own.
    private var lastRequested: URL?
    private let report: (WorkbenchTabEvent) -> Void
    private var reporting: Task<Void, Never>?
    private var isClosed = false

    /// The page in front: what a command runs against and the bar describes.
    var front: WKWebView { popups.last ?? webView }
    /// Check WebKit itself, including a background window, rather than a debounced published loading flag.
    var loadingForReclaim: Bool { ([webView] + popups).contains { $0.isLoading } }

    init(tab: Workbench.Tab, store: WKWebsiteDataStore, report: @escaping (WorkbenchTabEvent) -> Void) {
        id = tab.id
        profile = tab.profile
        agentsPaused = tab.paused
        self.report = report
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        // The passkey watcher, in conch's world alone (2026-11-11): nothing of the page's is wrapped or changed, which a
        // site's bot check would read as tampering (`WorkbenchPasskeys`). The windows the page opens are made with this
        // configuration, so they have it too. Once Apple grants conch the browser passkey entitlement, passkeys work and
        // there is nothing to say.
        if !Self.passkeysWork {
            let content = configuration.userContentController
            content.addUserScript(WKUserScript(source: WorkbenchPasskeys.script, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: Self.world))
            content.add(messages, contentWorld: Self.world, name: WorkbenchPasskeys.messageHandler)
        }
        // An agent's click on "Continue with Google" has to be able to open its window.
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        webView = WorkbenchWebView(frame: CGRect(origin: .zero, size: Self.parkedSize), configuration: configuration)
        window = WorkbenchParkingWindow(contentRect: NSRect(origin: PageCapturer.parking, size: Self.parkedSize), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.hasShadow = false
        window.isExcludedFromWindowsMenu = true
        window.collectionBehavior = [.transient, .ignoresCycle, .stationary]
        window.animationBehavior = .none
        window.contentView = NSView(frame: CGRect(origin: .zero, size: Self.parkedSize))
        super.init()
        messages.page = self
        Self.prepare(webView, delegate: self)
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        park()
        // In, without bringing conch forward or taking a key: off every screen, seen by WebKit alone, which draws a page
        // only in a window it takes to be visible (PageCapturer.swift says how this was measured).
        window.orderFrontRegardless()
        observe(webView)
        if let url = URL(string: tab.url), Workbench.isWeb(url) { load(url) }
    }

    /// What every web view of a tab is set up with: the Safari agent, this page as its delegate, and never taken to be
    /// hidden, so a page parked off screen keeps running its frames.
    private static func prepare(_ view: WKWebView, delegate: WorkbenchPage) {
        view.customUserAgent = userAgent
        view.navigationDelegate = delegate
        view.uiDelegate = delegate
        view.underPageBackgroundColor = NSColor(ConchPalette.bg)
        let occlusion = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        if view.responds(to: occlusion) {
            typealias Setter = @convention(c) (NSObject, Selector, Bool) -> Void
            unsafeBitCast(view.method(for: occlusion), to: Setter.self)(view, occlusion, false)
        }
    }

    private func observe(_ view: WKWebView) {
        let changed: () -> Void = { [weak self] in
            Task { @MainActor in self?.sync() }
        }
        observations += [
            view.observe(\.url, options: [.new]) { _, _ in changed() },
            view.observe(\.title, options: [.new]) { _, _ in changed() },
            view.observe(\.isLoading, options: [.new]) { _, _ in changed() },
            view.observe(\.canGoBack, options: [.new]) { _, _ in changed() },
            view.observe(\.canGoForward, options: [.new]) { _, _ in changed() },
        ]
    }

    /// The bar's facts from the page in front, and the daemon told where the tab itself is, a moment after it settles.
    private func sync() {
        guard !isClosed else { return }
        let view = front
        // A load that failed leaves WebKit on about:blank: the bar keeps the address that was asked for.
        let here = Workbench.isWeb(view.url) || view !== webView ? view.url : lastRequested ?? view.url
        if url != here { url = here }
        let named = view.title ?? ""
        if title != named { title = named }
        if isLoading != view.isLoading { isLoading = view.isLoading }
        if canGoBack != view.canGoBack { canGoBack = view.canGoBack }
        if canGoForward != view.canGoForward { canGoForward = view.canGoForward }
        if popupCount != popups.count { popupCount = popups.count }
        // Signed in another way and gone on, or gone somewhere else: the passkey line has said what it had to.
        if passkeyAsked != nil, Self.site(of: view.url) != passkeySite { passkeyAsked = nil }
        reporting?.cancel()
        reporting = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard let self, !Task.isCancelled, !self.isClosed else { return }
            let here = self.webView.url
            self.report(WorkbenchTabEvent(
                tab: self.id,
                url: Workbench.isWeb(here) ? here?.absoluteString : nil,
                title: self.webView.title
            ))
        }
    }

    // MARK: Where it is shown

    /// In the Workdesk now, not parked.
    var isShown: Bool {
        guard !isClosed, let superview = webView.superview else { return false }
        return superview !== window.contentView
    }

    /// Shown in the pane: the page moves into its view, at its size.
    func attach(to container: NSView) {
        guard !isClosed, webView.superview !== container else { return }
        webView.removeFromSuperview()
        webView.frame = container.bounds
        webView.autoresizingMask = [.width, .height]
        container.addSubview(webView)
    }

    /// Off screen again, alive: back in its own window, at the size it was last shown. Only from the view it is in, so a
    /// pane that has already taken it elsewhere keeps it.
    func park(from container: NSView? = nil) {
        guard !isClosed, let content = window.contentView else { return }
        if let container, webView.superview !== container { return }
        let shown = webView.bounds.size
        let size = shown.width >= 200 && shown.height >= 200 ? shown : Self.parkedSize
        window.setContentSize(size)
        content.frame = CGRect(origin: .zero, size: size)
        webView.removeFromSuperview()
        webView.frame = content.bounds
        webView.autoresizingMask = [.width, .height]
        content.addSubview(webView)
    }

    func close() {
        guard !isClosed else { return }
        isClosed = true
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
        reporting?.cancel()
        queue?.cancel()
        observations.forEach { $0.invalidate() }
        observations = []
        for view in popups + [webView] {
            view.stopLoading()
            view.navigationDelegate = nil
            view.uiDelegate = nil
            view.removeFromSuperview()
        }
        popups = []
        window.orderOut(nil)
        window.contentView = nil
        window.close()
    }

    // MARK: Passkeys

    /// Whether this build may use passkeys for any site: signed with the entitlement Apple grants browsers
    /// (`WorkbenchPasskeys.entitlement`), read from the app's own signature once.
    static let passkeysWork: Bool = {
        guard let task = SecTaskCreateFromSelf(nil),
              let value = SecTaskCopyValueForEntitlement(task, WorkbenchPasskeys.entitlement as CFString, nil)
        else { return false }
        return (value as? Bool) == true
    }()

    /// The page offered a passkey, or the user pressed one (`WorkbenchPasskeys`): said under the bar, against the site it
    /// was on.
    fileprivate func heardPasskey(in view: WKWebView?) {
        guard !isClosed else { return }
        passkeySite = Self.site(of: (view ?? front).url)
        passkeyAsked = Date()
    }

    /// The passkey line's ×.
    func dismissPasskeys() {
        passkeyAsked = nil
    }

    private static func site(of url: URL?) -> String? {
        url?.host.flatMap(BrowserSignIns.site(ofCookieDomain:))
    }

    // MARK: The user's controls

    func load(_ url: URL) {
        guard Workbench.isWeb(url) else { return }
        lastRequested = url
        failure = nil
        webView.load(URLRequest(url: url))
    }

    /// The address field: the page in front goes there, a window it opened included.
    func navigate(to url: URL) {
        guard Workbench.isWeb(url) else { return }
        if front === webView { load(url) } else { failure = nil; front.load(URLRequest(url: url)) }
    }

    func goBack() { front.goBack() }
    func goForward() { front.goForward() }
    /// Again: the page in front, or, when the first load never got anywhere, the address that was asked for.
    func reload() {
        failure = nil
        if front === webView, !Workbench.isWeb(webView.url), let lastRequested { load(lastRequested) } else { front.reload() }
    }
    func stop() { front.stopLoading() }

    /// The newest window the page opened, closed, as its own close button would.
    func closeTopPopup() {
        guard let popup = popups.popLast() else { return }
        popup.stopLoading()
        popup.removeFromSuperview()
        sync()
    }

    // MARK: An agent's command

    func run(_ request: PublishedState.BrowserRequest, text: String?) async -> WorkbenchAnswer {
        let previous = queue
        let work = Task { @MainActor [weak self] () -> WorkbenchAnswer in
            await previous?.value
            guard let self, !self.isClosed else { return WorkbenchAnswer(request: request.id, error: "the tab was closed") }
            return await self.raced(request, text: text)
        }
        queue = Task { _ = await work.value }
        return await work.value
    }

    /// By the command's deadline whatever the page does: a page that hangs its web process never answers a script again.
    private func raced(_ request: PublishedState.BrowserRequest, text: String?) async -> WorkbenchAnswer {
        let deadline = Date(timeIntervalSince1970: request.deadline / 1000)
        let once = WorkbenchOnce()
        return await withCheckedContinuation { continuation in
            let finish: @MainActor (WorkbenchAnswer) -> Void = { answer in
                if once.take() { continuation.resume(returning: answer) }
            }
            let work = Task { @MainActor in
                finish(await self.execute(request, text: text, deadline: deadline))
            }
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: UInt64(max(0, deadline.timeIntervalSinceNow) * 1_000_000_000))
                work.cancel()
                finish(self.answer(request, error: "conch's browser ran out of time on this page; it may still be loading"))
            }
        }
    }

    private func execute(_ request: PublishedState.BrowserRequest, text: String?, deadline: Date) async -> WorkbenchAnswer {
        // Paused while it waited its turn: the user's hand comes first.
        if agentsPaused { return WorkbenchAnswer(request: request.id, error: Workbench.pausedRefusal(tab: id)) }
        // Woken for it, or a moment before: the command finds the page as it would have awake, loaded, for as long as its
        // own time allows (`Workbench.wokenLoadBy`).
        if woke {
            woke = false
            if let loadBy = Workbench.wokenLoadBy(op: request.op, deadline: deadline) { _ = await waitForLoad(until: loadBy) }
        }
        // Its own deadline for a navigation a command sets off, inside the command's.
        let settleBy = min(deadline.addingTimeInterval(-1), Date().addingTimeInterval(10))
        switch request.op {
        case "open":
            guard let raw = request.url, let url = URL(string: raw), Workbench.isWeb(url) else {
                return answer(request, error: "that isn't an http(s) address")
            }
            // A tab made for this command is already loading it: waited for, not loaded twice.
            if !(request.fresh == true && lastRequested == url) {
                for popup in popups { popup.removeFromSuperview() }
                popups = []
                load(url)
            }
            _ = await waitForLoad(until: deadline.addingTimeInterval(-1))
            if let failure { return answer(request, error: failure) }
            return answer(request, result: [:])
        case "read":
            // Its target, when the agent named one, is the part of the page to read (`--selector`, 2026-11-11). The whole
            // page goes to the file the daemon named, far past what an answer on the socket carries (2026-12-03).
            guard request.whole == true else {
                switch await script(front, op: "read", target: request.target?.pair, text: nil, submit: false) {
                case let .failure(message): return answer(request, error: message)
                case let .success(value): return answer(request, result: value)
                }
            }
            guard let named = request.folder, let folder = PageCapture.folder(named, home: NSHomeDirectory()),
                  let name = WorkbenchScript.readFileName(request: request.id)
            else { return answer(request, error: "the daemon named a folder that isn't conch's capture folder") }
            let options: [String: Any] = ["whole": true, "scroll": request.scroll == true]
            switch await script(front, op: "read", target: request.target?.pair, text: nil, submit: false, options: options) {
            case let .failure(message):
                return answer(request, error: message)
            case let .success(value):
                guard case let .string(json)? = value["json"] else { return answer(request, error: "the page didn't answer conch's browser") }
                guard let path = WorkbenchScript.saveRead(json, folder: folder, name: name) else { return answer(request, error: "conch couldn't write the page's read") }
                return answer(request, result: ["path": .string(path)])
            }
        case "click":
            guard let target = request.target?.pair else { return answer(request, error: "a click needs its target") }
            // Where it will land, marked first, so the user sees the click happen where it happens: the click is sent
            // `WorkbenchMarkMotion.clickLead` after the mark goes down, as its ripple starts.
            await markTarget(target, kind: .click)
            // A real click where it can be one (`press`), the page's own events, trusted; else the script's, as before.
            if let clicked = await press(target, deadline: deadline) {
                await settle(until: settleBy)
                return answer(request, result: ["clicked": .string(clicked)])
            }
            let outcome = await script(front, op: "click", target: target, text: nil, submit: false)
            guard case let .success(value) = outcome else { return answer(request, error: outcome.message ?? "the click didn't happen") }
            await settle(until: settleBy)
            return answer(request, result: value)
        case "type":
            guard let target = request.target?.pair else { return answer(request, error: "typing needs its target") }
            guard let text else { return answer(request, error: "conch's daemon didn't hand over what to type") }
            // The field outlined while it fills, as typing looks (WorkbenchScript): never what is typed, in conch's words.
            if case let .failure(refused) = await markTarget(target, kind: .type) { return answer(request, error: refused.words) }
            // Real keys where they can be (`typeKeys`); else the script fills the field, as before.
            var typed = await typeKeys(target, text: text, submit: request.submit == true, deadline: deadline)
            if typed == nil {
                switch await script(front, op: "type", target: target, text: text, submit: request.submit == true) {
                case let .success(value): typed = .success(value)
                case let .failure(message): typed = .failure(WorkbenchFailure(words: message))
                }
            }
            await remeasureMark(target)
            endMark(after: WorkbenchMarkMotion.typeHold)
            guard case let .success(value)? = typed else {
                if case let .failure(failure)? = typed { return answer(request, error: failure.words) }
                return answer(request, error: "nothing was typed")
            }
            if request.submit == true { await settle(until: settleBy) }
            return answer(request, result: value)
        case "screenshot":
            return await screenshot(request)
        default:
            return answer(request, error: "conch's browser has no \(request.op)")
        }
    }

    /// Mark where a command will land: the element scrolled into view and its box outlined, a click's spot rippling.
    /// A password field is refused here, before anything is marked; anything else the page can't find is left for the
    /// command itself to say. A click waits out its lead here, for the eye to get to the mark before the page moves.
    @discardableResult
    private func markTarget(_ target: (how: String, what: String), kind: WorkbenchMark.Kind) async -> Result<Void, WorkbenchFailure> {
        let view = front
        switch await locate(target, kind: kind, in: view) {
        case let .failure(failure):
            return failure.words == WorkbenchScript.passwordRefusal ? .failure(failure) : .success(())
        case let .success(found):
            guard let rect = found.rect else { return .success(()) }
            markSerial += 1
            mark = WorkbenchMark(kind: kind, rect: rect, serial: markSerial)
            markedAt = view.bounds.size
            if kind == .click {
                // The lead, watched: a page moved into the Workdesk part way through (measured in a harness: a tab
                // parked at 1280 wide, shown in a 700-wide pane, put its mark 290 points off) is measured again at once.
                for _ in 0..<6 {
                    try? await Task.sleep(nanoseconds: UInt64(WorkbenchMarkMotion.clickLead / 6 * 1_000_000_000))
                    await remeasureMark(target)
                }
            }
            return .success(())
        }
    }

    /// Where a command lands, as the page measured it (`WorkbenchScript`'s `locate`): its box and a spot a real click
    /// there reaches, in the view's points; whether it may be pressed for real; what it is; for a field, whether it
    /// holds one line.
    private struct Located {
        var rect: CGRect?
        var point: CGPoint?
        var native = false
        var what: String?
        var singleLine = true
    }

    private static func numbers(_ value: WorkbenchJSON?) -> [Double] {
        guard case let .array(items)? = value else { return [] }
        return items.compactMap { if case let .number(number) = $0 { number } else { nil } }
    }

    /// Where what a command lands on is, in the view's points.
    private func locate(_ target: (how: String, what: String), kind: WorkbenchMark.Kind, in view: WKWebView) async -> Result<Located, WorkbenchFailure> {
        switch await script(view, op: kind == .type ? "locate-field" : "locate", target: target, text: nil, submit: false) {
        case let .failure(message):
            return .failure(WorkbenchFailure(words: message))
        case let .success(value):
            let scale = Double(view.pageZoom * view.magnification)
            var found = Located()
            found.rect = Workbench.markRect(box: Self.numbers(value["box"]), scale: scale)
            // A pinch moves the page under the view as well as scaling it: a spot is pressed only at a pinch's rest.
            if view.magnification == 1 { found.point = WorkbenchInput.viewPoint(css: Self.numbers(value["point"]), scale: scale, in: view.bounds.size) }
            if case let .bool(native)? = value["native"] { found.native = native }
            if case let .string(what)? = value["what"] { found.what = what }
            if case let .bool(single)? = value["singleLine"] { found.singleLine = single }
            return .success(found)
        }
    }

    // MARK: Real input

    /// The user's hand in this page, shown, comes first: an agent's click or keys wait until he has left it alone for
    /// `WorkbenchInput.handQuiet`, at most `handWaitMax`, and never past what the command has left.
    private func waitForHand(deadline: Date) async {
        let until = min(Date().addingTimeInterval(WorkbenchInput.handWaitMax), deadline.addingTimeInterval(-6))
        while isShown, WorkbenchInput.handIsIn(lastTouch: lastHand, now: Date()), Date() < until, !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    /// A real click on the target (2026-11-11, `WorkbenchInput`): the pointer moved to a spot inside it that a click
    /// reaches, pressed and let go, by mouse events handed to the view, which the page hears as a person's, trusted. What
    /// was clicked, or nil when it can't be a real click (a menu or a picker, nothing of it reachable in view, a pinch),
    /// and the script clicks instead.
    private func press(_ target: (how: String, what: String), deadline: Date) async -> String? {
        await waitForHand(deadline: deadline)
        let view = front
        // Measured again now: the page may have moved since the mark went down.
        guard case let .success(found) = await locate(target, kind: .click, in: view), found.native, let point = found.point,
              let window = view.window, !agentsPaused, !isClosed
        else { return nil }
        await click(view, at: point, in: window)
        return found.what ?? "it"
    }

    /// The pointer to `point` along a hand's path, pressed there and let go. The keyboard stays where it was: a press in
    /// a web view takes the keyboard for it (WebKit makes it the window's first responder a moment later), which would take
    /// it from the user's composer, so the view turns it down while an agent presses (`WorkbenchWebView`).
    private func click(_ view: WKWebView, at point: CGPoint, in window: NSWindow) async {
        let start = WorkbenchInput.pointerStart(towards: point, last: pointer, in: view.bounds.size)
        let keeps = (view as? WorkbenchWebView)?.agentPressing()
        defer { keeps?() }
        for spot in WorkbenchInput.path(from: start, to: point, steps: WorkbenchInput.pathSteps(from: start, to: point)) {
            if let event = WorkbenchInput.mouseEvent(.mouseMoved, at: spot, in: view, window: window) { view.mouseMoved(with: event) }
            try? await Task.sleep(nanoseconds: Self.nanos(WorkbenchInput.jittered(0.014, unit: .random(in: 0...1))))
        }
        pointer = point
        if let event = WorkbenchInput.mouseEvent(.leftMouseDown, at: point, in: view, window: window) { view.mouseDown(with: event) }
        try? await Task.sleep(nanoseconds: Self.nanos(WorkbenchInput.jittered(0.085, unit: .random(in: 0...1))))
        if let event = WorkbenchInput.mouseEvent(.leftMouseUp, at: point, in: view, window: window) { view.mouseUp(with: event) }
        // WebKit's word to make the view first responder comes back from the page a moment after the press.
        try? await Task.sleep(nanoseconds: 250_000_000)
    }

    /// Real keys into the target field (2026-11-11, `WorkbenchInput`): a real click on it, its text selected
    /// (`focus-field`), then a key down and up for each character, Shift held for capitals, at a typist's pace, and Return
    /// to submit, every event the page's own, trusted. The keys go to the view directly, never through the keyboard focus,
    /// which stays the user's. Nil when they can't (a menu, nothing reachable, a pinch), or when none of them landed,
    /// and the script types instead; a failure the field itself gave (disabled, read-only).
    private func typeKeys(_ target: (how: String, what: String), text: String, submit: Bool, deadline: Date) async -> Result<[String: WorkbenchJSON], WorkbenchFailure>? {
        await waitForHand(deadline: deadline)
        let view = front
        guard case let .success(found) = await locate(target, kind: .type, in: view), found.native, let point = found.point,
              let window = view.window, !agentsPaused, !isClosed
        else { return nil }
        await click(view, at: point, in: window)
        switch await script(view, op: "focus-field", target: target, text: nil, submit: false, within: WorkbenchKeys.pageWait) {
        case let .failure(message): return .failure(WorkbenchFailure(words: message))
        case .success: break
        }
        // The selection reaches WebKit's editor on the page's next frame; a key before it would type nothing.
        try? await Task.sleep(nanoseconds: 60_000_000)
        let strokes = WorkbenchInput.budgeted(WorkbenchInput.strokes(for: text, singleLine: found.singleLine))
        // In order, and every key in before the field is ended (`WorkbenchKeys`); stopped when the user pauses agents.
        let keys = WorkbenchKeys(view: view, window: window, world: Self.world)
        await keys.strike(strokes, gap: WorkbenchInput.keyGap(count: strokes.count), stop: { agentsPaused || isClosed || Task.isCancelled })
        // The page gone from under the keys (it navigated as they landed): said, never typed again on whatever came.
        guard case let .success(ended) = await script(view, op: "end-field", target: target, text: nil, submit: false, within: WorkbenchKeys.pageWait) else {
            return .failure(WorkbenchFailure(words: "the page changed while typing into \(found.what ?? "the field"); read it to see where it stands"))
        }
        // Not one key landed (an input method in the way, a field that ignores keys): the script types instead.
        guard case .bool(true)? = ended["changed"] else { return nil }
        if case .bool(true)? = ended["strayed"] {
            return .failure(WorkbenchFailure(words: "the page moved the cursor out of \(found.what ?? "the field") while typing, so some of it wasn't typed; read the page to see where it stands"))
        }
        if submit, !agentsPaused, !isClosed {
            try? await Task.sleep(nanoseconds: Self.nanos(WorkbenchInput.jittered(WorkbenchInput.slowestGap, unit: .random(in: 0...1))))
            keys.down("\r", unshifted: "\r", keyCode: WorkbenchInput.returnKeyCode, shift: false)
            try? await Task.sleep(nanoseconds: 40_000_000)
            keys.up("\r", unshifted: "\r", keyCode: WorkbenchInput.returnKeyCode, shift: false)
            // Heard before this typing is over, so it can't land in the next one's count.
            await keys.landed()
        }
        var result: [String: WorkbenchJSON] = ["typed": ended["typed"] ?? .string(found.what ?? "the field")]
        if submit { result["submitted"] = .bool(true) }
        return .success(result)
    }

    private static func nanos(_ seconds: TimeInterval) -> UInt64 {
        UInt64(max(0, seconds) * 1_000_000_000)
    }

    /// The page's size when its mark was measured: a tab brought forward for this very command is moved into the Workdesk
    /// on SwiftUI's next pass, at the pane's size, so a box measured on the parked page can be somewhere else by then.
    private var markedAt: CGSize?

    /// The mark moved to where its element is now, when the page was resized under it (`markedAt`). Its motion goes on.
    private func remeasureMark(_ target: (how: String, what: String)) async {
        let view = front
        guard let live = mark, let markedAt, markedAt != view.bounds.size else { return }
        self.markedAt = view.bounds.size
        guard case let .success(found) = await locate(target, kind: live.kind, in: view), let rect = found.rect, mark?.serial == live.serial else { return }
        mark = WorkbenchMark(kind: live.kind, rect: rect, serial: live.serial, at: live.at, endedAt: live.endedAt)
    }

    /// A type's mark, its typing done: its outline stays `seconds` on the filled field, then fades (`WorkbenchMarkMotion`).
    private func endMark(after seconds: Double) {
        let serial = markSerial
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard let self, self.markSerial == serial, let mark = self.mark else { return }
            self.mark = mark.ended()
        }
    }

    /// After a click or a submit: a moment for a navigation to start, then its load, if one did.
    private func settle(until deadline: Date) async {
        try? await Task.sleep(nanoseconds: 400_000_000)
        _ = await waitForLoad(until: deadline)
    }

    /// Until the page in front has loaded, or the time runs out (false).
    private func waitForLoad(until deadline: Date) async -> Bool {
        try? await Task.sleep(nanoseconds: 100_000_000)
        while front.isLoading {
            if Date() >= deadline || Task.isCancelled { return false }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return true
    }

    private enum ScriptOutcome {
        case success([String: WorkbenchJSON])
        case failure(String)

        var message: String? { if case let .failure(message) = self { message } else { nil } }
    }

    /// `WorkbenchScript`, in conch's own content world, in the page's main frame; given up on after `seconds`, when
    /// given (a page that hangs its own main thread never answers).
    private func script(_ view: WKWebView, op: String, target: (how: String, what: String)?, text: String?, submit: Bool,
                        options: [String: Any] = [:], within seconds: TimeInterval? = nil) async -> ScriptOutcome {
        let arguments: [String: Any] = ["op": op, "how": target?.how ?? "", "what": target?.what ?? "", "text": text ?? "", "submit": submit, "options": options]
        let value: Any?
        do {
            if let seconds {
                guard let answer = await WorkbenchScript.run(in: view, world: Self.world, arguments: arguments, within: seconds) else {
                    return .failure("the page didn't answer conch's browser in time (it may be busy); try again")
                }
                value = try answer.get()
            } else {
                value = try await view.callAsyncJavaScript(WorkbenchScript.page, arguments: arguments, in: nil, contentWorld: Self.world)
            }
        } catch {
            // Never the page's own words: an exception's message is the page's, and could say anything.
            return .failure("the page couldn't run conch's browser just then (it may be navigating); try again")
        }
        guard let object = value as? [String: Any] else { return .failure("the page didn't answer conch's browser") }
        if let error = object["error"] as? String { return .failure(error) }
        return .success(object.mapValues { WorkbenchJSON($0) })
    }

    /// What the page in front shows, as a PNG in conch's capture folder, its owner's alone.
    private func screenshot(_ request: PublishedState.BrowserRequest) async -> WorkbenchAnswer {
        guard let named = request.folder, let folder = PageCapture.folder(named, home: NSHomeDirectory()),
              let name = PageCapture.fileName(request: request.id)
        else { return answer(request, error: "the daemon named a folder that isn't conch's capture folder") }
        let configuration = WKSnapshotConfiguration()
        configuration.afterScreenUpdates = true
        let view = front
        let image: NSImage? = await withCheckedContinuation { continuation in
            view.takeSnapshot(with: configuration) { image, _ in continuation.resume(returning: image) }
        }
        guard let image, let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil), let png = CanvasInk.png(cgImage) else {
            return answer(request, error: "the page couldn't be drawn")
        }
        let path = (folder as NSString).appendingPathComponent(name)
        guard FileManager.default.createFile(atPath: path, contents: png, attributes: [.posixPermissions: 0o600]) else {
            return answer(request, error: "the screenshot couldn't be written")
        }
        return answer(request, result: ["path": .string(path)])
    }

    /// An answer, with where the page in front is now and what it is called.
    private func answer(_ request: PublishedState.BrowserRequest, result: [String: WorkbenchJSON]) -> WorkbenchAnswer {
        WorkbenchAnswer(request: request.id, result: result.merging(pageFacts()) { own, _ in own })
    }

    private func answer(_ request: PublishedState.BrowserRequest, error: String) -> WorkbenchAnswer {
        WorkbenchAnswer(request: request.id, error: error, result: pageFacts())
    }

    private func pageFacts() -> [String: WorkbenchJSON] {
        let view = front
        var facts: [String: WorkbenchJSON] = ["url": .string(view.url?.absoluteString ?? ""), "title": .string(view.title ?? "")]
        if view !== webView { facts["popup"] = .bool(true) }
        if view.isLoading { facts["loading"] = .bool(true) }
        return facts
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if webView === front { failure = nil }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        // Another document: whatever was typed into the last went with it.
        if webView === self.webView { handledSinceLoad = false }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        record(error, in: webView)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        record(error, in: webView)
    }

    private func record(_ error: Error, in view: WKWebView) {
        // A navigation the page itself replaced (a redirect, a click while loading) is cancelled, not failed.
        let error = error as NSError
        if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain", error.code == 102 { return } // frame load interrupted: a download, or a policy change
        if view === front { failure = error.localizedDescription }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        // A download isn't a page: said, and left for the browser.
        if navigationResponse.isForMainFrame, !navigationResponse.canShowMIMEType {
            failure = "conch's browser doesn't download files; open it in your browser to get \(navigationResponse.response.suggestedFilename ?? "it")"
            return .cancel
        }
        return .allow
    }

    // MARK: WKUIDelegate

    /// The window the page is told it is in (`window.outerWidth`, `screenX`; WebKit's private UI delegate asks for it):
    /// with no answer a page reads 0 × 0, a headless browser's tell (`WorkbenchInput.reportedWindowFrame`).
    @objc(_webView:getWindowFrameWithCompletionHandler:)
    func webViewWindowFrame(_ webView: WKWebView, completionHandler: @escaping (CGRect) -> Void) {
        completionHandler(PageWindow.frame(of: webView))
    }

    /// A window the page opens comes up over it, a real web view built with WebKit's configuration, so the page that
    /// opened it hears back from it (`window.opener`): what a "Continue with Google" needs, as Claude's sign-in sheet
    /// found (`ClaudeSignInWebView`). A plain link that only asked for a new tab opens in this one.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.navigationType == .linkActivated, windowFeatures.width == nil, windowFeatures.height == nil {
            webView.load(navigationAction.request)
            return nil
        }
        let popup = WorkbenchWebView(frame: self.webView.bounds, configuration: configuration)
        popup.autoresizingMask = [.width, .height]
        Self.prepare(popup, delegate: self)
        self.webView.addSubview(popup)
        popups.append(popup)
        observe(popup)
        sync()
        return popup
    }

    /// The window closed itself (it has reported back): the page beneath carries on. The tab's own page asking to close
    /// is left open: only the user and its agent close a tab.
    func webViewDidClose(_ webView: WKWebView) {
        guard webView !== self.webView else { return }
        webView.removeFromSuperview()
        popups.removeAll { $0 === webView }
        sync()
    }
}

/// A page's messages from conch's own world: what the passkey watcher hears. Held by WebKit's content controller, so it
/// holds its page weakly.
private final class WorkbenchMessages: NSObject, WKScriptMessageHandler {
    weak var page: WorkbenchPage?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard WorkbenchPasskeys.attempt(message.body) != nil else { return }
        let view = message.webView
        MainActor.assumeIsolated { page?.heardPasskey(in: view) }
    }
}

/// A view held without keeping it alive: the Workdesk's areas come and go with SwiftUI.
struct WeakView {
    weak var view: NSView?
}

/// True the first time it is asked, and never again.
@MainActor
private final class WorkbenchOnce {
    private var taken = false
    func take() -> Bool {
        defer { taken = true }
        return !taken
    }
}

/// A tab's web view (and each window its page opens), which turns the keyboard down while an agent presses in it
/// (`WorkbenchPage.click`). A press in a web view has WebKit take the keyboard for it a moment later (the page asks, and
/// the window makes the view its first responder, never asking whether it accepts), from wherever it was: the user's
/// composer, as he types there. So while an agent presses, the view refuses to become first responder, and the window
/// hands the keyboard straight back to what had it, before any key of his is read. Measured in real WebKit
/// (WorkbenchInputWebKitTests): the page still gives the field pressed its caret, and the agent's keys, handed to the
/// view directly, still type there. His own press, once the agent's is over, takes the keyboard as it always did.
final class WorkbenchWebView: WKWebView {
    private var pressing = 0
    /// What had the keyboard when the agent's press began: a text field rather than its field editor, which goes with
    /// the keyboard, and where its caret was, which a field given the keyboard again would otherwise select all of.
    private weak var keeper: NSResponder?
    private var keeperSelection: [NSValue]?

    /// Turns the keyboard down until the call it returns.
    func agentPressing() -> () -> Void {
        if pressing == 0 {
            let first = window?.firstResponder
            if let editor = first as? NSTextView, editor.isFieldEditor, let field = editor.delegate as? NSResponder {
                keeper = field
                keeperSelection = editor.selectedRanges
            } else {
                keeper = first
                keeperSelection = nil
            }
        }
        pressing += 1
        var ended = false
        return { [weak self] in
            guard !ended else { return }
            ended = true
            self?.pressing -= 1
        }
    }

    override func becomeFirstResponder() -> Bool {
        guard pressing > 0 else { return super.becomeFirstResponder() }
        // Refused, the window takes the keyboard itself: back to its keeper, on the next turn of the run loop.
        let window = self.window, keeper = self.keeper, selection = keeperSelection
        DispatchQueue.main.async {
            guard let window, window.firstResponder === window, let keeper, keeper !== window else { return }
            window.makeFirstResponder(keeper)
            if let selection, let editor = window.firstResponder as? NSTextView, editor.isFieldEditor { editor.selectedRanges = selection }
        }
        return false
    }
}

/// A parked page's window: never key, never main, so nothing that looks for conch's windows (a Dock click's reopen, a
/// debug snapshot) takes it for one of them.
final class WorkbenchParkingWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

// MARK: - The socket's shapes

/// What the page script answered, as JSON again: strings, numbers, booleans, arrays and objects; anything else is null.
enum WorkbenchJSON: Encodable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case array([WorkbenchJSON])
    case object([String: WorkbenchJSON])
    case null

    init(_ value: Any?) {
        switch value {
        case let string as String:
            self = .string(string)
        case let number as NSNumber:
            self = CFGetTypeID(number) == CFBooleanGetTypeID() ? .bool(number.boolValue) : .number(number.doubleValue)
        case let array as [Any]:
            self = .array(array.map { WorkbenchJSON($0) })
        case let object as [String: Any]:
            self = .object(object.mapValues { WorkbenchJSON($0) })
        default:
            self = .null
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .string(value): try container.encode(value)
        case let .number(value): try container.encode(value)
        case let .bool(value): try container.encode(value)
        case let .array(value): try container.encode(value)
        case let .object(value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}

/// The daemon is told (`browser-answer`): `ack` first, then what the page said, or why not.
struct WorkbenchAnswer: Encodable {
    let kind = "browser-answer"
    let request: String
    var ack: Bool?
    var error: String?
    var result: [String: WorkbenchJSON]?
}

/// The daemon's reply to an ack: what to type, when it is a type.
private struct WorkbenchAck: Decodable {
    let kind: String
    let text: String?
}

/// A tab moved, closed or paused under the user's own hand, or a blank one moved to another profile
/// (`browser-tab-event`).
struct WorkbenchTabEvent: Encodable {
    let kind = "browser-tab-event"
    let tab: String
    var url: String?
    var title: String?
    var closed: Bool?
    var paused: Bool?
    var profile: String?
    /// His Done on what its agent asked of him there.
    var askDone: Bool?
}

/// The Workdesk's +: a tab of the user's own in a session (`browser-tab-open`).
struct WorkbenchTabOpen: Encodable {
    let kind = "browser-tab-open"
    let sessionId: String
    let profile: String
}

/// The daemon's answer to a tab opened, or to a tab event: its id, or why not.
private struct WorkbenchOpened: Decodable {
    let kind: String
    let tabId: String?
    let error: String?
}

/// Why something the user asked of the browser didn't happen, in words to show him.
struct WorkbenchFailure: Error, Equatable {
    let words: String
}

extension PublishedState.BrowserTab {
    var workbenchTab: Workbench.Tab {
        Workbench.Tab(
            id: id, sessionId: sessionId, url: url, title: title, profile: profile, openedAt: openedAt, usedAt: usedAt,
            openedByUser: opener == "user", paused: paused == true,
            ask: ask.map { Workbench.Tab.Ask(reason: $0.reason, at: $0.at) }
        )
    }
}

extension PublishedState.BrowserRequest.Target {
    /// How the script finds it, and what it is.
    var pair: (how: String, what: String)? {
        if let ref { return ("ref", ref) }
        if let selector { return ("selector", selector) }
        if let text { return ("text", text) }
        if let auto { return ("auto", auto) }
        return nil
    }
}

// MARK: - The pane

/// A tab's live page, with its bar over it (ConchDesign `WorkbenchBar`): back, forward, reload, the address, the Agent
/// badge while an agent's command runs, the profile (a picker while the tab is blank), Pause agents, Open in Browser and
/// close. Over the page: where an agent's command lands (`WorkbenchMarks`), a blank tab's page, and why a load failed.
struct WorkbenchPane: View {
    @ObservedObject var page: WorkbenchPage
    @ObservedObject var store: WorkbenchStore
    let tab: Workbench.Tab
    /// Who asks, when the tab needs the user: its session's agent, Claude or Codex.
    let agent: String
    /// Open in Browser, through the app's one door for links (`StateStore.openLink`), which says when it can't.
    let openInBrowser: (URL) -> Void
    let close: () -> Void

    @State private var draft = ""
    @FocusState private var editing: Bool
    @State private var pickingProfile = false
    @State private var problem: String?

    private var profileName: String {
        store.profileNames[tab.profile] ?? (tab.profile == Workbench.defaultProfile ? "Default" : tab.profile)
    }

    /// Blank, and never sent anywhere: its profile can still change, and its page says where to start.
    private var isBlank: Bool { tab.isBlank && page.url == nil }

    var body: some View {
        VStack(spacing: 0) {
            WorkbenchBar(
                facts: WorkbenchBar.Facts(
                    canGoBack: page.canGoBack,
                    canGoForward: page.canGoForward,
                    isLoading: page.isLoading,
                    isSecure: page.url?.scheme == "https",
                    hasPage: page.url != nil,
                    popupCount: page.popupCount,
                    profileName: profileName,
                    isDefaultProfile: tab.profile == Workbench.defaultProfile,
                    profileCount: store.profiles.count,
                    canPickProfile: isBlank,
                    agentWork: store.working[tab.id],
                    paused: tab.paused
                ),
                draft: $draft,
                editing: $editing,
                pickingProfile: $pickingProfile,
                profilePicker: AnyView(profilePicker),
                actions: WorkbenchBar.Actions(
                    back: { store.touched(); page.goBack() },
                    forward: { store.touched(); page.goForward() },
                    reloadOrStop: {
                        store.touched()
                        if page.isLoading { page.stop() } else { page.reload() }
                    },
                    go: { typed in
                        store.touched()
                        if let url = Workbench.address(typed: typed) { page.navigate(to: url) }
                    },
                    togglePause: { store.setPaused(tab.id, !tab.paused) },
                    closePopup: { store.touched(); page.closeTopPopup() },
                    openInBrowser: { if let url = page.url { openInBrowser(url) } },
                    close: close
                )
            )

            Rectangle()
                .fill(ConchPalette.divider)
                .frame(height: 1)

            // Under the bar, a line the tab says to the user: its agent needs him here, with Done; conch closed an idle
            // tab of the session's agent to make room, with its ×; the page offers a passkey this browser can't use
            // yet, with Open in Browser, where his passkeys work, and its ×.
            if let ask = tab.ask {
                WorkbenchNotice(.needsYou(agent: agent, reason: ask.reason)) { store.answer(tab) }
                Rectangle()
                    .fill(ConchPalette.divider)
                    .frame(height: 1)
            }
            if let host = store.reclaimed[tab.sessionId] {
                WorkbenchNotice(.reclaimed(host: host)) { store.dismissReclaimed(tab.sessionId) }
                Rectangle()
                    .fill(ConchPalette.divider)
                    .frame(height: 1)
            }
            if page.passkeyAsked != nil {
                WorkbenchNotice(.passkeys, action: {
                    store.touched()
                    page.dismissPasskeys()
                }, open: page.url.map { url in { store.touched(); openInBrowser(url) } })
                Rectangle()
                    .fill(ConchPalette.divider)
                    .frame(height: 1)
            }

            WorkbenchHost(page: page)
                .overlay { WorkbenchMarks(mark: page.mark) }
                .overlay {
                    if isBlank { WorkbenchBlankPage(profileName: profileName) }
                }
                .overlay(alignment: .top) {
                    if let failure = page.failure ?? problem {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle")
                            Text(failure)
                                .font(ConchTypography.font(size: 11))
                                .lineLimit(2)
                            Spacer(minLength: 0)
                            if page.failure != nil {
                                Button("Retry") { page.reload() }
                                    .font(ConchTypography.font(size: 11))
                            } else {
                                Button("OK") { problem = nil }
                                    .font(ConchTypography.font(size: 11))
                            }
                        }
                        .foregroundStyle(ConchPalette.textPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(RoundedRectangle(cornerRadius: 8).fill(ConchPalette.raised))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(ConchPalette.divider, lineWidth: 0.5))
                        .padding(10)
                    }
                }
        }
        .background(ConchPalette.surface)
        .onAppear {
            draft = page.url?.absoluteString ?? ""
            store.show(tab.id)
            takeFocusIfAsked()
        }
        .onChange(of: store.focusAddress) { _, _ in takeFocusIfAsked() }
        // The field follows the page (a redirect, a link followed, an agent's command), unless the user is typing in it.
        .onChange(of: page.url) { _, url in
            if !editing { draft = url?.absoluteString ?? "" }
        }
        .onChange(of: editing) { _, now in if now { store.touched() } }
    }

    /// The tab the user just opened: its address field takes the keyboard, once, a moment after it is on screen, with its
    /// caret showing. He saw a new tab whose field took his typing but showed no caret (2026-10-16), so it looked
    /// unfocused: the field editor is told to draw its caret and restart its blink, and the bar rings the field.
    private func takeFocusIfAsked() {
        guard store.focusAddress == tab.id else { return }
        store.focusAddress = nil
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 120_000_000)
            editing = true
            try? await Task.sleep(nanoseconds: 50_000_000)
            if let editor = NSApp.keyWindow?.firstResponder as? NSTextView, editor.isFieldEditor {
                editor.updateInsertionPointStateAndRestartTimer(true)
            }
        }
    }

    private var profilePicker: some View {
        WorkbenchProfileList(
            profiles: store.profiles.isEmpty ? [WorkbenchProfileList.Profile(id: Workbench.defaultProfile, name: "Default")] : store.profiles,
            selected: tab.profile,
            pick: { id in
                pickingProfile = false
                guard id != tab.profile else { return }
                Task { @MainActor in
                    UserDefaults.standard.set(id, forKey: WorkbenchNewTab.profileKey)
                    problem = await store.setProfile(tab.id, profile: id)?.words
                }
            },
            create: { name in
                switch await store.createProfile(named: name) {
                case let .failure(failure):
                    return failure.words
                case let .success(id):
                    pickingProfile = false
                    UserDefaults.standard.set(id, forKey: WorkbenchNewTab.profileKey)
                    problem = await store.setProfile(tab.id, profile: id)?.words
                    return nil
                }
            }
        )
    }
}

/// What a new tab of the user's opens on: the profile he picked last for one, else Default.
enum WorkbenchNewTab {
    static let profileKey = "conch.workbench.newTabProfile"

    static func profile(among profiles: [WorkbenchProfileList.Profile]) -> String {
        let picked = UserDefaults.standard.string(forKey: profileKey)
        return profiles.contains(where: { $0.id == picked }) ? picked! : Workbench.defaultProfile
    }
}

/// The page's own web view, moved into the pane while it is shown and parked again when it isn't: never a second view,
/// so switching tabs neither reloads the page nor loses where the user was in it.
private struct WorkbenchHost: NSViewRepresentable {
    let page: WorkbenchPage

    final class Coordinator {
        var page: WorkbenchPage?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSView {
        let container = NSView()
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor(ConchPalette.bg).cgColor
        context.coordinator.page = page
        page.attach(to: container)
        return container
    }

    func updateNSView(_ container: NSView, context: Context) {
        if context.coordinator.page !== page {
            context.coordinator.page?.park(from: container)
            context.coordinator.page = page
        }
        page.attach(to: container)
    }

    static func dismantleNSView(_ container: NSView, coordinator: Coordinator) {
        coordinator.page?.park(from: container)
        coordinator.page = nil
    }
}

/// One of the Workdesk's own areas (its strip, its pane), for the user's hand in it to count as touching it
/// (`WorkbenchStore.watch`). Never takes a click: it is only where the area is.
struct WorkdeskTouchArea: NSViewRepresentable {
    let store: WorkbenchStore

    final class AreaView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeNSView(context: Context) -> NSView {
        let view = AreaView()
        store.watch(view)
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {}
}
