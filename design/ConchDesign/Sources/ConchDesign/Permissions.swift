import Foundation
import SwiftUI

// MARK: - What conch asks macOS for

/// The four macOS permissions conch uses, in the words the app shows for them.
///
/// Each one is granted once, to conch.app, and that one grant covers everything that needs it. macOS charges a process's
/// access to its *responsible* process, and a child inherits its parent's: the daemon conch.app starts, and the
/// `osascript` and `sox` the daemon runs, all answer to conch.app (docs/architecture.md, "One grant, to conch.app"). A
/// daemon started from a terminal answers to that terminal instead, which is why Settings says so
/// (`ConchPermissionHost`).
///
/// Settings lists these (`ConchPermissionList`), and onboarding shows the same rows.
public enum ConchPermission: String, CaseIterable, Identifiable, Sendable {
    case accessibility, automation, screenRecording, microphone

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .accessibility: "Accessibility"
        case .automation: "Automation"
        case .screenRecording: "Screen Recording"
        case .microphone: "Microphone"
        }
    }

    /// What it lets conch do, in plain words.
    public var purpose: String {
        switch self {
        case .accessibility:
            "Lets conch see which app and page you're on, and type your replies into Terminal."
        case .automation:
            "Lets conch find your session's Terminal window, bring it forward, and press keys there through System Events."
        case .screenRecording:
            "Lets conch take the picture you draw on and send, record a Show, and snapshot a window for your phone."
        case .microphone:
            "Lets conch hear your spoken replies. What you say is transcribed on this Mac and never uploaded."
        }
    }

    public var symbol: String {
        switch self {
        case .accessibility: "accessibility"
        case .automation: "gearshape.2"
        case .screenRecording: "rectangle.dashed.badge.record"
        case .microphone: "mic"
        }
    }

    /// Its list in System Settings › Privacy & Security, as the pane's own anchor names it.
    public var settingsAnchor: String {
        switch self {
        case .accessibility: "Privacy_Accessibility"
        case .automation: "Privacy_Automation"
        case .screenRecording: "Privacy_ScreenCapture"
        case .microphone: "Privacy_Microphone"
        }
    }

    /// System Settings, open at that list. The Privacy & Security pane still answers to its old preference-pane id, and
    /// takes these anchors, on macOS 13 and later.
    public var settingsURL: URL {
        URL(string: "x-apple.systempreferences:com.apple.preference.security?\(settingsAnchor)")!
    }
}

/// Where one permission stands for conch.
public enum ConchPermissionStatus: Equatable, Sendable {
    case granted
    /// Off, or never turned on. For Accessibility and Screen Recording macOS doesn't say which.
    case denied
    /// macOS hasn't asked yet, so there is nothing to turn on in System Settings until it does.
    case notAsked
    /// On in System Settings, but it reaches conch only once conch opens again.
    case needsRelaunch
    /// Set by whoever manages this Mac.
    case restricted
    /// Can't be read right now, and why.
    case unknown(String)
    /// macOS can answer only once an app is open, and why (2026-11-11): Automation while Terminal or System Events is
    /// closed. It was `unknown`, with no button, so the row was a dead end until something else happened to open them;
    /// Allow… opens them in the background and asks.
    case unanswered(String)
    /// Allowed once, to a build of conch signed differently from this one (2026-11-11). The user reported being told to
    /// grant permissions he had no way to grant. System Settings lists conch with its switch on, so there is nothing
    /// there to turn on, while macOS checks the switch against the build that was signed when it was flipped and
    /// refuses this one. conch knows it when it last saw this permission allowed under another signature
    /// (`ConchPermissionGrantMemory`).
    case grantedToAnotherBuild

    public var label: String {
        switch self {
        case .granted: "Allowed"
        case .denied: "Not allowed"
        case .notAsked: "Not asked yet"
        case .needsRelaunch: "Allowed. Reopen conch to use it."
        case .restricted: "Set by whoever manages this Mac"
        case let .unknown(why): why
        case let .unanswered(why): why
        case .grantedToAnotherBuild: "On in System Settings, but for another build of conch"
        }
    }

