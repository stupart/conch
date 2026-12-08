import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { APP_UPDATED, type AppPeers } from "./app-peer.ts";
import type { ConnectionPeer } from "./socket-ownership.ts";
import { ControlFrameReader, encodeControlFrame } from "./control-framing.ts";
import { conchHome } from "./home.ts";
import { oneLine } from "./one-line.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * The user's own sidebar groups, and the order he dragged sessions and sections into (2026-11-12).
 *
 * The user asked for drag and drop to organize it. The sidebar grouped sessions by the folder each runs in,
 * and only the folders could be dragged, their order kept in the Mac app alone. Now he can make groups of his own (by
 * project, say), drag a session into one, and order sessions within any section. A session he hasn't placed stays
 * under its folder, as before.
 *
 * The daemon owns the file and publishes it with the sessions (`PublishedState.sidebarGroups`), so the phone draws the
 * same list; the Mac app works out each change (ConchDesign/SidebarLayout.swift, where the rules are tested) and sends
 * the whole layout back, which is checked here and saved as sent. Last write wins, which with one Mac editing it is
 * the only write.
 *
 * Project teams organize the sidebar without moving sessions. Each has a priority that orders the hand-off
 * (event-queue.ts `takeNextQueuedEvent`). `conch agent teams` edits them here through the daemon (`editSidebarGroups`),
 * as the Mac's save does, so the Mac and the phone redraw at once.
 *
 * 2026-11-29: the user asked for his messages to go, unchanged, to the right team lead, who does the work or routes it
 * on. A project team may have a lead: the session the chief of staff routes the group's work to when no session is on
 * it already (chief-route.ts). One lead a group, and a session leads one group at most.
 */
export interface SidebarGroups {
  v: 1;
  /**
   * His project teams, by id (`group:…`), the name he gave each, its priority (absent is working, the default), and its
   * lead's session id. A lead that isn't running is kept, and shown as none. `startedBy`: the agent session whose
   * template start made the team (project-teams.ts); such a team has no goal of the user's. `paused`: its members were
   * closed by a team pause; `pausedMembers`: the sessions that pause recorded (team-pause.ts), conch's own word for who
   * may be started again, whatever its snapshot file says; `pausedClosed`: those of them the pause itself closed, or saw
   * stop while it waited, the only ones a resume starts. `pausedCount`, `pausePending` (a pause underway or partial) and
   * `pausedRunning` (how many of its members still run then) are published, never saved.
   */
  groups: Array<{ id: string; name: string; priority?: FocusPriority; lead?: string; previousLead?: string; folder?: string; goal?: string; template?: string; startedBy?: string; paused?: true; pausedMembers?: string[]; pausedClosed?: string[]; pausedCount?: number; pausePending?: true; pausedRunning?: number }>;
  /** Which group each session was put in, by session id. A session in none is under its folder. */
  placements: Record<string, string>;
  /** Each section's sessions in the order he dragged them, by section: a group's id or a folder's path. */
  rows: Record<string, string[]>;
  /** The sections' order: group ids and folder paths. Those never placed follow, as they arrive. */
  sections: string[];
}

export const EMPTY_SIDEBAR_GROUPS: SidebarGroups = { v: 1, groups: [], placements: {}, rows: {}, sections: [] };

/**
 * A project team's priority, in hand-off order: a queued top session is taken before a working one, and a working one
 * before a shelf one (`FOCUS_RANK`). Any number of groups may share one. Shelf is last, never silenced. A session in no
 * project team is working, so a group left at the default changes nothing.
 */
export const FOCUS_PRIORITIES = ["top", "working", "shelf"] as const;
export type FocusPriority = (typeof FOCUS_PRIORITIES)[number];
export const FOCUS_RANK: Readonly<Record<FocusPriority, number>> = { top: 0, working: 1, shelf: 2 };
export const isFocusPriority = (value: unknown): value is FocusPriority =>
  typeof value === "string" && (FOCUS_PRIORITIES as readonly string[]).includes(value);

/**
 * ponytail: a placement or a section's order outlives its session on purpose (a session resumed tomorrow keeps its
 * place), so nothing prunes them by liveness; these caps keep a year of sessions from growing the file without bound.
 * The Mac drops the oldest placements first (SidebarLayout.capped); the daemon, only to make room, those of sessions
 * gone a month or more (`layoutForSave`).
 */
/** The most sessions a paused team records (paused-teams.ts `PAUSED_TEAM_LIMITS`). */
const PAUSED_MEMBERS_MAX = 50;
export const SIDEBAR_LIMITS = { groups: 64, name: 60, placements: 2_000, sections: 500, rowsPerSection: 500, id: 200, path: 4_096 } as const;

export function sidebarGroupsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "sidebar-groups.json");
}

