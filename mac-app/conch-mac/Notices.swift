import AppKit
import Combine
import ConchDesign
import SwiftUI

/// Everything the window has to SAY, above the work.
///
/// These seven notices were stacked inline in `DashboardView.body`, between the header and the
/// sidebar/stage split — which is exactly where the workspace spec needs the stage to become an
/// inset panel. They are one view now, in the order they were in: a stale build, a daemon that
/// is not running, whichever of the three audio states holds (C9b Cut B), a transient audio
/// message, and the plugin hint.
///
/// It reads the same three environment objects the dashboard does; they are injected, not
/// plumbed, so nothing had to be passed in.
struct WorkspaceNotices: View {
    @EnvironmentObject private var store: StateStore
    @EnvironmentObject private var daemon: DaemonHost
    @EnvironmentObject private var audio: AudioHolderStore

    /// Nil while conch is working, so the bar only appears when it earns its
    /// space. A daemon we adopted from a terminal is working fine and needs no
    /// banner — it is simply not ours to stop.
    private var daemonTrouble: String? {
        switch daemon.state {
        case .running, .adopted: return nil
        case .starting: return "Starting conch…"
        case .stopped: return "conch is off."
        case .failed(let reason): return reason
        }
    }

    var body: some View {
        VStack(spacing: 0) {
    if store.staleBuild {
        HStack(spacing: 10) {
            Image(systemName: "arrow.trianglehead.2.clockwise")
                .font(.system(size: 10.5, weight: .medium))
            Text(store.relaunchFailure ?? "A newer conch is installed — this window is still running the old one.")
                .font(ConchTypography.font(size: 11.5))
                .textSelection(.enabled)
            Spacer(minLength: 8)
            Button("Relaunch") { store.relaunchForNewBuild() }
                .buttonStyle(.plain)
                .font(ConchTypography.font(size: 11, weight: .medium))
                .foregroundStyle(ConchPalette.statusQuiet)
        }
        .foregroundStyle(ConchPalette.statusWaiting)
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ConchPalette.raised)

        Rectangle()
            .fill(ConchPalette.divider)
            .frame(height: 1)
    }

    // An unreviewed build of this app (scripts/build-app.sh's provenance stamp): for as long as it is installed.
    BuildProvenanceNoticeLine()

    // The daemon runs inside this app, so when it is down the app
    // is the only place that can say so. Silence here is what
    // "couldn't reach your Mac" looked like from the outside.
    if let trouble = daemonTrouble {
        HStack(spacing: 10) {
            Image(systemName: "bolt.horizontal.circle")
                .font(.system(size: 10.5, weight: .medium))
            Text(trouble)
                .font(ConchTypography.font(size: 11.5))
            Spacer(minLength: 8)
            Button("Start", action: daemon.start)
                .buttonStyle(.plain)
                .font(ConchTypography.font(size: 11, weight: .medium))
                .foregroundStyle(ConchPalette.statusQuiet)
        }
        .foregroundStyle(ConchPalette.statusWaiting)
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ConchPalette.raised)

        Rectangle()
            .fill(ConchPalette.divider)
            .frame(height: 1)
    }

    // The daemon stopped answering and the app replaced it (DaemonHealth): said once, until read, so a frozen
    // minute that healed itself is not a mystery.
    if let notice = daemon.recoveryNotice {
        HStack(spacing: 10) {
            Image(systemName: "arrow.clockwise.circle")
                .font(.system(size: 10.5, weight: .medium))
            Text(notice)
                .font(ConchTypography.font(size: 11.5))
                .textSelection(.enabled)
            Spacer(minLength: 8)
            Button("OK", action: daemon.dismissRecoveryNotice)
                .buttonStyle(.plain)
                .font(ConchTypography.font(size: 11, weight: .medium))
                .foregroundStyle(ConchPalette.statusQuiet)
        }
        .foregroundStyle(ConchPalette.statusWaiting)
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ConchPalette.raised)

