import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHIEF_MCP_PROFILE, chiefConfigDir, chiefLaunchPaths, chiefSessionDir, folderSpellings, sensitiveFolder } from "./chief-session.ts";
import type { SidebarGroups } from "./sidebar-groups.ts";
import { conchHome } from "./home.ts";
import { CLAUDE_HOOK_EVENTS } from "./install.ts";

/**
 * The chief of staff runs with few permissions on purpose (2026-12-02 security review): a prompt-injected chief with
 * every permission could rewrite its own notes' guard with an ordinary file write. So conch launches it, every time and
 * whatever conch's `bypass-permissions` says, with a profile of its own (chief-session.ts `chiefLaunchArgs`), built here
 * from what the daemon holds and written outside the chief's folder just before the launch:
 *
 * - settings: what it may do without asking (read its own folder, the project teams' folders and conch's docs; edit
 *   NOTES.md; call conch's `conch_run`; list, search and read Atlas), what it may never do (a shell, the web, subagents,
 *   notebooks, secret files, conch's own files, writing to Atlas), and conch's hooks, which are how its prompts reach
 *   the inbox and its permission questions reach the user. Everything else asks the user, as conch's ordinary "needs you".
 * - MCP servers: conch's own, in the chief profile (only the chief's commands, mcp.ts), and Atlas's if installed.
 *
 * What a steered chief can still do: read its own folder, the user's team folders and conch's docs, and Atlas; run its
 * conch commands (route, arrange teams, close the sessions it started, read any session's transcript, write a note or
 * a route's why a lead reads: short, labelled as its own, with no web address); send chief-chosen text to the Atlas
 * server in its search queries and the page paths it reads, which is a path off this Mac, if a narrow one; and ask the
 * user for anything else, which a mistaken yes would allow. It can't write Atlas pages, attach a link of its own
 * choosing, or file a bug a fix session would act on.
 * - instructions: the core and the validated notes, from the daemon's memory, never read back from the folder.
 *
 * Rule syntax as Claude Code's permissions documentation gives it, checked by running Claude Code 2.1.334 against
 * these rules in a scratch folder (`claude -p`, 2026-12-02): `//` anchors an absolute path, a `Read` deny also refuses
 * edits there, an `Edit` allow covers Write, a bare tool name in `deny` removes the tool.
 */

type Env = Readonly<Record<string, string | undefined>>;

export interface ChiefProfileInput {
  /** The chief's folder, as given and as the disk resolves it (chief-session.ts `folderSpellings`). */
  chiefDir: readonly string[];
  /** conch's config folder, where its tokens and the chief's history, hint and launch files live. */
  configDir: string;
  /** The user's home folder. */
  home: string;
  /** The folders the chief may read without asking: each project team's folder and conch's docs, each spelling. */
  readFolders: readonly string[];
  /** `conch hook`, as `conch setup` wires it (install.ts `conchInvocation`). */
  hookCommand: string;
  /** How to run conch's MCP server: this install's `conch mcp`. */
  conchMcp: { command: string; args: readonly string[] };
  /** Atlas's MCP server, from its installed plugin (`atlasMcpServer`), when the user has it. */
  atlas?: Record<string, unknown>;
}

