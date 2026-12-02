import Foundation

import CoreGraphics

/// The Workbench's decisions, pure: which WebKit data store a profile's pages use, which tab a session is showing, which
/// newly opened tab comes to the front, which tabs sleep (`asleep`), what a tab is called in the strip, and what the
/// address field takes. The daemon's half is src/browser-workbench.ts; the Mac app's pages and pane are Workbench.swift
/// there, and the script it runs in a page is `WorkbenchScript`. Its tabs are the Workdesk's browser items
/// (`WorkPane.browser`).
///
/// Tyler, 2026-10-09: "Agents's pages should live as tabs in the deliverables plane just like the deliverables."
/// 2026-10-16: "letting me sign-in in an in-conch browser session and letting agents use that browser in the app so i
/// can watch them work": he opens tabs too (`Tab.openedByUser`), watches an agent's commands land (`agentWords`,
/// `markRect`), a tab it works in comes forward only by `follows`, and he can pause agents in a tab (`pausedRefusal`).
///
/// 2026-10-18, after an agent asked him in words to sign in to Mobbin in a tab: "the tab didn't get any sort of emphasis
/// and it was all the way on the left so i missed it. also a thing we can improve and / or showing automatically the tab
/// in conch the agent is using?" So an agent can ask him to act in a tab (`Tab.ask`, `browser_ask`), which then takes
/// the stage (`summons`) and says so on the tab, under its address bar and on the session's row; and an agent's work
/// comes forward over a deliverable too, unless one was just put in front of him (`follows`, `deliverableHold`).
public enum Workbench {
    /// The built-in profile: `WKWebsiteDataStore.default()`, the store the review pane and `conch_capture` draw with,
    /// so a sign-in made in either is a sign-in here.
    public static let defaultProfile = "default"

    /// Which data store a profile's pages live in.
    public enum DataStore: Equatable, Sendable {
        case `default`
        /// `WKWebsiteDataStore(forIdentifier:)`: a store of the profile's own, kept by WebKit across launches.
        case identified(UUID)
    }

    /// The store for a profile id: the default for `default`, the UUID's own for a UUID, and nil for anything else,
    /// which is never opened.
    public static func dataStore(forProfile id: String) -> DataStore? {
        if id == defaultProfile { return .default }
        guard id.count == 36, let uuid = UUID(uuidString: id) else { return nil }
        return .identified(uuid)
    }

    /// A tab as the daemon publishes it (src/browser-workbench.ts `BrowserTab`).
    public struct Tab: Equatable, Sendable, Identifiable {
        public let id: String
        public let sessionId: String
        /// Empty for a tab the user opened and hasn't sent anywhere yet.
        public let url: String
        public let title: String?
        public let profile: String
        /// Epoch-ms it was opened.
        public let openedAt: Double
        /// Epoch-ms an agent last ran a command in it, or it was opened: what moves it along the Workdesk's run
        /// (`Workdesk.run`). The user's own clicks in a page don't change it.
        public let usedAt: Double
        /// The user opened it, with the Workdesk's +; an agent's otherwise.
        public let openedByUser: Bool
        /// The user paused agents in it: their commands there are refused.
        public let paused: Bool
        /// What its agent asked the user to do in it (`browser_ask`), while that waits: the tab needs them.
        public let ask: Ask?

        /// An agent's request that the user act in a tab (src/browser-workbench.ts `BrowserAsk`), as the sessions file
        /// carries it while it waits.
        public struct Ask: Equatable, Sendable {
            /// One short line: "Sign in to Mobbin".
            public let reason: String
            /// Epoch-ms it was asked.
            public let at: Double

            public init(reason: String, at: Double) {
                self.reason = reason
                self.at = at
            }
        }

        public init(
            id: String,
            sessionId: String,
            url: String,
            title: String? = nil,
            profile: String = Workbench.defaultProfile,
            openedAt: Double = 0,
            usedAt: Double? = nil,
            openedByUser: Bool = false,
            paused: Bool = false,
            ask: Ask? = nil
        ) {
            self.id = id
            self.sessionId = sessionId
            self.url = url
            self.title = title
            self.profile = profile
            self.openedAt = openedAt
            self.usedAt = usedAt ?? openedAt
            self.openedByUser = openedByUser
            self.paused = paused
            self.ask = ask
        }

