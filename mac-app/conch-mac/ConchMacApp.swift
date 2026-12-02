import SwiftUI
import AppKit
import ConchDesign
import UserNotifications

@main
struct ConchMacApp: App {
    @NSApplicationDelegateAdaptor(ConchAppDelegate.self) private var appDelegate
    // Held, never watched (2026-11-11). As `@StateObject`s here every publish of any of the three re-ran the app's body,
    // and after the store's own update the window was drawn twice more, about 10 and 25 ms behind it: the scene and its
    // menus rebuilt and the environment written again, so every view reading it ran again (26 status marks), then
    // ContentView and everything under it. In a 10 s SwiftUI trace of the live app (25 rows, 15 working) the app's body
    // ran 13 times, once a publish, and those two passes were ~70% of each publish's main-thread time (~40 ms of ~56 under
    // the trace). Nothing in the body draws from them; the views that do watch them themselves, through the environment.
    // The app is made once, so these live as long as it does, as the state objects did.
    private let store: StateStore
    private let remotes: RemoteMacStore
    /// C9b Cut B: reads both stores above; built here so it can.
    private let audio: AudioHolderStore

    init() {
        let store = StateStore()
        let remotes = RemoteMacStore()
        self.store = store
        self.remotes = remotes
        audio = AudioHolderStore(local: store, remotes: remotes)
        // The menu bar mark (M2), a turn later: a status item wants the application running.
        Task { @MainActor in ConchStatusItem.install(store: store) }
        // Setup opens at launch only when its rule says to (OnboardingController).
        Task { @MainActor in OnboardingController.shared.attach(store: store) }
        // Only in a conch launched by scripts/annotate-e2e.ts (`CONCH_HARNESS`): the annotate journey, driven by file.
        Task { @MainActor in AnnotateHarness.startIfAsked(store: store) }
        // The notifications ask waits for its first need: something ready while conch is Quiet.
        ReviewNotifications.shared.isQuiet = { MainActor.assumeIsolated { store.state?.mode.paused == true } }
        // A notice's "Open link" goes through the store's door (NoticeDelivery.swift).
        Task { @MainActor in NoticeTaps.store = store }
    }