    /// The one thing to do about it, or nil when there is nothing conch can do.
    public var action: ConchPermissionAction? {
        switch self {
        case .denied, .grantedToAnotherBuild: .openSettings
        case .notAsked, .unanswered: .ask
        case .needsRelaunch: .reopen
        case .granted, .restricted, .unknown: nil
        }
    }

    /// The way out when the one thing can't finish it (2026-11-11): Reset…, for the two permissions macOS keeps in the
    /// person's own list and lets `tccutil` forget without an administrator. A refused Automation prompt is never shown
    /// again, and System Settings › Automation has no + to add conch by hand, so Open Settings alone left a person who
    /// once pressed Don't Allow nowhere to go. Accessibility and Screen Recording are turned on and off in System
    /// Settings itself, which lists conch once conch has asked, so they have no reset.
    public func secondaryAction(for permission: ConchPermission) -> ConchPermissionAction? {
        switch self {
        case .denied where permission.isResettable, .grantedToAnotherBuild where permission.isResettable: return .reset
        // Turned off and on for this build, these two reach conch only once it starts again.
        case .grantedToAnotherBuild: return .reopen
        default: return nil
        }
    }

    /// What to do, in one line, for the states one button doesn't explain; nil where the label and the button say it all.
    /// One helper line a row at most (2026-11-11): four lines under Automation made the rows twice as tall.
    public func guidance(for permission: ConchPermission) -> String? {
        switch self {
        case .denied:
            switch permission {
            case .automation:
                return "macOS won't ask again. Turn conch on under Automation; if it isn't listed there, Reset… lets conch ask."
            case .microphone:
                return "Turn conch on under Microphone; if it isn't listed there, Reset… lets conch ask."
            case .accessibility:
                return "Open Settings lists conch under Accessibility; turn it on there."
            case .screenRecording:
                return "Turn conch on under Screen Recording."
            }
        case .grantedToAnotherBuild:
            return permission.isResettable
                ? "Turn conch off and on again there, or Reset… and let conch ask."
                : "Turn conch off and on again there, then Reopen conch."
        case .needsRelaunch:
            return "Your sessions keep running while conch reopens."
        case .unanswered:
            return "Allow… opens it in the background, then asks."
        case .granted, .notAsked, .unknown, .restricted:
            return nil
        }
    }

    /// How the row marks it: allowed, a reopen from allowed, off, or nothing to say yet.
    public enum Tone: Equatable, Sendable { case good, almost, needsYou, quiet }

    public var tone: Tone {
        switch self {
        case .granted: .good
        // Allowed already: not attention's red, which would say something is wrong. The button says what is left.
        case .needsRelaunch: .almost
        case .denied, .grantedToAnotherBuild: .needsYou
        case .notAsked, .restricted, .unknown, .unanswered: .quiet
        }
    }

    /// Off for conch whatever System Settings shows: what a feature that needs it is quietly failing for.
    public var isOff: Bool { self == .denied || self == .grantedToAnotherBuild }
}

/// The one button a permission gets, and the way out beside it.
public enum ConchPermissionAction: String, CaseIterable, Sendable {
    /// System Settings at the permission's own list.
    case openSettings
    /// macOS's own prompt, for a permission it hasn't asked about yet.
    case ask
    /// conch opens again, with the store's own relaunch.
    case reopen
    /// macOS forgets conch's answer (`tccutil reset`), after a confirmation, so it asks again when conch next needs it.
    case reset

    /// The canvas's words for the same two buttons (`CanvasToolPill.Notice.Action`), so conch says one thing one way.
    public var title: String {
        switch self {
        case .openSettings: "Open Settings"
        case .ask: "Allow…"
        case .reopen: "Reopen conch"
        case .reset: "Reset…"
        }
    }

