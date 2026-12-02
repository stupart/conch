import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeTeamRequest,
  MEMBER_GONE_MS,
  TeamDesk,
  teamBriefPath,
  teamDeskPaths,
  type TeamCaller,
  type TeamDeskDependencies,
  type TeamReply,
  type TeamRequest,
  type TeamStartOutcome,
  type TeamStartRequest,
  type TeamsReply,
} from "../src/team-desk.ts";
import { isMacAppOnlyRequest } from "../src/phone-bridge.ts";
import { applyRuntimeControlMessage } from "../src/control-server.ts";
import { validateRuntimeControlMessage, type RuntimeControlMessage } from "../src/settings.ts";
import { STARTER_TEAM_TYPES, type TeamType } from "../src/teams.ts";
import { agentMayFill, planProjectTeam, placeProjectMember, projectTeam, UNPLACED_STARTER } from "../src/project-teams.ts";
import { EMPTY_SIDEBAR_GROUPS, type SidebarGroups } from "../src/sidebar-groups.ts";
import { peerProofNotice, setPeerProofUnavailable } from "../src/socket-ownership.ts";

// 2026-11-12, Tyler: "… and then i can spin up or pass tasks to team types." The daemon's desk, with the daemon's own
// start, delivery and caller lookup faked: nothing here starts a session or touches a running conch.

/** conch's Mac app's process, under no session. */
const MAC_APP = 4_000_000;

interface World {
  /** `handle`'s connection is from the process the body names (`callerPid`), else the Mac app, unless a test names one. */
  desk: Omit<TeamDesk, "handle"> & { handle(request: TeamRequest, peer?: number | null): Promise<TeamReply> };
  deps: TeamDeskDependencies;
  dir: string;
  starts: TeamStartRequest[];
  delivered: Array<{ sessionId: string; text: string; from?: string }>;
  statuses: Map<string, "working" | "waiting" | "needs">;
  callers: Map<number, TeamCaller | null | { unverified: string }>;
  clock: { now: number };
  logs: string[];
}

function world(overrides: Partial<TeamDeskDependencies> & { outcome?: (request: TeamStartRequest, n: number) => TeamStartOutcome | Promise<TeamStartOutcome> } = {}, dir = mkdtempSync(join(tmpdir(), "conch-teams-"))): World {
  const starts: TeamStartRequest[] = [];
  const delivered: World["delivered"] = [];
  const statuses = new Map<string, "working" | "waiting" | "needs">();
  const callers = new Map<number, TeamCaller | null | { unverified: string }>();
  const clock = { now: 1_000_000 };
  const logs: string[] = [];
  const { outcome, ...rest } = overrides;
  const deps: TeamDeskDependencies = {
    ...teamDeskPaths(dir),
    now: () => clock.now,
    log: (line) => logs.push(line),
    async start(request) {
      starts.push(request);
      const result = await (outcome ?? ((_r, n) => ({ sessionId: `s-${n}` })))(request, starts.length);
      if ("sessionId" in result) statuses.set(result.sessionId, "working");
      return result;
    },
    folderTrusted: () => true,
    isFolder: (path) => path.startsWith("/work"),
    sessionStatus: (id) => statuses.get(id),
    callerOf: async (pid) => callers.has(pid) ? callers.get(pid)! : null,
    appRefusal: (peer) => peer.pid === MAC_APP ? undefined : "not conch's Mac app",
    async deliverFromUser(sessionId, text) {
      delivered.push({ sessionId, text });
      return { delivered: true };
    },
    signIns: () => [{ id: "abc-1", label: "Work Max", addedAt: 1 }],
    changed: () => {},
    ...rest,
  };
  const desk = new TeamDesk(deps);
  const handle = desk.handle.bind(desk);
  const connected = Object.assign(desk, {
    handle: (request: TeamRequest, peer: number | null = ("callerPid" in request ? request.callerPid : undefined) ?? MAC_APP) =>
      handle(request, peer === null ? null : { pid: peer, version: 1, image: "e2c0" }),
  });
  return { desk: connected, deps, dir, starts, delivered, statuses, callers, clock, logs };
}

const list = async (w: World) => (await w.desk.handle({ kind: "teams" })) as TeamsReply;

async function startBuildReview(w: World, extra: Record<string, unknown> = {}) {
  const reply = await w.desk.handle({ kind: "team-start", type: "build-review", task: "Add a dark mode to Settings", cwd: "/work/app", ...extra });
  await w.desk.settled();
  return reply;
}

test("with no app to tell, conch team in a Terminal keeps an agent's rights; a request that speaks as the app is refused with why", async () => {
  const noApp = "this daemon can't tell the app from other programs";
  const w = world({ appRefusal: () => noApp });
  const cli = 444;
  // conch's CLI names its caller: a process in no session, with an agent's rights.
  expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Build", cwd: "/work/app", callerPid: cli }, cli)).toMatchObject({ kind: "team-started" });
  await w.desk.settled();
  expect(w.starts.length).toBeGreaterThan(0);
  expect(await w.desk.handle({ kind: "team-task", team: "build-review-1", task: "Next", callerPid: cli }, cli)).toMatchObject({ code: "refused", error: expect.not.stringContaining(noApp) });
  // The Mac app names none: from a process that isn't it, nothing is started and the reply says why.
  const asApp: TeamRequest[] = [
    { kind: "team-types-restore" },
    { kind: "team-start", type: "build-review", task: "Build", cwd: "/work/app" },
    { kind: "team-task", team: "build-review-1", task: "Next" },
    { kind: "team-end", team: "build-review-1" },
  ];
  const starts = w.starts.length;
  for (const request of asApp) expect(await w.desk.handle(request, cli)).toEqual({ kind: "team-error", code: "refused", error: noApp });
  expect(w.starts.length).toBe(starts);
  // What else went wrong is said as it is.
  w.callers.set(555, { unverified: "pid 555 runs 2 sessions" });
  expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Build", cwd: "/work/app" }, 555)).toMatchObject({
    code: "refused", error: expect.stringContaining("pid 555 runs 2 sessions"),
  });
});

