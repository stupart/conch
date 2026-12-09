# Configuration

conch's settings are changed with the CLI or in the Mac app's Settings, never by editing a shell profile:

```bash
conch settings                 # every setting, its effective value, and where that value came from
conch get end-silence
conch set end-silence 2.75
conch unset end-silence        # back to the default
```

Values are saved in `~/.config/conch/settings.json`. `set` says whether the value applied live, is masked by an
environment variable, waits for the next hook, or was saved for the next daemon start. `get` and `settings` ask the
running daemon and fall back to reading the file when it is down.

Most settings also have an environment variable, which wins over the saved value. A daemon started by the Mac app does
not read your shell profile, so use Settings or `conch set` as appropriate. `app-signing-team` has no environment variable.

## Settings

The defaults below are read from `src/settings.ts`; `conch settings` prints the same list for your install.

**Listening**

| Setting | Variable | Default | What it does |
|---|---|---|---|
| `end-silence` | `CONCH_END_SILENCE_SECS` | `3.5` | Seconds of unbroken silence that end what you are saying; the pauses inside a sentence never add up to it |
| `listen-window` | `CONCH_LISTEN_WINDOW_SECS` | `30` | Seconds the mic waits for you to start talking |
| `hold-submit-delay` | `CONCH_HOLD_SUBMIT_SECS` | `8` | Silence before held dictation is sent |
| `mic-gain` | `CONCH_MIC_GAIN_DB` | `0` | Software gain on conch's capture, -20 to 30 dB, without changing the macOS input volume |
| `recorder` | `CONCH_RECORDER` | `native` | What records the microphone: `native` is conch Microphone, seashell's recorder built into conch.app, which records at the device's own rate and changes nothing on it; `sox` is the old recorder. conch uses sox by itself until macOS has allowed conch Microphone |
| `barge-threshold` | `CONCH_BARGE_THRESHOLD_PCT` | `0` | Mic level that interrupts reading; `0` turns barge-in off |
| `vocabulary` | `CONCH_VOCABULARY` | empty | Names and terms dictation should spell as written, comma-separated — `conch set vocabulary "Seashell, Atlas, Lagoon"`. conch always adds Claude Code, Codex and conch, and the folder names of the projects your open sessions work in |
| `whisper-idle-unload` | `CONCH_WHISPER_IDLE_UNLOAD_MINS` | `20` | Minutes without a transcription before the warm whisper-server (about 628 MB) is unloaded; it reloads when a mic is about to open. `0` keeps it loaded |

**Speaking**

| Setting | Variable | Default | What it does |
|---|---|---|---|
| `speak` | `CONCH_SPEAK` | `true` | Read replies aloud. `false` and conch never speaks, on the Mac or the phone; everything still shows as text. In the apps: Settings › Read replies aloud |
| `bell` | `CONCH_BELL` | `true` | The chime (Glass) before an announcement, a review or a permission question. It plays even with `speak` off |
| `mic-cues` | `CONCH_MIC_CUES` | `true` | Tink when the mic opens, Bottle when it closes without sending, Pop when your words are sent |
| `claude-rotation` | `CONCH_CLAUDE_ROTATION` | `false` | Rotate Default's Claude sign-in to your next Max account as one nears its limit, with [claude-swap](https://github.com/realiti4/claude-swap) (MIT). Set it up in Settings › Providers › Claude |
| `read-full` | `CONCH_READ_FULL` | `true` | Read the whole final reply aloud; `false` reads only the announcement |
| `announce-sentences` | `CONCH_SPEAK_SENTENCES` | `2` | Sentences in a turn's announcement |
| `announce-max-chars` | `CONCH_SPEAK_MAX_CHARS` | `350` | Character cap on an announcement |
| `voice-speed` | `CONCH_TTS_SPEED` | `1.35` | Natural voice speed |
| `say-rate` | `CONCH_SAY_RATE` | `210` | macOS `say` words per minute; `0` uses the system rate |
| `announce-summary` | `CONCH_ANNOUNCE_SUMMARY` | `false` | Summarize long replies in one spoken sentence, using your `claude` CLI (Haiku) |
| `voice-qa` | `CONCH_VOICE_QA` | `false` | Answer "conch, …" questions from the session's last reply without sending them, using your `claude` CLI |
| `haiku-timeout` | `CONCH_HAIKU_TIMEOUT_SECS` | `10` | How long those two may take before conch falls back |

**When conch stays quiet**

