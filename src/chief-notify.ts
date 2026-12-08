import type { ChiefInbox } from "./chief-inbox.ts";
import { ROUTE_RETRY, TRANSIENT_ROUTE_REASONS, routeJournal, type RouteDelivery, type RouteSession } from "./chief-route.ts";
import { MissingClock } from "./session-ledger.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * What conch tells the chief of staff, and the user, when an inbox item changes (setting `chief-notify`).
 *
 * The chief hears of what it didn't do itself: a route held, given up or resumed after a restart, a take-back's note
 * not landed, a lead's needs-you or done, a lead handing an item down to a team under its own, an owner closed. Never of an item the user just said to it: that prompt is
 * its turn already. Each notice is one line typed into the chief's own session, ids and conch's words only, never an
 * item's text, a note or a label (`ChiefNotice`), and only when the chief can take it: its row shows waiting, as the
 * apps show it (Claude Code's registry corrects a turn that ended with no Stop), and its input box reads as empty, so a
 * notice never joins a message he has started (`clear`). A box conch can't read is not empty. At most one a minute,
 * reserved on the file before it is typed (a crash can't prove none landed), and one that may have landed is never
 * typed again. What waits is kept, the newest `NOTICE_EVENTS` by name and the rest as a count, and tried every
 * `ROUTE_RETRY.everyMs` for `ROUTE_RETRY.forMs`; after that it is tried again when a new change comes or the chief's
 * row next turns waiting, and goes with that notice.
 *
 * A route read back after a restart is sent only once its "route resumed" line has landed (`ChiefWakeDeps.landed`,
 * chief-route.ts `noticeLanded`): delivered, not queued or uncertain.
 *
 * The user hears, on the Mac and the phone, of a needs-you (once per item and delivery: again only after the chief has
 * set it working or done, or it is routed again), of a route that wasn't typed, and of routes that resumed after a
 * restart, in conch's words, with the session's label at most quoted in the body. A lead can't make that a flood: `USER_NOTICES.perHour` an hour in all,
 * and the rest counted into the next.
 */

export type ChiefEventKind = "route-held" | "route-gave-up" | "route-resumed" | "route-cancelled-user" | "route-taken-back-user" | "routed-down" | "not-told" | "owner-not-told" | "needs-you" | "working" | "review" | "ready" | "done" | "approved" | "owner-closed";
/** These carry ids and conch's own descriptions, never a prompt or an agent's note. */
export interface ChiefEvent {
  id: string;
  kind: ChiefEventKind;
  /** The session it is with, or was going to: quoted in the user's notice, never in the chief's. */
  label?: string;
  /** Who set the status: the chief's own changes are no news to it. */
  by?: "chief" | "owner" | "user";
  /** When the item's current delivery was made: a needs-you is said to the user once per delivery. */
  delivery?: number;
  /** The route may have gone in. */
  uncertain?: true;
}

/** One notice to the chief: its line, the changes it names, and how many older ones it only counts. */
export interface ChiefNotice { line: string; events: Array<{ id: string; kind: ChiefEventKind }>; older: number }

/**
 * What runs, as "owner closed" reads it: each complete read's sessions, and one it misses counted in until complete reads
 * have found it missing for the grace (session-ledger.ts `MissingClock`). A host restarting lets go of its sessions for a
 * moment, and a chief told an owner closed in it re-routes the user's item while the owner works on.
 */
export class OwnersLive {
  #live = new Set<string>();
  readonly #clock = new MissingClock();

  /** An incomplete read at `now` named these: they run, though what it lacks proves nothing. */
  named(ids: readonly string[], now: number): void {
    for (const id of ids) this.#live.add(id);
    this.#clock.named(ids, now);
  }

  /** After a complete read at `now` naming `named`: what ran before it and what runs now, for `closedOwnerEvents`. */
  read(named: ReadonlySet<string>, now: number): { before: ReadonlySet<string>; after: ReadonlySet<string> } {
    const before = this.#live;
    this.#live = this.#clock.view(before, named, now);
    return { before, after: this.#live };
  }
}

/** The owners that disappeared from a complete snapshot, only for items still with them. */
export function closedOwnerEvents(before: ReadonlySet<string>, after: ReadonlySet<string>, inbox: ChiefInbox): ChiefEvent[] {
  const events: ChiefEvent[] = [];
  for (const [owner, ids] of routeJournal(inbox)) {
    if (before.has(owner) && !after.has(owner)) for (const id of ids) events.push({ id, kind: "owner-closed" });
  }
  return events;
}

const WORDS: Record<ChiefEventKind, string> = {
  "route-held": "route waiting", "route-gave-up": "route held", "route-resumed": "route resumed after conch restarted",
  "route-cancelled-user": "cancelled by the user", "route-taken-back-user": "taken back by the user", "routed-down": "handed down by its lead",
  "not-told": "take-back not told", "owner-not-told": "owner notice unconfirmed", "needs-you": "needs you", working: "working", review: "in review", ready: "ready for you", done: "done", approved: "approved by the user", "owner-closed": "owner closed",
};
const INTERVAL_MS = 60_000;
/** The most changes a notice names; older ones are counted. */
export const NOTICE_EVENTS = 20;
export const USER_NOTICES = { perHour: 6, windowMs: 60 * 60_000 } as const;
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;
const bare = (id: string) => parseWindowKey(id).sessionId;
/** A label as one bounded line, or nothing. */
const oneLine = (value: string | undefined) =>
  (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim() || undefined;

export interface ChiefWakeDeps {
  enabled(): boolean;
  /** The chief's row as the apps show it, once this daemon has met it. */
  chief(): RouteSession | undefined;
  /** The words in the chief's input box now: "" when it is empty, null when conch can't read it. */
  inputBox(session: RouteSession): Promise<string | null>;
  deliver(session: RouteSession, notice: ChiefNotice): Promise<RouteDelivery>;
  /** A notice was delivered: the changes it named have been told to the chief. */
  landed?(events: ChiefNotice["events"]): void;
  notifyUser(notice: { title: string; body: string; source: "conch" }): void;
  /** Reserve the rate limit before typing; a crash cannot establish that no message landed. */
  lastSent?(): number | undefined;
  recordAttempt?(at: number | undefined): boolean;
  log(line: string): void;
  now?(): number;
  schedule?(ms: number, run: () => void): () => void;
}

export class ChiefWake {
  readonly #deps: ChiefWakeDeps;
  /** What the next notice names, oldest first, at most `NOTICE_EVENTS`; `#older` counts the ones that made room. */
  readonly #events = new Map<string, { id: string; kind: ChiefEventKind }>();
  #older = 0;
  /** No try before this: after a box that wasn't empty, a refusal that passes, or an attempt that wasn't saved. */
  #retryAt: number | undefined;
  /** When the tries that keep failing began; past `ROUTE_RETRY.forMs` they stop until a new change or a turn's end. */
  #failingSince: number | undefined;
  #parked = false;
  #wasReady = false;
  #lastSent: number | undefined;
  /** The try that is scheduled, and when it is due. */
  #cancel: (() => void) | undefined;
  #due: number | undefined;
  #sending = false;
  /** The items the user was told need him, by the delivery he was told of. */
  readonly #toldNeedsYou = new Map<string, number>();
  /** When his notices of the last hour went, how many weren't sent since, and the try that says so if nothing else does. */
  #userSent: number[] = [];
  #unsent = 0;
  #userFlush: (() => void) | undefined;

  constructor(deps: ChiefWakeDeps) { this.#deps = deps; this.#lastSent = deps.lastSent?.(); }
  #now(): number { return (this.#deps.now ?? Date.now)(); }
  #schedule(ms: number, run: () => void): () => void {
    if (this.#deps.schedule) return this.#deps.schedule(ms, run);
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  }

  event(event: ChiefEvent): void {
    if (!SAFE_ID.test(event.id)) return;
    if (event.kind === "done" || (event.kind === "working" && event.by === "chief")) this.#toldNeedsYou.delete(event.id);
    const label = oneLine(event.label);
    const where = label ? ` ("${label}")` : "";
    if (event.kind === "needs-you" && this.#toldNeedsYou.get(event.id) !== (event.delivery ?? 0)) {
      this.#toldNeedsYou.delete(event.id);
      this.#toldNeedsYou.set(event.id, event.delivery ?? 0);
      if (this.#toldNeedsYou.size > 2_000) this.#toldNeedsYou.delete(this.#toldNeedsYou.keys().next().value!);
      this.#tellUser("Chief of staff: something needs you", `Item ${event.id}${where} needs your attention.`);
    }
    if (event.kind === "ready") this.#tellUser("Chief of staff: ready for you", `Item ${event.id} is ready for your sign-off.`);
    if (event.kind === "route-gave-up") {
      this.#tellUser("Chief of staff: a route needs a look",
        event.uncertain
          ? `The route for item ${event.id}${where} may have gone in: check that session before sending it again.`
          : `The route for item ${event.id}${where} could not be completed.`);
    }
    if (event.kind === "working" || event.by === "chief" || !this.#deps.enabled()) return;
    const key = `${event.kind}:${event.id}`;
    this.#events.delete(key);
    this.#events.set(key, { id: event.id, kind: event.kind });
    while (this.#events.size > NOTICE_EVENTS) {
      this.#events.delete(this.#events.keys().next().value!);
      this.#older += 1;
    }
    this.#parked = false;
    this.#failingSince = undefined;
    this.poke();
  }

  /** Routes read back after a restart that resumed: the user is told once, and the chief by name, before any is sent. */
  resumed(ids: string[]): void {
    const safe = ids.filter((id) => SAFE_ID.test(id));
    if (!safe.length) return;
    const shown = `${safe.slice(0, 10).join(", ")}${safe.length > 10 ? ` and ${safe.length - 10} more` : ""}`;
    this.#tellUser("Chief of staff: routes resumed after a restart", `conch restarted; item${safe.length === 1 ? "" : "s"} ${shown} will be sent once the chief of staff has been told.`);
    for (const id of safe) this.event({ id, kind: "route-resumed" });
  }

  /**
   * A notice to the user, within `USER_NOTICES`. One over is counted into the next, and when an hour's room comes back
   * with none sent, a notice says how many there were.
   */
  #tellUser(title: string, body: string): void {
    const now = this.#now();
    this.#userSent = this.#userSent.filter((at) => now - at < USER_NOTICES.windowMs);
    if (this.#userSent.length >= USER_NOTICES.perHour) {
      this.#unsent += 1;
      this.#userFlush ??= this.#schedule(this.#userSent[0]! + USER_NOTICES.windowMs - now, () => {
        this.#userFlush = undefined;
        if (this.#unsent) this.#tellUser("Chief of staff: more needs you", "");
      });
      return;
    }
    this.#userSent.push(now);
    const more = this.#unsent;
    this.#unsent = 0;
    this.#userFlush?.();
    this.#userFlush = undefined;
    const counted = more ? `${more} more chief of staff notice${more === 1 ? " was" : "s were"} held back this hour.` : "";
    this.#deps.notifyUser({ title, body: [body, counted].filter(Boolean).join(" "), source: "conch" });
  }

  /** The chief is free for a notice: met, and its row waiting as the apps show it. Rechecked between keys. */
  ready(sessionId: string): boolean {
    const chief = this.#deps.chief();
    return this.#deps.enabled() && chief !== undefined && bare(chief.id) === bare(sessionId) && chief.status === "waiting";
  }

  /** Ready, and its input box read as empty: checked again right before a notice is typed. */
  async clear(sessionId: string): Promise<boolean> {
    const chief = this.#deps.chief();
    if (!chief || !this.ready(sessionId)) return false;
    const box = await this.#deps.inputBox(chief).catch(() => null);
    return box === "" && this.ready(sessionId);
  }

  /** Called on each new published state, a new change, or a live setting change: cheap when nothing changed. */
  poke(): void {
    if (!this.#deps.enabled()) { this.#events.clear(); this.#older = 0; this.#retryAt = undefined; this.#failingSince = undefined; this.#parked = false; }
    const chief = this.#deps.chief();
    const ready = chief !== undefined && this.ready(chief.id);
    if (ready && !this.#wasReady) { this.#parked = false; this.#failingSince = undefined; }
    this.#wasReady = ready;
    const now = this.#now();
    const due = this.#sending || this.#parked || (!this.#events.size && !this.#older) || !ready ? undefined
      : Math.max(now, this.#retryAt ?? now, this.#lastSent === undefined ? now : this.#lastSent + INTERVAL_MS);
    if (this.#cancel && due === this.#due) return;
    this.#cancel?.();
    this.#cancel = undefined;
    this.#due = due;
    if (due !== undefined) this.#cancel = this.#schedule(due - now, () => { this.#cancel = undefined; this.#due = undefined; void this.#send(); });
  }

  /** A try that didn't type anything: tried again shortly, until ten minutes of them; then a new change or turn brings it. */
  #failed(now: number, why: string): void {
    this.#failingSince ??= now;
    if (now - this.#failingSince < ROUTE_RETRY.forMs) { this.#retryAt = now + ROUTE_RETRY.everyMs; return; }
    this.#parked = true;
    this.#retryAt = undefined;
    this.#failingSince = undefined;
    this.#deps.log(`chief: a notice wasn't typed for ten minutes (${why}); it goes with the next one`);
  }

  async #send(): Promise<void> {
    if (this.#sending) return;
    const chief = this.#deps.chief();
    if (!chief || !this.ready(chief.id) || (!this.#events.size && !this.#older)) return this.poke();
    this.#sending = true;
    try {
      if (!(await this.clear(chief.id))) return this.#failed(this.#now(), "its input box wasn't empty, or couldn't be read");
      const events = [...this.#events.values()];
      const older = this.#older;
      const parts = [...events.map((event) => `${event.id} ${WORDS[event.kind]}`), ...(older ? [`${older} older change${older === 1 ? "" : "s"}`] : [])];
      const line = `conch inbox: ${parts.join("; ")}.`;
      const previous = this.#lastSent;
      const attempt = this.#now();
      if (this.#deps.recordAttempt && !this.#deps.recordAttempt(attempt)) {
        this.#deps.log("chief: a notification could not be saved before sending");
        return this.#failed(attempt, "it couldn't be saved first");
      }
      const outcome = await this.#deps.deliver(chief, { line, events, older }).catch((): RouteDelivery => ({ delivered: false, why: "delivery threw", uncertain: true }));
      const now = this.#now();
      if (!outcome.delivered && !outcome.uncertain && outcome.reason && TRANSIENT_ROUTE_REASONS[outcome.reason]) {
        this.#deps.recordAttempt?.(previous);
        return this.#failed(now, outcome.reason);
      }
      // Landed, or may have: an unrecognized failure may have typed the line too, and none is typed twice.
      for (const event of events) {
        const key = `${event.kind}:${event.id}`;
        if (this.#events.get(key) === event) this.#events.delete(key);
      }
      this.#older = Math.max(0, this.#older - older);
      this.#lastSent = now;
      this.#deps.recordAttempt?.(now);
      this.#retryAt = undefined;
      this.#failingSince = undefined;
      if (outcome.delivered) this.#deps.landed?.(events);
      else this.#deps.log("chief: a notice may have gone in, or not; it isn't typed again");
    } finally {
      this.#sending = false;
      this.poke();
    }
  }
}
