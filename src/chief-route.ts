import { randomBytes } from "node:crypto";
import type { ChiefEvent } from "./chief-notify.ts";
import type { PublishedChiefPending } from "./chief-inbox-summary.ts";
import { CHIEF_OF_STAFF } from "./agent-instructions.ts";
import { unverified, type CallerBinding } from "./caller-session.ts";
import {
  holder, INBOX_LIMITS, itemFor, showItem, type ChiefInbox, type ChiefInboxRequest, type InboxFile, type InboxItem, type PendingShown, type StoredRoute,
  type TellingShown,
} from "./chief-inbox.ts";
import { deliverableFingerprint, versionChanged, versionedLink, type VersionCheck } from "./chief-review-versions.ts";
import { CHIEF_ROUTE_DELAY } from "./chief-session.ts";
import { CONTROL_FRAME_MAX_BYTES } from "./control-framing.ts";
import { peerProofText, peerProofUnavailable } from "./socket-ownership.ts";
import { promptDigest } from "./delivery-evidence.ts";
import { escapeAttribute } from "./peer-messages.ts";
import { ledTeam, listFocusGroups, teamDescendants, type FocusPriority, type SidebarGroups } from "./sidebar-groups.ts";
import type { SessionReview } from "./panel.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * The chief of staff's routes: one of the user's inbox items, typed into the session that should do it (2026-11-29).
 *
 * The user wanted his messages passed word for word to the right team lead. The authority is the inbox, not the frame
 * around the words: a route names an item and a session, never text, and only the daemon delivers, copying the item's
 * own words byte for byte (`routedFrame`). No request, field or handler supplies words that are typed as his; what the
 * chief or a lead writes (a why, a note, a link) is kept on the item as an agent's, one line each.
 *
 * A route is shown before it is sent: it waits `chief-route-delay` seconds (never less than `CHIEF_ROUTE_DELAY.min`),
 * so the chief can tell him where it is going and "no" stops it. A try that is held for a reason that passes (the Mac
 * in use, so a Terminal window can't be raised; a dialog open in the session) is tried again every `ROUTE_RETRY.everyMs`
 * for `ROUTE_RETRY.forMs`, the item showing as routing meanwhile; any other reason holds it at once (`InboxItem.held`).
 * One that may have gone in (`uncertain`) is never tried again by conch: the chief looks at the session first. Every
 * try asks again whether the item, the session and the chief are still what they were. A take-back's note to the
 * session that had the item is tried again on the same rule.
 *
 * Routes on their way are written through with the inbox (`StoredRoute`), and the file always says what memory does: a
 * route refused because it couldn't be saved is not kept, and a save that failed is tried again until one lands. A
 * daemon that starts shows the routes it read back as on their way at once, so the chief can cancel or take one back
 * before anything is sent. It sends none of them until it has met the chief that made them and found the item in the
 * chief's conversation again (`resume`), and then only once the chief has been told it resumed: the notice has landed
 * in the chief (chief-notify.ts, `noticeLanded`), and from then it waits at least today's `chief-route-delay` again.
 * One older than `ROUTE_RESUME_MAX_AGE_MS` before that happens is held instead, and so is every one read back while
 * `chief-notify` is off, since the chief can't be told; one whose item is gone or closed is forgotten, and one the
 * daemon stopped while typing may have gone in, so it is held and never typed again.
 *
 * 2026-12-08: a team's lead may hand an item it has now down to the lead of a team under its own (sidebar-groups.ts
 * `parent`), as the chief routes it: the same frame, delay, record and controls, the hop journaled on the item (`by`).
 * Never sideways, up, to a member, or an item it hasn't got; everything else about a route stays the chief's. Taken
 * back, the item is that lead's again (chief-inbox.ts `holder`).
 */

/** The tag's suffix: 8 hex digits from the system's CSPRNG. Not a secret; it only keeps his words from closing the frame. */
export function frameSuffix(): string {
  return randomBytes(4).toString("hex");
}

/** The most a framed item may be: what one control frame carries (control-framing.ts), the most any send of his reaches the daemon in. */
export const ROUTE_MAX_BYTES = CONTROL_FRAME_MAX_BYTES;

/** The ids conch makes (`i-` and hex): an id read from the file that isn't plain is never typed into a session. */
const PLAIN_ID = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * His words as the session they are routed to gets them: a `from-user-…` tag naming the item, his text exactly as it
 * was filed (nothing trimmed or escaped), the closing tag, then conch's note on what the block is and how to check it.
 * The suffix is picked again until neither its opening nor its closing tag is anywhere in his words, in any case, so
 * nothing he said can end the block early or open another. Null when no suffix would do (an RNG that only collides).
 */
export function routedFrame(item: Pick<InboxItem, "id" | "text">, suffix: () => string = frameSuffix): string | null {
  const words = item.text.toLowerCase();
  for (let tries = 0; tries < 32; tries += 1) {
    const tag = `from-user-${suffix().toLowerCase()}`;
    if (words.includes(`<${tag}`) || words.includes(`</${tag}`)) continue;
    return `<${tag} item="${escapeAttribute(item.id)}" via="conch chief of staff">\n${item.text}\n</${tag}>\n\n${CHIEF_OF_STAFF.routedNote(item.id)}`;
  }
  return null;
}

/** A live row conch shows, as a route reads it. `id` is the row's: a session's id, or one window's key. */
export interface RouteSession {
  id: string;
  label: string;
  status?: string;
  cwd?: string;
  /** A subagent's row: nothing can be typed into it. */
  parentSessionId?: string;
  /** The process or Codex thread has ended, although its sidebar row still shows. */
  ended?: true;
}

/** A closed row can still be inspected, but it is no destination for a route. */
export function liveRouteSessions(sessions: readonly RouteSession[]): RouteSession[] {
  return sessions.filter((row) => !row.ended);
}

/**
 * Whether a route's words landed. `reason` is the inject's own code (`TRANSIENT_ROUTE_REASONS` says which are tried
 * again); `uncertain`: they may have gone in, as when the keys were typed but the session was never seen to take them.
 */
export type RouteDelivery = { delivered: true } | { delivered: false; why: string; reason?: string; uncertain?: true };

/**
 * The reasons a try is held that pass by themselves: the Mac is in use, so the Terminal window a session runs in can't
 * be brought forward (`would-take-focus`); a permission prompt or a dialog is open in it; the Codex app was away a
 * moment. Any other (the session gone, its terminal left, a permission conch lacks, auto-submit off) holds at once.
 */
/** The reasons a try gives that are reached before any key: every other failure may have left the words typed. */
const NOTHING_TYPED: ReadonlySet<string> = new Set([
  "would-take-focus", "session-awaiting-permission", "session-awaiting-answer", "session-account-question", "hosted-app-unavailable",
  "session-not-routable", "window-not-focusable", "auto-submit-off", "target-gone",
]);

export const TRANSIENT_ROUTE_REASONS: Readonly<Record<string, (label: string) => string>> = {
  "would-take-focus": (label) => `"${label}" runs in a Terminal window, which conch doesn't bring forward while the user is at the Mac`,
  "session-awaiting-permission": (label) => `"${label}" has a permission prompt open`,
  "session-awaiting-answer": (label) => `"${label}" has a question or dialog open`,
  "session-account-question": (label) => `"${label}" is asking which account to use since the login changed`,
  "hosted-app-unavailable": (label) => `the Codex app isn't answering for "${label}"`,
};

/** How often a held route is tried again, and for how long after its first try. */
export const ROUTE_RETRY = { everyMs: 15_000, forMs: 10 * 60_000 } as const;

/** The oldest a route read back at start may be and still be sent: older, it is held for the chief to route again. */
const ROUTE_RESUME_MAX_AGE_MS = 15 * 60_000;

/** How long a take-back waits to hear whether the session that had the item was told. */
export const TAKE_BACK_TOLD_MS = 6_000;

/** How long conch looks for the session a route or an update came from before it refuses: one walk up the process table. */
export const PROVE_CALLER_MS = 6_000;
/** A walk slower than this is said in the log with how long it took, so a busy Mac can be told from a slow walk. */
const SLOW_WALK_MS = 2_000;
let slowWalk: ((ms: number, pid: number) => void) | undefined;
/** Where a slow walk is said (the daemon's log). */
export function onSlowCallerWalk(say: ((ms: number, pid: number) => void) | undefined): void { slowWalk = say; }

/**
 * The session a route, a cancel, a take-back or an update came from, proved, or why it is refused.
 *
 * These move his items, so the session a request names (`caller`) isn't taken at its word: any process of his can
 * write that line to the socket, and claim an owner's id to mark its item done. The daemon asks the kernel which
 * process opened the connection (`peerPid`, socket-ownership.ts `socketPeerPid`) and walks it up to the session it
 * runs under (`walk`, caller-session.ts): `conch agent …` in a session's shell is under that session, and so is its
 * MCP server. The session the request names must be that one; for a route, a cancel or a take-back (`chiefOnly`) it
 * must be the chief as well. An update's owner-or-chief rule is then applied to the session proved. A connection
 * conch can't place, or not in `PROVE_CALLER_MS`, is refused. The limit is how long conch waits, not what proves the
 * caller: it was 2 s until 2026-12-08, when a busy Mac had the chief's own routes refused for taking longer, so it is
 * 6 s, and a walk over 2 s is logged with its time. (Each command is a connection of its own, so there is nothing to
 * keep between requests on one.)
 */
export async function provenCaller(
  claimed: string,
  peerPid: number | null,
  deps: { walk(pid: number): Promise<CallerBinding>; isChief(sessionId: string): boolean; chiefOnly: boolean; timeoutMs?: number; chiefAction?: string },
): Promise<{ caller: string } | { error: string }> {
  const couldnt = (why: string) => ({ error: `conch couldn't tell which session is asking (${why}), so it changes none of the user's items for it: run this in your own session's shell` });
  // This Mac's kernel didn't answer the daemon's start-up check (socket-ownership.ts `verifyPeerProof`): nobody is proven.
  if (peerProofUnavailable() !== undefined) return { error: peerProofText() };
  if (peerPid === null) return couldnt("the connection didn't say which process opened it");
  const ms = deps.timeoutMs ?? PROVE_CALLER_MS;
  let stop = (): void => {};
  const late = new Promise<null>((resolve) => { const timer = setTimeout(() => resolve(null), ms); stop = () => clearTimeout(timer); });
  const walked = deps.walk(peerPid).catch((error: unknown) => unverified(error instanceof Error ? error.message : String(error)));
  const began = Date.now();
  void walked.then(() => { const took = Date.now() - began; if (took > SLOW_WALK_MS) slowWalk?.(took, peerPid); });
  const peer = await Promise.race([walked, late]).finally(stop);
  if (peer === null) return couldnt(`looking took over ${ms / 1_000} s; try again`);
  if (peer.status === "unverified") return couldnt(peer.reason);
  const from = peer.session.sessionId;
  if (deps.chiefOnly && !deps.isChief(from)) return { error: `only conch's chief of staff ${deps.chiefAction ?? "routes, cancels or takes back an item"}, and this came from session ${bare(from)}` };
  if (bare(claimed) !== bare(from)) return { error: `this says it is from ${claimed}, but it came from session ${bare(from)}: conch goes by the process that asked` };
  return { caller: from };
}

