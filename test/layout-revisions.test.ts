import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appLayoutSave, decodeSidebarGroupsRequest, LayoutHistory, readSidebarGroups, validateSidebarGroups, type SidebarGroups } from "../src/sidebar-groups.ts";

// 2026-12-08: the Mac's save of the whole layout was saved as sent, so a team an agent made while the user dragged
// (`teams new --under`, a template start, a fork) was dropped by a save built from the copy before it.

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "conch-layout-rev-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** The layout as the file holds it at revision 5: Product (Top, led by p-lead) with worker in it, and Other. */
const atFive = (): SidebarGroups => ({
  v: 1,
  groups: [{ id: "group:product", name: "Product", priority: "top", lead: "p-lead" }, { id: "group:other", name: "Other" }],
  placements: { worker: "group:product" },
  rows: {},
  sections: ["group:product", "group:other"],
  rev: 5,
});

/** The daemon's layout, its history and the app's save path; `agent` keeps a change as any but an app save is kept. */
function daemon(start: SidebarGroups = atFive()) {
  let now = 1_000_000_000;
  let layout = start;
  const history = new LayoutHistory(start);
  const keep = (next: SidebarGroups, byApp: boolean) => {
    const checked = validateSidebarGroups(next, { preserveStoredFolders: true });
    if (!checked.ok) return checked;
    layout = history.stamp(layout, checked.value);
    history.kept(layout, { byApp, now });
    return { ok: true as const, value: layout };
  };
  const save = appLayoutSave({ peers: { refusal: async () => undefined }, held: () => layout, save: (next) => keep(next, true), history, now: () => now });
  /** The app's save as it sends it: every group's parent (null at the top level), and the revision it was built from. */
  const app = async (sent: Omit<SidebarGroups, "v" | "rev">, base?: number) => {
    const request = decodeSidebarGroupsRequest({ kind: "sidebar-groups", layout: { v: 1, ...sent, groups: sent.groups.map((group) => ({ parent: null, ...group })) },
      ...(base !== undefined ? { base } : {}) });
    if (!request || "error" in request) throw new Error("not decoded");
    return save(request.layout, null, request.parents, request.inherits, request.base);
  };
  return {
    layout: () => layout,
    agent: (change: (held: SidebarGroups) => SidebarGroups) => keep(change(layout), false),
    app,
    wait: (ms: number) => { now += ms; },
  };
}

/** What a lead's `teams new Search --under Product` and the chief naming its lead and members leave. */
const search = (held: SidebarGroups): SidebarGroups => ({
  ...held,
  groups: [...held.groups, { id: "group:search", name: "Search", parent: "group:product", lead: "s-lead" }],
  placements: { ...held.placements, "s-member": "group:search" },
  sections: [...held.sections, "group:search"],
});

test("a team an agent made after the app's copy survives an app save that never saw it, with its parent, lead and members", async () => {
  const world = daemon();
  world.agent(search);
  // The user drags loose into Other in the copy he had at revision 5.
  const reply = await world.app({ groups: [{ id: "group:product", name: "Product", priority: "top" }, { id: "group:other", name: "Other" }],
    placements: { worker: "group:product", loose: "group:other" }, rows: {}, sections: ["group:product", "group:other"] }, 5);
  expect(reply).toMatchObject({ kind: "sidebar-groups" });
  expect(world.layout()).toEqual({
    v: 1,
    groups: [
      { id: "group:product", name: "Product", priority: "top", lead: "p-lead" },
      { id: "group:other", name: "Other" },
      { id: "group:search", name: "Search", parent: "group:product", lead: "s-lead" },
    ],
    placements: { worker: "group:product", loose: "group:other", "s-member": "group:search" },
    rows: {},
    sections: ["group:product", "group:other", "group:search"],
    rev: 7,
  });
  // The reply is the merged layout at its new revision, for the app to build its next change from.
  expect((reply.layout as SidebarGroups).rev).toBe(7);
  expect((reply.layout as SidebarGroups).groups.map((group) => group.id)).toEqual(["group:product", "group:other", "group:search"]);
});

