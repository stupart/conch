import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { ControlFrameReader, encodeControlFrame } from "./control-framing.ts";
import { conchHome } from "./home.ts";
import type { SessionBackend } from "./agent-adapter.ts";

/**
 * An agent closes the sessions it started: `conch agent started` and `conch agent close`.
 *
 * 2026-11-24, Tyler, after an agent that had finished four fix rounds told him "I can't close sessions from here because
 * conch gives agents no command for it, so that one is yours in the app": "the add is tools for agents to close sessions
 * they've started ect".
 *
 * Whose a session is: the one that started it through conch (`conch agent start`, kept here since the daemon launches it
 * and no process tree says so), or whose process started it (`SessionInfo.startedBySessionId`), and so on up. An agent
 * closes only what is under it: never the user's own sessions, another agent's, or itself. A session that is mid-turn or
 * waiting on the user is refused unless the agent says `--force`, as the Mac app asks before it stops one's tasks.
 *
 * This module is the record, the rule and the socket request; the daemon closes (daemon.ts `agentSessions`).
 */

/**
 * Who started a session through conch, or from its own shell (`reconcileStarters`). Kept past the starter's end, so what
 * it started stays under whoever is above. `endedAt`: when its session was first seen ended, or missing from a listing,
 * since; a run of it seen long after that is its starter's only if the process tree says so.
 */
export interface StartedRecord {
  sessionId: string; by: string; at: number; endedAt?: number;
  /** The process it was last seen running as: seen running as the same one after reading ended, it never ended. */
  pid?: number;
}
export interface StartedSessions { v: 1; started: StartedRecord[] }

export const EMPTY_STARTED_SESSIONS: StartedSessions = { v: 1, started: [] };
/** The newest starts kept: a start is a line, and one older than this many others is long closed. */
export const STARTED_SESSIONS_MAX = 500;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SESSION_ID_MAX = 200;
const sessionKey = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= SESSION_ID_MAX && !CONTROL.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function startedSessionsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "started-sessions.json");
}

/** The file as it is, or nothing started when it is missing or not this shape: a record lost costs only a close. */
export function readStartedSessions(path = startedSessionsPath()): StartedSessions {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!object(raw) || raw.v !== 1 || !Array.isArray(raw.started)) return EMPTY_STARTED_SESSIONS;
    const started = raw.started.filter((one): one is StartedRecord =>
      object(one) && sessionKey(one.sessionId) && sessionKey(one.by) && typeof one.at === "number" && Number.isFinite(one.at))
      .map(({ sessionId, by, at, endedAt, pid }) => ({
        sessionId, by, at, ...(typeof endedAt === "number" && Number.isFinite(endedAt) ? { endedAt } : {}),
        ...(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
      }));
    return { v: 1, started: started.slice(-STARTED_SESSIONS_MAX) };
  } catch {
    return EMPTY_STARTED_SESSIONS;
  }
}

/** Saved whole, replaced atomically, readable by this user only. */
export function writeStartedSessions(store: StartedSessions, path = startedSessionsPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* renamed */ }
  }
}

/** One more start: a session has one starter (its latest), the newest last, the oldest dropped past the cap. */
export function recordStarted(store: StartedSessions, record: StartedRecord): StartedSessions {
  if (record.sessionId === record.by) return store;
  const started = [...store.started.filter((one) => one.sessionId !== record.sessionId), record];
  return { v: 1, started: started.slice(-STARTED_SESSIONS_MAX) };
}

/** The record without a session: it closed, or was started again by someone else. */
export function dropStarted(store: StartedSessions, sessionId: string): StartedSessions {
  return store.started.some((one) => one.sessionId === sessionId)
    ? { v: 1, started: store.started.filter((one) => one.sessionId !== sessionId) }
    : store;
}

/**
 * The record once a session under the caller has closed: its own record goes (`dropStarted`), and what it started
 * passes up to the session that started it, by `startedUnder`'s rule (its process tree's starter, then a record of this
 * run; else `by`), so a session still running under the one that closed stays under the chain that started it, and its
 * starter can still list and close it. `live` is read before the close, less any closed before it: while the closed
 * session ran, its process tree said what it started, which a record may not yet.
 */
