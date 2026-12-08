# conch backlog

The user says it; it lands here the same turn. Nothing moves to **done** without evidence
beside it — a commit, a measurement, or a picture. "Should be fixed" is not evidence.

Status: **open** · **doing** · **done** (with proof) · **won't** (with the reason)

---

## Direction — the deconstructed UI

The user, 2026-09-19. Longer-term shape rather than discrete bugs; recorded whole because the
pieces only make sense together.

**2026-11-11:** what this grew into on the Mac (the conversation panel and its reply line, the
canvas and Show, the control bar and its Ready pill, the tour) went with #613, and one floating
pill took their place. This section and the plan below are kept as the record of what was tried.

**The conversation panel IS the input box, taken with you.** The parts of the UI you like most
come with you. One input box visible at a time. Drag it off the conch window and toss it, and it
becomes the overlay; the app keeps the rest. The overlay is not a second UI, it is the same input
box relocated.

**The overlay has to say which conversation it is.** And a way to cycle. Best case it INFERS the
session from what you are looking at, which the user would love. A small local model could do that.

**Annotate the screen as a prompt.** A mode where you record, click, draw, leave comments and
annotate, and all of it goes as the prompt along with anything you say. A button on the
conversation panel, or over the deliverable pane.

**Full screen means the deliverable's own home, not conch's.** Today's full-screen button fills
the conch window. Instead it should open the thing where it actually lives — the same idea as the
existing "Open in browser", but for the deliverable — and bring the conversation panel with it.
Chat and panel stay the in-app toggles; full screen becomes the deconstructed mode. Panel mode
still covers filling the app.

**Agents get real control of their panes.** Live web pages inside a deliverable pane, watching an
agent drive one, and the user able to reach in and interact — the way the Codex app does it.

---

## Plan — the deconstructed UI, approved 2026-09-25

The user likes the current Mac app and wants it kept; this is only the deconstructed UI. This
extends the conversation panel (the overlay, `Fog*` in code) and the pill; it is not a new mode.

