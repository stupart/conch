import { realpathSync, statSync } from "node:fs";
import { oneLine } from "./one-line.ts";
import { repositoryRoots } from "./review-roots.ts";
import { SIDEBAR_LIMITS, validateSidebarGroups, type SidebarGroups } from "./sidebar-groups.ts";

/** Find a project team by id or by its unique name, case insensitively. */
export function projectTeam(layout: SidebarGroups, ref: string): SidebarGroups["groups"][number] | undefined {
  const name = ref.trim();
  return layout.groups.find((group) => group.id === name) ?? layout.groups.find((group) => group.name.toLowerCase() === name.toLowerCase());
}

/** A name no other project team has, in any case: `base`, else `base 2`, `base 3`… within the name limit. */
function uniqueName(layout: SidebarGroups, wanted: string): string {
  let base = wanted.slice(0, SIDEBAR_LIMITS.name).trim();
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
 * The chief routes the user's words by a team's name, goal and lead, so only the user's own start (the Mac app, or
 * `conch team` from a shell no session owns) names a new team from its task, records that line as its goal, gives it a
 * folder, and fills a leadless team named with `--team`. An agent's start (`agent`, with the project team the agent is
 * in) fills only that team, writing nothing of it but its members' places; without `--team` it makes a team named for
 * the template, with no goal and no folder, marked as that agent's (`startedBy`). Neither ever names a lead here: the
 * desk places a user's run's lead (`placeProjectMember`), and never an agent's.
 */
export function planProjectTeam(layout: SidebarGroups, input: {
  team?: string; task: string; cwd: string; template: string; templateName: string; id: string; agent?: { session: string; group?: string };
}): { ok: true; value: SidebarGroups; id: string; folder: string; name: string } | { ok: false; error: string } {
  const existing = input.team ? projectTeam(layout, input.team) : undefined;
  if (input.team && !existing) return { ok: false, error: `there is no project team called ${input.team}` };
  if (existing?.folder) {
    try { if (realpathSync(existing.folder) !== existing.folder) throw new Error(); }
    catch { return { ok: false, error: "the project team's folder is no longer an existing canonical folder" }; }
  }
  if (input.agent && existing) {
    if (existing.id !== input.agent.group) return { ok: false, error: `an agent's team start fills only the project team it is in itself, not ${existing.name}` };
    return { ok: true, value: layout, id: existing.id, folder: existing.folder ?? input.cwd, name: existing.name };
  }
  const goal = input.task.trim().split(/\r?\n/)[0]!.trim();
  if (!input.agent && !oneLine(goal, 200)) return { ok: false, error: "the task's first line must be a goal of at most 200 characters" };
  if (existing?.lead) return { ok: false, error: `${existing.name} already has a lead` };
  if (!existing && layout.groups.length >= SIDEBAR_LIMITS.groups) return { ok: false, error: "there is no room for another project team" };
  const id = existing?.id ?? input.id;
  // A team an agent made that the user then starts a run into is the user's from then on.
  const { startedBy: _agents, ...kept } = existing ?? { id, name: uniqueName(layout, goal) };
  const group: SidebarGroups["groups"][number] = input.agent
    ? { id, name: uniqueName(layout, input.templateName), template: input.template, startedBy: input.agent.session }
    : { ...kept, folder: existing?.folder ?? input.cwd, goal, template: input.template };
  const next = { ...layout, groups: existing ? layout.groups.map((one) => one.id === id ? group : one) : [...layout.groups, group],
    sections: !existing && layout.sections.length ? [id, ...layout.sections] : layout.sections };
  const selected = validateSidebarGroups({ v: 1, groups: [group], placements: {}, rows: {}, sections: [] }, { templateExists: (template) => template === input.template });
  if (!selected.ok) return selected;
  const canonical = selected.value.groups[0]!;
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

/**
 * The one folder a team's sessions all work under, for a fresh lead when the team has none: their git checkout's top
 * level, or the folder itself outside one. None when there are no sessions, one conch can't place, or two differ (two
 * worktrees of one repository are two checkouts).
 */
export function sharedFolder(folders: ReadonlyArray<string | undefined>): string | undefined {
  const tops = new Set<string>();
  for (const folder of folders) {
    if (!folder) return undefined;
    let real: string;
    try { real = realpathSync(folder); if (!statSync(real).isDirectory()) return undefined; } catch { return undefined; }
    tops.add(repositoryRoots(real)[0] ?? real);
  }
  return tops.size === 1 ? [...tops][0] : undefined;
}