export function closeStarted(store: StartedSessions, closed: { sessionId: string; by: string }, live: readonly LiveSession[], now: number): StartedSessions {
  const { sessionId } = closed;
  const by = startersOf(live, store)(sessionId) ?? closed.by;
  let next: StartedSessions = {
    v: 1,
    started: store.started.flatMap((one) => one.sessionId === sessionId || (one.by === sessionId && one.sessionId === by) ? []
      : one.by === sessionId ? [{ ...one, by }] : [one]),
  };
  for (const one of live) {
    if (one.ended || one.startedBy !== sessionId || one.sessionId === by) continue;
    if (next.started.some((record) => record.sessionId === one.sessionId && record.by === by)) continue;
    next = recordStarted(next, { sessionId: one.sessionId, by, at: now });
  }
  return next;
}

/**
 * How long a session may read ended, or be missing from a listing, and still be the run it was when seen running again:
 * a restart's new process registering, a Codex thread's lock passing to the new window, one listing that missed it.
 */
export const STARTED_ENDED_GRACE_MS = 90_000;

/**
 * The records against every session a complete registry read lists (`listed`), at `now`:
 * - a record's session listed ended is stamped `endedAt`, which outlasts a restart of the daemon; one seen running
 *   again within `STARTED_ENDED_GRACE_MS` was never gone, and its stamp is cleared. One merely missing from a listing is
 *   not stamped: a listing can miss a session that runs (a daemon just started, Codex's server restarting), and on
 *   2026-12-03 a lead lost six helpers' records that way and could no longer close them;
 * - one seen running later than that is its starter's if the process tree puts that starter above it, or if it runs as
 *   the very process it was last seen running as (`pid`): then it never ended, and the listing that said so was wrong.
 *   Otherwise it was run again by
 *   anyone else (the user's own `codex resume` in their Terminal), it is theirs: a Codex row has no start time for
 *   `startedUnder`'s check of the run to go by. A relaunch conch makes of it (a restart, a recovery) stamps its record
 *   afresh, ahead of now (`at`), and nothing is read into a record before that time.
 * - the process tree's starters are kept as records: once a session started from an agent's shell has ended, the tree
 *   no longer says whose it was, and its row stays shown (a closed Codex thread, for hours).
 */
export function reconcileStarters(
  store: StartedSessions, listed: readonly LiveSession[], now: number,
  dropped?: (record: StartedRecord, session: LiveSession) => void,
): StartedSessions {
  const sessions = new Map(listed.map((one) => [one.sessionId, one]));
  let changed = false;
  const started = store.started.flatMap((record): StartedRecord[] => {
    if (record.at > now) return [record];
    const session = sessions.get(record.sessionId);
    if (!session) return [record];
    if (session.ended) {
      if (record.endedAt !== undefined) return [record];
      changed = true;
      return [{ ...record, endedAt: now }];
    }
    if (record.endedAt === undefined) {
      // Running: the process it runs as is noted, for telling this run from a later one.
      if (session.pid === undefined || session.pid === record.pid) return [record];
      changed = true;
      return [{ ...record, pid: session.pid }];
    }
    changed = true;
    const { endedAt, ...kept } = record;
    const same = now - endedAt <= STARTED_ENDED_GRACE_MS || treeStarter(session, listed) === record.by
      || (record.pid !== undefined && session.pid === record.pid);
    if (!same) { dropped?.(record, session); return []; }
    return [session.pid !== undefined ? { ...kept, pid: session.pid } : kept];
  });
  let next: StartedSessions = changed ? { v: 1, started } : store;
  for (const one of listed) {
    const by = treeStarter(one, listed);
    if (!by || one.ended) continue;
    const kept = next.started.find((record) => record.sessionId === one.sessionId);
    if (kept?.by === by && kept.at >= (one.startedAt ?? 0)) continue;
    next = recordStarted(next, { sessionId: one.sessionId, by, at: now });
  }
  return next;
}

/**
 * The process tree's starter of `session`, when it names one running now. A row whose process has ended starts nothing:
 * its pid may be another process's since (after a restart, a `login`), and what runs under that is not the row's.
 */
function treeStarter(session: LiveSession, live: readonly LiveSession[]): string | undefined {
  const by = session.startedBy;
  return by !== undefined && live.some((one) => one.sessionId === by && !one.ended) ? by : undefined;
}

/** A start that says who started it: an agent's CLI on this Mac says so, never a phone (phone-bridge.ts). */
export function claimsStarter(body: unknown): boolean {
  return object(body) && (body.kind === "session-start" || body.kind === "session-fork") && body.startedBy !== undefined;
}

