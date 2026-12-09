import { paneTarget, qualifyPane, tmuxServers } from "./tmux-binary.ts";
import { TERMINAL_SCRIPT_TIMEOUT_MS, terminalTabLookup } from "./terminal-tab.ts";
import { appendCapped } from "./runaway.ts";
import { dirname, join } from "node:path";
import type { Config } from "./config.ts";
import type { AnswerKey, NamedKey } from "./agent-adapter.ts";
import { createPasteboard, hasUnreapedUIChild, pasteboardRefusal, runUICommand, type Pasteboard, type PasteboardLease } from "./pasteboard.ts";
import { sendRefusal, type SendRefusal } from "./claude-limit-menu.ts";

export type InjectRoute = "tmux" | "osascript-focused" | "clipboard" | "none";
export interface InjectTextResult {
  via: InjectRoute;
  interrupted?: true;
  failed?: true;
  /** Why delivery failed or used the clipboard fallback. */
  reason?:
    | "keystroke-fallback-off"
    | "window-not-focusable"
    | "session-not-routable"
    /** A modal dialog on the Mac is swallowing every AppleScript call. */
    | "system-dialog-blocking"
    /** macOS is refusing to let conch drive other apps. Needs a person. */
    | "automation-permission-denied"
    /** macOS is refusing conch's keystrokes: conch isn't allowed in Accessibility. Needs a person. */
    | "accessibility-permission-denied"
    /** Something else came to the front between the raise and the typing. */
    | "front-window-changed"
    | "automation-failed"
    | "clipboard-changed"
    | "clipboard-unavailable"
    /** The clipboard holds something conch could not put back, so it left it alone. */
    | "clipboard-unpreservable"
    | "submit-failed"
    /** Typing would have brought the session's Terminal window to the front, and this send may not (`raiseWindow`). */
    | "would-take-focus"
    /** Claude Code's account question is up, or a bare key would go into a screen conch couldn't read (`sendRefusal`). */
    | SendRefusal;
}

/**
 * A delivery that did not land, as the caller waiting on it is told.
 *
 * The reasons above were known here and nowhere else: the daemon spoke them aloud on the
 * Mac and told the phone only "failed". A dialog open on the user's Mac ate three sends from
 * his phone on 2026-09-16 and nothing he could see said so. This is how the cause leaves
 * the Mac — an `InjectTextResult["reason"]`, or a delivery-level code from the voice loop
 * (`delivery-unconfirmed`, `delivery-unattributed`, `transport-error`), whichever named
 * the failure. Absent when conch cannot name one; the apps then say only "Not delivered".
 */
export interface SendFailure {
  delivered: false;
  reason?: string;
  /** The text is on the Mac's clipboard, so it is a paste away rather than lost. */
  onClipboard?: true;
  /** On a route's send only: it may have gone in, since conch couldn't see it land or fail (a submit that errored, an interrupted paste, a throw). */
  uncertain?: true;
}

/** A user-facing sentence for the two existing dialog codes; the receipt journal still keeps the code. */
export function dialogFailureSentence(reason: string | undefined, label: string): string | undefined {
  const name = label.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 120);
  const session = name ? `"${name}"` : "that session";
  if (reason === "session-awaiting-answer") {
    return `${session} has a question or dialog open in its terminal. Answer it there, then send again. Your words are saved in the draft.`;
  }
  if (reason === "session-awaiting-permission") {
    return `${session} is waiting on a permission prompt. Allow or deny it first, then send again. Your words are saved in the draft.`;
  }
  if (reason === "session-account-question") {
    return `${session} is asking which account to use since the login changed. Choose Continue in its window, then send again. Your words are saved in the draft.`;
  }
  return undefined;
}

/** Told what each guarded send found (`guardSend`): the daemon tells the user once a session (daemon.ts). */
let accountQuestionListener: ((sessionPid: number, asking: boolean) => void) | undefined;
export function onAccountQuestion(listener: ((sessionPid: number, asking: boolean) => void) | undefined): void {
  accountQuestionListener = listener;
}
/** What a send found on the screen, from a caller that read it itself (the voice loop's refusal at a dialog). */
export function sawAccountQuestion(sessionPid: number, asking: boolean): void {
  accountQuestionListener?.(sessionPid, asking);
}

/** Run an AppleScript (`-e` lines, then `--` argv) and read its stdout, bounded. */
export interface OsaResult { text: string; timedOut: boolean; exitCode?: number; stderr?: string }
/** `timeoutMs`, when given, bounds this one call below the runner's own: a step with one deadline for several calls. */
export type OsaRunner = (lines: string[], argv?: string[], timeoutMs?: number) => Promise<OsaResult>;

export interface InjectTextOptions {
  /** Set false to skip failure-only clipboard fallback; successful paste still uses it. */
  clipboardFallback?: boolean;
  /** Test seam for proving the clipboard branches without mutating the real clipboard. */
  copyToClipboard?(text: string): Promise<void>;
  /** Test seam: every AppleScript the route runs goes through here. */
  osa?: OsaRunner;
  /** Test seam: the controlling tty of a pid, as `ps -o tty=` prints it. */
  ttyForPid?(pid: number): Promise<string>;
  /** Test seam: resolve a tmux route without probing real processes or panes. */
  findTmuxPane?(pid: number): Promise<string | null>;
  sleep?(ms: number): Promise<void>;
  /** Test seam for a front-window probe that takes longer than the settle budget. */
  now?(): number;
  pasteboard?: Pasteboard;
  sendTmuxKeys?(pane: string, text: string, literal: boolean): Promise<{ exitCode: number }>;
  /** Test seam: put words into a tmux pane as one bracketed paste (`pasteIntoTmuxPane`). */
  pasteTmuxText?(pane: string, text: string): Promise<{ exitCode: number }>;
  /** Filled with this send's step lines, as the debug log gets them, for a caller that records a send gone wrong. */
  steps?: string[];
  /**
   * Set false to type only where nothing comes to the front: a tmux pane. A session in a Terminal window is then
   * refused (`would-take-focus`) rather than raised. For words no person at the Mac sent (`conch message`).
   */
  raiseWindow?: boolean;
  /** Test seam: the session's screen just before the keys go in (`guardSend`). */
  readScreen?(): Promise<string | null>;
}

