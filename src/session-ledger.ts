import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { dirname, join } from "node:path";
import type { TurnEvent } from "./hook.ts";
import {
  approveReview,
  capReviews,
  filedVersions,
  removeReviews,
  unapproveReview,
  type PanelSessionState,
  type SessionReview,
} from "./panel.ts";
import type { ReviewApprovalOutcome } from "./session-actions-overlay.ts";
import { checkApprovalRequest } from "./review-approval.ts";
import { checkFocusShape, deliverableFacts, isDeliverableKind } from "./deliverables.ts";
import { reviewIdentity } from "./records-receipts.ts";
import { writeSettingsFileAtomic } from "./settings.ts";
import { checkReviewScene, LINK_REFUSED_MAX } from "./snippet.ts";
import { discardPreview, previewFolderPath } from "./review-preview.ts";
import { deliverableStoreDir, discardStoredCopy, storeEntry, sweepStore } from "./deliverable-store.ts";
import { captureFolderPath } from "./capture-folder.ts";
import { ACCESS_STATES, discardCapture, type AccessState } from "./page-access.ts";

/**
 * The saved-deliverables file stops growing here: newest reviews first, a session that doesn't fit
 * left out. It bounds the file as written, pretty-printed, which is how it has been read and fixed
 * by hand. 256 KB was set when a deliverable was a summary and a link; an agent's marks
 * (`REVIEW_MARKS_MAX_BYTES`) grow about four times pretty-printed and are written seven times a
 * session, so eight sessions each holding six at that cap came to about 1 MB, and all but two were
 * lost at the next restart. Room for twice that; reading it back at start is a few milliseconds.
 */
export const MAX_REVIEWS_BYTES = 2_000_000;
/**
 * How long a dropped deliverable's copy outlives the drop: past the publish that tells the apps (`discardDroppedCopies`).
 * `CONCH_COPY_GRACE_MS` shortens it for the end-to-end run, which watches a removed copy go.
 */
export const COPY_GRACE_MS = 60_000;
function copyGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const named = Number(env.CONCH_COPY_GRACE_MS);
  return env.CONCH_COPY_GRACE_MS && Number.isFinite(named) && named >= 0 ? named : COPY_GRACE_MS;
}

/**
 * How long a session must be missing from complete reads before it is gone (`MissingClock`).
 *
 * 2026-12-01 21:56:10, Codex's updater restarted its shared app-server (0.172.0 to 0.173.0): the old server let go of
 * every thread it hosted and the new one took them back within a second. A complete read in that second lacked a
 * thread idle for weeks that the server had open all along, and the ledger forgot it and its deliverables at once.
 * The same ninety seconds a started session's record allows (agent-close.ts `STARTED_ENDED_GRACE_MS`).
 */
export const MISSING_GRACE_MS = 90_000;

/**
 * When each session complete reads stopped naming was first found missing, as `reconcileStarters` dates `endedAt`: gone
 * only once complete reads have found it missing for `MISSING_GRACE_MS`. The clock never runs across a gap with no read
 * at all: a complete read more than the grace after the last read of any kind (the daemon's first, the first after the
 * Mac wakes) starts every clock again, since nothing was watched in between. Incomplete reads in between are watching:
 * one that names a session stops its clock (`named`), and what it lacks proves nothing either way, so the clocks run on.
 */
export class MissingClock {
  readonly #since = new Map<string, number>();
  #lastRead: number | undefined;

  /** An incomplete read at `now` named these: none of them is missing. */
  named(ids: Iterable<string>, now: number): void {
    this.#lastRead = now;
    for (const id of ids) this.#since.delete(id);
  }

