/**
 * `conch agent message`: one agent session's message to another, through conch (2026-11-12; first-class 2026-12-03).
 *
 * 2026-11-12: the user asked whether agents could message each other in conch yet, and how it would show in his
 * conversation when they did. Claude Code's SendMessage reaches another Claude session on this Mac and nothing else: a
 * Codex session can neither send one nor be sent one. 2026-12-03: the user asked for agents to be able to message each
 * other through conch soon, having found that the ones that already did were only Claude Code sessions using their own
 * channels. `conch message` existed, outside `conch agent`, and no agent was told of it. conch already types into every
 * kind of session it shows, so this is that path, with what makes it one agent speaking to another rather than the user
 * typing:
 *
 *   - It is framed (`conchPeerFraming`): the receiver is told who sent it, that it is a peer's information and requests
 *     and not its user's instructions, and how to answer; both ends of conch show it as a message between sessions.
 *   - The sender is the session the process on the connection runs under, walked up its process tree by the daemon
 *     (`caller`), never a claim in the request; a session conch can't place can't send. It goes only to a session named
 *     exactly: an id, a label, a registry or folder name, never part of one, never two at once.
 *   - It is held, not refused, while the receiver can't be typed into (a dialog open, a Terminal window while someone is
 *     using the Mac, no terminal yet), and typed in once it can be, in order, for `PEER_HOLD_MS`; then it expires and the
 *     sender is told on its next message command. The sender hears "delivered" or "waiting" as it is.
 *   - It is limited per sender and per pair, so two agents answering each other can't run all night.
 *   - Who sent which message to whom, its length and its state are kept (`PeerJournal`), never its words: those live in
 *     memory only, so a message still waiting when the daemon stops is lost, and said to be.
 *   - A reply to a message its sender is still `--wait`ing on is handed to that wait, never typed in as well.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requestOfDaemon } from "./agent-close.ts";
import { CODEX_THREAD_ENV, sessionForShell, unverified, type CallerBinding, type CallerPidDependencies } from "./caller-session.ts";
import { conchHome } from "./home.ts";
import type { TurnEvent } from "./hook.ts";
import type { SendFailure } from "./inject.ts";
import { transcriptFormatFor } from "./agent-adapter.ts";
import { readConversationTail, type WindowIdentity } from "./conversation.ts";
import { conchPeerFraming, MESSAGE_WAIT_DEFAULT_S, MESSAGE_WAIT_MAX_S } from "./peer-messages.ts";
import { Breaker, type BreakerPolicy } from "./runaway.ts";
import { assistantTail, tailCursor } from "./transcript-tail.ts";
import { parseWindowKey } from "./window-key.ts";

/** The longest message: a long brief fits, and the request stays far inside a 64 KiB control frame. */
export const PEER_MESSAGE_MAX_CHARS = 16_000;

/**
 * One sender to one session: 12 in ten minutes, enough for a lead handing a worker a task and its follow-ups, then a
 * pause that grows if it keeps on (10, 30, 60 minutes). Two agents answering each other are bounded by it, each way.
 */
export const PEER_PAIR_POLICY: BreakerPolicy = {
  limit: 12,
  windowMs: 10 * 60_000,
  cooldownsMs: [10 * 60_000, 30 * 60_000, 60 * 60_000],
  calmMs: 2 * 60 * 60_000,
};

/** One sender to everyone: 40 in ten minutes, a lead directing a small team. */
export const PEER_SENDER_POLICY: BreakerPolicy = {
  limit: 40,
  windowMs: 10 * 60_000,
  cooldownsMs: [10 * 60_000, 30 * 60_000, 60 * 60_000],
  calmMs: 2 * 60 * 60_000,
};

/** How long conch holds a message it can't type in yet before it expires. */
export const PEER_HOLD_MS = 30 * 60_000;

/** How long after each try a held message is tried again: 15 s, 30 s, then every minute. */
export const PEER_RETRY_MS: readonly number[] = [15_000, 30_000, 60_000];

/** How long a send waits on its first try before answering: past it, the message is "waiting" while conch types. */
export const PEER_DELIVER_WITHIN_MS = 20_000;

/** The most messages held for one session at once. */
export const PEER_WAITING_PER_TARGET = 20;

/** How long a message's words stay in memory for `--show`, and how far back `--list` looks. */
export const PEER_KEEP_MS = 24 * 60 * 60_000;

/** How many messages each side of `--list` shows: the newest. */
const PEER_LIST_MAX = 30;

/** How often a `--wait` looks for its answer. */
const PEER_WAIT_POLL_MS = 1_000;

/** What `conch agent message` asks the daemon. `caller` is the session the client takes itself to be (see `caller`). */
export type PeerMessageRequest =
  | { kind: "peer-message"; action: "send"; to?: string; replyTo?: string; text: string; wait?: number; caller?: string }
  | { kind: "peer-message"; action: "list"; caller?: string }
  | { kind: "peer-message"; action: "show"; msgId: string; caller?: string };

