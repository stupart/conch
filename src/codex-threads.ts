import { withoutCodexCitations } from "./codex-citations.ts";
import { readCodexAppThreads } from "./codex-app-delivery.ts";
import { readCodexTerminalSessions } from "./codex-terminal-sessions.ts";
/**
 * See Codex sessions in conch without touching them.
 *
 * conch's other Codex path (`codex-sessions.ts`) is fed by `conch codex-hook`,
 * which needs hooks wired into ~/.codex — shared config that only takes effect
 * on session start. The user's constraint rules that out: they wanted to see
 * their live Codex sessions in the apps, without turning them off or
 * disturbing them in any way. You cannot wire a hook into a session that is
 * already running.
 *
 * Codex keeps everything needed under ~/.codex, so conch can simply LOOK.
 * Opened read-only, this cannot take a write lock on a database Codex is
 * actively using, and a running session never learns conch is there. As of
 * 0.153.4/0.154.0 (docs/codex-harness-notes.md section 2):
 *
 *   state_5.sqlite          threads            — id, cwd, name, history_mode, agent_nickname, title
 *                           thread_spawn_edges — parent_thread_id → child_thread_id (helpers)
 *   thread_history_1.sqlite thread_turns       — status: inProgress | completed
 *   session_index.jsonl     {id, thread_name}  — every rename, append-only, newest wins
 *   thread-writer-locks/<id>.lock              — held by whichever process hosts the thread
 *
 * `thread_turns.status` maps exactly onto the existing "busy" | "idle", so this
 * feeds the ledger conch already has rather than inventing a parallel one.
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { conchHome } from "./home.ts";
import { probeCommand } from "./probe.ts";
import { join } from "node:path";
import type { CodexSessionEntry, CodexSessionRegistryRead } from "./codex-sessions.ts";
import { pendingApproval, type PendingApproval } from "./approval.ts";
import { codexTurnError } from "./conversation.ts";
import { codexCliArgumentOffset, isCodexHeadlessProcess } from "./codex-process.ts";

export interface CodexThreadsOptions {
  /**
   * Codex's home. Defaults to ~/.codex — but ONLY when the caller has not
   * redirected conch's own state via `configDir`.
   *
   * Anything that sets `configDir` (every test, and any sandboxed front-end)
   * is declaring it does not want to touch the real machine. Without this rule
   * a registry test running in a temp directory silently read the developer's
   * actual Codex sessions and asserted against whatever they happened to be
   * doing — which is how this was found: five unrelated tests started failing
   * because two live threads appeared in a snapshot built from an empty dir.
   */
  codexHome?: string;
  /** Set when conch's own state is redirected; suppresses the real-home default. */
  configDir?: string;
  /**
   * How recently a thread must have been touched to count as live.
   *
   * Claude's registry is per-pid files that vanish with the process. These rows
   * are permanent history — every conversation ever held — so without a window
   * the ledger fills with months of dead threads. Recency is the only liveness
   * signal available from disk.
   */
  liveWithinMs?: number;
  now?: number;
  /** Epoch-ms of the last boot; nothing older can still be running. */
  bootedAt?: number | null;
  /**
   * Which lock paths are actually held, as `lsof -F pn` prints it: `p<pid>`,
   * then `n<path>` for each file that process has open. Injectable so tests
   * can hold one.
   */
  lockProbe?: (paths: string[]) => string | null | Promise<string | null>;
  /** Each pid's command line, to name a lock's holder. Injectable: a test's fake process table. */
  processArgs?: (pids: number[]) => ReadonlyMap<number, string> | null | Promise<ReadonlyMap<number, string> | null>;
  /**
   * Live foreground TUIs that explicitly resumed a thread in this profile, given each app-server-held thread's
   * holder (the server a TUI attached to it is connected to).
   */
  terminalSessions?: (codexHome: string, servers: ReadonlyMap<string, number>) => Promise<ReadonlyMap<string, number>>;
  /** Desktop ownership, rather than mere existence of its IPC socket. */
  appThreads?: (codexHome: string, threadIds: readonly string[]) => Promise<ReadonlySet<string>>;
  /** Each pid's working directory, for a session started but not yet spoken to. Injectable: a test's process table. */
  processCwd?: (pids: number[]) => ReadonlyMap<number, string> | null | Promise<ReadonlyMap<number, string> | null>;
}

/**
 * How long a Codex thread stays listed after its last activity.
 *
 * Eight hours, not thirty minutes. The lock tells us which single thread Codex
 * has OPEN, but a person works across several in a day and Codex locks only the
 * one it is writing — measured exactly that: "asset generator" held the lock
 * after fourteen idle hours while "release notes", used seventy-one minutes earlier,
 * had none and vanished. The user noticed immediately, and was right to: a
 * session they had been in an hour ago is obviously still theirs.
 *
 * A Claude session is listed for as long as its process lives, which is usually
 * a working day, so this is the closer analogue. The cost of being generous is
 * an extra row or two from this morning; the cost of being strict is hiding
 * work someone is in the middle of. `CODEX_ROW_LIMIT` bounds the noise of those; a thread Codex has open is always listed.
 */
const DEFAULT_LIVE_WITHIN_MS = 8 * 60 * 60 * 1000;

/**
 * When this machine last booted, in epoch-ms, or null if it cannot be read.
 *
 * Cached: it cannot change while this process lives.
 */
let bootedAtCache: number | null | undefined;
export function machineBootedAtMs(): number | null {
  if (bootedAtCache !== undefined) return bootedAtCache;
  try {
    const out = Bun.spawnSync(["sysctl", "-n", "kern.boottime"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    // "{ sec = 1787012345, usec = 123456 } Mon Aug 17 20:40:12 2026"
    const sec = new TextDecoder().decode(out.stdout).match(/sec\s*=\s*(\d+)/)?.[1];
    bootedAtCache = sec ? Number(sec) * 1000 : null;
  } catch {
    bootedAtCache = null;
  }
  return bootedAtCache;
}

/**
 * Has Codex been told it trusts this directory?
 *
 * Codex stops on a full-screen prompt before it does anything in a directory it
 * has not been told about:
 *
 *   Do you trust the contents of this directory? ...
 *   › 1. Yes, continue
 *     2. No, quit
 *
 * A session held there never starts, never registers, and from outside looks
 * identical to one that failed — which is exactly what happened to the user
 * resuming into `~/morrow-swap`.
 *
 * `config.toml` records the answer per project as `projects.<path>.trust_level`,
 * so the question is answerable BEFORE launching rather than discovered after.
 * Returns null when it cannot be read, which must be treated as "say nothing":
 * warning about a directory that is actually trusted is its own small lie.
 */
export function codexFolderTrusted(
  cwd: string,
  configPath = join(conchHome(), ".codex", "config.toml"),
): boolean | null {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  // Deliberately not a TOML parser: this is one key in one section shape, and
  // conch has no TOML dependency by design. Walked line by line rather than
  // matched with a regex — the first version used a `\z` end-anchor, which is
  // Perl and not JavaScript, so it silently failed whenever the section
  // happened to be the LAST one in the file. It passed against the real config
  // because that section was not last, which is the kind of luck a test should
  // not depend on.
  const header = `[projects."${cwd}"]`;
  let inSection = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      // A new section ends the one we care about, whether or not it is ours.
      if (inSection) return false;
      inSection = line === header;
      continue;
    }
    if (!inSection) continue;
    const match = /^trust_level\s*=\s*"([^"]*)"/.exec(line);
    if (match) return match[1] === "trusted";
  }
  // Either the section never appeared, or it appeared without the key. Both
  // mean Codex will ask.
  return false;
}

/** Most-recent Codex threads to list, so a heavy day cannot flood the ledger. */
const CODEX_ROW_LIMIT = 6;
/** The newest thread rows read on each pass; an open thread older than these is read by id. */
const CODEX_THREAD_READ_LIMIT = 200;
/** Ids per `IN (…)`, well under SQLite's bound-parameter limit (999 in older builds). */
const CODEX_THREAD_ID_CHUNK = 500;