export interface ChiefRouterDeps {
  file: InboxFile;
  /** The inbox as anyone may act on it: only items found again in the chief's conversation (`ChiefCapture.readable`). */
  readable(): ChiefInbox;
  isChief(sessionId: string): boolean;
  /** The recorded chief has been met by this daemon, not merely read from the file. */
  metChief?(sessionId: string): boolean;
  /** Every live row, subagents' too. */
  sessions(): readonly RouteSession[];
  /** conch's help session, which takes no routed work. */
  isHelp(session: RouteSession): boolean;
  /** The project team a session is in, by its id. */
  groupOf(sessionId: string): string | undefined;
  /** The project teams, for a lead's hop down to a team under its own: none, and only the chief routes. */
  layout?(): SidebarGroups;
  /** `chief-route-delay`, read at each route and each resume. */
  delaySeconds(): number;
  /** `chief-notify`: off, a route read back can't be announced to the chief, so it is held. */
  notifying?(): boolean;
  /** These routes read back resumed, and wait for the chief to be told (chief-notify.ts `ChiefWake.resumed`). */
  resumed?(ids: string[]): void;
  /** Types words into a row's prompt, as a route's (send origin `route`), and says whether they landed. */
  deliver(session: RouteSession, text: string): Promise<RouteDelivery>;
  /** A notice is conch's own wording, not a routed copy of the user's words. */
  notifyOwner?(session: RouteSession, text: string): Promise<RouteDelivery>;
  /** Whether these words were seen to go into the row's conversation since `since` (its transcript): how a hop that may have gone in is confirmed. */
  landed?(session: RouteSession, since: number, text: string): Promise<boolean>;
  log(line: string): void;
  /** The published state should be drawn again. */
  changed?(): void;
  event?(event: ChiefEvent): void;
  /** Current, independently resolved versions of linked PRs and deliverables. */
  versions?(item: InboxItem, fresh?: boolean): Promise<VersionCheck>;
  now?(): number;
  /** Runs `run` after `ms`; the function it returns cancels it. */
  schedule?(ms: number, run: () => void): () => void;
  suffix?(): string;
}

/**
 * A route on its way: to whom, for which chief, the delay it was made with and when (`at`), when it is tried next, and,
 * once a try was held for a reason that passes, why it waits and since when. `stored`: read back from the file at start
 * and not resumed yet, so nothing is scheduled; a cancel or a take-back still reaches it. `announcing`: resumed, and
 * waiting for the chief to have been told so before its delay starts.
 */
interface Pending {
  to: RouteSession;
  chief: string;
  /** The lead handing it down, when it isn't the chief's route. */
  by?: string;
  why: string;
  confidence?: number;
  delay: number;
  at: number;
  due: number;
  cancel(): void;
  sending?: true;
  waiting?: { why: string; since: number; tries: number };
  stored?: true;
  announcing?: true;
}

const storedRoute = (id: string, pending: Pending): StoredRoute => ({
  id, to: pending.to.id, chief: pending.chief, ...(pending.by ? { by: pending.by } : {}), why: pending.why, delay: pending.delay, at: pending.at,
  state: pending.sending ? "sending" : pending.waiting ? "waiting" : "pending",
  ...(pending.waiting ? { waiting: pending.waiting } : {}), ...(pending.confidence !== undefined ? { confidence: pending.confidence } : {}),
});

/**
 * A take-back's note on its way to the session that had the item: the take-back it is for (`at`, when that delivery
 * was taken back, and its first try), how many tries it has had, and when it is tried next.
 */
interface Telling {
  id: string;
  to: string;
  label: string;
  at: number;
  tries: number;
  due: number;
  cancel(): void;
  sending?: true;
}
const tellingKey = (id: string, to: string) => `${id}\n${to}`;

type Answer = Record<string, unknown>;
const refused = (error: string): Answer => ({ kind: "chief-inbox-error", error });
const bare = (id: string) => parseWindowKey(id).sessionId;
const open = (item: InboxItem) => item.status !== "done" && item.status !== "dropped";
/** The item with no review on it: what a change of hands or a new version leaves of the chief's verdict and his sign-off. */
function withoutReview(item: InboxItem): InboxItem {
  const { reviewedBy: _by, reviewNote: _note, reviewId: _id, reviewedVersions: _versions, signedOffBy: _signed, ...rest } = item;
  return rest;
}
/** The delivery that has it now: the latest, unless it was taken back (a hop taken back is its lead's again). */
const holding = (item: InboxItem) => holder(item);

/** Change the matching proposal, leaving older or unrelated attempts alone. */
function markRoute(item: InboxItem, to: string, field: "sentAt" | "cancelledAt" | "takenBackAt", at: number, sentAt?: number,
  user?: { at: number; why: string }): InboxItem {
  const history = [...(item.routeHistory ?? [])];
  const index = history.findLastIndex((route) => route.to === to && (field === "takenBackAt"
    ? route.sentAt === sentAt && route.takenBackAt === undefined
    : route.sentAt === undefined && route.cancelledAt === undefined));
  if (index < 0) {
    if (!user || field !== "cancelledAt") return item; // Older deliveries remain deliveries, not invented proposals.
    history.push({ at: user.at, to, why: user.why, cancelledAt: at, cancelledBy: "user" });
  } else history[index] = { ...history[index]!, [field]: at,
    ...(user && field === "cancelledAt" ? { cancelledBy: "user" as const } : {}),
    ...(user && field === "takenBackAt" ? { takenBackBy: "user" as const } : {}) };
  return { ...item, routeHistory: history.slice(-INBOX_LIMITS.routeHistory) };
}

export class ChiefRouter {
  readonly #deps: ChiefRouterDeps;
  readonly #pending = new Map<string, Pending>();
  /** Routes read back as being typed when the daemon stopped: held at `resume`, never typed again. */
  readonly #interrupted = new Map<string, StoredRoute>();
  /** Take-back notes still being tried, by item and the session they go to. */
  readonly #telling = new Map<string, Telling>();
  /** Hops that may have gone in, looked for in their target's conversation, by item: each one's stop. */
  readonly #confirming = new Map<string, () => void>();
  /** The next try at writing what a failed save left only in memory. */
  #unsaved: (() => void) | undefined;

