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
 * the whole layout back, which is checked here and saved. Since 2026-12-08 it is not saved as sent: agents make teams,
 * name leads and place sessions while the user drags, so a save built from an older copy would drop what it never saw.
 * Every change the daemon keeps raises the layout's revision (`rev`); the app sends the revision its save was built
 * from (`base`), and the save is merged against what changed since (`LayoutHistory`, `rebaseAppSave`).
 *
 * Project teams organize the sidebar without moving sessions. Each has a priority that orders the hand-off
 * (event-queue.ts `takeNextQueuedEvent`). `conch agent teams` edits them here through the daemon (`editSidebarGroups`),
 * as the Mac's save does, so the Mac and the phone redraw at once.
 *
 * 2026-11-29: the user asked for his messages to go, unchanged, to the right team lead, who does the work or routes it
 * on. A project team may have a lead: the session the chief of staff routes the group's work to when no session is on
 * it already (chief-route.ts). One lead a group, and a session leads one group at most.
 *
 * 2026-12-08: the user wanted a lead to run areas of its work as teams of their own, each with a lead, to any sensible
 * depth. A team may sit under another (`parent`), at most `TEAM_DEPTH_MAX` deep; siblings keep the `sections` order.
 * Who may make, lead, rename or pause one is docs/chief-of-staff.md's "Teams inside teams". A daemon from before this
 * reads the file as it always did and drops `parent` at its next save, flattening every sub-team into a team of its
 * own: said here, not prevented, as an older daemon drops any field it doesn't know.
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
   * `pausedRunning` (how many of its members still run then) are published, never saved. `parent`: the team it sits
   * under; `displayName` ("Parent › Child") is published for a sub-team, never saved, so an app that draws teams flat
   * still reads it right. A sub-team keeps `priority: "working"` when set: it is its own then, not its parent's.
   */
  groups: Array<{ id: string; name: string; priority?: FocusPriority; lead?: string; previousLead?: string; folder?: string; goal?: string; template?: string; startedBy?: string; paused?: true; pausedMembers?: string[]; pausedClosed?: string[]; pausedCount?: number; pausePending?: true; pausedRunning?: number; parent?: string; displayName?: string }>;
  /** Which group each session was put in, by session id. A session in none is under its folder. */
  placements: Record<string, string>;
  /** Each section's sessions in the order he dragged them, by section: a group's id or a folder's path. */
  rows: Record<string, string[]>;
  /** The sections' order: group ids and folder paths. Those never placed follow, as they arrive. */
  sections: string[];
  /**
   * The layout's revision: one more for every change the daemon keeps (`LayoutHistory.stamp`). Saved and published; a
   * file from before it has none, which is revision 0, and a daemon from before it drops it at its next save.
   */
  rev?: number;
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

// ---- Teams inside teams ----

type Groups = Pick<SidebarGroups, "groups">;

/** The teams a team sits under, nearest first. A circle a bad file holds ends where it comes round, `id` included. */
export function teamAncestors(layout: Groups, id: string): string[] {
  const parentOf = new Map(layout.groups.map((group) => [group.id, group.parent]));
  const chain: string[] = [];
  for (let above = parentOf.get(id); above !== undefined && !chain.includes(above); above = parentOf.get(above)) {
    chain.push(above);
    if (above === id) break;
  }
  return chain;
}

/**
 * The teams under a team, as a tree reads top to bottom: each followed by its own (so parents come first), siblings in
 * the sidebar's order (`sections`, then the rest as they are listed).
 */
export function teamDescendants(layout: Pick<SidebarGroups, "groups" | "sections">, id: string): string[] {
  const found: string[] = [];
  const visit = (above: string): void => {
    for (const child of siblingOrder(layout, layout.groups.filter((group) => group.parent === above))) {
      if (child.id === id || found.includes(child.id)) continue;
      found.push(child.id);
      visit(child.id);
    }
  };
  visit(id);
  return found;
}

/** Every team, top-level ones in the sidebar's order, each followed by the teams under it (`teamDescendants`). */
export function teamTree<T extends SidebarGroups>(layout: T): T["groups"] {
  const byId = new Map(layout.groups.map((group) => [group.id, group]));
  return siblingOrder(layout, layout.groups.filter((group) => group.parent === undefined || !byId.has(group.parent)))
    .flatMap((top) => [top, ...teamDescendants(layout, top.id).map((id) => byId.get(id)!)]);
}

function siblingOrder<T extends { id: string }>(layout: Pick<SidebarGroups, "sections">, groups: readonly T[]): T[] {
  const slot = new Map(layout.sections.map((section, index) => [section, index]));
  return [...groups].sort((a, b) => (slot.get(a.id) ?? Infinity) - (slot.get(b.id) ?? Infinity));
}

/** The team a session leads, if any. A lead is kept by session id; a window of a shared one is `id#pid` (window-key.ts). */
export function ledTeam(layout: Groups, session: string): SidebarGroups["groups"][number] | undefined {
  const id = parseWindowKey(session).sessionId;
  return layout.groups.find((group) => group.lead === id);
}