/** Where Codex keeps thread metadata and per-turn status, respectively. */
export function codexThreadDbPaths(codexHome: string): { state: string; history: string } {
  return {
    state: join(codexHome, "state_5.sqlite"),
    history: join(codexHome, "thread_history_1.sqlite"),
  };
}

export function openReadOnly(path: string): Database {
  return openReadOnlyConnection(path).db;
}

function openReadOnlyConnection(path: string): { db: Database; immutable: boolean } {
  // `readonly` is the whole safety story: Codex may be mid-write in another
  // process, and conch must never be the reason its database is locked.
  try {
    const db = new Database(path, { readonly: true });
    // Force the open. `new Database(...)` is LAZY in Bun: it returns happily and
    // SQLITE_CANTOPEN surfaces on the first query instead, so a try/catch around
    // the constructor alone catches nothing and the fallback below was dead code
    // — which is why Codex rows kept vanishing even after this was "fixed".
    db.query("SELECT 1").get();
    return { db, immutable: false };
  } catch (error) {
    // Codex's live databases intermittently refuse a READ-ONLY open with
    // SQLITE_CANTOPEN while a plain or `immutable=1` open of the same file
    // succeeds. Measured repeatedly on the real files; the cause is NOT what it
    // first looked like — a synthetic WAL database opens read-only fine, and
    // `state_5.sqlite` reports journal_mode `delete` anyway. Whatever the
    // mechanism, it is transient and correlated with Codex writing, and it cost
    // every Codex row in both apps twice.
    //
    // `immutable=1` promises SQLite the file will not change. That is a real
    // risk against a live writer — a torn read — which is why it is the
    // FALLBACK and never the first choice, and why the caller treats any failure
    // here as "incomplete" rather than "no sessions".
    const fallback = new Database(`file:${path}?immutable=1`, { readonly: true });
    fallback.query("SELECT 1").get();
    return { db: fallback, immutable: true };
  }
}

/**
 * Read a Codex database through a read-only connection kept open between reads.
 *
 * Every render opened and closed `state_5.sqlite` once per Codex session for its helpers, and both databases again
 * for the registry: `openReadOnly` and re-preparing the same statements on each new connection were about 5% of the
 * daemon's JavaScript time in the 2026-11-02 profile. Kept open, a read is the query alone. It is safe because a
 * connection holds no lock between statements: bun:sqlite resets each one when `get`/`all` returns (checked
 * against a writer with no busy timeout, in rollback and WAL mode alike), and SQLite notices another process's
 * commit at the start of each read, so a kept connection sees what a fresh one would. Two things a kept one could
 * not see are covered: a database replaced by a new file (a new inode) is opened afresh, and the `immutable=1`
 * fallback, which promises SQLite nothing changes and would go stale, is closed after its one read and never kept.
 * A read that fails drops the connection, so the next starts clean.
 */
const keptDatabases = new Map<string, { db: Database; ino: number }>();
/** Two databases per Codex home; a test's fixtures are let go oldest first. */
const MAX_KEPT_DATABASES = 4;

export function readCodexDatabase<T>(path: string, read: (db: Database) => T, onImmutable?: () => void): T {
  let ino: number;
  try {
    ino = statSync(path).ino;
  } catch (error) {
    // Gone: let its connection go too, rather than hold a deleted file open.
    forgetCodexDatabase(path);
    throw error;
  }
  let kept = keptDatabases.get(path);
  if (kept && kept.ino !== ino) {
    forgetCodexDatabase(path);
    kept = undefined;
  }
  if (!kept) {
    const opened = openReadOnlyConnection(path);
    if (opened.immutable) {
      // Told, so a caller deciding what is gone can say this read can't: `immutable=1` reads the file without its WAL,
      // and so without whatever Codex wrote since its last checkpoint.
      onImmutable?.();
      try {
        return read(opened.db);
      } finally {
        opened.db.close();
      }
    }
    kept = { db: opened.db, ino };
    keptDatabases.set(path, kept);
    while (keptDatabases.size > MAX_KEPT_DATABASES) forgetCodexDatabase(keptDatabases.keys().next().value!);
  }
  try {
    return read(kept.db);
  } catch (error) {
    forgetCodexDatabase(path);
    throw error;
  }
}

function forgetCodexDatabase(path: string): void {
  const kept = keptDatabases.get(path);
  keptDatabases.delete(path);
  try {
    kept?.db.close();
  } catch {}
}

/**
 * Label a Codex row from the THREAD, never from its directory.
 *
 * conch labels a Claude session by directory basename, which works because
 * those live in different repos. Every one of the user's Codex threads runs
 * from their home directory, so that rule would render every row "you".
 */
export function codexThreadLabel(row: {
  name?: string | null;
  agent_nickname?: string | null;
  title?: string | null;
}): string | undefined {
  for (const candidate of [row.name, row.agent_nickname, row.title]) {
    // Collapse newlines and runs of space before anything else. A Codex title
    // is whatever was typed, and `codex mcp login\n  mobbin` arrived with a
    // real newline in it — which a one-line row cannot render, so it broke the
    // list rather than being truncated by it.
    const trimmed = candidate?.replace(/\s+/g, " ").trim();
    if (trimmed) return trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed;
  }
  return undefined;
}

/** How recently a thread must have been written to for recency to imply "working". */
const ACTIVE_WITHIN_MS = 20_000;

/**
 * The threads Codex currently has OPEN, from the writer locks it holds, each
 * with the pid holding it (0 when the probe could not say which).
 *
 * This is the signal that was missing. Claude lists a session for as long as its
 * PROCESS lives, however idle — but a Codex thread had only recency to go on, so
 * conch hid one the user still had open simply because they had not typed in
 * it for twelve hours. Two tools, same session, different rules.
 *
 * `~/.codex/thread-writer-locks/<thread-id>.lock` is Codex's own answer.
 * Verified against a live machine: the lock for the open thread was held by
 * codex pid 69776, while a thread closed hours earlier had no lock at all.
 *
 * Presence only — never `flock`. Testing a lock by taking one risks excluding
 * the process that owns it, and not disturbing Codex is the whole premise here.
 * The cost is that a crashed Codex leaves a stale lock and one dead row until it
 * next opens that thread, which is a far better failure than hiding live work.
 */
export async function readCodexOpenThreadIds(
  codexHome: string,
  probe?: CodexThreadsOptions["lockProbe"],
): Promise<Map<string, number>> {
  return (await readCodexLockHolders(codexHome, probe)).holders;
}

/**
 * `readCodexOpenThreadIds`, saying whether a probe answered just now (`certain`). Only a certain answer can say a
 * thread is closed: a lock directory that couldn't be listed, a probe that failed or ran out of time, or one standing on
 * an earlier answer (`cachedLockProbe`) knows nothing of a lock taken since, so the listing it feeds is incomplete.
 */
export async function readCodexLockHolders(
  codexHome: string,
  probe?: CodexThreadsOptions["lockProbe"],
): Promise<{ holders: Map<string, number>; certain: boolean }> {
  const dir = join(codexHome, "thread-writer-locks");
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(".lock") && !name.startsWith("."));
  } catch (error) {
    // No directory is a Codex that has never locked a thread; anything else (no permission, no file descriptors left)
    // says nothing about which are open.
    return { holders: new Map(), certain: (error as NodeJS.ErrnoException).code === "ENOENT" };
  }
  if (!names.length) return { holders: new Map(), certain: true };
  const idOf = (name: string) => name.slice(0, -".lock".length);

  // A lock FILE is not a lock. Codex holds an exclusive lock for as long as the
  // session lives and removes the file on a clean exit — but a reboot is not a
  // clean exit, and the files it leaves behind made conch report sessions that
  // died with the machine. The user saw six rows for one session; five were
  // these and a stale recency window, every one already resolving to pid 0.
  //
  // One `lsof` for every lock at once, not one per file: this runs on the
  // render path, and the count is small but the cost is not. The real probe is
  // shared and remembered (`cachedLockProbe`); an injected one is asked every
  // time, so a test's process table answers as it is now.
  const asked = probe ?? sharedLockProbe(dir);
  const paths = names.map((name) => join(dir, name));
  const { answer: held, certain } = isCachedLockProbe(asked)
    ? await asked.certain(paths)
    : await Promise.resolve(asked(paths)).then((answer) => ({ answer, certain: answer !== null }));
  if (held === null) {
    // The probe itself failed — lsof missing, or something unexpected — with
    // no earlier answer to stand on (`cachedLockProbe`). Fall back to the old
    // assumption rather than silently emptying the ledger: showing a session
    // that has gone is a smaller failure than hiding one that has not.
    return { holders: new Map(names.map((name) => [idOf(name), 0])), certain: false };
  }
  // `lsof -F pn` names a process once (`p<pid>`), then each file it has open
  // (`n<path>`), so the holder comes from the same call as the list.
  const holders = new Map<string, number>();
  let pid = 0;
  for (const line of held.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1)) || 0;
    else if (line.startsWith("n")) holders.set(line.slice(1), pid);
  }
  return {
    holders: new Map(
      names
        .filter((name) => held.includes(join(dir, name)))
        .map((name) => [idOf(name), holders.get(join(dir, name)) ?? 0]),
    ),
    certain,
  };
}

