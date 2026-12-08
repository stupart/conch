import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startedUnder, type LiveSession, type StartedSessions } from "../src/agent-close.ts";
import { authorizeProjectEdit } from "../src/chief-leads.ts";
import type { SessionInfo } from "../src/sessions.ts";
import {
  appLayoutSave, decodeFocusGroupsRequest, decodeSidebarGroupsRequest, editSidebarGroups, focusPriority, keepLeads, listFocusGroups, publishedSidebarGroups,
  readSidebarGroups, validateSidebarGroups, type FocusGroupsRequest, type SidebarGroups,
} from "../src/sidebar-groups.ts";

// 2026-12-08: the user wanted a team's lead to run areas of its work as teams of their own, each with its own lead.

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "conch-sub-teams-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Product, led by p-lead; Web under it, led by w-lead; Docs beside Web, led by d-lead; Forms under Web, led by f-lead. */
const tree = (): SidebarGroups => ({
  v: 1,
  groups: [
    { id: "group:product", name: "Product", lead: "p-lead", priority: "top" },
    { id: "group:web", name: "Web", lead: "w-lead", parent: "group:product" },
    { id: "group:docs", name: "Docs", lead: "d-lead", parent: "group:product" },
    { id: "group:forms", name: "Forms", lead: "f-lead", parent: "group:web" },
    { id: "group:other", name: "Other", lead: "o-lead" },
  ],
  placements: { worker: "group:web", "p-lead": "group:product", "w-lead": "group:product" },
  rows: {},
  sections: ["group:other", "group:product", "group:docs", "group:web", "group:forms"],
});

/**
 * The daemon's way in, with the caller proved from the process on the connection: pid 1 is the chief, pid n the n-th
 * session named. conch's record of who started whom: p-lead started newcomer, and newcomer started helper; d-lead
 * started its member d-member; the user started mine.
 */
function socket(start: SidebarGroups = tree()) {
  let layout = start;
  const sessions = ["chief", "p-lead", "w-lead", "d-lead", "f-lead", "o-lead", "worker", "newcomer", "helper", "d-member", "mine", "shared-thread"];
  const live: LiveSession[] = sessions.map((sessionId) => ({ sessionId, label: sessionId }));
  const started: StartedSessions = { v: 1, started: [{ sessionId: "newcomer", by: "p-lead", at: 1 }, { sessionId: "helper", by: "newcomer", at: 1 }, { sessionId: "d-member", by: "d-lead", at: 1 }] };
  const ask = async (body: Record<string, unknown>, as: string) => {
    const request = decodeFocusGroupsRequest({ kind: "focus-groups", ...body, caller: as }) as FocusGroupsRequest;
    return authorizeProjectEdit(request, sessions.indexOf(as) + 1, {
      isChief: (id) => id === "chief",
      // A thread of a process many sessions share can't be told from the others by its process.
      walk: async (pid) => sessions[pid - 1] === "shared-thread" ? { status: "unverified" as const, reason: "its process hosts many sessions" }
        : { status: "verified" as const, session: { sessionId: sessions[pid - 1]! } as SessionInfo },
      edit: (checked, unproved) => {
        const edited = editSidebarGroups(layout, checked as Parameters<typeof editSidebarGroups>[1], { newId: () => "group:made", headOf: (id) => id, isChief: (id) => id === "chief", ...(unproved ? { unproved } : {}),
          startedUnder: (caller, session) => session !== "chief" && startedUnder(caller, live, started).some((one) => one.sessionId === session) });
        if (!edited.ok) return { kind: "focus-groups-error", error: edited.error };
        const saved = validateSidebarGroups(edited.value, { preserveStoredFolders: true });
        if (!saved.ok) return { kind: "focus-groups-error", error: saved.error };
        layout = saved.value;
        return { kind: "focus-groups" };
      },
      fresh: async () => ({ kind: "focus-groups" }),
    });
  };
  return { ask, layout: () => layout };
}

test("a team made under another sits under it, after the teams already there, and only its lead, one above or the chief may make it", async () => {
  const world = socket();
  expect(await world.ask({ action: "new", name: "Search", parent: "Web" }, "worker")).toMatchObject({ kind: "focus-groups-error" });
  expect(await world.ask({ action: "new", name: "Search", parent: "Web" }, "d-lead")).toMatchObject({ kind: "focus-groups-error" });
  expect(await world.ask({ action: "new", name: "Search", parent: "Web" }, "f-lead")).toMatchObject({ kind: "focus-groups-error" });
  expect(world.layout().groups.map((group) => group.id)).not.toContain("group:made");
  expect(await world.ask({ action: "new", name: "Search", parent: "Web" }, "p-lead")).toEqual({ kind: "focus-groups" });
  expect(world.layout().groups.find((group) => group.id === "group:made")).toEqual({ id: "group:made", name: "Search", parent: "group:web" });
  expect(world.layout().sections).toEqual(["group:other", "group:product", "group:docs", "group:web", "group:forms", "group:made"]);
  for (const who of ["w-lead", "chief"]) {
    const again = socket();
    expect(await again.ask({ action: "new", name: "Search", parent: "group:web" }, who)).toEqual({ kind: "focus-groups" });
  }
});