  /** After a complete read at `now` naming `live`: which of `tracked` are gone. */
  gone(live: Pick<ReadonlySet<string>, "has">, tracked: Iterable<string>, now: number): Set<string> {
    const fresh = this.#lastRead === undefined || now - this.#lastRead > MISSING_GRACE_MS;
    this.#lastRead = now;
    const gone = new Set<string>();
    const missing = new Set<string>();
    for (const id of tracked) {
      if (live.has(id)) continue;
      const since = this.#since.get(id);
      if (since === undefined || fresh) {
        this.#since.set(id, now);
        missing.add(id);
      } else if (now - since >= MISSING_GRACE_MS) gone.add(id);
      else missing.add(id);
    }
    // Only a clock still running stays: one named again, gone now, or no longer tracked stops.
    for (const id of [...this.#since.keys()]) if (!missing.has(id)) this.#since.delete(id);
    return gone;
  }

  /** `previous` and `live` together, less what is gone: what a complete read says runs, the grace counted in. */
  view(previous: ReadonlySet<string>, live: ReadonlySet<string>, now: number): Set<string> {
    const gone = this.gone(live, previous, now);
    return new Set([...live, ...[...previous].filter((id) => !gone.has(id))]);
  }
}
/** How long a forgotten session's deliverables are kept for it to come back to (`restoreForgotten`). */
export const FORGOTTEN_KEEP_MS = 30 * 24 * 60 * 60_000;
/** The most forgotten sessions kept, newest first, and the most their file holds, written as reviews.json is. */
export const MAX_FORGOTTEN_SESSIONS = 100;
export const MAX_FORGOTTEN_BYTES = 1_000_000;
/** The most disk the stored copies (deliverable-store.ts) of forgotten sessions' deliverables may take, newest first. */
export const MAX_FORGOTTEN_COPY_BYTES = 200 * 1024 * 1024;

/** A session forgotten while it held deliverables (`SessionLedger.forget`), kept for it to come back to. */
interface ForgottenSession {
  label: string;
  forgottenAt: number;
  reviews: SessionReview[];
  versions?: Record<string, number>;
}

/** One held deliverable as the saved files write it. */
function wireReview(held: SessionReview): object {
  return {
    summary: held.summary,
    ...(held.link ? { link: held.link } : {}),
    ...(held.scene ? { scene: held.scene } : {}),
    at: held.at,
    id: held.id,
    ...(held.viewedAt !== undefined ? { viewedAt: held.viewedAt } : {}),
    ...(held.approvedAt !== undefined ? { approvedAt: held.approvedAt } : {}),
    ...(held.asksApproval ? { asksApproval: true, ...(held.approvalLabel ? { approvalLabel: held.approvalLabel } : {}) } : {}),
    ...(held.kind ? { kind: held.kind } : {}),
    ...(held.kindSource ? { kindSource: held.kindSource } : {}),
    ...(held.artifact ? { artifact: held.artifact } : {}),
    ...(held.version !== undefined ? { version: held.version } : {}),
    ...(held.preview ? { preview: held.preview } : {}),
    ...(held.focus?.length ? { focus: held.focus } : {}),
    ...(held.seen && Object.keys(held.seen).length ? { seen: held.seen } : {}),
    ...(held.linkRefused ? { linkRefused: held.linkRefused } : {}),
    ...(held.roots?.length ? { roots: held.roots } : {}),
    ...(held.snapshot ? { snapshot: held.snapshot } : {}),
    ...(held.access ? { access: held.access } : {}),
  };
}

/** Two sets of held deliverables as one, oldest first: one in both is the newer set's. */
function joinedReviews(older: readonly SessionReview[], newer: readonly SessionReview[]): SessionReview[] {
  const ids = new Set(newer.map((one) => one.id));
  return [...older.filter((one) => !ids.has(one.id)), ...newer].sort((a, b) => a.at - b.at);
}

/** Each artifact's higher number of two `versions` records. */
function mergedVersions(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): Record<string, number> | undefined {
  const next: Record<string, number> = { ...a };
  for (const [artifact, version] of Object.entries(b ?? {})) next[artifact] = Math.max(next[artifact] ?? 0, version);
  return Object.keys(next).length ? next : undefined;
}

type OrderedTurnEvent = Pick<TurnEvent, "type" | "sessionId" | "eventAt">;

export const STATE_EVENT_TYPES: ReadonlySet<TurnEvent["type"]> = new Set([
  "working",
  "turn-end",
  "needs-you",
]);

export function eventTimestamp(eventAt: unknown): number {
  return typeof eventAt === "number" && Number.isFinite(eventAt) && eventAt > 0 ? eventAt : 0;
}

/**
 * Arrival can invert occurrence order because separate hooks do different I/O.
 * Keep the newest state event seen for each session before queued handling, and
 * use object identity to invalidate an older event already sitting in the queue.
 */
export class TurnEventOrder {
  readonly #latest = new Map<string, { at: number; event: OrderedTurnEvent }>();

  accept(event: OrderedTurnEvent): boolean {
    if (!event.sessionId || !STATE_EVENT_TYPES.has(event.type)) return true;
    const at = eventTimestamp(event.eventAt);
    const current = this.#latest.get(event.sessionId);
    if (current && current.at > at) return false;
    this.#latest.set(event.sessionId, { at, event });
    return true;
  }

  isCurrent(event: OrderedTurnEvent): boolean {
    if (!event.sessionId || !STATE_EVENT_TYPES.has(event.type)) return true;
    return this.#latest.get(event.sessionId)?.event === event;
  }

  forget(sessionId: string): void {
    this.#latest.delete(sessionId);
  }

  prune(liveIds: Pick<ReadonlySet<string>, "has">): void {
    for (const id of this.#latest.keys()) {
      if (!liveIds.has(id)) this.#latest.delete(id);
    }
  }
}

/** Which process and folder a session is in now, and what it is called. */
export type SessionIdentity = Pick<TurnEvent, "pid" | "cwd" | "label">;

/**
 * Point one held event at the process that has its session now, in place.
 *
 * In place because the event queue, manual-mode replay and `TurnEventOrder`
 * all hold these exact objects: a copy would be a different event to each of
 * them. Only who the session is changes: what it said, its deliverable, its
 * transcript and its mark stay as they were.
 *
 * All or nothing on the pid: with no registry entry to read, the hook's label
 * is only the folder's name, and a guess must not replace what was known.
 */
export function refreshTurnIdentity(event: TurnEvent, identity: SessionIdentity): boolean {
  const pid = identity.pid;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false;
  let changed = false;
  if (event.pid !== pid) {
    event.pid = pid;
    changed = true;
  }
  if (identity.cwd && event.cwd !== identity.cwd) {
    event.cwd = identity.cwd;
    changed = true;
  }
  if (identity.label && event.label !== identity.label) {
    event.label = identity.label;
    changed = true;
  }
  return changed;
}

/**
 * Owns daemon state keyed by conch's addressable session/window id.
 *
 * The fields stay public so hot render paths, raw Map/Set iteration, and
 * controller hand-off keep the same shape they had before this extraction.
 */
export class SessionLedger {
  constructor(
    /** Where each session's current deliverable outlives the daemon. Absent writes nothing. */
    readonly reviewsPath?: string,
    /** Where it lived before it moved home; read only while `reviewsPath` is absent. */
    readonly legacyReviewsPath?: string,
    /** conch's snapshot folder (`previewFolder`): the one place a deliverable's snapshot is deleted from. */
    readonly previewsFolder: string = previewFolderPath(),
    /** conch's store of copies (deliverable-store.ts): the one place a deliverable's copy is deleted from. */
    readonly deliverablesFolder: string = deliverableStoreDir(),
    /** conch's capture folder (capture-folder.ts): the one place a `url` deliverable's snapshot is deleted from. */
    readonly capturesFolder: string = captureFolderPath(),
  ) {}
  #savedReviews = "";
  /**
   * How many pieces of sea glass approving results has earned, ever: one per approval, one back for an approval undone
   * within `UNAPPROVE_WINDOW_MS` (2026-10-05, Tyler's decision). Published as `seaGlass`, which the lagoon's jar shows.
   *
   * Kept in its own small file beside reviews.json (`seaGlassPath`), not inside it. reviews.json is a map of session id
   * to what that session holds: it drops a session when it ends, leaves out whatever is over `MAX_REVIEWS_BYTES`, and a
   * daemon rolled back to before this rewrites it from its own model, without a key it doesn't know. A lifetime count
   * must survive all three. An approval writes both files (the review's `approvedAt` there, the count here); a crash
   * between the two writes can leave the count one off, which is the price of not coupling the count to the ledger.
   */
  seaGlass = 0;
  #savedSeaGlass: number | undefined;
  /** The snapshots (`preview`) held deliverables named at the last save. */
  #savedPreviews = new Set<string>();
  /** The Mac's pictures of pages (`snapshot`) held deliverables named at the last save. */
  #savedSnapshots = new Set<string>();
  /** The store's version folders held deliverables named at the last save (`storeEntry`). */
  #savedCopies = new Set<string>();
  /** Version folders no held deliverable names any more, and when that was seen: deleted after `COPY_GRACE_MS`. */
  #droppedCopies = new Map<string, number>();
  /** The grace a dropped copy gets here (`copyGraceMs`), and the timer that ends the next one's. */
  readonly copyGraceMs = copyGraceMs();
  #discardTimer: ReturnType<typeof setTimeout> | undefined;
  // session -> last time conch drove it. Cleanup is still the TTL in markInjected.
  readonly injectedAt = new Map<string, number>();
  // Sessions that finished while paused; latest per session.
  readonly pending = new Map<string, TurnEvent>();
  // Dashboard latch: working / waiting / needs, possibly newer than registry state.
  readonly sessionStates = new Map<string, PanelSessionState>();
  readonly eventOrder = new TurnEventOrder();
  // Per-session manual mode holds only the newest turn for replay.
  readonly pausedSessionIds = new Set<string>();
  // Sessions resumed by name out of a global pause; global edges clear this set.
  readonly resumedSessionIds = new Set<string>();
  readonly prioritizedSessionIds = new Set<string>();
  readonly dismissedSessionIds = new Set<string>();
  readonly sessionHeldTurns = new Map<string, TurnEvent>();
  readonly dismissedHeldTurns = new Map<string, TurnEvent>();
  /**
   * Sessions an agent closed, their rows taken away at once (voice-loop `closeWorker`): nothing each has still to say is
   * said, and nothing held of it replays, until it runs again. What it published is still filed. Not cleared by
   * forget(): kept until nothing of the session is left in the queue (voice-loop `releaseClosedWorkers`).
   */
  readonly agentClosedSessionIds = new Set<string>();
  readonly latestTurnBySession = new Map<string, TurnEvent>();
  // A12: the "Codex row has no pid" warning latch — one record per unresolved
  // interval. Lived in the daemon closure before, where nothing pruned it.
  readonly reportedMissingCodexPid = new Set<string>();
  /** When complete reads first found each tracked session missing (`forgetGone`). */
  readonly #missing = new MissingClock();
  /**
   * Sessions forgotten while they held deliverables, by id: kept `FORGOTTEN_KEEP_MS` in their own file beside the saved
   * deliverables (`forgottenPath`), with every file they name, and put back if the session is seen again
   * (`restoreForgotten`). A forget is a judgment that a session has gone, and one made wrongly cost its deliverables.
   */
  readonly #forgotten = new Map<string, ForgottenSession>();
  /** The forgotten file as last written; "{}" for none, so a ledger that forgets nothing never writes one. */
  #savedForgotten = "{}";
  /** Bytes in each store version folder a forgotten session names: a folder is written once, when it is filed. */
  readonly #copyBytes = new Map<string, number>();
  /** Where the ledger says what it lets go of before its time (a forgotten session past the bounds); the daemon's log. */
  log: (line: string) => void = () => {};
  // The last turn conch announced or held: what a bare wake or recite resolves
  // to. Written by the voice loop and the daemon both, so it lives here. Not
  // cleared by forget(): a wake on a closed session must still say "That
  // session is closed." rather than "Nothing to wake."
  lastTurn: TurnEvent | null = null;

  isKnown(sessionId: string): boolean {
    return this.sessionStates.has(sessionId)
      || this.latestTurnBySession.has(sessionId)
      || this.dismissedSessionIds.has(sessionId)
      || this.pausedSessionIds.has(sessionId)
      || this.prioritizedSessionIds.has(sessionId)
      || this.sessionHeldTurns.has(sessionId)
      || this.dismissedHeldTurns.has(sessionId)
      || this.pending.has(sessionId);
  }

  /**
   * A session now lives in another process (Claude Code's SessionStart, after
   * `claude --resume` in a new terminal): every turn held for it — for manual
   * mode, for a dismissed row's restore, for a bare wake — is typed into that
   * process when it replays, so each one learns the new pid. Nothing is added,
   * removed or reordered. Returns how many held events changed.
   */
  refreshIdentity(sessionId: string, identity: SessionIdentity): number {
    if (!sessionId) return 0;
    const held = new Set([
      this.pending.get(sessionId),
      this.sessionHeldTurns.get(sessionId),
      this.dismissedHeldTurns.get(sessionId),
      this.latestTurnBySession.get(sessionId),
      this.lastTurn?.sessionId === sessionId ? this.lastTurn : undefined,
    ]);
    let refreshed = 0;
    for (const event of held) if (event && refreshTurnIdentity(event, identity)) refreshed += 1;
    return refreshed;
  }

  forget(sessionId: string, now: number = Date.now()): void {
    const saved = this.sessionStates.get(sessionId);
    const hadReview = saved?.review !== undefined || saved?.versions !== undefined;
    // What it holds goes to the forgotten, not away: it comes back if the session is seen again (`restoreForgotten`).
    const held = saved?.reviews?.length ? saved.reviews : saved?.review ? [saved.review] : [];
    if (saved && held.length) {
      // Forgotten again before it was seen: what it filed since joins what was kept, rather than replacing it, capped as a
      // live session's are; the numbers counted before the cap, so a filing it drops still holds its own.
      const kept = this.#forgotten.get(sessionId);
      const all = joinedReviews(kept?.reviews ?? [], held);
      const versions = filedVersions(mergedVersions(kept?.versions, saved.versions), all);
      this.#forgotten.set(sessionId, {
        label: saved.label, forgottenAt: now, reviews: capReviews(all), ...(versions ? { versions } : {}),
      });
    }
    this.sessionStates.delete(sessionId);
    this.eventOrder.forget(sessionId);
    this.pausedSessionIds.delete(sessionId);
    this.resumedSessionIds.delete(sessionId);
    this.prioritizedSessionIds.delete(sessionId);
    this.dismissedSessionIds.delete(sessionId);
    this.sessionHeldTurns.delete(sessionId);
    this.dismissedHeldTurns.delete(sessionId);
    this.latestTurnBySession.delete(sessionId);
    this.pending.delete(sessionId);
    this.reportedMissingCodexPid.delete(sessionId);
    // A gone session's deliverable leaves the file with it, for the forgotten one.
    if (hadReview) this.saveReviews();
  }