    var body: some Scene {
        WindowGroup("conch") {
            ContentView()
                .environmentObject(store)
                .environmentObject(remotes)
                .environmentObject(audio)
                .environmentObject(appDelegate.daemon)
                .onReceive(
                    NotificationCenter.default.publisher(
                        for: NSApplication.willTerminateNotification
                    )
                ) { _ in
                    // Fire-and-forget (F14d): nothing here waits on a socket.
                    // A lost release costs the other Mac one lease of silence.
                    audio.releaseOnQuit()
                }
                .frame(minWidth: 640, minHeight: 400)
                .background(WindowBackgroundConfigurator())
                // Its animation clocks stop while the window can't be seen: hidden behind others, minimised, on
                // another Space (`conchHidden`).
                .conchPausesWhenHidden()
                .onReceive(
                    NotificationCenter.default.publisher(
                        for: NSApplication.didBecomeActiveNotification
                    )
                ) { _ in
                    // Becoming active is NOT waking. This is every click back
                    // into the app, many times an hour; reporting it as a wake
                    // tore down a live relay connection and re-dialled on each
                    // one — visible in the log as "the Mac woke" four times in
                    // five minutes. A worse version of the polling it replaced,
                    // since that at least did not drop a working socket.
                    store.forceLivenessProbe()
                }
                .onReceive(
                    NSWorkspace.shared.notificationCenter.publisher(
                        for: NSWorkspace.didWakeNotification
                    )
                ) { _ in
                    store.forceLivenessProbe()
                    // The actual wake, which fires once per lid-open.
                    store.reportSystemWake()
                }
        }
        .defaultSize(width: 1_040, height: 720)
        .windowStyle(.hiddenTitleBar)
        .commands {
            CommandGroup(replacing: .newItem) {}
            // conch › Settings…, ⌘,: a page of this window, not a window of its own (2026-10-11). There is no `Settings`
            // scene, so this is the app menu's item; pressed while the page shows in front, it goes back to the sessions.
            CommandGroup(replacing: .appSettings) {
                Button("Settings…") { SettingsRouter.shared.command() }
                    .keyboardShortcut(",", modifiers: .command)
            }
            // ⌘K (B4). A menu item so the shortcut is discoverable and works
            // whatever has focus; the view opens it, like Keyboard Shortcuts.
            CommandMenu("Session") {
                Button("Command Palette…") {
                    NotificationCenter.default.post(
                        name: .showCommandPalette,
                        object: nil
                    )
                }
                .keyboardShortcut("k", modifiers: .command)
                Button("Toggle Sidebar") {
                    NotificationCenter.default.post(name: .toggleSidebar, object: nil)
                }
                .keyboardShortcut("b", modifiers: .command)
                Divider()
                // ⌘1-3 (§3). The pane ignores the two that need a deliverable when there
                // is none, so these stay enabled rather than flickering with the session.
                Button("Conversation") {
                    NotificationCenter.default.post(name: .setStage, object: StageMode.conversation)
                }
                .keyboardShortcut("1", modifiers: .command)
                Button("Side by Side") {
                    NotificationCenter.default.post(name: .setStage, object: StageMode.sideBySide)
                }
                .keyboardShortcut("2", modifiers: .command)
                Button("Open Where It Lives") {
                    NotificationCenter.default.post(name: .openDeliverableInPlace, object: nil)
                }
                .keyboardShortcut("3", modifiers: .command)
                // ⌘0: zoom out to everything, the lagoon (LagoonPane.swift), as the title bar's switch does. Only there
                // while this build carries the page.
                LagoonMenuItem()
            }
            // Debugging conch itself. The Terminal Mirror: the session's own terminal, view-only, beside conch's
            // view of it — off unless this is on. The strip's Terminal is a button that brings the real one forward.
            CommandMenu("Debug") {
                TerminalMirrorMenuToggle()
            }
            CommandGroup(after: .help) {
                Button("Set up conch…") { OnboardingController.shared.openFromHelp() }
                Button("Keyboard Shortcuts") {
                    NotificationCenter.default.post(
                        name: .showKeyboardShortcuts,
                        object: nil
                    )
                }
            }
        }
    }
}

