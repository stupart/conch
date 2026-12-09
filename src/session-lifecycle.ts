import { paneTarget } from "./tmux-binary.ts";
import { FOCUS_GUARD_LINES, focusedAction, focusSessionWindow, MAC_KEY_CODES, readTerminalTab, withUITransaction, type OsaRunner } from "./inject.ts";
import { runUICommand, type UICommandScope } from "./pasteboard.ts";
import { terminalTabLookup } from "./terminal-tab.ts";
import { processMatchesProvider, readProcessIdentity, sameProcessIdentity, type ProcessIdentity, type ProcessIdentityProbe } from "./process-identity.ts";
import { conchHome } from "./home.ts";
import { CODEX_ACCOUNT_ENV_REMOVE, codexAccountForLaunch, type CodexAccount } from "./codex-accounts.ts";
import { CLAUDE_ACCOUNT_ENV_REMOVE, claudeAccountForLaunch, requireClaudeAccount, type ClaudeAccount } from "./claude-accounts.ts";
import {
  claudeSignInForLaunch,
  readSessionSignIns,
  setupTokenCommand,
  signInForStart,
  signInShellPrefix,
  signInStartUsage,
  signInTokenRedirect,
  SIGN_IN_LAUNCH_ENV,
  type ClaudeSessionSignIn,
} from "./claude-session-sign-ins.ts";
import { statSync } from "node:fs";
import {
  adapterFor,
  BYPASS_OPTION,
  claudeInputBoxText,
  shellQuote,
  type AgentAdapter,
  type SessionBackend,
} from "./agent-adapter.ts";
import { ensureHelpSession, helpSessionDir } from "./help-session.ts";
import { CHIEF_LAUNCH_FLAGS, chiefInstructionsPath, chiefLaunchArgs, chiefSessionDir, ensureChiefSession, isChiefFolder } from "./chief-session.ts";
import type { SessionInfo } from "./sessions.ts";
import { acceptBackgroundTrust, managedBackgroundSession, startBackgroundProcess, type BackgroundTrustOutcome } from "./background-sessions.ts";
import { probeCommand } from "./probe.ts";
import { sessionBrowserAssignments } from "./browser-open.ts";
import { sendRefusal } from "./claude-limit-menu.ts";
import { stillRunningReason, stopTasksKeptMessage, stopTasksMessage, stopTasksSignature, type StopTasksQuestion } from "./exit-screen.ts";

export type { SessionBackend };

export interface StartSessionRequest {
  backend: SessionBackend;
  host?: "terminal" | "background";
  /** A registered local Claude profile, never an arbitrary environment override. */
  claudeAccountId?: string;
  /**
   * Which Claude subscription this one session signs in as (claude-session-sign-ins.ts): a sign-in's id, in the Default
   * profile only. The launched shell reads its token from the Keychain itself (`signInShellPrefix`), so this id is all
   * the request, the command and anything that records them ever hold. Absent: Default's own, rotating login.
   */
  claudeSignInId?: string;
  codexAccountId?: string;
  /** Explicit local conversation handoff; credentials stay in their own profile. */
  claudeSourceAccountId?: string;
  /**
   * A Claude profile folder that isn't one of conch's accounts: the CLAUDE_CONFIG_DIR of the agent that ran
   * `conch start --resume`, when its conversation is there (resume-account.ts). Set by the CLI, never accepted from a
   * wire request.
   */
  claudeConfigDir?: string;
  /** Daemon-owned snapshot, never accepted from a wire request. */
  claudeHandoff?: { transcriptPath: string; sessionId: string };
  resumeSessionId?: string;
  /**
   * Fork `resumeSessionId` with the agent's own fork command (`forkArgs`: Codex's `codex fork <id>`) rather than resume
   * it. Built by the daemon for a fork (session-fork.ts), never accepted from a wire request.
   */
  fork?: true;
  /** Claude cloud session to open as a new local copy, never a live join. */
  teleportSessionId?: string;
  cwd?: string;
  /**
   * Start without permission prompts: `--dangerously-skip-permissions` for
   * Claude Code, `--dangerously-bypass-approvals-and-sandbox` for Codex.
   *
   * Off unless asked for. conch ships to other people, and a tool that
   * silently removes every confirmation from sessions it starts is not a
   * default anyone should inherit — it has to be a thing you turned on.
   */
  bypassPermissions?: boolean;
  /**
   * Tell Codex it trusts this directory for THIS launch.
   *
   * Codex otherwise stops on a full-screen prompt before doing anything, and a
   * session held there never starts and never registers. Passed as a config
   * override rather than written to `config.toml`: the person answered a
   * question about one session, not about every future one, and conch should
   * not quietly edit their configuration to make a launch succeed.
   */
  trustFolder?: boolean;
  /**
   * With `trustFolder`: the top-level of the linked git worktree the launch's folder (then its canonical path) is in,
   * whose repository's main checkout the agent already trusts, trusted for this launch too when it isn't that folder
   * itself (control-server.ts `startFolderTrust`). Daemon-owned, never accepted from a wire request.
   */
  trustedWorktree?: string;
  /**
   * conch's own hooks, trusted for this launch only, so a background session doesn't stop on the agent's hook review
   * with nobody there to answer it: Codex's `hooks.state={…}` (`codexHookReview`), on its command line by the row's
   * `hookTrustArgs`. Daemon-owned, never accepted from a wire request: built from what the agent itself reports, just
   * before the launch.
   */
  hookTrust?: string;
  /**
   * Resume into the Codex app-server that already holds this conversation's writer lock, rather than with a private
   * server of its own (`terminalFlags`): a private one can't open a thread another process writes. The window joins it
   * there, and its `resume <id>` is what credits it to that window (codex-terminal-sessions.ts). Daemon-owned, never
   * accepted from a wire request: read from the lock just before the launch.
   */
  sharedServer?: true;
  /**
   * Per-session choices from the agent's own `--help` (C1), keyed by the
   * adapter row's `startOptions[].name`. Refused unless every key is in the
   * table and every value fits its kind; `bypass-permissions` here overrides
   * the persisted default the sheets seed their toggle from.
   */
  options?: Record<string, string | boolean>;
  /**
   * The new session's first message, typed as the agent's own positional argument (`claude "<prompt>"`, `codex
   * "<prompt>"`), so it starts working on it at once. The skills library's Try (skill-install.ts) asks a session to show
   * what a skill does this way. Only for a new conversation: a resumed one has its own (`startPromptError`).
   */
  prompt?: string;
  /**
   * The daemon's own first message, where `prompt` is a client's: a fix session's brief (failure-tickets.ts), which
   * runs to several lines. Built by the daemon, never accepted from a wire request, and only for a new conversation,
   * where the last argument is the prompt. A start carries one or the other.
   */
  initialPrompt?: string;
}

/** The longest first message a start carries: a short ask, not a document. */
export const START_PROMPT_MAX = 2_000;

/**
 * Why a start's first message is refused, or undefined. One printable line, no longer than `START_PROMPT_MAX`, never
 * starting with "-" (it is a positional argument, and both agents would read that as a flag), and only for a new
 * conversation: a resume, a fork or a teleport already has one.
 */
export function startPromptError(request: Pick<StartSessionRequest, "prompt" | "resumeSessionId" | "teleportSessionId">): string | undefined {
  if (request.prompt === undefined) return;
  if (typeof request.prompt !== "string" || !request.prompt.trim()) return "prompt must be a non-empty string";
  if (request.prompt.length > START_PROMPT_MAX) return `prompt cannot exceed ${START_PROMPT_MAX} characters`;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(request.prompt)) return "prompt must be one line without control characters";
  if (request.prompt.trim().startsWith("-")) return "prompt cannot start with -";
  if (request.resumeSessionId !== undefined || request.teleportSessionId !== undefined) {
    return "a first message is only for a new conversation, not a resume or a teleport";
  }
}

export interface SessionLifecycleProcess {
  exited: Promise<number>;
  stdout?: ReadableStream<Uint8Array> | null;
  stderr?: ReadableStream<Uint8Array> | null;
  /** Cancels only the short-lived automation helper, never the agent pid. */
  cancel(): void;
}

export interface SessionLifecycleDependencies {
  spawn?(argv: string[]): SessionLifecycleProcess;
  ttyForPid?(pid: number): Promise<string>;
  processIdentity?: ProcessIdentityProbe;
  expectedIdentity?: ProcessIdentity;
  backend?: SessionBackend;
  pidIsAlive?(pid: number): Promise<boolean>;
  which?(executable: string): string | null;
  isDirectory?(path: string): boolean;
  sleep?(ms: number): Promise<void>;
  automationTimeoutMs?: number;
  /**
   * Whose UI children these are. A helper that never exits seals its scope until it does, so a test standing in
   * a wedged one keeps that to itself: in the process-wide scope it held every later real send in the same run
   * at "input is suspended" (2026-10-03).
   */
  uiScope?: UICommandScope;
  exitPollAttempts?: number;
  exitPollIntervalMs?: number;
  backgroundSession?: typeof managedBackgroundSession;
  probe?: typeof probeCommand;
  /**
   * What a closing session's screen shows now: its background pane, or its Terminal tab. A test standing in for Terminal
   * (`spawn`) reads nothing it didn't say is there.
   */
  readScreen?(at: { pane: string } | { tty: string }): Promise<string | null>;
  /** An agent's close without --force: a session with background tasks is left running, its question answered "stay". */
  keepTasks?: boolean;
  /** The person pressed Restart rather than Close: the words that ask them to press it again say which. */
  restart?: boolean;
}