/** A live session as the rule reads it. `startedBy` is the process tree's answer, when it has one. */
export interface LiveSession {
  sessionId: string;
  label: string;
  status?: "working" | "waiting" | "needs";
  startedBy?: string;
  /** When its process started. A record of a start older than this was of an earlier run of the conversation. */
  startedAt?: number;
  /** The process it runs as, when the listing knows. */
  pid?: number;
  /** It has agents or tasks running in the background, or Claude Code is already asking whether to stop them. */
  backgroundWork?: true;
  /** conch's own session (its help session, the chief of staff): no agent closes it, forced or not. */
  kept?: true;
  /**
   * Its process has ended but its row still shows: a Codex thread no process has open, listed for hours after, or a
   * Claude window whose process exited. A close of it only takes the row away.
   */
  ended?: true;
  /** A reply of its is queued, being read aloud, or held for the user, who hasn't heard it, and a dismissal would drop. */
  unheard?: true;
}

/**
 * Whether a start's claim of who started it is kept. The claim is the CLI's word for its verified caller, so it must
 * name a session running now, and the process tree, where it names a starter, is the stronger evidence: a claim that
 * disagrees with it is dropped, and the tree's answer stands.
 */
export function acceptStarter(
  sessionId: string,
  claimedBy: string,
  live: readonly LiveSession[],
): { ok: true } | { ok: false; why: string } {
  if (claimedBy === sessionId) return { ok: false, why: "a session doesn't start itself" };
  if (!live.some((one) => one.sessionId === claimedBy && !one.ended)) return { ok: false, why: `${claimedBy} is not a session running now` };
  const session = live.find((one) => one.sessionId === sessionId);
  const fromTree = session ? treeStarter(session, live) : undefined;
  if (fromTree !== undefined && fromTree !== claimedBy) return { ok: false, why: `its process was started by ${fromTree}, not ${claimedBy}` };
  return { ok: true };
}

/** A session under the caller, and the session it was started by. */
export interface StartedSession extends LiveSession { by: string }

/**
 * The live sessions under `caller`: the ones it started, and the ones those started, in the order given. The process
 * tree's answer wins over conch's record of a start, and a starter that has since closed still links what it started
 * to whoever started it.
 */
export function startedUnder(caller: string, live: readonly LiveSession[], store: StartedSessions): StartedSession[] {
  const above = startersOf(live, store);
  return live.flatMap((session) => {
    const by = above(session.sessionId);
    if (session.sessionId === caller || by === undefined) return [];
    const seen = new Set([session.sessionId]);
    // The bound is the cycle guard for a record gone wrong; a real chain is a few sessions deep.
    for (let up: string | undefined = by; up !== undefined && !seen.has(up); up = above(up)) {
      if (up === caller) return [{ ...session, by }];
      seen.add(up);
    }
    return [];
  });
}

/**
 * Who is directly above a session: the process tree's starter, else conch's record of a start, if it is of this run. A
 * record is of one run: a session closed and resumed since (by the user, say) started after it, and is no longer its
 * first starter's.
 */
function startersOf(live: readonly LiveSession[], store: StartedSessions): (sessionId: string) => string | undefined {
  const startedAt = new Map(live.map((one) => [one.sessionId, one.startedAt]));
  const recorded = new Map(store.started
    .filter((one) => (startedAt.get(one.sessionId) ?? 0) <= one.at)
    .map((one) => [one.sessionId, one.by]));
  const fromTree = new Map(live.flatMap((one) => {
    const by = treeStarter(one, live);
    return by ? [[one.sessionId, by] as const] : [];
  }));
  return (sessionId) => fromTree.get(sessionId) ?? recorded.get(sessionId);
}

/**
 * A session a close may close, and what the close does: `end` its process (not one that has already ended), and
 * `dismiss` its row (2026-12-01, Tyler: "don't forget for u and your agents to close old sessions in conch when done"),
 * as the Mac's Dismiss does, so it leaves the sidebar and the phone at once and its conversation stays resumable. A
 * restart ends it and opens it again, and keeps its row.
 */
export interface AgentClose extends StartedSession { end: boolean; dismiss: boolean }

/**
 * Whether `caller` may close every session it named, now: all of them, or none with why. A session that isn't under the
 * caller is refused whatever its state; one that is busy is refused unless forced. One that has already ended is busy
 * with nothing. An agent's close removes the row even if its reply has not been heard.
 */