const GROUP_ID = /^group:[A-Za-z0-9-]{1,64}$/;
export const isSidebarGroupId = (value: unknown): value is string => typeof value === "string" && GROUP_ID.test(value);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const sessionKey = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= SIDEBAR_LIMITS.id && !CONTROL.test(value);
const sectionKey = (value: unknown): value is string =>
  typeof value === "string" && (GROUP_ID.test(value) || (value.startsWith("/") && value.length <= SIDEBAR_LIMITS.path && !CONTROL.test(value)));
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A layout as the Mac sent it, checked field by field; the error names what was wrong. */
export function validateSidebarGroups(value: unknown, options: { templateExists?(id: string): boolean; preserveStoredFolders?: boolean } = {}): { ok: true; value: SidebarGroups } | { ok: false; error: string } {
  if (!object(value) || value.v !== 1) return { ok: false, error: "a sidebar layout is version 1" };
  const { groups, placements, rows, sections } = value;
  if (!Array.isArray(groups) || groups.length > SIDEBAR_LIMITS.groups) return { ok: false, error: `at most ${SIDEBAR_LIMITS.groups} project teams` };
  const ids = new Set<string>();
  const names = new Set<string>();
  const kept: SidebarGroups["groups"] = [];
  for (const group of groups) {
    if (!object(group) || typeof group.id !== "string" || !GROUP_ID.test(group.id) || ids.has(group.id)) return { ok: false, error: "each project team has an id of its own" };
    const name = typeof group.name === "string" ? group.name.trim() : "";
    if (!name || name.length > SIDEBAR_LIMITS.name || CONTROL.test(name)) return { ok: false, error: `a project team's name is 1–${SIDEBAR_LIMITS.name} printable characters` };
    if (names.has(name.toLowerCase())) return { ok: false, error: `there is already a project team called ${name}` };
    ids.add(group.id);
    names.add(name.toLowerCase());
    // Kept only when it isn't the default: a file says working by leaving it out. One this daemon doesn't know reads as
    // working, as an older daemon (which keeps no priority at all) reads every one: a group is never lost over it.
    const priority = isFocusPriority(group.priority) && group.priority !== "working" ? group.priority : undefined;
    if (group.lead !== undefined && !sessionKey(group.lead)) return { ok: false, error: "a project team's lead is a session id" };
    if (group.previousLead !== undefined && !sessionKey(group.previousLead)) return { ok: false, error: "a project team's previous lead is a session id" };
    if (group.lead !== undefined && kept.some((one) => one.lead === group.lead)) return { ok: false, error: `${group.lead} leads two project teams; a session leads one at most` };
    let folder: string | undefined;
    if (group.folder !== undefined) {
      if (typeof group.folder !== "string" || !group.folder.startsWith("/") || group.folder.length > SIDEBAR_LIMITS.path || CONTROL.test(group.folder)) return { ok: false, error: "a project team's folder is an absolute folder that exists" };
      if (options.preserveStoredFolders) folder = group.folder;
      else {
        try { folder = realpathSync(group.folder); if (!statSync(folder).isDirectory()) throw new Error(); }
        catch { return { ok: false, error: "a project team's folder is an absolute folder that exists" }; }
      }
    }
    if (group.goal !== undefined && !oneLine(group.goal, 200)) return { ok: false, error: "a project team's goal is one line of at most 200 characters" };
    if (group.startedBy !== undefined && !sessionKey(group.startedBy)) return { ok: false, error: "a project team's starting agent is a session id" };
    if (group.template !== undefined && (typeof group.template !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(group.template)
      || (options.templateExists && !options.templateExists(group.template)))) return { ok: false, error: "a project team's template must name an existing team template" };
    // Read leniently, as the snapshot's members are: an entry that isn't a session id is dropped, never the layout.
    const sessionList = (value: unknown) => Array.isArray(value) ? [...new Set((value as unknown[]).filter(sessionKey))].slice(0, PAUSED_MEMBERS_MAX) : [];
    const pausedMembers = sessionList(group.pausedMembers);
    const pausedClosed = sessionList(group.pausedClosed).filter((id) => pausedMembers.includes(id));
    kept.push({ id: group.id, name, ...(priority ? { priority } : {}), ...(group.lead !== undefined ? { lead: group.lead as string } : {}),
      ...(typeof group.previousLead === "string" ? { previousLead: group.previousLead } : {}),
      ...(folder ? { folder } : {}),
      ...(typeof group.goal === "string" ? { goal: group.goal } : {}), ...(typeof group.template === "string" ? { template: group.template } : {}),
      ...(typeof group.startedBy === "string" ? { startedBy: group.startedBy } : {}), ...(group.paused === true ? { paused: true as const } : {}),
      ...(pausedMembers.length ? { pausedMembers } : {}), ...(pausedClosed.length ? { pausedClosed } : {}) });
  }
  if (!object(placements) || Object.keys(placements).length > SIDEBAR_LIMITS.placements) return { ok: false, error: `at most ${SIDEBAR_LIMITS.placements} placements` };
  const placed: Record<string, string> = {};
  for (const [session, group] of Object.entries(placements)) {
    if (!sessionKey(session) || typeof group !== "string") return { ok: false, error: "a placement is a session id and a group id" };
    // A group deleted in the same change takes its placements with it.
    if (ids.has(group)) placed[session] = group;
  }
  if (!object(rows) || Object.keys(rows).length > SIDEBAR_LIMITS.sections) return { ok: false, error: `at most ${SIDEBAR_LIMITS.sections} ordered sections` };
  const ordered: Record<string, string[]> = {};
  for (const [section, order] of Object.entries(rows)) {
    if (!sectionKey(section) || !Array.isArray(order) || order.length > SIDEBAR_LIMITS.rowsPerSection || !order.every(sessionKey)) {
      return { ok: false, error: "a section's order is its id and its sessions' ids" };
    }
    if (GROUP_ID.test(section) && !ids.has(section)) continue;
    ordered[section] = [...new Set(order as string[])];
  }
  if (!Array.isArray(sections) || sections.length > SIDEBAR_LIMITS.sections || !sections.every(sectionKey)) {
    return { ok: false, error: "the sections' order is group ids and folder paths" };
  }
  const order = [...new Set(sections as string[])].filter((section) => !GROUP_ID.test(section) || ids.has(section));
  return { ok: true, value: { v: 1, groups: kept, placements: placed, rows: ordered, sections: order } };
}

