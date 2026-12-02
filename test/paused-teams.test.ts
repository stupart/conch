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

test("the snapshot store refuses past its limits, saying which, without discarding saved teams", () => {
  const path = file();
  const store = new PausedTeams(path);
  const refusal = (put: () => void): unknown => { try { put(); return undefined; } catch (error) { return error; } };
  for (let i = 0; i < 20; i++) store.put({ group: `group:g${i}`, members: [] });
  expect(refusal(() => store.put({ group: "group:extra", members: [] }))).toMatchObject({ code: "too-many-teams", limit: 20 });
  expect(refusal(() => store.put({ group: "group:g0", members: Array.from({ length: 51 }, (_, i) => ({ sessionId: `s${i}`, backend: "claude" as const, label: "Worker" })) })))
    .toMatchObject({ code: "too-many-members", limit: 50 });
  expect(new PausedTeams(path).get("group:g0")).toEqual({ group: "group:g0", members: [] });
  expect(new PausedTeams(path).get("group:g19")).toEqual({ group: "group:g19", members: [] });
});

test("a team entry that can't be read is skipped and reported, and every other team still pauses and resumes", () => {
  const path = file();
  const member = (sessionId: string) => ({ sessionId, conversationId: sessionId, backend: "claude" as const, label: "Worker" });
  writeFileSync(path, JSON.stringify({ v: 1, teams: [
    { group: "not a group", members: [] },
    { group: "group:a", members: [member("one")] },
    { group: "group:a", members: [member("two")] },
    { group: "group:big", members: Array.from({ length: 51 }, (_, i) => member(`s${i}`)) },
    { group: "group:b", members: [] },
  ] }));
  const store = new PausedTeams(path);
  expect(store.error).toBeUndefined();
  expect(store.get("group:a")).toEqual({ group: "group:a", members: [member("one")] });
  expect(store.get("group:b")).toEqual({ group: "group:b", members: [] });
  expect(store.get("group:big")).toBeUndefined();
  expect(store.skipped).toHaveLength(3);
  expect([...store.skippedGroups]).toEqual(["group:big"]);
  store.put({ group: "group:c", members: [] });
  expect(new PausedTeams(path).get("group:c")).toEqual({ group: "group:c", members: [] });
});

test("a team entry this build can't read is written back untouched when another team is saved", () => {
  const path = file();
  const newer = { group: "group:newer", people: [{ id: "s1" }], format: 2 };
  writeFileSync(path, JSON.stringify({ v: 1, teams: [newer, { group: "group:a", members: [] }] }));
  const store = new PausedTeams(path);
  store.put({ group: "group:b", members: [] });
  store.delete("group:a");
  expect(JSON.parse(readFileSync(path, "utf8")).teams).toEqual([{ group: "group:b", members: [] }, newer]);
  expect(new PausedTeams(path).get("group:b")).toEqual({ group: "group:b", members: [] });
});