  constructor(deps: ChiefRouterDeps) {
    this.#deps = deps;
    // On their way from the moment they are read: listed, and cancelled or taken back, before anything resumes them.
    for (const route of deps.file.inbox.routes ?? []) {
      if (route.state === "sending") { this.#interrupted.set(route.id, route); continue; }
      const pending: Pending = {
        to: { id: route.to, label: route.to }, chief: route.chief, ...(route.by ? { by: route.by } : {}), why: route.why, delay: route.delay, at: route.at,
        ...(route.confidence !== undefined ? { confidence: route.confidence } : {}), ...(route.waiting ? { waiting: route.waiting } : {}),
        due: 0, cancel: () => {}, stored: true,
      };
      this.#pending.set(route.id, pending);
    }
    // With chief-notify off nothing can tell the chief they resumed, so none of them will be sent.
    if (deps.notifying && !deps.notifying()) {
      for (const [id, pending] of [...this.#pending]) {
        const item = deps.file.inbox.items.find((one) => one.id === id);
        if (item && open(item)) this.#hold(id, pending, "chief-notify is off, so conch couldn't tell the chief of staff the route was resuming after a restart");
        else this.#drop(id);
      }
    }
  }

  #now(): number { return (this.#deps.now ?? Date.now)(); }
  #schedule(ms: number, run: () => void): () => void {
    if (this.#deps.schedule) return this.#deps.schedule(ms, run);
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  }
  #label(sessionId: string): string {
    return this.#deps.sessions().find((row) => bare(row.id) === bare(sessionId))?.label ?? sessionId;
  }
  /** The live row a route goes to, by its exact id, when it is there. */
  #row(id: string): RouteSession | undefined {
    return this.#deps.sessions().find((row) => row.id === id);
  }
  /** Where a route goes, as words: the row's label now, else what it was when the route was made. */
  #toLabel(pending: Pending): string {
    return this.#row(pending.to.id)?.label ?? pending.to.label;
  }
  /** The label a notice may quote: the row's, or the one it had when the route was made; never a bare session id. */
  #noticeLabel(pending: Pending): { label?: string } {
    const label = this.#row(pending.to.id)?.label ?? (pending.to.label !== pending.to.id ? pending.to.label : undefined);
    return label ? { label } : {};
  }
  /** `chief-route-delay` now, in seconds: never sooner than the least, and never at once for a setting that isn't a number. */
  #delay(): number {
    const asked = this.#deps.delaySeconds();
    return typeof asked === "number" && Number.isFinite(asked)
      ? Math.min(CHIEF_ROUTE_DELAY.max, Math.max(CHIEF_ROUTE_DELAY.min, Math.round(asked))) : CHIEF_ROUTE_DELAY.default;
  }
  /** How long a route read back waits once resumed: its own wait, or its retry's, and never less than today's delay. */
  #resumeMs(pending: Pending): number {
    const own = pending.waiting ? Math.min(ROUTE_RETRY.everyMs, pending.waiting.since + ROUTE_RETRY.forMs - this.#now()) : pending.delay * 1_000;
    return Math.max(this.#delay() * 1_000, own);
  }
  /**
   * One item changed, in the inbox the daemon holds (never the filtered copy `readable` gives), with the routes on their
   * way as memory has them. A save that fails is tried again until one lands, so a restart never reads back a route
   * this daemon refused, cancelled or gave up on.
   */
  #save(id: string, change: (item: InboxItem) => InboxItem): boolean {
    const inbox = this.#deps.file.inbox;
    const routes = [...[...this.#pending].map(([one, pending]) => storedRoute(one, pending)), ...this.#interrupted.values()];
    const saved = this.#deps.file.save({ ...inbox, items: inbox.items.map((item) => (item.id === id ? change(item) : item)), routes });
    if (!saved && !this.#unsaved) {
      const retry = (): void => {
        this.#unsaved = undefined;
        if (!this.#deps.file.save(this.#deps.file.inbox)) this.#unsaved = this.#schedule(ROUTE_RETRY.everyMs, retry);
      };
      this.#unsaved = this.#schedule(ROUTE_RETRY.everyMs, retry);
    }
    this.#deps.changed?.();
    return saved;
  }
  #drop(id: string, change: (item: InboxItem) => InboxItem = (item) => item): void {
    this.#pending.get(id)?.cancel();
    this.#pending.delete(id);
    this.#save(id, change);
  }
  /** A route read back is held, not sent: the item says why, and the chief and the user are told. */
  #hold(id: string, pending: Pending, why: string, tries?: number): void {
    pending.cancel();
    this.#pending.delete(id);
    this.#save(id, (one) => ({ ...one, held: { to: bare(pending.to.id), why: why.slice(0, INBOX_LIMITS.why), at: this.#now(), routeWhy: pending.why, ...(tries ? { tries } : {}) } }));
    this.#deps.event?.({ id, kind: "route-gave-up", ...this.#noticeLabel(pending) });
    this.#deps.log(`inbox: ${id}'s route from before the restart is held: ${why}`);
  }
  #tooOld(): string {
    return `conch restarted, and the route was over ${ROUTE_RESUME_MAX_AGE_MS / 60_000} minutes old before the chief of staff was told it was resuming, too old to send without asking again`;
  }

  /**
   * The routes read back at start, once this daemon has met the chief and checked the inbox against its conversation
   * (`ChiefCapture.verify`): each is announced (and sent after its wait once the chief has been told, `noticeLanded`),
   * held, or forgotten, as the module's comment says. Asked again on each complete read of the sessions.
   */
  resume(): void {
    const chief = this.#deps.file.inbox.chief?.sessionId;
    if (!chief || !(this.#deps.metChief ?? this.#deps.isChief)(chief)) return;
    const now = this.#now();
    const exists = (id: string) => this.#deps.file.inbox.items.find((item) => item.id === id);
    for (const [id, route] of [...this.#interrupted]) {
      this.#interrupted.delete(id);
      const item = exists(id);
      if (!item || !open(item)) { this.#save(id, (one) => one); continue; }
      this.#save(id, (one) => ({ ...one, held: { to: bare(route.to), why: "the daemon stopped while typing it; it may have gone in", at: now, uncertain: true, routeWhy: route.why } }));
      const label = this.#row(route.to)?.label;
      this.#deps.event?.({ id, kind: "route-gave-up", uncertain: true, ...(label ? { label } : {}) });
      this.#deps.log(`inbox: ${id}'s route was being typed when the daemon stopped, so it is held: it may have gone in`);
    }
    const resumed: string[] = [];
    for (const [id, pending] of [...this.#pending]) {
      if (!pending.stored) continue;
      const item = exists(id);
      // The item gone (`verify` dropped it), closed, or the route another chief's: forgotten.
      if (!item || !open(item) || pending.chief !== chief) {
        this.#drop(id);
        this.#deps.log(`inbox: ${id}'s route from before the restart is forgotten: ${!item ? "the item is gone" : !open(item) ? `the item is ${item.status}` : "another chief of staff made it"}`);
        continue;
      }
      // Not found in the chief's conversation yet: it waits, listed, until it is.
      const readable = this.#deps.readable().items.find((one) => one.id === id);
      if (!readable) continue;
      const hold = (why: string, tries?: number): void => this.#hold(id, pending, why, tries);
      if (this.#deps.notifying && !this.#deps.notifying()) { hold("chief-notify is off, so conch couldn't tell the chief of staff the route was resuming after a restart"); continue; }
      if (pending.waiting && now - pending.waiting.since >= ROUTE_RETRY.forMs) { hold(`${pending.waiting.why}; conch tried for 10 minutes`, pending.waiting.tries); continue; }
      if (now - pending.at > ROUTE_RESUME_MAX_AGE_MS) { hold(this.#tooOld()); continue; }
      const routable = this.#routable(id, pending.by);
      if ("error" in routable) {
        if (!holding(readable) && PLAIN_ID.test(id)) hold(routable.error);
        else this.#drop(id);
        continue;
      }
      // Nothing is sent until the chief has been told; if that hasn't happened while the route is young enough, it is held.
      const row = this.#row(pending.to.id);
      delete pending.stored;
      pending.announcing = true;
      if (row) pending.to = row;
      pending.cancel = this.#schedule(Math.max(0, pending.at + ROUTE_RESUME_MAX_AGE_MS - now), () => {
        if (this.#pending.get(id) === pending && pending.announcing) this.#hold(id, pending, this.#tooOld());
      });
      resumed.push(id);
      this.#deps.log(`inbox: ${id}'s route from before the restart goes to "${pending.to.label}" once the chief of staff has been told`);
    }
    if (resumed.length) {
      this.#deps.resumed?.(resumed);
      this.#deps.changed?.();
    }
  }

  /**
   * The notice that a route read back resumed has landed in the chief (chief-notify.ts): from now it waits its delay,
   * at least today's `chief-route-delay`, and is sent.
   */
  noticeLanded(id: string): void {
    const pending = this.#pending.get(id);
    if (!pending?.announcing) return;
    pending.cancel();
    if (this.#now() - pending.at > ROUTE_RESUME_MAX_AGE_MS) return this.#hold(id, pending, this.#tooOld());
    delete pending.announcing;
    const ms = this.#resumeMs(pending);
    pending.due = this.#now() + ms;
    pending.cancel = this.#schedule(ms, () => void this.#send(id));
    this.#deps.log(`inbox: the chief of staff was told ${id}'s route resumed; it goes to "${pending.to.label}" in ${Math.ceil(ms / 1_000)} s`);
    this.#deps.changed?.();
  }

  /** `route`, `--cancel`, `--take-back` and `inbox update`. */
  handle(request: Extract<ChiefInboxRequest, { action: "route" | "cancel" | "take-back" | "update" | "review" }>): Answer | Promise<Answer> {
    switch (request.action) {
      case "route": return this.route(request);
      case "cancel": return this.cancel(request);
      case "take-back": return this.takeBack(request);
      case "update": return this.update(request);
      case "review": return this.review(request);
    }
  }

  /** The route on its way for an item, as the chief's list shows it. One not resumed yet shows the least it will wait. */
  pendingFor(id: string): PendingShown | undefined {
    const pending = this.#pending.get(id);
    if (!pending) return undefined;
    const seconds = (at: number) => Math.max(0, Math.ceil((at - this.#now()) / 1_000));
    return {
      to: bare(pending.to.id), toLabel: this.#toLabel(pending), inSeconds: seconds(pending.stored || pending.announcing ? this.#now() + this.#resumeMs(pending) : pending.due),
      ...(pending.waiting ? { waiting: { why: pending.waiting.why, tries: pending.waiting.tries, untilSeconds: seconds(pending.waiting.since + ROUTE_RETRY.forMs) } } : {}),
    };
  }

  /**
   * The route's public metadata, without the words being delivered. A restart has no running deadline yet. Only what
   * changes when the route does: its deadline, never the seconds left (`pendingFor`, the chief's own list, has those).
   */
  pendingForApps(id: string): PublishedChiefPending | undefined {
    const pending = this.#pending.get(id);
    if (!pending) return undefined;
    const paused = pending.stored || pending.announcing;
    const state = pending.sending ? "routing" : pending.waiting || paused ? "waiting" : "pending";
    return {
      to: bare(pending.to.id), why: pending.why, state,
      ...(!paused && !pending.sending ? { dueAt: pending.due } : {}),
      ...(paused ? { waitingWhy: "Waiting for the chief to be told the route resumed" } : pending.waiting ? { waitingWhy: pending.waiting.why } : {}),
    };
  }

  /** A take-back's note still being tried, as the chief's list shows it under the item's `notTold`: only that take-back's. */
  tellingFor(id: string): TellingShown | undefined {
    const notTold = this.#deps.file.inbox.items.find((item) => item.id === id)?.notTold;
    const telling = notTold ? this.#telling.get(tellingKey(id, notTold.to)) : undefined;
    if (!telling || telling.at !== notTold!.at) return undefined;
    const seconds = (at: number) => Math.max(0, Math.ceil((at - this.#now()) / 1_000));
    return { tries: telling.tries, inSeconds: seconds(telling.due), untilSeconds: seconds(telling.at + ROUTE_RETRY.forMs) };
  }

  /**
   * The routes on their way and the ones held, for the apps, by item id: the first try still to come (`pending`, with
   * whom it goes to and when), waiting to be tried again (`waiting`), and held for the chief to see to (`held`).
   */
  journal(inbox: ChiefInbox): { pending: Array<{ item: string; to: string; at: number }>; waiting: string[]; held: string[] } {
    const routes = [...this.#pending];
    return {
      pending: routes.filter(([, one]) => !one.waiting).map(([item, one]) => ({ item, to: bare(one.to.id), at: one.stored || one.announcing ? this.#now() + this.#resumeMs(one) : one.due })),
      waiting: routes.filter(([, one]) => one.waiting).map(([item]) => item),
      // A hop that may have gone in is held too, though the item is still its lead's: its card's Take back ends the hold.
      held: inbox.items.filter((item) => item.held && open(item) && (!holding(item) || (item.held.uncertain && item.held.by !== undefined)) && !this.#pending.has(item.id)).map((item) => item.id),
    };
  }

  /**
   * The item a route may send, or why not. Asked again at every try: in the seconds between, anything may change. A
   * lead's hop (`by`) sends only an item that is with that lead now, and says nothing else of one that isn't.
   */
  #routable(id: string, by?: string): { item: InboxItem } | { error: string } {
    const item = this.#deps.readable().items.find((one) => one.id === id);
    if (by !== undefined && (!item || holding(item)?.to !== bare(by))) return { error: `item ${id} isn't with you now: a lead hands down only an item routed to it that it still has` };
    if (by !== undefined && item?.held?.uncertain && item.held.by !== undefined) {
      return { error: `item ${id} may already be in "${this.#label(item.held.to)}": it isn't handed down again until conch sees it there, or the chief or the user takes it back` };
    }
    if (!item) {
      return this.#deps.file.inbox.items.some((one) => one.id === id)
        ? { error: `item ${id} hasn't been found in the chief of staff's own conversation yet, so it can't be routed` }
        : { error: `no such item: ${id}` };
    }
    if (!PLAIN_ID.test(id)) return { error: `item ${id}'s id isn't one conch makes, so it is never typed into a session` };
    if (!open(item)) return { error: `item ${id} is ${item.status}` };
    if (item.unconfirmed) return { error: `item ${id} was heard while something else was playing, so it is unconfirmed and can't be routed: ask the user to say or type it again` };
    const with_ = holding(item);
    if (with_ && by === undefined) return { error: `item ${id} is with "${this.#label(with_.to)}" already: route ${id} --take-back first` };
    return { item };
  }

  /** Why `by` may not hand an item to this row, or undefined: it leads a team under the one `by` leads. */
  #downTo(by: string, session: RouteSession): string | undefined {
    const layout = this.#deps.layout?.();
    const from = layout ? ledTeam(layout, by) : undefined;
    if (!layout || !from) return "only conch's chief of staff routes an item, or a team's lead down to a team under its own";
    const to = ledTeam(layout, session.id);
    if (!to || !teamDescendants(layout, from.id).includes(to.id)) {
      return `"${session.label}" doesn't lead a team under ${from.name}: a lead hands an item only down, to the lead of a team under its own`;
    }
    return undefined;
  }

  /** The row a route goes to, or why it can't. */
  #target(to: string): { session: RouteSession } | { error: string } {
    const rows = this.#deps.sessions();
    const exact = rows.find((row) => row.id === to);
    const windows = exact ? [exact] : rows.filter((row) => bare(row.id) === bare(to));
    if (!windows.length) return { error: `no live session is ${to}: conch agent roster lists them` };
    if (windows.length > 1) return { error: `${to} is open in ${windows.length} windows: name one by its id (${windows.map((row) => row.id).join(", ")})` };
    const session = windows[0]!;
    if (session.parentSessionId) return { error: `"${session.label}" is a subagent inside another session: route it to that session` };
    if (this.#deps.isChief(session.id)) return { error: "that is the chief of staff itself" };
    if (this.#deps.isHelp(session)) return { error: "that is conch's help session, which takes no routed work" };
    return { session };
  }

  route(request: Extract<ChiefInboxRequest, { action: "route" }>): Answer {
    // Anyone but the chief is a lead handing an item down (`#downTo`), or refused before anything of the item is said.
    const by = this.#deps.isChief(request.caller) ? undefined : bare(request.caller);
    const chief = by === undefined ? bare(request.caller) : this.#deps.file.inbox.chief?.sessionId;
    if (by !== undefined) {
      const layout = this.#deps.layout?.();
      if (!layout || !ledTeam(layout, by)) return refused("only conch's chief of staff routes an item");
      const mine = this.#routable(request.id, by);
      if ("error" in mine) return refused(mine.error);
    }
    if (chief === undefined) return refused("conch has no chief of staff, so nothing is routed");
    const waiting = this.#pending.get(request.id);
    if (waiting) return refused(`item ${request.id} is already going to "${this.#toLabel(waiting)}": route ${request.id} --cancel first`);
    if (this.#interrupted.has(request.id)) return refused(`item ${request.id}'s last route was being typed when conch's daemon stopped, so it may have gone in; conch holds it once it has met the chief of staff`);
    const routable = this.#routable(request.id, by);
    if ("error" in routable) return refused(routable.error);
    const target = this.#target(request.to);
    if ("error" in target) return refused(target.error);
    const down = by === undefined ? undefined : this.#downTo(by, target.session);
    if (down) return refused(down);
    // The suffix is the same length whatever it is, so this is the size it will be.
    const framed = routedFrame(routable.item, () => "00000000");
    const bytes = framed === null ? Infinity : Buffer.byteLength(framed);
    if (bytes > ROUTE_MAX_BYTES) return refused(`item ${request.id} is too long to type into a session (${bytes} bytes framed; at most ${ROUTE_MAX_BYTES}): ask the user to say it in parts`);
    // Never sooner, and never at once for a setting that isn't a number: an instant route would act on an owner or
    // status nobody has checked (chief-inbox.ts).
    const seconds = this.#delay();
    const { session } = target;
    const history = routable.item.routeHistory;
    const proposed = { at: this.#now(), to: bare(session.id), ...(by ? { by } : {}), why: request.why,
      ...(this.#deps.groupOf(bare(session.id)) ? { group: this.#deps.groupOf(bare(session.id))! } : {}),
      ...(request.confidence !== undefined ? { confidence: request.confidence } : {}) };
    this.#pending.set(request.id, {
      to: session, chief, ...(by ? { by } : {}), why: request.why, delay: seconds, at: this.#now(), ...(request.confidence !== undefined ? { confidence: request.confidence } : {}),
      due: this.#now() + seconds * 1_000,
      cancel: () => {},
    });
    if (!this.#save(request.id, (item) => ({ ...item, routeHistory: [...(item.routeHistory ?? []), proposed].slice(-INBOX_LIMITS.routeHistory) }))) {
      // Memory goes back to what it was, so nothing resumes the route he was told won't be sent.
      this.#pending.delete(request.id);
      this.#save(request.id, (item) => {
        const { routeHistory: _discarded, ...rest } = item;
        return history ? { ...rest, routeHistory: history } : rest;
      });
      return refused("conch couldn't save the route, so it won't send it");
    }
    this.#pending.get(request.id)!.cancel = this.#schedule(seconds * 1_000, () => void this.#send(request.id));
    this.#deps.log(`inbox: ${request.id} goes to "${session.label}" in ${seconds} s${by ? `, handed down by "${this.#label(by)}"` : ""}`);
    this.#deps.changed?.();
    return {
      kind: "chief-inbox", done: `${request.id} goes to "${session.label}" in ${seconds} s unless it is cancelled (route ${request.id} --cancel)`,
      item: request.id, to: bare(session.id), toLabel: session.label, inSeconds: seconds,
    };
  }

  /** A try: asked again, framed, typed, and the item says where it is now, or the route waits for the next try. */
  async #send(id: string): Promise<void> {
    const pending = this.#pending.get(id);
    if (!pending || pending.sending || pending.stored || pending.announcing) return;
    if (pending.waiting && this.#now() > pending.waiting.since + ROUTE_RETRY.forMs) {
      this.#pending.delete(id);
      const at = this.#now();
      const why = `${pending.waiting.why}; conch tried for 10 minutes`.slice(0, INBOX_LIMITS.why);
      this.#save(id, (item) => ({ ...item, held: { to: bare(pending.to.id), why, at, tries: pending.waiting!.tries, routeWhy: pending.why } }));
      this.#deps.event?.({ id, kind: "route-gave-up", ...this.#noticeLabel(pending) });
      return;
    }
    pending.sending = true;
    // Typed only once the file says it is being typed: a restart then holds it rather than typing it again.
    if (!this.#save(id, (item) => item)) {
      this.#pending.delete(id);
      this.#save(id, (item) => ({ ...item, held: { to: bare(pending.to.id), why: "conch couldn't save the route before sending", at: this.#now(), routeWhy: pending.why } }));
      this.#deps.event?.({ id, kind: "route-gave-up", ...this.#noticeLabel(pending) });
      return;
    }
    const routable = this.#routable(id, pending.by);
    const target = this.#target(pending.to.id);
    const framed = "item" in routable ? routedFrame(routable.item, this.#deps.suffix) : null;
    // A hop: the lead still leads a team above the one it goes to, as the layout is now.
    const down = pending.by !== undefined && "session" in target ? this.#downTo(pending.by, target.session) : undefined;
    let outcome: RouteDelivery;
    let typed = false;
    // The chief that made it is still the chief: a new chief never sends the one before's routes.
    if (!this.#deps.isChief(pending.chief)) outcome = { delivered: false, why: "the chief of staff changed before it was sent" };
    else if ("error" in routable) outcome = { delivered: false, why: routable.error };
    else if ("error" in target) outcome = { delivered: false, why: target.error };
    else if (down) outcome = { delivered: false, why: down, reason: "session-not-routable" };
    else if (framed === null) outcome = { delivered: false, why: "conch couldn't find a tag that isn't in the user's words" };
    else {
      typed = true;
      outcome = await this.#deps.deliver(target.session, framed).catch((error: unknown) => ({ delivered: false as const, why: error instanceof Error ? error.message : String(error), uncertain: true as const }));
    }
    delete pending.sending;
    // Cancelled, or the item closed, while it was typing: nothing more is said of it here.
    if (this.#pending.get(id) !== pending) return;
    if (!this.#deps.file.inbox.items.some((item) => item.id === id)) {
      this.#drop(id);
      return this.#deps.changed?.();
    }
    const to = bare(pending.to.id);
    const at = this.#now();
    const tries = (pending.waiting?.tries ?? 0) + 1;
    if (outcome.delivered) {
      this.#pending.delete(id);
      return this.#delivered(id, { to: pending.to, by: pending.by, why: pending.why, confidence: pending.confidence }, framed!, at, tries);
    }
    // A hop refused before any key was typed (the item or the teams changed in the delay) typed nothing.
    if (pending.by && !typed) outcome = { delivered: false, why: outcome.why, reason: outcome.reason ?? "session-not-routable" };
    // Only a reason that says no key was typed proves the words didn't go in. A paste tmux refused, a Return that didn't
    // land, a reason conch has no name for: the frame may be sitting in the session's box, and a second one would join it.
    if (!outcome.uncertain && (outcome.reason === undefined || !NOTHING_TYPED.has(outcome.reason))) outcome = { ...outcome, uncertain: true };
    const since = pending.waiting?.since ?? at;
    const passing = !outcome.uncertain && outcome.reason !== undefined ? TRANSIENT_ROUTE_REASONS[outcome.reason] : undefined;
    const passes = passing !== undefined;
    const why = (passing?.(pending.to.label) ?? outcome.why).slice(0, INBOX_LIMITS.why);
    if (passes && at - since < ROUTE_RETRY.forMs) {
      // Held for a reason that passes: tried again, and the item is routing, with its hold on the file in case the daemon stops.
      const first = !pending.waiting;
      pending.waiting = { why, since, tries };
      pending.due = at + ROUTE_RETRY.everyMs;
      pending.cancel = this.#schedule(ROUTE_RETRY.everyMs, () => void this.#send(id));
      this.#save(id, (item) => ({ ...item, held: { to, why, at, tries, routeWhy: pending.why } }));
      if (first) this.#deps.event?.({ id, kind: "route-held" });
      return this.#deps.log(`inbox: ${id} wasn't typed into "${pending.to.label}" (${outcome.reason}); trying again in ${ROUTE_RETRY.everyMs / 1_000} s`);
    }
    this.#pending.delete(id);
    const gaveUp = passes ? `${why}; conch tried for ${Math.round(ROUTE_RETRY.forMs / 60_000)} minutes` : why;
    this.#save(id, (item) => {
      const held = { to, why: gaveUp.slice(0, INBOX_LIMITS.why), at, routeWhy: pending.why, ...(tries > 1 ? { tries } : {}), ...(outcome.uncertain ? { uncertain: true as const } : {}),
        ...(pending.by ? { by: pending.by } : {}) };
      // A hop that didn't go leaves the item with the lead that tried to hand it down; one that may have gone in holds it.
      if (pending.by) return { ...item, held };
      const { owner: _owner, ...rest } = item;
      return { ...rest, ...(open(item) ? { status: "new" as const, ...(item.status !== "new" ? { statusAt: at } : {}) } : {}), held };
    });
    this.#deps.event?.({ id, kind: "route-gave-up", ...this.#noticeLabel(pending), ...(outcome.uncertain ? { uncertain: true as const } : {}) });
    if (pending.by) {
      const now = this.#deps.file.inbox.items.find((item) => item.id === id);
      if (now) void this.#tellOwner({ ...now, owner: { sessionId: pending.by } }, outcome.uncertain ? CHIEF_OF_STAFF.mayBeHandedDown(id) : CHIEF_OF_STAFF.notHandedDown(id));
      if (outcome.uncertain && framed) this.#confirmHop(id, { to: pending.to, by: pending.by, why: pending.why, confidence: pending.confidence }, framed, at, tries);
    }
    this.#deps.log(`inbox: ${id} wasn't typed into "${pending.to.label}"${outcome.uncertain ? " (it may have gone in)" : ""}: ${gaveUp}`);
  }

  /**
   * A route's words went in: the item is that session's, its delivery recorded (with the lead, for a hop), and, for a
   * hop, the chief and the lead that made it are told.
   */
  #delivered(id: string, route: { to: RouteSession; by?: string; why: string; confidence?: number }, framed: string, at: number, tries: number): void {
    const to = bare(route.to.id);
    // A take-back's note still being tried there is moot now: the session has the item again.
    this.#telling.get(tellingKey(id, to))?.cancel();
    this.#telling.delete(tellingKey(id, to));
    this.#confirming.get(id)?.();
    this.#confirming.delete(id);
    const group = this.#deps.groupOf(to);
    const { by } = route;
    this.#save(id, (item) => {
      const { held: _held, notTold: _notTold, ...rest } = by ? withoutReview(item) : item;
      // Routed again after it was taken back: from whom, so a correction can be read off the item.
      const last = item.deliveries.at(-1);
      const correctedFrom = last?.takenBack !== undefined ? last.to : undefined;
      return {
        ...markRoute(rest, to, "sentAt", at), status: "routed", statusAt: at, owner: { sessionId: to, ...(group ? { group } : {}) },
        route: { why: route.why, ...(route.confidence !== undefined ? { confidence: route.confidence } : {}), ...(correctedFrom ? { correctedFrom } : {}), ...(tries > 1 ? { tries } : {}), ...(by ? { by } : {}) },
        deliveries: [...item.deliveries, { to, at, digest: promptDigest(framed), ...(by ? { by } : {}) }].slice(-INBOX_LIMITS.deliveries),
      };
    });
    const label = this.#row(route.to.id)?.label ?? (route.to.label !== route.to.id ? route.to.label : undefined);
    if (by) {
      // The chief hears of a hop it didn't make, and the lead that made it that it went.
      this.#deps.event?.({ id, kind: "routed-down", ...(label ? { label } : {}) });
      const now = this.#deps.file.inbox.items.find((item) => item.id === id);
      if (now) void this.#tellOwner({ ...now, owner: { sessionId: by } }, CHIEF_OF_STAFF.handedDown(id));
    }
    this.#deps.log(`inbox: routed ${id} to "${route.to.label}"${by ? `, handed down by "${this.#label(by)}"` : ""}${tries > 1 ? ` on try ${tries}` : ""}`);
  }

  /**
   * A hop that may have gone in is looked for in its target's conversation every `ROUTE_RETRY.everyMs` for
   * `ROUTE_RETRY.forMs`: seen there, it is recorded as delivered. Until then, or a take-back, the item is held (`#routable`).
   * Memory only: after a restart, only a take-back ends the hold.
   */
  #confirmHop(id: string, route: { to: RouteSession; by?: string; why: string; confidence?: number }, framed: string, since: number, tries: number): void {
    this.#confirming.get(id)?.();
    if (!this.#deps.landed) return;
    const still = () => {
      // An item closed while the hop was looked for stays closed: its words turning up late don't reopen it.
      const item = this.#deps.file.inbox.items.find((one) => one.id === id);
      const held = item?.held;
      return item !== undefined && open(item) && held?.uncertain === true && held.by === route.by && held.to === bare(route.to.id);
    };
    const look = (): void => {
      this.#confirming.delete(id);
      if (!still()) return;
      const row = this.#row(route.to.id) ?? route.to;
      void this.#deps.landed!(row, since, framed).catch(() => false).then((seen) => {
        if (!still()) return;
        if (seen) return this.#delivered(id, route, framed, this.#now(), tries);
        if (this.#now() - since < ROUTE_RETRY.forMs) this.#confirming.set(id, this.#schedule(ROUTE_RETRY.everyMs, look));
      });
    };
    this.#confirming.set(id, this.#schedule(ROUTE_RETRY.everyMs, look));
  }

  cancel(request: Extract<ChiefInboxRequest, { action: "cancel" }>): Answer {
    if (!this.#deps.isChief(request.caller)) return refused("only conch's chief of staff cancels a route");
    return this.#cancel(request.id);
  }

  /** The authenticated app can stop only the route it displayed, before a delivery try starts. */
  userCancel(id: string, to: string): Answer {
    const pending = this.#pending.get(id);
    const item = this.#deps.readable().items.find((one) => one.id === id);
    const interrupted = this.#interrupted.get(id);
    const current = pending ? bare(pending.to.id) : interrupted ? bare(interrupted.to)
      : item?.held?.uncertain && item.held.by !== undefined ? item.held.to
      : (item && holding(item)?.to) ?? (item?.held?.uncertain ? item.held.to : undefined);
    if (!current || current !== to) return { kind: "chief-route-error", code: "stale-route", error: "This route has changed. Refresh and try again." };
    if (!pending || pending.sending) return { kind: "chief-route-error", code: "already-sent", error: !pending && item?.held?.uncertain
      ? "This route may have been typed. Ask the chief to check the session before taking it back."
      : "This route has started sending. Take it back once it has gone." };
    return this.#cancel(id, true);
  }

  #cancel(id: string, user = false): Answer {
    const pending = this.#pending.get(id);
    if (!pending) return refused(`item ${id} has no route on its way${this.#holder(id) ? `: it is with "${this.#holder(id)}"; route ${id} --take-back takes it back` : ""}`);
    const label = this.#toLabel(pending);
    if (pending.sending) return refused(`too late to cancel: conch is typing ${id} into "${label}" now; route ${id} --take-back once it has gone`);
    this.#drop(id, (item) => {
      const marked = markRoute(item, bare(pending.to.id), "cancelledAt", this.#now(), undefined, user ? { at: pending.at, why: pending.why } : undefined);
      // Its last try's hold goes with it: whoever stopped it knows why. An earlier route's stays, by whoever this one
      // is stopped: it may say those words could be sitting in another session.
      if (pending.waiting) { const { held: _held, ...rest } = marked; return rest; }
      return marked;
    });
    if (user) this.#deps.event?.({ id, kind: "route-cancelled-user" });
    // A lead whose hop was stopped last heard it was on its way: it is told the item is still its own.
    if (pending.by) {
      const now = this.#deps.file.inbox.items.find((item) => item.id === id);
      if (now) void this.#tellOwner({ ...now, owner: { sessionId: pending.by } }, CHIEF_OF_STAFF.notHandedDown(id));
    }
    this.#deps.log(`inbox: the route of ${id} to "${label}" was cancelled`);
    this.#deps.changed?.();
    return { kind: "chief-inbox", done: `cancelled: ${id} won't go to "${label}"` };
  }

  #holder(id: string): string | undefined {
    const item = this.#deps.readable().items.find((one) => one.id === id);
    const with_ = item ? holding(item) : undefined;
    return with_ ? this.#label(with_.to) : undefined;
  }

  /**
   * Takes an item back from the session that has it: no one's again, or, when a lead handed it down to that session,
   * that lead's again (`holder`), and the lead is told so; the session it is taken from is told in conch's own
   * words. The answer waits a few seconds to hear whether it was (`TAKE_BACK_TOLD_MS`), and says so only if it was:
   * one not told may still be working on it, which the chief tells the user, and the item says (`notTold`) until the
   * note lands. A note held for a reason that passes is tried again as a route is (`#tell`).
   */
  async takeBack(request: Extract<ChiefInboxRequest, { action: "take-back" }>): Promise<Answer> {
    if (!this.#deps.isChief(request.caller)) return refused("only conch's chief of staff takes an item back");
    return this.#takeBack(request);
  }

  /** A stale tap cannot take an item away from a new destination. */
  async userTakeBack(id: string, to: string): Promise<Answer> {
    const item = this.#deps.readable().items.find((one) => one.id === id);
    const pending = this.#pending.get(id);
    // A hop that may have gone in: taking it back is what ends its hold (`#takeBackHop`).
    if (!pending && item?.held?.uncertain && item.held.by !== undefined) {
      if (item.held.to !== to) return { kind: "chief-route-error", code: "stale-route", error: "This route has changed. Refresh and try again." };
      return this.#takeBack({ kind: "chief-inbox", action: "take-back", caller: "", id }, true);
    }
    if (!pending && item?.held?.uncertain && !holding(item)) {
      if (item.held.to !== to) return { kind: "chief-route-error", code: "stale-route", error: "This route has changed. Refresh and try again." };
      return { kind: "chief-route-error", code: "delivery-uncertain", error: "This route may have been typed. Ask the chief to check the session before taking it back." };
    }
    const current = pending ? bare(pending.to.id) : item && holding(item)?.to;
    if (!current || current !== to) return { kind: "chief-route-error", code: "stale-route", error: "This route has changed. Refresh and try again." };
    if (pending) return { kind: "chief-route-error", code: "not-sent", error: "This route has not finished sending. Try again when it has gone." };
    return this.#takeBack({ kind: "chief-inbox", action: "take-back", caller: "", id }, true);
  }

  async #takeBack(request: Extract<ChiefInboxRequest, { action: "take-back" }>, user = false): Promise<Answer> {
    const item = this.#deps.readable().items.find((one) => one.id === request.id);
    if (!item) return refused(`no such item: ${request.id}`);
    if (!PLAIN_ID.test(request.id)) return refused(`item ${request.id}'s id isn't one conch makes, so it is never typed into a session`);
    if (!open(item)) return refused(`item ${request.id} is ${item.status}: there is nothing to take back`);
    const pending = this.#pending.get(request.id);
    if (pending?.sending) return refused(`conch is typing ${request.id} into "${pending.to.label}" now: take it back once it has gone`);
    // Not gone yet, waiting or tried and held: taking it back is stopping it.
    if (pending) return this.cancel({ kind: "chief-inbox", action: "cancel", caller: request.caller, id: request.id });
    if (item.held?.uncertain && item.held.by !== undefined) return this.#takeBackHop(item, request, user);
    const with_ = holding(item);
    if (!with_) return refused(`item ${request.id} isn't with any session: there is nothing to take back`);
    const at = this.#now();
    let back: string | undefined;
    this.#save(request.id, (one) => {
      const { owner: _owner, notTold: _notTold, ...rest } = withoutReview(one);
      const index = one.deliveries.findLastIndex((delivery) => delivery.to === with_.to && delivery.at === with_.at && delivery.takenBack === undefined);
      const deliveries = one.deliveries.map((delivery, at_) => (at_ === index ? { ...delivery, takenBack: at, ...(user ? { takenBackBy: "user" as const } : {}) } : delivery));
      back = holder({ deliveries })?.to;
      const group = back ? this.#deps.groupOf(back) : undefined;
      return {
        ...markRoute(rest, with_.to, "takenBackAt", at, with_.at, user ? { at: with_.at, why: one.route?.why || "Earlier route" } : undefined),
        status: back ? "working" : "new", statusAt: at, ...(back ? { owner: { sessionId: back, ...(group ? { group } : {}) } } : {}),
        deliveries,
        // The chief's reason is an agent's words, kept as a note: never typed into the session it was with.
        ...(request.why ? { notes: [...(one.notes ?? []), { at, by: bare(request.caller), text: request.why }].slice(-INBOX_LIMITS.notes) } : {}),
      };
    });
    if (user) this.#deps.event?.({ id: request.id, kind: "route-taken-back-user" });
    const old = this.#deps.sessions().find((row) => bare(row.id) === with_.to && !row.parentSessionId);
    const label = old?.label ?? with_.to;
    this.#deps.log(`inbox: ${request.id} was taken back from "${label}"${back ? `, and is "${this.#label(back)}"'s again` : ""}`);
    const returned = back;
    if (returned) {
      const now = this.#deps.file.inbox.items.find((one) => one.id === request.id);
      if (now) void this.#tellOwner(now, CHIEF_OF_STAFF.handedBack(request.id));
    }
    const again = returned ? `; it is with "${this.#label(returned)}" again` : "";
    // An earlier take-back's note to the same session says the same thing: this one's takes its place.
    const key = tellingKey(request.id, with_.to);
    this.#telling.get(key)?.cancel();
    const telling: Telling = { id: request.id, to: with_.to, label, at, tries: 0, due: at, cancel: () => {} };
    const still = "it may still be working on it: tell the user";
    if (!old) {
      this.#telling.delete(key);
      this.#untold(telling, "it isn't running");
      return { kind: "chief-inbox", done: `took ${request.id} back from "${label}"${again}`, notTold: `"${label}" isn't running, so it wasn't told; if it comes back, ${still}` };
    }
    this.#telling.set(key, telling);
    const told = this.#tell(telling);
    let stopWaiting = (): void => {};
    const late = new Promise<"late">((resolve) => { stopWaiting = this.#schedule(TAKE_BACK_TOLD_MS, () => resolve("late")); });
    const raced = await Promise.race([told, late]);
    stopWaiting();
    const took = `took ${request.id} back from "${label}"${again}`;
    if (raced === "late" && telling.sending) {
      // The try hasn't answered: the item says so until the note lands.
      this.#untold(telling, `conch hadn't seen the note land after ${TAKE_BACK_TOLD_MS / 1_000} s`);
      return { kind: "chief-inbox", done: took, notTold: `conch hasn't heard yet whether the note to "${label}" landed; ${still}` };
    }
    // The try ended as the wait did: its answer is the one to give.
    const heard = raced === "late" ? await told : raced;
    if (heard === null) return { kind: "chief-inbox", done: took };
    if (heard.told) return { kind: "chief-inbox", done: `${took}, and told it to stop` };
    return {
      kind: "chief-inbox", done: took,
      notTold: heard.trying
        ? `"${label}" wasn't told yet (${heard.why}); conch tries again every ${ROUTE_RETRY.everyMs / 1_000} s for ${ROUTE_RETRY.forMs / 60_000} minutes; ${still}`
        : `"${label}" wasn't told (${heard.why}); ${still}`,
    };
  }

  /**
   * A hop that may have gone in, taken back by the chief or the user: no longer looked for, its hold lifted and its
   * proposal marked cancelled, the session it went to told to stop as any take-back tells it, and the lead, which still
   * has the item, told that it does.
   */
  async #takeBackHop(item: InboxItem, request: Extract<ChiefInboxRequest, { action: "take-back" }>, user: boolean): Promise<Answer> {
    const held = item.held!;
    const at = this.#now();
    this.#confirming.get(item.id)?.();
    this.#confirming.delete(item.id);
    this.#save(item.id, (one) => {
      const { held: _held, ...rest } = one;
      return { ...markRoute(rest, held.to, "cancelledAt", at, undefined, user ? { at: held.at, why: held.routeWhy ?? "Earlier route" } : undefined),
        ...(request.why ? { notes: [...(one.notes ?? []), { at, by: bare(request.caller), text: request.why }].slice(-INBOX_LIMITS.notes) } : {}) };
    });
    if (user) this.#deps.event?.({ id: item.id, kind: "route-taken-back-user" });
    const now = this.#deps.file.inbox.items.find((one) => one.id === item.id);
    if (now?.owner) void this.#tellOwner(now, CHIEF_OF_STAFF.handedBack(item.id));
    const old = this.#deps.sessions().find((row) => bare(row.id) === held.to && !row.parentSessionId);
    const label = old?.label ?? held.to;
    const took = `took ${item.id} back from "${label}"${now?.owner ? `; it is with "${this.#label(now.owner.sessionId)}" again` : ""}`;
    this.#deps.log(`inbox: ${item.id}'s hop that may have gone into "${label}" was taken back`);
    if (!old) return { kind: "chief-inbox", done: took, notTold: `"${label}" isn't running, so it wasn't told` };
    const key = tellingKey(item.id, held.to);
    this.#telling.get(key)?.cancel();
    const telling: Telling = { id: item.id, to: held.to, label, at, tries: 0, due: at, cancel: () => {} };
    this.#telling.set(key, telling);
    let stopWaiting = (): void => {};
    const late = new Promise<"late">((resolve) => { stopWaiting = this.#schedule(TAKE_BACK_TOLD_MS, () => resolve("late")); });
    const heard = await Promise.race([this.#tell(telling), late]);
    stopWaiting();
    if (heard !== "late" && heard?.told) return { kind: "chief-inbox", done: `${took}, and told it to stop` };
    return { kind: "chief-inbox", done: took, notTold: `conch hasn't seen the note to "${label}" land; it may still be working on it: tell the user` };
  }

  /**
   * One try of a take-back's note: conch's own words, no frame of his, so the session that had the item stops and its
   * inbox says it isn't its any more. Asked again at every try: the item routed back to that session since makes the
   * note moot, and it is dropped; that session no longer running ends it. Held for a reason that passes, it is tried again on a
   * route's rule (`ROUTE_RETRY`, `TRANSIENT_ROUTE_REASONS`); one that may have gone in never is. What it says on the
   * item is its own take-back's alone (`#untold`): a later take-back's `notTold` is never cleared or replaced by it.
   * Null when it was moot, or a later take-back's note to the same session took its place.
   */
  async #tell(telling: Telling): Promise<{ told: true } | { told: false; why: string; trying: boolean } | null> {
    const key = tellingKey(telling.id, telling.to);
    const current = () => this.#telling.get(key) === telling;
    const item = this.#deps.file.inbox.items.find((one) => one.id === telling.id);
    if (!current()) return null;
    // Routed back to that session since, by whichever chief, or on its way there (waiting, held, being typed): the note
    // would land after the item, or beside it, and tell the session to stop the work it has just been given.
    const route = this.#pending.get(telling.id);
    const back = (route !== undefined && bare(route.to.id) === telling.to)
      || item?.deliveries.some((delivery) => delivery.to === telling.to && delivery.at > telling.at);
    if (!item || back) {
      this.#telling.delete(key);
      if (item) this.#deps.log(`inbox: ${telling.id} is going back to "${telling.label}", so the note that it was taken back isn't sent`);
      return null;
    }
    const old = this.#deps.sessions().find((row) => bare(row.id) === telling.to && !row.parentSessionId);
    let outcome: RouteDelivery = { delivered: false, why: "it isn't running" };
    if (old) {
      telling.sending = true;
      outcome = await this.#deps.deliver(old, CHIEF_OF_STAFF.takenBack(telling.id))
        .catch((error: unknown): RouteDelivery => ({ delivered: false, why: error instanceof Error ? error.message : String(error), uncertain: true }));
      delete telling.sending;
    }
    if (!current()) return null;
    telling.tries += 1;
    const at = this.#now();
    const tries = telling.tries > 1 ? ` on try ${telling.tries}` : "";
    if (outcome.delivered) {
      this.#telling.delete(key);
      this.#save(telling.id, (one) => {
        if (one.notTold?.at !== telling.at || one.notTold.to !== telling.to) return one;
        const { notTold: _told, ...rest } = one;
        return rest;
      });
      this.#deps.log(`inbox: "${telling.label}" was told that ${telling.id} was taken back${tries}`);
      return { told: true };
    }
    const passing = !outcome.uncertain && outcome.reason !== undefined ? TRANSIENT_ROUTE_REASONS[outcome.reason] : undefined;
    const why = (passing?.(telling.label) ?? outcome.why).slice(0, INBOX_LIMITS.why);
    if (passing && at - telling.at < ROUTE_RETRY.forMs) {
      telling.due = at + ROUTE_RETRY.everyMs;
      telling.cancel = this.#schedule(ROUTE_RETRY.everyMs, () => void this.#tell(telling));
      this.#untold(telling, why);
      this.#deps.log(`inbox: "${telling.label}" wasn't told yet that ${telling.id} was taken back (${outcome.reason}); trying again in ${ROUTE_RETRY.everyMs / 1_000} s`);
      return { told: false, why, trying: true };
    }
    this.#telling.delete(key);
    const gaveUp = passing ? `${why}; conch tried for ${Math.round(ROUTE_RETRY.forMs / 60_000)} minutes` : why;
    this.#untold(telling, gaveUp);
    this.#deps.log(`inbox: "${telling.label}" wasn't told that ${telling.id} was taken back${tries}${outcome.uncertain ? " (it may have gone in)" : ""}: ${gaveUp}`);
    return { told: false, why: gaveUp, trying: false };
  }

  /** The item says a take-back's note hasn't landed, while that take-back is still the latest thing to happen to it. */
  #untold(telling: Telling, why: string): void {
    const existing = this.#deps.file.inbox.items.find((item) => item.id === telling.id)?.notTold;
    let added = false;
    this.#save(telling.id, (one) => {
      // Only while nothing has happened to the item since: no delivery and no take-back after this one.
      const taken = one.deliveries.some((delivery) => delivery.to === telling.to && delivery.takenBack === telling.at);
      if (!taken || one.deliveries.some((delivery) => delivery.at > telling.at || (delivery.takenBack ?? 0) > telling.at)) return one;
      added = existing?.to !== telling.to || existing.at !== telling.at;
      return { ...one, notTold: { to: telling.to, why: why.slice(0, INBOX_LIMITS.why), at: telling.at } };
    });
    if (added) this.#deps.event?.({ id: telling.id, kind: "not-told" });
  }

  /**
   * `inbox update`: by the item's owner now, or the chief. A note and a link are an agent's, kept apart from his words.
   * Dropping an item is the chief's alone: an owner that could would hide what the user asked for. An owner's done on
   * an item routed to it is handed up for the chief's review (`review`); the chief's own done closes it.
   */
  update(request: Extract<ChiefInboxRequest, { action: "update" }>): Answer {
    const inbox = this.#deps.readable();
    const caller = bare(request.caller);
    const chief = this.#deps.isChief(request.caller);
    // Asked by a session it was never routed to: answered as an id nobody filed is (`itemFor`).
    if (!itemFor(inbox, request.id, caller)) return refused(`no such item: ${request.id}`);
    const item = inbox.items.find((one) => one.id === request.id)!;
    if (!chief && !showItem(item, caller).routedToYou) return refused(`item ${request.id} isn't yours now: only the session it is with, or the chief of staff, updates it`);
    if (!chief && !open(item)) return refused(`item ${request.id} is ${item.status}: only the chief of staff changes it now`);
    if (!chief && request.status === "dropped") return refused("only the chief of staff drops an item: say why with needs-you, or hand it up with review and a link");
    const status = request.status === "done" && !chief && holding(item) ? "review" : request.status;
    if (!chief && item.status === "ready" && status === "review") return refused(`item ${request.id} was reviewed and waits for the user's sign-off: if the work changed since, set it to working and hand it up again`);
    const pending = this.#pending.get(request.id);
    if (pending?.sending) return refused(`conch is typing ${request.id} into "${pending.to.label}" now: try again in a moment`);
    if (pending && status === "review") return refused(`item ${request.id} is still being routed; wait for the route before handing it up`);
    const links = [...item.links];
    for (const link of request.links ?? []) if (!links.some((one) => one.kind === link.kind && one.ref === link.ref)) links.push(link);
    if (links.length > INBOX_LIMITS.links) return refused(`an item keeps at most ${INBOX_LIMITS.links} links`);
    if (status === "review" && !links.length) {
      return refused("review needs evidence: add --link pr|atlas|deliverable|session|url <ref>, what shows the work");
    }
    // The chief closing an item stops a route on its way.
    if (pending && !open({ ...item, status })) this.#drop(request.id);
    const at = this.#now();
    this.#save(request.id, (one) => ({
      ...(one.status !== status ? withoutReview(one) : one), status, ...(one.status !== status ? { statusAt: at } : {}), links,
      ...(request.note ? { notes: [...(one.notes ?? []), { at, by: caller, text: request.note }].slice(-INBOX_LIMITS.notes) } : {}),
    }));
    // Who changed it, and which delivery it is on: the chief's own changes wake nobody, and he hears of a needs-you once a delivery.
    if (item.status !== status && status !== "dropped") {
      const owner = item.owner?.sessionId ?? (chief ? undefined : caller);
      const label = owner ? this.#deps.sessions().find((row) => bare(row.id) === bare(owner))?.label : undefined;
      const delivery = holding(item)?.at;
      this.#deps.event?.({ id: request.id, kind: status, by: chief ? "chief" : "owner", ...(label ? { label } : {}), ...(delivery !== undefined ? { delivery } : {}) });
    }
    this.#deps.log(`inbox: ${request.id} is ${status} (${chief ? "the chief of staff" : `"${this.#label(caller)}"`})`);
    return { kind: "chief-inbox", done: `${request.id} is ${status}${status !== request.status ? " (handed up for the chief's review)" : ""}` };
  }

  /** Tell the owner only conch's words and the id; its note is read from the inbox with authorship intact. */
  async #tellOwner(item: InboxItem, message: string): Promise<boolean> {
    if (!item.owner) return true;
    const target = item.owner && this.#deps.sessions().find((row) => bare(row.id) === bare(item.owner!.sessionId) && !row.parentSessionId && !row.ended);
    if (!target || !PLAIN_ID.test(item.id)) { this.#deps.event?.({ id: item.id, kind: "owner-not-told" }); return false; }
    let cancel = (): void => {};
    const late = new Promise<RouteDelivery>((resolve) => { cancel = this.#schedule(2_000, () => resolve({ delivered: false, why: "the notice has not answered yet" })); });
    const result = await Promise.race([(this.#deps.notifyOwner ?? this.#deps.deliver)(target, message)
      .catch((): RouteDelivery => ({ delivered: false, why: "delivery failed" })), late]).finally(cancel);
    if (!result.delivered) {
      this.#deps.log(`inbox: the notice to the owner of ${item.id} was not confirmed: ${result.why}`);
      this.#deps.event?.({ id: item.id, kind: "owner-not-told" });
    }
    return result.delivered;
  }

  /**
   * `inbox review`: the chief's verdict on an open item. `pass` closes it as reviewed, or with `forUser` leaves it ready
   * for his sign-off with the versions of its linked PRs and deliverables pinned; a link conch can't read the version of
   * now (GitHub slow or unreachable, a filing it no longer holds) is left unpinned and the answer says so: nothing here
   * waits on GitHub. `back` returns work handed up to its owner, who is told to read the chief's note.
   */
  async review(request: Extract<ChiefInboxRequest, { action: "review" }>): Promise<Answer> {
    if (!this.#deps.isChief(request.caller)) return refused("only conch's chief of staff reviews an item");
    const item = this.#deps.readable().items.find((one) => one.id === request.id);
    if (!item) return refused(`no such item: ${request.id}`);
    if (!PLAIN_ID.test(item.id)) return refused("that item id cannot be put in a notice");
    const at = this.#now();
    if (request.verdict === "back") {
      if (item.status !== "review" && item.status !== "ready") return refused(`item ${request.id} is ${item.status}: back returns work handed up for review`);
      if (!request.note) return refused("review back needs a note");
      if (!this.#save(item.id, (one) => ({ ...withoutReview(one), status: "working", statusAt: at,
        notes: [...(one.notes ?? []), { at, by: bare(request.caller), text: request.note! }].slice(-INBOX_LIMITS.notes) }))) {
        this.#save(item.id, () => item);
        return refused("the review could not be saved; check the item before trying again");
      }
      const told = await this.#tellOwner(item, `conch inbox: item ${item.id} was sent back by the chief. Read the chief's note with conch agent inbox show ${item.id}.`);
      return { kind: "chief-inbox", done: `${item.id} is working`, ...(!told ? { notTold: "The owner's notice was not confirmed; ensure it reads the chief's note." } : {}) };
    }
    if (!open(item)) return refused(`item ${request.id} is ${item.status} already`);
    const merged = (base: InboxItem) => {
      const links = [...base.links];
      for (const link of request.links ?? []) if (!links.some((one) => one.kind === link.kind && one.ref === link.ref)) links.push(link);
      return links;
    };
    if (merged(item).length > INBOX_LIMITS.links) return refused(`an item keeps at most ${INBOX_LIMITS.links} links`);
    const checked: VersionCheck = !request.forUser ? { versions: [], unpinned: [] } : this.#deps.versions
      ? await this.#deps.versions({ ...item, links: merged(item) })
      : { versions: [], unpinned: merged(item).filter(versionedLink).map((link) => link.ref) };
    // The item as it is now: GitHub may have taken seconds to answer.
    const current = this.#deps.readable().items.find((one) => one.id === request.id);
    if (!current || !open(current)) return refused(`item ${request.id} is ${current?.status ?? "gone"} now`);
    const pending = this.#pending.get(request.id);
    if (pending?.sending) return refused(`conch is typing ${request.id} into "${pending.to.label}" now: try again in a moment`);
    const links = merged(current);
    if (links.length > INBOX_LIMITS.links) return refused(`an item keeps at most ${INBOX_LIMITS.links} links`);
    const versions = checked.versions.filter((version) => links.some((link) => link.ref === version.ref));
    const unpinned = request.forUser ? links.filter((link) => versionedLink(link) && !versions.some((version) => version.ref === link.ref)).map((link) => link.ref) : [];
    // The chief's verdict stands over a route still waiting to go.
    if (pending) this.#drop(request.id);
    const note = request.note ? { at, by: bare(request.caller), text: request.note } : undefined;
    const status = request.forUser ? "ready" : "done";
    if (!this.#save(item.id, (one) => ({ ...withoutReview(one), links, status, statusAt: this.#now(), reviewedBy: bare(request.caller),
      ...(request.forUser ? { reviewedVersions: versions, reviewId: crypto.randomUUID() } : {}), ...(note ? { reviewNote: note } : {}),
      ...(note ? { notes: [...(one.notes ?? []), note].slice(-INBOX_LIMITS.notes) } : {}) }))) {
      this.#save(item.id, () => current);
      return refused("the review could not be saved; check the item before trying again");
    }
    this.#deps.event?.({ id: item.id, kind: status, by: "chief" });
    return { kind: "chief-inbox", done: `${item.id} is ${status}`,
      ...(unpinned.length ? { notPinned: `conch couldn't read the current version of ${unpinned.join(", ")}, so a change to ${unpinned.length === 1 ? "it" : "them"} after this review won't be caught` } : {}) };
  }

  /** Invalidate a review and sign-off together, never carrying either across a new version. */
  #changedAfterReview(item: InboxItem): void {
    const at = this.#now();
    this.#save(item.id, (one) => ({ ...withoutReview(one), status: "review", statusAt: at,
      notes: [...(one.notes ?? []), { at, by: "conch", text: "changed after review" }].slice(-INBOX_LIMITS.notes) }));
    this.#deps.event?.({ id: item.id, kind: "review" });
  }

  /**
   * Called as a deliverable is filed: a reviewed item pinned to an earlier filing of the same artifact goes back to
   * review, unless the new filing holds what was reviewed (`versionChanged`: the same bytes, or the same address).
   */
  deliverablePublished(filing: Pick<SessionReview, "id" | "artifact" | "summary" | "link" | "focus">): void {
    if (!filing.artifact) return;
    let fingerprint: string | undefined;
    for (const item of [...this.#deps.file.inbox.items]) {
      if (item.status !== "ready" && item.status !== "done") continue;
      const pinned = (item.reviewedVersions ?? []).filter((version) => version.kind === "deliverable" && version.artifact === filing.artifact && version.version !== filing.id);
      if (!pinned.length) continue;
      fingerprint ??= deliverableFingerprint(filing);
      if (pinned.some((version) => versionChanged(version, { ...version, version: filing.id, fingerprint }))) this.#changedAfterReview(item);
    }
  }

  /**
   * At approval and on the chief's next look: whether what was pinned still is. `unavailable` when conch couldn't read a
   * pinned version now (GitHub didn't answer); that is said, never taken for a change.
   */
  async checkReviewed(id: string): Promise<"current" | "changed" | "unavailable"> {
    const item = this.#deps.readable().items.find((one) => one.id === id);
    if (!item || (item.status !== "ready" && item.status !== "done") || !item.reviewedVersions?.length) return "current";
    const checked: VersionCheck = this.#deps.versions ? await this.#deps.versions(item, true)
      : { versions: [], unpinned: item.reviewedVersions.map((version) => version.ref) };
    const now = this.#deps.readable().items.find((one) => one.id === id);
    if (!now || (now.status !== "ready" && now.status !== "done") || !now.reviewedVersions?.length) return "current";
    let unavailable = false;
    for (const pinned of now.reviewedVersions) {
      const found = checked.versions.find((version) => version.kind === pinned.kind && version.ref === pinned.ref);
      if (!found) unavailable = true;
      else if (versionChanged(pinned, found)) {
        this.#changedAfterReview(now);
        return "changed";
      }
    }
    return unavailable ? "unavailable" : "current";
  }

  /**
   * The user's Approve, from the signed Mac app or the phone (chief-route-control.ts): the review he saw, by its id, is
   * done and signed off by him. A pinned version that changed sends it back to review instead; one conch can't read now
   * doesn't stop him, and the item says it wasn't checked.
   */
  async userApprove(id: string, review: string): Promise<Answer> {
    const stale = refused("This review is no longer ready for approval. Refresh and look at the current review.");
    const item = this.#deps.readable().items.find((one) => one.id === id);
    if (!item || item.status !== "ready" || !item.reviewedBy || item.reviewId !== review) return stale;
    const checked = await this.checkReviewed(id);
    if (checked === "changed") return refused("The work changed after it was reviewed, so it went back to the chief to review again.");
    const current = this.#deps.readable().items.find((one) => one.id === id);
    if (!current || current.status !== "ready" || current.reviewId !== review) return stale;
    const at = this.#now();
    const unchecked = checked === "unavailable" ? "approved without re-checking every pinned version: conch couldn't read one now" : undefined;
    if (!this.#save(id, (one) => ({ ...one, status: "done", statusAt: at, signedOffBy: "user",
      ...(unchecked ? { notes: [...(one.notes ?? []), { at, by: "conch", text: unchecked }].slice(-INBOX_LIMITS.notes) } : {}) }))) {
      this.#save(id, () => current);
      return refused("The approval could not be saved. Check the item before trying again.");
    }
    this.#deps.event?.({ id, kind: "approved", by: "user" });
    const told = await this.#tellOwner(current, `conch inbox: the user approved item ${id}. Read its status with conch agent inbox show ${id}.`);
    return { kind: "chief-inbox", done: `${id} is done`, ...(unchecked ? { unchecked: "Approved. conch couldn't re-check a linked pull request or deliverable just now." } : {}),
      ...(!told ? { notTold: "The owner's notice was not confirmed." } : {}) };
  }
}

