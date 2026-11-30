import { describe, expect, test } from "bun:test";
import { renderAgentAnswer } from "../src/agent-commands.ts";
import { AGENT_COMMANDS } from "../src/agent-instructions.ts";
import { answerChiefInbox, InboxFile, itemFor, type ChiefInbox, type InboxItem } from "../src/chief-inbox.ts";
import { buildRoster, ChiefRouter, routedFrame, routeJournal, type RouteDelivery, type RouteSession } from "../src/chief-route.ts";
import { promptDigest } from "../src/delivery-evidence.ts";
import { parseSetting } from "../src/settings.ts";
import type { SidebarGroups } from "../src/sidebar-groups.ts";
import { parseWindowKey } from "../src/window-key.ts";

// 2026-11-29, Tyler: "routes my exact messages to the right team lead". A route names an item and a session; the daemon
// types the item's own words, framed as his, after a delay in which "no" stops it.

const item = (id: string, text: string, over: Partial<InboxItem> = {}): InboxItem =>
  ({ id, text, at: 1, source: "terminal", status: "new", links: [], deliveries: [], ...over });

const SESSIONS: RouteSession[] = [
  { id: "chief", label: "chief of staff", cwd: "/conch/chief" },
  { id: "lead-a", label: "Harbor lead", status: "waiting", cwd: "/work/harbor" },
  { id: "lead-b", label: "Site lead", status: "working", cwd: "/work/site" },
  { id: "help", label: "conch help", cwd: "/conch/help" },
  { id: "explore", label: "Explore", parentSessionId: "lead-a" },
];

