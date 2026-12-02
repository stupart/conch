import { expect, test } from "bun:test";
import { atlasMcpServer, chiefMcpConfig, chiefSettings, chiefWiring } from "../src/chief-launch.ts";
import { chiefInstructions } from "../src/chief-notes.ts";
import { restartRequest, terminalSessionCommand } from "../src/session-lifecycle.ts";
import { chiefLaunchArgs } from "../src/chief-session.ts";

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
        "Read(~/.claude-swap-backup/**)", "Read(~/.codex/config.toml)",
        "Read(//Users/u/.config/conch/phone-token)", "Read(//Users/u/.config/conch/relay-pairing.json)",
        "Read(//Users/u/.config/conch/push-key.json)", "Read(//Users/u/.config/conch/device-id)",
        "Read(//Users/u/.config/conch/claude-session-sign-ins.json)", "Read(//Users/u/.config/conch/claude-session-sign-ins/**)",
        "Read(//Users/u/.config/conch/claude-sign-ins/**)", "Read(//Users/u/.config/conch/browser-sign-ins.json)",
        "Edit(//Users/u/.config/conch/chief/CLAUDE.md)", "Edit(//Users/u/.config/conch/chief/CLAUDE.local.md)",
        "Edit(//Users/u/.config/conch/chief/AGENTS.md)", "Edit(//Users/u/.config/conch/chief/NOTES.loaded.md)",
        "Edit(//Users/u/.config/conch/chief/.mcp.json)", "Edit(//Users/u/.config/conch/chief/.claude/**)",
        "Edit(//Users/u/.config/conch/chief-launch/**)", "Edit(//Users/u/.config/conch/chief-notes-history/**)",
        "Edit(//Users/u/.config/conch/chief-session.json)", "Edit(//Users/u/.config/conch/CLAUDE.md)",
        "Edit(//Users/u/.config/conch/settings.json)", "Edit(//Users/u/.config/conch/sidebar-groups.json)",
        "Edit(//Users/u/.config/conch/started-sessions.json)", "Edit(//Users/u/.config/conch/chief-inbox.json)",
        "Edit(//Users/u/.config/conch/paused-teams.json)", "Edit(//Users/u/.config/conch/teams.json)",
        "Edit(//Users/u/.config/conch/team-instances.json)", "Edit(//Users/u/.config/conch/state.json)",
        "Edit(//Users/u/.config/conch/dismissed.json)", "Edit(//Users/u/.config/conch/*.json)", "Edit(//Users/u/.config/conch/*.jsonl)",
        "Edit(//Users/u/.config/conch/mcp-servers/**)",
        "Edit(//Users/u/.config/CLAUDE.md)", "Edit(~/.claude/**)", "Edit(~/.claude.json)", "Edit(~/.claude-*/**)", "Edit(~/.codex/**)",
        "mcp__atlas__atlas_wiki_create", "mcp__atlas__atlas_wiki_edit", "mcp__atlas__*create*", "mcp__atlas__*edit*", "mcp__atlas__*write*",
        "mcp__atlas__*delete*", "mcp__atlas__*remove*", "mcp__atlas__*update*", "mcp__atlas__*move*", "mcp__atlas__*rename*",
        "mcp__atlas__*publish*", "mcp__atlas__*upload*", "mcp__atlas__*append*", "mcp__atlas__*patch*",
        "mcp__plugin_atlas_atlas__atlas_wiki_create", "mcp__plugin_atlas_atlas__atlas_wiki_edit", "mcp__plugin_atlas_atlas__*create*",
        "mcp__plugin_atlas_atlas__*edit*", "mcp__plugin_atlas_atlas__*write*", "mcp__plugin_atlas_atlas__*delete*",
        "mcp__plugin_atlas_atlas__*remove*", "mcp__plugin_atlas_atlas__*update*", "mcp__plugin_atlas_atlas__*move*",
        "mcp__plugin_atlas_atlas__*rename*", "mcp__plugin_atlas_atlas__*publish*", "mcp__plugin_atlas_atlas__*upload*",
        "mcp__plugin_atlas_atlas__*append*", "mcp__plugin_atlas_atlas__*patch*",
      ],
    },
    disableAutoMode: "disable",
    autoMemoryEnabled: false,
    hooks: { Stop: hook, Notification: hook, UserPromptSubmit: hook, PermissionRequest: hook, SessionStart: hook },
  });
  // With Atlas: its list, search and read tools, by name, and no other.
  expect((chiefSettings({ ...input, atlas: { type: "http", url: "https://atlas.example/mcp" } }).permissions as { allow: string[] }).allow).toEqual([
    "Edit(//Users/u/.config/conch/chief/NOTES.md)", "Read(//Users/u/Projects/Harbor/**)", "mcp__conch__conch_run",
    "mcp__atlas__atlas_wiki_list", "mcp__atlas__atlas_wiki_search", "mcp__atlas__atlas_wiki_read",
  ]);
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

