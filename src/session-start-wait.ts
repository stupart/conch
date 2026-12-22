import type { SessionBackend } from "./agent-adapter.ts";
import type { SessionInfo } from "./sessions.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * Starting a session for an agent, and answering once it runs (`conch_start`; daemon.ts `startLiveSession`).
 *
 * 2026-11-10: the user, on choosing which account a session runs on, described one session using another account to
 * start an agent through conch for him because its own was out of credits. The agent that asked waits for the new
 * session's id, to read its reply with `conch_transcript_tail`. A new conversation's id is the agent's own to choose,
 * so conch knows the session by where it runs: the Terminal tab or the background host this start opened. Both launch
 * with `exec`, so the agent is the tab's shell, or the pane's own process, by then. The wait itself is the fork's
 * (`awaitForkStart`).
 */

/** A start conch is waiting to see: where it runs, and what was already running before it. */
export interface PendingStart {
  backend: SessionBackend;
  /** When it was asked for (epoch ms). */
  at: number;
  /** The sessions conch already had when it was asked for: none of them is the new one. */
  before: ReadonlySet<string>;
  /** A resume may reuse an id that was in the old listing; the new tty or pane still proves which process it is. */
  resuming?: string;
  /** The Terminal tab it opened (`ttys012`). */
  tty?: string;
  /** Or conch's background host's session for it (`conch-<uuid>`). */
  backgroundId?: string;
}

export interface StartLookups {
  /** A process's controlling tty, as `ps -o tty=` says it; empty or "??" when it has none. */
  ttyOf(pid: number): Promise<string>;
  /** The process a background host's session runs (its pane's), by the session's name. */
  backgroundPid(name: string): Promise<number | undefined>;
}

/** How much earlier than the ask a session may say it started and still be this one: the registry's clock slack. */
const CLOCK_SLACK_MS = 10_000;

