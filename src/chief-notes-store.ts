import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CHIEF_OF_STAFF } from "./agent-instructions.ts";
import { CHIEF_NOTES_HEADING, CHIEF_NOTES_INITIAL, chiefParentInstructions, chiefSessionDir, conchWroteCore, ensureChiefSession, entryKind, moveAside, sha256, sweepChiefFolder } from "./chief-session.ts";
import { CHIEF_NOTES_HISTORY_LIMIT, CHIEF_NOTES_NOTICE_MS, chiefNotesDiff, loadedChiefNotes, NOTES_REFUSALS, notesChangeSummary, validateChiefNotes } from "./chief-notes.ts";
import { NOTICE_BODY_MAX } from "./notice-wire.ts";

type Env = Readonly<Record<string, string | undefined>>;
export const chiefNotesPath = (env: Env = process.env) => join(chiefSessionDir(env), "NOTES.md");
export const chiefNotesHistoryDir = (env: Env = process.env) => join(chiefSessionDir(env), "..", "chief-notes-history");
const STATE = ".state.json";
const VERSION = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z(?:\.refused)?$/;

export interface NotesVersion { version: string; at: number; lines: number; refused: boolean }
export interface NotesEvent { version: string; at: number; refused: boolean }
/** A notice waiting to be told. `start`: NOTES.md as loaded when conch started, and whether it `differs` from history's newest. */
interface NotesNotice extends NotesEvent { added: number; removed: number; flagged: boolean; cited: string[]; reason?: string; repair?: string; start?: true; differs?: boolean }

/** What a notice tells, as a structure: its words (`formatChiefNotesNotice`) are made from this. */
export type ChiefNotesNoticeInfo =
  | { kind: "change"; version: string; refused: boolean; flagged: boolean; added: number; removed: number; cited: string[]; reason?: string }
  | { kind: "loaded"; version: string; refused: boolean; differs: boolean; flagged: boolean; reason?: string }
  | { kind: "repair"; repair: string }
  | { kind: "batch"; count: number; flagged: number; refused: number; repairs: number }
  | { kind: "failure"; reason: string }
  | { kind: "parent"; path: string };

function noticeInfo(notice: NotesNotice): ChiefNotesNoticeInfo {
  if (notice.repair) return { kind: "repair", repair: notice.repair };
  if (notice.start) return { kind: "loaded", version: notice.version, refused: notice.refused, differs: notice.differs === true, flagged: notice.flagged, ...(notice.reason ? { reason: notice.reason } : {}) };
  return { kind: "change", version: notice.version, refused: notice.refused, flagged: notice.flagged, added: notice.added, removed: notice.removed, cited: notice.cited, ...(notice.reason ? { reason: notice.reason } : {}) };
}

function batchInfo(notices: readonly NotesNotice[]): Extract<ChiefNotesNoticeInfo, { kind: "batch" }> {
  return {
    kind: "batch", count: notices.length,
    flagged: notices.filter((notice) => !notice.repair && !notice.refused && notice.flagged).length,
    refused: notices.filter((notice) => !notice.repair && notice.refused).length,
    repairs: notices.filter((notice) => notice.repair).length,
  };
}
/**
 * `lastNotice`: when routine changes were last told. `urgentSent`: when each of the last minute's urgent notices went.
 * `noticed`: each version an urgent notice named, and when, so it isn't pruned before the user could look.
 */
interface StoredState {
  v: 1; observed: string; accepted: string; events: NotesEvent[]; queue: NotesNotice[]; lastNotice?: number;
  urgentSent?: number[]; noticed?: Array<{ version: string; at: number }>;
  /** sha256 of the core and of the loaded copy conch last wrote, so what it wrote itself is never reported as altered. */
  core?: string; loadedSha?: string;
}
/** Urgent notices (a flagged change, a refusal, a repair) sent at once, this many a minute; more are told as one. */
const URGENT_PER_MINUTE = 3;
/** How long a version a notice named is kept, past the history's limit if need be. */
const NOTICED_KEPT_MS = 7 * 24 * 60 * 60_000;
const urgent = (notice: NotesNotice) => notice.refused || notice.flagged || notice.repair !== undefined;
const read = (path: string): string | null => { try { return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null; } catch { return null; } };
const lineCount = (text: string): number => text ? text.replace(/\n$/, "").split("\n").length : 0;

