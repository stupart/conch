import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionBackend } from "../src/agent-adapter.ts";
import { PausedTeams, type PausedMember } from "../src/paused-teams.ts";
import { checkMemberStart, type MemberStartRecords } from "../src/team-member-start.ts";
import { authorizeTeamPause, chiefClosable, placeStarted, recordedMember, roomToStart, starterRecords, TeamPause, type LoadReading, type TeamPauseDeps, type TeamPauseMember } from "../src/team-pause.ts";
import type { SessionInfo } from "../src/sessions.ts";
import type { SidebarGroups } from "../src/sidebar-groups.ts";

const folders: string[] = [];
const databases: Database[] = [];
const app = { by: "app" } as const;
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/**
 * A team of two: a Claude lead the chief started and a Codex worker the lead started. Each one's conversation is recorded
 * where conch's Resume reads it (a Claude transcript, a Codex thread row), so a resume or fork runs the daemon's own
 * start check (team-member-start.ts), recorded membership, placement, chief and starter rules; the running sessions,
 * a running team's membership (by placement alone) and the closes are stand-ins.
 */
function world() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-team-pause-")));
  folders.push(folder);
  const work = join(folder, "work");
  const claudeDir = join(folder, "claude");
  const codexDir = join(folder, "codex");
  for (const dir of [work, join(claudeDir, "projects", "work"), codexDir]) mkdirSync(dir, { recursive: true });
  const threads = new Database(join(codexDir, "state_5.sqlite"), { create: true });
  databases.push(threads);
  threads.run("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, updated_at_ms INTEGER, archived INTEGER, source TEXT)");
  /** Where a conversation's own record says it runs. */
  const record = (conversation: string, backend: SessionBackend, cwd: string) => {
    if (backend === "codex") threads.run("INSERT OR REPLACE INTO threads VALUES (?, ?, ?, 1, 0, 'cli')", [conversation, cwd, conversation]);
    else writeFileSync(join(claudeDir, "projects", "work", `${conversation}.jsonl`), JSON.stringify({ type: "user", cwd, entrypoint: "cli", message: { role: "user", content: "start" } }) + "\n");
  };
  record("lead", "claude", work);
  record("worker", "codex", work);
  const records: MemberStartRecords = { account: async (one) => ({ configDir: one.backend === "codex" ? codexDir : claudeDir }), catalog: () => undefined };
  const store = new PausedTeams(join(folder, "paused-teams.json"));
  let layout: SidebarGroups = { v: 1, groups: [{ id: "group:a", name: "A", lead: "lead" }],
    placements: { worker: "group:a", lead: "group:a" }, rows: {}, sections: [] };
  const members = new Map<string, TeamPauseMember>([
    ["worker", { saved: { sessionId: "worker", conversationId: "worker", backend: "codex", cwd: work, label: "Worker", startedBy: "lead" }, status: "working" }],
    ["lead", { saved: { sessionId: "lead", conversationId: "lead", backend: "claude", cwd: work, label: "Lead", startedBy: "chief", lead: true }, status: "waiting" }],
  ]);
  const starts: string[] = [];
  // conch's record of who started whom (agent-close.ts): the chief started the lead, the lead its worker.
  const started = { v: 1 as const, started: [{ sessionId: "lead", by: "chief", at: 0 }, { sessionId: "worker", by: "lead", at: 0 }] };
  const running = (id: string) => id === "chief" || members.has(id);
  let restored: Array<{ sessionId: string; by: string }> = [];
  let scheduled: (() => void) | undefined;
  // The clock a resume waits on, and the agents' load as the ledger's looks saw it: under budget unless a test says.
  let clock = 1;
  let load: (now: number) => LoadReading | undefined = (now) => ({ at: now, level: "green" });
  const deps: TeamPauseDeps = {
    store, layout: () => layout,
    members: async (group) => [...members.values()].filter((member) => layout.placements[member.saved.sessionId] === group),
    // As the daemon finds one: by its session id, or a session now running the recorded member's conversation.
    member: async (group, id) => {
      const saved = store.get(group)?.members.find((one) => one.sessionId === id);
      const member = members.get(id) ?? (saved ? [...members.values()].find((one) => one.saved.conversationId === saved.conversationId && one.saved.backend === saved.backend) : undefined);
      return member ? { ...member, belongs: layout.placements[member.saved.sessionId] === group } : undefined;
    },
    eligible: (group, member) => store.get(group) ? recordedMember(layout, group, member.sessionId) : layout.placements[member.sessionId] === group,
    close: async (_group, id) => { members.delete(id); return { closed: true }; },
    chiefClosable: (chief, group) => chiefClosable(chief, layout.groups.find((one) => one.id === group)?.lead,
      [{ sessionId: "chief", label: "Chief" }, ...[...members.values()].map((member) => ({ sessionId: member.saved.sessionId, label: member.saved.label }))], started),
    mark: (group, state) => { layout = { ...layout, groups: layout.groups.map((one) => {
      if (one.id !== group) return one;
      const { paused: _paused, pausedMembers: _members, pausedClosed: _closed, ...rest } = one;
      return { ...rest, ...(state.paused ? { paused: true as const } : {}), ...(state.members?.length ? { pausedMembers: state.members } : {}),
        ...(state.closed?.length ? { pausedClosed: state.closed } : {}) };
    }) }; },
    start: async (member, fork) => {
      starts.push(member.sessionId);
      const checked = await checkMemberStart(member, records, fork);
      return checked.ok ? { sessionId: `new-${member.sessionId}` } : { error: checked.error };
    },
    check: async (member) => { const checked = await checkMemberStart(member, records); return checked.ok ? undefined : checked.error; },
    place: (group, original, id, lead) => {
      layout = placeStarted(layout, group, original, id, lead);
      members.set(id, { saved: { ...original, sessionId: id }, status: "waiting" });
    },
    restoreStarters: (_group, mapping, saved, fork) => {
      restored = starterRecords(saved, mapping, fork, (id) => started.started.find((one) => one.sessionId === id)?.by, running);
    },
    newTeam: (name) => { layout.groups.push({ id: "group:fork", name }); return { id: "group:fork" }; },
    changed: () => {}, now: () => clock,
    load: () => load(clock), wait: async (ms) => { clock += ms; },
    schedule: (_ms, run) => { scheduled = run; return () => { scheduled = undefined; }; },
  };
  return { folder, work, record, store, deps, members, started, starts, setLoad: (reading: typeof load) => { load = reading; }, restored: () => restored, layout: () => layout,
    setLayout: (next: SidebarGroups) => { layout = next; }, schedule: () => scheduled, desk: new TeamPause(deps) };
}