    /// The button while its press is under way: disabled, saying what it is doing.
    public var workingTitle: String {
        switch self {
        case .openSettings: "Opening…"
        case .ask: "Asking…"
        case .reopen: "Reopening…"
        case .reset: "Resetting…"
        }
    }

    /// What pressing it does, for the button's help: every button says.
    public func help(for permission: ConchPermission) -> String {
        switch self {
        case .openSettings: "Open System Settings › Privacy & Security › \(permission.title)"
        case .ask: permission == .automation
            ? "Open Terminal and System Events in the background if they aren't, and let macOS ask"
            : "Let macOS ask for \(permission.title)"
        case .reopen: "Quit conch and open it again, with its background service, so the grant reaches it"
        case .reset: "Make macOS forget conch's \(permission.title) answer, after you confirm, so conch can ask again"
        }
    }
}

extension ConchPermission {
    /// Kept in the person's own privacy list, which `tccutil reset` clears for one app without an administrator.
    public var isResettable: Bool { self == .automation || self == .microphone }

    /// `tccutil`'s name for its list.
    public var tccService: String {
        switch self {
        case .accessibility: "Accessibility"
        case .automation: "AppleEvents"
        case .screenRecording: "ScreenCapture"
        case .microphone: "Microphone"
        }
    }

    /// `tccutil reset <service> <bundle id>`: conch's entry and nobody else's.
    public func resetArguments(bundleId: String) -> [String] {
        ["reset", tccService, bundleId]
    }

    /// Said under the row once Reset… worked, while the row offers Allow….
    public static let resetDone = "Reset: macOS forgot its answer."

    /// Reset's confirmation: what macOS forgets, and what happens next.
    public var resetConfirmation: (title: String, message: String) {
        switch self {
        case .automation:
            ("Reset conch's Automation answer?",
             "macOS forgets whether conch may control Terminal and System Events. Nothing else changes. conch asks again the next time it needs them, or press Allow… to be asked now.")
        default:
            ("Reset conch's \(title) answer?",
             "macOS forgets whether conch may use the \(title.lowercased()). Nothing else changes. Press Allow… afterwards and macOS asks again.")
        }
    }
}

// MARK: - Reading what macOS says

/// macOS's raw answers, turned into a status. The Mac app gathers the answers, silently; these decide what they mean.
public enum ConchPermissionReading {
    /// `AXIsProcessTrusted()`, and whether Accessibility then answered conch at all: a trusted process it still refuses
    /// (`kAXErrorAPIDisabled`) was trusted after it started, and gets it on reopening. Nil when that wasn't asked.
    public static func accessibility(trusted: Bool, answered: Bool?) -> ConchPermissionStatus {
        guard trusted else { return .denied }
        return answered == false ? .needsRelaunch : .granted
    }

    /// `CGPreflightScreenCaptureAccess()` in conch itself, and in a process started just now. A running app keeps the
    /// answer it started with; a new process of conch's gets today's, so the two disagreeing means a reopen away. Nil
    /// when the new process couldn't say.
    public static func screenRecording(thisProcess: Bool, newProcess: Bool?) -> ConchPermissionStatus {
        if thisProcess { return .granted }
        return newProcess == true ? .needsRelaunch : .denied
    }

    /// `AVCaptureDevice.authorizationStatus(for: .audio)`, by its raw value.
    public static func microphone(_ raw: Int) -> ConchPermissionStatus {
        switch raw {
        case 0: .notAsked
        case 1: .restricted
        case 2: .denied
        case 3: .granted
        default: .unknown("macOS gave an answer conch doesn't know.")
        }
    }

