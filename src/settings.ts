import { cpus, totalmem } from "node:os";
import { parseCpuBudget, parseMemoryBudget, type Machine } from "./resource-load.ts";
import { accountToolsRequestError, isAccountToolsReply, type AccountToolsRequest, type AccountToolsReply } from "./account-tools.ts";
import { isLoginInventoryReply, loginInventoryRequestError, type LoginInventoryReply, type LoginInventoryRequest } from "./login-inventory.ts";
import { agentUpdatesRequestError, isAgentUpdatesReply, type AgentUpdatesReply, type AgentUpdatesRequest } from "./agent-updates-wire.ts";
import { benchmarksRequestError, isBenchmarksReply, type BenchmarksReply, type BenchmarksRequest } from "./benchmarks.ts";
import { isSkillsLibraryReply, skillsLibraryRequestError, type SkillsLibraryReply, type SkillsLibraryRequest } from "./skills-library.ts";
import { claudeHandoffError } from "./claude-account-handoff.ts";
import { accountRequestError, validAccountId, type ClaudeAccountRequest, type ClaudeAccountsReply } from "./claude-accounts.ts";
import {
  decodeSessionSignInRequest,
  isSessionSignInsReply,
  sessionSignInRequestError,
  type ClaudeSessionSignInRequest,
  type ClaudeSessionSignInsReply,
} from "./claude-session-sign-ins.ts";
import { parseExecutionCatalog } from "./execution-model.ts";
import { parseSwapDashboard } from "./claude-swap.ts";
import { connect } from "node:net";
import { ControlFrameReader, encodeControlFrame } from "./control-framing.ts";
import { validateHistoryRequest, validateHistoryResponse, type HistoryRequest, type HistoryResponse } from "./history.ts";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { conchHome } from "./home.ts";
import { helpSessionDir } from "./help-session.ts";
import { CHIEF_ROUTE_DELAY, chiefSessionDir } from "./chief-session.ts";
import type { Config } from "./config.ts";
import {
  isAgentCapabilitiesRead,
  type AgentCapabilitiesRead,
} from "./agent-capabilities.ts";
import { isAgentInstall, type AgentInstall } from "./agent-install.ts";
import { FOCUS_PATH_MAX } from "./deliverables.ts";
import type { ResumableSession } from "./resumable.ts";
import { startOptionsError, startPromptError, teleportRequestError } from "./session-lifecycle.ts";
import { normalizeSessionLabel } from "./sessions.ts";
import { isValidVoiceName } from "./speak.ts";
import { MAX_HISTORY_LINES, type TerminalFocusReply, type TerminalScreenReply } from "./terminal-mirror.ts";
import type { SessionAppOpenReply } from "./session-app-open.ts";

export const DEFAULT_CONCH_CONFIG_DIR = join(conchHome(), ".config", "conch");
export const SETTINGS_FILE = "settings.json";

/**
 * Settings that change authority, including names reserved for a future daemon: only conch's Mac app, proved by its
 * code signature (app-peer.ts), changes them over the socket; never the phone, a shell's `conch set`, an agent or any
 * other socket client (docs/chief-of-staff.md, Threat model). The daemon publishes this list with its settings, for
 * the phone to show them as the Mac's.
 */
export const MAC_ONLY_SETTINGS: ReadonlySet<string> = new Set([
  "chief-leads", "chief-route-delay", "chief-route-delay-phone", "lead-model", "chief-model",
  "bypass-permissions", "failure-autofix", "app-signing-team",
]);

/**
 * Why a Mac-only setting wasn't changed, and the way out where the app can't change it: no Mac app, or a daemon it
 * can't be told apart from other programs by (app-peer.ts `APP_UNAVAILABLE`). That way, editing the file and
 * restarting, is the shell boundary the threat model already concedes, so saying it gives nothing away.
 */
export function macOnlySettingRefusal(key: string, options: { why?: string; settingsPath?: string } = {}): string {
  return `Only conch's Mac app can change ${key} (Settings › General)`
    + `${options.why ? `, and this request isn't proved to come from it: ${options.why}` : ""}. `
    + `Where the app can't, edit ${options.settingsPath ?? "conch's settings.json"} and restart conch.`;
}

/**
 * The requests whose writes are the Mac app's alone, by the same proof as `MAC_ONLY_SETTINGS`: putting a backed-up file
 * back (`config-rollback` takes any path with a conch backup beside it: an older settings.json would turn an authority
 * setting back on), and switching what sessions load (a plugin or MCP server for the next session, an account's
 * plugins and MCP servers, a skill added or switched). Their reads stay open: a toggle's preview, the Plugins & MCP
 * list, a skill's preview. Published with the settings, for the phone to show those controls as the Mac's.
 */
export const MAC_ONLY_REQUESTS = ["config-rollback", "config-toggle", "account-tools", "skills-library"] as const;

/** Settings' sections as the Mac app names them: design/ConchDesign SettingsPage.swift `SettingsSection.title`. */
export const MAC_SETTINGS_SECTIONS = { tools: "Plugins & MCP", skills: "Skills" } as const;

/** What does a Mac-only request's job without conch, where conch can't: each is said in words by `macOnlyRefusal`. */
export type MacOnlyFallback = "claude-plugin" | "claude-mcp" | "codex-mcp" | "copy-skill" | "copy-backup";

export interface MacOnlyRequest {
  /** What it would do. */
  what: string;
  /** Where the Mac app does it, by the names its menus and Settings show. */
  inApp: string;
  /** Whether the app does every such request. It puts a backup back only right after a switch it made, so a backup's
   * by-hand way is said whoever asks. */
  appDoesAll: boolean;
  /** What does it without conch. */
  fallbacks: readonly MacOnlyFallback[];
  /** The file a rollback names. */
  file?: string;
}

const PLUGIN_AND_MCP_FALLBACKS: readonly MacOnlyFallback[] = ["claude-plugin", "claude-mcp", "codex-mcp"];

/** A request only the Mac app may send (`MAC_ONLY_REQUESTS`), or nothing when anyone may. */
export function macOnlyRequest(value: unknown): MacOnlyRequest | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const request = value as Record<string, unknown>;
  switch (request.kind) {
    case "config-rollback":
      return { what: "put back a file conch backed up", inApp: "Put back the previous version, shown after it switches a plugin or MCP server",
        appDoesAll: false, fallbacks: ["copy-backup"], ...(typeof request.file === "string" ? { file: request.file } : {}) };
    // Only a preview the request says is one is a read: anything else might write.
    case "config-toggle":
      return request.preview === true ? undefined : { what: "switch a plugin or MCP server for the next session",
        inApp: "a session's menu › What this session carries…", appDoesAll: true, fallbacks: PLUGIN_AND_MCP_FALLBACKS };
    case "account-tools":
      return request.action === "list" ? undefined : { what: "change an account's plugins or MCP servers",
        inApp: `Settings › ${MAC_SETTINGS_SECTIONS.tools}`, appDoesAll: true, fallbacks: PLUGIN_AND_MCP_FALLBACKS };
    case "skills-library":
      return request.action === "add" || request.action === "toggle" ? { what: "add or switch a skill",
        inApp: `Settings › ${MAC_SETTINGS_SECTIONS.skills}`, appDoesAll: true, fallbacks: ["copy-skill"] } : undefined;
  }
  return undefined;
}

/** Said by conch's CLI, which can't know whether the daemon can prove its app: where the app does it, and what else does. */
export function macOnlyCliRefusal(request: MacOnlyRequest): string {
  return `Only conch's Mac app can ${request.what}: ${request.inApp}. Where it can't (no Mac app, or a daemon it doesn't own), `
    + `${request.fallbacks.map((fallback) => fallbackWords(fallback, request.file)).join("; or ")}.`;
}

function fallbackWords(fallback: MacOnlyFallback, file?: string): string {
  switch (fallback) {
    case "claude-plugin": return "run `claude plugin enable|disable|install|uninstall <name@marketplace>`";
    case "claude-mcp": return "run `claude mcp add|remove <name>`";
    case "codex-mcp": return "run `codex mcp add|remove <name>`";
    case "copy-skill": return "copy the skill's folder into the account's skills folder (~/.claude/skills) by hand";
    case "copy-backup": return `copy the newest ${file ?? "<file>"}.conch-backup-<n> (the largest n) over ${file ?? "the file"} by hand`;
  }
}

/**
 * Why a Mac-only request was refused, from what the check found: `why` it isn't the app, and whether this daemon can
 * prove its Mac app at all (`provable`: no app for it, or a macOS on which it can't tell, is a setup where nobody can do
 * this through conch, the Mac app included). Where the app does it, it is said where; where it can't, or doesn't for
 * every such request, what does it without conch comes first (`fallbacks`, also in the reply).
 */
export function macOnlyRefusal(request: MacOnlyRequest, check: { why: string; provable: boolean }): { error: string; fallbacks: MacOnlyFallback[] } {
  const fallbacks = !check.provable || !request.appDoesAll ? [...request.fallbacks] : [];
  if (fallbacks.length === 0) {
    return { fallbacks, error: `Only conch's Mac app can ${request.what}, and this request isn't proved to come from it: ${check.why}. Do it there: ${request.inApp}.` };
  }
  const instead = `Instead, ${fallbacks.map((fallback) => fallbackWords(fallback, request.file)).join("; or ")}.`;
  return { fallbacks, error: check.provable
    ? `${instead} Through conch, only its Mac app can ${request.what} (${request.inApp}).`
    : `${instead} conch can't ${request.what} for anyone on this setup, its Mac app included: it can't verify its Mac app (${check.why}).` };
}

export const SETTING_KEYS = [
  "end-silence",
  "mic-gain",
  "recorder",
  "hold-submit-delay",
  "listen-window",
  "typing-grace",
  "away-after",
  "barge-threshold",
  "vocabulary",
  "voice-speed",
  "keystroke-fallback",
  "bypass-permissions",
  "browser-open-in-conch",
  "records",
  "phone",
  "phone-port",
  "phone-relay-url",
  "phone-lan",
  "speak",
  "bell",
  "mic-cues",
  "claude-rotation",
  "claude-rotation-threshold",
  "read-full",
  "interrupt-on-manual-reply",
  "handoff-order",
  "reveal-on-turn",
  "reveal-typing-grace",
  "working-mic",
  "voice-qa",
  "announce-summary",
  "haiku-timeout",
  "meeting-autopause",
  "announce-sentences",
  "announce-max-chars",
  "say-rate",
  "whisper-idle-unload",
  "screen-log",
  "failure-autofix",
  "agent-auto-update",
  "agent-budget-cpu",
  "agent-budget-memory",
  "agent-auto-background",
  "limit-auto-resume",
  "chief-model",
  "lead-model",
  "chief-leads",
  "chief-route-delay",
  "chief-notify",
  "app-signing-team",
] as const;

export type SettingKey = typeof SETTING_KEYS[number];
export type SettingField =
  | "bypassPermissions"
  | "browserOpenInConch"
  | "recordsEnabled"
  | "endSilenceSecs"
  | "micGainDb"
  | "recorder"
  | "holdSubmitSecs"
  | "listenWindowSecs"
  | "typingGraceSecs"
  | "awayAfterSecs"
  | "bargeThresholdPct"
  | "vocabulary"
  | "ttsSpeed"
  | "keystrokeFallback"
  | "phoneEnabled"
  | "phonePort"
  | "phoneRelayURL"
  | "phoneLan"
  | "speak"
  | "bell"
  | "micCues"
  | "claudeRotation"
  | "claudeRotationThreshold"
  | "readFull"
  | "interruptOnManualReply"
  | "handoffOrder"
  | "revealOnTurn"
  | "revealTypingGraceSecs"
  | "workingMic"
  | "voiceQa"
  | "announceSummary"
  | "haikuTimeoutSecs"
  | "meetingAutopause"
  | "speakSentences"
  | "speakMaxChars"
  | "sayRate"
  | "whisperIdleUnloadMins"
  | "screenLog"
  | "failureAutofix"
  | "agentAutoUpdate"
  | "agentBudgetCpu"
  | "agentBudgetMemory"
  | "agentAutoBackground"
  | "limitAutoResume"
  | "chiefModel"
  | "leadModel"
  | "chiefLeads"
  | "chiefRouteDelaySecs"
  | "appSigningTeam"
  | "chiefNotify";
export type HandoffOrder = "newest" | "oldest" | "urgency";
export type PhoneLanMode = "auto" | "on" | "off";
export type SettingValue = number | boolean | string;
export type SettingApply = "live" | "hook" | "restart";
export type SettingSource = "env" | "file" | "default";

export type ParseResult<T> = { ok: true; value: T } | { ok: false; err: string };

export interface SettingBounds {
  min?: number;
  max?: number;
  minInclusive?: boolean;
  maxInclusive?: boolean;
  integer?: boolean;
}

export interface SettingDescriptor {
  key: SettingKey;
  field: SettingField;
  env: string;
  kind: "number" | "integer" | "boolean" | "enum" | "string";
  default: SettingValue;
  parse(raw: unknown): ParseResult<SettingValue>;
  bounds: SettingBounds | null;
  choices?: readonly SettingValue[];
  apply: SettingApply;
  help: string;
}

function parseBoolean(raw: unknown): ParseResult<boolean> {
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return { ok: true, value: true };
    if (normalized === "false" || normalized === "0") return { ok: true, value: false };
  }
  return { ok: false, err: "expected true/false or 1/0" };
}

function parseHandoffOrder(raw: unknown): ParseResult<HandoffOrder> {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "newest" || normalized === "oldest" || normalized === "urgency") {
      return { ok: true, value: normalized };
    }
  }
  return { ok: false, err: "expected newest, oldest, or urgency" };
}

function parsePhoneLan(raw: unknown): ParseResult<PhoneLanMode> {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "auto" || normalized === "on" || normalized === "off") {
      return { ok: true, value: normalized };
    }
  }
  return { ok: false, err: "expected auto, on, or off" };
}

function parseRecorder(raw: unknown): ParseResult<"native" | "sox"> {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "native" || normalized === "sox") return { ok: true, value: normalized };
  }
  return { ok: false, err: "expected native or sox" };
}

function parseRelayURL(raw: unknown): ParseResult<string> {
  if (typeof raw !== "string") return { ok: false, err: "expected an https or wss URL" };
  const value = raw.trim();
  if (!value) return { ok: true, value: "" };
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "wss:")
      || !url.hostname || url.username || url.password || url.hash || url.search) {
      return { ok: false, err: "expected an https or wss URL without credentials, query, or fragment" };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, err: "expected an https or wss URL" };
  }
}

