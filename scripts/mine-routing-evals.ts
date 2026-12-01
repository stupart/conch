#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { createHash, randomInt } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { chiefSessionDir } from "../src/chief-session.ts";
import { helpSessionDir } from "../src/help-session.ts";
import { chooseRoutingCandidates, derivedLabel, humanAsk, interleave, machineText, type RoutingSampleCandidate } from "../src/evals-routing-cases.ts";
import { privateOutputProblem, projectOf, writePrivateFile, type RoutingCase, type RoutingCaseKind, type RoutingRosterRow } from "../src/evals-routing.ts";

/**
 * Mine an intentionally private JSONL file of routing cases from a read-only records database: a message the user
 * typed, and a roster of only what the chief could have known then, the sessions begun before it and active in the
 * three days before it. Two kinds (evals-routing.ts `RoutingCaseKind`): `continue`, a message to a session that was
 * already there, idle at least 30 minutes, so a fresh ask rather than chatter; and `new`, a session's first message,
 * whose right answer is to ask. Every items lookup is by session and timestamp through items_session_history_order,
 * with LIMITs. Titles are today's, not the ones shown back then, and a person should review the separate sample.
 *
 * Usage: bun scripts/mine-routing-evals.ts --database <history.sqlite> --out <private.jsonl>
 *        [--sample <private-sample.jsonl> [--sample-size 40]] [--weeks 16] [--limit 200]
 *        or --database <history.sqlite> --dry-run to see counts without writing anything.
 * Every file written is new, mode 0600, and refused inside a git work tree.
 */
interface Session { id: string; title: string | null; cwd: string | null; fork: string | null; first: number | null; last: number }
interface Message { id: string; text: string; at: number }
interface Candidate extends RoutingSampleCandidate { kind: RoutingCaseKind; text: string }
type LabelSource = "title" | "derived" | "folder";

const DAY = 86_400_000;
const IDLE_MS = 30 * 60_000;
const ACTIVE_MS = 3 * DAY;
const SESSION_CAP = 5_000;
const MESSAGES_PER_SESSION = 300;
const OPENING_MESSAGES = 8;

/** A refusal the user can act on; its words are printed, unlike any other failure's. */
class Refusal extends Error {}

function options(argv: string[]) {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--dry-run") { dryRun = true; continue; }
    const value = argv[++i];
    if (!flag || !["--database", "--out", "--sample", "--sample-size", "--weeks", "--limit"].includes(flag) || !value || value.startsWith("--")) {
      throw new Refusal("expected --database, then --out or --dry-run, and optional --sample, --sample-size, --weeks, --limit");
    }
    values.set(flag, value);
  }
  const database = values.get("--database");
  const out = values.get("--out");
  const sample = values.get("--sample");
  const weeks = Number(values.get("--weeks") ?? 16);
  const limit = Number(values.get("--limit") ?? 200);
  const sampleSize = Number(values.get("--sample-size") ?? 40);
  const whole = (n: number, max: number) => Number.isSafeInteger(n) && n >= 1 && n <= max;
  if (!database || dryRun === !!out || (sample && !out) || (values.has("--sample-size") && !sample)
    || !whole(weeks, 104) || !whole(limit, 1_000) || !whole(sampleSize, 1_000)) {
    throw new Refusal("supply a database, and --out or --dry-run (not both); --sample needs --out; 1–104 weeks, 1–1000 cases, a sample of 1–1000");
  }
  if (out && sample && resolve(out) === resolve(sample)) throw new Refusal("the sample needs its own file");
  for (const [path, name] of [[out, "the cases file"], [sample, "the sample file"]] as const) {
    const problem = path ? privateOutputProblem(path, name) : null;
    if (problem) throw new Refusal(problem);
  }
  return { database, out, sample, sampleSize, weeks, limit, dryRun };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const canonical = (path: string) => { try { return realpathSync(path); } catch { return path.replace(/(?<=.)\/+$/, ""); } };