/** `lsof -F pn` over the lock paths some process currently holds open, or null if unknown. */
function probeHeldLocks(paths: string[]): Promise<string | null> {
  // Exit 1 means "none of these are open", which is an answer, not a failure.
  return probeCommand(["lsof", "-F", "pn", "--", ...paths], [0, 1]);
}

/**
 * The longest one lock probe answers for, when nothing says it has gone stale.
 *
 * `lsof` over the locks is not cheap however few there are: to find who holds a
 * file it walks every open file of every process on the Mac. Measured on the
 * user's (1,578 processes, 2026-09-28): 0.31 s a run, nearly all of it kernel
 * time. And it ran on every render. A streaming transcript asks for a render
 * every 250 ms, so the daemon ran it back to back — 162 a minute, about 97% of
 * a core — and because each read outlasted the 250 ms before the next request,
 * the reconciler threw every one away and the panel never rendered at all while
 * the turn streamed.
 *
 * Twenty seconds because that is the panel's own backstop: the bound the ledger
 * already accepts for a change no event announces. The changes that matter
 * most do not wait for it (`cachedLockProbe`).
 */
export const LOCK_PROBE_TTL_MS = 20_000;

/** A lock probe: `lsof -F pn` text over some lock paths, or null when it could not say. */
type LockProbe = (paths: string[]) => string | null | Promise<string | null>;

/** A lock probe's answer, and whether a probe gave it just now rather than failing (null, or an older answer stood on). */
export interface LockProbeAnswer {
  answer: string | null;
  certain: boolean;
}

/** A remembered lock probe (`cachedLockProbe`): its answer, or with `certain`, also whether a probe just gave it. */
export type CachedLockProbe = ((paths: string[]) => Promise<string | null>) & {
  certain(paths: string[]): Promise<LockProbeAnswer>;
};

function isCachedLockProbe(probe: LockProbe): probe is CachedLockProbe {
  return typeof (probe as Partial<CachedLockProbe>).certain === "function";
}

export interface CachedLockProbeOptions {
  ttlMs?: number;
  now?: () => number;
  /** Whether a holder is still running. Injectable: a test's process table. */
  alive?: (pid: number) => boolean;
  /** What names a lock file as this file and not an earlier one at its path; null when it is gone. */
  identity?: (path: string) => string | null;
}

/**
 * One lock probe, remembered until something says its answer may be stale.
 *
 * The answer is asked again, at once, when:
 * - a lock file appeared or went away, or was replaced where it was (a new inode).
 *   That is a thread opening or closing: Codex creates a thread's lock when it
 *   takes it, removes it on a clean exit, and whoever takes the next lock
 *   deletes the stale ones (`writer_lock.rs:17-18, 40-160`). The directory
 *   watch already renders on each of these, so a thread opened is seen with its
 *   holder on that render — not after a cached miss expires, which is what the
 *   old per-thread `lsof -t` cache did for 30 s.
 * - a holder it named has exited. A crash leaves its lock files behind, so the
 *   files alone cannot say; the pid can, without a spawn (`kill(pid, 0)`).
 *
 * Otherwise it stands for `LOCK_PROBE_TTL_MS`: a lock released by a process that
 * lives on and keeps the file, or handed from one live process to another (a
 * TUI to the shared app-server daemon), is seen within that. Callers that ask
 * while a probe is out share it rather than starting their own — the panel, the
 * five-second turn poll and every Codex parent's helper lookup ask for the same
 * files at the same moment.
 *
 * A failed probe (null) proves nothing either way, so it answers with the last
 * probe that succeeded, when nothing that answer could see has changed since:
 * the same lock files, and every holder it named still running. Read as "every
 * lock held by someone unnamed" (the fallback in `readCodexOpenThreadIds`), a
 * failure made every open thread a row with no pid and no reason, and the
 * daemon reported each one. `lsof` walks every open file on the Mac and does not
 * finish its two seconds in a maintenance wake: "notes and research", its lock held
 * by the shared app-server, logged "Codex row has no pid" 230 times, and all
 * eleven on 2026-10-23 landed 22-24 s into a DarkWake on battery. The next good
 * probe cleared the warning's latch, so the next wake reported it again.
 * Only with no such answer to fall back on does a failure reach that fallback.
 *
 * Either way it is remembered for the window: a probe that timed out on a loaded
 * Mac is the one to stop re-running every 250 ms.
 *
 * What a failure stands on is still not an answer about now: a lock taken since, on a file it saw unheld, is missed. So
 * `certain` says whether the answer is a probe's own, and the listing that reads it is incomplete when it isn't
 * (`readCodexLockHolders`): shown as before, never taken as proof a thread has closed.
 */
export function cachedLockProbe(
  probe: LockProbe,
  options: CachedLockProbeOptions = {},
): CachedLockProbe {
  const ttlMs = options.ttlMs ?? LOCK_PROBE_TTL_MS;
  const now = options.now ?? Date.now;
  const alive = options.alive ?? processAlive;
  const identity = options.identity ?? lockFileIdentity;
  let answered: { key: string; at: number; told: LockProbeAnswer; holders: number[] } | undefined;
  // The newest answer a probe actually gave: what a failed one stands on.
  let proven: { key: string; at: number; answer: string; holders: number[] } | undefined;
  let running: { key: string; told: Promise<LockProbeAnswer> } | undefined;
  const ask = (paths: string[]): Promise<LockProbeAnswer> => {
    const key = [...paths].sort().map((path) => `${path}\0${identity(path) ?? "gone"}`).join("\n");
    const at = now();
    if (
      answered && answered.key === key && at - answered.at < ttlMs
      && answered.holders.every((pid) => alive(pid))
    ) return Promise.resolve(answered.told);
    if (running?.key === key) return running.told;
    // Started on the next microtask, so `running` is set before the probe can
    // settle — even a probe that throws at once clears it rather than wedging it.
    const told: Promise<LockProbeAnswer> = Promise.resolve()
      .then(() => probe(paths))
      .then((result) => {
        const stands = result === null && proven?.key === key && proven.holders.every((pid) => alive(pid));
        const said = { answer: stands ? proven!.answer : result, certain: result !== null };
        // The newest probe's answer wins; one that started earlier and finished later does not.
        if (result !== null && (!proven || proven.at <= at)) proven = { key, at, answer: result, holders: holderPids(result) };
        if (!answered || answered.at <= at) answered = { key, at, told: said, holders: holderPids(said.answer) };
        return said;
      })
      .finally(() => {
        if (running?.told === told) running = undefined;
      });
    running = { key, told };
    return told;
  };
  return Object.assign((paths: string[]) => ask(paths).then((said) => said.answer), { certain: ask });
}

/** The pids an `lsof -F pn` answer names. */
function holderPids(answer: string | null): number[] {
  if (!answer) return [];
  return answer.split("\n")
    .filter((line) => line.startsWith("p"))
    .map((line) => Number(line.slice(1)))
    .filter((pid) => pid > 0);
}

