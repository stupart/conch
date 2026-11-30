import { randomBytes } from "node:crypto";
import { CHIEF_OF_STAFF } from "./agent-instructions.ts";
import {
  INBOX_LIMITS, itemFor, showItem, type ChiefInbox, type ChiefInboxRequest, type InboxFile, type InboxItem, type PendingShown,
} from "./chief-inbox.ts";
import { CHIEF_ROUTE_DELAY } from "./chief-session.ts";
import { CONTROL_FRAME_MAX_BYTES } from "./control-framing.ts";
import { promptDigest } from "./delivery-evidence.ts";
import { escapeAttribute } from "./peer-messages.ts";
import { listFocusGroups, type FocusPriority, type SidebarGroups } from "./sidebar-groups.ts";
import { parseWindowKey } from "./window-key.ts";

/**
 * The chief of staff's routes: one of Tyler's inbox items, typed into the session that should do it (2026-11-29).
 *
 * Tyler: "routes my exact messages to the right team lead". The authority is the inbox, not the frame around the
 * words: a route names an item and a session, never text, and only the daemon delivers, copying the item's own words
 * byte for byte (`routedFrame`). No request, field or handler supplies words that are typed as his; what the chief or a
 * lead writes (a why, a note, a link) is kept on the item as an agent's.
 *
 * A route is shown before it is sent: it waits `chief-route-delay` seconds (never less than `CHIEF_ROUTE_DELAY.min`),
 * so the chief can tell him where it is going and "no" stops it. A route waiting is held in this daemon's memory only:
 * one a restart interrupts is not sent, and the chief sees the item as new again. A delivery that can't land (a
 * dialog open, a window it would have to raise while he is at the Mac) leaves the item unowned and says why
 * (`InboxItem.held`); conch doesn't try it again by itself.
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
}

export type RouteDelivery = { delivered: true } | { delivered: false; why: string };

export interface ChiefRouterDeps {
  file: InboxFile;
  /** The inbox as anyone may act on it: only items found again in the chief's conversation (`ChiefCapture.readable`). */
  readable(): ChiefInbox;
  isChief(sessionId: string): boolean;
  /** Every live row, subagents' too. */
  sessions(): readonly RouteSession[];
  /** conch's help session, which takes no routed work. */
  isHelp(session: RouteSession): boolean;
  /** The focus group a session is in, by its id. */
  groupOf(sessionId: string): string | undefined;
  /** `chief-route-delay`, read at each route. */
  delaySeconds(): number;
  /** Types words into a row's prompt, as a route's (send origin `route`), and says whether they landed. */
  deliver(session: RouteSession, text: string): Promise<RouteDelivery>;
  log(line: string): void;
  /** The published state should be drawn again. */
  changed?(): void;
  now?(): number;
  /** Runs `run` after `ms`; the function it returns cancels it. */
  schedule?(ms: number, run: () => void): () => void;
  suffix?(): string;
}

interface Pending { to: RouteSession; why: string; confidence?: number; due: number; cancel(): void; sending?: true }

type Answer = Record<string, unknown>;
const refused = (error: string): Answer => ({ kind: "chief-inbox-error", error });
const bare = (id: string) => parseWindowKey(id).sessionId;
const open = (item: InboxItem) => item.status !== "done" && item.status !== "dropped";
/** The delivery that has it now: the latest, unless it was taken back. */
const holding = (item: InboxItem) => {
  const latest = item.deliveries.at(-1);
  return latest && latest.takenBack === undefined ? latest : undefined;
};

export class ChiefRouter {
  readonly #deps: ChiefRouterDeps;
  readonly #pending = new Map<string, Pending>();

  constructor(deps: ChiefRouterDeps) {
    this.#deps = deps;
  }