/** Comma-separated names for dictation; bounded because it rides every transcription. */
function parseVocabulary(raw: unknown): ParseResult<string> {
  if (typeof raw !== "string") return { ok: false, err: "expected comma-separated words" };
  const value = raw.split(/[,\n]/).map((term) => term.replace(/\s+/g, " ").trim()).filter(Boolean).join(", ");
  if (value.length > 500) return { ok: false, err: "expected at most 500 characters of comma-separated words" };
  return { ok: true, value };
}

/** A model as an agent's `--model` takes it: an alias or a full name, never a flag or a path. */
function parseModelName(raw: unknown): ParseResult<string> {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/.test(value)) return { ok: false, err: "expected a model alias or name, like sonnet or opus" };
  return { ok: true, value };
}

function parseAppSigningTeam(raw: unknown): ParseResult<string> {
  const value = typeof raw === "string" ? raw.trim() : "!";
  return value === "" || /^[A-Z0-9]{10}$/.test(value)
    ? { ok: true, value } : { ok: false, err: "expected an Apple team ID of 10 letters or digits" };
}

/**
 * The seconds a chief's route waits. Not 0: a route sent at once would act on an item's owner and status before anyone
 * saw it, and those are only as safe as the user's own files (docs/chief-of-staff.md, Threat model).
 */
function parseRouteDelay(raw: unknown): ParseResult<number> {
  const range = `a whole number of seconds from ${CHIEF_ROUTE_DELAY.min} to ${CHIEF_ROUTE_DELAY.max}`;
  const read = numberParser({ min: 0, max: CHIEF_ROUTE_DELAY.max, integer: true }, range)(raw);
  if (read.ok && read.value === 0) {
    return { ok: false, err: `${range}: a route always waits, so you see where it is going and can stop it` };
  }
  return read.ok && read.value < CHIEF_ROUTE_DELAY.min ? { ok: false, err: `expected ${range}` } : read;
}

function numberParser(bounds: SettingBounds, description: string): (raw: unknown) => ParseResult<number> {
  return (raw) => {
    if (typeof raw !== "number" && typeof raw !== "string") {
      return { ok: false, err: `expected ${description}` };
    }
    if (typeof raw === "string" && !raw.trim()) return { ok: false, err: `expected ${description}` };
    const value = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(value)) return { ok: false, err: `expected ${description}` };
    if (bounds.integer && !Number.isInteger(value)) return { ok: false, err: `expected ${description}` };
    if (bounds.min !== undefined) {
      const valid = bounds.minInclusive === false ? value > bounds.min : value >= bounds.min;
      if (!valid) return { ok: false, err: `expected ${description}` };
    }
    if (bounds.max !== undefined) {
      const valid = bounds.maxInclusive === false ? value < bounds.max : value <= bounds.max;
      if (!valid) return { ok: false, err: `expected ${description}` };
    }
    return { ok: true, value };
  };
}

const positive = { min: 0, minInclusive: false } satisfies SettingBounds;
const zeroable = { min: 0, minInclusive: true } satisfies SettingBounds;
const percentage = { min: 0, max: 100, minInclusive: true, maxInclusive: true } satisfies SettingBounds;
const micGain = { min: -20, max: 30, minInclusive: true, maxInclusive: true } satisfies SettingBounds;
const haikuTimeout = { min: 1, max: 60, minInclusive: true, maxInclusive: true } satisfies SettingBounds;
const positiveInteger = { min: 1, minInclusive: true, integer: true } satisfies SettingBounds;
const zeroableInteger = { min: 0, minInclusive: true, integer: true } satisfies SettingBounds;
/** This Mac, for the budget's settings: an amount is checked against what it has. */
const thisMac = (): Machine => ({ cores: Math.max(1, cpus().length), memory: totalmem() });