  /** `forgotten-deliverables.json` beside the saved deliverables; none when nothing is saved (`reviewsPath` absent). */
  get forgottenPath(): string | undefined {
    return this.reviewsPath ? join(dirname(this.reviewsPath), "forgotten-deliverables.json") : undefined;
  }

  /**
   * Put back what each forgotten session in `liveIds` held, as it was, beside anything it has filed since; and let go of
   * any kept past `FORGOTTEN_KEEP_MS`. The daemon asks with complete reads only: an incomplete one names whatever it can't
   * rule out (every lock file, when `lsof` fails), and bringing back a session on a stale lock only to forget it again
   * would start its thirty days over. Returns the sessions put back, for the log.
   */
  restoreForgotten(
    liveIds: Pick<ReadonlySet<string>, "has">,
    now: number = Date.now(),
  ): Array<{ sessionId: string; label: string; deliverables: number; forgottenAt: number }> {
    const back: Array<{ sessionId: string; label: string; deliverables: number; forgottenAt: number }> = [];
    let changed = false;
    for (const [sessionId, entry] of this.#forgotten) {
      const expired = now - entry.forgottenAt >= FORGOTTEN_KEEP_MS;
      if (!expired && !liveIds.has(sessionId)) continue;
      this.#forgotten.delete(sessionId);
      changed = true;
      if (expired) continue;
      const state = this.sessionStates.get(sessionId);
      const all = joinedReviews(entry.reviews, state?.reviews ?? (state?.review ? [state.review] : []));
      // Counted before the cap, so a filing it drops still holds its number.
      const versions = filedVersions(mergedVersions(entry.versions, state?.versions), all);
      const held = capReviews(all);
      this.sessionStates.set(sessionId, {
        ...(state ?? { label: entry.label, status: "waiting" as const, at: 0 }),
        ...(held.length ? { review: held.at(-1)!, reviews: held } : {}),
        ...(versions ? { versions } : {}),
      });
      back.push({ sessionId, label: state?.label ?? entry.label, deliverables: entry.reviews.length, forgottenAt: entry.forgottenAt });
    }
    if (changed) this.saveReviews();
    return back;
  }