@MainActor
private final class ConchAppDelegate: NSObject,
    NSApplicationDelegate,
    UNUserNotificationCenterDelegate
{
    /// The daemon is a child of this app, not a separate install.
    let daemon = DaemonHost()
    /// SIGTERM, as `kill <pid>` sends, quits conch the way its menu does (`quitOnTerminateSignal`).
    private var terminateSignal: DispatchSourceSignal?

    func applicationDidFinishLaunching(_ notification: Notification) {
        #if DEBUG
        // A Debug build launched to be photographed in one theme (`CONCH_DEBUG_APPEARANCE=dark|light`, scripts/
        // failure-tickets-e2e.ts): the system's own setting is the user's, and isn't changed to take a picture.
        switch ProcessInfo.processInfo.environment["CONCH_DEBUG_APPEARANCE"] {
        case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
        case "light": NSApp.appearance = NSAppearance(named: .aqua)
        default: break
        }
        #endif
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        // A notice with a link offers "Open link" (NoticeDelivery.swift).
        NoticeTaps.registerCategories(on: center)
        // The first launch opens conch at login, visibly: macOS's notice, and conch's own line on setup's welcome or in
        // the window. Only the first, so a switch turned off stays off (`LoginItem`).
        LoginItem.shared.registerAtLaunch()
        // Notifications are asked when first needed: launch reads what macOS already has and asks nothing.
        ReviewNotifications.shared.readAuthorizationAtLaunch()
        quitOnTerminateSignal()
        // Adopts an already-listening daemon rather than starting a rival one.
        daemon.start()
        // The Mac is logging out, restarting or shutting down. Told to the daemon before anything quits, here rather
        // than on the window, which may not be open: sessions that end from now on are the shutdown's, and conch
        // brings them back once the Mac starts again (`src/restart-recovery.ts`). Synchronous, because this app may
        // be asked to quit straight after.
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.willPowerOffNotification, object: nil, queue: .main
        ) { _ in
            ConchSocketClient().notifyNow(["kind": "system-power-off"])
        }
        OnboardingController.shared.appDidFinishLaunching()
    }

    /// Quitting conch stops conch. That is the whole point of folding the
    /// daemon into the app: there is no second thing left running that the
    /// person has to know about, find, and stop separately.
    ///
    /// And waits until that daemon is gone (`stopAndWait`): a conch opened straight after, as scripts/build-app.sh's
    /// relaunch is, otherwise finds the old one still answering and adopts it.
    func applicationWillTerminate(_ notification: Notification) {
        daemon.stopAndWait()
    }

    /// SIGTERM's default ends the process on the spot, with no `applicationShouldTerminate` or `applicationWillTerminate`,
    /// so the daemon this app started outlived it with nobody to stop it. scripts/build-app.sh stops a running conch with
    /// `kill <pid>`, and on 2026-11-12 the relaunched app adopted the previous build's daemon after both installs that
    /// evening, still running the old code. Ignored as a signal and taken as an event instead: it quits like the menu.
    private func quitOnTerminateSignal() {
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler { NSApp.terminate(nil) }
        source.resume()
        terminateSignal = source
    }

    /// Closing the window must not strand the app with no way back.
    ///
    /// `CommandGroup(replacing: .newItem) {}` removes File ▸ New Window, which
    /// is right — conch is one window, not a document app — but it also removed
    /// the only way to get a window back. Close it and the process kept running
    /// with nothing on screen and no menu item, dock click, or relaunch that
    /// would bring it back; `open -a` just activated an app with zero windows.
    /// Found because the app photographed itself and reported "no visible
    /// window (of 0 total)".
    ///
    /// Only the dashboard counts (`ReviewNotifications.reviewWindow`, which the window registers itself). Any window
    /// that could be main, or any visible one, used to: conch's own helpers (a browser page's invisible parking window,
    /// on screen so WebKit keeps drawing it) answered for it, and conch stayed running with no window that a Dock click
    /// or `open` could bring back (2026-10-18). With no dashboard, SwiftUI is asked for one directly, since AppKit's own
    /// "open an untitled window" only runs when no window at all is visible.
    func applicationShouldHandleReopen(
        _ sender: NSApplication,
        hasVisibleWindows: Bool
    ) -> Bool {
        if let dashboard = ReviewNotifications.shared.reviewWindow, sender.windows.contains(where: { $0 === dashboard }) {
            if dashboard.isMiniaturized { dashboard.deminiaturize(nil) }
            dashboard.makeKeyAndOrderFront(nil)
            return false
        }
        if hasVisibleWindows, let opens = sender.delegate?.applicationOpenUntitledFile {
            _ = opens(sender)
            return false
        }
        return true
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler:
            @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // A notice pings (`sound` is set only on those); a deliverable ready stays silent, as it always was.
        completionHandler([.banner, .list, .sound])
    }

    /// A click on a notification: a notice goes to its session, Settings › Providers or its link (`NoticeTaps`); a
    /// deliverable's, which names none of those, brings conch forward, as macOS did before this answered.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        NoticeTaps.open(response)
        completionHandler()
    }
}

final class ReviewNotifications {
    static let shared = ReviewNotifications()

    private enum DeliveryState {
        case resolvingAuthorization
        /// macOS hasn't asked: the ask waits for the first time something is ready while conch is Quiet, or setup's
        /// Allow now.
        case notAsked
        case authorized
        case denied
    }

    /// Whether conch is Quiet now, so nothing ready is read aloud and a notification is the only way to hear of it.
    var isQuiet: () -> Bool = { false }

    private let center = UNUserNotificationCenter.current()
    private var deliveryState = DeliveryState.resolvingAuthorization
    private var didStartAuthorization = false
    private var seenReviewIDs: Set<ReviewItem.ID> = []
    private var queuedRequests: [UNNotificationRequest] = []
    /// Notices that arrived while launch was still reading what macOS has: delivered once it's known (`deliver`).
    private var afterResolution: [() -> Void] = []
    /// The notices posted, by id, kept across launches (`NoticePosting`): one stays on the sessions file a few minutes.
    private static let postedNoticesKey = "conch.notices.posted.v1"
    private(set) weak var reviewWindow: NSWindow?
    private var hasPendingWindowAttention = false