// Keyboard focus and the pasteboard are global resources. This FIFO is separate
// from the daemon's audio queue; rejecting one action never poisons later work.
let uiQueue = Promise.resolve();
/** Wrap raw UI work only; calling another serialized injector here would nest the lock. */
export function withUITransaction<T>(work: () => Promise<T>): Promise<T> {
  const result = uiQueue.then(() => {
    if (hasUnreapedUIChild()) throw new Error("Previous UI child has not exited; input is suspended");
    return work();
  });
  uiQueue = result.then(() => {}, () => {});
  return result;
}

export function injectText(
  cfg: Config, sessionPid: number | undefined, text: string,
  beforeInject?: () => boolean | Promise<boolean>, options: InjectTextOptions = {},
): Promise<InjectTextResult> {
  return withUITransaction(() => injectTextInTransaction(cfg, sessionPid, text, beforeInject, options));
}

export function injectKey(
  cfg: Config, sessionPid: number | undefined, key: "Enter" | "Escape" | "Down",
  beforeInject?: () => boolean | Promise<boolean>, options: InjectTextOptions = {},
): Promise<InjectTextResult> {
  return withUITransaction(() => injectKeyInTransaction(cfg, sessionPid, key, beforeInject, options));
}

/**
 * Answer an agent's picker: keys in order, into the session. The same routes
 * and focus guard as `injectKey`, but every key in ONE script, with the guard
 * re-checked before each, so nothing that comes to the front partway through
 * receives the rest.
 */
export function injectKeys(
  cfg: Config, sessionPid: number | undefined, keys: readonly AnswerKey[],
  beforeInject?: () => boolean | Promise<boolean>, options: InjectTextOptions = {},
): Promise<InjectTextResult> {
  return withUITransaction(() => injectKeysInTransaction(cfg, sessionPid, keys, beforeInject, options));
}

/**
 * Between two keys, so each reaches the picker as its own input: two digits
 * arriving together read as one "21", not a pick and then another.
 */
export const ANSWER_KEY_GAP_MS = 200;

/** tmux's names for the named keys (`send-keys` without `-l`). */
export const TMUX_KEY_NAMES: Readonly<Record<NamedKey, string>> = {
  Right: "Right", Left: "Left", Up: "Up", Down: "Down", Enter: "Enter", Escape: "Escape", Backspace: "BSpace",
};

/** macOS virtual key codes for the named keys, as System Events presses them. */
export const MAC_KEY_CODES: Readonly<Record<NamedKey, number>> = {
  Right: 124, Left: 123, Up: 126, Down: 125, Enter: 36, Escape: 53, Backspace: 51,
};

/**
 * One exclusive hold on keyboard focus for a drive of several steps — a picker read and
 * answered in turns (session-settings.ts). The keys and words sent through `ui` go inside the
 * hold, so no other typing (a voice reply, a queued send) lands in the session between two
 * steps. Reading the screen needs no hold.
 */
export function withUIHold<T>(work: (ui: {
  keys(cfg: Config, sessionPid: number | undefined, keys: readonly AnswerKey[], options?: InjectTextOptions): Promise<InjectTextResult>;
  text(cfg: Config, sessionPid: number | undefined, text: string, options?: InjectTextOptions): Promise<InjectTextResult>;
}) => Promise<T>): Promise<T> {
  return withUITransaction(() => work({
    keys: (cfg, sessionPid, keys, options) => injectKeysInTransaction(cfg, sessionPid, keys, undefined, options),
    text: (cfg, sessionPid, text, options) => injectTextInTransaction(cfg, sessionPid, text, undefined, options),
  }));
}

async function injectKeysInTransaction(
  cfg: Config,
  sessionPid: number | undefined,
  keys: readonly AnswerKey[],
  beforeInject?: () => boolean | Promise<boolean>,
  options: InjectTextOptions = {},
): Promise<InjectTextResult> {
  const typed = keys.reduce((sum, key) => sum + (typeof key === "object" && "type" in key ? key.type.length : 1), 0);
  // Long enough for every key and gap: a script cut off mid-`keystroke` keeps
  // typing after conch has given up (see PASTE_OVER_CHARS).
  const timeoutMs = TERMINAL_SCRIPT_TIMEOUT_MS + keys.length * (ANSWER_KEY_GAP_MS + 100) + typed * 40;
  const osa = safeOsa(options.osa ?? ((lines, argv = [], bound) => runUICommand(
    ["osascript", ...lines.flatMap((line) => ["-e", line]), ...(argv.length ? ["--", ...argv] : [])],
    undefined,
    { timeoutMs: bound === undefined ? timeoutMs : Math.min(bound, timeoutMs) },
  )));
  const ttyForPid = options.ttyForPid ?? ttyOf;
  const sleep = options.sleep ?? Bun.sleep;
  const mayInject = async (): Promise<boolean> => beforeInject ? await beforeInject() : true;
  const interrupted = (): InjectTextResult => ({ via: "none", interrupted: true });
  if (!sessionPid || !keys.length) return { via: "none" }; // never press keys in an unknown window
  const bare = keys.some((key) => key === "Enter" || key === "Escape");
  const pane = await (options.findTmuxPane ?? findTmuxPane)(sessionPid);
  if (pane) {
    if (!(await mayInject())) return interrupted();
    const guarded = await guardSend(sessionPid, { pane }, osa, options, bare);
    if (guarded) return guarded;
    for (const [index, key] of keys.entries()) {
      if (index) await sleep(ANSWER_KEY_GAP_MS);
      const [text, literal] = typeof key === "string" ? [TMUX_KEY_NAMES[key], false] : "press" in key ? [key.press, true] : [key.type, true];
      const sent = await (options.sendTmuxKeys ?? sendTmuxKeys)(pane, text, literal);
      if (sent.exitCode !== 0) return failed("automation-failed");
    }
    return { via: "tmux" };
  }
  if (!cfg.keystrokeFallback) {
    if (!(await mayInject())) return interrupted();
    return { via: "none" };
  }
  const tty = await ttyForPid(sessionPid);
  const refused = tty ? raiseFailure(await focusSessionWindow(tty, osa)) : "window-not-focusable";
  if (refused) {
    if (!(await mayInject())) return interrupted();
    return failed(refused);
  }
  const ready = await waitForSessionFront(tty, osa, sleep, mayInject, options);
  if (ready === "interrupted") return interrupted();
  if (ready !== "ready") return failed(ready);
  const guarded = await guardSend(sessionPid, { tty }, osa, options, bare);
  if (guarded) return guarded;
  // Words longer than PASTE_OVER_CHARS are pasted, in a step of their own: typing them takes
  // long enough for a window to come to the front partway (see PASTE_OVER_CHARS). The user's
  // own answers run to ~400 characters.
  const pasteboard = options.pasteboard ?? createPasteboard();
  const steps: Array<AnswerKey[] | string> = [];
  for (const key of keys) {
    if (typeof key === "object" && "type" in key && key.type.length > PASTE_OVER_CHARS) steps.push(key.type);
    else if (Array.isArray(steps.at(-1))) (steps.at(-1) as AnswerKey[]).push(key);
    else steps.push([key]);
  }
  for (const [index, step] of steps.entries()) {
    if (index) await sleep(ANSWER_KEY_GAP_MS);
    let result: OsaResult;
    if (typeof step === "string") {
      let lease: PasteboardLease;
      try { lease = await pasteboard.prepare(step); } catch { return failed("clipboard-unavailable"); }
      try { result = await focusedAction(tty, osa, [PASTE_KEYSTROKE], [], lease.changeCount); }
      finally { await pasteboard.restore(lease).catch(() => false); }
    } else {
      const argv: string[] = [];
      const lines: string[] = [];
      for (const [position, key] of step.entries()) {
        if (position) lines.push(`delay ${ANSWER_KEY_GAP_MS / 1000}`, ...FOCUS_GUARD_LINES);
        if (typeof key === "string") lines.push(`tell application "System Events" to key code ${MAC_KEY_CODES[key]}`);
        else {
          argv.push("press" in key ? key.press : key.type);
          lines.push(`tell application "System Events" to keystroke (item ${argv.length} of argv)`);
        }
      }
      result = await focusedAction(tty, osa, lines, argv);
    }
    if (!osaSucceeded(result)) return failed(osaFailure(result));
  }
  return { via: "osascript-focused" };
}