test("teams nest four deep at most: a fifth level is refused, made or saved", async () => {
  const world = socket();
  expect(await world.ask({ action: "new", name: "Fields", parent: "Forms" }, "chief")).toEqual({ kind: "focus-groups" });
  const deep = world.layout();
  expect(deep.groups.find((group) => group.id === "group:made")?.parent).toBe("group:forms");
  expect(await world.ask({ action: "new", name: "Inputs", parent: "Fields" }, "chief")).toMatchObject({ kind: "focus-groups-error" });
  expect(world.layout()).toEqual(deep);
  expect(validateSidebarGroups({ ...deep, groups: [...deep.groups, { id: "group:inputs", name: "Inputs", parent: "group:made" }] }).ok).toBe(false);
});

test("a team can't end up inside itself: a circle is refused in a change, and undone a link at a time read from the file", () => {
  const circle = { ...tree(), groups: tree().groups.map((group) => group.id === "group:product" ? { ...group, parent: "group:forms" } : group) };
  expect(validateSidebarGroups(circle).ok).toBe(false);
  const path = join(root, "sidebar-groups.json");
  writeFileSync(path, JSON.stringify(circle));
  const read = readSidebarGroups(path);
  expect(read.groups.map((group) => [group.id, group.parent ?? null])).toEqual([
    ["group:product", null], ["group:web", "group:product"], ["group:docs", "group:product"], ["group:forms", "group:web"], ["group:other", null],
  ]);
  expect(read.placements).toEqual(tree().placements);
});

test("a file from before sub-teams reads unchanged, and a team whose parent is gone is top-level with nothing else lost", () => {
  const path = join(root, "sidebar-groups.json");
  const flat = { v: 1, groups: [{ id: "group:a", name: "A", lead: "s-1", priority: "shelf", goal: "Ship it" }], placements: { "s-2": "group:a" }, rows: { "group:a": ["s-2"] }, sections: ["group:a"] };
  writeFileSync(path, JSON.stringify(flat));
  expect(readSidebarGroups(path)).toEqual(flat as SidebarGroups);
  writeFileSync(path, JSON.stringify({ ...flat, groups: [{ ...flat.groups[0], parent: "group:gone" }] }));
  expect(readSidebarGroups(path)).toEqual(flat as SidebarGroups);
});

test("a sub-team's lead is named by a lead above it or the chief, never by its own, a sibling's or one below; a top-level lead stays the chief's", async () => {
  /** The tree with one team's lead cleared. */
  const leadless = (id: string): SidebarGroups => ({ ...tree(), groups: tree().groups.map((group) => group.id === id ? { id: group.id, name: group.name, ...(group.parent ? { parent: group.parent } : {}) } : group) });
  for (const who of ["w-lead", "d-lead", "f-lead", "worker", "o-lead"]) {
    const world = socket();
    expect(await world.ask({ action: "lead", group: "Web", session: "newcomer" }, who)).toMatchObject({ kind: "focus-groups-error" });
    expect(world.layout().groups.find((group) => group.id === "group:web")?.lead).toBe("w-lead");
  }
  const web = socket(leadless("group:web"));
  expect(await web.ask({ action: "lead", group: "Web", session: "newcomer" }, "newcomer")).toMatchObject({ kind: "focus-groups-error" });
  expect(await web.ask({ action: "lead", group: "Web", session: "newcomer" }, "p-lead")).toEqual({ kind: "focus-groups" });
  expect(web.layout().groups.find((group) => group.id === "group:web")?.lead).toBe("newcomer");
  const forms = socket(leadless("group:forms"));
  expect(await forms.ask({ action: "lead", group: "Forms", session: "newcomer" }, "p-lead")).toEqual({ kind: "focus-groups" });

  const top = socket(leadless("group:other"));
  expect(await top.ask({ action: "lead", group: "Other", session: "newcomer" }, "p-lead")).toMatchObject({ kind: "focus-groups-error" });
  expect(await top.ask({ action: "lead", group: "Other", session: "newcomer" }, "chief")).toEqual({ kind: "focus-groups" });
});

