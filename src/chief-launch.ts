import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHIEF_MCP_PROFILE, chiefConfigDir, chiefLaunchPaths, chiefSessionDir, folderSpellings } from "./chief-session.ts";
import { conchHome } from "./home.ts";
import { CLAUDE_HOOK_EVENTS } from "./install.ts";

/**
 * The chief of staff runs with few permissions on purpose (2026-12-02 security review): a prompt-injected chief with
 * every permission could rewrite its own notes' guard with an ordinary file write. So conch launches it, every time and
 * whatever conch's `bypass-permissions` says, with a profile of its own (chief-session.ts `chiefLaunchArgs`), built here
 * from what the daemon holds and written outside the chief's folder just before the launch:
 *
 * - settings: what it may do without asking (read its own folder, the project teams' folders and conch's docs; edit
 *   NOTES.md; call conch's `conch_run` and Atlas), what it may never do (a shell, the web, subagents, notebooks, secret
 *   files, conch's own files), and conch's hooks, which are how its prompts reach the inbox and its permission
 *   questions reach the user. Everything else asks the user, as conch's ordinary "needs you".
 * - MCP servers: conch's own, in the chief profile (only the chief's commands, mcp.ts), and Atlas's if installed.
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
const within = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/**
 * A team's folder the chief may read without asking. The chief can set a team's folder itself (`teams folder`), so one
 * that would open far more than a project is left to ask: the disk's root, the home folder or any above it, one holding
 * conch's config, and the folders of settings and keys.
 */
function readableFolder(folder: string, home: string, configDir: string): boolean {
  if (!folder.startsWith("/") || PATTERN.test(folder) || within(home, folder) || within(configDir, folder)) return false;
  return ![".config", ".claude", ".claude-swap-backup", ".codex", ".ssh", ".aws", ".gnupg", "Library"].some((name) => within(folder, join(home, name)));
}
const absolute = (path: string) => `/${path}`;

/** Files nothing of the chief's reads or writes, even with the user's yes. A `Read` deny refuses edits there too. */
function secretReads(configDir: string): string[] {
  return [
    "~/.ssh/**", "~/.aws/**", "~/.gnupg/**", "~/Library/Keychains/**", "~/.config/gh/**", "~/.netrc", "~/.npmrc",
    "~/.docker/config.json", "//**/.env*", "//**/*credential*", "//**/*secret*", "~/.config/*/auth*", "~/.codex/auth*",
    "~/.claude/.credentials*", "~/.claude-swap-backup/**",
    // conch's own: the phone's token, the relay's pairing, the push key, the device id, Claude sign-ins and browser sign-ins.
    ...["phone-token", "relay-pairing.json", "push-key.json", "device-id", "claude-session-sign-ins.json",
      "claude-session-sign-ins/**", "claude-sign-ins/**", "browser-sign-ins.json"].map((name) => absolute(join(configDir, name))),
  ].map((path) => `Read(${path})`);
}

/** What the chief must never write, even with a yes by mistake: what conch writes for it, and what any session loads. */
function protectedWrites(chiefDir: readonly string[], configDir: string): string[] {
  const inFolder = chiefDir.flatMap((dir) => ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "NOTES.loaded.md", ".mcp.json", ".claude/**"]
    .map((name) => absolute(join(dir, name))));
  const conchs = ["chief-launch/**", "chief-notes-history/**", "chief-session.json", "CLAUDE.md"].map((name) => absolute(join(configDir, name)));
  return [...inFolder, ...conchs, absolute(join(dirname(configDir), "CLAUDE.md")), "~/.claude/**", "~/.claude.json"].map((path) => `Edit(${path})`);
}

/** The settings the chief is launched with (`--settings`): its permissions and conch's hooks, and nothing else. */
export function chiefSettings(input: ChiefProfileInput): Record<string, unknown> {
  const reads = [...new Set(input.readFolders)].filter((folder) => readableFolder(folder, input.home, input.configDir));
  const notes = input.chiefDir.filter((dir) => !PATTERN.test(dir)).map((dir) => `Edit(${absolute(join(dir, "NOTES.md"))})`);
  return {
    permissions: {
      defaultMode: "default",
      disableBypassPermissionsMode: "disable",
      allow: [
        ...notes,
        ...reads.map((folder) => `Read(${absolute(folder)}/**)`),
        "mcp__conch__conch_run",
        ...(input.atlas ? ["mcp__atlas__*"] : []),
      ],
      deny: [
        "Bash", "PowerShell", "Monitor", "WebFetch", "WebSearch", "Agent", "NotebookEdit",
        ...secretReads(input.configDir),
        ...protectedWrites(input.chiefDir, input.configDir),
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
 * Whether a chief that started is wired as conch launched it: its command line carries conch's settings (and so its
 * hooks), its conch MCP server reported in, and, for a launch conch just made, its SessionStart hook reached the daemon.
 * A chief missing any of these is not the chief: what the user says there would go unfiled, or it would have no tools.
 */
export function chiefWiring(seen: { commandLine: string | null; mcp: boolean; hook: boolean | undefined }, settingsPath: string):
  { ok: true } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  // As `ps` shows it: words joined by single spaces, an empty argument gone.
  const line = seen.commandLine === null ? "" : ` ${seen.commandLine.trim().split(/\s+/).join(" ")} `;
  const settings = ` --settings ${settingsPath.trim().split(/\s+/).join(" ")} `;
  if (!line.includes(settings) || !line.includes(" --strict-mcp-config ") || line.includes(" --dangerously-skip-permissions ")) missing.push("conch's launch settings");
  if (seen.hook === false) missing.push("conch's hooks");
  if (!seen.mcp) missing.push("conch's tools");
  return missing.length ? { ok: false, missing } : { ok: true };
}
