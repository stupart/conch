#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { chooseRoutingCandidates, routingCandidate, type RoutingSampleCandidate } from "../src/evals-routing-cases.ts";
import type { RoutingCase } from "../src/evals-routing.ts";

/**
 * Mine an intentionally private JSONL file from a read-only records database. Every items lookup is by session and
 * timestamp through items_session_history_order, with LIMITs; no scan of the large items table. A timestamp gap is not
 * proof of a new topic, and current titles are not historic titles: a person must review the separate sample.
 *
 * Usage: bun scripts/mine-routing-evals.ts --database <history.sqlite> --out <private.jsonl>
 *        [--sample <private-sample.jsonl>] [--weeks 16] [--limit 200]
 *        or --database <history.sqlite> --dry-run to see counts without writing cases.
 */
interface Session { id: string; title: string | null; cwd: string | null }
interface Message { text: string; at: number }
interface Candidate extends RoutingSampleCandidate { row: Session; text: string }
const DAY = 86_400_000;

function options(argv: string[]): { database: string; out?: string; sample?: string; weeks: number; limit: number; dryRun: boolean } {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--dry-run") { dryRun = true; continue; }
    const value = argv[++i];
    if (!flag || !["--database", "--out", "--sample", "--weeks", "--limit"].includes(flag) || !value || value.startsWith("--")) throw new Error("expected --database, --out, and optional --sample, --weeks, --limit");
    values.set(flag, value);
  }
  const database = values.get("--database");
  const out = values.get("--out");
  const weeks = Number(values.get("--weeks") ?? 16);
  const limit = Number(values.get("--limit") ?? 200);
  if (!database || (!out && !dryRun) || (dryRun && (out || values.has("--sample"))) || !Number.isSafeInteger(weeks) || weeks < 1 || weeks > 104 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new Error("supply a database, an output or --dry-run, 1–104 weeks and 1–1000 cases");
  return { database, ...(out ? { out } : {}), ...(values.has("--sample") ? { sample: values.get("--sample")! } : {}), weeks, limit, dryRun };
}

function projectOf(cwd: string | null): string {
  if (!cwd) return "(no folder)";
  const worktrees = cwd.indexOf("/.worktrees/");
  return worktrees === -1 ? cwd : cwd.slice(0, worktrees);
}

function mine(args: ReturnType<typeof options>): { cases: RoutingCase[]; weeks: number; folders: number; unlabelled: number } {
  const uri = `file:${encodeURI(resolve(args.database))}?mode=ro`;
  const db = new Database(uri, { readonly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    // Child/subagent sessions are excluded, as in buildRoster. Current title/cwd are the best records has.
    const sessions = db.query("SELECT id,title,cwd FROM sessions WHERE parent_native_id IS NULL ORDER BY id LIMIT 10000").all() as Session[];
    const recent = db.query("SELECT text,at FROM items WHERE session_id=? AND COALESCE(at,0)>=? AND COALESCE(at,0)<? AND kind='message' AND role='user' AND text IS NOT NULL ORDER BY COALESCE(at,0),order_key,id LIMIT 24");
    const previous = db.query("SELECT at FROM items WHERE session_id=? AND COALESCE(at,0)<? AND kind='message' AND role='user' ORDER BY COALESCE(at,0) DESC,order_key DESC,id DESC LIMIT 1");
    const active = db.query("SELECT 1 FROM items WHERE session_id=? AND COALESCE(at,0)>=? AND COALESCE(at,0)<=? LIMIT 1");
    const now = Date.now();
    const start = Math.floor(now / (7 * DAY)) * 7 * DAY - (args.weeks - 1) * 7 * DAY;
    const candidates: Candidate[] = [];
    for (const row of sessions) {
      for (let week = 0; week < args.weeks; week++) {
        const from = start + week * 7 * DAY;
        const messages = recent.all(row.id, from, from + 7 * DAY) as Message[];
        for (const message of messages) {
          if (typeof message.text !== "string" || !Number.isFinite(message.at)) continue;
          const prior = previous.get(row.id, message.at) as { at: number } | null;
          const firstOfTopic = !prior || message.at - prior.at >= 3 * DAY;
          if (!routingCandidate({ text: message.text, title: row.title, cwd: row.cwd, firstOfTopic })) continue;
          candidates.push({ at: message.at, session: row.id, project: projectOf(row.cwd), row, text: message.text,
            digest: createHash("sha256").update(message.text.trim()).digest("hex") });
          break;
        }
      }
    }
    const picked = chooseRoutingCandidates(candidates, args.limit);
    const cases = picked.map((candidate): RoutingCase => {
      const activeSessions = sessions.filter((session) => !!active.get(session.id, candidate.at - 3 * DAY, candidate.at + 3 * DAY));
      // Keep the source in the roster even if its event happened exactly on an unusual boundary.
      if (!activeSessions.some((session) => session.id === candidate.session)) activeSessions.push(candidate.row);
      const ids = new Map(activeSessions.map((session, index) => [session.id, `s-${index + 1}`]));
      return {
        message: candidate.text,
        expected: ids.get(candidate.session)!,
        sessions: activeSessions.map((session) => ({ id: ids.get(session.id)!, label: session.title?.trim() || "(untitled)", ...(session.cwd ? { cwd: session.cwd } : {}) })),
      };
    });
    return { cases, weeks: new Set(picked.map((one) => Math.floor(one.at / (7 * DAY)))).size,
      folders: new Set(picked.map((one) => one.project)).size, unlabelled: picked.filter((one) => !one.row.title?.trim()).length };
  } finally { db.close(); }
}

try {
  const args = options(process.argv.slice(2));
  const result = mine(args);
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true, mode: 0o700 });
    writeFileSync(args.out, result.cases.map((one) => JSON.stringify(one)).join("\n") + (result.cases.length ? "\n" : ""), { mode: 0o600, flag: "wx" });
  }
  if (args.sample) {
    // Cases already alternate weeks and folders; take the first 40 so the sample keeps that spread.
    const sample = result.cases.slice(0, 40).map((one, index) => ({ caseIndex: index + 1, ...one }));
    mkdirSync(dirname(resolve(args.sample)), { recursive: true, mode: 0o700 });
    writeFileSync(args.sample, sample.map((one) => JSON.stringify(one)).join("\n") + (sample.length ? "\n" : ""), { mode: 0o600, flag: "wx" });
  }
  console.log(JSON.stringify({ cases: result.cases.length, weeks: result.weeks, folders: result.folders, unlabelledTargets: result.unlabelled, sample: args.sample ? Math.min(40, result.cases.length) : 0 }));
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  console.error(/^(?:expected |supply )/.test(message) ? message : "mining failed; check the database and private output paths");
  process.exitCode = 1;
}