    private init() {}

    /// At launch, silently: what macOS already has. It never asks here.
    func readAuthorizationAtLaunch() {
        precondition(Thread.isMainThread)
        guard !didStartAuthorization else { return }
        didStartAuthorization = true

        center.getNotificationSettings { [weak self] settings in
            DispatchQueue.main.async {
                self?.handleAuthorizationStatus(settings.authorizationStatus)
            }
        }
    }

    /// Setup's Allow now: macOS's own ask, and whether it was allowed.
    func requestNow(_ done: @escaping (Bool) -> Void) {
        precondition(Thread.isMainThread)
        deliveryState = .resolvingAuthorization
        center.requestAuthorization(options: [.alert, .sound]) { [weak self] granted, _ in
            DispatchQueue.main.async {
                self?.completeAuthorization(isAuthorized: granted)
                done(granted)
            }
        }
    }

    /// Where notifications stand for conch, read silently, in the words setup's rows use.
    func authorization(_ done: @escaping (ConchPermissionStatus) -> Void) {
        center.getNotificationSettings { settings in
            let status: ConchPermissionStatus = switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral: .granted
            case .denied: .denied
            case .notDetermined: .notAsked
            @unknown default: .unknown("macOS gave an answer conch doesn't know.")
            }
            DispatchQueue.main.async { done(status) }
        }
    }

    func register(window: NSWindow) {
        precondition(Thread.isMainThread)
        reviewWindow = window

        guard hasPendingWindowAttention else { return }
        hasPendingWindowAttention = false
        surfaceReviewWindow()
    }

    func postOnce(for item: ReviewItem) {
        precondition(Thread.isMainThread)
        guard seenReviewIDs.insert(item.id).inserted else { return }

        // Window attention is independent of notification authorization: the
        // deliverable must still be up when notifications are denied.
        surfaceReviewWindow()

        let content = UNMutableNotificationContent()
        content.title = "Review ready"
        content.subtitle = item.label
        content.body = item.summary.isEmpty
            ? "A deliverable is ready for review."
            : item.summary

        let request = UNNotificationRequest(
            identifier: "conch.review.\(item.id)",
            content: content,
            trigger: nil
        )

        switch deliveryState {
        case .resolvingAuthorization:
            queuedRequests.append(request)
        case .notAsked:
            // The first need: something is ready while conch is Quiet, so it won't be read aloud. Ask now, and send
            // this one once allowed. In Talk it is read aloud and the window comes up, so there is nothing to ask for.
            guard isQuiet() else { break }
            queuedRequests.append(request)
            deliveryState = .resolvingAuthorization
            center.requestAuthorization(options: [.alert, .sound]) { [weak self] granted, _ in
                DispatchQueue.main.async {
                    self?.completeAuthorization(isAuthorized: granted)
                }
            }
        case .authorized:
            center.add(request)
        case .denied:
            break
        }
    }

    // MARK: Notices (daemon notify-user.ts)

    /// The daemon's notices for this Mac: each posted once, with sound, and the daemon told whether it showed
    /// (`answer(id, outcome, error)`: shown, asking, off or failed).
    func post(notices: [ConchNotice], answer: @escaping (String, String, String?) -> Void) {
        precondition(Thread.isMainThread)
        let posted = UserDefaults.standard.stringArray(forKey: Self.postedNoticesKey) ?? []
        let due = NoticePosting.due(notices, posted: posted)
        guard !due.isEmpty else { return }
        UserDefaults.standard.set(NoticePosting.remember(due, in: posted), forKey: Self.postedNoticesKey)
        for notice in due { deliver(notice, answer: answer) }
    }

    private func deliver(_ notice: ConchNotice, answer: @escaping (String, String, String?) -> Void) {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        content.sound = .default
        content.userInfo = NoticeRoute.userInfo(for: notice)
        content.threadIdentifier = notice.sessionId.map { "session:\($0)" } ?? "conch"
        if let category = NoticeRoute.macCategory(for: notice) { content.categoryIdentifier = category }
        let request = UNNotificationRequest(identifier: "conch.notice.\(notice.id)", content: content, trigger: nil)

        switch deliveryState {
        case .authorized:
            center.add(request) { error in
                DispatchQueue.main.async { answer(notice.id, error == nil ? "shown" : "failed", error?.localizedDescription) }
            }
        case .denied:
            answer(notice.id, "off", nil)
        case .resolvingAuthorization where !didAskForNotice:
            // Launch is still reading what macOS has: this one waits for that, then goes as it says.
            afterResolution.append { [weak self] in self?.deliver(notice, answer: answer) }
        case .resolvingAuthorization:
            // macOS is already asking because of a notice: this one goes with the first once allowed.
            queuedRequests.append(request)
            answer(notice.id, "asking", nil)
        case .notAsked:
            // A notice is the first need, Quiet or not: someone asked to be told this.
            queuedRequests.append(request)
            answer(notice.id, "asking", nil)
            didAskForNotice = true
            deliveryState = .resolvingAuthorization
            center.requestAuthorization(options: [.alert, .sound]) { [weak self] granted, _ in
                DispatchQueue.main.async {
                    self?.completeAuthorization(isAuthorized: granted)
                }
            }
        }
    }

    /// Whether the ask under way is a notice's, so another notice joins its queue rather than waiting on launch.
    private var didAskForNotice = false

    private func runAfterResolution() {
        let waiting = afterResolution
        afterResolution.removeAll()
        for deliver in waiting { deliver() }
    }

    private func handleAuthorizationStatus(_ status: UNAuthorizationStatus) {
        switch status {
        case .authorized, .provisional:
            completeAuthorization(isAuthorized: true)
        case .notDetermined:
            // Not asked at launch: the ask waits for its first need (`postOnce` while Quiet) or setup's Allow now. One
            // that arrived while this was being read is that need, if conch is Quiet.
            deliveryState = .notAsked
            let waiting = queuedRequests
            queuedRequests.removeAll()
            defer { runAfterResolution() }
            guard isQuiet(), !waiting.isEmpty else { return }
            queuedRequests = waiting
            deliveryState = .resolvingAuthorization
            center.requestAuthorization(options: [.alert, .sound]) { [weak self] granted, _ in
                DispatchQueue.main.async {
                    self?.completeAuthorization(isAuthorized: granted)
                }
            }
        case .denied:
            completeAuthorization(isAuthorized: false)
        @unknown default:
            completeAuthorization(isAuthorized: false)
        }
    }

    private func completeAuthorization(isAuthorized: Bool) {
        precondition(Thread.isMainThread)
        deliveryState = isAuthorized ? .authorized : .denied
        didAskForNotice = false
        defer { runAfterResolution() }

        guard isAuthorized else {
            queuedRequests.removeAll()
            return
        }

        let requests = queuedRequests
        queuedRequests.removeAll()
        for request in requests {
            center.add(request)
        }
    }

    private func surfaceReviewWindow() {
        guard let reviewWindow else {
            hasPendingWindowAttention = true
            return
        }

        let grace = RevealTypingGrace.currentSeconds()
        let idle = HIDIdleTime.currentSeconds()
        let recentlyActive = grace > 0 && idle.map { $0 < grace } == true

        if !recentlyActive {
            NSApp.activate(ignoringOtherApps: true)
        }
        reviewWindow.orderFrontRegardless()
    }
}