/** Signal 0 delivers nothing: it only asks whether the pid is there. EPERM means it is, and not ours. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A lock file's inode: the same path created again is a different file. */
function lockFileIdentity(path: string): string | null {
  try {
    return String(statSync(path, { bigint: true }).ino);
  } catch {
    return null;
  }
}

/** One remembered probe per lock directory, shared by every caller in this process. */
const sharedLockProbes = new Map<string, CachedLockProbe>();
function sharedLockProbe(dir: string): CachedLockProbe {
  let probe = sharedLockProbes.get(dir);
  if (!probe) sharedLockProbes.set(dir, probe = cachedLockProbe(probeHeldLocks));
  return probe;
}

/**
 * Where keystrokes for a Codex thread may go: its writer lock's holder, if
 * that holder is a terminal session.
 *
 * Codex publishes no pid anywhere conch can read, so a Codex row arrived with
 * `pid=0` and injection had no pane to aim at: every message typed at a Codex
 * session fell through to the clipboard as "session-not-routable", while
 * Claude sessions worked. The lock answers it — read, never taken, so conch
 * cannot interfere with a session it is only observing. But the lock file
 * holds no pid, and its holder is whichever process hosts the thread's
 * app-server (`writer_lock.rs:40-160`; docs/codex-harness-notes.md section 2),
 * which is not always a terminal. So three answers, not two:
 *
 * - no holder: the thread is CLOSED — a TUI that exited, a finished helper, a
 *   Desktop thread unloaded after thirty idle minutes. pid 0 is the truth
 *   there, not a lookup that failed, and the row says so.
 * - an app-server holder: the ChatGPT app's (`codex -c … app-server
 *   --analytics-default-enabled`, tty `??`) or the shared daemon's (`codex
 *   app-server --listen unix://`, started under `setsid`). It speaks JSON-RPC
 *   on stdio and has no terminal, so its pid is withheld: nothing types at it,
 *   raises a window for it, or closes it. The row says why.
 * - any other holder is the terminal session itself.
 *
 * A held lock whose holder lsof did not name stays pid 0 with no reason: that
 * one is a genuine miss, and the daemon still reports it.
 *
 * The per-thread `lsof -t` this replaced kept even a MISS for 30 s, so a thread
 * opened just after a poll stayed pid-less until the entry expired (notes,
 * "Why conch misses the pid", 2). The holder now comes from the one `lsof` the
 * listing already runs, and that answer is asked again the moment a lock file
 * appears or is replaced (`cachedLockProbe`), so opening a thread is seen at once.
 */
export function codexThreadRoute(
  holder: number | undefined,
  args: string | undefined,
): { pid: number; noTerminal?: string } {
  if (holder === undefined) return { pid: 0, noTerminal: CODEX_THREAD_CLOSED };
  if (holder > 0 && args !== undefined && APP_SERVER_ARGS.test(args)) {
    return { pid: 0, noTerminal: appServerNoTerminal(holder, SHARED_DAEMON_ARGS.test(args)) };
  }
  return { pid: holder };
}

/** A thread listed from the last eight hours that no process has open now (`codexThreadRoute`). */
export const CODEX_THREAD_CLOSED = "closed: no Codex process has this thread open";

/**
 * Why a row an app-server hosts has no terminal. It names the pid, which is
 * also how the MCP server knows its parent is a shared app-server (`mcp.ts`,
 * by `hostedByAppServer`).
 *
 * On Codex's shared daemon it also says what to do. A window the user can see
 * is attached there, so "no terminal" alone read as conch being wrong
 * (2026-11-12: the user could see Codex sessions in conch but not message
 * them): what conch lacks is any record of which window shows which thread,
 * and a resume from conch opens one it can tell (`sharedServer` in
 * session-lifecycle.ts).
 */
const SHARED_SERVER = "It is Codex's shared server";

/** Whether a row's reason says Codex's shared daemon hosts it: the one app-server conch can connect to (codex-thread-close.ts). */
export function hostedBySharedServer(noTerminal: string | undefined): boolean {
  return noTerminal?.includes(SHARED_SERVER) === true;
}

export function appServerNoTerminal(pid: number, shared = false): string {
  return `hosted by codex app-server (pid ${pid}), which has no terminal to type into`
    + (shared ? `. ${SHARED_SERVER}, and a Codex window attached to it doesn't say which conversation it shows; resume this from conch's Start sheet to get a window conch can type into` : "");
}

/** Whether a row's reason says the app-server `pid` hosts it (`appServerNoTerminal`, either form). */
export function hostedByAppServer(noTerminal: string | undefined, pid: number): boolean {
  const base = appServerNoTerminal(pid);
  return noTerminal === base || noTerminal?.startsWith(`${base}.`) === true;
}

/** Codex's shared daemon, as against the ChatGPT app's own server: it listens on a unix socket, managed or not. */
const SHARED_DAEMON_ARGS = /\sapp-server\b.*\s(?:--listen\s+unix:|--managed-daemon\b)/;

/**
 * `app-server` as the subcommand: followed by an option, `daemon`, or nothing.
 * A TUI prompt that merely mentions it ("fix the app-server bug") is followed
 * by a word, and stays typeable.
 */
const APP_SERVER_ARGS = /\sapp-server(?=\s+-|\s+daemon\b|\s*$)/;

/**
 * The app-server holding a thread's writer lock, when one does: Codex's shared daemon, or the ChatGPT app's own.
 *
 * A resume from conch asks before it launches. A Terminal session gets a private server (`terminalFlags`), and a private
 * server can't open a thread another process writes (`writer_lock.rs`: "already has an active writer"); one an
 * app-server holds is joined there instead, by `codex resume <id>` with nothing that keeps it off the daemon.
 * Undefined when no app-server holds it, or when the lock or `ps` can't say, which launches as before.
 */
export async function codexThreadServer(
  codexHome: string,
  threadId: string,
  options: Pick<CodexThreadsOptions, "lockProbe" | "processArgs"> = {},
): Promise<number | undefined> {
  const holder = (await readCodexOpenThreadIds(codexHome, options.lockProbe)).get(threadId);
  if (!holder) return;
  const args = (await (options.processArgs ?? readProcessArgs)([holder]))?.get(holder);
  return args !== undefined && APP_SERVER_ARGS.test(args) ? holder : undefined;
}

/**
 * Codex sessions started and not yet spoken to, from the one thing such a session leaves: its own process holding its
 * thread's writer lock.
 *
 * codex-cli 0.167.2 starts a thread when its window opens (`thread/start`, which takes the lock), but writes no
 * `threads` row and no rollout until the first message, and runs SessionStart hooks inside that first turn
 * (`codex-rs/core/src/session/turn.rs`), so no hook reports it either. A background session conch started on
 * 2026-11-12 sat idle at "Ask Codex to do anything" in its pane with no row at all, where a Claude session shows from
 * the moment it starts.
 *
 * Only a lock that is its holder's only lock, held by the interactive CLI itself: not an app-server, which hosts other
 * windows' threads and the ChatGPT app's empty new chats, not a headless `codex exec`, and not a process that also holds
 * other threads, where an unwritten one may be a helper it is starting. A thread with a row or a spawn edge is listed
 * the usual way. Its folder is its process's own (`lsof -d cwd`), since nothing of Codex's has recorded one yet; once
 * the first message is sent the row is written under the same id, and the session carries on as the same row.
 */
