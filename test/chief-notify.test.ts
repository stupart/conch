import { describe, expect, test } from "bun:test";
import { ChiefWake, closedOwnerEvents, OwnersLive, type ChiefEvent, type ChiefNotice } from "../src/chief-notify.ts";
import { MISSING_GRACE_MS } from "../src/session-ledger.ts";
import { captureVerdict, InboxFile, noteSend, type ChiefInbox } from "../src/chief-inbox.ts";
import type { RouteDelivery, RouteSession } from "../src/chief-route.ts";
import { validateSocketTurnEvent } from "../src/control-server.ts";
import { AGENT_TUNABLE_SETTINGS } from "../src/mcp.ts";

function wake(outcomes: RouteDelivery[] = [], persisted?: { at?: number; fail?: boolean }) {
  const world = { now: 1_000, enabled: true, box: "" as string | null, session: { id: "chief", label: "chief", status: "working" } as RouteSession };
  const timers: Array<{ at: number; run(): void; cancelled: boolean }> = [];
  const sent: Array<ChiefNotice & { at: number }> = [];
  const landed: ChiefNotice["events"][] = [];
  const notices: Array<{ title: string; body: string; source: "conch" }> = [];
  const wake = new ChiefWake({
    enabled: () => world.enabled,
    chief: () => world.session,
    inputBox: async () => world.box,
    deliver: async (_session, notice) => { sent.push({ at: world.now, ...notice }); return outcomes.shift() ?? { delivered: true }; },
    landed: (events) => void landed.push(events),
    notifyUser: (notice) => void notices.push(notice),
    ...(persisted ? { lastSent: () => persisted.at, recordAttempt: (at: number | undefined) => { if (persisted.fail) return false; persisted.at = at; return true; } } : {}),
    now: () => world.now,
    schedule: (ms, run) => { const timer = { at: world.now + ms, run, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
    log: () => {},
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    world, wake, sent, landed, notices,
    /** The clock moves on, and every timer due by then runs, with what it awaited settled. */
    advance: async (ms: number) => {
      world.now += ms;
      for (let due = timers.filter((one) => !one.cancelled && one.at <= world.now); due.length; due = timers.filter((one) => !one.cancelled && one.at <= world.now)) {
        for (const timer of due) { timer.cancelled = true; timer.run(); }
        await settle();
      }
      await settle();
    },
  };
}

const named = (notices: Array<ChiefNotice & { at: number }>) => notices.map((one) => ({ at: one.at, events: one.events, older: one.older }));

describe("chief inbox notifications", () => {
  test("the user's route changes reach the chief as conch notices, not the user's words", async () => {
    const h = wake();
    h.world.session.status = "waiting";
    h.wake.event({ id: "i-1", kind: "route-cancelled-user" });
    h.wake.event({ id: "i-2", kind: "route-taken-back-user" });
    await h.advance(0);
    expect(h.sent[0]?.events).toEqual([{ id: "i-1", kind: "route-cancelled-user" }, { id: "i-2", kind: "route-taken-back-user" }]);
    const line = h.sent[0]!.line;
    expect(line).toContain("i-1");
    expect(line).toContain("i-2");
    const recorded = noteSend({ v: 1, items: [] }, line, "conch", 1_000);
    expect(captureVerdict({ text: line, sends: recorded.sends!, at: 1_001 }).file).toBe(false);
  });

  test("agents cannot set chief-notify", () => {
    expect(AGENT_TUNABLE_SETTINGS as readonly string[]).not.toContain("chief-notify");
  });

  test("changes are batched into one notice of the newest twenty, at most once a minute, with ids and no label or note text", async () => {
    const h = wake();
    h.world.session = { id: "chief#500", label: "chief", status: "waiting" };
    for (let n = 1; n <= 22; n += 1) h.wake.event({ id: `i-${n}`, kind: "needs-you", by: "owner", label: "Harbor lead", delivery: 5 });
    h.wake.event({ id: "i-23", kind: "done", by: "chief" });
    await h.advance(0);
    expect(named(h.sent)).toEqual([{ at: 1_000, older: 2, events: Array.from({ length: 20 }, (_, n) => ({ id: `i-${n + 3}`, kind: "needs-you" })) }]);
    expect(h.sent[0]!.line).not.toContain("Harbor lead");
    h.wake.event({ id: "i-24", kind: "owner-closed" });
    await h.advance(59_999);
    expect(h.sent).toHaveLength(1);
    await h.advance(1);
    expect(named(h.sent)[1]).toEqual({ at: 61_000, older: 0, events: [{ id: "i-24", kind: "owner-closed" }] });
    // Typed by conch, so never filed as the user's words.
    const recorded = noteSend({ v: 1, items: [] }, h.sent[0]!.line, "conch", 1_000);
    expect(captureVerdict({ text: h.sent[0]!.line, sends: recorded.sends!, at: 1_001 }).file).toBe(false);
  });

  test("a notice waits for an empty input box, and a box conch can't read is not empty", async () => {
    const h = wake();
    h.world.session.status = "waiting";
    h.world.box = "move the standup to";
    h.wake.event({ id: "i-1", kind: "done", by: "owner" });
    await h.advance(0);
    expect(h.sent).toEqual([]);
    h.world.box = null;
    await h.advance(15_000);
    expect(h.sent).toEqual([]);
    h.world.box = "";
    await h.advance(15_000);
    expect(named(h.sent)).toEqual([{ at: 31_000, older: 0, events: [{ id: "i-1", kind: "done" }] }]);
  });

  test("a turn that ended without a Stop holds nothing back: the chief's row status decides", async () => {
    const h = wake();
    h.wake.event({ id: "i-1", kind: "done", by: "owner" });
    await h.advance(600_000);
    expect(h.sent).toEqual([]);
    // Claude Code's registry corrected the row; no turn end ever came.
    h.world.session.status = "waiting";
    h.wake.poke();
    await h.advance(0);
    expect(named(h.sent)).toEqual([{ at: 601_000, older: 0, events: [{ id: "i-1", kind: "done" }] }]);
  });

  test("a refusal that passes is retried for ten minutes, what waited goes with the next notice, and an uncertain one is never retried", async () => {
    const busy: RouteDelivery = { delivered: false, why: "busy", reason: "would-take-focus" };
    const h = wake([...Array.from({ length: 41 }, () => busy), { delivered: false, why: "may have landed", uncertain: true }]);
    h.world.session.status = "waiting";
    h.wake.event({ id: "i-1", kind: "route-held" });
    await h.advance(0);
    for (let n = 0; n < 50; n += 1) await h.advance(15_000);
    expect(h.sent).toHaveLength(41);
    h.wake.event({ id: "i-2", kind: "done", by: "owner" });
    await h.advance(0);
    expect(h.sent.at(-1)!.events).toEqual([{ id: "i-1", kind: "route-held" }, { id: "i-2", kind: "done" }]);
    await h.advance(600_000);
    expect(h.sent).toHaveLength(42);
  });

  test("the minute limit survives restart, and an unsaved attempt is not typed", async () => {
    const saved: { at?: number; fail?: boolean } = { fail: true };
    const first = wake([], saved);
    first.world.session.status = "waiting";
    first.wake.event({ id: "i-1", kind: "done", by: "owner" });
    await first.advance(0);
    expect(first.sent).toEqual([]);
    saved.fail = false;
    await first.advance(15_000);
    expect(named(first.sent)).toEqual([{ at: 16_000, older: 0, events: [{ id: "i-1", kind: "done" }] }]);
    const restarted = wake([], saved);
    restarted.world.now = 20_000;
    restarted.world.session.status = "waiting";
    restarted.wake.event({ id: "i-2", kind: "done", by: "owner" });
    await restarted.advance(55_999);
    expect(restarted.sent).toEqual([]);
    await restarted.advance(1);
    expect(named(restarted.sent)).toEqual([{ at: 76_000, older: 0, events: [{ id: "i-2", kind: "done" }] }]);
  });

  test("a future notice time read back from the file doesn't hold notices back", async () => {
    const file = new InboxFile("/virtual/chief-inbox.json", {
      read: () => JSON.stringify({ v: 1, items: [], chiefNoticeAt: 9_000_000_000_000_000 }), write: () => {}, log: () => {}, now: () => 1_000,
    });
    const h = wake([], { at: file.inbox.chiefNoticeAt });
    h.world.session.status = "waiting";
    h.wake.event({ id: "i-1", kind: "done", by: "owner" });
    await h.advance(60_000);
    expect(named(h.sent)).toEqual([{ at: 61_000, older: 0, events: [{ id: "i-1", kind: "done" }] }]);
  });

  test("routes that resumed are told to the user once, and count as told to the chief only once a notice is delivered", async () => {
    const h = wake([{ delivered: false, why: "may have landed", uncertain: true }]);
    h.wake.resumed(["i-1", "i-2"]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.body).toContain("i-1");
    expect(h.notices[0]!.body).toContain("i-2");
    // Queued while the chief works: not told.
    await h.advance(120_000);
    expect(h.landed).toEqual([]);
    h.world.session.status = "waiting";
    h.wake.poke();
    await h.advance(0);
    expect(h.landed).toEqual([]);
    h.wake.resumed(["i-3"]);
    await h.advance(60_000);
    expect(h.landed).toEqual([[{ id: "i-3", kind: "route-resumed" }]]);
  });

  test("the setting suppresses chief messages without suppressing notices to the user", async () => {
    const h = wake();
    h.world.enabled = false;
    h.world.session.status = "waiting";
    h.wake.event({ id: "i-1", kind: "route-gave-up", label: "Site\nlead" });
    h.wake.event({ id: "i-2\nforged", kind: "needs-you", label: "other" });
    await h.advance(120_000);
    expect(h.sent).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.title).not.toContain("Site");
    expect(h.notices[0]!.body).toContain("i-1");
    expect(h.notices[0]!.body).not.toContain("\n");
    expect(validateSocketTurnEvent({ type: "inject", sessionId: "chief", label: "chief", announce: "hello", chiefNotice: true }).ok).toBe(false);
  });

  test("a lead flipping an item to needs-you tells the user once per delivery, and no more than six notices go in an hour", async () => {
    const h = wake();
    const flip = (kind: "needs-you" | "working", by: ChiefEvent["by"] = "owner", delivery = 5) =>
      h.wake.event({ id: "i-1", kind, by, label: "Harbor lead", delivery });
    flip("needs-you"); flip("working"); flip("needs-you"); flip("working"); flip("needs-you");
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.title).not.toContain("Harbor lead");
    // The chief set it working, or it went to a session again: a new needs-you is news.
    flip("working", "chief"); flip("needs-you");
    flip("needs-you", "owner", 9);
    expect(h.notices).toHaveLength(3);
    for (let n = 2; n <= 6; n += 1) h.wake.event({ id: `i-${n}`, kind: "needs-you", by: "owner", delivery: 1 });
    expect(h.notices).toHaveLength(6);
    await h.advance(60 * 60_000);
    expect(h.notices).toHaveLength(7);
  });

  test("a closed owner is reported only for its open, untaken-back items", () => {
    const inbox: ChiefInbox = { v: 1, items: [
      { id: "i-1", text: "private", at: 1, source: "terminal", status: "working", links: [], deliveries: [{ to: "a", at: 2, digest: "d" }] },
      { id: "i-2", text: "private", at: 1, source: "terminal", status: "done", links: [], deliveries: [{ to: "a", at: 2, digest: "d" }] },
      { id: "i-3", text: "private", at: 1, source: "terminal", status: "new", links: [], deliveries: [{ to: "a", at: 2, digest: "d", takenBack: 3 }] },
      { id: "i-4", text: "private", at: 1, source: "terminal", status: "working", links: [], deliveries: [{ to: "b", at: 2, digest: "d" }] },
    ] };
    expect(closedOwnerEvents(new Set(["a", "b"]), new Set(["b"]), inbox)).toEqual([{ id: "i-1", kind: "owner-closed" }]);
  });

  test("an owner one complete read misses has not closed; one missing from reads for the grace has", () => {
    // A host restarting lets go of its sessions for a moment: told then, the chief re-routes an item its owner works on.
    const inbox: ChiefInbox = { v: 1, items: [
      { id: "i-1", text: "private", at: 1, source: "terminal", status: "working", links: [], deliveries: [{ to: "a", at: 2, digest: "d" }] },
    ] };
    const owners = new OwnersLive();
    const events: ChiefEvent[] = [];
    const read = (named: string[], now: number) => {
      const { before, after } = owners.read(new Set(named), now);
      events.push(...closedOwnerEvents(before, after, inbox));
    };
    read(["a"], 0);
    read([], 10_000);
    read(["a"], 20_000);
    read([], 30_000);
    read([], 30_000 + MISSING_GRACE_MS - 1);
    expect(events).toEqual([]);
    read([], 30_000 + MISSING_GRACE_MS);
    expect(events).toEqual([{ id: "i-1", kind: "owner-closed" }]);
  });
});
