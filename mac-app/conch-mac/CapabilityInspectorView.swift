import ConchDesign
import SwiftUI

/// What is this session actually carrying?
///
/// An inspector, deliberately, not a settings screen. conch attaches to
/// sessions it did not start, so almost nothing here can be honestly switched:
/// it can read what a session is CONFIGURED with while having no way to know
/// what the running process actually LOADED. A control that pretended
/// otherwise would be the one lie this whole feature exists to avoid.
///
/// The one switch that IS honest (B3) says so on its face: a plugin or MCP
/// server row carries a "next session" toggle that edits the agent's own
/// file the way its own command would — Claude's `enabledPlugins` in
/// `settings.json`, its per-project MCP lists in `~/.claude.json`, Codex's
/// `enabled = …` in `config.toml`. Flipping it shows the diff first, with the
/// scope, and only Apply writes. The running session is never touched.
struct CapabilityInspectorView: View {
    let capabilities: AgentCapabilities?
    /// Which binary this session is running, where it lives, and whether a
    /// newer copy of the same agent is running elsewhere on this Mac. Nil
    /// when conch never captured this session's process identity — shown as
    /// nothing, not as "unknown".
    var install: AgentInstall? = nil
    let isLoading: Bool
    let sessionLabel: String
    /// Debug captures open every row, so a screenshot can prove what the
    /// detail actually renders. Never set from the UI.
    var expandAll: Bool = false
    /// Changes the session's model for this session only — the daemon drives the agent's own
    /// picker (src/session-settings.ts) — and returns the daemon's answer in its own words (B2).
    /// nil hides the field, for captures with no daemon.
    var onSetModel: (@Sendable (String) async -> String)? = nil
    /// Previews or writes a plugin / MCP server switch through the daemon (B3).
    /// nil hides the toggles, for captures with no daemon.
    var onToggle: (@Sendable (ConchConfigToggleRequest) async -> StateStore.ConfigToggleOutcome)? = nil
    /// Puts back the file a switch just wrote, from its backup; nil when it can't, else the daemon's refusal.
    var onPutBack: (@Sendable (String) async -> String?)? = nil
    /// A switch was written; the owner re-reads the inventory.
    var onToggled: (() -> Void)? = nil
    /// Restarts the session onto the installed version; nil where conch can't (no terminal).
    var onRestart: (() -> Void)? = nil
    /// The conch tools its MCP server can't get (`rows[].toolsStale`), and the restart that brings them; nil when it has
    /// them, and the restart nil where conch can't restart it.
    var toolsStale: ToolsStale? = nil
    var onRestartForTools: (() -> Void)? = nil
    @State private var expanded: Set<String> = []
    @State private var modelDraft = ""
    @State private var modelResult: String?
    @State private var pendingToggle: PendingToggle?

    struct PendingToggle: Identifiable {
        let entity: AgentCapabilities.Entity
        let enabled: Bool
        var id: String { entity.id }
    }

    private static let order = ["mcp-server", "plugin", "skill"]