const REFUSALS = NOTES_REFUSALS;
const REPAIRS = new Set(["managed instructions", "loaded notes", "notes history", "notes state", "chief hint", "chief launch files", "foreign files", "chief folder"]);

/** Reserve room for the review command even when many preferences were added at once. */
export function formatChiefNotesNotice(notice: NotesNotice): string {
  if (notice.start) {
    const head = notice.refused ? `Refused at start: ${notice.reason ?? "notes failed validation"}. ` : "";
    return `${head}conch loaded the chief's notes as it started: ${notice.differs ? "they differ from" : "the same as"} the last version it recorded. Review: conch chief notes diff ${notice.version}`;
  }
  if (notice.repair === "foreign files") return "conch moved files Claude Code could load out of the chief of staff's folder; they are kept in chief-notes-history/foreign.";
  if (notice.repair === "chief folder") return "The chief of staff's folder wasn't a real folder; conch moved it aside to chief-notes-history/foreign and made a new one.";
  if (notice.repair) return `conch restored ${notice.repair} after it was changed.`;
  const head = `${notice.refused ? `Refused: ${notice.reason ?? "notes failed validation"}. ` : ""}${notice.added} lines added, ${notice.removed} removed.${notice.flagged ? " Touches routing or permissions." : ""}`;
  const tail = `Review: conch chief notes diff ${notice.version}`;
  const budget = NOTICE_BODY_MAX - head.length - tail.length - 2;
  let cited = "";
  for (const [index, id] of notice.cited.entries()) {
    const next = `${cited ? `${cited}, ` : "Cites "}item ${id}`;
    const left = notice.cited.length - index - 1;
    const omission = left ? ` (+${left} more)` : "";
    if (next.length + omission.length + 1 > budget) break;
    cited = next;
  }
  if (cited) {
    const count = (cited.match(/item /g) ?? []).length;
    if (count < notice.cited.length) cited += ` (+${notice.cited.length - count} more)`;
    cited += ".";
  }
  return [head, cited, tail].filter(Boolean).join(" ");
}
function noticeTitle(notice: NotesNotice): string {
  return notice.repair ? "The chief's managed files were restored" : notice.refused ? "conch refused a change to the chief's notes" : "The chief of staff updated its notes";
}