/** Extra launch constraints for a cloud id passed as a CLI option's value. */
export function teleportRequestError(request: StartSessionRequest): string | undefined {
  if (request.teleportSessionId === undefined) return;
  const adapter = adapterFor(request.backend);
  if (!adapter.teleportArgs) return `${adapter.displayName} has no teleport`;
  if (request.resumeSessionId !== undefined) return "resumeSessionId and teleportSessionId are mutually exclusive";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(request.teleportSessionId.trim())) {
    return "teleport session id must contain only letters, numbers, underscores or hyphens, and start with a letter or number";
  }
  if (!request.cwd?.trim()) return "cwd is required for teleport";
  if (!request.cwd.trim().startsWith("/")) return "cwd must be an absolute path";
}

/** A free-form start value: a model alias or name, a profile name. Never a shell word. */
const START_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;

/**
 * Refuses an `options` key the agent's table does not list, or a value not
 * shaped as its entry says, quoting the CLI's own help. Nothing reaches the
 * command line unvalidated: the daemon's validator and the direct launchers
 * (CLI, help session) all ask here.
 */
export function startOptionsError(
  request: Pick<StartSessionRequest, "backend" | "resumeSessionId" | "bypassPermissions"> & { options?: unknown },
): string | undefined {
  const { options } = request;
  if (options === undefined) return;
  const adapter = adapterFor(request.backend);
  if (typeof options !== "object" || options === null || Array.isArray(options)) return "options must be an object";
  for (const [name, value] of Object.entries(options as Record<string, unknown>)) {
    const entry = adapter.startOptions.find((option) => option.name === name);
    if (!entry) {
      const offered = adapter.startOptions.map((option) => option.name).join(", ");
      return `${adapter.displayName} has no start option "${name}" (it offers ${offered})`;
    }
    if (entry.kind === "bool") {
      if (typeof value !== "boolean") return `${entry.flag} is on or off — ${entry.help}`;
    } else if (typeof value !== "string") {
      return `${entry.flag} takes a value — ${entry.help}`;
    } else if (entry.kind === "enum" && !entry.choices?.includes(value)) {
      return `${entry.flag}: ${JSON.stringify(value)} is not one of ${entry.choices?.join(", ")} — ${entry.help}`;
    } else if (entry.kind === "string" && !START_VALUE.test(value)) {
      return `${entry.flag} must be letters, digits, dots, underscores, colons, brackets or hyphens, starting with a letter or number — ${entry.help}`;
    }
    if (entry.resumeOnly && !request.resumeSessionId?.trim()) return `${entry.flag} applies only to a resume — ${entry.help}`;
  }
  return conflictingOptionsError(adapter, options as Record<string, unknown>, request.bypassPermissions);
}

/**
 * The pairs the agent's own CLI refuses (`conflictsWith`).
 *
 * Codex exits 2 on `--dangerously-bypass-approvals-and-sandbox` together with
 * `--sandbox` or `--ask-for-approval`, and a launch that dies that way leaves a
 * usage dump in a Terminal window and a session that never registers — the same
 * shape as a hang. Refusing here says which two, and what to do about it,
 * before anything is launched.
 *
 * The bypass flag can also come from the persisted `bypass-permissions`
 * setting rather than this request's options, which is how the conflict reached
 * a real command line: the sheet sent a sandbox choice and the daemon added the
 * flag underneath it.
 */
function conflictingOptionsError(
  adapter: AgentAdapter,
  options: Record<string, unknown>,
  bypassDefault: boolean | undefined,
): string | undefined {
  for (const entry of adapter.startOptions) {
    if (!entry.conflictsWith) continue;
    const chosen = options[entry.name];
    const on = chosen === true
      || (entry.name === BYPASS_OPTION && chosen === undefined && bypassDefault === true);
    if (!on) continue;
    for (const name of entry.conflictsWith) {
      const other = adapter.startOptions.find((option) => option.name === name);
      if (!other || options[name] === undefined || options[name] === false) continue;
      return `${entry.flag} cannot be used with ${other.flag}: ${adapter.executable} refuses both at once,`
        + ` and ${entry.flag} already covers it. Leave ${other.name} unset, or turn ${entry.name} off.`;
    }
  }
}

/** Table order, after the agent's own arguments. The bypass entry is rendered where its flag was verified, not here. */
function renderStartOptions(adapter: AgentAdapter, options: StartSessionRequest["options"]): string {
  if (!options) return "";
  let rendered = "";
  for (const entry of adapter.startOptions) {
    const value = options[entry.name];
    if (entry.name === BYPASS_OPTION || value === undefined || value === false) continue;
    rendered += entry.configKey
      ? ` ${entry.flag} ${shellQuote(`${entry.configKey}="${String(value)}"`)}`
      : entry.kind === "bool" ? ` ${entry.flag}` : ` ${entry.flag} ${shellQuote(String(value))}`;
  }
  return rendered;
}

/** `conch start --help`: the chosen agent's table, one option per entry, in the CLI's own words. */
export function startUsage(adapter: AgentAdapter): string {
  const lines = adapter.startOptions.map((entry) => {
    const spelling = entry.kind === "bool"
      ? `--${entry.name} | --no-${entry.name}`
      : entry.kind === "enum"
      ? `--${entry.name} <${entry.choices?.join("|")}>`
      : `--${entry.name} <value>`;
    return `  ${spelling}${entry.resumeOnly ? "  (with --resume)" : ""}\n      ${entry.help}`;
  });
  const signIn = signInStartUsage(adapter.backend);
  return `usage: conch start [claude|codex] [--cwd <dir>] [--account <id>]${signIn?.synopsis ?? ""} [--terminal | --background] [--resume <id> | --teleport <id>] [options]\n`
    + (signIn ? `${signIn.help}\n` : "")
    + `${adapter.displayName} options:\n${lines.join("\n")}`;
}

/**
 * `conch start`'s arguments, parsed against the chosen agent's table. Throws with that agent's usage.
 *
 * `--sign-in` names one of conch's Claude sign-ins, by its name in any case or its id (`resolveSessionSignIn`), read from
 * `signIns`; the request holds only its id, as the Mac's sheet sends it (2026-11-10, the user, choosing which account a
 * session runs on). One that isn't there is refused with the ones that are.
 */
export function startRequestFromArgv(args: string[], signIns: () => readonly ClaudeSessionSignIn[] = readSessionSignIns): StartSessionRequest {
  const named = args[0] === "claude" || args[0] === "codex";
  const backend: SessionBackend = args[0] === "codex" ? "codex" : "claude";
  const rest = named ? args.slice(1) : args;
  const adapter = adapterFor(backend);
  const request: StartSessionRequest = { backend };
  const options: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg === "--background" || arg === "--terminal") {
      request.host = arg === "--background" ? "background" : "terminal";
      continue;
    }
    if (arg === "--sign-in") {
      const value = rest[++i];
      if (value === undefined || !value.trim()) throw new Error(`--sign-in needs a sign-in's name or id\n${startUsage(adapter)}`);
      request.claudeSignInId = signInForStart(backend, value, signIns).id;
      continue;
    }
    const fixed = arg === "--account" ? `${backend}AccountId` as const : arg === "--cwd" ? "cwd" : arg === "--resume" ? "resumeSessionId" : arg === "--teleport" ? "teleportSessionId" : null;
    if (fixed) {
      const value = rest[++i];
      if (value === undefined) throw new Error(`${arg} needs a value\n${startUsage(adapter)}`);
      request[fixed] = value;
      continue;
    }
    const negated = arg.startsWith("--no-");
    const entry = arg.startsWith("--")
      ? adapter.startOptions.find((option) => option.name === arg.slice(negated ? 5 : 2))
      : undefined;
    if (!entry || (negated && entry.kind !== "bool")) throw new Error(`unknown argument ${arg}\n${startUsage(adapter)}`);
    if (entry.kind === "bool") {
      options[entry.name] = !negated;
    } else {
      const value = rest[++i];
      if (value === undefined) throw new Error(`${entry.flag} needs a value — ${entry.help}`);
      options[entry.name] = value;
    }
  }
  if (Object.keys(options).length > 0) request.options = options;
  const error = teleportRequestError(request) ?? startOptionsError(request);
  if (error) throw new Error(error);
  return request;
}

/**
 * The folder a start runs in: the one it names, or the Mac's home when it names none. Help names conch's own by
 * the time it gets here (`help: true` becomes that `cwd` in settings.ts). The daemon's trust question
 * (control-server.ts) and every launch below read it here, so the folder asked about is the folder run in.
 *
 * 2026-10-05: the user reported that a new background session on a Claude account didn't start, and the sheet didn't
 * close. The phone sends no folder when its field is blank; the gate only asked when one was named, so it asked
 * nothing, the launch defaulted to home with no answer to give, and Claude sat on its trust prompt there while the
 * sheet waited for a session that could not check in.
 */
