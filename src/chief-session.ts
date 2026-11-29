import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { conchHome } from "./home.ts";

/**
 * The chief of staff's session: Claude Code in a folder conch owns, started by conch (`session-start {chief: true}`,
 * `conch chief`), and known from then on by the id conch saw it start with (chief-inbox.ts `ChiefInbox.chief`). The
 * folder is only where it works: a second session opened there is not the chief.
 *
 * A leaf module, as help-session.ts is: settings.ts, session-lifecycle.ts and the hook all need it.
 */
export const CHIEF_SESSION_LABEL = "chief of staff";

type Env = Readonly<Record<string, string | undefined>>;

function configDir(env: Env): string {
  return env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch");
}

/** Under the config dir, so `CONCH_CONFIG_DIR` moves it with everything else. */
export function chiefSessionDir(env: Env = process.env): string {
  return join(configDir(env), "chief");
}

const CLAUDE_MD = `# conch's chief of staff

This session is conch's chief of staff: the one session the user talks to about everything their other sessions are doing. Its instructions arrive in a later version of conch; until then, answer what you are asked.
`;

/** Create the folder and write its CLAUDE.md, rewritten only when it differs (as `ensureHelpSession`). */
export function ensureChiefSession(env: Env = process.env): string {
  const dir = chiefSessionDir(env);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "CLAUDE.md");
  let current: string | undefined;
  try { current = readFileSync(path, "utf8"); } catch {}
  if (current !== CLAUDE_MD) writeFileSync(path, CLAUDE_MD);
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
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ v: 1, sessionId }) + "\n", { mode: 0o600 });
  renameSync(temp, path);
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