        Rectangle()
            .fill(ConchPalette.divider)
            .frame(height: 1)
    }

    // Sessions that were running when the Mac went down: brought back, or held to bring back (src/restart-recovery.ts).
    RestoreNoticeLine()

    // Something kept failing and a runaway guard stopped conch doing more of it (src/runaway.ts): said once, plainly.
    RunawayGuardNoticeLine()

    // A conch bug worth more than the gear's dot (src/failure-triage.ts `alertWorthy`), until it is seen.
    FailureAlertNoticeLine()

    // The first launch opened conch at login: said once, here, when setup's welcome didn't say it (`LoginItem`).
    LoginItemNoticeLine()

    // Whatever stopped for want of a macOS permission, with the button that fixes it: a refused keystroke, the mic
    // turned off, the front window read as the app alone (`PermissionNoticeLine`).
    PermissionNoticeLine()

    // The natural voices, only when it matters: setting up or coming back (quiet), stopped for good (one action), back
    // (briefly). Nothing while they're healthy (`NaturalVoicesNotices`).
    NaturalVoicesNoticeLine()

    // C9b Cut B. Another Mac holds this one's voice and ear: say so,
    // and offer the one control that changes it. Typed sends and
    // everything else keep working; only the mic and the mode
    // control below are dimmed.
    if let host = audio.controlledBy {
        HStack(spacing: 10) {
            Image(systemName: "speaker.slash")
                .font(.system(size: 10.5, weight: .medium))
            Text("Controlled by \(host) —")
                .font(ConchTypography.font(size: 11.5))
            Button("Take it", action: audio.takeIt)
                .buttonStyle(.plain)
                .font(ConchTypography.font(size: 11, weight: .medium))
                .foregroundStyle(ConchPalette.brandCyan)
            Spacer(minLength: 8)
        }
        .foregroundStyle(ConchPalette.textDim)
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ConchPalette.raised)

        Rectangle()
            .fill(ConchPalette.divider)
            .frame(height: 1)
    } else if !audio.silentHosts.isEmpty {
        // Drawn from the PEER's document, and only while it is online.
        HStack(spacing: 10) {
            Image(systemName: "speaker.wave.2")
                .font(.system(size: 10.5, weight: .medium))
            Text("You hold audio · \(audio.silentHosts.joined(separator: ", ")) is silent")
                .font(ConchTypography.font(size: 11.5))
            Spacer(minLength: 8)
            Button("Give it back", action: audio.releaseAll)
                .buttonStyle(.plain)
                .font(ConchTypography.font(size: 11, weight: .medium))
                .foregroundStyle(ConchPalette.textDim)
        }
        .foregroundStyle(ConchPalette.brandCyan)
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ConchPalette.raised)

        Rectangle()
            .fill(ConchPalette.divider)
            .frame(height: 1)
    } else if !audio.takeableHosts.isEmpty {
        // Both Macs local: the first transfer has to start somewhere.
        HStack(spacing: 10) {
            Image(systemName: "speaker.wave.1")
                .font(.system(size: 10.5, weight: .medium))
            Text("\(audio.takeableHosts.joined(separator: ", ")) speaks for itself —")
                .font(ConchTypography.font(size: 11.5))
            Button("Take it", action: audio.takeIt)
                .buttonStyle(.plain)
                .font(ConchTypography.font(size: 11, weight: .medium))
                .foregroundStyle(ConchPalette.brandCyan)
            Spacer(minLength: 8)
        }
        .foregroundStyle(ConchPalette.textDim)
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ConchPalette.raised)

        Rectangle()
            .fill(ConchPalette.divider)
            .frame(height: 1)
    }
    if let note = audio.message {
        Text(note)
            .font(ConchTypography.font(size: 11))
            .foregroundStyle(ConchPalette.statusWaiting)
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    if store.pluginHintVisible {
        PluginHintBar(onDismiss: store.dismissPluginHint)
        Rectangle()
            .fill(ConchPalette.divider)
            .frame(height: 1)
    }
        }
    }
}

/// An unreviewed conch.app (ConchDesign `BuildProvenance`): one quiet line, with nothing to press or dismiss, until a
/// reviewed build replaces this one. Read once, at launch, from this app's own Info.plist, which its signature covers.
private struct BuildProvenanceNoticeLine: View {
    static let build = BuildProvenance.unreviewed(info: Bundle.main.infoDictionary ?? [:])

    var body: some View {
        if let build = Self.build {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.shield")
                    .font(.system(size: 10.5, weight: .medium))
                Text(build.text)
                    .font(ConchTypography.font(size: 11.5))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                    .help(Self.why(build))
                Spacer(minLength: 8)
            }
            .foregroundStyle(ConchPalette.textDim)
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ConchPalette.raised)