export function sessionFolder(request: Pick<StartSessionRequest, "cwd">): string {
  return request.cwd?.trim() || conchHome();
}

/**
 * Claude Code's own switch for "This session belongs to another account" (claude-limit-menu.ts), which stops a running
 * session when the login under it moves to another account. claude-swap 1.5's docs give it from Claude Code 2.1.337, in
 * the shell's environment or ~/.claude/settings.json's `env`.
 */
export const CLAUDE_ACCOUNT_DIALOG_OFF = "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1";
/** `claude-rotation`, as the daemon (or `conch start`) last set it. */
let rotatingLogin = false;
/** While on, the Claude sessions conch starts on Default's rotating login start with `CLAUDE_ACCOUNT_DIALOG_OFF`. */
export function launchOnRotatingLogin(on: boolean): void {
  rotatingLogin = on;
}

/** A Terminal-started agent replaces its shell, so leaving the agent also completes the tab cleanly. */
export function terminalSessionCommand(request: StartSessionRequest): string {
  if (request.claudeSourceAccountId !== undefined && !request.claudeHandoff) throw new Error("Account handoff must be prepared by the daemon");
  const error = teleportRequestError(request) ?? startOptionsError(request) ?? startPromptError(request);
  if (error) throw new Error(error);
  const cwd = sessionFolder(request);
  const adapter = adapterFor(request.backend);
  // A sign-in runs in Default, named or not, and drops whatever other credential the shell carries, as a second profile
  // does: an ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN there would win over it. Its own two are kept (`SIGN_IN_LAUNCH_ENV`).
  const signIn = claudeSignInForLaunch(request);
  const account = claudeAccountForLaunch(request) ?? (signIn ? requireClaudeAccount("default") : undefined);
  const codexAccount = codexAccountForLaunch(request);
  const profile = account ? claudeProfileCommandPrefix(account, signIn || request.claudeHandoff || request.host === "background" ? true : undefined,
    signIn ? SIGN_IN_LAUNCH_ENV : [])
    : request.claudeConfigDir ? claudeAccountCommandPrefix(request.claudeConfigDir, false)
    : codexAccount ? codexProfileCommandPrefix(codexAccount, request.host === "background" ? true : undefined) : "";
  // `open` and $BROWSER into conch's Workbench while `browser-open-in-conch` is on (browser-open.ts): after the
  // profile's own `env` options, or an `env` of their own.
  const browser = sessionBrowserAssignments(request.backend);
  // claude-swap moves Default's login under its running sessions while rotation is on (claude-rotation.ts), and each
  // would stop on Claude Code's account question until someone answered it. Never a sign-in's or a profile's session:
  // their login doesn't move.
  const rotating = rotatingLogin && request.backend === "claude" && !signIn && request.claudeConfigDir === undefined
    && (request.claudeAccountId ?? "default") === "default";
  const assignments = browser + (rotating ? `${CLAUDE_ACCOUNT_DIALOG_OFF} ` : "");
  const environment = assignments ? (profile || "env ") + assignments : profile;
  const resume = request.claudeHandoff?.transcriptPath ?? request.resumeSessionId?.trim();
  const teleport = request.teleportSessionId?.trim();
  const args = teleport && adapter.teleportArgs
    ? adapter.teleportArgs(shellQuote(teleport))
    : resume
    ? (request.fork && adapter.forkArgs ? adapter.forkArgs(shellQuote(resume)) : adapter.resumeArgs(shellQuote(resume)))
    : "";
  // The chief of staff's folder, however the launch came (its start, a restart, a resume from the sheet, a fork): its
  // instructions, by file (chief-session.ts `chiefLaunchArgs`); everything else as any launch. Claude Code refuses to
  // start without the file, which the daemon writes just before.
  const chief = request.backend === "claude" && isChiefFolder(cwd);
  // Before the subcommand's own arguments, not after: `codex resume <id>` takes
  // the id as a positional, and a global flag trailing it reads as a second one.
  // The request's own toggle, when it carries one, beats the persisted default.
  const bypass = (request.options?.[BYPASS_OPTION] ?? request.bypassPermissions)
    ? ` ${adapter.bypassPermissionsFlag}`
    : "";
  const chiefFlags = chief ? ` ${chiefLaunchArgs(chiefInstructionsPath()).map((arg) => /^--[a-z-]+$/.test(arg) ? arg : shellQuote(arg)).join(" ")}` : "";
  const trust = !request.trustFolder ? ""
    : adapter.trustFolderArgs(cwd) + (request.trustedWorktree && request.trustedWorktree !== cwd ? adapter.trustFolderArgs(request.trustedWorktree) : "");
  const hookTrust = request.hookTrust && adapter.hookTrustArgs ? adapter.hookTrustArgs(request.hookTrust) : "";
  const hostFlags = request.host === "background" ? adapter.backgroundFlags
    : request.sharedServer ? "" : adapter.terminalFlags;
  if (request.initialPrompt !== undefined && (resume || teleport || request.claudeHandoff)) {
    throw new Error("A first message is only given to a new conversation");
  }
  if (request.initialPrompt !== undefined && request.prompt !== undefined) {
    throw new Error("A start carries one first message, a client's or the daemon's");
  }
  // The token is read by the shell, after `cd` and before `exec`, and handed over on a descriptor at the end: never in
  // this text, tmux's arguments, a process's argv or Claude Code's environment.
  const token = signIn ? signInShellPrefix(signIn) : "";
  return `cd -- ${shellQuote(cwd)} && ${token}exec ${environment}${adapter.executable}${hostFlags}${bypass}${chiefFlags}${trust}${hookTrust}${args}`
    + renderStartOptions(adapter, request.options)
    + (request.claudeHandoff ? ` --session-id ${shellQuote(request.claudeHandoff.sessionId)}` : "")
    // Last, after every flag: both agents take their first message as the one positional argument.
    + (request.prompt ? ` ${shellQuote(request.prompt.trim())}` : "")
    + (request.initialPrompt ? ` ${shellQuote(request.initialPrompt)}` : "")
    + (signIn ? signInTokenRedirect() : "");
}

/**
 * Flags that pick WHICH conversation to open, not how to run it. A restart
 * always resumes the row's own id, so these are dropped quietly: carrying
 * `--fork-session` over would give the conversation a new id on every restart.
 * The value says whether the flag takes one (`--resume` only sometimes does).
 */
const CONVERSATION_SELECTORS: Record<SessionBackend, Record<string, "value" | "optional" | "none">> = {
  claude: { "--resume": "optional", "-r": "optional", "--continue": "none", "-c": "none", "--session-id": "value", "--fork-session": "none" },
  codex: { "--last": "none" },
};

/**
 * `-c` overrides conch puts on a background Codex launch itself (`backgroundFlags`, `hookTrust`), not the person's
 * choices: a relaunch builds its own again, so they are dropped quietly rather than reported as not carried over.
 */
const LAUNCH_OVERRIDES: Record<SessionBackend, ReadonlySet<string>> = {
  claude: new Set(),
  codex: new Set(["hooks.state", "check_for_update_on_startup"]),
};

/**
 * Switches conch puts on a launch itself, on either host (`backgroundFlags`, `terminalFlags`): a relaunch puts them back
 * as its own host needs, so they are dropped quietly too. Since 2026-11-12 a Terminal Codex session carries
 * `--no-daemon` as well, and each restart would otherwise report it came back "without --no-daemon".
 */
const LAUNCH_SWITCHES: Record<SessionBackend, ReadonlySet<string>> = {
  claude: new Set(),
  codex: new Set(["--no-daemon"]),
};

/**
 * How to bring back a session whose process is already gone (`registryProcessAlive`): its conversation, folder and
 * account, and the options a start from the sheet gets, persisted defaults included, since there is no command line
 * left to read its own from. Restart on one (2026-11-06) read the flags of whatever held its pid now, then had
 * its close refused for finding someone else's process.
 */
export function resumeRequest(
  session: Parameters<typeof restartRequest>[0],
): StartSessionRequest {
  const { request } = restartRequest(session, []);
  const { [BYPASS_OPTION]: _ranWith, ...options } = request.options ?? {};
  return { ...request, options };
}

/**
 * How to bring a live session back after closing it: the same agent, folder
 * and conversation, plus every flag on its command line that the start table
 * knows, each validated the way a start from the sheet is. Anything else that
 * looks like a flag comes back in `notCarriedOver` rather than being replayed:
 * conch only ever puts validated values on a command line.
 *
 * `args` is the process's command line after the executable, split on
 * whitespace (`ps -o args=`). ponytail: that loses quoting, which only matters
 * for values with spaces; no start-table value can contain one.
 */
