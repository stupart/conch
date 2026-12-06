import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptStarter, checkAgentClose, closeStarted, heardSinceClose, readStartedSessions, reconcileStarters, recordStarted, resumedSinceClose, rowAfterClose, startedUnder, writeStartedSessions,
  type LiveSession, type StartedSessions,
} from "../src/agent-close.ts";
import { isMacAppOnlyRequest } from "../src/phone-bridge.ts";

// 2026-11-24: the user asked for tools that let agents close the sessions they started. A lead started two workers
// through conch; one of them started a helper from its own shell. The user's own session and another agent's are beside them.
const live: LiveSession[] = [
  { sessionId: "lead", label: "Lead", status: "working" },
  { sessionId: "worker-done", label: "Fix round S2", status: "waiting" },
  { sessionId: "worker-busy", label: "Fix round S8", status: "working" },
  { sessionId: "helper", label: "Helper", status: "waiting", startedBy: "worker-busy" },
  { sessionId: "tylers", label: "The user's own", status: "waiting" },
  { sessionId: "other-agents", label: "Someone else's worker", status: "waiting" },
  { sessionId: "asking", label: "Asking", status: "needs" },
];
const store: StartedSessions = [
  { sessionId: "worker-done", by: "lead", at: 1 },
  { sessionId: "worker-busy", by: "lead", at: 2 },
  { sessionId: "other-agents", by: "another-lead", at: 3 },
  { sessionId: "asking", by: "lead", at: 4 },
].reduce(recordStarted, { v: 1, started: [] } as StartedSessions);

