import { placeProjectMember, projectTeam, uniqueTeamName } from "./project-teams.ts";
import { provenCaller } from "./chief-route.ts";
import { startedUnder, type LiveSession, type StartedSessions } from "./agent-close.ts";
import type { CallerBinding } from "./caller-session.ts";
import type { ChiefInbox } from "./chief-inbox.ts";
import { PAUSED_TEAM_LIMITS, PausedTeamsLimit, type PausedMember, type PausedTeam, type PausedTeams } from "./paused-teams.ts";
import { MissingClock } from "./session-ledger.ts";
import type { SessionInfo } from "./sessions.ts";
import { leadsAbove, teamDescendants, type SidebarGroups } from "./sidebar-groups.ts";
import type { ConnectionPeer } from "./socket-ownership.ts";
import { parseWindowKey } from "./window-key.ts";

/** What the registry says of a session a team pause or resume may touch. */
export type TeamSessionState = { state: "live"; session: SessionInfo } | { state: "ended" } | { state: "unknown" };

/**
 * The sessions a team pause reads, from each registry read (daemon.ts `reconcileSessionSnapshot`), as the ledger reads
 * what still runs (session-ledger.ts `MissingClock`). Each is one of three:
 * - live: its row says its process runs. One complete reads stop listing stays live, as last seen, through the grace.
 * - ended: its row says its process ended (Codex lists a closed thread for hours; a killed Claude leaves its registry
 *   file), or complete reads have lacked it for the grace, or conch closed it and no read has seen it run since.
 * - unknown: conch can't tell. Before the first complete read; a saved member of a pause underway when the daemon
 *   stopped, until complete reads decide; or an id a registry names with no row conch can read (a headless `claude -p`
 *   on the conversation). An unknown session is never closed, and never started a second time.
 */
export class TeamLiveness {
  readonly #live = new Map<string, SessionInfo>();
  readonly #unknown: Set<string>;
  readonly #closedHere = new Set<string>();
  readonly #clock = new MissingClock();
  #read = false;

