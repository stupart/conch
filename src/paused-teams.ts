import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { conchHome } from "./home.ts";

/** A pause records identities and launch choices, never a prompt, inbox item, config directory or permission setting. */
export interface PausedMember {
  sessionId: string;
  conversationId?: string;
  backend: "claude" | "codex";
  cwd?: string;
  worktree?: string;
  label: string;
  role?: string;
  model?: string;
  effort?: string;
  accountId?: string;
  signInId?: string;
  startedBy?: string;
  lead?: true;
  /** This pause closed it, or saw it stop while it waited: a hint beside the layout's own record (`pausedClosed`). */
  closed?: true;
}

export interface PausedTeam {
  group: string;
  members: PausedMember[];
  /** Entries that could not be read. Their contents are never retained or replayed. */
  invalidMembers?: number;
}

export const PAUSED_TEAM_LIMITS = { teams: 20, members: 50 } as const;

/** A save refused past `PAUSED_TEAM_LIMITS`: which limit, and its size, for a caller to say or act on. */
export class PausedTeamsLimit extends Error {
  constructor(readonly code: "too-many-teams" | "too-many-members", readonly limit: number) {
    super(code === "too-many-teams" ? `at most ${limit} paused teams can be kept` : `a paused team can have at most ${limit} members`);
  }
}
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 200): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value);
const path = (value: unknown): value is string => text(value, 4096) && isAbsolute(value);
const groupId = (value: unknown): value is string => typeof value === "string" && /^group:[A-Za-z0-9-]{1,64}$/.test(value);

export function pausedTeamsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "paused-teams.json");
}

/** Decode each member independently and rebuild it from an allowlist. */
export function decodePausedMember(value: unknown): PausedMember | undefined {
  if (!object(value) || !text(value.sessionId) || !text(value.label, 300)
    || (value.backend !== "claude" && value.backend !== "codex")) return undefined;
  for (const key of ["conversationId", "role", "model", "effort", "accountId", "signInId", "startedBy"] as const) {
    if (value[key] !== undefined && !text(value[key], key === "model" ? 300 : 200)) return undefined;
  }
  for (const key of ["cwd", "worktree"] as const) if (value[key] !== undefined && !path(value[key])) return undefined;
  if (value.lead !== undefined && value.lead !== true) return undefined;
  if (value.closed !== undefined && value.closed !== true) return undefined;
  return {
    sessionId: value.sessionId, backend: value.backend, label: value.label,
    ...(typeof value.conversationId === "string" ? { conversationId: value.conversationId } : {}),
    ...(typeof value.cwd === "string" ? { cwd: value.cwd } : {}),
    ...(typeof value.worktree === "string" ? { worktree: value.worktree } : {}),
    ...(typeof value.role === "string" ? { role: value.role } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.effort === "string" ? { effort: value.effort } : {}),
    ...(typeof value.accountId === "string" ? { accountId: value.accountId } : {}),
    ...(typeof value.signInId === "string" ? { signInId: value.signInId } : {}),
    ...(typeof value.startedBy === "string" ? { startedBy: value.startedBy } : {}),
    ...(value.lead === true ? { lead: true as const } : {}),
    ...(value.closed === true ? { closed: true as const } : {}),
  };
}

/**
 * The store is independent of the sidebar, and each team in it of the others: a team entry that can't be read (no such
 * group id, a second entry for one group, more members or teams than are kept) is skipped and said in `skipped`, never
 * any other team, as an invalid member never invalidates its team. Only a file that isn't this store at all is an error.
 * `unreadable`: those entries as they were, which a save writes back untouched: a newer build's team isn't lost to an
 * older one's rewrite, and this one never acts on them.
 */