export function restartRequest(
  session: Pick<SessionInfo, "sessionId" | "agentSessionId" | "backend" | "cwd" | "claudeAccountId" | "codexAccountId" | "claudeSignInId" | "claudeConfigDir">,
  args: readonly string[],
): { request: StartSessionRequest; notCarriedOver: string[] } {
  const backend = session.backend ?? "claude";
  const adapter = adapterFor(backend);
  const resumeSessionId = session.agentSessionId ?? session.sessionId;
  // The chief's launch flags are conch's to put on each launch in its folder (`terminalSessionCommand`), never carried
  // over, and so are its permissions: conch's bypass setting, as the daemon gives it then (daemon.ts `prepareChiefLaunch`).
  const chief = backend === "claude" && isChiefFolder(session.cwd);
  const profileFlags: Readonly<Record<string, boolean>> = chief ? { ...CHIEF_LAUNCH_FLAGS, [adapter.bypassPermissionsFlag]: false } : {};
  // Explicitly off unless the command line had it: the persisted default must
  // not switch permissions on (or off) for a session that ran the other way.
  const options: Record<string, string | boolean> = chief ? {} : { [BYPASS_OPTION]: false };
  const notCarriedOver: string[] = [];
  const selectors = CONVERSATION_SELECTORS[backend];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("-")) continue;
    const equals = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = equals > 0 ? token.slice(0, equals) : token;
    const inline = equals > 0 ? token.slice(equals + 1) : undefined;
    const next = args[index + 1];
    const takeNext = () => (inline === undefined && next !== undefined && !next.startsWith("-") ? (index += 1, next) : undefined);
    if (Object.hasOwn(profileFlags, flag)) {
      if (profileFlags[flag]) takeNext();
      continue;
    }
    const selector = selectors[flag];
    if (selector) {
      if (selector !== "none") takeNext();
      continue;
    }
    if (LAUNCH_SWITCHES[backend].has(flag)) continue;
    // A per-launch override the table sets (`-c model="gpt-6-luna"`) comes back as its row;
    // any other `-c` (the trust override, one a person typed) stays out, as before.
    if (flag === "-c" || flag === "--config") {
      const override = inline ?? takeNext() ?? "";
      const pair = /^([A-Za-z_][\w.]*)=(.*)$/.exec(override);
      if (pair && LAUNCH_OVERRIDES[backend].has(pair[1]!)) continue;
      const row = pair ? adapter.startOptions.find((option) => option.configKey === pair[1]) : undefined;
      const value = pair?.[2]?.replace(/^"(.*)"$/, "$1");
      if (row && value !== undefined && !startOptionsError({ backend, resumeSessionId, options: { [row.name]: value } })) {
        options[row.name] = value;
      } else {
        notCarriedOver.push(`${flag} ${override}`.trim().slice(0, 120));
      }
      continue;
    }
    const entry = adapter.startOptions.find((option) => option.flag === flag && !option.configKey);
    if (!entry) {
      notCarriedOver.push([token, takeNext()].filter(Boolean).join(" ").slice(0, 120));
      continue;
    }
    const value = entry.kind === "bool" ? true : inline ?? takeNext();
    if (value !== undefined && !startOptionsError({ backend, resumeSessionId, options: { [entry.name]: value } })) {
      options[entry.name] = value;
    } else {
      notCarriedOver.push(`${flag}${typeof value === "string" ? ` ${value}` : ""}`.slice(0, 120));
    }
  }
  return {
    request: { backend, resumeSessionId, ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(session.claudeAccountId ? { claudeAccountId: session.claudeAccountId } : {}),
      // Its sign-in too, so it comes back on the same account; one since removed refuses, never the rotating login.
      ...(session.claudeSignInId ? { claudeSignInId: session.claudeSignInId } : {}),
      ...(session.codexAccountId ? { codexAccountId: session.codexAccountId } : {}),
      // A claude-swap run's row has a folder and no conch account (claude-swap-runs.ts): it comes back in that folder,
      // signed in as that account, never in Default (2026-11-12).
      ...(session.claudeConfigDir && !session.claudeAccountId ? { claudeConfigDir: session.claudeConfigDir } : {}), options },
    notCarriedOver,
  };
}

/** A process's command line after the executable, split on whitespace; null when `ps` can't say. */
export async function readProcessArgs(pid: number): Promise<string[] | null> {
  const child = Bun.spawn(["ps", "-o", "args=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const output = await processText(child.stdout);
  if (await child.exited !== 0 || !output.trim()) return null;
  return output.trim().split(/\s+/).slice(1);
}

/** A background job id as Claude Code prints it (`5e5e5e13`): never a shell word, never an option. */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function checkedJobId(jobId: string): string {
  if (!JOB_ID.test(jobId)) {
    throw new Error("background job id must be letters, digits, underscores or hyphens, starting with a letter or digit");
  }
  return jobId;
}

/**
 * Opens a running background job in a terminal: `claude attach <jobId>` in the
 * job's folder. Its help: "Open the background session in this terminal. ←
 * returns to agent view, Ctrl+Z drops back to your shell. The session keeps
 * running either way." No `exec`, unlike a start: exec would leave no shell
 * for Ctrl+Z to drop back to.
 */
export function attachTerminalCommand(jobId: string, cwd?: string, accountId?: string): string {
  const account = accountId ? requireClaudeAccount(accountId) : undefined;
  const environment = account ? claudeProfileCommandPrefix(account) : "";
  return `cd -- ${shellQuote(cwd?.trim() || conchHome())} && ${environment}${adapterFor("claude").executable} attach ${shellQuote(checkedJobId(jobId))}`;
}

function defaultSpawn(argv: string[]): SessionLifecycleProcess {
  const controller = new AbortController();
  const process = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    signal: controller.signal,
  });
  return {
    exited: process.exited,
    stdout: process.stdout,
    stderr: process.stderr,
    cancel: () => controller.abort(),
  };
}