test("pause records all live members before closing an idle one and leaves a working member", async () => {
  const w = world();
  const result = await w.desk.handle({ action: "pause", group: "A", whenIdle: true }, app);
  expect(result).toMatchObject({ kind: "focus-groups", closed: ["lead"], waiting: [{ id: "worker" }], whenIdle: true });
  expect(w.store.get("group:a")?.members.map((member) => member.sessionId)).toEqual(["worker", "lead"]);
  expect(w.layout().groups[0]?.paused).toBeUndefined();
  expect([...w.members.keys()]).toEqual(["worker"]);
  expect(w.schedule()).toBeDefined();
  // Resume cancels the pending idle close, and starts only the member that actually stopped.
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", planned: 1 });
  expect(w.schedule()).toBeUndefined();
  expect(w.starts).toEqual(["lead"]);
  expect(w.members.has("worker")).toBe(true);
  expect(w.store.get("group:a")).toBeUndefined();
});

test("a proved chief needs the setting and a verified open item to resume; a different session cannot pause", async () => {
  const w = world();
  let enabled = false;
  const deps = {
    appRefusal: async () => "not the app",
    walk: async (pid: number) => ({ status: "verified" as const, session: { sessionId: pid === 1 ? "chief" : "other" } as SessionInfo }),
    isChief: (id: string) => id === "chief", enabled: () => enabled,
    readable: () => ({ v: 1 as const, items: [{ id: "i-open", text: "test words", at: 1, source: "terminal" as const,
      status: "new" as const, links: [], deliveries: [] }] }),
    handle: (request: Parameters<TeamPause["handle"]>[0], caller: Parameters<TeamPause["handle"]>[1]) => w.desk.handle(request, caller),
  };
  const peer = { pid: 1, version: 1, image: "test" };
  expect(await authorizeTeamPause({ action: "pause", group: "A", caller: "chief" }, peer, () => 2, deps)).toMatchObject({ kind: "focus-groups-error" });
  expect(await authorizeTeamPause({ action: "resume", group: "A", caller: "chief", item: "i-open" }, peer, () => 1, deps)).toMatchObject({ kind: "focus-groups-error" });
  enabled = true;
  expect(await authorizeTeamPause({ action: "resume", group: "A", caller: "chief" }, peer, () => 1, deps)).toMatchObject({ kind: "focus-groups-error" });
  expect(w.store.get("group:a")).toBeUndefined();
  expect(w.members.size).toBe(2);
});