test("while this Mac's kernel can't say who is asking, the Mac app's start is refused, saying so, and nothing starts", async () => {
  const w = world();
  setPeerProofUnavailable("proc_pidinfo didn't answer");
  try {
    const reply = await w.desk.handle({ kind: "team-start", type: "build-review", task: "Build", cwd: "/work/app" }, MAC_APP);
    expect(reply).toMatchObject({ kind: "team-error", code: "refused" });
    // It names what stopped, what still works and what to do (socket-ownership.ts `peerProofNotice`).
    const notice = peerProofNotice();
    for (const fact of [...notice.stopped, ...notice.works, notice.action]) expect(reply.kind === "team-error" ? reply.error : "").toContain(fact);
    expect(w.starts).toEqual([]);
  } finally { setPeerProofUnavailable(undefined); }
});

describe("a team's members are their lead's to close", () => {
  test("a member starts under the member it reports to, and a lead under the agent that asked for the team", async () => {
    const w = world();
    w.callers.set(700, { sessionId: "s-chief", label: "Chief" });
    const custom = structuredClone(STARTER_TEAM_TYPES[0]!);
    custom.roles[2] = { ...custom.roles[2]!, atStart: true };
    await w.desk.handle({ kind: "team-type-save", type: custom, previousId: "build-review" });
    await startBuildReview(w, { callerPid: 700, fromAgent: true });
    expect(w.starts.map((start) => start.startedBy)).toEqual(["s-chief", "s-1"]);
  });
});

describe("team types: Settings › Teams' list, edits, copies and the starters", () => {
  test("a fresh conch lists its starter types, every agent's choices and the sign-ins, labels and ids only", async () => {
    const w = world();
    const reply = await list(w);
    expect(reply.kind).toBe("teams");
    expect(reply.types.map((type) => type.id)).toEqual(STARTER_TEAM_TYPES.map((type) => type.id));
    expect(reply.running).toEqual([]);
    expect(reply.missingStarters).toBe(0);
    expect(reply.agents.claude.efforts).toContain("xhigh");
    expect(reply.agents.codex.permissions).toEqual(["read-only", "workspace-write", "danger-full-access"]);
    expect(reply.signIns).toEqual([{ id: "abc-1", label: "Work Max" }]);
    // Nothing is written until something changes.
    expect(existsSync(w.deps.typesPath)).toBe(false);
  });

  test("a new type gets an id of its own; an edit names the type it was loaded as and replaces it, renamed or not", async () => {
    const w = world();
    const mine: TeamType = { ...structuredClone(STARTER_TEAM_TYPES[0]!), name: "Build + review" };
    const added = await w.desk.handle({ kind: "team-type-save", type: { ...mine, id: undefined } }) as TeamsReply;
    expect(added.saved).toBe("build-review-2");
    const edited = await w.desk.handle({ kind: "team-type-save", type: { ...mine, id: "small-team", name: "Small team" }, previousId: "build-review-2" }) as TeamsReply;
    expect(edited.saved).toBe("small-team");
    expect(edited.types.map((type) => type.id)).toEqual(["build-review", "research-spec-build", "design-crit", "lead", "small-team"]);
    // Kept, and read back by the next daemon.
    expect(JSON.parse(readFileSync(w.deps.typesPath, "utf8")).types.at(-1).name).toBe("Small team");
    expect((await list(world({}, w.dir))).types.find((type) => type.id === "small-team")?.name).toBe("Small team");
    // Renaming onto another's id, or saving over one that has gone, is refused.
    expect(await w.desk.handle({ kind: "team-type-save", type: { ...mine, id: "design-crit" }, previousId: "small-team" })).toMatchObject({
      kind: "team-error", code: "invalid", field: "id",
    });
    expect(await w.desk.handle({ kind: "team-type-save", type: mine, previousId: "gone" })).toMatchObject({ kind: "team-error", code: "refused" });
  });

  test("an invalid type is refused with the field to show it at", async () => {
    const w = world();
    const broken = structuredClone(STARTER_TEAM_TYPES[0]!);
    broken.roles[1]!.reportsTo = "nobody";
    expect(await w.desk.handle({ kind: "team-type-save", type: broken, previousId: "build-review" })).toEqual({
      kind: "team-error", code: "invalid", error: `Builder reports to "nobody", which isn't a role here`, field: "roles.1.reportsTo",
    });
  });

  test("duplicate lands beside the original as a copy; delete and the starters come back on asking", async () => {
    const w = world();
    const copied = await w.desk.handle({ kind: "team-type-duplicate", id: "design-crit" }) as TeamsReply;
    expect(copied.saved).toBe("design-crit-loop-copy");
    expect(copied.types.find((type) => type.id === copied.saved)!.name).toBe("Design crit loop copy");
    const again = await w.desk.handle({ kind: "team-type-duplicate", id: "design-crit" }) as TeamsReply;
    expect(again.types.find((type) => type.id === again.saved)!.name).toBe("Design crit loop copy 2");
    const gone = await w.desk.handle({ kind: "team-type-delete", id: "build-review" }) as TeamsReply;
    expect(gone.missingStarters).toBe(1);
    const back = await w.desk.handle({ kind: "team-types-restore" }) as TeamsReply;
    expect(back.missingStarters).toBe(0);
    expect(back.types.at(-1)!.id).toBe("build-review");
  });
});

