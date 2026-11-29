import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requestOfDaemon } from "./agent-close.ts";
import { promptDigest } from "./delivery-evidence.ts";
import { conchHome } from "./home.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * The chief of staff's inbox: what Tyler said to the one session he talks to, each thing filed with who has it now.
 *
 * 2026-11-29, Tyler: "i talk to one conch agent and it knows all the teams and who's working on what and then routes my
 * exact messages to the right team lead". Exact means the chief never retypes them: the daemon files his words here as
 * they arrive, and a route names an item, never text. So this file, held by the daemon, is what makes a routed message
 * his. Three rules follow from that, and this module is where they live:
 *
 * - An item is made only from Tyler's own input to the chief session (`captureVerdict`): his voice, the Mac's or the
 *   phone's composer, or his keyboard. Whatever conch or an agent typed there is never filed, wrapped or not.
 * - The daemon's memory is the inbox. The file is its copy, kept outside the chief's working folder, and one changed
 *   by anyone else is said and ignored, never read back (`InboxFile`).
 * - What an agent is shown of an item says whether it was routed to that agent (`showItem`), so his words copied into
 *   a page or a message somewhere else are not his asking again.
 */

/** Where Tyler's words came in. */
export type ItemSource = "voice" | "composer" | "phone" | "terminal";
export type ItemStatus = "new" | "routed" | "working" | "needs-you" | "done" | "dropped";

/** One delivery of an item to a session: the journal the apps draw "from Tyler" from. Never the words. */
export interface ItemDelivery { to: string; at: number; digest: string; takenBack?: number }

export interface InboxItem {
  id: string;
  /** His words, as they arrived. */
  text: string;
  at: number;
  source: ItemSource;
  status: ItemStatus;
  /** The session that has it now, and the focus group it was routed through. */
  owner?: { sessionId: string; group?: string };
  /** The chief's reason, and how sure it was. */
  route?: { why: string; confidence?: number; correctedFrom?: string };
  links: Array<{ kind: "session" | "pr" | "atlas" | "deliverable" | "url"; ref: string }>;
  deliveries: ItemDelivery[];
}

/** `chief`: the one session that is the chief, by id (a second session in its folder is not it). */
export interface ChiefInbox { v: 1; chief?: { sessionId: string; since: number }; items: InboxItem[] }

export const EMPTY_INBOX: ChiefInbox = { v: 1, items: [] };
export const INBOX_LIMITS = { items: 2_000, text: 32_000, id: 200, why: 600, links: 16, deliveries: 16 } as const;

const SOURCES: ReadonlySet<string> = new Set(["voice", "composer", "phone", "terminal"]);
const STATUSES: ReadonlySet<string> = new Set(["new", "routed", "working", "needs-you", "done", "dropped"]);
const LINK_KINDS: ReadonlySet<string> = new Set(["session", "pr", "atlas", "deliverable", "url"]);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const key = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= INBOX_LIMITS.id && !CONTROL.test(value);
const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Outside the chief's own folder (`~/.config/conch/chief`), where the chief works with its permissions bypassed. */
export function chiefInboxPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "chief-inbox.json");
}

function checkItem(raw: unknown): InboxItem | null {
  if (!object(raw) || !key(raw.id) || typeof raw.text !== "string" || !raw.text || raw.text.length > INBOX_LIMITS.text) return null;
  if (!time(raw.at) || !SOURCES.has(raw.source as string) || !STATUSES.has(raw.status as string)) return null;
  const owner = object(raw.owner) && key(raw.owner.sessionId)
    ? { sessionId: raw.owner.sessionId, ...(key(raw.owner.group) ? { group: raw.owner.group } : {}) } : undefined;
  const route = object(raw.route) && typeof raw.route.why === "string" ? {
    why: raw.route.why.slice(0, INBOX_LIMITS.why),
    ...(typeof raw.route.confidence === "number" && raw.route.confidence >= 0 && raw.route.confidence <= 1 ? { confidence: raw.route.confidence } : {}),
    ...(key(raw.route.correctedFrom) ? { correctedFrom: raw.route.correctedFrom } : {}),
  } : undefined;
  const links = (Array.isArray(raw.links) ? raw.links : []).filter((one): one is InboxItem["links"][number] =>
    object(one) && LINK_KINDS.has(one.kind as string) && typeof one.ref === "string" && one.ref.length > 0 && one.ref.length <= 2_000).slice(0, INBOX_LIMITS.links);
  const deliveries = (Array.isArray(raw.deliveries) ? raw.deliveries : []).filter((one): one is ItemDelivery =>
    object(one) && key(one.to) && time(one.at) && typeof one.digest === "string" && (one.takenBack === undefined || time(one.takenBack))).slice(-INBOX_LIMITS.deliveries);
  return {
    id: raw.id, text: raw.text, at: raw.at, source: raw.source as ItemSource, status: raw.status as ItemStatus,
    ...(owner ? { owner } : {}), ...(route ? { route } : {}), links, deliveries,
  };
}