test("waiting to pause closes the remaining member only after it becomes idle", async () => {
  const w = world();
  await w.desk.handle({ action: "pause", group: "A", whenIdle: true }, app);
  w.members.get("worker")!.status = "waiting";
  w.schedule()?.();
  for (let i = 0; i < 20 && !w.layout().groups[0]?.paused; i++) await Bun.sleep(1);
  expect(w.layout().groups[0]?.paused).toBe(true);
  expect(w.members.size).toBe(0);
  expect(w.store.get("group:a")?.members.map((member) => member.sessionId)).toEqual(["worker", "lead"]);
});

test("a member whose current state cannot be read stays open and prevents a completed pause", async () => {
  const w = world();
  w.members.get("worker")!.status = "unknown";
  const result = await w.desk.handle({ action: "pause", group: "A" }, app);
  expect(result).toMatchObject({ kind: "focus-groups", closed: ["lead"], waiting: [{ id: "worker" }] });
  expect(w.members.has("worker")).toBe(true);
  expect(w.layout().groups[0]?.paused).toBeUndefined();
});

test("a resume racing the first close cancels the waiter installed by that pause", async () => {
  const w = world();
  let entered!: () => void;
  let release!: () => void;
  const closing = new Promise<void>((resolve) => { entered = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  w.deps.close = async (_group, id) => { entered(); await released; w.members.delete(id); return { closed: true }; };
  const pause = w.desk.handle({ action: "pause", group: "A", whenIdle: true }, app);
  await closing;
  const resume = w.desk.handle({ action: "resume", group: "A" }, app);
  release();
  await pause;
  expect(await resume).toMatchObject({ kind: "focus-groups", planned: 1 });
  expect(w.schedule()).toBeUndefined();
  expect(w.members.has("worker")).toBe(true);
});

test("resume keeps the snapshot while a member may still be running but cannot be checked", async () => {
  const w = world();
  w.store.put({ group: "group:a", members: [...w.members.values()].map((member) => member.saved) });
  w.deps.mark("group:a", { paused: true, members: ["worker", "lead"], closed: ["worker", "lead"] });
  w.members.get("worker")!.status = "unknown";
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups-error" });
  expect(w.store.get("group:a")?.members).toHaveLength(2);
  expect(w.starts).toEqual([]);
});

test("resume starts the lead first, reports a member whose conversation's folder is gone, and clears the snapshot", async () => {
  const w = world();
  const gone = join(w.folder, "deleted");
  w.record("worker", "codex", gone);
  const worker: PausedMember = { ...w.members.get("worker")!.saved, cwd: gone };
  const lead = w.members.get("lead")!.saved;
  w.store.put({ group: "group:a", members: [worker, lead] });
  w.deps.mark("group:a", { paused: true, members: ["worker", "lead"], closed: ["worker", "lead"] });
  w.members.clear();
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", planned: 2,
    started: [{ from: "lead", session: "new-lead" }], reported: [{ id: "worker" }] });
  expect(w.starts).toEqual(["lead", "worker"]);
  expect(w.layout().groups[0]?.lead).toBe("new-lead");
  expect(w.restored()).toEqual([{ sessionId: "new-lead", by: "chief" }]);
  expect(w.store.get("group:a")).toBeUndefined();
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups-error" });
});

test("a worktree member prevents a fork unless a fresh worktree was requested", async () => {
  const w = world();
  w.members.get("worker")!.saved.worktree = "/repo/.worktrees/worker";
  expect(await w.desk.handle({ action: "fork", group: "A", name: "New" }, app)).toMatchObject({ kind: "focus-groups-error" });
  expect(w.layout().groups.map((group) => group.id)).toEqual(["group:a"]);
  expect(w.starts).toEqual([]);
});