export function decodePausedTeams(value: unknown): { teams: PausedTeam[]; skipped: string[]; skippedGroups: string[]; unreadable: unknown[] } | { error: string } {
  if (!object(value) || value.v !== 1 || !Array.isArray(value.teams)) return { error: "the paused teams file has an invalid format" };
  const teams: PausedTeam[] = [];
  const skipped: string[] = [];
  const skippedGroups: string[] = [];
  const unreadable: unknown[] = [];
  const groups = new Set<string>();
  for (const raw of value.teams) {
    const group = object(raw) && groupId(raw.group) ? raw.group : undefined;
    const skip = (why: string) => { skipped.push(why); unreadable.push(raw); if (group && !groups.has(group)) skippedGroups.push(group); };
    if (!object(raw) || !group || !Array.isArray(raw.members)) { skip("a paused team entry that can't be read"); continue; }
    if (groups.has(group)) { skip(`a second entry for ${group}`); continue; }
    if (raw.members.length > PAUSED_TEAM_LIMITS.members) { skip(`${group} has more than ${PAUSED_TEAM_LIMITS.members} members`); continue; }
    if (teams.length >= PAUSED_TEAM_LIMITS.teams) { skip(`${group} is past the ${PAUSED_TEAM_LIMITS.teams} paused teams kept`); continue; }
    const ids = new Set<string>();
    const members: PausedMember[] = [];
    let invalid = Number.isSafeInteger(raw.invalidMembers) && (raw.invalidMembers as number) > 0
      ? Math.min(raw.invalidMembers as number, PAUSED_TEAM_LIMITS.members) : 0;
    for (const candidate of raw.members) {
      const member = decodePausedMember(candidate);
      if (!member || ids.has(member.sessionId)) { invalid += 1; continue; }
      ids.add(member.sessionId);
      members.push(member);
    }
    groups.add(group);
    teams.push({ group, members, ...(invalid ? { invalidMembers: invalid } : {}) });
  }
  return { teams, skipped, skippedGroups: skippedGroups.filter((group) => !groups.has(group)), unreadable };
}

/** Load once, refuse mutations if the file itself cannot be read, and atomically save each explicit pause or resume. */
export class PausedTeams {
  private teams: PausedTeam[] = [];
  /** The file's team entries this build couldn't read, kept as they were for every save (`decodePausedTeams`). */
  private unreadable: unknown[] = [];
  readonly error?: string;
  /** Why each team entry the file held was skipped, for the log; nothing of its contents. */
  readonly skipped: string[] = [];
  /** The teams whose entry was skipped: a resume of one says its saved members couldn't be read. */
  readonly skippedGroups = new Set<string>();

  constructor(private readonly path = pausedTeamsPath()) {
    try {
      const decoded = decodePausedTeams(JSON.parse(readFileSync(path, "utf8")));
      if ("error" in decoded) this.error = decoded.error;
      else {
        this.teams = decoded.teams;
        this.unreadable = decoded.unreadable;
        this.skipped = decoded.skipped;
        this.skippedGroups = new Set(decoded.skippedGroups);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.error = `the paused teams file could not be read: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  get(group: string): PausedTeam | undefined {
    const team = this.teams.find((one) => one.group === group);
    return team ? structuredClone(team) : undefined;
  }

  put(team: PausedTeam): void {
    if (this.error) throw new Error(this.error);
    if (team.members.length > PAUSED_TEAM_LIMITS.members) throw new PausedTeamsLimit("too-many-members", PAUSED_TEAM_LIMITS.members);
    const next = [...this.teams.filter((one) => one.group !== team.group), team];
    if (next.length > PAUSED_TEAM_LIMITS.teams) throw new PausedTeamsLimit("too-many-teams", PAUSED_TEAM_LIMITS.teams);
    const decoded = decodePausedTeams({ v: 1, teams: next });
    if ("error" in decoded) throw new Error(decoded.error);
    if (decoded.skipped.length) throw new Error("a paused team couldn't be saved");
    const checked = decoded.teams.find((one) => one.group === team.group);
    if (!checked || checked.members.length !== team.members.length || checked.invalidMembers !== team.invalidMembers) {
      throw new Error("a team member's identity or launch choices could not be saved");
    }
    this.save(decoded.teams);
  }

  delete(group: string): void {
    if (this.error) throw new Error(this.error);
    this.skippedGroups.delete(group);
    if (this.teams.some((one) => one.group === group)) this.save(this.teams.filter((one) => one.group !== group));
  }

  private save(teams: PausedTeam[]): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ v: 1, teams: [...teams, ...this.unreadable] }, null, 2) + "\n", { mode: 0o600 });
      renameSync(temp, this.path);
    } finally { try { unlinkSync(temp); } catch { /* renamed */ } }
    this.teams = teams;
  }
}
