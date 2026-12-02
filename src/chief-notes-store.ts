import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHIEF_OF_STAFF } from "./agent-instructions.ts";
import { CHIEF_NOTES_HEADING, CHIEF_NOTES_INITIAL, chiefSessionDir, ensureChiefSession } from "./chief-session.ts";
import { CHIEF_NOTES_HISTORY_LIMIT, CHIEF_NOTES_NOTICE_MS, chiefNotesDiff, loadedChiefNotes, notesChangeSummary, validateChiefNotes } from "./chief-notes.ts";
import { NOTICE_BODY_MAX } from "./notice-wire.ts";

type Env = Readonly<Record<string, string | undefined>>;
export const chiefNotesPath = (env: Env = process.env) => join(chiefSessionDir(env), "NOTES.md");
export const chiefNotesHistoryDir = (env: Env = process.env) => join(chiefSessionDir(env), "..", "chief-notes-history");
const STATE = ".state.json";
const VERSION = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z(?:\.refused)?$/;

export interface NotesVersion { version: string; at: number; lines: number; refused: boolean }
export interface NotesEvent { version: string; at: number; refused: boolean }
interface NotesNotice extends NotesEvent { added: number; removed: number; flagged: boolean; cited: string[]; reason?: string; repair?: string }
interface StoredState { v: 1; observed: string; accepted: string; events: NotesEvent[]; queue: NotesNotice[]; lastNotice?: number }
const read = (path: string): string | null => { try { return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null; } catch { return null; } };
const lineCount = (text: string): number => text ? text.replace(/\n$/, "").split("\n").length : 0;

const REFUSALS = new Set([
  "notes exceed 12000 characters", "notes contain control or direction characters", "notes contain a message frame",
  "notes cannot import files", "notes cannot quote or impersonate the user's words",
  "notes must be list entries under Preferences or Context", "a cited item is not a verified inbox item",
  "each preference needs a verified item citation", "Context entries must be descriptions, not preferences or permissions",
]);
const REPAIRS = new Set(["managed instructions", "loaded notes", "notes history", "notes state", "chief hint", "chief launch files"]);

/** Reserve room for the review command even when many preferences were added at once. */
export function formatChiefNotesNotice(notice: NotesNotice): string {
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
      return [{ ...e, added: value.added as number, removed: value.removed as number, flagged: value.flagged, cited, ...(reason ? { reason } : {}), ...(repair ? { repair } : {}) }];
    });
    const lastNotice = typeof raw.lastNotice === "number" && Number.isFinite(raw.lastNotice) && raw.lastNotice >= 0 ? Math.min(now, raw.lastNotice) : undefined;
    return { v: 1, observed: raw.observed, accepted: raw.accepted, events, queue, ...(lastNotice !== undefined ? { lastNotice } : {}) };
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

/** Saves a snapshot, with an ISO name unique even when several changes arrive in one millisecond. */
export function archiveChiefNotes(text: string, now: number, env: Env = process.env, refused = false): string {
  const dir = chiefNotesHistoryDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const occupied = new Set(chiefNotesVersions(env).map((one) => one.version.replace(/\.refused$/, "")));
  let stamp = Math.floor(now);
  while (occupied.has(new Date(stamp).toISOString())) stamp++;
  const version = `${new Date(stamp).toISOString()}${refused ? ".refused" : ""}`;
  privateWrite(join(dir, `${version}.md`), text);
  return version;
}

export function pruneChiefNotesHistory(env: Env = process.env): void {
  const all = chiefNotesVersions(env);
  for (const item of all.slice(0, Math.max(0, all.length - CHIEF_NOTES_HISTORY_LIMIT))) {
    rmSync(join(chiefNotesHistoryDir(env), `${item.version}.md`), { force: true });
  }
}

/** A user-requested revert saves the current editable file first, even if the daemon is stopped. */
export function revertChiefNotes(version: string, env: Env = process.env, now = Date.now()): void {
  const target = readChiefNotesVersion(version, env);
  const path = chiefNotesPath(env);
  const current = read(path);
  if (current === null) throw new Error("the editable notes do not exist");
  if (current === target) return;
  archiveChiefNotes(current, now, env);
  privateWrite(path, target);
  pruneChiefNotesHistory(env);
}