test("resume starts only the sessions the pause recorded in the layout, whatever the snapshot file lists", async () => {
  const w = world();
  const lead = w.members.get("lead")!.saved;
  const added: PausedMember = { sessionId: "intruder", conversationId: "intruder", backend: "claude", cwd: w.folder, label: "Added later" };
  w.store.put({ group: "group:a", members: [lead, added] });
  w.deps.mark("group:a", { paused: true, members: ["lead"], closed: ["lead"] });
  w.members.clear();
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups",
    started: [{ from: "lead", session: "new-lead" }], reported: [{ id: "intruder" }] });
  expect(w.starts).toEqual(["lead"]);
});

test("a team marked paused with no snapshot resumes to an ordinary team with nothing started, and can pause again", async () => {
  const w = world();
  w.deps.mark("group:a", { paused: true, members: ["worker", "lead"] });
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", planned: 0, started: [] });
  expect(w.starts).toEqual([]);
  expect(w.layout().groups[0]).toEqual({ id: "group:a", name: "A", lead: "lead" });
  expect(await w.desk.handle({ action: "pause", group: "A" }, app)).toMatchObject({ kind: "focus-groups", closed: ["lead"] });
});

test("the chief's pause closes only what it or the lead it started started; the app's pause closes the rest", async () => {
  const w = world();
  w.members.get("worker")!.status = "waiting";
  // The user's own session, placed in the team by anyone: not the chief's to close.
  w.members.set("own", { saved: { sessionId: "own", conversationId: "own", backend: "claude", cwd: w.folder, label: "Own" }, status: "waiting" });
  w.layout().placements.own = "group:a";
  const chief = await w.desk.handle({ action: "pause", group: "A" }, { by: "chief", session: "chief" });
  expect(chief).toMatchObject({ kind: "focus-groups", closed: ["worker", "lead"], waiting: [{ id: "own" }] });
  expect([...w.members.keys()]).toEqual(["own"]);
  expect(w.layout().groups[0]?.paused).toBeUndefined();
  expect(w.store.get("group:a")?.members.map((member) => member.sessionId)).toEqual(["worker", "lead", "own"]);
  expect(await w.desk.handle({ action: "pause", group: "A" }, app)).toMatchObject({ kind: "focus-groups", closed: ["own"], waiting: [] });
  expect(w.members.size).toBe(0);
  expect(w.layout().groups[0]?.paused).toBe(true);
});


test("a fork's starter records point only at the fork's own sessions, a resume's at the starter still running", () => {
  const member = (sessionId: string, startedBy: string): PausedMember => ({ sessionId, conversationId: sessionId, backend: "claude", label: sessionId, startedBy });
  const members = [member("lead", "chief"), member("worker", "lead"), member("helper", "chief")];
  const known = (id: string) => ({ lead: "chief", worker: "lead", helper: "chief" } as Record<string, string>)[id];
  const running = (id: string) => id === "chief" || id === "lead";
  const forked = new Map([["lead", "fork-lead"], ["worker", "fork-worker"], ["helper", "fork-helper"]]);
  expect(starterRecords(members, forked, true, known, running)).toEqual([{ sessionId: "fork-worker", by: "fork-lead" }]);
  expect(starterRecords(members, new Map([["worker", "worker"], ["helper", "helper"]]), false, known, running))
    .toEqual([{ sessionId: "worker", by: "lead" }, { sessionId: "helper", by: "chief" }]);
});

test("a lead cleared while its team was paused comes back as an ordinary member", async () => {
  const w = world();
  w.store.put({ group: "group:a", members: [w.members.get("lead")!.saved, w.members.get("worker")!.saved] });
  w.deps.mark("group:a", { paused: true, members: ["lead", "worker"], closed: ["lead", "worker"] });
  w.members.clear();
  const { lead: _cleared, ...team } = w.layout().groups[0]!;
  w.layout().groups[0] = team;
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", reported: [] });
  expect(w.starts).toEqual(["lead", "worker"]);
  expect(w.layout().groups[0]?.lead).toBeUndefined();
  expect(w.layout().placements["new-lead"]).toBe("group:a");
});