export function revealSessionWindow(sessionPid: number, osa: OsaRunner = runOsa, ttyForPid = ttyOf): Promise<boolean> {
  return withUITransaction(() => revealSessionWindowInTransaction(sessionPid, osa, ttyForPid));
}

const failed = (reason: NonNullable<InjectTextResult["reason"]>): InjectTextResult => ({ via: "none", failed: true, reason });
const osaSucceeded = (result: OsaResult): boolean => !result.timedOut && (result.exitCode ?? 0) === 0
  && !["front-window-changed", "clipboard-changed"].includes(result.text.trim());
function osaFailure(result: OsaResult): NonNullable<InjectTextResult["reason"]> {
  if (result.timedOut) return "system-dialog-blocking";
  if (ACCESSIBILITY_REFUSED.test(result.stderr ?? "")) return "accessibility-permission-denied";
  if (/-1743|not authori[sz]ed|Not allowed to send Apple events/i.test(result.stderr ?? "")) return "automation-permission-denied";
  if (result.text.trim() === "front-window-changed") return "front-window-changed";
  return result.text.trim() === "clipboard-changed" ? "clipboard-changed" : "automation-failed";
}
/**
 * System Events refusing a keystroke, or a UI element, because conch isn't allowed in Accessibility: "osascript is not
 * allowed to send keystrokes. (1002)", "osascript is not allowed assistive access. (-1719)", or Accessibility's own
 * `kAXErrorAPIDisabled` (-25211). By its words, not by -1719 alone: that code is also AppleScript's "Invalid index", which
 * Terminal answers when it has no window to look in.
 */
export const ACCESSIBILITY_REFUSED = /not allowed assistive access|not allowed to send keystrokes|-25211/i;
function safeOsa(run: OsaRunner): OsaRunner {
  return async (lines, argv, timeoutMs) => {
    try { return await run(lines, argv, timeoutMs); }
    catch { return { text: "", timedOut: false, exitCode: -1 }; }
  };
}
/** `pane` names its server (`conch:%3` or `%3`, `paneTarget`): pane ids are per server. */
const sendTmuxKeys = (pane: string, text: string, literal: boolean) => {
  const target = paneTarget(pane);
  if (!target) return Promise.resolve({ exitCode: 1 });
  return runUICommand([...target.tmux, "send-keys", "-t", target.pane, ...(literal ? ["-l", "--"] : []), text]);
};

/**
 * Longer than this, or across lines, words reach a tmux pane as one bracketed paste rather than as typed keys.
 *
 * `send-keys -l` hands the pane one unmarked burst, and tmux writes it to the pty in 1,022-byte reads
 * (measured, tmux 3.7c). Claude Code 2.1.280 takes any single unmarked read over 800 characters as a paste
 * of its own, so a long message reaches it as several pastes and some typing. 2026-10-05: the user reported
 * that only part of his message was sent and he had to send all of it from the terminal. A 3,580-character
 * message went in as 1,022 + 1,022 + 1,022 + 514, and the prompt Claude Code recorded was exactly the last
 * 514 characters. Codex has its own burst detection for unmarked keys too (`TMUX_SUBMIT_GAP_MS`).
 *
 * 200 keeps a typed burst well inside one read even at four bytes a character, so short words still go as
 * keys: one read under 800 characters is typing to both agents, which is what conch always relied on.
 */
export const TMUX_PASTE_OVER_CHARS = 200;

/** Whether these words go to a tmux pane as a paste (`TMUX_PASTE_OVER_CHARS`). */
export function tmuxPastes(text: string): boolean {
  return text.length > TMUX_PASTE_OVER_CHARS || /[\r\n]/.test(text);
}

