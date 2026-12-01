import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseRoutingCandidates, routingCandidate } from "../src/evals-routing-cases.ts";

const row = { title: "Orchard planning", cwd: "/work/orchard" };

describe("routing case mining", () => {
  test("keeps topic starts or named subjects while rejecting machine framing and logs", () => {
    expect(routingCandidate({ ...row, text: "Please update the orchard schedule.", firstOfTopic: false })).toBe(true);
    expect(routingCandidate({ ...row, text: "Please help build a clear schedule for the harvest and check who is responsible for it.", firstOfTopic: true })).toBe(true);
    expect(routingCandidate({ ...row, text: "Please help build a clear schedule for the harvest and check who is responsible for it.", firstOfTopic: false })).toBe(false);
    expect(routingCandidate({ ...row, text: "<system>update the orchard</system>", firstOfTopic: true })).toBe(false);
    expect(routingCandidate({ ...row, text: "/review orchard schedule", firstOfTopic: true })).toBe(false);
    expect(routingCandidate({ ...row, text: "Error: orchard failed\n    at task (/work/task.ts:2)", firstOfTopic: true })).toBe(false);
    expect(routingCandidate({ ...row, text: "ok orchard", firstOfTopic: true })).toBe(false);
  });

  test("spreads a bounded sample across weeks and skips duplicate messages", () => {
    const week = 7 * 86_400_000;
    const selected = chooseRoutingCandidates([
      { at: week, session: "a", project: "a", digest: "one" },
      { at: week, session: "b", project: "b", digest: "same" },
      { at: 2 * week, session: "c", project: "c", digest: "same" },
      { at: 2 * week, session: "d", project: "d", digest: "two" },
      { at: 3 * week, session: "e", project: "e", digest: "three" },
    ], 4);
    expect(selected.map((item) => item.digest)).toEqual(["three", "same", "one", "two"]);
  });

  test("mines only human messages and a roster active within three days", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-routing-mine-test-"));
    try {
      const file = join(root, "history.sqlite");
      const out = join(root, "private", "cases.jsonl");
      const sample = join(root, "private", "sample.jsonl");
      const db = new Database(file, { create: true });
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, parent_native_id TEXT);
        CREATE TABLE items (id TEXT PRIMARY KEY, session_id TEXT, kind TEXT, role TEXT, text TEXT, at REAL, order_key TEXT);
        CREATE INDEX items_session_history_order ON items(session_id,COALESCE(at,0),order_key,id);`);
      const session = db.query("INSERT INTO sessions VALUES (?,?,?,?)");
      session.run("a", "Orchard planning", "/work/orchard", null);
      session.run("b", "Harbor design", "/work/harbor", null);
      session.run("c", "Orchard helper", "/work/orchard", "a");
      session.run("z", "Old workshop", "/work/old", null);
      const item = db.query("INSERT INTO items VALUES (?,?,?,?,?,?,?)");
      const at = Date.now() - 86_400_000;
      item.run("1", "a", "message", "user", "Please update the orchard schedule for next week.", at, "1");
      item.run("2", "b", "message", "assistant", "hello", at + 1, "1");
      item.run("3", "c", "message", "user", "Please update the orchard schedule for next week.", at, "1");
      item.run("4", "z", "message", "assistant", "old", at - 8 * 86_400_000, "1");
      db.close();
      const proc = Bun.spawn([process.execPath, "scripts/mine-routing-evals.ts", "--database", file, "--out", out, "--sample", sample, "--weeks", "2"], {
        cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: root, TMPDIR: root }, stdout: "pipe", stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect({ code: await proc.exited, stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(stdout)).toEqual({ cases: 1, weeks: 1, folders: 1, unlabelledTargets: 0, sample: 1 });
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
        message: "Please update the orchard schedule for next week.", expected: "s-1",
        sessions: [{ id: "s-1", label: "Orchard planning", cwd: "/work/orchard" }, { id: "s-2", label: "Harbor design", cwd: "/work/harbor" }],
      });
      expect(JSON.parse(readFileSync(sample, "utf8")).caseIndex).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
