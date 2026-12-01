import { describe, expect, test } from "bun:test";
import { acceptStarter, checkAgentClose, keepTreeStarters, recordStarted, resumedSinceClose, startedUnder, type LiveSession, type StartedSessions } from "../src/agent-close.ts";
import { isMacAppOnlyRequest } from "../src/phone-bridge.ts";

// 2026-11-24, Tyler: "the add is tools for agents to close sessions they've started ect". A lead started two workers
// through conch; one of them started a helper from its own shell. Tyler's own session and another agent's are beside them.
const live: LiveSession[] = [
  { sessionId: "lead", label: "Lead", status: "working" },
  { sessionId: "worker-done", label: "Fix round S2", status: "waiting" },
  { sessionId: "worker-busy", label: "Fix round S8", status: "working" },
  { sessionId: "helper", label: "Helper", status: "waiting", startedBy: "worker-busy" },
  { sessionId: "tylers", label: "Tyler's own", status: "waiting" },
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

  // 2026-12-01, Tyler: "don't forget for u and your agents to close old sessions in conch when done pls". A closed Codex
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
    expect(startedUnder("worker-busy", helperEnded, keepTreeStarters(store, live, 10)).map((one) => one.sessionId)).toEqual(["helper"]);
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
    // One no longer listed has nothing to come back as.
    expect(resumedSinceClose(closed.watch, [])).toEqual({ watch: new Map(), resumed: [] });
  });

  test("a phone can neither list nor close, nor say who started a session", () => {
    expect(isMacAppOnlyRequest({ kind: "session-start", backend: "claude", wait: true, startedBy: "lead" })).toBe(true);
    expect(isMacAppOnlyRequest({ kind: "session-start", backend: "claude" })).toBe(false);
    expect(isMacAppOnlyRequest({ kind: "agent-sessions", action: "close", caller: "lead", sessions: ["worker-done"] })).toBe(true);
    expect(isMacAppOnlyRequest({ kind: "control-envelope", body: { kind: "agent-sessions", action: "list", caller: "lead" } })).toBe(true);
  });
});
