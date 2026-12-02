import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TurnEvent } from "../src/hook.ts";
import { inheritedState } from "../src/session-fork.ts";
import {
  MAX_FORGOTTEN_BYTES,
  MAX_FORGOTTEN_SESSIONS,
  MAX_REVIEWS_BYTES,
  MISSING_GRACE_MS,
  SessionLedger,
} from "../src/session-ledger.ts";
import { capReviews, fileReview, MAX_SESSION_REVIEWS, type SessionReview } from "../src/panel.ts";
import { checkReviewScene } from "../src/snippet.ts";

type SessionCollection = Map<string, unknown> | Set<string>;

const KNOWN_COLLECTIONS = [
  "injectedAt",
  "pending",
  "sessionStates",
  "pausedSessionIds",
  "resumedSessionIds",
  "prioritizedSessionIds",
  "dismissedSessionIds",
  "sessionHeldTurns",
  "dismissedHeldTurns",
  "agentClosedSessionIds",
  "latestTurnBySession",
  "reportedMissingCodexPid",
];

const FORGET_EXEMPT_COLLECTIONS = new Set([
  "injectedAt",
  // Let go only once the queue holds nothing of the session (voice-loop `releaseClosedWorkers`).
  "agentClosedSessionIds",
]);

function event(sessionId: string, eventAt = 1_000): TurnEvent {
  return {
    type: "turn-end",
    sessionId,
    label: sessionId,
    announce: `${sessionId}: done`,
    eventAt,
  };
}

function collectionEntries(ledger: SessionLedger): Array<[string, SessionCollection]> {
  const entries = Object.entries(ledger)
    .filter((entry): entry is [string, SessionCollection] =>
      entry[1] instanceof Map || entry[1] instanceof Set
    );
  expect(entries.map(([name]) => name).sort()).toEqual([...KNOWN_COLLECTIONS].sort());
  return entries;
}

function valueFor(name: string, id: string, turn: TurnEvent): unknown {
  if (name === "injectedAt") return 123;
  if (name === "sessionStates") return { label: id, status: "waiting", at: 123 };
  return turn;
}

function seed(collection: SessionCollection, id: string, value: unknown): void {
  if (collection instanceof Map) collection.set(id, value);
  else collection.add(id);
}