/**
 * The saved layout; the empty one when there is none yet, or it can't be read (it is never half-read). One that can't
 * be read is set aside beside it (`.unreadable-<ms>`), never overwritten by the next save, and said in `log`.
 */
export function readSidebarGroups(path = sidebarGroupsPath(), log: (line: string) => void = () => {}): SidebarGroups {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return EMPTY_SIDEBAR_GROUPS; }
  let why: string;
  try {
    // A folder that was valid when set may since have gone away. Keep the team; a future start checks the folder again.
    const checked = validateSidebarGroups(JSON.parse(raw), { preserveStoredFolders: true });
    if (checked.ok) return checked.value;
    why = checked.error;
  } catch { why = "it isn't JSON"; }
  const aside = `${path}.unreadable-${Date.now()}`;
  try {
    renameSync(path, aside);
    log(`project teams: ${path} didn't read back (${why}), so the sidebar starts empty; it was set aside as ${aside}`);
  } catch (error) {
    log(`project teams: ${path} didn't read back (${why}), and couldn't be set aside: ${error instanceof Error ? error.message : String(error)}`);
  }
  return EMPTY_SIDEBAR_GROUPS;
}

/** A placement whose session has been gone this long may make room once the file holds as many as conch keeps. */
export const PLACEMENT_GONE_MS = 30 * 24 * 60 * 60_000;

/**
 * A layout the daemon is about to save, made to fit and checked as a save is, so a file that wouldn't read back is never
 * written. Past `SIDEBAR_LIMITS.placements`, the placements of sessions gone longest go first: gone `PLACEMENT_GONE_MS`
 * or more (`lastActive`; nothing known is longest), never a team's lead's or a running session's (`running`). Refused,
 * with why, when it still doesn't check: the daemon keeps the layout it has.
 */
export function layoutForSave(next: SidebarGroups, options: { running(session: string): boolean; lastActive(session: string): number | undefined; now: number }):
  { ok: true; value: SidebarGroups; pruned: string[] } | { ok: false; error: string } {
  const sessions = Object.keys(next.placements);
  const over = sessions.length - SIDEBAR_LIMITS.placements;
  let pruned: string[] = [];
  if (over > 0) {
    const leads = new Set(next.groups.flatMap((group) => group.lead ? [group.lead] : []));
    const gone = sessions.filter((session) => !leads.has(parseWindowKey(session).sessionId) && !options.running(session))
      .map((session) => ({ session, at: options.lastActive(session) ?? 0 }))
      .filter(({ at }) => options.now - at >= PLACEMENT_GONE_MS)
      .sort((a, b) => a.at - b.at || a.session.localeCompare(b.session));
    if (gone.length >= over) pruned = gone.slice(0, over).map(({ session }) => session);
  }
  const placements = { ...next.placements };
  for (const session of pruned) delete placements[session];
  const checked = validateSidebarGroups({ ...next, placements }, { preserveStoredFolders: true });
  return checked.ok ? { ok: true, value: checked.value, pruned } : checked;
}

/** Saved whole, replaced atomically, readable by this user only. */
export function writeSidebarGroups(layout: SidebarGroups, path = sidebarGroupsPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(layout, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch { /* renamed */ }
  }
}