/** Characters a gitignore-style rule would read as a pattern: a folder holding one is left to ask, never widened. */
const PATTERN = /[*?[\]\\!#\n\r]/;

/**
 * The folders the chief reads without asking, besides its own: each project team's folder the user's own start set
 * (`folderSetBy: "user"`), never one the chief set with `teams folder` (reads there ask the user), and conch's docs.
 */
export function chiefReadFolders(groups: SidebarGroups["groups"], docs?: string): string[] {
  return [...groups.flatMap((group) => group.folder && group.folderSetBy === "user" ? [group.folder] : []), ...(docs ? [docs] : [])];
}
const absolute = (path: string) => `/${path}`;

/**
 * Atlas, as the chief's MCP config names it (`chiefMcpConfig`) and as its plugin would: the chief lists, searches and
 * reads it, and never writes it. Atlas is a wiki that leaves this Mac, so a steered chief that reads the team folders
 * must not be able to carry them there: its writing tools are refused by name, and any other
 * whose name says it writes, even with a yes. Any other Atlas tool asks the user. Reading still sends what the chief
 * chooses to the Atlas server (a search query, a page path), so it is narrowed, not closed. The chief's index page is to
 * be written by conch itself, from the inbox (docs/backlog.md).
 */
const ATLAS_SERVERS = ["atlas", "plugin_atlas_atlas"];
const ATLAS_READS = ["atlas_wiki_list", "atlas_wiki_search", "atlas_wiki_read"];
const ATLAS_WRITES = ["atlas_wiki_create", "atlas_wiki_edit", ...["create", "edit", "write", "delete", "remove", "update", "move", "rename", "publish", "upload", "append", "patch"].map((verb) => `*${verb}*`)];

/** Files nothing of the chief's reads or writes, even with the user's yes. A `Read` deny refuses edits there too. */
function secretReads(configDir: string): string[] {
  return [
    "~/.ssh/**", "~/.aws/**", "~/.gnupg/**", "~/Library/Keychains/**", "~/.config/gh/**", "~/.netrc", "~/.npmrc",
    "~/.docker/config.json", "//**/.env*", "//**/*credential*", "//**/*secret*", "~/.config/*/auth*", "~/.codex/auth*",
    "~/.claude/.credentials*", "~/.claude-swap-backup/**",
    // Codex's config holds its MCP servers' tables, whose env and headers may carry their tokens.
    "~/.codex/config.toml",
    // conch's own: the phone's token, the relay's pairing, the push key, the device id, Claude sign-ins and browser sign-ins.
    ...["phone-token", "relay-pairing.json", "push-key.json", "device-id", "claude-session-sign-ins.json",
      "claude-session-sign-ins/**", "claude-sign-ins/**", "browser-sign-ins.json"].map((name) => absolute(join(configDir, name))),
  ].map((path) => `Read(${path})`);
}

/**
 * What the chief must never write, even with a yes by mistake: what conch writes for it, what any session loads, conch's
 * control files, and every agent profile's folder. conch's config folder can't be denied whole: a deny beats an allow
 * (Claude Code 2.1.334, measured: `Edit(//<folder>/**)` refuses the NOTES.md an allow names), so its control files are
 * named, and every `.json` and `.jsonl` file directly in it is refused besides (`*` doesn't reach into chief/). The
 * agent profiles conch itself makes live in it too (`claude/<id>`, `codex/<id>`): a settings file there would put hooks
 * into every session on that profile.
 */
function protectedWrites(chiefDir: readonly string[], configDir: string): string[] {
  const inFolder = chiefDir.flatMap((dir) => ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "NOTES.loaded.md", ".mcp.json", ".claude/**"]
    .map((name) => absolute(join(dir, name))));
  const conchs = ["chief-launch/**", "chief-notes-history/**", "chief-session.json", "CLAUDE.md", "settings.json", "sidebar-groups.json",
    "started-sessions.json", "chief-inbox.json", "paused-teams.json", "teams.json", "team-instances.json", "state.json", "dismissed.json",
    "*.json", "*.jsonl", "mcp-servers/**", "claude/**", "codex/**"].map((name) => absolute(join(configDir, name)));
  return [...inFolder, ...conchs, absolute(join(dirname(configDir), "CLAUDE.md")), "~/.claude/**", "~/.claude.json", "~/.claude-*/**", "~/.codex/**"]
    .map((path) => `Edit(${path})`);
}