/**
 * Put words into a tmux pane as ONE paste: loaded into a buffer of their own from stdin, then pasted with
 * the bracketed-paste markers (`ESC [200~` … `ESC [201~`) wherever the agent asked for them (`-p`; Claude
 * Code and Codex both turn bracketed paste on). The markers are what make the whole message one paste
 * however many reads it takes to arrive. Claude Code types a reply into its own background sessions the
 * same way, a bracketed paste and then a Return. Checked 2026-10-05 against Claude Code 2.1.280 and
 * Codex 0.159.2 in tmux 3.7c, each in a throwaway home: messages of about 3,600 characters went in whole
 * and the Return after `TMUX_SUBMIT_GAP_MS` sent them, the box showing `[Pasted text #1]` and
 * `[Pasted Content … chars]` in between.
 *
 * The buffer is tmux's own, never the Mac's clipboard: `load-buffer` without `-w` leaves the terminal's
 * clipboard alone. Its name is this send's alone, so two sends never paste each other's words, and `-d`
 * deletes it once pasted; a paste that fails deletes it here. `-r` keeps a newline a newline: tmux would
 * otherwise turn each into a carriage return, which is a Return to an agent that did not ask for
 * bracketed paste.
 */
export async function pasteIntoTmuxPane(
  pane: string, text: string, run: (args: string[], input?: string) => Promise<{ exitCode: number; timedOut?: boolean }> = runUICommand,
): Promise<{ exitCode: number }> {
  const target = paneTarget(pane);
  if (!target) return { exitCode: 1 };
  const buffer = `conch-send-${crypto.randomUUID()}`;
  const ok = (result: { exitCode: number; timedOut?: boolean }) => !result.timedOut && result.exitCode === 0;
  const discard = async (): Promise<void> => {
    try { await run([...target.tmux, "delete-buffer", "-b", buffer]); } catch {}
  };
  let loaded: { exitCode: number; timedOut?: boolean };
  try { loaded = await run([...target.tmux, "load-buffer", "-b", buffer, "-"], text); } catch { loaded = { exitCode: -1 }; }
  if (!ok(loaded)) { await discard(); return { exitCode: loaded.exitCode || -1 }; }
  let pasted: { exitCode: number; timedOut?: boolean };
  try { pasted = await run([...target.tmux, "paste-buffer", "-p", "-d", "-r", "-b", buffer, "-t", target.pane]); } catch { pasted = { exitCode: -1 }; }
  if (!ok(pasted)) { await discard(); return { exitCode: pasted.exitCode || -1 }; }
  return { exitCode: 0 };
}

/**
 * Longer than this, or across lines, words are pasted rather than typed.
 *
 * System Events types one keystroke at a time. A long message outlives the AppleScript bound, and a timed-out
 * `keystroke` carries on typing after conch has given up, into whatever is in front, beeping at every character
 * nothing takes: the user sent a long reply to a Codex session and had to force-quit out of the noise (2026-09-14). A
 * typed newline is also a Return, which sent multi-line messages in pieces. A paste arrives whole, in one event.
 */
export const PASTE_OVER_CHARS = 280;

/** tmux's pause between the words and the Enter; the osascript route's own settle starts at the same 250ms. */
export const TMUX_SUBMIT_GAP_MS = 250;

const PASTE_KEYSTROKE = 'tell application "System Events" to keystroke "v" using command down';

/**
 * The general pasteboard's version, read straight after conch writes its own text onto it.
 *
 * The paste script compares it at the instant it presses Cmd-V, so a copy landing in between —
 * the user's, in the seconds conch spends raising a window — stops the paste instead of
 * submitting their clipboard into the session.
 *
 * ponytail: the sliver between pbcopy exiting and this read is unguarded; closing it needs the
 * whole text back out of the board to compare, and the race that bites is the long one.
 */
const CLIPBOARD_VERSION_SCRIPT = [
  'use framework "AppKit"',
  "use scripting additions",
  "set pasteboard to current application's NSPasteboard's generalPasteboard()",
  "return (pasteboard's changeCount()) as integer",
];

/**
 * Where the step log goes. Beside the daemon log, so a suite that redirects
 * `CONCH_LOG_FILE` (test/preload.ts) never writes into the live file — every
 * `bun test` used to leave three `pid=none` ghosts in /tmp (audit 5a).
 */
export const INJECT_DEBUG_LOG = process.env.CONCH_INJECT_DEBUG_LOG
  || join(dirname(process.env.CONCH_LOG_FILE || "/tmp/conch-daemon.log"), "conch-inject-debug.log");