    /// `AEDeterminePermissionToAutomateTarget` for each app conch sends Apple Events to, asked never to prompt. macOS
    /// answers only for an app that is running, so one that isn't leaves the answer open.
    public static func automation(_ answers: [(app: String, status: Int32)]) -> ConchPermissionStatus {
        let running = answers.filter { $0.status != procNotFound }
        if running.contains(where: { $0.status == notPermitted }) { return .denied }
        if running.contains(where: { $0.status == wouldRequireConsent }) { return .notAsked }
        let closed = answers.filter { $0.status == procNotFound }.map(\.app)
        if !closed.isEmpty {
            let names = closed.count == 1 ? closed[0] : closed.dropLast().joined(separator: ", ") + " and " + closed.last!
            return .unanswered("\(names) \(closed.count == 1 ? "isn't" : "aren't") open, so macOS can't say yet.")
        }
        if !running.isEmpty, running.allSatisfy({ $0.status == 0 }) { return .granted }
        return .unknown("macOS didn't say.")
    }

    /// After an ask: whether macOS showed its prompt at all. An answer of no that comes straight back was given before,
    /// and macOS won't ask again; an app still closed was never asked about. Either way the press needs words, or it
    /// would have done nothing anyone could see (2026-11-11). Nil when the ask got an answer.
    public static func automationAskOutcome(_ answers: [(app: String, status: Int32)]) -> String? {
        if answers.contains(where: { $0.status == notPermitted }) {
            return "macOS said no without asking: it remembers an earlier no. Reset… makes it ask again."
        }
        let closed = answers.filter { $0.status == procNotFound }.map(\.app)
        if !closed.isEmpty {
            return "\(closed.joined(separator: " and ")) wouldn't open, so macOS couldn't ask. Open \(closed.count == 1 ? "it" : "them"), then press Allow… again."
        }
        if answers.contains(where: { $0.status == wouldRequireConsent }) {
            return "macOS didn't show its prompt. Open Settings and turn conch on under Automation, or Reset… and try again."
        }
        return nil
    }

    /// After the microphone's ask: a no that came back without a prompt was given before.
    public static func microphoneAskOutcome(granted: Bool, askedBefore: Bool) -> String? {
        guard !granted, askedBefore else { return nil }
        return "macOS said no without asking: it remembers an earlier no. Open Settings, or Reset… to be asked again."
    }

    /// `errAEEventNotPermitted`, `errAEEventWouldRequireUserConsent` and `procNotFound`, from CoreServices.
    public static let notPermitted: Int32 = -1743
    public static let wouldRequireConsent: Int32 = -1744
    public static let procNotFound: Int32 = -600
}

// MARK: - A grant made to another build

/// Which build of conch macOS last let use a permission (2026-11-11). macOS checks a grant against the code signature of
/// the build that was running when the switch was flipped: a rebuild signed with another certificate, or one signed only
/// for this Mac, is a new app to it, and System Settings still shows conch's switch on. Nothing macOS lets an app read
/// says so, so conch remembers the signature it last saw allowed and compares.
public enum ConchPermissionGrantMemory {
    /// The status to show: what macOS said, unless it says no to this build after saying yes to another.
    public static func status(_ read: ConchPermissionStatus, lastAllowedBuild: String?, thisBuild: String?) -> ConchPermissionStatus {
        guard read == .denied, let lastAllowedBuild, let thisBuild, lastAllowedBuild != thisBuild else { return read }
        return .grantedToAnotherBuild
    }

    /// What to remember after a read: this build, once it is allowed (a reopen away counts); otherwise what was.
    public static func remember(_ read: ConchPermissionStatus, lastAllowedBuild: String?, thisBuild: String?) -> String? {
        switch read {
        case .granted, .needsRelaunch: thisBuild ?? lastAllowedBuild
        default: lastAllowedBuild
        }
    }

    /// Said under a row when System Settings was opened for it and conch came back to find it still off. The switch may
    /// be one System Settings shows on for another build, which conch has no way to read: the off-and-on fix, said where
    /// the person is looking.
    public static func stillOff(_ permission: ConchPermission) -> String {
        "Still off. If conch's switch under \(permission.title) is already on, it is for another build: turn it off and on again."
    }
}

// MARK: - When something stopped for want of one

