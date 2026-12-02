# How conch actually works

Written 2026-08-20 because Tyler asked: *"what does our internal system look
like? Is it an events driven architecture? Async? Or RPC and/or REST API? Time
for me to really get into the details so we can get this polished and as a base
to build innovative products on top of."*

Short answer: **all three, at different layers, and that is mostly deliberate**
— but one of them has grown past where it should be.

## The shape

```
   Claude Code / Codex sessions          you
        (someone else's processes)      /  \
              |                        /    \
         hooks + polling          Mac app  iPhone app     terminal TUI
              |                        \    /                  |
              v                         v  v                   |
        ┌─────────────────────────────────────────────────────────┐
        │                      the daemon                          │
        │  serial event queue  →  the voice loop  →  injection     │
        │  published state  →  a file, republished on change       │
        └─────────────────────────────────────────────────────────┘
```

There are four ways in and two ways out, and they answer different questions.

## 1. Events in — a serial queue

`src/daemon.ts` hands every event to one `EventQueue` (`src/event-queue.ts`),
which holds one `TurnEvent[]` and walks it strictly one at a time. Everything that
happens to conch becomes a `TurnEvent`: a Claude Code hook firing, a Codex turn
detected by polling, a wake from a button, an inject from a composer.

**Why serial and not concurrent:** the queue exists to protect one invariant —
the microphone must never open while TTS is speaking, or the loop hears itself.
That is stated in `CLAUDE.md` as the thing the daemon is for. Two events
handled concurrently could open a mic mid-sentence, so they are not.

**The cost:** anything slow in `handle()` blocks everything behind it. This has
bitten twice, both recorded: a modal macOS dialog froze AppleScript for 122
seconds with the whole queue stacked behind it, and a wedged `sox` held the
microphone for eight minutes. Both fixes were about bounding the slow thing
(`Promise.race` with a timeout, SIGINT-then-verify-then-SIGKILL), not about
making the queue parallel — because parallel would break the invariant.

Two things deliberately bypass the queue: **inject** and **interrupt**. Typing
at a session must not wait behind a queued announcement, and stopping must not
wait behind anything at all.

## 2. Control in — RPC over a Unix socket

LAN `/ws?role=observer` subscriptions receive complete owner-tagged documents but do not count toward phone audio presence (absent/`phone` roles keep their existing behavior); `/state` advertises observer support so Mac clients can safely poll older bridges.

`/tmp/conch.sock`, one JSON object per line, one reply per request. Not REST:
there are no resources or verbs, just `{kind, ...}` messages —
`session-start`, `session-close`, `resumable`, `agent-capabilities`,
`app-error`, `get-config`, plus the `TurnEvent` shapes.

Validated at exactly one boundary (`src/settings.ts`, applied by
`control-server.ts`), which is why adding `agent-capabilities` was a type, a
validator branch and a handler rather than a new endpoint.

The phone reaches the same socket through `phone-bridge.ts`, which forwards
control lines generically with no allowlist. That is why the phone's resume
picker needed no daemon work at all — the capability already existed the moment
the daemon understood the message.

The write pass (B3) is the same shape with a file at the end. `config-toggle`
and `config-rollback` are two more runtime kinds, validated in `settings.ts`
and handled inside `applyRuntimeControlMessage` with no daemon wiring at all:
`src/config-write.ts` plans the edit against the agent's own file (Claude's
`settings.json` and `~/.claude.json`, Codex's `config.toml`), answers with the
unified diff, and only an apply writes — temp file and rename under Claude's
own `<file>.lock`, `<file>.conch-backup-<ms>` kept to the newest three, and a
readback that refuses and restores the previous bytes when the file does not
parse or lacks the change. An apply and a rollback are conch's Mac app's alone,
proved by its signature before dispatch (`MAC_ONLY_REQUESTS` in `settings.ts`);
a preview is anyone's. The Mac inspector offers Put back the previous version
right after a switch it wrote; `conch config-toggle` previews only, and `conch
config-rollback` prints the copy that puts the newest backup back by hand.
Where the daemon can't prove any Mac app (no app, a launchd daemon it doesn't
own), the refusal names what does the job without conch (`claude plugin`,
`claude mcp`, `codex mcp`, a copy by hand) and lists them in `fallbacks`. It is the first message that changes something
outside conch, so its refusals cross the wire in the module's own words, the
apply carries the preview's hash so a file that moved in between is refused
rather than overwritten, and every surface that offers it says "next session",
because a running session is exactly what a config file cannot reach.