describe("SessionLedger", () => {
  test("forget clears every cleanup-owned collection and event-order entry", () => {
    const ledger = new SessionLedger();
    const gone = event("gone", 2_000);
    const live = event("live", 2_000);

    for (const [name, collection] of collectionEntries(ledger)) {
      seed(collection, gone.sessionId, valueFor(name, gone.sessionId, gone));
      seed(collection, live.sessionId, valueFor(name, live.sessionId, live));
    }
    expect(ledger.eventOrder.accept(gone)).toBe(true);
    expect(ledger.eventOrder.accept(live)).toBe(true);

    ledger.forget(gone.sessionId);

    for (const [name, collection] of collectionEntries(ledger)) {
      expect(collection.has(live.sessionId)).toBe(true);
      expect(collection.has(gone.sessionId)).toBe(FORGET_EXEMPT_COLLECTIONS.has(name));
    }
    // A12: the roadmap's stated fix — the pid warning latch clears with the session.
    expect(ledger.reportedMissingCodexPid.has(gone.sessionId)).toBe(false);
    expect(ledger.eventOrder.isCurrent(gone)).toBe(false);
    expect(ledger.eventOrder.isCurrent(live)).toBe(true);
    expect(ledger.isKnown(gone.sessionId)).toBe(false);
    expect(ledger.isKnown(live.sessionId)).toBe(true);
  });

  test("forgetGone uses today's tracked-id set and then prunes event order", () => {
    const ledger = new SessionLedger();
    const gone = event("gone", 2_000);
    const live = event("live", 2_000);
    const orderOnly = event("order-only", 2_000);

    for (const [name, collection] of collectionEntries(ledger)) {
      seed(collection, live.sessionId, valueFor(name, live.sessionId, live));
      if (!FORGET_EXEMPT_COLLECTIONS.has(name)) {
        seed(collection, gone.sessionId, valueFor(name, gone.sessionId, gone));
      }
    }
    ledger.injectedAt.set("injected-only", 456);
    ledger.resumedSessionIds.add("resumed-only");
    ledger.reportedMissingCodexPid.add("pid-only");
    expect(ledger.eventOrder.accept(gone)).toBe(true);
    expect(ledger.eventOrder.accept(live)).toBe(true);
    expect(ledger.eventOrder.accept(orderOnly)).toBe(true);

    // Missing from complete reads for the grace: the first read lacking it starts the clock, a later one ends it.
    ledger.forgetGone(new Set([live.sessionId]), 0);
    ledger.forgetGone(new Set([live.sessionId]), MISSING_GRACE_MS);

    for (const [name, collection] of collectionEntries(ledger)) {
      expect(collection.has(live.sessionId)).toBe(true);
      if (!FORGET_EXEMPT_COLLECTIONS.has(name)) expect(collection.has(gone.sessionId)).toBe(false);
    }
    expect(ledger.injectedAt.has("injected-only")).toBe(true);
    // A11: a session living ONLY here used to be invisible to the prune, and
    // membership is checked before the pause gate — so a closed session
    // could keep speaking through manual mode. Pruned like everything else.
    expect(ledger.resumedSessionIds.has("resumed-only")).toBe(false);
    // A12: a Codex session that closed pid-less (or failed to close) lived ONLY
    // here for the daemon's lifetime, suppressing the warning on id reuse.
    expect(ledger.reportedMissingCodexPid.has("pid-only")).toBe(false);
    expect(ledger.eventOrder.isCurrent(gone)).toBe(false);
    expect(ledger.eventOrder.isCurrent(live)).toBe(true);
    expect(ledger.eventOrder.isCurrent(orderOnly)).toBe(false);
  });

  // 2026-12-01: Codex's updater restarted its shared app-server, which let go of every thread it hosted and took them
  // back a second later. A complete read in that second lacked a thread open for weeks, and its deliverables went.
  const thread = (): SessionLedger => {
    const ledger = new SessionLedger();
    ledger.sessionStates.set("thread", { label: "thread", status: "waiting", at: 1, review: { summary: "ready", at: 1, id: "r1" } });
    ledger.pausedSessionIds.add("thread");
    return ledger;
  };
  const kept = (ledger: SessionLedger) => ({ review: ledger.sessionStates.get("thread")?.review?.id, paused: ledger.pausedSessionIds.has("thread") });
  const start = 1_000_000;

  test("missing from complete reads 90 seconds apart, a session is forgotten; missing from one, and back, it is not", () => {
    const ledger = thread();
    ledger.forgetGone(new Set(["thread"]), start);
    ledger.forgetGone(new Set(), start + 10_000);
    ledger.forgetGone(new Set(["thread"]), start + 20_000);
    ledger.forgetGone(new Set(), start + 30_000);
    ledger.forgetGone(new Set(), start + 30_000 + MISSING_GRACE_MS - 1);
    expect(kept(ledger)).toEqual({ review: "r1", paused: true });
    ledger.forgetGone(new Set(), start + 30_000 + MISSING_GRACE_MS);
    expect(ledger.isKnown("thread")).toBe(false);
  });

  test("after a restart, the first complete read that lacks a session starts its clock rather than forgetting it", () => {
    // Named long before this ledger existed: nothing it remembers counts against it.
    const ledger = thread();
    ledger.forgetGone(new Set(), start + 10 * 60_000);
    expect(kept(ledger)).toEqual({ review: "r1", paused: true });
  });

  test("after the Mac wakes, with no read at all between, the first complete read starts the clock, not ends it", () => {
    const ledger = thread();
    ledger.forgetGone(new Set(["thread"]), start);
    // Missing at the first read for two minutes: named then, missing now, with nothing watched between.
    ledger.forgetGone(new Set(), start + 120_000);
    expect(kept(ledger)).toEqual({ review: "r1", paused: true });
    // Missing before a two-hour sleep and after it: still the first read since, so the clock starts again.
    ledger.forgetGone(new Set(), start + 120_000 + 2 * 3_600_000);
    expect(kept(ledger)).toEqual({ review: "r1", paused: true });
  });

  test("incomplete reads between complete ones keep the clock running: a closed session is still forgotten", () => {
    // A reader failing nine reads in ten left complete reads more than the grace apart, and each started the clock again.
    const ledger = thread();
    ledger.forgetGone(new Set(["thread"]), start);
    for (let n = 1; n <= 20; n += 1) {
      if (n % 10 === 0) ledger.forgetGone(new Set(), start + n * 10_000);
      else ledger.seen([], start + n * 10_000);
    }
    expect(ledger.isKnown("thread")).toBe(false);
  });
});

