import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_TEAM_LEAD } from "../src/agent-instructions.ts";
import { authorizeProjectEdit, FreshLeads, NotLaunched, type FreshLeadDeps } from "../src/chief-leads.ts";
import { decodeInbox, InboxFile, type ChiefInbox } from "../src/chief-inbox.ts";
import { applyRuntimeControlMessage } from "../src/control-server.ts";
import { placeProjectMember } from "../src/project-teams.ts";
import { AGENT_TUNABLE_SETTINGS } from "../src/mcp.ts";
import { parseSetting, validateRuntimeControlMessage } from "../src/settings.ts";
import type { SessionInfo } from "../src/sessions.ts";
import { decodeFocusGroupsRequest, editSidebarGroups, type FocusGroupsRequest, type SidebarGroups } from "../src/sidebar-groups.ts";
import { startPromptError } from "../src/session-lifecycle.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

function world() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-fresh-lead-")));
  folders.push(folder);
  const clock = { now: 100_000_000 };
  const held = { enabled: true, raw: JSON.stringify({ v: 1, chief: { sessionId: "chief", since: 1 }, items: [
    { id: "i-1", text: "private words", at: 1, source: "terminal", status: "new", links: [], deliveries: [] },
    { id: "i-done", text: "finished", at: 2, source: "terminal", status: "done", links: [], deliveries: [] },
  ] } satisfies ChiefInbox) };
  const file = new InboxFile("/virtual/inbox", { read: () => held.raw, write: (_path, text) => { held.raw = text; }, log: () => {}, now: () => clock.now });
  let layout: SidebarGroups = { v: 1, groups: ["a", "b", "c"].map((name) => ({ id: `group:${name}`, name, folder, goal: "Ship it" })), placements: {}, rows: {}, sections: [] };
  const reserved = new Set<string>();
  const notices: string[] = [];
  const starts: Parameters<FreshLeadDeps["start"]>[0][] = [];
  const records: string[] = [];
  const deps: FreshLeadDeps = {
    file, readable: () => file.inbox, isChief: (caller) => caller === "chief", enabled: () => held.enabled, model: () => "fable",
    layout: () => layout, memberFolders: () => [], previousLeadRunning: () => false, reserve: (id) => { if (reserved.has(id)) return false; reserved.add(id); return true; },
    release: (id) => { reserved.delete(id); },
    check: ({ cwd, prompt, label, model, startedBy }) => {
      const checked = validateRuntimeControlMessage({ kind: "session-start", backend: "claude", cwd, prompt, label, options: { model }, wait: true, startedBy });
      return checked.ok ? undefined : checked.err;
    },
    start: async (request) => { starts.push(request); return { sessionId: `s-${starts.length}` }; },
    place: (group, session) => { const next = placeProjectMember(layout, group, session, true); if (!next) return false; layout = next; return true; },
    record: (group, session) => { records.push(`${group}:${session}`); },
    notify: async (body) => { notices.push(body); }, log: () => {}, now: () => clock.now,
  };
  return { folder, clock, held, file, deps, starts, notices, records, layout: () => layout, setLayout: (next: SidebarGroups) => { layout = next; }, desk: new FreshLeads(deps) };
}

test("fresh leads require the chief, the opt-in, a leadless team and a verified open item", async () => {
  const w = world();
  const request = { caller: "chief", group: "a", item: "i-1" };
  expect(await w.desk.start({ ...request, caller: "other" })).toMatchObject({ kind: "focus-groups-error" });
  w.held.enabled = false;
  expect(await w.desk.start(request)).toMatchObject({ kind: "focus-groups-error", error: expect.stringContaining("hasn't turned fresh leads on") });
  w.held.enabled = true;
  expect(await w.desk.start({ ...request, item: "missing" })).toMatchObject({ kind: "focus-groups-error" });
  expect(await w.desk.start({ ...request, item: "i-done" })).toMatchObject({ kind: "focus-groups-error" });
  w.deps.readable = () => ({ ...w.file.inbox, items: [] });
  expect(await w.desk.start(request)).toMatchObject({ kind: "focus-groups-error" });
  w.deps.readable = () => w.file.inbox;
  expect(await w.desk.start(request)).toMatchObject({ kind: "focus-groups", session: "s-1" });
  expect(w.layout().groups[0]).toMatchObject({ lead: "s-1" });
  expect(w.layout().placements).toEqual({ "s-1": "group:a" });
  expect(w.file.inbox.items[0]!.links).toEqual([{ kind: "session", ref: "s-1" }]);
  expect(w.notices).toEqual(["Started a fresh lead for a."]);
  expect(w.records).toEqual(["group:a:s-1"]);
  expect(w.starts[0]).toMatchObject({ cwd: w.folder, label: "Lead · a", model: "fable", startedBy: "chief" });
  expect(w.starts[0]!.prompt).not.toContain("private words");
  expect(startPromptError({ prompt: w.starts[0]!.prompt })).toBeUndefined();
  expect(await w.desk.start(request)).toMatchObject({ kind: "focus-groups-error", error: expect.stringContaining("already has a lead") });
});