function mine(args: ReturnType<typeof options>) {
  const db = new Database(`file:${encodeURI(resolve(args.database))}?mode=ro`, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA query_only=ON");
    const now = Date.now();
    const from = now - args.weeks * 7 * DAY;
    // Left out, as production buildRoster leaves them out: subagents, and the chief's and conch's help session's folders.
    const own = new Set([chiefSessionDir(), helpSessionDir()].map(canonical));
    // Bounded by latest activity, never by id: a case's roster can only hold sessions active in the window or just before.
    const sessions = (db.query(`SELECT id,title,cwd,fork,first,last FROM (
        SELECT s.id AS id, s.title AS title, s.cwd AS cwd, s.fork_native_id AS fork,
          (SELECT COALESCE(at,0) FROM items WHERE session_id=s.id AND COALESCE(at,0)>0 ORDER BY COALESCE(at,0) LIMIT 1) AS first,
          (SELECT COALESCE(at,0) FROM items WHERE session_id=s.id ORDER BY COALESCE(at,0) DESC LIMIT 1) AS last
        FROM sessions s WHERE s.parent_native_id IS NULL)
      WHERE last>=? ORDER BY last DESC LIMIT ?`).all(from - ACTIVE_MS, SESSION_CAP) as Session[])
      .filter((row) => !row.cwd || !own.has(canonical(row.cwd)));
    const userMessages = `SELECT id,text,COALESCE(at,0) AS at FROM items WHERE session_id=? AND COALESCE(at,0)>=? AND COALESCE(at,0)<?
      AND kind='message' AND role='user' AND text IS NOT NULL ORDER BY COALESCE(at,0),order_key,id LIMIT ?`;
    const messages = db.query(userMessages);
    const previous = db.query(`SELECT COALESCE(at,0) AS at FROM items WHERE session_id=? AND COALESCE(at,0)>0 AND COALESCE(at,0)<?
      AND kind IN ('message','tool_call','tool_result') ORDER BY COALESCE(at,0) DESC LIMIT 1`);
    const active = db.query("SELECT 1 FROM items WHERE session_id=? AND COALESCE(at,0)>=? AND COALESCE(at,0)<? LIMIT 1");

    const byId = new Map(sessions.map((row) => [row.id, row]));
    const opening = new Map<string, Message>();
    const candidates: Candidate[] = [];
    for (const row of sessions) {
      // The first message a person wrote: what an automatic label is made from, and a `new` case if it asks something.
      const first = (messages.all(row.id, 1, Number.MAX_SAFE_INTEGER, OPENING_MESSAGES) as Message[]).find((message) => !machineText(message.text));
      if (first) opening.set(row.id, first);
      const add = (kind: RoutingCaseKind, message: Message) => candidates.push({
        kind, at: message.at, session: row.id, project: projectOf(row.cwd) ?? "(no folder)", text: message.text, digest: sha256(message.text.trim()),
      });
      // A fork starts with another session's messages, so its first is no new ask.
      if (first && !row.fork && first.at >= from && humanAsk(first.text)) add("new", first);
      for (const message of messages.all(row.id, from, now, MESSAGES_PER_SESSION) as Message[]) {
        if (message.id === first?.id || !humanAsk(message.text)) continue;
        const prior = previous.get(row.id, message.at) as { at: number } | null;
        if (prior && message.at - prior.at >= IDLE_MS && message.at - prior.at <= ACTIVE_MS) add("continue", message);
      }
    }

    const rosters = new Map<Candidate, Session[] | null>();
    const accept = (candidate: Candidate): boolean => {
      if (!rosters.has(candidate)) {
        const known = sessions.filter((row) => row.first !== null && row.first < candidate.at && row.last >= candidate.at - ACTIVE_MS
          && !(candidate.kind === "new" && row.id === candidate.session) && !!active.get(row.id, candidate.at - ACTIVE_MS, candidate.at));
        const usable = known.length >= 2 && (candidate.kind === "new" || known.some((row) => row.id === candidate.session));
        rosters.set(candidate, usable ? known : null);
      }
      return rosters.get(candidate) !== null;
    };
    const pool = { continue: candidates.filter((one) => one.kind === "continue"), new: candidates.filter((one) => one.kind === "new") };
    // A third new, the rest continue; whichever runs short, the other fills.
    let fresh = chooseRoutingCandidates(pool.new, Math.round(args.limit / 3), accept);
    const continued = chooseRoutingCandidates(pool.continue, args.limit - fresh.length, accept);
    if (fresh.length + continued.length < args.limit) fresh = chooseRoutingCandidates(pool.new, args.limit - continued.length, accept);

    const labelOf = (row: Session, at: number): { label: string; derived?: true; source: LabelSource } => {
      const title = row.title?.trim();
      if (title) return { label: title, source: "title" };
      const first = opening.get(row.id);
      if (first && first.at < at) return { label: derivedLabel(first.text), derived: true, source: "derived" };
      // An untitled session with nothing to label it by is shown by its folder's name, as sessionLabel shows it.
      return { label: (row.cwd && basename(row.cwd)) || "(untitled)", source: "folder" };
    };
    const expectedLabels: Record<LabelSource, number> = { title: 0, derived: 0, folder: 0 };
    const caseOf = (candidate: Candidate): RoutingCase => {
      const id = sha256(`${candidate.session}\0${candidate.at}`).slice(0, 12);
      // Shuffled per case, so the expected session's place says nothing.
      const known = [...rosters.get(candidate)!].sort((a, b) => sha256(`${id}\0${a.id}`).localeCompare(sha256(`${id}\0${b.id}`)));
      const ids = new Map(known.map((row, index) => [row.id, `s-${index + 1}`]));
      if (candidate.kind === "continue") expectedLabels[labelOf(byId.get(candidate.session)!, candidate.at).source]++;
      return {
        id, kind: candidate.kind, message: candidate.text, expected: candidate.kind === "continue" ? ids.get(candidate.session)! : null,
        sessions: known.map((row): RoutingRosterRow => {
          const { source: _, ...label } = labelOf(row, candidate.at);
          return { id: ids.get(row.id)!, ...label, ...(row.cwd ? { cwd: row.cwd } : {}) };
        }),
      };
    };
    const cases = interleave(continued.map(caseOf), fresh.map(caseOf));
    const picked = [...continued, ...fresh];
    const sizes = cases.map((one) => one.sessions.length);
    return {
      cases,
      counts: {
        cases: cases.length, continue: continued.length, new: fresh.length, pool: { continue: pool.continue.length, new: pool.new.length },
        weeks: new Set(picked.map((one) => Math.floor(one.at / (7 * DAY)))).size, folders: new Set(picked.map((one) => one.project)).size,
        expectedLabels, roster: { mean: sizes.length ? Number((sizes.reduce((sum, n) => sum + n, 0) / sizes.length).toFixed(1)) : 0, max: Math.max(0, ...sizes) },
      },
    };
  } finally { db.close(); }
}

function randomSample<T>(items: readonly T[], size: number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, size);
}

const jsonl = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : "");

try {
  const args = options(process.argv.slice(2));
  const { cases, counts } = mine(args);
  if (args.out) writePrivateFile(args.out, jsonl(cases));
  // For hand review: is each message a fresh ask, and could the roster really have answered it?
  const sample = args.sample ? randomSample(cases, args.sampleSize) : [];
  if (args.sample) writePrivateFile(args.sample, jsonl(sample));
  console.log(JSON.stringify({ ...counts, sample: sample.length }));
} catch (error) {
  console.error(error instanceof Refusal ? error.message : "mining failed; check the database and private output paths");
  process.exitCode = 1;
}
