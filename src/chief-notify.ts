import type { ChiefInbox } from "./chief-inbox.ts";
import { ROUTE_RETRY, TRANSIENT_ROUTE_REASONS, routeJournal, type RouteDelivery, type RouteSession } from "./chief-route.ts";
import { parseWindowKey } from "./window-key.ts";

/** These events carry ids and conch's own descriptions, never a prompt or an agent's note. */
export type ChiefEventKind = "filed" | "route-held" | "route-gave-up" | "not-told" | "needs-you" | "done" | "owner-closed";
export interface ChiefEvent { id: string; kind: ChiefEventKind; label?: string; silent?: true }

/** The owners that disappeared from a complete snapshot, only for items still with them. */
export function closedOwnerEvents(before: ReadonlySet<string>, after: ReadonlySet<string>, inbox: ChiefInbox): ChiefEvent[] {
  const events: ChiefEvent[] = [];
  for (const [owner, ids] of routeJournal(inbox)) {
    if (before.has(owner) && !after.has(owner)) for (const id of ids) events.push({ id, kind: "owner-closed" });
  }
  return events;
}

const WORDS: Record<ChiefEventKind, string> = {
  filed: "filed", "route-held": "route waiting", "route-gave-up": "route held", "not-told": "take-back not told",
  "needs-you": "needs you", done: "done", "owner-closed": "owner closed",
};
const INTERVAL_MS = 60_000;
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;
const label = (value: string | undefined) => (value ?? "lead").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 80).trim() || "lead";

export interface ChiefWakeDeps {
  enabled(): boolean;
  /** Only the met chief, when running. */
  chief(): RouteSession | undefined;
  deliver(session: RouteSession, line: string): Promise<RouteDelivery>;
  notifyUser(notice: { title: string; body: string; source: "conch" }): void;
  /** Reserve the rate limit before typing; a crash cannot establish that no message landed. */
  lastSent?(): number | undefined;
  recordAttempt?(at: number | undefined): boolean;
  log(line: string): void;
  now?(): number;
  schedule?(ms: number, run: () => void): () => void;
}

/** Batches wakeups until the chief is idle and never repeats a send that may have landed. */
export class ChiefWake {
  readonly #deps: ChiefWakeDeps;
  readonly #events = new Map<string, ChiefEvent>();
  #retry: { events: ChiefEvent[]; since: number; due: number } | undefined;
  #working: { id: string; value: boolean } | undefined;
  #lastSent: number | undefined;
  #cancel: (() => void) | undefined;
  #sending = false;

  constructor(deps: ChiefWakeDeps) { this.#deps = deps; this.#lastSent = deps.lastSent?.(); }
  #now(): number { return (this.#deps.now ?? Date.now)(); }
  #schedule(ms: number, run: () => void): () => void {
    if (this.#deps.schedule) return this.#deps.schedule(ms, run);
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  }

  event(event: ChiefEvent): void {
    if (!SAFE_ID.test(event.id)) return;
    if (event.kind === "needs-you" || event.kind === "route-gave-up") {
      this.#deps.notifyUser({ title: label(event.label), body: event.kind === "needs-you"
        ? `Item ${event.id} needs your attention.` : `The route for item ${event.id} could not be completed.`, source: "conch" });
    }
    if (event.silent || !this.#deps.enabled()) return;
    this.#events.set(`${event.kind}:${event.id}`, { id: event.id, kind: event.kind });
    this.poke();
  }

  turn(sessionId: string, working: boolean): void {
    this.#working = { id: parseWindowKey(sessionId).sessionId, value: working };
    this.poke();
  }

  /** Rechecked immediately before a notice reaches the quiet injector. */
  ready(sessionId: string): boolean {
    const chief = this.#deps.chief();
    const id = parseWindowKey(sessionId).sessionId;
    return this.#deps.enabled() && chief !== undefined && parseWindowKey(chief.id).sessionId === id && chief.status === "waiting"
      && !(this.#working?.id === id && this.#working.value);
  }

  /** Called on a complete session snapshot, a turn end, or a live setting change. */
  poke(): void {
    this.#cancel?.();
    this.#cancel = undefined;
    if (!this.#deps.enabled()) { this.#events.clear(); this.#retry = undefined; return; }
    if (this.#sending || (!this.#events.size && !this.#retry)) return;
    const chief = this.#deps.chief();
    if (!chief || chief.status !== "waiting" || (this.#working?.id === parseWindowKey(chief.id).sessionId && this.#working.value)) return;
    const now = this.#now();
    if (this.#retry && now >= this.#retry.since + ROUTE_RETRY.forMs) {
      this.#deps.log("chief: a notification could not be delivered after ten minutes");
      this.#retry = undefined;
      if (!this.#events.size) return;
    }
    const due = Math.max(now, this.#retry?.due ?? now, this.#lastSent === undefined ? now : this.#lastSent + INTERVAL_MS);
    this.#cancel = this.#schedule(due - now, () => { this.#cancel = undefined; void this.#send(); });
  }

  async #send(): Promise<void> {
    const chief = this.#deps.chief();
    if (!this.#deps.enabled() || !chief || chief.status !== "waiting" || (this.#working?.id === parseWindowKey(chief.id).sessionId && this.#working.value)) return this.poke();
    let events = this.#retry?.events;
    if (!events) {
      events = [];
      let length = "conch inbox: ".length;
      for (const [key, event] of this.#events) {
        const part = `${event.id} ${WORDS[event.kind]}`;
        if (events.length && length + part.length + 2 > 500) break;
        events.push(event);
        length += part.length + 2;
        this.#events.delete(key);
      }
    }
    if (!events.length) return;
    const line = `conch inbox: ${events.map((event) => `${event.id} ${WORDS[event.kind]}`).join("; ")}.`;
    const previous = this.#lastSent;
    const attempt = this.#now();
    if (this.#deps.recordAttempt && !this.#deps.recordAttempt(attempt)) {
      this.#retry = { events, since: this.#retry?.since ?? attempt, due: attempt + ROUTE_RETRY.everyMs };
      this.#deps.log("chief: a notification could not be saved before sending");
      return this.poke();
    }
    this.#sending = true;
    const outcome = await this.#deps.deliver(chief, line).catch((): RouteDelivery => ({ delivered: false, why: "delivery threw", uncertain: true }));
    this.#sending = false;
    const now = this.#now();
    if (outcome.delivered) {
      this.#lastSent = now;
      this.#deps.recordAttempt?.(now);
      this.#retry = undefined;
    } else if (!outcome.uncertain && outcome.reason && TRANSIENT_ROUTE_REASONS[outcome.reason]) {
      this.#deps.recordAttempt?.(previous);
      const since = this.#retry?.since ?? now;
      this.#retry = { events, since, due: now + ROUTE_RETRY.everyMs };
    } else {
      // An unrecognized failure may have typed the line, too; neither it nor an uncertain send is repeated.
      this.#lastSent = now;
      this.#deps.recordAttempt?.(now);
      this.#retry = undefined;
      this.#deps.log("chief: a notification was not delivered");
    }
    this.poke();
  }
}