## 3. State out — a file, not a stream

The daemon writes the whole visible world to `/tmp/conch-sessions.json` and the
apps poll it. Republished on change, throttled (`publish-throttle.ts`, the daemon's
`publishedStateWriter`).

**Why a file:** it survives a daemon restart, it is trivially inspectable
(`cat` it), the Mac app is a socket CLIENT that cannot be pushed to, and a
snapshot cannot get out of order the way a delta stream can. `DebugSnapshot`
even exploits this — a request file plus a poll, no protocol at all.

**Why not a stream:** it was tried implicitly and cost us. The daemon was
publishing a full frame at up to 10Hz even when nothing changed, and the phone
decodes each frame as a complete state on the main actor — every redundant
frame was a full re-render of a busy screen. The fix was to publish *on change*,
not to switch to deltas.

**The consequence you have felt:** everything is a snapshot, so anything that
must survive between snapshots has to be carried forward explicitly. The
dictation `id`, the sticky artifact, the `transcriptPrefix` — all of them exist
because a naive publisher would drop or re-apply them.

**Stale MCP tools (`rows[].toolsStale`, sessions file only).** A session keeps
the conch MCP tools its server loaded when it started; a server started since
15 Oct can hand over to a newer conch's (`mcp-handoff.ts`), an older one never
can. Each `conch mcp` server writes what it has to
`~/.config/conch/mcp-servers/<pid>.json` (`McpServerReport`: its toolset
fingerprint, tool names, whether it can hand over, the session pid it serves)
and removes it on exit. Once a minute the daemon reads those reports and the
`conch mcp` processes (`ps`; a server too old to report is judged by when it
started) and puts `toolsStale` on the row of each live session whose server
can't get this build's tools (`mcp-servers.ts` `toolsStaleFor`):

```json
"toolsStale": {
  "missing": ["browser_open", "atlas_show", "conch_fork"],
  "basis": "estimated",
  "serverStartedAt": "2026-09-22T12:14:19.000Z",
  "why": "its conch MCP server started 2026-09-22, before a running server could take a newer conch's tools (2026-10-15)",
  "fix": "restart this session (close it and resume it) to get conch's current tools"
}
```

`basis` is `reported` when the server said which tools it has, `estimated`
for an older one. A server that can still hand over gets seven minutes after a
daemon start to do it before its session is marked, and a session conch closes
or restarts loses its mark at once (the next look judges its new process).
`conch sessions` and the `conch_sessions` tool show it. The Mac app says it in
one line under the session's header ("conch's tools are out of date · missing
the browser tools, fork and Atlas pages", ConchDesign `SessionToolsNotice`) with
Restart, the session menu's restart that keeps the conversation: at once when
the session is idle, after the menu's confirmation when it's at work. "What
this session carries" has the same row, and Settings › General restarts every
idle one at once after naming them. The sidebar doesn't mark them.

**A conch MCP server that never started (`basis: "failed"`,
`mcp-repair.ts`).** A session with no conch server at all used to get no mark:
on 2026-10-23 Homebrew deleted the bun conch's plugin named, and two sessions
started then had none of conch's tools while their rows said nothing. The same
once-a-minute look now reads that session's own Claude Code log for conch's
server (`~/Library/Caches/claude-cli-nodejs/<project slug>/mcp-logs-plugin-conch-conch/<ISO time>.jsonl`:
one file per session process, appended to by every reconnect and reload, so
only its tail and only the newest connection count) and, when it ends in
`Connection failed …`, marks the row:

```json
"toolsStale": {
  "missing": ["conch_sessions", "…every current tool…"],
  "basis": "failed",
  "failedAt": "2026-10-23T20:25:19.635Z",
  "why": "its conch MCP server failed to start (ENOENT: no such file or directory, posix_spawn 'stdio')",
  "fix": "type /reload-plugins in this session, or restart it (close it and resume it), to start conch's MCP server again"
}
```

Then it repairs it: `/mcp reconnect` reuses the config loaded at start and
fails the same way, but `/reload-plugins` reads the plugin again and starts a
fresh server. conch types it, the way it opens `/model` (typed, checked to be
exactly that in the prompt, then Enter; anything else is backspaced away),
only when the account's plugin copy names a program that is there now
(`conchPluginServerRunnable`), the row is `waiting`, the screen shows an empty
prompt and no turn, conch's mic isn't listening, and the session isn't
dismissed. A tmux session takes it where it is; a Terminal window has to come
to the front for it, so only after the Mac has been left alone for two
minutes. One attempt per log file (per session process); a server must appear
within 20 s (a report or a `conch mcp` child), and the daemon log says
`reloaded conch's tools in "<label>": its MCP server had failed to start (…)`.
An attempt that didn't bring it back is recorded in `errors.jsonl` and added to
`why`, and is not tried again. The Mac app says "conch's tools didn't load ·
its MCP server failed to start" in the same places, with Restart.

## 4. The two agents, read completely differently

- **Claude Code** pushes: hooks fire `conch hook` as a short-lived process on
  Stop, Notification, UserPromptSubmit, PermissionRequest and SessionStart (which
  tells the daemon which process a resumed session now runs in). Session liveness comes from
  `~/.claude/sessions/<pid>.json`, which it removes on exit.
- **Codex** is polled: conch reads its SQLite databases read-only and watches
  rollout files, because wiring Codex hooks would mean editing shared config
  that only takes effect on session start — and could never reach a session
  already running.

That asymmetry is the single largest source of complexity in the codebase, and
it is not accidental: it is what lets conch attach to sessions it did not start
without touching them.

**Claude's subagents are a third shape, and they are read from disk only.** A
Task/Agent call runs inside the parent's process: it gets no
`~/.claude/sessions/<pid>.json`, so `registrySnapshot` can never list one, and
it fires `SubagentStop`, not `Stop` — conch never registers SubagentStop,
and `hook.ts` drops it explicitly anyway, which is
what keeps a finishing subagent from being announced as the parent's turn. What
Claude Code does write is a sidechain transcript at
`<project>/<sessionId>/subagents/agent-<id>.jsonl` (with `agentType`,
`description` and `toolUseId` in `agent-<id>.meta.json` beside it), the
parent's tool_result carrying `toolUseResult.agentId` (`isAsync: true` for a
background agent), and a `<task-notification>` in the parent when it reports
back — in one of three carriers, depending on whether the parent was idle.
Nothing on disk says "still running"; `agent-activity.ts` derives it as a fresh
sidechain whose newest mention in the parent is its launch, a SendMessage that
resumed it (`resumedAgentId`), or a notification that it is "waiting on its own
background work", which says `completed` and is not an end (`parseTaskNotice`).
A waiting agent stays listed while it is quiet, up to three hours. That one reader
serves both the hook (a Stop with live background agents is "working", not
"waiting") and the dashboard (C4): a live subagent becomes a row with
`parentSessionId`, nested under its parent, whose transcript is the sidechain —
the same JSONL shape, so the conversation reader shows it unchanged. Such a row
is never engageable: no pid, no pane, never the active session. A finished
subagent has no row, but the block that started it still names it, so the Mac
opens its transcript from there.

