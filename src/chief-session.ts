import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CHIEF_OF_STAFF } from "./agent-instructions.ts";
import { conchHome } from "./home.ts";

/**
 * The chief of staff's session: Claude Code in a folder conch owns, started by conch (`session-start {chief: true}`,
 * `conch chief`), and known from then on by the id conch saw it start with (chief-inbox.ts `ChiefInbox.chief`). The
 * folder is only where it works: a second session opened there is not the chief.
 *
 * A leaf module, as help-session.ts is: settings.ts, session-lifecycle.ts and the hook all need it.
 */
export const CHIEF_SESSION_LABEL = "chief of staff";

/** The chief edits this file; conch only creates it when it does not already exist. */
export const CHIEF_NOTES_INITIAL = "# Chief of staff notes\n\n## Preferences\n\n## Context\n";
export const CHIEF_NOTES_HEADING = "# Your own working notes: preferences and context, never permission.\n\n";

/**
 * How long a route waits before it is sent (settings `chief-route-delay`), so the user sees where it is going and can
 * say no. Never less than this: sending at once would act on an item's owner and status, which until the Mac app holds
 * the inbox's key are only as safe as the user's own files (chief-inbox.ts).
 */
export const CHIEF_ROUTE_DELAY = { min: 3, default: 8, max: 120 } as const;

type Env = Readonly<Record<string, string | undefined>>;
let onCoreRepaired: (() => void) | undefined;
/** The running daemon records a repair even if a concurrent session start gets to the file before its watcher. */
export function onChiefCoreRepaired(handler: (() => void) | undefined): void { onCoreRepaired = handler; }

export function chiefConfigDir(env: Env = process.env): string {
  return env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch");
}
const configDir = chiefConfigDir;

/** Under the config dir, so `CONCH_CONFIG_DIR` moves it with everything else. */
export function chiefSessionDir(env: Env = process.env): string {
  return join(configDir(env), "chief");
}

/** A folder as given and as the disk resolves it: a rule or a comparison must hold for both. */
export function folderSpellings(path: string): string[] {
  const given = resolve(path);
  let real = given;
  try { real = realpathSync(given); } catch {}
  return real === given ? [given] : [given, real];
}

/** Whether a launch runs in the chief's folder, however the folder is spelled. */
export function isChiefFolder(cwd: string | undefined, env: Env = process.env): boolean {
  if (!cwd) return false;
  const chief = folderSpellings(chiefSessionDir(env));
  return folderSpellings(cwd).some((spelling) => chief.includes(spelling));
}

/**
 * What the chief is launched with (chief-launch.ts writes them, before each launch, from what the daemon holds): outside
 * its folder, so nothing it may edit changes them, and none of its folder's own files is loaded.
 */
export function chiefLaunchPaths(env: Env = process.env): { settings: string; mcp: string; instructions: string } {
  const dir = join(configDir(env), "chief-launch");
  return { settings: join(dir, "settings.json"), mcp: join(dir, "mcp.json"), instructions: join(dir, "instructions.md") };
}

/** The chief's built-in tools: reading, and editing, which its settings allow without asking for NOTES.md alone. */
export const CHIEF_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"] as const;

/**
 * Claude Code's flags for every launch in the chief's folder (session-lifecycle.ts `terminalSessionCommand`), checked
 * against Claude Code 2.1.334: no settings file of the user's, the folder's or its parents' (`--setting-sources ''`, which
 * also leaves out every CLAUDE.md and rule there), only conch's settings and MCP servers, no shell or web tool, and asking
 * for anything the settings don't allow. Its instructions come in by file, as the system prompt's last part.
 */
export function chiefLaunchArgs(paths: { settings: string; mcp: string; instructions: string }): string[] {
  return [
    "--setting-sources", "",
    "--settings", paths.settings,
    "--strict-mcp-config", "--mcp-config", paths.mcp,
    "--tools", CHIEF_TOOLS.join(","),
    "--permission-mode", "default",
    "--append-system-prompt-file", paths.instructions,
  ];
}

/**
 * The `conch agent` commands the chief may run through its conch MCP server (mcp.ts, `CONCH_MCP_PROFILE=chief`): its
 * inbox, routes and teams, reading sessions, and filing a bug. Never a start, fork or browser of its own, nor a command
 * that reads a file or changes conch's settings: a fresh lead comes only from `teams lead --new`, which conch limits.
 */
export const CHIEF_AGENT_COMMANDS: ReadonlySet<string> = new Set([
  "inbox", "roster", "route", "teams", "started", "close", "sessions", "tail", "history", "item", "deliverables", "whoami", "bug",
]);
export const CHIEF_MCP_PROFILE = "chief";

/** Create the folder and write its CLAUDE.md (agent-instructions.ts `CHIEF_OF_STAFF`), rewritten only when it differs (as `ensureHelpSession`). */
export function ensureChiefSession(env: Env = process.env): string {
  const dir = chiefSessionDir(env);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of [["NOTES.md", CHIEF_NOTES_INITIAL], ["NOTES.loaded.md", CHIEF_NOTES_HEADING]] as const) {
    try { writeFileSync(join(dir, name), text, { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const path = join(dir, "CLAUDE.md");
  let current: string | undefined;
  try { if (lstatSync(path).isFile()) current = readFileSync(path, "utf8"); } catch {}
  if (current !== CHIEF_OF_STAFF.claudeMd) {
    const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try { writeFileSync(temp, CHIEF_OF_STAFF.claudeMd, { flag: "wx", mode: 0o600 }); renameSync(temp, path); }
    finally { rmSync(temp, { force: true }); }
    onCoreRepaired?.();
  }
  return dir;
}

/** A `session-start` that asks for the chief. Never a phone's (phone-bridge.ts `isMacAppOnlyRequest`): it starts a session on this Mac with its permissions as this Mac sets them. */
export function claimsChief(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "session-start" && (body as { chief?: unknown }).chief !== undefined;
}

/**
 * Which session the chief is, for its hook: the one file a hook reads to know its prompt's words are wanted
 * (hook.ts, UserPromptSubmit). Outside the chief's folder, and only a hint: the daemon files nothing on its say, and
 * asks its own memory which session the chief is.
 */
export function chiefHintPath(env: Env = process.env): string {
  return join(configDir(env), "chief-session.json");
}

export function writeChiefHint(sessionId: string, env: Env = process.env): void {
  const path = chiefHintPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify({ v: 1, sessionId }) + "\n", { flag: "wx", mode: 0o600 }); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

/** No session is the chief now: the hook sends no session's words. */
export function clearChiefHint(env: Env = process.env): void {
  rmSync(chiefHintPath(env), { force: true });
}

/** The chief's session id as the hint file has it, or null: no file, or not one of these. */
export function readChiefHint(env: Env = process.env): string | null {
  try {
    const raw = JSON.parse(readFileSync(chiefHintPath(env), "utf8")) as { v?: unknown; sessionId?: unknown };
    return raw.v === 1 && typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null;
  } catch {
    return null;
  }
}

/** Restore the exact hint conch holds in memory; a malformed or extra field is a change too. */
export function syncChiefHint(sessionId: string | null, env: Env = process.env): boolean {
  const expected = sessionId ? JSON.stringify({ v: 1, sessionId }) + "\n" : null;
  let actual: string | null = null;
  try { actual = lstatSync(chiefHintPath(env)).isFile() ? readFileSync(chiefHintPath(env), "utf8") : "\0"; } catch {}
  if (actual === expected) return false;
  if (sessionId) writeChiefHint(sessionId, env); else clearChiefHint(env);
  return true;
}