  /** Move a proved resumed window's deliverables when its old window key becomes a different row of the same conversation. */
  restoreResumedWindow(previous: string, current: string, now: number = Date.now()): void {
    if (previous === current) return;
    const old = this.sessionStates.get(previous);
    const forgotten = this.#forgotten.get(previous);
    const kept = forgotten && now - forgotten.forgottenAt < FORGOTTEN_KEEP_MS ? forgotten : undefined;
    const oldReviews = old?.reviews ?? (old?.review ? [old.review] : []);
    if (!kept && !oldReviews.length && !old?.versions) return;
    const target = this.sessionStates.get(current);
    const prior = joinedReviews(kept?.reviews ?? [], oldReviews);
    const all = joinedReviews(prior, target?.reviews ?? (target?.review ? [target.review] : []));
    const versions = filedVersions(mergedVersions(mergedVersions(kept?.versions, old?.versions), target?.versions), all);
    const held = capReviews(all);
    this.sessionStates.set(current, {
      ...(target ?? { label: old?.label ?? kept?.label ?? current, status: "waiting" as const, at: 0 }),
      ...(held.length ? { review: held.at(-1)!, reviews: held } : {}), ...(versions ? { versions } : {}),
    });
    if (old) {
      const { review: _review, reviews: _reviews, versions: _versions, ...rest } = old;
      this.sessionStates.set(previous, rest);
    }
    this.#forgotten.delete(previous);
    this.saveReviews();
  }

  /** What a forgotten conversation held, for the ordinary fork's copy; reading it never consumes the original. */
  forgottenForFork(sessionId: string, now: number = Date.now()): PanelSessionState | undefined {
    const entry = this.#forgotten.get(sessionId);
    if (!entry || now - entry.forgottenAt >= FORGOTTEN_KEEP_MS) return undefined;
    const reviews = [...entry.reviews];
    return { label: entry.label, status: "waiting", at: 0, reviews, review: reviews.at(-1),
      ...(entry.versions ? { versions: { ...entry.versions } } : {}) };
  }

  /**
   * Put back each session's deliverable from before a daemon restart with its
   * filing `at`, so both apps see the same deliverable rather than a new one.
   * Status is not restored: the latch is `at: 0`, the oldest possible truth,
   * so the first hook or registry status wins and `carriedReview` keeps the
   * review. Sessions that are gone are dropped by the first `forgetGone`.
   */
  restoreReviews(now: number = Date.now()): void {
    if (!this.reviewsPath) return;
    this.#restoreSeaGlass();
    this.#restoreForgottenFile(now);
    // ponytail: the old file is left where it is; the next reboot removes it.
    const source = this.legacyReviewsPath && !existsSync(this.reviewsPath) ? this.legacyReviewsPath : this.reviewsPath;
    for (const [sessionId, entry] of this.#savedEntries(source)) {
      if (this.sessionStates.has(sessionId)) continue;
      const restored = this.#restoredEntry(sessionId, entry);
      if (!restored) continue;
      // ponytail: `waiting` shows only on a row nothing gives a status (no registry status, no hook yet); persist status if that bites.
      this.sessionStates.set(sessionId, {
        label: restored.label,
        status: "waiting",
        at: 0,
        ...(restored.held.length ? { review: restored.held[restored.held.length - 1], reviews: restored.held } : {}),
        ...(restored.versions ? { versions: restored.versions } : {}),
      });
    }
    // Named as saved, like the snapshots, so one the cap or a removal drops later goes at that save.
    this.#savedCopies = this.#heldCopies();
  }

