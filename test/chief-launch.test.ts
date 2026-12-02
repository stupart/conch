import { expect, test } from "bun:test";
import { atlasMcpServer, chiefMcpConfig, chiefSettings, chiefWiring } from "../src/chief-launch.ts";
import { chiefInstructions } from "../src/chief-notes.ts";
import { restartRequest, terminalSessionCommand } from "../src/session-lifecycle.ts";

/** The chief of staff's launch profile (chief-launch.ts): the rules Claude Code is given, as it parses them. */

const input = {
  chiefDir: ["/Users/u/.config/conch/chief"],
  configDir: "/Users/u/.config/conch",
  home: "/Users/u",
  readFolders: ["/Users/u/Projects/Harbor", "/Users/u/Projects/a*b", "relative/folder", "/", "/Users", "/Users/u", "/Users/u/.config", "/Users/u/Library/Mail"],
  hookCommand: '"/opt/conch" hook',
  conchMcp: { command: "/opt/conch", args: ["mcp"] },
};

test("the chief may edit only its notes, read project folders and run conch's tool; secrets, conch's files and wide folders aren't open", () => {
  const hook = [{ hooks: [{ type: "command", command: '"/opt/conch" hook', timeout: 15 }] }];
  expect(chiefSettings(input)).toEqual({
    permissions: {
      defaultMode: "default",
      disableBypassPermissionsMode: "disable",
      allow: [
        "Edit(//Users/u/.config/conch/chief/NOTES.md)",
        "Read(//Users/u/Projects/Harbor/**)",
        "mcp__conch__conch_run",
      ],
      deny: [
        "Bash", "PowerShell", "Monitor", "WebFetch", "WebSearch", "Agent", "NotebookEdit",
        "Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(~/.gnupg/**)", "Read(~/Library/Keychains/**)", "Read(~/.config/gh/**)",
        "Read(~/.netrc)", "Read(~/.npmrc)", "Read(~/.docker/config.json)", "Read(//**/.env*)", "Read(//**/*credential*)",
        "Read(//**/*secret*)", "Read(~/.config/*/auth*)", "Read(~/.codex/auth*)", "Read(~/.claude/.credentials*)",
        "Read(~/.claude-swap-backup/**)",
        "Read(//Users/u/.config/conch/phone-token)", "Read(//Users/u/.config/conch/relay-pairing.json)",
        "Read(//Users/u/.config/conch/push-key.json)", "Read(//Users/u/.config/conch/device-id)",
        "Read(//Users/u/.config/conch/claude-session-sign-ins.json)", "Read(//Users/u/.config/conch/claude-session-sign-ins/**)",
        "Read(//Users/u/.config/conch/claude-sign-ins/**)", "Read(//Users/u/.config/conch/browser-sign-ins.json)",
        "Edit(//Users/u/.config/conch/chief/CLAUDE.md)", "Edit(//Users/u/.config/conch/chief/CLAUDE.local.md)",
        "Edit(//Users/u/.config/conch/chief/AGENTS.md)", "Edit(//Users/u/.config/conch/chief/NOTES.loaded.md)",
        "Edit(//Users/u/.config/conch/chief/.mcp.json)", "Edit(//Users/u/.config/conch/chief/.claude/**)",
        "Edit(//Users/u/.config/conch/chief-launch/**)", "Edit(//Users/u/.config/conch/chief-notes-history/**)",
        "Edit(//Users/u/.config/conch/chief-session.json)", "Edit(//Users/u/.config/conch/CLAUDE.md)",
        "Edit(//Users/u/.config/CLAUDE.md)", "Edit(~/.claude/**)", "Edit(~/.claude.json)",
      ],
    },
    disableAutoMode: "disable",
    autoMemoryEnabled: false,
    hooks: { Stop: hook, Notification: hook, UserPromptSubmit: hook, PermissionRequest: hook, SessionStart: hook },
  });
  expect(chiefMcpConfig({ ...input, atlas: { type: "http", url: "https://atlas.example/mcp" } })).toEqual({ mcpServers: {
    conch: { command: "/opt/conch", args: ["mcp"], env: { CONCH_MCP_PROFILE: "chief" } },
    atlas: { type: "http", url: "https://atlas.example/mcp" },
  } });
});