/**
 * The Mac app's save, with each group's lead the daemon holds and no other: the app doesn't send leads, a drag in the
 * sidebar would otherwise take every one away, and a lead is set only by the chief of staff (`editSidebarGroups`), so
 * one a save names, from whatever wrote it, is not taken.
 */
export function keepLeads(saved: SidebarGroups, held: SidebarGroups): SidebarGroups {
  const groups = saved.groups.map(({ lead: _named, previousLead: _previous, folder: _folder, goal: _goal, template: _template, startedBy: _by, paused: _paused, pausedMembers: _members, pausedClosed: _closed, pausedCount: _count, pausePending: _pending, pausedRunning: _running, ...group }) => {
    const existing = held.groups.find((one) => one.id === group.id);
    return { ...group, ...(existing?.lead ? { lead: existing.lead } : {}), ...(existing?.previousLead ? { previousLead: existing.previousLead } : {}), ...(existing?.folder ? { folder: existing.folder } : {}),
      ...(existing?.goal ? { goal: existing.goal } : {}), ...(existing?.template ? { template: existing.template } : {}), ...(existing?.startedBy ? { startedBy: existing.startedBy } : {}),
      ...(existing?.paused ? { paused: true as const } : {}), ...(existing?.pausedMembers ? { pausedMembers: existing.pausedMembers } : {}),
      ...(existing?.pausedClosed ? { pausedClosed: existing.pausedClosed } : {}) };
  });
  return { ...saved, groups };
}

/**
 * How long a layout save may spend making sure it came from the app (its Info.plist, `codesign`) before it is refused:
 * under the 3 s the Mac app waits (StateStore.swift `saveSidebarGroups`), so what the app shows is what happened, never
 * "Daemon did not reply" for a move the daemon then saves. The check carries on, and a retry finds its answer.
 */
const APP_CHECK_MS = 2_000;
const APP_CHECK_LATE = "conch took too long to make sure this came from conch's Mac app: try again";

/**
 * The daemon's answer to a save of the whole layout (control-server.ts `sidebarGroups.save`): only conch's Mac app's is
 * saved (app-peer.ts `AppPeers.refusal`), with the leads the daemon holds (`keepLeads`, read once the app is known);
 * agents make one change at a time with `conch agent teams`.
 */
export function appLayoutSave(deps: {
  peers: Pick<AppPeers, "refusal">;
  held(): SidebarGroups;
  save(layout: SidebarGroups): { ok: true; value: SidebarGroups } | { ok: false; error: string };
  checkMs?: number;
}): (saved: SidebarGroups, peer: ConnectionPeer | null) => Promise<Record<string, unknown>> {
  return async (saved, peer) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), deps.checkMs ?? APP_CHECK_MS); });
    const refused = await Promise.race([deps.peers.refusal(peer), late]).finally(() => clearTimeout(timer));
    if (refused === "late") return { kind: "sidebar-groups-error", error: APP_CHECK_LATE };
    // Said to the Mac app as much as to an agent; an app updated under itself only needs reopening.
    if (refused) return { kind: "sidebar-groups-error", error: refused === APP_UPDATED ? refused : `${refused}. Agents change one project team at a time with conch agent teams.` };
    const result = deps.save(keepLeads(saved, deps.held()));
    return result.ok ? { kind: "sidebar-groups", layout: result.value } : { kind: "sidebar-groups-error", error: result.error };
  };
}

/** Whether a layout says anything: an empty one isn't published, and an app then groups by folder alone. */
export function hasSidebarGroups(layout: SidebarGroups): boolean {
  return layout.groups.length > 0 || layout.sections.length > 0 || Object.keys(layout.rows).length > 0;
}

export interface SidebarGroupsRequest {
  kind: "sidebar-groups";
  layout: SidebarGroups;
}

/** The Mac app's whole layout after a change. Null for any other body. */
export function decodeSidebarGroupsRequest(body: unknown): SidebarGroupsRequest | { error: string } | null {
  if (!object(body) || body.kind !== "sidebar-groups") return null;
  const checked = validateSidebarGroups(body.layout);
  return checked.ok ? { kind: "sidebar-groups", layout: checked.value } : { error: checked.error };
}

// ---- Project teams' priority, for the hand-off ----

/**
 * The session a family is placed by: itself, or the session above it (a subagent's, or the one that started it),
 * followed up while that one is on the list, as the Mac's `SessionGrouping.roots` has it. A child is drawn wherever
 * its head is, so its hand-off is the head's too. A cycle stops at the first id seen twice.
 */
export function familyHead(sessionId: string, parentOf: (sessionId: string) => string | undefined): string {
  const seen = new Set([sessionId]);
  let current = sessionId;
  for (let above = parentOf(current); above !== undefined && !seen.has(above); above = parentOf(current)) {
    seen.add(above);
    current = above;
  }
  return current;
}

