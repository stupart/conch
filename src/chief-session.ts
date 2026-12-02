import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CHIEF_OF_STAFF } from "./agent-instructions.ts";
import { conchHome } from "./home.ts";
import { realTempFolders, tempFolders } from "./temp-folders.ts";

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
export type ChiefFolderRepair = "managed instructions" | "foreign files" | "chief folder";
let onCoreRepaired: ((what: ChiefFolderRepair) => void) | undefined;
/** The running daemon records a repair even if a concurrent session start gets to the file before its watcher. */
export function onChiefCoreRepaired(handler: ((what: ChiefFolderRepair) => void) | undefined): void { onCoreRepaired = handler; }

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

const within = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/**
 * A folder too wide or too private to be a project team's, or for the chief to read without asking: not absolute, or
 * holding a character a permission rule reads as a pattern; the disk's root, the home folder or any above it; one
 * holding conch's config; any hidden folder in the home folder (settings, keys, password stores) and ~/Library; and
 * the system's own folders, apart from the temp folders (temp-folders.ts), which hold nothing of the user's to keep.
 */
export function sensitiveFolder(folder: string, home: string, configDir: string): boolean {
  if (!folder.startsWith("/") || /[*?[\]\\!#\n\r]/.test(folder) || within(home, folder) || within(configDir, folder)) return true;
  if (within(folder, join(home, "Library")) || folder.slice(home.length).startsWith("/.") && within(folder, home)) return true;
  if ([...tempFolders(), ...realTempFolders()].some((temp) => folder.startsWith(`${temp}/`))) return false;
  return ["/etc", "/private", "/var", "/System", "/Library", "/usr", "/bin", "/sbin", "/dev", "/cores", "/Volumes", "/opt"]
    .some((system) => within(folder, system));
}

/** The top of the git work tree a folder is in (the nearest folder above it holding `.git`), or undefined. */
export function gitTopLevel(folder: string): string | undefined {
  for (let at = resolve(folder); ; at = dirname(at)) {
    if (entryKind(join(at, ".git")) !== "none") return at;
    if (dirname(at) === at) return undefined;
  }
}

/**
 * Why the chief may not point a project team at `folder` (`conch agent teams folder`), or undefined. A fresh lead starts
 * there, and the user may let the chief read it; so it must be a project: inside a git work tree, not a sensitive
 * place (`sensitiveFolder`), and at or under a folder where one of the team's running sessions works (`members`: their
 * folders), so the chief can only point a team where its own sessions already are.
 */
export function teamFolderRefusal(folder: string, places: { home: string; configDir: string; members: readonly string[] }): string | undefined {
  const spellings = folderSpellings(folder);
  if (spellings.some((one) => sensitiveFolder(one, places.home, places.configDir))) return `${folder} is too wide or too private to be a project team's folder`;
  if (!gitTopLevel(folder)) return `${folder} isn't inside a git work tree`;
  const roots = places.members.flatMap((cwd) => [cwd, gitTopLevel(cwd)].flatMap((one) => one ? folderSpellings(one) : []));
  if (!spellings.some((one) => roots.some((root) => within(one, root)))) {
    return `${folder} isn't at or under a folder where one of the team's running sessions works: start or add one there first`;
  }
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
 * inbox, routes and teams, and reading sessions. Never a start, fork or browser of its own, a command that reads a file
 * or changes conch's settings, nor `bug`: a bug report becomes a failure ticket whose words a fix session (with conch's
 * bypass setting, in conch's own checkout) is handed, so a steered chief would be writing that session's brief. It tells
 * the user in a line instead. A fresh lead comes only from `teams lead --new`, which conch limits.
 */
export const CHIEF_AGENT_COMMANDS: ReadonlySet<string> = new Set([
  "inbox", "roster", "route", "teams", "started", "close", "sessions", "tail", "history", "item", "deliverables", "whoami",
]);
export const CHIEF_MCP_PROFILE = "chief";

/** What is at a path, never following a link: nothing, a regular file, a real folder, or something else. */
export function entryKind(path: string): "none" | "file" | "dir" | "other" {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? "file" : stat.isDirectory() ? "dir" : "other";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "none" : "other";
  }
}

/** Where conch keeps what it moved out of the chief's way, beside the notes' history (outside the chief's folder). */
export function chiefForeignDir(env: Env = process.env): string {
  return join(configDir(env), "chief-notes-history", "foreign");
}

/**
 * Moves whatever is at `path` (a file, a folder, a link) into the foreign folder, kept for the user to look at, and
 * returns where it went. Throws when it can't: a guard that can't clear its path must not carry on as if it had.
 */
export function moveAside(path: string, env: Env = process.env, now = Date.now()): string {
  const history = dirname(chiefForeignDir(env));
  if (entryKind(history) !== "dir" && entryKind(history) !== "none") renameSync(history, `${history}.moved-${now}`);
  mkdirSync(chiefForeignDir(env), { recursive: true, mode: 0o700 });
  const name = basename(path).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\./, "dot");
  const target = join(chiefForeignDir(env), `${new Date(now).toISOString().replaceAll(":", "-")}-${name}-${crypto.randomUUID().slice(0, 8)}`);
  renameSync(path, target);
  return target;
}

/**
 * What Claude Code loads from a project's folder besides CLAUDE.md (instructions, rules, settings, commands, agents,
 * skills, MCP servers). The chief is launched without its folder's files (`chiefLaunchArgs`), and its folder holds
 * none of them either: only conch's CLAUDE.md and NOTES.loaded.md, and its NOTES.md.
 */
export const CHIEF_FOLDER_LOADED = ["CLAUDE.local.md", "AGENTS.md", ".mcp.json", ".claude"] as const;
const CHIEF_FOLDER_OWN = ["CLAUDE.md", "NOTES.loaded.md", "NOTES.md"] as const;
export type ChiefFolderName = (typeof CHIEF_FOLDER_LOADED)[number] | (typeof CHIEF_FOLDER_OWN)[number];

/** Moves aside everything Claude Code would load from the chief's folder, and anything not a file where conch's are. */
export function sweepChiefFolder(env: Env = process.env, now = Date.now()): ChiefFolderName[] {
  const dir = chiefSessionDir(env);
  const moved: ChiefFolderName[] = [];
  for (const name of CHIEF_FOLDER_LOADED) {
    if (entryKind(join(dir, name)) !== "none") { moveAside(join(dir, name), env, now); moved.push(name); }
  }
  for (const name of CHIEF_FOLDER_OWN) {
    const kind = entryKind(join(dir, name));
    if (kind === "dir" || kind === "other") { moveAside(join(dir, name), env, now); moved.push(name); }
  }
  return moved;
}

/**
 * Instruction files above the chief's folder that Claude Code loads from a project's parents when it reads a project's
 * own (`~/.config/conch`, `~/.config`). Not conch's to move: they may be the user's. The chief isn't started while one
 * is there (daemon.ts `prepareChiefLaunch`).
 */
export function chiefParentInstructions(env: Env = process.env): string[] {
  const config = configDir(env);
  return [config, dirname(config)].flatMap((dir) => ["CLAUDE.md", "CLAUDE.local.md"].map((name) => join(dir, name)))
    .filter((path) => entryKind(path) !== "none");
}

export const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/**
 * Each chief core conch wrote before this one: `CHIEF_OF_STAFF.claudeMd` as every commit on main (from c1e3c64f) and on
 * feat/chief-core-notes had it, by sha256. A CLAUDE.md holding one of them is conch's own older text, put right without
 * a word: only text conch never wrote is reported. From now on the notes' state also records the core conch last wrote
 * (chief-notes-store.ts), so a release that changes the core needn't add its predecessor here.
 */
const EARLIER_CHIEF_CORES: ReadonlySet<string> = new Set([
  "05f107e120a295f849a40c3c3a56e4d8def11cbf3a92613d558b8ad1d6166c26", "d9ae472a3ad2aa7abebb21f5c9f0abf13da1988502e50e69233c14800560cc15",
  "825854a30a446cfedd841a58bf4ece290a3bcc5969c22ab1778a55825ab8da4a", "3590d7af5e97a5a8e6be124d0b0f80f09079aacbdacb75410e5f2c4af022915a",
  "d4d36f9f19ecca4226835e85e661aafa7bd01281ad6a65c2cbe2c94e59988f89", "c33b5ddc2c3236e3339e907ef37b3c5f5847555731b0d515fdebbe73cca70321",
  "a15934122db2ceb5db98fbdaaeb3706bb3e82d194f8f9e696fccf568405a4fee", "4061031ad4fa03cbd0f8756dabe76eb72c9b71bafb827ab3b8c391462fd69e5d",
]);

/** Whether conch wrote this core: an earlier release's, or the one `lastWritten` (its sha256) names. */
export function conchWroteCore(text: string | null | undefined, lastWritten?: string): boolean {
  if (typeof text !== "string") return false;
  const hash = sha256(text);
  return hash === sha256(CHIEF_OF_STAFF.claudeMd) || hash === lastWritten || EARLIER_CHIEF_CORES.has(hash);
}

/**
 * Create the folder and write its CLAUDE.md (agent-instructions.ts `CHIEF_OF_STAFF`), rewritten only when it differs (as
 * `ensureHelpSession`); first move aside anything Claude Code would load there, or that isn't a file where conch's are
 * (`sweepChiefFolder`). Each change is reported (`onChiefCoreRepaired`); a path it can't clear throws.
 */
export function ensureChiefSession(env: Env = process.env): string {
  const dir = chiefSessionDir(env);
  // The folder itself: a real one, never a link to somewhere else.
  if (entryKind(dir) !== "dir" && entryKind(dir) !== "none") { moveAside(dir, env); onCoreRepaired?.("chief folder"); }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const moved = sweepChiefFolder(env);
  if (moved.length) onCoreRepaired?.("foreign files");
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
    // An older core of conch's (a release changed it) is put right without a word.
    if (!conchWroteCore(current)) onCoreRepaired?.("managed instructions");
  }
  return dir;
}

/** A `session-start` that asks for the chief. Never a phone's (phone-bridge.ts `isMacAppOnlyRequest`): it starts a session on this Mac with its permissions as this Mac sets them. */
export function claimsChief(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "session-start" && (body as { chief?: unknown }).chief !== undefined;
}

/** Even a malformed claim to be the Mac's chief button stays off the phone and is checked at the socket. */
export function claimsAppChief(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "session-start" && (body as { appChief?: unknown }).appChief !== undefined;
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