  #now(): number { return (this.#deps.now ?? Date.now)(); }
  #label(sessionId: string): string {
    return this.#deps.sessions().find((row) => bare(row.id) === bare(sessionId))?.label ?? sessionId;
  }
  /** One item changed, in the inbox the daemon holds (never the filtered copy `readable` gives). */
  #save(id: string, change: (item: InboxItem) => InboxItem): void {
    const inbox = this.#deps.file.inbox;
    this.#deps.file.save({ ...inbox, items: inbox.items.map((item) => (item.id === id ? change(item) : item)) });
    this.#deps.changed?.();
  }

  /** `route`, `--cancel`, `--take-back` and `inbox update`. */
  handle(request: Extract<ChiefInboxRequest, { action: "route" | "cancel" | "take-back" | "update" }>): Answer {
    switch (request.action) {
      case "route": return this.route(request);
      case "cancel": return this.cancel(request);
      case "take-back": return this.takeBack(request);
      case "update": return this.update(request);
    }
  }

  /** The route waiting for an item, as the chief's list shows it. */
  pendingFor(id: string): PendingShown | undefined {
    const pending = this.#pending.get(id);
    if (!pending) return undefined;
    return { to: bare(pending.to.id), toLabel: pending.to.label, inSeconds: Math.max(0, Math.ceil((pending.due - this.#now()) / 1_000)) };
  }

  /** Every route waiting, for the apps: which item, to whom, and when it goes. */
  pendingRoutes(): Array<{ item: string; to: string; at: number }> {
    return [...this.#pending].map(([item, pending]) => ({ item, to: bare(pending.to.id), at: pending.due }));
  }

  /** The item a route may send, or why not. Asked again when the delay is up: in those seconds anything may change. */
  #routable(id: string): { item: InboxItem } | { error: string } {
    const item = this.#deps.readable().items.find((one) => one.id === id);
    if (!item) {
      return this.#deps.file.inbox.items.some((one) => one.id === id)
        ? { error: `item ${id} hasn't been found in the chief of staff's own conversation yet, so it can't be routed` }
        : { error: `no such item: ${id}` };
    }
    if (!PLAIN_ID.test(id)) return { error: `item ${id}'s id isn't one conch makes, so it is never typed into a session` };
    if (!open(item)) return { error: `item ${id} is ${item.status}` };
    if (item.unconfirmed) return { error: `item ${id} was heard while something else was playing, so it is unconfirmed and can't be routed: ask the user to say or type it again` };
    const with_ = holding(item);
    if (with_) return { error: `item ${id} is with "${this.#label(with_.to)}" already: route ${id} --take-back first` };
    return { item };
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
    if (!this.#deps.isChief(request.caller)) return refused("only conch's chief of staff routes an item");
    const waiting = this.#pending.get(request.id);
    if (waiting) return refused(`item ${request.id} is already going to "${waiting.to.label}": route ${request.id} --cancel first`);
    const routable = this.#routable(request.id);
    if ("error" in routable) return refused(routable.error);
    const target = this.#target(request.to);
    if ("error" in target) return refused(target.error);
    // The suffix is the same length whatever it is, so this is the size it will be.
    const framed = routedFrame(routable.item, () => "00000000");
    const bytes = framed === null ? Infinity : Buffer.byteLength(framed);
    if (bytes > ROUTE_MAX_BYTES) return refused(`item ${request.id} is too long to type into a session (${bytes} bytes framed; at most ${ROUTE_MAX_BYTES}): ask the user to say it in parts`);
    // Never sooner: an instant route would act on an owner or status nobody has checked (chief-inbox.ts).
    const seconds = Math.min(CHIEF_ROUTE_DELAY.max, Math.max(CHIEF_ROUTE_DELAY.min, Math.round(this.#deps.delaySeconds())));
    const schedule = this.#deps.schedule ?? ((ms: number, run: () => void) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); });
    const { session } = target;
    this.#pending.set(request.id, {
      to: session, why: request.why, ...(request.confidence !== undefined ? { confidence: request.confidence } : {}),
      due: this.#now() + seconds * 1_000,
      cancel: schedule(seconds * 1_000, () => void this.#send(request.id)),
    });
    this.#deps.log(`inbox: ${request.id} goes to "${session.label}" in ${seconds} s`);
    this.#deps.changed?.();
    return {
      kind: "chief-inbox", done: `${request.id} goes to "${session.label}" in ${seconds} s unless it is cancelled (route ${request.id} --cancel)`,
      item: request.id, to: bare(session.id), toLabel: session.label, inSeconds: seconds,
    };
  }

  /** The delay is up: asked again, framed, typed, and the item says where it is now. */
  async #send(id: string): Promise<void> {
    const pending = this.#pending.get(id);
    if (!pending || pending.sending) return;
    pending.sending = true;
    const routable = this.#routable(id);
    const target = this.#target(pending.to.id);
    const framed = "item" in routable ? routedFrame(routable.item, this.#deps.suffix) : null;
    let outcome: RouteDelivery;
    if ("error" in routable) outcome = { delivered: false, why: routable.error };
    else if ("error" in target) outcome = { delivered: false, why: target.error };
    else if (framed === null) outcome = { delivered: false, why: "conch couldn't find a tag that isn't in the user's words" };
    else outcome = await this.#deps.deliver(target.session, framed).catch((error: unknown) => ({ delivered: false as const, why: error instanceof Error ? error.message : String(error) }));
    this.#pending.delete(id);
    if (!this.#deps.file.inbox.items.some((item) => item.id === id)) return this.#deps.changed?.();
    const to = bare(pending.to.id);
    const at = this.#now();
    if (!outcome.delivered) {
      this.#save(id, (item) => {
        const { owner: _owner, ...rest } = item;
        return { ...rest, status: "new", held: { to, why: outcome.why.slice(0, INBOX_LIMITS.why), at } };
      });
      return this.#deps.log(`inbox: ${id} wasn't typed into "${pending.to.label}": ${outcome.why}`);
    }
    const group = this.#deps.groupOf(to);
    this.#save(id, (item) => {
      const { held: _held, ...rest } = item;
      // Routed again after it was taken back: from whom, so a correction can be read off the item.
      const last = item.deliveries.at(-1);
      const correctedFrom = last?.takenBack !== undefined ? last.to : undefined;
      return {
        ...rest, status: "routed", owner: { sessionId: to, ...(group ? { group } : {}) },
        route: { why: pending.why, ...(pending.confidence !== undefined ? { confidence: pending.confidence } : {}), ...(correctedFrom ? { correctedFrom } : {}) },
        deliveries: [...item.deliveries, { to, at, digest: promptDigest(framed!) }].slice(-INBOX_LIMITS.deliveries),
      };
    });
    this.#deps.log(`inbox: routed ${id} to "${pending.to.label}"`);
  }

  cancel(request: Extract<ChiefInboxRequest, { action: "cancel" }>): Answer {
    if (!this.#deps.isChief(request.caller)) return refused("only conch's chief of staff cancels a route");
    const pending = this.#pending.get(request.id);
    if (!pending) return refused(`item ${request.id} has no route waiting${this.#holder(request.id) ? `: it is with "${this.#holder(request.id)}"; route ${request.id} --take-back takes it back` : ""}`);
    if (pending.sending) return refused(`too late to cancel: conch is typing ${request.id} into "${pending.to.label}" now; route ${request.id} --take-back once it has gone`);
    pending.cancel();
    this.#pending.delete(request.id);
    this.#deps.log(`inbox: the route of ${request.id} to "${pending.to.label}" was cancelled`);
    this.#deps.changed?.();
    return { kind: "chief-inbox", done: `cancelled: ${request.id} won't go to "${pending.to.label}"` };
  }

  #holder(id: string): string | undefined {
    const item = this.#deps.readable().items.find((one) => one.id === id);
    const with_ = item ? holding(item) : undefined;
    return with_ ? this.#label(with_.to) : undefined;
  }

  takeBack(request: Extract<ChiefInboxRequest, { action: "take-back" }>): Answer {
    if (!this.#deps.isChief(request.caller)) return refused("only conch's chief of staff takes an item back");
    const item = this.#deps.readable().items.find((one) => one.id === request.id);
    if (!item) return refused(`no such item: ${request.id}`);
    const pending = this.#pending.get(request.id);
    if (pending) return refused(pending.sending ? `conch is typing ${request.id} into "${pending.to.label}" now: take it back once it has gone` : `${request.id} hasn't gone yet: route ${request.id} --cancel stops it`);
    const with_ = holding(item);
    if (!with_) return refused(`item ${request.id} isn't with any session: there is nothing to take back`);
    const at = this.#now();
    this.#save(request.id, (one) => {
      const { owner: _owner, ...rest } = one;
      return {
        ...rest, status: "new",
        deliveries: one.deliveries.map((delivery, index) => (index === one.deliveries.length - 1 ? { ...delivery, takenBack: at } : delivery)),
        // The chief's reason is an agent's words, kept as a note: never typed into the session it was with.
        ...(request.why ? { notes: [...(one.notes ?? []), { at, by: bare(request.caller), text: request.why }].slice(-INBOX_LIMITS.notes) } : {}),
      };
    });
    const old = this.#deps.sessions().find((row) => bare(row.id) === with_.to && !row.parentSessionId);
    const label = old?.label ?? with_.to;
    this.#deps.log(`inbox: ${request.id} was taken back from "${label}"`);
    // conch's own words, no frame of his: the session that had it stops, and its inbox says it isn't its any more.
    if (old) {
      void this.#deps.deliver(old, CHIEF_OF_STAFF.takenBack(request.id))
        .then((sent) => this.#deps.log(`inbox: "${label}" ${sent.delivered ? "was told" : `wasn't told (${sent.why})`} that ${request.id} was taken back`), () => {});
    }
    return { kind: "chief-inbox", done: `took ${request.id} back from "${label}"${old ? "; conch is telling it to stop" : "; it isn't running, so it isn't told"}` };
  }

  /** `inbox update`: by the item's owner now, or the chief. A note and a link are an agent's, kept apart from his words. */
  update(request: Extract<ChiefInboxRequest, { action: "update" }>): Answer {
    const inbox = this.#deps.readable();
    const caller = bare(request.caller);
    const chief = this.#deps.isChief(request.caller);
    // Asked by a session it was never routed to: answered as an id nobody filed is (`itemFor`).
    if (!itemFor(inbox, request.id, caller)) return refused(`no such item: ${request.id}`);
    const item = inbox.items.find((one) => one.id === request.id)!;
    if (!chief && !showItem(item, caller).routedToYou) return refused(`item ${request.id} isn't yours now: only the session it is with, or the chief of staff, updates it`);
    if (!chief && !open(item)) return refused(`item ${request.id} is ${item.status}: only the chief of staff changes it now`);
    const pending = this.#pending.get(request.id);
    if (pending?.sending) return refused(`conch is typing ${request.id} into "${pending.to.label}" now: try again in a moment`);
    const links = [...item.links];
    for (const link of request.links ?? []) if (!links.some((one) => one.kind === link.kind && one.ref === link.ref)) links.push(link);
    if (links.length > INBOX_LIMITS.links) return refused(`an item keeps at most ${INBOX_LIMITS.links} links`);
    if (request.status === "done" && !chief && !links.length) {
      return refused("done needs evidence: add --link pr|atlas|deliverable|session|url <ref>, what shows it is done");
    }
    // The chief closing an item stops a route still waiting.
    if (pending && !open({ ...item, status: request.status })) {
      pending.cancel();
      this.#pending.delete(request.id);
    }
    const at = this.#now();
    this.#save(request.id, (one) => ({
      ...one, status: request.status, links,
      ...(request.note ? { notes: [...(one.notes ?? []), { at, by: caller, text: request.note }].slice(-INBOX_LIMITS.notes) } : {}),
    }));
    this.#deps.log(`inbox: ${request.id} is ${request.status} (${chief ? "the chief of staff" : `"${this.#label(caller)}"`})`);
    return { kind: "chief-inbox", done: `${request.id} is ${request.status}` };
  }
}