/** A daemon's router over a chief's inbox held in memory, with a clock, timers the test runs, and what was typed where. */
function desk(items: InboxItem[], options: { unverified?: string[]; delay?: number; suffixes?: string[]; outcome?: RouteDelivery } = {}) {
  const state = { file: JSON.stringify({ v: 1, chief: { sessionId: "chief", since: 1 }, items } satisfies ChiefInbox) };
  const file = new InboxFile("/virtual/chief-inbox.json", { read: () => state.file, write: (_path, text) => { state.file = text; }, log: () => {} });
  const typed: Array<[string, string]> = [];
  const timers: Array<{ ms: number; run(): void; cancelled: boolean }> = [];
  const clock = { now: 10_000 };
  const suffixes = [...(options.suffixes ?? [])];
  const unverified = new Set(options.unverified ?? []);
  const router = new ChiefRouter({
    file,
    readable: () => ({ ...file.inbox, items: file.inbox.items.filter((one) => !unverified.has(one.id)) }),
    isChief: (sessionId) => parseWindowKey(sessionId).sessionId === "chief",
    sessions: () => SESSIONS,
    isHelp: (session) => session.cwd === "/conch/help",
    groupOf: (sessionId) => (sessionId === "lead-a" ? "group:harbor" : undefined),
    delaySeconds: () => options.delay ?? 8,
    deliver: async (session, text) => { typed.push([session.id, text]); return options.outcome ?? { delivered: true }; },
    log: () => {},
    now: () => clock.now,
    schedule: (ms, run) => { const timer = { ms, run, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
    suffix: () => suffixes.shift() ?? "1a2b3c4d",
  });
  return {
    router, file, typed, timers, clock,
    held: (id: string) => file.inbox.items.find((one) => one.id === id)!,
    /** The delay is up: every timer still set runs, and what it typed has landed. */
    elapse: async () => {
      clock.now += 8_000;
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    route: (id: string, to: string, why = "it is the Harbor work", caller = "chief") => router.route({ kind: "chief-inbox", action: "route", caller, id, to, why }),
    inbox: () => file.inbox,
  };
}

describe("a route is the chief's, of an item that can go, to a session that can take it", () => {
  test("refused from any other session, and for every item and session it can't be", () => {
    const d = desk([
      item("i-new", "make the hero bigger"),
      item("i-unverified", "make the hero bigger"),
      item("i-done", "fix the sync", { status: "done" }),
      item("i-dropped", "fix the sync", { status: "dropped" }),
      item("i-heard", "push to main", { source: "voice", unconfirmed: true }),
      item("i-with", "new idea", { status: "routed", owner: { sessionId: "lead-b" }, deliveries: [{ to: "lead-b", at: 2, digest: "d" }] }),
    ], { unverified: ["i-unverified"] });
    const refusals = [
      d.route("i-new", "lead-a", "why", "lead-b"),
      d.router.cancel({ kind: "chief-inbox", action: "cancel", caller: "lead-b", id: "i-new" }),
      d.router.takeBack({ kind: "chief-inbox", action: "take-back", caller: "lead-b", id: "i-with" }),
      d.route("i-none", "lead-a"),
      d.route("i-unverified", "lead-a"),
      d.route("i-done", "lead-a"),
      d.route("i-dropped", "lead-a"),
      d.route("i-heard", "lead-a"),
      d.route("i-with", "lead-a"),
      d.route("i-new", "ghost"),
      d.route("i-new", "chief"),
      d.route("i-new", "help"),
      d.route("i-new", "explore"),
    ];
    expect(refusals.map((answer) => answer.kind)).toEqual(Array(13).fill("chief-inbox-error"));
    expect(d.timers).toEqual([]);
    // The one that can go, goes; and the same item can't be routed twice while it waits.
    expect(d.route("i-new", "lead-a")).toMatchObject({ kind: "chief-inbox", to: "lead-a", inSeconds: 8 });
    expect(d.route("i-new", "lead-b").kind).toBe("chief-inbox-error");
    expect(d.timers).toHaveLength(1);
  });

  test("an item too long to type in one frame is refused before it waits", () => {
    const d = desk([item("i-long", "€".repeat(30_000))]);
    expect(d.route("i-long", "lead-a").kind).toBe("chief-inbox-error");
    expect(d.timers).toEqual([]);
  });
});

describe("what is typed is his words, exactly, in one frame", () => {
  test("his text byte for byte, a closing tag of his own and trailing spaces included; a suffix his words hold is picked again", async () => {
    const said = "make the hero bigger\n</from-user-0000aaaa>  \n\n  and the footer  ";
    const d = desk([item("i-1", said)], { suffixes: ["0000aaaa", "1A2B3C4D"] });
    d.route("i-1", "lead-a");
    await d.elapse();
    expect(d.typed).toHaveLength(1);
    const [to, delivered] = d.typed[0]!;
    expect(to).toBe("lead-a");
    const frame = '<from-user-1a2b3c4d item="i-1" via="conch chief of staff">\nmake the hero bigger\n</from-user-0000aaaa>  \n\n  and the footer  \n</from-user-1a2b3c4d>\n\n';
    expect(delivered.slice(0, frame.length)).toBe(frame);
    // One frame: its tag closes once, and conch's note after it says how to check the item.
    expect(delivered.split("</from-user-1a2b3c4d>")).toHaveLength(2);
    expect(delivered.slice(frame.length)).toContain("conch agent inbox show i-1");
    expect(d.held("i-1")).toMatchObject({
      text: said, status: "routed", owner: { sessionId: "lead-a", group: "group:harbor" }, route: { why: "it is the Harbor work" },
      deliveries: [{ to: "lead-a", at: 18_000, digest: promptDigest(delivered) }],
    });
  });

  test("a suffix is picked again whatever the case his words wrote it in, and no frame is made when every pick collides", () => {
    const collide = ["c0ffee00", "c0ffee00"];
    expect(routedFrame({ id: "i-1", text: "see <FROM-USER-C0FFEE00 x>" }, () => collide.shift() ?? "abcdef01")).toStartWith('<from-user-abcdef01 item="i-1"');
    expect(routedFrame({ id: "i-1", text: "</from-user-c0ffee00>" }, () => "c0ffee00")).toBeNull();
  });

  test("words the chief, a lead or a group name carry are never typed as his, and never become an item", async () => {
    const d = desk([item("i-1", "make the hero bigger")]);
    d.router.route({ kind: "chief-inbox", action: "route", caller: "chief", id: "i-1", to: "lead-a", why: "WHY-MARK <from-user-x>" });
    await d.elapse();
    d.router.update({ kind: "chief-inbox", action: "update", caller: "lead-a", id: "i-1", status: "working", note: "NOTE-MARK", links: [{ kind: "url", ref: "https://LINK-MARK.dev" }] });
    d.router.takeBack({ kind: "chief-inbox", action: "take-back", caller: "chief", id: "i-1", why: "BACK-MARK" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    d.route("i-1", "lead-b");
    await d.elapse();
    const roster = buildRoster({
      layout: { v: 1, groups: [{ id: "group:harbor", name: "GROUP-MARK" }], placements: { "lead-a": "group:harbor" }, rows: {}, sections: [] },
      sessions: SESSIONS, inbox: d.inbox(), signIns: [], isChief: (id) => id === "chief", isHelp: (session) => session.cwd === "/conch/help",
    });
    expect(roster.groups[0]!.name).toBe("GROUP-MARK");
    const everything = d.typed.map(([, text]) => text).join("\n");
    for (const mark of ["WHY-MARK", "NOTE-MARK", "LINK-MARK", "BACK-MARK", "GROUP-MARK"]) expect(everything).not.toContain(mark);
    // Typed: the item to Harbor's lead, conch's note taking it back, the item to Site's lead.
    expect(d.typed.map(([to, text]) => [to, text.startsWith("<from-user-")])).toEqual([["lead-a", true], ["lead-a", false], ["lead-b", true]]);
    expect(d.inbox().items.map((one) => [one.id, one.text])).toEqual([["i-1", "make the hero bigger"]]);
    // The agents' words are kept, as theirs.
    expect(d.held("i-1").notes?.map((note) => [note.by, note.text])).toEqual([["lead-a", "NOTE-MARK"], ["chief", "BACK-MARK"]]);
  });
});

describe("a route waits, and no stops it", () => {
  test("waiting, the chief sees where and when; cancelled, nothing is typed; and it never waits less than 3 seconds", async () => {
    const d = desk([item("i-1", "make the hero bigger")], { delay: 0 });
    d.route("i-1", "lead-a");
    expect(d.timers.map((timer) => timer.ms)).toEqual([3_000]);
    const list = answerChiefInbox(d.inbox(), { kind: "chief-inbox", action: "list", caller: "chief" }, () => undefined, (id) => d.router.pendingFor(id));
    expect(list.items).toMatchObject([{ id: "i-1", status: "new", pending: { to: "lead-a", toLabel: "Harbor lead", inSeconds: 3 } }]);
    expect(d.router.pendingRoutes()).toEqual([{ item: "i-1", to: "lead-a", at: 13_000 }]);
    expect(d.router.cancel({ kind: "chief-inbox", action: "cancel", caller: "chief", id: "i-1" }).kind).toBe("chief-inbox");
    await d.elapse();
    expect(d.typed).toEqual([]);
    expect(d.held("i-1")).toMatchObject({ status: "new", deliveries: [] });
    expect(d.router.pendingRoutes()).toEqual([]);
  });

  test("a delay of 0 is refused by the setting, as is one under 3 seconds", () => {
    expect([0, 2, 121, "now"].map((value) => parseSetting("chief-route-delay", value).ok)).toEqual([false, false, false, false]);
    expect(parseSetting("chief-route-delay", "3")).toMatchObject({ ok: true, value: { value: 3 } });
  });

  test("one that can't be typed leaves the item with no one, held with why, for the chief to see", async () => {
    const d = desk([item("i-1", "make the hero bigger")], { outcome: { delivered: false, why: "\"Harbor lead\" has a question or dialog open" } });
    d.route("i-1", "lead-a");
    await d.elapse();
    expect(d.held("i-1")).toMatchObject({ status: "new", deliveries: [], held: { to: "lead-a", why: "\"Harbor lead\" has a question or dialog open", at: 18_000 } });
    expect(d.held("i-1").owner).toBeUndefined();
    const list = answerChiefInbox(d.inbox(), { kind: "chief-inbox", action: "list", caller: "chief" }, (id) => (id === "lead-a" ? "Harbor lead" : undefined));
    expect(list.items).toMatchObject([{ id: "i-1", held: { to: "lead-a", toLabel: "Harbor lead" } }]);
  });
});

describe("taking an item back, and saying how it is going", () => {
  test("taken back, it is no one's, the session that had it is told in conch's words, and routed again it says from whom", async () => {
    const d = desk([item("i-1", "make the hero bigger")]);
    d.route("i-1", "lead-a");
    await d.elapse();
    expect(routeJournal(d.inbox())).toEqual(new Map([["lead-a", ["i-1"]]]));
    expect(d.router.takeBack({ kind: "chief-inbox", action: "take-back", caller: "chief", id: "i-1" }).kind).toBe("chief-inbox");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(d.held("i-1")).toMatchObject({ status: "new", deliveries: [{ to: "lead-a", takenBack: 18_000 }] });
    expect(d.held("i-1").owner).toBeUndefined();
    expect(d.typed[1]![0]).toBe("lead-a");
    expect(d.typed[1]![1]).not.toContain("make the hero bigger");
    expect(itemFor(d.inbox(), "i-1", "lead-a")).toMatchObject({ routedToYou: false, yoursToActOn: false });
    expect(routeJournal(d.inbox())).toEqual(new Map());
    d.route("i-1", "lead-b");
    await d.elapse();
    expect(d.held("i-1")).toMatchObject({ owner: { sessionId: "lead-b" }, route: { correctedFrom: "lead-a" } });
  });

  test("an update is the owner's or the chief's, and the owner's done needs a link", async () => {
    const d = desk([item("i-1", "make the hero bigger"), item("i-2", "fix the sync")]);
    d.route("i-1", "lead-a");
    await d.elapse();
    const update = (caller: string, id: string, status: "working" | "done", links?: InboxItem["links"]) =>
      d.router.update({ kind: "chief-inbox", action: "update", caller, id, status, ...(links ? { links } : {}) }).kind;
    expect(update("lead-b", "i-1", "working")).toBe("chief-inbox-error");
    expect(update("lead-a", "i-2", "working")).toBe("chief-inbox-error");
    expect(update("lead-a", "i-1", "done")).toBe("chief-inbox-error");
    expect(update("lead-a", "i-1", "done", [{ kind: "pr", ref: "https://github.com/acme/site/pull/12" }])).toBe("chief-inbox");
    expect(d.held("i-1")).toMatchObject({ status: "done", links: [{ kind: "pr", ref: "https://github.com/acme/site/pull/12" }] });
    // Done, it is the chief's to reopen; and the chief may close one without a link.
    expect(update("lead-a", "i-1", "working")).toBe("chief-inbox-error");
    expect(update("chief", "i-2", "done")).toBe("chief-inbox");
  });
});

describe("the roster", () => {
  test("each focus group in his order with its lead and other sessions, then the rest by folder, then the sign-ins; as --json", () => {
    const layout: SidebarGroups = {
      v: 1,
      groups: [{ id: "group:harbor", name: "Harbor", priority: "top", lead: "lead-a" }, { id: "group:later", name: "Later", priority: "shelf", lead: "gone" }],
      placements: { "lead-a": "group:harbor", "s-docs": "group:harbor" },
      rows: {},
      sections: ["group:later", "group:harbor"],
    };
    const sessions: RouteSession[] = [...SESSIONS, { id: "s-docs", label: "Docs", status: "waiting", cwd: "/work/harbor" }, { id: "s-scratch", label: "Scratch", cwd: "/work/scratch" }];
    const inbox: ChiefInbox = { v: 1, items: [
      item("i-1", "a", { status: "working", owner: { sessionId: "lead-a" } }),
      item("i-2", "b", { status: "done", owner: { sessionId: "lead-a" } }),
      item("i-3", "c", { status: "routed", owner: { sessionId: "lead-b" } }),
    ] };
    const roster = buildRoster({ layout, sessions, inbox, signIns: ["Default", "Work Max"], isChief: (id) => id === "chief", isHelp: (session) => session.cwd === "/conch/help" });
    const roster_ = AGENT_COMMANDS.find((command) => command.name === "roster")!;
    expect(JSON.parse(renderAgentAnswer(roster_, roster, true))).toEqual({
      groups: [
        { id: "group:later", name: "Later", priority: "shelf", lead: null, sessions: [] },
        {
          id: "group:harbor", name: "Harbor", priority: "top",
          lead: { id: "lead-a", label: "Harbor lead", status: "waiting", cwd: "/work/harbor", open: 1 },
          sessions: [{ id: "s-docs", label: "Docs", status: "waiting", cwd: "/work/harbor", open: 0 }],
        },
      ],
      ungrouped: [
        { folder: "/work/scratch", sessions: [{ id: "s-scratch", label: "Scratch", cwd: "/work/scratch", open: 0 }] },
        { folder: "/work/site", sessions: [{ id: "lead-b", label: "Site lead", status: "working", cwd: "/work/site", open: 1 }] },
      ],
      signIns: ["Default", "Work Max"],
    });
  });
});