/**
 * The layout with a newly started session in its starter's project team (`starterTeam`), or undefined when it stays
 * where it is: its starter is in no team or is the chief of staff (what the chief starts is for whichever team it
 * names), the team is paused or gone, or the session already has a place or leads a team.
 */
export function joinStartersTeam(
  layout: SidebarGroups, sessionId: string, starterTeam: string | undefined, starter: { chief: boolean; paused: boolean },
): SidebarGroups | undefined {
  if (starterTeam === undefined || starter.chief || starter.paused || !layout.groups.some((group) => group.id === starterTeam)) return undefined;
  if (layout.placements[sessionId] !== undefined || layout.groups.some((group) => group.lead === sessionId)) return undefined;
  return { ...layout, placements: { ...layout.placements, [sessionId]: starterTeam } };
}

/** Which tier a session is handed off in: its family's project team's priority, else working. */
export function focusPriority(layout: SidebarGroups, sessionId: string, parentOf: (sessionId: string) => string | undefined = () => undefined): FocusPriority {
  const head = familyHead(sessionId, parentOf);
  // A lead is kept by session id; a window of a shared session is keyed `id#pid` (window-key.ts).
  const lead = layout.groups.find((group) => group.lead === parseWindowKey(head).sessionId);
  if (lead) return lead.priority ?? "working";
  const placed = layout.placements[head];
  if (placed === undefined) return "working";
  return layout.groups.find((group) => group.id === placed)?.priority ?? "working";
}

// ---- `conch agent teams`: an agent's edit, applied by the daemon ----

/** Project teams keep the existing `focus-groups` and `sidebar-groups` wire names and `group:` ids for compatibility. */
export type FocusGroupsRequest = { kind: "focus-groups" } & (
  | { action: "list" }
  | { action: "new"; name: string; priority?: FocusPriority }
  /** `caller`: the session the CLI verified, when it could. A group with a lead is renamed by the chief of staff only. */
  | { action: "rename"; group: string; name: string; caller?: string }
  | { action: "priority"; group: string; priority: FocusPriority }
  | { action: "add"; group: string; sessions: string[] }
  | { action: "remove"; sessions: string[] }
  /** `session` null: the group has no lead now. `caller`, the session the CLI verified: only the chief of staff's is taken. */
  | { action: "lead"; group: string; session: string | null; caller: string }
  | { action: "lead-new"; group: string; item: string; caller: string }
  | { action: "pause"; group: string; caller?: string; whenIdle?: true; preview?: true }
  | { action: "resume"; group: string; caller?: string; item?: string; preview?: true; host?: "terminal" | "background" }
  | { action: "fork"; group: string; name: string; caller?: string; newWorktrees?: true; host?: "terminal" | "background"; preview?: true }
  /** Where a fresh lead starts (chief-leads.ts): an absolute folder that exists, set by the chief of staff alone, as `lead`. */
  | { action: "folder"; group: string; folder: string; caller: string }
);

const FOCUS_ACTIONS = new Set(["list", "new", "rename", "priority", "add", "remove", "lead", "lead-new", "folder", "pause", "resume", "fork"]);