/** One live session as the roster says it: a line, with how many open items of the inbox it has. */
export interface RosterSession { id: string; label: string; status?: string; cwd?: string; open: number }

export interface Roster {
  groups: Array<{ id: string; name: string; priority: FocusPriority; lead: RosterSession | null; sessions: RosterSession[] }>;
  /** The live sessions in no focus group, by folder. */
  ungrouped: Array<{ folder: string; sessions: RosterSession[] }>;
  /** The Claude sign-ins a session can start on, by label. */
  signIns: string[];
}

/**
 * What the chief routes from, read for every item, so small: each focus group in Tyler's order with its priority, its
 * lead and its other live sessions, then the sessions in no group by folder, then the sign-ins. No transcript, no
 * reply: a line a session. The chief itself and conch's help session are no one to route to, and aren't in it.
 */
export function buildRoster(world: {
  layout: SidebarGroups;
  sessions: readonly RouteSession[];
  inbox: ChiefInbox;
  signIns: readonly string[];
  isChief(sessionId: string): boolean;
  isHelp(session: RouteSession): boolean;
}): Roster {
  const live = world.sessions.filter((row) => !row.parentSessionId && !world.isChief(row.id) && !world.isHelp(row));
  const owned = new Map<string, number>();
  for (const item of world.inbox.items) {
    if (item.owner && open(item)) owned.set(item.owner.sessionId, (owned.get(item.owner.sessionId) ?? 0) + 1);
  }
  const line = (row: RouteSession): RosterSession => ({
    id: row.id, label: row.label, ...(row.status ? { status: row.status } : {}), ...(row.cwd ? { cwd: row.cwd } : {}), open: owned.get(bare(row.id)) ?? 0,
  });
  const byId = new Map(live.map((row) => [row.id, row]));
  const listed = listFocusGroups(world.layout, live);
  const groups = listed.groups.map((group) => ({
    id: group.id, name: group.name, priority: group.priority,
    lead: group.lead ? line(byId.get(group.lead.id)!) : null,
    sessions: group.sessions.filter((session) => session.id !== group.lead?.id).map((session) => line(byId.get(session.id)!)),
  }));
  const grouped = new Set(world.layout.groups.map((group) => group.id));
  const folders = new Map<string, RosterSession[]>();
  for (const row of live) {
    if (grouped.has(world.layout.placements[row.id] ?? "")) continue;
    const folder = row.cwd ?? "(no folder)";
    folders.set(folder, [...(folders.get(folder) ?? []), line(row)]);
  }
  const ungrouped = [...folders].sort(([a], [b]) => a.localeCompare(b)).map(([folder, sessions]) => ({ folder, sessions }));
  return { groups, ungrouped, signIns: [...world.signIns] };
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