/** Why a message was not taken. */
export type PeerRefusal =
  | "invalid"
  | "unsupported"
  | "unverified-caller"
  | "no-such-session"
  | "ambiguous"
  | "partial-name"
  | "self"
  | "not-addressable"
  | "unknown-message"
  | "not-yours"
  | "rate-limited"
  | "auto-submit-off"
  | "too-many-waiting";

/**
 * Where a message is. `waiting`: conch holds it, to type in when the receiver can take it. `delivered`: in the
 * receiver's prompt (or queued in it behind its running turn, or read with `--show`, or handed to a `--wait`).
 * `uncertain`: typed in, but not seen to go in, so never typed again. `expired`: never typed in.
 */
export type PeerState = "waiting" | "delivered" | "uncertain" | "expired";

/** A message as `--list` and `--show` say it: `answered` once its receiver has replied to it. */
export interface PeerMessageView {
  msgId: string;
  from: string;
  fromLabel: string;
  to: string;
  toLabel: string;
  at: number;
  replyTo?: string;
  chars?: number;
  state: PeerState | "answered";
  why?: string;
  /** A waiting message's expiry. */
  until?: number;
  answeredBy?: string;
}

/** What a `--wait` came back with. */
export type PeerWaitOutcome =
  | { answered: { msgId: string; text: string; at: number } }
  | { turnEnded: string }
  | { expired: string }
  | { timedOut: number };

export type PeerMessageReply =
  | {
    kind: "peer-message-sent";
    msgId: string;
    session: string;
    label: string;
    state: PeerState;
    why?: string;
    until?: number;
    waited?: PeerWaitOutcome;
    /** What became of this session's earlier messages that it hasn't been told: an expiry, chiefly. */
    notices?: string[];
  }
  | { kind: "peer-messages"; you: { session: string; label: string }; received: PeerMessageView[]; sent: PeerMessageView[]; notices?: string[] }
  | { kind: "peer-message-shown"; message: PeerMessageView & { text?: string; textGone?: string } }
  | { kind: "peer-message-refused"; code: PeerRefusal; error: string; retryAt?: number };