export const SETTING_DESCRIPTORS = [
  {
    key: "end-silence",
    field: "endSilenceSecs",
    env: "CONCH_END_SILENCE_SECS",
    kind: "number",
    default: 3.5,
    parse: numberParser(positive, "a number greater than 0"),
    bounds: positive,
    apply: "live",
    help: "pause that ends an utterance, in seconds",
  },
  {
    key: "mic-gain",
    field: "micGainDb",
    env: "CONCH_MIC_GAIN_DB",
    kind: "number",
    default: 0,
    parse: numberParser(micGain, "a number from -20 to 30"),
    bounds: micGain,
    apply: "live",
    help: "software gain in dB added to mic capture; lifts a quiet mic without touching the system input; 0 = off",
  },
  {
    // 2026-11-11: the user asked whether it interferes with his audio or mic, making it crackle. sox's CoreAudio
    // driver sets the input device's IO buffer size at every capture and drops what its ring cannot hold; conch
    // Microphone (seashell's native recorder, microphone-helper.ts) touches no device property. sox stays one
    // setting away, as seashell keeps it behind SEASHELL_MICROPHONE_RECORDER=sox, and conch uses it by itself
    // while conch Microphone has not been allowed the microphone.
    key: "recorder",
    field: "recorder",
    env: "CONCH_RECORDER",
    kind: "enum",
    default: "native",
    parse: parseRecorder,
    bounds: null,
    choices: ["native", "sox"],
    apply: "live",
    help: "what records the microphone: native (conch Microphone, seashell's recorder) or sox",
  },
  {
    key: "hold-submit-delay",
    field: "holdSubmitSecs",
    env: "CONCH_HOLD_SUBMIT_SECS",
    kind: "number",
    default: 8,
    parse: numberParser(positive, "a number greater than 0"),
    bounds: positive,
    apply: "live",
    help: "silence before held dictation submits, in seconds",
  },
  {
    key: "listen-window",
    field: "listenWindowSecs",
    env: "CONCH_LISTEN_WINDOW_SECS",
    kind: "number",
    default: 30,
    parse: numberParser(positive, "a number greater than 0"),
    bounds: positive,
    apply: "live",
    help: "time to start speaking before the mic closes, in seconds",
  },
  {
    key: "typing-grace",
    field: "typingGraceSecs",
    env: "CONCH_TYPING_GRACE_SECS",
    kind: "number",
    default: 2,
    parse: numberParser(zeroable, "a number at least 0"),
    bounds: zeroable,
    apply: "live",
    help: "recent-input window that keeps an automatic turn visual; 0 disables",
  },
  {
    key: "barge-threshold",
    field: "bargeThresholdPct",
    env: "CONCH_BARGE_THRESHOLD_PCT",
    kind: "number",
    default: 0,
    parse: numberParser(percentage, "a number from 0 to 100"),
    bounds: percentage,
    apply: "live",
    help: "mic level that interrupts speech; 0 disables barge-in",
  },
  {
    key: "vocabulary",
    field: "vocabulary",
    env: "CONCH_VOCABULARY",
    kind: "string",
    default: "",
    parse: parseVocabulary,
    bounds: null,
    apply: "live",
    help: "names and terms dictation should spell as written, comma-separated (conch adds Claude Code, Codex, conch and your open projects' folder names)",
  },
  {
    key: "voice-speed",
    field: "ttsSpeed",
    env: "CONCH_TTS_SPEED",
    kind: "number",
    default: 1.35,
    parse: numberParser(positive, "a number greater than 0"),
    bounds: positive,
    apply: "live",
    help: "Kokoro/voice synthesis speed",
  },
  {
    key: "bypass-permissions",
    field: "bypassPermissions",
    env: "CONCH_BYPASS_PERMISSIONS",
    kind: "boolean",
    // Off, and it ships off. conch starts sessions on someone else's machine
    // from a list they can scroll; a tool that quietly removes every
    // confirmation from those sessions is not a default anyone should inherit.
    // Turning it on has to be a thing you did.
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "start sessions with all permission prompts skipped (claude --dangerously-skip-permissions, codex --dangerously-bypass-approvals-and-sandbox)",
  },
  {
    // 2026-10-09: the user reported that with terminals everywhere solved, he now had browser windows and tabs
    // everywhere. On: the sessions conch starts get its `open` first on PATH and $BROWSER (browser-open.ts), so a
    // link they open lands in conch's Workbench. A session takes it as it starts; turning it off also sends the links
    // of sessions already running back to the default browser (the shim folder's off marker).
    key: "browser-open-in-conch",
    field: "browserOpenInConch",
    env: "CONCH_BROWSER_OPEN_IN_CONCH",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "open links from the sessions conch starts (open, $BROWSER) as a browser tab in that session's Workdesk, not your default browser; on reaches sessions started after, off applies at once",
  },
  {
    key: "keystroke-fallback",
    field: "keystrokeFallback",
    env: "CONCH_KEYSTROKE_FALLBACK",
    kind: "boolean",
    // On, and honestly so. It used to default to false while the app and the
    // launchd plist exported CONCH_KEYSTROKE_FALLBACK=1 over it, so the file
    // value was dead and `conch set keystroke-fallback false` changed nothing
    // (audit 3b). The default now says what every install actually did; the
    // hosts no longer force it, so turning it off is a real thing you can do.
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "when a session is not in a tmux pane, activate its Terminal window and type your words into it as keystrokes (off: your words go to the clipboard instead)",
  },
  {
    key: "away-after",
    field: "awayAfterSecs",
    env: "CONCH_AWAY_AFTER_SECS",
    kind: "number",
    // ON by default. With this at 0 the away check is skipped entirely, and
    // conch opened the mic and injected what the ROOM said into a live session
    // while the user was not there — a stray conversation became a prompt an
    // agent then acted on. Five minutes with no keyboard or mouse means you are
    // not at this machine. `conch wake` and the spacebar are exempt, so
    // deliberately talking always works, and 0 remains the documented "never".
    default: 300,
    parse: numberParser(zeroable, "a number of seconds (0 disables)"),
    bounds: zeroable,
    apply: "live",
    help: "stay quiet after this many seconds away from the Mac (0 never)",
  },
  {
    key: "phone",
    field: "phoneEnabled",
    env: "CONCH_PHONE",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "let the conch iPhone app connect over Wi-Fi (run `conch pair`)",
  },
  {
    key: "phone-port",
    field: "phonePort",
    env: "CONCH_PHONE_PORT",
    kind: "number",
    default: 8674,
    parse: numberParser(positive, "a number greater than 0"),
    bounds: positive,
    apply: "live",
    help: "port the phone bridge listens on",
  },
  {
    key: "phone-relay-url",
    field: "phoneRelayURL",
    env: "CONCH_PHONE_RELAY_URL",
    kind: "string",
    default: "",
    parse: parseRelayURL,
    bounds: null,
    apply: "live",
    help: "deployed relay Worker URL; empty disables internet relay while LAN pairing stays available",
  },
  {
    key: "phone-lan",
    field: "phoneLan",
    env: "CONCH_PHONE_LAN",
    kind: "enum",
    // The LAN bridge is plaintext HTTP on 0.0.0.0:8674 — exposure on every
    // network the Mac joins, coffee-shop Wi-Fi included. Turning on the
    // encrypted relay used to leave it listening anyway (review finding 20).
    // `auto` keeps it only for the setup that has nothing else: no relay
    // configured. `on` is the old always-listen behaviour, and it is what
    // pairing a phone over Wi-Fi needs. `off` never listens.
    default: "auto",
    parse: parsePhoneLan,
    bounds: null,
    choices: ["auto", "on", "off"],
    apply: "live",
    help: "plaintext Wi-Fi bridge: auto (closed once phone-relay-url is set), on, off — Wi-Fi pairing needs on",
  },
  {
    // 2026-10-08: the user asked how to simply turn it off and make it stop talking. This was CONCH_SPEAK alone,
    // which the app's clean-environment daemon never sees, so nobody could reach it. Off: conch never speaks
    // (announcements, recite, approvals, `say` and Kokoro alike) and everything still shows as text. Turning it
    // off stops whatever is being read (daemon.ts `onLiveChange`). Not agent-tunable (mcp.ts).
    key: "speak",
    field: "speak",
    env: "CONCH_SPEAK",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "read replies aloud; off and conch never speaks, everything still shows as text",
  },
  {
    // The chime before an announcement, a review or a permission question (Glass.aiff). It was CONCH_BELL alone, which
    // the app's daemon never sees, so it could not be turned off (found 2026-10-09 inventorying conch's sounds).
    key: "bell",
    field: "bell",
    env: "CONCH_BELL",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "the chime before an announcement, a review or a question; it plays even with Read replies aloud off",
  },
  {
    // Tink when the mic opens, Bottle when it closes with nothing sent, Pop when a dictation lands. CONCH_MIC_CUES alone
    // until 2026-10-09, for the same reason as `bell`.
    key: "mic-cues",
    field: "micCues",
    env: "CONCH_MIC_CUES",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "sounds when the mic opens, closes without sending, and when your words are sent",
  },
  {
    // Rotate the Default profile's Claude login across your Max accounts when one nears its limit (claude-rotation.ts,
    // claude-swap's auto-switcher). Off by default: it signs sessions in as another account.
    key: "claude-rotation",
    field: "claudeRotation",
    env: "CONCH_CLAUDE_ROTATION",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "rotate Default's Claude login to the next Max account as one nears its limit (claude-swap)",
  },
  {
    // The one line for "near its limit" (2026-12-10: the user asked for 95 in place of claude-swap's 90): where
    // claude-swap's switcher moves on, and under which limit recovery counts an account as having room.
    key: "claude-rotation-threshold",
    field: "claudeRotationThreshold",
    env: "CONCH_CLAUDE_ROTATION_THRESHOLD",
    kind: "integer",
    default: 95,
    parse: numberParser({ min: 50, max: 99, integer: true }, "a whole number from 50 to 99"),
    bounds: { min: 50, max: 99, integer: true },
    apply: "live",
    help: "how full (percent of a usage limit) an account is before rotation moves off it and stops counting it as having room",
  },
  {
    key: "read-full",
    field: "readFull",
    env: "CONCH_READ_FULL",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "read the full final response aloud",
  },
  {
    key: "interrupt-on-manual-reply",
    field: "interruptOnManualReply",
    env: "CONCH_INTERRUPT_ON_MANUAL_REPLY",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "stop reading/listening when you reply to that session by text",
  },
  {
    key: "handoff-order",
    field: "handoffOrder",
    env: "CONCH_HANDOFF_ORDER",
    kind: "enum",
    default: "oldest",
    parse: parseHandoffOrder,
    bounds: null,
    choices: ["newest", "oldest", "urgency"],
    apply: "live",
    help: "choose queued sessions by newest, oldest, or urgency",
  },
  {
    key: "reveal-on-turn",
    field: "revealOnTurn",
    env: "CONCH_REVEAL_ON_TURN",
    kind: "boolean",
    // Off. A window popping to the top of your Space on every finished turn
    // — during a screen share, over whatever you were reading — is a thing
    // to opt into (audit 3e). Clicking the row in the app raises it on demand.
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "raise the session's Terminal window on every finished turn (off by default — click the session in the app to raise it)",
  },
  {
    key: "reveal-typing-grace",
    field: "revealTypingGraceSecs",
    env: "CONCH_REVEAL_TYPING_GRACE_SECS",
    kind: "number",
    default: 2,
    parse: numberParser(zeroable, "a number at least 0"),
    bounds: zeroable,
    apply: "live",
    help: "don't raise a window if you touched the keyboard/mouse within this many seconds — never yank a window to the front mid-keystroke; 0 = always raise",
  },
  {
    key: "working-mic",
    field: "workingMic",
    env: "CONCH_WORKING_MIC",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "announce and open the mic while background work remains",
  },
  {
    key: "voice-qa",
    field: "voiceQa",
    env: "CONCH_VOICE_QA",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "answer conch-prefixed questions from the current session without injecting them",
  },
  {
    key: "announce-summary",
    field: "announceSummary",
    env: "CONCH_ANNOUNCE_SUMMARY",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "hook",
    help: "summarize long replies in one spoken sentence for the next hook announcement",
  },
  {
    key: "haiku-timeout",
    field: "haikuTimeoutSecs",
    env: "CONCH_HAIKU_TIMEOUT_SECS",
    kind: "number",
    default: 10,
    parse: numberParser(haikuTimeout, "a number from 1 to 60"),
    bounds: haikuTimeout,
    apply: "live",
    help: "seconds the fast model (Haiku) may take for a spoken summary or voice answer before falling back",
  },
  {
    key: "meeting-autopause",
    field: "meetingAutopause",
    env: "CONCH_MEETING_AUTOPAUSE",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "pause while another app is using any microphone (every input device, not only the default)",
  },
  {
    key: "announce-sentences",
    field: "speakSentences",
    env: "CONCH_SPEAK_SENTENCES",
    kind: "integer",
    default: 2,
    parse: numberParser(positiveInteger, "an integer at least 1"),
    bounds: positiveInteger,
    apply: "hook",
    help: "leading sentences spoken by the next hook announcement",
  },
  {
    key: "announce-max-chars",
    field: "speakMaxChars",
    env: "CONCH_SPEAK_MAX_CHARS",
    kind: "integer",
    default: 350,
    parse: numberParser(positiveInteger, "an integer greater than 0"),
    bounds: positiveInteger,
    apply: "hook",
    help: "character cap for the next hook announcement",
  },
  {
    key: "say-rate",
    field: "sayRate",
    env: "CONCH_SAY_RATE",
    kind: "integer",
    default: 210,
    parse: numberParser(zeroableInteger, "an integer at least 0"),
    bounds: zeroableInteger,
    apply: "live",
    help: "macOS say words per minute; 0 uses the system default",
  },
  {
    key: "whisper-idle-unload",
    field: "whisperIdleUnloadMins",
    env: "CONCH_WHISPER_IDLE_UNLOAD_MINS",
    kind: "number",
    // The warm whisper-server holds ~628MB for as long as it lives, even when
    // nobody has spoken for hours (D2). Twenty minutes of no transcription and
    // it is stopped; it reloads the moment a mic is about to open.
    default: 20,
    parse: numberParser(zeroable, "a number of minutes (0 never unloads)"),
    bounds: zeroable,
    apply: "live",
    help: "minutes without a transcription before the warm whisper-server (~628MB) is unloaded; it reloads when a mic is about to open; 0 keeps it loaded",
  },
  {
    key: "records",
    field: "recordsEnabled",
    env: "CONCH_RECORDS_ENABLED",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "index local agent history and journal observed outcomes; off by default, stops and drains when disabled",
  },
  {
    key: "screen-log",
    field: "screenLog",
    env: "CONCH_SCREEN_LOG",
    kind: "boolean",
    // On: the user (09-25) wanted that raw data fed live into a knowledge base one day, but for now just used
    // by conch. It stays on this Mac; nothing reads it but conch.
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "keep a local log of which session's work was on screen, and for how long (~/.config/conch/screen); never sent anywhere",
  },
  {
    // Off, and it ships off (docs/failure-tickets.md): a Claude session that starts by itself, in conch's own checkout,
    // because something failed, is a thing you turn on. When on: one at a time, at most three a day, never for the
    // loop's own failures, and never again for a ticket an auto-fix already fixed that came back. Not one agents may
    // set (`AGENT_TUNABLE_SETTINGS`): an agent turning on agents is the loop deciding for the user.
    key: "failure-autofix",
    field: "failureAutofix",
    env: "CONCH_FAILURE_AUTOFIX",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "when one of conch's own failure tickets opens (not an agent's tool call), start a background Claude session in conch's checkout to fix it and open a PR (never merged); one at a time, at most 3 a day",
  },
  {
    // On: the user (2026-11-09), after finding his Claude Code 12 releases behind and missing a new model, asked for
    // conch to keep it updated automatically. Only a Homebrew cask conch can name (agent-updates.ts); anything else is
    // left alone. Read live: off stops the next check and the next upgrade at once. Not one agents may
    // set (`AGENT_TUNABLE_SETTINGS`): it changes what runs on this Mac.
    key: "agent-auto-update",
    field: "agentAutoUpdate",
    env: "CONCH_AGENT_AUTO_UPDATE",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "keep Claude Code and Codex up to date when they're installed as Homebrew casks; checks every few hours, never restarts a session",
  },
  {
    // The load budget (resource-ledger.ts), 2026-11-11: the user suggested that in the long run conch set a budget for
    // how much continuous load agents may use. The share of this Mac's cores everything agents run may keep busy,
    // averaged over five minutes: their sessions, what those run, and what they left running. Read live. Not one agents
    // may set (`AGENT_TUNABLE_SETTINGS`): it is the limit on them. 2026-11-12: 75%, from a quarter. The user, seeing a
    // quarter of 18 cores, asked why agents got only 4.5 and suggested 75%. Agents' builds and gates are most of what
    // the Mac is for; the budget is there to name the sessions when they take nearly all of it, and 75% still leaves
    // him a quarter. Memory has its own (below). 2026-11-12: a share or an amount, after the user asked whether 14
    // cores and 100 GB would be cleaner. The default stays a share, since conch runs on Macs of every size
    // (resource-load.ts `parseCpuBudget`).
    key: "agent-budget-cpu",
    field: "agentBudgetCpu",
    env: "CONCH_AGENT_BUDGET_CPU",
    kind: "string",
    default: "75%",
    parse: (raw) => parseCpuBudget(raw, thisMac()),
    bounds: null,
    apply: "live",
    help: "the CPU agents may keep busy, averaged over 5 minutes, before conch says which sessions are over (Settings › Resources): a share of this Mac's cores, like 75%, or a number of cores, like 14",
  },
  {
    // The same budget's memory: the share of this Mac's memory (as Activity Monitor counts it) agents may hold.
    // 2026-11-12: 60%, from a quarter. Asked whether memory should go to 75% like the cores, or somewhere between,
    // the user chose 60%. Below the cores' share because memory doesn't share out over time as CPU does: what a VM or a
    // simulator holds stays held, and the Mac swaps once it is gone.
    key: "agent-budget-memory",
    field: "agentBudgetMemory",
    env: "CONCH_AGENT_BUDGET_MEMORY",
    kind: "string",
    default: "60%",
    parse: (raw) => parseMemoryBudget(raw, thisMac()),
    bounds: null,
    apply: "live",
    help: "the memory agents may hold before conch says which sessions are over (Settings › Resources): a share of this Mac's memory, like 60%, or an amount, like 100 GB (GiB, as Activity Monitor counts)",
  },
  {
    // Off, and it ships off. On, while agents are over their CPU budget, conch moves a process an agent left running
    // that has kept a core busy for five minutes into macOS's background band (`taskpolicy -b`): it still runs, only
    // after what the user is doing, and Restore priority (`taskpolicy -B`) takes it back. The one thing conch does on
    // its own here, because it stops nothing and loses nothing; holding or stopping stays his. Never a VM, a simulator,
    // something no session started, or a session itself. Not one agents may set (`AGENT_TUNABLE_SETTINGS`).
    key: "agent-auto-background",
    field: "agentAutoBackground",
    env: "CONCH_AGENT_AUTO_BACKGROUND",
    kind: "boolean",
    default: false,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "while agents are over their CPU budget, lower the priority (taskpolicy -b) of what they left running that has kept a core busy for 5 minutes; never stops or pauses anything",
  },
  {
    // 2026-11-12: the user reported the account didn't switch by itself because a session was stuck on a terminal
    // message, then asked for all to be resumed. Every Default session sat on Claude Code's usage-limit menu after the
    // account ran out, a switch didn't move them, and he went round them from his phone (limit-recovery.ts). On by
    // default, and only does anything while `claude-rotation` is on: turning rotation on is asking for sessions to
    // carry on across accounts, and a session stopped on that menu is the one case the switcher alone can't carry on.
    // It chooses only "Stop and wait", never a paid option, and types nothing into a session in manual mode. Read live.
    // Not one agents may set (`AGENT_TUNABLE_SETTINGS`): it types into your sessions and switches your account.
    key: "limit-auto-resume",
    field: "limitAutoResume",
    env: "CONCH_LIMIT_AUTO_RESUME",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "while claude-rotation is on: when Default's sessions stop at a usage limit, switch to an account with room, choose \"Stop and wait\" on the limit menu and tell each session to carry on",
  },
  {
    // The chief of staff's model (chief-session.ts). It reads and routes, all day, so it starts on the cheaper one.
    key: "chief-model",
    field: "chiefModel",
    env: "CONCH_CHIEF_MODEL",
    kind: "string",
    default: "fable",
    parse: parseModelName,
    bounds: null,
    apply: "live",
    help: "the model conch's chief of staff starts on (conch chief); a running one keeps its own",
  },
  {
    key: "lead-model",
    field: "leadModel",
    env: "CONCH_LEAD_MODEL",
    kind: "string",
    default: "fable",
    parse: parseModelName,
    bounds: null,
    apply: "live",
    help: "the Claude model a fresh project team lead starts on",
  },
  {
    key: "chief-leads",
    field: "chiefLeads",
    env: "CONCH_CHIEF_LEADS",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "allow the chief of staff to start fresh project team leads",
  },
  {
    // How long the chief of staff's route is shown before it is sent (chief-route.ts), so "no" can stop it. Not one
    // agents may set (`AGENT_TUNABLE_SETTINGS`): the chief would be shortening its own check.
    key: "chief-route-delay",
    field: "chiefRouteDelaySecs",
    env: "CONCH_CHIEF_ROUTE_DELAY",
    kind: "integer",
    default: CHIEF_ROUTE_DELAY.default,
    parse: parseRouteDelay,
    bounds: { min: CHIEF_ROUTE_DELAY.min, max: CHIEF_ROUTE_DELAY.max, integer: true },
    apply: "live",
    help: "seconds the chief of staff's route waits before conch sends it, so you can say no (3 to 120)",
  },
  {
    key: "chief-notify",
    field: "chiefNotify",
    env: "CONCH_CHIEF_NOTIFY",
    kind: "boolean",
    default: true,
    parse: parseBoolean,
    bounds: null,
    apply: "live",
    help: "tell the chief of staff when inbox work needs its attention",
  },
  {
    key: "app-signing-team",
    field: "appSigningTeam",
    env: "",
    kind: "string",
    default: "",
    parse: parseAppSigningTeam,
    bounds: null,
    apply: "restart",
    help: "Apple developer team ID for a conch app you sign yourself; restart conch for it to take effect",
  },
] as const satisfies readonly SettingDescriptor[];

export const SETTING_REGISTRY: ReadonlyMap<string, SettingDescriptor> = new Map(
  SETTING_DESCRIPTORS.map((descriptor) => [descriptor.key, descriptor]),
);

/** Accepted for migration, but deliberately absent from descriptors/presentation. */
const SETTING_ALIASES: ReadonlyMap<string, SettingKey> = new Map([
  ["kokoro-speed", "voice-speed"],
]);

/** Include future aliases as well as the reserved names, before a request is parsed. */
export function isMacOnlySetting(key: unknown): boolean {
  if (typeof key !== "string") return false;
  return MAC_ONLY_SETTINGS.has(key) || MAC_ONLY_SETTINGS.has(SETTING_ALIASES.get(key) ?? "");
}

const FILE_ALIASES: Partial<Record<SettingKey, readonly string[]>> = {
  "voice-speed": ["kokoro-speed"],
};

function aliasesFor(descriptor: SettingDescriptor): readonly string[] {
  return FILE_ALIASES[descriptor.key] ?? [];
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor"]);

export function getSettingDescriptor(key: unknown): ParseResult<SettingDescriptor> {
  if (typeof key !== "string") return { ok: false, err: "setting key must be a string" };
  if (FORBIDDEN_KEYS.has(key)) return { ok: false, err: `setting key "${key}" is not allowed` };
  const canonical = SETTING_ALIASES.get(key) ?? key;
  const descriptor = SETTING_REGISTRY.get(canonical);
  if (!descriptor) return { ok: false, err: `unknown setting "${key}"` };
  return { ok: true, value: descriptor };
}

export type ParsedSetting = { descriptor: SettingDescriptor; value: SettingValue };

export function parseSetting(key: unknown, raw: unknown): ParseResult<ParsedSetting> {
  const found = getSettingDescriptor(key);
  if (!found.ok) return found;
  const parsed = found.value.parse(raw);
  if (!parsed.ok) return { ok: false, err: `${found.value.key}: ${parsed.err}` };
  return { ok: true, value: { descriptor: found.value, value: parsed.value } };
}

export interface LoadedSettings {
  path: string;
  exists: boolean;
  values: Record<string, unknown>;
  error?: string;
}

function emptySettings(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

export function settingsPathFor(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return join(env.CONCH_CONFIG_DIR ?? DEFAULT_CONCH_CONFIG_DIR, SETTINGS_FILE);
}

export function loadSettingsFile(path = settingsPathFor()): LoadedSettings {
  if (!existsSync(path)) return { path, exists: false, values: emptySettings() };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { path, exists: true, values: emptySettings(), error: `invalid settings file ${path}: expected a JSON object` };
    }
    const values = emptySettings();
    for (const key of Object.keys(parsed)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return { path, exists: true, values: emptySettings(), error: `invalid settings file ${path}: forbidden key "${key}"` };
      }
      values[key] = (parsed as Record<string, unknown>)[key];
    }
    return { path, exists: true, values };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { path, exists: true, values: emptySettings(), error: `invalid settings file ${path}: ${detail}` };
  }
}