- **Wave 1**, shipped 2026-09-25
  - Typed deliverables (#405): `kind`, a stable `artifact` + `version`, `conch_deliverables`,
    remove (`review-remove`, agent `review_remove`, Remove on the Mac tab), daemon-side link
    checks. Remove only appeared once #411 stopped the Mac dropping `features`.
  - Screen context (#403): observers → ordered resolvers → `showing`; `conch_on_screen`; a local
    screen log. The user wants it modular, so a light local (or cloud) vision model could
    be added, and the raw log is for a knowledge base and time tracking later.
  - The panel (#404): header, session switcher, Previous/Next over every held deliverable, no
    content → full-screen transcript, optional reply line.
  - Phone (#402): every held deliverable, HTML with its folder's assets, markdown images.
- **Wave 2**, shipped 2026-09-25 (lab: `conch-design/panel-lab.html`; research:
  `conch-design/canvas-research-2026-09-25.md`)
  - Full screen shows the deliverable in the panel with the reply floating over it (#406).
  - The canvas (#410): clear glass over the screen, click-through unless the pen is down,
    ⌃⌥⌘P; Send a still to whoever owns what's on screen.
  - Agent ink: `scene.marks` on `review_to_front` (#408), drawn on the Mac (#412) and the phone
    (#416), never where it wasn't found.
  - Show (#413): a screen recording sent as keyframes and a storyboard; narration (#415) is
    recorded and transcribed by the daemon, which holds the mic like a dictation.
  - Figma in the review pane (#407).
  - **won't** (2026-11-11, #613): the motion pass. The panel it was for went with the overlays.
- **Wave 3**, shipped 2026-09-25
  - Recognising what the user opened himself (#409): the front window (Accessibility, never
    prompted), and a localhost page → the session that started its server.
  - The phone (#414, #416): relay throughput, dev servers through conch (`conch-dev://`), agent
    marks, Remove, and Mac-only work (an app window, the Simulator, a document) as a snapshot.
  - Phone → Mac video, **done** (#418, 2026-09-25): a recording from the phone reaches the session as
    a contact sheet and a timed transcript (`src/video-transcript.ts`, `src/phone-uploads.ts`).
- **Then** (the user, 2026-09-25): connect it to the Mac app so moving between the two is fluid, and
  a clean onboarding that downloads or connects your agents, walks you through everything and makes
  sure permissions are right.

## Open

### UI / UX
- **done** (#388) — A long message shows twice in the conversation (2026-09-23, the brand identity
  session). The user saw messages twice in conch's UI. Claude Code records text that
  conch pasted (anything over `PASTE_OVER_CHARS`) as `\n\n<pasted_content id="6a36">…</pasted_content
  id="6a36">`, so the row showed the raw tags and the app's own "Sent" bubble never matched it. The
  wrapper is now stripped wherever conch reads a Claude user record. The first such message in that
  transcript really was sent twice (two prompts nine minutes apart), so that part was not a bug.
- **done** (#390, #392, 2026-09-23) — Background agents as a small group under their session, each
  one selectable, the way Claude Code's own agent view is. The user (2026-09-23) asked for the agents
  shown smaller, as a group under the session, each selectable as in Claude Code's UI. The daemon built the published model from `live`, so C4's nested rows never left
  it; it now uses `visible`, agents get their own four published conversations, and both apps draw
  them as a compact group under the parent. #392 dropped the "3 agents · 2 running" line on the Mac
  the same day, so the agent rows sit straight under their session.
- **done** (#356, 2026-09-21) — The iPhone cannot open a deliverable that is a file on the Mac. Four `open-link`
  failures on 2026-09-21 17:09 from `source: ios`, all reading "That's a file on your Mac, not a
  page: /Users/…/Asset Generator/mcp-plugin-workflow-review-2026-09-17.md". The message is
  honest and the phone genuinely cannot reach that path, so the fix is not "open it anyway" —
  it is either serving the file through the bridge conch already runs, or not offering the
  control for a link the phone cannot follow. Fixed the first way: a tapped file link that conch
  is publishing (a review's link, or a file beside it) downloads through the bridge's `/file` and
  renders in `DeliverableSheet` (`FileLinkSheet`, DeliverableSheet.swift:838). A path the bridge is
  not publishing is still refused by `/file`'s exact-set check, and the phone says so.
- **done** (#342, 2026-09-21; #399, 2026-09-24) — The composer still cuts a blank band in the PANEL
  view. The conversation arm layers it in a `ZStack` and hands the stack its measured height as
  `bottomInset` (`af61d67`, `992d843`), but that is the only call site: the side-by-side arm keeps
  `floatingComposer` as a plain sibling in the VStack, so it takes layout space and clips. The user: the input panel
  still left that blank cut-off band in the panel view, though it was fixed in the conversation view. The split is now a bottom-aligned `ZStack` with the card on top, and the
  room goes to the conversation half through `bottomInset` (#342). When the band came back over the
  work half, #399 put the card over the conversation column whenever that column is wide enough
  (`cardOverConversation`, DashboardView.swift:2560), so the work half runs to the bottom edge.
- **done** (#343, 2026-09-21; #497, 2026-10-04) — Spell check does not work in the input box, and
  the flag is already set: `ComposerView.swift:945` (then) sets `isContinuousSpellCheckingEnabled =
  true`, but the field typed into is a SwiftUI `TextEditor` (~:467) while that setting is applied
  to the bridged NSTextView (~:841). The switch exists and does not reach the editor. #343 found
  SwiftUI's own update turning it off on every keystroke and kept it on. #497 then replaced the
  `TextEditor` with AppKit's text view, owned by conch (`ComposerEditor`), which sets continuous
  spell checking once and nothing else writes it (ComposerEditor.swift:138); autocorrection stays
  off, since this text lands in terminals and code.
- **won't** (2026-11-11, #613: the deconstructed input it would float went with the overlays) — A
  SECOND control that fills the window with the deliverable and floats the deconstructed input over it. The user, 2026-09-21, suggested it might make the deliverable
  full screen with the deconstructed input UI over the top. This read as a reversal of `#338`, which had
  just repointed that same control to open the deliverable where it LIVES — from the user's own
  Direction note, "Full screen means the deliverable's own home, not conch's" — so it went back to
  him rather than being built on a guess. Decided the same day: BOTH. The arrow keeps going out;
  fullscreen becomes its own gesture. Not built yet, and it is second in line behind the thing it
  floats: the deconstructed input UI does not exist yet.
- **done** (#339, 2026-09-21) — The left sidebar cannot be dragged into the order you want. The user
  wants to drag things around to reorganize the left sidebar.
  Grouping is DERIVED today (`SessionGrouping.folders`), so there is no user-owned order to drag,
  and a manual order has to answer what happens to a dragged row when its folder changes. Answered
  by moving FOLDERS: drag a header onto another and it takes that slot (`SessionGrouping.order`),
  kept as `conch.folderOrder` and never pruned, so a folder keeps its place while its sessions are
  away. Rows stay derived from their folder on purpose, so a session that moves simply appears
  under its new folder. The iPhone's list does not reorder.
- **open** — Filling the stage with a deliverable (⌘3) still does not mark it viewed. Only a tab
  click and the inline card do (`bfc4337` fixed the card; the tab always did). Same class of gap:
  the dot stays on something you are looking at full screen. Found by the versions agent and left
  deliberately rather than widened into its PR. Re-checked 2026-11-11: ⌘3 no longer fills the
  stage — #338 (2026-09-21) made it Open Where It Lives — and the stage now fills by dragging the
  conversation off the split, which still marks nothing. What does mark one: a tab click, the
  inline card, starting a comparison (`startComparing`) and the lagoon's glass.
- **open** — The files pane shows the whole working folder; it should be scoped to what the
  session is actually working on. The user, 2026-09-20: ideally the files would be scoped to
  what the projects are working on, but it can wait. The material is already
  there — `ConchFileChanges` knows every path this session touched — so a "changed only" view,
  or a root inferred from where the changes cluster, needs no new wire. Partly done: the tree
  roots at the first folder the agent declared with `conch_working_folders` (#345, 2026-09-21),
  else where it started, and never at the home folder itself (`ConchWorkFolder.pick`, #453,
  2026-09-28); a folder deliverable opens on the paths its agent pointed at (#453). Still open: a
  "changed only" view, or a root inferred from the changes.
- **open** — The terminal might belong IN the input box as a mode rather than as its own tab.
  The user wondered, unsure, whether the terminal should be a mode of the input box rather than a
  separate thing. Unresolved on purpose: one input box that changes meaning is fewer
  things on screen, but it also makes the composer modal, and a mode you forget you are in
  sends a command to an agent or a message to a shell.
- **open** — The deliverable pane's address bar shows the whole URL, so the origin is buried
  mid-string where it used to lead. That bar's stated job is telling a third-party page apart
  from conch's own chrome, and with navigation now free (`ae69957`) it is the only thing doing
  that job. Seen on screen 2026-09-20: `https://github.com/stupart/seashell/pull/13`. Safari
  solves this by emphasising the domain and dimming the rest; this should too.
- **done** (#346, 2026-09-21; #502, 2026-10-05) — "Open in browser" is clipped under the stage
  control, which is overlaid `.topTrailing` on the same corner the origin bar's trailing button
  occupies. Pre-existing — visible in captures from before the address bar landed — but the longer
  address makes it reliably reachable-looking and unreachable. #346 removed the button and moved
  what it did onto the header arrow (see "One way out of a deliverable" under Done). #502 then took
  a page's ↗ out of the corner altogether: it sits at the right end of the address line
  (`lineControls`), where it covers neither the page nor the address.
- **open** — The terminal pane puts a second text field directly above the session composer, so
  two inputs sit one line apart with nothing saying which has focus. Found the hard way while
  verifying the pane: a click that missed the terminal field left keystrokes to be read as
  global shortcuts, which set conch speaking. Wants a visible focus treatment, and probably a
  key that puts the cursor in the terminal. That pane is the Shell tab since #458 (2026-09-28;
  Terminal is now the agent's own terminal), and its field still has no focus treatment
  (`ShellPaneView`, Terminal.swift:169).
- **done** (#315, #329, 2026-09-20) — Old deliverables render as live in-conversation cards. The user:
  a session showed the green circle with a check because of a very old deliverable at the bottom of
  the chat; perhaps old deliverables should be tabs in the deliverable area, and only new ones cards
  in the conversation. `ConversationStackView`
  takes one `artifact: ReviewInfo?` and pins it at the end of the stack — the comment even says
  "for one-artifact-per-session IS where it happened", and that assumption is what breaks.
  `ReviewInfo` already carries `at`, `id` and `viewedAt`, so gating the inline card needs no new
  plumbing. Gated that way: the card shows only while `viewedAt` is nil (or the daemon is too old
  to report it), and not at all while the work half beside it already shows the same deliverable
  (`artifactShownBeside`, #329). ConversationStackView.swift:390.
- **done** (#315, 2026-09-20; #428, 2026-09-26) — Status colour semantics are backwards. The user
  asked whether the orange dot meant a session was waiting for him; waiting should be green or blue,
  and working yellow or orange, a working icon, or no colour at all.
  DECIDED: waiting becomes green like review, keeping its existing `circle.inset.filled` glyph so
  the check alone distinguishes review, as the user suggested: the same green circle without the check.
  The glyph is already right; only the colour moves. `needs` stays red as the blocking state.
  MEASURED: review's own `#30B35A` FAILS the 3:1 a mark needs on light (2.58 on bg, 2.72 on
  surface) — the same trap the palette note records for the review gold at 1.3:1. `#279B4C` clears
  it (3.39 / 3.57). Today's orange fails too (2.11 / 2.22), so this is not a regression introduced.
  Reverses a documented decision: waiting was moved to orange to read "as attention rather than
  inert grey" and to separate it from review, which were "20/255 apart in a single channel".
  Shipped as decided: `statusWaiting` is `#279B4C` on light (#315), and is now ConchDesign's
  `ready` token, the phone's green too (Palette.swift:124). Working became its own colour in #428:
  `active`'s blue, a dot that breathes a halo while the agent works, and a sub-agent that isn't
  running is a hollow paused ring rather than waiting's green.
- **done** (#315, 2026-09-20) — The bar above a deliverable: `ReviewSurface.caption`
  (ReviewView.swift:113, then) — check + session label in brand cyan + summary + expand. The user
  didn't see what it was for and found it added clutter. Earlier, the same point: just a picture or
  preview of the work, with little or no text. **Mac only** — iOS's `ReviewCard` is already just
  check + summary.
  NOT the web origin bar beneath it (globe + origin + "Open in browser"): that is a deliberate
  trust boundary, because a deliverable is an agent-authored URL rendered full-bleed in conch's own
  chrome and a third-party sign-in page would otherwise be indistinguishable from conch's UI.
  `test/review-mark.test.ts` pins that checkmark in three places. The caption is gone; what is left
  above the work is its controls (`stageControl`, top-trailing, or a page's address line), and the
  origin bar stays, now an address field.
- **open** — A real workspace pane: file tree, diffs and a terminal, plus a browser. The user
  asked how far along a terminal, the full file tree, diffs and a browser in the side panel were.
  STATUS, looked up rather than guessed — one of four exists (three of four by 2026-11-11; DIFFS
  is what keeps this open):
  BROWSER, DONE `ae69957` — the pane browses now, with an address bar. `DeliverableWebView` renders HTML
  deliverables full-bleed. What is missing is arbitrary browsing and a page an agent drives while
  you reach into it — the Direction note above, not a new engine. Both shipped as the Workdesk's
  browser tabs (#548, 2026-10-12; #561, 2026-10-16): live tabs beside the conversation that agents
  drive with the `browser_*` tools and the user can open, sign in to, or take over.
  DIFFS, partial: `DiffLine` (`ConversationStackView.swift:2002`) draws an edit's changed lines
  inline in the transcript. `Models.swift:847` says outright "Not a unified diff" — that was a
  deliberate choice for scanning a stack, so a real diff VIEW is additive, not a fix. #490
  (2026-10-03) added one for deliverables: two versions of a text deliverable compare as a unified
  diff (`TextDiff`, the Compare view's Changes). There is still no diff view of the working tree.
  FILE TREE, DONE `21f614b`: the session's working folder is a tab in the work half, with the
  files it changed marked in place — a folder holding a change marked more quietly than the
  changed file, so the route to the work reads without every folder claiming to be edited.
  Listing is cached and off the main thread; flattening is a pure function with unit tests.
  TERMINAL, DONE `6a975fd` — a command runner in the work half, scoped by the measurements below.
  A spike compiled and ran
  a real PTY from Swift: `forkpty` typechecks from a bare `import Darwin` with no bridging
  header (proven against a negative control), the child is a real session leader with `isatty`
  true, and `TIOCSWINSZ` resizing works. No SwiftPM dependency is needed — which matters,
  because the Xcode project has zero remote package references and adding SwiftTerm would be
  the first.
  NOT sandboxed, so spawning a shell is permitted: `ENABLE_APP_SANDBOX = NO` in both configs,
  the entitlements file carries only audio-input, and `codesign -d --entitlements` on the
  SHIPPED binary agrees. Re-signed with `--options runtime` and run: spawns fine, so the
  hardened runtime does not block it either.
  SCOPE, from the byte counts rather than taste: across 51,854 bytes of real output from
  `git status`, `git diff`, `bun test`, `npm test`, `ls` and `swiftc` errors, 100.0% of escape
  sequences were SGR colour — two non-colour sequences in 6,417. Alternate-screen, cursor
  addressing and OSC titles: zero occurrences, in every capture. So a ~200-line colour-only
  scrollback view is correct-enough, and a full VT100 emulator buys nothing measurable. What it
  cannot do, said plainly: vim, htop, or an interactive rebase.
  THE BLOCKER that was not a parsing problem: `git diff` through a PTY HANGS on the pager
  waiting for a keypress there is no way to send — 723 of 21,934 bytes delivered, killed at
  25s. `GIT_PAGER=cat`/`PAGER=cat` in the spawn environment turns the worst case into the best
  one (complete output, 0s, pure SGR). Reuse `DaemonHost.daemonPath(inherited:)` for PATH:
  `bun` and `npm` are not on the default one.
  The inputs for the first three already exist — the daemon publishes file changes with paths
  (`fileChange`, `src/conversation.ts:1177`) and every session carries its `cwd`
  (`Models.swift:1346`). A terminal does not: it needs a PTY the daemon owns, which conch has never
  had, and that is the piece that makes this a project rather than a pane. It shipped without one:
  the PTY is the app's (`6a975fd`), and that pane is now Shell, beside a Terminal button that
  brings the agent's own terminal forward (#458, #462, 2026-09-28).
- **open** — Copy a session's name from the sidebar (right-click, beside the rename that is there).
- **won't** (2026-11-11, #613: the overlay went) — Overlay image paste. `ConversationFog.draft` was a
  plain `String` with no attachment concept anywhere in Components.swift, so this was a feature, not a patch.
- **open** — Glass reads dark over a light desktop: `.glassEffect` takes its base from the system
  appearance, so in Dark mode it stays a dark card on a light ground.
- **open** — Mobile input box grows without clipping lines.
- **done** (#394, 2026-09-23) — App icons need real artwork (~1024² PNG, no alpha) at
  `assets/conch-icon-1024.png`. Conch-Icon-v3 (the shell with its eyes out, 2026-09-23), through
  `scripts/make-icons.sh`.
- **open** — A working/spinner glyph, and `needs`/`review` as filled badges.
- **open** — Search.
- **done** (#343, 2026-09-21; #497, 2026-10-04) — No red spelling underline in the composer.
  Pre-existing; probed and NOT caused by the TextKit 1 fallback the caret fix introduced. The same
  cause as the spell-check item above: SwiftUI turned continuous checking off on every keystroke.
  #343's probe after the fix had "teh", "helo" and "wrld" underlined; since #497 the field is
  conch's own TextKit 1 text view with checking set once (ComposerEditor.swift:138).

### Engineering
- **done** (2026-12-08) — the nested sidebar for project teams inside project teams. The Mac and the phone draw each
  team under its parent, by its own name (ConchDesign/SidebarTree.swift); the Mac moves a team under another by
  dragging its header onto that team's and holding it on its middle a moment (a quick drop reorders), or with Move Under, and out with Move to Top Level or a drop on a folder's
  header, and its save sends every team's `parent`. A sub-team that takes its parent's tier shows none of its own, its
  Priority menu offers the parent's to take again, and a save sends its tier as null (src/sidebar-groups.ts
  `keepLeads`), so a save never ends the inheritance by itself (docs/chief-of-staff.md, "Teams inside teams").
- **open** — a plugin or MCP switch's preview reads any folder's agent config for anyone (2026-12-02). The apply and a
  rollback are the Mac app's alone (src/settings.ts `MAC_ONLY_REQUESTS`), but a `config-toggle` preview is anyone's, the
  phone's included, and it names its own `projectDir`: its diff shows the lines around the switch in that folder's
  `.claude/settings.json`, `.codex/config.toml` or `~/.claude.json`'s entry for it, which can hold an `env` value. Closing
  it means the preview naming the session it is for, so the daemon checks the folder is that session's own: a field on
  the request, the daemon's check, and the phone's and the Mac's inspectors sending it. Not done yet because it is that
  much, for a read a shell can already do.
- **open, deferred until the user chooses a bundled-helper daemon** — an app-held key for the chief's inbox file
  (2026-12-02). What an edited inbox file can do today, and what a session with a shell (the chief included, since
  the user chose it that day) can do, is in [docs/chief-of-staff.md](chief-of-staff.md#threat-model). What the Keychain offers:
  - a legacy keychain item with an access list keeps a key secret from other programs without a provisioning profile,
    but any process of the same user can silently overwrite it: secret, not authentic;
  - the data-protection keychain needs a provisioning profile;
  - and a key means nothing while the daemon runs from a checkout a session with a shell can edit.
  So a key would only help on an install whose daemon is the app's bundled, signed helper. Waiting on it too: filing
  what the mic heard over other sound again (since 2026-12-02 it is noted as unfiled, with no words), with a control
  for the user to confirm it.
- **open, for the user to decide after real use** — project leads and the chief of staff start with conch's
  `bypass-permissions` setting, as every session conch starts does. The chief ran with few permissions from #661 until
  the user chose otherwise on 2026-12-02 (he found it unusable that way; it reviews the leads' work with sessions of its own).
  The question left: a profile for leads and the chief with deny rules for the riskiest outward actions (pushing to a
  default branch, deploying, publishing, sending messages), so a session fed a bad page asks before them.
- **open** — auto-fix never starts from a bug report (failure-tickets.ts `autoFixable`, 2026-12-02): a report is someone's
  words, maybe a steered agent's, and the fix session runs with the bypass setting. Follow-up: let a report through when a
  failure conch observed itself (a daemon, app or hook record of the same operation) corroborates it.
- **open, phase 4** — an Atlas index page of the teams, written by conch from the inbox's state in a fixed shape, so it
  stays true to the inbox whoever else writes Atlas. The chief writes Atlas again since 2026-12-02 (it read it only,
  from #661); an overview it writes is its own words.
- **open** — MCP servers accumulate per Codex session: 15 alive, **756 MB** combined (2026-09-21).
  One per long-lived session is the design; `pgrep -f 'cli.ts mcp'` shows pid `92162` owning
  FOUR (Sep 19, 14:50, 15:20, 16:13) and `54952` owning two. Measured while checking whether
  `/reload-plugins` had spawned duplicates — it had not, only 3 of the 15 were recent, so the
  accumulation predates it and is not the plugin reload's doing. `docs/daemon-side-effects.md`
  records "8 alive now, ~40 MB each ≈ 320 MB"; it is twice that.
- **open** — `records/history.sqlite` had not ingested the "Asset Generator" Codex thread past
  2026-09-16 — a five-day gap on a thread that was live at the time of measuring (2026-09-21).
  Found while locating a message in the record: the live path had it, the record did not, which
  is why the record could not be used to check what the app was showing.
- **open** — `stripEchoedQuestion` and `codexAsyncQuestionOptions` are defined TWICE, in
  `src/conversation.ts` and `src/records-codex.ts` (`2860ee2`), and the copies already disagree:
  one takes `ReadonlySet<string> | undefined`, the other `readonly string[]`, and the remember
  helpers have different names. Two live parsers of the same wire format is the reason they
  exist separately, but a rule about Codex's self-quote is one rule. Flagged at review as
  non-blocking because the behaviour is correct and gated; recorded because divergence has
  already started rather than being a future risk.
- **open** — The installed plugin is ten days stale, so agents run against an old contract.
  `~/.config/conch/plugin-dist/plugins/conch/AGENTS.md` is dated 2026-09-11; the repo's copy is
  today's. Measured 2026-09-21: zero files under plugin-dist mention `conch_working_folders`
  (`#345`), so the tool WORKS — `.mcp.json` there execs live source,
  `bun run ~/Projects/Conch/src/cli.ts mcp` — while no agent is ever told it exists. Refresh is
  `conch install-plugin` (`cli.ts` → `runInstallPlugin` → `materializeAtomically`), NOT a daemon
  start. Left for the user: it rewrites his MCP config, and the repo template
  (`${CLAUDE_PLUGIN_ROOT}/bin/conch-mcp`) differs from what is installed.
- **done** (#370, #374, 2026-09-23) — A question an agent asks raises no signal on the row. conch
  files it correctly — verified in `records/history.sqlite`, the `AskUserQuestion` call recorded
  against this session with status `completed` — and `ConversationStackView` draws a real
  `questionRow` with clickable options. But it renders only INSIDE that session's conversation,
  so with the window closed (or another session in front) there is nothing to notice. The user,
  2026-09-21: the agent's question never surfaced for him in the Mac app. A permission prompt
  reaches `needs-you` through the Notification hook (`ACTIONABLE` in `src/hook.ts`); a question
  has no such path, though the set already names `elicitation_dialog`. It has one now: #370 wired
  Claude Code's `PermissionRequest` hook, which fires for the question picker too, and #374 sends
  an `AskUserQuestion` there as a `needs-you` of type `elicitation_dialog` carrying the questions
  (`src/hook.ts:524`), so the row goes to needs and conch says "… is asking: …" aloud.
- **open** — `~/.config/conch/records/history.sqlite` is **1.1 GB** (plus a 3.1 MB WAL), noticed
  2026-09-21 while querying it. Nothing measured about what it costs yet — recorded because
  unbounded growth in the file every session writes to is worth knowing before it bites.
- **done** (#341, 2026-09-21) — The deliverable ledger lives in `/tmp`, so artifact tabs vanish
  when the machine reboots or macOS sweeps it. Moved to `~/.config/conch/reviews.json`; the daemon
  reads the `/tmp` file once while the new one is absent. Measured before moving: the file was
  intact and every deliverable survived the 10:05 daemon restart, and this Mac had not rebooted in
  24 days — so this was a reboot-only loss, not the one the user saw on an app relaunch (next item).
  Before: `src/status.ts` had `REVIEWS_FILE = process.env.CONCH_REVIEWS_FILE ||
  "/tmp/conch-reviews.json"`, restored by `ledger.restoreReviews()` at `src/daemon.ts:674`. Every
  other durable conch file is in `~/.config/conch/` (device-id, labels.json, records/,
  settings.json, state.json) — this one was the exception, and it was the one holding the thing
  the user noticed losing: the deliverables (artifacts) tabs disappeared when the app reinstalled or
  restarted. Note the trigger is probably the DAEMON restarting or a reboot, not the app.
  Found 2026-09-21 while briefing the fix. Now `REVIEWS_FILE` (src/status.ts:60) defaults to
  `reviews.json` under the config folder, the old path is `LEGACY_REVIEWS_FILE` (:103), and the
  daemon builds its ledger from both (src/daemon.ts:982) before restoring it.
- **done** (#344, 2026-09-21) — Which deliverable tab is SELECTED is in-memory only and resets
  every launch: `WorkspaceModel()` is a plain `@StateObject` (ContentView.swift:12) and nothing
  encodes `SessionPresentation`. A second, separate loss from the ledger one above — fixing the
  ledger will not restore the selection. Confirmed app-wide: no `AppStorage` names a stage. Now the
  model hands back a Codable `WorkspaceMemory` after every change (Workspace.swift:485 in
  ConchDesign), which the Mac keeps in UserDefaults and hands back at launch: the page, the work
  pane, the picked tab and the folded sidebar folders.
- **done** (#341, #344, #345, 2026-09-21) — A conch-internal per-session state file the agent can write, holding the left-panel
  enabled state, the deliverables/artifacts that session is showing, and the parent working
  folder(s) it is ACTUALLY in. Split by who owns each fact: the deliverables were already the
  daemon's (`reviews.json`, now durable); the folded folders and the picked tab are the Mac's
  (`WorkspaceMemory`, UserDefaults); the folders are the agent's — `conch_working_folders`
  writes `~/.config/conch/working-folders.json` like labels, the row carries `workDirs`, and
  the Mac's grouping and file tree, and the phone's grouping, follow the first one. The user, 2026-09-21: per-project was the first idea, but
  conch-internal could be better in case there are several instances or the session is moved and
  restarted elsewhere, with conch keeping the mapping. The folders matter on their own: the folder a
  session works in is sometimes not the one he started it in, and would be more accurate for the
  file tree, the file viewer and the left sidebar's organization. Today `workingFolder` is derived from
  `row.cwd`, which is the folder the session STARTED in. That was the state before #345; now
  `workingFolder` takes the first declared folder and falls back to `cwd` (`ConchWorkFolder.pick`),
  and `cwd` stays what a relative link is relative to.
- **open** — Close can still fail in a way nobody has reproduced. One double-press run against a
  session that had sat ~10 minutes did not exit, and its poller saw no "press again" hint on
  screen at all, while nine further runs closed cleanly. No retry was added on purpose: a second
  attempt would blow the app's 12 s close budget. The absent hint is the tell — it suggests the
  keystroke never landed rather than that the window was missed, so if a close fails again this
  is the path to pull, not the press count. Found while fixing `f68f389` and left rather than
  widened into it. The 12 s budget is gone: #516 (2026-10-06) gave a close 45 s on the Mac
  (`sessionCloseTimeout`) and a 15 s exit wait (`CLOSE_EXIT_WAIT_MS`), for two closes on
  2026-10-05 that failed only because their sessions were slow to leave. That was a different
  failure from this one, where the keystroke seems never to have landed.
- **done** (2026-11-18, the test prune) — Nine guards still slice by a FIXED character count from a marker, which breaks the
  moment the code they read grows. Found 2026-09-21 when `composer.slice(loadAt, loadAt + 400)`
  failed while the rule it pins was still true — `load` had gained a doc comment and a branch,
  and the call it asserts moved past the window. The two in `mac-phase1-source` are fixed;
  these are not: `adopted-daemon-respawn:28`, `daemon-owner:98`, `daemon-side-effects:471,586`,
  `design-system-source:70`, `phone-speaking-latch:24`, `reveal-command:58`,
  `phone-telemetry:59`, `setup:431`. The idiom that works is already in the same files —
  `slice(at, source.indexOf("\n    }", at))`, an end marker searched FORWARD from the start.
  A count is a guess about how long a function will stay. Re-checked 2026-11-11: the
  adopted-daemon-respawn guard now uses that idiom (its `body()` helper), but the same file has
  gained a backward count (`- 700`, :105), and the rest still count, at `daemon-owner:106`,
  `daemon-side-effects:471,586` (plus a new `:412`), `design-system-source:80`,
  `phone-speaking-latch:24`, `reveal-command:57`, `phone-telemetry:59`, `setup:449`. The prune deleted
  every test that read source as text this way; none of these slices is left.
- **open** — Running real agent sessions inside conch's own terminal. The user thought running the
  real sessions in the app's terminal could be cool, and asked whether he could move one in.
  MEASURED 2026-09-20, and the answer is NO for existing sessions: tmux is not running at all
  (`error connecting to /private/tmp/tmux-501/default`), so `inject.ts` is taking its
  `osascript-focused` route and the sessions live in Terminal.app windows. A running process is
  bound to its controlling tty and cannot be re-parented onto a new pty from outside, so nothing
  can be MOVED in. Two things would make it possible, and they are separable:
  (1) conch hosts the sessions it starts in tmux — then any session can be attached from
  anywhere, and injection becomes the exact `send-keys` route instead of synthetic keystrokes;
  (2) the pane grows a real emulator — alternate screen and cursor addressing — because an agent
  TUI is exactly the case the colour-only scrollback was scoped out of. Neither is an increment.
  Partly done: (1) shipped. A session conch starts can run as a background session in tmux
  (#482, 2026-10-01), on conch's own server, `tmux -L conch`, since #486 (2026-10-02), with the
  app carrying its own tmux (#466, 2026-09-28); it can be attached from any terminal, and
  injection there is `send-keys`. (2) has not: the Terminal Mirror (#458) draws a tmux pane's
  capture view-only, and since #462 it is a debug view, with the strip's Terminal a button that
  brings the agent's real terminal forward.
- **open** — A streaming snapshot still costs ~75 ms at 300 rows, after BOTH the MemoRow fix
  and the republish fix. MEASURED 2026-09-20: 63% of it is SwiftUI's own graph walk, with
  `ConversationItem`/`Conversation` equality (~1200 samples) and `_stringCompare` (62 ms)
  underneath it — row keys AND `hasSamePresentation` both compare full item TEXT, so every
  token that arrives re-compares every message in the window. Wants a cheaper identity (the
  revision the daemon already sends, or a hash taken once per item) rather than more
  memoisation. `ConversationStackView.swift` and `Models.swift`.
- **open** — Why five overlapping captures of one sentence reach the exit drain at all. Both
  dictation fixes treat convergence points, not the source. Start at
  `src/dictation-controller.ts`, the capture→re-arm→transcribe path; the diagnostic is logging
  capture PCM byte ranges beside their transcripts.
- **open** — Post-launch session failures are structurally invisible: `runInTerminal` `exec`s, so
  conch never sees the agent's exit code and a crashed launch reads to the sheet as a hang.
- **won't** (2026-11-11, #613: `FogDock` went with the overlays) — Top-corner docking lands 33 pt
  short of the true top edge; AppKit constrains a restored frame below the menu bar while `FogDock`
  computes against `screen.frame`.
- **done** (2026-12-02, `fix/common-sense`) — `scripts/build-app.sh` only relaunches an app it found running, so
  killing conch for a test and then installing leaves it down. Left conch not running twice in one session. It now
  launches one that wasn't running too (`CONCH_NO_LAUNCH=1` leaves it closed), waits up to a minute for the daemon to
  answer its socket, and its last line says whether conch.app is running.
- **won't** (2026-11-11, #613: the panel's full screen went with the overlays) —
  `conch.conversationFullScreen` default so the capture manifest can drive full screen.
  Deliberately not added yet: the existing comment records a decision that a launch never restores
  a full-screen frame, and that should not be reversed silently.
- **open** — Token-level streaming. Out of reach for hand-started sessions: the transcripts carry
  no delta records, so per-message is the on-disk granularity. Needs `-p
  --include-partial-messages` (conch must launch it) or the Codex app-server daemon.

---

## Done

- **done** — Six versions of ONE artifact can crowd distinct artifacts off the daemon's
  `MAX_SESSION_REVIEWS` cap of 6 (`src/panel.ts`). Now that filings of a link group into one tab
  (`bfc4337`), the cap counts versions where the reader counts artifacts: a session iterating on
  one page six times loses every other deliverable it filed. Fixed without the wire-size change a
  per-GROUP cap would be: the cap still holds six filings, but drops superseded versions of an
  artifact before it drops another artifact (`capReviews`), now that every filing carries the
  `artifact` it is a version of. Pinned by `test/deliverables.test.ts`, "the cap drops superseded
  versions before it drops another artifact".
- **done** — One way out of a deliverable, and it opens the page you are on. The origin bar held
  four elements doing three jobs, and the two that looked like duplicates were not: the button
  opened `addressText` (where the pane IS) while the header arrow from `1997452` opened
  `review.link` (where it was FILED), so following a link in the pane made them disagree. Both
  test files already pinned the invariant — "Where you ARE, not where the deliverable was filed"
  — so it moved onto the arrow rather than being deleted with the button. `0389929`. Removing it
  also closed the clipping recorded above: it was the control the `.topTrailing` stage control
  overlaid. The first cut held the address as `@State` in the view, which compiled and was
  wrong — ⌘3 is answered by the PANE, which cannot see a view's private state, so the key would
  have opened the filed link while the arrow opened the live one. The pane owns it now.

- **done** — The transcript runs underneath the composer, and the card is narrow enough to see it
  do it. `af61d67` floated the composer over the conversation, its measured height handed to the
  stack as `bottomInset` with the spacer BELOW the bottom anchor, so scroll-to-bottom still
  reaches the document's true end. That half shipped asserting the other half: the code comment
  AND the test docstring both said "the card is narrower than the pane" while card and reading
  column were both `maxMeasure` = 700, so no line was ever visible either side and the page
  looked like it stopped at the card. Nothing checked the claim because nothing asserted it.
  `992d843` adds `composerMeasure` = 580 and a guard reading BOTH constants as numbers with a
  ≥100 pt gap required. Confirmed by looking at the running build, not inferred: "Linear" reads
  to the left of the card (2026-09-21 10:06).

- **done** — Close session works on Claude Code. Claude Code 2.1.266 treats Ctrl-D like Ctrl-C —
  one press only shows "Press Ctrl-D again to exit" and it leaves on a second within ~800 ms —
  and conch pressed once, so the user's close logged "session did not exit cleanly after Ctrl-D"
  (`~/.config/conch/errors.jsonl`, 2026-09-20T23:24:55Z, session `37426f84`) and the row stayed
  while the pid lived on. `exitKeystrokes` now belongs to the adapter (Claude 2, Codex 1 — Codex
  leaves on one press and its tab is gone within ~200 ms, so a second would land in whatever
  replaces it). Both presses ride ONE AppleScript with `delay 0.15` between and the front-window
  guard before each, since two osascript launches cannot promise the 800 ms window. `f68f389`.
  Measured 8/8 through the real close path on disposable sessions, plus one deliberate single
  press that reproduced the old failure. The fix is daemon-side, so the daemon was restarted
  onto it (pid 1997, 10:05) — rebuilding the app alone would have deployed nothing.

- **done** — The window stops re-rendering four times a second for a snapshot that has not
  changed. Main thread at true idle: 99 ms/s → **6 ms/s** (Time Profiler on the Release app,
  2026-09-20) — a flat 27 ms per 250 ms poll with nothing on screen changing, now ~1 ms.
  The cause was NOT `hasSamePresentation`, which was doing its job: at true idle the daemon
  does not rewrite the file at all (8 reads over 2 s byte-identical, `ts` included) and `state`
  was correctly left alone. Other `@Published` stores on the same poll republished the whole
  window anyway — `daemonMessage`/`isLedgerFrozen` (stored TWICE, from `accept()` and
  `evaluateLiveness()`), `newerDaemonWarningVisible`, `liveness`, and a mutating call on the
  `@Published` outbox whose `didSet` also wrote UserDefaults. `@Published` fires on assignment
  whether or not the value changed. Each is now stored only on change. `e10d704`
  CORRECTS this backlog's own earlier note: `SelectionOverlay.updateNSView` is **SwiftUI's own
  type**, reached through `.textSelection(.enabled)` — not a conch view and not ours to
  optimise. `ComposerView.body` is ~1 ms/s; the header buttons 0.02 ms each and already skipped.
  Written down because this file named it as the suspect, and the next person would have gone
  looking for a symbol that does not exist.
- **done** — The deliverable pane browses the web. DECIDED BY THE USER against my advice, with the
  trade-off stated: the pane used to hand any off-origin navigation to Safari, because a
  deliverable is an agent-authored URL in conch's own chrome and a third-party sign-in page was
  otherwise indistinguishable from conch's UI. The boundary is now DISCLOSED rather than
  ENFORCED — anywhere is reachable, and the bar always says where you are, reading the live url
  via KVO rather than the filed link. `file:` is still pinned to the published file, and a typed
  address is parsed as a web address (`DeliverableLink.url(for:)` would read "github.com" as a
  file path). The old lock had no test at all; the guards replacing it are mutation-checked. `ae69957`
- **done** — The transcript scrolls without the four stalls measured under it. The stack's body
  ran on every snapshot from ANY session (~4/s) and rebuilt every row: 44 markdown re-parses a
  second at 30 rows, 236 with history paged in, hitches 8 ms at 30 rows to 58–67 ms at ~300.
  Under that, `recordedRows` was a computed property re-read for every row it was passed to —
  n×n items per snapshot, **67% of the main thread at rest** with 520 rows, hitches 200–475 ms,
  quadratic in how far back you had read. Paging jumped because the restore ran 6–24 ms AFTER
  the frame changed, and `loadOlder()` re-captured on every scroll tick so pages were
  "compensated" by 2 pt. Streaming stopped following because the bottom anchor sat inside the
  14 pt padding and landed 14 pt short — past the 8 pt the follow test allows. After: 0 parses
  at rest, main 67% → 20% with ~700 rows, no hitch ≥ 50 ms, 51/51 pages absorbed in the same
  millisecond. 15 mutations, each broken→fails, restored→passes. `6cd4b43`
- **done** — A terminal in the work half: `zsh -lc <command>` on a real pty, in the session's
  own folder, with colour. A command runner rather than an interactive shell because a login
  shell's prompt is redraw a colour-only parser must swallow — measured, not chosen. `PAGER`
  and `GIT_PAGER` are pinned to `cat`, or `git diff` hangs on a keypress the pane cannot send.
  No dependency, no entitlement: `forkpty` from a bare `import Darwin`, app unsandboxed. `6a975fd`
- **done** — The file tree, as a second axis rather than a fourth page. `StageMode` still has
  three positions; what sits in the work half (a deliverable, or the files) is its own
  question, so side-by-side and fill-the-stage work on the files for free. Picking a file
  reuses `ReviewContent`, so there is no second viewer. Also fixed a live defect: ⌘2/⌘3 did
  nothing in a session that had never filed a deliverable. `21f614b`
- **done** — A message sent from the Mac appears the instant it is sent, and confirms with a
  checkmark once the daemon proves it landed. The phone's own `ConchOutbox`, not a second one:
  begun in `StateStore.send` so the conversation fog gets a bubble too, settled from the
  published receipt (before the `lastDeliveryAt` guard, or a relaunch's entries never settle),
  retired by the transcript's own copy. `34faa7f`
- **done** — The sidebar collapses AND the split drags. ⌘B and a menu item existed but nothing on
  screen said so — the user could see the sidebar drag but not how to close or collapse it. A
  `sidebar.leading` button now leads the title strip, inside the traffic lights, posting the same
  notification ⌘B does; it stays visible while collapsed. Width drags and is remembered, bounded
  180…520. `ec165a6` + `e4c890a`
- **done** — Overlay is an Apple Liquid Glass panel: rounded rect, hairline, grab bar, voice-tinted
  mesh, pre-26 fallback. `1c153b6`
- **done** — Panel floats 24 pt off the corner so all four corners round. `0a44d89`
- **done** — Words and buttons come inside the glass with it. `3371088`
- **done** — Panel resizes to the whole screen; the lab's 1280×900 cap stopped a 1117 pt screen
  217 pt short. `98b4785`
- **done** — Reply line's focus ring, for real: AppKit draws it on the enclosing `NSScrollView`,
  not the text view. `caf451a`
- **done** — Full screen keeps its background: the glass is excluded there by design and the blur
  had been hidden whenever glass was in use, so it had neither. `caf451a`
- **done** — Caret sits on the line. Not leading — the caret is drawn to the line fragment whose
  top is the ASCENT (ascender 14.50 vs capHeight 10.57). 7 px above/1 below → 3/4, measured on the
  shipped binary. `9469647`
- **done** — The introspector finds the editor whatever the nesting: the fixed two-superview hop
  missed 6 launches in 14, silently, taking the leading, the caret fix, spelling and drag types
  with it. `9469647`
- **done** — Pasted images attach: the paste bridge had the same fixed-depth bug twelve lines away.
  `9469647`
- **done** — A wider panel earns a wider column, not a wider margin: 620 → up to 1040 as it grows,
  keeping magnet travel. `4ebbec8`
- **done** — One markdown renderer for both transcripts: headings kept their hashes, tables were a
  wall of pipes, links had no underline. `fbd413b`
- **done** — The Morrow Prime text that kept coming back. Four independent layers: Whisper doubled
  the clause (`46d8507`), the exit drain joined five captures (`a370445`), `live.dictated` is
  sticky by design (cleared by hand), and the applied id did not survive relaunch (`0fd6ea1`).
- **done** — Codex refuses the flag pair conch was sending it; `conflictsWith` at the shared
  chokepoint. `codex --help` exits 0 WITH the conflicting pair, so only a pinned argv catches it.
  `7ab89e5`
- **done** — Codex is not offered a model to override its own. `ffe54ab`, `194b045`
- **done** — A session waiting on permission says so. Codex threads parked on an approval reported
  "working" forever; separately `bypass-permissions: true` silenced every Claude announcement.
  `aabe101`
- **done** — conch sees a turn as it happens: Claude no trigger → p50 122 ms, Codex 5 s poll →
  p50 127 ms. `d9874f5`
- **done** — conch can photograph its own overlay and measure what it sees. `d3fb490`
- **done** — The overlay comes back the size it was left. Proven: wrote 1180×720, got 1180×720.
  `82484a1`