/** The settings the chief is launched with (`--settings`): its permissions and conch's hooks, and nothing else. */
export function chiefSettings(input: ChiefProfileInput): Record<string, unknown> {
  // Even a user's folder is left to ask when it is a sensitive place (chief-session.ts `sensitiveFolder`).
  const reads = [...new Set(input.readFolders)].filter((folder) => !sensitiveFolder(folder, input.home, input.configDir));
  const notes = input.chiefDir.filter((dir) => !PATTERN.test(dir)).map((dir) => `Edit(${absolute(join(dir, "NOTES.md"))})`);
  return {
    permissions: {
      defaultMode: "default",
      disableBypassPermissionsMode: "disable",
      allow: [
        ...notes,
        ...reads.map((folder) => `Read(${absolute(folder)}/**)`),
        "mcp__conch__conch_run",
        ...(input.atlas ? ATLAS_READS.map((tool) => `mcp__atlas__${tool}`) : []),
      ],
      deny: [
        "Bash", "PowerShell", "Monitor", "WebFetch", "WebSearch", "Agent", "NotebookEdit",
        ...secretReads(input.configDir),
        ...protectedWrites(input.chiefDir, input.configDir),
        ...ATLAS_SERVERS.flatMap((server) => ATLAS_WRITES.map((tool) => `mcp__${server}__${tool}`)),
      ],
    },
    // Auto mode would let a classifier, not the user, approve what the rules don't.
    disableAutoMode: "disable",
    // Auto memory is a file it could write without asking and that loads into every later conversation: off.
    autoMemoryEnabled: false,
    hooks: Object.fromEntries(CLAUDE_HOOK_EVENTS.map((event) => [event, [{ hooks: [{ type: "command", command: input.hookCommand, timeout: 15 }] }]])),
  };
}

/** The MCP servers the chief is launched with (`--mcp-config`, alone with `--strict-mcp-config`). */
export function chiefMcpConfig(input: Pick<ChiefProfileInput, "conchMcp" | "atlas">): { mcpServers: Record<string, unknown> } {
  return {
    mcpServers: {
      conch: { command: input.conchMcp.command, args: [...input.conchMcp.args], env: { CONCH_MCP_PROFILE: CHIEF_MCP_PROFILE } },
      ...(input.atlas ? { atlas: input.atlas } : {}),
    },
  };
}

/**
 * Atlas's MCP server, as its installed Claude Code plugin declares it (`<installPath>/.mcp.json`), with the plugin's root
 * put in: a plugin's server can't be passed any other way, since `--strict-mcp-config` drops a `--plugin-dir` plugin's
 * servers (measured, Claude Code 2.1.334). Only when the user's settings enable it; undefined otherwise.
 */