/** A file's contents as an inbox: every item checked, one that isn't an item left out; not this shape at all is null. */
export function decodeInbox(raw: unknown): ChiefInbox | null {
  if (!object(raw) || raw.v !== 1 || !Array.isArray(raw.items)) return null;
  const chief = object(raw.chief) && key(raw.chief.sessionId) && time(raw.chief.since)
    ? { sessionId: raw.chief.sessionId, since: raw.chief.since } : undefined;
  const items = raw.items.map(checkItem).filter((one): one is InboxItem => one !== null);
  return { v: 1, ...(chief ? { chief } : {}), items: items.slice(-INBOX_LIMITS.items) };
}

/** How the file is touched: injectable, so a test hands in a folder and a log. */
export interface InboxFileIo {
  read(path: string): string | null;
  write(path: string, text: string): void;
  log(line: string): void;
}

const diskIo = (log: (line: string) => void): InboxFileIo => ({
  read: (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } },
  write: (path, text) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(temp, text, { mode: 0o600 });
      renameSync(temp, path);
    } finally {
      try { unlinkSync(temp); } catch { /* renamed */ }
    }
  },
  log,
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The inbox the daemon holds, and its copy on disk. Read once, at start; after that the memory is the inbox and every
 * change is written through. A file someone else changed in between (the chief has its permissions bypassed, and a
 * page it read may tell it to) is said in the log and written over: it is never read back.
 */
export class InboxFile {
  #inbox: ChiefInbox;
  #written: string | null;
  readonly #path: string;
  readonly #io: InboxFileIo;

  constructor(path = chiefInboxPath(), io: InboxFileIo | ((line: string) => void) = () => {}) {
    this.#path = path;
    this.#io = typeof io === "function" ? diskIo(io) : io;
    const text = this.#io.read(path);
    let decoded: ChiefInbox | null = null;
    if (text !== null) {
      try { decoded = decodeInbox(JSON.parse(text)); } catch { decoded = null; }
      if (!decoded) this.#io.log(`the chief's inbox at ${path} isn't readable as one; starting with none`);
    }
    this.#inbox = decoded ?? EMPTY_INBOX;
    this.#written = text === null ? null : sha(text);
  }