        /// Never sent anywhere: its address field is waiting, and its profile can still change.
        public var isBlank: Bool { url.isEmpty }

        /// Its ask, once: the same tab asked again is a new ask, brought forward again.
        public var askKey: String? { ask.map { "\(id)@\(Int64($0.at))" } }

        /// The same tab, paused or not: what the Workdesk shows the moment the user turns Pause agents on or off.
        public func with(paused: Bool) -> Tab {
            Tab(id: id, sessionId: sessionId, url: url, title: title, profile: profile, openedAt: openedAt, usedAt: usedAt, openedByUser: openedByUser, paused: paused, ask: ask)
        }

        /// The same tab with its ask, or answered: what the Workdesk shows the moment the user presses Done.
        public func with(ask: Ask?) -> Tab {
            Tab(id: id, sessionId: sessionId, url: url, title: title, profile: profile, openedAt: openedAt, usedAt: usedAt, openedByUser: openedByUser, paused: paused, ask: ask)
        }
    }

    /// Said, word for word, to an agent whose command reaches a tab the user paused agents in: the daemon's own words
    /// (src/browser-workbench.ts `pausedRefusal`), for a command already on its way when the pause went on.
    public static func pausedRefusal(tab: String) -> String {
        "the user has taken over this tab (\(tab)): Pause agents is on there, so conch won't run your commands in it. Ask them to hand it back, or open a tab of your own with conch agent browser open <url>"
    }

    /// Pick the least recently used candidate the daemon offered, checking the app's more recent view of use and UI.
    /// The daemon supplies the idle cutoff and page-move times; the app supplies its own touches and live state.
    public struct ReclaimCandidate: Equatable, Sendable {
        public let id: String
        public let touched: Double
        public init(id: String, touched: Double) { self.id = id; self.touched = touched }
    }

    /// `handled`: tabs the user typed or clicked in since their page last loaded, whose forms may hold what they haven't
    /// sent, which are never closed (the daemon keeps out, on its own, tabs an agent typed in).
    public static func reclaimCandidate(
        _ candidates: [ReclaimCandidate], tabs: [Tab], shown: String?, lastUse: [String: Date],
        busy: Set<String>, loading: Set<String>, handled: Set<String> = [], before: Double
    ) -> String? {
        var oldest: (id: String, touched: Double)?
        for candidate in candidates {
            guard let tab = tabs.first(where: { $0.id == candidate.id }), !tab.openedByUser, !tab.paused,
                  tab.ask == nil, tab.id != shown, !busy.contains(tab.id), !loading.contains(tab.id),
                  !handled.contains(tab.id) else { continue }
            let touched = max(candidate.touched, tab.usedAt, (lastUse[tab.id]?.timeIntervalSince1970 ?? 0) * 1000)
            guard touched <= before else { continue }
            if oldest == nil || touched < oldest!.touched { oldest = (tab.id, touched) }
        }
        return oldest?.id
    }

    /// How long the Workdesk must have gone untouched before an agent's work in another tab of the session in view brings
    /// that tab forward. Long enough that someone reading or typing in a page keeps it; short enough that someone watching
    /// sees the work move.
    public static let followQuiet: TimeInterval = 5

    /// How long a deliverable just put in front of the user (published, or opened) keeps the Workdesk from an agent's
    /// browsing: a result he was just shown isn't yanked away for a page.
    public static let deliverableHold: TimeInterval = 30

    /// Settings › Browser's "Bring the agent's tab forward" (on unless turned off): whether an agent's work in a tab comes
    /// forward by itself. A tab that needs the user always does (`summons`).
    public static let followSettingKey = "conch.workbench.followAgent"

    /// What the Workdesk has in front, as far as an agent's tab coming forward goes.
    public enum Front: Equatable, Sendable {
        /// One of the session's browser tabs, by id.
        case browser(String)
        /// A deliverable, or two versions of one compared.
        case deliverable
        /// The session's files, its shell or its terminal: places the user works in, never taken by an agent's work.
        case place
    }