export function atlasMcpServer(claudeDir: string, read: (path: string) => string | null = readText): Record<string, unknown> | undefined {
  try {
    const enabled = (JSON.parse(read(join(claudeDir, "settings.json")) ?? "{}") as { enabledPlugins?: Record<string, unknown> }).enabledPlugins ?? {};
    const ledger = JSON.parse(read(join(claudeDir, "plugins", "installed_plugins.json")) ?? "{}") as { plugins?: Record<string, unknown> };
    for (const [id, installs] of Object.entries(ledger.plugins ?? {})) {
      if (!id.startsWith("atlas@") || enabled[id] !== true || !Array.isArray(installs)) continue;
      const root = (installs.at(-1) as { installPath?: unknown } | undefined)?.installPath;
      if (typeof root !== "string" || !root.startsWith("/")) continue;
      const servers = (JSON.parse(read(join(root, ".mcp.json")) ?? "{}") as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
      const server = servers.atlas ?? Object.values(servers)[0];
      if (!server || typeof server !== "object") continue;
      return JSON.parse(JSON.stringify(server).replaceAll("${CLAUDE_PLUGIN_ROOT}", root.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")));
    }
  } catch {}
  return undefined;
}

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

/** Atomic and private, replacing a symlink itself, never what it points at. */
function privateWrite(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { writeFileSync(temp, text, { flag: "wx", mode: 0o600 }); renameSync(temp, path); chmodSync(path, 0o600); }
  finally { rmSync(temp, { force: true }); }
}

/**
 * The launch files as the daemon last wrote them, put back if anything else changes them (daemon.ts runs `guard` with
 * the chief's other files). Claude Code reads them at launch; the instructions perhaps again on a compaction.
 */
export class ChiefLaunchFiles {
  readonly #env: Env;
  readonly #expected = new Map<string, string>();
  constructor(env: Env = process.env) { this.#env = env; }

  write(files: { settings: string; mcp: string; instructions: string }): void {
    const paths = chiefLaunchPaths(this.#env);
    mkdirSync(dirname(paths.settings), { recursive: true, mode: 0o700 });
    for (const key of ["settings", "mcp", "instructions"] as const) {
      privateWrite(paths[key], files[key]);
      this.#expected.set(paths[key], files[key]);
    }
  }

  /** Only the instructions, as the loaded notes change. Nothing until the first launch wrote them all. */
  instructions(text: string): void {
    const path = chiefLaunchPaths(this.#env).instructions;
    if (!this.#expected.has(path) || this.#expected.get(path) === text) return;
    privateWrite(path, text);
    this.#expected.set(path, text);
  }

  /** The files that were changed and are now restored. */
  guard(): string[] {
    const restored: string[] = [];
    for (const [path, text] of this.#expected) {
      let actual: string | null = null;
      try { actual = lstatSync(path).isFile() ? readFileSync(path, "utf8") : "\0"; } catch {}
      if (actual === text) continue;
      try { rmSync(path, { recursive: true, force: true }); } catch {}
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      privateWrite(path, text);
      restored.push(path);
    }
    return restored;
  }
}

/** Every file of the profile, for one launch. */
export function chiefLaunchFiles(input: ChiefProfileInput, instructions: string): { settings: string; mcp: string; instructions: string } {
  return {
    settings: `${JSON.stringify(chiefSettings(input), null, 2)}\n`,
    mcp: `${JSON.stringify(chiefMcpConfig(input), null, 2)}\n`,
    instructions,
  };
}

/** The input for this Mac: the chief's folder and conch's config folder from `env`, the rest from the daemon. */
export function chiefProfileInput(
  options: { readFolders: readonly string[]; hookCommand: string; conchMcp: ChiefProfileInput["conchMcp"]; atlas?: Record<string, unknown> },
  env: Env = process.env,
): ChiefProfileInput {
  return {
    chiefDir: folderSpellings(chiefSessionDir(env)),
    configDir: chiefConfigDir(env),
    home: conchHome(),
    readFolders: options.readFolders.flatMap((folder) => folderSpellings(folder)),
    hookCommand: options.hookCommand,
    conchMcp: options.conchMcp,
    ...(options.atlas ? { atlas: options.atlas } : {}),
  };
}

/**
 * What else conch's own launches of the chief put on its command line (session-lifecycle.ts `terminalSessionCommand`):
 * its model and effort, the conversation a restart, resume or hand-off opens, and a fork's switch. Each takes one word
 * (`true`) or none; conch gives the chief no first message.
 */
const CHIEF_LAUNCH_EXTRAS: Readonly<Record<string, boolean>> = {
  "--model": true, "--effort": true, "--resume": true, "--session-id": true, "--fork-session": false, "--continue": false,
};

/**
 * Whether a command line is exactly the profile conch launches the chief with (`expected`: chief-session.ts
 * `chiefLaunchArgs` for the current launch files): an allow-list. Its flags each once, in either spelling (`--flag
 * value`, `--flag=value`), with their values; besides them only `CHIEF_LAUNCH_EXTRAS`, each at most once; and nothing
 * else at all, so a flag conch doesn't know (`-p`, `--ide`, `--agent`, a permission prompt tool) or a stray word fails.
 * Read as `ps` shows it: the program's words first, then words joined by single spaces, an empty argument gone, so a
 * value is matched as the words that follow its flag.
 */
export function chiefCommandLineProblems(commandLine: string, expected: readonly string[]): string[] {
  const words = commandLine.trim().split(/\s+/);
  const profile = new Map<string, string[] | null>();
  for (let index = 0; index < expected.length; index += 1) {
    const flag = expected[index]!;
    const next = expected[index + 1];
    const value = next !== undefined && !next.startsWith("--") ? next : undefined;
    if (value !== undefined) index += 1;
    profile.set(flag, value === undefined ? null : value.trim() ? value.trim().split(/\s+/) : []);
  }
  const problems: string[] = [];
  const seen = new Map<string, number>();
  // The program: every word before its first flag (`claude`, or `node …/cli.js`).
  let at = words.findIndex((word) => word.startsWith("-"));
  if (at < 0) at = words.length;
  while (at < words.length) {
    const word = words[at]!;
    if (!word.startsWith("--")) { problems.push(`${word} isn't conch's`); at += 1; continue; }
    const equals = word.indexOf("=");
    const flag = equals > 0 ? word.slice(0, equals) : word;
    seen.set(flag, (seen.get(flag) ?? 0) + 1);
    if (profile.has(flag)) {
      const want = profile.get(flag);
      if (want === null) { if (equals > 0) problems.push(`${flag} with a value`); at += 1; continue; }
      const got = equals > 0 ? [word.slice(equals + 1), ...words.slice(at + 1, at + want!.length)] : words.slice(at + 1, at + 1 + want!.length);
      if (got.join(" ") !== want!.join(" ")) problems.push(`${flag} not as conch set it`);
      at += 1 + (equals > 0 ? Math.max(0, want!.length - 1) : want!.length);
      continue;
    }
    if (Object.hasOwn(CHIEF_LAUNCH_EXTRAS, flag)) {
      if (!CHIEF_LAUNCH_EXTRAS[flag]) { if (equals > 0) problems.push(`${flag} with a value`); at += 1; continue; }
      const value = equals > 0 ? word.slice(equals + 1) : words[at + 1];
      if (value === undefined || value === "" || value.startsWith("-")) problems.push(`${flag} without its value`);
      at += equals > 0 ? 1 : 2;
      continue;
    }
    problems.push(`${flag} isn't conch's`);
    at += 1;
  }
  for (const flag of profile.keys()) if (seen.get(flag) !== 1) problems.push(`${flag} ${seen.get(flag) ? "more than once" : "missing"}`);
  for (const flag of Object.keys(CHIEF_LAUNCH_EXTRAS)) if ((seen.get(flag) ?? 0) > 1) problems.push(`${flag} more than once`);
  return problems;
}

/** How long a chief's command line may stay unreadable before the user is told conch can't verify it. */
export const CHIEF_UNREADABLE_MS = 2 * 60_000;

/**
 * What one look at a chief process's command line says (`ps`, which can fail: it couldn't run, or the pid is between
 * states). Read and conch's profile: `wired`; read and not: `unwired`, the one failed check, after which the chief is
 * dropped and closed. Not read: `retry` while the process lives, `unverifiable` once that has lasted
 * `CHIEF_UNREADABLE_MS` (the user is told, nothing is closed), and `gone` when the process has ended. Until it is
 * `wired`, nothing said there is filed or routed.
 */
export function chiefCommandLineOutcome(look: { commandLine: string | null; alive: boolean; unreadableSince: number; now: number }, expected: readonly string[]):
  "wired" | "unwired" | "retry" | "unverifiable" | "gone" {
  if (look.commandLine !== null) return chiefCommandLineProblems(look.commandLine, expected).length ? "unwired" : "wired";
  if (!look.alive) return "gone";
  return look.now - look.unreadableSince >= CHIEF_UNREADABLE_MS ? "unverifiable" : "retry";
}

/**
 * Whether a chief that started is wired as conch launched it: its command line is exactly conch's profile
 * (`chiefCommandLineProblems`), its conch MCP server reported in, and, for a launch conch just made, its SessionStart
 * hook reached the daemon. A chief missing any of these is not the chief: what the user says there would go unfiled, it
 * would have no tools, or more permissions than conch gives it.
 */
export function chiefWiring(seen: { commandLine: string | null; mcp: boolean; hook: boolean | undefined }, expected: readonly string[]):
  { ok: true } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  if (seen.commandLine === null || chiefCommandLineProblems(seen.commandLine, expected).length) missing.push("conch's launch settings");
  if (seen.hook === false) missing.push("conch's hooks");
  if (!seen.mcp) missing.push("conch's tools");
  return missing.length ? { ok: false, missing } : { ok: true };
}

/**
 * What conch does with a session it recorded as the chief that doesn't run as conch launches one (a chief started with
 * conch's bypass setting, before conch gave it few permissions): it is no longer the chief at once, and conch closes it
 * with the ordinary safe close (`close`), never mid-turn, while it waits on the user, while background work runs or
 * while its state is unknown (`wait`), and does nothing once it has `gone`.
 */
export function unwiredChiefAction(session: { status?: string; backgroundWork?: boolean; ended?: boolean } | undefined): "close" | "wait" | "gone" {
  if (!session || session.ended) return "gone";
  if (session.backgroundWork || session.status === undefined || session.status === "working" || session.status === "needs") return "wait";
  return "close";
}