/** Whether `session` leads a team above `id` (never `id` itself): who may name its lead, or pause and resume it. */
export function leadsAbove(layout: Groups, session: string, id: string): boolean {
  const led = ledTeam(layout, session);
  return led !== undefined && teamAncestors(layout, id).includes(led.id) && led.id !== id;
}

/** Whether `session` leads `id` or a team above it: who may make a team under it, or rename it. */
export function leadsOrAbove(layout: Groups, session: string, id: string): boolean {
  return ledTeam(layout, session)?.id === id || leadsAbove(layout, session, id);
}

/** What joins a sub-team's path, "Parent › Child": never part of a team's own name (`TEAM_NAME_SEPARATOR_REFUSED`). */
export const TEAM_PATH_SEPARATOR = " › ";
/**
 * Why a name can't hold the separator: a team named "Product › Web" would read, in a flat sidebar and in a command,
 * as the team Web under Product. Refused for a new name or a changed one, from an agent or the app; a name an older
 * conch saved is kept.
 */
export const TEAM_NAME_SEPARATOR_REFUSED = `a project team's name can't contain "${TEAM_PATH_SEPARATOR.trim()}" between spaces: conch writes a team under another as "Parent${TEAM_PATH_SEPARATOR}Child"`;

/** A team's name with the teams above it, "Parent › Child", as a flat list shows a sub-team. */
export function teamPath(layout: Groups, id: string): string {
  const name = (one: string) => layout.groups.find((group) => group.id === one)?.name ?? one;
  return [...teamAncestors(layout, id).filter((one) => one !== id).reverse(), id].map(name).join(TEAM_PATH_SEPARATOR);
}

/** A team named by its id, by its name (unique, in any case), or by its place in the tree ("Product › Web"). */
export function findTeam<T extends Groups>(layout: T, ref: string): T["groups"][number] | undefined {
  const wanted = ref.trim();
  const lower = wanted.toLowerCase();
  return layout.groups.find((group) => group.id === wanted) ?? layout.groups.find((group) => group.name.toLowerCase() === lower)
    ?? (wanted.includes(TEAM_PATH_SEPARATOR) ? layout.groups.find((group) => group.parent !== undefined && teamPath(layout, group.id).toLowerCase() === lower) : undefined);
}

/** A team's hand-off tier: its own when set, else its nearest ancestor's that is, else working. */
export function teamPriority(layout: Groups, id: string): FocusPriority {
  for (const one of [id, ...teamAncestors(layout, id)]) {
    const priority = layout.groups.find((group) => group.id === one)?.priority;
    if (priority) return priority;
  }
  return "working";
}

/** The layout as the apps get it: each sub-team with its `displayName`, so a sidebar that draws teams flat reads it right. */
export function publishedSidebarGroups(layout: SidebarGroups): SidebarGroups {
  if (!layout.groups.some((group) => group.parent !== undefined)) return layout;
  return { ...layout, groups: layout.groups.map((group) => group.parent !== undefined ? { ...group, displayName: teamPath(layout, group.id) } : group) };
}

/**
 * ponytail: a placement or a section's order outlives its session on purpose (a session resumed tomorrow keeps its
 * place), so nothing prunes them by liveness; these caps keep a year of sessions from growing the file without bound.
 * The Mac drops the oldest placements first (SidebarLayout.capped); the daemon, only to make room, those of sessions
 * gone a month or more (`layoutForSave`).
 */