**Claude Code's background jobs are a fourth, and a parked one has no process
at all.** A `claude --bg` agent runs under Claude Code's own daemon
(`claude daemon run` → `--bg-pty-host` → the job) with a `kind: "bg"` registry
entry carrying its `jobId`; its row's pid is the window attached to it
(`claude attach <jobId>`, found from `ps`, `attachedWindow`), else 0 with
`attachable`, and the apps' "Open in Terminal" attaches one. When a job stops
to ask you something, Claude Code marks it `blocked` in
`<config>/jobs/<shortId>/state.json` (with `needs`, what it asks) and stops its
process, so it leaves the registry. Until 2026-10-24 it left conch with it: two
agents waited three days on Tyler with nothing showing them. Now
`parked-jobs.ts` reads each account's jobs folder on the refresh (relisted when
the folder's mtime moves, a record reparsed when its own does), and a job that
is `blocked`, has no live row, registry entry or roster entry, and changed in
the last two weeks becomes a row under its conversation's id, the id its live
row has once attached, so the two are one row: `parked: true`, status `needs`,
its question as `detail`, pid 0, `attachable`, no `noTerminal`. Its id counts as
live, so a dismissal holds. Open attaches it in Terminal; a send to it (typed,
phone, or spoken after a wake) first runs `claude attach <jobId>` in a hidden
`conch-attach-<jobId>` window on conch's own tmux server, waits up to a minute
for the row to come back live and its input box to show, and then goes in as
any send does. The daemon logs `brought back parked "<label>" for a reply …`
or `could not bring back parked "<label>" …`; one that couldn't be brought back
types nothing and goes back to the draft with the reason.