/** An agent's project-team request, checked field by field. Null for any other body. */
export function decodeFocusGroupsRequest(body: unknown): FocusGroupsRequest | { error: string } | null {
  if (!object(body) || body.kind !== "focus-groups") return null;
  const { action } = body;
  if (typeof action !== "string" || !FOCUS_ACTIONS.has(action)) return { error: "action is list, new, rename, priority, add, remove, lead or folder" };
  const text = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL.test(value);
  const sessions = Array.isArray(body.sessions) && body.sessions.length > 0 && body.sessions.length <= SIDEBAR_LIMITS.rowsPerSection
    && body.sessions.every(sessionKey) ? [...new Set(body.sessions as string[])] : undefined;
  if (action === "list") return { kind: "focus-groups", action };
  if ((action === "new" || action === "rename") && !text(body.name, SIDEBAR_LIMITS.name)) return { error: `a project team's name is 1–${SIDEBAR_LIMITS.name} printable characters` };
  if (action !== "new" && action !== "remove" && !text(body.group, SIDEBAR_LIMITS.id)) return { error: "name the project team by name or id" };
  if (action === "new") {
    if (body.priority !== undefined && !isFocusPriority(body.priority)) return { error: "priority is top, working or shelf" };
    return { kind: "focus-groups", action, name: body.name as string, ...(body.priority ? { priority: body.priority as FocusPriority } : {}) };
  }
  if (action === "rename") return { kind: "focus-groups", action, group: body.group as string, name: body.name as string, ...(sessionKey(body.caller) ? { caller: body.caller } : {}) };
  if (action === "pause" || action === "resume" || action === "fork") {
    if (body.caller !== undefined && !sessionKey(body.caller)) return { error: "caller is the calling session's id" };
    const caller = sessionKey(body.caller) ? { caller: body.caller } : {};
    const group = body.group as string;
    if (action === "pause") {
      if (body.whenIdle !== undefined && body.whenIdle !== true) return { error: "whenIdle must be true when present" };
      if (body.preview !== undefined && body.preview !== true) return { error: "preview must be true when present" };
      return { kind: "focus-groups", action, group, ...caller, ...(body.whenIdle === true ? { whenIdle: true as const } : {}),
        ...(body.preview === true ? { preview: true as const } : {}) };
    }
    if (action === "resume") {
      if (body.item !== undefined && !sessionKey(body.item)) return { error: "item is the inbox item's id" };
      if (body.preview !== undefined && body.preview !== true) return { error: "preview must be true when present" };
      if (body.host !== undefined && body.host !== "terminal" && body.host !== "background") return { error: "host is terminal or background" };
      return { kind: "focus-groups", action, group, ...caller, ...(typeof body.item === "string" ? { item: body.item } : {}), ...(body.preview === true ? { preview: true as const } : {}),
        ...(body.host ? { host: body.host as "terminal" | "background" } : {}) };
    }
    if (!text(body.name, SIDEBAR_LIMITS.name)) return { error: `a project team's name is 1–${SIDEBAR_LIMITS.name} printable characters` };
    if (body.newWorktrees !== undefined && body.newWorktrees !== true) return { error: "newWorktrees must be true when present" };
    if (body.preview !== undefined && body.preview !== true) return { error: "preview must be true when present" };
    if (body.host !== undefined && body.host !== "terminal" && body.host !== "background") return { error: "host is terminal or background" };
    return { kind: "focus-groups", action, group, name: body.name as string, ...caller, ...(body.newWorktrees === true ? { newWorktrees: true as const } : {}),
      ...(body.host ? { host: body.host as "terminal" | "background" } : {}), ...(body.preview === true ? { preview: true as const } : {}) };
  }
  if (action === "lead-new") {
    if (!sessionKey(body.item)) return { error: "item is the inbox item's id" };
    if (!sessionKey(body.caller)) return { error: "caller is the calling session's id" };
    return { kind: "focus-groups", action, group: body.group as string, item: body.item, caller: body.caller };
  }
  if (action === "folder") {
    if (typeof body.folder !== "string" || !body.folder.startsWith("/") || body.folder.length > SIDEBAR_LIMITS.path || CONTROL.test(body.folder)) return { error: "folder is an absolute folder that exists" };
    if (!sessionKey(body.caller)) return { error: "caller is the calling session's id: only the chief of staff sets a project team's folder" };
    return { kind: "focus-groups", action, group: body.group as string, folder: body.folder, caller: body.caller };
  }
  if (action === "lead") {
    if (body.session !== null && !sessionKey(body.session)) return { error: "session is the lead's session id, or null for none" };
    if (!sessionKey(body.caller)) return { error: "caller is the calling session's id: only the chief of staff sets a lead" };
    return { kind: "focus-groups", action, group: body.group as string, session: body.session as string | null, caller: body.caller };
  }
  if (action === "priority") {
    if (!isFocusPriority(body.priority)) return { error: "priority is top, working or shelf" };
    return { kind: "focus-groups", action, group: body.group as string, priority: body.priority };
  }
  if (!sessions) return { error: "sessions is a list of session ids" };
  return action === "add" ? { kind: "focus-groups", action, group: body.group as string, sessions } : { kind: "focus-groups", action: "remove", sessions };
}

/** A group named by its id, or by its name in any case (names are one each, whatever the case). */
function findGroup(layout: SidebarGroups, ref: string): SidebarGroups["groups"][number] | undefined {
  const wanted = ref.trim();
  return layout.groups.find((group) => group.id === wanted) ?? layout.groups.find((group) => group.name.toLowerCase() === wanted.toLowerCase());
}

function noSuchGroup(layout: SidebarGroups, ref: string): { ok: false; error: string } {
  const names = layout.groups.map((group) => group.name);
  return { ok: false, error: `no project team called ${JSON.stringify(ref.trim())}; ${names.length ? `there are ${names.join(", ")}` : "there are none yet (teams new makes one)"}` };
}

/**
 * One change from `conch agent teams`, applied to the layout the daemon holds; what it did, in a line, or why not.
 * The result is checked again as a save is (`validateSidebarGroups`) before it is kept.
 *
 * - **new**: at the top of the list, as the Mac's New project team puts one, when the list has an order of its own.
 *   When it has none yet (`sections` empty: the user never arranged anything) the order is left alone, so the Mac's own
 *   folder order, which only it keeps until then, isn't replaced by one the daemon can't see; the Mac draws the group
 *   after the folders that order names.
 * - **add**: only a session at the top of its family, as the Mac moves only those; a subagent or a started session
 *   goes wherever the session above it goes (`headOf` names it). A session not running now may be placed, for when it
 *   is back, as the Mac keeps one's place.
 * - **remove**: back under its folder; one in no group is left as it is.
 * - **lead**: set or cleared by the chief of staff alone (`isChief`), since the chief routes the user's words to a lead:
 *   a session that could name itself one would be sent them. A session at the top of its family, leading no other group.
 * - **folder**: where a fresh lead starts, set by the chief alone, as a lead is: canonical, so a link moved later doesn't
 *   move the lead.
 */