test("the rolling limit survives restart and a future timestamp is capped at the read time", async () => {
  const w = world();
  expect((await w.desk.start({ caller: "chief", group: "a", item: "i-1" })).kind).toBe("focus-groups");
  w.clock.now += 1;
  expect((await w.desk.start({ caller: "chief", group: "b", item: "i-1" })).kind).toBe("focus-groups");
  const restarted = new InboxFile("/virtual/inbox", { read: () => w.held.raw, write: (_path, text) => { w.held.raw = text; }, log: () => {}, now: () => w.clock.now });
  const next = new FreshLeads({ ...w.deps, file: restarted, readable: () => restarted.inbox });
  expect(await next.start({ caller: "chief", group: "c", item: "i-1" })).toMatchObject({ kind: "focus-groups-error", error: expect.stringContaining("two fresh leads") });
  expect(decodeInbox({ v: 1, items: [], leadStarts: [w.clock.now + 99_999] }, w.clock.now)?.leadStarts).toEqual([w.clock.now]);
  w.clock.now += 24 * 60 * 60_000;
  expect((await next.start({ caller: "chief", group: "c", item: "i-1" })).kind).toBe("focus-groups");
  expect(w.notices).toHaveLength(3);
});

test("an untrusted folder refuses the start on the normal session-start path and uses no allowance", async () => {
  const w = world();
  let launched = false;
  w.deps.start = async ({ cwd, prompt, label, model, startedBy }) => {
    const checked = validateRuntimeControlMessage({ kind: "session-start", backend: "claude", cwd, prompt, label, options: { model }, wait: true, startedBy });
    if (!checked.ok) throw new Error(checked.err);
    const reply = await applyRuntimeControlMessage(checked.value, {
      listResumable: () => ({ sessions: [], complete: true }), folderTrusted: () => false,
      start: async () => { launched = true; return { sessionId: "should-not-start" }; }, close: () => {}, report: () => {},
    });
    if (reply.kind === "session-needs-trust") return { needsTrust: reply.cwd };
    throw new Error(`unexpected ${reply.kind}`);
  };
  const answer = await w.desk.start({ caller: "chief", group: "a", item: "i-1" });
  expect(answer).toEqual({ kind: "focus-groups-error", error: `refused: Claude Code doesn't trust ${w.folder} yet, so conch started nothing there. Ask the user to start it from conch's New session sheet, which asks them whether to trust the folder, or name a folder it trusts` });
  expect(w.file.inbox.leadStarts).toEqual([]);
  expect(w.layout().groups[0]?.lead).toBeUndefined();
  expect(w.file.inbox.items[0]!.links).toEqual([]);
  expect(w.notices).toEqual([]);
  expect(launched).toBe(false);
  expect(parseSetting("chief-leads", "false")).toMatchObject({ ok: true, value: { value: false } });
  expect(parseSetting("lead-model", "fable")).toMatchObject({ ok: true, value: { value: "fable" } });
  expect(AGENT_TUNABLE_SETTINGS).not.toContain("chief-leads");
  expect(AGENT_TUNABLE_SETTINGS).not.toContain("lead-model");
});

test("a socket claiming the chief cannot start a lead unless its process is under that chief", async () => {
  const w = world();
  const ask = { kind: "focus-groups", action: "lead-new", caller: "chief", group: "a", item: "i-1" } as const;
  const deps = {
    isChief: (id: string) => id === "chief",
    walk: async (pid: number) => ({ status: "verified" as const, session: { sessionId: pid === 1 ? "chief" : "other" } as SessionInfo }),
    edit: () => ({ kind: "focus-groups" }),
    fresh: (request: { caller: string; group: string; item: string }) => w.desk.start(request),
  };
  expect(await authorizeProjectEdit(ask, 2, deps)).toMatchObject({ kind: "focus-groups-error" });
  expect(await authorizeProjectEdit(ask, null, deps)).toMatchObject({ kind: "focus-groups-error" });
  expect(w.layout().groups[0]?.lead).toBeUndefined();
  expect(w.file.inbox.items[0]!.links).toEqual([]);
  expect(await authorizeProjectEdit(ask, 1, deps)).toMatchObject({ kind: "focus-groups", session: "s-1" });
});

test("a start that can't launch, refused before or failing before the launch, uses none of the allowance and says nothing started", async () => {
  const w = world();
  w.deps.model = () => "not a model";
  expect(await w.desk.start({ caller: "chief", group: "a", item: "i-1" })).toMatchObject({ kind: "focus-groups-error", error: expect.stringContaining("started nothing") });
  w.deps.model = () => "fable";
  w.deps.start = async () => { throw new NotLaunched("the folder check failed"); };
  expect(await w.desk.start({ caller: "chief", group: "a", item: "i-1" })).toMatchObject({ kind: "focus-groups-error", error: expect.stringContaining("started nothing") });
  expect(w.file.inbox.leadStarts).toEqual([]);
  expect(w.file.inbox.leadPending).toEqual([]);
  expect(w.notices).toEqual([]);
  w.deps.start = async (request) => { w.starts.push(request); return { sessionId: "s-1" }; };
  expect(await w.desk.start({ caller: "chief", group: "a", item: "i-1" })).toMatchObject({ kind: "focus-groups", session: "s-1" });
});