test("a sub-team's name and priority are its own lead's, a lead's above it, or the chief's", async () => {
  const world = socket();
  expect(await world.ask({ action: "rename", group: "Forms", name: "Signup" }, "d-lead")).toMatchObject({ kind: "focus-groups-error" });
  expect(await world.ask({ action: "priority", group: "Forms", priority: "shelf" }, "worker")).toMatchObject({ kind: "focus-groups-error" });
  expect(await world.ask({ action: "rename", group: "Forms", name: "Signup" }, "f-lead")).toEqual({ kind: "focus-groups" });
  expect(await world.ask({ action: "priority", group: "Signup", priority: "shelf" }, "w-lead")).toEqual({ kind: "focus-groups" });
  expect(world.layout().groups.find((group) => group.id === "group:forms")).toMatchObject({ name: "Signup", priority: "shelf" });
});

test("a sub-team is handed off in its own tier when it has one, else its nearest ancestor's", () => {
  const layout = { ...tree(), placements: { worker: "group:forms", other: "group:docs", third: "group:web" } };
  expect(focusPriority(layout, "worker")).toBe("top");
  expect(focusPriority(layout, "f-lead")).toBe("top");
  const own = { ...layout, groups: layout.groups.map((group) => group.id === "group:web" ? { ...group, priority: "shelf" as const } : group.id === "group:docs" ? { ...group, priority: "working" as const } : group) };
  expect(focusPriority(own, "worker")).toBe("shelf");
  expect(focusPriority(own, "third")).toBe("shelf");
  expect(focusPriority(own, "other")).toBe("working");
});

test("the Mac's save keeps each sub-team under its parent unless it names one, and puts its flat sidebar's own words right", () => {
  const held = { ...tree(), groups: tree().groups.map((group) => group.id === "group:docs" ? { ...group, priority: "shelf" as const } : group) };
  // As today's app sends it: no parents, no working, and Web named the "Product › Web" its rename field showed.
  const sent = { kind: "sidebar-groups", layout: { ...held, groups: held.groups.map(({ id, name, priority }) => ({
    id, name: id === "group:web" ? "Product › Web" : name, ...(priority && priority !== "working" && id !== "group:docs" ? { priority } : {}) })) } };
  const decoded = decodeSidebarGroupsRequest(sent);
  if (!decoded || "error" in decoded) throw new Error("not decoded");
  const saved = keepLeads(decoded.layout, held, decoded.parents);
  expect(saved.groups.map((group) => [group.name, group.parent ?? null, group.priority ?? null])).toEqual([
    ["Product", null, "top"], ["Web", "group:product", null], ["Docs", "group:product", "working"], ["Forms", "group:web", null], ["Other", null, null],
  ]);
  const moved = decodeSidebarGroupsRequest({ kind: "sidebar-groups", layout: { ...held, groups: held.groups.map(({ id, name }) => ({ id, name, ...(id === "group:forms" ? { parent: null } : id === "group:other" ? { parent: "group:docs" } : {}) })) } });
  if (!moved || "error" in moved) throw new Error("not decoded");
  expect(keepLeads(moved.layout, held, moved.parents).groups.map((group) => group.parent ?? null)).toEqual([null, "group:product", "group:product", null, "group:docs"]);
});

test("the nested app's save: a sub-team sent with no tier (null) takes its parent's again, and its own Working stays its own", () => {
  const held = { ...tree(), groups: tree().groups.map((group) => group.id === "group:docs" ? { ...group, priority: "shelf" as const } : group.id === "group:web" ? { ...group, priority: "working" as const } : group) };
  // As the nested app sends every group: its parent, null at the top level, and a sub-team's tier, null for none.
  const tiers: Record<string, string | null> = { "group:product": "top", "group:web": "working", "group:docs": null, "group:forms": null };
  const sent = decodeSidebarGroupsRequest({ kind: "sidebar-groups", layout: { ...held, groups: held.groups.map(({ id, name, parent }) => ({
    id, name, parent: parent ?? null, ...(id in tiers ? { priority: tiers[id] } : {}) })) } });
  if (!sent || "error" in sent) throw new Error("not decoded");
  const saved = keepLeads(sent.layout, held, sent.parents, sent.inherits);
  expect(saved.groups.map((group) => [group.name, group.parent ?? null, group.priority ?? null])).toEqual([
    ["Product", null, "top"], ["Web", "group:product", "working"], ["Docs", "group:product", null], ["Forms", "group:web", null], ["Other", null, null],
  ]);
  expect(focusPriority({ ...saved, placements: { worker: "group:docs" } }, "worker")).toBe("top");
});