/** One live session as the roster says it: a line, with how many open items of the inbox it has. */
export interface RosterSession { id: string; label: string; status?: string; cwd?: string; role?: string; open: number }

export interface Roster {
  /**
   * `startedBy`: the agent whose template start made the team, which then has no goal: an agent's team, not the user's.
   * In tree order (sidebar-groups.ts `listFocusGroups`): a team under another follows it, with its `parent` and `depth`.
   */
  groups: Array<{ id: string; name: string; priority: FocusPriority; parent?: string; depth?: number; goal?: string; startedBy?: string; lead: RosterSession | null; sessions: RosterSession[] }>;
  /** The live sessions in no project team, by folder. */
  ungrouped: Array<{ folder: string; sessions: RosterSession[] }>;
  /** The Claude sign-ins a session can start on, by label. */
  signIns: string[];
  /**
   * How many open items of the inbox are owned by sessions that have ended (closed, or gone from the registry), which no
   * line above counts: the chief's to route again. Absent when none are.
   */
  ownedByEnded?: number;
  /**
   * How many are owned by sessions hidden from the sidebar but still running (the person dismissed them, or a close
   * could only dismiss a Codex thread): still at work on them, so not to be routed again, and no route reaches them
   * while hidden (daemon.ts `deliverChiefMessage`). Absent when none are.
   */
  ownedByHidden?: number;
}

