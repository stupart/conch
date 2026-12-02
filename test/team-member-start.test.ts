import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PausedMember } from "../src/paused-teams.ts";
import { checkMemberStart, type MemberStartRecords } from "../src/team-member-start.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

/** A Claude account's folder holding one conversation whose transcript says it runs in `cwd`. */
function account(conversation: string, cwd: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conch-member-start-")));
  folders.push(root);
  mkdirSync(join(root, "projects", "work"), { recursive: true });
  writeFileSync(join(root, "projects", "work", `${conversation}.jsonl`),
    JSON.stringify({ type: "user", cwd, entrypoint: "cli", message: { role: "user", content: "start" } }) + "\n");
  return root;
}

function work(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-member-work-")));
  folders.push(folder);
  return folder;
}

const records = (configDir: string): MemberStartRecords => ({
  account: async () => ({ configDir }),
  catalog: () => ({ settings: [], efforts: [], defaults: {}, models: [{ id: "default", label: "Default" }, { id: "opus", label: "Opus" }] }),
});

test("a member starts from its session's own conversation, in the folder that conversation's record names", async () => {
  const folder = work();
  const dir = account("conv-1", folder);
  const member: PausedMember = { sessionId: "conv-1#4242", conversationId: "conv-1", backend: "claude", cwd: folder, label: "Worker",
    model: "claude-opus-5-5", effort: "high" };
  expect(await checkMemberStart(member, records(dir))).toEqual({ ok: true, launch: {
    backend: "claude", conversationId: "conv-1", cwd: folder, accountId: "default", label: "Worker", model: "opus", effort: "high" } });
});

test("an edited snapshot can't move a member to another folder or conversation, or pick a model conch doesn't offer", async () => {
  const folder = work();
  const dir = account("conv-1", folder);
  account("conv-2", folder);
  const member: PausedMember = { sessionId: "conv-1", conversationId: "conv-1", backend: "claude", cwd: folder, label: "Worker" };
  expect(await checkMemberStart({ ...member, cwd: work() }, records(dir))).toMatchObject({ ok: false });
  expect(await checkMemberStart({ ...member, conversationId: "conv-2" }, records(dir))).toMatchObject({ ok: false });
  expect(await checkMemberStart({ ...member, backend: "codex" }, records(dir))).toMatchObject({ ok: false });
  const started = await checkMemberStart({ ...member, model: "--dangerously-skip-permissions", effort: "everything" }, records(dir));
  expect(started).toEqual({ ok: true, launch: { backend: "claude", conversationId: "conv-1", cwd: folder, accountId: "default", label: "Worker" } });
});

test("a member whose recorded folder is gone is reported, not started", async () => {
  const gone = join(work(), "deleted");
  const dir = account("conv-1", gone);
  const member: PausedMember = { sessionId: "conv-1", conversationId: "conv-1", backend: "claude", cwd: gone, label: "Worker" };
  expect(await checkMemberStart(member, records(dir))).toMatchObject({ ok: false });
});

test("a fork's copy is labelled apart from the member it copies", async () => {
  const folder = work();
  const member: PausedMember = { sessionId: "conv-1", conversationId: "conv-1", backend: "claude", cwd: folder, label: "Worker" };
  const forked = await checkMemberStart(member, records(account("conv-1", folder)), true);
  expect(forked.ok && forked.launch.label).not.toBe("Worker");
  expect(forked.ok && forked.launch.label).toContain("Worker");
});