| Setting | Variable | Default | What it does |
|---|---|---|---|
| `typing-grace` | `CONCH_TYPING_GRACE_SECS` | `2` | If you touched the keyboard or mouse this recently, a finished turn stays visual and the mic stays closed; `0` turns it off |
| `away-after` | `CONCH_AWAY_AFTER_SECS` | `300` | After this many seconds away from the Mac, stay quiet; `conch wake` and the space bar still work. `0` never |
| `meeting-autopause` | `CONCH_MEETING_AUTOPAUSE` | `false` | Pause while another app is using a microphone |
| `working-mic` | `CONCH_WORKING_MIC` | `false` | Announce and open the mic even while a session's background work is still running |
| `interrupt-on-manual-reply` | `CONCH_INTERRUPT_ON_MANUAL_REPLY` | `true` | Stop reading or listening when you reply to that session by typing |
| `handoff-order` | `CONCH_HANDOFF_ORDER` | `oldest` | Which queued session is read next: `oldest`, `newest` or `urgency`, after its project team's priority (Top, then Working, then Shelf) and its ★ |

**Sessions**

Settings marked **Mac app only** can be changed or reset only in conch's signed Mac app Settings, not by a phone,
`conch set`, `conch unset`, an agent, or another socket client. Reading them is unchanged. A change in the Mac app
applies live unless the setting says otherwise; the daemon never reloads settings.json while it runs, so an edit to the
file takes effect only when conch restarts.