            Rectangle()
                .fill(ConchPalette.divider)
                .frame(height: 1)
        }
    }

    static func why(_ build: UnreviewedBuild) -> String {
        let made = build.stamped
            ? "This conch.app wasn't built from a clean checkout at origin/main: it was installed with --unreviewed."
            : "This conch.app carries no build stamp, so it can't be taken for reviewed code."
        let session = build.startedBy.map { " It was built under conch session \($0)." } ?? ""
        return made + session + " A reviewed build (scripts/build-app.sh at origin/main) replaces this line."
    }
}

/// The first launch's line about opening at login, until OK: macOS has shown its own notice, and this names it. When
/// macOS wants it allowed, or refused it, the line says so with the button to System Settings › General › Login Items.
/// What happened to the sessions that were running when the Mac restarted. Brought back: said once, with OK. Held,
/// because conch had been quit before the restart and can't know what was closed after: the person decides.
private struct RestoreNoticeLine: View {
    @EnvironmentObject private var store: StateStore

    var body: some View {
        if let restore = store.state?.restore, !restore.restored.isEmpty || !restore.offered.isEmpty {
            HStack(spacing: 10) {
                Image(systemName: "arrow.uturn.backward.circle")
                    .font(.system(size: 10.5, weight: .medium))
                Text(Self.sentence(restore))
                    .font(ConchTypography.font(size: 11.5))
                    .lineLimit(2)
                    .help((restore.offered.isEmpty ? restore.restored : restore.offered).map(\.label).joined(separator: "\n"))
                Spacer(minLength: 8)
                if restore.offered.isEmpty {
                    Button("OK", action: store.dismissRestored)
                        .buttonStyle(.plain)
                        .font(ConchTypography.font(size: 11, weight: .medium))
                        .foregroundStyle(ConchPalette.statusQuiet)
                } else {
                    Button("Not now") { store.restoreSessions(accept: false) }
                        .buttonStyle(.plain)
                        .font(ConchTypography.font(size: 11, weight: .medium))
                        .foregroundStyle(ConchPalette.textDim)
                    Button("Bring them back") { store.restoreSessions(accept: true) }
                        .buttonStyle(.plain)
                        .font(ConchTypography.font(size: 11, weight: .medium))
                        .foregroundStyle(ConchPalette.statusQuiet)
                }
            }
            .foregroundStyle(ConchPalette.statusWaiting)
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ConchPalette.raised)

            Rectangle()
                .fill(ConchPalette.divider)
                .frame(height: 1)
        }
    }

    static func sentence(_ restore: PublishedState.RestoreReport) -> String {
        if !restore.offered.isEmpty {
            let count = restore.offered.count
            return "\(count) session\(count == 1 ? " was" : "s were") running before your Mac restarted, while conch was closed."
        }
        let names = restore.restored.prefix(2).map(\.label).joined(separator: ", ")
        let more = restore.restored.count > 2 ? " and \(restore.restored.count - 2) more" : ""
        return "Brought back \(names)\(more) after your Mac restarted. They run in the background now."
    }
}

/// A runaway guard tripped (src/runaway.ts, docs/runaway-guards.md): conch stopped restarting a worker that kept dying,
/// reached its ceiling on processes, or stopped bringing sessions back on its own. One plain line for the newest, while
/// it lasts; OK hides the trips on screen, and a guard that trips again says so again. Nothing to press but OK: each
/// guard tries again by itself, and the line says when.
private struct RunawayGuardNoticeLine: View {
    @EnvironmentObject private var store: StateStore
    @State private var dismissed: Set<String> = []

    var body: some View {
        let trips = RunawayGuardNotice.showing(store.state?.guards ?? [], dismissed: dismissed)
        if let trip = trips.first {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.arrow.circlepath")
                    .font(.system(size: 10.5, weight: .medium))
                Text(RunawayGuardNotice.sentence(trip, more: trips.count - 1))
                    .font(ConchTypography.font(size: 11.5))
                    .lineLimit(2)
                    .textSelection(.enabled)
                    .help(trips.map { [$0.what, $0.detail].compactMap { $0 }.joined(separator: ": ") }.joined(separator: "\n"))
                Spacer(minLength: 8)
                Button("OK") { dismissed.formUnion(trips.map(\.id)) }
                    .buttonStyle(.plain)
                    .font(ConchTypography.font(size: 11, weight: .medium))
                    .foregroundStyle(ConchPalette.statusQuiet)
            }
            .foregroundStyle(ConchPalette.statusWaiting)
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ConchPalette.raised)