    /// Whether an agent's command in `tab` brings it to the front of the Workdesk: only with following on (`enabled`),
    /// only for the session in view while the Workdesk is on screen (`front`, nil from the conversation alone: the stage
    /// never moves for this, only a press does), in place of another of its browser tabs or a deliverable (never the
    /// files, the shell or the terminal), and only when the user hasn't touched the Workdesk for `followQuiet`. A
    /// deliverable keeps the Workdesk for `deliverableHold` after it was put in front of him (`deliverableSince`: its
    /// filing, or his opening it, whichever is later). A tab in front that needs the user (`frontNeedsYou`) is his until
    /// he answers it: nothing passive takes it. Otherwise the tab gets its dot (`showsActivity`).
    public static func follows(_ tab: Tab, viewing: String?, front: Front?, frontNeedsYou: Bool = false, lastTouch: Date?, deliverableSince: Date? = nil, enabled: Bool = true, now: Date) -> Bool {
        guard enabled, tab.sessionId == viewing, !tab.paused, !frontNeedsYou, let front else { return false }
        switch front {
        case let .browser(shown):
            guard shown != tab.id else { return false }
        case .deliverable:
            if let deliverableSince, now.timeIntervalSince(deliverableSince) < deliverableHold { return false }
        case .place:
            return false
        }
        return quiet(since: lastTouch, now: now)
    }

    /// What a tab that needs the user (`Tab.ask`) does to the Workdesk of the session in view.
    public enum Summons: Equatable, Sendable {
        /// Nothing: another session's, nothing asked, or already in front.
        case stay
        /// The user touched the Workdesk (or, with it off screen, typed) a moment ago: it waits until he has been quiet
        /// for `followQuiet`, then asks again.
        case wait(until: Date)
        /// To the front of the Workdesk, over whatever it shows; with the Workdesk off screen, the stage opens beside the
        /// conversation to show it.
        case bringForward(opensStage: Bool)
    }

    /// A direct request may take the stage: a tab whose agent asked the user to act in it comes to the front of the
    /// Workdesk over anything (a deliverable, the files, the shell), and from the conversation alone opens the Workdesk
    /// beside it, whatever "Bring the agent's tab forward" says. Unless the user touched the Workdesk within `followQuiet`
    /// (`lastTouch`), or, while it is off screen, typed (`lastTyped`: the stage moving would move the composer under his
    /// hands): then it waits until he has been quiet that long. `front` is nil while the Workdesk is off screen.
    public static func summons(_ tab: Tab, viewing: String?, front: Front?, lastTouch: Date?, lastTyped: Date?, now: Date) -> Summons {
        guard tab.ask != nil, tab.sessionId == viewing, front != .browser(tab.id) else { return .stay }
        let touched = [lastTouch, front == nil ? lastTyped : nil].compactMap { $0 }.max()
        if let touched, !quiet(since: touched, now: now) { return .wait(until: touched.addingTimeInterval(followQuiet)) }
        return .bringForward(opensStage: front == nil)
    }

    /// The tab of a session that needs the user: its newest ask.
    public static func asking(in tabs: [Tab], session: String?) -> Tab? {
        guard let session else { return nil }
        return tabs.filter { $0.sessionId == session && $0.ask != nil }.max { ($0.ask?.at ?? 0) < ($1.ask?.at ?? 0) }
    }

    /// The strip under a tab's address bar while its ask waits: who asks, then what.
    public static func askWords(agent: String, reason: String) -> String {
        "\(agent) needs you · \(reason)"
    }

    /// The session row's second line while one of its tabs needs the user: where, then what.
    public static func rowAskLine(reason: String) -> String {
        "Browser tab: \(reason)"
    }

    /// Said under a tab's address bar when its page offers a passkey, which conch's browser can't use yet
    /// (`WorkbenchPasskeys`): WebKit lets only browsers Apple has approved use passkeys. What to do instead, beside Open
    /// in Browser (2026-11-11, Tyler: "passkeys don't work in conch browser yet").
    public static let passkeyWords = "Passkeys don't work in conch's browser yet · sign in with your password or another way, or open this page in your browser"