export class SettingsFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsFileError";
  }
}

/**
 * Same-directory rename keeps readers atomic. Callers are intentionally
 * single-writer: concurrent CLI writers are last-writer-wins.
 */
export function writeSettingsFileAtomic(path: string, values: Readonly<Record<string, unknown>>): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(values, null, 2) + "\n", "utf8");
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {}
  }
}

function settingsForWrite(path: string): Record<string, unknown> {
  const loaded = loadSettingsFile(path);
  if (loaded.error) throw new SettingsFileError(`${loaded.error}; file left unchanged`);
  return loaded.values;
}

export function writeSetting(path: string, key: unknown, raw: unknown): ParsedSetting {
  const parsed = parseSetting(key, raw);
  if (!parsed.ok) throw new SettingsFileError(parsed.err);
  const values = settingsForWrite(path);
  values[parsed.value.descriptor.key] = parsed.value.value;
  for (const alias of aliasesFor(parsed.value.descriptor)) delete values[alias];
  writeSettingsFileAtomic(path, values);
  return parsed.value;
}

export function unsetSetting(path: string, key: unknown): { descriptor: SettingDescriptor; changed: boolean } {
  const found = getSettingDescriptor(key);
  if (!found.ok) throw new SettingsFileError(found.err);
  const values = settingsForWrite(path);
  const keys = [found.value.key, ...aliasesFor(found.value)];
  const changed = keys.some((candidate) => Object.hasOwn(values, candidate));
  if (changed) {
    for (const candidate of keys) delete values[candidate];
    writeSettingsFileAtomic(path, values);
  }
  return { descriptor: found.value, changed };
}

export interface SettingResolution {
  value: SettingValue;
  source: SettingSource;
  diagnostic?: string;
}

export interface ResolveSettingOptions {
  env?: Readonly<Record<string, string | undefined>>;
  settingsPath?: string;
  loaded?: LoadedSettings;
  includeEnv?: boolean;
  includeFile?: boolean;
}

export function resolveSettingFromLoaded(
  descriptor: SettingDescriptor,
  env: Readonly<Record<string, string | undefined>>,
  loaded: LoadedSettings,
  includeEnv = true,
  includeFile = true,
): SettingResolution {
  const diagnostics: string[] = [];
  if (includeEnv && descriptor.env && env[descriptor.env] !== undefined) {
    const parsed = descriptor.parse(env[descriptor.env]);
    if (parsed.ok) return { value: parsed.value, source: "env" };
    diagnostics.push(`invalid ${descriptor.env}: ${parsed.err}`);
  }
  if (includeFile) {
    if (loaded.error) {
      diagnostics.push(loaded.error);
    } else {
      const fileKey = Object.hasOwn(loaded.values, descriptor.key)
        ? descriptor.key
        : aliasesFor(descriptor).find((alias) => Object.hasOwn(loaded.values, alias));
      if (!fileKey) {
        return {
          value: descriptor.default,
          source: "default",
          ...(diagnostics.length ? { diagnostic: diagnostics.join("; ") } : {}),
        };
      }
      const parsed = descriptor.parse(loaded.values[fileKey]);
      if (parsed.ok) {
        return {
          value: parsed.value,
          source: "file",
          ...(diagnostics.length ? { diagnostic: diagnostics.join("; ") } : {}),
        };
      }
      diagnostics.push(`invalid file value for ${fileKey}: ${parsed.err}`);
    }
  }
  return {
    value: descriptor.default,
    source: "default",
    ...(diagnostics.length ? { diagnostic: diagnostics.join("; ") } : {}),
  };
}

export function resolveSetting(key: unknown, options: ResolveSettingOptions = {}): ParseResult<SettingResolution> {
  const found = getSettingDescriptor(key);
  if (!found.ok) return found;
  const env = options.env ?? process.env;
  const loaded = options.loaded ?? loadSettingsFile(options.settingsPath ?? settingsPathFor(env));
  return {
    ok: true,
    value: resolveSettingFromLoaded(
      found.value,
      env,
      loaded,
      options.includeEnv ?? true,
      options.includeFile ?? true,
    ),
  };
}

export type SettingResolutions = Record<SettingKey, SettingResolution>;

export function loadSettingResolutions(options: Omit<ResolveSettingOptions, "loaded"> = {}): SettingResolutions {
  const env = options.env ?? process.env;
  const loaded = loadSettingsFile(options.settingsPath ?? settingsPathFor(env));
  const resolutions = Object.create(null) as SettingResolutions;
  for (const descriptor of SETTING_DESCRIPTORS) {
    resolutions[descriptor.key] = resolveSettingFromLoaded(
      descriptor,
      env,
      loaded,
      options.includeEnv ?? true,
      options.includeFile ?? true,
    );
  }
  return resolutions;
}

export type ConfigControlMessage =
  | { kind: "set-config"; key: SettingKey; value: SettingValue }
  | { kind: "get-config" }
  | { kind: "unset-config"; key: SettingKey };

/** A minted deliverable identity is a JSON triple; this is far above what one can be. */
const MAX_REVIEW_ID_LENGTH = 512;

export const SESSION_COMMANDS = [
  "rename",
  "set-voice",
  "reset-voice",
  "prioritize",
  "dismiss",
  "restore",
  "reveal",
  "set-model",
  "set-settings",
  "attach",
  "review-viewed",
  "review-remove",
  "review-approve",
  "review-unapprove",
] as const;

export type SessionCommand = typeof SESSION_COMMANDS[number];

export type SessionControlMessage =
  /** `awaitDelivery`: the Mac app hears `session-delivered` once the `/rename` sync is typed (control-server.ts). */
  | { kind: "session-command"; sessionId: string; command: "rename"; label: string; awaitDelivery?: true }
  | { kind: "session-command"; sessionId: string; command: "set-voice"; voice: string }
  | { kind: "session-command"; sessionId: string; command: "reset-voice" }
  | { kind: "session-command"; sessionId: string; command: "prioritize"; value: boolean }
  | { kind: "session-command"; sessionId: string; command: "dismiss" }
  | { kind: "session-command"; sessionId: string; command: "restore" }
  /** Raise the session's terminal window; a click on its title in the app. */
  | { kind: "session-command"; sessionId: string; command: "reveal" }
  /**
   * Change the session's model for this session only, through the agent's own picker (B2). The
   * same drive as `set-settings` with a model alone; the name stays for the CLI and the palette.
   */
  | { kind: "session-command"; sessionId: string; command: "set-model"; model: string; awaitDelivery?: true }
  /**
   * Change the session's model and/or reasoning effort for this session only, through the
   * agent's own picker and its session-only key (session-settings.ts). Never a default.
   */
  | { kind: "session-command"; sessionId: string; command: "set-settings"; model?: string; effort?: string; awaitDelivery?: true }
  /** Open a Claude Code background job in a new Terminal window (`claude attach <jobId>`). */
  | { kind: "session-command"; sessionId: string; command: "attach" }
  /**
   * Mark one deliverable as looked at. Carries the identity the daemon minted when it filed
   * it, not a position or a time: the row may hold several, and which one was read is the
   * whole point.
   */
  | { kind: "session-command"; sessionId: string; command: "review-viewed"; review: string; path?: string }
  /**
   * Take deliverables off the session: one filing by the identity it was filed with, or every
   * filing of an `artifact`. Exactly one of the two.
   */
  | { kind: "session-command"; sessionId: string; command: "review-remove"; review?: string; artifact?: string }
  /**
   * Approve one deliverable, by the identity it was filed with: it is done, leaves the review queue on every surface,
   * and earns one piece of sea glass (`seaGlass`). Idempotent: approving one already approved changes nothing.
   * 2026-10-05, the user's decision; later that day, only for a deliverable whose agent asked (`asksApproval`, refused
   * otherwise), and its agent is sent `Approved: <label>.` once the 10 s undo window closes (review-approval.ts). A
   * phone may send it too, as it sends `review-viewed`: nothing on `MAC_APP_ONLY_KINDS`.
   */
  | { kind: "session-command"; sessionId: string; command: "review-approve"; review: string }
  /**
   * Take an approval back, within 10 s of it (`UNAPPROVE_WINDOW_MS`), which also cancels the `Approved: …` message held
   * for its agent; refused in words past that, or once the agent has been told. `viewedAt` stays.
   */
  | { kind: "session-command"; sessionId: string; command: "review-unapprove"; review: string };

export type RuntimeControlMessage =
  | ClaudeAccountRequest
  /**
   * Sign-ins for single sessions (claude-session-sign-ins.ts): list, add (its token goes to the Keychain and nowhere
   * else), remove, and `setup`'s Terminal. The Mac app's alone; the phone bridge refuses it.
   */
  | ClaudeSessionSignInRequest
  | AccountToolsRequest
  /** The logins inventory (login-inventory.ts): the Mac app's and the CLI's alone; the phone bridge refuses it. */
  | LoginInventoryRequest
  /** The agent CLIs' updates (agent-updates.ts), status or "Update now": the Mac app's alone, and the phone bridge refuses it. */
  | AgentUpdatesRequest
  /** Settings › Skills (skills-library.ts): every skill on this Mac, the public indexes', Add and Try. */
  | SkillsLibraryRequest
  /** Settings › Benchmarks (benchmarks.ts): the catalog this build carries. */
  | BenchmarksRequest
  | HistoryRequest
  | { kind: "resumable"; query?: string; limit?: number }
  | {
    kind: "agent-capabilities";
    backend: "claude" | "codex";
    cwd: string;
    sessionId?: string;
  }
  | {
    kind: "session-start";
    host?: "terminal" | "background";
    claudeAccountId?: string;
    /** A sign-in's id, for a Claude session in the Default profile (`StartSessionRequest.claudeSignInId`). */
    claudeSignInId?: string;
    claudeSourceAccountId?: string;
    codexAccountId?: string;
    backend: "claude" | "codex";
    /** Answering Codex's trust prompt in advance, for this launch only. */
    trustFolder?: boolean;
    /**
     * The top-level of the linked git worktree the launch's folder is in, trusted with it for this launch
     * (control-server.ts `startFolderTrust`). Daemon-owned, never decoded from a wire request.
     */
    trustedWorktree?: string;
    resumeSessionId?: string;
    teleportSessionId?: string;
    /** Optional because a phone has no meaningful Mac filesystem picker. */
    cwd?: string;
    /** Per-session choices from the agent's own `--help`, validated against its adapter row (C1). */
    options?: Record<string, string | boolean>;
    /** The new conversation's first message (`startPromptError`): the skills library's Try. */
    prompt?: string;
    /**
     * An agent's start (`conch_start`): answer once conch has seen the session running, with its id and label, or with
     * why it didn't start, rather than as soon as its window opened. `label`, only with it: the new session's label.
     */
    wait?: true;
    label?: string;
    /** The session whose `conch agent start` this is, when conch could tell: what it may later close (agent-close.ts). */
    startedBy?: string;
    /** conch's chief of staff (chief-session.ts): the daemon waits to see it running, and keeps its id as the chief's. */
    chief?: true;
  }
  /** `restart`: close it, then resume the same conversation with the same start flags. */
  | { kind: "session-close"; sessionId: string; restart?: true }
  /**
   * `label`: the fork's own label (else "<label> · fork"). `wait`: answer once conch has seen the fork running
   * (`conch_fork`), or with why it didn't start, rather than as soon as its Terminal window opened (the Mac app's).
   */
  | { kind: "session-fork"; sessionId: string; label?: string; wait?: true; startedBy?: string }
  | {
    kind: "app-error";
    source: "ios" | "mac";
    operation: string;
    message: string;
    sessionId?: string;
    state: Record<string, unknown>;
  }
  | {
    /** Flip a plugin or MCP server for the NEXT session, in the agent's own file (B3). */
    kind: "config-toggle";
    agent: "claude" | "codex";
    scope: "user" | "project";
    /** The session's working directory; required for project scope. */
    projectDir?: string;
    capability: "plugin" | "mcp-server";
    id: string;
    enabled: boolean;
    /** Answer with the plan and its diff; write nothing. */
    preview?: boolean;
    /** Refuse unless the file still hashes to what the preview saw. */
    expectBeforeHash?: string;
  }
  /** Put the newest `<file>.conch-backup-*` back. */
  | { kind: "config-rollback"; file: string }
  /**
   * The session's own terminal (terminal-mirror.ts), for the Mac app's Terminal Mirror and `conch parity`: a tmux pane's
   * screen, or which Terminal window holds it. `text` also asks a Terminal tab for its own text, for while it can't be
   * pictured; `history` asks for that many scrollback lines as plain text, which only `conch parity` does.
   */
  | { kind: "terminal-screen"; sessionId: string; text?: true; history?: number }
  /** Bring the session's terminal forward to type in: the strip's Terminal button, on a press only. */
  | { kind: "terminal-focus"; sessionId: string }
  /** Open the exact conversation in its known desktop host, on a press only. */
  | { kind: "session-open-app"; sessionId: string };

export type ControlMessage = ConfigControlMessage | SessionControlMessage;
export type AnyControlMessage = ControlMessage | RuntimeControlMessage;

export interface ConfigSnapshotEntry extends SettingResolution {
  kind: SettingDescriptor["kind"];
  bounds: SettingBounds | null;
  choices?: readonly SettingValue[];
  default: SettingValue;
  help: string;
}
export type ConfigSnapshot = Record<SettingKey, ConfigSnapshotEntry>;

/** Attach presentation metadata from the registry to one resolved wire value. */
export function configSnapshotEntry(
  descriptor: SettingDescriptor,
  resolution: SettingResolution,
): ConfigSnapshotEntry {
  return {
    ...resolution,
    kind: descriptor.kind,
    bounds: descriptor.bounds,
    ...(descriptor.choices === undefined ? {} : { choices: descriptor.choices }),
    default: descriptor.default,
    help: descriptor.help,
  };
}

export type ConfigAck = {
  kind: "config-ack";
  key: SettingKey;
  action: "set" | "unset";
  status: "applied" | "masked" | "hook-next" | "restart-next";
  effective: SettingValue;
  source: SettingSource;
  env?: string;
  diagnostic?: string;
};

export type ConfigControlResponse =
  | ConfigAck
  | { kind: "config-snapshot"; snapshot: ConfigSnapshot; macOnlySettings?: readonly string[]; macOnlyRequests?: readonly string[]; diagnostic?: undefined }
  | { kind: "config-error"; error: string; code?: "mac-only-setting"; diagnostic?: undefined };

export type SessionAck = {
  kind: "session-ack";
  sessionId: string;
  command: SessionCommand;
  label?: string;
  changed: boolean;
};