The app can change them only where the daemon can tell it from other programs ([below](#a-mac-app-you-build-yourself)):
a daemon the app started, or a terminal or launchd daemon run from the checkout the installed app declares. Anywhere
else (no Mac app, a launchd daemon the app doesn't own, or a macOS on which conch can't tell which program is asking)
nobody can change them through conch: edit `~/.config/conch/settings.json` (or set the variable) and restart conch.
That is also what anything with a shell on this Mac can do, which is why it isn't refused ([threat
model](chief-of-staff.md#threat-model)).

| Setting | Variable | Default | What it does |
|---|---|---|---|
| `bypass-permissions` | `CONCH_BYPASS_PERMISSIONS` | `false` | **Mac app only.** Start sessions with every permission prompt skipped (`claude --dangerously-skip-permissions`, `codex --dangerously-bypass-approvals-and-sandbox`) |
| `keystroke-fallback` | `CONCH_KEYSTROKE_FALLBACK` | `true` | For a session outside tmux, bring its Terminal window forward and type your words there; `false` puts them on the clipboard instead |
| `reveal-on-turn` | `CONCH_REVEAL_ON_TURN` | `false` | Raise a session's Terminal window on every finished turn |
| `reveal-typing-grace` | `CONCH_REVEAL_TYPING_GRACE_SECS` | `2` | Don't raise a window if you touched the keyboard or mouse this recently |
| `browser-open-in-conch` | `CONCH_BROWSER_OPEN_IN_CONCH` | `true` | Links the sessions conch starts open (`open <url>`, `$BROWSER`) land as browser tabs in that session's Workdesk (conch's Mac app) instead of your default browser. conch keeps its `open` in `~/.config/conch/bin`; a link it can't place, anything that isn't a plain link (`open -a`, a file) and anything run with `CONCH_OPEN_EXTERNAL=1` go to macOS's `open`. On reaches sessions started after; off applies at once |

**iPhone**

| Setting | Variable | Default | What it does |
|---|---|---|---|
| `phone` | `CONCH_PHONE` | `false` | Let the iPhone app connect at all; `conch pair` turns it on, `conch set phone false` turns every phone transport off |
| `phone-relay-url` | `CONCH_PHONE_RELAY_URL` | empty | Your deployed relay Worker ([relay/](../relay/README.md)); empty means no internet relay |
| `phone-lan` | `CONCH_PHONE_LAN` | `auto` | The plaintext Wi-Fi bridge: `auto` listens only while no relay is set, `on` always, `off` never. Pairing over Wi-Fi needs it listening |
| `phone-port` | `CONCH_PHONE_PORT` | `8674` | Port the Wi-Fi bridge listens on |

**Local records**

| Setting | Variable | Default | What it does |
|---|---|---|---|
| `screen-log` | `CONCH_SCREEN_LOG` | `true` | Keep a local log of which session's work was on screen, and for how long, in `~/.config/conch/screen`. Never sent anywhere ([screen-context.md](screen-context.md)) |
| `records` | `CONCH_RECORDS_ENABLED` | `false` | Index local agent history and record observed outcomes |
| `failure-autofix` | `CONCH_FAILURE_AUTOFIX` | `false` | **Mac app only.** When one of conch's own failure tickets opens (not an agent's tool call), start a background Claude session in conch's checkout to fix it and open a PR, never merged: one at a time, at most 3 a day ([failure-tickets.md](failure-tickets.md)) |
| `agent-auto-update` | `CONCH_AGENT_AUTO_UPDATE` | `true` | Keep Claude Code and Codex up to date when they're installed as Homebrew casks: checks every few hours and runs `brew upgrade --cask` for that cask alone. Anything else (native installer, npm, an app bundle) is left alone. Off stops the next check and upgrade at once; never restarts a session. |
| `agent-budget-cpu` | `CONCH_AGENT_BUDGET_CPU` | `75%` | The load budget: the CPU agents may keep busy, averaged over 5 minutes, as a share of this Mac's cores (`75%`) or a number of cores (`14`, `14 cores`) (their sessions, what those run, and what they left running). Over it, Settings › Resources and `conch resources` say which sessions are over |
| `agent-budget-memory` | `CONCH_AGENT_BUDGET_MEMORY` | `60%` | The memory agents may hold, as Activity Monitor counts it: a share of this Mac's memory (`60%`) or an amount (`100GB`, `100 GB`, `100G`; GiB). Either setting refuses zero and more than the Mac has, and shows in the unit it was set in, the other beside it: "14 cores (78% of 18)" |
| `agent-auto-background` | `CONCH_AGENT_AUTO_BACKGROUND` | `false` | While agents are over their CPU budget, lower the priority (`taskpolicy -b`) of what they left running that has kept a core busy for 5 minutes. Never stops or pauses anything; Restore priority takes it back |
| `limit-auto-resume` | `CONCH_LIMIT_AUTO_RESUME` | `true` | Only while `claude-rotation` is on. When Default's sessions stop on Claude Code's usage-limit menu, switch to the account with the most room (never one at or near its limit, or one a `cswap run` session is on), choose "Stop and wait for limit to reset" in each, and tell each one to carry on and restart the background agents that stopped. Once per limit event, it says what it did as a notification on the Mac (and the phone, once push is set up); nothing is typed into a session in manual mode, and a Terminal window is raised only once the Mac has been left alone for a minute. Codex's "Goal hit usage limits" is reported, never typed into. After a switch conch knows of (its own, claude-swap's switcher, or one chosen in the app), Claude Code's "This session belongs to another account" in a Default session is answered with "Continue, and don't ask again" and its "Continue", only when the account it is logged in as is the one Default is on and it started as another account in the rotation; never "Exit Claude Code", "Change login" or "Copy to". |
| `chief-model` | `CONCH_CHIEF_MODEL` | `fable` | **Mac app only.** The model conch's chief of staff starts on (`conch chief`): an alias or a full model name. A chief already running keeps the model it started with. |
| `chief-route-delay` | `CONCH_CHIEF_ROUTE_DELAY` | `8` | **Mac app only.** Seconds a route the chief of staff makes waits before conch types it into the session, so you see where it is going and "no" stops it: 3 to 120. 0 is refused: a route sent at once would act on an item's owner and status before you saw it, and those are only as safe as your own files ([threat model](chief-of-staff.md#threat-model)). |
| `lead-model` | `CONCH_LEAD_MODEL` | `fable` | **Mac app only.** Claude model for a fresh project team lead. |
| `chief-leads` | `CONCH_CHIEF_LEADS` | `false` | **Mac app only.** Allow the chief of staff to start fresh leads for project teams. |
| `chief-notify` | `CONCH_CHIEF_NOTIFY` | `true` | Tell the chief of staff when inbox work needs attention: one line naming the items, typed only while its session is waiting and its input box is empty, at most once a minute. A route read back after conch restarts is sent only once the chief has been told it resumed, so with this off such routes are held instead. Your own notifications (an item needs you, a route that didn't go through; at most six an hour) don't depend on it. Agents can't set it. |

## A Mac app you build yourself

Only conch's Mac app saves the sidebar's whole layout, makes a project team's lead with a template start, edits team
templates, passes a team a task as your words and changes the **Mac app only** settings. The daemon knows the app by the code signature of its running
process (`codesign -v -R=<requirement> <pid>`): the bundle identifier `ai.blueprintstudio.conch`, signed through Apple by
conch's team, `5DRS8F56M2`. A process that only sits at the app's path, an unsigned or ad-hoc build included, is not the
app, and the daemon's log says why, once for each such process; there is no development mode. `conch team` in a
Terminal keeps an agent's rights either way.

If you build and sign conch.app with your own Apple developer team, set `DEVELOPMENT_TEAM` in
`mac-app/conch-mac.xcodeproj` and `TEAM_ID` in `scripts/build-app.sh` to your team ID, keep the bundle identifier, then
name your team in `~/.config/conch/settings.json` and restart the daemon (`build-app.sh` installs a clean checkout at
`origin/main`; for your own changes, `scripts/build-app.sh --unreviewed` at a terminal):

```json
{ "app-signing-team": "ABCDE12345" }
```

It is a 10-character team ID (`codesign -dv /Applications/conch.app` prints it as `TeamIdentifier`), and conch's own
team is still accepted beside it. `app-signing-team` is **Mac app only** and has no environment variable. Set or reset
it in Settings › General when the current app is trusted; to bootstrap your own app, edit the file as above. The daemon
uses the team it read at start until it restarts. `chief-route-delay-phone` is reserved as Mac app only if added later;
this version has no setting or control for it.

## Environment-only variables

These have no `conch set` key. They are read by the process that starts with them, so they suit a daemon you run
yourself (`conch daemon`) or the launchd service.

| Variable | Default | What it does |
|---|---|---|
| `CONCH_TTS` | `worker` | `worker`: conch's own natural-voice worker. `say`: macOS `say` only, nothing downloaded or built. `server`: the legacy HTTP backend (your own `mlx_audio.server`) |
| `CONCH_TTS_VOICES` | 8-voice ring | Comma-separated Kokoro voices that sessions are hashed onto |
| `CONCH_TTS_WORKER_PYTHON` | unset | Your own Python for the voice worker, used as it is; conch builds nothing |
| `CONCH_TTS_BATCH_CHARS` | `240` | Join later short sentences up to this size before speaking; `0` turns it off |
| `CONCH_TTS_PORT` / `CONCH_TTS_SERVER` | `8880` / `mlx_audio.server` | The legacy `server` backend only |
| `CONCH_UV` | the app's | The uv conch builds its voice environment with; the Mac app sets it to its own copy |
| `CONCH_VOICE` | system voice | The `say` voice, for example `Ava (Premium)` |
| `CONCH_SAY_VOLUME` | `0.4` | `say` loudness, matched to the natural voices |
| `CONCH_BELL_SOUND` | Glass.aiff | The chime's sound file (turn the chime itself on or off with the `bell` setting) |
| `CONCH_MAX_UTTERANCE_SECS` | `120` | Cap on one utterance |
| `CONCH_CONTINUE_SENTENCES` | `6` | Sentences per read-aloud chunk |
| `CONCH_GAP_SECS` | `0` | Extra pause between read-aloud chunks |
| `CONCH_AUTO_SUBMIT` | `1` | Press Return after typing your words into a session |
| `CONCH_HOLD_SUBMIT` | `1` | Hold Return during dictation until you say "send" or pause for `hold-submit-delay` |
| `CONCH_WHISPER_PORT` | `8642` | Port of the warm whisper-server; `0` uses the slower one-shot `whisper-cli` only |
| `CONCH_NO_MOUSE` | unset | `1` keeps the terminal dashboard from capturing the mouse |
| `CONCH_TMUX` | the app's | The tmux conch hosts sessions in |

**Speech engine paths.** conch.app carries whisper.cpp (`whisper-cli`, `whisper-server`), conch Microphone (seashell's
native recorder, installed once into `~/Library/Application Support/conch/Runtime` so macOS keeps its Microphone
permission across app updates), sox and the silero VAD model;
the whisper model is downloaded on first run into `~/.cache/conch/models`. An existing [seashell](https://github.com/stupart/seashell)
install (its checkout at `~/whisper-cli`, or its Homebrew formula) is found and its model reused. To point at something
else, set `CONCH_WHISPER_CLI`, `CONCH_WHISPER_SERVER`, `CONCH_WHISPER_MODEL`, `CONCH_VAD_MODEL`, `CONCH_MICROPHONE`, `CONCH_SOX` or
`CONCH_SEASHELL_ROOT`; they win over the app's own copies (`src/speech-engine.ts`).

**While seashell records a meeting** (its `.background-watch.json` says `recording`), conch keeps its own transcription
small and behind seashell's: no live previews while you dictate (the final text still arrives when you stop), and a
cold `whisper-cli` run gets half the threads at a lower CPU priority. conch does not send its audio to seashell's
whisper-server or read seashell's microphone stream: neither is published for another app to use
(`src/seashell-activity.ts`).