/** The most sessions a paused team records (paused-teams.ts `PAUSED_TEAM_LIMITS`). */
const PAUSED_MEMBERS_MAX = 50;
export const SIDEBAR_LIMITS = { groups: 64, name: 60, placements: 2_000, sections: 500, rowsPerSection: 500, id: 200, path: 4_096 } as const;
/** How deep project teams nest: a top-level team is 1 deep. */
export const TEAM_DEPTH_MAX = 4;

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
export function validateSidebarGroups(value: unknown, options: { templateExists?(id: string): boolean; preserveStoredFolders?: boolean; repairParents?: boolean } = {}): { ok: true; value: SidebarGroups } | { ok: false; error: string } {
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
    // working, as an older daemon (which keeps no priority at all) reads every one: a group is never lost over it. A
    // sub-team's own working is kept until its parent is known (below): it says not to take the parent's.
    const priority = isFocusPriority(group.priority) ? group.priority : undefined;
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
    // Read leniently too: a parent that isn't a group's id is none, as one since deleted is (below).
    const parent = typeof group.parent === "string" && GROUP_ID.test(group.parent) && group.parent !== group.id ? group.parent : undefined;
    kept.push({ id: group.id, name, ...(priority ? { priority } : {}), ...(group.lead !== undefined ? { lead: group.lead as string } : {}),
      ...(typeof group.previousLead === "string" ? { previousLead: group.previousLead } : {}),
      ...(folder ? { folder } : {}),
      ...(typeof group.goal === "string" ? { goal: group.goal } : {}), ...(typeof group.template === "string" ? { template: group.template } : {}),
      ...(typeof group.startedBy === "string" ? { startedBy: group.startedBy } : {}), ...(group.paused === true ? { paused: true as const } : {}),
      ...(pausedMembers.length ? { pausedMembers } : {}), ...(pausedClosed.length ? { pausedClosed } : {}), ...(parent ? { parent } : {}) });
  }
  // A parent no longer there makes a team top-level, losing nothing else. A circle or a team past `TEAM_DEPTH_MAX` is
  // refused in a change; read from the file (`repairParents`), it is undone a link at a time instead, so a file a bug
  // or a hand wrote never empties the sidebar.
  for (const group of kept) if (group.parent !== undefined && !ids.has(group.parent)) delete group.parent;
  for (let changed = true; changed;) {
    changed = false;
    for (const group of kept) {
      const depth = teamAncestors({ groups: kept }, group.id).length + 1;
      const circle = group.parent !== undefined && teamAncestors({ groups: kept }, group.id).includes(group.id);
      if (!circle && depth <= TEAM_DEPTH_MAX) continue;
      if (!options.repairParents) {
        return { ok: false, error: circle ? `${group.name} would be inside itself` : `project teams go at most ${TEAM_DEPTH_MAX} deep, and ${group.name} would be ${depth}` };
      }
      delete group.parent;
      changed = true;
    }
  }
  for (const group of kept) if (group.priority === "working" && group.parent === undefined) delete group.priority;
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
  // Read leniently: a revision that isn't a count is none, so the layout still reads.
  const rev = Number.isSafeInteger(value.rev) && (value.rev as number) >= 0 ? value.rev as number : undefined;
  return { ok: true, value: { v: 1, groups: kept, placements: placed, rows: ordered, sections: order, ...(rev !== undefined ? { rev } : {}) } };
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
    const checked = validateSidebarGroups(JSON.parse(raw), { preserveStoredFolders: true, repairParents: true });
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
 *
 * A team's `parent` is the one thing about nesting a layout save may change, and only the app's (no other is saved):
 * a group it sends with `parent` (`parents`, read off the body as sent: a group's id, or null for none) takes it, and
 * one sent without keeps the parent the daemon holds. The nested sidebar (ConchDesign/SidebarTree.swift) sends every
 * group's; an app from before it sends none, so its saves never flatten sub-teams. The save is checked again as any is
 * (depth, circles). Two things that older, flat sidebar did are put right here: a sub-team it sends as working keeps
 * working as its own, not its parent's tier, when it had one of its own; and a sub-team it sends back named exactly the
 * "Parent › Child" it was shown (`displayName`) keeps its own name. A name holding " › " otherwise is refused by
 * `appLayoutSave` when it is new or changed. The nested sidebar sends a sub-team's tier whatever it is, and null for
 * none (`inherits`): such a team takes its parent's tier, again if it had one of its own.
 */
export function keepLeads(saved: SidebarGroups, held: SidebarGroups, parents: ReadonlyMap<string, string | null> = new Map(), inherits: ReadonlySet<string> = new Set()): SidebarGroups {
  const groups = saved.groups.map(({ lead: _named, previousLead: _previous, folder: _folder, goal: _goal, template: _template, startedBy: _by, paused: _paused, pausedMembers: _members, pausedClosed: _closed, pausedCount: _count, pausePending: _pending, pausedRunning: _running, parent: _parent, displayName: _shown, ...group }) => {
    const existing = held.groups.find((one) => one.id === group.id);
    const parent = parents.has(group.id) ? parents.get(group.id) ?? undefined : existing?.parent;
    const shown = existing?.parent !== undefined ? teamPath(held, existing.id) : undefined;
    const name = existing && shown !== undefined && group.name === shown ? existing.name : group.name;
    const priority = group.priority ?? (parent !== undefined && existing?.priority !== undefined && !inherits.has(group.id) ? "working" as const : undefined);
    const { priority: _priority, ...rest } = group;
    return { ...rest, name, ...(priority ? { priority } : {}), ...(parent !== undefined ? { parent } : {}),
      ...(existing?.lead ? { lead: existing.lead } : {}), ...(existing?.previousLead ? { previousLead: existing.previousLead } : {}), ...(existing?.folder ? { folder: existing.folder } : {}),
      ...(existing?.goal ? { goal: existing.goal } : {}), ...(existing?.template ? { template: existing.template } : {}), ...(existing?.startedBy ? { startedBy: existing.startedBy } : {}),
      ...(existing?.paused ? { paused: true as const } : {}), ...(existing?.pausedMembers ? { pausedMembers: existing.pausedMembers } : {}),
      ...(existing?.pausedClosed ? { pausedClosed: existing.pausedClosed } : {}) };
  });
  return { ...saved, groups };
}

/**
 * The layout's recent revisions, kept in memory beside it (2026-12-08): what an app save is merged against.
 *
 * The Mac app saves the whole layout, built from the copy it last had. Agents make teams (`teams new --under`, a template
 * start, a fork), name leads and place sessions meanwhile, and an app save can wait two seconds on the app's signature
 * before it is read, so a save saved as sent dropped a team it never saw, with its lead and its sessions' places. Every
 * change the daemon keeps is stamped with the next revision (`stamp`), and the layouts of the last `KEPT` revisions are
 * kept, so a save that names the revision it was built from (`base`) is merged against the layout it saw then
 * (`rebaseAppSave`). Who made each team, and when, is kept too: a team the app made it saw, and an older app's save, with
 * no `base`, still keeps a team an agent made in the last minute (`RECENT_TEAM_MS`).
 *
 * Started, the daemon knows only the layout it read, at the file's revision: a team in it was made before this run, at
 * no known time. An app reads the published layout before it saves, and that revision is the file's, so a save built
 * from before the restart is one the app had in flight, and the restart failed it.
 */
export class LayoutHistory {
  /** How many of the latest layouts are kept: a save built from one older is refused, with the layout that stands. */
  static readonly KEPT = 32;
  private readonly layouts = new Map<number, SidebarGroups>();
  private readonly made = new Map<string, { at: number; byApp: boolean }>();
  /** Teams the daemon held and deleted in this run: a save that still lists one doesn't make it again. */
  private readonly gone = new Set<string>();
  private latest: number;

  constructor(current: SidebarGroups) {
    this.latest = current.rev ?? 0;
    this.layouts.set(this.latest, current);
    for (const group of current.groups) this.made.set(group.id, { at: 0, byApp: false });
  }

  /** The revision of the layout the daemon holds. */
  get rev(): number { return this.latest; }

  /** `next` as the daemon will hold it: the next revision when it changes anything from `current`, else the same one. */
  stamp(current: SidebarGroups, next: SidebarGroups): SidebarGroups {
    const { rev: _was, ...was } = current;
    const { rev: _next, ...changed } = next;
    return { ...changed, rev: JSON.stringify(was) === JSON.stringify(changed) ? this.latest : this.latest + 1 };
  }

  /** A stamped layout the daemon now holds. `byApp`: the Mac app's save made it, so a team new in it is one the app saw. */
  kept(layout: SidebarGroups, by: { byApp: boolean; now: number }): void {
    const rev = layout.rev ?? 0;
    if (rev <= this.latest) return;
    const before = new Set(this.layouts.get(this.latest)?.groups.map((group) => group.id));
    for (const group of layout.groups) if (!before.has(group.id)) this.made.set(group.id, { at: by.now, byApp: by.byApp });
    const ids = new Set(layout.groups.map((group) => group.id));
    for (const id of this.made.keys()) {
      if (ids.has(id)) continue;
      this.made.delete(id);
      this.gone.add(id);
    }
    this.layouts.set(rev, layout);
    this.latest = rev;
    for (const old of [...this.layouts.keys()].sort((a, b) => a - b).slice(0, Math.max(0, this.layouts.size - LayoutHistory.KEPT))) this.layouts.delete(old);
  }

  /** The layout at revision `rev`, while it is kept. */
  at(rev: number): SidebarGroups | undefined { return this.layouts.get(rev); }

  /** Whether the daemon held team `id` in this run and it was deleted. */
  deleted(id: string): boolean { return this.gone.has(id); }

  /** Whether team `id` was made by something other than an app save (an agent, a start, a fork), at `since` or later. */
  madeByAgent(id: string, since = -Infinity): boolean {
    const made = this.made.get(id);
    return made !== undefined && !made.byApp && made.at >= since;
  }
}

/** Why a save built from a layout too old to merge is refused (`appLayoutSave`): said under the Mac's sidebar. */
export const LAYOUT_SAVE_STALE = "the sidebar changed too much while this was on its way, so it shows the latest now: make the change again";

/** How recently an agent may have made a team for an older app's save, which names no `base`, to keep it though it omits it. */
export const RECENT_TEAM_MS = 60_000;

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((one, index) => one === b![index]);

/**
 * An app save merged with what changed since the layout it was built from (`base`, that revision's layout), before
 * `keepLeads`: each thing the save says as it was at `base` the user didn't change, so what the daemon holds now stands
 * (an agent's rename, placement, priority, a session's place in a section); what it says otherwise he did, and it is
 * applied, over an agent's change to the same thing too. A team in `base` the save leaves out he deleted; a team made
 * since that the save leaves out he never saw, and it is kept (`unseen`: an agent's, a start's or a fork's, not one an
 * earlier save of the app's made), with its parent, lead, members and the teams under it.
 *
 * With no `base` (an app from before revisions) the save stands as sent, as it always did, but for the teams `unseen`
 * says were made just now: those are kept, with their members. A `base` no longer kept never gets here: such a save is
 * refused (`appLayoutSave`).
 *
 * A save never makes a team again by listing it: a team made only by a new id the daemon never held (or by an agent),
 * so one in `base` the daemon no longer holds, or one it saw deleted (`deleted`), was deleted since and stays so. A
 * save built from a copy published before its own delete landed would otherwise bring it back, without its lead.
 */
export function rebaseAppSave(
  saved: SidebarGroups, held: SidebarGroups, base: SidebarGroups | undefined,
  sent: { parents: ReadonlyMap<string, string | null>; inherits: ReadonlySet<string> }, unseen: (id: string) => boolean,
  deleted: (id: string) => boolean = () => false,
): { layout: SidebarGroups; parents: ReadonlyMap<string, string | null>; inherits: ReadonlySet<string> } {
  const named = new Set(saved.groups.map((group) => group.id));
  const seen = new Set(base?.groups.map((group) => group.id));
  const holds = new Set(held.groups.map((group) => group.id));
  const listed = saved.groups.filter((group) => holds.has(group.id) || !(seen.has(group.id) || deleted(group.id)));
  const kept = held.groups.filter((group) => !named.has(group.id) && !seen.has(group.id) && unseen(group.id));
  const keptIds = new Set(kept.map((group) => group.id));
  const parents = new Map(sent.parents);
  let groups: SidebarGroups["groups"] = listed;
  if (base) {
    groups = listed.map((group) => {
      const was = base.groups.find((one) => one.id === group.id);
      const now = held.groups.find((one) => one.id === group.id);
      if (!was || !now) return group;
      const merged = { ...group };
      if (group.name === was.name) merged.name = now.name;
      if (group.priority === was.priority) {
        if (now.priority) merged.priority = now.priority; else delete merged.priority;
      }
      if ((parents.get(group.id) ?? undefined) === was.parent) parents.delete(group.id);
      return merged;
    });
  }
  groups = [...groups, ...kept];

  let placements: Record<string, string>;
  let rows: Record<string, string[]>;
  if (base) {
    placements = {};
    for (const session of new Set([...Object.keys(saved.placements), ...Object.keys(held.placements), ...Object.keys(base.placements)])) {
      const said = saved.placements[session];
      const place = said === base.placements[session] ? held.placements[session] : said;
      if (place !== undefined) placements[session] = place;
    }
    rows = {};
    for (const section of new Set([...Object.keys(saved.rows), ...Object.keys(held.rows), ...Object.keys(base.rows)])) {
      const order = sameList(saved.rows[section], base.rows[section]) ? held.rows[section] : saved.rows[section];
      if (order !== undefined) rows[section] = order;
    }
  } else {
    placements = { ...saved.placements };
    for (const [session, group] of Object.entries(held.placements)) if (keptIds.has(group) && saved.placements[session] === undefined) placements[session] = group;
    rows = { ...saved.rows };
    for (const id of keptIds) if (held.rows[id] && !rows[id]) rows[id] = held.rows[id];
  }

  let sections: string[];
  if (base && sameList(saved.sections, base.sections)) sections = [...held.sections];
  else {
    // A kept team goes where the daemon has it: after the section it follows there.
    sections = [...saved.sections];
    held.sections.forEach((id, index) => {
      if (!keptIds.has(id) || sections.includes(id)) return;
      const after = held.sections.slice(0, index).reverse().find((one) => sections.includes(one));
      sections.splice(after === undefined ? 0 : sections.indexOf(after) + 1, 0, id);
    });
  }
  return { layout: { ...saved, groups, placements, rows, sections }, parents, inherits: sent.inherits };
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
  /** The layout's recent revisions (`LayoutHistory`): what a save is merged against. None: saved as sent. */
  history?: Pick<LayoutHistory, "at" | "madeByAgent" | "deleted">;
  /** The layout as the apps get it, sent with a refusal of a save too old to merge, for the app to show and build on. */
  published?(): SidebarGroups;
  now?(): number;
}): (saved: SidebarGroups, peer: ConnectionPeer | null, parents?: ReadonlyMap<string, string | null>, inherits?: ReadonlySet<string>, base?: number) => Promise<Record<string, unknown>> {
  return async (saved, peer, parents, inherits, base) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), deps.checkMs ?? APP_CHECK_MS); });
    const refused = await Promise.race([deps.peers.refusal(peer), late]).finally(() => clearTimeout(timer));
    if (refused === "late") return { kind: "sidebar-groups-error", error: APP_CHECK_LATE };
    // Said to the Mac app as much as to an agent; an app updated under itself only needs reopening.
    if (refused) return { kind: "sidebar-groups-error", error: refused === APP_UPDATED ? refused : `${refused}. Agents change one project team at a time with conch agent teams.` };
    const held = deps.held();
    // Merged with what changed since the copy it was built from, read only now, after the wait above (`rebaseAppSave`).
    const history = deps.history;
    const seen = base === undefined ? undefined : history?.at(base);
    // A base no longer kept (more changes since than `LayoutHistory.KEPT`, or a revision this daemon never had) can't be
    // merged, and saved as sent it would undo every one of them: refused, with the layout that stands, for the app to
    // show and the user to make his change on again. Only an app that names no base at all is saved as sent.
    if (history && base !== undefined && !seen) {
      return { kind: "sidebar-groups-error", error: LAYOUT_SAVE_STALE, layout: (deps.published ?? deps.held)() };
    }
    const since = (deps.now ?? Date.now)() - RECENT_TEAM_MS;
    const rebased = history
      ? rebaseAppSave(saved, held, seen, { parents: parents ?? new Map(), inherits: inherits ?? new Set() },
        (id) => seen ? history.madeByAgent(id) : history.madeByAgent(id, since), (id) => history.deleted(id))
      : { layout: saved, parents, inherits };
    const kept = keepLeads(rebased.layout, held, rebased.parents, rebased.inherits);
    const named = kept.groups.find((group) => group.name.includes(TEAM_PATH_SEPARATOR) && held.groups.find((one) => one.id === group.id)?.name !== group.name);
    if (named) return { kind: "sidebar-groups-error", error: `${TEAM_NAME_SEPARATOR_REFUSED}: name ${named.name} another way` };
    const result = deps.save(kept);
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
  /** The parents the save named, by group: a group's id, or null for none. A group sent without one isn't here (`keepLeads`). */
  parents: ReadonlyMap<string, string | null>;
  /** The groups the save sent with a null priority: none of their own, so a sub-team takes its parent's (`keepLeads`). */
  inherits: ReadonlySet<string>;
  /** The revision of the layout the save was built from (`LayoutHistory`); none from an app from before revisions. */
  base?: number;
}

