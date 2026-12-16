import { join } from "node:path";
import { conchHome } from "./home.ts";
import {
  DEFAULT_CONCH_CONFIG_DIR,
  loadSettingResolutions,
  settingsPathFor,
  type HandoffOrder,
  type PhoneLanMode,
} from "./settings.ts";
import { resolveSpeechEngine, type SpeechEngine } from "./speech-engine.ts";
import type { RecorderPreference } from "./microphone-helper.ts";

const HOME = conchHome();

// The speech engine (whisper-cli/-server, the models, sox) resolves in one
// order, in speech-engine.ts: an explicit CONCH_* path, then the copy conch.app
// carries, then a seashell install, then Homebrew — and, for the models,
// conch's own downloads in ~/.cache/conch/models, fetched on first run.
export const CONCH_DATA = join(HOME, ".cache", "conch"); // `conch setup` and the daemon write models here
/** The daemon's socket when `CONCH_SOCKET` doesn't name another: always the launchd service's, whose plist carries none. */
export const DEFAULT_SOCKET_PATH = "/tmp/conch.sock";
export const CONCH_CONFIG_DIR = process.env.CONCH_CONFIG_DIR ?? DEFAULT_CONCH_CONFIG_DIR;

export interface Config {
  whisperCli: string;
  whisperServerBin: string;
  /** port for the warm whisper-server the daemon manages; 0 disables it */
  whisperPort: number;
  /** minutes without a transcription before an owned whisper-server is unloaded; 0 never (D2) */
  whisperIdleUnloadMins: number;
  whisperModel: string;
  vadModel: string;
  /** the sox that captures the microphone when conch Microphone does not: conch.app's, Homebrew's, or bare `sox` on PATH */
  soxBin: string;
  /** conch Microphone as the app carries it (microphone-helper.ts installs its own copy from it); "" when there is none */
  microphoneHelper: string;
  /** `recorder`: conch Microphone ("native"), or sox for every capture */
  recorder: RecorderPreference;
  /** where each engine part came from (speech-engine.ts), for the status and the doctor */
  speechEngine: SpeechEngine;
  /** TTS voice for `say`; empty string = system default */
  voice: string;
  /** speech rate for `say`, words per minute (setting `say-rate`, default 210); 0 = the system's own (~175) */
  sayRate: number;
  /** `say` playback volume (0-1) via [[volm]]; matches the quieter Kokoro voices (say is ~3x louder raw) */
  sayVolume: number;
  speakSentences: number;
  speakMaxChars: number;
  bell: boolean;
  bellSound: string;
  speak: boolean;
  /** how long the mic waits for you to START talking, seconds */
  listenWindowSecs: number;
  /** hard cap on a single utterance once you're talking, seconds */
  maxUtteranceSecs: number;
  /** seconds of trailing silence that end an utterance */
  endSilenceSecs: number;
  /** software gain applied to mic capture by sox, in dB; 0 disables */
  micGainDb: number;
  /** sox amplitude thresholds (percent) for speech start/end detection */
  startThresholdPct: number;
  endThresholdPct: number;
  /**
   * OPT-IN: keyboard/mouse idle time after which conch stays silent, seconds.
   * Off by default — HID idle doesn't count VOICE activity, so any default
   * would silence a hands-free session mid-conversation. Use `conch pause`.
   */
  awayAfterSecs: number;
  /**
   * Typing gate: if you touched the keyboard/mouse within this many seconds, a
   * finished turn stays visual (panel + bell) — no voice, no mic. Keeps your
   * typing from triggering phantom words or cutting a recitation; `0` disables.
   * A wake (space / `conch wake`) is always explicit and ignores this.
   */
  typingGraceSecs: number;
  /** read the whole final message aloud by default; say "stop" between chunks to cut it short */
  readFull: boolean;
  /** stop a response read/listen exchange when that session receives a human text reply */
  interruptOnManualReply: boolean;
  /** ordering policy for queued session handoffs */
  handoffOrder: HandoffOrder;
  /** interjection gap between read-aloud chunks, seconds — a breath, not an ending; the tink means it's your turn */
  gapSecs: number;
  /**
   * barge-in: mic level (sox %) that interrupts read-aloud mid-chunk.
   * Must sit above speaker-bleed (the mic hearing the Mac's own voice) and
   * below voice-at-desk. 0 disables barge-in (gaps only).
   */
  bargeThresholdPct: number;
  /** Comma-separated names whisper should spell as written (vocabulary.ts). */
  vocabulary: string;
  /** sentences per read-aloud / "continue" chunk */
  continueSentences: number;
  /** audible tink/blip when the mic opens/closes */
  micCues: boolean;
  /** Rotate Default's Claude login across Max accounts (settings `claude-rotation`, claude-rotation.ts). */
  claudeRotation: boolean;
  claudeRotationThreshold: number;
  /** press Enter after injecting the transcript */
  autoSubmit: boolean;
  /**
   * Hold submit: inject each dictated segment WITHOUT pressing Enter and keep
   * the mic open, so a natural pause segments your dictation instead of
   * sending it. Submit on "send"/"go" or after holdSubmitSecs of silence.
   */
  holdSubmit: boolean;
  /** silence (seconds) after which held dictation auto-submits */
  holdSubmitSecs: number;
  /** suppress a "needs you" for a session conch drove within this window (ms) */
  recentInjectSuppressMs: number;
  /** type into the session's own Terminal window (focused, verified in front) when no tmux pane is found */
  keystrokeFallback: boolean;
  /** Start sessions with every permission prompt skipped. Off unless asked for. */
  bypassPermissions: boolean;
  /** Links the sessions conch starts open land in conch's Workbench (settings `browser-open-in-conch`, browser-open.ts). */
  browserOpenInConch: boolean;
  /** Allow constructing local record-store clients; no ingestion runs yet. */
  recordsEnabled: boolean;
  phoneEnabled: boolean;
  phonePort: number;
  /** Deployed Cloudflare Worker URL; empty keeps the unchanged LAN transport only. */
  phoneRelayURL: string;
  /** Does the plaintext LAN bridge listen? `auto` closes it once a relay is set. */
  phoneLan: PhoneLanMode;
  /** Reveal a session's window (raise-without-focus-steal) when conch starts talking to it. */
  revealOnTurn: boolean;
  /** suppress a window raise if keys/mouse were touched within this many seconds (0 = always raise) */
  revealTypingGraceSecs: number;
  /** Bell, announce, and listen when a stopped turn still has live background work. */
  workingMic: boolean;
  /** answer conch-prefixed questions from the current session without injecting them */
  voiceQa: boolean;
  /** summarize long replies in one spoken sentence for hook announcements */
  announceSummary: boolean;
  /** seconds the fast model (Haiku) may run before a voice feature falls back */
  haikuTimeoutSecs: number;
  /** Silently pause while another app is using the default microphone. */
  meetingAutopause: boolean;
  /** Log which session's work was on screen, locally (`screen-context.ts`). */
  screenLog: boolean;
  /** Start a fix session for a failure ticket as it opens (`failure-tickets.ts`). Off unless turned on. */
  failureAutofix: boolean;
  /** Keep the agent CLIs current (settings `agent-auto-update`, agent-updates.ts). Read live. */
  agentAutoUpdate: boolean;
  /** The load budget: the share of this Mac's cores and memory agents may use (resource-ledger.ts). Read live. */
  /** "75%" or "14 cores"; "60%" or "100 GB" (resource-load.ts `parseCpuBudget`, `parseMemoryBudget`). */
  agentBudgetCpu: string;
  agentBudgetMemory: string;
  /** Lower the priority of a heavy leftover while agents are over budget (resource-sampler.ts). Off unless turned on. */
  agentAutoBackground: boolean;
  /** Put Default's sessions stopped at a usage limit back to work while rotation is on (settings `limit-auto-resume`,
   * limit-recovery.ts). Read live. */
  limitAutoResume: boolean;
  /** The model the chief of staff starts on (settings `chief-model`, chief-session.ts). Read at its start. */
  chiefModel: string;
  leadModel: string;
  chiefLeads: boolean;
  /** How long the chief's route waits before it is sent (settings `chief-route-delay`, chief-route.ts). Read live. */
  chiefRouteDelaySecs: number;
  /** Wake the chief about inbox changes (settings `chief-notify`). */
  chiefNotify: boolean;
  /** The additional app signing team, read once when the daemon starts. */
  appSigningTeam: string;
  socketPath: string;
  /** Override the Stop hook's trace when this conch runs separately from the user's. */
  hookTracePath?: string;
  claudeDir: string;
  /** TTS engine: owned stdin/stdout worker (default) | legacy HTTP server | say */
  ttsEngine: "worker" | "server" | "say";
  /** warm Kokoro server port (legacy server mode only); 0 disables that mode */
  ttsPort: number;
  ttsModel: string;
  /** binary used by server mode and to locate mlx-audio's isolated Python */
  ttsServerBin: string;
  /** optional Python override for worker mode; empty derives it from ttsServerBin's shebang */
  ttsWorkerPython: string;
  /** voice ring — sessions are hashed onto it so each speaks consistently */
  ttsVoices: string[];
  ttsSpeed: number;
  /** coalesce later short sentences up to this many chars; 0 disables */
  ttsBatchChars: number;
}