  /** `maybeRunning`: saved members of a pause still underway when the daemon stopped. */
  constructor(maybeRunning: Iterable<string> = []) { this.#unknown = new Set(maybeRunning); }

  observe(snap: { infos: readonly SessionInfo[]; liveIds: ReadonlySet<string>; complete: boolean }, ended: (session: SessionInfo) => boolean, now: number): void {
    const conversation = (session: SessionInfo) => session.agentSessionId ?? parseWindowKey(session.sessionId).sessionId;
    const rows = snap.infos.filter((session) => !session.parentSessionId);
    const running = rows.filter((session) => !ended(session));
    // A row is the registry's own word: one whose process ended is ended now, whatever a listing still names.
    for (const session of rows) if (ended(session)) { this.#live.delete(session.sessionId); this.#unknown.delete(session.sessionId); }
    for (const session of running) {
      this.#live.set(session.sessionId, session);
      this.#closedHere.delete(session.sessionId);
    }
    const described = new Set(running.flatMap((session) => [session.sessionId, conversation(session)]));
    for (const id of described) this.#unknown.delete(id);
    const rowIds = new Set(snap.infos.flatMap((session) => [session.sessionId, conversation(session)]));
    const unread = [...snap.liveIds].filter((id) => !rowIds.has(id) && !this.#closedHere.has(id));
    for (const id of unread) this.#unknown.add(id);
    const named = new Set([...running.map((session) => session.sessionId), ...unread]);
    if (!snap.complete) { this.#clock.named(named, now); return; }
    this.#read = true;
    for (const id of this.#clock.gone(named, [...this.#live.keys(), ...this.#unknown], now)) {
      this.#live.delete(id);
      this.#unknown.delete(id);
    }
    for (const id of this.#closedHere) if (!snap.liveIds.has(id) && !rowIds.has(id)) this.#closedHere.delete(id);
  }

  /** conch closed it: it has ended unless a later read finds it running again. */
  closed(id: string): void {
    this.#live.delete(id);
    this.#unknown.delete(id);
    this.#closedHere.add(id);
  }

  state(id: string): TeamSessionState {
    const session = this.#live.get(id);
    if (session) return { state: "live", session };
    return !this.#read || this.#unknown.has(id) ? { state: "unknown" } : { state: "ended" };
  }

  sessions(): SessionInfo[] { return [...this.#live.values()]; }

  /** The ids that may run but conch can't read, once a complete read has been made. */
  uncertain(): string[] { return [...this.#unknown]; }
}

/** A current member, read from the daemon's still-live view; unknown is never safe to close. */
export interface TeamPauseMember {
  saved: PausedMember;
  status: "waiting" | "working" | "needs" | "unknown";
  backgroundWork?: boolean;
  protected?: boolean;
  /** False when the same session now belongs somewhere else. */
  belongs?: boolean;
  /** What its snapshot couldn't record (team-worktree.ts `memberWorktree`): said in the pause's answer, never a refusal. */
  note?: string;
}

export interface TeamPauseDeps {
  store: Pick<PausedTeams, "get" | "put" | "delete" | "error" | "skippedGroups">;
  layout(): SidebarGroups;
  members(group: string): Promise<TeamPauseMember[]>;
  /** Find a session even if it moved out; neither an old snapshot nor a label is authority to close. */
  member(group: string, session: string): Promise<TeamPauseMember | undefined>;
  /** Whether the original placement still belongs to this team, including when its session is no longer running. */
  eligible(group: string, member: PausedMember): boolean;
  rememberStarters?(members: readonly PausedMember[]): void;
  close(group: string, session: string): Promise<{ closed: true } | { closed: false; why: string }>;
  /** The members the chief's pause, or a lead's of a team under its own, may close now (`chiefClosable`, for that session). */
  chiefClosable(chief: string, group: string): ReadonlySet<string>;
  /**
   * Save the team's pause in the layout: whether it is paused, the sessions its pause recorded (`recordedMember`), and
   * those of them it closed, the only ones a resume starts.
   */
  mark(group: string, state: { paused?: true; members?: string[]; closed?: string[] }): void;
  start(member: PausedMember, fork: boolean, newWorktrees: boolean, host?: "terminal" | "background"): Promise<{ sessionId: string } | { error: string }>;
  /** Why a member couldn't start now, by the same check a start makes (team-member-start.ts), without starting it. */
  check(member: PausedMember): Promise<string | undefined>;
  place(group: string, original: PausedMember, started: string, lead: boolean, fork: boolean): void;
  /** Record who started whom among the started sessions (`starterRecords`). */
  restoreStarters(group: string, started: ReadonlyMap<string, string>, members: readonly PausedMember[], fork: boolean): void;
  /** A team for a fork, under `parent` (a fork of a team that has teams under it copies them too). */
  newTeam(name: string, parent?: string): { id: string } | { error: string };
  changed(): void;
  now(): number;
  /** The latest look at agents' load against their budget (resource-ledger.ts), or none yet. */
  load(): LoadReading | undefined;
  /** Waits between looks for room; defaults to a timer. */
  wait?(ms: number): Promise<void>;
  /** Optional scheduler for tests; defaults to an unreferenced timer. */
  schedule?(ms: number, work: () => void): () => void;
}

export type TeamPauseRequest =
  | { action: "pause"; group: string; whenIdle?: true; preview?: true }
  | { action: "resume"; group: string; preview?: true; host?: "terminal" | "background" }
  | { action: "fork"; group: string; name: string; newWorktrees?: true; host?: "terminal" | "background"; preview?: true };

/**
 * Whether `session` may be started again for a paused team: its pause recorded it in the layout (`pausedMembers`, which
 * conch alone writes), and it hasn't been placed in another team since. The snapshot file's list is only a hint.
 */
export function recordedMember(layout: SidebarGroups, group: string, session: string): boolean {
  const placed = layout.placements[session];
  return (layout.groups.find((one) => one.id === group)?.pausedMembers ?? []).includes(session) && (placed === undefined || placed === group);
}

/**
 * The layout with a started member placed in `group`, as its lead when `lead`: only while the layout still names the
 * original session as that team's lead, so a lead cleared or replaced since is never put back.
 */
export function placeStarted(layout: SidebarGroups, group: string, original: PausedMember, session: string, lead: boolean): SidebarGroups {
  let next = layout;
  if (lead) {
    const held = layout.groups.find((one) => one.id === group);
    if (!held || held.lead !== parseWindowKey(original.sessionId).sessionId || original.conversationId !== parseWindowKey(original.sessionId).sessionId) {
      throw new Error("the recorded lead no longer matches this team's lead");
    }
    next = { ...layout, groups: layout.groups.map((one) => one.id === group ? { ...one, lead: session } : one) };
  }
  const placed = placeProjectMember(next, group, session, lead);
  if (!placed) throw new Error("the team or its lead changed while starting");
  return placed;
}

/** Whether the layout still records who a paused team's members are: an older conch's save drops it. */
function recordsMembers(layout: SidebarGroups, group: string): boolean {
  return Boolean(layout.groups.find((one) => one.id === group)?.pausedMembers?.length);
}

/** Not placed in another team since: one moved out is no longer this team's to start. */
function notElsewhere(layout: SidebarGroups, group: string, session: string): boolean {
  const placed = layout.placements[session];
  return placed === undefined || placed === group;
}

const LOST_MEMBERS = "conch's layout has lost its record of this paused team's members (an older conch may have saved over it), "
  + "so nothing was started and the snapshot is kept; resume it from conch's Mac app, which can take the members back from the snapshot";

/** The members a team's pause closed, or saw stop while it waited, as the layout records them: what a resume may start. */
function closedByPause(layout: SidebarGroups, group: string): Set<string> {
  return new Set(layout.groups.find((one) => one.id === group)?.pausedClosed ?? []);
}

/**
 * The wire's claims are not authority: the app's signature, or the chief's proved process, or the proved process of the
 * lead of a team above the one asked about (2026-12-08: a lead pauses and resumes the teams under its own, never its own
 * team or a sibling), under the chief's own gate.
 */
export async function authorizeTeamPause(
  request: TeamPauseRequest & { caller?: string; item?: string }, peer: ConnectionPeer | null, peerPid: () => number | null,
  deps: { appRefusal(peer: ConnectionPeer | null): Promise<string | undefined>; walk(pid: number): Promise<CallerBinding>;
    isChief(id: string): boolean; enabled(): boolean; readable(): ChiefInbox; layout?(): SidebarGroups; handle(request: TeamPauseRequest, caller: TeamPauseCaller): Promise<Record<string, unknown>> },
): Promise<Record<string, unknown>> {
  const no = (error: string) => ({ kind: "focus-groups-error", error });
  const refused = await deps.appRefusal(peer);
  if (!refused) return deps.handle(request, { by: "app" });
  if (request.action === "fork") return no("only conch's Mac app can fork a project team");
  if (!request.caller) return no(refused);
  const chiefAction = request.action === "pause" ? "pauses a project team" : "resumes a project team";
  const proven = await provenCaller(request.caller, peerPid(), { walk: deps.walk, isChief: deps.isChief, chiefOnly: false });
  if ("error" in proven) return no(proven.error);
  const chief = deps.isChief(proven.caller);
  if (!chief) {
    const layout = deps.layout?.();
    const team = layout ? projectTeam(layout, request.group) : undefined;
    if (!layout || !team || !leadsAbove(layout, proven.caller, team.id)) {
      return no(`only conch's chief of staff, or the lead of a team above it, ${chiefAction}, and this came from session ${parseWindowKey(proven.caller).sessionId}`);
    }
  }
  if (request.action === "resume") {
    if (!deps.enabled()) return no("the user hasn't turned fresh leads on (chief-leads is off)");
    const item = deps.readable().items.find((one) => one.id === request.item);
    if (!item || item.status === "done" || item.status === "dropped" || item.unconfirmed) {
      return no("--for must name a verified, open, confirmed inbox item");
    }
  }
  return deps.handle(request, chief ? { by: "chief", session: proven.caller } : { by: "lead", session: proven.caller });
}

/** One look at agents' load against their budget (resource-load.ts `budgetOf`): when it was taken, and its level. */
export interface LoadReading { at: number; level: "green" | "yellow" | "red" }

/**
 * Whether a resume or fork may start its next session now, by the agents' load budget (`agent-budget-cpu`,
 * `agent-budget-memory`, PR #618), as each start of `conch agent start` adds to it: never while over it (red); near it
 * (yellow), only once a look taken after the last start has counted that start, so a burst can't overshoot between looks
 * (one each 30 s); under it (green), at once. No look yet is no room.
 */
export function roomToStart(reading: LoadReading | undefined, lastStart: number | undefined): boolean {
  if (!reading || reading.level === "red") return false;
  return reading.level === "green" || lastStart === undefined || reading.at > lastStart;
}

/**
 * The most sessions the chief's resume (or a lead's) starts in one call, a team's and the teams' under it together:
 * the rest stay in the snapshots, and its next `resume --for` continues. The app's resume isn't capped; the Mac asks
 * the user first above as many (ConchDesign TeamBurst).
 */
export const CHIEF_RESUME_MAX = 8;

/** How long a resume or fork waits for room before each start; past it the rest are left for the next one. */
export const ROOM_WAIT_MS = 2 * 60_000;
const ROOM_POLL_MS = 5_000;
const NO_ROOM = "not started: no room under the agents' load budget; resume again to continue";

/**
 * Who asked, as the socket proved it: conch's Mac app, the user's, the chief of staff's session, or the session leading
 * a team above the one asked about, which may do as the chief does there.
 */
export type TeamPauseCaller = { by: "app" } | { by: "chief" | "lead"; session: string };

/**
 * The members the chief of staff's pause may close: those `conch agent close` already lets it close (agent-close.ts
 * `startedUnder`: the sessions it started, and those they started), and those the team's lead started, directly or not,
 * when the chief started that lead. Never more: any agent can place a session in a team (`teams add`), so being a member
 * is no authority to close one, and the user's own sessions stay open.
 */
export function chiefClosable(chief: string, lead: string | undefined, live: readonly LiveSession[], store: StartedSessions): Set<string> {
  const mine = startedUnder(chief, live, store).map((one) => one.sessionId);
  const ledBy = lead === undefined ? undefined : mine.find((id) => parseWindowKey(id).sessionId === lead);
  return new Set([...mine, ...(ledBy ? startedUnder(ledBy, live, store).map((one) => one.sessionId) : [])]);
}

/**
 * Who started whom among the sessions a resume or fork started, from the members' recorded starters that conch's own
 * record still agrees with (`known`). A resumed member is under its starter's resumed session, or the starter itself
 * while that still runs. A fork's records point only at the fork's own sessions: a forked member is under the forked copy
 * of its original starter, or under none, never the original team's lead or the chief.
 */
export function starterRecords(members: readonly PausedMember[], started: ReadonlyMap<string, string>, fork: boolean,
  known: (session: string) => string | undefined, running: (session: string) => boolean): Array<{ sessionId: string; by: string }> {
  return members.flatMap((member) => {
    const session = started.get(member.sessionId);
    if (!session || !member.startedBy || known(member.sessionId) !== member.startedBy) return [];
    const by = started.get(member.startedBy) ?? (!fork && running(member.startedBy) ? member.startedBy : undefined);
    return by ? [{ sessionId: session, by }] : [];
  });
}

/** Said of a member the chief's pause leaves open; the app's pause can close it. */
const LEFT_RUNNING = "left running: not started by the chief or its lead";

/**
 * A pause underway. `done`: members it has dealt with. `mayClose`: every member the chief's pause was allowed to close in
 * any pass, so one that stops while it waits counts as closed by it only if the pause would have closed it.
 */
interface Waiter { cancelled: boolean; expires: number; done: Set<string>; mayClose: Set<string>; chief?: string; cancelTimer?: () => void }
const WAIT_MS = 10 * 60_000;
const POLL_MS = 5_000;

/**
 * Daemon-owned operations after the socket has proved the app or chief. A snapshot is made before any close, and a
 * session is closed only after a fresh membership and activity check. A missing or unknown row is left alone.
 */
export class TeamPause {
  private readonly waiting = new Map<string, Waiter>();
  private readonly running = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: TeamPauseDeps) {}

  /**
   * A pause, resume or fork of a team does the teams under it too (2026-12-08), parents first, so a resume starts each
   * parent's lead before its teams'. Each team is paused or resumed as it would be alone, snapshotted on its own, and
   * its result is reported with it (`teams`); the answer's own lists hold every team's. A team with none under it is
   * answered exactly as before.
   */
  async handle(request: TeamPauseRequest, caller: TeamPauseCaller): Promise<Record<string, unknown>> {
    const layout = this.deps.layout();
    const group = projectTeam(layout, request.group);
    if (!group) return this.no("there is no such project team");
    if (this.deps.store.error) return this.no(this.deps.store.error);
    const under = teamDescendants(layout, group.id);
    if (!under.length) return this.one(request, group.id, caller);
    if (request.action === "fork") {
      if (request.preview) {
        let planned = 0;
        for (const id of [group.id, ...under]) planned += (await this.forkMembers(id)).filter((member) => this.deps.eligible(id, member)).length;
        return { kind: "focus-groups", planned };
      }
      return this.forkTree(group.id, under, request.name, request.newWorktrees === true, request.host);
    }
    const teams: Array<Record<string, unknown> & { group: string; name: string }> = [];
    const budget = { left: CHIEF_RESUME_MAX };
    for (const id of [group.id, ...under]) {
      const name = this.deps.layout().groups.find((one) => one.id === id)?.name ?? id;
      teams.push({ group: id, name, ...(await this.one(request, id, caller, budget)) });
    }
    const ok = teams.filter((team) => team.kind === "focus-groups");
    const list = (field: string) => ok.flatMap((team) => Array.isArray(team[field]) ? team[field] as unknown[] : []);
    const count = (field: string) => ok.reduce((sum, team) => sum + (typeof team[field] === "number" ? team[field] as number : 0), 0);
    if (!ok.length) return { ...this.no(teams.map((team) => `${team.name}: ${String(team.error)}`).join("; ")), teams };
    if (request.preview) {
      return request.action === "pause" ? { kind: "focus-groups", close: list("close"), leave: list("leave"), teams } : { kind: "focus-groups", planned: count("planned"), teams };
    }
    const refusedTeams = teams.length - ok.length;
    const done = `${request.action === "pause" ? "paused" : "resumed"} ${group.name} and the ${under.length} team${under.length === 1 ? "" : "s"} under it`
      + `${refusedTeams ? `, ${refusedTeams} of them not (each team's own answer is in teams)` : ""}`;
    const remaining = count("remaining");
    return request.action === "pause"
      ? { kind: "focus-groups", done, closed: list("closed"), waiting: list("waiting"), ...(ok.some((team) => team.whenIdle) ? { whenIdle: true } : {}),
        ...(list("reported").length ? { reported: list("reported") } : {}), ...(count("invalidMembers") ? { invalidMembers: count("invalidMembers") } : {}), teams }
      : { kind: "focus-groups", done, planned: count("planned"), started: list("started"), reported: list("reported"), ...(remaining ? { remaining } : {}),
        ...(count("invalidMembers") ? { invalidMembers: count("invalidMembers") } : {}), teams };
  }

  /** One team's pause, resume or fork, as `handle` does it for a team with none under it; `budget`, an agent's resume's starts left. */
  private async one(request: TeamPauseRequest, id: string, caller: TeamPauseCaller, budget = { left: CHIEF_RESUME_MAX }): Promise<Record<string, unknown>> {
    const group = this.deps.layout().groups.find((one) => one.id === id);
    if (!group) return this.no("there is no such project team");
    // The chief's, or a lead's above the team: either closes only what it, or a lead it started, started.
    const agent = caller.by === "app" ? undefined : caller.session;
    if (request.action === "resume" && request.preview) {
      const snapshot = this.deps.store.get(group.id);
      if (!snapshot) return this.stuck(group.id) ? { kind: "focus-groups", planned: 0 } : this.no("that team is not paused");
      const lost = !recordsMembers(this.deps.layout(), group.id);
      if (lost && caller.by !== "app") return this.no(LOST_MEMBERS);
      let planned = 0;
      const closedSet = lost ? new Set(snapshot.members.filter((member) => member.closed).map((member) => member.sessionId)) : closedByPause(this.deps.layout(), group.id);
      for (const member of snapshot.members) {
        if (lost ? !notElsewhere(this.deps.layout(), group.id, member.sessionId) : !this.deps.eligible(group.id, member)) continue;
        const current = await this.deps.member(group.id, member.sessionId);
        if (current?.status === "unknown") return this.no("a member may still be running, but conch can't check it yet; try again");
        if (!current && closedSet.has(member.sessionId)) planned += 1;
      }
      return { kind: "focus-groups", planned };
    }
    if (request.action === "resume") {
      const cancel = () => {
        const pending = this.waiting.get(group.id);
        if (pending) { pending.cancelled = true; pending.cancelTimer?.(); this.waiting.delete(group.id); }
      };
      cancel();
      // A close already underway settles before a resume can start the same conversation.
      await this.running.get(group.id)?.catch(() => {});
      // The initial pause may have installed its waiter while the resume waited for that close.
      cancel();
    }
    if (request.action === "pause" && request.preview) return this.pausePreview(group.id, agent);
    if (request.action === "fork" && request.preview) return { kind: "focus-groups", planned: (await this.forkMembers(group.id)).filter((member) => this.deps.eligible(group.id, member)).length };
    if (this.running.has(group.id)) return this.no("another operation is already running for this team");
    const task = request.action === "pause" ? this.pause(group.id, request.whenIdle === true, agent)
      : request.action === "resume" ? this.resume(group.id, request.host, caller.by === "app", budget)
      : this.fork(group.id, request.name, request.newWorktrees === true, request.host);
    this.running.set(group.id, task);
    try { return await task; }
    catch (error) {
      if (error instanceof PausedTeamsLimit) return this.limit(error);
      return this.no(error instanceof Error ? error.message : String(error));
    }
    finally { if (this.running.get(group.id) === task) this.running.delete(group.id); }
  }

  private no(error: string): Record<string, unknown> { return { kind: "focus-groups-error", error }; }

  /** A refusal past a limit says which, and how large it is. */
  private limit(error: PausedTeamsLimit): Record<string, unknown> { return { ...this.no(error.message), code: error.code, limit: error.limit }; }

  private async pause(group: string, whenIdle: boolean, chief?: string): Promise<Record<string, unknown>> {
    const current = this.deps.layout().groups.find((one) => one.id === group)!;
    if (current.paused) return this.no("that team is already paused");
    const pending = this.waiting.get(group);
    // The app may finish what the chief's pause left: its wait gives way to the app's.
    if (pending && !chief && pending.chief) { pending.cancelled = true; pending.cancelTimer?.(); this.waiting.delete(group); }
    else if (pending) return this.no("that team is already waiting to pause");
    let snapshot = this.deps.store.get(group);
    if (chief) {
      // A chief's pause that could close nothing would only leave a team partly paused: refused before anything changes.
      const running: PausedMember[] = [];
      if (snapshot) { for (const saved of snapshot.members) if (await this.deps.member(group, saved.sessionId)) running.push(saved); }
      else running.push(...(await this.deps.members(group)).filter((member) => !member.protected).map((member) => member.saved));
      const allowed = this.deps.chiefClosable(chief, group);
      if (!running.some((saved) => allowed.has(saved.sessionId))) {
        const named = running.map((saved) => saved.label).join(", ");
        return { ...this.no(`you may close none of this team's running members${named ? ` (${named})` : ""}: neither you nor its lead started them. `
          + "The user can pause the team from conch's Mac app"), notClosable: running.map((saved) => ({ id: saved.sessionId, label: saved.label })) };
      }
    }
    const reported: Array<{ id: string; label: string; error: string }> = [];
    if (!snapshot) {
      const live = (await this.deps.members(group)).filter((member) => !member.protected);
      for (const member of live) if (member.note) reported.push({ id: member.saved.sessionId, label: member.saved.label, error: member.note });
      if (live.length > PAUSED_TEAM_LIMITS.members) return this.limit(new PausedTeamsLimit("too-many-members", PAUSED_TEAM_LIMITS.members));
      snapshot = { group, members: live.map((member) => member.saved) };
      this.deps.rememberStarters?.(snapshot.members);
      // Who may be started again is conch's own record in the layout, not the snapshot file. No close if either fails.
      this.deps.mark(group, { members: snapshot.members.map((member) => member.sessionId) });
      try { this.deps.store.put(snapshot); } catch (error) { this.deps.mark(group, {}); throw error; }
    }
    const waiter: Waiter = { cancelled: false, expires: this.deps.now() + WAIT_MS, done: new Set(), mayClose: new Set(), ...(chief ? { chief } : {}) };
    const outcome = await this.closeIdle(group, snapshot, waiter, false);
    if (outcome.waiting.length > outcome.left && whenIdle && !waiter.cancelled) {
      this.waiting.set(group, waiter);
      this.schedule(group, waiter);
    }
    return { kind: "focus-groups", done: outcome.left ? "team partly paused: the sessions left running weren't started by the chief or its lead; the app can finish the pause"
      : outcome.waiting.length ? "team pause is incomplete" : "team paused",
      closed: outcome.closed, waiting: outcome.waiting, ...(whenIdle && outcome.waiting.length ? { whenIdle: true } : {}),
      ...(reported.length ? { reported } : {}), ...(snapshot.invalidMembers ? { invalidMembers: snapshot.invalidMembers } : {}) };
  }

  /** `waited`: a later pass of a `--when-idle` pause, not the pause's own. */
  private async closeIdle(group: string, snapshot: PausedTeam, waiter: Waiter, waited: boolean): Promise<{
    closed: string[]; waiting: Array<{ id: string; label: string; why: string }>; left: number;
  }> {
    const waiting: Array<{ id: string; label: string; why: string }> = [];
    const closed: string[] = [];
    // Read before any close: one member's close mustn't change what the chief may close of the rest.
    const allowed = waiter.chief ? this.deps.chiefClosable(waiter.chief, group) : undefined;
    for (const id of allowed ?? []) waiter.mayClose.add(id);
    const before = closedByPause(this.deps.layout(), group);
    const closedNow = new Set(before);
    let left = 0;
    for (const saved of snapshot.members) {
      if (waiter.cancelled) break;
      if (waiter.done.has(saved.sessionId)) continue;
      const verdict = await this.verdict(group, saved, allowed);
      if (waiter.cancelled) break;
      if (verdict.act === "stopped") {
        waiter.done.add(saved.sessionId);
        // Stopped while this pause waited for it, and the pause would have closed it: this pause's to start again. One
        // that stopped before, or that the chief's pause left running, the user closed, and a resume leaves closed.
        if (waited && (!waiter.chief || waiter.mayClose.has(saved.sessionId))) closedNow.add(saved.sessionId);
        continue;
      }
      if (verdict.act === "leave") { waiting.push({ id: saved.sessionId, label: saved.label, why: verdict.why }); if (verdict.why === LEFT_RUNNING) left += 1; continue; }
      const result = await this.deps.close(group, saved.sessionId);
      if (result.closed) { waiter.done.add(saved.sessionId); closedNow.add(saved.sessionId); closed.push(saved.sessionId); }
      else waiting.push({ id: saved.sessionId, label: saved.label, why: result.why });
    }
    // A session added while closing was never snapshotted and must not be hidden by a paused team.
    const snapIds = new Set(snapshot.members.map((member) => member.sessionId));
    for (const member of await this.deps.members(group)) {
      if (!member.protected && !snapIds.has(member.saved.sessionId)) {
        waiting.push({ id: member.saved.sessionId, label: member.saved.label, why: "joined after the snapshot" });
      }
    }
    // What was closed is recorded even when a resume cancelled the rest: that resume starts it again.
    const complete = !waiting.length && !waiter.cancelled;
    const closedMore = [...closedNow].some((id) => !before.has(id));
    if (complete || closedMore) {
      const members = snapshot.members.map((member) => member.sessionId);
      this.deps.mark(group, { ...(complete ? { paused: true as const } : {}), members, closed: members.filter((id) => closedNow.has(id)) });
      if (closedMore) {
        this.deps.store.put({ ...snapshot, members: snapshot.members.map(({ closed: _closed, ...member }) =>
          closedNow.has(member.sessionId) ? { ...member, closed: true as const } : member) });
      }
      this.deps.changed();
    }
    return { closed, waiting, left };
  }

  /**
   * What a pause does with one recorded member now: close it, leave it open and why, or nothing, since it has already
   * stopped. `allowed`: what the chief may close (`chiefClosable`), when the chief is asking.
   */
  private async verdict(group: string, saved: PausedMember, allowed: ReadonlySet<string> | undefined): Promise<{ act: "close" | "stopped" } | { act: "leave"; why: string }> {
    const current = await this.deps.member(group, saved.sessionId);
    if (!current) return this.deps.eligible(group, saved) ? { act: "stopped" } : { act: "leave", why: "no longer a member of this team" };
    if (current.belongs === false || !this.deps.eligible(group, saved)) return { act: "leave", why: "no longer a member of this team" };
    if (current.protected) return { act: "leave", why: "protected session" };
    if (allowed && !allowed.has(saved.sessionId)) return { act: "leave", why: LEFT_RUNNING };
    if (current.status !== "waiting" || current.backgroundWork) {
      return { act: "leave", why: current.backgroundWork ? "background work is running" : current.status === "working" ? "mid-turn"
        : current.status === "needs" ? "waiting for the user" : "its current state is unknown" };
    }
    return { act: "close" };
  }

  /** What a pause would close and leave open now, for the app to ask before it closes anything. Changes nothing. */
  private async pausePreview(group: string, chief?: string): Promise<Record<string, unknown>> {
    if (this.deps.layout().groups.find((one) => one.id === group)?.paused) return this.no("that team is already paused");
    const allowed = chief ? this.deps.chiefClosable(chief, group) : undefined;
    const members = this.deps.store.get(group)?.members ?? (await this.deps.members(group)).filter((member) => !member.protected).map((member) => member.saved);
    const close: Array<{ id: string; label: string }> = [];
    const leave: Array<{ id: string; label: string; why: string }> = [];
    for (const saved of members) {
      const verdict = await this.verdict(group, saved, allowed);
      if (verdict.act === "close") close.push({ id: saved.sessionId, label: saved.label });
      else if (verdict.act === "leave") leave.push({ id: saved.sessionId, label: saved.label, why: verdict.why });
    }
    return { kind: "focus-groups", close, leave };
  }

  private schedule(group: string, waiter: Waiter): void {
    const schedule = this.deps.schedule ?? ((ms: number, work: () => void) => {
      const timer = setTimeout(work, ms); timer.unref?.(); return () => clearTimeout(timer);
    });
    waiter.cancelTimer = schedule(POLL_MS, () => {
      if (waiter.cancelled || this.waiting.get(group) !== waiter) return;
      if (this.deps.now() >= waiter.expires) { this.waiting.delete(group); this.deps.changed(); return; }
      if (this.running.has(group)) { this.schedule(group, waiter); return; }
      const snapshot = this.deps.store.get(group);
      if (!snapshot) { this.waiting.delete(group); return; }
      const task = this.closeIdle(group, snapshot, waiter, true);
      this.running.set(group, task);
      void task.then((result) => {
        if (!waiter.cancelled && result.waiting.length > result.left && this.waiting.get(group) === waiter) this.schedule(group, waiter);
        else if (this.waiting.get(group) === waiter) this.waiting.delete(group);
      }, () => { this.waiting.delete(group); this.deps.changed(); }).finally(() => {
        if (this.running.get(group) === task) this.running.delete(group);
      });
    });
  }

  /** Waits up to `ROOM_WAIT_MS` for the load budget to have room for the next start (`roomToStart`). */
  private async room(lastStart: number | undefined): Promise<boolean> {
    const until = this.deps.now() + ROOM_WAIT_MS;
    for (;;) {
      if (roomToStart(this.deps.load(), lastStart)) return true;
      if (this.deps.now() >= until) return false;
      await (this.deps.wait ?? ((ms: number) => Bun.sleep(ms)))(ROOM_POLL_MS);
    }
  }

  /** Marked paused in the layout with no snapshot to resume from (one never saved, or one that couldn't be read). */
  private stuck(group: string): boolean {
    const held = this.deps.layout().groups.find((one) => one.id === group);
    return Boolean(held?.paused || held?.pausedMembers?.length);
  }

  /**
   * The app takes a paused team's members back from its snapshot when the layout has lost its record of them (an older
   * conch saved over it): each member not placed in another team since, and passing the same check a start makes,
   * becomes the team's record again, with the snapshot's word for which of them the pause closed. The user's alone.
   */
  private async adopt(group: string, snapshot: PausedTeam): Promise<void> {
    const members: string[] = [];
    for (const member of snapshot.members) {
      if (notElsewhere(this.deps.layout(), group, member.sessionId) && !(await this.deps.check(member))) members.push(member.sessionId);
    }
    const closed = snapshot.members.filter((member) => member.closed && members.includes(member.sessionId)).map((member) => member.sessionId);
    const paused = this.deps.layout().groups.find((one) => one.id === group)?.paused;
    this.deps.mark(group, { ...(paused ? { paused } : {}), members, closed });
  }

  private async resume(group: string, host: "terminal" | "background" | undefined, app: boolean, budget = { left: CHIEF_RESUME_MAX }): Promise<Record<string, unknown>> {
    const snapshot = this.deps.store.get(group);
    if (!snapshot && this.stuck(group)) {
      // Nothing to start; left as it was, the team could neither be paused again nor resumed.
      const unread = this.deps.store.skippedGroups.has(group);
      this.deps.mark(group, {});
      this.deps.changed();
      return { kind: "focus-groups", done: unread ? "the team's saved members couldn't be read, so nothing was started; it is no longer paused"
        : "the team had no saved members, so nothing was started; it is no longer paused", planned: 0, started: [], reported: [] };
    }
    if (!snapshot) return this.no("that team is not paused");
    const lost = !recordsMembers(this.deps.layout(), group);
    if (lost && !app) return this.no(LOST_MEMBERS);
    const order = [...snapshot.members].sort((a, b) => Number(b.lead === true) - Number(a.lead === true));
    const existing = new Map<string, TeamPauseMember>();
    for (const member of order) {
      const current = await this.deps.member(group, member.sessionId);
      if (current) existing.set(member.sessionId, current);
    }
    if ([...existing.values()].some((member) => member.status === "unknown")) {
      return this.no("a member may still be running, but conch can't check it yet; try again");
    }
    if (lost) await this.adopt(group, snapshot);
    // Only what the pause closed is started: a member it left running stays as its user left it.
    const closedSet = closedByPause(this.deps.layout(), group);
    const started = new Map<string, string>();
    const reported: Array<{ id: string; label: string; error: string }> = [];
    let launched = 0;
    let refused = 0;
    const toStart = order.filter((member) => !existing.has(member.sessionId) && closedSet.has(member.sessionId) && this.deps.eligible(group, member)).length;
    // Members left for a later resume: no room under the load budget in time, or past the chief's cap for one call.
    let left = 0;
    let capped = 0;
    let lastStart: number | undefined;
    for (const member of order) {
      if (!this.deps.eligible(group, member) || existing.get(member.sessionId)?.belongs === false) {
        reported.push({ id: member.sessionId, label: member.label, error: "no longer a member of this team" }); refused += 1; continue;
      }
      const already = existing.get(member.sessionId);
      if (already) { started.set(member.sessionId, already.saved.sessionId); continue; }
      if (!closedSet.has(member.sessionId)) {
        reported.push({ id: member.sessionId, label: member.label, error: "the pause left it running and didn't close it, so a resume doesn't start it" }); continue;
      }
      if (!app && launched >= budget.left) { capped += 1; continue; }
      if (left || !(await this.room(lastStart))) { reported.push({ id: member.sessionId, label: member.label, error: NO_ROOM }); left += 1; continue; }
      const result = await this.deps.start(member, false, false, host);
      lastStart = this.deps.now();
      if ("error" in result) { reported.push({ id: member.sessionId, label: member.label, error: result.error }); refused += 1; continue; }
      launched += 1;
      try {
        // Its lead again only while the layout still names it: one cleared or replaced while paused is an ordinary member.
        const lead = member.lead === true && this.deps.layout().groups.find((one) => one.id === group)?.lead === parseWindowKey(member.sessionId).sessionId;
        this.deps.place(group, member, result.sessionId, lead, false);
        started.set(member.sessionId, result.sessionId);
      } catch (error) {
        reported.push({ id: member.sessionId, label: member.label, error: `started as ${result.sessionId}, but ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    budget.left = Math.max(0, budget.left - launched);
    this.deps.restoreStarters(group, started, order, false);
    if (left || capped) {
      // The snapshot keeps every member, so the next resume starts those left and finds the rest running. Once some
      // run, the team is partly paused, not paused.
      const held = this.deps.layout().groups.find((one) => one.id === group);
      if (launched && held) this.deps.mark(group, { members: held.pausedMembers ?? [], closed: held.pausedClosed ?? [] });
      this.deps.changed();
      const why = [...(capped ? [`the chief starts at most ${CHIEF_RESUME_MAX} a call`] : []), ...(left ? ["there was no room under the agents' load budget"] : [])];
      return { kind: "focus-groups", done: `started ${launched} team members; ${left + capped} remain, since ${why.join(" and ")}: resume again to continue`,
        planned: toStart, remaining: left + capped, started: [...started.entries()].map(([from, session]) => ({ from, session })), reported,
        ...(snapshot.invalidMembers ? { invalidMembers: snapshot.invalidMembers } : {}) };
    }
    if (!launched && refused) {
      // Nothing started, and something was refused: the snapshot is all that is left of those members, so it stays.
      this.deps.changed();
      return { kind: "focus-groups", done: "nothing was started, so the team stays paused and its snapshot is kept", planned: toStart,
        started: [...started.entries()].map(([from, session]) => ({ from, session })), reported,
        ...(snapshot.invalidMembers ? { invalidMembers: snapshot.invalidMembers } : {}) };
    }
    this.deps.mark(group, {});
    this.deps.store.delete(group);
    this.deps.changed();
    return { kind: "focus-groups", done: `resumed ${started.size} team members`, planned: toStart,
      started: [...started.entries()].map(([from, session]) => ({ from, session })), reported,
      ...(snapshot.invalidMembers ? { invalidMembers: snapshot.invalidMembers } : {}) };
  }

  /** What a fork copies: a paused team's snapshot, else its running members. */
  private async forkMembers(group: string): Promise<PausedMember[]> {
    return this.deps.store.get(group)?.members ?? (await this.deps.members(group)).filter((member) => !member.protected).map((member) => member.saved);
  }

  private async fork(group: string, name: string, newWorktrees: boolean, host?: "terminal" | "background"): Promise<Record<string, unknown>> {
    return this.forkTree(group, [], name, newWorktrees, host);
  }

  /**
   * A fork of a team and the teams under it (`under`, parents first): a new team named `name` for the team, and under it
   * a copy of each of its teams, named for it ("Web copy"), with each member started as a fork in its own team's copy.
   * A copy that can't be made is reported with its members, and the teams under it with theirs.
   */
  private async forkTree(group: string, under: readonly string[], name: string, newWorktrees: boolean, host?: "terminal" | "background"): Promise<Record<string, unknown>> {
    const teams = [group, ...under];
    const members = new Map<string, PausedMember[]>();
    for (const id of teams) members.set(id, await this.forkMembers(id));
    if ([...members.values()].some((list) => list.length > PAUSED_TEAM_LIMITS.members)) return this.limit(new PausedTeamsLimit("too-many-members", PAUSED_TEAM_LIMITS.members));
    // Refuse before creating a team or starting anything: the original worktree may still have a live session in it.
    if (!newWorktrees && [...members.values()].some((list) => list.some((member) => member.worktree))) return this.no("a member uses a git worktree; pass --new-worktrees to fork it");
    const created = new Map<string, string>();
    const reported: Array<{ id: string; label: string; error: string }> = [];
    for (const id of teams) {
      const layout = this.deps.layout();
      const original = layout.groups.find((one) => one.id === id);
      const parent = id === group ? undefined : created.get(original?.parent ?? "");
      const made = id === group ? this.deps.newTeam(name)
        : parent ? this.deps.newTeam(uniqueTeamName(layout, `${original?.name ?? "Team"} copy`), parent) : { error: "the team above it wasn't copied" };
      if ("error" in made) {
        if (id === group) return this.no(made.error);
        for (const member of members.get(id) ?? []) reported.push({ id: member.sessionId, label: member.label, error: `its team's copy couldn't be made: ${made.error}` });
        continue;
      }
      created.set(id, made.id);
    }
    const started = new Map<string, string>();
    let lastStart: number | undefined;
    let left = false;
    for (const id of teams) {
      const copy = created.get(id);
      if (!copy) continue;
      for (const member of [...members.get(id)!].sort((a, b) => Number(b.lead === true) - Number(a.lead === true))) {
        if (!this.deps.eligible(id, member)) { reported.push({ id: member.sessionId, label: member.label, error: "no longer a member of this team" }); continue; }
        if (left || !(await this.room(lastStart))) { left = true; reported.push({ id: member.sessionId, label: member.label, error: "not started: no room under the agents' load budget" }); continue; }
        const result = await this.deps.start(member, true, newWorktrees, host);
        lastStart = this.deps.now();
        if ("error" in result) { reported.push({ id: member.sessionId, label: member.label, error: result.error }); continue; }
        try { this.deps.place(copy, member, result.sessionId, false, true); started.set(member.sessionId, result.sessionId); }
        catch (error) { reported.push({ id: member.sessionId, label: member.label, error: `started as ${result.sessionId}, but ${error instanceof Error ? error.message : String(error)}` }); }
      }
    }
    const all = teams.flatMap((id) => members.get(id)!);
    this.deps.restoreStarters(created.get(group)!, started, all, true);
    this.deps.changed();
    const invalidMembers = teams.reduce((sum, id) => sum + (this.deps.store.get(id)?.invalidMembers ?? 0), 0);
    return { kind: "focus-groups", done: `forked ${started.size} team members${under.length ? ` into ${created.size} teams` : ""}`, group: created.get(group)!, planned: all.length,
      started: [...started.entries()].map(([from, session]) => ({ from, session })), reported,
      ...(invalidMembers ? { invalidMembers } : {}) };
  }
}
