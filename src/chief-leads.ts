import { realpathSync, statSync } from "node:fs";
import { PROJECT_TEAM_LEAD } from "./agent-instructions.ts";
import { INBOX_LIMITS, type ChiefInbox, type InboxFile } from "./chief-inbox.ts";
import { projectTeam } from "./project-teams.ts";
import { provenCaller } from "./chief-route.ts";
import type { CallerBinding } from "./caller-session.ts";
import type { FocusGroupsRequest, SidebarGroups } from "./sidebar-groups.ts";

const DAY = 24 * 60 * 60_000;

/** A runaway's bound, not a ration: far more than a day's real work starts. */
const FRESH_LEADS_A_DAY = 40;

/**
 * Prove edits that could assign a lead or say where one starts, or claim the chief's or a lead's authority to rename a
 * team, set its priority or make one under it.
 */
export async function authorizeProjectEdit(request: FocusGroupsRequest, peerPid: number | null, deps: {
  walk(pid: number): Promise<CallerBinding>;
  isChief(id: string): boolean;
  /** `unproved`: why the caller the request named couldn't be proved, for a refusal that turns on who is asking. */
  edit(request: FocusGroupsRequest, unproved?: string): Record<string, unknown>;
  fresh(request: { caller: string; group: string; item: string }): Promise<Record<string, unknown>>;
}): Promise<Record<string, unknown>> {
  if (request.action === "lead-new") {
    const proven = await provenCaller(request.caller, peerPid, { chiefOnly: true, chiefAction: "sets a project team's lead", isChief: deps.isChief, walk: deps.walk });
    if ("error" in proven) return { kind: "focus-groups-error", error: proven.error };
    return deps.fresh({ ...request, caller: proven.caller });
  }
  // A lead or a folder is the chief's, or for a sub-team a lead's above it (sidebar-groups.ts `editSidebarGroups`): the
  // session is proved here, and what it may do is the edit's to say.
  if (request.action === "lead" || request.action === "folder") {
    const proven = await provenCaller(request.caller, peerPid, { chiefOnly: false, isChief: deps.isChief, walk: deps.walk });
    if ("error" in proven) return { kind: "focus-groups-error", error: proven.error };
    return deps.edit({ ...request, caller: proven.caller });
  }
  // A claim the socket can't prove is dropped, never refused: a leadless top-level team is anyone's to rename. An edit
  // that needed it says why it wasn't proved (a Codex thread on the shared app-server, say), not that the session may not.
  if ((request.action === "rename" || request.action === "priority" || request.action === "new") && request.caller) {
    const proven = await provenCaller(request.caller, peerPid, { chiefOnly: false, isChief: deps.isChief, walk: deps.walk });
    return "caller" in proven ? deps.edit({ ...request, caller: proven.caller }) : deps.edit({ ...request, caller: undefined }, proven.error);
  }
  return deps.edit(request);
}

export interface LeadStart { cwd: string; prompt: string; label: string; model: string; startedBy: string }

/** A start that failed before anything was launched: nothing may be running, so the allowance is given back. */
export class NotLaunched extends Error {}

export interface FreshLeadDeps {
  file: InboxFile;
  readable(): ChiefInbox;
  isChief(caller: string): boolean;
  enabled(): boolean;
  /** How many fresh leads a day; `FRESH_LEADS_A_DAY` when not given. */
  perDay?: number;
  model(): string;
  layout(): SidebarGroups;
  previousLeadRunning(group: string): boolean;
  reserve(group: string): boolean;
  release(group: string): void;
  /** Why the socket would refuse this start, if it would: asked before the allowance is touched. */
  check(request: LeadStart): string | undefined;
  /** Launch it. Throws `NotLaunched` when it failed before anything was launched; any other throw is an uncertain start. */
  start(request: LeadStart): Promise<{ sessionId: string } | { needsTrust: string } | { running: string }>;
  place(group: string, session: string): boolean;
  record(group: string, session: string, folder: string, name: string, goal: string | undefined, model: string): void;
  notify(body: string): Promise<void>;
  log(line: string): void;
  now(): number;
}

/** A fresh lead, after the daemon has proved the calling socket belongs to the chief. */
export class FreshLeads {
  constructor(private readonly deps: FreshLeadDeps) {}