test("a pause's preview says which members it would close and which mid-turn ones it would leave, and changes nothing", async () => {
  const w = world();
  expect(await w.desk.handle({ action: "pause", group: "A", preview: true }, app)).toMatchObject({ kind: "focus-groups",
    close: [{ id: "lead", label: "Lead" }], leave: [{ id: "worker", label: "Worker" }] });
  expect(w.store.get("group:a")).toBeUndefined();
  expect([...w.members.keys()]).toEqual(["worker", "lead"]);
});

test("a pause the snapshot store refuses at its limit says which limit, and leaves the team as it was", async () => {
  const w = world();
  for (let i = 0; i < 20; i++) w.store.put({ group: `group:g${i}`, members: [] });
  expect(await w.desk.handle({ action: "pause", group: "A" }, app)).toMatchObject({ kind: "focus-groups-error", code: "too-many-teams" });
  expect(w.layout().groups[0]).toEqual({ id: "group:a", name: "A", lead: "lead" });
  expect([...w.members.keys()]).toEqual(["worker", "lead"]);
});

test("a resume starts only what the pause closed, not a session it left running that the user closed since", async () => {
  const w = world();
  w.members.get("worker")!.status = "waiting";
  w.members.set("own", { saved: { sessionId: "own", conversationId: "own", backend: "claude", cwd: w.work, label: "Own" }, status: "waiting" });
  w.record("own", "claude", w.work);
  w.layout().placements.own = "group:a";
  const chief = { by: "chief", session: "chief" } as const;
  expect(await w.desk.handle({ action: "pause", group: "A" }, chief)).toMatchObject({ closed: ["worker", "lead"], waiting: [{ id: "own" }] });
  w.members.delete("own");
  expect(await w.desk.handle({ action: "resume", group: "A" }, chief)).toMatchObject({ kind: "focus-groups", planned: 2, reported: [{ id: "own" }] });
  expect(w.starts).toEqual(["lead", "worker"]);
  expect(w.members.has("own")).toBe(false);
});

test("a layout an older conch saved over refuses the chief's resume and keeps the snapshot; the app takes the members back", async () => {
  const w = world();
  w.members.get("worker")!.status = "waiting";
  expect(await w.desk.handle({ action: "pause", group: "A" }, app)).toMatchObject({ closed: ["worker", "lead"] });
  // An older daemon's save keeps neither the pause nor its record of the members.
  w.layout().groups[0] = { id: "group:a", name: "A", lead: "lead" };
  expect(await w.desk.handle({ action: "resume", group: "A" }, { by: "chief", session: "chief" })).toMatchObject({ kind: "focus-groups-error" });
  expect(w.starts).toEqual([]);
  expect(w.store.get("group:a")?.members).toHaveLength(2);
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", planned: 2,
    started: [{ from: "lead", session: "new-lead" }, { from: "worker", session: "new-worker" }], reported: [] });
  expect(w.store.get("group:a")).toBeUndefined();
});

test("a resume that starts nothing because its members fail their checks keeps the team paused and its snapshot", async () => {
  const w = world();
  w.members.get("worker")!.status = "waiting";
  await w.desk.handle({ action: "pause", group: "A" }, app);
  const gone = join(w.folder, "deleted");
  w.record("lead", "claude", gone);
  w.record("worker", "codex", gone);
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", started: [],
    reported: [{ id: "lead" }, { id: "worker" }] });
  expect(w.store.get("group:a")?.members).toHaveLength(2);
  expect(w.layout().groups[0]?.paused).toBe(true);
});

test("a chief's pause that could close none of the team's members is refused, naming them, and changes nothing", async () => {
  const w = world();
  // Neither the lead nor its worker was started by the chief.
  w.started.started.length = 0;
  expect(await w.desk.handle({ action: "pause", group: "A" }, { by: "chief", session: "chief" })).toMatchObject({ kind: "focus-groups-error",
    notClosable: [{ id: "worker" }, { id: "lead" }] });
  expect(w.store.get("group:a")).toBeUndefined();
  expect(w.layout().groups[0]).toEqual({ id: "group:a", name: "A", lead: "lead" });
  expect(w.members.size).toBe(2);
});