describe("starting a team on a task", () => {
  test("the fresh lead template is started through the chief's gated path, and its session is a team member", async () => {
    const w = world();
    w.callers.set(999, { sessionId: "other", label: "Other" });
    expect(await w.desk.handle({ kind: "team-start", type: "lead", task: "Ship it", cwd: "/work/app", callerPid: 999, fromAgent: true })).toMatchObject({ kind: "team-error", code: "refused" });
    w.desk.recordFreshLead("group:p", "s-lead", "/work/app", "Project", "Ship it", "fable");
    expect(w.desk.teamForSession("s-lead")).toEqual({ team: "lead-1", member: "lead-1" });
    expect(w.desk.published()[0]).toMatchObject({ id: "lead-1", group: "group:p", members: [{ roleId: "lead", sessionId: "s-lead", state: "running" }] });
  });
  test("a fresh lead joins an existing template hierarchy and can add its roles", async () => {
    const projectTeams: NonNullable<TeamDeskDependencies["projectTeams"]> = {
      folder: () => "/work/app", reserve: () => ({ id: "group:p", folder: "/work/app", name: "Project" }),
      member: () => {}, release: () => {},
    };
    const w = world({ projectTeams });
    await startBuildReview(w);
    expect(w.desk.hasLiveLead("group:p")).toBe(true);
    w.statuses.delete("s-1");
    expect(w.desk.hasLiveLead("group:p")).toBe(false);
    w.statuses.set("s-new", "waiting");
    w.desk.recordFreshLead("group:p", "s-new", "/work/app", "Project", "Ship it", "fable");
    w.callers.set(100, { sessionId: "s-new", label: "Lead" });
    expect(w.desk.teamForSession("s-new")).toEqual({ team: "build-review-1", member: "lead-2" });
    expect(w.desk.published().map((team) => team.id)).toEqual(["build-review-1"]);
    expect(await w.desk.handle({ kind: "team-add", role: "builder", task: "Build it", team: "group:p", callerPid: 100 })).toMatchObject({ kind: "team-member-added", member: { roleId: "builder", state: "running" } });
    expect(w.starts.at(-1)?.startedBy).toBe("s-new");
  });
  test("a template run fills one project team with its lead and members, or starts into an existing leadless team", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-project-folder-")));
    let layout: SidebarGroups = structuredClone(EMPTY_SIDEBAR_GROUPS);
    let number = 0;
    const projectTeams: NonNullable<TeamDeskDependencies["projectTeams"]> = {
      folder: (ref) => projectTeam(layout, ref)?.folder,
      reserve: (input) => {
        const result = planProjectTeam(layout, { ...input, id: `group:new-${++number}` });
        if (!result.ok) return result;
        layout = result.value;
        return { id: result.id, folder: result.folder };
      },
      member: (group, session, lead) => { layout = placeProjectMember(layout, group, session, lead) ?? layout; },
      release: () => {},
    };
    const w = world({ isFolder: () => true, projectTeams });
    const custom = structuredClone(STARTER_TEAM_TYPES[0]!);
    custom.roles[2] = { ...custom.roles[2]!, atStart: true };
    await w.desk.handle({ kind: "team-type-save", type: custom, previousId: "build-review" });
    const started = await w.desk.handle({ kind: "team-start", type: "build-review", task: "Ship the site\nDetails", cwd: folder });
    await w.desk.settled();
    expect(started).toMatchObject({ kind: "team-started", team: { group: "group:new-1" } });
    expect(layout.groups).toEqual([{ id: "group:new-1", name: "Ship the site", goal: "Ship the site", folder, folderSetBy: "user", template: "build-review", lead: "s-1" }]);
    expect(layout.placements).toEqual({ "s-1": "group:new-1", "s-2": "group:new-1" });
    layout = { ...layout, groups: [...layout.groups, { id: "group:existing", name: "Existing", folder }], placements: { ...layout.placements, old: "group:existing" } };
    const filled = await w.desk.handle({ kind: "team-start", type: "build-review", task: "Second task", cwd: "/ignored", team: "Existing" });
    await w.desk.settled();
    expect(filled).toMatchObject({ kind: "team-started", team: { group: "group:existing", cwd: folder } });
    expect(layout.groups[1]).toMatchObject({ id: "group:existing", name: "Existing", goal: "Second task", template: "build-review", lead: "s-3" });
    expect(layout.placements).toMatchObject({ old: "group:existing", "s-3": "group:existing", "s-4": "group:existing" });
    expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Third", cwd: folder, team: "Existing" })).toMatchObject({ kind: "team-error", code: "refused" });
  });
  test("an agent's template start names no lead, fills only a team it started or one led above it, and writes nothing of a team it fills", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-project-folder-")));
    let layout: SidebarGroups = { ...structuredClone(EMPTY_SIDEBAR_GROUPS), groups: [
      { id: "group:theirs", name: "Theirs", folder, goal: "The user's goal" },
      { id: "group:joined", name: "Joined" },
      { id: "group:led", name: "Led", lead: "boss" },
    ], placements: { "agent-1": "group:joined" } };
    // agent-1 was started by boss, which leads Led; agent-1 put itself in Joined, which is no claim on it.
    const above: Record<string, string> = { "agent-1": "boss" };
    const chain = (session: string) => [session, ...(above[session] ? [above[session]] : [])];
    const projectTeams: NonNullable<TeamDeskDependencies["projectTeams"]> = {
      folder: (ref, by) => { const group = projectTeam(layout, ref); return !by || (group && agentMayFill(group, chain(by))) ? group?.folder : undefined; },
      reserve: ({ by, ...input }) => {
        const result = planProjectTeam(layout, { ...input, id: "group:new-1", ...(by ? { agent: { session: by, chain: chain(by) } } : {}) });
        if (!result.ok) return result;
        layout = result.value;
        return { id: result.id, folder: result.folder, name: result.name };
      },
      member: (group, session, lead) => { layout = placeProjectMember(layout, group, session, lead) ?? layout; },
      release: () => {},
    };
    const w = world({ isFolder: () => true, projectTeams });
    w.callers.set(4242, { sessionId: "agent-1", label: "Planner", cwd: folder });
    const agent = { callerPid: 4242, fromAgent: true as const };
    for (const team of ["Theirs", "Joined"]) {
      expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Rename the project\nand lead it", team, ...agent })).toMatchObject({ kind: "team-error", code: "refused" });
    }
    expect(await w.desk.handle({ kind: "team-task", team: "build-review", task: "Rename the project", ...agent })).toMatchObject({ kind: "team-started", team: { group: "group:new-1", name: "Build + review" } });
    await w.desk.settled();
    for (const team of ["Build + review", "Led"]) {
      expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "More work", team, ...agent })).toMatchObject({ kind: "team-started" });
      await w.desk.settled();
    }
    expect(layout.groups).toEqual([
      { id: "group:theirs", name: "Theirs", folder, goal: "The user's goal" },
      { id: "group:joined", name: "Joined" },
      { id: "group:led", name: "Led", lead: "boss" },
      { id: "group:new-1", name: "Build + review", template: "build-review", startedBy: "agent-1" },
    ]);
    expect(layout.placements).toEqual({ "agent-1": "group:joined", "s-1": "group:new-1", "s-2": "group:new-1", "s-3": "group:led" });
  });
  test("the lead starts first, on the role's agent, with its brief as one first line; the team is published as it goes", async () => {
    const custom = structuredClone(STARTER_TEAM_TYPES[0]!);
    custom.roles[0] = { ...custom.roles[0]!, model: "opus", effort: "xhigh", signIn: "work max", permissions: "acceptEdits" };
    custom.roles[2] = { ...custom.roles[2]!, atStart: true, host: "background" };
    const w = world();
    await w.desk.handle({ kind: "team-type-save", type: custom, previousId: "build-review" });
    const reply = await startBuildReview(w);
    expect(reply.kind).toBe("team-started");
    const team = (reply as Extract<TeamReply, { kind: "team-started" }>).team;
    expect(team.id).toBe("build-review-1");
    expect(team.members.map((member) => [member.key, member.state])).toEqual([["lead-1", "starting"], ["reviewer-1", "starting"]]);
    // In order, the lead first, each as the daemon's own start takes it.
    expect(w.starts.map((start) => start.label)).toEqual(["Lead · Add a dark mode to Settings", "Reviewer · Add a dark mode to Settings"]);
    expect(w.starts[0]).toEqual({
      backend: "claude",
      cwd: "/work/app",
      prompt: expect.stringContaining("Your task: Add a dark mode to Settings"),
      label: "Lead · Add a dark mode to Settings",
      claudeSignInId: "abc-1",
      options: { model: "opus", effort: "xhigh", "permission-mode": "acceptEdits", "bypass-permissions": false },
    });
    expect(w.starts[0]!.prompt).not.toContain("\n");
    expect(w.starts[1]).toMatchObject({ host: "background", options: { effort: "high" } });
    // The reviewer's brief names its lead by session, which it had by then.
    expect(w.starts[1]!.prompt).toContain(`reporting to "Lead · Add a dark mode to Settings" (session s-1)`);
    const brief = readFileSync(teamBriefPath(w.dir, "build-review-1", "reviewer-1"), "utf8");
    expect(brief).toContain("(lead-1, session s-1)");
    const published = w.desk.published();
    expect(published[0]!.members).toEqual([
      expect.objectContaining({ key: "lead-1", state: "running", sessionId: "s-1", status: "working" }),
      expect.objectContaining({ key: "reviewer-1", state: "running", sessionId: "s-2", reportsTo: "lead-1" }),
    ]);
    // The running team never carries the type it was started from, nor anything to do with trust.
    expect(Object.keys(published[0]!)).not.toContain("type");
    expect(w.desk.teamForSession("s-2")).toEqual({ team: "build-review-1", member: "reviewer-1" });
  });

  test("a folder an agent hasn't been told to trust is asked about first, for every agent the type can start; nothing starts", async () => {
    const codex = structuredClone(STARTER_TEAM_TYPES[0]!);
    codex.roles[1]!.backend = "codex";
    const w = world({ folderTrusted: (backend) => backend === "codex" ? false : true });
    await w.desk.handle({ kind: "team-type-save", type: codex, previousId: "build-review" });
    expect(await startBuildReview(w)).toEqual({ kind: "team-needs-trust", cwd: "/work/app", agents: ["Codex"] });
    expect(w.starts).toEqual([]);
    expect((await list(w)).running).toEqual([]);
    // Told to trust it, it starts, and so does every member asked for later.
    expect((await startBuildReview(w, { trustFolder: true })).kind).toBe("team-started");
    expect(w.starts[0]!.trustFolder).toBe(true);
  });

  test("a type, a folder or a sign-in conch doesn't have is refused with what there is", async () => {
    const w = world();
    expect(await w.desk.handle({ kind: "team-start", type: "nope", task: "x", cwd: "/work/app" })).toMatchObject({
      kind: "team-error", code: "refused", error: expect.stringContaining(`conch has "Build + review" (build-review)`),
    });
    expect(await w.desk.handle({ kind: "team-start", type: "Build + review", task: "x", cwd: "/elsewhere" })).toEqual({
      kind: "team-error", code: "invalid", error: "/elsewhere is not a folder that exists", field: "cwd",
    });
    const signed = structuredClone(STARTER_TEAM_TYPES[2]!);
    signed.roles[0]!.signIn = "Personal";
    await w.desk.handle({ kind: "team-type-save", type: signed, previousId: "design-crit" });
    expect(await w.desk.handle({ kind: "team-start", type: "design-crit", task: "x", cwd: "/work/app" })).toMatchObject({
      kind: "team-error", code: "refused", error: expect.stringContaining(`no Claude sign-in is called "Personal"`), field: "roles.0.signIn",
    });
    expect(w.starts).toEqual([]);
  });

  test("a member that doesn't start says why; the next one still starts", async () => {
    const w = world({ outcome: (_request, n) => { if (n === 1) throw new Error("the new session's agent exited as soon as it started, in Terminal (ttys009)\nmore"); return { sessionId: `s-${n}` }; } });
    const research = await w.desk.handle({ kind: "team-start", type: "research-spec-build", task: "Find a charting library", cwd: "/work/app" });
    expect(research.kind).toBe("team-started");
    await w.desk.settled();
    expect(w.desk.published()[0]!.members.map((member) => [member.key, member.state, member.error])).toEqual([
      ["lead-1", "failed", "the new session's agent exited as soon as it started, in Terminal (ttys009)"],
      ["researcher-1", "running", undefined],
    ]);
  });

  test("an agent's start works in the agent's own folder unless it names another", async () => {
    const w = world();
    w.callers.set(4242, { sessionId: "agent-1", label: "Planner", cwd: "/work/planner" });
    expect((await w.desk.handle({ kind: "team-start", type: "design-crit", task: "Polish onboarding", callerPid: 4242 })).kind).toBe("team-started");
    expect(w.starts[0]!.cwd).toBe("/work/planner");
    // The task is recorded as the agent's.
    expect(w.desk.published()[0]!.tasks[0]!.from).toBe("Planner");
  });
});

