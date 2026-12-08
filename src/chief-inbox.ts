import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requestOfDaemon } from "./agent-close.ts";
import { atlasPagePath } from "./atlas-copies.ts";
import { unwrapPastedContent } from "./conversation.ts";
import { claudeTypedPrompts, claudeTypedPromptsSince, promptDigest, sentWords } from "./delivery-evidence.ts";
import { conchHome } from "./home.ts";
import { parseSince } from "./mcp-usage.ts";
import { oneLine } from "./one-line.ts";
import { noticeLinkError } from "./notice-wire.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * The chief of staff's inbox: what the user said to the one session he talks to, each thing filed with who has it now.
 *
 * 2026-11-29: the user wanted to talk to one conch agent that knows every team and who is working on what, and passes
 * his messages, word for word, to the right team lead. Word for word means the chief never retypes them: the daemon
 * files his words here as they arrive, and a route names an item, never text. So this file, held by the daemon, is what
 * makes a routed message his. Three rules follow from that, and this module is where they live:
 *
 * - An item is made only from the user's own input to the chief session: his voice, the Mac's or the phone's composer,
 *   or his keyboard. A hook's report of a prompt is only a claim (`ChiefCapture`): it is filed when the chief's own
 *   transcript holds those words as a prompt, one process holds the conversation, and nothing conch or an agent typed
 *   there is in them (`captureVerdict`), nor what the mic heard while other audio played, which may be a speaker's
 *   words. What isn't filed is said, without its words (`Unfiled`), so he can say it again.
 * - The daemon's memory is the inbox. The file is its copy, kept outside the chief's working folder, and one changed
 *   by anyone else is said and ignored, never read back (`InboxFile`).
 * - What an agent is shown of an item says whether it was routed to that agent (`showItem`), so his words copied into
 *   a page or a message somewhere else are not his asking again.
 *
 * What is read back from the file at start is believed as little as it can be: an item is shown only once its words
 * are found again in the chief's own conversation as a prompt typed there, in no wording that is never his
 * (`ChiefCapture.verify`, `notHisWording`), and the chief it names is the chief only once met (`tend`). The rest of a
 * verified item, the ledger of what conch typed and the records it declined to file are taken as read, so an edit can
 * turn a prompt conch declined into an item: what a process with a shell can change by editing the file and restarting
 * the daemon, and what it can't, is in docs/chief-of-staff.md (Threat model).
 */

/** Where the user's words came in. */
export type ItemSource = "voice" | "composer" | "phone" | "terminal";
/** Unknown future statuses stay visible and open; only done and dropped are closed. */
export type ItemStatus = "new" | "routed" | "working" | "needs-you" | "review" | "ready" | "done" | "dropped" | (string & {});

/**
 * One delivery of an item to a session: the journal the apps draw "from the user" from. Never the words. `by`: the lead
 * that handed it down to a team under its own (chief-route.ts), when it wasn't the chief; taken back, it is that lead's again.
 */
export interface ItemDelivery { to: string; at: number; digest: string; takenBack?: number; takenBackBy?: "user"; by?: string }

/** What an agent wrote on an item (`conch agent inbox update --note`): an agent's words, never his, and never in `text`. */
export interface ItemNote { at: number; by: string; text: string }

/**
 * A concrete filing or PR head checked by the chief, tied to the link that named it. A deliverable's `fingerprint` is
 * what conch could see of its content then (chief-review-versions.ts `deliverableFingerprint`).
 */
export interface ReviewedVersion { kind: "pr" | "deliverable"; ref: string; version: string; artifact?: string; fingerprint?: string }

/** One proposed route and what happened to it; why is the chief's, never the user's words. */
export interface ItemRouteHistory {
  at: number;
  to: string;
  /** The lead that routed it down, when it wasn't the chief. */
  by?: string;
  group?: string;
  why: string;
  confidence?: number;
  sentAt?: number;
  cancelledAt?: number;
  cancelledBy?: "user";
  takenBackAt?: number;
  takenBackBy?: "user";
}

export interface InboxItem {
  id: string;
  /** His words, as they arrived. */
  text: string;
  at: number;
  source: ItemSource;
  status: ItemStatus;
  /** When the current status was set; older items may predate this field. */
  statusAt?: number;
  /** The session that has it now, and the project team it was routed through. */
  owner?: { sessionId: string; group?: string };
  /**
   * The chief's reason, how sure it was, whom it was taken back from, and how many tries it took to type; `by`, the
   * lead whose reason it is when a lead handed it down.
   */
  route?: { why: string; confidence?: number; correctedFrom?: string; tries?: number; by?: string };
  links: Array<{ kind: LinkKind; ref: string }>;
  deliveries: ItemDelivery[];
  /** Each route proposed for it, oldest first (`INBOX_LIMITS.routeHistory`). */
  routeHistory?: ItemRouteHistory[];
  /** Agents' notes on how it is going, oldest first (`INBOX_LIMITS.notes`). */
  notes?: ItemNote[];
  reviewedBy?: string;
  reviewNote?: ItemNote;
  /** Changes on each pass, so an old screen cannot approve a newer review. */
  reviewId?: string;
  reviewedVersions?: ReviewedVersion[];
  signedOffBy?: "user";
  /**
   * The last route that couldn't be typed into its session, and why: the chief's to tell him, and to route again.
   * `uncertain`: it may have gone in (conch couldn't see it land or fail), so the session is checked before it goes again.
   * `routeWhy` is the chief's reason for this attempt, separate from any earlier successful route. `by`: the lead whose
   * hop down this was (chief-route.ts); one that may have gone in holds the item until conch sees it there or it is
   * taken back.
   */
  held?: { to: string; why: string; at: number; tries?: number; uncertain?: true; routeWhy?: string; by?: string };
  /** Taken back, and the session that had it wasn't told so (or not yet): it may still be working on it. */
  notTold?: { to: string; why: string; at: number };
  /** Heard by the mic while something else was playing (`voiceUnconfirmed`): never acted on or routed until he confirms it. */
  unconfirmed?: true;
  /**
   * The prompt this was filed from: the conversation in the chief's folder, and its record there. An item read from
   * the file is nobody's words until that record is found again, holding the same words (`ChiefCapture.verify`).
   */
  evidence?: { session: string; record: string };
}

/** A prompt the chief took that was not filed: when, how long, and why. Never its words. */
export interface Unfiled { at: number; chars: number; why: string }
/** Reports of a prompt that nothing in the chief's conversation backed, by reason: how many, and the latest. Anyone can send one. */
export interface Unproven { why: string; count: number; last: number }

/**
 * `chief`: the one session that is the chief, by id (a second session in its folder is not it), and the process conch
 * last saw holding it. `sends`: what conch typed into it (`DaemonSend`). `unfiled`: its prompts that were not filed;
 * `unproven`: reports of one that its conversation never backed, kept apart so they can't push those out.
 * `evidence`: the transcript records that have each answered for an item, so one prompt is never two items.
 */
export interface ChiefInbox {
  v: 1;
  chief?: { sessionId: string; since: number; pid?: number };
  items: InboxItem[];
  sends?: DaemonSend[];
  unfiled?: Unfiled[];
  unproven?: Unproven[];
  evidence?: string[];
  /** The transcript records of prompts that were conch's, not his: none of them is ever an item's evidence. */
  conchs?: string[];
  /** Routes on their way; never authority for an item or for who the chief is. */
  routes?: StoredRoute[];
  /** Latest chief notice that landed, or may have landed, for the one-minute limit across restarts. */
  chiefNoticeAt?: number;
  /** Fresh lead launch reservations, persisted so a restart cannot reset the rolling limit. */
  leadStarts?: number[];
  /** A launch whose session has not yet been recorded; it may have started if the daemon stopped. */
  leadPending?: Array<{ group: string; item: string; at: number }>;
}

/**
 * A route on its way, as the file keeps it (chief-route.ts): to whom, for which chief, the delay it was made with, when
 * it was made (`at`: one too old when conch is back is held, not sent), and its state. `sending`: the daemon stopped
 * while typing it, so it may have gone in and is never typed again.
 */
export interface StoredRoute {
  id: string;
  to: string;
  chief: string;
  /** A lead handing an item down to a team under its own, when it isn't the chief's route. */
  by?: string;
  why: string;
  confidence?: number;
  delay: number;
  at: number;
  state: "pending" | "waiting" | "sending";
  waiting?: { why: string; since: number; tries: number };
}

export const EMPTY_INBOX: ChiefInbox = { v: 1, items: [] };
export const INBOX_LIMITS = { items: 2_000, text: 32_000, id: 200, why: 600, links: 16, link: 2_000, deliveries: 16, routeHistory: 32, notes: 20, note: 600, sends: 512, unfiled: 50, unproven: 8, evidence: 400 } as const;

export const LINK_KINDS = ["pr", "atlas", "deliverable", "session", "url"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
const SOURCES: ReadonlySet<string> = new Set(["voice", "composer", "phone", "terminal"]);
const KINDS: ReadonlySet<string> = new Set(LINK_KINDS);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const key = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= INBOX_LIMITS.id && !CONTROL.test(value);
const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Outside the chief's own folder (`~/.config/conch/chief`), where the chief works with its permissions bypassed. */
export function chiefInboxPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "chief-inbox.json");
}