export function checkAgentClose(
  caller: string,
  targets: readonly string[],
  live: readonly LiveSession[],
  store: StartedSessions,
  force = false,
  restart = false,
): { ok: true; close: AgentClose[] } | { ok: false; error: string } {
  const mine = new Map(startedUnder(caller, live, store).map((one) => [one.sessionId, one]));
  const close: AgentClose[] = [];
  const refused: string[] = [];
  for (const sessionId of new Set(targets)) {
    const session = live.find((one) => one.sessionId === sessionId);
    const named = session ? JSON.stringify(session.label) : sessionId;
    const owned = mine.get(sessionId);
    const busy = !force && !session?.ended;
    if (sessionId === caller) refused.push("that is your own session: an agent closes the sessions it started, not itself");
    else if (!session) refused.push(`${sessionId} is not a live session`);
    else if (session.kept) refused.push(`${named} is conch's own session, which no agent closes`);
    else if (!owned) refused.push(`${named} wasn't started by you or by a session you started, so it isn't yours to close`);
    else if (busy && session.backgroundWork) refused.push(`${named} has agents or tasks running in the background; pass --force to stop them and close it`);
    else if (busy && session.status === undefined) refused.push(`conch can't tell whether ${named} is mid-turn; pass --force to close it anyway`);
    else if (busy && session.status === "working") refused.push(`${named} is mid-turn; close it once it has finished, or pass --force to stop it now`);
    else if (busy && session.status === "needs") refused.push(`${named} is waiting on the user for an answer; pass --force to close it anyway`);
    else close.push({ ...owned, end: restart || !session.ended, dismiss: !restart });
  }
  return refused.length ? { ok: false, error: `refused, and nothing was closed: ${refused.join("; ")}` } : { ok: true, close };
}

/** What a close does to a session's row: it leaves now, once its last reply has been heard, or stays. */
export type RowAfterClose = "now" | "once-heard" | "stays";

/**
 * A close of a session, and its row after it. The row goes only once the close is confirmed (the process ended, or
 * Codex's server unloaded it with nothing to say), never on a restart, and comes back if the session runs again
 * (`resumedSinceClose`). Unconfirmed (Codex's server never confirmed the unload, or conch could only dismiss it), the
 * row stays as it was, and so does what the session has still to say.
 *
 * The person's Close takes away only a Codex thread's row: Codex lists a thread no process has open as closed, by
 * recency, for hours after, where a Claude session's row goes with its process. A reply the user hasn't heard yet would
 * be cut off by the dismissal, so the row waits for it (`heardSinceClose`).
 *
 * An agent's close (`byAgent`) of a session it started takes the row away now, whatever runs it, unheard reply and all:
 * a worker's last reply was for the agent that started it, which has read it (daemon.ts `agentSessions`).
 */
export function rowAfterClose(close: { backend?: SessionBackend; restart: boolean; confirmed: boolean; unheard: boolean; byAgent?: boolean }): RowAfterClose {
  if (close.restart || !close.confirmed) return "stays";
  if (close.byAgent) return "now";
  if (close.backend !== "codex") return "stays";
  return close.unheard ? "once-heard" : "now";
}

/**
 * The sessions a close took off conch's list (an agent's, or the person's Close of a Codex thread) that have run again
 * since (resumed, from conch or a terminal), which go back on it. Each is watched from its close: once its row is seen
 * ended, a row seen running is a resume (one still running in a listing made before its close is not). A listing without
 * it says it has ended, and it is watched still: resumed within the grace its dismissal outlives it by (session-ledger.ts
 * `MissingClock`), it shows again. The daemon stops watching one once forgetting has let its dismissal go. `watch` maps a
 * session to whether it has been seen ended.
 */
export function resumedSinceClose(
  watch: ReadonlyMap<string, boolean>,
  rows: ReadonlyArray<{ sessionId: string; ended: boolean }>,
): { watch: Map<string, boolean>; resumed: string[] } {
  const listed = new Map(rows.map((row) => [row.sessionId, row.ended]));
  const next = new Map<string, boolean>();
  const resumed: string[] = [];
  for (const [sessionId, seenEnded] of watch) {
    const ended = listed.get(sessionId) ?? true;
    if (seenEnded && !ended) resumed.push(sessionId);
    else next.set(sessionId, seenEnded || ended);
  }
  return { watch: next, resumed };
}

/**
 * The person's closed Codex threads whose rows wait for the user to hear a
 * reply they hadn't at the close: the rows to take away now, heard since, and those still waiting. One run again since (resumed) or no longer listed waits no more,
 * and its row stays. `waiting` maps a session to whether it has been seen ended (`resumedSinceClose`); so does each one
 * to take away.
 */