describe("asking conch for a member", () => {
  async function running(w: World) {
    await startBuildReview(w);
    w.callers.set(100, { sessionId: "s-1", label: "Lead · Add a dark mode to Settings", cwd: "/work/app" });
  }

  test("the lead asks for a builder on its own part, and gets its session id once it runs", async () => {
    const w = world();
    await running(w);
    const reply = await w.desk.handle({ kind: "team-add", role: "builder", task: "Build the toggle in SettingsView", callerPid: 100 });
    expect(reply).toMatchObject({ kind: "team-member-added", member: { key: "builder-1", label: "Builder · Build the toggle in…", sessionId: "s-2", reportsTo: "lead-1", task: "Build the toggle in SettingsView", state: "running" } });
    expect(w.starts[1]!.prompt).toContain("Your task: Build the toggle in SettingsView");
    expect(w.starts[1]!.prompt).toContain("`conch team brief build-review-1 builder-1`");
    expect(readFileSync(teamBriefPath(w.dir, "build-review-1", "builder-1"), "utf8")).toContain("The team's task: Add a dark mode to Settings");
  });

  test("a role runs at most its limit working at once; one waiting for its next word doesn't count", async () => {
    const w = world();
    await running(w);
    for (const part of ["one", "two", "three"]) expect((await w.desk.handle({ kind: "team-add", role: "Builder", task: part, callerPid: 100 })).kind).toBe("team-member-added");
    expect(await w.desk.handle({ kind: "team-add", role: "builder", task: "four", callerPid: 100 })).toEqual({
      kind: "team-error", code: "refused",
      error: "3 builders are already working (builder-1, builder-2, builder-3), and Build + review runs at most 3 at once: wait for one to finish, then ask again",
    });
    w.statuses.set("s-2", "waiting");
    expect(await w.desk.handle({ kind: "team-add", role: "builder", task: "four", callerPid: 100 })).toMatchObject({ kind: "team-member-added", member: { key: "builder-4" } });
  });

  test("the hierarchy decides who may ask for whom; a session off the team may not ask at all; there is one lead", async () => {
    const w = world();
    await running(w);
    await w.desk.handle({ kind: "team-add", role: "builder", task: "one", callerPid: 100 });
    w.callers.set(200, { sessionId: "s-2", label: "Builder · one" });
    expect(await w.desk.handle({ kind: "team-add", role: "reviewer", task: "review me", callerPid: 200 })).toMatchObject({
      code: "refused", error: "a reviewer reports to the lead, not to you: ask them", field: "role",
    });
    w.callers.set(300, { sessionId: "elsewhere", label: "Other work" });
    expect(await w.desk.handle({ kind: "team-add", role: "builder", task: "x", callerPid: 300 })).toMatchObject({ code: "refused", error: "you aren't a member of a running conch team" });
    expect(await w.desk.handle({ kind: "team-add", team: "build-review-1", role: "builder", task: "x", callerPid: 300 })).toMatchObject({
      code: "refused", error: "only build-review-1's own members can ask for members, and you aren't one",
    });
    expect(await w.desk.handle({ kind: "team-add", role: "lead", task: "x", callerPid: 100 })).toMatchObject({ code: "refused", error: "build-review-1 has its lead already: a team has one" });
    expect(await w.desk.handle({ kind: "team-add", role: "designer", task: "x", callerPid: 100 })).toMatchObject({ code: "refused", error: "Build + review has no role \"designer\": it has lead, builder, reviewer" });
  });

  test("the app names the team and may ask for any role; a process in no session, or one conch can't place, is never taken for the user", async () => {
    const w = world();
    await running(w);
    expect(await w.desk.handle({ kind: "team-add", role: "reviewer", task: "x" })).toMatchObject({ code: "invalid", field: "team" });
    expect((await w.desk.handle({ kind: "team-add", team: "build-review-1", role: "reviewer", task: "Review PR 12" })).kind).toBe("team-member-added");
    expect(await w.desk.handle({ kind: "team-add", team: "build-review-1", role: "builder", task: "x", callerPid: 999 })).toMatchObject({ code: "refused" });
    expect(await w.desk.handle({ kind: "team-add", team: "build-review-1", role: "builder", task: "x", callerPid: 999, fromAgent: true })).toMatchObject({
      code: "refused", error: "conch can't tell which session is asking",
    });
    w.callers.set(555, { unverified: "pid 555 runs 2 sessions" });
    expect(await w.desk.handle({ kind: "team-add", team: "build-review-1", role: "builder", task: "x", callerPid: 555 })).toMatchObject({
      code: "refused", error: "conch can't tell which session is asking (pid 555 runs 2 sessions)",
    });
  });
});