/** Several notices as one: how many, what is among them, and where to look. */
export function formatChiefNotesNotices(notices: readonly NotesNotice[]): string {
  const repairs = notices.filter((notice) => notice.repair).length;
  const refused = notices.filter((notice) => !notice.repair && notice.refused).length;
  const flagged = notices.filter((notice) => !notice.repair && !notice.refused && notice.flagged).length;
  const among = [
    flagged ? `${flagged} flagged change${flagged === 1 ? "" : "s"} touching routing or permissions` : "",
    refused ? `${refused} refused change${refused === 1 ? "" : "s"}` : "",
    repairs ? `${repairs} restored file${repairs === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return `${notices.length} updates to the chief of staff's notes${among.length ? `, including ${among.join(", ")}` : ""}. Review: conch chief notes history`;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function readState(text: string | null, now: number): StoredState | undefined {
  try {
    const raw: unknown = JSON.parse(text ?? "null");
    if (!record(raw) || raw.v !== 1 || typeof raw.observed !== "string" || typeof raw.accepted !== "string"
        || !Array.isArray(raw.events) || !Array.isArray(raw.queue)) return undefined;
    const event = (value: unknown): NotesEvent | null => {
      if (!record(value) || typeof value.version !== "string" || !VERSION.test(value.version)
          || typeof value.at !== "number" || !Number.isFinite(value.at) || value.at < 0 || typeof value.refused !== "boolean") return null;
      return { version: value.version, at: Math.min(now, value.at), refused: value.refused };
    };
    const events = raw.events.flatMap((value) => { const e = event(value); return e ? [e] : []; }).slice(-CHIEF_NOTES_HISTORY_LIMIT);
    const queue: NotesNotice[] = raw.queue.flatMap((value) => {
      const e = event(value);
      if (!e || !record(value) || !Number.isSafeInteger(value.added) || !Number.isSafeInteger(value.removed)
          || (value.added as number) < 0 || (value.removed as number) < 0 || typeof value.flagged !== "boolean" || !Array.isArray(value.cited)) return [];
      const cited = value.cited.filter((id): id is string => typeof id === "string" && /^i-[a-f0-9]{8}$/.test(id)).slice(0, 20);
      const reason = typeof value.reason === "string" && REFUSALS.has(value.reason) ? value.reason : undefined;
      const repair = typeof value.repair === "string" && REPAIRS.has(value.repair) ? value.repair : undefined;
      return [{ ...e, added: value.added as number, removed: value.removed as number, flagged: value.flagged, cited, ...(reason ? { reason } : {}), ...(repair ? { repair } : {}),
        ...(value.start === true ? { start: true as const, differs: value.differs === true } : {}) }];
    });
    const lastNotice = typeof raw.lastNotice === "number" && Number.isFinite(raw.lastNotice) && raw.lastNotice >= 0 ? Math.min(now, raw.lastNotice) : undefined;
    const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= now;
    const urgentSent = Array.isArray(raw.urgentSent) ? raw.urgentSent.filter(time).slice(-URGENT_PER_MINUTE) : [];
    const noticed = Array.isArray(raw.noticed) ? raw.noticed.flatMap((one) => record(one) && typeof one.version === "string" && VERSION.test(one.version) && time(one.at)
      ? [{ version: one.version, at: one.at }] : []).slice(-CHIEF_NOTES_HISTORY_LIMIT) : [];
    const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
    const core = hash(raw.core), loadedSha = hash(raw.loadedSha);
    return { v: 1, observed: raw.observed, accepted: raw.accepted, events, queue, ...(lastNotice !== undefined ? { lastNotice } : {}),
      ...(urgentSent.length ? { urgentSent } : {}), ...(noticed.length ? { noticed } : {}), ...(core ? { core } : {}), ...(loadedSha ? { loadedSha } : {}) };
  } catch { return undefined; }
}

/** Atomic, private replacement also replaces a symlink itself, never its destination. */
function privateWrite(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { writeFileSync(temp, text, { flag: "wx", mode: 0o600 }); renameSync(temp, path); chmodSync(path, 0o600); }
  finally { rmSync(temp, { force: true }); }
}

export function chiefNotesVersions(env: Env = process.env): NotesVersion[] {
  const dir = chiefNotesHistoryDir(env);
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap((name) => {
    if (!name.endsWith(".md")) return [];
    const version = name.slice(0, -3);
    if (!VERSION.test(version)) return [];
    const text = read(join(dir, name));
    const at = Date.parse(version.replace(/\.refused$/, ""));
    return text === null || !Number.isFinite(at) ? [] : [{ version, at, lines: lineCount(text), refused: version.endsWith(".refused") }];
  }).sort((a, b) => a.version.localeCompare(b.version));
}

export function readChiefNotesVersion(version: string, env: Env = process.env): string {
  if (!VERSION.test(version)) throw new Error("that is not a notes version");
  const text = read(join(chiefNotesHistoryDir(env), `${version}.md`));
  if (text === null) throw new Error("no such notes version");
  return text;
}

/** The sha256 of every refused version's text: the same text under any other name is refused too. */
export function refusedNotesContents(env: Env = process.env): Set<string> {
  return new Set(chiefNotesVersions(env).filter((one) => one.refused).flatMap((one) => {
    const text = read(join(chiefNotesHistoryDir(env), `${one.version}.md`));
    return text === null ? [] : [sha256(text)];
  }));
}

/**
 * Saves a snapshot, with an ISO name unique even when several changes arrive in one millisecond. `refused` marks it;
 * left out, it is marked when its text is a refused version's (`refusedNotesContents`), so no copy of refused text is a
 * plain version that `revert` would put back.
 */
export function archiveChiefNotes(text: string, now: number, env: Env = process.env, refused?: boolean): string {
  const dir = chiefNotesHistoryDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  refused ??= refusedNotesContents(env).has(sha256(text));
  const occupied = new Set(chiefNotesVersions(env).map((one) => one.version.replace(/\.refused$/, "")));
  let stamp = Math.floor(now);
  while (occupied.has(new Date(stamp).toISOString())) stamp++;
  const version = `${new Date(stamp).toISOString()}${refused ? ".refused" : ""}`;
  privateWrite(join(dir, `${version}.md`), text);
  return version;
}

/** A user-requested revert saves the current editable file first, even if the daemon is stopped. */
export function revertChiefNotes(version: string, env: Env = process.env, now = Date.now()): void {
  const target = readChiefNotesVersion(version, env);
  if (version.endsWith(".refused") || refusedNotesContents(env).has(sha256(target))) throw new Error("that version's text was refused, so conch won't put it back");
  const path = chiefNotesPath(env);
  const current = read(path);
  if (current === null) throw new Error("the editable notes do not exist");
  if (current === target) return;
  archiveChiefNotes(current, now, env);
  // Over a link, never through it.
  privateWrite(path, target);
}

/** Compare a stored version with the next snapshot, or the current editable file for the latest. */
export function diffChiefNotes(version: string | undefined, env: Env = process.env): { diff: string; after: string; version: string; next?: string } {
  const versions = chiefNotesVersions(env);
  const chosen = version ?? versions.at(-1)?.version;
  if (!chosen) throw new Error("there are no notes versions yet");
  const index = versions.findIndex((one) => one.version === chosen);
  if (index < 0) throw new Error("no such notes version");
  const before = readChiefNotesVersion(chosen, env);
  const next = versions[index + 1]?.version;
  const after = next ? readChiefNotesVersion(next, env) : read(chiefNotesPath(env));
  if (after === null) throw new Error("the editable notes do not exist");
  return { diff: chiefNotesDiff(before, after, chosen, next ?? "current"), after, version: chosen, ...(next ? { next } : {}) };
}

export interface ChiefNotesStoreOptions {
  env?: Env;
  verified(): ReadonlySet<string>;
  /**
   * Items conch can't verify yet (the inbox's `unverified`: after a restart, before the chief's transcript can be read).
   * A note already accepted that cites one stays loaded until verification can say; a new citation of one is refused.
   */
  pending?(): ReadonlySet<string>;
  now?(): number;
  log(line: string): void;
  /** A notice for the user: its title and words, and what it tells as a structure (the daemon needs only the words). */
  notify(title: string, body: string, info: ChiefNotesNoticeInfo): void;
  changed?(): void;
  schedule?(delay: number, task: () => void): () => void;
}

/**
 * The daemon owns the loaded copy, snapshots and state in memory, as InboxFile owns its file. File notifications can
 * coalesce, so one observed change is the transition between two reads.
 *
 * It fails closed. Nothing it meets on disk (a folder or a link where a file should be, a file it can't write) escapes
 * to the daemon: whatever isn't a regular file at a path it guards is moved aside, kept, and reported, and a check that
 * still can't do its job is a `failure`, said to the user once, under which conch starts no chief (`launchBlocker`).
 *
 * Every text conch accepts is a version in the history (outside the chief's folder), so the newest is what it last
 * loaded. On a start, NOTES.md goes through the accept path against that version, never against the state file (which
 * keeps only the notices, what was told, and the hashes of what conch wrote): validated, saved as a version when it
 * differs, and told either way, flagged when it differs. Only citations the history's version made may wait for
 * verification.
 */
export class ChiefNotesStore {
  readonly #options: ChiefNotesStoreOptions;
  readonly #env: Env;
  readonly #dir: string;
  readonly #history: string;
  readonly #statePath: string;
  readonly #expected = new Map<string, string>();
  #state: StoredState = { v: 1, observed: CHIEF_NOTES_INITIAL, accepted: "", events: [], queue: [] };
  #stateText = "";
  #cancel: (() => void) | undefined;
  #loaded = "";
  /** The history's newest accepted version when this store was built: what a start compares NOTES.md with. */
  #reference: string | undefined;
  /** Until the first check has looked at NOTES.md after this store was built. */
  #startup = true;
  /** What the guarded paths were at the last full check (each one's inode, size, times and mode), and when that was. */
  #print: string | undefined;
  #printedAt = 0;
  /** Why the last check couldn't do its job, while it can't. */
  #failure: string | undefined;
  readonly #said = new Set<string>();

  constructor(options: ChiefNotesStoreOptions) {
    this.#options = options;
    this.#env = options.env ?? process.env;
    this.#dir = chiefSessionDir(this.#env);
    this.#history = chiefNotesHistoryDir(this.#env);
    this.#statePath = join(this.#history, STATE);
    try {
      this.#realHistory();
      // What ensureChiefSession would move aside, said here: the daemon hears its own reports only once this is built.
      const folder = entryKind(this.#dir);
      if (folder !== "dir" && folder !== "none") { moveAside(this.#dir, this.#env, this.#now()); this.#repairNotice("chief folder"); }
      if (folder === "dir" && sweepChiefFolder(this.#env, this.#now()).length) this.#repairNotice("foreign files");
      const oldCore = read(join(this.#dir, "CLAUDE.md"));
      ensureChiefSession(this.#env);
      for (const v of chiefNotesVersions(this.#env)) {
        const text = read(join(this.#history, `${v.version}.md`));
        if (text !== null) this.#expected.set(v.version, text);
      }
      const hint = readState(read(this.#statePath), this.#now());
      // The notices, what was told and what conch wrote come back from the state; what was loaded never does.
      if (hint) this.#state = { ...hint, observed: CHIEF_NOTES_INITIAL, accepted: "" };
      this.#reference = [...this.#expected.keys()].filter((version) => !version.endsWith(".refused")).sort().at(-1);
      if (this.#reference) this.#state.observed = this.#expected.get(this.#reference)!;
      this.#stateText = read(this.#statePath) ?? "";
      // Only what conch never wrote is reported: an older core of conch's (a release changed it) is put right silently.
      if (oldCore !== null && !conchWroteCore(oldCore, hint?.core)) this.#repairNotice("managed instructions");
      this.#state.core = sha256(CHIEF_OF_STAFF.claudeMd);
      // Compared with the copy conch last wrote, not with what it would write now: notes it couldn't load then aren't a change.
      const oldLoaded = read(join(this.#dir, "NOTES.loaded.md"));
      if (hint?.loadedSha && (oldLoaded === null || sha256(oldLoaded) !== hint.loadedSha)) this.#repairNotice("loaded notes");
      this.#writeLoaded();
      this.#saveState();
    } catch (error) {
      this.#fail(error);
    }
    this.check();
  }

  get events(): readonly NotesEvent[] { return this.#state.events; }
  get loaded(): string { return this.#loaded; }
  /** Why conch can't check the chief's files now, or undefined. */
  get failure(): string | undefined { return this.#failure; }

  /**
   * Why conch won't launch the chief now, in words for the user, or undefined: its files couldn't be checked, or an
   * instruction file sits in a folder above its own (chief-session.ts `chiefParentInstructions`).
   */
  launchBlocker(): string | undefined {
    if (this.#failure) return `conch couldn't check the chief of staff's files (${this.#failure}), so it won't start the chief until it can.`;
    const parent = chiefParentInstructions(this.#env)[0];
    if (parent) return `There is a ${basename(parent)} in ${dirname(parent)}, which Claude Code can load into a session in the chief of staff's folder. conch won't start the chief while it is there: move it elsewhere (conch didn't write it), then start the chief again.`;
  }

  #now(): number { return (this.#options.now ?? Date.now)(); }
  /** The history folder is a real folder, never a link or a file: anything else there is moved out of the way. */
  #realHistory(): void {
    const kind = entryKind(this.#history);
    if (kind !== "dir" && kind !== "none") renameSync(this.#history, `${this.#history}.moved-${this.#now()}`);
    mkdirSync(this.#history, { recursive: true, mode: 0o700 });
  }
  /** Writes a file conch guards, first moving aside anything at its path that isn't a regular file; callers report it. */
  #write(path: string, text: string): void {
    const kind = entryKind(path);
    if (kind === "dir" || kind === "other") {
      const kept = moveAside(path, this.#env, this.#now());
      this.#options.log(`chief: conch moved what was at ${path} (not a file) to ${kept}`);
    }
    privateWrite(path, text);
  }
  /** The loaded copy as this store holds it, and its hash in the state. */
  #writeLoaded(): void {
    const text = loadedChiefNotes(this.#loaded);
    this.#write(join(this.#dir, "NOTES.loaded.md"), text);
    this.#state.loadedSha = sha256(text);
  }
  /** Items not verified yet, of those the accepted notes (or history's newest) cite: theirs may wait; no other may. */
  #pending(): ReadonlySet<string> {
    const pending = this.#options.pending?.() ?? new Set<string>();
    const accepted = this.#state.accepted || this.#state.observed;
    return new Set([...accepted.matchAll(/\(item (i-[A-Za-z0-9_-]+)\)$/gm)].map((match) => match[1]!).filter((id) => pending.has(id)));
  }
  #saveState(): void {
    const next = JSON.stringify(this.#state) + "\n";
    if (this.#stateText === next && read(this.#statePath) === next) return;
    this.#write(this.#statePath, next);
    this.#stateText = next;
  }
  #guardCopy(name: string, expected: string, label: string, startup = false): void {
    const path = join(this.#dir, name);
    const actual = read(path);
    if (actual === expected) return;
    this.#write(path, expected);
    if (!startup || (actual !== null && actual !== CHIEF_NOTES_HEADING)) this.#repairNotice(label);
  }
  #repairNotice(label: string): void {
    this.#options.log(`chief: conch restored altered ${label}`);
    const at = this.#now();
    this.#state.queue.push({ version: new Date(at).toISOString(), at, refused: true, added: 0, removed: 0, flagged: true, cited: [], repair: label });
  }
  /** Said once per reason, at once: a check that can't do its job must not wait behind ten-minute notices. */
  #fail(error: unknown): void {
    // By what failed where, not the message: one names a temporary file, and each would be a reason of its own.
    const failed = error as NodeJS.ErrnoException;
    const reason = (failed?.code && failed.path ? `${failed.code} on ${failed.syscall ?? "a file"} in ${dirname(failed.path)}`
      : error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 160);
    this.#options.log(`chief notes: couldn't check the chief of staff's files: ${reason}`);
    if (this.#failure !== reason) {
      this.#options.notify("conch can't check the chief of staff's files",
        `${reason}. Its instructions can't be verified, so conch won't start the chief, and one already running may not have what conch gave it.`.slice(0, NOTICE_BODY_MAX),
        { kind: "failure", reason });
    }
    this.#failure = reason;
  }
  #archive(text: string, refused?: boolean): string {
    const version = archiveChiefNotes(text, this.#now(), this.#env, refused);
    this.#expected.set(version, text);
    return version;
  }
  /** Oldest first, down to the limit, never a version a queued or recent urgent notice names: the user may yet look at it. */
  #prune(): void {
    const now = this.#now();
    const named = new Set([...this.#state.queue.filter(urgent).map((notice) => notice.version),
      ...(this.#state.noticed ?? []).filter((one) => one.at > now - NOTICED_KEPT_MS).map((one) => one.version)]);
    let over = this.#expected.size - CHIEF_NOTES_HISTORY_LIMIT;
    for (const version of [...this.#expected.keys()].sort()) {
      if (over <= 0) break;
      if (named.has(version)) continue;
      rmSync(join(this.#history, `${version}.md`), { force: true });
      this.#expected.delete(version);
      over -= 1;
    }
  }

  /**
   * What the guarded paths are, by `lstat` alone: the chief's folder and the history (each entry), and the instruction
   * files above the chief's folder. A check reads files only when this changed, or a minute has passed.
   */
  #fingerprint(): string {
    const stamp = (path: string) => { try { const s = lstatSync(path); return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`; } catch { return "-"; } };
    const parts: string[] = [];
    for (const dir of [this.#dir, this.#history]) {
      let names: string[] = [];
      try { names = readdirSync(dir).sort(); } catch {}
      parts.push(`${dir}=${stamp(dir)}`, ...names.map((name) => `${name}=${stamp(join(dir, name))}`));
    }
    const config = dirname(this.#dir);
    for (const folder of [config, dirname(config)]) for (const name of ["CLAUDE.md", "CLAUDE.local.md"]) parts.push(stamp(join(folder, name)));
    return parts.join("\n");
  }

  /** Called on the shared directory watcher and on the panel's periodic backstop. Never throws. */
  check(): void {
    try {
      // Nothing it guards changed, and it looked within the minute: only what can change without a file (a citation
      // verified or refuted since) is looked at again.
      if (!this.#startup && this.#print !== undefined && this.#now() - this.#printedAt < 60_000 && this.#fingerprint() === this.#print) {
        this.#revalidate();
      } else {
        this.#check();
        this.#print = this.#fingerprint();
        this.#printedAt = this.#now();
      }
      this.#failure = undefined;
    } catch (error) {
      this.#fail(error);
    }
    try { this.#saveState(); this.#sendOrSchedule(); } catch (error) { this.#fail(error); }
  }

  /** A citation conch can't verify yet keeps the notes loaded until it can (`pending`); one it refutes unloads them. */
  #revalidate(): void {
    const usable = validateChiefNotes(this.#state.accepted, this.#options.verified(), this.#pending()).ok ? this.#state.accepted : "";
    if (usable !== this.#loaded) {
      this.#loaded = usable;
      this.#writeLoaded();
    }
  }

  #check(): void {
    this.#realHistory();
    // What Claude Code would load from the chief's folder besides conch's files, and anything not a file where conch's are.
    const moved = sweepChiefFolder(this.#env, this.#now());
    if (moved.length) {
      this.#options.log(`chief: conch moved ${moved.join(", ")} out of the chief's folder`);
      this.#repairNotice("foreign files");
    }
    // Instruction files above the chief's folder: the user's, so said, not moved; the chief isn't started while there.
    const parents = chiefParentInstructions(this.#env);
    for (const path of parents) {
      if (this.#said.has(path)) continue;
      this.#said.add(path);
      this.#options.notify("An instruction file sits above the chief's folder",
        `${path} could be loaded into the chief of staff. conch won't start the chief while it is there; move it elsewhere.`.slice(0, NOTICE_BODY_MAX),
        { kind: "parent", path });
    }
    for (const path of this.#said) if (!parents.includes(path)) this.#said.delete(path);
    const candidate = read(chiefNotesPath(this.#env));
    // `revert` is conch too: it snapshots the current editable text before replacing it. Only that one matching new
    // file is accepted; arbitrary files and modifications to older versions are never taken up.
    let revertedSnapshot: string | undefined;
    const diskVersions = chiefNotesVersions(this.#env);
    for (const version of diskVersions) {
      const text = read(join(this.#history, `${version.version}.md`));
      if (!this.#expected.has(version.version)) {
        if (!revertedSnapshot && candidate !== null && candidate !== this.#state.observed && text === this.#state.observed) {
          this.#expected.set(version.version, text);
          revertedSnapshot = version.version;
        } else {
          rmSync(join(this.#history, `${version.version}.md`), { force: true });
          this.#repairNotice("notes history");
        }
      }
    }
    const eligiblePruned = revertedSnapshot ? new Set([...this.#expected.keys()].sort().slice(0, Math.max(0, this.#expected.size - CHIEF_NOTES_HISTORY_LIMIT))) : new Set<string>();
    for (const [version, text] of this.#expected) {
      const path = join(this.#history, `${version}.md`);
      if (read(path) === text) { try { if ((lstatSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600); } catch {} continue; }
      if (eligiblePruned.has(version) && read(path) === null) { this.#expected.delete(version); continue; }
      this.#write(path, text);
      this.#repairNotice("notes history");
    }
    if (read(this.#statePath) !== this.#stateText) { this.#saveState(); this.#repairNotice("notes state"); }
    this.#guardCopy("CLAUDE.md", CHIEF_OF_STAFF.claudeMd, "managed instructions");
    this.#guardCopy("NOTES.loaded.md", loadedChiefNotes(this.#loaded), "loaded notes");
    this.#revalidate();
    const startup = this.#startup && candidate !== null;
    if (startup) this.#startup = false;
    if (candidate !== null && (candidate !== this.#state.observed || startup)) this.#take(candidate, startup, revertedSnapshot);
  }

  /** The newest version holding this text: any (`plain` false), or only an accepted one. */
  #versionOf(text: string, plain: boolean): string | undefined {
    return [...this.#expected].filter(([version, held]) => held === text && (!plain || !version.endsWith(".refused"))).map(([version]) => version).sort().at(-1);
  }

  /**
   * The accept path, for a change and for NOTES.md as a start finds it: validated; accepted text saved as a version
   * (so history's newest is what is loaded), refused text as a refused one; and a notice. A start's notice says whether
   * NOTES.md differs from history's newest, and is flagged when it does.
   */
  #take(candidate: string, startup: boolean, revertedSnapshot: string | undefined): void {
    const before = this.#state.observed;
    const differs = candidate !== before;
    const checked = validateChiefNotes(candidate, this.#options.verified(), this.#pending());
    // A first run: conch's own initial notes and nothing recorded yet. Nothing to tell.
    if (startup && !differs && this.#reference === undefined) {
      if (checked.ok) { this.#state.accepted = candidate; this.#loaded = candidate; this.#writeLoaded(); }
      return;
    }
    // The version this starts from: history's own copy (conch recorded it), else saved now.
    const version = revertedSnapshot ?? this.#versionOf(before, false) ?? this.#archive(before);
    if (checked.ok) {
      this.#state.accepted = candidate;
      this.#loaded = candidate;
      if (!this.#versionOf(candidate, true)) this.#archive(candidate, false);
    } else if (![...this.#expected].some(([held, text]) => text === candidate && held.endsWith(".refused"))) {
      this.#archive(candidate, true);
    }
    this.#state.observed = candidate;
    const at = this.#now();
    const summary = notesChangeSummary(before, candidate);
    // An attacker controls the editable file and can invent an ID: notices may include only real, generated IDs.
    summary.cited = summary.cited.filter((id) => /^i-[a-f0-9]{8}$/.test(id) && this.#options.verified().has(id));
    const event: NotesEvent = { version, at, refused: !checked.ok };
    if (differs || !checked.ok) this.#state.events = [...this.#state.events, event].slice(-CHIEF_NOTES_HISTORY_LIMIT);
    this.#state.queue.push({ ...event, ...summary, ...(startup ? { start: true as const, differs, flagged: summary.flagged || differs } : {}),
      ...(!checked.ok ? { reason: checked.reason } : {}) });
    this.#options.log(`chief notes: ${startup ? "at start, " : ""}${new Date(at).toISOString()} ${Buffer.byteLength(before)} → ${Buffer.byteLength(candidate)} bytes${checked.ok ? "" : " (refused)"}`);
    this.#writeLoaded();
    this.#prune();
    this.#options.changed?.();
  }

  /**
   * Urgent notices (a flagged change, a refusal, a repair) go at once, `URGENT_PER_MINUTE` a minute; more than that in a
   * minute are told as one, which says what is among them. Routine changes are told together, at most every ten minutes.
   */
  #sendOrSchedule(): void {
    this.#cancel?.(); this.#cancel = undefined;
    const now = this.#now();
    const sent = (this.#state.urgentSent ?? []).filter((at) => at > now - 60_000 && at <= now);
    const out: Array<{ title: string; body: string; info: ChiefNotesNoticeInfo; versions: string[]; urgent?: true }> = [];
    const pending = this.#state.queue.filter(urgent);
    const slots = URGENT_PER_MINUTE - sent.length;
    if (pending.length && slots > 0) {
      const one = pending.length <= slots ? pending : pending.slice(0, slots - 1);
      for (const notice of one) out.push({ title: noticeTitle(notice), body: formatChiefNotesNotice(notice), info: noticeInfo(notice), versions: [notice.version], urgent: true });
      const rest = pending.slice(one.length);
      if (rest.length) out.push({ title: "The chief of staff's notes need a look", body: formatChiefNotesNotices(rest), info: batchInfo(rest), versions: rest.map((notice) => notice.version), urgent: true });
      for (const _ of out) sent.push(now);
      this.#state.queue = this.#state.queue.filter((notice) => !urgent(notice));
    }
    const routine = this.#state.queue.filter((notice) => !urgent(notice));
    const due = this.#state.lastNotice === undefined ? now : this.#state.lastNotice + CHIEF_NOTES_NOTICE_MS;
    if (routine.length && now >= due) {
      out.push(routine.length === 1
        ? { title: noticeTitle(routine[0]!), body: formatChiefNotesNotice(routine[0]!), info: noticeInfo(routine[0]!), versions: [routine[0]!.version] }
        : { title: "The chief of staff updated its notes", body: formatChiefNotesNotices(routine), info: batchInfo(routine), versions: routine.map((notice) => notice.version) });
      this.#state.queue = this.#state.queue.filter(urgent);
      this.#state.lastNotice = now;
    }
    this.#state.urgentSent = sent.slice(-URGENT_PER_MINUTE);
    if (out.length) {
      this.#state.noticed = [...(this.#state.noticed ?? []), ...out.flatMap((one) => one.urgent ? one.versions.map((version) => ({ version, at: now })) : [])]
        .slice(-CHIEF_NOTES_HISTORY_LIMIT);
      this.#saveState();
      for (const one of out) this.#options.notify(one.title, one.body, one.info);
    }
    const waits = [
      this.#state.queue.some(urgent) ? Math.max(1, (sent[0] ?? now) + 60_000 - now) : Infinity,
      this.#state.queue.some((notice) => !urgent(notice)) ? Math.max(1, (this.#state.lastNotice ?? now) + CHIEF_NOTES_NOTICE_MS - now) : Infinity,
    ];
    const wait = Math.min(...waits);
    if (wait === Infinity) return;
    const schedule = this.#options.schedule ?? ((ms: number, task: () => void) => { const t = setTimeout(task, ms); t.unref?.(); return () => clearTimeout(t); });
    this.#cancel = schedule(wait, () => { this.#sendOrSchedule(); this.#saveState(); });
  }

  reportTampering(label: "chief hint" | "managed instructions" | "chief launch files" | "foreign files" | "chief folder"): void {
    this.#repairNotice(label);
    this.#saveState();
    this.#sendOrSchedule();
  }

  stop(): void { this.#cancel?.(); this.#cancel = undefined; }
}
