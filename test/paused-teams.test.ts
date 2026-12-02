import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PausedTeams } from "../src/paused-teams.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
function file(): string {
  const folder = mkdtempSync(join(tmpdir(), "conch-paused-teams-"));
  folders.push(folder);
  return join(folder, "paused-teams.json");
}

test("one damaged member is reported without losing the others or another team", () => {
  const path = file();
  writeFileSync(path, JSON.stringify({ v: 1, teams: [
    { group: "group:a", members: [
      { sessionId: "lead", conversationId: "c1", backend: "claude", label: "Lead", lead: true },
      { sessionId: "broken", backend: "codex", label: "Worker", cwd: "not-absolute" },
      { sessionId: "worker", conversationId: "c2", backend: "codex", label: "Worker", startedBy: "lead", prompt: "not saved" },
    ] },
    { group: "group:b", members: [{ sessionId: "other", backend: "claude", label: "Other" }] },
  ] }));
  const store = new PausedTeams(path);
  expect(store.get("group:a")).toEqual({ group: "group:a", invalidMembers: 1, members: [
    { sessionId: "lead", conversationId: "c1", backend: "claude", label: "Lead", lead: true },
    { sessionId: "worker", conversationId: "c2", backend: "codex", label: "Worker", startedBy: "lead" },
  ] });
  store.delete("group:b");
  expect(new PausedTeams(path).get("group:a")).toEqual(store.get("group:a"));
  expect(readFileSync(path, "utf8")).not.toContain("not saved");
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("the snapshot store refuses limits without discarding saved teams", () => {
  const path = file();
  const store = new PausedTeams(path);
  for (let i = 0; i < 20; i++) store.put({ group: `group:g${i}`, members: [] });
  expect(() => store.put({ group: "group:extra", members: [] })).toThrow("20");
  expect(() => store.put({ group: "group:g0", members: Array.from({ length: 51 }, (_, i) => ({ sessionId: `s${i}`, backend: "claude", label: "Worker" })) })).toThrow("50");
  expect(new PausedTeams(path).get("group:g0")).toEqual({ group: "group:g0", members: [] });
  expect(new PausedTeams(path).get("group:g19")).toEqual({ group: "group:g19", members: [] });
});