async function processText(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string> {
  return stream ? new Response(stream).text().catch(() => "") : "";
}

async function boundedExit(
  child: SessionLifecycleProcess,
  timeoutMs = 4_000,
  what = "Terminal automation",
): Promise<number> {
  const timeout = "timeout" as const;
  const result = await Promise.race([
    child.exited,
    Bun.sleep(timeoutMs).then(() => timeout),
  ]);
  if (result === timeout) {
    child.cancel();
    throw new Error(`${what} timed out`);
  }
  return result;
}

/** UI work shares the injector's child-exit seal as well as its transaction queue. */
/** A helper that timed out or failed is an error here, never a silent "not found". */
function checkedTerminalResult<T extends { text: string; stderr?: string; exitCode?: number; timedOut: boolean }>(result: T): T {
  if (result.timedOut) throw new Error("Terminal automation timed out");
  if ((result.exitCode ?? 0) !== 0) throw new Error((result.stderr ?? "").trim() || `Terminal returned ${result.exitCode}`);
  return result;
}

async function runTerminalAutomation(argv: string[], dependencies: SessionLifecycleDependencies) {
  return checkedTerminalResult(await runTerminalUI(argv, dependencies));
}

async function runTerminalUI(argv: string[], dependencies: SessionLifecycleDependencies) {
  const result = await runUICommand(argv, undefined, {
    timeoutMs: dependencies.automationTimeoutMs,
    scope: dependencies.uiScope,
    spawn: dependencies.spawn && ((args) => {
      const child = dependencies.spawn!(args);
      return {
        exited: child.exited,
        stdout: child.stdout ?? new Response("").body!,
        stderr: child.stderr ?? new Response("").body!,
        kill: () => child.cancel(),
      };
    }),
  });
  return result;
}

/**
 * Where a resume of a conversation a server already holds can go (the adapter's `conversationServer`: Codex's
 * app-server). A private server (`terminalFlags`, `backgroundFlags`) can't take its lock, and Codex stops the window on
 * "This conversation is open in another app. Close it there and press R to continue here." In Terminal the window joins
 * that server instead (`sharedServer`, `joined` naming it); in the background, where nobody would see that screen, the
 * resume is refused.
 *
 * One rule for both ways a session is started. `conch start` in a shell launches on its own, not through the daemon,
 * and on 2026-11-12 its `conch start codex --terminal --resume <id>` skipped the daemon's check and stopped on that
 * screen, while the same resume sent to the daemon joined the server and worked.
 */
export async function placeHeldResume(
  request: StartSessionRequest,
  options: { home?: string; holding?: AgentAdapter["conversationServer"] } = {},
): Promise<{ request: StartSessionRequest; joined?: number }> {
  const conversation = request.resumeSessionId?.trim();
  const holding = options.holding !== undefined ? options.holding : adapterFor(request.backend).conversationServer;
  if (!conversation || request.fork || request.sharedServer || !holding) return { request };
  const server = await holding(conversation, options.home ?? codexAccountForLaunch(request)?.configDir).catch(() => undefined);
  if (!server) return { request };
  if (request.host === "background") {
    throw new Error(`${adapterFor(request.backend).displayName}'s app-server (pid ${server}) already has this conversation open. `
      + "Resume it in Terminal, which joins it there, or fork it.");
  }
  return { request: { ...request, sharedServer: true }, joined: server };
}

/** Native Terminal prevents a launched agent from inheriting conch's tmux environment. */
export async function startTerminalSession(
  request: StartSessionRequest,
  dependencies: SessionLifecycleDependencies = {},
): Promise<{ tty?: string }> {
  const command = terminalSessionCommand(request);
  const tty = await withUITransaction(() => runInTerminal(command, adapterFor(request.backend).executable, request.cwd, dependencies));
  return tty ? { tty } : {};
}

/**
 * `trust`, when the person said yes to the folder in the app: how typing that yes into Claude's prompt went, once it
 * has. The start replies before then, so the caller watches it (daemon.ts `launchSession`) — dropped on the floor, a
 * yes that never landed left the session on its prompt with nothing in the log (2026-10-05).
 */
export async function startBackgroundSession(request: StartSessionRequest): Promise<{ backgroundId: string; trust?: Promise<BackgroundTrustOutcome> }> {
  const command = backgroundSessionCommand(request);
  if (!Bun.which(adapterFor(request.backend).executable)) throw new Error(`${request.backend} is not installed or is not on PATH`);
  const cwd = sessionFolder(request);
  if (cwd === helpSessionDir()) ensureHelpSession();
  if (cwd === chiefSessionDir()) ensureChiefSession();
  try { if (!statSync(cwd).isDirectory()) throw new Error(); }
  catch { throw new Error(`session directory does not exist: ${cwd}`); }
  const { name, pane } = await startBackgroundProcess(command, cwd);
  if (!request.trustFolder || !adapterFor(request.backend).trustTypedAtLaunch) return { backgroundId: name };
  return { backgroundId: name, trust: acceptBackgroundTrust(pane) };
}

/**
 * What a background start runs in conch's tmux, built by the one builder a Terminal start uses. A pre-existing tmux
 * server may carry another account's environment: the registered profile is named explicitly and provider overrides
 * cleared, a sign-in's token read by the pane's own shell as in Terminal.
 */
export function backgroundSessionCommand(request: StartSessionRequest): string {
  return terminalSessionCommand({ ...request, host: "background",
    [`${request.backend}AccountId`]: request.claudeAccountId ?? request.codexAccountId ?? "default" });
}

/** `keep`: credentials not to strip, because the launch sets them itself (a sign-in's, `SIGN_IN_LAUNCH_ENV`). */
export function claudeAccountCommandPrefix(configDir: string, isolate = true, keep: readonly string[] = []): string {
  return `env ${removedClaudeEnvironment(isolate, keep)}CLAUDE_CONFIG_DIR=${shellQuote(configDir)} `;
}

function removedClaudeEnvironment(isolate: boolean, keep: readonly string[]): string {
  return isolate ? CLAUDE_ACCOUNT_ENV_REMOVE.filter((key) => !keep.includes(key)).map((key) => `-u ${key}`).join(" ") + " " : "";
}

function claudeProfileCommandPrefix(account: ClaudeAccount, isolate = account.id !== "default", keep: readonly string[] = []): string {
  // An unset default must stay unset: explicitly setting ~/.claude can select
  // a different macOS Keychain entry. Additional profiles always name a root.
  if (account.id === "default" && process.env.CLAUDE_CONFIG_DIR === undefined) return `env ${removedClaudeEnvironment(isolate, keep)}-u CLAUDE_CONFIG_DIR `;
  return claudeAccountCommandPrefix(account.configDir, isolate, keep);
}

/** Authentication stays in Anthropic's own CLI and browser flow. */
export async function startClaudeAccountLogin(account: ClaudeAccount, dependencies: SessionLifecycleDependencies = {}): Promise<void> {
  await withUITransaction(() => runInTerminal(
    `exec ${claudeProfileCommandPrefix(account)}claude auth login --claudeai`, "claude", undefined, dependencies,
  ));
}

/**
 * "Add a sign-in", step one (claude-session-sign-ins.ts): Terminal running `claude setup-token` in `configDir`, a
 * throwaway folder, with no credential from the shell, so neither Default's login nor the rotation's can change. It is
 * Anthropic's own browser sign-in; the token it prints is pasted into conch's sheet by hand.
 */
export async function startClaudeSetupToken(configDir: string, dependencies: SessionLifecycleDependencies = {}): Promise<void> {
  await withUITransaction(() => runInTerminal(
    setupTokenCommand(configDir, claudeAccountCommandPrefix(configDir)), "claude", undefined, dependencies,
  ));
}

/** Claude Code's trust screen, as 2.1.280 shows it: "❯ No, exit" first and highlighted. */
const CLAUDE_TRUST_YES = "Yes, I trust this folder";

/**
 * Answer Claude Code's "trust this folder?" in the Terminal tab conch just opened, once you
 * have said yes in the app. Unlike Codex, Claude takes no such answer at launch, so it is
 * typed: Down, then Return (measured on 2.1.280; Claude records the trust itself). Only
 * while the screen shows exactly that menu with "No, exit" highlighted; anything else is
 * left to you.
 */
export async function acceptClaudeTrust(
  tty: string,
  dependencies: {
    read?: (tty: string) => Promise<string | null>;
    press?: (tty: string) => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
    waitMs?: number;
  } = {},
): Promise<"accepted" | "not-asked" | "failed"> {
  const read = dependencies.read ?? readTerminalTab;
  const press = dependencies.press ?? pressTrustKeys;
  const sleep = dependencies.sleep ?? Bun.sleep;
  // A login shell and a cold agent take a few seconds before the screen appears; a resume, or a Mac under load,
  // far longer. 60 s, as for a background session (`acceptBackgroundTrust`): a tab that can't be read is looked at
  // again, never taken as an answer, and what came of it is logged and, if it failed, filed (daemon.ts, 2026-10-05).
  for (let waited = 0; waited < (dependencies.waitMs ?? 60_000); waited += 400) {
    await sleep(400);
    const screen = await read(tty);
    if (screen === null) continue;
    // Claude Code's account question (claude-limit-menu.ts), where Return and Escape exit: no key of conch's goes there.
    if (sendRefusal(screen, true)) return "not-asked";
    if (!screen.includes(CLAUDE_TRUST_YES)) {
      // The agent's own input box: it started without asking.
      if (claudeInputBoxText(screen) !== null) return "not-asked";
      continue;
    }
    if (!/❯\s*No, exit/.test(screen) || !(await press(tty))) return "failed";
    for (let check = 0; check < 10; check += 1) {
      await sleep(300);
      const after = await read(tty);
      if (after !== null && !after.includes(CLAUDE_TRUST_YES)) return "accepted";
    }
    return "failed";
  }
  return "failed";
}

/** Down, then Return, into the tab on this tty, each behind the focus guard. */
function pressTrustKeys(tty: string): Promise<boolean> {
  return withUITransaction(async () => {
    const focused = await focusSessionWindow(tty, runOsaLines);
    if (focused.timedOut || (focused.exitCode ?? 0) !== 0 || focused.text.trim() !== "ok") return false;
    await Bun.sleep(200);
    const pressed = await focusedAction(tty, runOsaLines, [
      'tell application "System Events" to key code 125',
      "delay 0.25",
      ...FOCUS_GUARD_LINES,
      'tell application "System Events" to key code 36',
    ]);
    return !pressed.timedOut && (pressed.exitCode ?? 0) === 0 && pressed.text.trim() === "ok";
  });
}

const runOsaLines: OsaRunner = (lines, argv = []) => runUICommand(
  ["osascript", ...lines.flatMap((line) => ["-e", line]), ...(argv.length ? ["--", ...argv] : [])],
);

/**
 * "Open in Terminal" for a background job no window is attached to: a new
 * Terminal window running `attachTerminalCommand`, through the same door a
 * start or resume uses.
 */
export async function attachTerminalSession(
  jobId: string,
  cwd: string | undefined,
  dependencies: SessionLifecycleDependencies = {},
  accountId?: string,
): Promise<void> {
  const command = attachTerminalCommand(jobId, cwd, accountId);
  await withUITransaction(() => runInTerminal(command, adapterFor("claude").executable, cwd, dependencies));
}

async function runInTerminal(
  command: string,
  executable: string,
  requestedCwd: string | undefined,
  dependencies: SessionLifecycleDependencies,
): Promise<string | undefined> {
  const which = dependencies.which ?? ((name: string) => Bun.which(name));
  if (!which(executable)) throw new Error(`${executable} is not installed or is not on PATH`);
  const cwd = sessionFolder({ cwd: requestedCwd });
  // The help session's folder is conch's to create, and this is the one door
  // every launch goes through (CLI, the app's sheet via the daemon, the TUI).
  if (cwd === helpSessionDir()) ensureHelpSession();
  if (cwd === chiefSessionDir()) ensureChiefSession();
  const isDirectory = dependencies.isDirectory ?? ((path: string) => statSync(path).isDirectory());
  try {
    if (!isDirectory(cwd)) throw new Error();
  } catch {
    throw new Error(`session directory does not exist: ${cwd}`);
  }
  const opened = await runTerminalAutomation([
    "osascript",
    "-e", "on run argv",
    "-e", 'tell application "Terminal"',
    "-e", "activate",
    "-e", "set newTab to do script (item 1 of argv)",
    // The tab it opened, so what it asks can be read (and a trust prompt answered).
    "-e", "return tty of newTab",
    "-e", "end tell",
    "-e", "end run",
    "--",
    command,
  ], dependencies);
  const tty = /^\/dev\/(ttys?\d+)$/.exec(opened.text.trim())?.[1];
  return tty;
}

/**
 * `conch help-session`: Claude Code in conch's own folder. Launched directly
 * rather than through the daemon's socket because a daemon that is down is the
 * most likely reason someone wants help. Returns the folder it opened.
 */
export async function startHelpSession(
  request: Pick<StartSessionRequest, "bypassPermissions"> = {},
  dependencies: SessionLifecycleDependencies = {},
): Promise<string> {
  const cwd = helpSessionDir();
  await startTerminalSession({ backend: "claude", cwd, ...request }, dependencies);
  return cwd;
}

export async function defaultTtyForPid(pid: number): Promise<string> {
  const child = Bun.spawn(["ps", "-o", "tty=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = processText(child.stdout);
  if (await child.exited !== 0) return "";
  return (await output).trim();
}

async function defaultPidIsAlive(pid: number): Promise<boolean> {
  const child = Bun.spawn(["ps", "-p", String(pid), "-o", "pid="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = processText(child.stdout);
  return await child.exited === 0 && Boolean((await output).trim());
}

/**
 * What a close gives each of its two Terminal scripts, the raise and the Ctrl-D presses, unless a test sets
 * `automationTimeoutMs`. Injection keeps `runUICommand`'s 4 s.
 *
 * 2026-10-05, 32 sessions open: closing one whose transcript was 41 MB failed "Terminal automation timed out" at
 * 4 s. The session was still running 70 s later and left once the user went to its tab by hand. A raise normally
 * takes 350–400 ms, so 4 s only ran out on a busy Terminal or a heavy session, which is when people close one.
 */
const CLOSE_AUTOMATION_TIMEOUT_MS = 10_000;

/**
 * How long a close waits for the agent's pid to leave after Ctrl-D (or after `claude stop`). 2026-10-05: a close
 * reported "did not exit cleanly" after 4 s, and an injection 30 s later found that pid gone: it had left, slowly.
 * The Mac and phone wait longer than a close can take (`sessionCloseTimeout`, `injectTimeoutFor`).
 */
const CLOSE_EXIT_WAIT_MS = 15_000;
const EXIT_POLL_INTERVAL_MS = 100;
/** Between raising the tab and pressing Ctrl-D, as injection waits for a raise to settle. */
const RAISE_SETTLE_MS = 300;
/**
 * The longest one look at a closing session's screen may take: before the keys, and once the exit wait has run out.
 * A tmux capture takes milliseconds; a Terminal tab on a Mac this busy is a screen that couldn't be read, which a close
 * says, rather than one more wait in front of the reply.
 */
const SCREEN_LOOK_MS = 2_000;
/** After Escape, before the screen is believed: long enough for Claude Code to draw what Escape took it back to. */
const ESCAPE_SETTLE_MS = 400;
/** How often the exit wait looks at the screen for a question Claude Code asked instead of leaving. */
const SCREEN_WATCH_MS = 1_000;
/** Between two keys of one press, as Claude Code's "press again" takes a second Ctrl-D within its 800 ms. */
const EXIT_KEY_GAP_MS = 150;

/**
 * The longest a Terminal close's own timed steps can run: the raise, the settle, the presses, the exit wait, and a look
 * at the screen either side of them. Every key a close presses shares the one presses budget, Escape and whatever it
 * leads to included, and the exit wait's own looks stop short of its end.
 * Whatever waits on a close's reply (the Mac app, the phone bridge) has to wait longer than this, with room for the
 * lookups before it (two tmux servers' panes at up to 2 s each, a `ps`), or it reports a close that worked as failed.
 */
export const CLOSE_TIMED_STEPS_MS = CLOSE_AUTOMATION_TIMEOUT_MS + RAISE_SETTLE_MS + CLOSE_AUTOMATION_TIMEOUT_MS + CLOSE_EXIT_WAIT_MS
  + 2 * SCREEN_LOOK_MS;

/** "10 s", or "5 ms" for a test's short budget. */
function duration(ms: number): string {
  return ms >= 1_000 ? `${Math.round(ms / 1_000)} s` : `${ms} ms`;
}

/** A key a close presses, by tmux's name for it. */
type ExitKey = "C-d" | "C-c" | "Escape" | "Enter";

/** What a message calls each key. */
const EXIT_KEY_NAMES: Readonly<Record<ExitKey, string>> = { "C-d": "Ctrl-D", "C-c": "Ctrl-C", Escape: "Escape", Enter: "Return" };

/** The same keys in a raised Terminal tab, as System Events presses them. */
const TERMINAL_EXIT_KEYS: Readonly<Record<ExitKey, string>> = {
  "C-d": 'tell application "System Events" to keystroke "d" using control down',
  "C-c": 'tell application "System Events" to keystroke "c" using control down',
  Escape: `tell application "System Events" to key code ${MAC_KEY_CODES.Escape}`,
  Enter: `tell application "System Events" to key code ${MAC_KEY_CODES.Enter}`,
};

/**
 * What the presses step leaves the exit wait to judge: the tab they went to (none for a background session's pane),
 * whether osascript was stopped before it said the keys went, how the session was asked to leave, and a way to look at
 * its screen again.
 */
interface ExitKeysSent {
  tty?: string;
  pressTimedOut?: boolean;
  /** The last key pressed: Ctrl-D; Ctrl-C, twice, where the screen says that quits; Return on "Exit and stop tasks"; or
   * the Escape before any of them, when Terminal didn't say it went. */
  left: ExitKey;
  look(): Promise<string | null>;
  /** More keys into the same place: the answer to a question the exit raised. */
  press(keys: readonly ExitKey[]): Promise<boolean>;
}

/** A close that found background tasks and left them running, as its caller asked (`keepTasks`). */
export class BackgroundTasksKept extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackgroundTasksKept";
  }
}

/**
 * The stop-tasks questions closes have put to the person, by the session process they were asked in: what each named.
 * A close that finds the same question still on that screen is the person's answer to it, given by pressing Close again
 * after reading it. A question the screen shows that no close has put to them is put first, and nothing is pressed: in a
 * background pane nobody watches, the work it would stop may be the reason the session is still open.
 */
const stopTasksAsked = new Map<string, string>();

function askedKey(pid: number, dependencies: SessionLifecycleDependencies): string {
  return `${pid}@${dependencies.expectedIdentity?.birth ?? ""}`;
}

/** Put a stop-tasks question to the person: remembered, so the next close of the same session can answer it. */
function askToStopTasks(pid: number, question: StopTasksQuestion, dependencies: SessionLifecycleDependencies): Error {
  stopTasksAsked.set(askedKey(pid, dependencies), stopTasksSignature(question));
  return new Error(stopTasksMessage(question, dependencies.restart));
}

/** Where a close reads a session's screen: injected, nothing under a stand-in Terminal, else the pane or the tab. */
function screenReader(dependencies: SessionLifecycleDependencies): (at: { pane: string } | { tty: string }) => Promise<string | null> {
  if (dependencies.readScreen) return (at) => dependencies.readScreen!(at);
  if (dependencies.spawn) return async () => null;
  return async (at) => {
    if ("tty" in at) return readTerminalTab(at.tty, terminalOsa({ ...dependencies, automationTimeoutMs: SCREEN_LOOK_MS }));
    const target = paneTarget(at.pane);
    if (!target) return null;
    return (dependencies.probe ?? probeCommand)([...target.tmux, "capture-pane", "-p", "-t", target.pane], [0], SCREEN_LOOK_MS);
  };
}

/**
 * Ctrl-D asks the CLI to leave through its normal EOF path; no signal is sent
 * to the agent. Once that pid is confirmed gone, its Terminal tab is closed
 * and conch is brought forward — see `closeSessionTabAndReturn`.
 *
 * Three steps, and only the first and last hold the UI transaction: the raise and the presses; then the wait for
 * the pid, which can take seconds on a heavy session and touches no window, so injections and sends to other
 * sessions go ahead meanwhile; then the tab close, queued as its own transaction once the pid is gone. The reply
 * does not wait for that last one: the session has closed by then, and a queue of other UI work must not turn into
 * a client giving up on a close that worked.
 *
 * Where the screen can be read, the wait watches it too. Claude Code answers Ctrl-D with a question when an exit would
 * stop background work, within a second; that question goes back to the person then, not after 15 s, and the session
 * is left on it for the next close to answer (`sendExitKeys`).
 */
export async function closeTerminalSession(
  pid: number,
  dependencies: SessionLifecycleDependencies = {},
): Promise<void> {
  const sent = await withUITransaction(() => sendExitKeys(pid, dependencies));
  const { exitBlocker, inputBoxText } = adapterFor(dependencies.backend);
  // Not once it has been answered: the question can stay drawn for a moment after Return, while the tasks stop.
  // An agent's unforced close (`keepTasks`): the question its Ctrl-D raised is answered with Escape, its own "cancel",
  // so the session stays as it was and nobody finds it sitting on a question later.
  const asked = async (shown: StopTasksQuestion): Promise<Error> => {
    if (!dependencies.keepTasks) return askToStopTasks(pid, shown, dependencies);
    // Said as it went: a key Terminal didn't take (it was slow, or another window came forward) leaves the question up.
    const answered = await withUITransaction(() => sent.press(["Escape"])).then((timedOut) => !timedOut, () => false);
    return new BackgroundTasksKept(stopTasksKeptMessage(shown, answered ? "stayed" : "unanswered"));
  };
  const watch = exitBlocker && sent.left !== "Enter" ? async () => {
    const shown = exitBlocker(await sent.look() ?? "");
    if (shown?.kind === "stop-tasks") throw await asked(shown);
  } : undefined;
  if (!(await waitForExit(pid, dependencies, watch))) {
    const screen = await sent.look();
    const shown = screen === null ? null : exitBlocker?.(screen) ?? null;
    if (shown?.kind === "stop-tasks") throw await asked(shown);
    // The tab stays open on purpose: whatever the process is still doing is on it, for you to look at.
    const key = EXIT_KEY_NAMES[sent.left];
    if (sent.pressTimedOut) throw new Error(`Terminal was slow to take ${key}, and the session is still running. Check its Terminal tab.`);
    const pressed = sent.left === "Enter" ? `"Exit and stop tasks" was chosen`
      : sent.left === "C-c" ? "Ctrl-C was pressed twice, as its screen says to quit" : `${key} was sent`;
    const box = screen !== null && sent.left === "C-d" ? inputBoxText?.(screen) ?? null : null;
    throw new Error(`${pressed}, but the ${sent.tty ? "" : "background "}session is still running after ${duration(exitWait(dependencies).totalMs)}. `
      + stillRunningReason(screen, shown, box) + (sent.tty ? " Check its Terminal tab." : ""));
  }
  stopTasksAsked.delete(askedKey(pid, dependencies));
  if (sent.tty) {
    const { tty } = sent;
    void withUITransaction(() => closeSessionTabAndReturn(tty, terminalOsa(dependencies))).catch(() => {});
  }
}

/** AppleScript lines (`-e`) and argv, run as a bounded UI helper with these dependencies' timeout and scope. */
function terminalOsa(dependencies: SessionLifecycleDependencies): OsaRunner {
  return (lines, argv = []) => runTerminalUI(
    ["osascript", ...lines.flatMap((line) => ["-e", line]), ...(argv.length ? ["--", ...argv] : [])],
    dependencies,
  );
}

/** A close's way into a session: what its screen shows, and keys into it. `press` is true when osascript was stopped
 * before it said the keys went (they may have). */
interface ExitRoute {
  tty?: string;
  look(): Promise<string | null>;
  /** `again`: a press after the exit wait, in a UI transaction of its own: the tab is raised afresh, with its own time. */
  press(keys: readonly ExitKey[], again?: boolean): Promise<boolean>;
}

/**
 * The close's first UI transaction: what to press, then pressing it, into a background session's pane or a raised
 * Terminal tab.
 *
 * Ctrl-D, unless the screen says it won't do (`exitBlocker`, Claude Code only):
 *   - Claude Code asking before it stops background work: put to the person, nothing pressed, the first time; Return on
 *     "Exit and stop tasks" when a close has already put this same question and it is still on screen, highlighted.
 *     Never "Move to background and exit".
 *   - its background-sessions view, where Ctrl-D does nothing: Escape, which "returns to it" (the conversation), then
 *     Ctrl-D there; still in the view, Ctrl-C twice, as the view itself says quits (2026-10-23, the user, by hand: it
 *     quit cleanly).
 */
async function sendExitKeys(
  pid: number,
  dependencies: SessionLifecycleDependencies = {},
): Promise<ExitKeysSent> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("session has no routable pid");
  const probe = dependencies.processIdentity ?? readProcessIdentity;
  const expected = dependencies.expectedIdentity;
  const verify = (): void => {
    if (!expected || expected.pid !== pid || expected.ttyDevice === null
      || !processMatchesProvider(expected, dependencies.backend)
      || !sameProcessIdentity(expected, probe(pid))) throw new Error("session process identity changed or is unavailable; refresh before closing");
  };
  verify();
  const route = await exitRoute(pid, verify, dependencies);
  const adapter = adapterFor(dependencies.backend);
  const leave: ExitKey[] = Array.from({ length: adapter.exitKeystrokes }, () => "C-d");
  const blockerOf = adapter.exitBlocker;
  const sent = (pressTimedOut: boolean, left: ExitKeysSent["left"]): ExitKeysSent => ({
    ...(route.tty ? { tty: route.tty, pressTimedOut } : {}), left, look: () => route.look(), press: (keys) => route.press(keys, true),
  });
  let shown = blockerOf ? blockerOf(await route.look() ?? "") : null;
  if (shown?.kind === "stop-tasks") {
    // Already on its screen, put there by someone else's close (the person's, in the app): theirs to answer, so an
    // agent's unforced close presses nothing.
    if (dependencies.keepTasks) throw new BackgroundTasksKept(stopTasksKeptMessage(shown, "theirs"));
    if (stopTasksAsked.get(askedKey(pid, dependencies)) !== stopTasksSignature(shown)) throw askToStopTasks(pid, shown, dependencies);
    if (shown.exitHighlighted) return sent(await route.press(["Enter"]), "Enter");
  }
  if (shown) {
    // Escape is the question's own "Esc to cancel" (Stay: the highlight had moved off Exit, and Ctrl-D asks it again
    // with the highlight back on it, for the next close), and the view's own "esc returns to it".
    if (await route.press(["Escape"])) return sent(true, "Escape");
    await (dependencies.sleep ?? Bun.sleep)(ESCAPE_SETTLE_MS);
    shown = blockerOf!(await route.look() ?? "");
  }
  if (shown?.kind === "background-view" && shown.quitsOnCtrlC) return sent(await route.press(["C-c", "C-c"]), "C-c");
  return sent(await route.press(leave), "C-d");
}

/** A background session's pane, or the Terminal tab on the session's tty, raised before its first key. */
async function exitRoute(pid: number, verify: () => void, dependencies: SessionLifecycleDependencies): Promise<ExitRoute> {
  const sleep = dependencies.sleep ?? Bun.sleep;
  const read = screenReader(dependencies);
  const background = await (dependencies.backgroundSession ?? (dependencies.spawn ? async () => undefined : managedBackgroundSession))(pid);
  if (background) {
    // On whichever server it is (`paneTarget`): conch's own, or the default one for a session started before it.
    const target = paneTarget(background.pane);
    if (!target) throw new Error("Could not stop the background session");
    return {
      look: () => read({ pane: background.pane }),
      async press(keys) {
        for (const [index, key] of keys.entries()) {
          if (index) await sleep(EXIT_KEY_GAP_MS);
          verify();
          if (await (dependencies.probe ?? probeCommand)([...target.tmux, "send-keys", "-t", target.pane, key], [0]) === null) {
            throw new Error("Could not stop the background session");
          }
        }
        return false;
      },
    };
  }
  const tty = await (dependencies.ttyForPid ?? defaultTtyForPid)(pid);
  if (!tty || tty === "??") throw new Error("session is not attached to a Terminal tty");

  verify();
  // The injector's own primitive, for the same reason it exists there: raising a window and
  // typing into it are two moments, and the UI queue only holds conch's own actions apart. A
  // Cmd-Tab in between used to send a global Ctrl-D into whatever had come forward. The guard
  // re-reads the frontmost app and the front tab's tty inside the script that presses the key.
  const timeoutMs = dependencies.automationTimeoutMs ?? CLOSE_AUTOMATION_TIMEOUT_MS;
  let pressesEnd: number | undefined;
  return {
    tty,
    look: () => read({ tty }),
    async press(keys, again = false) {
      // The wait for the exit let the first raise's time run out, and other windows may have come forward since.
      if (again) pressesEnd = undefined;
      if (pressesEnd === undefined) {
        const raised = await focusSessionWindow(tty, terminalOsa({ ...dependencies, automationTimeoutMs: timeoutMs }));
        // A timeout says so with an empty stderr; a sealed UI scope names itself there and is reported as it was.
        if (raised.timedOut && !raised.stderr) {
          throw new Error(`Terminal didn't respond within ${duration(timeoutMs)}, so conch didn't send ${EXIT_KEY_NAMES[keys[0]!]}. The session is still open.`);
        }
        const focused = checkedTerminalResult(raised);
        if (focused.text.trim() !== "ok") throw new Error("session Terminal tab was not found");
        await sleep(RAISE_SETTLE_MS);
        pressesEnd = Date.now() + timeoutMs;
      }
      verify();
      // Every key of a press in ONE script, so a second Ctrl-D lands inside Claude Code's 800ms "press again" window,
      // and each one behind the front-window guard: the gap between presses is as open to a Cmd-Tab as the gap after
      // the raise. A second press (after Escape) has what is left of the first one's time.
      const lines = keys.flatMap((key, index) => index
        ? [`delay ${EXIT_KEY_GAP_MS / 1000}`, ...FOCUS_GUARD_LINES, TERMINAL_EXIT_KEYS[key]]
        : [TERMINAL_EXIT_KEYS[key]]);
      const left = pressesEnd - Date.now();
      if (left <= 0) return true;
      const pressed = await focusedAction(tty, terminalOsa({ ...dependencies, automationTimeoutMs: left }), lines);
      // Stopped part-way, osascript may already have pressed: a slow Terminal takes the keys and answers late.
      // Nothing proves either way here, so the exit wait decides, and only a pid still running is a failure.
      if (pressed.timedOut && !pressed.stderr) return true;
      const closed = checkedTerminalResult(pressed);
      if (closed.text.trim() !== "ok") {
        throw new Error(closed.text.trim() === "front-window-changed"
          ? `another window came to the front on the Mac; ${EXIT_KEY_NAMES[keys[0]!]} was not sent`
          : "session Terminal tab was not found");
      }
      return false;
    },
  };
}

/**
 * Once the pid is confirmed gone: close the one Terminal tab it was running
 * in, and hand focus back to conch. Both are direct AppleScript, not
 * keystrokes, so neither needs the front-window guard the Ctrl-D presses do.
 *
 * Closes the TAB, never the window — a window can hold tabs from other,
 * unrelated sessions, and only the one that just closed should go with it.
 * The window itself disappears only as a side effect of it being that tab's
 * last one, same as clicking the tab's own close button would do.
 *
 * "notfound" is a normal outcome, not a failure: Terminal's own "when the
 * shell exits" preference may have already closed the tab by the time we get
 * here (the agent's process was the only thing keeping it open — the `exec`
 * in `terminalSessionCommand` means there's no wrapping shell left either).
 *
 * `saving no` is Terminal's Standard Suite close, which does not by itself
 * silence the OTHER dialog Terminal can show — "this window has running
 * processes, terminate them?" — but that one is keyed to a process still
 * running in the tab, and the only process that was ever running there just
 * exited. It can still appear if someone has Terminal's own "Ask before
 * closing" preference set to Always; conch does not override a person's
 * Terminal preferences, and the automation timeout below (runUICommand's
 * 4 s, not the close's longer one: it holds the UI queue) keeps a stuck
 * prompt from hanging conch rather than just sitting on screen.
 *
 * Activating conch is the second statement in the SAME script, after the
 * close, not a separate call before it: if closing the tab errors, the
 * script stops there and conch is never raised over whatever is stuck.
 *
 * Best-effort and swallowed: the session itself already closed by this
 * point (the pid is gone), so nothing here — a tab that outlives its
 * process, a slow Finder, conch not coming forward — is allowed to turn a
 * successful close into a reported failure. It runs in a UI transaction of
 * its own, queued once the pid is gone, so it waits its turn behind any
 * send that went ahead during the exit wait.
 *
 * Only a tab with nothing running in it (`busy`): a start can also go ahead
 * during the exit wait, and if Terminal had already closed the old tab, a new
 * one can be given the freed tty. That tab is running its agent, so it is
 * busy and left alone, never closed with its process still in it.
 */
async function closeSessionTabAndReturn(tty: string, osa: OsaRunner): Promise<void> {
  const script = `${terminalTabLookup(tty)}
if conchTab > 0 then
  tell application "Terminal"
    set conchTabRef to tab conchTab of window id conchWindow
    if not (busy of conchTabRef) then close conchTabRef saving no
  end tell
end if
tell application "conch" to activate`;
  try {
    await osa([script]);
  } catch {}
}

/** How many looks, how far apart, and so how long a wait for an exit lasts. */
function exitWait(dependencies: SessionLifecycleDependencies): { attempts: number; intervalMs: number; totalMs: number } {
  const intervalMs = dependencies.exitPollIntervalMs ?? EXIT_POLL_INTERVAL_MS;
  const attempts = dependencies.exitPollAttempts ?? Math.ceil(CLOSE_EXIT_WAIT_MS / intervalMs);
  return { attempts, intervalMs, totalMs: attempts * intervalMs };
}

/**
 * True once the pid is gone, or is no longer the process that was asked to leave; false when the wait ran out. Never
 * inside a UI transaction. Bounded by the clock as well as by the count, so slow `ps` calls on a loaded Mac can't
 * stretch it past what the Mac and phone wait for the reply.
 *
 * `watch` looks at the screen about once a second, and only while a look can finish before the wait does; it ends the
 * wait by throwing what it saw.
 */
async function waitForExit(pid: number, dependencies: SessionLifecycleDependencies, watch?: () => Promise<void>): Promise<boolean> {
  const pidIsAlive = dependencies.pidIsAlive ?? defaultPidIsAlive;
  const sleep = dependencies.sleep ?? Bun.sleep;
  const { attempts, intervalMs, totalMs } = exitWait(dependencies);
  const deadline = Date.now() + totalMs;
  const watchEvery = Math.max(1, Math.round(SCREEN_WATCH_MS / intervalMs));
  for (let attempt = 1; ; attempt += 1) {
    if (!(await pidIsAlive(pid))) return true;
    if (dependencies.expectedIdentity && !sameProcessIdentity(dependencies.expectedIdentity,
      (dependencies.processIdentity ?? readProcessIdentity)(pid))) return true;
    if (attempt >= attempts || Date.now() >= deadline) return false;
    if (watch && attempt % watchEvery === 0 && Date.now() + SCREEN_LOOK_MS < deadline) await watch();
    await sleep(intervalMs);
  }
}

/**
 * Stops a background job: `claude stop <jobId>`, whose help says "Stop a
 * background session. Its conversation is kept; resume it later with `claude
 * attach <id>`" — the promise a clean Ctrl-D exit makes for a terminal
 * session. Ctrl-D is not used: the attached window is only a viewer, and what
 * Ctrl-D does there (leave the viewer, or reach the job) is undocumented. The
 * job's own process is then waited out, as a Ctrl-D close waits for its pid.
 */
export async function stopBackgroundSession(
  jobId: string,
  agentPid: number | undefined,
  dependencies: SessionLifecycleDependencies = {},
  accountId?: string,
): Promise<void> {
  const id = checkedJobId(jobId);
  const { executable } = adapterFor("claude");
  const which = dependencies.which ?? ((name: string) => Bun.which(name));
  const resolved = which(executable);
  if (!resolved) throw new Error(`${executable} is not installed or is not on PATH`);
  const account = accountId ? requireClaudeAccount(accountId) : undefined;
  const prefix = account ? ["/usr/bin/env", ...(account.id === "default" ? [] : CLAUDE_ACCOUNT_ENV_REMOVE.flatMap((key) => ["-u", key])),
    ...(account.id === "default" && process.env.CLAUDE_CONFIG_DIR === undefined ? ["-u", "CLAUDE_CONFIG_DIR"] : [`CLAUDE_CONFIG_DIR=${account.configDir}`])] : [];
  const child = (dependencies.spawn ?? defaultSpawn)([...prefix, resolved, "stop", id]);
  const [code, stderr] = await Promise.all([
    boundedExit(child, dependencies.automationTimeoutMs, `${executable} stop`),
    processText(child.stderr),
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `${executable} stop returned ${code}`);
  if (agentPid && agentPid > 0 && !(await waitForExit(agentPid, dependencies))) {
    throw new Error(`${executable} stop was sent, but the background session is still running after ${duration(exitWait(dependencies).totalMs)}. It may be finishing up.`);
  }
}

/**
 * What closing a row does. A background job is stopped by id, whether or not a
 * window is attached — never by typing into, or ending, the window. Anything
 * else leaves its terminal through Ctrl-D.
 */
export async function closeSession(
  session: Pick<SessionInfo, "pid" | "jobId" | "agentPid" | "noTerminal" | "processIdentity" | "backend" | "claudeAccountId">,
  dependencies: SessionLifecycleDependencies = {},
): Promise<void> {
  if (session.jobId) return stopBackgroundSession(session.jobId, session.agentPid, dependencies, session.claudeAccountId);
  if (!session.pid) throw new Error(session.noTerminal ?? "session has no routable pid");
  return closeTerminalSession(session.pid, { ...dependencies, expectedIdentity: session.processIdentity, backend: session.backend });
}

/** The selected cached row is a binding, never a substitute for fresh discovery. */
export async function refreshSessionForClose(
  sessionId: string,
  expected: SessionInfo | undefined,
  refresh: () => Promise<readonly SessionInfo[] | null>,
): Promise<SessionInfo> {
  const fresh = (await refresh())?.filter((session) => session.sessionId === sessionId);
  if (!fresh || fresh.length !== 1) throw new Error("session is not live or is ambiguous");
  const session = fresh[0]!;
  if (!expected || expected.sessionId !== sessionId || expected.pid !== session.pid
    || (expected.backend ?? "claude") !== (session.backend ?? "claude")
    || expected.agentSessionId !== session.agentSessionId || expected.startedAt !== session.startedAt
    || expected.jobId !== session.jobId || expected.agentPid !== session.agentPid) {
    throw new Error("session identity changed or is unavailable; refresh before closing");
  }
  return { ...session, processIdentity: expected.processIdentity };
}

export function codexProfileCommandPrefix(account: CodexAccount, isolate = account.id !== "default"): string {
  const remove = isolate ? CODEX_ACCOUNT_ENV_REMOVE.map(key => "-u " + key).join(" ") + " " : "";
  if (account.id === "default" && process.env.CODEX_HOME === undefined) return "env " + remove + "-u CODEX_HOME ";
  return "env " + remove + "CODEX_HOME=" + shellQuote(account.configDir) + " ";
}
export async function startCodexAccountTerminal(account: CodexAccount, action: "login" | "cloud", dependencies: SessionLifecycleDependencies = {}): Promise<void> {
  await withUITransaction(() => runInTerminal(
    "exec " + codexProfileCommandPrefix(account) + "codex " + action, "codex", undefined, dependencies,
  ));
}