function checkItem(raw: unknown, now: number): InboxItem | null {
  if (!object(raw) || !key(raw.id) || typeof raw.text !== "string" || !raw.text || raw.text.length > INBOX_LIMITS.text) return null;
  if (!time(raw.at) || !SOURCES.has(raw.source as string) || !key(raw.status)) return null;
  const stamp = (value: number) => Math.min(value, now);
  const owner = object(raw.owner) && key(raw.owner.sessionId)
    ? { sessionId: raw.owner.sessionId, ...(key(raw.owner.group) ? { group: raw.owner.group } : {}) } : undefined;
  const route = object(raw.route) && typeof raw.route.why === "string" ? {
    why: raw.route.why.slice(0, INBOX_LIMITS.why),
    ...(typeof raw.route.confidence === "number" && raw.route.confidence >= 0 && raw.route.confidence <= 1 ? { confidence: raw.route.confidence } : {}),
    ...(key(raw.route.correctedFrom) ? { correctedFrom: raw.route.correctedFrom } : {}),
    ...(count(raw.route.tries) ? { tries: raw.route.tries } : {}),
    ...(key(raw.route.by) ? { by: raw.route.by } : {}),
  } : undefined;
  const links = (Array.isArray(raw.links) ? raw.links : []).filter((one): one is InboxItem["links"][number] =>
    object(one) && KINDS.has(one.kind as string) && typeof one.ref === "string" && one.ref.length > 0 && one.ref.length <= INBOX_LIMITS.link).slice(0, INBOX_LIMITS.links);
  const notes = (Array.isArray(raw.notes) ? raw.notes : []).filter((one): one is ItemNote =>
    object(one) && time(one.at) && key(one.by) && typeof one.text === "string" && one.text.length > 0 && one.text.length <= INBOX_LIMITS.note)
    .map((one) => ({ at: stamp(one.at), by: one.by, text: one.text })).slice(-INBOX_LIMITS.notes);
  const reviewNote = object(raw.reviewNote) && time(raw.reviewNote.at) && key(raw.reviewNote.by)
    && typeof raw.reviewNote.text === "string" && oneLine(raw.reviewNote.text, INBOX_LIMITS.note)
    ? { at: stamp(raw.reviewNote.at), by: raw.reviewNote.by, text: raw.reviewNote.text } : undefined;
  const reviewedVersions = (Array.isArray(raw.reviewedVersions) ? raw.reviewedVersions : []).filter((one): one is ReviewedVersion =>
    object(one) && (one.kind === "pr" || one.kind === "deliverable") && typeof one.ref === "string"
    && oneLine(one.ref, INBOX_LIMITS.link) && typeof one.version === "string" && oneLine(one.version, INBOX_LIMITS.link)
    && (one.artifact === undefined || (typeof one.artifact === "string" && /^[0-9a-f]{16}$/.test(one.artifact))))
    .map((one) => ({ kind: one.kind, ref: one.ref, version: one.version, ...(one.artifact !== undefined ? { artifact: one.artifact } : {}),
      ...(typeof one.fingerprint === "string" && /^(?:sha256|link):[0-9a-f]{64}$|^stat:[0-9]+:[0-9]+$/.test(one.fingerprint) ? { fingerprint: one.fingerprint } : {}) }))
    .slice(0, INBOX_LIMITS.links);
  const held = object(raw.held) && key(raw.held.to) && typeof raw.held.why === "string" && raw.held.why.length <= INBOX_LIMITS.why && time(raw.held.at)
    ? { to: raw.held.to, why: raw.held.why, at: stamp(raw.held.at), ...(count(raw.held.tries) ? { tries: raw.held.tries } : {}), ...(raw.held.uncertain === true ? { uncertain: true as const } : {}),
      ...(typeof raw.held.routeWhy === "string" && raw.held.routeWhy.length <= INBOX_LIMITS.why ? { routeWhy: raw.held.routeWhy } : {}),
      ...(key(raw.held.by) ? { by: raw.held.by } : {}) } : undefined;
  const notTold = object(raw.notTold) && key(raw.notTold.to) && typeof raw.notTold.why === "string" && raw.notTold.why.length <= INBOX_LIMITS.why && time(raw.notTold.at)
    ? { to: raw.notTold.to, why: raw.notTold.why, at: stamp(raw.notTold.at) } : undefined;
  const deliveries = (Array.isArray(raw.deliveries) ? raw.deliveries : []).filter((one): one is ItemDelivery =>
    object(one) && key(one.to) && time(one.at) && typeof one.digest === "string" && (one.takenBack === undefined || time(one.takenBack))).slice(-INBOX_LIMITS.deliveries)
    .map((one) => ({ to: one.to, at: stamp(one.at), digest: one.digest, ...(one.takenBack !== undefined ? { takenBack: stamp(one.takenBack) } : {}),
      ...(one.takenBack !== undefined && one.takenBackBy === "user" ? { takenBackBy: "user" as const } : {}), ...(key(one.by) ? { by: one.by } : {}) }));
  const routeHistory: ItemRouteHistory[] = (Array.isArray(raw.routeHistory) ? raw.routeHistory : []).flatMap((one): ItemRouteHistory[] => {
    if (!object(one) || !time(one.at) || !key(one.to) || !oneLine(one.why, INBOX_LIMITS.why)) return [];
    if (one.group !== undefined && !key(one.group)) return [];
    if (one.confidence !== undefined && (typeof one.confidence !== "number" || !(one.confidence >= 0 && one.confidence <= 1))) return [];
    if ([one.sentAt, one.cancelledAt, one.takenBackAt].some((value) => value !== undefined && !time(value))) return [];
    return [{ at: stamp(one.at), to: one.to, why: one.why, ...(key(one.by) ? { by: one.by } : {}), ...(typeof one.group === "string" ? { group: one.group } : {}),
      ...(typeof one.confidence === "number" ? { confidence: one.confidence } : {}),
      ...(typeof one.sentAt === "number" ? { sentAt: stamp(one.sentAt) } : {}),
      ...(typeof one.cancelledAt === "number" ? { cancelledAt: stamp(one.cancelledAt) } : {}),
      ...(typeof one.cancelledAt === "number" && one.cancelledBy === "user" ? { cancelledBy: "user" as const } : {}),
      ...(typeof one.takenBackAt === "number" ? { takenBackAt: stamp(one.takenBackAt) } : {}),
      ...(typeof one.takenBackAt === "number" && one.takenBackBy === "user" ? { takenBackBy: "user" as const } : {}) }];
  }).slice(-INBOX_LIMITS.routeHistory);
  // What the mic heard and nobody has been given yet is read as unconfirmed, whatever the file says: the flag is one
  // deleted line away from gone, and nothing has acted on the item that would be undone.
  const unconfirmed = raw.unconfirmed === true || (raw.source === "voice" && deliveries.length === 0);
  return {
    id: raw.id, text: raw.text, at: stamp(raw.at), source: raw.source as ItemSource,
    status: raw.status === "working" && (raw.stage === "review" || raw.stage === "ready") ? raw.stage : raw.status,
    ...(time(raw.statusAt) ? { statusAt: stamp(raw.statusAt) } : {}),
    ...(owner ? { owner } : {}), ...(route ? { route } : {}), links, deliveries,
    ...(notes.length ? { notes } : {}), ...(routeHistory.length ? { routeHistory } : {}), ...(held ? { held } : {}), ...(notTold ? { notTold } : {}),
    ...(key(raw.reviewedBy) ? { reviewedBy: raw.reviewedBy } : {}), ...(reviewNote ? { reviewNote } : {}),
    ...(typeof raw.reviewId === "string" && /^[0-9a-f-]{36}$/.test(raw.reviewId) ? { reviewId: raw.reviewId } : {}),
    ...(Array.isArray(raw.reviewedVersions) ? { reviewedVersions } : {}), ...(raw.signedOffBy === "user" ? { signedOffBy: "user" as const } : {}),
    ...(unconfirmed ? { unconfirmed: true as const } : {}),
    ...(object(raw.evidence) && key(raw.evidence.session) && key(raw.evidence.record) ? { evidence: { session: raw.evidence.session, record: raw.evidence.record } } : {}),
  };
}

function checkSend(raw: unknown, now: number): DaemonSend | null {
  if (!object(raw) || !ORIGINS.has(raw.origin as string) || !time(raw.at) || typeof raw.sha !== "string" || !/^[0-9a-f]{64}$/.test(raw.sha)) return null;
  const origin = raw.origin as SendOrigin;
  // A send that wasn't his is held with its words, to be found inside a prompt; one read without them is nobody's.
  const text = typeof raw.text === "string" && raw.text && raw.text.length <= INBOX_LIMITS.text ? raw.text : undefined;
  const unconfirmed = raw.unconfirmed === true && TYLERS[origin] !== undefined;
  if ((!TYLERS[origin] || unconfirmed) && !text) return null;
  return { origin, at: Math.min(raw.at, now), sha: raw.sha, ...(!TYLERS[origin] || unconfirmed ? { text } : {}), ...(unconfirmed ? { unconfirmed: true as const } : {}) };
}

/**
 * A file's contents as an inbox: every item checked, one that isn't an item left out; not this shape at all is null.
 * No time read back is later than `now`, the time it is read: a stamp from the future would hold a notice back for ever,
 * or make an old route look new.
 */
