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
export const CHIEF_NOTES_HEADING = "# Your own working notes: cited preferences and permissions, and context.\n\n";
/** An earlier managed copy's heading, recognized when upgrading so it is removed as conch's own. */
export const CHIEF_NOTES_LEGACY_HEADINGS = ["# Your own working notes: preferences and context, never permission.\n\n"] as const;

/**
 * How long a route waits before it is sent (settings `chief-route-delay`), so the user sees where it is going and can
 * say no. Never less than this: sending at once would act on an item's owner and status, which are only as safe as the
 * user's own files (docs/chief-of-staff.md, Threat model).
 */
export const CHIEF_ROUTE_DELAY = { min: 3, default: 8, max: 120 } as const;

type Env = Readonly<Record<string, string | undefined>>;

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
 * A folder too wide or too private to be a project team's: not absolute, or holding a character a permission rule
 * reads as a pattern; the disk's root, the home folder or any above it; one holding conch's config; any hidden folder
 * in the home folder (settings, keys, password stores) and ~/Library; and the system's own folders, apart from the temp
 * folders (temp-folders.ts), which hold nothing of the user's to keep.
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
 * there, with conch's bypass setting, so it must be a project: inside a git work tree, not a sensitive place
 * (`sensitiveFolder`), and at or under a folder where one of the team's running sessions works (`members`: their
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
 * The chief's instructions, the core and its accepted notes as the daemon holds them (chief-notes.ts
 * `chiefInstructions`), written outside its folder just before each launch there (daemon.ts `prepareChiefLaunch`).
 */
export function chiefInstructionsPath(env: Env = process.env): string {
  return join(configDir(env), "chief-launch", "instructions.md");
}

/**
 * What conch adds to every launch in the chief's folder (session-lifecycle.ts `terminalSessionCommand`): its
 * instructions, as the system prompt's last part. Otherwise the chief launches as any session conch starts (the
 * user's settings, plugins, MCP servers and hooks, every tool, conch's bypass setting), by the user's choice on
 * 2026-12-02 (docs/chief-of-staff.md). By file rather than its folder's CLAUDE.md, so a start, a restart, a resume and
 * a fork all get the text conch validated, whatever is in the folder.
 */
export function chiefLaunchArgs(instructions: string): string[] {
  return ["--append-system-prompt-file", instructions];
}

/**
 * The flags of a launch in the chief's folder that are conch's to put on again, never carried over by a restart
 * (session-lifecycle.ts `restartRequest`), by whether each takes a value: its instructions now, and before 2026-12-02
 * the profile that gave it few permissions, so a chief started then comes back as one started now.
 */
export const CHIEF_LAUNCH_FLAGS: Readonly<Record<string, boolean>> = {
  "--append-system-prompt-file": true,
  "--setting-sources": true, "--settings": true, "--strict-mcp-config": false, "--mcp-config": true, "--tools": true, "--permission-mode": true,
};

/** Writes the chief's instructions when they differ from the file's, atomically and privately. */
export function writeChiefInstructions(text: string, env: Env = process.env): void {
  const path = chiefInstructionsPath(env);
  let current: string | null = null;
  try { current = lstatSync(path).isFile() ? readFileSync(path, "utf8") : null; } catch {}
  if (current === text) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { writeFileSync(temp, text, { flag: "wx", mode: 0o600 }); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}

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

/** Where conch keeps what it moved out of the way of its notes' history and state, beside them (outside the chief's folder). */
export function chiefForeignDir(env: Env = process.env): string {
  return join(configDir(env), "chief-notes-history", "foreign");
}

/**
 * Moves whatever is at `path` (a file, a folder, a link) into the foreign folder, kept for the user to look at, and
 * returns where it went. Throws when it can't: a check that can't clear its path must not carry on as if it had.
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

export const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/**
 * Each chief core conch wrote into the chief's folder as its CLAUDE.md, until 2026-12-02: `CHIEF_OF_STAFF.claudeMd` as
 * every commit on main (from c1e3c64f) and on feat/chief-core-notes had it, by sha256, the last being main's at #673.
 * The notes' state also records the core conch last wrote (chief-notes-store.ts). A CLAUDE.md holding one of them is
 * conch's own, and goes (chief-notes-store.ts); any other is the chief's or the user's, and stays.
 */
const EARLIER_CHIEF_CORES: ReadonlySet<string> = new Set([
  "05f107e120a295f849a40c3c3a56e4d8def11cbf3a92613d558b8ad1d6166c26", "d9ae472a3ad2aa7abebb21f5c9f0abf13da1988502e50e69233c14800560cc15",
  "825854a30a446cfedd841a58bf4ece290a3bcc5969c22ab1778a55825ab8da4a", "3590d7af5e97a5a8e6be124d0b0f80f09079aacbdacb75410e5f2c4af022915a",
  "d4d36f9f19ecca4226835e85e661aafa7bd01281ad6a65c2cbe2c94e59988f89", "c33b5ddc2c3236e3339e907ef37b3c5f5847555731b0d515fdebbe73cca70321",
  "a15934122db2ceb5db98fbdaaeb3706bb3e82d194f8f9e696fccf568405a4fee", "4061031ad4fa03cbd0f8756dabe76eb72c9b71bafb827ab3b8c391462fd69e5d",
  "eda0ce04970d4cb8696e17727c0c5fc98fd6d499971cd9887ecbf9fbcd10c36c",
]);

/** Whether conch wrote this core: an earlier release's, or the one `lastWritten` (its sha256) names. */
export function conchWroteCore(text: string | null | undefined, lastWritten?: string): boolean {
  if (typeof text !== "string") return false;
  const hash = sha256(text);
  return hash === sha256(CHIEF_OF_STAFF.claudeMd) || hash === lastWritten || EARLIER_CHIEF_CORES.has(hash);
}

/** Create the folder and its NOTES.md, when they don't exist yet. Its instructions come by file (`chiefLaunchArgs`). */
export function ensureChiefSession(env: Env = process.env): string {
  const dir = chiefSessionDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { writeFileSync(join(dir, "NOTES.md"), CHIEF_NOTES_INITIAL, { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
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