test("a start waits for room under the agents' load budget, and near it for a look that has counted the last start", () => {
  expect(roomToStart(undefined, undefined)).toBe(false);
  expect(roomToStart({ at: 10, level: "red" }, undefined)).toBe(false);
  expect(roomToStart({ at: 10, level: "green" }, 20)).toBe(true);
  expect(roomToStart({ at: 10, level: "yellow" }, undefined)).toBe(true);
  expect(roomToStart({ at: 10, level: "yellow" }, 20)).toBe(false);
  expect(roomToStart({ at: 30, level: "yellow" }, 20)).toBe(true);
});

test("a resume with no room under the load budget leaves its members in the snapshot, and the next resume starts them", async () => {
  const w = world();
  w.members.get("worker")!.status = "waiting";
  await w.desk.handle({ action: "pause", group: "A" }, app);
  w.setLoad((now) => ({ at: now, level: "red" }));
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", remaining: 2,
    started: [], reported: [{ id: "lead" }, { id: "worker" }] });
  expect(w.starts).toEqual([]);
  expect(w.store.get("group:a")?.members).toHaveLength(2);
  // Room for one start: the second waits for a look after it, which never comes, and is left for the next resume.
  w.setLoad(() => ({ at: 1, level: "yellow" }));
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ remaining: 1,
    started: [{ from: "lead", session: "new-lead" }], reported: [{ id: "worker" }] });
  expect(w.layout().groups[0]?.paused).toBeUndefined();
  w.setLoad((now) => ({ at: now, level: "green" }));
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups",
    started: [{ from: "lead", session: "new-lead" }, { from: "worker", session: "new-worker" }], reported: [] });
  expect(w.starts).toEqual(["lead", "worker"]);
  expect(w.store.get("group:a")).toBeUndefined();
});