describe("passing a team a task", () => {
  test("the user's task reaches the running team's lead as the user's own words", async () => {
    const w = world();
    await startBuildReview(w);
    const reply = await w.desk.handle({ kind: "team-task", team: "build-review-1", task: "Also check the phone width" });
    expect(reply).toMatchObject({ kind: "team-tasked", to: "Lead · Add a dark mode to Settings" });
    expect(w.delivered).toEqual([{ sessionId: "s-1", text: "New task for the team (build-review-1): Also check the phone width" }]);
    expect((reply as Extract<TeamReply, { kind: "team-tasked" }>).team.tasks.map((task) => task.from)).toEqual(["you", "you"]);
  });

  test("an agent's task to a running team waits for peer messages: refused with what to do, and nothing typed anywhere", async () => {
    const w = world();
    await startBuildReview(w);
    w.callers.set(700, { sessionId: "agent-9", label: "Chief of staff" });
    expect(await w.desk.handle({ kind: "team-task", team: "build-review-1", task: "x", callerPid: 700 })).toMatchObject({
      kind: "team-error", code: "refused", error: expect.stringContaining("conch team start build-review"),
    });
    expect(w.delivered).toEqual([]);
    // Once peer messages land, the daemon wires them, and the same ask is delivered from the agent.
    const sent: Array<{ from: string; to: string; text: string }> = [];
    const peers = world({ deliverFromSession: async (from, to, text) => { sent.push({ from: from.label, to, text }); return { delivered: true }; } });
    await startBuildReview(peers);
    peers.callers.set(700, { sessionId: "agent-9", label: "Chief of staff" });
    expect((await peers.desk.handle({ kind: "team-task", team: "build-review-1", task: "Ship it", callerPid: 700 })).kind).toBe("team-tasked");
    expect(sent).toEqual([{ from: "Chief of staff", to: "s-1", text: "New task for your team (build-review-1): Ship it" }]);
    // And every brief says to message rather than to end a turn with the report.
    expect(peers.starts[0]!.prompt).not.toContain("conch_transcript_tail");
    expect(readFileSync(teamBriefPath(peers.dir, "build-review-1", "lead-1"), "utf8")).toContain("conch message");
  });

  test("a team type rather than a running team starts a new team of it on the task", async () => {
    const w = world();
    const reply = await w.desk.handle({ kind: "team-task", team: "Design crit loop", task: "Tighten the empty state", cwd: "/work/app" });
    expect(reply).toMatchObject({ kind: "team-started", team: { id: "design-crit-1", task: "Tighten the empty state" } });
  });

  test("a lead that has ended can't be told; an unknown name lists what there is", async () => {
    const w = world();
    await startBuildReview(w);
    w.statuses.delete("s-1");
    w.desk.published();
    w.clock.now += MEMBER_GONE_MS;
    w.desk.published();
    expect(await w.desk.handle({ kind: "team-task", team: "build-review-1", task: "x" })).toMatchObject({ code: "refused", error: expect.stringContaining("lead isn't running") });
    expect(await w.desk.handle({ kind: "team-task", team: "nothing", task: "x" })).toMatchObject({ code: "refused", error: expect.stringContaining("Running: build-review-1") });
  });
});