    /// Said under a session's tabs once conch has closed one of its agent's idle tabs to make room for a new one, at the
    /// tab limit: what went, and where it was, until the user dismisses it. Only an agent's tab left idle a while, with no
    /// ask of the user's waiting or answered lately and nothing typed in it, is ever closed (src/browser-workbench.ts).
    public static func reclaimedWords(host: String) -> String {
        "conch closed an idle agent tab · \(host.isEmpty ? "it" : host), to make room for the agent's new one"
    }

    private static func quiet(since touched: Date?, now: Date) -> Bool {
        guard let touched else { return true }
        return now.timeIntervalSince(touched) >= followQuiet
    }

    /// A tab an agent acted in that isn't the one shown carries a dot until it is looked at.
    public static func showsActivity(_ tab: String, actedIn: Set<String>, shown: String?) -> Bool {
        actedIn.contains(tab) && tab != shown
    }

    /// How long the Agent badge stays after a command ends, so a run of commands reads as one stretch of work rather
    /// than a badge blinking on and off between them.
    public static let agentLinger: TimeInterval = 1.5

    /// What an agent is doing in a tab, in the badge's words. Never what it typed.
    public static func agentWords(op: String) -> String {
        switch op {
        case "open": return "Opening"
        case "read": return "Reading"
        case "click": return "Clicking"
        case "type": return "Typing"
        case "screenshot": return "Capturing"
        default: return "Working"
        }
    }

    /// Where a mark goes over the page: the element's box as the page measured it (CSS pixels from the top left of the
    /// view, `[x, y, width, height]`) times the page's zoom. Nil for anything that isn't a box on screen.
    public static func markRect(box: [Double], scale: Double = 1) -> CGRect? {
        guard box.count == 4, box.allSatisfy(\.isFinite), scale.isFinite, scale > 0, box[2] >= 0, box[3] >= 0 else { return nil }
        let rect = CGRect(x: box[0] * scale, y: box[1] * scale, width: box[2] * scale, height: box[3] * scale)
        return rect.width * rect.height > 0 || rect.width + rect.height > 0 ? rect : nil
    }

    /// How long a tab is left alone before it sleeps (`asleep`): long enough that an agent between two steps, or the user
    /// back from another tab, finds it as it was; short enough that a morning's leftover pages don't hold gigabytes.
    public static let sleepAfter: TimeInterval = 10 * 60

    /// Settings › Browser's "Let idle tabs sleep" (on unless turned off).
    public static let sleepSettingKey = "conch.workbench.sleepIdleTabs"

    /// The tabs that sleep: their pages and web processes go, and the tabs stay as they are, in the strip, on the
    /// sessions file and in `browser_tabs`. A tab sleeps once it has been left alone for `sleepAfter`: it isn't the one
    /// shown (`shown`), no agent's command has run in it (`usedAt`) and none is in flight or waiting in the app (`busy`),
    /// it asks the user nothing (`Tab.ask`), and nobody has looked at or touched it (`touched`, when the app last did,
    /// or last answered a command there). One the app hasn't seen used since it opened goes by `usedAt` alone: its page
    /// would only be loading afresh. A blank tab never sleeps, its address field waiting for the user; pausing agents
    /// changes nothing. A sleeping tab this leaves out wakes: shown, given a command, asked about, used.
    ///
    /// Tyler, 2026-11-02, with 14 tabs open and one WebKit process holding 9.3 GB: "can we like pause the browser tabs of
    /// sessions that aren't using the tabs or something to this effect? there def optimizations we can make without
    /// interrupting the agents who are actively working in tabs right?"
    public static func asleep(_ tabs: [Tab], shown: String?, touched: [String: Date], busy: Set<String>, enabled: Bool = true, now: Date) -> Set<String> {
        guard enabled else { return [] }
        let since = now.addingTimeInterval(-sleepAfter)
        return Set(tabs.filter { tab in
            guard tab.id != shown, !busy.contains(tab.id), tab.ask == nil, !tab.isBlank else { return false }
            let used = Date(timeIntervalSince1970: tab.usedAt / 1000)
            return used <= since && (touched[tab.id] ?? .distantPast) <= since
        }.map(\.id))
    }