            Rectangle()
                .fill(ConchPalette.divider)
                .frame(height: 1)
        }
    }
}

/// A conch bug that matters, in the window, not only as a dot on the gear (2026-11-11). The user asked whether the issues
/// in the app's settings had been seen. 47 tickets had piled up behind that dot. One line for the newest a delivery
/// that failed, one seen a third time, or one back after its fix; Show opens Settings › Failures, which marks it seen,
/// and Later marks it seen from here. It comes back only when the ticket opens again.
private struct FailureAlertNoticeLine: View {
    @EnvironmentObject private var store: StateStore
    @State private var dismissed: Set<String> = []

    var body: some View {
        if let alert = store.state?.failures?.alert, !dismissed.contains(alert.id) {
            HStack(spacing: 10) {
                Image(systemName: "ladybug")
                    .font(.system(size: 10.5, weight: .medium))
                Text(FailureTickets.alertSentence(number: alert.number, title: alert.title, count: alert.count))
                    .font(ConchTypography.font(size: 11.5))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .help("\(alert.operation): \(FailureTickets.displayTitle(alert.title))")
                Spacer(minLength: 8)
                Button("Show") { SettingsRouter.shared.open(.failures) }
                    .buttonStyle(.plain)
                    .font(ConchTypography.font(size: 11, weight: .medium))
                    .foregroundStyle(ConchPalette.statusQuiet)
                Button("Later") {
                    dismissed.insert(alert.id)
                    Task { _ = await ConchSocketClient().request(FailureTicketsRequest.act(id: alert.id, action: .seen), timeout: 4) }
                }
                .buttonStyle(.plain)
                .font(ConchTypography.font(size: 11, weight: .medium))
                .foregroundStyle(ConchPalette.textDim)
            }
            .foregroundStyle(ConchPalette.statusWaiting)
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ConchPalette.raised)

            Rectangle()
                .fill(ConchPalette.divider)
                .frame(height: 1)
        }
    }
}

private struct LoginItemNoticeLine: View {
    @ObservedObject private var login = LoginItem.shared

    var body: some View {
        if login.announceInWindow, let line = login.announcement {
            HStack(spacing: 10) {
                Image(systemName: "power.circle")
                    .font(.system(size: 10.5, weight: .medium))
                Text(line.words)
                    .font(ConchTypography.font(size: 11.5))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if line.opensLoginItems {
                    Button(LoginItemLine.openLoginItems, action: login.openLoginItems)
                        .buttonStyle(.plain)
                        .font(ConchTypography.font(size: 11, weight: .medium))
                        .foregroundStyle(ConchPalette.brandCyan)
                }
                Button("OK", action: login.dismissAnnouncement)
                    .buttonStyle(.plain)
                    .font(ConchTypography.font(size: 11, weight: .medium))
                    .foregroundStyle(ConchPalette.statusQuiet)
            }
            .foregroundStyle(line.opensLoginItems ? ConchPalette.statusWaiting : ConchPalette.textDim)
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ConchPalette.raised)

            Rectangle()
                .fill(ConchPalette.divider)
                .frame(height: 1)
        }
    }
}

/// One quiet line telling the user the editor plugin exists.
private struct PluginHintBar: View {
    let onDismiss: () -> Void
    @State private var copied = false

    private static let command = "/plugin marketplace add Blueprint-Studio-AI/claude-code-marketplace"

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "puzzlepiece.extension")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(ConchPalette.textDim)

            Text("Talk to your sessions from inside Claude Code or Codex — add the conch plugin.")
                .font(ConchTypography.font(size: 11.5))
                .foregroundStyle(ConchPalette.textDim)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 8)

            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(Self.command, forType: .string)
                copied = true
            } label: {
                Text(copied ? "Copied" : "Copy command")
                    .font(ConchTypography.font(size: 11))
                    .foregroundStyle(copied ? ConchPalette.statusQuiet : ConchPalette.textPrimary)
            }
            .buttonStyle(.plain)
            .help(Self.command)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(ConchPalette.textDim)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .background(ConchPalette.raised)
    }
}