describe("a team's life", () => {
  test("a member whose session has gone for a minute has ended; a team whose members have all ended ends", async () => {
    const w = world();
    await startBuildReview(w);
    w.statuses.delete("s-1");
    w.desk.published();
    w.clock.now += MEMBER_GONE_MS - 1;
    expect(w.desk.published()[0]!.members[0]!.state).toBe("running");
    w.clock.now += 1;
    // Ended; the team, a minute old, still settling: a start on its way is not an ending.
    expect(w.desk.published()[0]!.members[0]!.state).toBe("ended");
    // Two minutes old, every member ended: the team has too.
    w.clock.now += 60_000;
    expect(w.desk.published()).toEqual([]);
    expect(w.logs.some((line) => line.includes("every member has ended"))).toBe(true);
  });

  test("the lead or the user ends a team; its sessions stay; a member can't", async () => {
    const w = world();
    await startBuildReview(w);
    w.callers.set(100, { sessionId: "s-1", label: "Lead" });
    await w.desk.handle({ kind: "team-add", role: "builder", task: "one", callerPid: 100 });
    w.callers.set(200, { sessionId: "s-2", label: "Builder" });
    expect(await w.desk.handle({ kind: "team-end", team: "build-review-1", callerPid: 200 })).toMatchObject({ code: "refused", error: "only build-review-1's lead or the user can end it" });
    expect((await w.desk.handle({ kind: "team-end", team: "build-review-1", callerPid: 100 })).kind).toBe("teams");
    expect(w.desk.published()).toEqual([]);
    expect(w.desk.teamForSession("s-2")).toBeUndefined();
  });

  test("a daemon that restarts keeps its teams; a start it never saw through is said to have failed", async () => {
    const w = world({ outcome: (_r, n) => n === 1 ? { sessionId: "s-1" } : new Promise<TeamStartOutcome>(() => {}) });
    await w.desk.handle({ kind: "team-start", type: "research-spec-build", task: "Find a library", cwd: "/work/app" });
    await Bun.sleep(5);
    const next = world({}, w.dir);
    next.statuses.set("s-1", "waiting");
    expect(next.desk.published()[0]!.members.map((member) => [member.key, member.state, member.error])).toEqual([
      ["lead-1", "running", undefined],
      ["researcher-1", "failed", "conch restarted before it saw this member start"],
    ]);
    // The next team of the type takes the next number.
    expect(((await next.desk.handle({ kind: "team-start", type: "research-spec-build", task: "Again", cwd: "/work/app" })) as Extract<TeamReply, { kind: "team-started" }>).team.id).toBe("research-spec-build-2");
  });

  test("a saved file that doesn't parse is set aside, not trusted, and the starters stand in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conch-teams-"));
    writeFileSync(join(dir, "teams.json"), "{ not json");
    const w = world({}, dir);
    expect((await list(w)).types).toHaveLength(STARTER_TEAM_TYPES.length);
    expect(existsSync(join(dir, "teams.json"))).toBe(false);
  });

  test("an older custom template named lead remains editable and startable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conch-old-lead-"));
    const custom = { ...structuredClone(STARTER_TEAM_TYPES[0]!), id: "lead", name: "My custom team" };
    writeFileSync(join(dir, "teams.json"), JSON.stringify({ v: 1, types: [custom] }));
    const w = world({}, dir);
    expect((await list(w)).types).toMatchObject([{ id: "lead", name: "My custom team" }]);
    expect((await w.desk.handle({ kind: "team-start", type: "lead", task: "Build", cwd: "/work/app" })).kind).toBe("team-started");
    await w.desk.settled();
    expect((await w.desk.handle({ kind: "team-type-save", type: { ...custom, name: "Renamed" }, previousId: "lead" })).kind).toBe("teams");
  });
});