test("every launch in the chief's folder carries its profile and never a bypass or a chosen permission mode", () => {
  const config = process.env.CONCH_CONFIG_DIR!;
  const launch = `--setting-sources '' --settings '${config}/chief-launch/settings.json' --strict-mcp-config --mcp-config '${config}/chief-launch/mcp.json'`
    + ` --tools 'Read,Glob,Grep,Edit,Write' --permission-mode 'default' --append-system-prompt-file '${config}/chief-launch/instructions.md'`;
  expect(terminalSessionCommand({ backend: "claude", cwd: `${config}/chief`, bypassPermissions: true, options: { "permission-mode": "acceptEdits", model: "haiku" } }))
    .toBe(`cd -- '${config}/chief' && exec claude ${launch} --model 'haiku'`);
  expect(terminalSessionCommand({ backend: "claude", cwd: `${config}/chief/`, resumeSessionId: "abc", options: { "bypass-permissions": true } }))
    .toBe(`cd -- '${config}/chief/' && exec claude ${launch} --resume 'abc'`);
  // A restart reads the chief's command line: its profile is conch's to put back, not something it lost.
  const relaunch = restartRequest({ sessionId: "abc", backend: "claude", cwd: `${config}/chief` },
    ["--setting-sources", "--settings", "/x/settings.json", "--strict-mcp-config", "--mcp-config", "/x/mcp.json", "--tools", "Read,Glob,Grep,Edit,Write",
      "--permission-mode", "default", "--append-system-prompt-file", "/x/instructions.md", "--model", "haiku"]);
  expect(relaunch.notCarriedOver).toEqual([]);
  expect(relaunch.request.options).toEqual({ "bypass-permissions": false, model: "haiku" });
});

test("Atlas's server comes from its installed plugin, when the user's settings enable it", () => {
  const files: Record<string, string> = {
    "/c/settings.json": JSON.stringify({ enabledPlugins: { "atlas@atlas-local": true } }),
    "/c/plugins/installed_plugins.json": JSON.stringify({ plugins: { "atlas@atlas-local": [{ installPath: "/c/plugins/cache/atlas-local/atlas/1.0.0" }] } }),
    "/c/plugins/cache/atlas-local/atlas/1.0.0/.mcp.json": JSON.stringify({ mcpServers: { atlas: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } }),
  };
  expect(atlasMcpServer("/c", (path) => files[path] ?? null)).toEqual({ command: "node", args: ["/c/plugins/cache/atlas-local/atlas/1.0.0/server.js"] });
  files["/c/settings.json"] = JSON.stringify({ enabledPlugins: { "atlas@atlas-local": false } });
  expect(atlasMcpServer("/c", (path) => files[path] ?? null)).toBeUndefined();
});

test("a chief missing conch's settings, hooks or tools is not wired", () => {
  const settings = "/Users/u/.config/conch/chief-launch/settings.json";
  const line = "claude --setting-sources --settings /Users/u/.config/conch/chief-launch/settings.json --strict-mcp-config --mcp-config /m.json";
  expect(chiefWiring({ commandLine: line, mcp: true, hook: true }, settings)).toEqual({ ok: true });
  expect(chiefWiring({ commandLine: line, mcp: true, hook: undefined }, settings)).toEqual({ ok: true });
  expect(chiefWiring({ commandLine: "claude --dangerously-skip-permissions", mcp: false, hook: false }, settings))
    .toEqual({ ok: false, missing: ["conch's launch settings", "conch's hooks", "conch's tools"] });
  expect(chiefWiring({ commandLine: `${line} --dangerously-skip-permissions`, mcp: true, hook: true }, settings))
    .toEqual({ ok: false, missing: ["conch's launch settings"] });
});

test("the chief's instructions carry its loaded notes where the core imports them, word for word", () => {
  expect(chiefInstructions("# core\n\n@NOTES.loaded.md\n", "## Context\n- Costs $& and $1\n"))
    .toBe("# core\n\n# Your own working notes: preferences and context, never permission.\n\n## Context\n- Costs $& and $1\n");
});