/// The natural voices' calm line (`NaturalVoicesNotices`, ConchDesign), kept for the window's notices and the control bar:
/// the daemon's published status stepped through the rules, what was dismissed remembered across launches, and the back
/// line faded on time. One for the app, installed beside the menu bar item.
@MainActor
final class NaturalVoicesNoticeStore: ObservableObject {
    static let shared = NaturalVoicesNoticeStore()
    static let memoryKey = "conch.naturalVoicesNotice"

    @Published private(set) var notice: NaturalVoicesNotice?
    /// The daemon's own sentence, for Settings and the line's help.
    @Published private(set) var detail: String?
    private var memory: NaturalVoicesNoticeMemory
    private var report: NaturalVoicesReport?
    private var subscription: AnyCancellable?
    private var fade: Task<Void, Never>?

    private init() {
        memory = UserDefaults.standard.data(forKey: Self.memoryKey)
            .flatMap { try? JSONDecoder().decode(NaturalVoicesNoticeMemory.self, from: $0) } ?? NaturalVoicesNoticeMemory()
    }

    func install(store: StateStore) {
        guard subscription == nil else { return }
        subscription = store.$state
            .map { $0?.naturalVoices }
            .removeDuplicates()
            .sink { [weak self] report in
                MainActor.assumeIsolated { self?.update(report) }
            }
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

    /// OK: that line is not shown again until the voices have worked again.
    func dismiss() {
        guard let key = notice?.key else { return }
        remember(NaturalVoicesNotices.dismiss(memory, key: key))
        notice = nil
    }

    /// Try again: setup's own Retry for the voices (`setup-retry`), which starts the count of attempts over.
    func tryAgain() {
        Task {
            _ = await SetupDaemon.ask(SetupDaemonRequest(kind: "setup-retry", what: "voices"), timeout: 5, expecting: "setup-ack")
        }
    }

    private func remember(_ next: NaturalVoicesNoticeMemory) {
        guard next != memory else { return }
        memory = next
        if let data = try? JSONEncoder().encode(next) { UserDefaults.standard.set(data, forKey: Self.memoryKey) }
    }
}

/// One line in the window's notices, in their pattern: an icon, the words, at most one action, and OK for a line that
/// needs you. Why? opens Settings › General, where the natural voices' own status and sentence are.
private struct NaturalVoicesNoticeLine: View {
    @ObservedObject private var voices = NaturalVoicesNoticeStore.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if let notice = voices.notice {
                HStack(spacing: 10) {
                    Image(systemName: notice.tone == .needsYou ? "waveform.slash" : "waveform")
                        .font(.system(size: 10.5, weight: .medium))
                    Text(notice.text)
                        .font(ConchTypography.font(size: 11.5))
                        .fixedSize(horizontal: false, vertical: true)
                        .help(voices.detail ?? "")
                    Spacer(minLength: 8)
                    if let action = notice.action {
                        Button(action.title) {
                            switch action {
                            case .tryAgain: voices.tryAgain()
                            case .why: SettingsRouter.shared.open(.general)
                            }
                        }
                        .buttonStyle(.plain)
                        .font(ConchTypography.font(size: 11, weight: .medium))
                        .foregroundStyle(ConchPalette.brandCyan)
                    }
                    if notice.dismissible {
                        Button("OK", action: voices.dismiss)
                            .buttonStyle(.plain)
                            .font(ConchTypography.font(size: 11, weight: .medium))
                            .foregroundStyle(ConchPalette.statusQuiet)
                    }
                }
                .foregroundStyle(notice.tone == .needsYou ? ConchPalette.statusWaiting : ConchPalette.textDim)
                .padding(.horizontal, 16)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ConchPalette.raised)
                .transition(.opacity)

                Rectangle()
                    .fill(ConchPalette.divider)
                    .frame(height: 1)
            }
        }
        // The back line fades out rather than vanishing.
        .animation(reduceMotion ? nil : .easeOut(duration: 0.5), value: voices.notice)
    }
}