/** Compare a stored version with the next snapshot, or the current editable file for the latest. */
export function diffChiefNotes(version: string | undefined, env: Env = process.env): { diff: string; after: string; version: string } {
  const versions = chiefNotesVersions(env);
  const chosen = version ?? versions.at(-1)?.version;
  if (!chosen) throw new Error("there are no notes versions yet");
  const index = versions.findIndex((one) => one.version === chosen);
  if (index < 0) throw new Error("no such notes version");
  const before = readChiefNotesVersion(chosen, env);
  const next = versions[index + 1]?.version;
  const after = next ? readChiefNotesVersion(next, env) : read(chiefNotesPath(env));
  if (after === null) throw new Error("the editable notes do not exist");
  return { diff: chiefNotesDiff(before, after, chosen, next ?? "current"), after, version: chosen };
}

export interface ChiefNotesStoreOptions {
  env?: Env;
  verified(): ReadonlySet<string>;
  now?(): number;
  log(line: string): void;
  notify(title: string, body: string): void;
  changed?(): void;
  schedule?(delay: number, task: () => void): () => void;
}

/**
 * The daemon owns the loaded copy, snapshots and state in memory, as InboxFile owns its file. File notifications can
 * coalesce, so one observed change is the transition between two reads. State/history on a restart have the same
 * same-user filesystem trust limit as the inbox; only citations verified again are loaded.
 */
export class ChiefNotesStore {
  readonly #options: ChiefNotesStoreOptions;
  readonly #env: Env;
  readonly #dir: string;
  readonly #history: string;
  readonly #statePath: string;
  readonly #expected = new Map<string, string>();
  #state: StoredState;
  #stateText = "";
  #cancel: (() => void) | undefined;
  #loaded = "";