/**
 * What the chief routes from, read for every item, so small: each project team in the user's order with its priority,
 * its lead and its other live sessions, then the sessions in no group by folder, then the sign-ins. No transcript, no
 * reply: a line a session. The chief itself and conch's help session are no one to route to, and aren't in it.
 */
export function buildRoster(world: {
  layout: SidebarGroups;
  sessions: readonly RouteSession[];
  inbox: ChiefInbox;
  signIns: readonly string[];
  teams?: ReadonlyArray<{ group?: string; members: ReadonlyArray<{ sessionId?: string; roleName: string }> }>;
  isChief(sessionId: string): boolean;
  isHelp(session: RouteSession): boolean;
  /** Sessions hidden from the sidebar whose process still runs: no route reaches them, but they haven't ended. */
  hidden?: readonly string[];
}): Roster {
  const live = liveRouteSessions(world.sessions).filter((row) => !row.parentSessionId && !world.isChief(row.id) && !world.isHelp(row));
  const owned = new Map<string, number>();
  for (const item of world.inbox.items) {
    if (item.owner && open(item)) owned.set(item.owner.sessionId, (owned.get(item.owner.sessionId) ?? 0) + 1);
  }
  const line = (row: RouteSession, group?: string): RosterSession => {
    const role = world.teams?.find((team) => team.group === group)?.members.find((member) => member.sessionId === bare(row.id))?.roleName;
    return { id: row.id, label: row.label, ...(row.status ? { status: row.status } : {}), ...(row.cwd ? { cwd: row.cwd } : {}),
      ...(role ? { role } : {}), open: owned.get(bare(row.id)) ?? 0 };
  };
  const byId = new Map(live.map((row) => [row.id, row]));
  const listed = listFocusGroups(world.layout, live);
  const groups = listed.groups.map((group) => {
    const { goal, startedBy } = world.layout.groups.find((one) => one.id === group.id) ?? {};
    return {
      id: group.id, name: group.name, priority: group.priority, ...(group.parent ? { parent: group.parent, depth: group.depth } : {}), ...(goal ? { goal } : {}), ...(startedBy ? { startedBy } : {}),
      lead: group.lead ? line(byId.get(group.lead.id)!, group.id) : null,
      sessions: group.sessions.filter((session) => session.id !== group.lead?.id).map((session) => line(byId.get(session.id)!, group.id)),
    };
  });
  const grouped = new Set(world.layout.groups.map((group) => group.id));
  const leads = new Set(groups.flatMap((group) => group.lead ? [group.lead.id] : []));
  const folders = new Map<string, RosterSession[]>();
  for (const row of live) {
    if (leads.has(row.id) || grouped.has(world.layout.placements[row.id] ?? "")) continue;
    const folder = row.cwd ?? "(no folder)";
    folders.set(folder, [...(folders.get(folder) ?? []), line(row)]);
  }
  const ungrouped = [...folders].sort(([a], [b]) => a.localeCompare(b)).map(([folder, sessions]) => ({ folder, sessions }));
  const running = new Set(liveRouteSessions(world.sessions).map((row) => bare(row.id)));
  const hidden = new Set((world.hidden ?? []).map(bare));
  const unlisted = world.inbox.items.flatMap((item) => item.owner && open(item) && !running.has(item.owner.sessionId) ? [item.owner.sessionId] : []);
  const ownedByHidden = unlisted.filter((owner) => hidden.has(owner)).length;
  const ownedByEnded = unlisted.length - ownedByHidden;
  return {
    groups, ungrouped, signIns: [...world.signIns],
    ...(ownedByEnded ? { ownedByEnded } : {}), ...(ownedByHidden ? { ownedByHidden } : {}),
  };
}

/**
 * The inbox as the apps may draw it, from the daemon's own record, never from reading anyone's text: each session's
 * open items (routed to it, and not taken back, done or dropped), by session id. The routes still waiting are
 * `ChiefRouter.pendingRoutes`.
 */
export function routeJournal(inbox: ChiefInbox): Map<string, string[]> {
  const routed = new Map<string, string[]>();
  for (const item of inbox.items) {
    const with_ = holding(item);
    if (with_ && open(item)) routed.set(with_.to, [...(routed.get(with_.to) ?? []), item.id]);
  }
  return routed;
}