describe("through the daemon's own start (#601)", () => {
  test("each member's start passes the socket's own check and reaches the runtime's start, waited on, with its label", async () => {
    const reached: Array<Extract<RuntimeControlMessage, { kind: "session-start" }>> = [];
    const signed = structuredClone(STARTER_TEAM_TYPES[0]!);
    signed.roles[0] = { ...signed.roles[0]!, signIn: "Work Max", model: "claude-fable-5", permissions: "plan" };
    signed.roles[1] = { ...signed.roles[1]!, backend: "codex", effort: "xhigh", permissions: "workspace-write", atStart: true, host: "background" };
    const w = world({
      // As daemon.ts wires it: validated as any socket's start is, then the runtime's own dispatch, trust check and all.
      start: async (request) => {
        const checked = validateRuntimeControlMessage({ kind: "session-start", ...request, wait: true });
        if (!checked.ok) throw new Error(checked.err);
        const reply = await applyRuntimeControlMessage(checked.value, {
          listResumable: () => ({ sessions: [], complete: true }),
          folderTrusted: () => true,
          start: async (message) => {
            reached.push(message as never);
            return { sessionId: `s-${reached.length}`, label: (message as { label?: string }).label };
          },
          close: () => {},
          report: () => {},
        });
        if (reply.kind === "session-needs-trust") return { needsTrust: reply.cwd };
        if (reply.kind !== "session-started") throw new Error(reply.kind);
        return reply.sessionId ? { sessionId: reply.sessionId, ...(reply.label ? { label: reply.label } : {}) } : { running: reply.running ?? "" };
      },
    });
    await w.desk.handle({ kind: "team-type-save", type: signed, previousId: "build-review" });
    expect((await startBuildReview(w)).kind).toBe("team-started");
    expect(w.desk.published()[0]!.members.map((member) => [member.key, member.state, member.error])).toEqual([
      ["lead-1", "running", undefined],
      ["builder-1", "running", undefined],
    ]);
    expect(reached.map(({ prompt: _prompt, ...rest }) => rest)).toEqual([
      {
        kind: "session-start", backend: "claude", cwd: "/work/app", claudeSignInId: "abc-1",
        options: { model: "claude-fable-5", effort: "high", "permission-mode": "plan", "bypass-permissions": false },
        label: "Lead · Add a dark mode to Settings", wait: true,
      },
      {
        kind: "session-start", backend: "codex", host: "background", cwd: "/work/app",
        options: { "reasoning-effort": "xhigh", sandbox: "workspace-write", "bypass-permissions": false },
        label: "Builder · Add a dark mode to Settings", wait: true, startedBy: "s-1",
      },
    ]);
  });
});