export function heardSinceClose(
  waiting: ReadonlyMap<string, boolean>,
  rows: ReadonlyArray<{ sessionId: string; ended: boolean; unheard: boolean }>,
): { waiting: Map<string, boolean>; dismiss: Array<{ sessionId: string; ended: boolean }> } {
  const listed = new Set(rows.map((row) => row.sessionId));
  const seen = resumedSinceClose(new Map([...waiting].filter(([sessionId]) => listed.has(sessionId))), rows);
  const unheard = new Set(rows.filter((row) => row.unheard).map((row) => row.sessionId));
  const dismiss = [...seen.watch].filter(([sessionId]) => !unheard.has(sessionId)).map(([sessionId, ended]) => ({ sessionId, ended }));
  for (const { sessionId } of dismiss) seen.watch.delete(sessionId);
  return { waiting: seen.watch, dismiss };
}

/** `conch agent started` and `conch agent close`, as the daemon gets them. `caller` is the session the CLI verified. */
export type AgentSessionsRequest =
  | { kind: "agent-sessions"; action: "list"; caller: string }
  | { kind: "agent-sessions"; action: "close"; caller: string; sessions: string[]; force?: true; restart?: true };

/** The most sessions one close names. */
export const AGENT_CLOSE_MAX = 8;

/** Not this request at all (null), what was wrong with it, or the request. */
export function decodeAgentSessionsRequest(body: unknown): AgentSessionsRequest | { error: string } | null {
  if (!object(body) || body.kind !== "agent-sessions") return null;
  if (!sessionKey(body.caller)) return { error: "caller is the calling session's id" };
  if (body.action === "list") return { kind: "agent-sessions", action: "list", caller: body.caller };
  if (body.action !== "close") return { error: "action is list or close" };
  if (!Array.isArray(body.sessions) || !body.sessions.length || body.sessions.length > AGENT_CLOSE_MAX || !body.sessions.every(sessionKey)) {
    return { error: `sessions is a list of 1–${AGENT_CLOSE_MAX} session ids` };
  }
  if ((body.force !== undefined && body.force !== true) || (body.restart !== undefined && body.restart !== true)) {
    return { error: "force and restart are true when present" };
  }
  return {
    kind: "agent-sessions",
    action: "close",
    caller: body.caller,
    sessions: [...new Set(body.sessions as string[])],
    ...(body.force ? { force: true as const } : {}),
    ...(body.restart ? { restart: true as const } : {}),
  };
}

/** A close waits on each session's own exit (up to 55 s, and once more when a forced one is asked about its tasks), one after another. */
export const agentSessionsReplyMs = (request: AgentSessionsRequest): number =>
  request.action === "list" ? 10_000 : 15_000 + 115_000 * request.sessions.length;

/** One request and the daemon's one answer, over the socket: `answers` says whether a reply is this request's, and `older` what one that isn't means. */
export function requestOfDaemon(
  socketPath: string,
  request: Record<string, unknown>,
  answers: (reply: Record<string, unknown>) => boolean,
  older: string,
  timeoutMs: number,
): Promise<{ ok: true; reply: Record<string, unknown> } | { ok: false; reason: "daemon-down" | "no-reply" | "older"; diagnostic?: string }> {
  return new Promise((resolve) => {
    const socket = connect({ path: socketPath, allowHalfOpen: true });
    const reader = new ControlFrameReader();
    let connected = false;
    let settled = false;
    const finish = (result: Awaited<ReturnType<typeof requestOfDaemon>>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down", diagnostic: "timed out" }), timeoutMs);
    socket.on("connect", () => {
      connected = true;
      socket.write(encodeControlFrame(JSON.stringify(request)));
    });
    socket.on("data", (data) => {
      if (settled) return;
      try {
        const line = reader.push(typeof data === "string" ? Buffer.from(data) : data);
        if (line === undefined) return;
        const reply = JSON.parse(line) as Record<string, unknown>;
        // A daemon from before this reads the request as a malformed turn and says so (`session-error`).
        finish(object(reply) && answers(reply) ? { ok: true, reply } : { ok: false, reason: "older", diagnostic: older });
      } catch (error) {
        finish({ ok: false, reason: "no-reply", diagnostic: error instanceof Error ? error.message : String(error) });
      }
    });
    socket.on("error", (error) => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down", diagnostic: error.message }));
    socket.on("close", () => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down" }));
  });
}

/** An `agent-sessions` request and the daemon's one answer, over the socket. */
export function requestAgentSessions(
  socketPath: string,
  request: AgentSessionsRequest,
  timeoutMs = agentSessionsReplyMs(request),
): ReturnType<typeof requestOfDaemon> {
  return requestOfDaemon(socketPath, request, (reply) => reply.kind === "agent-sessions" || reply.kind === "agent-sessions-error",
    "the daemon's answer wasn't about started sessions", timeoutMs);
}
