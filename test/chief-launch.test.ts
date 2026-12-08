import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chiefInstructions } from "../src/chief-notes.ts";
import { teamFolderRefusal } from "../src/chief-session.ts";
import { restartRequest, terminalSessionCommand } from "../src/session-lifecycle.ts";
import { editSidebarGroups, EMPTY_SIDEBAR_GROUPS } from "../src/sidebar-groups.ts";

/** How conch launches the chief of staff: as any session it starts, with its instructions by file. */

test("every launch in the chief's folder carries its instructions file, and otherwise the permissions and options it was given", () => {
  const config = process.env.CONCH_CONFIG_DIR!;
  const instructions = `--append-system-prompt-file '${config}/chief-launch/instructions.md'`;
  expect(terminalSessionCommand({ backend: "claude", cwd: `${config}/chief`, bypassPermissions: true, options: { model: "haiku" } }))
    .toBe(`cd -- '${config}/chief' && exec claude --dangerously-skip-permissions ${instructions} --model 'haiku'`);
  expect(terminalSessionCommand({ backend: "claude", cwd: `${config}/chief/`, resumeSessionId: "abc", options: { "bypass-permissions": false } }))
    .toBe(`cd -- '${config}/chief/' && exec claude ${instructions} --resume 'abc'`);
  // A restart puts conch's own flags back itself, its permissions included, whether the chief ran as it does now or
  // with the few permissions it had before 2026-12-02.
  for (const args of [
    ["--dangerously-skip-permissions", "--append-system-prompt-file", "/x/instructions.md", "--model", "haiku"],
    ["--setting-sources", "--settings", "/x/settings.json", "--strict-mcp-config", "--mcp-config", "/x/mcp.json", "--tools", "Read,Glob,Grep,Edit,Write",
      "--permission-mode", "default", "--append-system-prompt-file", "/x/instructions.md", "--model", "haiku"],
  ]) {
    const relaunch = restartRequest({ sessionId: "abc", backend: "claude", cwd: `${config}/chief` }, args);
    // Its model too: the setting names it at each launch, so a restart is how a change of it arrives.
    expect({ args, notCarriedOver: relaunch.notCarriedOver, options: relaunch.request.options }).toEqual({ args, notCarriedOver: [], options: {} });
  }
});

test("the chief's instructions carry its loaded notes where the core imports them, word for word", () => {
  expect(chiefInstructions("# core\n\n@NOTES.loaded.md\n", "## Context\n- Costs $& and $1\n"))
    .toBe("# core\n\n# Your own working notes: what the user prefers and allows (each citing their item), and context.\n\n## Context\n- Costs $& and $1\n");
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