/** It rolls over like the daemon log, keeping one old file: always on, it had no bound but a reboot clearing /tmp. */
export const INJECT_DEBUG_LOG_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Deliver a transcript into the session's prompt.
 *
 * Routes, best first:
 *  - tmux send-keys at the pane hosting the session's pid — exact, works unfocused
 *  - osascript keystrokes AFTER focusing the session's Terminal window
 *    (matched by tty) and confirming it is still in front — for plain-terminal users
 *  - clipboard — when typing would go into the void, the words are at least
 *    one Cmd-V away ("injected via osascript" that lands nowhere loses the
 *    user's whole utterance; observed live)
 *
 * There is no blind route. A turn with no pid used to be typed into whatever
 * app was frontmost (audit 3c); nothing ever wanted that.
 */
async function injectTextInTransaction(
  cfg: Config,
  sessionPid: number | undefined,
  text: string,
  beforeInject?: () => boolean | Promise<boolean>,
  options: InjectTextOptions = {},
): Promise<InjectTextResult> {
  const submit = cfg.autoSubmit;
  // Step-level timing, because three plausible theories about why an inject
  // stalls were all wrong when checked against data — a pause gate injects
  // never reach, an event loop that was never blocked, and a keystroke cost
  // that does not correlate with length (1414 chars succeeded; 49 failed).
  // The path has several awaits that can each hang for their own reasons, and
  // nothing said which one. CONCH_DEBUG_INJECT=1 makes it say.
  // Always on, not behind an env var. The supervisor respawns the daemon with
  // its own command, so an env-gated probe silently never activates — which is
  // exactly what happened, wasting a whole retry. A handful of appends per
  // inject is nothing next to another round of guessing.
  const debugInject = process.env.CONCH_DEBUG_INJECT !== "0";
  const startedAt = Date.now();
  const step = (name: string): void => {
    const line = `[${new Date().toISOString().slice(11, 23)} +${Date.now() - startedAt}ms] ${name}`;
    options.steps?.push(line);
    if (!debugInject) return;
    // Straight to a file, never console.error: the daemon owns an alt-screen
    // TUI and its stderr goes nowhere visible, so the first attempt at this
    // produced an empty log and looked like "the code never ran" when it had.
    appendCapped(INJECT_DEBUG_LOG, `${line}\n`, INJECT_DEBUG_LOG_MAX_BYTES);
  };
  step(`begin pid=${sessionPid ?? "none"} chars=${text.length}`);
  const copyToClipboard = options.copyToClipboard ?? writeClipboard;
  const pasteboard = options.pasteboard ?? createPasteboard();
  const osa = safeOsa(options.osa ?? runOsa);
  const ttyForPid = options.ttyForPid ?? ttyOf;
  const sleep = options.sleep ?? Bun.sleep;
  const mayInject = async (): Promise<boolean> => beforeInject ? await beforeInject() : true;
  const interrupted = (): InjectTextResult => ({ via: "none", interrupted: true });
  const clipboard = async (reason: NonNullable<InjectTextResult["reason"]>): Promise<InjectTextResult> => {
    if (!(await mayInject())) return interrupted();
    if (options.clipboardFallback === false) return failed(reason);
    try { await copyToClipboard(text); } catch { return failed("clipboard-unavailable"); }
    step(`clipboard (${reason})`);
    return { via: "clipboard", reason };
  };
  if (!sessionPid) return clipboard("session-not-routable");

  const pane = await (options.findTmuxPane ?? findTmuxPane)(sessionPid);
  step(`findTmuxPane -> ${pane ?? "none"}`);
  if (pane) {
    if (!(await mayInject())) return interrupted();
    // Words that will be submitted end in a Return, so they are held to a bare key's rule: nothing goes in when the
    // screen can't be read, since a Return into Claude Code's account question would exit the session.
    const guarded = await guardSend(sessionPid, { pane }, osa, options, submit);
    if (guarded) { step(`refused: ${guarded.reason}`); return guarded; }
    // Long or multi-line words go as one bracketed paste (`TMUX_PASTE_OVER_CHARS`): typed, Claude Code
    // kept only the last 514 of 3,580 characters (2026-10-05).
    // Short words: `-l --`: -l sends the text as literal keys, -- stops flag parsing so a
    // transcript starting with "-" isn't read as an option (which both fails
    // AND used to throw, killing the daemon). nothrow + exit check so any
    // send-keys refusal falls through to clipboard instead of crashing.
    const paste = tmuxPastes(text);
    const r = paste
      ? await (options.pasteTmuxText ?? pasteIntoTmuxPane)(pane, text)
      : await (options.sendTmuxKeys ?? sendTmuxKeys)(pane, text, true);
    step(paste ? `tmux paste-buffer exit=${r.exitCode} (${text.length} chars)` : `tmux send-keys exit=${r.exitCode}`);
    if (r.exitCode === 0) {
      if (submit) {
        // Codex reads an Enter that lands right behind a burst of keys as more of
        // the burst: a newline, not a submit. Measured on codex-cli 0.156.0 in
        // tmux (2026-09-23): Enter straight after `send-keys -l` stayed in the
        // composer as a second line; 60ms later it submitted.
        await sleep(TMUX_SUBMIT_GAP_MS);
        if (!(await mayInject())) return interrupted();
        // Looked at again right before the Return: the question can come up while the words go in.
        const atReturn = await guardSend(sessionPid, { pane }, osa, options, true);
        if (atReturn) { step(`Return withheld: ${atReturn.reason}`); return atReturn; }
        const submitted = await (options.sendTmuxKeys ?? sendTmuxKeys)(pane, "Enter", false);
        step(`tmux Enter exit=${submitted.exitCode}`);
        if (submitted.exitCode !== 0) return failed("submit-failed");
      }
      return { via: "tmux" };
    }
    // tmux was handed the words and said no: a paste that timed out may still be in the session's box, unsubmitted. A
    // send that may not raise the window says that (the reason a Return that didn't land gives), and is not one to try
    // again blind.
    if (options.raiseWindow === false) return failed("submit-failed");
  }

  if (options.raiseWindow === false) {
    step("no tmux pane, and this send may not raise the session's window");
    return failed("would-take-focus");
  }
  if (!cfg.keystrokeFallback) return clipboard("keystroke-fallback-off");

  const tty = await ttyForPid(sessionPid);
  const focus = tty ? await focusSessionWindow(tty, osa) : null;
  step(`focusSessionWindow -> ${focus?.text.trim() ?? "none"}`);
  const refused = focus ? raiseFailure(focus) : "window-not-focusable";
  if (refused) return clipboard(refused);
  const ready = await waitForSessionFront(tty, osa, sleep, mayInject, options);
  if (ready === "interrupted") return interrupted();
  if (ready !== "ready") return clipboard(ready);
  const guarded = await guardSend(sessionPid, { tty }, osa, options, submit);
  if (guarded) { step(`refused: ${guarded.reason}`); return guarded; }
  let typed: OsaResult;
  if (text.length > PASTE_OVER_CHARS || text.includes("\n")) {
    // A broken helper must not cost the message. Preserving the clipboard is a courtesy;
    // delivering the words is the job. When the JXA program refused every ordinary
    // clipboard (its size guard concatenated bridged strings), this path returned
    // clipboard-unavailable and NOTHING was sent — every paste-length send failed while a
    // normal Chrome copy sat on the board. So a failure here drops the capture, not the send.
    let lease: PasteboardLease | undefined;
    let refused: NonNullable<InjectTextResult["reason"]> | undefined;
    try { lease = await pasteboard.prepare(text); } catch (error) { refused = pasteboardRefusal(error); }
    // A refusal is not a broken helper. The helper declines a clipboard it cannot put back, and
    // copying over that one anyway is the single outcome it exists to prevent. It says so
    // instead; the words go back to the draft, where they were already going.
    if (refused) return failed(refused);
    if (lease) {
      try {
        // Approval/request validity is checked after every awaited setup step.
        if (!(await mayInject())) return interrupted();
        typed = await focusedAction(tty, osa, [PASTE_KEYSTROKE], [], lease.changeCount);
        step(`osascript paste returned (${text.length} chars)`);
        await sleep(150);
      } finally {
        // A restore that throws must not turn a paste that LANDED into a reported failure.
        try { await pasteboard.restore(lease); } catch { step("clipboard restore failed"); }
      }
    } else {
      if (!(await mayInject())) return interrupted();
      try { await copyToClipboard(text); } catch { return failed("clipboard-unavailable"); }
      // The capture never happened, but ownership still has to be proven. Take the board's
      // version right after writing and the paste refuses if anything moved it: without this,
      // a copy made while the window was being raised was what got submitted.
      const version = await osa(CLIPBOARD_VERSION_SCRIPT);
      step(`clipboard version -> ${version.text.trim() || "none"}`);
      if (!osaSucceeded(version) || !/^\d+$/.test(version.text.trim())) return failed("clipboard-unavailable");
      // Every await is a place the send can be cancelled or superseded, here as on the guarded path.
      if (!(await mayInject())) return interrupted();
      typed = await focusedAction(tty, osa, [PASTE_KEYSTROKE], [], Number(version.text.trim()));
      step(`osascript paste returned, clipboard NOT preserved (${text.length} chars)`);
      await sleep(150);
    }
  } else {
    if (!(await mayInject())) return interrupted();
    typed = await focusedAction(tty, osa, ['tell application "System Events" to keystroke (item 1 of argv)'], [text]);
    step("osascript keystroke returned");
  }
  if (!osaSucceeded(typed)) return failed(osaFailure(typed));
  if (submit) {
    // Separate, delayed Return: bundling it with the text arrived before the
    // terminal finished ingesting the keystrokes. Scale the settle to the
    // transcript length — a long dictation's keystrokes can still be landing
    // when a fixed 250ms Return fires, so the submit is dropped ("typed but
    // didn't send", observed on long messages). Capped so short prompts stay snappy.
    await sleep(250 + Math.min(text.length * 3, 1000));
    // Re-assert focus first: in that gap the frontmost window can drift (a
    // notification, the window losing front), and a bare `key code 36` goes to
    // whatever's in front. Re-focusing makes the Return land where the text went.
    if (!(await mayInject())) return interrupted();
    const refocused = await focusSessionWindow(tty, osa);
    step(`refocus before Return -> ${refocused.text.trim() || "none"}`);
    if (!osaSucceeded(refocused) || refocused.text.trim() !== "ok") return failed(osaFailure(refocused));
    if (!(await mayInject())) return interrupted();
    // Looked at again right before the Return, as in a pane: this path's gap is seconds long.
    const atReturn = await guardSend(sessionPid, { tty }, osa, options, true);
    if (atReturn) { step(`Return withheld: ${atReturn.reason}`); return atReturn; }
    const submitted = await focusedAction(tty, osa, ['tell application "System Events" to key code 36']);
    // The Return was the one step the log never showed, and it is the step that goes missing.
    step(`Return -> ${osaSucceeded(submitted) ? "pressed" : osaFailure(submitted)}`);
    if (!osaSucceeded(submitted)) return failed(osaFailure(submitted));
  }
  return { via: "osascript-focused" };
}

/**
 * What the session's terminal shows now, read without touching focus: its tmux pane, else
 * the Terminal tab on its tty. null when neither can be read.
 */
export async function readSessionScreen(sessionPid: number | undefined): Promise<string | null> {
  if (!sessionPid) return null;
  try {
    const pane = await findTmuxPane(sessionPid);
    if (pane) return await capturePane(pane);
    return await readTerminalTab(await ttyOf(sessionPid));
  } catch {
    return null;
  }
}

/** What a tmux pane (`conch:%3`) shows now; null when it can't be read. */
async function capturePane(pane: string): Promise<string | null> {
  const target = paneTarget(pane);
  if (!target) return null;
  try {
    const shown = await runUICommand([...target.tmux, "capture-pane", "-p", "-t", target.pane]);
    return shown.timedOut || shown.exitCode !== 0 ? null : shown.text;
  } catch {
    return null;
  }
}

/**
 * The guard every key and word conch sends goes through (`sendRefusal`): the session's screen, read from the route
 * about to be used right before the send, refused while Claude Code's account question is up, and for a bare Return,
 * Enter or Escape, when it can't be read. In conch's own tests, the screen a test names, or an empty one: never a real
 * session's.
 */
async function guardSend(
  sessionPid: number, route: { pane: string } | { tty: string }, osa: OsaRunner, options: InjectTextOptions, bareKey: boolean,
): Promise<InjectTextResult | undefined> {
  const screen = options.readScreen ? await options.readScreen()
    : process.env.CONCH_TEST_ROOT ? ""
    : "pane" in route ? await capturePane(route.pane) : await readTerminalTab(route.tty, osa);
  const refused = sendRefusal(screen, bareKey);
  if (screen !== null) accountQuestionListener?.(sessionPid, refused === "session-account-question");
  return refused ? failed(refused) : undefined;
}

/** What the Terminal tab on this tty (`ttys012`) shows now, read without touching focus. `osa` is a caller's own leash on
 * Terminal: a close reads the tab inside its own time budget, not the 15 s a busy Terminal is otherwise given. */
export async function readTerminalTab(tty: string, osa: OsaRunner = runOsa): Promise<string | null> {
  if (!/^ttys?\d+$/.test(tty)) return null;
  try {
    // By index (terminal-tab.ts): `contents of` a loop variable would be AppleScript's own dereference of it, not the
    // tab's text.
    const shown = await osa([`${terminalTabLookup(tty)}
if conchTab = 0 then return "conch:notfound"
tell application "Terminal" to return contents of tab conchTab of window id conchWindow`]);
    return shown.timedOut || shown.exitCode !== 0 || shown.text.trim() === "conch:notfound" ? null : shown.text;
  } catch {
    return null;
  }
}

/** The process deadline covers stdout, stderr, and exit, with per-call errors. As long as a busy Mac's Terminal can take
 * to answer (terminal-tab.ts): at four seconds, a session in a Terminal tab couldn't be sent to while the Mac was busy. */
async function runOsa(lines: string[], argv: string[] = [], timeoutMs?: number): Promise<OsaResult> {
  return runUICommand(["osascript", ...lines.flatMap((line) => ["-e", line]), ...(argv.length ? ["--", ...argv] : [])],
    undefined, { timeoutMs: timeoutMs === undefined ? TERMINAL_SCRIPT_TIMEOUT_MS : Math.min(timeoutMs, TERMINAL_SCRIPT_TIMEOUT_MS) });
}

/** The controlling tty of a pid (`ttys003`), or "" when it has none. */
async function ttyOf(pid: number): Promise<string> {
  try {
    const result = await runUICommand(["ps", "-o", "tty=", "-p", String(pid)]);
    if (result.timedOut || result.exitCode !== 0) return "";
    const tty = result.text.trim();
    return !tty || tty === "??" ? "" : tty;
  } catch {
    return "";
  }
}

/** Press a single key in the session — Enter accepts a permission dialog's highlighted option, Down moves to the next one, Escape dismisses it. */
async function injectKeyInTransaction(
  cfg: Config,
  sessionPid: number | undefined,
  key: "Enter" | "Escape" | "Down",
  beforeInject?: () => boolean | Promise<boolean>,
  options: InjectTextOptions = {},
): Promise<InjectTextResult> {
  const osa = safeOsa(options.osa ?? runOsa);
  const ttyForPid = options.ttyForPid ?? ttyOf;
  const mayInject = async (): Promise<boolean> => beforeInject ? await beforeInject() : true;
  const interrupted = (): InjectTextResult => ({ via: "none", interrupted: true });
  if (!sessionPid) return { via: "none" }; // never press keys in an unknown window
  const bare = key !== "Down";
  const pane = await (options.findTmuxPane ?? findTmuxPane)(sessionPid);
  if (pane) {
    if (!(await mayInject())) return interrupted();
    const guarded = await guardSend(sessionPid, { pane }, osa, options, bare);
    if (guarded) return guarded;
    const r = await (options.sendTmuxKeys ?? sendTmuxKeys)(pane, key, false);
    if (r.exitCode === 0) return { via: "tmux" };
  }
  if (!cfg.keystrokeFallback) {
    if (!(await mayInject())) return interrupted();
    return { via: "none" };
  }
  const tty = await ttyForPid(sessionPid);
  const refused = tty ? raiseFailure(await focusSessionWindow(tty, osa)) : "window-not-focusable";
  if (refused) {
    if (!(await mayInject())) return interrupted();
    return failed(refused);
  }
  const ready = await waitForSessionFront(tty, osa, options.sleep ?? Bun.sleep, mayInject, options);
  if (ready === "interrupted") return interrupted();
  if (ready !== "ready") return failed(ready);
  const guarded = await guardSend(sessionPid, { tty }, osa, options, bare);
  if (guarded) return guarded;
  const keyCode = key === "Enter" ? 36 : key === "Down" ? 125 : 53;
  const pressed = await focusedAction(tty, osa, [`tell application "System Events" to key code ${keyCode}`]);
  return osaSucceeded(pressed)
    ? { via: "osascript-focused" } : failed(osaFailure(pressed));
}

/**
 * Reveal the session's Terminal window/tab WITHOUT stealing keyboard focus.
 *
 * Selecting the tab is a background-safe scriptable write; raising is the
 * Accessibility `AXRaise` action, which surfaces the window WITHOUT activating
 * Terminal (your keystrokes keep flowing to whatever you're typing in) and
 * WITHOUT switching Spaces. The one thing it can't do — because macOS layers
 * windows per-app — is lift the terminal above a *different* frontmost app that's
 * covering it; there it silently no-ops, and the caller should lean on the audio
 * cue instead of a focus-stealing `activate`. Uses the same Accessibility grant
 * conch already needs for keystroke injection — no new permission.
 */
async function revealSessionWindowInTransaction(sessionPid: number, osa: OsaRunner, ttyForPid: (pid: number) => Promise<string>): Promise<boolean> {
  try {
    const tty = await ttyForPid(sessionPid);
    if (!tty) return false;
    const script = `${terminalTabLookup(tty)}
if conchTab = 0 then return "notfound"
tell application "Terminal"
  set w to window id conchWindow
  set selected tab of w to tab conchTab of w
  set winName to name of w
end tell
try
  tell application "System Events" to perform action "AXRaise" of (first window of process "Terminal" whose name is winName)
end try
return "ok"`;
    const result = await osa([script]);
    return osaSucceeded(result) && result.text.trim() === "ok";
  } catch {
    return false;
  }
}

/**
 * Bring the Terminal window/tab hosting this tty to the front, ACTIVATING it
 * (steals focus) — only for injection, where keystrokes must land in it. The
 * session pid's controlling tty (ps) matches Terminal's per-tab `tty` property.
 */
export async function focusSessionWindow(tty: string, osa: OsaRunner, timeoutMs?: number): Promise<OsaResult> {
  try {
    const script = `${terminalTabLookup(tty)}
if conchTab = 0 then return "notfound"
tell application "Terminal"
  activate
  set w to window id conchWindow
  set index of w to 1
  set selected tab of w to tab conchTab of w
end tell
return "ok"`;
    return await osa([script], undefined, timeoutMs);
  } catch {
    return { text: "", timedOut: false, exitCode: -1 };
  }
}

/** The AppleScript that names what a keystroke would land in right now. */
export const FRONT_TTY_SCRIPT = `
tell application "System Events" to set frontName to name of first application process whose frontmost is true
if frontName is not "Terminal" then return "front:" & frontName
tell application "Terminal" to return tty of selected tab of front window`;

/**
 * The longest the whole focus step (every look, the one re-raise and the look after it) holds the UI lock: one
 * osascript timeout, about what the single look after a 300 ms settle could take before the step became a loop
 * (2026-12-02). Each call gets what is left, not a timeout of its own.
 */
const FOCUS_STEP_MAX_MS = TERMINAL_SCRIPT_TIMEOUT_MS;

/** Let an activated window settle, but never press a key unless the session's tty is in front. */
async function waitForSessionFront(
  tty: string, osa: OsaRunner, sleep: (ms: number) => Promise<void>, mayInject: () => Promise<boolean>, options: InjectTextOptions,
): Promise<"ready" | "interrupted" | NonNullable<InjectTextResult["reason"]>> {
  const now = options.now ?? Date.now;
  const started = now();
  const deadline = started + 1_500;
  const left = (): number => started + FOCUS_STEP_MAX_MS - now();
  let last: OsaResult | undefined;
  let raised = false;
  // The attempt bound also makes an injected, instantaneous sleep deterministic in tests.
  for (let attempt = 0; attempt < 15; attempt++) {
    // The settle floor was 300 ms until 2026-12-02. A person at the Mac should confirm that no first characters are
    // lost when the raise switches Spaces.
    await sleep(100);
    if (!(await mayInject())) return "interrupted";
    if (left() <= 0) break;
    last = await osa([FRONT_TTY_SCRIPT], undefined, left());
    if (!(await mayInject())) return "interrupted";
    if (osaSucceeded(last)) {
      if (last.text.trim() === `/dev/${tty}`) return "ready";
      if (!raised && left() > 0) {
        raised = true;
        const refused = raiseFailure(await focusSessionWindow(tty, osa, left()));
        if (refused) { logWrongFront(last, options); return refused; }
        // Check once after the re-raise even if the first probe used the settle window, within the step's deadline.
        continue;
      }
    } else if (PERMISSION_REFUSED.has(osaFailure(last))) {
      // A probe that failed is looked at again, like a wrong window, unless it is a permission conch lacks.
      break;
    }
    if (now() >= deadline) break;
  }
  logWrongFront(last, options);
  return last && !osaSucceeded(last) ? osaFailure(last) : "front-window-changed";
}

const PERMISSION_REFUSED: ReadonlySet<string> = new Set(["accessibility-permission-denied", "automation-permission-denied"]);

/**
 * Why raising the session's tab didn't bring it forward, or undefined when it did. A tab the raise can't find
 * ("notfound": the session's tab closed, or it left Terminal) is the window's doing, not the Mac's permissions.
 */
function raiseFailure(result: OsaResult): NonNullable<InjectTextResult["reason"]> | undefined {
  if (!osaSucceeded(result)) return osaFailure(result);
  return result.text.trim() === "ok" ? undefined : "window-not-focusable";
}

function logWrongFront(last: OsaResult | undefined, options: InjectTextOptions): void {
  // The probe returns an app process name, never a window title. A Terminal tty
  // identifies another window but is not useful (or appropriate) in the log.
  const front = last?.text.trim() ?? "";
  const name = front.startsWith("front:") ? front.slice(6).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 120)
    : front.startsWith("/dev/") ? "Terminal (another window)" : "unknown";
  const line = `front window is not the session's (${name || "unknown"}) — not typing`;
  options.steps?.push(line);
  if (process.env.CONCH_DEBUG_INJECT !== "0") appendCapped(INJECT_DEBUG_LOG, `${line}\n`, INJECT_DEBUG_LOG_MAX_BYTES);
}