describe("saved deliverables", () => {
  const withFile = (run: (path: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), "conch-ledger-reviews-"));
    try {
      run(join(dir, "reviews.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const file = (ledger: SessionLedger, id: string, at: number, summary = `${id} ready`): void => {
    ledger.sessionStates.set(id, { label: id, status: "waiting", at, review: { summary, at, id: `${id}-rev` } });
  };
  const restored = (path: string): SessionLedger => {
    const ledger = new SessionLedger(path);
    ledger.restoreReviews();
    return ledger;
  };

  test("a session the ledger forgets takes its saved deliverable with it", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    file(ledger, "live", 1_000);
    file(ledger, "gone", 2_000);
    ledger.saveReviews();
    expect([...restored(path).sessionStates.keys()].sort()).toEqual(["gone", "live"]);

    ledger.forgetGone(new Set(["live"]), 0);
    ledger.forgetGone(new Set(["live"]), MISSING_GRACE_MS);
    const after = restored(path);
    expect([...after.sessionStates.keys()]).toEqual(["live"]);
    // Plus the kind, artifact and version a restore derives (deliverables.test.ts pins those).
    expect(after.sessionStates.get("live")).toMatchObject({
      label: "live", status: "waiting", at: 0,
      review: { summary: "live ready", at: 1_000, id: "live-rev" },
      reviews: [{ summary: "live ready", at: 1_000, id: "live-rev" }],
    });
  }));

  test("the file is capped, keeping the newest deliverables", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    // Written twice a session (`review` and `reviews`): a quarter of the cap each, so two sessions fit and a third doesn't.
    const big = "x".repeat(MAX_REVIEWS_BYTES / 4);
    for (let i = 0; i < 10; i++) file(ledger, `s${i}`, 1_000 + i, big);
    ledger.saveReviews();
    expect(statSync(path).size).toBeLessThanOrEqual(MAX_REVIEWS_BYTES);
    const kept = [...restored(path).sessionStates.keys()].sort();
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(10);
    // Whatever made the cut is newer than everything that did not.
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => `s${10 - kept.length + i}`).sort());
  }));

  test("one session too big for the file is left out, not every session older than it", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    for (let i = 0; i < 3; i++) file(ledger, `old${i}`, 1_000 + i);
    // The newest, alone past the cap: it used to end the save there, and the three before it went with it.
    file(ledger, "huge", 2_000, "x".repeat(MAX_REVIEWS_BYTES));
    ledger.saveReviews();
    expect([...restored(path).sessionStates.keys()].sort()).toEqual(["old0", "old1", "old2"]);
  }));

  test("eight sessions each holding six deliverables at the marks cap all come back after a restart", () => withFile((path) => {
    // Measured 09-25: at 256 KB, two of these eight were saved, and a restart lost the other six sessions' deliverables.
    const ledger = new SessionLedger(path);
    const pts = Array.from({ length: 12 }, (_, i) => [Number((i / 13).toFixed(3)), Number((1 - i / 13).toFixed(3))]);
    const marks = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, kind: "stroke", frame: { canvas: "0F1E2D3C-0000-4000-8000-000000000000" }, pts, label: "x".repeat(40) }));
    const checked = checkReviewScene({ v: 1, target: { kind: "auto" }, marks }, false);
    if (!checked.ok) throw new Error(checked.reason);
    expect(Buffer.byteLength(JSON.stringify(checked.scene.marks))).toBeGreaterThan(3_500);
    for (let s = 0; s < 8; s++) {
      let held: SessionReview[] = [];
      for (let r = 0; r < MAX_SESSION_REVIEWS; r++) {
        held = capReviews([...held, fileReview(`s${s}`, { summary: `work ${r}`, scene: checked.scene, key: `k${r}` }, 1_000 + s * 100 + r, held)]);
      }
      ledger.sessionStates.set(`s${s}`, { label: `s${s}`, status: "waiting", at: 1, review: held.at(-1)!, reviews: held });
    }
    ledger.saveReviews();
    expect(statSync(path).size).toBeLessThanOrEqual(MAX_REVIEWS_BYTES);
    const back = restored(path);
    expect(back.sessionStates.size).toBe(8);
    for (const [, state] of back.sessionStates) {
      expect(state.reviews).toHaveLength(MAX_SESSION_REVIEWS);
      expect(state.reviews!.every((one) => one.scene?.marks?.length === 12)).toBe(true);
    }
  }));

  test("a review's scene is saved and restored with it, and one this conch can't read is dropped", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    const scene = {
      v: 1 as const,
      target: { kind: "terminal" as const },
      inspect: "the build log",
      marks: [{ id: "warn", kind: "box" as const, frame: { canvas: "c" }, rect: [0.1, 0.2, 0.3, 0.1] as [number, number, number, number] }],
    };
    ledger.sessionStates.set("a", { label: "a", status: "waiting", at: 1_000, review: { summary: "a ready", scene, at: 1_000, id: "a-rev" } });
    ledger.saveReviews();
    expect(restored(path).sessionStates.get("a")?.review).toMatchObject({ summary: "a ready", scene, at: 1_000, id: "a-rev" });
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.a.review.scene = { v: 9 };
    saved.a.reviews[0].scene = { v: 9 };
    writeFileSync(path, JSON.stringify(saved));
    expect(restored(path).sessionStates.get("a")?.review).toMatchObject({ summary: "a ready", at: 1_000, id: "a-rev" });
    expect(restored(path).sessionStates.get("a")?.review?.scene).toBeUndefined();
  }));

  test("which of a folder's focus paths were opened is saved and restored, only paths still in its focus", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    const review = { summary: "module", link: "/w/module", at: 1_000, id: "a-rev", focus: ["src/setup.ts", "test"], seen: { "src/setup.ts": 2_000 } };
    ledger.sessionStates.set("a", { label: "a", status: "waiting", at: 1_000, review, reviews: [review] });
    ledger.saveReviews();
    expect(restored(path).sessionStates.get("a")?.review?.seen).toEqual({ "src/setup.ts": 2_000 });
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.a.review.seen = { "src/setup.ts": 2_000, "elsewhere.ts": 3_000, test: "yesterday" };
    saved.a.reviews[0].seen = saved.a.review.seen;
    writeFileSync(path, JSON.stringify(saved));
    expect(restored(path).sessionStates.get("a")?.review?.seen).toEqual({ "src/setup.ts": 2_000 });
    saved.a.review.seen = [1, 2];
    saved.a.reviews[0].seen = [1, 2];
    writeFileSync(path, JSON.stringify(saved));
    expect(restored(path).sessionStates.get("a")?.review?.seen).toBeUndefined();
  }));

  test("a malformed entry is skipped and a live latch is never overwritten", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    file(ledger, "a", 1_000);
    file(ledger, "b", 2_000);
    ledger.saveReviews();
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.b.review.at = "yesterday";
    saved.b.reviews[0].at = "yesterday";
    writeFileSync(path, JSON.stringify(saved));
    const fresh = new SessionLedger(path);
    fresh.sessionStates.set("a", { label: "a", status: "working", at: 5_000 });
    fresh.restoreReviews();
    expect(fresh.sessionStates.get("a")).toEqual({ label: "a", status: "working", at: 5_000 });
    expect(fresh.sessionStates.has("b")).toBe(false);
  }));

  test("every deliverable a session holds survives the restart, newest last", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    const held = [
      { summary: "first", at: 1_000, id: "a-1" },
      { summary: "second", at: 2_000, id: "a-2" },
      { summary: "third", at: 3_000, id: "a-3" },
    ];
    ledger.sessionStates.set("a", { label: "a", status: "waiting", at: 3_000, review: held[2]!, reviews: held });
    ledger.saveReviews();

    const after = restored(path).sessionStates.get("a");
    expect(after?.reviews).toMatchObject(held);
    // Everything that shows ONE deliverable still gets the newest.
    expect(after?.review).toMatchObject(held[2]!);
  }));

  test("a deliverable that was looked at stays looked at across a restart", () => withFile((path) => {
    const ledger = new SessionLedger(path);
    const seen = { summary: "seen", at: 1_000, id: "s-1", viewedAt: 1_500 };
    const unseen = { summary: "unseen", at: 2_000, id: "s-2" };
    ledger.sessionStates.set("a", { label: "a", status: "waiting", at: 2_000, review: unseen, reviews: [seen, unseen] });
    ledger.saveReviews();

    const after = restored(path).sessionStates.get("a");
    // Without this the relaunch marks everything unread, which is the whole bug.
    expect(after?.reviews?.[0]?.viewedAt).toBe(1_500);
    expect(after?.reviews?.[1]?.viewedAt).toBeUndefined();
  }));

  test("a file written before a session could hold more than one restores as the single deliverable it was", () => withFile((path) => {
    writeFileSync(path, JSON.stringify({
      a: { label: "a", review: { summary: "a ready", at: 1_000, id: "a-rev" } },
    }));
    const after = restored(path).sessionStates.get("a");
    expect(after?.review).toMatchObject({ summary: "a ready", at: 1_000, id: "a-rev" });
    expect(after?.reviews).toMatchObject([{ summary: "a ready", at: 1_000, id: "a-rev" }]);
  }));

  test("a ledger that moved home reads the old file until it has written the new one", () => withFile((path) => {
    const legacy = join(dirname(path), "legacy.json");
    const before = new SessionLedger(legacy);
    file(before, "a", 1_000);
    before.saveReviews();

    const moved = new SessionLedger(path, legacy);
    moved.restoreReviews();
    expect(moved.sessionStates.get("a")?.review).toMatchObject({ summary: "a ready", at: 1_000, id: "a-rev" });

    // Once home exists it is the truth, whatever the old file still says.
    moved.saveReviews();
    file(before, "b", 2_000);
    before.saveReviews();
    const later = new SessionLedger(path, legacy);
    later.restoreReviews();
    expect([...later.sessionStates.keys()]).toEqual(["a"]);
  }));

  test("the suite's ledger file is redirected, never the shared /tmp one", () => {
    expect(process.env.CONCH_REVIEWS_FILE).toBeTruthy();
    expect(process.env.CONCH_REVIEWS_FILE).not.toBe("/tmp/conch-reviews.json");
  });
});