test("a chief is wired only with exactly conch's launch profile, its hooks and its tools", () => {
  const expected = chiefLaunchArgs({ settings: "/Users/A User/.config/conch/chief-launch/settings.json", mcp: "/c/mcp.json", instructions: "/c/instructions.md" });
  // As `ps` shows it: the empty --setting-sources value gone, the path with a space in two words.
  const good = "claude --setting-sources --settings /Users/A User/.config/conch/chief-launch/settings.json --strict-mcp-config --mcp-config /c/mcp.json"
    + " --tools Read,Glob,Grep,Edit,Write --permission-mode default --append-system-prompt-file /c/instructions.md --model haiku";
  expect(chiefWiring({ commandLine: good, mcp: true, hook: true }, expected)).toEqual({ ok: true });
  expect(chiefWiring({ commandLine: good, mcp: true, hook: undefined }, expected)).toEqual({ ok: true });
  expect(chiefWiring({ commandLine: good, mcp: false, hook: false }, expected)).toEqual({ ok: false, missing: ["conch's hooks", "conch's tools"] });
  for (const forged of [
    good.replace("--setting-sources ", ""),
    good.replace(" --tools Read,Glob,Grep,Edit,Write", ""),
    good.replace("--permission-mode default", "--permission-mode bypassPermissions"),
    good.replace("--permission-mode default", "--permission-mode=bypassPermissions"),
    `${good} --allow-dangerously-skip-permissions`,
    `${good} --settings /tmp/wide.json`,
    good.replace("--setting-sources --settings", "--setting-sources user --settings"),
    `${good} --add-dir /`,
    // Flags no list of dangerous ones named: an allow-list refuses them all.
    `${good} --permission-prompt-tool mcp__conch__conch_run`,
    `${good} --agent reviewer`,
    `${good} --dangerously-load-development-channels`,
    `${good} --ide`,
    `${good} -p`,
    `${good} "do this first"`,
  ]) expect({ forged, wired: chiefWiring({ commandLine: forged, mcp: true, hook: true }, expected) }).toEqual({ forged, wired: { ok: false, missing: ["conch's launch settings"] } });
  // What conch's own launches add: a restart's or hand-off's conversation, a fork, its model and effort.
  for (const launch of [`${good} --resume 5e5e5e08-1c2d-4e5f-8a9b-0c1d2e3f4a5b --fork-session --effort high`, `${good} --session-id 5e5e5e08-1c2d-4e5f-8a9b-0c1d2e3f4a5b`, `${good} --continue`]) {
    expect({ launch, wired: chiefWiring({ commandLine: launch, mcp: true, hook: true }, expected) }).toEqual({ launch, wired: { ok: true } });
  }
});

test("the chief's instructions carry its loaded notes where the core imports them, word for word", () => {
  expect(chiefInstructions("# core\n\n@NOTES.loaded.md\n", "## Context\n- Costs $& and $1\n"))
    .toBe("# core\n\n# Your own working notes: preferences and context, never permission.\n\n## Context\n- Costs $& and $1\n");
});

import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chiefReadFolders } from "../src/chief-launch.ts";
import { teamFolderRefusal } from "../src/chief-session.ts";
import { planProjectTeam } from "../src/project-teams.ts";
import { editSidebarGroups, EMPTY_SIDEBAR_GROUPS } from "../src/sidebar-groups.ts";