export function decodeInbox(raw: unknown, now = Date.now()): ChiefInbox | null {
  if (!object(raw) || raw.v !== 1 || !Array.isArray(raw.items)) return null;
  const stamp = (value: number) => Math.min(value, now);
  const chief = object(raw.chief) && key(raw.chief.sessionId) && time(raw.chief.since)
    ? { sessionId: raw.chief.sessionId, since: stamp(raw.chief.since) } : undefined;
  const pid = chief && Number.isSafeInteger((raw.chief as Record<string, unknown>).pid) && ((raw.chief as Record<string, unknown>).pid as number) > 0
    ? { pid: (raw.chief as Record<string, unknown>).pid as number } : {};
  const items = raw.items.map((one) => checkItem(one, now)).filter((one): one is InboxItem => one !== null);
  const sends = (Array.isArray(raw.sends) ? raw.sends : []).map((one) => checkSend(one, now)).filter((one): one is DaemonSend => one !== null).slice(-INBOX_LIMITS.sends);
  const unfiled = (Array.isArray(raw.unfiled) ? raw.unfiled : []).filter((one): one is Unfiled =>
    object(one) && time(one.at) && typeof one.chars === "number" && typeof one.why === "string" && one.why.length <= INBOX_LIMITS.why)
    .map((one) => ({ at: stamp(one.at), chars: one.chars, why: one.why })).slice(-INBOX_LIMITS.unfiled);
  const evidence = (Array.isArray(raw.evidence) ? raw.evidence : []).filter(key).slice(-INBOX_LIMITS.evidence);
  const conchs = (Array.isArray(raw.conchs) ? raw.conchs : []).filter(key).slice(-INBOX_LIMITS.evidence);
  const unproven = (Array.isArray(raw.unproven) ? raw.unproven : []).filter((one): one is Unproven =>
    object(one) && typeof one.why === "string" && one.why.length <= INBOX_LIMITS.why && typeof one.count === "number" && time(one.last))
    .map((one) => ({ why: one.why, count: one.count, last: stamp(one.last) })).slice(-INBOX_LIMITS.unproven);
  const routes: StoredRoute[] = [];
  const leadStarts = (Array.isArray(raw.leadStarts) ? raw.leadStarts : []).filter(time).map(stamp).filter((at) => now - at < 24 * 60 * 60_000).slice(-2);
  const leadPending = (Array.isArray(raw.leadPending) ? raw.leadPending : []).filter((one): one is { group: string; item: string; at: number } =>
    object(one) && typeof one.group === "string" && /^group:[A-Za-z0-9-]{1,64}$/.test(one.group) && key(one.item) && time(one.at))
    .map((one) => ({ ...one, at: stamp(one.at) })).slice(-64);
  for (const one of Array.isArray(raw.routes) ? raw.routes : []) {
    if (!object(one) || !key(one.id) || !key(one.to) || !key(one.chief) || typeof one.why !== "string"
      || one.why.length > INBOX_LIMITS.why || !Number.isInteger(one.delay) || (one.delay as number) < 3 || (one.delay as number) > 120 || !time(one.at)
      || !["pending", "waiting", "sending"].includes(one.state as string) || routes.some((route) => route.id === one.id)) continue;
    const waiting = one.state !== "pending" && object(one.waiting) && typeof one.waiting.why === "string" && one.waiting.why.length <= INBOX_LIMITS.why
      && time(one.waiting.since) && count(one.waiting.tries)
      ? { why: one.waiting.why, since: stamp(one.waiting.since), tries: one.waiting.tries as number } : undefined;
    if (one.state === "waiting" && !waiting) continue;
    routes.push({ id: one.id, to: one.to, chief: one.chief, ...(key(one.by) ? { by: one.by } : {}), why: one.why, delay: one.delay as number, at: stamp(one.at as number),
      state: one.state as StoredRoute["state"], ...(waiting ? { waiting } : {}),
      ...(typeof one.confidence === "number" && one.confidence >= 0 && one.confidence <= 1 ? { confidence: one.confidence } : {}) });
    if (routes.length >= INBOX_LIMITS.items) break;
  }
  return {
    v: 1, ...(chief ? { chief: { ...chief, ...pid } } : {}), items: items.slice(-INBOX_LIMITS.items),
    ...(sends.length ? { sends } : {}), ...(unfiled.length ? { unfiled } : {}), ...(unproven.length ? { unproven } : {}), ...(evidence.length ? { evidence } : {}), ...(conchs.length ? { conchs } : {}), ...(routes.length ? { routes } : {}),
    ...(time(raw.chiefNoticeAt) ? { chiefNoticeAt: stamp(raw.chiefNoticeAt) } : {}),
    ...(leadStarts.length ? { leadStarts } : {}),
    ...(leadPending.length ? { leadPending } : {}),
  };
}

