import { describe, expect, test } from "bun:test";
import { publishedChiefInbox, type PublishedChiefPending } from "../src/chief-inbox-summary.ts";
import type { ChiefInbox, InboxItem } from "../src/chief-inbox.ts";
import { EMPTY_SIDEBAR_GROUPS } from "../src/sidebar-groups.ts";

const item = (id: string, fields: Partial<InboxItem> = {}): InboxItem => ({
  id, text: `private message ${id}`, at: 1_000, source: "composer", status: "new", links: [], deliveries: [], ...fields,
});
const inbox = (items: InboxItem[]): ChiefInbox => ({ v: 1, chief: { sessionId: "chief", since: 0 }, items });

describe("the public inbox summary", () => {
  test("ready publishes the chief's verdict and review id without the user's words or the lead's note", () => {
    const result = publishedChiefInbox(inbox([item("ready", { status: "ready", reviewedBy: "chief", reviewId: "01234567-89ab-4cde-8f01-23456789abcd",
      reviewNote: { at: 2, by: "chief", text: "Checked the page" }, notes: [{ at: 1, by: "lead", text: "lead-only note" }] })]), EMPTY_SIDEBAR_GROUPS);
    expect(result.items[0]).toMatchObject({ status: "ready", reviewed: true, reviewId: "01234567-89ab-4cde-8f01-23456789abcd", reviewNote: "Checked the page" });
    expect(JSON.stringify(result)).not.toContain("private message");
    expect(JSON.stringify(result)).not.toContain("lead-only note");
  });

  test("publishes only the permitted fields, with a project's name and route state", () => {
    const data = inbox([
      item("working", { status: "working", owner: { sessionId: "lead", group: "group:harbor" }, route: { why: "The lead handles this" },
        notes: [{ at: 2, by: "lead", text: "private note" }], links: [{ kind: "pr", ref: "https://example.com/pr/1" }, { kind: "pr", ref: "/tmp/x.command" }],
        notTold: { to: "old", why: "Not reachable", at: 3 } }),
      item("held", { source: "voice", unconfirmed: true, held: { to: "lead", why: "Could not tell", at: 2, uncertain: true } }),
      item("waiting", { held: { to: "lead", why: "Earlier try", at: 2 } }),
      item("pending"),
    ]);
    const result = publishedChiefInbox(data, { ...EMPTY_SIDEBAR_GROUPS, groups: [{ id: "group:harbor", name: "Harbor" }] }, (id) =>
      id === "waiting" ? { to: "lead", why: "The lead handles this", state: "waiting", dueAt: 20_000, waitingWhy: "Busy" }
        : id === "pending" ? { to: "lead", why: "A good fit", state: "pending", dueAt: 15_000, inSeconds: 5, text: "private pending text" } as PublishedChiefPending : undefined);
    expect(result).toEqual({ items: [
      { id: "held", at: 1_000, source: "voice", status: "held", unconfirmed: true, held: { to: "lead", why: "Could not tell", uncertain: true }, links: [], noteCount: 0 },
      { id: "pending", at: 1_000, source: "composer", status: "pending", pending: { to: "lead", why: "A good fit", state: "pending", dueAt: 15_000 }, routeWhy: "A good fit", links: [], noteCount: 0 },
      { id: "waiting", at: 1_000, source: "composer", status: "waiting", pending: { to: "lead", why: "The lead handles this", state: "waiting", dueAt: 20_000, waitingWhy: "Busy" }, routeWhy: "The lead handles this", links: [], noteCount: 0 },
      { id: "working", at: 1_000, source: "composer", status: "working", owner: { sessionId: "lead", projectTeam: { id: "group:harbor", name: "Harbor" } }, routeWhy: "The lead handles this", links: [{ kind: "pr", ref: "https://example.com/pr/1" }, { kind: "pr", ref: "/tmp/x.command", openable: false }], noteCount: 1, notTold: { to: "old", why: "Not reachable" } },
    ], more: 0 });
    expect(JSON.stringify(result)).not.toContain("private message");
    expect(JSON.stringify(result)).not.toContain("private note");
    expect(JSON.stringify(result)).not.toContain("private pending text");
  });

  test("keeps the twenty most recently closed, counts only the open items left out, and prioritizes held and needs-you when capped", () => {
    const closed = Array.from({ length: 25 }, (_, i) => item(`closed-${i}`, { status: "done", statusAt: i }));
    const allClosed = publishedChiefInbox(inbox(closed), EMPTY_SIDEBAR_GROUPS);
    expect(allClosed.items.map((one) => one.id)).toEqual([
      "closed-24", "closed-23", "closed-22", "closed-21", "closed-20", "closed-19", "closed-18", "closed-17", "closed-16", "closed-15",
      "closed-14", "closed-13", "closed-12", "closed-11", "closed-10", "closed-9", "closed-8", "closed-7", "closed-6", "closed-5",
    ]);
    expect(allClosed.more).toBe(0);
    const open = Array.from({ length: 105 }, (_, i) => item(`open-${i}`, { at: i }));
    open[0] = item("urgent", { status: "needs-you", at: 0 });
    const capped = publishedChiefInbox(inbox([...open, ...closed]), EMPTY_SIDEBAR_GROUPS);
    expect(capped.items).toHaveLength(100);
    expect(capped.items[0]?.id).toBe("urgent");
    expect(capped.more).toBe(5);
  });

  test("a taken-back item has no reason from the route it was taken back from", () => {
    const takenBack = item("i-1", { status: "new", route: { why: "The lead handles this" }, deliveries: [{ to: "lead", at: 2, digest: "d", takenBack: 3 }] });
    expect(publishedChiefInbox(inbox([takenBack]), EMPTY_SIDEBAR_GROUPS).items).toEqual([
      { id: "i-1", at: 1_000, source: "composer", status: "new", links: [], noteCount: 0 },
    ]);
  });

  test("caps actual UTF-8 bytes without cutting a link", () => {
    const links: InboxItem["links"] = Array.from({ length: 16 }, () => ({ kind: "url", ref: `https://example.com/${"😀".repeat(990)}` }));
    const result = publishedChiefInbox(inbox([item("a", { links }), item("b", { links }), item("c", { links })]), EMPTY_SIDEBAR_GROUPS);
    expect(result.items.map((one) => one.id)).toEqual(["a", "b"]);
    expect(result.items[0]?.links).toEqual(links);
    expect(result.more).toBe(1);
  });
});