async function startedCodexThreads(
  codexHome: string,
  state: string,
  holders: ReadonlyMap<string, number>,
  options: Pick<CodexThreadsOptions, "processArgs" | "processCwd">,
): Promise<CodexSessionEntry[]> {
  const locksHeld = new Map<number, number>();
  for (const pid of holders.values()) if (pid > 0) locksHeld.set(pid, (locksHeld.get(pid) ?? 0) + 1);
  const alone = [...holders].filter(([, pid]) => pid > 0 && locksHeld.get(pid) === 1).map(([id]) => id);
  if (!alone.length) return [];
  const placeholders = alone.map(() => "?").join(",");
  const known = new Set(readCodexDatabase(state, (db) => db
    .query(`SELECT id FROM threads WHERE id IN (${placeholders})`)
    .all(...alone) as Array<{ id: string }>).map((row) => String(row.id)));
  try {
    for (const row of readCodexDatabase(state, (db) => db
      .query(`SELECT child_thread_id FROM thread_spawn_edges WHERE child_thread_id IN (${placeholders})`)
      .all(...alone) as Array<{ child_thread_id: string }>)) known.add(String(row.child_thread_id));
  } catch {
    // A Codex without spawn edges has no helpers to mistake for a session.
  }
  const started = alone.filter((id) => !known.has(id));
  if (!started.length) return [];
  const pids = started.map((id) => holders.get(id)!);
  const args = await (options.processArgs ?? readProcessArgs)(pids);
  const interactive = started.filter((id) => {
    const command = args?.get(holders.get(id)!);
    return command !== undefined && !APP_SERVER_ARGS.test(command) && !isCodexHeadlessProcess(command)
      && codexCliArgumentOffset(command.trim().split(/\s+/)) !== null;
  });
  if (!interactive.length) return [];
  const cwds = await (options.processCwd ?? readProcessCwd)(interactive.map((id) => holders.get(id)!));
  return interactive.flatMap((id) => {
    const pid = holders.get(id)!;
    const cwd = cwds?.get(pid);
    // With no folder there is nothing to label it by or start a resume in; the next pass asks again.
    if (!cwd) return [];
    let updatedAt = 0;
    try {
      updatedAt = statSync(join(codexHome, "thread-writer-locks", `${id}.lock`)).mtimeMs;
    } catch {}
    return [{ sessionId: id, cwd, pid, status: "idle" as const, updatedAt, transcriptPath: "" }];
  });
}

/** Each pid's working directory from one `lsof`, or null when it can't say. */
async function readProcessCwd(pids: number[]): Promise<Map<number, string> | null> {
  const out = await probeCommand(["lsof", "-a", "-p", pids.join(","), "-d", "cwd", "-F", "pn"], [0, 1]);
  if (out === null) return null;
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of out.split("\n")) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    else if (pid && line.startsWith("n/")) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

/** Each pid's command line from one `ps`, or null when `ps` cannot run. */
async function readProcessArgs(pids: number[]): Promise<Map<number, string> | null> {
  // `ps -p` exits 1 when none of the pids are alive any more, which is an
  // answer — the same empty table the synchronous form produced.
  const out = await probeCommand(["ps", "-o", "pid=,args=", "-p", pids.join(",")], [0, 1]);
  if (out === null) return null;
  const table = new Map<number, string>();
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) table.set(Number(match[1]), match[2]!);
  }
  return table;
}

/**
 * Busy or idle, preferring the authoritative signal and falling back to recency.
 *
 * `thread_turns` states it outright, and now covers most threads: 34 of the 36
 * on this machine have turn rows (measured 2026-09-11; it was 7 when this was
 * written). For the rest the only stateless evidence is that Codex just wrote
 * to the row.
 */
export function codexThreadStatus(
  projectedStatus: string | undefined,
  updatedAtMs: number,
  now: number,
): "busy" | "idle" {
  if (projectedStatus === "inProgress") return "busy";
  if (projectedStatus === "completed") return "idle";
  return now - updatedAtMs <= ACTIVE_WITHIN_MS ? "busy" : "idle";
}

/** A Codex thread's rollout file as it looked at one poll. */
export interface CodexTurnSnapshot {
  sessionId: string;
  label: string;
  cwd: string;
  transcriptPath: string;
  size: number;
  /** Codex's own turn identity, from its `task_complete` event. */
  turnId: string;
  /** Whether the thread is mid-turn, per `task_started` / `task_complete`. */
  status: "busy" | "idle";
  text: string;
  /** Why the turn failed (usage limit, auth, policy), from its `task_complete`. */
  error?: string;
}

/** Per-session poll memory: what was last announced, and how big the file was. */
export interface CodexTurnMemoryEntry {
  /** The last `task_complete` turn conch has already spoken for. */
  announcedTurnId: string;
}
export type CodexTurnMemory = Map<string, CodexTurnMemoryEntry>;

/**
 * Which Codex threads have just finished a turn.
 *
 * Codex declares its own turn boundaries, so nothing here is inferred: a
 * `task_complete` event carries a `turn_id` and the `last_agent_message`
 * verbatim. A turn has ended when conch sees a `turn_id` it has not spoken for.
 *
 * This replaced a heuristic — "the newest agent_message, once the file stops
 * growing" — that was not merely uglier but never fired at all. It hunted for
 * an `agent_message` in a 256 KB tail, and a turn heavy with tool use pushes
 * that far outside any sane window; the user ran two Codex sessions for half an
 * hour with conch silent throughout. The lesson is the one this file keeps
 * teaching: look for the signal the system already publishes before inventing
 * one from side-effects.
 *
 * A session seen for the first time is seeded silently. These rollouts are
 * permanent history, so announcing on first sight would make every daemon
 * restart read out a backlog of turns that finished hours ago.
 *
 * Only a FINISHED turn is adopted as announced. A busy snapshot's id is the
 * turn still in progress (from `task_started`); adopting it made that turn's
 * own completion look already spoken for, so the first turn conch caught
 * mid-flight never announced.
 */
export function detectCodexTurnEnds(
  memory: CodexTurnMemory,
  snapshots: readonly CodexTurnSnapshot[],
): CodexTurnSnapshot[] {
  const ended: CodexTurnSnapshot[] = [];
  for (const snapshot of snapshots) {
    const seen = memory.get(snapshot.sessionId);
    const finished = snapshot.status === "idle" && snapshot.turnId !== "";
    // First sighting adopts a finished turn as already-announced; a turn still
    // running is left unannounced so its completion is heard.
    if (seen === undefined) {
      memory.set(snapshot.sessionId, { announcedTurnId: finished ? snapshot.turnId : "" });
      continue;
    }
    if (finished && snapshot.turnId !== seen.announcedTurnId) {
      memory.set(snapshot.sessionId, { announcedTurnId: snapshot.turnId });
      // An aborted turn is over but said nothing; announcing it would put the
      // previous turn's words in its mouth. A failed one says why it failed.
      if (snapshot.text || snapshot.error) ended.push(snapshot);
      continue;
    }
    memory.set(snapshot.sessionId, { announcedTurnId: seen.announcedTurnId });
  }
  // Forget sessions that dropped out of the window, so one returning later is
  // seeded again rather than replaying its last turn.
  const live = new Set(snapshots.map((s) => s.sessionId));
  for (const sessionId of [...memory.keys()]) {
    if (!live.has(sessionId)) memory.delete(sessionId);
  }
  return ended;
}

/**
 * A Codex turn is said once, whichever reports it first: the session's own Stop hook (`codex-hook.ts`, at once) or the
 * rollout watch above (within its five seconds). Both name the turn by Codex's own id. Only a background session's
 * hooks reach conch — one on the shared app-server is dropped by its ancestry — and those ran nowhere until conch
 * trusted its own hooks for the background sessions it starts (codex-hook-trust.ts); from then on each of its turns
 * arrived twice.
 */
export class CodexTurnsSaid {
  readonly #said = new Map<string, { turnId: string; report?: object }>();
  constructor(private readonly limit = 256) {}