function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// For non-registry knobs whose off-switch is literally "0" (a disabled port
// or no gap). Curated zeroable values are parsed by the settings registry.
function zeroable(v: string | undefined, fallback: number): number {
  return v === "0" ? 0 : num(v, fallback);
}

function flag(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined) return fallback;
  return v !== "0" && v.toLowerCase() !== "false";
}

export interface LoadConfigOptions {
  env?: Readonly<Record<string, string | undefined>>;
  settingsPath?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): Config {
  const env = options.env ?? process.env;
  const engine = resolveSpeechEngine({ env, home: HOME });
  const settings = loadSettingResolutions({
    env,
    settingsPath: options.settingsPath ?? settingsPathFor(env),
  });
  return {
    whisperCli: engine.whisperCli.path,
    whisperServerBin: engine.whisperServer.path,
    whisperPort: zeroable(env.CONCH_WHISPER_PORT, 8642),
    whisperIdleUnloadMins: settings["whisper-idle-unload"].value as number,
    whisperModel: engine.whisperModel.path,
    vadModel: engine.vadModel.path,
    soxBin: engine.sox.path,
    microphoneHelper: engine.microphone.found ? engine.microphone.path : "",
    recorder: settings["recorder"].value as RecorderPreference,
    speechEngine: engine,
    voice: env.CONCH_VOICE ?? "",
    sayRate: settings["say-rate"].value as number,
    sayVolume: num(env.CONCH_SAY_VOLUME, 0.4), // measured: [[volm 0.4]] ≈ Kokoro loudness (say raw is ~3.4x louder)
    speakSentences: settings["announce-sentences"].value as number,
    speakMaxChars: settings["announce-max-chars"].value as number,
    bell: settings["bell"].value as boolean,
    bellSound: env.CONCH_BELL_SOUND ?? "/System/Library/Sounds/Glass.aiff",
    speak: settings["speak"].value as boolean,
    listenWindowSecs: settings["listen-window"].value as number,
    maxUtteranceSecs: num(env.CONCH_MAX_UTTERANCE_SECS, 120),
    endSilenceSecs: settings["end-silence"].value as number, // 2.5 clipped natural mid-thought pauses (live)
    micGainDb: settings["mic-gain"].value as number,
    startThresholdPct: num(env.CONCH_START_THRESHOLD_PCT, 2),
    endThresholdPct: num(env.CONCH_END_THRESHOLD_PCT, 2),
    awayAfterSecs: settings["away-after"].value as number,
    typingGraceSecs: settings["typing-grace"].value as number, // touched keys/mouse within 2s ⇒ working; 0 disables the gate
    readFull: settings["read-full"].value as boolean,
    interruptOnManualReply: settings["interrupt-on-manual-reply"].value as boolean,
    handoffOrder: settings["handoff-order"].value as HandoffOrder,
    // 0 = no gap at all: barge-in + spacebar cover interrupts, chunks flow
    // back-to-back (when barging is off, a 0.6s floor re-appears in the loop)
    gapSecs: zeroable(env.CONCH_GAP_SECS, 0),
    bargeThresholdPct: settings["barge-threshold"].value as number, // 0 disables; tune above speaker bleed to opt in
    vocabulary: settings["vocabulary"].value as string,

    continueSentences: num(env.CONCH_CONTINUE_SENTENCES, 6), // bigger chunks = fewer inter-chunk pauses
    micCues: settings["mic-cues"].value as boolean,
    claudeRotation: settings["claude-rotation"].value as boolean,
    claudeRotationThreshold: settings["claude-rotation-threshold"].value as number,
    autoSubmit: flag(env.CONCH_AUTO_SUBMIT, true),
    holdSubmit: flag(env.CONCH_HOLD_SUBMIT, true),
    holdSubmitSecs: settings["hold-submit-delay"].value as number,
    recentInjectSuppressMs: num(env.CONCH_INJECT_SUPPRESS_MS, 30_000),
    keystrokeFallback: settings["keystroke-fallback"].value as boolean,
    bypassPermissions: settings["bypass-permissions"].value as boolean,
    browserOpenInConch: settings["browser-open-in-conch"].value as boolean,
    recordsEnabled: settings["records"].value as boolean,
    phoneEnabled: settings["phone"].value as boolean,
    phonePort: settings["phone-port"].value as number,
    phoneRelayURL: settings["phone-relay-url"].value as string,
    phoneLan: settings["phone-lan"].value as PhoneLanMode,
    revealOnTurn: settings["reveal-on-turn"].value as boolean,
    revealTypingGraceSecs: settings["reveal-typing-grace"].value as number,
    workingMic: settings["working-mic"].value as boolean,
    voiceQa: settings["voice-qa"].value as boolean,
    announceSummary: settings["announce-summary"].value as boolean,
    haikuTimeoutSecs: settings["haiku-timeout"].value as number,
    meetingAutopause: settings["meeting-autopause"].value as boolean,
    screenLog: settings["screen-log"].value as boolean,
    failureAutofix: settings["failure-autofix"].value as boolean,
    agentAutoUpdate: settings["agent-auto-update"].value as boolean,
    agentBudgetCpu: settings["agent-budget-cpu"].value as string,
    agentBudgetMemory: settings["agent-budget-memory"].value as string,
    agentAutoBackground: settings["agent-auto-background"].value as boolean,
    limitAutoResume: settings["limit-auto-resume"].value as boolean,
    chiefModel: settings["chief-model"].value as string,
    leadModel: settings["lead-model"].value as string,
    chiefLeads: settings["chief-leads"].value as boolean,
    chiefRouteDelaySecs: settings["chief-route-delay"].value as number,
    chiefNotify: settings["chief-notify"].value as boolean,
    appSigningTeam: settings["app-signing-team"].value as string,
    socketPath: env.CONCH_SOCKET ?? DEFAULT_SOCKET_PATH,
    ...(env.CONCH_HOOK_TRACE_PATH ? { hookTracePath: env.CONCH_HOOK_TRACE_PATH } : {}),
    claudeDir: env.CLAUDE_CONFIG_DIR ?? join(HOME, ".claude"),
    ttsEngine: parseTtsEngine(env.CONCH_TTS),
    ttsPort: zeroable(env.CONCH_TTS_PORT, 8880),
    ttsModel: env.CONCH_TTS_MODEL ?? "mlx-community/Kokoro-82M-bf16",
    ttsServerBin: env.CONCH_TTS_SERVER ?? "mlx_audio.server",
    ttsWorkerPython: env.CONCH_TTS_WORKER_PYTHON ?? "",
    ttsVoices: (env.CONCH_TTS_VOICES ?? "af_heart,am_michael,bf_emma,am_adam,af_nova,bm_george,af_bella,af_sky")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
    ttsSpeed: settings["voice-speed"].value as number, // brisker voice synthesis; CONCH_TTS_SPEED to taste
    ttsBatchChars: zeroable(env.CONCH_TTS_BATCH_CHARS, 240),
  };
}

function parseTtsEngine(v: string | undefined): "worker" | "server" | "say" {
  // `auto` was the old default. Preserve it as a compatibility alias for the
  // new self-owned path rather than reviving HTTP adoption semantics.
  return v === "server" || v === "say" ? v : "worker";
}