**Where the two agents differ, the difference is a table row (E8).**
`src/agent-adapter.ts` holds one `AgentAdapter` per agent: the executable and
how it spells resume, the flag that skips its permission prompts, whether trust
can be passed at launch, its rename command, which transcript reader its files
need, how its subagents and resumable history are read, where its plugin
manifest sits, and its half of the capability inventory. The generic modules —
`session-lifecycle.ts`, `provider-rename.ts`, `sessions.ts`, `resumable.ts`,
`agent-capabilities.ts`, and the daemon's transcript and row paths — ask
`adapterFor(backend)` instead of branching, and where an agent has no
implementation the row returns exactly what the branch used to (`null`, `""`,
`[]`) rather than inventing parity. A third backend is one union member and one
row: the table is typed over the closed union, so the typecheck refuses one
without the other, and `test/agent-adapter.test.ts` registers a fake agent to
prove the generic paths need nothing else. What stays outside the table is
deliberate: the registry read itself (`registrySnapshot`, which is R's seam),
the parser dispatch in `conversation.ts`, `snippet.ts` and `context-meter.ts`
that keys on transcript *format* rather than agent, the wire validators, the
two hook entrypoints (Claude pushes, Codex is polled — the asymmetry above), and
the two-question trust flow in `control-server.ts`, whose `session-needs-trust`
reply is typed to Codex on the wire.

**Codex rows read Codex's own indexes (C16 item 4).** A thread's helpers are its
`thread_spawn_edges` children in `state_5.sqlite`, nested under it the way C4 nests Claude's
subagents (`parentSessionId`, no pid, never active or announced), and listed only while their
writer lock is held: the edge's `status` still says `open` long after a helper is done. A
thread's name is Codex's own, resolved as Codex resolves it — `threads.name` for a paginated
thread, the newest `session_index.jsonl` line for a legacy one — with conch's rename override
still above it. The resume picker (`resumable.ts`) names past Codex threads by the same rule,
reading the index once per listing. The lock also decides where keystrokes may go.
`thread-writer-locks/<id>.lock` holds no pid, and one `lsof -F pn` names whichever process hosts the thread: no holder means
the thread is closed; a holder whose command line runs `app-server` (the ChatGPT app's, or the
shared daemon's) has no terminal; any other holder is the terminal session. The first two
carry pid 0 plus a `noTerminal` reason on the row, so nothing types into, raises or closes
them, and "Codex row has no pid" is reported only when conch could not name a holder at all.

**What Codex itself exposes** — the app-server JSON-RPC protocol, the one-writer thread lock
behind the missing pids, spawn edges, per-response token records — and what conch should use
in place of polling and keystrokes is in `docs/codex-harness-notes.md` (roadmap C16).

## Async, and where it is honest

Bun, single-threaded, `async`/`await` throughout. Everything expensive is a
child process — the recorder (conch Microphone, or `sox`), `whisper-cli`, `say`, Kokoro, `osascript`, `tmux` — so
the event loop is rarely the bottleneck. Codex's own audit of the relay
confirmed the loop is not being starved: injection measures 0.7–1.2s and the
30-second heartbeat window was never close.

## What it does to the rest of the Mac

Every child process above reaches outside conch: the recorder opens the default
microphone, `say`/`afplay` play over whatever else is playing, `osascript`
raises Terminal windows and types into them, and the hooks and the MCP server
load into every Claude Code session on the machine. `docs/daemon-side-effects.md`
(audited 2026-09-11) lists each one with its trigger, its scope, the live
evidence and the mitigation, and answers whether moving it into the Mac app
would help — mostly it would not, because macOS attributes the daemon's
permissions to the app already and shares audio devices between processes; the
two things that should change are the forced keystroke fallback and the blind
typing route.

## What is wrong with it

**`daemon.ts` was 5,811 lines (2,756 after four cuts, and back over 5,500 since) — but the line count was never the problem.**
Lines 1–1466 are ~35 exported, individually tested functions and they are fine.
The problem is that `runDaemon` is a single ~4,200-line function with 37 nested
functions closing over 152 locals. That is where every feature lands and where
two writers collide.

Inside it sat **14 collections keyed by session id**, maintained by hand, with
two near-identical blocks meaning "this session is gone, forget everything
about it". A7 is what made that urgent rather than untidy: it changed what those
keys MEAN (a window key where two windows share one id), and all fourteen had to
agree at once. `SessionLedger` (`session-ledger.ts`) now owns them with one
`forget(id)` — the first cut of the refactor, and the one that removed a bug
class rather than moving lines. It is deliberately a thin lifecycle owner: the
Maps and Sets stay public, because hot render paths spread them and hand them
straight to controllers.

`EventQueue` (`event-queue.ts`) is the second cut: it owns pending events,
selection, command barriers and cancellation marks, and the exclusion shared
by queued handlers and voice auditions. Selection reads live handoff settings,
each session's project-team tier (Top, Working, Shelf: `sidebar-groups.ts`) and
the ledger's ★ set at every dequeue, in that order. Intake stays in `daemon.ts`:
shutdown gating, transcript warming, event ordering, immediate inject/interrupt
dispatch, latest-turn latching, and synchronous mode transitions all precede
submission. The daemon also keeps audio, pause state, and shutdown cleanup.

`control-server.ts` is the third cut: the Unix socket itself — framing (the
64 KB cap checked AFTER appending, one handled request per connection,
half-open EOF), parsing, classification, the settings and turn validators,
inject scoping, dispatch and reply serialization, and an explicit `start()` /
`close()` lifecycle that owns the stale-path check and mode 0600. It takes a
socket path, an opaque owner id, and five typed application entries —
configuration, session, runtime, turn, device — plus two local reads (resolve
an address; is this session published, and where). It never sees recorders,
speech, latches or the ledger: a device command such as selecting phone audio
is one complete daemon-side operation. Accepted turns are delivered
synchronously and answered with an empty reply that does not wait for
injection. The C9b seam is reserved here as an optional
`{kind: "control-envelope", ownerDeviceId, body}` wrapper checked BEFORE any
local read: a foreign owner gets a typed `routing-error` and never falls
through to local lookup; the Mac’s LAN remote-session client now sends this envelope. C9b A0 now loads the owner id
from `device-id` in the settings config directory and publishes it as
`ownerDeviceId` on every complete document; it survives daemon restarts.
Signals, exit and shutdown
ordering stay in the daemon. The server is tested over real Unix sockets
against a stub application; the daemon's wiring of the five entries is pinned
by a source guard, because `runDaemon` still runs in no test.

**One voice across two Macs (C9b Cut B).** `AudioSinkLease` was never a lease:
two hardcoded values and no holder. `src/audio-holder.ts` is the arbiter the
second Mac needed — a record `{holder, revision, expiresAt}` per daemon, in
memory and published as `audioControl`, with one acceptance rule: a higher
revision wins, an equal revision from the same holder only extends the lease,
an equal revision after expiry is a re-yield, anything else is refused as
stale. Take it on Mac A sends `audio-take` to A's own daemon, then `audio-yield`
to every paired daemon inside its owner envelope; on B the transfer is the
phone-claim sequence, synchronous at the device entry (kill speech, drop the
queue, close the mic, THEN flip the record, THEN ack), so nothing drained
after the cancel can enter `speak` with the holder still local. A yielded
daemon keeps the whole turn pipeline — session-closed check, already-responded
check, dashboard state — and only the sound is gated on "here": exactly two
sites hand text to a bounded `audioOutbox` (the turn announcement, and `speak`
for a recite or explicit `conch speak`); everything else returns silently, the
idle probe is skipped, and a wake is refused before its courtesy line. A's app,
as B's observer, forwards each `(ownerDeviceId, seq)` once as `audio-present`;
A's daemon routes it through `speak()` (never around the mic guard), records the
sequence only when the line is actually enqueued, answers `held` otherwise so
the app retries on its 30 s renewal tick, and drops anything older than its
own start. The lease returns audio to local when it lapses — a Mac muted
forever because the other app quit is the worse failure — and the phone keeps
winning on its own daemon. All of it is pinned by exact-site source guards and
executable tests over the module and the socket; the two-Mac path itself has
only been run on one machine.

`voice-loop.ts` is the fourth cut: wake → speak → listen → deliver, which is
everything that makes sound, opens the mic or types into a session for a turn.
`createVoiceLoop(deps)` owns the loop's own state — the stop key, the mic flags
and their reservation, the barge hand-off, the open dictation, the turn being
recited or handled — and the bodies moved verbatim, so `conversationLoop` is
still one ~1,080-line function: this cut fixed the closure, not its size. The
daemon keeps intake (`enqueue`, including the immediate inject/interrupt
dispatch), the lease and the holder, the phone speech latch, the one
window-raise door, device commands, shutdown and the TUI, and hands the loop
the rest as typed dependencies: the ledger (which now carries `lastTurn`,
written by both sides and deliberately not cleared by `forget`, so a wake on a
closed session still says so), pause, the queue's cancellation marks, speech,
a read-only view of the lease and holder, the registry check, the window
lookup, render, the outbox, the latch, the raise door, error reporting and the
ear prewarm. Two edges stay the daemon's: its `handle` still waits for the TTS
startup gate only for events that speak, and pause, resume and an explicit
speak come back to it through `control` after the loop's per-event reset.
`capturing()` is exactly the four-term mic gate the stop contract needs, and
`closeMic()` is synchronous, so a device transfer still cancels, flips the
record and acks in one tick. The loop never imports the daemon, and it takes
the terminal and the ear as optional overrides — which is what finally lets it
run under test: `test/voice-loop.test.ts` drives it with a real speech manager
over a recording backend, about thirty exact-text guards became executable
there, and A14 was pinned there as it behaved, then flipped by its fix.

The remaining seam is already visible:

| would become | what it owns |
|---|---|
| `session-registry.ts` | reconciling Claude's registry with Codex's databases |

`daemon.ts` would keep wiring it in. This is worth doing BEFORE the
write pass and the marketplace, because both add control messages and both will
otherwise land in the same file, which is back over 5,500 lines.

**Second: two ways to run the daemon, and the daemon's parent owns the
microphone.** `conch service install` puts it in launchd; the Mac app hosts its own and
adopts whatever is already answering the socket. Two owners is what made
"adopted" a permanent state, and it has now produced two more bugs worth
naming, because neither is obvious from the code:

- **A stale daemon survives an app rebuild.** Rebuilding and relaunching the app
  re-adopts the old daemon, so it can run days-old code while every deploy looks
  successful. Killing the daemon is what forces a new one.
- **Whoever parents the daemon owns its microphone permission.** macOS attributes
  a child's audio access to the responsible app bundle. While the daemon ran
  standalone its `sox` was attributed to Terminal, which is granted; making it a
  child of `conch.app` moved that attribution to a bundle with no
  `NSMicrophoneUsageDescription` and no grant — so sox opened the device,
  received silence, whisper failed on an empty buffer, and the log said
  `listening` throughout. Nothing anywhere reported it. The app now declares the
  usage string and carries `com.apple.security.device.audio-input`, which
  Hardened Runtime requires independently of the permission database. **The
  signing identity is part of this contract**: TCC keys the grant to it, so an
  app signed by a different cert is a new app and loses the permission.
- **One grant, to conch.app, for every permission.** The rule above is not the
  microphone's alone: macOS charges every TCC check to the *responsible*
  process, which a child inherits and bun never disclaims. Probed 2026-09-27
  (`responsibility_get_pid_responsible_for_pid`): the app's daemon answers to
  `conch.app`, and an `osascript` under bun answers to whatever bun answers to.
  The same probe binary read Accessibility, Screen Recording and Automation as
  granted under Terminal and as refused (`-1744`, not asked) once spawned with
  its responsibility disclaimed, so disclaiming would move the grants off
  conch, not onto it. So Accessibility (the front-window observer and the
  daemon's System Events keystrokes), Automation (the daemon's Apple Events to
  Terminal and System Events), Screen Recording (the phone's window
  snapshots and the Terminal Mirror) and the Microphone (the daemon's recorder) are each one
  switch for conch. The exception is a daemon conch did not start: from a
  terminal it answers to that terminal, from launchd to bun itself, and
  Settings › Permissions says so. The recorder keeps this rule since it became
  seashell's native one (2026-11-11): conch Microphone relaunches itself
  responsible for itself by default, so the daemon runs it with `--no-disclaim`;
  only under launchd, where bun's silence would be the answer, does it hold its
  own Microphone permission, from one installed copy (`src/microphone-helper.ts`). The app reads all four without prompting and
  asks only on a press (`mac-app/conch-mac/Permissions.swift`); the daemon
  names a refused keystroke `accessibility-permission-denied`, which the apps
  show with an Open Settings. Asking for Automation from the app needs
  `com.apple.security.automation.apple-events` under Hardened Runtime.

## What this means for building on top

The reason this architecture is a decent base: **a new capability is usually a
reader plus a control message plus a view.** That is exactly how the resume
picker and the capability inspector were built, and in both cases the phone got
the feature without any daemon work because the bridge forwards generically.

The marketplace, model switching and the write pass all fit that shape. What
they do NOT fit is the current size of `daemon.ts`.

## Releasing

`scripts/release.sh <version>` does the whole thing: gates, build, tag, publish,
and the Homebrew tap bump in one pass. It exists because the tap sat pinned to
v0.2.1 for 327 commits — including the microphone fix above — while
`build-release.sh` was sitting right there, able to do the build the entire
time. Nothing ran it, because releasing was a checklist.

It refuses a CLI-only tarball. The app is the half carrying the microphone
entitlement, so shipping without it would deliver a conch whose recorder can
never be granted a microphone.

`.github/workflows/ci.yml` ran the suite and `tsc` on every push and PR until
GitHub Actions credits ran out (2026-09-17); it is now run by hand only
(`workflow_dispatch`). The gate is `scripts/ci-local.sh`, which pre-push runs
once `scripts/install-hooks.sh` is installed. `release.yml` can publish from a
tag once a signing identity is available to it — by secret, or by a self-hosted
runner where the certificate never leaves the machine.