test("the chief's resume starts at most eight sessions a call and its next resume continues; the app's isn't capped", async () => {
  const team = () => {
    const w = world();
    w.members.get("worker")!.status = "waiting";
    for (let i = 1; i <= 8; i++) {
      w.members.set(`w${i}`, { saved: { sessionId: `w${i}`, conversationId: `w${i}`, backend: "claude", cwd: w.work, label: `W${i}` }, status: "waiting" });
      w.record(`w${i}`, "claude", w.work);
      w.layout().placements[`w${i}`] = "group:a";
    }
    return w;
  };
  const chief = { by: "chief", session: "chief" } as const;
  const byChief = team();
  await byChief.desk.handle({ action: "pause", group: "A" }, app);
  expect(await byChief.desk.handle({ action: "resume", group: "A" }, chief)).toMatchObject({ kind: "focus-groups", remaining: 2 });
  expect(byChief.starts).toHaveLength(8);
  expect(byChief.store.get("group:a")?.members).toHaveLength(10);
  expect(await byChief.desk.handle({ action: "resume", group: "A" }, chief)).toMatchObject({ kind: "focus-groups", reported: [] });
  expect(byChief.starts).toHaveLength(10);
  expect(byChief.store.get("group:a")).toBeUndefined();
  const byApp = team();
  await byApp.desk.handle({ action: "pause", group: "A" }, app);
  expect(await byApp.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", reported: [] });
  expect(byApp.starts).toHaveLength(10);
});

/** The world's team A with team B under it, led by a session A's lead started, and (with `sibling`) team C beside B. */
function nested(sibling = false) {
  const w = world();
  w.record("sublead", "claude", w.work);
  w.setLayout({ ...w.layout(), groups: [...w.layout().groups, { id: "group:b", name: "B", lead: "sublead", parent: "group:a" },
    ...(sibling ? [{ id: "group:c", name: "C", lead: "clead", parent: "group:a" }] : [])], placements: { ...w.layout().placements, sublead: "group:b" } });
  w.members.set("sublead", { saved: { sessionId: "sublead", conversationId: "sublead", backend: "claude", cwd: w.work, label: "Sublead", startedBy: "lead", lead: true }, status: "waiting" });
  w.started.started.push({ sessionId: "sublead", by: "lead", at: 0 });
  return w;
}

test("pausing a team pauses the teams under it, each on its own; resuming starts them again, each parent's lead first", async () => {
  const w = nested();
  w.members.get("worker")!.status = "waiting";
  expect(await w.desk.handle({ action: "pause", group: "A" }, app)).toMatchObject({ kind: "focus-groups", closed: ["worker", "lead", "sublead"],
    teams: [{ group: "group:a", closed: ["worker", "lead"] }, { group: "group:b", closed: ["sublead"] }] });
  expect(w.layout().groups.map((group) => [group.id, group.paused ?? false])).toEqual([["group:a", true], ["group:b", true]]);
  expect(w.store.get("group:b")?.members.map((member) => member.sessionId)).toEqual(["sublead"]);
  expect(w.members.size).toBe(0);
  expect(await w.desk.handle({ action: "resume", group: "A" }, app)).toMatchObject({ kind: "focus-groups", planned: 3 });
  expect(w.starts).toEqual(["lead", "worker", "sublead"]);
  expect(w.layout().groups.map((group) => [group.id, group.paused ?? false, group.lead])).toEqual([["group:a", false, "new-lead"], ["group:b", false, "new-sublead"]]);
  expect([w.store.get("group:a"), w.store.get("group:b")]).toEqual([undefined, undefined]);
});

test("a lead pauses and resumes the teams under its own as the chief does, never its own team or one beside it", async () => {
  const w = nested(true);
  const sessions = ["chief", "lead", "sublead", "clead"];
  const deps = {
    appRefusal: async () => "not the app",
    walk: async (pid: number) => ({ status: "verified" as const, session: { sessionId: sessions[pid - 1]! } as SessionInfo }),
    isChief: (id: string) => id === "chief", enabled: () => true, layout: () => w.layout(),
    readable: () => ({ v: 1 as const, items: [{ id: "i-open", text: "test words", at: 1, source: "terminal" as const, status: "new" as const, links: [], deliveries: [] }] }),
    handle: (request: Parameters<TeamPause["handle"]>[0], caller: Parameters<TeamPause["handle"]>[1]) => w.desk.handle(request, caller),
  };
  const peer = { pid: 1, version: 1, image: "test" };
  const from = (who: string) => () => sessions.indexOf(who) + 1;
  for (const [who, group] of [["sublead", "B"], ["clead", "B"], ["lead", "A"], ["sublead", "C"]] as const) {
    expect(await authorizeTeamPause({ action: "pause", group, caller: who }, peer, from(who), deps)).toMatchObject({ kind: "focus-groups-error" });
  }
  expect(w.members.has("sublead")).toBe(true);
  expect(w.store.get("group:b")).toBeUndefined();
  expect(await authorizeTeamPause({ action: "pause", group: "B", caller: "lead" }, peer, from("lead"), deps)).toMatchObject({ kind: "focus-groups", closed: ["sublead"] });
  expect(w.layout().groups.find((group) => group.id === "group:b")?.paused).toBe(true);
  expect(await authorizeTeamPause({ action: "resume", group: "B", caller: "lead", item: "i-open" }, peer, from("lead"), deps)).toMatchObject({ kind: "focus-groups", planned: 1 });
  expect(w.starts).toEqual(["sublead"]);
});

test("a fork of a team copies the teams under it, under the copy, each member forked into its own team's copy", async () => {
  const w = nested();
  let made = 0;
  w.deps.newTeam = (name, parent) => {
    const id = `group:copy-${++made}`;
    w.setLayout({ ...w.layout(), groups: [...w.layout().groups, { id, name, ...(parent ? { parent } : {}) }] });
    return { id };
  };
  expect(await w.desk.handle({ action: "fork", group: "A", name: "A again" }, app)).toMatchObject({ kind: "focus-groups", group: "group:copy-1", planned: 3, reported: [] });
  expect(w.layout().groups.slice(2)).toEqual([{ id: "group:copy-1", name: "A again" }, { id: "group:copy-2", name: "B copy", parent: "group:copy-1" }]);
  expect(Object.entries(w.layout().placements).filter(([, group]) => group.startsWith("group:copy")).sort()).toEqual([
    ["new-lead", "group:copy-1"], ["new-sublead", "group:copy-2"], ["new-worker", "group:copy-1"],
  ]);
});