/** The Mac app's whole layout after a change. Null for any other body. */
export function decodeSidebarGroupsRequest(body: unknown): SidebarGroupsRequest | { error: string } | null {
  if (!object(body) || body.kind !== "sidebar-groups") return null;
  const checked = validateSidebarGroups(body.layout);
  if (!checked.ok) return { error: checked.error };
  const parents = new Map<string, string | null>();
  const inherits = new Set<string>();
  for (const group of (body.layout as { groups: unknown[] }).groups) {
    if (!object(group) || typeof group.id !== "string") continue;
    if (group.priority === null) inherits.add(group.id);
    if (!("parent" in group)) continue;
    // One it names that isn't there is none, as `validateSidebarGroups` reads it.
    const named = checked.value.groups.find((one) => one.id === group.id)?.parent;
    parents.set(group.id, named ?? null);
  }
  // A base that isn't a revision is none: the save is merged as an older app's is.
  const base = Number.isSafeInteger(body.base) && (body.base as number) >= 0 ? body.base as number : undefined;
  return { kind: "sidebar-groups", layout: checked.value, parents, inherits, ...(base !== undefined ? { base } : {}) };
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

/** Which tier a session is handed off in: its family's project team's (`teamPriority`: a sub-team may take its parent's), else working. */
export function focusPriority(layout: SidebarGroups, sessionId: string, parentOf: (sessionId: string) => string | undefined = () => undefined): FocusPriority {
  const head = familyHead(sessionId, parentOf);
  const lead = ledTeam(layout, head);
  if (lead) return teamPriority(layout, lead.id);
  const placed = layout.placements[head];
  if (placed === undefined || !layout.groups.some((group) => group.id === placed)) return "working";
  return teamPriority(layout, placed);
}

// ---- `conch agent teams`: an agent's edit, applied by the daemon ----

/** Project teams keep the existing `focus-groups` and `sidebar-groups` wire names and `group:` ids for compatibility. */
export type FocusGroupsRequest = { kind: "focus-groups" } & (
  | { action: "list" }
  /** `parent`: the team to make it under (`--under`), which takes the chief or a lead of that team or one above it (`caller`). */
  | { action: "new"; name: string; priority?: FocusPriority; parent?: string; caller?: string }
  /** `caller`: the session the CLI verified, when it could. A group with a lead is renamed by the chief of staff only. */
  | { action: "rename"; group: string; name: string; caller?: string }
  | { action: "priority"; group: string; priority: FocusPriority; caller?: string }
  | { action: "add"; group: string; sessions: string[] }
  | { action: "remove"; sessions: string[] }
  /** `session` null: the group has no lead now. `caller`, the session the CLI verified: only the chief of staff's is taken. */
  /**
   * `check`: whether `caller` may name this team's lead at all, changing nothing (`conch agent start --lead` asks before it
   * starts anything); `session` is null then. The answer names the team (`team`), for the lead's brief.
   */
  | { action: "lead"; group: string; session: string | null; caller: string; check?: true }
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
    if (body.parent !== undefined && !text(body.parent, SIDEBAR_LIMITS.id)) return { error: "parent names the team to make it under, by name or id" };
    return { kind: "focus-groups", action, name: body.name as string, ...(body.priority ? { priority: body.priority as FocusPriority } : {}),
      ...(typeof body.parent === "string" ? { parent: body.parent } : {}), ...(sessionKey(body.caller) ? { caller: body.caller } : {}) };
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
    if (!sessionKey(body.caller)) return { error: "caller is the calling session's id: only the chief of staff, or for a sub-team a lead of it or above it, sets a project team's folder" };
    return { kind: "focus-groups", action, group: body.group as string, folder: body.folder, caller: body.caller };
  }
  if (action === "lead") {
    if (body.session !== null && !sessionKey(body.session)) return { error: "session is the lead's session id, or null for none" };
    if (!sessionKey(body.caller)) return { error: "caller is the calling session's id: only the chief of staff, or for a sub-team a lead above it, sets a lead" };
    if (body.check !== undefined && (body.check !== true || body.session !== null)) return { error: "check is true when present, with session null: it asks, and names no one" };
    return { kind: "focus-groups", action, group: body.group as string, session: body.session as string | null, caller: body.caller, ...(body.check === true ? { check: true as const } : {}) };
  }
  if (action === "priority") {
    if (!isFocusPriority(body.priority)) return { error: "priority is top, working or shelf" };
    return { kind: "focus-groups", action, group: body.group as string, priority: body.priority, ...(sessionKey(body.caller) ? { caller: body.caller } : {}) };
  }
  if (!sessions) return { error: "sessions is a list of session ids" };
  return action === "add" ? { kind: "focus-groups", action, group: body.group as string, sessions } : { kind: "focus-groups", action: "remove", sessions };
}