/**
 * The question `focusedAction` asks inside the script, right before a key: is
 * Terminal still in front, and is its front tab still this session's (the tty
 * travels as the last argv item)? Exported so an action that presses more than
 * once can ask it again between presses.
 */
export const FOCUS_GUARD_LINES: readonly string[] = [
  "-- conch-focus-guard",
  'tell application "System Events" to set frontName to name of first application process whose frontmost is true',
  'if frontName is not "Terminal" then return "front-window-changed"',
  'tell application "Terminal" to set frontTty to tty of selected tab of front window',
  'if frontTty is not (last item of argv) then return "front-window-changed"',
];

/** Check focus and issue the key in one script, without an inter-process gap. */
export function focusedAction(tty: string, osa: OsaRunner, action: string[], argv: string[] = [], clipboardVersion?: number): Promise<OsaResult> {
  return osa([
    ...(clipboardVersion === undefined ? [] : ['use framework "AppKit"', "use scripting additions"]),
    "on run argv",
    ...FOCUS_GUARD_LINES,
    ...(clipboardVersion === undefined ? [] : [
      "set pasteboard to current application's NSPasteboard's generalPasteboard()",
      'if (pasteboard\'s changeCount() as integer) is not (item 1 of argv as integer) then return "clipboard-changed"',
    ]),
    ...action,
    'return "ok"',
    "end run",
  ], [...argv, ...(clipboardVersion === undefined ? [] : [String(clipboardVersion)]), `/dev/${tty}`]);
}