const SESSION_CLAIM = /^[\w.:#-]{1,200}$/;

/** The request as the control server reads it; null for any other body, `error` for a malformed one. */
export function decodePeerMessageRequest(value: unknown): PeerMessageRequest | { error: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (body.kind !== "peer-message") return null;
  // `callerPid` from a CLI of before 2026-12-03 is a claim, and never read: the connection's own process is.
  if (body.callerPid !== undefined && (typeof body.callerPid !== "number" || !Number.isSafeInteger(body.callerPid) || body.callerPid <= 1)) {
    return { error: "callerPid must be the calling process's pid" };
  }
  if (body.caller !== undefined && (typeof body.caller !== "string" || !SESSION_CLAIM.test(body.caller))) return { error: "caller is a session id" };
  const caller = typeof body.caller === "string" ? { caller: body.caller } : {};
  const action = body.action ?? "send";
  if (action === "list") return { kind: "peer-message", action, ...caller };
  if (action === "show") {
    const msgId = typeof body.msgId === "string" ? body.msgId.trim() : "";
    if (!/^[\w-]{1,80}$/.test(msgId)) return { error: "msgId is a message id" };
    return { kind: "peer-message", action, msgId, ...caller };
  }
  if (action !== "send") return { error: "action is send, list or show" };
  const to = typeof body.to === "string" ? body.to.trim() : undefined;
  const replyTo = typeof body.replyTo === "string" ? body.replyTo.trim() : undefined;
  if (body.to !== undefined && (to === undefined || !to || to.length > 300)) return { error: "to names a session" };
  if (body.replyTo !== undefined && (!replyTo || !/^[\w-]{1,80}$/.test(replyTo))) return { error: "replyTo is a message id" };
  if (!to && !replyTo) return { error: "name the session to message, or the message to reply to" };
  if (typeof body.text !== "string" || !body.text.trim()) return { error: "the message is empty" };
  if (body.text.length > PEER_MESSAGE_MAX_CHARS) {
    return { error: `the message is ${body.text.length} characters; the most is ${PEER_MESSAGE_MAX_CHARS}` };
  }
  // `true` is the older CLI's word for the default wait.
  const wait = body.wait === true ? MESSAGE_WAIT_DEFAULT_S : body.wait;
  if (wait !== undefined && (typeof wait !== "number" || !Number.isSafeInteger(wait) || wait < 1 || wait > MESSAGE_WAIT_MAX_S)) {
    return { error: `wait is 1 to ${MESSAGE_WAIT_MAX_S} seconds` };
  }
  return {
    kind: "peer-message",
    action: "send",
    ...(to ? { to } : {}),
    ...(replyTo ? { replyTo } : {}),
    text: body.text,
    ...(typeof wait === "number" ? { wait } : {}),
    ...caller,
  };
}

/** A request and the daemon's one answer to it, over the socket. */
export function requestPeerMessage(socketPath: string, request: PeerMessageRequest, timeoutMs: number): ReturnType<typeof requestOfDaemon> {
  return requestOfDaemon(socketPath, request, (reply) => typeof reply.kind === "string" && reply.kind.startsWith("peer-message"),
    "the daemon's answer wasn't about a message", timeoutMs);
}

/** A live session a message may name, with conch's label for it. */
export interface PeerMessageSession {
  sessionId: string;
  label: string;
  agentSessionId?: string;
  name?: string;
  cwd?: string;
  pid?: number;
  /** A subagent's row: nothing can be typed into it. */
  parentSessionId?: string;
  transcriptPath?: string;
  /** As the row shows it: a message to a session at work joins its turn rather than starting one. */
  status?: "working" | "waiting" | "needs" | null;
  /**
   * Why nothing can ever be typed into it, when that is so and won't pass by waiting: a Codex thread no process has open,
   * or one on Codex's shared server with no window conch can tell (the row's `noTerminal`). Such a message is refused.
   */
  unreachable?: string;
}

/**
 * The one session a name means, exactly: its id, the agent's own id, its label, its registry name, its folder's name.
 * The first of those with a match decides; two matches there are refused, as is a name that is only part of one.
 */
export function resolvePeerTarget(
  query: string,
  sessions: readonly PeerMessageSession[],
): { session: PeerMessageSession } | { code: "no-such-session" | "ambiguous" | "partial-name"; error: string } {
  const q = query.trim().toLowerCase();
  const is = (value: string | undefined) => value !== undefined && value.toLowerCase() === q;
  const steps: Array<(session: PeerMessageSession) => boolean> = [
    (session) => is(session.sessionId),
    (session) => is(session.agentSessionId),
    (session) => is(session.label),
    (session) => is(session.name) || is(session.cwd?.split("/").filter(Boolean).pop()),
  ];
  const named = (session: PeerMessageSession) => `${session.sessionId} ("${session.label}")`;
  for (const step of steps) {
    const matches = sessions.filter(step);
    if (matches.length === 1) return { session: matches[0]! };
    if (matches.length > 1) {
      return {
        code: "ambiguous",
        error: `"${query.trim()}" names ${matches.length} live sessions, so none was sent to; name one by id: ${matches.map(named).join(", ")}`,
      };
    }
  }
  const partial = sessions.filter((session) => session.label.toLowerCase().includes(q) || session.name?.toLowerCase().includes(q));
  if (partial.length) {
    return {
      code: "partial-name",
      error: `"${query.trim()}" is only part of a name, and a message goes only to a session named exactly: ${partial.map(named).join(", ")}`,
    };
  }
  const live = sessions.filter((session) => !session.parentSessionId).map((session) => `"${session.label}"`);
  return { code: "no-such-session", error: `no live session is named "${query.trim()}". Live: ${live.join(", ") || "none"}` };
}

/** A message, as the journal keeps it: who to whom, when, how long and where it got, never the words. */
export interface PeerJournalEntry {
  msgId: string;
  from: string;
  fromLabel: string;
  to: string;
  toLabel: string;
  at: number;
  replyTo?: string;
  chars?: number;
  /** Absent on a line from before 2026-12-03, when only delivered messages were kept: delivered. */
  state?: PeerState;
  why?: string;
  deliveredAt?: number;
  /** The receiver's first reply to it. */
  answeredBy?: string;
  /** The sender has been told it expired or wasn't seen to go in. */
  told?: true;
}

/** Where messages are remembered, for `--reply`, `--list` and `--show` after a restart. `add` saves an entry's latest. */
export interface PeerJournal {
  add(entry: PeerJournalEntry): void;
  find(msgId: string): PeerJournalEntry | undefined;
  /** Every message's latest, oldest first. */
  all(): PeerJournalEntry[];
}

const JOURNAL_KEEP = 1_000;

export function peerJournalPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "peer-messages.jsonl");
}

/**
 * The journal in a file, one line a save, the latest line for a message the one that counts; the newest `JOURNAL_KEEP`
 * messages kept, written again whole when the lines grow past them. A line that doesn't read is skipped.
 */
export function fileJournal(path = peerJournalPath()): PeerJournal {
  let entries: Map<string, PeerJournalEntry> | undefined;
  let lines = 0;
  const load = (): Map<string, PeerJournalEntry> => {
    if (entries) return entries;
    entries = new Map();
    try {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        lines += 1;
        try {
          const entry = JSON.parse(line) as PeerJournalEntry;
          if (typeof entry?.msgId === "string" && typeof entry.from === "string" && typeof entry.to === "string") {
            entries.delete(entry.msgId);
            entries.set(entry.msgId, entry);
          }
        } catch {}
      }
    } catch {}
    while (entries.size > JOURNAL_KEEP) entries.delete(entries.keys().next().value!);
    return entries;
  };
  return {
    add(entry) {
      const kept = load();
      kept.delete(entry.msgId);
      kept.set(entry.msgId, entry);
      while (kept.size > JOURNAL_KEEP) kept.delete(kept.keys().next().value!);
      try {
        if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        if (lines + 1 > JOURNAL_KEEP * 2.5) {
          writeFileSync(path, [...kept.values()].map((line) => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });
          lines = kept.size;
        } else {
          appendFileSync(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
          lines += 1;
        }
      } catch {}
    },
    find: (msgId) => load().get(msgId),
    all: () => [...load().values()],
  };
}