  /**
   * True the first time this session's turn is reported; false when the other path reports the same turn. `report` is
   * the event itself: the one that was said may come through again (a dismissed session's held turn, replayed when it
   * is restored), and it is still the same report, not a second one.
   */
  first(sessionId: string, turnId: string, report?: object): boolean {
    const said = this.#said.get(sessionId);
    if (said?.turnId === turnId) return report !== undefined && said.report === report;
    this.#said.delete(sessionId);
    this.#said.set(sessionId, { turnId, ...(report ? { report } : {}) });
    // Oldest out first: a Map keeps insertion order, and a session's latest turn is always its newest entry.
    while (this.#said.size > this.limit) this.#said.delete(this.#said.keys().next().value!);
    return true;
  }
}

/** A Codex session that has just become blocked on an approval, or just come unblocked. */
export interface CodexApprovalEvent {
  snapshot: CodexTurnSnapshot;
  /** The ask now waiting, or null when the one already announced has been answered. */
  approval: PendingApproval | null;
}

/**
 * Which Codex sessions are sitting on an unanswered permission ask.
 *
 * Codex publishes no notification for one, so this is the only way conch can
 * know. Without it a thread parked on an escalation reports `busy` from
 * `task_started` (or `inProgress` in `thread_turns`) for as long as it waits,
 * and `registryToPanel` turns that into "working" — a session that will never
 * finish, shown as one quietly making progress.
 *
 * Keyed on the ask's own call id, so a poll every few seconds announces one ask
 * once. The null event closes it: the answer is in, and a thread still mid-turn
 * goes back to working rather than sitting on "needs you" until the turn ends.
 */
export function detectCodexApprovals(
  memory: Map<string, string>,
  snapshots: readonly CodexTurnSnapshot[],
): CodexApprovalEvent[] {
  const events: CodexApprovalEvent[] = [];
  for (const snapshot of snapshots) {
    const approval = snapshot.transcriptPath ? pendingApproval(snapshot.transcriptPath) : null;
    if (!approval) {
      // Only worth saying for an ask conch actually announced, and only while
      // the thread is still working — a finished turn announces itself.
      if (memory.delete(snapshot.sessionId) && snapshot.status === "busy") {
        events.push({ snapshot, approval: null });
      }
      continue;
    }
    if (memory.get(snapshot.sessionId) === approval.id) continue;
    memory.set(snapshot.sessionId, approval.id);
    events.push({ snapshot, approval });
  }
  const listed = new Set(snapshots.map((s) => s.sessionId));
  for (const sessionId of [...memory.keys()]) {
    if (!listed.has(sessionId)) memory.delete(sessionId);
  }
  return events;
}

/**
 * Is this message addressed to another agent rather than to the user?
 *
 * Subagent traffic rides the same `agent_message` stream as real replies, with
 * a header envelope. Matching the header rather than the word "FINAL_ANSWER"
 * anywhere keeps a genuine reply that happens to discuss it.
 */
export function isInterAgentEnvelope(text: string): boolean {
  const head = text.slice(0, 200);
  return /^\s*Message Type:\s*\w+/.test(head) && /\n\s*(Sender|Task name):/.test(head);
}

/**
 * The turn state at the end of a rollout, read from the tail only.
 *
 * Codex announces its own turn boundaries — `task_started`, `task_complete`,
 * `turn_aborted` — and `task_complete` carries both a `turn_id` and the
 * `last_agent_message` verbatim. That is a hook in all but name, and it
 * replaced an earlier heuristic here that inferred "finished" from the file
 * having stopped growing. The heuristic was not merely uglier, it never fired:
 * it hunted for an `agent_message` in the tail, and a turn heavy with tool use
 * pushes that far out of any sane window, so the user's two live sessions ran
 * for half an hour without conch ever announcing one.
 *
 * A megabyte of tail because these files are enormous — 25 MB on this machine,
 * and openai/codex#24948 reports 732 MB / 170k records. `task_complete` is the
 * last thing written for a turn, so it is near the end when a turn has just
 * ended; the window only has to cover whatever the NEXT turn wrote before the
 * poll noticed.
 */
export function readCodexRolloutTail(
  path: string,
  tailBytes = 1024 * 1024,
): { size: number; turnId: string; status: "busy" | "idle"; text: string; error?: string } | null {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  // These files reach tens of megabytes — one of the user's is 25 MB — and
  // are polled continuously, so only the tail is ever read.
  const start = Math.max(0, size - tailBytes);
  let chunk: string;
  try {
    const fd = openSync(path, "r");
    try {
      const length = size - start;
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, start);
      chunk = buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }

  const lines = chunk.split("\n");
  // A tail read almost always begins mid-line; that fragment is not JSON.
  if (start > 0) lines.shift();
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed?.type !== "event_msg") continue;
    const payload = parsed.payload;
    if (payload?.type === "task_started") {
      return { size, turnId: String(payload.turn_id ?? ""), status: "busy", text: "" };
    }
    if (payload?.type === "turn_aborted") {
      // Ended, but nothing was said: an abort must not announce a stale reply.
      return { size, turnId: String(payload.turn_id ?? ""), status: "idle", text: "" };
    }
    if (payload?.type !== "task_complete") continue;
    const text = typeof payload.last_agent_message === "string"
      ? withoutCodexCitations(payload.last_agent_message)
      : "";
    const error = codexTurnError(payload);
    return {
      size,
      turnId: String(payload.turn_id ?? `${size}`),
      status: "idle",
      // Machine-to-machine traffic is not a reply. A session that spawns
      // subagents carries their protocol envelopes in the same stream; the
      // user's "release notes" thread ended on "Message Type: FINAL_ANSWER /
      // Task name: /root / Sender: ...", addressed to a parent agent rather
      // than to them.
      text: isInterAgentEnvelope(text) ? "" : text,
      ...(error ? { error } : {}),
    };
  }
  return { size, turnId: "", status: "idle", text: "" };
}


/** Every observable Codex thread's rollout tail, for turn-end detection. */
export async function readCodexTurnSnapshots(
  options: CodexThreadsOptions = {},
): Promise<CodexTurnSnapshot[]> {
  const read = await readCodexThreads(options);
  if (!read.available) return [];
  const snapshots: CodexTurnSnapshot[] = [];
  for (const entry of read.entries) {
    if (!entry.transcriptPath) continue;
    const tail = readCodexRolloutTail(entry.transcriptPath);
    if (!tail) continue;
    snapshots.push({
      sessionId: entry.sessionId,
      label: (entry as any).name ?? entry.sessionId.slice(0, 8),
      cwd: entry.cwd,
      transcriptPath: entry.transcriptPath,
      size: tail.size,
      turnId: tail.turnId,
      status: tail.status,
      text: tail.text,
      ...(tail.error ? { error: tail.error } : {}),
    });
  }
  return snapshots;
}

/**
 * Where this process should read Codex from, or null when it must not read the
 * real one.
 *
 * Redirection arrives two ways and both mean the same thing: this caller is not
 * running against the real machine. `codex-sessions.ts` resolves its own
 * directory from the env var, so honouring only the option would leave every
 * test that sets CONCH_CONFIG_DIR still reading the developer's live Codex.
 */
export function codexHomeDir(options: CodexThreadsOptions = {}): string | null {
  const redirected = options.configDir ?? process.env.CONCH_CONFIG_DIR;
  return options.codexHome
    ?? (redirected ? null : join(conchHome(), ".codex"));
}

/**
 * The latest turn status for exactly the threads asked about; empty when that
 * database cannot be read, because a thread with no known turn is still a
 * real session worth showing — losing this must never cost the thread list.
 *
 * Scoped to the candidates, never the whole table. A listing shows the open threads and at most
 * `CODEX_ROW_LIMIT` others, and this ran a correlated MAX() across every turn
 * Codex has ever recorded to answer for those few — on the daemon's one
 * thread, every twenty seconds. The answer for a listed thread is identical
 * either way; only the work is different.
 */
export function readCodexTurnStatuses(
  history: string,
  threadIds: readonly string[],
): Map<string, string> {
  const status = new Map<string, string>();
  if (!threadIds.length || !existsSync(history)) return status;
  try {
    const placeholders = threadIds.map(() => "?").join(",");
    const rows = readCodexDatabase(history, (hist) => hist
      .query(
        `SELECT thread_id, status
           FROM thread_turns t
          WHERE thread_id IN (${placeholders})
            AND rollout_ordinal = (
                  SELECT MAX(rollout_ordinal) FROM thread_turns
                   WHERE thread_id = t.thread_id)`,
      )
      .all(...(threadIds as string[])) as Array<Record<string, any>>);
    for (const row of rows) status.set(String(row.thread_id), String(row.status));
  } catch {}
  return status;
}