export function toClipboard(text: string): Promise<void> {
  return withUITransaction(() => writeClipboard(text));
}
async function writeClipboard(text: string): Promise<void> {
  const result = await runUICommand(["pbcopy"], text);
  if (result.timedOut || result.exitCode !== 0) throw new Error("Clipboard write failed");
}

/**
 * The tmux pane whose shell is an ancestor of the session's pid, named with its server (`qualifyPane`): conch's
 * own server first, where its background sessions run, then the user's default one.
 */
export async function findTmuxPane(sessionPid: number): Promise<string | null> {
  let ancestors: Set<number> | undefined;
  for (const server of tmuxServers()) {
    let panes: Array<{ pid: number; id: string }>;
    try {
      const result = await runUICommand([...server, "list-panes", "-a", "-F", "#{pane_pid} #{pane_id}"]);
      if (result.timedOut || result.exitCode !== 0) continue; // no such server
      panes = result.text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [pid, id] = line.split(" ");
          return { pid: Number(pid), id: id ?? "" };
        });
    } catch {
      continue;
    }
    if (!panes.length) continue;
    ancestors ??= await ancestorPids(sessionPid);
    for (const pane of panes) {
      if (ancestors.has(pane.pid)) return qualifyPane(server, pane.id);
    }
  }
  return null;
}

async function ancestorPids(pid: number): Promise<Set<number>> {
  const seen = new Set<number>([pid]);
  let current = pid;
  for (let i = 0; i < 20 && current > 1; i++) {
    try {
      const result = await runUICommand(["ps", "-o", "ppid=", "-p", String(current)]);
      if (result.timedOut || result.exitCode !== 0) break;
      const out = result.text;
      const ppid = Number(out.trim());
      if (!ppid || ppid <= 1 || seen.has(ppid)) break;
      seen.add(ppid);
      current = ppid;
    } catch {
      break;
    }
  }
  return seen;
}