    /// How long a command waits for the page of a tab woken for it to load again: until `wokenMargin` before the
    /// command's own deadline, which leaves it the time to run on whatever has loaded. An open waits for nothing: it
    /// goes somewhere else at once.
    public static func wokenLoadBy(op: String, deadline: Date) -> Date? {
        op == "open" ? nil : deadline.addingTimeInterval(-wokenMargin)
    }

    /// The shortest of the commands' own times (src/browser-workbench.ts `BROWSER_OP_MS`) is 12 s: 8 of it for the load.
    public static let wokenMargin: TimeInterval = 4

    /// A sleeping tab's help in the strip.
    public static let asleepWords = "Asleep to save memory. It opens again when you show it, or when an agent uses it."

    /// The tab a session is showing, among its own (oldest first): the reader's pick while it is still open, else the
    /// newest. A pick that closed is no pick, rather than an empty pane where a page used to be.
    public static func shown(in tabs: [Tab], picked: String?) -> Tab? {
        if let picked, let tab = tabs.first(where: { $0.id == picked }) { return tab }
        return tabs.max { $0.openedAt < $1.openedAt }
    }

    /// How new a tab may be and still come to the front when it first appears: past this it was opened while the app
    /// wasn't looking (a relaunch, a daemon that kept its tabs), and is left where it is.
    public static let arrivalWindow: TimeInterval = 20

    /// The tabs that have just arrived: not among those already `known`, and opened within `arrivalWindow` of `now`.
    public static func arrivals(_ tabs: [Tab], known: Set<String>, now: Date) -> [Tab] {
        let since = (now.timeIntervalSince1970 - arrivalWindow) * 1000
        return tabs.filter { !known.contains($0.id) && $0.openedAt >= since }
    }

    /// The arrival to bring to the front: the newest of the session in view. Another session's tab arrives quietly, on
    /// its row, as a new deliverable does.
    public static func front(of arrivals: [Tab], viewing: String?) -> Tab? {
        guard let viewing else { return nil }
        return arrivals.filter { $0.sessionId == viewing }.max { $0.openedAt < $1.openedAt }
    }

    /// The tab's name in the strip: its title, else its host, else its address.
    public static func label(title: String?, url: String) -> String {
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
        if let host = URL(string: url)?.host, !host.isEmpty {
            return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return url.isEmpty ? "New tab" : url
    }

    /// Whether an address may be opened in a tab: http or https, with a host.
    public static func isWeb(_ url: URL?) -> Bool {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return false }
        return url.host?.isEmpty == false
    }

    /// What was typed in the address field, as an address: an http(s) URL as typed; a host (with a port or a path) as
    /// https, or http for this Mac's own servers (localhost, 127.0.0.1, a `.local` name); anything else as a search.
    /// Nil for nothing, and for an address of another kind (`file:`, `javascript:`), which a tab never opens.
    public static func address(typed: String) -> URL? {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if let url = URL(string: text), let scheme = url.scheme?.lowercased(), text.contains("://") || scheme == "javascript" || scheme == "file" || scheme == "about" || scheme == "data" {
            return isWeb(url) ? url : nil
        }
        if !text.contains(where: \.isWhitespace) {
            let host = text.split(separator: "/", maxSplits: 1).first.map(String.init) ?? text
            let name = (host.split(separator: ":").first.map(String.init) ?? host).lowercased()
            let local = name == "localhost" || name == "127.0.0.1" || name == "0.0.0.0" || name.hasSuffix(".local")
            let hostLike = local || (name.contains(".") && !name.hasPrefix(".") && !name.hasSuffix("."))
            if hostLike, let url = URL(string: "\(local ? "http" : "https")://\(text)"), isWeb(url) { return url }
        }
        var search = URLComponents(string: "https://www.google.com/search")!
        search.queryItems = [URLQueryItem(name: "q", value: text)]
        return search.url
    }
}