/** A group named by its id, or by its name in any case (names are one each, whatever the case). */
function findGroup(layout: SidebarGroups, ref: string): SidebarGroups["groups"][number] | undefined {
  return findTeam(layout, ref);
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
 *   A sub-team's is also the lead's of any team above it (`leadsAbove`): never its own lead's, a sibling's or one below.
 *   Such a lead names only a session it started, or one started under it (`startedUnder`): never the user's own
 *   session, another team's member or the chief. The chief may name any session.
 * - **folder**: where a fresh lead starts, set by the chief alone, as a lead is: canonical, so a link moved later doesn't
 *   move the lead. A sub-team's, and its name and priority, are also its own lead's and those of the teams above it.
 * - **new** under a team (`parent`): the chief's, or the lead's of that team or one above it, `TEAM_DEPTH_MAX` deep at
 *   most, placed after that team's own sub-teams in the order.
 *
 * `caller` is the session the daemon proved (chief-leads.ts `authorizeProjectEdit`), never a claim.
 */
export function editSidebarGroups(
  layout: SidebarGroups,
  request: Exclude<FocusGroupsRequest, { action: "list" | "lead-new" | "pause" | "resume" | "fork" }>,
  options: {
    newId(): string; headOf(sessionId: string): string; isChief?(sessionId: string): boolean;
    /** Why the chief may not point this team at this canonical folder (chief-session.ts `teamFolderRefusal`), or undefined. */
    folderRefusal?(group: string, folder: string): string | undefined;
    /** conch's Mac app asked, proved by its signature: it may make a team under any (a fork of a team with sub-teams). */
    app?: boolean;
    /**
     * Whether `session` is one `caller` started, or one started under it (agent-close.ts `startedUnder`), and neither the
     * chief nor conch's help session: the only sessions a lead may name as a sub-team's lead. None given, none is.
     */
    startedUnder?(caller: string, session: string): boolean;
    /** Why the caller the request named couldn't be proved (chief-leads.ts): said instead of a refusal that turns on who asks. */
    unproved?: string;
  },
): { ok: true; value: SidebarGroups; said: string; team?: { id: string; name: string; goal?: string } } | { ok: false; error: string } {
  const next: SidebarGroups = { ...layout, groups: layout.groups.map((group) => ({ ...group })), placements: { ...layout.placements }, sections: [...layout.sections] };
  const nameProblem = (name: string, renaming?: string): string | undefined => {
    const trimmed = name.trim();
    if (trimmed.includes(TEAM_PATH_SEPARATOR)) return TEAM_NAME_SEPARATOR_REFUSED;
    const other = layout.groups.find((group) => group.id !== renaming && group.name.toLowerCase() === trimmed.toLowerCase());
    return other ? `there is already a project team called ${other.name}` : undefined;
  };
  const chief = "caller" in request && request.caller !== undefined && options.isChief?.(request.caller) === true;
  const underOnly = (name: string, does: string) =>
    ({ ok: false as const, error: options.unproved ?? `only conch's chief of staff, ${name}'s lead or the lead of a team above it ${does} ${name}` });
  switch (request.action) {
    case "new": {
      const name = request.name.trim();
      const problem = nameProblem(name);
      if (problem) return { ok: false, error: problem };
      if (layout.groups.length >= SIDEBAR_LIMITS.groups) return { ok: false, error: `that's as many project teams as conch keeps (${SIDEBAR_LIMITS.groups})` };
      const parent = request.parent === undefined ? undefined : findGroup(next, request.parent);
      if (request.parent !== undefined && !parent) return noSuchGroup(layout, request.parent);
      if (parent && !chief && !options.app && !(request.caller && leadsOrAbove(layout, request.caller, parent.id))) {
        return { ok: false, error: options.unproved ?? `only conch's chief of staff, or the lead of ${parent.name} or of a team above it, makes a team under ${parent.name}` };
      }
      const depth = parent ? teamAncestors(layout, parent.id).length + 2 : 1;
      if (depth > TEAM_DEPTH_MAX) return { ok: false, error: `project teams go at most ${TEAM_DEPTH_MAX} deep, and a team under ${parent!.name} would be ${depth}` };
      const id = options.newId();
      // A sub-team's own working is kept: without it, it takes its parent's tier.
      const priority = request.priority && (request.priority !== "working" || parent) ? request.priority : undefined;
      next.groups.push({ id, name, ...(priority ? { priority } : {}), ...(parent ? { parent: parent.id } : {}) });
      if (parent && next.sections.length) {
        // After its parent and the teams already under it, so the flat list reads as the tree does.
        const family = new Set([parent.id, ...teamDescendants(layout, parent.id)]);
        const last = next.sections.findLastIndex((section) => family.has(section));
        next.sections.splice(last + 1, 0, id);
      } else if (next.sections.length) next.sections.unshift(id);
      return { ok: true, value: next, said: `made ${name} (${priority ?? (parent ? teamPriority(layout, parent.id) : "working")})${parent ? ` under ${parent.name}` : ""}` };
    }
    case "rename": {
      const group = findGroup(next, request.group);
      if (!group) return noSuchGroup(layout, request.group);
      if (group.parent !== undefined && !chief && !(request.caller && leadsOrAbove(layout, request.caller, group.id))) return underOnly(group.name, "renames");
      // The chief routes by a group's name and its lead together: a lead must not rename its way to another's work.
      if (group.parent === undefined && group.lead && !chief) {
        return { ok: false, error: options.unproved ?? `${group.name} has a lead, so only conch's chief of staff renames it: ask the user to tell it` };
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
      if (group.parent !== undefined && !chief && !(request.caller && leadsOrAbove(layout, request.caller, group.id))) return underOnly(group.name, "sets the priority of");
      if (request.priority === "working" && group.parent === undefined) delete group.priority;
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
      const group = findGroup(next, request.group);
      if (!chief && (!group || group.parent === undefined)) return { ok: false, error: "only conch's chief of staff sets a project team's lead, at the user's word: ask the user to tell it" };
      if (!group) return noSuchGroup(layout, request.group);
      if (!chief && !leadsAbove(layout, request.caller, group.id)) {
        return { ok: false, error: `only conch's chief of staff, or the lead of a team above ${group.name}, sets its lead` };
      }
      // Asked before a start: the session it will start is the caller's by construction, so only the rest is asked.
      if (request.check) return { ok: true, value: layout, said: `you may name ${group.name}'s lead`, team: { id: group.id, name: group.name, ...(group.goal ? { goal: group.goal } : {}) } };
      if (request.session === null) {
        if (group.lead) group.previousLead = group.lead;
        delete group.lead;
        return { ok: true, value: next, said: `${group.name} has no lead` };
      }
      if (!chief && !options.startedUnder?.(request.caller, request.session)) {
        return { ok: false, error: `a lead names as ${group.name}'s lead only a session it started, or one started under it: start one with conch agent start --team ${JSON.stringify(group.name)} --lead` };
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
      const group = findGroup(next, request.group);
      if (!chief && (!group || group.parent === undefined)) return { ok: false, error: "only conch's chief of staff sets a project team's folder, at the user's word: ask the user to tell it" };
      if (!group) return noSuchGroup(layout, request.group);
      if (!chief && !leadsOrAbove(layout, request.caller, group.id)) return underOnly(group.name, "sets the folder of");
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
  /** Its hand-off tier: its own, or for a sub-team with none, its nearest ancestor's (`teamPriority`). */
  priority: FocusPriority;
  /** A sub-team's: the team it sits under, and how deep it is (a top-level team is 1, and says neither). */
  parent?: string;
  depth?: number;
  goal?: string;
  lead?: { id: string; label: string };
  sessions: Array<{ id: string; label: string }>;
  notRunning: number;
}

/**
 * The project teams in the user's order, as a tree: each top-level team in the sidebar's order (its sections, then any
 * not placed in it), each followed by the teams under it, in that order too (`teamDescendants`). Each with the sessions
 * running in it, a session that leads another team only under that one, so a session is listed once; and how many
 * running sessions are in none, which are handed off as working. `running` is the live sessions at the top of their
 * families, as the sidebar lists them.
 */
export function listFocusGroups(layout: SidebarGroups, running: ReadonlyArray<{ id: string; label: string }>): { groups: FocusGroupListing[]; ungrouped: number } {
  const ordered = teamTree(layout);
  const live = new Set(running.map((session) => session.id));
  const groups = ordered.map((group) => {
    const placed = Object.entries(layout.placements).filter(([, id]) => id === group.id).map(([session]) => session);
    const lead = running.find((session) => session.id === group.lead);
    return {
      id: group.id,
      name: group.name,
      priority: teamPriority(layout, group.id),
      ...(group.parent !== undefined ? { parent: group.parent, depth: teamAncestors(layout, group.id).length + 1 } : {}),
      ...(group.goal ? { goal: group.goal } : {}),
      ...(lead ? { lead } : {}),
      sessions: running.filter((session) => layout.placements[session.id] === group.id && (ledTeam(layout, session.id)?.id ?? group.id) === group.id),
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