describe("an agent closes the sessions it started", () => {
  test("the sessions under a lead are the ones it started and the ones those started", () => {
    expect(startedUnder("lead", live, store).map((one) => [one.sessionId, one.by])).toEqual([
      ["worker-done", "lead"], ["worker-busy", "lead"], ["helper", "worker-busy"], ["asking", "lead"],
    ]);
    expect(startedUnder("worker-busy", live, store).map((one) => one.sessionId)).toEqual(["helper"]);
    expect(startedUnder("tylers", live, store)).toEqual([]);
  });

  test("a finished session it started closes, and so does one started under it", () => {
    const checked = checkAgentClose("lead", ["worker-done", "helper"], live, store);
    expect(checked.ok && checked.close.map((one) => one.sessionId)).toEqual(["worker-done", "helper"]);
  });

  test("the user's session, another agent's and its own are refused, forced or not, and nothing else closes with them", () => {
    for (const target of ["tylers", "other-agents", "lead", "gone"]) {
      expect(checkAgentClose("lead", ["worker-done", target], live, store, true).ok, target).toBe(false);
    }
  });

  test("a session mid-turn or asking the user is refused until the agent forces it", () => {
    expect(checkAgentClose("lead", ["worker-busy"], live, store).ok).toBe(false);
    expect(checkAgentClose("lead", ["asking"], live, store).ok).toBe(false);
    const forced = checkAgentClose("lead", ["worker-busy", "asking"], live, store, true);
    expect(forced.ok && forced.close.map((one) => one.sessionId)).toEqual(["worker-busy", "asking"]);
  });

  test("conch's own help session is never an agent's to close, even one it started and forces", () => {
    const withHelp: LiveSession[] = [...live, { sessionId: "help", label: "conch help", status: "waiting", startedBy: "lead", kept: true }];
    expect(checkAgentClose("lead", ["help"], withHelp, store, true).ok).toBe(false);
  });

  test("a start's claimed starter is kept only when it is a running session the process tree doesn't contradict", () => {
    expect(acceptStarter("new", "lead", [...live, { sessionId: "new", label: "New" }])).toEqual({ ok: true });
    expect(acceptStarter("new", "nobody-running", live).ok).toBe(false);
    expect(acceptStarter("helper", "lead", live).ok).toBe(false); // its process was started by worker-busy
    expect(acceptStarter("lead", "lead", live).ok).toBe(false);
  });

  test("the process tree's starter wins over a record that names another", () => {
    const forged = recordStarted(store, { sessionId: "helper", by: "tylers", at: 9 });
    expect(startedUnder("tylers", live, forged)).toEqual([]);
    expect(startedUnder("worker-busy", live, forged).map((one) => one.sessionId)).toEqual(["helper"]);
  });

  test("a session with background work, or one conch can't read the state of, needs the flag too", () => {
    const more: LiveSession[] = [...live, { sessionId: "bg", label: "Bg", status: "waiting", startedBy: "lead", backgroundWork: true }, { sessionId: "dark", label: "Dark", startedBy: "lead" }];
    expect(checkAgentClose("lead", ["bg"], more, store).ok).toBe(false);
    expect(checkAgentClose("lead", ["dark"], more, store).ok).toBe(false);
    expect(checkAgentClose("lead", ["bg", "dark"], more, store, true).ok).toBe(true);
  });

  test("a session the user resumed after its starter's record is no longer the starter's", () => {
    const resumed = live.map((one) => (one.sessionId === "worker-done" ? { ...one, startedAt: 50 } : one));
    expect(startedUnder("lead", resumed, store).map((one) => one.sessionId)).toEqual(["worker-busy", "helper", "asking"]);
    expect(checkAgentClose("lead", ["worker-done"], resumed, store, true).ok).toBe(false);
  });

  // Review, 2026-12-02: a close dropped the sub-lead's own record, so the worker it started, still busy, was no longer
  // under the lead: gone from `started`, and its close refused as not the lead's.
  test("closing a session passes what it started, by record or from its shell, up to whoever started it", () => {
    const running: LiveSession[] = [...live, { sessionId: "sub-worker", label: "Sub worker", status: "working" }];
    const recorded = recordStarted(store, { sessionId: "sub-worker", by: "worker-done", at: 7 });
    const afterDone = running.filter((one) => one.sessionId !== "worker-done");
    const closedDone = closeStarted(recorded, { sessionId: "worker-done", by: "lead" }, running, 100);
    expect(startedUnder("lead", afterDone, closedDone).map((one) => [one.sessionId, one.by])).toEqual([
      ["worker-busy", "lead"], ["helper", "worker-busy"], ["asking", "lead"], ["sub-worker", "lead"],
    ]);
    expect(checkAgentClose("lead", ["sub-worker"], afterDone, closedDone, true).ok).toBe(true);
    // The helper was started from worker-busy's shell, and no record says so.
    const afterBusy = live.filter((one) => one.sessionId !== "worker-busy");
    expect(startedUnder("lead", afterBusy, closeStarted(store, { sessionId: "worker-busy", by: "lead" }, live, 100))
      .map((one) => [one.sessionId, one.by])).toEqual([["worker-done", "lead"], ["helper", "lead"], ["asking", "lead"]]);
  });

  // Second review, 2026-12-02: a record from an earlier run, which `startedUnder` no longer reads, decided whom the
  // closed session's workers passed to, and they left the lead's chain until the next registry pass.
  test("what a closed session started passes to its starter for this run, not to one an old record names", () => {
    const running: LiveSession[] = [
      ...live.filter((one) => one.sessionId !== "worker-done"),
      { sessionId: "worker-done", label: "Fix round S2", status: "waiting", startedBy: "lead", startedAt: 50 },
      { sessionId: "sub-worker", label: "Sub worker", status: "working" },
    ];
    const stale = [{ sessionId: "worker-done", by: "tylers", at: 1 }, { sessionId: "sub-worker", by: "worker-done", at: 60 }].reduce(recordStarted, store);
    const closed = closeStarted(stale, { sessionId: "worker-done", by: "lead" }, running, 100);
    const after = running.filter((one) => one.sessionId !== "worker-done");
    expect(startedUnder("lead", after, closed).find((one) => one.sessionId === "sub-worker")?.by).toBe("lead");
  });

  // 2026-12-01: the user reminded agents to close their old sessions in conch once done with them. A closed Codex
  // thread stayed on the sidebar for hours, and so did one whose process had ended by itself.
  test("a close takes the session off the sidebar as well as ending it, and a restart keeps it there", () => {
    const steps = (checked: ReturnType<typeof checkAgentClose>) =>
      checked.ok ? checked.close.map(({ sessionId, end, dismiss }) => ({ sessionId, end, dismiss })) : checked.error;
    expect(steps(checkAgentClose("lead", ["worker-done"], live, store))).toEqual([{ sessionId: "worker-done", end: true, dismiss: true }]);
    expect(steps(checkAgentClose("lead", ["worker-done"], live, store, false, true))).toEqual([{ sessionId: "worker-done", end: true, dismiss: false }]);
  });

  const withEnded: LiveSession[] = [
    ...live,
    { sessionId: "worker-ended", label: "Fix round S3", ended: true },
    { sessionId: "others-ended", label: "Someone else's, ended", ended: true },
  ];
  const endedStore = [
    { sessionId: "worker-ended", by: "lead", at: 5 },
    { sessionId: "others-ended", by: "another-lead", at: 6 },
  ].reduce(recordStarted, store);

  test("a session it started whose process has already ended is listed as ended, and its close only dismisses it", () => {
    expect(startedUnder("lead", withEnded, endedStore).find((one) => one.sessionId === "worker-ended"))
      .toEqual({ sessionId: "worker-ended", label: "Fix round S3", ended: true, by: "lead" });
    const checked = checkAgentClose("lead", ["worker-ended"], withEnded, endedStore);
    expect(checked.ok && checked.close.map(({ sessionId, end, dismiss }) => ({ sessionId, end, dismiss })))
      .toEqual([{ sessionId: "worker-ended", end: false, dismiss: true }]);
    // Nor can one that has ended vouch for a start.
    expect(acceptStarter("new", "worker-ended", [...withEnded, { sessionId: "new", label: "New" }]).ok).toBe(false);
  });

  test("a session started from an agent's shell is still its once its process has ended and the tree no longer says so", () => {
    const helperEnded: LiveSession[] = live.map((one) => (one.sessionId === "helper" ? { sessionId: "helper", label: "Helper", ended: true } : one));
    expect(startedUnder("worker-busy", helperEnded, store)).toEqual([]);
    expect(startedUnder("worker-busy", helperEnded, reconcileStarters(store, live, 10)).map((one) => one.sessionId)).toEqual(["helper"]);
  });

  // Review, 2026-12-01: a Codex row has no start time, so a record outlived the run it was of. An agent ran `codex` in
  // its shell (or `conch agent start`ed it); it ended; the user ran `codex resume` in their own Terminal; the agent could
  // still close it.
  const lead: LiveSession = { sessionId: "lead", label: "Lead", status: "working" };
  const minute = 60_000;
  test("ended for five minutes, then run again by someone else, a session is no longer its starter's, across a restart of the daemon", () => {
    const fromShell = reconcileStarters({ v: 1, started: [] }, [lead, { sessionId: "shell-codex", label: "Codex", status: "waiting", startedBy: "lead" }], 1_000);
    const both = recordStarted(fromShell, { sessionId: "started-codex", by: "lead", at: 2_000 });
    const ended = reconcileStarters(both, [lead, { sessionId: "shell-codex", label: "Codex", ended: true }, { sessionId: "started-codex", label: "Started", ended: true }], 3_000);
    const file = join(mkdtempSync(join(tmpdir(), "conch-started-")), "started-sessions.json");
    writeStartedSessions(ended, file);
    const resumedByUser: LiveSession[] = [lead, { sessionId: "shell-codex", label: "Codex", status: "waiting" }, { sessionId: "started-codex", label: "Started", status: "waiting" }];
    const after = reconcileStarters(readStartedSessions(file), resumedByUser, 3_000 + 5 * minute);
    expect(startedUnder("lead", resumedByUser, after)).toEqual([]);
    expect(checkAgentClose("lead", ["shell-codex"], resumedByUser, after, true).ok).toBe(false);
    // Run again from its starter's shell, it is still the starter's.
    const resumedByLead: LiveSession[] = [lead, { sessionId: "shell-codex", label: "Codex", status: "waiting", startedBy: "lead" }];
    expect(startedUnder("lead", resumedByLead, reconcileStarters(ended, resumedByLead, 3_000 + 5 * minute)).map((one) => one.sessionId)).toEqual(["shell-codex"]);
  });

  // Second review, 2026-12-01: one listing that read a session ended, or missed it, cost its starter the record.
  test("an agent's restart keeps its record, as does a listing that missed the session once", () => {
    const running: LiveSession[] = [lead, { sessionId: "worker", label: "Worker", status: "waiting" }];
    const closedForRestart: LiveSession[] = [lead, { sessionId: "worker", label: "Worker", ended: true }];
    // Its record stamped a minute ahead before the old process ends (the daemon's `refreshStarter`).
    let restarted = recordStarted({ v: 1, started: [] }, { sessionId: "worker", by: "lead", at: 10 * minute + minute });
    restarted = reconcileStarters(restarted, closedForRestart, 10 * minute + 10_000);
    restarted = reconcileStarters(restarted, running, 10 * minute + 20_000);
    expect(startedUnder("lead", running, restarted).map((one) => one.sessionId)).toEqual(["worker"]);
    // The new window takes a while past the stamp: ended for under the grace, it is the same run.
    restarted = reconcileStarters(restarted, closedForRestart, 12 * minute);
    restarted = reconcileStarters(restarted, running, 12 * minute + 45_000);
    expect(startedUnder("lead", running, restarted).map((one) => one.sessionId)).toEqual(["worker"]);
    let missed = recordStarted({ v: 1, started: [] }, { sessionId: "worker", by: "lead", at: 1_000 });
    missed = reconcileStarters(missed, [lead], 5_000);
    missed = reconcileStarters(missed, running, 6_000);
    expect(startedUnder("lead", running, missed).map((one) => one.sessionId)).toEqual(["worker"]);
  });

  // 2026-12-03: a lead started six helpers, and by the next day it could close none of them ("not started by you"):
  // their records had gone while the helpers ran on.
  test("a session a listing misses, or misreads as ended, across a restart of the daemon, is still its starter's while it runs as the same process", () => {
    const file = join(mkdtempSync(join(tmpdir(), "conch-started-")), "started-sessions.json");
    const helper: LiveSession = { sessionId: "codex-helper", label: "Codex helper", status: "waiting", pid: 4242 };
    let store = recordStarted({ v: 1, started: [] }, { sessionId: "codex-helper", by: "lead", at: 1_000 });
    store = reconcileStarters(store, [lead, helper], 2_000);
    // The last listing before the daemon stops misses it; the daemon is three minutes coming back (an install).
    writeStartedSessions(reconcileStarters(store, [lead], 3_000), file);
    store = reconcileStarters(readStartedSessions(file), [lead, helper], 3_000 + 3 * minute);
    expect(startedUnder("lead", [lead, helper], store).map((one) => one.sessionId)).toEqual(["codex-helper"]);
    // Codex's server restarts and the thread reads closed for five minutes, with its process running all the while.
    writeStartedSessions(reconcileStarters(store, [lead, { sessionId: "codex-helper", label: "Codex helper", ended: true }], 10 * minute), file);
    store = reconcileStarters(readStartedSessions(file), [lead, helper], 15 * minute);
    expect(checkAgentClose("lead", ["codex-helper"], [lead, helper], store, true).ok).toBe(true);
    // Read closed again, and this time run again as another process, by someone else: no longer the lead's.
    store = reconcileStarters(store, [lead, { sessionId: "codex-helper", label: "Codex helper", ended: true }], 20 * minute);
    const resumed: LiveSession[] = [lead, { ...helper, pid: 5151 }];
    expect(startedUnder("lead", resumed, reconcileStarters(store, resumed, 25 * minute))).toEqual([]);
  });

  // Review, 2026-12-01: after a restart a dead row's pid can be a Terminal tab's `login`, and the user's new session
  // under it read as started by that row, and so by the agent that had started the row.
  test("a row whose process has ended starts nothing, so a session under its old pid isn't its starter's", () => {
    const rows: LiveSession[] = [
      { sessionId: "lead", label: "Lead", status: "working" },
      { sessionId: "dead-worker", label: "Worker", ended: true },
      { sessionId: "users-new", label: "The user's new one", status: "waiting", startedBy: "dead-worker" },
    ];
    const recorded = recordStarted({ v: 1, started: [] }, { sessionId: "dead-worker", by: "lead", at: 1 });
    expect(startedUnder("lead", rows, reconcileStarters(recorded, rows, 2)).map((one) => one.sessionId)).toEqual(["dead-worker"]);
  });

  // Second review, 2026-12-01: refusing these pushed agents to --force whenever the user was away or in manual mode.
  test("a person's close keeps the row until the reply has been heard, unless the session resumes", () => {
    const waiting = heardSinceClose(new Map([["telling", false]]), [{ sessionId: "telling", ended: true, unheard: true }]);
    expect(waiting).toEqual({ waiting: new Map([["telling", true]]), dismiss: [] });
    expect(heardSinceClose(waiting.waiting, [{ sessionId: "telling", ended: true, unheard: false }]))
      .toEqual({ waiting: new Map(), dismiss: [{ sessionId: "telling", ended: true }] });
    // Resumed before it was heard, its row stays: it is running again.
    expect(heardSinceClose(waiting.waiting, [{ sessionId: "telling", ended: false, unheard: true }])).toEqual({ waiting: new Map(), dismiss: [] });
  });

  test("someone else's ended session is refused, forced or not", () => {
    expect(checkAgentClose("lead", ["others-ended"], withEnded, endedStore).ok).toBe(false);
    expect(checkAgentClose("lead", ["others-ended"], withEnded, endedStore, true).ok).toBe(false);
  });

  test("a session an agent closed shows again once it runs again, not while a listing from before the close has it running", () => {
    const before = resumedSinceClose(new Map([["worker-done", false]]), [{ sessionId: "worker-done", ended: false }]);
    expect(before.resumed).toEqual([]);
    const closed = resumedSinceClose(before.watch, [{ sessionId: "worker-done", ended: true }]);
    expect(closed.resumed).toEqual([]);
    const resumed = resumedSinceClose(closed.watch, [{ sessionId: "worker-done", ended: false }]);
    expect(resumed).toEqual({ watch: new Map(), resumed: ["worker-done"] });
  });

  test("a closed session that left the list and is resumed within the grace shows again", () => {
    // Its dismissal outlives one read without it by the grace now; dropping the watch at that read left it dismissed for
    // as long as it ran again.
    const unlisted = resumedSinceClose(new Map([["worker", false]]), []);
    expect(unlisted).toEqual({ watch: new Map([["worker", true]]), resumed: [] });
    expect(resumedSinceClose(unlisted.watch, [{ sessionId: "worker", ended: false }]))
      .toEqual({ watch: new Map(), resumed: ["worker"] });
  });

  test("the person's Close of a Codex thread: its row leaves now, once its last reply is heard, or stays", () => {
    // 2026-12-02: a Codex session Closed in the Mac app stayed in the sidebar for hours as "closed", listed by recency.
    const codex = { backend: "codex" as const, restart: false };
    expect(rowAfterClose({ ...codex, confirmed: true, unheard: false })).toBe("now");
    // Dismissed now, its last reply would never be read.
    expect(rowAfterClose({ ...codex, confirmed: true, unheard: true })).toBe("once-heard");
    // Codex's server was asked and never confirmed: the thread may still be open, and would never show as ended to come back.
    expect(rowAfterClose({ ...codex, confirmed: false, unheard: false })).toBe("stays");
    expect(rowAfterClose({ ...codex, restart: true, confirmed: true, unheard: false })).toBe("stays");
    // A Claude session's row goes with its process, as before.
    expect(rowAfterClose({ backend: "claude", restart: false, confirmed: true, unheard: false })).toBe("stays");
  });

  // Review, 2026-12-02: an agent's close of a hosted Codex thread that Codex never confirmed closing still took its row
  // away, and dropped what the thread had still to say.
  test("an agent's close: its row goes now once the close is confirmed, unheard reply and all, and stays when it isn't", () => {
    const agent = { restart: false, byAgent: true };
    expect(rowAfterClose({ ...agent, backend: "claude", confirmed: true, unheard: true })).toBe("now");
    expect(rowAfterClose({ ...agent, backend: "codex", confirmed: true, unheard: false })).toBe("now");
    expect(rowAfterClose({ ...agent, backend: "codex", confirmed: false, unheard: false })).toBe("stays");
    expect(rowAfterClose({ ...agent, backend: "codex", restart: true, confirmed: true, unheard: false })).toBe("stays");
  });

  test("a phone can neither list nor close, nor say who started a session", () => {
    expect(isMacAppOnlyRequest({ kind: "session-start", backend: "claude", wait: true, startedBy: "lead" })).toBe(true);
    expect(isMacAppOnlyRequest({ kind: "session-start", backend: "claude" })).toBe(false);
    expect(isMacAppOnlyRequest({ kind: "agent-sessions", action: "close", caller: "lead", sessions: ["worker-done"] })).toBe(true);
    expect(isMacAppOnlyRequest({ kind: "control-envelope", body: { kind: "agent-sessions", action: "list", caller: "lead" } })).toBe(true);
  });
});