/** How the file is touched: injectable, so a test hands in a folder and a log. */
export interface InboxFileIo {
  read(path: string): string | null;
  write(path: string, text: string): void;
  /** Move a file that isn't an inbox out of the way, kept for a person to look at; where it went. */
  setAside?(path: string): string;
  log(line: string): void;
  /** The clock no stamp read back may be later than. */
  now?(): number;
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
  setAside: (path) => {
    const aside = `${path}.unreadable-${Date.now()}`;
    renameSync(path, aside);
    return aside;
  },
  log,
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The inbox the daemon holds, and its copy on disk. Read once, at start; after that the memory is the inbox and every
 * change is written through. A file someone else changed in between (the chief has its permissions bypassed, and a
 * page it read may tell it to) is said in the log and written over: it is never read back.
 */
/**
 * The statuses a daemon from before review (2026-12-03) reads. It drops an item whose status is any other, and its next
 * save loses the item; so an item in review or ready is stored as `working` with its `stage`, which such a daemon reads
 * as open work and forgets, and this one reads back as it was (`checkItem`).
 */
const OLDER_STATUSES: ReadonlySet<string> = new Set(["new", "routed", "working", "needs-you", "done", "dropped"]);
function storedInbox(inbox: ChiefInbox): ChiefInbox {
  if (inbox.items.every((item) => OLDER_STATUSES.has(item.status))) return inbox;
  return { ...inbox, items: inbox.items.map((item) => item.status === "review" || item.status === "ready"
    ? { ...item, status: "working", stage: item.status } as InboxItem : item) };
}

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
    let aside: string | undefined;
    if (text !== null) {
      try { decoded = decodeInbox(JSON.parse(text), this.#io.now?.() ?? Date.now()); } catch { decoded = null; }
      if (!decoded) {
        // Set aside, as a team's file is (team-desk.ts): what it held is kept for a person, and never written over.
        try { aside = this.#io.setAside?.(path); } catch { /* left where it is; the next save says it changed */ }
        this.#io.log(`the chief's inbox at ${path} isn't readable as one; ${aside ? `it is kept as ${aside}, and conch starts` : "starting"} with none`);
      }
    }
    this.#inbox = decoded ?? EMPTY_INBOX;
    this.#written = text === null || aside ? null : sha(text);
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
  save(next: ChiefInbox): boolean {
    this.changedByAnother();
    this.#inbox = next;
    const text = JSON.stringify(storedInbox(next), null, 2) + "\n";
    try {
      this.#io.write(this.#path, text);
      this.#written = sha(text);
      return true;
    } catch (error) {
      this.#io.log(`couldn't save the chief's inbox: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}

/**
 * Who typed a prompt into a session, as the daemon knows it when it types one. The user's own surfaces are the mic, the
 * Mac's composer, the phone's, and the composer of conch's own terminal dashboard (`dashboard`: keys read from the
 * terminal the daemon runs in); everything else is conch or an agent, whatever the words look like. `agent-wake` is
 * what the mic heard in a window an agent opened. `mac-app` is a send of the Mac app's that didn't say it was the
 * composer's: a prompt the app worded, or the composer of an app from before it said so. `unverified` is a send that
 * said it was the Mac app's, from a process conch couldn't verify as the app (control-server.ts `InjectSender`): never
 * his, and he is told why. `unknown` is a send nothing named the sender of, and so never his: a path nobody classified
 * files nothing.
 */
export type SendOrigin = "mic" | "mac-composer" | "phone-composer" | "dashboard" | "peer" | "team" | "route" | "conch" | "mac-app" | "unverified" | "agent-wake" | "unknown";

const TYLERS: Readonly<Partial<Record<SendOrigin, ItemSource>>> = { mic: "voice", "mac-composer": "composer", "phone-composer": "phone", dashboard: "terminal" };
const ORIGINS: ReadonlySet<string> = new Set(["mic", "mac-composer", "phone-composer", "dashboard", "peer", "team", "route", "conch", "mac-app", "unverified", "agent-wake", "unknown"]);

/**
 * A prompt the daemon typed into the chief session, and whose it was. `sha` is of its whole words as a prompt is
 * compared (`sentWords`). One that wasn't the user's keeps those words too (`text`), so it is found inside a longer
 * prompt, and so does one of his the mic heard over other sound (`unconfirmed`); his others keep none. Each answers
 * for one submission, and is gone once it has (`captureVerdict`).
 */
export interface DaemonSend { origin: SendOrigin; at: number; sha: string; text?: string; unconfirmed?: true }

/** A frame some machine wrote, not a person, anywhere in the words: another session's message, a notice, a routed message. */
export const MACHINE_FRAMES = /<\/?(cross-session-message|teammate-message|task-notification|system-reminder|from-user|local-command-|command-name|command-message|command-args|bash-input|bash-stdout|bash-stderr)\b/i;

/**
 * What conch types into a session in its own fixed wording, as the words alone show it: a chief notice (chief-notify.ts),
 * a usage-limit carry-on (limit-recovery.ts `resumeMessage`), an approval (review-approval.ts `approvedMessage`), an
 * answered browser ask (browser-workbench.ts `askAnsweredMessage`) and a team's task (team-desk.ts). Its other sends
 * are framed (`MACHINE_FRAMES`: a route, another session's message) or commands. The ledger of what conch typed is the
 * file's and can be edited between runs; these words can't be, so a prompt in them is never his, whatever the ledger
 * says. One of his that only starts the same way is not filed either, and he is told so and says it again.
 */
const CONCH_WORDING = /^(?:conch inbox: |From conch: |Approved: |New task for (?:the|your) team \([^()\s]+\): )|\(conch's browser, [^()\s]+\)\.$/;

/**
 * A command, as Claude Code 2.1.334 tells one: a slash and a word of letters, digits, `_`, `:` and `-`. Input led by a
 * slash whose first word isn't one (a path: `/Users/me/x is broken`) it submits as a prompt, and so it does one whose
 * word names something at the root (`/tmp is full`), which conch, not looking, still takes for a command.
 */
const COMMAND = /^\/[A-Za-z0-9_][\w:-]*(?:\s|$)/;

/** Why words are never his by their wording alone, or undefined: led by a slash, a machine's frame, or conch's own wording. */
function notHisWording(text: string): string | undefined {
  const words = sentWords(text);
  if (words.startsWith("/")) return COMMAND.test(words) ? "it is a command" : "it starts with a slash, as a command does";
  if (MACHINE_FRAMES.test(unwrapPastedContent(text))) return "it holds a message a machine framed";
  if (CONCH_WORDING.test(words)) return "it is worded as conch's own messages are, so it can't be told from one";
  return undefined;
}

/** How long before a prompt's submission a send of the user's can have been typed and still be that prompt. */
export const SEND_MATCH_MS = 10 * 60_000;
/** How long a send that wasn't the user's is held against a late submission of the same words: a queued prompt's longest wait. */
export const SEND_HELD_MS = 24 * 60 * 60_000;
/**
 * A send shorter than this is looked for as the whole prompt, never inside one: conch's "yes" is in "yesterday was
 * fine", which has nothing of conch's in it.
 */
export const SEND_INSIDE_MIN = 24;

const heldFor = (send: DaemonSend): number => (TYLERS[send.origin] ? SEND_MATCH_MS : SEND_HELD_MS);

/**
 * Whether what the mic heard is left unconfirmed: a speaker was playing while it listened, so the words may be the
 * speaker's and not his. That includes a speaker heard while conch's own cue played, which may have hidden another
 * (the voice loop says `true` for both), whoever opened the window. Only when the speaker couldn't be read at all is
 * a window he opened himself taken as his, and one conch opened by itself is not.
 */
export function voiceUnconfirmed(window: { openedBy: "user" | "auto"; otherOutput: boolean | null }): boolean {
  return window.otherOutput === true || (window.otherOutput === null && window.openedBy === "auto");
}

/** The inbox with one more send of the daemon's, noted before the keys go in so the hook's report can't arrive first. */
export function noteSend(inbox: ChiefInbox, words: string, origin: SendOrigin, at: number, unconfirmed = false): ChiefInbox {
  const text = sentWords(words);
  if (!text) return inbox;
  const kept = (inbox.sends ?? []).filter((send) => at - send.at <= heldFor(send));
  const unsure = unconfirmed && TYLERS[origin] !== undefined;
  const send: DaemonSend = { origin, at, sha: sha(text), ...(!TYLERS[origin] || unsure ? { text } : {}), ...(unsure ? { unconfirmed: true as const } : {}) };
  return { ...inbox, sends: [...kept, send].slice(-INBOX_LIMITS.sends) };
}

/**
 * Whether a prompt the chief session took is the user's own, to file, and the sends left once it has answered for its
 * own. A send that wasn't his found in the words makes none of them his (his draft with an agent's message typed
 * after it, his send joined to a queued task), and is used up by that submission, so the same words from him later
 * are his. A short one is found only as the whole prompt (`SEND_INSIDE_MIN`). A send of his is this prompt only when
 * the whole words are the same; words the mic heard over other sound leave any prompt they are in unconfirmed. Words
 * the daemon typed no part of came from the keyboard.
 */
export function captureVerdict(prompt: { text: string; at: number; sends: readonly DaemonSend[] }):
  ({ file: true; source: ItemSource } | { file: false; why: string; conchs?: true }) & { sends: DaemonSend[] } {
  const words = sentWords(prompt.text);
  const whole = sha(words);
  const live = (send: DaemonSend) => send.at <= prompt.at && prompt.at - send.at <= heldFor(send);
  // The floor is for conch's own short sends ("yes"), which would otherwise block his "yesterday". What the mic heard
  // in a window an agent opened, or over other sound, is found at any length: it is the words themselves in doubt.
  const inside = (send: DaemonSend) => send.sha === whole
    || (send.text !== undefined && (send.text.length >= SEND_INSIDE_MIN || send.origin === "agent-wake" || send.unconfirmed === true) && words.includes(send.text));
  const others = prompt.sends.filter((send) => live(send) && !TYLERS[send.origin] && inside(send));
  // The earliest: what the daemon types is submitted in the order it was typed.
  const mine = others.length ? undefined : prompt.sends.find((send) => live(send) && TYLERS[send.origin] && send.sha === whole);
  const unsure = prompt.sends.filter((send) => live(send) && send.unconfirmed && send !== mine && inside(send));
  const sends = prompt.sends.filter((send) => send !== mine && !others.includes(send) && !unsure.includes(send));
  const no = (why: string) => ({ file: false as const, why, sends });
  if (!words) return no("it is empty");
  if (others.length) {
    const origins = [...new Set(others.map((send) => send.origin))];
    // The Mac app's send that didn't say it was the composer's may be his, from an app that doesn't say so yet; one that
    // said it was the app's from a process that couldn't be verified as the app may be his too, or a forgery.
    const why = origins.every((origin) => origin === "mac-app")
      ? "it came from a part of conch's Mac app that isn't a session's composer, or from a Mac app older than this conch"
      : origins.every((origin) => origin === "unverified") ? "conch couldn't verify this came from its Mac app"
      : `it holds words conch typed (${origins.join(", ")})`;
    // `conchs`: nothing of his was in it (conch's own send, whole), so there is nothing to tell him of.
    const maybeHis = (send: DaemonSend) => send.origin === "mac-app" || send.origin === "unverified";
    return { ...no(why), ...(others.some((send) => send.sha === whole && !maybeHis(send)) ? { conchs: true as const } : {}) };
  }
  if (prompt.text.length > INBOX_LIMITS.text) return no("it is longer than an item holds");
  // A command is the session's own, with nothing to tell him; a prompt that only starts with a slash is his to say again.
  if (COMMAND.test(words)) return { ...no("it is a command"), conchs: true as const };
  const wording = notHisWording(prompt.text);
  if (wording) return no(wording);
  // What the mic heard over other sound may be a speaker's words, and nothing he can do confirms it: it is not filed,
  // and he is told to say it again (docs/chief-of-staff.md).
  if (mine?.unconfirmed || unsure.length) return no("it was heard while other audio played");
  return { file: true, source: mine ? TYLERS[mine.origin]! : "terminal", sends };
}

/** One more item, newest last; past the cap the oldest finished ones go first, and an open one is never dropped. */
export function fileItem(inbox: ChiefInbox, item: { id: string; text: string; at: number; source: ItemSource; unconfirmed?: true; evidence?: InboxItem["evidence"] }): ChiefInbox {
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
  /** Agents' words about it, kept apart from his (`ItemNote`). */
  notes?: ItemNote[];
  reviewedBy?: string;
  reviewNote?: ItemNote;
  reviewedVersions?: ReviewedVersion[];
  signedOffBy?: "user";
  held?: Omit<NonNullable<InboxItem["held"]>, "routeWhy">;
  notTold?: InboxItem["notTold"];
  unconfirmed?: true;
  /** The lead that handed it down to the caller's team, when a lead did: `why` is that lead's then, not the chief's. */
  routedBy?: string;
  /** The delivery that has this item now (`holder`) is to the caller. */
  routedToYou: boolean;
  /** Routed to the caller, and neither done nor dropped: the only state in which the caller should act on it. */
  yoursToActOn: boolean;
}

/**
 * The delivery that has an item now: the latest, unless it was taken back. One a lead handed down that was taken back
 * gives the item back to that lead, when its own delivery still stands, and so on up: a take-back of a hop returns it
 * a step, never past the chief's route. A daemon from before hops reads `by` as nothing, and the item as no one's.
 */
export function holder(item: Pick<InboxItem, "deliveries">): ItemDelivery | undefined {
  let index = item.deliveries.length - 1;
  while (index >= 0) {
    const one = item.deliveries[index]!;
    if (one.takenBack === undefined) return one;
    if (one.by === undefined) return undefined;
    index = item.deliveries.findLastIndex((earlier, at) => at < index && earlier.to === one.by);
  }
  return undefined;
}

export function showItem(item: InboxItem, caller: string): ShownItem {
  const routedToYou = holder(item)?.to === caller;
  const held = item.held ? { to: item.held.to, why: item.held.why, at: item.held.at,
    ...(item.held.tries !== undefined ? { tries: item.held.tries } : {}), ...(item.held.uncertain ? { uncertain: true as const } : {}) } : undefined;
  return {
    id: item.id, text: item.text, at: item.at, source: item.source, status: item.status,
    ...(item.owner ? { owner: item.owner } : {}), ...(item.route ? { why: item.route.why } : {}), ...(item.route?.by ? { routedBy: item.route.by } : {}), links: item.links,
    ...(item.notes?.length ? { notes: item.notes } : {}), ...(held ? { held } : {}), ...(item.notTold ? { notTold: item.notTold } : {}),
    ...(item.reviewedBy ? { reviewedBy: item.reviewedBy } : {}), ...(item.reviewNote ? { reviewNote: item.reviewNote } : {}),
    ...(item.reviewedVersions ? { reviewedVersions: item.reviewedVersions } : {}), ...(item.signedOffBy ? { signedOffBy: item.signedOffBy } : {}),
    ...(item.unconfirmed ? { unconfirmed: true as const } : {}),
    routedToYou,
    // An unconfirmed one is nobody's to act on until he says it was him.
    yoursToActOn: routedToYou && !item.unconfirmed && item.status !== "done" && item.status !== "dropped",
  };
}

/**
 * Who may read an item: the chief, and a session it was ever routed to. Anyone else is told there is no such item, so
 * The user's words aren't every session's to read by guessing ids.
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

/** A live session as capture reads it: a top-level row's key (`windowKey`), its process and its folder. */
export interface LiveRow { sessionId: string; pid?: number; cwd?: string }

/** Whether the recorded chief is among the last complete session read. Unknown before the first complete read. */
export function chiefRunning(id: string | undefined, live: readonly { sessionId: string; agentSessionId?: string }[] | null): boolean | undefined {
  if (live === null) return undefined;
  return id !== undefined && live.some((row) => parseWindowKey(row.sessionId).sessionId === id || row.agentSessionId === id);
}

/**
 * The one process that holds the chief's conversation, or why there is none to file from. Two windows on its id (a
 * second `claude --resume` of it) is not two chiefs: nothing is filed while both are open, since conch can't say
 * which of them a prompt was typed in. `live` is null until conch has read every running session once.
 */
export function chiefHolder(chief: ChiefInbox["chief"], live: readonly LiveRow[] | null): { row: LiveRow } | { why: string } {
  if (!chief) return { why: "there is no chief of staff" };
  if (!live) return { why: "conch hasn't yet read which sessions are running" };
  const holding = live.filter((row) => parseWindowKey(row.sessionId).sessionId === chief.sessionId);
  if (!holding.length) return { why: "the chief of staff isn't a running session" };
  if (holding.length > 1) return { why: `${holding.length} windows are open on the chief of staff's conversation; close all but one` };
  return { row: holding[0]! };
}

/** A folder as the disk names it, so a symlinked config folder and the path a session reports are one folder. */
function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * Why an agent's start or fork is refused, when it would put a session where the chief is: in the chief's folder, or
 * on the chief's conversation. The chief is the one session conch itself started there, and no other session's tools
 * make or copy one. Undefined: nothing to refuse.
 */
export function chiefStartRefusal(
  asked: { cwd?: string; resumeSessionId?: string; forkOf?: string },
  chief: ChiefInbox["chief"],
  chiefDir: string,
  canonical: (path: string) => string = canonicalPath,
): string | undefined {
  if (asked.cwd !== undefined && canonical(asked.cwd) === canonical(chiefDir)) return "that folder is conch's chief of staff's own: no other session is started in it";
  const names = [asked.resumeSessionId, asked.forkOf].filter((id): id is string => id !== undefined).map((id) => parseWindowKey(id).sessionId);
  if (chief && names.includes(chief.sessionId)) return "that is conch's chief of staff, which only the user resumes or forks";
  return undefined;
}

export interface ChiefCaptureDeps {
  file: InboxFile;
  /** Every live top-level session, or null before the first complete read of them. */
  live(): readonly LiveRow[] | null;
  /** The chief's own folder (chief-session.ts `chiefSessionDir`). */
  chiefDir: string;
  /**
   * The transcript of a conversation in the chief's folder, by its id, where the daemon itself finds it: never a path
   * a hook or the file named. Undefined when there is no such file there.
   */
  chiefTranscript(sessionId: string): string | undefined;
  /** The conversation a transcript says its own moved to (claude-title.ts `readContinuedIn`), when it did. */
  continuedIn?(path: string): string | undefined;
  /**
   * How many live processes Claude Code's registry has on a conversation, of every kind: a headless `claude -p
   * --resume` is one, and is no row. Null when the registry can't be read.
   */
  holders?(sessionId: string): number | null;
  /** Whether another session started this one, by the process tree or conch's own record (agent-close.ts). */
  startedByAnother?(sessionId: string): boolean;
  /** Tells the chief's hook which session it is (chief-session.ts `writeChiefHint`), or that there is none. */
  hint(sessionId: string | null): void;
  log(line: string): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  newId?(): string;
  canonical?(path: string): string;
  typedSince?: typeof claudeTypedPromptsSince;
  typedPrompts?: typeof claudeTypedPrompts;
}

/** How long a claim waits for the transcript to hold its words: the hook runs before Claude Code writes the prompt down. */
const EVIDENCE_WAIT_MS = 12_000;
/** A prompt's record is stamped when it was submitted, a little before its hook ran and the daemon heard. */
const EVIDENCE_SLACK_MS = 10_000;
/**
 * The most claims that wait for evidence at once. They share one read of the transcript, so a report costs its sender
 * as much as it costs conch. One more puts out the one that has waited longest: a prompt of his is written down within
 * a second or two of its report, so it is out only if this many newer reports came in that time.
 */
const EVIDENCE_WAITERS = 32;

type Claim = { sessionId: string; pid?: number; prompt?: string; promptDigest?: string };

/**
 * The daemon's side of the inbox: who the chief is, what conch typed into it, and what becomes an item.
 *
 * A hook's `working` with words is a claim, and anyone can run a hook (`conch hook` reads its payload from stdin). So a
 * claim is filed only on evidence the claimant doesn't supply: the session is the chief the daemon recorded; one live
 * process of any kind holds its conversation, in the chief's folder when conch first meets it, started by no other
 * session; the hook's fingerprint is of these words; and the conversation's own transcript, in the chief's folder,
 * wrote these whole words down as a prompt typed into it (delivery-evidence.ts `isTypedPromptRecord`). Then the words
 * themselves are judged (`captureVerdict`). Anything else is noted, without the words.
 *
 * The file is believed no further than that either. A chief it names is the chief only once met (`tend`), and an item
 * it holds is shown to nobody until the prompt it was filed from is found again (`verify`, `readable`).
 */
export class ChiefCapture {
  readonly #deps: ChiefCaptureDeps;
  /** The chief's process as this daemon has checked it: a recorded chief is taken on trust from no file. */
  #met: { sessionId: string; pid?: number } | undefined;
  /** The items this daemon filed, or found again in the chief's transcripts. */
  readonly #verified = new Set<string>();
  #verifying: Promise<void> | undefined;
  /** How many unshown items were last said to be waiting on a transcript that isn't there: said once per count. */
  #saidUnshown = 0;
  /** Claims waiting for the transcript to hold their words, oldest first, and the one loop that reads it for them. */
  readonly #waiting: Array<{ words: string; came: number; session: string; waited: number; settle(found: { id: string } | null): void }> = [];
  #reading = false;
  /** Records handed to a claim that hasn't saved yet: no second claim stands on one. */
  readonly #handed = new Set<string>();

  constructor(deps: ChiefCaptureDeps) {
    this.#deps = deps;
    this.tend();
  }

  get inbox(): ChiefInbox { return this.#deps.file.inbox; }
  /** The inbox as anyone may be shown it, or act on it: an item not yet found in the chief's transcript is left out. */
  readable(): ChiefInbox { return { ...this.inbox, items: this.inbox.items.filter((item) => this.#verified.has(item.id)) }; }
  /** Items in the file not yet found again in the chief's transcript: neither shown nor dropped, until `verify` can say. */
  unverified(): ReadonlySet<string> { return new Set(this.inbox.items.filter((item) => !this.#verified.has(item.id)).map((item) => item.id)); }
  #now(): number { return (this.#deps.now ?? Date.now)(); }
  #save(next: ChiefInbox): void { this.#deps.file.save(next); }
  #same(a: string | undefined, b: string): boolean {
    const canonical = this.#deps.canonical ?? canonicalPath;
    return a !== undefined && canonical(a) === canonical(b);
  }

  isChief(sessionId: string): boolean {
    const chief = this.inbox.chief?.sessionId;
    return chief !== undefined && parseWindowKey(sessionId).sessionId === chief;
  }

  /**
   * Whether this is the chief this daemon has met (`tend`), running now as the one window on its conversation, in the
   * process it was met in. A recorded chief has no restart authority until then. Only reads: `tend` is what changes it.
   */
  met(sessionId: string): boolean {
    const chief = this.inbox.chief;
    const id = parseWindowKey(sessionId).sessionId;
    if (!chief || chief.sessionId !== id || this.#met?.sessionId !== id) return false;
    const held = chiefHolder(chief, this.#deps.live());
    return "row" in held && (this.#met.pid === undefined || held.row.pid === undefined || this.#met.pid === held.row.pid);
  }

  /** The session conch just saw start as the chief (daemon.ts `startChief`). */
  record(sessionId: string, pid?: number): void {
    const id = parseWindowKey(sessionId).sessionId;
    this.#save({ ...this.inbox, chief: { sessionId: id, since: this.#now(), ...(pid ? { pid } : {}) } });
    this.#met = { sessionId: id, ...(pid ? { pid } : {}) };
    this.#deps.hint(id);
  }

  /**
   * The recorded chief is not the chief after all (daemon.ts: conch's hooks never reached it): the record is dropped,
   * so nothing said there is filed as the user's and nothing it routes is sent.
   */
  forget(sessionId: string, why: string): boolean {
    const id = parseWindowKey(sessionId).sessionId;
    if (this.inbox.chief?.sessionId !== id) return false;
    const { chief: _dropped, ...rest } = this.inbox;
    this.#save(rest);
    this.#met = undefined;
    this.#deps.hint(null);
    this.#deps.log(`the session recorded as the chief of staff (${id}) is not the chief: ${why}`);
    return true;
  }

  /** What conch is about to type into a session, noted when that session is the chief. */
  typed(sessionId: string, words: string, origin: SendOrigin, unconfirmed = false): void {
    if (this.isChief(sessionId)) this.#save(noteSend(this.inbox, words, origin, this.#now(), unconfirmed));
  }

  /**
   * Finds again the prompt each item read from the file was filed from. One whose record is in a transcript in the
   * chief's folder, typed there, with the same words, is his; one whose record isn't there, or names none, or shares
   * one, was written into the file by something else, and is dropped. One whose transcript isn't there to read yet
   * stays unshown until it is.
   */
  verify(): Promise<void> {
    this.#verifying ??= this.#verify().catch((error) => this.#deps.log(`inbox: couldn't check the filed items: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { this.#verifying = undefined; });
    return this.#verifying;
  }

  /**
   * Whether a conversation is the chief's own: the recorded chief's, or one whose transcript, in the chief's folder,
   * says it moved on and whose moves end at the chief's. Any other session's transcript in that folder is not.
   */
  #chiefs(session: string): boolean {
    const chief = this.inbox.chief?.sessionId;
    const seen = new Set<string>();
    for (let at: string | undefined = session; chief && at && !seen.has(at) && seen.size < 16;) {
      if (at === chief) return true;
      seen.add(at);
      const path: string | undefined = this.#deps.chiefTranscript(at);
      at = path ? this.#deps.continuedIn?.(path) : undefined;
    }
    return false;
  }

  async #verify(): Promise<void> {
    const pending = this.inbox.items.filter((item) => !this.#verified.has(item.id));
    const chief = this.inbox.chief?.sessionId;
    // Nothing is checked against a conversation until there is a chief to say whose it is.
    if (!pending.length || !chief) return;
    const drop = new Set<string>();
    const records = new Set(this.inbox.items.filter((item) => this.#verified.has(item.id)).map((item) => item.evidence?.record));
    const conchs = new Set(this.inbox.conchs ?? []);
    const typed = new Set((this.inbox.sends ?? []).filter((send) => !TYLERS[send.origin]).map((send) => send.sha));
    let unshown = 0;
    for (const session of new Set(pending.map((item) => item.evidence?.session))) {
      const items = pending.filter((item) => item.evidence?.session === session);
      const path = session !== undefined && this.#chiefs(session) ? this.#deps.chiefTranscript(session) : undefined;
      // Filed from no prompt at all, it is dropped. Filed from a conversation that isn't there to read, or isn't the
      // chief's as far as its transcripts say, it stays unshown: a transcript may yet turn up, and nothing is lost.
      if (session !== undefined && !path) { unshown += items.length; continue; }
      const found = path ? await (this.#deps.typedPrompts ?? claudeTypedPrompts)(path, new Set(items.map((item) => item.evidence!.record))) : new Map<string, string>();
      if (!found) { unshown += items.length; continue; }
      for (const item of items) {
        const record = item.evidence?.record;
        const words = sentWords(item.text);
        // His: a typed prompt of the chief's with these words, that no other item stands on, that conch's ledger
        // doesn't know as its own typing (an approval, a team's task: typed by keys, so recorded as typed), and that
        // isn't in a wording that is never his, which no edit of the ledger can change (`notHisWording`).
        const his = record !== undefined && !records.has(record) && !conchs.has(record) && !typed.has(sha(words))
          && found.get(record) === words && notHisWording(item.text) === undefined;
        if (his) { this.#verified.add(item.id); records.add(record); } else drop.add(item.id);
      }
    }
    if (unshown && unshown !== this.#saidUnshown && this.#deps.chiefTranscript(chief)) {
      this.#deps.log(`inbox: ${unshown} item${unshown === 1 ? "" : "s"} in the inbox file can't be checked against the chief of staff's conversation (${unshown === 1 ? "its" : "their"} transcript isn't there, or isn't the chief's own), and ${unshown === 1 ? "is" : "are"} shown to nobody`);
    }
    this.#saidUnshown = unshown;
    if (!drop.size) return;
    this.#save({ ...this.inbox, items: this.inbox.items.filter((item) => !drop.has(item.id)) });
    this.#deps.log(`inbox: ${drop.size} item${drop.size === 1 ? "" : "s"} in the inbox file ${drop.size === 1 ? "was" : "were"} not filed from any prompt of the user's in the chief of staff's conversation, and ${drop.size === 1 ? "is" : "are"} dropped`);
  }

  /**
   * Keeps the record true to what is running, on each complete read of the sessions and before each claim.
   *
   * A chief this daemon hasn't met (read from the file at start, or resumed in a new process) is the chief only once
   * its process is seen in the chief's folder, started by no other session; one running anywhere else, or that some
   * session started, was never started by conch as the chief, and the record is dropped. A chief whose process now
   * holds another conversation (`/clear`) is followed to it.
   */
  tend(): { row: LiveRow } | { why: string } {
    if (this.inbox.items.some((item) => !this.#verified.has(item.id))) void this.verify();
    const chief = this.inbox.chief;
    const live = this.#deps.live();
    if (!chief) { this.#deps.hint(null); return { why: "there is no chief of staff" }; }
    const held = chiefHolder(chief, live);
    if (!("row" in held)) {
      // The same process, still in the chief's folder, under a new id: Claude Code started it a new conversation.
      const moved = live && this.#met?.pid ? live.filter((row) => row.pid === this.#met!.pid && this.#same(row.cwd, this.#deps.chiefDir)) : [];
      const gone = live ? !live.some((row) => parseWindowKey(row.sessionId).sessionId === chief.sessionId) : false;
      if (gone && moved.length === 1) {
        const next = parseWindowKey(moved[0]!.sessionId).sessionId;
        this.#deps.log(`the chief of staff's process started a new conversation: the chief is now ${next} (was ${chief.sessionId})`);
        this.record(next, moved[0]!.pid);
        return { row: moved[0]! };
      }
      return held;
    }
    const { row } = held;
    if (this.#met?.sessionId === chief.sessionId && (this.#met.pid === undefined || row.pid === undefined || this.#met.pid === row.pid)) {
      this.#deps.hint(chief.sessionId);
      return held;
    }
    const not = !this.#same(row.cwd, this.#deps.chiefDir) ? `is running in ${row.cwd ?? "a folder conch can't see"}, not the chief's own folder`
      : this.#deps.startedByAnother?.(row.sessionId) ? "was started by another session, and conch starts the chief itself" : undefined;
    if (not) {
      this.#deps.log(`the session recorded as the chief of staff (${chief.sessionId}) ${not}: it is not the chief, and the record is dropped`);
      const { chief: _dropped, ...rest } = this.inbox;
      this.#save(rest);
      this.#met = undefined;
      this.#deps.hint(null);
      return { why: "the session recorded as the chief of staff wasn't one conch started as the chief" };
    }
    this.#met = { sessionId: chief.sessionId, ...(row.pid ? { pid: row.pid } : {}) };
    if (row.pid && row.pid !== chief.pid) this.#save({ ...this.inbox, chief: { ...chief, pid: row.pid } });
    this.#deps.hint(chief.sessionId);
    return held;
  }

  /** A prompt the chief's conversation did take, not filed: his to hear of. */
  #unfiled(chars: number, why: string): void {
    this.#save({ ...this.inbox, unfiled: [...(this.inbox.unfiled ?? []), { at: this.#now(), chars, why }].slice(-INBOX_LIMITS.unfiled) });
    this.#deps.log(`inbox: a prompt to the chief of staff (${chars} chars) wasn't filed: ${why}`);
  }

  /**
   * A report nothing in the chief's conversation backed. Counted by reason, apart from `unfiled`: a report costs its
   * sender nothing, and a hundred of them must not push out the one line about a prompt of his.
   */
  #unproven(why: string): void {
    const kept = (this.inbox.unproven ?? []).filter((one) => one.why !== why);
    const count = (this.inbox.unproven ?? []).find((one) => one.why === why)?.count ?? 0;
    this.#save({ ...this.inbox, unproven: [...kept, { why, count: count + 1, last: this.#now() }].slice(-INBOX_LIMITS.unproven) });
    this.#deps.log(`inbox: a report of a prompt to the chief of staff came to nothing: ${why}`);
  }

  /**
   * The typed prompt in the chief's transcript that these words are, once it is there; null when it never comes.
   * Looked for at once, then with every other waiting claim by one reader (`#read`).
   */
  async #evidence(words: string, came: number, session: string): Promise<{ id: string } | null> {
    const at = await this.#match([{ words, came, session }]);
    if (at[0]) return at[0];
    return new Promise((settle) => {
      if (this.#waiting.length >= EVIDENCE_WAITERS) this.#waiting.shift()!.settle(null);
      this.#waiting.push({ words, came, session, waited: 0, settle });
      void this.#read();
    });
  }

  /** One read of each transcript asked about, and the record each claim stands on, if it is there: none stands on another's. */
  async #match(claims: ReadonlyArray<{ words: string; came: number; session: string }>): Promise<Array<{ id: string } | null>> {
    const read = new Map<string, Awaited<ReturnType<typeof claudeTypedPromptsSince>>>();
    for (const session of new Set(claims.map((claim) => claim.session))) {
      const since = Math.min(...claims.filter((claim) => claim.session === session).map((claim) => claim.came)) - EVIDENCE_SLACK_MS;
      read.set(session, await (this.#deps.typedSince ?? claudeTypedPromptsSince)(this.#deps.chiefTranscript(session), since));
    }
    const taken = new Set(this.inbox.evidence ?? []);
    return claims.map((claim) => {
      const record = read.get(claim.session)!.find((one) => one.words === claim.words && one.at >= claim.came - EVIDENCE_SLACK_MS && !taken.has(one.id) && !this.#handed.has(one.id));
      if (!record) return null;
      this.#handed.add(record.id);
      return { id: record.id };
    });
  }

  async #read(): Promise<void> {
    if (this.#reading) return;
    this.#reading = true;
    const sleep = this.#deps.sleep ?? ((ms: number) => Bun.sleep(ms));
    try {
      while (this.#waiting.length) {
        await sleep(400);
        const asked = [...this.#waiting];
        const found = await this.#match(asked);
        asked.forEach((claim, index) => {
          claim.waited += 400;
          if (!found[index] && claim.waited < EVIDENCE_WAIT_MS) return;
          const at = this.#waiting.indexOf(claim);
          if (at < 0) { if (found[index]) this.#handed.delete(found[index]!.id); return; }
          this.#waiting.splice(at, 1);
          claim.settle(found[index] ?? null);
        });
      }
    } finally {
      this.#reading = false;
    }
  }

  /**
   * A session's hook says it took a prompt (`working`, from UserPromptSubmit). Each is judged by itself, from the
   * moment it came: one that waits for its evidence holds up no other. Resolves once this one is filed or noted as not.
   */
  claim(event: Claim): Promise<void> {
    return this.#judge(event, this.#now()).catch((error) => this.#deps.log(`inbox: a claim failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  async #judge(event: Claim, came: number): Promise<void> {
    if (event.prompt === undefined && !event.promptDigest) return;
    if (!this.isChief(event.sessionId)) {
      // The chief's own process under an id conch hasn't followed yet (`/clear`, a moment ago): said, not lost in silence.
      if (this.#met?.pid && event.pid === this.#met.pid && "row" in this.tend() && this.isChief(event.sessionId)) {
        this.#unproven("the chief of staff had just started a new conversation when a prompt came; say it again");
      } else if (event.prompt !== undefined) {
        this.#deps.log(`inbox: words came from a session that isn't the chief of staff (${event.prompt.length} chars); dropped`);
      }
      return;
    }
    // Everything a report can be turned away for is asked before any waiting.
    const text = event.prompt;
    if (text === undefined) return this.#unproven("a prompt's words didn't come with it: it was too long to send, or its hook didn't know it was the chief's");
    if (COMMAND.test(sentWords(text))) return;
    const held = this.tend();
    if (!("row" in held)) return this.#unproven(held.why);
    if (event.pid && held.row.pid && event.pid !== held.row.pid) return this.#unproven("a prompt was reported from a process that isn't the chief of staff's");
    const session = parseWindowKey(held.row.sessionId).sessionId;
    const holders = this.#deps.holders?.(session) ?? null;
    if (holders !== null && holders > 1) return this.#unproven(`${holders} processes hold the chief of staff's conversation, and conch can't say which one a prompt was given to; stop all but the chief's own`);
    if (!event.promptDigest || promptDigest(text) !== event.promptDigest) return this.#unproven("a prompt's words weren't the ones its hook fingerprinted");
    // The conversation itself, where the daemon finds it, has to have taken these words from its input box. Until it
    // has, the claim has touched nothing: no send is used up by a report nobody typed.
    const written = await this.#evidence(sentWords(text), came, session);
    if (!written) return this.#unproven("the chief of staff's conversation never recorded a reported prompt as one typed into it");
    this.#handed.delete(written.id);
    // From here to the save nothing waits: the sends are read and used up in one step.
    const at = this.#now();
    const verdict = captureVerdict({ text, at, sends: this.inbox.sends ?? [] });
    const used: ChiefInbox = { ...this.inbox, sends: verdict.sends, evidence: [...(this.inbox.evidence ?? []), written.id].slice(-INBOX_LIMITS.evidence) };
    if (!verdict.file) {
      // The record is kept as not his, so no item read from the file later can claim it was filed from it.
      this.#save({ ...used, conchs: [...(this.inbox.conchs ?? []), written.id].slice(-INBOX_LIMITS.evidence) });
      if (verdict.conchs) return this.#deps.log(`inbox: a prompt to the chief of staff (${text.length} chars) wasn't the user's: ${verdict.why}`);
      return this.#unfiled(text.length, verdict.why);
    }
    const id = this.#deps.newId?.() ?? `i-${crypto.randomUUID().slice(0, 8)}`;
    this.#verified.add(id);
    this.#save(fileItem(used, { id, text, at, source: verdict.source, evidence: { session, record: written.id } }));
    this.#deps.log(`inbox: filed ${id} (${verdict.source}, ${text.length} chars)`);
  }
}

/** What an item's owner, or the chief, may say it now is. */
export const UPDATE_STATUSES = ["working", "needs-you", "review", "done", "dropped"] as const;
export type UpdateStatus = (typeof UPDATE_STATUSES)[number];

/**
 * `conch agent inbox`, `route` and `roster`, as the daemon gets them. `caller` is the session the CLI verified; for a
 * route, a cancel, a take-back or an update it is only a cross-check of the process the daemon finds on the connection
 * (chief-route.ts `provenCaller`). No field
 * carries his words, and none is ever typed as them: a route names an item and a session, and the daemon copies the
 * item's own text (chief-route.ts). A why, a note or a link is an agent's, kept and shown as an agent's.
 */
export type ChiefInboxRequest =
  | { kind: "chief-inbox"; action: "list"; caller: string; all?: true }
  | { kind: "chief-inbox"; action: "digest"; caller: string; since?: string }
  | { kind: "chief-inbox"; action: "show"; caller: string; id: string }
  | { kind: "chief-inbox"; action: "update"; caller: string; id: string; status: UpdateStatus; note?: string; links?: InboxItem["links"] }
  | { kind: "chief-inbox"; action: "review"; caller: string; id: string; verdict: "pass" | "back"; forUser?: true; note?: string; links?: InboxItem["links"] }
  | { kind: "chief-inbox"; action: "route"; caller: string; id: string; to: string; why: string; confidence?: number }
  | { kind: "chief-inbox"; action: "cancel"; caller: string; id: string }
  | { kind: "chief-inbox"; action: "take-back"; caller: string; id: string; why?: string }
  | { kind: "chief-inbox"; action: "roster" };

const ACTIONS = "list, digest, show, update, review, route, cancel, take-back or roster";
// A session's id as conch keys it (a shared one's window adds `#pid`); a filing's id is the journal's
// (records-receipts.ts `reviewIdentity`) and an artifact's the 16 hex digits deliverables.ts `artifactIdentity` makes.
const SESSION_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}(?:#[1-9][0-9]{0,9})?$/;
const ARTIFACT_REF = /^[0-9a-f]{16}$/;
function filingRef(ref: string): boolean {
  let parts: unknown;
  try { parts = JSON.parse(ref); } catch { return false; }
  return Array.isArray(parts) && parts.length === 3 && typeof parts[0] === "string" && SESSION_REF.test(parts[0])
    && time(parts[1]) && typeof parts[2] === "string" && /^[0-9a-f]{64}$/.test(parts[2]) && JSON.stringify(parts) === ref;
}

/**
 * Why a link's ref won't do for its kind, or undefined when it will. An agent writes the ref and the apps open it with a
 * click, so each kind holds only what its app opens: pr and url an http(s) URL with no name or password in it, as a
 * notice's link (notice-wire.ts); atlas a page's Atlas path (atlas-copies.ts), never a path on this Mac; session a
 * session's id; deliverable a filing's or an artifact's id, as `conch agent deliverables` lists them. A link stored
 * before this was checked is kept, and published as not openable (chief-inbox-summary.ts).
 */
export function inboxLinkRefusal(kind: LinkKind, ref: string): string | undefined {
  switch (kind) {
    case "pr":
    case "url": {
      const error = noticeLinkError(ref);
      return error ? `a ${kind} ${error}` : undefined;
    }
    case "atlas":
      return /^[/~]/.test(ref) || !atlasPagePath(ref).ok
        ? "an atlas link is a page's Atlas path, like projects/conch/plan.md: no scheme, no leading / or ~, no .." : undefined;
    case "session":
      return SESSION_REF.test(ref) ? undefined : "a session link is a session's id";
    case "deliverable":
      return ARTIFACT_REF.test(ref) || filingRef(ref) ? undefined
        : "a deliverable link is a filing's id or an artifact's, as conch agent deliverables lists them";
  }
}

/** Not this request at all (null), what was wrong with it, or the request. */
/**
 * An agent's line another agent reads (a route's why, an item's note): one visible line, and nothing in it a reader can't
 * see, since a model reads zero-width and Unicode tag characters the user never would.
 */
const visibleLine = (value: unknown, max: number): value is string => oneLine(value, max) && !/[\p{Cf}\p{Co}\p{Cn}]/u.test(value);

export function decodeChiefInboxRequest(body: unknown): ChiefInboxRequest | { error: string } | null {
  if (!object(body) || body.kind !== "chief-inbox") return null;
  // Anyone may read who is on what.
  if (body.action === "roster") return { kind: "chief-inbox", action: "roster" };
  if (!key(body.caller)) return { error: "caller is the calling session's id" };
  const caller = body.caller;
  if (body.action === "list") {
    if (body.all !== undefined && body.all !== true) return { error: "all is true when present" };
    return { kind: "chief-inbox", action: "list", caller, ...(body.all ? { all: true as const } : {}) };
  }
  if (body.action === "digest") {
    if (body.since !== undefined && (typeof body.since !== "string" || body.since.length > 64 || !Number.isFinite(parseSince(body.since, 0)))) {
      return { error: "since is a span like 24h or 7d, or a date" };
    }
    return { kind: "chief-inbox", action: "digest", caller, ...(body.since !== undefined ? { since: body.since as string } : {}) };
  }
  if (typeof body.action !== "string" || !["show", "update", "review", "route", "cancel", "take-back"].includes(body.action)) return { error: `action is ${ACTIONS}` };
  if (!key(body.id)) return { error: "id is the item's id" };
  const id = body.id;
  switch (body.action) {
    case "show": return { kind: "chief-inbox", action: "show", caller, id };
    case "cancel": return { kind: "chief-inbox", action: "cancel", caller, id };
    case "take-back":
      if (body.why !== undefined && !visibleLine(body.why, INBOX_LIMITS.why)) return { error: `why is one visible line of at most ${INBOX_LIMITS.why} characters` };
      return { kind: "chief-inbox", action: "take-back", caller, id, ...(body.why !== undefined ? { why: body.why as string } : {}) };
    case "route":
      if (!key(body.to)) return { error: "to is the session to route it to" };
      if (!visibleLine(body.why, INBOX_LIMITS.why)) return { error: `why is one visible line of at most ${INBOX_LIMITS.why} characters: why this session` };
      if (body.confidence !== undefined && (typeof body.confidence !== "number" || !(body.confidence >= 0 && body.confidence <= 1))) return { error: "confidence is a number from 0 to 1" };
      return { kind: "chief-inbox", action: "route", caller, id, to: body.to, why: body.why, ...(body.confidence !== undefined ? { confidence: body.confidence as number } : {}) };
  }
  if (body.action === "update" && !(UPDATE_STATUSES as readonly unknown[]).includes(body.status)) return { error: `status is ${UPDATE_STATUSES.join(", ")}` };
  if (body.action === "review") {
    if (body.verdict !== "pass" && body.verdict !== "back") return { error: "review is pass or back" };
    if (body.forUser !== undefined && body.forUser !== true) return { error: "forUser is true when present" };
    if (body.verdict === "back" && (!body.note || body.forUser || (Array.isArray(body.links) && body.links.length))) return { error: "review back needs a note, and takes no links or --for-user" };
  }
  // One line, as a why is: a note is shown under his words, and lines of its own could pass for more of them.
  if (body.note !== undefined && !visibleLine(body.note, INBOX_LIMITS.note)) return { error: `a note is one visible line of at most ${INBOX_LIMITS.note} characters` };
  const links = body.links;
  if (links !== undefined && (!Array.isArray(links) || links.length > INBOX_LIMITS.links
    || !links.every((one) => object(one) && KINDS.has(one.kind as string) && oneLine(one.ref, INBOX_LIMITS.link)))) {
    return { error: `links are at most ${INBOX_LIMITS.links} of { kind: ${LINK_KINDS.join(" | ")}, ref }` };
  }
  for (const one of (links ?? []) as Array<{ kind: LinkKind; ref: string }>) {
    const refusal = inboxLinkRefusal(one.kind, one.ref.trim());
    if (refusal) return { error: `--link ${one.kind} ${one.ref.trim()}: ${refusal}` };
  }
  const checkedLinks = links?.length ? { links: (links as Array<{ kind: LinkKind; ref: string }>).map((one) => ({ kind: one.kind, ref: one.ref.trim() })) } : {};
  if (body.action === "review") return {
    kind: "chief-inbox", action: "review", caller, id, verdict: body.verdict as "pass" | "back",
    ...(body.forUser ? { forUser: true as const } : {}), ...(body.note !== undefined ? { note: body.note as string } : {}), ...checkedLinks,
  };
  return {
    kind: "chief-inbox", action: "update", caller, id, status: body.status as UpdateStatus,
    ...(body.note !== undefined ? { note: body.note as string } : {}),
    ...checkedLinks,
  };
}

/**
 * A route the chief made that hasn't gone yet (chief-route.ts): where it goes and how long until it is tried, and, once
 * a try was held for a reason that passes (the Mac in use, a dialog open), why it is waiting and until when it is tried.
 */
export interface PendingShown { to: string; toLabel?: string; inSeconds: number; waiting?: { why: string; tries: number; untilSeconds: number } }

/** A take-back's note conch is still trying to type (chief-route.ts `tellingFor`): its tries, when the next is, until when. */
export interface TellingShown { tries: number; inSeconds: number; untilSeconds: number }

/** Current status counts and the requested interval's completions; old completions have no known completion time. */
export function answerChiefDigest(
  inbox: ChiefInbox, request: Extract<ChiefInboxRequest, { action: "digest" }>, now = Date.now(),
  labelOf: (sessionId: string) => string | undefined = () => undefined,
  pendingOf: (id: string) => PendingShown | undefined = () => undefined,
): Record<string, unknown> {
  if (inbox.chief?.sessionId !== parseWindowKey(request.caller).sessionId) return { kind: "chief-inbox-error", error: "only the chief of staff reads the digest" };
  const since = parseSince(request.since ?? "24h", now);
  if (since === null || !Number.isFinite(since) || since > now) return { kind: "chief-inbox-error", error: "since must be a span or date in the past" };
  const counts: Record<ItemStatus | "routing", number> = { new: 0, routing: 0, routed: 0, working: 0, "needs-you": 0, review: 0, ready: 0, done: 0, dropped: 0 };
  const status = (item: InboxItem) => pendingOf(item.id) ? "routing" as const : item.status;
  for (const item of inbox.items) {
    const state = status(item);
    if (!Object.hasOwn(counts, state)) Object.defineProperty(counts, state, { value: 0, writable: true, enumerable: true, configurable: true });
    counts[state]! += 1;
  }
  const open = inbox.items.filter((item) => item.status !== "done" && item.status !== "dropped").sort((a, b) => a.at - b.at);
  // A digest is counts and item metadata, never the user's message text.
  const summary = (item: InboxItem) => ({ id: item.id, status: status(item), at: item.at,
    ...(item.unconfirmed ? { unconfirmed: true as const } : {}),
    ...(item.owner ? { owner: item.owner.sessionId, ...(labelOf(item.owner.sessionId) ? { ownerLabel: labelOf(item.owner.sessionId) } : {}) } : {}) });
  const finished = inbox.items.filter((item) => item.status === "done" && item.statusAt !== undefined && item.statusAt >= since && item.statusAt <= now)
    .sort((a, b) => b.statusAt! - a.statusAt!).map((item) => ({ id: item.id, at: item.statusAt, links: item.links, reviewed: !!item.reviewedBy, signedOff: item.signedOffBy === "user" }));
  const finishedUnknown = inbox.items.filter((item) => item.status === "done" && item.statusAt === undefined)
    .map((item) => ({ id: item.id, links: item.links, reviewed: !!item.reviewedBy, signedOff: item.signedOffBy === "user" }));
  // Socket replies have a 64 KiB ceiling. Keep complete entries and say how many did not fit; never silently cut a link.
  const limit = <T>(items: T[], bytes: number) => {
    const kept: T[] = [];
    let used = 2;
    for (const item of items) {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (used + size <= bytes) { kept.push(item); used += size; }
    }
    return { kept, omitted: items.length - kept.length };
  };
  const recent = limit(finished, 12_000);
  const undated = limit(finishedUnknown, 12_000);
  const waiting = limit(open.filter((item) => status(item) === "needs-you" || status(item) === "ready").map(summary), 12_000);
  const longest = limit(open.slice(0, 10).map(summary), 8_000);
  const omitted = { finished: recent.omitted, finishedUnknown: undated.omitted, waiting: waiting.omitted, longestOpen: longest.omitted };
  // A send is in the cohort by when it landed, and stands if that delivery has not since been taken back. Older
  // deliveries predate the proposal journal and are included without inventing a proposal or cancellation for them.
  const between = (at: number | undefined) => at !== undefined && at >= since && at <= now;
  const history = inbox.items.flatMap((item) => item.routeHistory ?? []);
  const old = inbox.items.flatMap((item) => item.deliveries.filter((delivery) =>
    !(item.routeHistory ?? []).some((route) => route.to === delivery.to && route.sentAt === delivery.at)));
  const sent = history.filter((route) => between(route.sentAt));
  const oldSent = old.filter((delivery) => between(delivery.at));
  const totalSent = sent.length + oldSent.length;
  const stood = sent.filter((route) => route.takenBackAt === undefined).length + oldSent.filter((delivery) => delivery.takenBack === undefined).length;
  const routes = { proposed: history.filter((route) => between(route.at)).length, sent: totalSent,
    cancelled: history.filter((route) => between(route.cancelledAt)).length,
    takenBack: history.filter((route) => between(route.takenBackAt)).length + old.filter((delivery) => between(delivery.takenBack)).length,
    stood, shareStood: totalSent ? stood / totalSent : null };
  return { kind: "chief-inbox", digest: { since, until: now, counts, finished: recent.kept, finishedUnknown: undated.kept,
    waiting: waiting.kept, longestOpen: longest.kept, routes, ...(Object.values(omitted).some(Boolean) ? { omitted } : {}) } };
}

/**
 * The daemon's answer to a list or a show, from its memory. An item the caller may not read is answered in the words an
 * id nobody filed gets, so asking tells a session nothing about what the user said to someone else.
 */
export function answerChiefInbox(
  inbox: ChiefInbox,
  request: Extract<ChiefInboxRequest, { action: "list" | "show" }>,
  labelOf: (sessionId: string) => string | undefined,
  pendingOf: (id: string) => PendingShown | undefined = () => undefined,
  tellingOf: (id: string) => TellingShown | undefined = () => undefined,
): Record<string, unknown> {
  const caller = parseWindowKey(request.caller).sessionId;
  const mine = inbox.chief?.sessionId === caller;
  const labelled = (item: ShownItem) => {
    const ownerLabel = item.owner ? labelOf(item.owner.sessionId) : undefined;
    const heldLabel = item.held ? labelOf(item.held.to) : undefined;
    const untoldLabel = item.notTold ? labelOf(item.notTold.to) : undefined;
    // A note conch is still trying to type into the session it was taken back from: the chief's to see.
    const trying = item.notTold && mine ? tellingOf(item.id) : undefined;
    // A route waiting out its delay is the chief's to see, and stop.
    const pending = mine ? pendingOf(item.id) : undefined;
    // Each note says whose it is; the chief's says so plainly, as it is the one a lead might take for an instruction.
    const notes = item.notes?.map((note) => ({ ...note, ...(labelOf(note.by) ? { byLabel: labelOf(note.by) } : {}),
      ...(note.by === "conch" ? { byConch: true as const } : {}),
      ...(inbox.chief && parseWindowKey(note.by).sessionId === inbox.chief.sessionId ? { byChief: true as const } : {}) }));
    // On its way, it is routing, not new: a hold from an earlier try is the route's waiting now.
    const { held: _held, ...rest } = item;
    return {
      ...(pending ? { ...rest, status: "routing", pending } : item),
      ...(ownerLabel ? { ownerLabel } : {}), ...(item.held && heldLabel && !pending ? { held: { ...item.held, toLabel: heldLabel } } : {}),
      ...(item.notTold && (untoldLabel || trying) ? { notTold: { ...item.notTold, ...(untoldLabel ? { toLabel: untoldLabel } : {}), ...(trying ? { trying } : {}) } } : {}),
      ...(notes ? { notes } : {}),
    };
  };
  if (request.action === "list") {
    // What wasn't filed is the chief's to tell him about: the latest of them (`INBOX_LIMITS.unfiled`), without the words.
    const unfiled = mine ? (inbox.unfiled ?? []) : [];
    const unproven = mine ? (inbox.unproven ?? []) : [];
    return {
      kind: "chief-inbox", items: listFor(inbox, caller, request.all === true).map(labelled),
      ...(unfiled.length ? { unfiled } : {}), ...(unproven.length ? { unproven } : {}),
    };
  }
  const item = itemFor(inbox, request.id, caller);
  return item ? { kind: "chief-inbox", item: labelled(item) } : { kind: "chief-inbox-error", error: `no such item: ${request.id}` };
}

/** A `chief-inbox` request and the daemon's one answer, over the socket. */
export function requestChiefInbox(socketPath: string, request: ChiefInboxRequest, timeoutMs = 10_000): ReturnType<typeof requestOfDaemon> {
  return requestOfDaemon(socketPath, request, (reply) => reply.kind === "chief-inbox" || reply.kind === "chief-inbox-error",
    "the daemon's answer wasn't about the inbox", timeoutMs);
}