/// A feature that stopped, or went quiet, because conch lacks a permission: what the app says about it where it happened.
/// In the order they are worth saying: the first that applies is the one shown.
public enum ConchPermissionTrouble: String, CaseIterable, Sendable {
    /// The daemon's keystrokes were refused (`accessibility-permission-denied`).
    case typing
    /// The daemon's Apple Events to Terminal or System Events were refused (`automation-permission-denied`).
    case controlling
    /// The microphone is off for conch, so the daemon's recorder hears silence.
    case hearing
    /// A picture of the screen was refused.
    case screen
    /// Without Accessibility the front-window observer knows only which app is in front.
    case screenContext

    public var permission: ConchPermission {
        switch self {
        case .typing, .screenContext: .accessibility
        case .controlling: .automation
        case .hearing: .microphone
        case .screen: .screenRecording
        }
    }

    /// In conch's voice: what couldn't happen, and where to fix it.
    public var line: String {
        switch self {
        case .typing: "conch can't type into Terminal: allow conch in Accessibility."
        case .controlling: "conch can't control Terminal: allow conch in Automation."
        case .hearing: "conch can't hear you: allow conch in Microphone."
        case .screen: "conch can't see your screen: allow conch in Screen Recording."
        case .screenContext: "conch sees only which app is in front: allow conch in Accessibility to see the page or document too."
        }
    }

    /// The trouble a send's failure names, from the daemon's own code (`src/inject.ts`); nil for any other reason.
    public init?(sendFailure reason: String?) {
        switch reason {
        case "accessibility-permission-denied": self = .typing
        case "automation-permission-denied": self = .controlling
        default: return nil
        }
    }

    /// The daemon's: macOS asks whoever started the daemon about these, which is conch only when conch started it.
    public var isDaemons: Bool { self == .typing || self == .controlling || self == .hearing }
}

/// The line the app shows for a trouble, with its one button.
public struct ConchPermissionNotice: Equatable, Sendable {
    public let trouble: ConchPermissionTrouble
    public let text: String
    public let action: ConchPermissionAction?
    /// The way out beside it, as the Settings row offers it: Reset… where macOS won't ask again.
    public let secondary: ConchPermissionAction?

    public var permission: ConchPermission { trouble.permission }

    public init(trouble: ConchPermissionTrouble, status: ConchPermissionStatus) {
        self.trouble = trouble
        secondary = status.secondaryAction(for: trouble.permission)
        switch status {
        case .needsRelaunch:
            text = "\(trouble.permission.title) is on for conch: reopen conch to finish."
            action = .reopen
        case .grantedToAnotherBuild:
            text = "\(trouble.permission.title) is on for an earlier build of conch, not this one: turn conch off and on again in System Settings."
            action = .openSettings
        case .unanswered:
            text = trouble.line
            action = .ask
        case .restricted:
            text = trouble.line
            action = nil
        case .notAsked:
            text = trouble.line
            action = .ask
        case .granted, .denied, .unknown:
            text = trouble.line
            action = .openSettings
        }
    }

    /// The notice to show now, if any.
    ///
    /// `noted` are the troubles that happened this launch (a send refused), newest last; a missing Accessibility grant
    /// and a microphone turned off are troubles whenever they hold, since everything that needs them is quietly failing.
    /// A permission that is granted now has fixed its trouble. `daemonIsConchs` is false when the daemon was started by
    /// something else: macOS asks that, not conch, so conch's own grants say nothing about the daemon's troubles.
    public static func current(
        noted: [ConchPermissionTrouble],
        statuses: [ConchPermission: ConchPermissionStatus],
        dismissed: Set<ConchPermissionTrouble> = [],
        daemonIsConchs: Bool
    ) -> ConchPermissionNotice? {
        var troubles = Set(noted)
        if statuses[.microphone]?.isOff == true { troubles.insert(.hearing) }
        if let accessibility = statuses[.accessibility], accessibility.isOff || accessibility == .needsRelaunch {
            troubles.insert(.screenContext)
        }
        for trouble in ConchPermissionTrouble.allCases where troubles.contains(trouble) {
            if dismissed.contains(trouble) || (trouble.isDaemons && !daemonIsConchs) { continue }
            let status = statuses[trouble.permission] ?? .unknown("")
            if status == .granted { continue }
            return ConchPermissionNotice(trouble: trouble, status: status)
        }
        return nil
    }
}