  async start(request: { caller: string; group: string; item: string }): Promise<Record<string, unknown>> {
    const no = (error: string) => ({ kind: "focus-groups-error", error });
    if (!this.deps.isChief(request.caller)) return no("only the chief of staff can start a fresh project team lead");
    if (!this.deps.enabled()) return no("the user hasn't turned fresh leads on (chief-leads is off)");
    const group = projectTeam(this.deps.layout(), request.group);
    if (!group) return no("there is no such project team");
    if (group.lead) return no("the project team already has a lead; close and clear it first");
    if (this.deps.file.inbox.leadPending?.some((one) => one.group === group.id)) return no("a previous lead start may have succeeded; check sessions, then clear or set the lead before trying again");
    if (this.deps.previousLeadRunning(group.id)) return no("the previous lead is still running; close it first");
    // Only a folder the chief set (`teams folder`) or the user's template start did: one read off the team's sessions
    // could be steered by any agent, since any agent may add and remove them.
    const folder = group.folder;
    if (!folder) return no(`${group.name} has no folder for its lead: set one first with conch agent teams folder <team> <dir>`);
    try {
      if (realpathSync(folder) !== folder || !statSync(folder).isDirectory()) throw new Error();
    } catch { return no("the project team's folder is no longer an existing canonical folder"); }
    const item = this.deps.readable().items.find((one) => one.id === request.item);
    if (!item || item.status === "done" || item.status === "dropped" || item.unconfirmed) return no("--for must name a verified, open, confirmed inbox item");
    if (item.links.length >= INBOX_LIMITS.links) return no("the inbox item has no room for a link to the new session");
    const launch: LeadStart = { cwd: folder, prompt: PROJECT_TEAM_LEAD.brief(group.name, group.goal), label: PROJECT_TEAM_LEAD.label(group.name),
      model: this.deps.model(), startedBy: request.caller };
    // What the socket would refuse is refused here, before anything is counted: a start that can't launch uses nothing.
    const invalid = this.deps.check(launch);
    if (invalid) return no(`conch can't start that lead (${invalid}), so it started nothing`);
    const now = this.deps.now();
    const starts = (this.deps.file.inbox.leadStarts ?? []).map((at) => Math.min(at, now)).filter((at) => now - at < DAY);
    const perDay = this.deps.perDay ?? FRESH_LEADS_A_DAY;
    if (starts.length >= perDay) return no(`the chief has already started ${perDay} fresh leads in the last 24 hours`);
    if (!this.deps.reserve(group.id)) return no("a lead is already starting for that project team");
    const safeName = group.name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
    // Reserve the allowance before launching: a crash during a start must not reset the limit.
    const before = this.deps.file.inbox;
    if (!this.deps.file.save({ ...before, leadStarts: [...starts, now], leadPending: [...(before.leadPending ?? []), { group: group.id, item: request.item, at: now }] })) {
      this.deps.file.save(before);
      this.deps.release(group.id);
      return no("conch couldn't save the fresh lead limit, so it started nothing");
    }
    // Reached only before a launch: the reservation goes back unused.
    const giveBack = () => {
      const held = this.deps.file.inbox;
      const kept = [...(held.leadStarts ?? [])];
      const index = kept.lastIndexOf(now);
      if (index >= 0) kept.splice(index, 1);
      this.deps.file.save({ ...held, leadStarts: kept, leadPending: (held.leadPending ?? []).filter((one) => one.group !== group.id) });
    };
    try {
      const { model } = launch;
      let result: Awaited<ReturnType<FreshLeadDeps["start"]>>;
      try {
        result = await this.deps.start(launch);
      } catch (error) {
        if (error instanceof NotLaunched) {
          giveBack();
          return no(`conch started nothing: ${error.message}`);
        }
        this.deps.log(`fresh lead for project team ${group.id}, inbox item ${request.item}: start uncertain`);
        try { await this.deps.notify(`A fresh lead may have started for ${safeName}; check sessions.`); } catch { /* the start remains uncertain */ }
        return no(`the lead may have started, but conch couldn't confirm it: ${error instanceof Error ? error.message : String(error)}; check sessions before trying again`);
      }
      if ("needsTrust" in result) {
        giveBack();
        return no(`refused: Claude Code doesn't trust ${result.needsTrust} yet, so conch started nothing there. Ask the user to start it from conch's New session sheet, which asks them whether to trust the folder, or name a folder it trusts`);
      }
      if (!("sessionId" in result)) {
        this.deps.log(`fresh lead for project team ${group.id}, inbox item ${request.item}: running without a session id`);
        try { await this.deps.notify(`A fresh lead started for ${safeName}, but its session wasn't found.`); } catch { /* said in the answer */ }
        return no(`the lead may be running in ${result.running}, but conch hasn't seen its session id; check sessions before trying again`);
      }
      const session = result.sessionId;
      let problem: string | undefined;
      try {
        if (!this.deps.place(group.id, session)) problem = "the project team was removed or acquired a lead during the start";
        else this.deps.record(group.id, session, folder, group.name, group.goal, model);
      } catch (error) { problem = `conch couldn't record the team: ${error instanceof Error ? error.message : String(error)}`; }
      const inbox = this.deps.file.inbox;
      const current = inbox.items.find((one) => one.id === request.item);
      if (!current || current.links.length >= INBOX_LIMITS.links || !this.deps.file.save({ ...inbox, leadPending: problem ? inbox.leadPending : (inbox.leadPending ?? []).filter((one) => one.group !== group.id), items: inbox.items.map((one) => one.id === request.item
        ? { ...one, links: [...one.links, { kind: "session" as const, ref: session }] } : one) })) {
        problem ??= "conch couldn't link the session on the inbox item";
      }
      this.deps.log(`fresh lead ${session} for project team ${group.id}, inbox item ${request.item}${problem ? `: ${problem}` : ""}`);
      try { await this.deps.notify(`Started a fresh lead for ${safeName}.`); }
      catch (error) { problem ??= `conch couldn't send the notice: ${error instanceof Error ? error.message : String(error)}`; }
      return problem ? no(`lead ${session} started, but ${problem}; check it before trying again`)
        : { kind: "focus-groups", done: `started a fresh lead for ${group.name}`, group: group.id, session, item: request.item };
    } finally { this.deps.release(group.id); }
  }
}