  /** The forgotten sessions as saved, less any kept past `FORGOTTEN_KEEP_MS`; none from a missing or unreadable file. */
  #restoreForgottenFile(now: number): void {
    const path = this.forgottenPath;
    if (!path || !existsSync(path)) return;
    // Written again at the next save, without whatever this leaves out.
    this.#savedForgotten = "";
    for (const [sessionId, entry] of this.#savedEntries(path)) {
      const forgottenAt = (entry as { forgottenAt?: unknown } | null)?.forgottenAt;
      if (typeof forgottenAt !== "number" || !Number.isFinite(forgottenAt) || now - forgottenAt >= FORGOTTEN_KEEP_MS) continue;
      const restored = this.#restoredEntry(sessionId, entry);
      if (!restored?.held.length) continue;
      this.#forgotten.set(sessionId, {
        label: restored.label, forgottenAt, reviews: restored.held, ...(restored.versions ? { versions: restored.versions } : {}),
      });
    }
  }

  /** A saved file's sessions, or none when it is missing or isn't a map of them. */
  #savedEntries(path: string): Array<[string, unknown]> {
    let saved: unknown;
    try {
      saved = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return [];
    }
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return [];
    return Object.entries(saved).filter(([sessionId]) => sessionId);
  }

  /** One session's saved deliverables and versions, as reviews.json writes them; nothing when it holds neither. */
  #restoredEntry(sessionId: string, entry: unknown): { label: string; held: SessionReview[]; versions?: Record<string, number> } | undefined {
    const { label, review, reviews, versions: savedVersions } = (entry ?? {}) as {
      label?: unknown;
      review?: unknown;
      reviews?: unknown;
      versions?: unknown;
    };
    if (typeof label !== "string") return undefined;
    // A file written before a session could hold more than one carries `review` alone. It
    // restores as the single deliverable it was, rather than as nothing.
    const candidates = Array.isArray(reviews) && reviews.length ? reviews : [review];
    const sorted = candidates
      .map((candidate) => this.#restoredReview(sessionId, candidate))
      .filter((restored): restored is SessionReview => restored !== undefined)
      .sort((a, b) => a.at - b.at);
    // Named as saved, so one the cap drops below goes at the first save.
    for (const one of sorted) if (one.preview) this.#savedPreviews.add(one.preview.path);
    for (const one of sorted) if (one.snapshot) this.#savedSnapshots.add(one.snapshot.path);
    // A file from before versions numbers each artifact's filings in the order they were filed.
    const highest = new Map<string, number>();
    for (const one of sorted) {
      one.version ??= (highest.get(one.artifact!) ?? 0) + 1;
      highest.set(one.artifact!, Math.max(highest.get(one.artifact!) ?? 0, one.version));
    }
    // Counted before the cap, so a filing it drops here still holds its number.
    const versions = filedVersions(this.#restoredVersions(savedVersions), sorted);
    const held = capReviews(sorted);
    if (!held.length && !versions) return undefined;
    return { label, held, ...(versions ? { versions } : {}) };
  }

  /** The saved `versions`, each a whole number above 0 by a non-empty artifact; anything else is dropped. */
  #restoredVersions(saved: unknown): Record<string, number> | undefined {
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return undefined;
    const kept = Object.entries(saved).filter(([artifact, version]) => artifact && Number.isSafeInteger(version) && (version as number) > 0);
    return kept.length ? Object.fromEntries(kept) as Record<string, number> : undefined;
  }

  /** One saved deliverable, or nothing if this conch can't read it. */
  #restoredReview(sessionId: string, candidate: unknown): SessionReview | undefined {
    const review = (candidate ?? {}) as {
      summary?: unknown;
      link?: unknown;
      scene?: unknown;
      at?: unknown;
      id?: unknown;
      viewedAt?: unknown;
      approvedAt?: unknown;
      asksApproval?: unknown;
      approvalLabel?: unknown;
      kind?: unknown;
      kindSource?: unknown;
      artifact?: unknown;
      version?: unknown;
      preview?: { path?: unknown; kind?: unknown; capturedAt?: unknown };
      focus?: unknown;
      seen?: unknown;
      linkRefused?: unknown;
      roots?: unknown;
      snapshot?: { path?: unknown; capturedAt?: unknown };
      access?: { mac?: unknown; anonymous?: unknown };
    };
    if (
      typeof review.summary !== "string" || typeof review.at !== "number" || !Number.isFinite(review.at)
      || (review.link !== undefined && typeof review.link !== "string")
    ) return undefined;
    // A scene this conch can't read is dropped; the review is still the review.
    const scene = review.scene === undefined ? undefined : checkReviewScene(review.scene, Boolean(review.link));
    // A deliverable filed before identities existed is minted from the same recipe, so a
    // restart restores the SAME deliverable rather than introducing a second one.
    const restored = {
      summary: review.summary,
      ...(review.link ? { link: review.link as string } : {}),
      ...(scene?.ok ? { scene: scene.scene } : {}),
      at: review.at,
    };
    const id = typeof review.id === "string" && review.id ? review.id : reviewIdentity(sessionId, restored);
    const viewedAt = typeof review.viewedAt === "number" && Number.isFinite(review.viewedAt)
      ? review.viewedAt
      : undefined;
    // Approved stays approved across a restart (2026-10-05): it is what keeps the result out of the review queue.
    const approvedAt = typeof review.approvedAt === "number" && Number.isFinite(review.approvedAt)
      ? review.approvedAt
      : undefined;
    // Still asking after a restart (2026-10-05), so its Approve is still offered; a label the filing's own rule
    // wouldn't take is dropped, the request kept.
    const asked = review.asksApproval === true
      ? checkApprovalRequest(typeof review.approvalLabel === "string" ? { label: review.approvalLabel } : {}, { exact: true })
      : undefined;
    // A filing from before kinds and artifacts gets them from the same recipe a new one does,
    // so its next republish is its next version rather than a second artifact.
    const derived = deliverableFacts(restored);
    const saved = isDeliverableKind(review.kind) && (review.kindSource === "agent" || review.kindSource === "inferred");
    // A focus this conch can't read is dropped, like a scene: the deliverable is still the folder.
    const focus = review.focus === undefined ? undefined : checkFocusShape(review.focus);
    // Which of those were opened: only paths still in the focus, each at a time it could have been.
    const seen = focus?.ok && review.seen && typeof review.seen === "object" && !Array.isArray(review.seen)
      ? Object.fromEntries(Object.entries(review.seen as Record<string, unknown>).filter(
        (entry): entry is [string, number] => focus.focus.includes(entry[0]) && typeof entry[1] === "number" && Number.isFinite(entry[1]),
      ))
      : {};
    // Why its link was refused, and the folders that held its files: each as it was filed
    // (`fileReview`), or not at all.
    const linkRefused = !review.link && typeof review.linkRefused === "string" && review.linkRefused
      && review.linkRefused.length <= LINK_REFUSED_MAX
      ? review.linkRefused
      : undefined;
    const roots = Array.isArray(review.roots)
      ? review.roots.filter((root): root is string => typeof root === "string" && root.startsWith("/"))
      : [];
    return {
      ...restored,
      id,
      ...(viewedAt !== undefined ? { viewedAt } : {}),
      ...(approvedAt !== undefined ? { approvedAt } : {}),
      ...(asked ? { asksApproval: true as const, ...(asked.ok && asked.approval.label ? { approvalLabel: asked.approval.label } : {}) } : {}),
      kind: saved ? review.kind as SessionReview["kind"] : derived.kind,
      kindSource: saved ? review.kindSource as SessionReview["kindSource"] : derived.kindSource,
      artifact: typeof review.artifact === "string" && review.artifact ? review.artifact : derived.artifact,
      ...(Number.isSafeInteger(review.version) && (review.version as number) > 0 ? { version: review.version as number } : {}),
      // Its snapshot, while it names one; `/file` checks the file itself when the phone asks.
      ...(typeof review.preview?.path === "string" && review.preview.path.startsWith("/") && review.preview.kind === "image"
        && typeof review.preview.capturedAt === "number" && Number.isFinite(review.preview.capturedAt)
        ? { preview: { path: review.preview.path, kind: "image" as const, capturedAt: review.preview.capturedAt } }
        : {}),
      ...(focus?.ok ? { focus: focus.focus } : {}),
      ...(Object.keys(seen).length ? { seen } : {}),
      ...(linkRefused ? { linkRefused } : {}),
      ...(roots.length ? { roots } : {}),
      // A live page's picture from the Mac, as filed; `/file` checks the file itself when the phone asks.
      ...(typeof review.snapshot?.path === "string" && review.snapshot.path.startsWith("/")
        && typeof review.snapshot.capturedAt === "number" && Number.isFinite(review.snapshot.capturedAt)
        ? { snapshot: { path: review.snapshot.path, capturedAt: review.snapshot.capturedAt } }
        : {}),
      ...(ACCESS_STATES.includes(review.access?.mac as AccessState) && ACCESS_STATES.includes(review.access?.anonymous as AccessState)
        ? { access: { mac: review.access!.mac as AccessState, anonymous: review.access!.anonymous as AccessState } }
        : {}),
    };
  }

  /**
   * Take one filing, or every filing of an artifact, off a session (`removeReviews`), and write
   * it out: a removed deliverable must not come back with the next daemon restart. `review` is
   * the newest one left, or none, since everything that shows one deliverable reads it. False
   * when the session holds nothing that matches.
   */
  removeDeliverables(sessionId: string, which: { review: string } | { artifact: string }): boolean {
    const state = this.sessionStates.get(sessionId);
    const held = state?.reviews ?? (state?.review ? [state.review] : undefined);
    const left = removeReviews(held, which);
    if (!state || !left) return false;
    const { review: _removed, reviews: _held, ...rest } = state;
    // What it removes keeps its numbers: the next filing of that artifact counts on from them.
    const versions = filedVersions(state.versions, held!);
    this.sessionStates.set(sessionId, { ...rest, ...(versions ? { versions } : {}), ...(left.length ? { review: left.at(-1)!, reviews: left } : {}) });
    this.saveReviews();
    return true;
  }

  /**
   * Approve one held deliverable (`approveReview`) and earn its piece of sea glass, both written out at once, so neither
   * comes undone with a restart. Approving one already approved changes nothing and earns nothing (`changed: false`):
   * 2026-10-05, Tyler's decision, approving is idempotent. One this session doesn't hold, or one its agent didn't ask
   * about (`asksApproval`), is refused in words. Telling the agent is `reviewApprovalActions`' (review-approval.ts),
   * which holds the message for the undo window; the ledger keeps the record.
   */
  approveDeliverable(sessionId: string, review: string, now: number): ReviewApprovalOutcome {
    const state = this.sessionStates.get(sessionId);
    const held = state?.reviews ?? (state?.review ? [state.review] : undefined);
    const one = held?.find((filed) => filed.id === review);
    if (!state || !one) return { ok: false, reason: this.#notHeld(sessionId, review) };
    // Only a result its agent asked about (2026-10-05, Tyler, after using #502: "maybe we only show it if the AI sets some
    // sort of flag in the review that it's asking for me to approve some work?"). Refused in words, whatever asked.
    if (!one.asksApproval) return { ok: false, reason: "that result didn't ask for your approval" };
    const next = approveReview(held, review, now);
    if (!next) return { ok: true, changed: false };
    // A ledger that approves before `restoreReviews` (the daemon always restores first) counts on from what is saved,
    // never from 0 over it.
    if (this.#savedSeaGlass === undefined) this.#restoreSeaGlass();
    this.#hold(sessionId, state, next, review);
    this.seaGlass += 1;
    this.saveReviews();
    this.#saveSeaGlass();
    return { ok: true, changed: true };
  }

  /**
   * Take an approval back within `UNAPPROVE_WINDOW_MS` (`unapproveReview`), and its piece of sea glass with it. `viewedAt`
   * stays. One that isn't approved has nothing to take back (`changed: false`, harmless: a second ⌘Z); past the window,
   * or one this session doesn't hold, is refused in words and nothing changes.
   */
  unapproveDeliverable(sessionId: string, review: string, now: number): ReviewApprovalOutcome {
    const state = this.sessionStates.get(sessionId);
    const result = unapproveReview(state?.reviews ?? (state?.review ? [state.review] : undefined), review, now);
    if (!result.ok) {
      if (result.why === "not-approved") return { ok: true, changed: false };
      return { ok: false, reason: result.why === "missing" ? this.#notHeld(sessionId, review) : result.reason };
    }
    if (!state) return { ok: false, reason: this.#notHeld(sessionId, review) };
    if (this.#savedSeaGlass === undefined) this.#restoreSeaGlass();
    this.#hold(sessionId, state, result.held, review);
    this.seaGlass = Math.max(0, this.seaGlass - 1);
    this.saveReviews();
    this.#saveSeaGlass();
    return { ok: true, changed: true };
  }

  #notHeld(sessionId: string, review: string): string {
    const label = this.sessionStates.get(sessionId)?.label;
    return `${label ? `"${label}"` : "that session"} holds no deliverable with id ${review}`;
  }

  /** `reviews` replaced, and `review` with it when it is the one that changed: it is always the newest of them. */
  #hold(sessionId: string, state: PanelSessionState, held: SessionReview[], changed: string): void {
    this.sessionStates.set(sessionId, {
      ...state,
      reviews: held,
      ...(state.review?.id === changed ? { review: held.find((one) => one.id === changed)! } : {}),
    });
  }

  /** `sea-glass.json` beside the saved deliverables; none when nothing is saved (`reviewsPath` absent). */
  get seaGlassPath(): string | undefined {
    return this.reviewsPath ? join(dirname(this.reviewsPath), "sea-glass.json") : undefined;
  }

  /** The count as saved, or 0: a missing or unreadable file is no sea glass yet, never an error. */
  #restoreSeaGlass(): void {
    const path = this.seaGlassPath;
    if (!path) return;
    try {
      const saved = (JSON.parse(readFileSync(path, "utf8")) as { seaGlass?: unknown }).seaGlass;
      if (Number.isSafeInteger(saved) && (saved as number) >= 0) this.seaGlass = saved as number;
    } catch {
      // None saved yet.
    }
    this.#savedSeaGlass = this.seaGlass;
  }

  #saveSeaGlass(): void {
    const path = this.seaGlassPath;
    if (!path || this.#savedSeaGlass === this.seaGlass) return;
    try {
      writeSettingsFileAtomic(path, { seaGlass: this.seaGlass });
      this.#savedSeaGlass = this.seaGlass;
    } catch {
      // Advisory, like the deliverables file: an unwritable config folder must not break an approval.
    }
  }

  /**
   * Rewrite the saved deliverables (atomic rename), newest first up to `MAX_REVIEWS_BYTES`. Every
   * change to what a session holds comes through here, so this is also where a snapshot goes with
   * the deliverable it was of (`#discardDroppedPreviews`).
   */
  saveReviews(): void {
    // First, so the files of a forgotten session the bounds let go of go with it below.
    const forgotten = this.#boundForgotten();
    this.#discardDroppedPreviews();
    this.discardDroppedCopies();
    this.#discardDroppedSnapshots();
    if (!this.reviewsPath) return;
    this.#saveForgotten(forgotten);
    // A session holding nothing is saved for its `versions` alone, after every one that holds something.
    const newestFirst = [...this.sessionStates]
      .filter(([, state]) => state.review !== undefined || state.versions !== undefined)
      .sort(([, a], [, b]) => (b.review?.at ?? 0) - (a.review?.at ?? 0));
    const kept: Record<string, { label: string; review?: object; reviews?: object[]; versions?: Record<string, number> }> = {};
    let bytes = 5; // "{\n", "\n}" and the trailing newline
    for (const [sessionId, state] of newestFirst) {
      const { label, review } = state;
      const entry = {
        label,
        // `review` stays the newest, so a daemon rolled back to before this reads the file
        // and finds exactly what it expects.
        ...(review ? { review: wireReview(review), reviews: (state.reviews?.length ? state.reviews : [review]).map(wireReview) } : {}),
        ...(state.versions ? { versions: state.versions } : {}),
      };
      // Its pretty-printed lines at depth one, plus the ",\n" joining it. One that doesn't fit is left
      // out, not everything older with it: a smaller one behind it may still fit.
      const size = Buffer.byteLength(JSON.stringify({ [sessionId]: entry }, null, 2)) - 2;
      if (bytes + size > MAX_REVIEWS_BYTES) continue;
      bytes += size;
      kept[sessionId] = entry;
    }
    const body = JSON.stringify(kept);
    if (body === this.#savedReviews) return;
    try {
      writeSettingsFileAtomic(this.reviewsPath, kept);
      this.#savedReviews = body;
    } catch {
      // Advisory, like the sessions file: an unwritable /tmp must not break a latch.
    }
  }

  /**
   * The forgotten sessions within their bounds, as their file writes them: the most recently forgotten first, at most
   * `MAX_FORGOTTEN_SESSIONS`, in at most `MAX_FORGOTTEN_BYTES`. One past them is let go of here, and its files with it.
   */
  #boundForgotten(): Record<string, object> {
    const kept: Record<string, object> = {};
    let bytes = 5;
    let count = 0;
    let copyBytes = 0;
    // Only what is kept for the forgotten alone counts: a copy a live session also holds is on disk either way.
    const counted = this.#copiesOf(this.#liveReviews());
    const newestFirst = [...this.#forgotten].sort(([, a], [, b]) => b.forgottenAt - a.forgottenAt);
    for (const [sessionId, entry] of newestFirst) {
      const wire = {
        label: entry.label,
        forgottenAt: entry.forgottenAt,
        reviews: entry.reviews.map(wireReview),
        ...(entry.versions ? { versions: entry.versions } : {}),
      };
      const size = Buffer.byteLength(JSON.stringify({ [sessionId]: wire }, null, 2)) - 2;
      const copies = [...this.#copiesOf(entry.reviews)].filter((dir) => !counted.has(dir));
      const copySize = copies.reduce((sum, dir) => sum + this.#copySize(dir), 0);
      const over = count >= MAX_FORGOTTEN_SESSIONS ? `more than ${MAX_FORGOTTEN_SESSIONS} sessions are kept`
        : bytes + size > MAX_FORGOTTEN_BYTES ? `their file would pass ${MAX_FORGOTTEN_BYTES / 1_000_000} MB`
        : copyBytes + copySize > MAX_FORGOTTEN_COPY_BYTES ? `their stored copies would pass ${MAX_FORGOTTEN_COPY_BYTES / (1024 * 1024)} MB`
        : undefined;
      if (over) {
        this.#forgotten.delete(sessionId);
        this.log(`let go of the deliverables kept for "${entry.label}" (${sessionId}), forgotten ${new Date(entry.forgottenAt).toLocaleString()}, before their ${FORGOTTEN_KEEP_MS / 86_400_000} days: ${over}`);
        continue;
      }
      bytes += size;
      count += 1;
      copyBytes += copySize;
      for (const dir of copies) counted.add(dir);
      kept[sessionId] = wire;
    }
    for (const dir of [...this.#copyBytes.keys()]) if (!counted.has(dir)) this.#copyBytes.delete(dir);
    return kept;
  }

  /** The store's version folders these deliverables name: each one's link, and its marks' images. */
  #copiesOf(reviews: Iterable<SessionReview>): Set<string> {
    const held = new Set<string>();
    for (const one of reviews) {
      const images = (one.scene?.marks ?? []).flatMap((mark) => "image" in mark.frame ? [mark.frame.image] : []);
      for (const path of [...(one.link ? [one.link] : []), ...images]) {
        const entry = storeEntry(path, this.deliverablesFolder);
        if (entry) held.add(entry);
      }
    }
    return held;
  }

  /** The bytes in one store version folder, measured once (`#copyBytes`); a folder gone takes none. */
  #copySize(dir: string): number {
    let size = this.#copyBytes.get(dir);
    // A folder gone takes its measure with it.
    if (size !== undefined && !existsSync(dir)) {
      this.#copyBytes.delete(dir);
      return 0;
    }
    if (size === undefined) {
      size = 0;
      const walk = (path: string): void => {
        let entries: Dirent[];
        try {
          entries = readdirSync(path, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const child = join(path, entry.name);
          if (entry.isDirectory()) walk(child);
          else if (entry.isFile()) size! += statSync(child, { throwIfNoEntry: false })?.size ?? 0;
        }
      };
      walk(dir);
      this.#copyBytes.set(dir, size);
    }
    return size;
  }

  #saveForgotten(kept: Record<string, object>): void {
    const path = this.forgottenPath;
    const body = JSON.stringify(kept);
    if (!path || body === this.#savedForgotten) return;
    try {
      writeSettingsFileAtomic(path, kept);
      this.#savedForgotten = body;
    } catch {
      // Advisory, like the deliverables file.
    }
  }

  /** Every deliverable held: by a session the ledger tracks, or by one it has forgotten and keeps for it. */
  *#heldReviews(): Iterable<SessionReview> {
    yield* this.#liveReviews();
    for (const entry of this.#forgotten.values()) yield* entry.reviews;
  }

  /** Every deliverable a session the ledger tracks holds. */
  *#liveReviews(): Iterable<SessionReview> {
    for (const state of this.sessionStates.values()) yield* [...(state.reviews ?? []), ...(state.review ? [state.review] : [])];
  }

  /**
   * A snapshot goes with its deliverable: removed, dropped by the cap, replaced by a newer one, or its
   * session forgotten, each of which saves. One the last save named and no held deliverable names now
   * is deleted, and only from the snapshot folder (`discardPreview`). A snapshot still being taken was
   * never named, so it can't be deleted from under its capture.
   */
  #discardDroppedPreviews(): void {
    const held = new Set<string>();
    for (const one of this.#heldReviews()) if (one.preview) held.add(one.preview.path);
    for (const path of this.#savedPreviews) if (!held.has(path)) discardPreview(path, this.previewsFolder);
    this.#savedPreviews = held;
  }

  /**
   * Every file a held deliverable names: its link, its marks' images, and its snapshot. What the capture folder's sweep
   * keeps however old (page-capture.ts `pruneCaptures`), and what a dropped snapshot is checked against before it goes.
   */
  heldFiles(): Set<string> {
    const held = new Set<string>();
    for (const one of this.#heldReviews()) {
      if (one.link) held.add(one.link);
      for (const mark of one.scene?.marks ?? []) if ("image" in mark.frame) held.add(mark.frame.image);
      if (one.snapshot) held.add(one.snapshot.path);
    }
    return held;
  }

  /**
   * A snapshot goes with its deliverable, as a preview does (`#discardDroppedPreviews`): removed (`review_remove`, the
   * Mac's menu), pushed out by the six-deliverable cap, replaced on a refiling, or its session forgotten. One the last
   * save named and no held deliverable names now, as its snapshot, link or a mark's image (a capture can be all three),
   * is deleted, and only from the capture folder (`discardCapture`). One still being drawn was never named, so it can't
   * be deleted from under its check.
   */
  #discardDroppedSnapshots(): void {
    const held = this.heldFiles();
    const named = new Set<string>();
    for (const one of this.#heldReviews()) if (one.snapshot) named.add(one.snapshot.path);
    for (const path of this.#savedSnapshots) if (!held.has(path)) discardCapture(path, this.capturesFolder);
    this.#savedSnapshots = named;
  }

  /** The store's version folders every held deliverable names: its link, and its marks' images. */
  #heldCopies(): Set<string> {
    return this.#copiesOf(this.#heldReviews());
  }

  /**
   * A copy goes with its deliverable, as a snapshot does (`#discardDroppedPreviews`): removed
   * (`review_remove`, the Mac's menu), pushed out by the six-deliverable cap, or its session
   * forgotten. One the last save named and nothing holds now is deleted, from the store alone
   * (`discardStoredCopy`), once it has been dropped for `COPY_GRACE_MS`. A copy made for a filing
   * still being filed was never named, so it is never deleted from under it.
   *
   * The grace is 2026-11-11's: the save that drops a deliverable comes before the publish that tells
   * the apps, by a registry read, a render and a poll, and a busy Mac makes that seconds. The pane
   * showing it re-checks its file every 250 ms, so it found its copy gone first and said "Couldn't
   * find …" (filed as a failure, every time) for a deliverable it was about to stop showing anyway.
   * Called again when the grace is up (an unref'd timer), so a drop with no save after it still goes;
   * one held again within the grace (a refiling) is kept. What a shutdown leaves pending, the start sweeps.
   */
  discardDroppedCopies(now: number = Date.now()): void {
    const held = this.#heldCopies();
    for (const dir of this.#savedCopies) if (!held.has(dir) && !this.#droppedCopies.has(dir)) this.#droppedCopies.set(dir, now);
    for (const [dir, at] of this.#droppedCopies) {
      if (held.has(dir)) this.#droppedCopies.delete(dir);
      else if (now - at >= this.copyGraceMs) {
        discardStoredCopy(dir, this.deliverablesFolder);
        this.#copyBytes.delete(dir);
        this.#droppedCopies.delete(dir);
      }
    }
    this.#savedCopies = held;
    if (this.#droppedCopies.size && !this.#discardTimer) {
      const due = Math.min(...this.#droppedCopies.values()) + this.copyGraceMs;
      this.#discardTimer = setTimeout(() => {
        this.#discardTimer = undefined;
        this.discardDroppedCopies();
      }, Math.max(0, due - now) + 50);
      this.#discardTimer.unref?.();
    }
  }

  /**
   * At daemon start, after `restoreReviews`: delete every copy in the store no restored deliverable
   * names (a crash between a copy and its save, a filing refused after its copy, one the saved file
   * had no room for). Returns what it deleted, for the log.
   */
  sweepStoredCopies(): string[] {
    const held = this.#heldCopies();
    this.#savedCopies = held;
    return sweepStore(held, this.deliverablesFolder);
  }

  /** An incomplete read at `now` named these sessions: whatever was missing of them isn't (`MissingClock`). */
  seen(ids: Iterable<string>, now: number = Date.now()): void {
    this.#missing.named(ids, now);
  }

  /**
   * After a complete read at `now` naming `liveIds`: forgets every tracked session complete reads have found missing for
   * `MISSING_GRACE_MS` (`MissingClock`); returns the ones forgotten that held deliverables, for the log. A host restarting
   * lets go of its sessions for a moment, and a read can fall in it.
   */
  forgetGone(liveIds: ReadonlySet<string>, now: number = Date.now()): Array<{ sessionId: string; deliverables: number }> {
    const withDeliverables: Array<{ sessionId: string; deliverables: number }> = [];
    const trackedIds = new Set([
      ...this.sessionStates.keys(),
      ...this.pausedSessionIds,
      ...this.prioritizedSessionIds,
      ...this.dismissedSessionIds,
      // A11: this set is checked BEFORE the global pause gate, so a stale
      // entry is a closed session that can still speak through manual mode.
      ...this.resumedSessionIds,
      ...this.sessionHeldTurns.keys(),
      ...this.dismissedHeldTurns.keys(),
      ...this.latestTurnBySession.keys(),
      ...this.pending.keys(),
      // A12: `closeLiveSession` adds on a failed close, so an id can live ONLY here.
      ...this.reportedMissingCodexPid,
    ]);
    const gone = this.#missing.gone(liveIds, trackedIds, now);
    for (const id of gone) {
      const saved = this.sessionStates.get(id);
      const deliverables = saved?.reviews?.length || (saved?.review ? 1 : 0);
      if (deliverables) withDeliverables.push({ sessionId: id, deliverables });
      this.forget(id, now);
    }
    // An id event order alone knows has no clock: it goes with the first complete read that lacks it, as before.
    this.eventOrder.prune({ has: (id) => liveIds.has(id) || (trackedIds.has(id) && !gone.has(id)) });
    return withDeliverables;
  }
}