private enum RevealTypingGrace {
    private static let defaultSeconds: TimeInterval = 2

    static func currentSeconds(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> TimeInterval {
        if let value = parse(environment["CONCH_REVEAL_TYPING_GRACE_SECS"]) {
            return value
        }

        let configDirectory: URL
        if let configuredPath = environment["CONCH_CONFIG_DIR"] {
            configDirectory = URL(fileURLWithPath: configuredPath, isDirectory: true)
        } else {
            configDirectory = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".config/conch", isDirectory: true)
        }

        let settingsURL = configDirectory.appendingPathComponent("settings.json")
        guard let data = try? Data(contentsOf: settingsURL),
              let object = try? JSONSerialization.jsonObject(with: data),
              let settings = object as? [String: Any],
              let value = parse(settings["reveal-typing-grace"]) else {
            return defaultSeconds
        }
        return value
    }

    private static func parse(_ rawValue: Any?) -> TimeInterval? {
        let value: Double
        switch rawValue {
        case let string as String:
            let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let parsed = Double(trimmed) else { return nil }
            value = parsed
        case let number as NSNumber:
            guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
            value = number.doubleValue
        default:
            return nil
        }

        guard value.isFinite, value >= 0 else { return nil }
        return value
    }
}

private enum HIDIdleTime {
    private static let anyInputEventType = CGEventType(rawValue: UInt32.max)!