export type SessionError = { kind: "session-error"; error: string };
/// The daemon's answer to `open-pairing`.
///
/// This was missing from the response union, so every reply to `conch pair`
/// failed validation and surfaced as "couldn't open a pairing window — is the
/// daemon running?" while the daemon was running perfectly and answering
/// correctly. The workaround was handing over the raw 32-char token by hand,
/// which is why pairing felt like typing a hash.
export interface PairingOpen {
  kind: "pairing-open";
  code: string;
  expiresAt: number;
  port: number;
  /** Is the plaintext LAN bridge listening? Absent from daemons before `phone-lan`. */
  lan?: boolean;
  relay?: {
    version: 1;
    endpoint: string;
    roomId: string;
    secret: string;
    createdAt: number;
  };
}

export type RuntimeControlResponse =
  | ClaudeAccountsReply
  | ClaudeSessionSignInsReply
  | AccountToolsReply
  | SkillsLibraryReply
  | BenchmarksReply
  | LoginInventoryReply
  | AgentUpdatesReply
  | HistoryResponse
  | { kind: "resumable"; sessions: ResumableSession[]; complete: boolean }
  | {
    kind: "agent-capabilities";
    inventory: AgentCapabilitiesRead;
    /** This session's own binary, where it lives, and whether a newer copy of the same agent is running elsewhere on this Mac. Absent when the process identity is unknown. */
    install?: AgentInstall;
  }
  | {
    kind: "session-started";
    backgroundId?: string;
    /** Exact destination identity of a prepared account handoff. */
    sessionId?: string;
    backend: "claude" | "codex";
    resumed: boolean;
    /** Opened in Terminal; does not verify authentication, download or checkout. */
    teleported?: true;
    /** The terminal will ask you to trust this folder before the agent starts. */
    awaitingTrust?: boolean;
    /**
     * With `wait`: `sessionId` and `label` once conch has seen it as a session of its own, else `running`, where it runs
     * though conch can't see it as a session yet (a Terminal tty, or conch's background host).
     */
    label?: string;
    running?: string;
  }
  | {
    /**
     * Nothing was started. Codex will not run in this directory until it is
     * trusted, and unlike Claude that answer CAN be supplied at launch — so
     * conch asks rather than starting a session that would sit on a prompt
     * nobody can see.
     */
    kind: "session-needs-trust";
    backend: "claude" | "codex";
    cwd: string;
  }
  /** `notCarriedOver`: flags on the old command line a restart could not validate, so did not replay. */
  /** `note`: what a close that wasn't an ordinary exit left to say (a thread a Codex app-server hosts, codex-thread-close.ts). */
  | { kind: "session-closed"; sessionId: string; restarted?: true; notCarriedOver?: string[]; note?: string }
  /**
   * With `wait`: `forkId` once conch has adopted the fork as a session of its own, else `running`, where it is running
   * though Claude Code hasn't given it an id conch can see yet (a Terminal tty, or conch's background host).
   */
  | { kind: "session-forked"; sessionId: string; notCarriedOver?: string[]; forkId?: string; label?: string; running?: string }
  | { kind: "app-error-ack" }
  | {
    kind: "config-toggle";
    file: string;
    /** Unified diff; empty when the file already said so. */
    diff: string;
    beforeHash: string;
    applied: boolean;
    backup?: string;
    appliesNextSession: true;
  }
  | { kind: "config-rollback"; file: string; restoredFrom: string }
  | TerminalScreenReply
  | TerminalFocusReply
  | SessionAppOpenReply;

export type SessionControlResponse = SessionAck | SessionError | PairingOpen | RuntimeControlResponse;
export type ControlResponse = ConfigControlResponse | SessionControlResponse;

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validSettingKind(value: unknown): value is SettingDescriptor["kind"] {
  return value === "number" || value === "integer" || value === "boolean"
    || value === "enum" || value === "string";
}

function validateSnapshotBounds(value: unknown): ParseResult<SettingBounds | null> {
  if (value === null) return { ok: true, value: null };
  if (!record(value)) return { ok: false, err: "bounds must be an object or null" };
  for (const key of ["min", "max"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]))) {
      return { ok: false, err: `${key} bound must be a finite number` };
    }
  }
  for (const key of ["minInclusive", "maxInclusive", "integer"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      return { ok: false, err: `${key} bound must be boolean` };
    }
  }
  return {
    ok: true,
    value: {
      ...(value.min === undefined ? {} : { min: value.min as number }),
      ...(value.max === undefined ? {} : { max: value.max as number }),
      ...(value.minInclusive === undefined ? {} : { minInclusive: value.minInclusive as boolean }),
      ...(value.maxInclusive === undefined ? {} : { maxInclusive: value.maxInclusive as boolean }),
      ...(value.integer === undefined ? {} : { integer: value.integer as boolean }),
    },
  };
}

export function isControlMessageCandidate(value: unknown): boolean {
  if (!record(value) || !Object.hasOwn(value, "kind")) return false;
  return value.kind === "set-config"
    || value.kind === "get-config"
    || value.kind === "unset-config"
    || value.kind === "session-command"
    || value.kind === "resumable"
    || value.kind === "history-page" || value.kind === "history-item"
    || value.kind === "agent-capabilities"
    || value.kind === "account-tools" || value.kind === "claude-accounts" || value.kind === "codex-accounts"
    || value.kind === "claude-session-sign-ins"
    || value.kind === "login-inventory"
    || value.kind === "agent-updates"
    || value.kind === "skills-library" || value.kind === "benchmarks"
    || value.kind === "session-start"
    || value.kind === "session-close"
    || value.kind === "session-fork"
    || value.kind === "app-error"
    || value.kind === "config-toggle"
    || value.kind === "config-rollback"
    || value.kind === "terminal-screen"
    || value.kind === "terminal-focus"
    || value.kind === "session-open-app";
}

const MAX_SESSION_ID_LENGTH = 256;
const MAX_SESSION_LABEL_INPUT_LENGTH = 4_096;
const MAX_MODEL_LENGTH = 128;
const MAX_ERROR_OPERATION_LENGTH = 200;
const MAX_ERROR_MESSAGE_LENGTH = 8_192;
const MAX_ERROR_STATE_LENGTH = 32 * 1024;
const SESSION_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

function validateSessionId(value: unknown): ParseResult<string> {
  if (typeof value !== "string") return { ok: false, err: "session id must be a string" };
  const id = value.trim();
  if (!id) return { ok: false, err: "session id cannot be empty" };
  if (id.length > MAX_SESSION_ID_LENGTH) {
    return { ok: false, err: `session id cannot exceed ${MAX_SESSION_ID_LENGTH} characters` };
  }
  if (SESSION_CONTROL_CHARS.test(id)) {
    return { ok: false, err: "session id cannot contain control characters" };
  }
  if (FORBIDDEN_KEYS.has(id)) return { ok: false, err: `session id "${id}" is not allowed` };
  return { ok: true, value: id };
}

function validateSessionLabel(value: unknown): ParseResult<string> {
  if (typeof value !== "string") return { ok: false, err: "session label must be a string" };
  if (value.length > MAX_SESSION_LABEL_INPUT_LENGTH) {
    return { ok: false, err: `session label cannot exceed ${MAX_SESSION_LABEL_INPUT_LENGTH} characters` };
  }
  try {
    const label = normalizeSessionLabel(value);
    if (SESSION_CONTROL_CHARS.test(value)) {
      return { ok: false, err: "session label cannot contain control characters" };
    }
    return { ok: true, value: label };
  } catch (error) {
    return {
      ok: false,
      err: error instanceof Error ? error.message : String(error),
    };
  }
}

function validSessionCommand(value: unknown): value is SessionCommand {
  return SESSION_COMMANDS.some((command) => value === command);
}

export function validateSessionControlMessage(value: unknown): ParseResult<SessionControlMessage> {
  if (!record(value)) return { ok: false, err: "session command must be a JSON object" };
  if (value.kind !== "session-command") return { ok: false, err: "session command kind is required" };
  const sessionId = validateSessionId(value.sessionId);
  if (!sessionId.ok) return sessionId;
  if (!validSessionCommand(value.command)) {
    return { ok: false, err: `unknown session command "${String(value.command)}"` };
  }
  if (value.awaitDelivery !== undefined && value.awaitDelivery !== true) {
    return { ok: false, err: "awaitDelivery must be true when present" };
  }
  // Only the commands conch TYPES into the session have a delivery to wait on.
  const delivery = value.awaitDelivery ? { awaitDelivery: true as const } : {};

  switch (value.command) {
    case "rename": {
      if (!Object.hasOwn(value, "label")) return { ok: false, err: "rename: label is required" };
      const label = validateSessionLabel(value.label);
      if (!label.ok) return label;
      return { ok: true, value: { kind: "session-command", sessionId: sessionId.value, command: "rename", label: label.value, ...delivery } };
    }
    case "set-voice": {
      if (!Object.hasOwn(value, "voice") || typeof value.voice !== "string") {
        return { ok: false, err: "set-voice: voice is required" };
      }
      const voice = value.voice.trim();
      if (!isValidVoiceName(voice)) return { ok: false, err: `invalid TTS voice: ${value.voice}` };
      return { ok: true, value: { kind: "session-command", sessionId: sessionId.value, command: "set-voice", voice } };
    }
    case "prioritize":
      if (!Object.hasOwn(value, "value") || typeof value.value !== "boolean") {
        return { ok: false, err: "prioritize: value must be boolean" };
      }
      return { ok: true, value: { kind: "session-command", sessionId: sessionId.value, command: "prioritize", value: value.value } };
    case "set-model": {
      const model = validModelName(value.model, "set-model: model");
      if (!model.ok) return model;
      return { ok: true, value: { kind: "session-command", sessionId: sessionId.value, command: "set-model", model: model.value, ...delivery } };
    }
    case "set-settings": {
      if (value.model === undefined && value.effort === undefined) {
        return { ok: false, err: "set-settings: model or effort is required" };
      }
      const model = value.model === undefined ? undefined : validModelName(value.model, "set-settings: model");
      if (model && !model.ok) return model;
      let effort: string | undefined;
      if (value.effort !== undefined) {
        // An effort is one lowercase word from the agent's own list (`low`, `xhigh`); the picker refuses one it lacks.
        if (typeof value.effort !== "string" || !/^[a-z]{1,16}$/.test(value.effort.trim())) {
          return { ok: false, err: "set-settings: effort must be one lowercase word, like high or xhigh" };
        }
        effort = value.effort.trim();
      }
      return {
        ok: true,
        value: {
          kind: "session-command",
          sessionId: sessionId.value,
          command: "set-settings",
          ...(model?.ok ? { model: model.value } : {}),
          ...(effort ? { effort } : {}),
          ...delivery,
        },
      };
    }
    case "review-viewed": {
      const review = boundedPrintable(value.review, "review-viewed: review", MAX_REVIEW_ID_LENGTH);
      if (!review.ok) return review;
      // One of a folder's focus paths, opened in the viewer (`SessionReview.seen`): the daemon marks it only if it is
      // one, as it is in `focus`.
      const path = value.path === undefined ? undefined : boundedPrintable(value.path, "review-viewed: path", FOCUS_PATH_MAX);
      if (path && !path.ok) return path;
      return {
        ok: true,
        value: { kind: "session-command", sessionId: sessionId.value, command: "review-viewed", review: review.value, ...(path ? { path: path.value } : {}) },
      };
    }
    // The same identity rule as review-viewed: the one filing, by the id it was filed with, and nothing else on it.
    case "review-approve":
    case "review-unapprove": {
      const command = value.command;
      if (value.artifact !== undefined) return { ok: false, err: `${command}: a single filing only, by review, never a whole artifact` };
      const review = boundedPrintable(value.review, `${command}: review`, MAX_REVIEW_ID_LENGTH);
      if (!review.ok) return review;
      return { ok: true, value: { kind: "session-command", sessionId: sessionId.value, command, review: review.value } };
    }
    case "review-remove": {
      const field = value.review !== undefined ? "review" : "artifact";
      if ((value.review === undefined) === (value.artifact === undefined)) {
        return { ok: false, err: "review-remove: exactly one of review or artifact is required" };
      }
      const which = boundedPrintable(value[field], `review-remove: ${field}`, MAX_REVIEW_ID_LENGTH);
      if (!which.ok) return which;
      return { ok: true, value: { kind: "session-command", sessionId: sessionId.value, command: "review-remove", [field]: which.value } };
    }
    case "reset-voice":
    case "dismiss":
    case "restore":
    case "reveal":
    case "attach":
      return { ok: true, value: { kind: "session-command", sessionId: sessionId.value, command: value.command } };
  }
}

/**
 * A model name as a picker row is found by: an alias (`opus`), a slug (`gpt-6-astra`), a full
 * name (`claude-opus-5-5[1m]`). Never an option and never two words.
 */
function validModelName(value: unknown, name: string): ParseResult<string> {
  const model = boundedPrintable(value, name, MAX_MODEL_LENGTH);
  if (!model.ok) return model;
  if (model.value.startsWith("-")) return { ok: false, err: `${name} cannot start with -` };
  if (/\s/.test(model.value)) return { ok: false, err: `${name} cannot contain whitespace` };
  return model;
}

function boundedPrintable(value: unknown, name: string, max: number): ParseResult<string> {
  if (typeof value !== "string") return { ok: false, err: `${name} must be a string` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, err: `${name} cannot be empty` };
  if (trimmed.length > max) return { ok: false, err: `${name} cannot exceed ${max} characters` };
  if (SESSION_CONTROL_CHARS.test(trimmed)) return { ok: false, err: `${name} cannot contain control characters` };
  return { ok: true, value: trimmed };
}

