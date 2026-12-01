import { describe, expect, test } from "bun:test";
import { ChiefWake, closedOwnerEvents } from "../src/chief-notify.ts";
import { captureVerdict, noteSend, type ChiefInbox } from "../src/chief-inbox.ts";
import type { RouteDelivery, RouteSession } from "../src/chief-route.ts";
import { validateSocketTurnEvent } from "../src/control-server.ts";
import { parseSetting, resolveSetting } from "../src/settings.ts";
import { AGENT_TUNABLE_SETTINGS } from "../src/mcp.ts";

function wake(outcomes: RouteDelivery[] = [], persisted?: { at?: number; fail?: boolean }) {
  const world = { now: 1_000, enabled: true, session: { id: "chief", label: "chief", status: "working" } as RouteSession };
  const timers: Array<{ at: number; run(): void; cancelled: boolean }> = [];
  const sent: Array<{ at: number; line: string }> = [];
  const notices: Array<{ title: string; body: string; source: "conch" }> = [];
  const wake = new ChiefWake({
    enabled: () => world.enabled,
    chief: () => world.session,
    deliver: async (_session, line) => { sent.push({ at: world.now, line }); return outcomes.shift() ?? { delivered: true }; },
    notifyUser: (notice) => void notices.push(notice),
    ...(persisted ? { lastSent: () => persisted.at, recordAttempt: (at: number | undefined) => { if (persisted.fail) return false; persisted.at = at; return true; } } : {}),
    now: () => world.now,
    schedule: (ms, run) => { const timer = { at: world.now + ms, run, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
    log: () => {},
  });
  return {
    world, wake, sent, notices,
    advance: async (ms: number) => {
      world.now += ms;
      for (const timer of timers.filter((one) => !one.cancelled && one.at <= world.now)) { timer.cancelled = true; timer.run(); }
      await Promise.resolve(); await Promise.resolve();
    },
  };
}

describe("chief inbox notifications", () => {
  test("the user controls chief-notify, which defaults on and agents cannot set", () => {
    expect(resolveSetting("chief-notify", { env: {}, loaded: { path: "/virtual/settings.json", exists: false, values: {} } })).toMatchObject({ ok: true, value: { value: true, source: "default" } });
    expect(parseSetting("chief-notify", "false")).toMatchObject({ ok: true, value: { value: false } });
    expect(AGENT_TUNABLE_SETTINGS as readonly string[]).not.toContain("chief-notify");
  });
  test("hold a batch during a turn and send at most once a minute, with ids and no item or note text", async () => {
    const h = wake();
    h.wake.turn("chief", true);
    h.world.session.id = "chief#500";
    h.wake.event({ id: "i-1", kind: "filed" });
    h.wake.event({ id: "i-2", kind: "needs-you", label: "Harbor lead" });
    await h.advance(90_000);
    expect(h.sent).toEqual([]);
    expect(h.notices).toEqual([{ title: "Harbor lead", body: "Item i-2 needs your attention.", source: "conch" }]);
    h.world.session.status = "waiting";
    h.wake.turn("chief", false);
    await h.advance(0);
    expect(h.sent).toEqual([{ at: 91_000, line: "conch inbox: i-1 filed; i-2 needs you." }]);
    h.wake.event({ id: "i-3", kind: "done" });
    await h.advance(59_999);
    expect(h.sent).toHaveLength(1);
    await h.advance(1);
    expect(h.sent[1]).toEqual({ at: 151_000, line: "conch inbox: i-3 done." });
    const recorded = noteSend({ v: 1, items: [] }, h.sent[0]!.line, "conch", 91_000);
    expect(captureVerdict({ text: h.sent[0]!.line, sends: recorded.sends!, at: 91_001 }).file).toBe(false);
  });

  test("retry a transient refusal quietly, but never retry an uncertain delivery", async () => {
    const h = wake([
      { delivered: false, why: "busy", reason: "would-take-focus" },
      { delivered: false, why: "may have landed", uncertain: true },
    ]);
    h.world.session.status = "waiting";
    h.wake.event({ id: "i-1", kind: "route-held" });
    await h.advance(0);
    await h.advance(15_000);
    await h.advance(600_000);
    expect(h.sent.map((one) => one.line)).toEqual(["conch inbox: i-1 route waiting.", "conch inbox: i-1 route waiting."]);
  });

  test("the minute limit survives restart, and an unsaved attempt is not typed", async () => {
    const saved: { at?: number; fail?: boolean } = { fail: true };
    const first = wake([], saved);
    first.world.session.status = "waiting";
    first.wake.event({ id: "i-1", kind: "filed" });
    await first.advance(0);
    expect(first.sent).toEqual([]);
    saved.fail = false;
    await first.advance(15_000);
    expect(first.sent).toEqual([{ at: 16_000, line: "conch inbox: i-1 filed." }]);
    const restarted = wake([], saved);
    restarted.world.now = 20_000;
    restarted.world.session.status = "waiting";
    restarted.wake.event({ id: "i-2", kind: "done" });
    await restarted.advance(55_999);
    expect(restarted.sent).toEqual([]);
    await restarted.advance(1);
    expect(restarted.sent).toEqual([{ at: 76_000, line: "conch inbox: i-2 done." }]);
  });

  test("the setting suppresses chief messages without suppressing notices to the user", async () => {
    const h = wake();
    h.world.enabled = false;
    h.world.session.status = "waiting";
    h.wake.event({ id: "i-1", kind: "route-gave-up", label: "Site\nlead" });
    h.wake.event({ id: "i-2\nforged", kind: "needs-you", label: "other" });
    await h.advance(120_000);
    expect(h.sent).toEqual([]);
    expect(h.notices).toEqual([{ title: "Site lead", body: "The route for item i-1 could not be completed.", source: "conch" }]);
    expect(validateSocketTurnEvent({ type: "inject", sessionId: "chief", label: "chief", announce: "hello", chiefNotice: true }).ok).toBe(false);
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
});