const bareTty = (tty: string) => tty.trim().replace(/^\/dev\//, "");

/**
 * The session a start opened, once conch has it: not one it had before, of the same agent, a session of its own (not a
 * subagent's row), started no earlier than the ask, and running where the start opened (`tty`, or the background host's
 * pane). Undefined until then.
 */
export async function startedSessionFor(
  sessions: Iterable<SessionInfo>,
  pending: PendingStart,
  look: StartLookups,
): Promise<SessionInfo | undefined> {
  let backgroundPid: number | undefined;
  let lookedForPane = false;
  for (const session of sessions) {
    const pid = session.pid ?? session.agentPid;
    if (!pid || session.parentSessionId) continue;
    if (pending.before.has(session.sessionId)
      && (!pending.resuming || (session.agentSessionId ?? parseWindowKey(session.sessionId).sessionId) !== pending.resuming)) continue;
    if ((session.backend ?? "claude") !== pending.backend) continue;
    if (session.startedAt !== undefined && session.startedAt < pending.at - CLOCK_SLACK_MS) continue;
    if (pending.tty) {
      if (bareTty(await look.ttyOf(pid).catch(() => "")) === bareTty(pending.tty)) return session;
    } else if (pending.backgroundId) {
      if (!lookedForPane) {
        backgroundPid = await look.backgroundPid(pending.backgroundId).catch(() => undefined);
        lookedForPane = true;
      }
      if (backgroundPid === pid) return session;
    }
  }
}

/**
 * How long a start that outlasts the agent's wait is still looked for after it, to be labelled and kept as its
 * starter's. 2026-12-21: on a heavily loaded Mac about ten background starts came up after the wait, and none was
 * labelled, given its starter or put in its starter's project team, so they sat outside it under their agent's own
 * names, and their starter couldn't close them.
 */
export const LATE_START_WITHIN_MS = 10 * 60_000;

/** A start's session, once conch has it, and its label then. */
export interface SeenStart {
  sessionId: string;
  label: string;
}

/** What a start an agent waits on is followed with (daemon.ts `startLiveSession`). */
export interface StartFollow {
  /** Its session, once conch has it (`startedSessionFor`); undefined until then. */
  find(): Promise<SeenStart | undefined>;
  /** The agent's wait on it (`awaitForkStart`), given the promise of it. */
  wait(seen: Promise<{ forkId: string; label: string }>): Promise<{ forkId: string; label: string } | { running: string }>;
  /** Whether what the start opened has gone since: its tab's agent, or its background host's session. */
  gone(): Promise<boolean>;
  /** The label asked for, given (`renameSessionLabel`): the label it has then. */
  rename(sessionId: string, from: string, to: string): string;
  /** Kept as the session's starter when the claim holds (daemon.ts `keepStarter`), which puts it in that starter's team. */
  keepStarter(sessionId: string, by: string): void;
  /** Started again by the user, or by an agent conch couldn't verify: no longer its first starter's. */
  dropStarter(sessionId: string): void;
  log(line: string): void;
  /** The daemon is closing: nothing more is looked for, or given. */
  stopped(): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface StartAsked {
  backend: SessionBackend;
  /** Where it runs, in words: "conch's background host (conch-<uuid>)". */
  where: string;
  label?: string;
  /**
   * An agent's start, and the starter conch verified, if it could. Absent for the chief of staff's, which is the chief
   * only when seen within the wait (daemon.ts `startChief`), so it isn't looked for after it.
   */
  agent?: { by?: string };
}

/**
 * Follow a start until its session is seen, and give it what was asked once it is (its label, its starter), once:
 * within the agent's wait, answered with it; else answered with where it runs, and looked for every `lateEveryMs`
 * for `lateWithinMs` after, until what it runs in has gone or the daemon closes.
 */
export async function followStart(
  follow: StartFollow,
  asked: StartAsked,
  options: { everyMs?: number; lateEveryMs?: number; lateWithinMs?: number } = {},
): Promise<SeenStart | { running: string }> {
  const { everyMs = 1_000, lateEveryMs = 5_000, lateWithinMs = LATE_START_WITHIN_MS } = options;
  let phase: "waiting" | "after" | "done" = "waiting";
  let after = 0;
  const look = async (): Promise<SeenStart | "gone" | "out of time" | undefined> => {
    while (phase !== "done" && !follow.stopped()) {
      const seen = await follow.find();
      if (seen) return seen;
      if (phase === "after") {
        if (await follow.gone()) return "gone";
        if (follow.now() - after >= lateWithinMs) return "out of time";
      }
      await follow.sleep(phase === "after" ? lateEveryMs : everyMs);
    }
    return undefined;
  };
  const looked = look();
  const give = (seen: SeenStart, late: boolean): SeenStart => {
    let label = seen.label;
    if (asked.label && asked.label !== label) label = follow.rename(seen.sessionId, label, asked.label);
    follow.log(`the ${asked.backend} session an agent started is "${label}"${late ? " (seen after the wait)" : ""}`);
    if (asked.agent?.by) follow.keepStarter(seen.sessionId, asked.agent.by);
    else if (asked.agent) follow.dropStarter(seen.sessionId);
    return { sessionId: seen.sessionId, label };
  };
  const adopted = looked.then((seen) => {
    if (typeof seen === "object") return { forkId: seen.sessionId, label: seen.label };
    throw new Error("stopped looking");
  });
  adopted.catch(() => {});
  let answer: Awaited<ReturnType<StartFollow["wait"]>>;
  try {
    answer = await follow.wait(adopted);
  } catch (error) {
    phase = "done";
    throw error;
  }
  if ("forkId" in answer) {
    phase = "done";
    return give({ sessionId: answer.forkId, label: answer.label }, false);
  }
  if (!asked.agent) {
    phase = "done";
    return answer;
  }
  after = follow.now();
  phase = "after";
  const unseen = `the ${asked.backend} session an agent started in ${asked.where}`;
  void looked.then((seen) => {
    if (seen === undefined || follow.stopped()) return;
    if (seen === "gone") return follow.log(`${unseen} ended before conch saw it`);
    if (seen === "out of time") return follow.log(`${unseen} wasn't seen within ${Math.round(lateWithinMs / 60_000)} minutes of the wait, so conch stopped looking for it`);
    try {
      give(seen, true);
    } catch (error) {
      follow.log(`${unseen} was seen after the wait, but couldn't be given its label and starter: ${(error as Error).message}`);
    }
  });
  return answer;
}