/** Runtime actions are validated separately because they perform process/UI side effects. */
export function validateRuntimeControlMessage(value: unknown): ParseResult<RuntimeControlMessage> {
  if (!record(value) || typeof value.kind !== "string") {
    return { ok: false, err: "runtime control message must be a JSON object with a kind" };
  }
  if (value.kind === "account-tools") {
    const err = accountToolsRequestError(value);
    if (err) return { ok: false, err };
    const { kind, backend, accountId, action, requestId, id, source, url, command, args, enabled } = value;
    return { ok: true, value: { kind, backend, accountId, action, requestId, id, source, url, command, args, enabled } as AccountToolsRequest };
  }
  if (value.kind === "skills-library") {
    const err = skillsLibraryRequestError(value);
    if (err) return { ok: false, err };
    const { kind: _kind, ...rest } = value;
    return { ok: true, value: { kind: "skills-library", ...rest } as SkillsLibraryRequest };
  }
  if (value.kind === "benchmarks") {
    const err = benchmarksRequestError(value);
    if (err) return { ok: false, err };
    return { ok: true, value: { kind: "benchmarks", ...(typeof value.offset === "number" ? { offset: value.offset } : {}) } };
  }
  if (value.kind === "agent-updates") {
    const err = agentUpdatesRequestError(value);
    if (err) return { ok: false, err };
    return { ok: true, value: { kind: "agent-updates", action: value.action as AgentUpdatesRequest["action"],
      ...(value.backend === undefined ? {} : { backend: value.backend as AgentUpdatesRequest["backend"] }) } };
  }
  if (value.kind === "login-inventory") {
    const err = loginInventoryRequestError(value);
    if (err) return { ok: false, err };
    return { ok: true, value: { kind: "login-inventory", action: value.action as LoginInventoryRequest["action"],
      ...(typeof value.id === "string" ? { id: value.id } : {}) } };
  }
  if (value.kind === "claude-session-sign-ins") {
    // A refusal never repeats the token (`sessionSignInRequestError`), and the copy holds only what its action uses.
    const err = sessionSignInRequestError(value);
    if (err) return { ok: false, err };
    return { ok: true, value: decodeSessionSignInRequest(value) };
  }
  if (value.kind === "claude-accounts" || value.kind === "codex-accounts") {
    const err = accountRequestError(value);
    if (err) return { ok: false, err };
    // Typed on its own: as one literal against the whole union, kind × action is past TypeScript's 25 combinations.
    const request: ClaudeAccountRequest = { kind: value.kind, action: value.action as ClaudeAccountRequest["action"],
      ...(typeof value.id === "string" ? { id: value.id } : {}),
      ...(typeof value.label === "string" ? { label: value.label } : {}),
      ...(typeof value.configDir === "string" ? { configDir: value.configDir } : {}),
      ...(typeof value.slot === "number" ? { slot: value.slot } : {}),
      ...(typeof value.email === "string" ? { email: value.email } : {}),
      ...(value.inApp === true ? { inApp: true as const } : {}) };
    return { ok: true, value: request };
  }
  if (value.kind === "history-page" || value.kind === "history-item") return validateHistoryRequest(value);
  if (value.kind === "resumable") {
    let query: string | undefined;
    if (value.query !== undefined) {
      if (typeof value.query !== "string") return { ok: false, err: "resumable query must be a string" };
      const trimmed = value.query.trim();
      if (trimmed.length > 1_000) return { ok: false, err: "resumable query cannot exceed 1000 characters" };
      if (SESSION_CONTROL_CHARS.test(trimmed)) {
        return { ok: false, err: "resumable query cannot contain control characters" };
      }
      query = trimmed || undefined;
    }
    let limit: number | undefined;
    if (value.limit !== undefined) {
      if (!Number.isSafeInteger(value.limit) || (value.limit as number) < 1 || (value.limit as number) > 500) {
        return { ok: false, err: "resumable limit must be an integer from 1 to 500" };
      }
      limit = value.limit as number;
    }
    return {
      ok: true,
      value: {
        kind: "resumable",
        ...(query ? { query } : {}),
        ...(limit === undefined ? {} : { limit }),
      },
    };
  }
  if (value.kind === "agent-capabilities") {
    if (value.backend !== "claude" && value.backend !== "codex") {
      return { ok: false, err: "agent capability backend must be claude or codex" };
    }
    // Empty means "the session's own directory", which the daemon resolves.
    // A client that can already name a session should not also have to know
    // its filesystem path — and the alternative was publishing a path on every
    // session row for one deliberate lookup.
    // An empty cwd is only meaningful WITH a session id — it means "that
    // session's directory". Without one there is nothing to resolve it from,
    // and accepting it would let a request through that can only fail later.
    if (value.cwd === "" && value.sessionId === undefined) {
      return { ok: false, err: "agent capability cwd requires a sessionId when empty" };
    }
    const requestedCwd = value.cwd === "" ? { ok: true as const, value: "" } : undefined;
    const cwd = requestedCwd ?? boundedPrintable(value.cwd, "agent capability cwd", 4_096);
    if (!cwd.ok) return cwd;
    if (cwd.value !== "" && !cwd.value.startsWith("/")) {
      return { ok: false, err: "agent capability cwd must be an absolute path" };
    }
    let sessionId: string | undefined;
    if (value.sessionId !== undefined) {
      const validated = validateSessionId(value.sessionId);
      if (!validated.ok) return validated;
      sessionId = validated.value;
    }
    return {
      ok: true,
      value: {
        kind: "agent-capabilities",
        backend: value.backend,
        cwd: cwd.value,
        ...(sessionId ? { sessionId } : {}),
      },
    };
  }
  if (value.kind === "session-close") {
    const sessionId = validateSessionId(value.sessionId);
    if (!sessionId.ok) return sessionId;
    if (value.restart !== undefined && value.restart !== true) return { ok: false, err: "restart must be true when present" };
    return { ok: true, value: { kind: "session-close", sessionId: sessionId.value, ...(value.restart ? { restart: true as const } : {}) } };
  }
  if (value.kind === "session-fork") {
    const sessionId = validateSessionId(value.sessionId);
    if (!sessionId.ok) return sessionId;
    let label: string | undefined;
    if (value.label !== undefined) {
      const validated = validateSessionLabel(value.label);
      if (!validated.ok) return validated;
      label = validated.value;
    }
    if (value.wait !== undefined && value.wait !== true) return { ok: false, err: "wait must be true when present" };
    let forkedBy: string | undefined;
    if (value.startedBy !== undefined) {
      if (value.wait !== true) return { ok: false, err: "startedBy names the starter of a fork conch waits to see start: send it with wait" };
      const validated = validateSessionId(value.startedBy);
      if (!validated.ok) return validated;
      forkedBy = validated.value;
    }
    return { ok: true, value: { kind: "session-fork", sessionId: sessionId.value, ...(label ? { label } : {}), ...(value.wait ? { wait: true as const } : {}), ...(forkedBy ? { startedBy: forkedBy } : {}) } };
  }
  if (value.kind === "session-start") {
    if (value.host !== undefined && value.host !== "terminal" && value.host !== "background") return { ok: false, err: "Session host must be terminal or background" };
    if (value.codexAccountId !== undefined && (value.backend !== "codex" || !validAccountId(value.codexAccountId))) return { ok: false, err: "Choose a valid Codex account" };
    if (value.claudeAccountId !== undefined && (value.backend !== "claude" || !validAccountId(value.claudeAccountId))) {
      return { ok: false, err: "Choose a valid Claude account" };
    }
    // A sign-in is Claude's, in Default: another profile has a login of its own (claude-session-sign-ins.ts).
    if (value.claudeSignInId !== undefined) {
      if (value.backend !== "claude" || !validAccountId(value.claudeSignInId)) return { ok: false, err: "Choose a valid Claude sign-in" };
      if (value.claudeAccountId !== undefined && value.claudeAccountId !== "default") {
        return { ok: false, err: "A sign-in runs in the Default profile only. Choose Default to use it." };
      }
    }
    if (value.backend !== "claude" && value.backend !== "codex") {
      return { ok: false, err: "session backend must be claude or codex" };
    }
    let resumeSessionId: string | undefined;
    if (value.resumeSessionId !== undefined) {
      const validated = validateSessionId(value.resumeSessionId);
      if (!validated.ok) return validated;
      resumeSessionId = validated.value;
    }
    let teleportSessionId: string | undefined;
    if (value.teleportSessionId !== undefined) {
      const validated = validateSessionId(value.teleportSessionId);
      if (!validated.ok) return validated;
      teleportSessionId = validated.value;
    }
    let cwd: string | undefined;
    if (value.cwd !== undefined) {
      const validated = boundedPrintable(value.cwd, "cwd", 4_096);
      if (!validated.ok) return validated;
      if (!validated.value.startsWith("/")) return { ok: false, err: "cwd must be an absolute path" };
      cwd = validated.value;
    }
    // Help with conch, asked for by name: a phone cannot name this Mac's folder for it. It is a
    // fresh Claude session in conch's own folder, the start the Mac's sheet makes with that path.
    if (value.help !== undefined) {
      if (value.help !== true) return { ok: false, err: "help must be true when present" };
      if (value.backend !== "claude" || resumeSessionId || teleportSessionId || cwd !== undefined) {
        return { ok: false, err: "Help with conch is a new Claude session in conch's own folder" };
      }
      cwd = helpSessionDir();
    }
    // The chief of staff, asked for by name, as help is. Nothing about it is the request's to choose: its folder is
    // conch's, its model the `chief-model` setting, and it starts with no first message, since what is typed into the
    // chief is filed as the user's own words (chief-inbox.ts).
    if (value.chief !== undefined) {
      if (value.chief !== true) return { ok: false, err: "chief must be true when present" };
      if (value.backend !== "claude" || resumeSessionId || teleportSessionId || cwd !== undefined || value.help !== undefined
        || value.options !== undefined || value.prompt !== undefined || value.startedBy !== undefined || value.claudeSourceAccountId !== undefined) {
        return { ok: false, err: "The chief of staff is a new Claude session in conch's own folder, with nothing else chosen for it" };
      }
      cwd = chiefSessionDir();
    }
    const handoffError = claudeHandoffError({ backend: value.backend, resumeSessionId, teleportSessionId, cwd,
      claudeAccountId: value.claudeAccountId as string | undefined, claudeSourceAccountId: value.claudeSourceAccountId as string | undefined });
    if (handoffError) return { ok: false, err: handoffError };
    const teleportError = teleportRequestError({ backend: value.backend, resumeSessionId, teleportSessionId, cwd });
    if (teleportError) return { ok: false, err: teleportError };
    // Every key against the agent's own table, every value against its kind;
    // the copy below holds exactly the entries that passed and nothing else.
    const optionsError = startOptionsError({ backend: value.backend, resumeSessionId, options: value.options });
    if (optionsError) return { ok: false, err: optionsError };
    const options = value.options === undefined
      ? undefined
      : { ...(value.options as Record<string, string | boolean>) };
    const promptError = startPromptError({ prompt: value.prompt as string | undefined, resumeSessionId, teleportSessionId });
    if (promptError) return { ok: false, err: promptError };
    if (value.wait !== undefined && value.wait !== true) return { ok: false, err: "wait must be true when present" };
    let label: string | undefined;
    if (value.label !== undefined) {
      if (value.wait !== true) return { ok: false, err: "label names a session conch waits to see start: send it with wait" };
      const validated = validateSessionLabel(value.label);
      if (!validated.ok) return validated;
      label = validated.value;
    }
    let startedBy: string | undefined;
    if (value.startedBy !== undefined) {
      if (value.wait !== true) return { ok: false, err: "startedBy names the starter of a session conch waits to see start: send it with wait" };
      const validated = validateSessionId(value.startedBy);
      if (!validated.ok) return validated;
      startedBy = validated.value;
    }
    // A handoff answers with the id it prepared, and is never an agent's.
    if (value.wait === true && value.claudeSourceAccountId !== undefined) return { ok: false, err: "an account handoff isn't waited on" };
    return {
      ok: true,
      value: {
        kind: "session-start",
        ...(value.host ? { host: value.host as "terminal" | "background" } : {}),
        ...(typeof value.claudeAccountId === "string" ? { claudeAccountId: value.claudeAccountId } : {}),
        ...(typeof value.claudeSignInId === "string" ? { claudeSignInId: value.claudeSignInId } : {}),
        ...(typeof value.claudeSourceAccountId === "string" ? { claudeSourceAccountId: value.claudeSourceAccountId } : {}),
        ...(typeof value.codexAccountId === "string" ? { codexAccountId: value.codexAccountId } : {}),
        backend: value.backend,
        // The person answered Codex's trust question in conch. Only ever true
        // because they said so — it is never inferred.
        ...(value.trustFolder === true ? { trustFolder: true as const } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(teleportSessionId ? { teleportSessionId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(options ? { options } : {}),
        ...(typeof value.prompt === "string" ? { prompt: value.prompt.trim() } : {}),
        ...(value.wait === true ? { wait: true as const } : {}),
        ...(label ? { label } : {}),
        ...(startedBy ? { startedBy } : {}),
        ...(value.chief === true ? { chief: true as const } : {}),
      },
    };
  }
  if (value.kind === "app-error") {
    if (value.source !== "ios" && value.source !== "mac") {
      return { ok: false, err: "app error source must be ios or mac" };
    }
    const operation = boundedPrintable(value.operation, "operation", MAX_ERROR_OPERATION_LENGTH);
    if (!operation.ok) return operation;
    const message = boundedPrintable(value.message, "message", MAX_ERROR_MESSAGE_LENGTH);
    if (!message.ok) return message;
    let sessionId: string | undefined;
    if (value.sessionId !== undefined) {
      const validated = validateSessionId(value.sessionId);
      if (!validated.ok) return validated;
      sessionId = validated.value;
    }
    if (!record(value.state)) return { ok: false, err: "app error state must be an object" };
    let stateLength: number;
    try {
      stateLength = JSON.stringify(value.state).length;
    } catch {
      return { ok: false, err: "app error state must be JSON serializable" };
    }
    if (stateLength > MAX_ERROR_STATE_LENGTH) {
      return { ok: false, err: `app error state cannot exceed ${MAX_ERROR_STATE_LENGTH} characters` };
    }
    return {
      ok: true,
      value: {
        kind: "app-error",
        source: value.source,
        operation: operation.value,
        message: message.value,
        ...(sessionId ? { sessionId } : {}),
        state: value.state,
      },
    };
  }
  if (value.kind === "config-toggle") {
    if (value.agent !== "claude" && value.agent !== "codex") {
      return { ok: false, err: "config-toggle: agent must be claude or codex" };
    }
    if (value.scope !== "user" && value.scope !== "project") {
      return { ok: false, err: "config-toggle: scope must be user or project" };
    }
    if (value.capability !== "plugin" && value.capability !== "mcp-server") {
      return { ok: false, err: "config-toggle: capability must be plugin or mcp-server" };
    }
    const id = boundedPrintable(value.id, "config-toggle: id", 512);
    if (!id.ok) return id;
    // The id becomes a JSON key and a quoted TOML table name; a quote or a
    // backslash would need escaping the exact-line editor does not do.
    if (/["\\\s]/.test(id.value)) return { ok: false, err: "config-toggle: id cannot contain quotes, backslashes or whitespace" };
    if (typeof value.enabled !== "boolean") return { ok: false, err: "config-toggle: enabled must be a boolean" };
    let projectDir: string | undefined;
    if (value.projectDir !== undefined) {
      const validated = boundedPrintable(value.projectDir, "config-toggle: projectDir", 4_096);
      if (!validated.ok) return validated;
      if (!validated.value.startsWith("/")) return { ok: false, err: "config-toggle: projectDir must be an absolute path" };
      projectDir = validated.value;
    }
    if (value.scope === "project" && !projectDir) return { ok: false, err: "config-toggle: project scope needs projectDir" };
    if (value.preview !== undefined && typeof value.preview !== "boolean") {
      return { ok: false, err: "config-toggle: preview must be a boolean" };
    }
    if (value.expectBeforeHash !== undefined && !/^[0-9a-f]{64}$/.test(String(value.expectBeforeHash))) {
      return { ok: false, err: "config-toggle: expectBeforeHash must be a sha256 hex digest" };
    }
    return {
      ok: true,
      value: {
        kind: "config-toggle",
        agent: value.agent,
        scope: value.scope,
        ...(projectDir ? { projectDir } : {}),
        capability: value.capability,
        id: id.value,
        enabled: value.enabled,
        ...(value.preview === true ? { preview: true } : {}),
        ...(value.expectBeforeHash === undefined ? {} : { expectBeforeHash: value.expectBeforeHash as string }),
      },
    };
  }
  if (value.kind === "config-rollback") {
    const file = boundedPrintable(value.file, "config-rollback: file", 4_096);
    if (!file.ok) return file;
    if (!file.value.startsWith("/")) return { ok: false, err: "config-rollback: file must be an absolute path" };
    return { ok: true, value: { kind: "config-rollback", file: file.value } };
  }
  if (value.kind === "terminal-screen" || value.kind === "terminal-focus" || value.kind === "session-open-app") {
    const sessionId = validateSessionId(value.sessionId);
    if (!sessionId.ok) return sessionId;
    if (value.kind === "session-open-app") return { ok: true, value: { kind: "session-open-app", sessionId: sessionId.value } };
    if (value.kind === "terminal-focus") return { ok: true, value: { kind: "terminal-focus", sessionId: sessionId.value } };
    if (value.text !== undefined && value.text !== true) return { ok: false, err: "terminal-screen: text must be true when present" };
    const history = value.history;
    if (history !== undefined && !(Number.isSafeInteger(history) && (history as number) >= 1 && (history as number) <= MAX_HISTORY_LINES)) {
      return { ok: false, err: `terminal-screen: history must be a whole number of lines from 1 to ${MAX_HISTORY_LINES}` };
    }
    return {
      ok: true,
      value: {
        kind: "terminal-screen",
        sessionId: sessionId.value,
        ...(value.text ? { text: true as const } : {}),
        ...(history === undefined ? {} : { history: history as number }),
      },
    };
  }
  return { ok: false, err: `unknown runtime control message kind "${value.kind}"` };
}

export function validateControlMessage(value: unknown): ParseResult<AnyControlMessage> {
  if (!record(value)) return { ok: false, err: "control message must be a JSON object" };
  if (!Object.hasOwn(value, "kind") || typeof value.kind !== "string") {
    return { ok: false, err: "control message kind is required" };
  }
  if (value.kind === "session-command") return validateSessionControlMessage(value);
  if (
    value.kind === "resumable"
    || value.kind === "history-page" || value.kind === "history-item"
    || value.kind === "agent-capabilities"
    || value.kind === "account-tools" || value.kind === "claude-accounts" || value.kind === "codex-accounts"
    || value.kind === "claude-session-sign-ins"
    || value.kind === "login-inventory"
    || value.kind === "agent-updates"
    || value.kind === "skills-library" || value.kind === "benchmarks"
    || value.kind === "session-start"
    || value.kind === "session-close"
    || value.kind === "session-fork"
    || value.kind === "app-error"
    || value.kind === "config-toggle"
    || value.kind === "config-rollback"
    || value.kind === "terminal-screen"
    || value.kind === "terminal-focus"
    || value.kind === "session-open-app"
  ) {
    return validateRuntimeControlMessage(value);
  }
  if (value.kind === "get-config") return { ok: true, value: { kind: "get-config" } };
  if (value.kind !== "set-config" && value.kind !== "unset-config") {
    return { ok: false, err: `unknown control message kind "${value.kind}"` };
  }
  const found = getSettingDescriptor(value.key);
  if (!found.ok) return found;
  if (value.kind === "unset-config") {
    return { ok: true, value: { kind: "unset-config", key: found.value.key } };
  }
  if (!Object.hasOwn(value, "value")) return { ok: false, err: `${found.value.key}: value is required` };
  const parsed = found.value.parse(value.value);
  if (!parsed.ok) return { ok: false, err: `${found.value.key}: ${parsed.err}` };
  return { ok: true, value: { kind: "set-config", key: found.value.key, value: parsed.value } };
}

function validateTerminalScreenReply(value: Record<string, unknown>): ParseResult<TerminalScreenReply> {
  const invalid = { ok: false as const, err: "invalid terminal-screen response" };
  if (typeof value.sessionId !== "string") return invalid;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (value.host === "none") {
    return typeof value.reason === "string"
      ? { ok: true, value: { kind: "terminal-screen", sessionId: value.sessionId, host: "none", reason: value.reason } }
      : invalid;
  }
  const history = value.history;
  if (history !== undefined && typeof history !== "string") return invalid;
  if (value.host === "tmux") {
    const cursor = value.cursor;
    if (typeof value.pane !== "string" || !count(value.columns) || !count(value.rows) || typeof value.screen !== "string") return invalid;
    if (cursor !== undefined && !(record(cursor) && count(cursor.x) && count(cursor.y))) return invalid;
    return {
      ok: true,
      value: {
        kind: "terminal-screen",
        sessionId: value.sessionId,
        host: "tmux",
        pane: value.pane,
        columns: value.columns,
        rows: value.rows,
        ...(cursor === undefined ? {} : { cursor: { x: cursor.x as number, y: cursor.y as number } }),
        ...(value.alternate === true ? { alternate: true as const } : {}),
        screen: value.screen,
        ...(history === undefined ? {} : { history }),
      },
    };
  }
  if (value.host === "terminal") {
    if (typeof value.tty !== "string" || !count(value.window) || typeof value.minimized !== "boolean"
      || typeof value.selected !== "boolean" || (value.text !== undefined && typeof value.text !== "string")) return invalid;
    return {
      ok: true,
      value: {
        kind: "terminal-screen",
        sessionId: value.sessionId,
        host: "terminal",
        tty: value.tty,
        window: value.window,
        minimized: value.minimized,
        selected: value.selected,
        ...(value.text === undefined ? {} : { text: value.text as string }),
        ...(history === undefined ? {} : { history }),
      },
    };
  }
  return invalid;
}

export function validateControlResponse(value: unknown): ParseResult<ControlResponse> {
  if (!record(value) || typeof value.kind !== "string") return { ok: false, err: "invalid control response" };
  if (value.kind === "account-tools") return isAccountToolsReply(value)
    ? { ok: true, value } : { ok: false, err: "Invalid account tools response" };
  if (value.kind === "skills-library") return isSkillsLibraryReply(value)
    ? { ok: true, value } : { ok: false, err: "invalid skills library response" };
  if (value.kind === "benchmarks") return isBenchmarksReply(value)
    ? { ok: true, value } : { ok: false, err: "invalid benchmarks response" };
  if (value.kind === "agent-updates") return isAgentUpdatesReply(value)
    ? { ok: true, value } : { ok: false, err: "invalid agent updates response" };
  if (value.kind === "login-inventory") return isLoginInventoryReply(value)
    ? { ok: true, value } : { ok: false, err: "invalid login inventory response" };
  if (value.kind === "claude-session-sign-ins") return isSessionSignInsReply(value)
    ? { ok: true, value } : { ok: false, err: "invalid sign-ins response" };
  if (value.kind === "claude-accounts" || value.kind === "codex-accounts") {
    if (!Array.isArray(value.accounts) || value.accounts.length > 17 || value.accounts.some((account) =>
      !record(account) || !validAccountId(account.id) || typeof account.label !== "string"
      || typeof account.configDir !== "string" || !["unchecked", "signed-in", "signed-out", "unavailable"].includes(String(account.status)))) {
      return { ok: false, err: "invalid Claude accounts response" };
    }
    const execution = parseExecutionCatalog(value.execution);
    const usage = parseSwapDashboard(value.usage);
    if ((value.execution !== undefined && !execution) || (value.usage !== undefined && !usage)) return { ok: false, err: "invalid account dashboard response" };
    return { ok: true, value: { kind: value.kind, accounts: value.accounts.map((account) => ({
      id: account.id, label: account.label, configDir: account.configDir, status: account.status,
      ...(typeof account.email === "string" ? { email: account.email } : {}),
      ...(["chatgpt", "apiKey", "amazonBedrock", "gcp"].includes(String(account.authType)) ? { authType: account.authType as string } : {}),
      ...(typeof account.subscription === "string" ? { subscription: account.subscription } : {}),
      // Why a Codex check came back unavailable (codex-accounts.ts), for the row to say.
      ...(account.status === "unavailable" && typeof account.statusDetail === "string" && account.statusDetail.length <= 400
        ? { statusDetail: account.statusDetail } : {}),
    })), ...(execution ? { execution } : {}), ...(usage ? { usage } : {}), ...(validAccountId(value.createdAccountId) ? { createdAccountId: value.createdAccountId } : {}), ...(value.loginOpened === true ? { loginOpened: true } : {}), ...(value.cloudOpened === true ? { cloudOpened: true } : {}) } };
  }
  if (["history-page", "history-item", "history-off", "history-error"].includes(value.kind)) return validateHistoryResponse(value);
  if (value.kind === "agent-capabilities") {
    if (!isAgentCapabilitiesRead(value.inventory)) {
      return { ok: false, err: "invalid agent capabilities response" };
    }
    if (value.install !== undefined && !isAgentInstall(value.install)) {
      return { ok: false, err: "invalid agent install response" };
    }
    return {
      ok: true,
      value: {
        kind: "agent-capabilities",
        inventory: value.inventory,
        ...(value.install !== undefined ? { install: value.install as AgentInstall } : {}),
      },
    };
  }
  if (value.kind === "resumable") {
    if (!Array.isArray(value.sessions) || value.sessions.length > 500 || typeof value.complete !== "boolean") {
      return { ok: false, err: "invalid resumable sessions response" };
    }
    const sessions: ResumableSession[] = [];
    for (const raw of value.sessions) {
      if (!record(raw) || (raw.backend !== "claude" && raw.backend !== "codex")) {
        return { ok: false, err: "invalid resumable session" };
      }
      const sessionId = validateSessionId(raw.sessionId);
      if (!sessionId.ok) return { ok: false, err: `invalid resumable session: ${sessionId.err}` };
      const label = boundedPrintable(raw.label, "resumable label", 4_096);
      if (!label.ok) return { ok: false, err: label.err };
      const cwd = boundedPrintable(raw.cwd, "resumable cwd", 4_096);
      if (!cwd.ok) return { ok: false, err: cwd.err };
      if (!Number.isSafeInteger(raw.updatedAt) || (raw.updatedAt as number) < 0) {
        return { ok: false, err: "resumable updatedAt must be a non-negative epoch millisecond integer" };
      }
      sessions.push({
        sessionId: sessionId.value,
        backend: raw.backend,
        label: label.value,
        cwd: cwd.value,
        updatedAt: raw.updatedAt as number,
        ...(validAccountId(raw.claudeAccountId) ? { claudeAccountId: raw.claudeAccountId } : {}),
        ...(validAccountId(raw.codexAccountId) ? { codexAccountId: raw.codexAccountId } : {}),
        ...(typeof raw.accountLabel === "string" ? { accountLabel: raw.accountLabel } : {}),
      });
    }
    return { ok: true, value: { kind: "resumable", sessions, complete: value.complete } };
  }
  if (value.kind === "app-error-ack") return { ok: true, value: { kind: "app-error-ack" } };
  if (value.kind === "config-toggle") {
    if (
      typeof value.file !== "string" || typeof value.diff !== "string" || typeof value.beforeHash !== "string"
      || typeof value.applied !== "boolean" || value.appliesNextSession !== true
      || (value.backup !== undefined && typeof value.backup !== "string")
    ) return { ok: false, err: "invalid config-toggle response" };
    return {
      ok: true,
      value: {
        kind: "config-toggle",
        file: value.file,
        diff: value.diff,
        beforeHash: value.beforeHash,
        applied: value.applied,
        ...(value.backup === undefined ? {} : { backup: value.backup }),
        appliesNextSession: true,
      },
    };
  }
  if (value.kind === "terminal-screen") return validateTerminalScreenReply(value);
  if (value.kind === "session-open-app") {
    return typeof value.sessionId === "string" && typeof value.opened === "boolean"
      && (value.reason === undefined || typeof value.reason === "string")
      ? { ok: true, value: {
        kind: "session-open-app", sessionId: value.sessionId, opened: value.opened,
        ...(value.reason === undefined ? {} : { reason: value.reason }),
      } }
      : { ok: false, err: "invalid session-open-app response" };
  }
  if (value.kind === "terminal-focus") {
    return typeof value.sessionId === "string" && typeof value.focused === "boolean"
      && (value.reason === undefined || typeof value.reason === "string")
      ? {
        ok: true,
        value: {
          kind: "terminal-focus",
          sessionId: value.sessionId,
          focused: value.focused,
          ...(value.reason === undefined ? {} : { reason: value.reason as string }),
        },
      }
      : { ok: false, err: "invalid terminal-focus response" };
  }
  if (value.kind === "config-rollback") {
    return typeof value.file === "string" && typeof value.restoredFrom === "string"
      ? { ok: true, value: { kind: "config-rollback", file: value.file, restoredFrom: value.restoredFrom } }
      : { ok: false, err: "invalid config-rollback response" };
  }
  if (value.kind === "session-needs-trust") {
    if ((value.backend !== "codex" && value.backend !== "claude") || typeof value.cwd !== "string" || !value.cwd) {
      return { ok: false, err: "invalid needs-trust response" };
    }
    return { ok: true, value: { kind: "session-needs-trust", backend: value.backend, cwd: value.cwd } };
  }
  if (value.kind === "session-started") {
    if (value.backgroundId !== undefined && (typeof value.backgroundId !== "string" || !/^conch-[0-9a-f-]{36}$/.test(value.backgroundId))) return { ok: false, err: "invalid background session id" };
    if (value.sessionId !== undefined && !validateSessionId(value.sessionId).ok) return { ok: false, err: "invalid started session id" };
    if ((value.backend !== "claude" && value.backend !== "codex") || typeof value.resumed !== "boolean") {
      return { ok: false, err: "invalid session started response" };
    }
    for (const key of ["label", "running"] as const) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || (value[key] as string).length > 4_096)) {
        return { ok: false, err: `invalid session started response: ${key}` };
      }
    }
    return {
      ok: true,
      value: {
        kind: "session-started",
        ...(typeof value.backgroundId === "string" ? { backgroundId: value.backgroundId } : {}),
        ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
        backend: value.backend,
        resumed: value.resumed,
        ...(value.teleported === true ? { teleported: true as const } : {}),
        ...(value.awaitingTrust === true ? { awaitingTrust: true } : {}),
        ...(typeof value.label === "string" ? { label: value.label } : {}),
        ...(typeof value.running === "string" ? { running: value.running } : {}),
      },
    };
  }
  if (value.kind === "session-closed") {
    const sessionId = validateSessionId(value.sessionId);
    if (!sessionId.ok) return { ok: false, err: `invalid session closed response: ${sessionId.err}` };
    const dropped = value.notCarriedOver;
    if (dropped !== undefined && (!Array.isArray(dropped) || dropped.length > 32
      || !dropped.every((flag) => typeof flag === "string" && flag.length > 0 && flag.length <= 120))) {
      return { ok: false, err: "invalid session closed response: notCarriedOver" };
    }
    return {
      ok: true,
      value: {
        kind: "session-closed",
        sessionId: sessionId.value,
        ...(value.restarted === true ? { restarted: true as const } : {}),
        ...(dropped?.length ? { notCarriedOver: dropped } : {}),
        ...(typeof value.note === "string" && value.note && value.note.length <= 600 ? { note: value.note } : {}),
      },
    };
  }
  if (value.kind === "session-forked") {
    const sessionId = validateSessionId(value.sessionId);
    if (!sessionId.ok) return { ok: false, err: `invalid session forked response: ${sessionId.err}` };
    const dropped = value.notCarriedOver;
    if (dropped !== undefined && (!Array.isArray(dropped) || dropped.length > 32
      || !dropped.every((flag) => typeof flag === "string" && flag.length > 0 && flag.length <= 120))) {
      return { ok: false, err: "invalid session forked response: notCarriedOver" };
    }
    const forkId = value.forkId === undefined ? undefined : validateSessionId(value.forkId);
    if (forkId && !forkId.ok) return { ok: false, err: `invalid session forked response: ${forkId.err}` };
    for (const key of ["label", "running"] as const) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || (value[key] as string).length > 4_096)) {
        return { ok: false, err: `invalid session forked response: ${key}` };
      }
    }
    return {
      ok: true,
      value: {
        kind: "session-forked",
        sessionId: sessionId.value,
        ...(dropped?.length ? { notCarriedOver: dropped } : {}),
        ...(forkId?.ok ? { forkId: forkId.value } : {}),
        ...(typeof value.label === "string" ? { label: value.label } : {}),
        ...(typeof value.running === "string" ? { running: value.running } : {}),
      },
    };
  }
  if (value.kind === "session-error") {
    return typeof value.error === "string"
      ? { ok: true, value: { kind: "session-error", error: value.error } }
      : { ok: false, err: "invalid session error response" };
  }
  if (value.kind === "session-ack") {
    const sessionId = validateSessionId(value.sessionId);
    if (!sessionId.ok) return { ok: false, err: `invalid session ack: ${sessionId.err}` };
    if (!validSessionCommand(value.command)) return { ok: false, err: "invalid session ack command" };
    if (typeof value.changed !== "boolean") return { ok: false, err: "invalid session ack changed" };
    let label: string | undefined;
    if (value.label !== undefined) {
      const validated = validateSessionLabel(value.label);
      if (!validated.ok) return { ok: false, err: `invalid session ack label: ${validated.err}` };
      label = validated.value;
    }
    return {
      ok: true,
      value: {
        kind: "session-ack",
        sessionId: sessionId.value,
        command: value.command,
        ...(label === undefined ? {} : { label }),
        changed: value.changed,
      },
    };
  }
  if (value.kind === "pairing-open") {
    if (typeof value.code !== "string" || !/^[0-9]{6}$/.test(value.code)) {
      return { ok: false, err: "invalid pairing code" };
    }
    if (!Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) <= 0) {
      return { ok: false, err: "invalid pairing expiry" };
    }
    if (!Number.isSafeInteger(value.port) || (value.port as number) <= 0 || (value.port as number) > 65535) {
      return { ok: false, err: "invalid pairing port" };
    }
    if (value.lan !== undefined && typeof value.lan !== "boolean") {
      return { ok: false, err: "invalid pairing lan flag" };
    }
    let relay: PairingOpen["relay"];
    if (value.relay !== undefined) {
      const r = value.relay;
      if (
        !record(r) || r.version !== 1
        || typeof r.endpoint !== "string" || !/^wss:\/\/[^\s]+$/.test(r.endpoint)
        || typeof r.roomId !== "string" || !/^[A-Za-z0-9_-]{16,}$/.test(r.roomId)
        || typeof r.secret !== "string" || !/^[A-Za-z0-9_-]{16,}$/.test(r.secret)
        || !Number.isSafeInteger(r.createdAt)
      ) return { ok: false, err: "invalid relay pairing" };
      relay = {
        version: 1,
        endpoint: r.endpoint,
        roomId: r.roomId,
        secret: r.secret,
        createdAt: r.createdAt as number,
      };
    }
    return {
      ok: true,
      value: {
        kind: "pairing-open",
        code: value.code,
        expiresAt: value.expiresAt as number,
        port: value.port as number,
        // A daemon older than `phone-lan` answered `open-pairing` only while
        // its LAN bridge was up, so a missing flag means listening.
        lan: value.lan === undefined ? true : value.lan as boolean,
        ...(relay === undefined ? {} : { relay }),
      },
    };
  }
  if (value.kind === "config-error") {
    return typeof value.error === "string"
      ? { ok: true, value: { kind: "config-error", error: value.error, ...(value.code === "mac-only-setting" ? { code: value.code } : {}) } }
      : { ok: false, err: "invalid config error response" };
  }
  if (value.kind === "config-ack") {
    const found = getSettingDescriptor(value.key);
    if (!found.ok) return found;
    if (value.action !== "set" && value.action !== "unset") return { ok: false, err: "invalid config ack action" };
    if (value.status !== "applied" && value.status !== "masked" && value.status !== "hook-next" && value.status !== "restart-next") {
      return { ok: false, err: "invalid config ack status" };
    }
    if (value.source !== "env" && value.source !== "file" && value.source !== "default") {
      return { ok: false, err: "invalid config ack source" };
    }
    const parsed = found.value.parse(value.effective);
    if (!parsed.ok) return { ok: false, err: `invalid config ack value: ${parsed.err}` };
    if (value.env !== undefined && typeof value.env !== "string") return { ok: false, err: "invalid config ack env" };
    if (value.diagnostic !== undefined && typeof value.diagnostic !== "string") {
      return { ok: false, err: "invalid config ack diagnostic" };
    }
    return {
      ok: true,
      value: {
        kind: "config-ack",
        key: found.value.key,
        action: value.action,
        status: value.status,
        effective: parsed.value,
        source: value.source,
        ...(value.env === undefined ? {} : { env: value.env }),
        ...(value.diagnostic === undefined ? {} : { diagnostic: value.diagnostic }),
      },
    };
  }
  if (value.kind !== "config-snapshot" || !record(value.snapshot)) {
    return { ok: false, err: "invalid config snapshot response" };
  }
  if (value.macOnlySettings !== undefined && (!Array.isArray(value.macOnlySettings) || !value.macOnlySettings.every((key) => typeof key === "string"))) {
    return { ok: false, err: "invalid Mac-only settings list" };
  }
  if (value.macOnlyRequests !== undefined && (!Array.isArray(value.macOnlyRequests) || !value.macOnlyRequests.every((kind) => typeof kind === "string"))) {
    return { ok: false, err: "invalid Mac-only requests list" };
  }
  const snapshot = Object.create(null) as ConfigSnapshot;
  for (const descriptor of SETTING_DESCRIPTORS) {
    if (!Object.hasOwn(value.snapshot, descriptor.key)) {
      // Older daemons have no registry entry for the signing team, but their other settings remain readable.
      if (descriptor.key === "app-signing-team") {
        snapshot[descriptor.key] = configSnapshotEntry(descriptor, { value: "", source: "default", diagnostic: "the running daemon does not publish this setting" });
        continue;
      }
      return { ok: false, err: `config snapshot is missing ${descriptor.key}` };
    }
    const entry = value.snapshot[descriptor.key];
    if (!record(entry) || (entry.source !== "env" && entry.source !== "file" && entry.source !== "default")) {
      return { ok: false, err: `invalid config snapshot entry for ${descriptor.key}` };
    }
    const parsed = descriptor.parse(entry.value);
    if (!parsed.ok) return { ok: false, err: `invalid config snapshot value for ${descriptor.key}` };
    if (entry.diagnostic !== undefined && typeof entry.diagnostic !== "string") {
      return { ok: false, err: `invalid config snapshot diagnostic for ${descriptor.key}` };
    }
    const kind = entry.kind === undefined ? descriptor.kind : entry.kind;
    if (!validSettingKind(kind)) {
      return { ok: false, err: `invalid config snapshot kind for ${descriptor.key}` };
    }
    const bounds = entry.bounds === undefined
      ? { ok: true, value: descriptor.bounds } as const
      : validateSnapshotBounds(entry.bounds);
    if (!bounds.ok) return { ok: false, err: `invalid config snapshot bounds for ${descriptor.key}: ${bounds.err}` };
    const parsedDefault = descriptor.parse(entry.default === undefined ? descriptor.default : entry.default);
    if (!parsedDefault.ok) return { ok: false, err: `invalid config snapshot default for ${descriptor.key}` };
    const help = entry.help === undefined ? descriptor.help : entry.help;
    if (typeof help !== "string") {
      return { ok: false, err: `invalid config snapshot help for ${descriptor.key}` };
    }
    let choices: SettingValue[] | undefined = "choices" in descriptor
      ? [...descriptor.choices]
      : undefined;
    if (entry.choices !== undefined) {
      if (!Array.isArray(entry.choices)) {
        return { ok: false, err: `invalid config snapshot choices for ${descriptor.key}` };
      }
      choices = [];
      for (const choice of entry.choices) {
        const parsedChoice = descriptor.parse(choice);
        if (!parsedChoice.ok) {
          return { ok: false, err: `invalid config snapshot choice for ${descriptor.key}` };
        }
        choices.push(parsedChoice.value);
      }
    }
    snapshot[descriptor.key] = {
      value: parsed.value,
      source: entry.source,
      ...(entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic }),
      kind,
      bounds: bounds.value,
      ...(choices === undefined ? {} : { choices }),
      default: parsedDefault.value,
      help,
    };
  }
  return { ok: true, value: { kind: "config-snapshot", snapshot,
    ...(value.macOnlySettings === undefined ? {} : { macOnlySettings: value.macOnlySettings as string[] }),
    ...(value.macOnlyRequests === undefined ? {} : { macOnlyRequests: value.macOnlyRequests as string[] }) } };
}