test("teams list as a tree, each session once, and the apps get a sub-team's place in it as its name", () => {
  const running = ["p-lead", "w-lead", "worker", "f-lead"].map((id) => ({ id, label: id.toUpperCase() }));
  const listed = listFocusGroups(tree(), running).groups;
  expect(listed.map((group) => [group.name, group.depth ?? 1, group.priority, group.lead?.id ?? null, group.sessions.map((session) => session.id)])).toEqual([
    ["Other", 1, "working", null, []],
    ["Product", 1, "top", "p-lead", ["p-lead"]],
    ["Docs", 2, "top", null, []],
    ["Web", 2, "top", "w-lead", ["worker"]],
    ["Forms", 3, "top", "f-lead", []],
  ]);
  expect(publishedSidebarGroups(tree()).groups.map((group) => group.displayName ?? null)).toEqual([null, "Product › Web", "Product › Docs", "Product › Web › Forms", null]);
});

test("a team's own name never holds the \" › \" a team under another is written with, and a team is found by that path", async () => {
  for (const [body, who] of [[{ action: "new", name: "Product › Web" }, "chief"], [{ action: "new", name: "A › B", parent: "Web" }, "w-lead"],
    [{ action: "rename", group: "Other", name: "Product › Web" }, "chief"]] as const) {
    const world = socket();
    expect(await world.ask(body, who)).toMatchObject({ kind: "focus-groups-error" });
    expect(world.layout()).toEqual(tree());
  }
  const world = socket();
  expect(await world.ask({ action: "rename", group: "Product › Web › Forms", name: "Signup" }, "w-lead")).toEqual({ kind: "focus-groups" });
  expect(world.layout().groups.find((group) => group.id === "group:forms")?.name).toBe("Signup");

  const saves: SidebarGroups[] = [];
  const save = appLayoutSave({ peers: { refusal: async () => undefined }, held: () => tree(), save: (layout) => { saves.push(layout); return { ok: true, value: layout }; } });
  const sent = (rename: Record<string, string>) => decodeSidebarGroupsRequest({ kind: "sidebar-groups",
    layout: { ...tree(), groups: tree().groups.map(({ id, name }) => ({ id, name: rename[id] ?? name })) } }) as { layout: SidebarGroups };
  for (const rename of [{ "group:web": "Product › Website" }, { "group:other": "Product › Web" }] as Array<Record<string, string>>) {
    expect(await save(sent(rename).layout, null)).toMatchObject({ kind: "sidebar-groups-error" });
  }
  expect(saves).toEqual([]);
  expect(await save(sent({ "group:forms": "Product › Web › Forms" }).layout, null)).toMatchObject({ kind: "sidebar-groups" });
  expect(saves[0]?.groups.find((group) => group.id === "group:forms")?.name).toBe("Forms");
});

test("a lead names as a sub-team's lead only a session it started or one started under it; the chief names any", async () => {
  const leadless = (): SidebarGroups => ({ ...tree(), groups: tree().groups.map((group) => group.id === "group:web" ? { id: group.id, name: group.name, parent: group.parent! } : group) });
  for (const session of ["mine", "d-member", "chief"]) {
    const world = socket(leadless());
    expect(await world.ask({ action: "lead", group: "Web", session }, "p-lead")).toMatchObject({ kind: "focus-groups-error" });
    expect(world.layout().groups.find((group) => group.id === "group:web")?.lead).toBeUndefined();
  }
  for (const [session, who] of [["helper", "p-lead"], ["mine", "chief"]]) {
    const world = socket(leadless());
    expect(await world.ask({ action: "lead", group: "Web", session }, who!)).toEqual({ kind: "focus-groups" });
    expect(world.layout().groups.find((group) => group.id === "group:web")?.lead).toBe(session);
  }
});

test("an edit that turns on who asks, from a session conch can't prove, says that rather than that the session may not", async () => {
  for (const body of [{ action: "new", name: "Search", parent: "Web" }, { action: "rename", group: "Forms", name: "Signup" }, { action: "priority", group: "Forms", priority: "shelf" }]) {
    const world = socket();
    const answer = await world.ask(body, "shared-thread") as { kind: string; error: string };
    expect(answer.kind).toBe("focus-groups-error");
    expect(answer.error).toContain("its process hosts many sessions");
    expect(world.layout()).toEqual(tree());
  }
  // Where who asks doesn't matter, it still goes through: a team with no lead and no parent is anyone's to rename.
  const world = socket({ ...tree(), groups: tree().groups.map((group) => group.id === "group:other" ? { id: group.id, name: group.name } : group) });
  expect(await world.ask({ action: "rename", group: "Other", name: "Misc" }, "shared-thread")).toEqual({ kind: "focus-groups" });
});