/**
 * Codex's own record of thread names: `session_index.jsonl`, one
 * `{id, thread_name, updated_at}` line per rename, append-only, the newest
 * line for an id winning (`codex-rs/rollout/src/session_index.rs`). Blank
 * names are skipped, as Codex's own batch reader skips them.
 */
export function readCodexSessionIndex(codexHome: string): Map<string, string> {
  const names = new Map<string, string>();
  let text: string;
  try {
    text = readFileSync(join(codexHome, "session_index.jsonl"), "utf8");
  } catch {
    return names;
  }
  // ponytail: the whole file on every read; it is one line per rename (9 on
  // this machine). Scan from the end, as Codex does, if it ever grows large.
  for (const line of text.split("\n")) {
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.id === "string" && typeof entry.thread_name === "string" && entry.thread_name.trim()) {
        names.set(entry.id, entry.thread_name);
      }
    } catch {}
  }
  return names;
}

/**
 * A thread's name as Codex resolves it (`resolve_thread_names`,
 * `codex-rs/thread-store/src/local/helpers.rs`): a paginated thread's is
 * `threads.name`, which `thread/name/set` writes; a legacy thread's is in the
 * session index. The index is not consulted for a paginated thread, where it
 * would bring back a name since cleared: the clear empties the column but
 * leaves the older index lines behind.
 *
 * ponytail: for a legacy thread Codex ranks a title that differs from the
 * first prompt above the index; here the index wins. Every thread on this
 * machine is paginated (36 of 36), so the difference has nothing to act on.
 */
export function codexThreadName(row: Record<string, any>, index: ReadonlyMap<string, string>): string | null {
  if (typeof row.name === "string" && row.name.trim()) return row.name;
  return row.history_mode === "paginated" ? null : index.get(String(row.id)) ?? null;
}

/**
 * How long a helper whose turn is over stays listed, paused, while its parent isn't working: long enough to bridge a
 * parent handing it the next task, short enough that a finished one doesn't sit under its parent all day.
 */
export const CODEX_HELPER_PAUSED_MS = 10 * 60_000;

/** A live helper (`thread_spawn`) thread, as Codex records it. */
export interface CodexHelperThread {
  threadId: string;
  name?: string;
  cwd: string;
  status: "busy" | "idle";
  updatedAt: number;
  transcriptPath: string;
}

/**
 * The live helpers a Codex thread has spawned, from Codex's own edge table.
 *
 * `thread_spawn_edges(parent_thread_id, child_thread_id, status)` (state
 * migration 0021) records every helper, but its `status` cannot say which
 * run: all 19 edges on this machine read `open` while three helpers ran. The
 * writer lock can. Helpers run inside the parent's process, which holds their
 * locks (live: pid 2383 held its own thread's and three helpers'), so a helper
 * is listed exactly while its lock has a holder. A finished one gets no row,
 * as a finished Claude subagent gets none.
 *
 * The Codex home is the one that wrote the parent: Codex keeps rollouts under
 * `$CODEX_HOME/sessions/` (36 of 36 threads here), so a fixture parent reads a
 * fixture home and a path from anywhere else reads nothing.
 *
 * A held lock stopped meaning "running" with codex-cli 0.164: a parent keeps a finished helper's thread open so it can
 * hand it more work, and holds its lock for as long as the parent runs. On 2026-11-12 three helpers of a Codex thread
 * (pid 2001), each with its last turn `completed` fifteen hours earlier, were still listed under it with no pid.
 * So a held helper is listed while its own turn runs, while its parent is working (which may hand it the next task), or
 * for `CODEX_HELPER_PAUSED_MS` after it last moved, when the apps show it paused; otherwise it is finished, as a Claude
 * subagent that has returned is.
 *
 * ponytail: direct children only. No helper on this machine has spawned its
 * own (0 of 19 edges start at a helper); walk the edges if one ever does.
 */
export async function readCodexHelperThreads(
  parentThreadId: string,
  parentRolloutPath: string,
  options: Pick<CodexThreadsOptions, "lockProbe" | "now"> & { parentBusy?: boolean } = {},
): Promise<CodexHelperThread[]> {
  const at = parentRolloutPath.lastIndexOf("/sessions/");
  if (at <= 0) return [];
  const codexHome = parentRolloutPath.slice(0, at);
  const { state, history } = codexThreadDbPaths(codexHome);
  if (!existsSync(state)) return [];
  let children: Array<Record<string, any>> = [];
  try {
    children = readCodexDatabase(state, (db) => db
      .query(
        `SELECT threads.*
           FROM thread_spawn_edges
           JOIN threads ON threads.id = thread_spawn_edges.child_thread_id
          WHERE thread_spawn_edges.parent_thread_id = ?`,
      )
      .all(parentThreadId) as Array<Record<string, any>>);
  } catch {
    // A Codex without the table, or a torn read: no helpers, as for Claude.
    return [];
  }
  if (!children.length) return [];
  const holders = await readCodexOpenThreadIds(codexHome, options.lockProbe);
  const live = children.filter((row) => holders.has(String(row.id)));
  if (!live.length) return [];
  const status = readCodexTurnStatuses(history, live.map((row) => String(row.id)));
  const index = readCodexSessionIndex(codexHome);
  const now = options.now ?? Date.now();
  return live.map((row): CodexHelperThread => {
    const name = codexThreadLabel({ ...row, name: codexThreadName(row, index) });
    return {
      threadId: String(row.id),
      ...(name ? { name } : {}),
      cwd: String(row.cwd ?? ""),
      status: codexThreadStatus(status.get(String(row.id)), Number(row.updated_at_ms ?? 0), now),
      updatedAt: Number(row.updated_at_ms ?? 0),
      transcriptPath: String(row.rollout_path ?? ""),
    };
  }).filter((helper) => helper.status === "busy" || options.parentBusy || now - helper.updatedAt <= CODEX_HELPER_PAUSED_MS);
}

/**
 * The discovery pass in flight for a Codex home, shared by everyone who asks
 * while it runs.
 *
 * A pass is a point-in-time read of the same files, so two callers landing
 * inside one want the same answer — and before this the panel refresh, the
 * turn poller and any control-server lookup could each have their own `lsof`
 * and `ps` outstanding against the same locks. This is the rule the session
 * reconciler already applies to the registry read (one at a time, later askers
 * share it), applied to the probes, rather than a second scheduler.
 *
 * ponytail: keyed by home alone, so a caller with a different clock or probe
 * that overlaps a running pass is answered by that pass. Nothing in the daemon
 * passes either, and tests await one call before making the next; key on the
 * options too if a caller ever needs its own.
 */
const codexThreadsInFlight = new Map<string, Promise<CodexSessionRegistryRead>>();

export function readCodexThreads(
  options: CodexThreadsOptions = {},
): Promise<CodexSessionRegistryRead> {
  const codexHome = codexHomeDir(options);
  if (!codexHome) return Promise.resolve({ entries: [], complete: true, available: false });
  const running = codexThreadsInFlight.get(codexHome);
  if (running) return running;
  const pass = codexThreadsPass(codexHome, options)
    .finally(() => codexThreadsInFlight.delete(codexHome));
  codexThreadsInFlight.set(codexHome, pass);
  return pass;
}