export type ConfigControlResult =
  | { ok: true; response: ConfigControlResponse }
  | { ok: false; reason: "daemon-down" | "ack-unknown"; diagnostic?: string };

export type SessionControlResult =
  | { ok: true; response: SessionControlResponse }
  | { ok: false; reason: "daemon-down" | "ack-unknown"; diagnostic?: string };

export type ControlResult =
  | { ok: true; response: ControlResponse }
  | { ok: false; reason: "daemon-down" | "ack-unknown"; diagnostic?: string };

/** Newline-framed request/reply client for daemon control messages. */
export function sendControlMessage(
  socketPath: string,
  message: ConfigControlMessage,
  timeoutMs?: number,
): Promise<ConfigControlResult>;
export function sendControlMessage(
  socketPath: string,
  message: SessionControlMessage,
  timeoutMs?: number,
): Promise<SessionControlResult>;
export function sendControlMessage(
  socketPath: string,
  message: RuntimeControlMessage,
  timeoutMs?: number,
): Promise<SessionControlResult>;
export function sendControlMessage(
  socketPath: string,
  message: AnyControlMessage,
  timeoutMs?: number,
): Promise<ControlResult>;
export function sendControlMessage(
  socketPath: string,
  message: AnyControlMessage,
  timeoutMs = 500,
): Promise<ControlResult> {
  return new Promise((resolve) => {
    let request: Buffer;
    try { request = encodeControlFrame(JSON.stringify(message)); }
    catch (error) {
      resolve({ ok: false, reason: "ack-unknown", diagnostic: error instanceof Error ? error.message : String(error) });
      return;
    }
    const sock = connect({ path: socketPath, allowHalfOpen: true });
    let connected = false;
    let settled = false;
    const frame = new ControlFrameReader();

    const finish = (result: ControlResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(result);
    };

    const parseLine = (line: string): void => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        finish({ ok: false, reason: "ack-unknown", diagnostic: `invalid JSON reply: ${detail}` });
        return;
      }
      const validated = validateControlResponse(raw);
      if (!validated.ok) finish({ ok: false, reason: "ack-unknown", diagnostic: validated.err });
      else finish({ ok: true, response: validated.value });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, reason: connected ? "ack-unknown" : "daemon-down", diagnostic: "control reply timed out" });
    }, timeoutMs);

    sock.on("connect", () => {
      connected = true;
      // Keep the readable half alive for the reply. Bun's net.Socket can close
      // both halves on end(), even with allowHalfOpen, so request/reply uses a
      // complete newline frame without a client FIN.
      sock.write(request);
    });
    const framingFailure = (error: unknown): void => {
      finish({ ok: false, reason: "ack-unknown", diagnostic: error instanceof Error ? error.message : String(error) });
    };
    sock.on("data", (data) => {
      if (settled) return;
      try {
        const line = frame.push(typeof data === "string" ? Buffer.from(data) : data);
        if (line !== undefined) parseLine(line);
      } catch (error) { framingFailure(error); }
    });
    sock.on("end", () => {
      if (!settled) { try { frame.end(); } catch (error) { framingFailure(error); } }
    });
    sock.on("error", (error) => {
      finish({
        ok: false,
        reason: connected ? "ack-unknown" : "daemon-down",
        diagnostic: error instanceof Error ? error.message : String(error),
      });
    });
    sock.on("close", () => {
      if (!settled) finish({ ok: false, reason: connected ? "ack-unknown" : "daemon-down" });
    });
  });
}

/** Compile-time assertion that registry fields stay assignable to Config. */
const _settingFields: ReadonlyArray<keyof Config> = SETTING_DESCRIPTORS.map((descriptor) => descriptor.field);
void _settingFields;