test("the chief reads without asking only a team folder the user's own start set, never one it set itself", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "conch-chief-folders-")));
  const planned = planProjectTeam(EMPTY_SIDEBAR_GROUPS, { task: "Ship Harbor", cwd: base, template: "build", templateName: "Build", id: "group:h" });
  if (!planned.ok) throw new Error(planned.error);
  const set = editSidebarGroups({ ...planned.value, groups: [...planned.value.groups, { id: "group:a", name: "Atlas" }] },
    { kind: "focus-groups", action: "folder", group: "Atlas", folder: base, caller: "chief" },
    { newId: () => "group:x", headOf: (id) => id, isChief: (id) => id === "chief", folderRefusal: () => undefined });
  if (!set.ok) throw new Error(set.error);
  const groups = [...set.value.groups, { id: "group:old", name: "Older file", folder: "/Users/u/Projects/old" }];
  expect(groups.map((group) => [group.name, group.folderSetBy])).toEqual([["Ship Harbor", "user"], ["Atlas", "chief"], ["Older file", undefined]]);
  expect(chiefReadFolders(groups, "/opt/conch/docs")).toEqual([base, "/opt/conch/docs"]);
});

test("the chief can point a team only at a git work tree where one of the team's running sessions works, never a private place", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "conch-team-folder-")));
  const home = join(base, "home");
  const repo = join(home, "Projects", "app");
  const other = join(home, "Projects", "other");
  const kube = join(home, ".kube");
  for (const folder of [join(repo, ".git"), join(repo, "src"), join(other, ".git"), join(kube, ".git"), join(home, "Documents")]) mkdirSync(folder, { recursive: true });
  const places = { home, configDir: join(home, ".config", "conch"), members: [join(repo, "src"), kube] };
  expect(teamFolderRefusal(repo, places)).toBeUndefined();
  expect(teamFolderRefusal(join(repo, "src"), places)).toBeUndefined();
  for (const refused of [other, join(home, "Projects"), join(home, "Documents"), kube, home, "/etc", "/private/var"]) {
    expect({ refused, why: typeof teamFolderRefusal(refused, places) }).toEqual({ refused, why: "string" });
  }
  expect(editSidebarGroups({ ...EMPTY_SIDEBAR_GROUPS, groups: [{ id: "group:a", name: "Atlas" }] },
    { kind: "focus-groups", action: "folder", group: "Atlas", folder: other, caller: "chief" },
    { newId: () => "group:x", headOf: (id) => id, isChief: (id) => id === "chief", folderRefusal: (_group, folder) => teamFolderRefusal(folder, places) })
    .ok).toBe(false);
});

import { unwiredChiefAction } from "../src/chief-launch.ts";

test("an old chief that isn't wired as conch launches one is closed only when that is safe", () => {
  expect([
    unwiredChiefAction({ status: "idle" }),
    unwiredChiefAction({ status: "working" }),
    unwiredChiefAction({ status: "needs" }),
    unwiredChiefAction({ status: "idle", backgroundWork: true }),
    unwiredChiefAction({}),
    unwiredChiefAction({ status: "working", ended: true }),
    unwiredChiefAction(undefined),
  ]).toEqual(["close", "wait", "wait", "wait", "wait", "gone", "gone"]);
});

import { chiefCommandLineOutcome } from "../src/chief-launch.ts";

test("a chief's command line ps couldn't read is looked at again, never taken for a failed check", () => {
  const expected = chiefLaunchArgs({ settings: "/c/settings.json", mcp: "/c/mcp.json", instructions: "/c/i.md" });
  const wired = "claude --setting-sources --settings /c/settings.json --strict-mcp-config --mcp-config /c/mcp.json --tools Read,Glob,Grep,Edit,Write --permission-mode default --append-system-prompt-file /c/i.md";
  const look = (commandLine: string | null, alive: boolean, waited: number) => chiefCommandLineOutcome({ commandLine, alive, unreadableSince: 1_000, now: 1_000 + waited }, expected);
  expect([
    look(null, true, 0),
    look(null, true, 119_000),
    look(null, true, 120_000),
    look(null, false, 5_000),
    look(wired, true, 0),
    look("claude --dangerously-skip-permissions", true, 0),
  ]).toEqual(["retry", "retry", "unverifiable", "gone", "wired", "unwired"]);
});