async function codexThreadsPass(
  codexHome: string,
  options: CodexThreadsOptions,
): Promise<CodexSessionRegistryRead> {
  const { state, history } = codexThreadDbPaths(codexHome);
  // A machine with no Codex at all is known-empty, not an error — the same
  // distinction the Claude side draws between ENOENT and an unreadable dir.
  if (!existsSync(state)) return { entries: [], complete: true, available: false };

  const now = options.now ?? Date.now();
  // Floor the recency window at the last boot. Nothing that was last written
  // before this machine started can still be running on it, however recent the
  // timestamp looks — and after a reboot the whole 8h window is full of threads
  // that died with the machine. The user saw six sessions for one real one.
  // A caller supplying its own clock is not on this machine's timeline — every
  // test does, with timestamps long predating the real boot — so the floor
  // applies only when we are reading the real machine at the real time.
  const bootedAt = options.bootedAt
    ?? (options.now === undefined ? machineBootedAtMs() : null);
  const cutoff = Math.max(
    now - (options.liveWithinMs ?? DEFAULT_LIVE_WITHIN_MS),
    bootedAt ?? 0,
  );

  try {
    // An open thread is live no matter how long ago it was last touched; the
    // window only has to catch threads Codex has since closed. Asked before the
    // query, which reads the database in one synchronous step (`readCodexDatabase`).
    // A probe that could not say (`certain`) still lists every lock it saw, but the pass is incomplete: no thread is gone
    // on its strength. Nor on a read of the database without its WAL (`immutable`), which can miss a thread's newest write.
    const { holders, certain } = await readCodexLockHolders(codexHome, options.lockProbe);
    let immutable = false;
    const threads = readCodexDatabase(state, (db) => {
      const newest = db
        .query(
          // `source` separates a session from a script. On this machine: 354
          // `exec` rows against 9 `cli` and 45 `vscode` — because every
          // non-interactive `codex exec` leaves a permanent row, including the
          // probes used to build this. Those are one-shot runs that already
          // exited; nobody is sitting in one waiting to be announced at. Only
          // interactive front-ends belong in a ledger of sessions you talk to.
          // `SELECT *` deliberately. Naming the columns meant that a Codex whose
          // schema lacked any one of them failed the whole query and emptied the
          // ledger — and this reader deals with someone else's database, which
          // has already gained and lost columns across versions. Every field is
          // read defensively from the row below, so an absent one is simply
          // undefined rather than fatal.
          `SELECT *
             FROM threads
            WHERE archived = 0
              AND source IN ('cli', 'vscode')
            ORDER BY updated_at_ms DESC
            LIMIT ${CODEX_THREAD_READ_LIMIT}`,
        )
        .all() as Array<Record<string, any>>;
      // A full page may have left out an open thread older than every row on it, which the lock says is listed
      // however idle; read those by id. A short page already holds every row there is.
      if (newest.length < CODEX_THREAD_READ_LIMIT) return newest;
      const read = new Set(newest.map((row) => String(row.id)));
      const missing = [...holders.keys()].filter((id) => !read.has(id));
      const older: Array<Record<string, any>> = [];
      for (let start = 0; start < missing.length; start += CODEX_THREAD_ID_CHUNK) {
        const chunk = missing.slice(start, start + CODEX_THREAD_ID_CHUNK);
        older.push(...db
          .query(
            `SELECT *
               FROM threads
              WHERE id IN (${chunk.map(() => "?").join(",")})
                AND archived = 0
                AND source IN ('cli', 'vscode')`,
          )
          .all(...chunk) as Array<Record<string, any>>);
      }
      older.sort((a, b) => Number(b.updated_at_ms ?? 0) - Number(a.updated_at_ms ?? 0));
      return [...newest, ...older];
    }, () => { immutable = true; });

    const listed = threads
      .filter((row) => {
        // A thread nobody spoke in is not a session.
        //
        // `codex mcp login mobbin` — the user re-authenticating an MCP server —
        // opened a thread, did its job and exited, and conch then listed it as
        // a session for eight hours. The row records the truth plainly: no user
        // event ever fired and no tokens were ever spent.
        //
        // Only applied to threads that are NOT open. A session that genuinely
        // just started also has no user event yet, and it holds a lock, so the
        // live check above keeps it.
        const live = holders.has(String(row.id));
        // Absent columns mean "cannot tell", NOT "zero". Treating them as zero
        // would hide every session the moment Codex renamed or dropped either
        // one — a silent empty ledger, which is the worst way for a reader to
        // fail. Only a row that positively says nothing happened is dropped.
        const spoke = row.has_user_event === undefined || row.tokens_used === undefined
          ? true
          : Boolean(Number(row.has_user_event)) || Boolean(Number(row.tokens_used));
        if (!live && !spoke) return false;
        return live || Number(row.updated_at_ms ?? 0) >= cutoff;
      })
      // The cap bounds the noise of threads merely written lately. One Codex has open is never noise: capped, four
      // new sessions pushed two open ones idle for a week off the list, and conch could neither message nor close
      // them, then took them for closed (2026-12-01).
      .filter(((kept) => (row: Record<string, any>) => holders.has(String(row.id)) || (kept += 1) <= CODEX_ROW_LIMIT)(0));
    // Turn status lives in the OTHER database, and is asked only about the rows
    // this listing will show. Its absence is survivable: a thread with no known
    // turn is still a real session worth showing, just without a confident
    // busy/idle, so default to idle rather than drop it.
    const status = readCodexTurnStatuses(history, listed.map((row) => String(row.id)));
    // One `ps` for every holder at once, and only when a listed thread has one.
    const holderPids = [...new Set(listed.map((row) => holders.get(String(row.id)) ?? 0))]
      .filter((pid) => pid > 0);
    const args = holderPids.length ? await (options.processArgs ?? readProcessArgs)(holderPids) : null;
    const serverThreads = listed.filter(row => {
      const holder = holders.get(String(row.id));
      return holder && APP_SERVER_ARGS.test(args?.get(holder) ?? "");
    }).map(row => String(row.id));
    const terminals = serverThreads.length
      ? await (options.terminalSessions ?? readCodexTerminalSessions)(
        codexHome, new Map(serverThreads.map(id => [id, holders.get(id)!])),
      ) : new Map<string, number>();
    const appCandidates = serverThreads.filter(id => !terminals.has(id));
    const appThreads = appCandidates.length
      ? await (options.appThreads ?? readCodexAppThreads)(codexHome, appCandidates) : new Set<string>();
    const index = readCodexSessionIndex(codexHome);
    const entries = listed.map((row) => {
      const holder = holders.get(String(row.id));
      // A TUI connected to the shared daemon does not hold its own writer
      // lock. Prefer its independently identified terminal; never type into
      // the headless server PID or assume the desktop owns all of its threads.
      const terminal = serverThreads.includes(String(row.id)) ? terminals.get(String(row.id)) : undefined;
      const route = terminal ? { pid: terminal } : codexThreadRoute(holder, holder ? args?.get(holder) : undefined);
      const name = codexThreadLabel({ ...row, name: codexThreadName(row, index) });
      return {
        sessionId: String(row.id),
        cwd: String(row.cwd ?? ""),
        pid: route.pid,
        ...(route.noTerminal ? { noTerminal: route.noTerminal } : {}),
        ...(!route.pid && appThreads.has(String(row.id))
          ? { messageRoute: "codex-app" as const, codexHome } : {}),
        // `thread_turns` covers most threads now (34 of 36 here on 2026-09-11,
        // against 7 when this was written). The rest would sit on "waiting"
        // even mid-turn without a fallback. Recency is the stateless stand-in:
        // Codex touches `updated_at_ms` as it works, so a thread written to
        // within the last few seconds is working.
        status: codexThreadStatus(
          status.get(String(row.id)),
          Number(row.updated_at_ms ?? 0),
          now,
        ),
        updatedAt: Number(row.updated_at_ms ?? 0),
        transcriptPath: String(row.rollout_path ?? ""),
        ...(name ? { name } : {}),
      };
    }) as CodexSessionEntry[];
    const started = await startedCodexThreads(codexHome, state, holders, options);

    const incomplete = !certain ? "Codex's lock probe (lsof) couldn't say which threads are open"
      : immutable ? "Codex's state database opened only without its WAL" : undefined;
    return { entries: [...entries, ...started], complete: !incomplete, available: true, ...(incomplete ? { incomplete } : {}) };
  } catch (error) {
    // A torn read, a schema change in a future Codex, an unopenable file —
    // report incomplete so liveness logic never concludes a session is GONE on
    // the strength of a failed read. CONCH_DEBUG_CODEX surfaces it, because
    // this catch silently hid two separate bugs for hours.
    if (process.env.CONCH_DEBUG_CODEX) console.error("codex read failed:", error);
    return { entries: [], complete: false, available: false, incomplete: `Codex's databases couldn't be read (${(error as Error)?.message ?? error})` };
  }
}