  get inbox(): ChiefInbox { return this.#inbox; }

  /** Whether the file is no longer what this wrote: said once per change, and never taken up. */
  changedByAnother(): boolean {
    const text = this.#io.read(this.#path);
    const now = text === null ? null : sha(text);
    if (now === this.#written) return false;
    this.#io.log(`the chief's inbox file was changed by something other than conch's daemon; the change is ignored`);
    return true;
  }

  /** The inbox is now this, and the file is its copy. */
  save(next: ChiefInbox): void {
    this.changedByAnother();
    this.#inbox = next;
    const text = JSON.stringify(next, null, 2) + "\n";
    try {
      this.#io.write(this.#path, text);
      this.#written = sha(text);
    } catch (error) {
      this.#io.log(`couldn't save the chief's inbox: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Who typed a prompt into a session, as the daemon knows it when it types one. Tyler's own surfaces are the mic, the
 * Mac's composer, the phone's, and the composer of conch's own terminal dashboard (`dashboard`: keys read from the
 * terminal the daemon runs in); everything else is conch or an agent, whatever the words look like. `unknown` is a
 * send nothing named the sender of, and so never his: a path nobody classified files nothing.
 */
export type SendOrigin = "mic" | "mac-composer" | "phone-composer" | "dashboard" | "peer" | "team" | "route" | "conch" | "unknown";

const TYLERS: Readonly<Partial<Record<SendOrigin, ItemSource>>> = { mic: "voice", "mac-composer": "composer", "phone-composer": "phone", dashboard: "terminal" };

/** A prompt the daemon typed into the chief session: its fingerprint (delivery-evidence.ts `promptDigest`) and whose it was. */
export interface DaemonSend { digest: string; origin: SendOrigin; at: number }

/** Text that opens as a frame some machine wrote, not a person: another session's message, a notice, a routed message. */
const MACHINE_FRAMES = /^\s*<(cross-session-message|task-notification|system-reminder|from-user|local-command-|command-name|command-message)\b/i;

/** How long before a prompt's submission a send of the daemon's can have been typed and still be that prompt. */
export const SEND_MATCH_MS = 10 * 60_000;
/** How long a send that wasn't Tyler's is held against a late submission of the same words: a queued prompt's longest wait. */
export const SEND_HELD_MS = 24 * 60 * 60_000;

/**
 * Whether a prompt the chief session took is Tyler's own, to file. `digest` is the hook's fingerprint of what was
 * submitted; `textDigest` is the same fingerprint of the words in hand (the hook's own, or a transcript's), and words
 * that aren't the submitted ones are never filed. A prompt the daemon typed is whose its send says; one it didn't type
 * came from the keyboard.
 */
export function captureVerdict(prompt: {
  text: string;
  digest: string;
  textDigest: string;
  at: number;
  sends: readonly DaemonSend[];
}): { file: true; source: ItemSource } | { file: false; why: string } {
  if (!prompt.text.trim()) return { file: false, why: "it is empty" };
  if (prompt.textDigest !== prompt.digest) return { file: false, why: "the words in hand aren't the ones submitted" };
  if (prompt.text.length > INBOX_LIMITS.text) return { file: false, why: "it is longer than an item holds" };
  if (prompt.text.trimStart().startsWith("/")) return { file: false, why: "it is a command" };
  if (MACHINE_FRAMES.test(prompt.text)) return { file: false, why: "it is a message a machine framed" };
  // His own send is this prompt only while it is fresh. One that wasn't his counts for as long as it is held
  // (`SEND_HELD_MS`): typed while the chief was mid-turn, it waits in Claude Code's queue and is submitted when the turn
  // ends, however long that takes, and must not read as his keyboard's then.
  const sent = prompt.sends
    .filter((send) => send.digest === prompt.digest && send.at <= prompt.at
      && prompt.at - send.at <= (TYLERS[send.origin] ? SEND_MATCH_MS : SEND_HELD_MS))
    .sort((a, b) => b.at - a.at);
  if (!sent.length) return { file: true, source: "terminal" };
  // Any send of these words that wasn't Tyler's makes them not provably his.
  const other = sent.find((send) => !TYLERS[send.origin]);
  if (other) return { file: false, why: `conch typed it (${other.origin})` };
  return { file: true, source: TYLERS[sent[0]!.origin]! };
}

/** One more item, newest last; past the cap the oldest finished ones go first, and an open one is never dropped. */
export function fileItem(inbox: ChiefInbox, item: { id: string; text: string; at: number; source: ItemSource }): ChiefInbox {
  let items: InboxItem[] = [...inbox.items, { ...item, status: "new", links: [], deliveries: [] }];
  for (let over = items.length - INBOX_LIMITS.items; over > 0; over -= 1) {
    const done = items.findIndex((one) => one.status === "done" || one.status === "dropped");
    if (done < 0) break;
    items = items.filter((_, index) => index !== done);
  }
  return { ...inbox, items };
}

/** An item as an agent is shown it. `routedToYou` is the question a `from-user` block has to pass, not its words. */
export interface ShownItem {
  id: string;
  text: string;
  at: number;
  source: ItemSource;
  status: ItemStatus;
  owner?: InboxItem["owner"];
  why?: string;
  links: InboxItem["links"];
  /** The latest delivery of this item is to the caller, and hasn't been taken back. */
  routedToYou: boolean;
  /** Routed to the caller, and neither done nor dropped: the only state in which the caller should act on it. */
  yoursToActOn: boolean;
}

export function showItem(item: InboxItem, caller: string): ShownItem {
  const latest = item.deliveries.at(-1);
  const routedToYou = latest !== undefined && latest.to === caller && latest.takenBack === undefined;
  return {
    id: item.id, text: item.text, at: item.at, source: item.source, status: item.status,
    ...(item.owner ? { owner: item.owner } : {}), ...(item.route ? { why: item.route.why } : {}), links: item.links,
    routedToYou,
    yoursToActOn: routedToYou && item.status !== "done" && item.status !== "dropped",
  };
}

/**
 * Who may read an item: the chief, and a session it was ever routed to. Anyone else is told there is no such item, so
 * Tyler's words aren't every session's to read by guessing ids.
 */
export function itemFor(inbox: ChiefInbox, id: string, caller: string): ShownItem | null {
  const item = inbox.items.find((one) => one.id === id);
  if (!item) return null;
  if (inbox.chief?.sessionId !== caller && !item.deliveries.some((delivery) => delivery.to === caller)) return null;
  return showItem(item, caller);
}

/** The list a caller sees: everything for the chief, and for anyone else the items routed to them now. Open ones only, unless asked. */
export function listFor(inbox: ChiefInbox, caller: string, all = false): ShownItem[] {
  const shown = inbox.items.map((item) => showItem(item, caller))
    .filter((item) => inbox.chief?.sessionId === caller || item.routedToYou);
  return all ? shown : shown.filter((item) => item.status !== "done" && item.status !== "dropped");
}

/**
 * What the daemon typed into the chief session, for as long as a prompt can still be one of them (`SEND_MATCH_MS`, or
 * `SEND_HELD_MS` for one that wasn't Tyler's).
 * Memory only: a daemon that restarts mid-send has no record of it, and that prompt then reads as typed by hand.
 */
export class DaemonSends {
  #sends: DaemonSend[] = [];

  /** Noted before the keys go in, so the hook's report of them can never arrive first. */
  note(text: string, origin: SendOrigin, at: number): void {
    const held = (send: DaemonSend) => at - send.at <= (TYLERS[send.origin] ? SEND_MATCH_MS : SEND_HELD_MS);
    this.#sends = [...this.#sends.filter(held), { digest: promptDigest(text), origin, at }].slice(-512);
  }

  get recent(): readonly DaemonSend[] { return this.#sends; }
}

/** Two ids for one conversation: a window's key (`windowKey`) names the session it shows. */
const sameSession = (a: string, b: string): boolean => parseWindowKey(a).sessionId === parseWindowKey(b).sessionId;

/**
 * A prompt a session's hook reported with its words (`working`, from UserPromptSubmit), filed or not. Words from any
 * session but the chief the daemon itself recorded are dropped whatever the hook thought: the hook only reads a hint
 * (chief-session.ts `readChiefHint`). `why` never holds the words. Null: the event carried none.
 */
export function capturePrompt(
  inbox: ChiefInbox,
  event: { sessionId: string; prompt?: string; promptDigest?: string },
  sends: readonly DaemonSend[],
  at: number,
  id: string,
): { inbox: ChiefInbox; filed: { id: string; source: ItemSource } } | { why: string } | null {
  if (event.prompt === undefined) return null;
  if (!inbox.chief || !sameSession(inbox.chief.sessionId, event.sessionId)) return { why: "its session isn't the chief" };
  if (!event.promptDigest) return { why: "it came without the fingerprint of what was submitted" };
  const verdict = captureVerdict({ text: event.prompt, digest: event.promptDigest, textDigest: promptDigest(event.prompt), at, sends });
  if (!verdict.file) return { why: verdict.why };
  return { inbox: fileItem(inbox, { id, text: event.prompt, at, source: verdict.source }), filed: { id, source: verdict.source } };
}

/** `conch agent inbox`, as the daemon gets it. `caller` is the session the CLI verified. It carries no words: nothing an agent sends makes or changes an item. */
export type ChiefInboxRequest =
  | { kind: "chief-inbox"; action: "list"; caller: string; all?: true }
  | { kind: "chief-inbox"; action: "show"; caller: string; id: string };

/** Not this request at all (null), what was wrong with it, or the request. */
export function decodeChiefInboxRequest(body: unknown): ChiefInboxRequest | { error: string } | null {
  if (!object(body) || body.kind !== "chief-inbox") return null;
  if (!key(body.caller)) return { error: "caller is the calling session's id" };
  if (body.action === "list") {
    if (body.all !== undefined && body.all !== true) return { error: "all is true when present" };
    return { kind: "chief-inbox", action: "list", caller: body.caller, ...(body.all ? { all: true as const } : {}) };
  }
  if (body.action !== "show") return { error: "action is list or show" };
  if (!key(body.id)) return { error: "id is the item's id" };
  return { kind: "chief-inbox", action: "show", caller: body.caller, id: body.id };
}

/**
 * The daemon's answer, from its memory. An item the caller may not read is answered in the words an id nobody filed
 * gets, so asking tells a session nothing about what Tyler said to someone else.
 */
export function answerChiefInbox(inbox: ChiefInbox, request: ChiefInboxRequest, labelOf: (sessionId: string) => string | undefined): Record<string, unknown> {
  const caller = parseWindowKey(request.caller).sessionId;
  const labelled = (item: ShownItem) => {
    const ownerLabel = item.owner ? labelOf(item.owner.sessionId) : undefined;
    return { ...item, ...(ownerLabel ? { ownerLabel } : {}) };
  };
  if (request.action === "list") return { kind: "chief-inbox", items: listFor(inbox, caller, request.all === true).map(labelled) };
  const item = itemFor(inbox, request.id, caller);
  return item ? { kind: "chief-inbox", item: labelled(item) } : { kind: "chief-inbox-error", error: `no such item: ${request.id}` };
}

/** A `chief-inbox` request and the daemon's one answer, over the socket. */
export function requestChiefInbox(socketPath: string, request: ChiefInboxRequest, timeoutMs = 10_000): ReturnType<typeof requestOfDaemon> {
  return requestOfDaemon(socketPath, request, (reply) => reply.kind === "chief-inbox" || reply.kind === "chief-inbox-error",
    "the daemon's answer wasn't about the inbox", timeoutMs);
}
