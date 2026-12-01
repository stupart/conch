import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseRoutingCandidates, humanAsk } from "../src/evals-routing-cases.ts";
import { parseRoutingCases, type RoutingCase } from "../src/evals-routing.ts";
import { RECORD_MIGRATIONS } from "../src/records-schema.ts";

describe("routing case mining", () => {
  test("a case is a person's message of at least 12 characters, never machine framing, a slash command or a log", () => {
    expect(humanAsk("Please help build a clear schedule for the harvest.")).toBe(true);
    expect(humanAsk("<system>update the orchard</system>")).toBe(false);
    expect(humanAsk("/review orchard schedule")).toBe(false);
    expect(humanAsk("Error: orchard failed\n    at task (/work/task.ts:2)")).toBe(false);
    expect(humanAsk("ok orchard")).toBe(false);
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

  test("a case's roster holds only sessions begun before it and active in the three days before; a session's first message is a new case", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-routing-mine-test-"));
    try {
      const file = join(root, "history.sqlite");
      mkdirSync(join(root, "private"));
      const out = join(root, "private", "cases.jsonl");
      const sample = join(root, "private", "sample.jsonl");
      const db = new Database(file, { create: true });
      for (const migration of RECORD_MIGRATIONS) db.exec(migration);
      const session = db.query("INSERT INTO sessions (id,owner_device_id,provider,native_id,title,cwd,parent_native_id) VALUES (?,'mac','claude',?,?,?,?)");
      const item = db.query("INSERT INTO items (id,session_id,kind,role,text,at,order_key) VALUES (?,?,'message',?,?,?,?)");
      let order = 0;
      const say = (id: string, role: "user" | "assistant", text: string, at: number) => { order++; item.run(`item-${order}`, id, role, text, at, String(order).padStart(8, "0")); };
      const hour = 3_600_000;
      const day = 24 * hour;
      const base = Date.now() - 5 * day;
      session.run("harbor", "harbor", null, "/work/harbor", null);
      say("harbor", "user", "Draft the harbor permit letter for the council.", base - 2 * day);
      say("harbor", "assistant", "Drafted.", base - 2 * day + 60_000);
      say("harbor", "assistant", "Sent.", base - hour);
      session.run("orchard", "orchard", "Orchard planning", "/work/orchard", null);
      say("orchard", "user", "Set up the orchard planning notes please.", base - day);
      say("orchard", "assistant", "Done.", base - day + 60_000);
      say("orchard", "user", "Can you compare the pruning options for next spring?", base);
      say("orchard", "assistant", "Here they are.", base + 60_000);
      say("orchard", "user", "And what about the cherry trees too?", base + 5 * 60_000);
      session.run("flaky", "flaky", null, "/work/orchard/.worktrees/flaky", null);
      say("flaky", "user", "fix CI pls", base - 12 * hour);
      say("flaky", "assistant", "Fixed.", base - 12 * hour + 60_000);
      session.run("greenhouse", "greenhouse", "Greenhouse", "/work/greenhouse", null);
      say("greenhouse", "user", "Plan the greenhouse irrigation schedule for winter.", base + hour);
      session.run("workshop", "workshop", "Old workshop", "/work/old", null);
      say("workshop", "user", "Sketch the workshop layout for the shed.", base - 10 * day);
      session.run("chief", "chief", "chief of staff", "/fixture/conch/chief", null);
      say("chief", "user", "Where should the harbor letter go next?", base - 30 * 60_000);
      session.run("helper", "helper", "Orchard helper", "/work/orchard", "orchard");
      say("helper", "user", "Summarise the pruning research for the parent session.", base - 2 * hour);
      db.close();

      const proc = Bun.spawn([process.execPath, "scripts/mine-routing-evals.ts", "--database", file, "--out", out, "--sample", sample, "--sample-size", "5"], {
        cwd: join(import.meta.dir, ".."), env: { ...process.env, CONCH_CONFIG_DIR: "/fixture/conch" }, stdout: "pipe", stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect({ code: await proc.exited, stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(stdout)).toMatchObject({ cases: 2, continue: 1, new: 1, sample: 2 });

      const cases = parseRoutingCases(readFileSync(out, "utf8"));
      const view = (one: RoutingCase) => ({
        kind: one.kind, message: one.message, expected: one.sessions.find((row) => row.id === one.expected)?.label ?? null,
        roster: one.sessions.map(({ id: _, ...row }) => row).sort((a, b) => a.label.localeCompare(b.label)),
      });
      const roster = [
        { label: "Draft the harbor permit letter for the council.", derived: true as const, cwd: "/work/harbor" },
        { label: "fix CI pls", derived: true as const, cwd: "/work/orchard/.worktrees/flaky" },
        { label: "Orchard planning", cwd: "/work/orchard" },
      ];
      expect(cases.map(view).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
        { kind: "continue", message: "Can you compare the pruning options for next spring?", expected: "Orchard planning", roster },
        { kind: "new", message: "Plan the greenhouse irrigation schedule for winter.", expected: null, roster },
      ]);
      const sampled = parseRoutingCases(readFileSync(sample, "utf8")).map((one) => one.id).sort();
      expect(sampled).toEqual(cases.map((one) => one.id).sort());
      expect([statSync(out).mode & 0o777, statSync(sample).mode & 0o777]).toEqual([0o600, 0o600]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