  constructor(options: ChiefNotesStoreOptions) {
    this.#options = options;
    this.#env = options.env ?? process.env;
    this.#dir = chiefSessionDir(this.#env);
    this.#history = chiefNotesHistoryDir(this.#env);
    this.#statePath = join(this.#history, STATE);
    const oldCore = read(join(this.#dir, "CLAUDE.md"));
    ensureChiefSession(this.#env);
    mkdirSync(this.#history, { recursive: true, mode: 0o700 });
    for (const v of chiefNotesVersions(this.#env)) {
      const text = read(join(this.#history, `${v.version}.md`));
      if (text !== null) this.#expected.set(v.version, text);
    }
    const state = readState(read(this.#statePath), this.#now());
    this.#state = state ?? { v: 1, observed: CHIEF_NOTES_INITIAL, accepted: CHIEF_NOTES_INITIAL, events: [], queue: [] };
    // Before any accepted content is loaded after a restart, each citation must verify again.
    this.#loaded = validateChiefNotes(this.#state.accepted, options.verified()).ok ? this.#state.accepted : "";
    this.#stateText = read(this.#statePath) ?? "";
    if ((oldCore !== null || state) && oldCore !== CHIEF_OF_STAFF.claudeMd) this.#repairNotice("managed instructions");
    const oldLoaded = read(join(this.#dir, "NOTES.loaded.md"));
    if (state && oldLoaded !== loadedChiefNotes(state.accepted)) this.#repairNotice("loaded notes");
    privateWrite(join(this.#dir, "NOTES.loaded.md"), loadedChiefNotes(this.#loaded));
    this.#saveState();
    this.check();
  }

  get events(): readonly NotesEvent[] { return this.#state.events; }
  get loaded(): string { return this.#loaded; }
  #now(): number { return (this.#options.now ?? Date.now)(); }
  #saveState(): void {
    const next = JSON.stringify(this.#state) + "\n";
    if (this.#stateText === next && read(this.#statePath) === next) return;
    privateWrite(this.#statePath, next);
    this.#stateText = next;
  }
  #guardCopy(name: string, expected: string, label: string, startup = false): void {
    const path = join(this.#dir, name);
    const actual = read(path);
    if (actual === expected) return;
    privateWrite(path, expected);
    if (!startup || (actual !== null && actual !== CHIEF_NOTES_HEADING)) this.#repairNotice(label);
  }
  #repairNotice(label: string): void {
    this.#options.log(`chief: conch restored altered ${label}`);
    const at = this.#now();
    this.#state.queue.push({ version: new Date(at).toISOString(), at, refused: true, added: 0, removed: 0, flagged: true, cited: [], repair: label });
  }
  #archive(text: string, refused = false): string {
    const version = archiveChiefNotes(text, this.#now(), this.#env, refused);
    this.#expected.set(version, text);
    return version;
  }
  #prune(): void {
    const sorted = [...this.#expected.keys()].sort();
    for (const version of sorted.slice(0, Math.max(0, sorted.length - CHIEF_NOTES_HISTORY_LIMIT))) {
      rmSync(join(this.#history, `${version}.md`), { force: true });
      this.#expected.delete(version);
    }
  }

  /** Called on the shared directory watcher and on the panel's periodic backstop. */
  check(): void {
    const candidate = read(chiefNotesPath(this.#env));
    // `revert` is conch too: it snapshots the current editable text before replacing it. Only that one matching new
    // file is accepted; arbitrary files and modifications to older versions are never taken up.
    let revertedSnapshot: string | undefined;
    const diskVersions = chiefNotesVersions(this.#env);
    for (const version of diskVersions) {
      const text = read(join(this.#history, `${version.version}.md`));
      if (!this.#expected.has(version.version)) {
        if (!revertedSnapshot && candidate !== null && candidate !== this.#state.observed && text === this.#state.observed && !version.refused) {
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
      privateWrite(path, text);
      this.#repairNotice("notes history");
    }
    if (read(this.#statePath) !== this.#stateText) { this.#saveState(); this.#repairNotice("notes state"); }
    this.#guardCopy("CLAUDE.md", CHIEF_OF_STAFF.claudeMd, "managed instructions");
    this.#guardCopy("NOTES.loaded.md", loadedChiefNotes(this.#loaded), "loaded notes");
    const usable = validateChiefNotes(this.#state.accepted, this.#options.verified()).ok ? this.#state.accepted : "";
    if (usable !== this.#loaded) {
      this.#loaded = usable;
      privateWrite(join(this.#dir, "NOTES.loaded.md"), loadedChiefNotes(this.#loaded));
    }

    if (candidate !== null && candidate !== this.#state.observed) {
      const before = this.#state.observed;
      const version = revertedSnapshot ?? this.#archive(before);
      const checked = validateChiefNotes(candidate, this.#options.verified());
      if (!checked.ok) this.#archive(candidate, true);
      else { this.#state.accepted = candidate; this.#loaded = candidate; }
      this.#state.observed = candidate;
      const at = this.#now();
      const event: NotesEvent = { version, at, refused: !checked.ok };
      this.#state.events = [...this.#state.events, event].slice(-CHIEF_NOTES_HISTORY_LIMIT);
      const summary = notesChangeSummary(before, candidate);
      // An attacker controls the editable file and can invent an ID: notices may include only real, generated IDs.
      summary.cited = summary.cited.filter((id) => /^i-[a-f0-9]{8}$/.test(id) && this.#options.verified().has(id));
      this.#state.queue.push({ ...event, ...summary, ...(!checked.ok ? { reason: checked.reason } : {}) });
      this.#options.log(`chief notes: ${new Date(at).toISOString()} ${Buffer.byteLength(before)} → ${Buffer.byteLength(candidate)} bytes${checked.ok ? "" : " (refused)"}`);
      privateWrite(join(this.#dir, "NOTES.loaded.md"), loadedChiefNotes(this.#loaded));
      this.#prune();
      this.#options.changed?.();
    }
    this.#saveState();
    this.#sendOrSchedule();
  }

  #sendOrSchedule(): void {
    this.#cancel?.(); this.#cancel = undefined;
    const first = this.#state.queue[0];
    if (!first) return;
    const now = this.#now();
    const wait = this.#state.lastNotice === undefined ? 0 : Math.max(0, this.#state.lastNotice + CHIEF_NOTES_NOTICE_MS - now);
    if (wait) {
      const schedule = this.#options.schedule ?? ((ms: number, task: () => void) => { const t = setTimeout(task, ms); t.unref?.(); return () => clearTimeout(t); });
      this.#cancel = schedule(wait, () => this.#sendOrSchedule());
      return;
    }
    this.#state.queue.shift();
    this.#state.lastNotice = now;
    this.#saveState();
    const body = formatChiefNotesNotice(first);
    this.#options.notify(first.repair ? "The chief's managed files were restored" : "The chief of staff updated its notes", body);
    this.#sendOrSchedule();
  }

  reportTampering(label: "chief hint" | "managed instructions" | "chief launch files"): void {
    this.#repairNotice(label);
    this.#saveState();
    this.#sendOrSchedule();
  }

  stop(): void { this.#cancel?.(); this.#cancel = undefined; }
}