test("a team the app saw and left out is deleted, its sessions back under their folders", async () => {
  const world = daemon();
  await world.app({ groups: [{ id: "group:product", name: "Product", priority: "top" }], placements: { worker: "group:product" }, rows: {}, sections: ["group:product"] }, 5);
  expect(world.layout().groups.map((group) => group.id)).toEqual(["group:product"]);
  expect(world.layout().sections).toEqual(["group:product"]);
});

test("a session an agent placed after the app's copy keeps its place; one the user moved goes where he put it", async () => {
  const world = daemon();
  world.agent((held) => ({ ...held, placements: { ...held.placements, loose: "group:other", worker: "group:other" } }));
  // From revision 5, the user takes worker out of Product, back to its folder, and reorders the sections.
  await world.app({ groups: [{ id: "group:product", name: "Product", priority: "top" }, { id: "group:other", name: "Other" }],
    placements: {}, rows: {}, sections: ["group:other", "group:product"] }, 5);
  expect(world.layout().placements).toEqual({ loose: "group:other" });
  expect(world.layout().sections).toEqual(["group:other", "group:product"]);
});

test("a team the user deleted stays deleted when a later save, built from a copy that still showed it, lists it", async () => {
  const world = daemon();
  world.agent((held) => ({ ...held, placements: { ...held.placements, loose: "group:product" } }));
  // His delete of Other, from revision 5, lands as revision 7; his next change was built from revision 6, with Other in it.
  await world.app({ groups: [{ id: "group:product", name: "Product", priority: "top" }], placements: { worker: "group:product" }, rows: {}, sections: ["group:product"] }, 5);
  await world.app({ groups: [{ id: "group:product", name: "Product", priority: "top" }, { id: "group:other", name: "Other" }],
    placements: { worker: "group:product", loose: "group:product" }, rows: {}, sections: ["group:other", "group:product"] }, 6);
  expect(world.layout().groups.map((group) => group.id)).toEqual(["group:product"]);
  expect(world.layout().sections).toEqual(["group:product"]);
});

test("a save built from a layout the daemon no longer keeps is refused, with the layout that stands, and changes nothing", async () => {
  const world = daemon();
  for (let n = 1; n <= 40; n++) world.agent((held) => ({ ...held, placements: { ...held.placements, [`member-${n}`]: "group:product" } }));
  const before = world.layout();
  const reply = await world.app({ groups: [{ id: "group:product", name: "Product", priority: "top" }, { id: "group:other", name: "Other" }],
    placements: { worker: "group:product", loose: "group:other" }, rows: {}, sections: ["group:product", "group:other"] }, 5);
  expect(reply.kind).toBe("sidebar-groups-error");
  expect((reply.layout as SidebarGroups).rev).toBe(45);
  expect(world.layout()).toEqual(before);
  expect(Object.keys(world.layout().placements).length).toBe(41);
});

test("an older app's save, with no revision, keeps a team an agent made a moment ago and drops one made an hour ago", async () => {
  const world = daemon();
  world.agent((held) => ({ ...held, groups: [...held.groups, { id: "group:old", name: "Old" }], sections: [...held.sections, "group:old"] }));
  world.wait(3_600_000);
  world.agent((held) => ({ ...held, groups: [...held.groups, { id: "group:new", name: "New" }], placements: { ...held.placements, member: "group:new" },
    sections: [...held.sections, "group:new"] }));
  world.wait(10_000);
  await world.app({ groups: [{ id: "group:product", name: "Product", priority: "top" }, { id: "group:other", name: "Other" }],
    placements: { worker: "group:product" }, rows: {}, sections: ["group:product", "group:other"] });
  expect(world.layout().groups.map((group) => group.id)).toEqual(["group:product", "group:other", "group:new"]);
  expect(world.layout().placements).toEqual({ worker: "group:product", member: "group:new" });
});

test("a layout file from before revisions reads as revision 0, and the next change is revision 1", () => {
  const path = join(root, "sidebar-groups.json");
  const { rev: _rev, ...old } = atFive();
  writeFileSync(path, JSON.stringify(old));
  const read = readSidebarGroups(path);
  const history = new LayoutHistory(read);
  expect(history.rev).toBe(0);
  expect(history.stamp(read, { ...read, sections: ["group:other", "group:product"] }).rev).toBe(1);
  expect(history.stamp(read, read).rev).toBe(0);
});