export function memoryJournal(): PeerJournal {
  const entries = new Map<string, PeerJournalEntry>();
  return {
    add: (entry) => { entries.delete(entry.msgId); entries.set(entry.msgId, { ...entry }); },
    find: (msgId) => entries.get(msgId),
    all: () => [...entries.values()],
  };
}

/** A session's newest reply as it stands: the cursor `--wait` compares, its words, and whether its turn is still going. */
export interface PeerReplyTail {
  cursor: string;
  text: string;
  midTurn: boolean;
}

export interface PeerMessengerDeps {
  /**
   * Which session is asking: the process on the other end of the connection (the kernel's word, `peerPid`), walked up
   * to the session it runs under (caller-session.ts `sessionForShell`). `claimed` is the session the client takes itself
   * to be: it decides only among the threads a Codex app-server on that walk hosts, and must otherwise agree.
   */
  caller(peerPid: number | null, claimed?: string): Promise<CallerBinding>;
  /** The live sessions conch publishes, with its labels: the only ones a message may name or come from. */
  sessions(): readonly PeerMessageSession[];
  /** Deliver the framed message through the inject path; the voice loop's answer (`deliverPeerMessage`). */
  deliver(event: TurnEvent): Promise<unknown>;
  /** For `--wait`: the receiver's newest reply now. */
  replyTail?(session: PeerMessageSession): Promise<PeerReplyTail | undefined>;
  autoSubmit(): boolean;
  journal: PeerJournal;
  log(message: string): void;
  now?: () => number;
  newId?: () => string;
  /** How a `--wait` sleeps between looks; Bun.sleep when absent. */
  sleep?: (ms: number) => Promise<void>;
  /** `PEER_DELIVER_WITHIN_MS` when absent. */
  deliverWithinMs?: number;
}

/**
 * The session a message comes from: the process on the other end of the connection (the kernel's word), walked up its
 * process tree to the first session's process (caller-session.ts `sessionForShell`), as `conch agent` in a session's
 * shell, or its MCP server, runs under that session. A Codex app-server on the way hosts many threads under one pid:
 * `claimed`, the session the client takes itself to be (CODEX_THREAD_ID in its shell, the thread on its MCP call), picks
 * one among the threads THAT app-server hosts and no other. A claim the walk contradicts is refused, and so is a
 * connection the kernel didn't place (`proofUnavailable`: this Mac's kernel didn't answer the daemon's start-up check).
 */
export async function placePeerCaller(
  peerPid: number | null,
  claimed: string | undefined,
  dependencies: CallerPidDependencies & { proofUnavailable?: string },
): Promise<CallerBinding> {
  if (dependencies.proofUnavailable !== undefined) return unverified(dependencies.proofUnavailable);
  if (peerPid === null) return unverified("the connection didn't say which process opened it");
  const { binding } = await sessionForShell({ ...dependencies, pid: peerPid, env: claimed ? { [CODEX_THREAD_ENV]: claimed } : {} });
  if (binding.status === "verified" && claimed && parseWindowKey(claimed).sessionId !== parseWindowKey(binding.session.sessionId).sessionId) {
    return unverified(`this says it is from ${claimed}, but it came from session ${binding.session.sessionId}: conch goes by the process that asked`);
  }
  return binding;
}

/** A session's reply as it stands (`PeerReplyTail`), read with the row's registry entry, so a shared session's window reads its own branch. */
export async function replyTailOf(transcriptPath: string, sessionId: string, window?: WindowIdentity): Promise<PeerReplyTail> {
  const tail = assistantTail(await readConversationTail(transcriptPath, sessionId, transcriptFormatFor(transcriptPath), { window }));
  return { cursor: tailCursor(tail), text: tail.text, midTurn: tail.midTurn };
}

/** A message id short enough to type in a reply: twelve hex digits. */
export function newPeerMessageId(): string {
  return randomBytes(6).toString("hex");
}

/**
 * The reasons a try gives before any key is typed (the voice loop's and the inject's own codes), which pass or may: the
 * message is held and tried again. Any other may have left the words typed, and is never tried again.
 */
const NOTHING_TYPED: ReadonlySet<string> = new Set([
  "would-take-focus", "session-awaiting-permission", "session-awaiting-answer", "session-account-question", "hosted-app-unavailable",
  "session-not-routable", "window-not-focusable", "keystroke-fallback-off", "system-dialog-blocking", "front-window-changed",
  "clipboard-changed", "clipboard-unavailable", "clipboard-unpreservable", "automation-permission-denied",
  "session-ended", "session-stopped", "parked-unreachable", "not-live", "auto-submit-off",
]);