test("a lead that may have started blocks another start for that team across a restart", async () => {
  const w = world();
  w.deps.start = async () => ({ running: "a terminal" });
  expect(await w.desk.start({ caller: "chief", group: "a", item: "i-1" })).toMatchObject({ kind: "focus-groups-error" });
  expect(w.notices).toEqual(["A fresh lead started for a, but its session wasn't found."]);
  const restarted = new InboxFile("/virtual/inbox", { read: () => w.held.raw, write: (_path, text) => { w.held.raw = text; }, log: () => {}, now: () => w.clock.now });
  const next = new FreshLeads({ ...w.deps, file: restarted, readable: () => restarted.inbox });
  expect(await next.start({ caller: "chief", group: "a", item: "i-1" })).toMatchObject({ kind: "focus-groups-error", error: expect.stringContaining("previous lead start") });
  expect(restarted.inbox.leadPending).toEqual([{ group: "group:a", item: "i-1", at: 100_000_000 }]);
});

test("a team with no folder gets the chief's folder, or the one checkout its running sessions share, and else says how to set one", async () => {
  const w = world();
  const repo = join(w.folder, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "app"));
  const elsewhere = join(w.folder, "elsewhere");
  mkdirSync(elsewhere);
  w.setLayout({ ...w.layout(), groups: w.layout().groups.map(({ folder: _folder, ...group }) => group) });
  w.deps.memberFolders = () => [join(repo, "app"), elsewhere];
  expect(await w.desk.start({ caller: "chief", group: "a", item: "i-1" })).toMatchObject({ kind: "focus-groups-error", error: expect.stringContaining("teams folder") });
  expect(w.starts).toEqual([]);
  expect(w.file.inbox.leadStarts).toBeUndefined();
  w.deps.memberFolders = () => [join(repo, "app"), repo];
  expect(await w.desk.start({ caller: "chief", group: "a", item: "i-1" })).toMatchObject({ kind: "focus-groups", session: "s-1", folder: repo, done: expect.stringContaining(repo) });
  expect(w.starts[0]?.cwd).toBe(repo);

  // Set by the chief alone, proved at the socket as a lead is, and kept canonical.
  const link = join(w.folder, "link");
  symlinkSync(elsewhere, link);
  const edits: unknown[] = [];
  const deps = {
    isChief: (id: string) => id === "chief",
    walk: async (pid: number) => ({ status: "verified" as const, session: { sessionId: pid === 1 ? "chief" : "other" } as SessionInfo }),
    edit: (request: FocusGroupsRequest) => {
      const edited = editSidebarGroups(w.layout(), request as Parameters<typeof editSidebarGroups>[1], { newId: () => "group:new", headOf: (id) => id, isChief: (id) => id === "chief" });
      edits.push(edited);
      if (edited.ok) w.setLayout(edited.value);
      return edited.ok ? { kind: "focus-groups" } : { kind: "focus-groups-error", error: edited.error };
    },
    fresh: async () => ({ kind: "focus-groups" }),
  };
  const ask = (folder: string) => decodeFocusGroupsRequest({ kind: "focus-groups", action: "folder", group: "b", folder, caller: "chief" }) as FocusGroupsRequest;
  expect(await authorizeProjectEdit(ask(link), 2, deps)).toMatchObject({ kind: "focus-groups-error" });
  expect(edits).toEqual([]);
  expect(await authorizeProjectEdit(ask(join(w.folder, "missing")), 1, deps)).toMatchObject({ kind: "focus-groups-error" });
  expect(decodeFocusGroupsRequest({ kind: "focus-groups", action: "folder", group: "b", folder: "relative", caller: "chief" })).toHaveProperty("error");
  expect(await authorizeProjectEdit(ask(link), 1, deps)).toEqual({ kind: "focus-groups" });
  expect(w.layout().groups.find((group) => group.id === "group:b")?.folder).toBe(elsewhere);
});

test("a lead's brief and label stay one bounded first line, without bidi controls, whatever the team's name and goal hold", () => {
  const name = '\u202eevil"name'.padEnd(60, '"');
  const goal = '"'.repeat(200);
  for (const prompt of [PROJECT_TEAM_LEAD.brief(name, goal), PROJECT_TEAM_LEAD.brief(name)]) {
    expect(validateRuntimeControlMessage({ kind: "session-start", backend: "claude", cwd: "/tmp", prompt, label: PROJECT_TEAM_LEAD.label(name), wait: true }).ok).toBe(true);
    expect(prompt).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
  }
  expect(PROJECT_TEAM_LEAD.label(name)).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
});
