import { realpathSync } from "node:fs";
import { oneLine } from "./one-line.ts";
import { SIDEBAR_LIMITS, validateSidebarGroups, type SidebarGroups } from "./sidebar-groups.ts";

/** Find a project team by id or by its unique name, case insensitively. */
export function projectTeam(layout: SidebarGroups, ref: string): SidebarGroups["groups"][number] | undefined {
  const name = ref.trim();
  return layout.groups.find((group) => group.id === name) ?? layout.groups.find((group) => group.name.toLowerCase() === name.toLowerCase());
}

/** Plan a template run's project team; nothing is written until the daemon saves this complete layout. */
export function planProjectTeam(layout: SidebarGroups, input: { team?: string; task: string; cwd: string; template: string; id: string }):
  { ok: true; value: SidebarGroups; id: string; folder: string } | { ok: false; error: string } {
  const goal = input.task.trim().split(/\r?\n/)[0]!.trim();
  if (!oneLine(goal, 200)) return { ok: false, error: "the task's first line must be a goal of at most 200 characters" };
  const existing = input.team ? projectTeam(layout, input.team) : undefined;
  if (input.team && !existing) return { ok: false, error: `there is no project team called ${input.team}` };
  if (existing?.lead) return { ok: false, error: `${existing.name} already has a lead` };
  if (existing?.folder) {
    try { if (realpathSync(existing.folder) !== existing.folder) throw new Error(); }
    catch { return { ok: false, error: "the project team's folder is no longer an existing canonical folder" }; }
  }
  if (!existing && layout.groups.length >= SIDEBAR_LIMITS.groups) return { ok: false, error: "there is no room for another project team" };
  let name = goal.slice(0, SIDEBAR_LIMITS.name).trim();
  if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
  if (!existing) {
    const base = name;
    for (let number = 2; layout.groups.some((group) => group.name.toLowerCase() === name.toLowerCase()); number += 1) {
      const suffix = ` ${number}`;
      name = `${base.slice(0, SIDEBAR_LIMITS.name - suffix.length).trimEnd()}${suffix}`;
    }
  }
  const id = existing?.id ?? input.id;
  const group = { ...(existing ?? { id, name }), folder: existing?.folder ?? input.cwd, goal, template: input.template };
  const next = { ...layout, groups: existing ? layout.groups.map((one) => one.id === id ? group : one) : [...layout.groups, group],
    sections: !existing && layout.sections.length ? [id, ...layout.sections] : layout.sections };
  const selected = validateSidebarGroups({ v: 1, groups: [group], placements: {}, rows: {}, sections: [] }, { templateExists: (template) => template === input.template });
  if (!selected.ok) return selected;
  const canonical = selected.value.groups[0]!;
  const checked = validateSidebarGroups({ ...next, groups: next.groups.map((one) => one.id === id ? canonical : one) },
    { preserveStoredFolders: true, templateExists: (template) => template === input.template || layout.groups.some((one) => one.template === template) });
  if (!checked.ok) return checked;
  return { ok: true, value: checked.value, id, folder: checked.value.groups.find((one) => one.id === id)!.folder! };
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