/** Why a held message is waiting, as a clause for its sender. */
export function peerDeliveryReason(reason: string, label: string): string {
  switch (reason) {
    case "session-awaiting-permission":
      return `"${label}" has a permission prompt open, which keys typed now would answer`;
    case "session-awaiting-answer":
      return `"${label}" has a question or dialog open, which keys typed now would answer`;
    case "session-account-question":
      return `"${label}" is asking which account to use since the login changed, and its first choice, which keys typed now would take, exits it`;
    case "would-take-focus":
      return `"${label}" runs in a Terminal window, which conch brings forward only once nobody has used the Mac for a minute`;
    case "session-not-routable":
      return `"${label}" has no terminal conch can type into now (a background job with no window, or a Codex thread conch can't place)`;
    case "window-not-focusable":
    case "front-window-changed":
    case "system-dialog-blocking":
      return `conch couldn't bring "${label}"'s Terminal window forward`;
    case "hosted-app-unavailable":
      return `the Codex app isn't answering for "${label}"`;
    case "session-ended":
    case "session-stopped":
      return `"${label}" isn't running in its terminal any more; a resume brings it back`;
    case "parked-unreachable":
      return `conch couldn't bring "${label}" back from the background`;
    case "not-live":
      return `"${label}" isn't running now`;
    case "auto-submit-off":
      return "auto-submit is off, so conch types only what its user sends";
    default:
      return `conch couldn't type into "${label}" (${reason})`;
  }
}