export function editSidebarGroups(
  layout: SidebarGroups,
  request: Exclude<FocusGroupsRequest, { action: "list" | "lead-new" | "pause" | "resume" | "fork" }>,
  options: {
    newId(): string; headOf(sessionId: string): string; isChief?(sessionId: string): boolean;
    /** Why the chief may not point this team at this canonical folder (chief-session.ts `teamFolderRefusal`), or undefined. */
    folderRefusal?(group: string, folder: string): string | undefined;
  },
): { ok: true; value: SidebarGroups; said: string } | { ok: false; error: string } {
  const next: SidebarGroups = { ...layout, groups: layout.groups.map((group) => ({ ...group })), placements: { ...layout.placements }, sections: [...layout.sections] };
  const nameProblem = (name: string, renaming?: string): string | undefined => {
    const trimmed = name.trim();
    const other = layout.groups.find((group) => group.id !== renaming && group.name.toLowerCase() === trimmed.toLowerCase());
    return other ? `there is already a project team called ${other.name}` : undefined;
  };
  switch (request.action) {
    case "new": {
      const name = request.name.trim();
      const problem = nameProblem(name);
      if (problem) return { ok: false, error: problem };
      if (layout.groups.length >= SIDEBAR_LIMITS.groups) return { ok: false, error: `that's as many project teams as conch keeps (${SIDEBAR_LIMITS.groups})` };
      const id = options.newId();
      const priority = request.priority && request.priority !== "working" ? request.priority : undefined;
      next.groups.push({ id, name, ...(priority ? { priority } : {}) });
      if (next.sections.length) next.sections.unshift(id);
      return { ok: true, value: next, said: `made ${name} (${request.priority ?? "working"})` };
    }
    case "rename": {
      const group = findGroup(next, request.group);
      if (!group) return noSuchGroup(layout, request.group);
      // The chief routes by a group's name and its lead together: a lead must not rename its way to another's work.
      if (group.lead && !(request.caller && options.isChief?.(request.caller))) {
        return { ok: false, error: `${group.name} has a lead, so only conch's chief of staff renames it: ask the user to tell it` };
      }
      const name = request.name.trim();
      const problem = nameProblem(name, group.id);
      if (problem) return { ok: false, error: problem };
      const was = group.name;
      group.name = name;
      return { ok: true, value: next, said: `renamed ${was} to ${name}` };
    }
    case "priority": {
      const group = findGroup(next, request.group);
      if (!group) return noSuchGroup(layout, request.group);
      if (request.priority === "working") delete group.priority;
      else group.priority = request.priority;
      return { ok: true, value: next, said: `${group.name} is ${request.priority}` };
    }
    case "add": {
      const group = findGroup(next, request.group);
      if (!group) return noSuchGroup(layout, request.group);
      for (const session of request.sessions) {
        const head = options.headOf(session);
        if (head !== session) return { ok: false, error: `${session} goes with the session above it, ${head}: put that one in instead` };
      }
      // Past the cap, the daemon's save makes room or refuses (`layoutForSave`).
      for (const session of request.sessions) next.placements[session] = group.id;
      return { ok: true, value: next, said: `put ${request.sessions.join(", ")} in ${group.name}` };
    }
    case "remove": {
      const out = request.sessions.filter((session) => next.placements[session] !== undefined);
      for (const session of out) delete next.placements[session];
      const stayed = request.sessions.filter((session) => !out.includes(session));
      return {
        ok: true,
        value: next,
        said: [out.length ? `took ${out.join(", ")} out of their project teams` : "", stayed.length ? `${stayed.join(", ")} ${stayed.length === 1 ? "was" : "were"} in none` : ""].filter(Boolean).join("; "),
      };
    }
    case "lead": {
      if (!options.isChief?.(request.caller)) return { ok: false, error: "only conch's chief of staff sets a project team's lead, at the user's word: ask the user to tell it" };
      const group = findGroup(next, request.group);
      if (!group) return noSuchGroup(layout, request.group);
      if (request.session === null) {
        if (group.lead) group.previousLead = group.lead;
        delete group.lead;
        return { ok: true, value: next, said: `${group.name} has no lead` };
      }
      const head = options.headOf(request.session);
      if (head !== request.session) return { ok: false, error: `${request.session} goes with the session above it, ${head}: make that one the lead instead` };
      const other = next.groups.find((one) => one.id !== group.id && one.lead === request.session);
      if (other) return { ok: false, error: `${request.session} leads ${other.name} already, and a session leads one project team at most: teams lead ${other.name} none first` };
      group.lead = request.session;
      delete group.previousLead;
      return { ok: true, value: next, said: `${request.session} leads ${group.name}` };
    }
    case "folder": {
      if (!options.isChief?.(request.caller)) return { ok: false, error: "only conch's chief of staff sets a project team's folder, at the user's word: ask the user to tell it" };
      const group = findGroup(next, request.group);
      if (!group) return noSuchGroup(layout, request.group);
      let folder: string;
      try { folder = realpathSync(request.folder); if (!statSync(folder).isDirectory()) throw new Error(); }
      catch { return { ok: false, error: `${request.folder} is not a folder that exists` }; }
      const refused = options.folderRefusal ? options.folderRefusal(group.id, folder) : "conch can't check that folder now";
      if (refused) return { ok: false, error: refused };
      group.folder = folder;
      return { ok: true, value: next, said: `${group.name}'s folder is ${folder}` };
    }
  }
}