describe("a forgotten session's deliverables are kept for it", () => {
  const DAY = 24 * 60 * 60_000;
  /** A ledger's files in a folder of their own, and a copy in its store: `<store>/<artifact>/<version>/hero.png`. */
  const withStore = (run: (world: { ledger: () => SessionLedger; copy: string; path: string }) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), "conch-ledger-forgotten-"));
    try {
      const store = join(dir, "deliverables");
      const copy = join(store, "art", "v1-abc", "hero.png");
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, "png");
      const path = join(dir, "reviews.json");
      run({ ledger: () => new SessionLedger(path, undefined, join(dir, "previews"), store, join(dir, "captures")), copy, path });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const holding = (ledger: SessionLedger, copy: string): void => {
    const review = { summary: "hero", link: copy, at: 1_000, id: "r1" };
    ledger.sessionStates.set("thread", { label: "thread", status: "waiting", at: 0, review, reviews: [review] });
    ledger.saveReviews();
  };

  test("seen again within thirty days, it gets back what it held, its copy kept meanwhile, across a restart", () => withStore(({ ledger, copy }) => {
    const before = ledger();
    holding(before, copy);
    const forgotAt = Date.now();
    before.forgetGone(new Set(), forgotAt - MISSING_GRACE_MS);
    expect(before.forgetGone(new Set(), forgotAt)).toEqual([{ sessionId: "thread", deliverables: 1 }]);
    before.discardDroppedCopies(forgotAt + before.copyGraceMs);
    expect(existsSync(copy)).toBe(true);

    const after = ledger();
    after.restoreReviews(forgotAt + DAY);
    expect(after.sweepStoredCopies()).toEqual([]);
    expect(after.sessionStates.has("thread")).toBe(false);
    expect(after.restoreForgotten(new Set(["thread"]), forgotAt + 29 * DAY))
      .toEqual([{ sessionId: "thread", label: "thread", deliverables: 1, forgottenAt: forgotAt }]);
    expect(after.sessionStates.get("thread")?.reviews?.map((one) => [one.id, one.link])).toEqual([["r1", copy]]);
    expect(existsSync(copy)).toBe(true);

    const restarted = ledger();
    restarted.restoreReviews(forgotAt + 29 * DAY);
    expect(restarted.sessionStates.get("thread")?.review?.id).toBe("r1");
  }));

  test("a resumed window keeps its forgotten deliverable when its window key becomes the conversation id", () => withStore(({ ledger, copy }) => {
    const before = ledger();
    const review = { summary: "hero", link: copy, at: 1_000, id: "r1" };
    before.sessionStates.set("thread#123", { label: "thread", status: "waiting", at: 0, review, reviews: [review] });
    before.forget("thread#123", Date.now());
    const after = ledger();
    after.restoreReviews();
    const fork = inheritedState(after.forgottenForFork("thread#123"), undefined, "fork", Date.now());
    expect(fork?.reviews?.map((one) => one.id)).toEqual(["r1"]);
    after.restoreResumedWindow("thread#123", "thread");
    expect(after.sessionStates.get("thread")?.reviews?.map((one) => one.id)).toEqual(["r1"]);
    const restarted = ledger();
    restarted.restoreReviews();
    expect(restarted.sessionStates.get("thread")?.reviews?.map((one) => one.id)).toEqual(["r1"]);
    expect(restarted.restoreForgotten(new Set(["thread#123"]))).toEqual([]);
  }));

  test("after thirty days it is gone, and its copy with it", () => withStore(({ ledger, copy }) => {
    const before = ledger();
    holding(before, copy);
    const forgotAt = Date.now();
    before.forgetGone(new Set(), forgotAt - MISSING_GRACE_MS);
    before.forgetGone(new Set(), forgotAt);
    expect(before.restoreForgotten(new Set(["thread"]), forgotAt + 31 * DAY)).toEqual([]);
    expect(before.sessionStates.has("thread")).toBe(false);
    before.discardDroppedCopies(Date.now() + before.copyGraceMs);
    expect(existsSync(copy)).toBe(false);

    const restarted = ledger();
    restarted.restoreReviews();
    expect(restarted.restoreForgotten(new Set(["thread"]))).toEqual([]);
  }));

  test("only the most recently forgotten are kept, within the file's bytes", () => withStore(({ ledger }) => {
    const before = ledger();
    const now = Date.now();
    const ids = Array.from({ length: MAX_FORGOTTEN_SESSIONS + 3 }, (_, i) => `s${i}`);
    ids.forEach((id, i) => before.sessionStates.set(id, { label: id, status: "waiting", at: 0, review: { summary: id, at: i, id: `${id}-r` } }));
    before.sessionStates.set("huge", { label: "huge", status: "waiting", at: 0, review: { summary: "x".repeat(MAX_FORGOTTEN_BYTES), at: 9_999, id: "huge-r" } });
    ids.forEach((id, i) => before.forget(id, now + i));
    before.forget("huge", now + ids.length);
    expect(statSync(before.forgottenPath!).size).toBeLessThanOrEqual(MAX_FORGOTTEN_BYTES);

    const after = ledger();
    after.restoreReviews(now + ids.length);
    const back = after.restoreForgotten(new Set([...ids, "huge"]), now + ids.length).map((one) => one.sessionId);
    expect(back.length).toBe(MAX_FORGOTTEN_SESSIONS);
    expect(back).not.toContain("huge");
    expect(back.filter((id) => ["s0", "s1", "s2"].includes(id))).toEqual([]);
  }));

  test("forgotten a second time before it was seen, what it filed since joins what was kept", () => withStore(({ ledger, copy }) => {
    const twice = ledger();
    holding(twice, copy);
    const now = Date.now();
    twice.forget("thread", now);
    twice.sessionStates.set("thread", { label: "thread", status: "waiting", at: 0, review: { summary: "later", at: 2_000, id: "r2" } });
    twice.forget("thread", now + 1_000);
    twice.restoreForgotten(new Set(["thread"]), now + 2_000);
    expect(twice.sessionStates.get("thread")?.reviews?.map((one) => one.id)).toEqual(["r1", "r2"]);
  }));

  test("forgotten again and again, the kept entry is capped as a live session's deliverables are", () => withStore(({ ledger }) => {
    // Appended uncapped, one session's entry grew past the file's bound and was dropped whole.
    const often = ledger();
    const now = Date.now();
    for (let n = 0; n < MAX_SESSION_REVIEWS + 2; n += 1) {
      often.sessionStates.set("thread", { label: "thread", status: "waiting", at: 0, review: { summary: `r${n}`, at: n, id: `r${n}`, artifact: `a${n}` } });
      often.forget("thread", now + n);
    }
    const saved = JSON.parse(readFileSync(often.forgottenPath!, "utf8")) as Record<string, { reviews: unknown[] }>;
    expect(saved.thread!.reviews.length).toBe(MAX_SESSION_REVIEWS);
  }));

  /** A copy of 150 MB in the store beside `copy` (sparse: no disk is written), in a version folder of its own. */
  const big = (copy: string, name: string): string => {
    const path = join(dirname(dirname(dirname(copy))), name, "v1-abc", "pack.bin");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    truncateSync(path, 150 * 1024 * 1024);
    return path;
  };
  const holdingCopy = (ledger: SessionLedger, sessionId: string, link: string): void => {
    ledger.sessionStates.set(sessionId, { label: sessionId, status: "waiting", at: 0, review: { summary: sessionId, link, at: 1, id: `${sessionId}-r` } });
  };

  test("their stored copies are bounded on disk: past it, the longest forgotten goes first, copy and all", () => withStore(({ ledger, copy }) => {
    // Two copies of 150 MB, each a different session's.
    const older = big(copy, "older");
    const newer = big(copy, "newer");
    const both = ledger();
    const now = Date.now();
    holdingCopy(both, "older", older);
    holdingCopy(both, "newer", newer);
    both.saveReviews();
    both.forget("older", now);
    both.forget("newer", now + 1);
    both.discardDroppedCopies(Date.now() + both.copyGraceMs);
    expect({ older: existsSync(older), newer: existsSync(newer) }).toEqual({ older: false, newer: true });
    expect(both.restoreForgotten(new Set(["older", "newer"]), now + 2).map((one) => one.sessionId)).toEqual(["newer"]);
  }));

  test("only copies nothing live holds count against that bound, and a copy gone counts for nothing", () => withStore(({ ledger, copy }) => {
    const shared = big(copy, "shared");
    const own = big(copy, "own");
    const store = ledger();
    const now = Date.now();
    // A live session holds the copy the newer forgotten one does: that one is on disk either way.
    holdingCopy(store, "live", shared);
    holdingCopy(store, "newer", shared);
    holdingCopy(store, "older", own);
    store.saveReviews();
    store.forget("older", now);
    store.forget("newer", now + 1);
    expect(existsSync(own)).toBe(true);

    expect(store.restoreForgotten(new Set(["older", "newer"]), now + 2).map((one) => one.sessionId).sort()).toEqual(["newer", "older"]);

    // A copy measured, then gone: it no longer counts.
    const other = ledger();
    const gone = big(copy, "gone");
    holdingCopy(other, "later", gone);
    other.forget("later", now + 10);
    rmSync(dirname(gone), { recursive: true, force: true });
    holdingCopy(other, "earlier", big(copy, "earlier"));
    other.forget("earlier", now);
    expect(other.restoreForgotten(new Set(["later", "earlier"]), now + 11).map((one) => one.sessionId).sort()).toEqual(["earlier", "later"]);
  }));
});