/** A message as the messenger holds it: the journal's entry, its words while they are kept, and its tries. */
interface Held extends PeerJournalEntry {
  state: PeerState;
  text?: string;
  tries: number;
  nextTryAt: number;
  /** The delivery's own code for why it is held. */
  reason?: string;
  /** A `--wait` will want the receiver's reply cursor from before it is typed in. */
  wantsCursor?: true;
  /** That cursor; absent when the receiver was at work, whose next turn's end wouldn't be an answer to this. */
  cursor?: string;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * The messenger: one `handle` per request on the socket, `tick` on the daemon's timer to type in what is held, and
 * `sendFrom` for a message conch sends for a session it has already placed (a team's task to its lead). Every refusal
 * says why in words for the sending agent; nothing is typed anywhere unless every check passed.
 */
export function createPeerMessenger(deps: PeerMessengerDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? newPeerMessageId;
  const sleep = deps.sleep ?? Bun.sleep;
  const breakers = new Map<string, Breaker>();
  const breaker = (key: string, what: string, policy: BreakerPolicy): Breaker => {
    let found = breakers.get(key);
    if (!found) {
      found = new Breaker({ name: key, what, policy, now });
      breakers.set(key, found);
      // One per sender and pair seen, which is a handful; bounded all the same.
      if (breakers.size > 512) breakers.delete(breakers.keys().next().value!);
    }
    return found;
  };
  const refused = (code: PeerRefusal, error: string, extra: { retryAt?: number } = {}): PeerMessageReply =>
    ({ kind: "peer-message-refused", code, error, ...extra });

  // What the journal holds, read once. A message still waiting when the daemon stopped had its words in memory only.
  let held: Map<string, Held> | undefined;
  const records = (): Map<string, Held> => {
    if (held) return held;
    held = new Map();
    for (const entry of deps.journal.all()) {
      const state = entry.state ?? "delivered";
      const record: Held = { ...entry, state, tries: 0, nextTryAt: 0 };
      if (state === "waiting") {
        record.state = "expired";
        record.why = `${entry.why ? `${entry.why}; then ` : ""}conch restarted before it could type it in, and it keeps a waiting message's words only in memory`;
        deps.journal.add(entryOf(record));
      }
      held.set(entry.msgId, record);
    }
    return held;
  };
  const entryOf = (record: Held): PeerJournalEntry => {
    const { text: _text, tries: _tries, nextTryAt: _next, reason: _reason, wantsCursor: _wants, cursor: _cursor, ...entry } = record;
    return entry;
  };
  const save = (record: Held): void => deps.journal.add(entryOf(record));
  const remember = (record: Held): void => {
    const all = records();
    all.set(record.msgId, record);
    while (all.size > JOURNAL_KEEP) all.delete(all.keys().next().value!);
    save(record);
  };
  const view = (record: Held): PeerMessageView => ({
    msgId: record.msgId, from: record.from, fromLabel: record.fromLabel, to: record.to, toLabel: record.toLabel, at: record.at,
    ...(record.replyTo ? { replyTo: record.replyTo } : {}),
    ...(record.chars !== undefined ? { chars: record.chars } : {}),
    state: record.answeredBy ? "answered" : record.state,
    ...(record.why ? { why: record.why } : {}),
    ...(record.state === "waiting" ? { until: record.at + PEER_HOLD_MS } : {}),
    ...(record.answeredBy ? { answeredBy: record.answeredBy } : {}),
  });

  /** The `--wait`s under way, by the message each waits on: called with the reply when it comes. */
  const waiters = new Map<string, (outcome: PeerWaitOutcome) => void>();

  /** What this session sent and hasn't heard became of: an expiry, or a message not seen to go in. Told once. */
  function notices(sessionId: string): string[] {
    const told: string[] = [];
    for (const record of records().values()) {
      if (record.from !== sessionId || record.told || (record.state !== "expired" && record.state !== "uncertain")) continue;
      record.told = true;
      save(record);
      told.push(record.state === "expired"
        ? `your message ${record.msgId} to "${record.toLabel}" expired without being typed in: ${record.why ?? "conch couldn't type it in"}`
        : `your message ${record.msgId} to "${record.toLabel}" was typed in but not seen to go in (${record.why ?? ""}); look with conch agent tail before sending it again`);
    }
    return told;
  }

  function delivered(record: Held, why?: string): void {
    record.state = "delivered";
    record.deliveredAt = now();
    record.reason = undefined;
    if (why) record.why = why;
    else delete record.why;
    save(record);
    deps.log(`message ${record.msgId} from "${record.fromLabel}" to "${record.toLabel}" (${record.chars ?? 0} chars): delivered${why ? ` (${why})` : ""}`);
    // A reply that reached the sender of the message it answers: that message is answered.
    const original = record.replyTo ? records().get(record.replyTo) : undefined;
    if (original && original.to === record.from && original.from === record.to && !original.answeredBy) {
      original.answeredBy = record.msgId;
      save(original);
    }
  }

  function expire(record: Held): void {
    record.state = "expired";
    record.why = `${record.why ?? "conch couldn't type it in"}; conch held it for ${Math.round(PEER_HOLD_MS / 60_000)} minutes`;
    save(record);
    deps.log(`message ${record.msgId} from "${record.fromLabel}" to "${record.toLabel}" (${record.chars ?? 0} chars): expired (${record.reason ?? "never typed in"})`);
  }

  function hold(record: Held, reason: string, why: string): "waiting" {
    const changed = record.reason !== reason;
    record.state = "waiting";
    record.reason = reason;
    record.why = why;
    record.nextTryAt = now() + (PEER_RETRY_MS[Math.min(Math.max(record.tries - 1, 0), PEER_RETRY_MS.length - 1)] ?? 60_000);
    if (changed) {
      save(record);
      deps.log(`message ${record.msgId} from "${record.fromLabel}" to "${record.toLabel}" (${record.chars ?? 0} chars): waiting (${reason})`);
    }
    return "waiting";
  }

  /** One try at typing a held message in. */
  async function attempt(record: Held): Promise<PeerState> {
    if (now() >= record.at + PEER_HOLD_MS) {
      expire(record);
      return "expired";
    }
    const target = deps.sessions().find((session) => session.sessionId === record.to);
    if (!target) return hold(record, "not-live", peerDeliveryReason("not-live", record.toLabel));
    if (!deps.autoSubmit()) return hold(record, "auto-submit-off", peerDeliveryReason("auto-submit-off", target.label));
    if (record.text === undefined) {
      expire(record);
      return "expired";
    }
    record.tries += 1;
    if (record.wantsCursor && record.cursor === undefined && target.status !== "working") {
      const tail = await deps.replyTail?.(target).catch(() => undefined);
      if (tail) record.cursor = tail.cursor;
    }
    const event: TurnEvent = {
      type: "inject",
      sessionId: target.sessionId,
      label: target.label,
      announce: conchPeerFraming({
        fromSession: record.from, fromName: record.fromLabel, msgId: record.msgId, text: record.text,
        ...(record.replyTo ? { replyTo: record.replyTo } : {}),
      }),
      peer: true,
    };
    const outcome = await deps.deliver(event).catch((): SendFailure => ({ delivered: false, reason: "delivery-threw", uncertain: true }));
    // Read --show while it was being typed in: it is delivered already.
    if (record.state !== "waiting") return record.state;
    if (outcome === true || outcome === "staged") {
      delivered(record);
      return "delivered";
    }
    const failure = outcome && typeof outcome === "object" ? outcome as SendFailure : undefined;
    const reason = failure?.reason || "delivery-failed";
    if (NOTHING_TYPED.has(reason) && failure?.uncertain !== true) return hold(record, reason, peerDeliveryReason(reason, target.label));
    record.state = "uncertain";
    record.reason = reason;
    record.why = `conch typed it into "${target.label}" but couldn't see it go in (${reason})`;
    save(record);
    deps.log(`message ${record.msgId} from "${record.fromLabel}" to "${record.toLabel}" (${record.chars ?? 0} chars): not confirmed (${reason})`);
    return "uncertain";
  }

  /** The tries under way, by the session they are for: one at a time each, in the order the messages came. */
  const pumping = new Map<string, Promise<void>>();
  function pump(sessionId: string, now_ = false): Promise<void> {
    const running = pumping.get(sessionId);
    if (running) return running;
    let force = now_;
    const run = (async () => {
      for (;;) {
        const head = [...records().values()].find((record) => record.to === sessionId && record.state === "waiting");
        if (!head || (!force && head.nextTryAt > now())) return;
        force = false;
        if (await attempt(head) === "waiting") return;
      }
    })().catch((error: unknown) => deps.log(`messages to ${sessionId}: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => pumping.delete(sessionId));
    pumping.set(sessionId, run);
    return run;
  }

  /** Until the receiver replies to it, its turn ends without one, it expires, or the wait runs out. */
  async function waitForAnswer(record: Held, seconds: number): Promise<PeerWaitOutcome> {
    const deadline = now() + seconds * 1000;
    let answered: PeerWaitOutcome | undefined;
    waiters.set(record.msgId, (outcome) => { answered = outcome; });
    try {
      while (!answered && now() < deadline) {
        if (record.state === "expired") return { expired: record.why ?? "" };
        if (record.state === "delivered" && record.cursor !== undefined && deps.replyTail) {
          const target = deps.sessions().find((session) => session.sessionId === record.to);
          const tail = target ? await deps.replyTail(target).catch(() => undefined) : undefined;
          // Its reply comes within the turn it is answered in, so a turn ended without one has none. The turn has ended
          // only when its row says so: an agent's words before a tool call are the transcript's newest text too, and a
          // Codex worker that said "I'll send the reply" was taken for done four seconds before its reply landed (2026-12-03).
          const atWork = target?.status === "working";
          if (!answered && !atWork && tail && tail.cursor !== record.cursor && !tail.midTurn && tail.text.trim()) return { turnEnded: tail.text };
        }
        if (!answered) await sleep(Math.max(1, Math.min(PEER_WAIT_POLL_MS, deadline - now())));
      }
      return answered ?? { timedOut: seconds };
    } finally {
      waiters.delete(record.msgId);
    }
  }

  async function send(
    me: PeerMessageSession,
    request: { to?: string; replyTo?: string; text: string; wait?: number },
  ): Promise<PeerMessageReply> {
    const sessions = deps.sessions();
    let target: PeerMessageSession | undefined;
    const replyTo = request.replyTo;
    let original: Held | undefined;
    if (replyTo) {
      original = records().get(replyTo);
      if (!original) {
        return refused("unknown-message", `conch delivered no message ${replyTo}. A message Claude Code delivered (SendMessage) is answered with SendMessage to its sender; or name the session: conch agent message <session> --reply ${replyTo} "…"`);
      }
      if (original.to !== me.sessionId && original.from !== me.sessionId) return refused("not-yours", `message ${replyTo} was between two other sessions.`);
    }
    if (request.to) {
      const found = resolvePeerTarget(request.to, sessions);
      if (!("session" in found)) return refused(found.code, found.error);
      target = found.session;
    } else if (original) {
      // The receiver answers the sender; the sender may follow up its own message.
      const other = original.to === me.sessionId ? original.from : original.to;
      target = sessions.find((session) => session.sessionId === other);
      if (!target) {
        const label = original.to === me.sessionId ? original.fromLabel : original.toLabel;
        return refused("no-such-session", `"${label}", which message ${replyTo} was ${original.to === me.sessionId ? "from" : "to"}, isn't live now.`);
      }
    }
    if (!target) return refused("no-such-session", "name the session to message, or the message to reply to");
    if (target.sessionId === me.sessionId) return refused("self", "that is this session; a message goes to another one.");
    if (target.parentSessionId) {
      return refused("not-addressable", `"${target.label}" is a subagent inside another session, and nothing can be typed into it; message its session, or use SendMessage from inside it.`);
    }
    if (target.unreachable) return refused("not-addressable", `conch can't type into "${target.label}": ${target.unreachable}.`);
    if (!deps.autoSubmit()) return refused("auto-submit-off", "auto-submit is off, so conch types only what its user sends.");

    const pair = breaker(`peer-message:${me.sessionId}>${target.sessionId}`, `messages from "${me.label}" to "${target.label}"`, PEER_PAIR_POLICY);
    const all = breaker(`peer-message:${me.sessionId}`, `messages from "${me.label}"`, PEER_SENDER_POLICY);
    const blocked = [pair, all].find((guard) => !guard.allows());
    if (blocked) {
      const retryAt = now() + blocked.waitMs();
      return refused("rate-limited", `too many ${blocked.what} in ${Math.round(blocked.policy.windowMs / 60_000)} minutes (at most ${blocked.policy.limit}); conch takes another after ${clock(retryAt)}. If the two of you are going back and forth, stop and tell your user what you need.`, { retryAt });
    }
    const holding = [...records().values()].filter((record) => record.to === target!.sessionId && record.state === "waiting").length;
    if (holding >= PEER_WAITING_PER_TARGET) {
      return refused("too-many-waiting", `conch already holds ${holding} messages for "${target.label}", which can't take them yet; wait for those (conch agent messages shows them).`);
    }
    pair.record();
    all.record();

    const msgId = newId();
    const record: Held = {
      msgId, from: me.sessionId, fromLabel: me.label, to: target.sessionId, toLabel: target.label, at: now(),
      chars: request.text.length, state: "waiting", text: request.text, tries: 0, nextTryAt: now(),
      ...(replyTo ? { replyTo } : {}),
      ...(request.wait ? { wantsCursor: true as const } : {}),
    };
    const sent = ():PeerMessageReply & { kind: "peer-message-sent" } => ({
      kind: "peer-message-sent", msgId, session: target!.sessionId, label: target!.label, state: record.state,
      ...(record.why ? { why: record.why } : {}),
      ...(record.state === "waiting" ? { until: record.at + PEER_HOLD_MS } : {}),
    });
    // The answer to a message its sender is still waiting on goes to that wait, not into its prompt as well.
    const waiter = original && original.to === me.sessionId && original.from === target.sessionId ? waiters.get(original.msgId) : undefined;
    if (waiter) {
      remember(record);
      delivered(record, `handed to "${target.label}", which was waiting on its message ${original!.msgId}`);
      waiter({ answered: { msgId, text: request.text, at: now() } });
      return withNotices(sent(), me.sessionId);
    }
    remember(record);
    deps.log(`message ${msgId} from "${me.label}" to "${target.label}" (${request.text.length} chars): taken`);
    const tried = pump(target.sessionId, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([tried, new Promise<void>((resolve) => { timer = setTimeout(resolve, deps.deliverWithinMs ?? PEER_DELIVER_WITHIN_MS); })]);
    clearTimeout(timer);
    if (record.state === "waiting" && !record.why) record.why = `conch is still typing it into "${target.label}"`;
    // Said in this answer, so not again on the next command.
    if ((record.state === "uncertain" || record.state === "expired") && !record.told) {
      record.told = true;
      save(record);
    }
    const reply = sent();
    if (request.wait) reply.waited = await waitForAnswer(record, request.wait);
    return withNotices(reply, me.sessionId);
  }

  function withNotices<T extends PeerMessageReply & { notices?: string[] }>(reply: T, sessionId: string): T {
    const told = notices(sessionId);
    return told.length ? { ...reply, notices: told } : reply;
  }

  function list(me: PeerMessageSession): PeerMessageReply {
    const since = now() - PEER_KEEP_MS;
    const recent = [...records().values()].filter((record) => record.at >= since);
    const received = recent.filter((record) => record.to === me.sessionId
      && (record.state === "waiting" || ((record.state === "delivered" || record.state === "uncertain") && !record.answeredBy)));
    const sent = recent.filter((record) => record.from === me.sessionId);
    return withNotices({
      kind: "peer-messages",
      you: { session: me.sessionId, label: me.label },
      received: received.slice(-PEER_LIST_MAX).map(view),
      sent: sent.slice(-PEER_LIST_MAX).map(view),
    }, me.sessionId);
  }

  function show(me: PeerMessageSession, msgId: string): PeerMessageReply {
    const record = records().get(msgId);
    if (!record) return refused("unknown-message", `conch has no message ${msgId}`);
    if (record.from !== me.sessionId && record.to !== me.sessionId) return refused("not-yours", `message ${msgId} was between two other sessions.`);
    // Read by its receiver while it waits: it has it, so it isn't typed in as well.
    if (record.to === me.sessionId && record.state === "waiting" && record.text !== undefined) delivered(record, "read with --show");
    const words = record.text !== undefined
      ? { text: record.text }
      : { textGone: "conch keeps a message's words only in memory, for a day, and these are gone" };
    return { kind: "peer-message-shown", message: { ...view(record), ...words } };
  }

  async function handle(request: PeerMessageRequest, peerPid: number | null): Promise<PeerMessageReply> {
    const binding = await deps.caller(peerPid, request.caller).catch((error: unknown) => ({
      status: "unverified" as const, reason: error instanceof Error ? error.message : String(error),
    }));
    if (binding.status !== "verified") {
      return refused("unverified-caller", `conch cannot verify which session is calling (${binding.reason}), and a message has to say who it is from`);
    }
    const me = deps.sessions().find((session) => session.sessionId === binding.session.sessionId);
    if (!me) return refused("unverified-caller", "the session asking isn't one conch shows, so a message couldn't say who it is from.");
    if (request.action === "list") return list(me);
    if (request.action === "show") return show(me, request.msgId);
    return send(me, request);
  }

  return {
    handle,
    /**
     * A message from a session conch has already placed (a team's task from the agent that asked for it): sent as any
     * is, limits and all. Delivered when it went in or conch holds it to type in; not, with why, otherwise.
     */
    async sendFrom(fromSessionId: string, to: string, text: string): Promise<{ delivered: boolean; error?: string }> {
      const me = deps.sessions().find((session) => session.sessionId === fromSessionId);
      if (!me) return { delivered: false, error: "the session asking isn't one conch shows" };
      const reply = await send(me, { to, text });
      if (reply.kind === "peer-message-refused") return { delivered: false, error: reply.error };
      if (reply.kind !== "peer-message-sent" || reply.state === "expired") return { delivered: false, error: "conch couldn't type it in" };
      return { delivered: true };
    },
    /** On the daemon's timer: what has waited its turn is tried again, and what has waited too long expires. */
    tick(): void {
      const at = now();
      const due = new Set<string>();
      for (const record of records().values()) {
        if (record.state === "waiting" && !pumping.has(record.to)) {
          if (at >= record.at + PEER_HOLD_MS) expire(record);
          else if (record.nextTryAt <= at) due.add(record.to);
        }
        // Words are kept a day, for --show.
        if (record.text !== undefined && record.state !== "waiting" && at - record.at > PEER_KEEP_MS) delete record.text;
      }
      for (const sessionId of due) void pump(sessionId);
    },
    /** How many messages conch holds now. */
    waiting(): number {
      return [...records().values()].filter((record) => record.state === "waiting").length;
    },
  };
}
