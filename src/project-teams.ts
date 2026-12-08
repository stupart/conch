import { realpathSync } from "node:fs";
import { oneLine } from "./one-line.ts";
import { parseWindowKey } from "./window-key.ts";
import { findTeam, SIDEBAR_LIMITS, TEAM_PATH_SEPARATOR, validateSidebarGroups, type SidebarGroups } from "./sidebar-groups.ts";

/** Find a project team by id, by its unique name, case insensitively, or by its place in the tree ("Product › Web"). */
export function projectTeam(layout: SidebarGroups, ref: string): SidebarGroups["groups"][number] | undefined {
  return findTeam(layout, ref);
}

/** `startedBy` for a team a process in no session made (team-desk.ts `origin`): no session's, so no one may fill it. */
export const UNPLACED_STARTER = "unplaced";

/**
 * Whether an agent may start a template run into a project team: one it started, or one led by it or by a session above
 * it (`chain`: the agent, then its parent's, its starter's and theirs, nearest first). Being placed in a team is no claim:
 * any agent may place any session, itself included (`teams add`). A process in no session has no chain, so it may fill none.
 */
export function agentMayFill(group: SidebarGroups["groups"][number], chain: readonly string[]): boolean {
  const ids = new Set(chain.map((id) => parseWindowKey(id).sessionId));
  return (group.startedBy !== undefined && group.startedBy !== UNPLACED_STARTER && ids.has(parseWindowKey(group.startedBy).sessionId))
    || (group.lead !== undefined && ids.has(group.lead));
}

/** A name no other project team has, in any case: `base`, else `base 2`, `base 3`… within the name limit. */
export function uniqueTeamName(layout: Pick<SidebarGroups, "groups">, wanted: string): string {
  // A task's first line may hold what reads as a team's path; a name never does (sidebar-groups.ts `TEAM_PATH_SEPARATOR`).
  let base = wanted.replaceAll(TEAM_PATH_SEPARATOR, " - ").slice(0, SIDEBAR_LIMITS.name).trim();
  if (/[\uD800-\uDBFF]$/.test(base)) base = base.slice(0, -1);
  let name = base;
  for (let number = 2; layout.groups.some((group) => group.name.toLowerCase() === name.toLowerCase()); number += 1) {
    const suffix = ` ${number}`;
    name = `${base.slice(0, SIDEBAR_LIMITS.name - suffix.length).trimEnd()}${suffix}`;
  }
  return name;
}

/**
 * Plan a template run's project team; nothing is written until the daemon saves this complete layout.
 *
 * The chief routes the user's words by a team's name, goal and lead, so only the user's own start (conch's Mac app,
 * team-desk.ts `origin`) names a new team from its task, records that line as its goal, gives it a
 * folder, and fills a leadless team named with `--team`. An agent's start (`agent`, with the sessions above it) fills
 * only a team it may (`agentMayFill`), writing nothing of it but its members' places; without `--team` it makes a team
 * named for the template, with no goal and no folder, marked as that agent's (`startedBy`). Neither ever names a lead here: the
 * desk places a user's run's lead (`placeProjectMember`), and never an agent's.
 */
export function planProjectTeam(layout: SidebarGroups, input: {
  team?: string; task: string; cwd: string; template: string; templateName: string; id: string; agent?: { session: string; chain: readonly string[] };
}): { ok: true; value: SidebarGroups; id: string; folder: string; name: string } | { ok: false; error: string } {
  const existing = input.team ? projectTeam(layout, input.team) : undefined;
  if (input.team && !existing) return { ok: false, error: `there is no project team called ${input.team}` };
  if (existing?.folder) {
    try { if (realpathSync(existing.folder) !== existing.folder) throw new Error(); }
    catch { return { ok: false, error: "the project team's folder is no longer an existing canonical folder" }; }
  }
  if (input.agent && existing) {
    if (!agentMayFill(existing, input.agent.chain)) {
      return { ok: false, error: `an agent's team start fills only a project team it started, or one led by it or a session above it, and ${existing.name} is neither` };
    }
    return { ok: true, value: layout, id: existing.id, folder: existing.folder ?? input.cwd, name: existing.name };
  }
  const goal = input.task.trim().split(/\r?\n/)[0]!.trim();
  if (!input.agent && !oneLine(goal, 200)) return { ok: false, error: "the task's first line must be a goal of at most 200 characters" };
  if (existing?.lead) return { ok: false, error: `${existing.name} already has a lead` };
  if (!existing && layout.groups.length >= SIDEBAR_LIMITS.groups) return { ok: false, error: "there is no room for another project team" };
  const id = existing?.id ?? input.id;
  // A team an agent made that the user then starts a run into is the user's from then on.
  const { startedBy: _agents, ...kept } = existing ?? { id, name: uniqueTeamName(layout, goal) };
  const group: SidebarGroups["groups"][number] = input.agent
    ? { id, name: uniqueTeamName(layout, input.templateName), template: input.template, startedBy: input.agent.session }
    : { ...kept, folder: existing?.folder ?? input.cwd, goal, template: input.template };
  const next = { ...layout, groups: existing ? layout.groups.map((one) => one.id === id ? group : one) : [...layout.groups, group],
    sections: !existing && layout.sections.length ? [id, ...layout.sections] : layout.sections };
  const selected = validateSidebarGroups({ v: 1, groups: [group], placements: {}, rows: {}, sections: [] }, { templateExists: (template) => template === input.template });
  if (!selected.ok) return selected;
  // Checked alone, a sub-team's parent isn't there to keep, nor its own working: both come back, and are checked below.
  const canonical = { ...selected.value.groups[0]!, ...(group.parent !== undefined ? { parent: group.parent } : {}), ...(group.priority ? { priority: group.priority } : {}) };
  const checked = validateSidebarGroups({ ...next, groups: next.groups.map((one) => one.id === id ? canonical : one) },
    { preserveStoredFolders: true, templateExists: (template) => template === input.template || layout.groups.some((one) => one.template === template) });
  if (!checked.ok) return checked;
  const planned = checked.value.groups.find((one) => one.id === id)!;
  return { ok: true, value: checked.value, id, folder: planned.folder ?? input.cwd, name: planned.name };
}

/** Place a started template member; a lead already assigned in the meantime is never replaced. */
export function placeProjectMember(layout: SidebarGroups, groupId: string, session: string, lead: boolean): SidebarGroups | undefined {
  const group = layout.groups.find((one) => one.id === groupId);
  if (!group || (lead && group.lead && group.lead !== session)) return undefined;
  return { ...layout, groups: layout.groups.map((one) => {
    if (one.id !== groupId || !lead) return one;
    const { previousLead: _previous, ...rest } = one;
    return { ...rest, lead: session };
  }),
    placements: { ...layout.placements, [session]: groupId } };
}