    private static let groupTitles = [
        "mcp-server": "MCP servers",
        "plugin": "Plugins",
        "skill": "Skills",
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider().overlay(ConchPalette.textDim.opacity(0.14))
            if isLoading && capabilities == nil {
                centred("Reading what this session carries…")
            } else if let capabilities {
                if capabilities.entities.isEmpty {
                    centred("Nothing configured for this session")
                } else {
                    ScrollView { groups(capabilities) }
                }
            } else {
                centred("Could not read this session's capabilities")
            }
        }
        .background(ConchPalette.bg)
        .sheet(item: $pendingToggle) { pending in
            if let onToggle, let context = capabilities?.context {
                ConfigTogglePreview(
                    entity: pending.entity,
                    enabled: pending.enabled,
                    agent: context.backend,
                    projectDir: context.cwd,
                    send: onToggle,
                    putBack: onPutBack,
                    onApplied: { onToggled?() },
                    onDone: { pendingToggle = nil }
                )
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(sessionLabel)
                .font(ConchTypography.font(size: 15, weight: .medium))
                .foregroundStyle(ConchPalette.textPrimary)
            if let context = capabilities?.context {
                HStack(spacing: 8) {
                    Text(context.backend == "codex" ? "Codex" : "Claude")
                        .font(ConchTypography.font(size: 11))
                        .foregroundStyle(ConchPalette.textDim)
                    if let trust = context.projectTrust {
                        Text("·").foregroundStyle(ConchPalette.textFaint)
                        // Three states, not two, and the third is honest about
                        // being ignorance rather than a refusal. nil arises BOTH
                        // when no decision was recorded and when conch could not
                        // read the file that would hold one, so it must not
                        // claim the decision has not been made. The tooltip
                        // carries the reader's own detail, which distinguishes
                        // them.
                        Text(trust.trusted == nil
                            ? "trust unknown"
                            : (trust.trusted == true ? "trusted" : "not trusted"))
                            .font(ConchTypography.font(size: 11))
                            .foregroundStyle(trust.trusted == false
                                ? ConchPalette.statusNeeds
                                : ConchPalette.textDim)
                            .help(trust.detail)
                    }
                }
                if let thread = context.threadConfiguration {
                    // Codex records this per thread, which is real evidence and
                    // far better than a global default — but the reader's own
                    // contract calls it "configuration persisted for one
                    // thread", not a launch snapshot, and nothing establishes
                    // the values have not changed since. So: what Codex
                    // recorded, not what the session started with.
                    Text(threadLine(thread))
                        .font(ConchTypography.font(size: 10.5))
                        .foregroundStyle(ConchPalette.textFaint)
                }
            }
            // B2: the one row that is a control. The value is what Codex
            // RECORDED for this thread; the session header shows what either
            // agent runs now. Apply asks the daemon to drive the session's own
            // /model picker to it for this session only, and shows the daemon's
            // answer — never a claim about what the agent did with it.
            HStack(spacing: 8) {
                Text("Model")
                    .font(ConchTypography.font(size: 11))
                    .foregroundStyle(ConchPalette.textFaint)
                Text(currentModel)
                    .font(ConchTypography.font(size: 11))
                    .foregroundStyle(ConchPalette.textDim)
                    .textSelection(.enabled)
                Spacer(minLength: 8)
                if let onSetModel {
                    TextField("new model", text: $modelDraft)
                        .textFieldStyle(.roundedBorder)
                        .font(ConchTypography.font(size: 11))
                        .frame(width: 170)
                        .onSubmit { apply(onSetModel) }
                    Button("Apply") { apply(onSetModel) }
                        .disabled(modelDraft.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            if let modelResult {
                Text(modelResult)
                    .font(ConchTypography.font(size: 10.5))
                    .foregroundStyle(ConchPalette.textDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // Which binary this session is actually running, and — SURFACE and
            // ADVISE only — the exact command that would update THAT install.
            // conch never runs it: an upgrade swaps the binary for the NEXT
            // session, never this running one, so the line says so on its face.
            if let install {
                HStack(spacing: 8) {
                    Text("Version")
                        .font(ConchTypography.font(size: 11))
                        .foregroundStyle(ConchPalette.textFaint)
                    Text("\(install.version ?? "unknown") · \(install.locationLabel)")
                        .font(ConchTypography.font(size: 11))
                        .foregroundStyle(ConchPalette.textDim)
                        .textSelection(.enabled)
                }
                if install.behind {
                    Text(behindNotice(install))
                        .font(ConchTypography.font(size: 10.5))
                        .foregroundStyle(ConchPalette.statusNeeds)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if install.restartToUpdate == true, let onRestart {
                        Button("Restart session", action: onRestart)
                            .controlSize(.small)
                    }
                }
            }
            // conch's own tools, which a session keeps from when it started: what it lacks, in plain words, and the
            // restart that brings them. The session's header says the same in one line; this is where to look for the
            // reason (the tooltip has every tool by name and why a running session can't take them).
            if let toolsStale {
                InspectorToolsRow(toolsStale, restart: onRestartForTools)
            }
            if let capabilities, !capabilities.complete {
                // Deliberately does not name a cause. Incompleteness also
                // arises from a row limit or a missing package, so claiming
                // "sources could not be read" could itself be false — and the
                // diagnostics below are what actually explain it.
                Text("This list is a floor, not a census.")
                    .font(ConchTypography.font(size: 10.5))
                    .foregroundStyle(ConchPalette.statusWaiting)
            }
            // Inventory-level diagnostics were decoded and never shown, so a
            // partial read could look like an authoritative empty one.
            if let capabilities {
                ForEach(capabilities.diagnostics.indices, id: \.self) { index in
                    if let message = capabilities.diagnostics[index].message {
                        Text(message)
                            .font(ConchTypography.font(size: 10.5))
                            .foregroundStyle(ConchPalette.statusWaiting)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var currentModel: String {
        if isLoading && capabilities == nil { return "reading…" }
        guard let thread = capabilities?.context.threadConfiguration, let model = thread.model else {
            return "not reported"
        }
        return [model, thread.reasoningEffort].compactMap { $0 }.joined(separator: " · ")
    }

    private func apply(_ send: @escaping @Sendable (String) async -> String) {
        let model = modelDraft.trimmingCharacters(in: .whitespaces)
        guard !model.isEmpty else { return }
        modelResult = "sending /model \(model)…"
        Task { @MainActor in modelResult = await send(model) }
    }

    private func threadLine(_ thread: AgentCapabilities.ThreadConfiguration) -> String {
        let parts = [thread.model, thread.reasoningEffort, thread.approvalMode, thread.sandboxPolicy]
            .compactMap { $0 }
        return parts.isEmpty ? "" : "Codex recorded " + parts.joined(separator: " · ")
    }

    /// Says a newer copy exists, gives the exact command (selectable, never
    /// run by conch), and is explicit that it reaches new sessions only — this
    /// running one keeps the binary it started with, the same honesty the
    /// config toggle preview gives for "applies to the next session".
    private func behindNotice(_ install: AgentInstall) -> String {
        if install.restartToUpdate == true, let newer = install.newerVersion {
            return "\(newer) is already installed. Restart this session to use it; it is still running the binary it started with."
        }
        let newer = install.newerVersion.map { "\($0) is" } ?? "A newer version is"
        let action = install.updateCommand.map { "Update it for new sessions with: \($0)" }
            ?? "It updates with the Claude app."
        return "\(newer) already running elsewhere on this Mac. \(action) This session keeps its own binary either way."
    }

    @ViewBuilder
    private func groups(_ capabilities: AgentCapabilities) -> some View {
        LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
            ForEach(Self.order, id: \.self) { kind in
                let rows = capabilities.entities.filter { $0.kind == kind }
                if !rows.isEmpty {
                    // The same name legitimately appears more than once: a
                    // plugin installed at user scope and again from a project
                    // marketplace are different entities with identical names.
                    // Rendering both as bare "context7" made the list look like
                    // it was repeating itself. Scope is shown ONLY where it
                    // tells two rows apart — on every row it would be noise.
                    let badges = disambiguators(for: rows, in: capabilities.entities)
                    Section {
                        ForEach(rows) { entity in
                            CapabilityRow(
                                entity: entity,
                                children: capabilities.entities.filter { $0.parentId == entity.id },
                                badge: badges[entity.id],
                                isExpanded: expandAll || expanded.contains(entity.id),
                                toggle: {
                                    if expanded.contains(entity.id) { expanded.remove(entity.id) }
                                    else { expanded.insert(entity.id) }
                                },
                                onToggle: onToggle == nil ? nil : { entity, enabled in
                                    pendingToggle = PendingToggle(entity: entity, enabled: enabled)
                                }
                            )
                        }
                    } header: {
                        HStack {
                            Text(Self.groupTitles[kind] ?? kind)
                                .font(ConchTypography.font(size: 10.5, weight: .medium))
                                .foregroundStyle(ConchPalette.textDim)
                                .textCase(.uppercase)
                                .tracking(0.5)
                            Spacer()
                            Text("\(rows.count)")
                                .font(ConchTypography.font(size: 10.5))
                                .foregroundStyle(ConchPalette.textFaint)
                                .monospacedDigit()
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 7)
                        .background(ConchPalette.bg)
                    }
                }
            }
        }
        .padding(.bottom, 14)
    }

    /// What tells namesakes apart — and nothing when nothing does.
    ///
    /// The same name legitimately appears more than once: a plugin installed at
    /// user scope and again from a project marketplace are different entities
    /// with identical names. But the obvious label is not always the
    /// distinguishing one. Two `context7` MCP servers both have scope
    /// "plugin"; what differs is the scope of the PLUGIN that owns them, one
    /// local and one user. Labelling both "plugin" reads as a badge that
    /// failed, which is worse than no badge at all — so a row gets one only
    /// when it genuinely separates it from its namesake.
    private func disambiguators(
        for rows: [AgentCapabilities.Entity],
        in all: [AgentCapabilities.Entity]
    ) -> [String: String] {
        var result: [String: String] = [:]
        let byName = Dictionary(grouping: rows, by: \.displayName)
        for (_, group) in byName where group.count > 1 {
            let ownScopes = Set(group.map(\.scope))
            if ownScopes.count == group.count {
                for entity in group { result[entity.id] = entity.scope }
                continue
            }
            let parentScope = { (entity: AgentCapabilities.Entity) -> String? in
                guard let parentId = entity.parentId else { return nil }
                return all.first { $0.id == parentId }?.scope
            }
            let parentScopes = group.map(parentScope)
            if Set(parentScopes.compactMap { $0 }).count == group.count {
                for entity in group {
                    // Say whose scope it is. A bare "user" on a server whose own
                    // scope is "plugin" reads as the server's scope and is not.
                    if let scope = parentScope(entity) { result[entity.id] = "from \(scope)" }
                }
                continue
            }
            // Last resort: where they came from. Two same-named skills in
            // different discovery roots, or the same server key in a root and a
            // nested `.mcp.json`, share both their own scope and their owner's
            // — and would otherwise render as identical rows, which is the
            // thing this whole function exists to prevent.
            let paths = group.map { $0.sources.first?.path }
            if Set(paths.compactMap { $0 }).count == group.count {
                for entity in group {
                    if let path = entity.sources.first?.path {
                        result[entity.id] = shorten(path)
                    }
                }
            }
            // Otherwise: leave them unlabelled. Two rows that conch genuinely
            // cannot tell apart should look like two rows, not like two broken
            // badges.
        }
        return result
    }

    /// Enough of a path to tell two of them apart, from the end where they
    /// differ rather than the start where they usually do not.
    private func shorten(_ path: String) -> String {
        let parts = path.split(separator: "/")
        return parts.suffix(2).joined(separator: "/")
    }

    private func centred(_ text: String) -> some View {
        VStack {
            Spacer()
            Text(text)
                .font(ConchTypography.font(size: 12))
                .foregroundStyle(ConchPalette.textFaint)
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }
}

private struct CapabilityRow: View {
    let entity: AgentCapabilities.Entity
    let children: [AgentCapabilities.Entity]
    /// What tells this row apart from a namesake, or nil when it is unique.
    let badge: String?
    let isExpanded: Bool
    let toggle: () -> Void
    /// Asked to switch this row for the next session; nil means no switch is offered.
    let onToggle: ((AgentCapabilities.Entity, Bool) -> Void)?
    @State private var isHovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // The switch sits BESIDE the expand button, not inside it: a
            // control nested in a button's label is the button's, and a click
            // meant for the switch would expand the row instead.
            HStack(alignment: .firstTextBaseline, spacing: 9) {
                Button(action: toggle) {
                    HStack(alignment: .firstTextBaseline, spacing: 9) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .medium))
                            .foregroundStyle(ConchPalette.textFaint)
                            .frame(width: 10)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(entity.displayName)
                                    .font(ConchTypography.font(size: 12.5))
                                    .foregroundStyle(ConchPalette.textPrimary)
                                    .lineLimit(1)
                                if let badge {
                                    Text(badge)
                                        .font(ConchTypography.font(size: 9.5))
                                        .foregroundStyle(ConchPalette.textFaint)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(ConchPalette.raised, in: Capsule())
                                }
                            }
                            if let description = entity.description, !description.isEmpty {
                                Text(description)
                                    .font(ConchTypography.font(size: 10.5))
                                    .foregroundStyle(ConchPalette.textFaint)
                                    .lineLimit(1)
                            }
                            if let summary = entity.kindSummary {
                                Text(summary)
                                    .font(ConchTypography.font(size: 10))
                                    .foregroundStyle(ConchPalette.textFaint.opacity(0.85))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        Spacer(minLength: 8)
                        if !children.isEmpty {
                            Text("\(children.count)")
                                .font(ConchTypography.font(size: 10))
                                .foregroundStyle(ConchPalette.textFaint)
                                .monospacedDigit()
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if entity.isToggleable, onToggle != nil {
                    // Its position is what the FILE says for the next session.
                    // Flipping it previews the edit; nothing moves until Apply,
                    // and then the inventory is re-read rather than assumed.
                    Text("next session")
                        .font(ConchTypography.font(size: 9.5))
                        .foregroundStyle(ConchPalette.textFaint)
                    Toggle("", isOn: Binding(
                        get: { entity.enabledForNextSession },
                        set: { onToggle?(entity, $0) }
                    ))
                    .toggleStyle(.switch)
                    .controlSize(.mini)
                    .labelsHidden()
                    .help("Switch \(entity.displayName) \(entity.enabledForNextSession ? "off" : "on") for the next session; the diff is shown before anything is written.")
                }
                EvidenceChip(evidence: entity.headline, observedOnly: entity.isObservedOnly)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(isHovering ? ConchPalette.hover : .clear)
            .onHover { isHovering = $0 }

            if isExpanded { detail }
        }
    }

    private var detail: some View {
        VStack(alignment: .leading, spacing: 5) {
            // What it IS, before what conch knows about it. A transport, a
            // version, an approval mode — the facts the readers gather and the
            // row used to throw away.
            ForEach(entity.kindLines, id: \.0) { line in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(line.0)
                        .font(ConchTypography.font(size: 10))
                        .foregroundStyle(ConchPalette.textFaint)
                        .frame(width: 66, alignment: .leading)
                    Text(line.1)
                        .font(ConchTypography.font(size: 10))
                        .foregroundStyle(ConchPalette.textDim)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if !entity.kindLines.isEmpty {
                Divider().overlay(ConchPalette.textDim.opacity(0.1)).padding(.vertical, 2)
            }
            // Every state, with the reason conch believes it. This is the part
            // that makes "unknown" legible rather than broken-looking.
            ForEach(evidenceLines, id: \.0) { line in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(line.0)
                        .font(ConchTypography.font(size: 10))
                        .foregroundStyle(ConchPalette.textFaint)
                        .frame(width: 66, alignment: .leading)
                    Text(line.1)
                        .font(ConchTypography.font(size: 10, weight: .medium))
                        .foregroundStyle(line.1 == "no"
                            ? ConchPalette.statusNeeds
                            : (line.1 == "yes" ? ConchPalette.textDim : ConchPalette.textFaint))
                        .frame(width: 46, alignment: .leading)
                    Text(line.2)
                        .font(ConchTypography.font(size: 10))
                        .foregroundStyle(ConchPalette.textDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            ForEach(entity.sources, id: \.path) { source in
                Text("\(source.scope) · \(source.path)")
                    .font(ConchTypography.font(size: 10))
                    .foregroundStyle(ConchPalette.textFaint)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            ForEach(entity.diagnostics.indices, id: \.self) { index in
                if let message = entity.diagnostics[index].message {
                    Text(message)
                        .font(ConchTypography.font(size: 10))
                        .foregroundStyle(ConchPalette.statusWaiting)
                }
            }
            ForEach(children) { child in
                HStack(spacing: 8) {
                    Text(child.displayName)
                        .font(ConchTypography.font(size: 10.5))
                        .foregroundStyle(ConchPalette.textDim)
                    if let approval = child.mcpTool?.approvalMode ?? child.mcpTool?.policy {
                        Text(approval)
                            .font(ConchTypography.font(size: 9.5))
                            .foregroundStyle(ConchPalette.textFaint)
                    }
                    Spacer(minLength: 8)
                    EvidenceChip(evidence: child.headline, observedOnly: child.isObservedOnly)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.leading, 19)
        .padding(.bottom, 9)
    }

    /// Each state, its VALUE, and how conch knows — the prose alone left the
    /// actual state and basis invisible, which is most of "every claim carries
    /// its basis".
    private var evidenceLines: [(String, String, String)] {
        [
            ("configured", entity.evidence.configured.state, entity.evidence.configured.detail),
            ("available", entity.evidence.available.state, entity.evidence.available.detail),
            ("loaded", entity.evidence.loaded.state, entity.evidence.loaded.detail),
            ("observed", entity.evidence.observed.state, entity.evidence.observed.detail),
        ]
    }
}

/// One word for what conch knows, coloured by how sure it is.
private struct EvidenceChip: View {
    let evidence: AgentCapabilities.Evidence
    let observedOnly: Bool

    var body: some View {
        Text(label)
            .font(ConchTypography.font(size: 9.5, weight: .medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(tint.opacity(0.12), in: Capsule())
            .help(evidence.detail)
    }

    private var label: String {
        if observedOnly { return "observed" }
        switch evidence.state {
        case "yes": return "configured"
        // Never a bare "absent": the reader can only say a thing is switched
        // off or denied WHERE IT LOOKED, which is not the same as absent from
        // the running session.
        case "no": return "disabled"
        default: return "unknown"
        }
    }

    /// Unknown is the common case here and must not read as a warning — conch
    /// genuinely cannot see inside a session it did not start, and saying so
    /// calmly is the honest thing. Colour is reserved for the states that
    /// actually differ from the norm.
    private var tint: Color {
        if observedOnly { return ConchPalette.statusQuiet }
        switch evidence.state {
        case "yes": return ConchPalette.textDim
        // The one state that has to catch the eye: everything else on this
        // screen is a fact about configuration, and this one is a thing that
        // will not work.
        case "no": return ConchPalette.statusNeeds
        default: return ConchPalette.textFaint
        }
    }
}

/// The diff before the write (B3). The daemon plans the edit against the
/// file as it is now and this shows exactly that: the file, the scope, the
/// unified diff, and the label that keeps it honest — it applies to the NEXT
/// session. Apply sends the preview's hash back, so a file that moved in
/// between is refused rather than overwritten. Every refusal is the daemon's
/// own text.
struct ConfigTogglePreview: View {
    let entity: AgentCapabilities.Entity
    let enabled: Bool
    let agent: String
    let projectDir: String
    let send: @Sendable (ConchConfigToggleRequest) async -> StateStore.ConfigToggleOutcome
    /// Puts the written file's backup back (`config-rollback`): nil once it is back, else why not.
    let putBack: (@Sendable (String) async -> String?)?
    let onApplied: () -> Void
    let onDone: () -> Void
    @State private var scope: String
    @State private var reply: ConchConfigToggleReply?
    @State private var message: String?
    @State private var busy = false
    @State private var applied = false
    /// What Apply wrote, while its backup can be put back.
    @State private var written: ConchConfigToggleReply?

    init(
        entity: AgentCapabilities.Entity,
        enabled: Bool,
        agent: String,
        projectDir: String,
        send: @escaping @Sendable (ConchConfigToggleRequest) async -> StateStore.ConfigToggleOutcome,
        putBack: (@Sendable (String) async -> String?)? = nil,
        onApplied: @escaping () -> Void,
        onDone: @escaping () -> Void
    ) {
        self.entity = entity
        self.enabled = enabled
        self.agent = agent
        self.projectDir = projectDir
        self.send = send
        self.putBack = putBack
        self.onApplied = onApplied
        self.onDone = onDone
        let perProject = agent == "claude" && entity.kind == "mcp-server"
        _scope = State(initialValue: !perProject && entity.scope == "user" ? "user" : "project")
    }

    /// Claude Code's `/mcp` switch is a per-project list in `~/.claude.json`;
    /// there is no user-wide off, so the picker does not offer one.
    private var perProjectOnly: Bool { agent == "claude" && entity.kind == "mcp-server" }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("\(enabled ? "Enable" : "Disable") \(entity.displayName)")
                .font(ConchTypography.font(size: 15, weight: .medium))
                .foregroundStyle(ConchPalette.textPrimary)
            HStack(spacing: 10) {
                Picker("Scope", selection: $scope) {
                    Text("user").tag("user")
                    Text("project").tag("project")
                }
                .pickerStyle(.segmented)
                .frame(width: 220)
                .disabled(perProjectOnly || busy)
                if perProjectOnly {
                    Text("Claude Code keeps MCP enablement per project.")
                        .font(ConchTypography.font(size: 10.5))
                        .foregroundStyle(ConchPalette.textFaint)
                }
            }
            if let reply {
                Text(reply.file)
                    .font(ConchTypography.font(size: 10.5))
                    .foregroundStyle(ConchPalette.textDim)
                    .textSelection(.enabled)
                    .lineLimit(1)
                    .truncationMode(.middle)
                ScrollView([.vertical, .horizontal]) {
                    Text(reply.diff.isEmpty ? "No change: the file already says so." : reply.diff)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ConchPalette.textPrimary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                }
                .frame(minHeight: 140, maxHeight: 260)
                .background(ConchPalette.raised, in: RoundedRectangle(cornerRadius: 6))
            } else if message == nil {
                Text("Reading the file…")
                    .font(ConchTypography.font(size: 11))
                    .foregroundStyle(ConchPalette.textFaint)
            }
            Text("Applies to the next session; a running session is untouched.")
                .font(ConchTypography.font(size: 10.5))
                .foregroundStyle(ConchPalette.statusWaiting)
            if let message {
                Text(message)
                    .font(ConchTypography.font(size: 10.5))
                    .foregroundStyle(applied ? ConchPalette.textDim : ConchPalette.statusNeeds)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                if let putBack, let written, written.backup != nil {
                    Button("Put back the previous version") { putBackPrevious(written.file, with: putBack) }
                        .disabled(busy)
                }
                Spacer()
                Button(applied ? "Done" : "Cancel", role: .cancel, action: onDone)
                    .keyboardShortcut(.cancelAction)
                Button("Apply") { apply() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(reply == nil || reply?.diff.isEmpty == true || busy || applied)
            }
        }
        .padding(16)
        .frame(width: 600)
        .background(ConchPalette.bg)
        .task(id: scope) { await preview() }
    }

    private func request(preview: Bool) -> ConchConfigToggleRequest {
        ConchConfigToggleRequest(
            agent: agent,
            scope: scope,
            projectDir: scope == "project" ? projectDir : nil,
            capability: entity.kind,
            id: entity.configId,
            enabled: enabled,
            preview: preview,
            expectBeforeHash: preview ? nil : reply?.beforeHash
        )
    }

    private func preview() async {
        guard !applied else { return }
        reply = nil
        message = nil
        switch await send(request(preview: true)) {
        case let .plan(plan): reply = plan
        case let .refused(error): message = error
        }
    }

    private func apply() {
        busy = true
        Task { @MainActor in
            switch await send(request(preview: false)) {
            case let .plan(plan):
                applied = true
                written = plan
                message = "Written to \(plan.file)"
                    + (plan.backup.map { " (backup \($0))" } ?? "")
                    + " — applies to the next session."
                onApplied()
            case let .refused(error): message = error
            }
            busy = false
        }
    }

    private func putBackPrevious(_ file: String, with putBack: @escaping @Sendable (String) async -> String?) {
        busy = true
        Task { @MainActor in
            if let error = await putBack(file) {
                message = error
            } else {
                written = nil
                message = "Put back \(file) as it was before."
                onApplied()
            }
            busy = false
        }
    }
}

/// The session menu's Restart session… confirmation, said the same wherever a restart asks first.
enum SessionRestartWords {
    static let confirmation = "conch closes it cleanly, then resumes the same conversation in a new Terminal window with the options it was started with. A turn in progress stops."
}

/// The inspector as a sheet, owning its own fetch.
///
/// Split out of `DashboardView` because inlining it there defeated Swift's
/// type-checker — that view's body is already large enough that one more
/// closure with an async task pushed it past the limit. Owning the state here
/// is also simply correct: the fetch belongs to the thing being presented.
struct CapabilityInspectorSheet: View {
    let row: SessionRow
    /// Set only by a debug capture, so a screenshot shows the expanded detail.
    var expandAll: Bool = false
    let onDone: () -> Void

    @EnvironmentObject private var store: StateStore
    @State private var capabilities: AgentCapabilities?
    @State private var install: AgentInstall?
    @State private var isLoading = true
    /// Bumped after a switch is written, so the inventory is re-read rather than assumed.
    @State private var reloads = 0
    /// A session at work, asked about before its tools restart stops its turn.
    @State private var confirmingToolsRestart = false

    /// The row as it is now: the sheet stays open while the daemon republishes, and whether it is out of date or idle
    /// is a question about now.
    private var live: SessionRow { store.state?.rows.first { $0.id == row.id } ?? row }

    var body: some View {
        CapabilityInspectorView(
            capabilities: capabilities,
            install: install,
            isLoading: isLoading,
            sessionLabel: row.label,
            expandAll: expandAll,
            onSetModel: { model in await store.setModel(id: row.id, model: model) },
            onToggle: { request in await store.toggleCapability(request) },
            onPutBack: { file in await store.putBackConfig(file: file) },
            onToggled: { reloads += 1 },
            onRestart: row.noTerminal == nil ? {
                store.closeSession(row, restart: true)
                onDone()
            } : nil,
            toolsStale: live.parentSessionId == nil ? live.toolsStale : nil,
            // As the header's line does: at once when it is idle, after the session menu's question when it is at work.
            onRestartForTools: live.canRestart ? {
                if live.isIdleForRestart {
                    store.closeSession(live, restart: true)
                    onDone()
                } else {
                    confirmingToolsRestart = true
                }
            } : nil
        )
        .alert("Restart \(row.label)?", isPresented: $confirmingToolsRestart) {
            Button("Cancel", role: .cancel) {}
            Button("Restart") {
                store.closeSession(live, restart: true)
                onDone()
            }
        } message: {
            Text(SessionRestartWords.confirmation)
        }
        .frame(width: 620, height: 560)
        .overlay(alignment: .topTrailing) {
            Button("Done", action: onDone)
                .keyboardShortcut(.cancelAction)
                .padding(12)
        }
        .task(id: "\(row.id)#\(reloads)") {
            // Read on open rather than continuously: this is a deliberate look,
            // and 35-48ms against real configuration is cheap enough that
            // asking again beats deciding when a cache went stale.
            isLoading = true
            let read = await store.capabilities(
                backend: row.backend ?? "claude",
                // Empty: the daemon resolves the session's own directory,
                // which it already knows and the app does not.
                cwd: "",
                sessionId: row.id
            )
            capabilities = read.capabilities
            install = read.install
            isLoading = false
        }
    }
}

/// The session header's model and effort (src/session-settings.ts): what the session runs, from
/// its own transcript or rollout ("default" when that says nothing), and a menu that changes
/// either for THIS session only. The daemon drives the agent's own picker to its session-only
/// key and publishes how it went on the row, which this shows: "Switching to …" while it
/// types, a warning mark with the reason when it didn't happen.
struct SessionSettingsHeaderControl: View {
    let row: SessionRow
    let catalog: AgentSettingsCatalog?
    /// The daemon can change it (`features.sessionSettings`) and the session has a terminal to drive.
    let canChange: Bool
    let onPick: (SessionSettingsPick) -> Void
    @State private var isHovered = false

    private var title: String {
        SessionSettingsPresentation.applying(row.settings) ?? SessionSettingsPresentation.title(row.settings)
    }

    private var failure: String? { SessionSettingsPresentation.failure(row.settings) }

    var body: some View {
        Group {
            if canChange {
                Menu {
                    SessionSettingsMenuContent(state: row.settings, catalog: catalog, onPick: onPick)
                } label: {
                    label
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .disabled(row.settings?.change?.state == "applying")
            } else {
                label
            }
        }
        .help(help)
        .accessibilityLabel("Model and effort: \(title)")
    }

    private var help: String {
        let base = canChange
            ? "Model and effort. Changing them here is for this session only; new sessions keep the agent's own default."
            : "Model and effort, as this session recorded them."
        return failure.map { "\($0)\n\n\(base)" } ?? base
    }

    private var label: some View {
        HStack(spacing: 4) {
            if failure != nil {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 9))
                    .foregroundStyle(ConchPalette.statusNeeds)
            }
            Text(title)
                .font(ConchTypography.font(size: 11))
                .foregroundStyle(ConchPalette.textDim)
                .lineLimit(1)
                .truncationMode(.tail)
            if canChange {
                Image(systemName: "chevron.down")
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(ConchPalette.textFaint)
            }
        }
        .padding(.horizontal, 7)
        .frame(maxWidth: 240, minHeight: 24, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(isHovered && canChange ? ConchPalette.hover : .clear)
        )
        .contentShape(Rectangle())
        .onHover { isHovered = $0 }
    }
}