/// Who macOS asks when the daemon types and listens: whoever started it.
public enum ConchPermissionHost {
    /// A caution for Settings when that isn't conch; nil when it is, or when nobody knows. `startedBy` is the daemon's
    /// own record of it (`daemon-identity.ts`): "app", "terminal" or "launchd".
    public static func caution(startedBy: String?) -> String? {
        switch startedBy {
        case "terminal":
            "conch's daemon was started from a terminal, so macOS checks that terminal's permissions when it types and listens, not conch's. Stop it there, and conch starts its own."
        case "launchd":
            "conch's daemon was started by the launchd service, so macOS checks bun's permissions when it types and listens, not conch's. Let the app own it to use conch's."
        default:
            nil
        }
    }

    /// A caution when this build is signed only for this Mac (ad hoc): macOS sees each such rebuild as a new app, so a
    /// grant never carries over from the last one.
    public static func signatureCaution(adHoc: Bool) -> String? {
        adHoc
            ? "This build of conch is signed only for this Mac, so macOS treats every rebuild as a new app and its switches don't carry over. Turn conch off and on again in each list after a rebuild."
            : nil
    }
}

// MARK: - On screen

/// The one button, as the canvas pill's notice draws its first: ink, in a capsule. `quiet` is the way out beside it
/// (Reset…): the same capsule, outlined, so the row still has one thing to do first.
public struct ConchPermissionButton: View {
    let action: ConchPermissionAction
    let font: Font
    let height: CGFloat
    let quiet: Bool
    let working: Bool
    let help: String?
    let run: () -> Void

    public init(_ action: ConchPermissionAction, font: Font = ConchType.secondary.weight(.semibold), height: CGFloat = 24,
                quiet: Bool = false, working: Bool = false, help: String? = nil, run: @escaping () -> Void) {
        self.action = action
        self.font = font
        self.height = height
        self.quiet = quiet
        self.working = working
        self.help = help
        self.run = run
    }

    public var body: some View {
        Button(action: run) {
            // Under way, it steps back to the quiet capsule with readable words: faded ink measured too low to read.
            Text(working ? action.workingTitle : action.title)
                .font(font)
                .foregroundStyle(working ? ConchColor.textSecondary : quiet ? ConchColor.textPrimary : ConchColor.onAccent)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 11)
                .frame(height: height)
                .background(Capsule().fill(quiet || working ? ConchColor.fill : ConchColor.accent))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(working)
        .help(help ?? action.title)
    }
}

/// One permission as Settings and onboarding show it: what it is for, where it stands, what to do when one button doesn't
/// say it all, and the button (with Reset… beside it where macOS won't ask again).
public struct ConchPermissionRow: View {
    let permission: ConchPermission
    let status: ConchPermissionStatus
    /// Something that went wrong doing the one thing: a reopen that didn't happen, Settings that wouldn't open.
    let note: String?
    /// What a press is doing, or what it did, in conch's quiet voice: "Reopening conch…", "Reset. macOS asks again…".
    /// Every button says something visible (2026-11-11): a press that changed nothing on screen read as a broken button.
    let progress: String?
    /// The press under way: its button says so and can't be pressed again (2026-11-11).
    let working: ConchPermissionAction?
    /// Its buttons step back to the quiet capsule, while a caution above has the first thing to do.
    let quietButtons: Bool
    /// The longer words under the status (`guidance(for:)`). Onboarding's rows leave them to its own guide.
    let showsGuidance: Bool
    let titleFont: Font
    let detailFont: Font
    let statusFont: Font
    let onAction: (ConchPermissionAction) -> Void