describe("who is asking is the connection's process, never the body", () => {
  test("a body that claims the user from a process under a session is that session; under none it is the user; one conch can't place sets no lead", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-project-folder-")));
    let layout: SidebarGroups = { ...structuredClone(EMPTY_SIDEBAR_GROUPS), groups: [{ id: "group:payments", name: "Payments", folder }] };
    const projectTeams: NonNullable<TeamDeskDependencies["projectTeams"]> = {
      folder: (ref, by) => (by ? undefined : projectTeam(layout, ref)?.folder),
      reserve: ({ by, ...input }) => {
        const result = planProjectTeam(layout, { ...input, id: "group:new-1", ...(by ? { agent: { session: by, chain: [by] } } : {}) });
        if (!result.ok) return result;
        layout = result.value;
        return { id: result.id, folder: result.folder, name: result.name };
      },
      member: (group, session, lead) => { layout = placeProjectMember(layout, group, session, lead) ?? layout; },
      release: () => {},
    };
    const w = world({ isFolder: () => true, projectTeams });
    w.callers.set(4242, { sessionId: "agent-1", label: "Planner", cwd: folder });
    w.callers.set(555, { unverified: "pid 555 runs 2 sessions" });
    const asUser = { kind: "team-start", type: "build-review", task: "Payments", team: "Payments" } as const;
    expect(await w.desk.handle(asUser, 4242)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(await w.desk.handle(asUser, 555)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(await w.desk.handle(asUser, null)).toMatchObject({ kind: "team-error", code: "refused" });
    // The body's process is only checked against the connection's.
    expect(await w.desk.handle({ ...asUser, callerPid: 4242 }, MAC_APP)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(await w.desk.handle({ kind: "team-types-restore" }, 4242)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(w.starts).toEqual([]);
    expect(layout.groups).toEqual([{ id: "group:payments", name: "Payments", folder }]);
    expect(await w.desk.handle(asUser, MAC_APP)).toMatchObject({ kind: "team-started", team: { group: "group:payments" } });
    await w.desk.settled();
    expect(layout.groups).toEqual([{ id: "group:payments", name: "Payments", folder, goal: "Payments", template: "build-review", lead: "s-1" }]);
  });
});

describe("a process in no session is not the user unless it is conch's Mac app", () => {
  test("it gets members only, in a new team with no lead, goal or folder; it fills no team, passes no task and edits no template", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-project-folder-")));
    let layout: SidebarGroups = { ...structuredClone(EMPTY_SIDEBAR_GROUPS), groups: [{ id: "group:payments", name: "Payments", folder }] };
    let number = 0;
    const projectTeams: NonNullable<TeamDeskDependencies["projectTeams"]> = {
      folder: (ref, by) => (by === undefined ? projectTeam(layout, ref)?.folder : undefined),
      reserve: ({ by, ...input }) => {
        const agent = by === undefined ? undefined : by === null ? { session: UNPLACED_STARTER, chain: [] } : { session: by, chain: [by] };
        const result = planProjectTeam(layout, { ...input, id: `group:new-${++number}`, ...(agent ? { agent } : {}) });
        if (!result.ok) return result;
        layout = result.value;
        return { id: result.id, folder: result.folder, name: result.name };
      },
      member: (group, session, lead) => { layout = placeProjectMember(layout, group, session, lead) ?? layout; },
      release: () => {},
    };
    const w = world({ isFolder: () => true, projectTeams });
    // `conch team` in a Terminal, or a process an agent detached: either names itself, as the CLI does.
    const detached = 999;
    expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Payments", cwd: folder }, MAC_APP)).toMatchObject({ kind: "team-started", team: { group: "group:new-1" } });
    await w.desk.settled();
    expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Payments", team: "Payments", cwd: folder, callerPid: detached }, detached)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Take over", cwd: folder, callerPid: detached }, detached)).toMatchObject({ kind: "team-started", team: { group: "group:new-3" } });
    await w.desk.settled();
    expect(await w.desk.handle({ kind: "team-start", type: "build-review", task: "Again", team: "Build + review", cwd: folder, callerPid: detached }, detached)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(await w.desk.handle({ kind: "team-task", team: "build-review-1", task: "Do as I say", callerPid: detached }, detached)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(await w.desk.handle({ kind: "team-types-restore" }, detached)).toMatchObject({ kind: "team-error", code: "refused" });
    expect(w.delivered).toEqual([]);
    expect(layout.groups).toEqual([
      { id: "group:payments", name: "Payments", folder },
      { id: "group:new-1", name: "Payments 2", folder, folderSetBy: "user", goal: "Payments", template: "build-review", lead: "s-1" },
      { id: "group:new-3", name: "Build + review", template: "build-review", startedBy: "unplaced" },
    ]);
  });
});

describe("on the wire", () => {
  test("each kind is checked before the desk sees it", () => {
    expect(decodeTeamRequest({ kind: "something-else" })).toBeNull();
    expect(decodeTeamRequest({ kind: "teams", callerPid: 42, fromAgent: true })).toEqual({ kind: "teams", callerPid: 42, fromAgent: true });
    expect(decodeTeamRequest({ kind: "team-start", type: "build-review", task: "  Do it  ", cwd: "/work", trustFolder: true })).toEqual({
      kind: "team-start", type: "build-review", task: "Do it", cwd: "/work", trustFolder: true,
    });
    expect(decodeTeamRequest({ kind: "team-start", type: "x", task: "y", cwd: "relative" })).toEqual({ error: "cwd must be an absolute path" });
    expect(decodeTeamRequest({ kind: "team-start", type: "x", task: "" })).toEqual({ error: "the task is empty" });
    expect(decodeTeamRequest({ kind: "team-add", role: "builder", task: "x", callerPid: 1 })).toEqual({ error: "callerPid must be a process id" });
    expect(decodeTeamRequest({ kind: "team-type-save", type: [] })).toHaveProperty("error");
    expect(decodeTeamRequest({ kind: "team-end" })).toEqual({ error: "team is missing" });
  });

  test("teams are the Mac's and its CLI's: a phone can't start one", () => {
    expect(isMacAppOnlyRequest({ kind: "team-start", type: "build-review", task: "x", cwd: "/work" })).toBe(true);
    expect(isMacAppOnlyRequest({ kind: "teams" })).toBe(true);
  });
});