/**
 * One project team as `conch agent teams` lists it: its running sessions by id and label, how many others it holds,
 * and its lead when that session is running (one that isn't is none, though the group keeps it).
 */
export interface FocusGroupListing {
  id: string;
  name: string;
  priority: FocusPriority;
  lead?: { id: string; label: string };
  sessions: Array<{ id: string; label: string }>;
  notRunning: number;
}

/**
 * The project teams in the user's order (the sidebar's sections, then any not placed in it), each with the sessions
 * running in it; and how many running sessions are in none, which are handed off as working. `running` is the live
 * sessions at the top of their families, as the sidebar lists them.
 */
export function listFocusGroups(layout: SidebarGroups, running: ReadonlyArray<{ id: string; label: string }>): { groups: FocusGroupListing[]; ungrouped: number } {
  const slot = new Map(layout.sections.map((section, index) => [section, index]));
  const ordered = [...layout.groups].sort((a, b) => (slot.get(a.id) ?? Infinity) - (slot.get(b.id) ?? Infinity));
  const live = new Set(running.map((session) => session.id));
  const groups = ordered.map((group) => {
    const placed = Object.entries(layout.placements).filter(([, id]) => id === group.id).map(([session]) => session);
    const lead = running.find((session) => session.id === group.lead);
    return {
      id: group.id,
      name: group.name,
      priority: group.priority ?? "working",
      ...(lead ? { lead } : {}),
      sessions: running.filter((session) => layout.placements[session.id] === group.id),
      notRunning: placed.filter((session) => !live.has(session)).length,
    };
  });
  const grouped = new Set(layout.groups.map((group) => group.id));
  return { groups, ungrouped: running.filter((session) => !grouped.has(layout.placements[session.id] ?? "")).length };
}

/** How long `conch agent teams` waits for the daemon. An edit is a write of a small file; a list is a read. */
export const FOCUS_GROUPS_REPLY_MS = 5_000;

/** A `focus-groups` request and the daemon's one-line answer, over the socket. */
export function requestFocusGroups(
  socketPath: string,
  request: FocusGroupsRequest,
  timeoutMs = FOCUS_GROUPS_REPLY_MS,
): Promise<{ ok: true; reply: Record<string, unknown> } | { ok: false; reason: "daemon-down" | "no-reply" | "older"; diagnostic?: string }> {
  return new Promise((resolve) => {
    const socket = connect({ path: socketPath, allowHalfOpen: true });
    const reader = new ControlFrameReader();
    let connected = false;
    let settled = false;
    const finish = (result: Awaited<ReturnType<typeof requestFocusGroups>>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down", diagnostic: "timed out" }), timeoutMs);
    socket.on("connect", () => {
      connected = true;
      socket.write(encodeControlFrame(JSON.stringify(request)));
    });
    socket.on("data", (data) => {
      if (settled) return;
      try {
        const line = reader.push(typeof data === "string" ? Buffer.from(data) : data);
        if (line === undefined) return;
        const reply = JSON.parse(line) as Record<string, unknown>;
        // A daemon from before project teams reads the request as a malformed turn and says so (`session-error`).
        finish(object(reply) && (reply.kind === "focus-groups" || reply.kind === "focus-groups-error")
          ? { ok: true, reply }
          : { ok: false, reason: "older", diagnostic: "the daemon's answer wasn't a project team's" });
      } catch (error) {
        finish({ ok: false, reason: "no-reply", diagnostic: error instanceof Error ? error.message : String(error) });
      }
    });
    socket.on("error", (error) => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down", diagnostic: error.message }));
    socket.on("close", () => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down" }));
  });
}