    static func currentSeconds() -> TimeInterval? {
        let seconds = CGEventSource.secondsSinceLastEventType(
            .hidSystemState,
            eventType: anyInputEventType
        )
        guard seconds.isFinite, seconds >= 0 else { return nil }
        return seconds
    }
}

/// Paints the host NSWindow's background dark so it never flashes white for a
/// frame before SwiftUI's dark content draws on cold launch.
private struct WindowBackgroundConfigurator: NSViewRepresentable {
    private static let frameKey = "conch.dashboard.windowFrame"
    // Replaced rather than appended, so a second makeNSView cannot double up.
    private static var observers: [NSObjectProtocol] = [] {
        willSet {
            for observer in observers { NotificationCenter.default.removeObserver(observer) }
        }
    }

    /// SwiftUI writes a frame key whose name embeds an ASLR-varying pointer, so
    /// it accrues one dead key per launch forever. We keep our own key; these are
    /// pure garbage and are swept on the way past.
    private static func sweepDeadFrameKeys() {
        let defaults = UserDefaults.standard
        for key in defaults.dictionaryRepresentation().keys
        where key.hasPrefix("NSWindow Frame SwiftUI") {
            defaults.removeObject(forKey: key)
        }
    }

    private static func restoreFrame(of window: NSWindow) {
        guard let saved = UserDefaults.standard.string(forKey: frameKey) else { return }
        let frame = NSRectFromString(saved)
        guard frame.width > 200, frame.height > 200 else { return }
        // Only restore onto a screen that still exists — an external display
        // that has since been unplugged would put the window out of reach.
        guard NSScreen.screens.contains(where: { $0.visibleFrame.intersects(frame) }) else {
            return
        }
        window.setFrame(frame, display: false)
    }

    private static func observeFrame(of window: NSWindow) {
        let save: (Notification) -> Void = { note in
            guard let window = note.object as? NSWindow else { return }
            // Full screen reports a screen-sized frame through didMove; saving it
            // would restore a maximised window forever after one zoom.
            guard !window.styleMask.contains(.fullScreen) else { return }
            UserDefaults.standard.set(NSStringFromRect(window.frame), forKey: frameKey)
        }
        observers = [NSWindow.didEndLiveResizeNotification, NSWindow.didMoveNotification].map {
            NotificationCenter.default.addObserver(
                forName: $0,
                object: window,
                queue: .main,
                using: save
            )
        }
    }

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async { [weak view] in
            guard let window = view?.window else { return }
            window.backgroundColor = NSColor(ConchPalette.bg)
            window.isOpaque = true
            // SwiftUI's own autosave name embeds an ASLR-varying pointer, so it
            // writes a NEW defaults key every launch and reads none back: the
            // window never restores its size or position, and the defaults
            // domain grows a dead key per run.
            //
            // setFrameAutosaveName does NOT survive here — SwiftUI reapplies its
            // own name after makeNSView, which is why the previous attempt
            // silently did nothing. Persist the frame ourselves under a fixed
            // key instead.
            Self.sweepDeadFrameKeys()
            Self.restoreFrame(of: window)
            Self.observeFrame(of: window)
            ReviewNotifications.shared.register(window: window)
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}
}