    public init(
        permission: ConchPermission,
        status: ConchPermissionStatus,
        note: String? = nil,
        progress: String? = nil,
        working: ConchPermissionAction? = nil,
        quietButtons: Bool = false,
        showsGuidance: Bool = false,
        titleFont: Font = ConchType.uiEmphasis,
        detailFont: Font = ConchType.secondary,
        statusFont: Font = ConchType.meta,
        onAction: @escaping (ConchPermissionAction) -> Void
    ) {
        self.permission = permission
        self.status = status
        self.note = note
        self.progress = progress
        self.working = working
        self.quietButtons = quietButtons
        self.showsGuidance = showsGuidance
        self.titleFont = titleFont
        self.detailFont = detailFont
        self.statusFont = statusFont
        self.onAction = onAction
    }

    public var body: some View {
        HStack(alignment: .center, spacing: ConchSpace.x4) {
            Image(systemName: permission.symbol)
                .font(.system(size: 15, weight: .regular))
                .foregroundStyle(ConchColor.textSecondary)
                .frame(width: 22)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(permission.title)
                    .font(titleFont)
                    .foregroundStyle(ConchColor.textPrimary)
                Text(permission.purpose)
                    .font(detailFont)
                    .foregroundStyle(ConchColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Self.mark(status.tone)
                    Text(status.label)
                        .font(statusFont)
                        .foregroundStyle(status.tone == .needsYou ? AnyShapeStyle(ConchColor.attention) : AnyShapeStyle(ConchColor.textSecondary))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 1)
                // What a press did, or went wrong, takes the helper's place: one line under the status at most.
                if showsGuidance, progress == nil, note == nil, let guidance = status.guidance(for: permission) {
                    // Under the status, on its words' column (the 7-point dot and its 6-point gap).
                    Text(guidance)
                        .font(statusFont)
                        .foregroundStyle(ConchColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, 13)
                }
                // In the helper's place and weight, in the primary colour: what a press did, without the line jumping.
                if let progress {
                    Text(progress)
                        .font(statusFont)
                        .foregroundStyle(ConchColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, 13)
                }
                if let note {
                    Text(note)
                        .font(statusFont)
                        .foregroundStyle(ConchColor.attention)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, 13)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // The way out first, the one thing last, at the row's edge where every row's button sits.
            HStack(spacing: ConchSpace.x2) {
                if let secondary = status.secondaryAction(for: permission) {
                    ConchPermissionButton(secondary, height: 26, quiet: true, working: working == secondary,
                                          help: secondary.help(for: permission)) { onAction(secondary) }
                        .disabled(working != nil)
                }
                if let action = status.action {
                    ConchPermissionButton(action, height: 26, quiet: quietButtons, working: working == action, help: action.help(for: permission)) { onAction(action) }
                        .disabled(working != nil)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(permission.title): \(status.label)")
    }

    /// The dot before the status: ready's green when allowed, its ring when a reopen away, attention's when off.
    @ViewBuilder
    static func mark(_ tone: ConchPermissionStatus.Tone) -> some View {
        switch tone {
        case .good: Circle().fill(ConchColor.ready).frame(width: 7, height: 7)
        case .almost: Circle().strokeBorder(ConchColor.ready, lineWidth: 1.5).frame(width: 7, height: 7)
        case .needsYou: Circle().fill(ConchColor.attention).frame(width: 7, height: 7)
        case .quiet: Circle().fill(ConchColor.quiet).frame(width: 7, height: 7)
        }
    }
}

/// Every permission, one row each, under whatever caution applies to who macOS is asking.
public struct ConchPermissionList: View {
    let statuses: [ConchPermission: ConchPermissionStatus]
    let notes: [ConchPermission: String]
    let progress: [ConchPermission: String]
    let working: [ConchPermission: ConchPermissionAction]
    let cautions: [String]
    let cautionAction: (title: String, run: () -> Void)?
    let titleFont: Font
    let detailFont: Font
    let statusFont: Font
    let inset: CGFloat
    let onAction: (ConchPermission, ConchPermissionAction) -> Void

    public init(
        statuses: [ConchPermission: ConchPermissionStatus],
        notes: [ConchPermission: String] = [:],
        progress: [ConchPermission: String] = [:],
        working: [ConchPermission: ConchPermissionAction] = [:],
        caution: String? = nil,
        moreCautions: [String] = [],
        cautionAction: (title: String, run: () -> Void)? = nil,
        titleFont: Font = ConchType.uiEmphasis,
        detailFont: Font = ConchType.secondary,
        statusFont: Font = ConchType.meta,
        inset: CGFloat = ConchSpace.x5,
        onAction: @escaping (ConchPermission, ConchPermissionAction) -> Void
    ) {
        self.statuses = statuses
        self.notes = notes
        self.progress = progress
        self.working = working
        self.cautions = [caution].compactMap { $0 } + moreCautions
        self.cautionAction = cautionAction
        self.titleFont = titleFont
        self.detailFont = detailFont
        self.statusFont = statusFont
        self.inset = inset
        self.onAction = onAction
    }

    public var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(cautions.enumerated()), id: \.offset) { index, caution in
                HStack(alignment: .center, spacing: ConchSpace.x3) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(ConchColor.attention)
                    Text(caution)
                        .font(detailFont)
                        .foregroundStyle(ConchColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    // The button belongs to the daemon's caution, the first.
                    if index == 0, let cautionAction {
                        Button(action: cautionAction.run) {
                            Text(cautionAction.title)
                                .font(ConchType.secondary.weight(.semibold))
                                .foregroundStyle(ConchColor.onAccent)
                                .fixedSize()
                                .padding(.horizontal, 11)
                                .frame(height: 26)
                                .background(Capsule().fill(ConchColor.accent))
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, inset)
                .padding(.vertical, ConchSpace.x3)
                .background(ConchColor.surfaceRaised)
                Rectangle().fill(ConchColor.hairline).frame(height: 1)
            }
            ForEach(Array(ConchPermission.allCases.enumerated()), id: \.element) { index, permission in
                if index > 0 {
                    Rectangle().fill(ConchColor.hairline).frame(height: 1).padding(.horizontal, inset)
                }
                ConchPermissionRow(
                    permission: permission,
                    status: statuses[permission] ?? .unknown("Checking…"),
                    note: notes[permission],
                    progress: progress[permission],
                    working: working[permission],
                    // The caution's button is the first thing to do while it stands.
                    quietButtons: cautionAction != nil,
                    showsGuidance: true,
                    titleFont: titleFont,
                    detailFont: detailFont,
                    statusFont: statusFont,
                    onAction: { onAction(permission, $0) }
                )
                .padding(.horizontal, inset)
                .padding(.vertical, 15)
            }
        }
    }
}

/// A trouble's line, as a bar in conch's window: the permission's mark, the words, its one button, and a way to put it
/// away until it happens again.
public struct ConchPermissionNoticeBar: View {
    let notice: ConchPermissionNotice
    let font: Font
    let onAction: (ConchPermissionAction) -> Void
    let onDismiss: (() -> Void)?

    public init(
        notice: ConchPermissionNotice,
        font: Font = ConchType.secondary,
        onAction: @escaping (ConchPermissionAction) -> Void,
        onDismiss: (() -> Void)? = nil
    ) {
        self.notice = notice
        self.font = font
        self.onAction = onAction
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(spacing: 10) {
            Image(systemName: notice.permission.symbol)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ConchColor.attention)
                .accessibilityHidden(true)
            Text(notice.text)
                .font(font)
                .foregroundStyle(ConchColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            if let secondary = notice.secondary {
                ConchPermissionButton(secondary, font: ConchType.meta.weight(.semibold), height: 22, quiet: true,
                                      help: secondary.help(for: notice.permission)) { onAction(secondary) }
            }
            if let action = notice.action {
                ConchPermissionButton(action, font: ConchType.meta.weight(.semibold), height: 22,
                                      help: action.help(for: notice.permission)) { onAction(action) }
            }
            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(ConchColor.textSecondary)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ConchColor.surfaceRaised)
    }
}
