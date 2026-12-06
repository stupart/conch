import type { ElsewhereAgent } from "./elsewhere.ts";
import type { SidebarGroups } from "./sidebar-groups.ts";
import type { PublishedChiefInbox } from "./chief-inbox-summary.ts";
import type { FailureDigest } from "./failure-tickets.ts";
import type { PublishedResources } from "./resource-ledger.ts";
import type { TeamSummary } from "./teams.ts";
import type { PreviewRequest, ReviewPreview } from "./review-preview.ts";
import type { AccessState, ReviewSnapshot } from "./page-access.ts";
import { sessionLabel, type SessionInfo } from "./sessions.ts";
import type { PublishedConversation } from "./conversation.ts";
import type { SessionContextUsage } from "./context-meter.ts";
import type { AudioControl, AudioOutboxItem } from "./audio-holder.ts";
import type { ReviewScene } from "./snippet.ts";
import { deliverableFacts, type DeliverableKind, type DeliverableKindSource } from "./deliverables.ts";
import { reviewIdentity } from "./records-receipts.ts";
import type { PendingApproval } from "./approval.ts";
import type { RowActivity } from "./live-activity.ts";
import type { PublishedShowing } from "./screen-context.ts";
import type { NaturalVoicesStatus } from "./voice-env.ts";
import type { SpeechEngineStatus } from "./speech-engine.ts";
import type { PublishedPhone } from "./phone-setup.ts";
import type { PublishedSessionSettings, SessionSettingsCatalog } from "./session-settings.ts";
import type { GuardTrip } from "./runaway.ts";
import { deviceExecutionCatalog, sessionExecution, type ExecutionCatalog, type SessionExecution } from "./execution-model.ts";

export type PanelConchState = "idle" | "muted" | "paused" | "speaking" | "listening" | "recording" | "transcribing";

export interface PanelLiveState {
  state: PanelConchState;
  label: string;
  partial: string;
  /** Mic input level 0..1 while listening or recording; absent otherwise. */
  level?: number;
  /** Published committed transcript; theater draws it before the current live partial. */
  transcriptPrefix?: string;
  /** Chunk-level reading progress. The audio backend does not expose word timing. */
  reading?: { text: string; spokenChars: number };
  /**
   * A finished dictation meant for the COMPOSER rather than the session.
   *
   * Pressing the mic beside a text field and watching the spoken half vanish
   * into the agent is the bug this exists to fix: typed and spoken text could
   * not be combined at all, because the daemon's only destination for a
   * transcript was `deliver()`.
   *
   * `id` increments per dictation and is the whole mechanism. State is
   * republished several times a second, so an app that appended on sight of
   * text would append it again on every frame; it applies an id it has not
   * seen and ignores the rest.
   */
  dictated?: { text: string; id: number; sessionId: string };
}

/** The states a session row can show in the dashboard panel. */
export type SessionStatus = "working" | "waiting" | "needs";

/** A panel state latched from a hook event, with the epoch-ms it was latched. */
export interface LatchedState {
  status: SessionStatus;
  at: number;
  /** A Stop that saw live background agents latched `working`; Claude's registry does not correct it. */
  backgroundWork?: true;
}

export interface DashboardMode {
  muted: boolean;
  paused: boolean;
  holding: number;
  /**
   * Read replies aloud is off (settings `speak`): nothing speaks, the phone included, which reads replies itself and
   * only knows the switch from here. Absent is on. 2026-10-09: the phone kept reading with the switch off.
   */
  speechOff?: true;
  /**
   * The global pause is an agent's own (`PauseOriginLedger`, A17). Absent is
   * anyone else's — yours, a meeting's, one restored at boot — and that pause
   * holds an agent's `conch_speak`, which the MCP server reads here to say so.
   */
  pausedByAgent?: boolean;
}

export interface PanelRowModel {
  sessionId: string;
  label: string;
  /** Which agent runs this session; absent means Claude. */
  backend?: "claude" | "codex";
  accountLabel?: string;
  claudeAccountId?: string;
  /** The sign-in it runs on (claude-session-sign-ins.ts); `accountLabel` is then the sign-in's name. */
  claudeSignInId?: string;
  codexAccountId?: string;
  /** A subagent row: nested under this session, never the active one (C4). */
  parentSessionId?: string;
  /** A full session another session's process started (C15): nested under its starter, otherwise ordinary. */
  startedBySessionId?: string;
  /** Known context usage for the TUI row; absent is unknown, never zero. */
  context?: SessionContextUsage;
  /** Last attempted turn hit a provider usage limit; cleared by a successful response. */
  usageLimit?: string;
  status: SessionStatus | null;
  /**
   * `working` only because agents it started are still running: its own turn
   * is over, so it can be talked to. The user pointed out that such a session
   * isn't working, only waiting for an agent.
   */
  waitingOnAgents?: true;
  /** Epoch-ms for the status currently visible on this row. */
  at?: number;
  detail?: string;
  /** `opened` exists only on the terminal renderer's own copy, set once `o` has
   * handed the link to macOS — its equivalent of the Mac app's seen set. The
   * publisher copies summary/link/at explicitly, so it never reaches the wire. */
  review?: {
    summary: string;
    link?: string;
    scene?: ReviewScene;
    at: number;
    id: string;
    viewedAt?: number;
    approvedAt?: number;
    opened?: boolean;
  };
  /** Every deliverable the session holds, oldest first; `review` is the last of them. */
  reviews?: SessionReview[];
  paused: boolean;
  /**
   * Exempted from a GLOBAL pause by a scoped resume (`resumedSessionIds`,
   * checked ahead of the global gate) — this session is auto even though
   * `mode.paused` is true. Absent means false: no exemption, so `paused`
   * combined with the global mode is the whole answer, same as before this
   * field existed.
   */
  pauseExempt?: boolean;
  muted: boolean;
  liveGlyph: PanelConchState | null;
  active: boolean;
  navSelected: boolean;
  /** The daemon knows the session's process, so a click on the title can try to raise its terminal. */
  revealable?: boolean;
  /** Why this row has no terminal to type into or raise: a closed Codex thread, or one an app-server hosts. */
  noTerminal?: string;
  messageRoute?: "codex-app";
  /** A background job with no window attached: "Open in Terminal" can attach one. */
  attachable?: boolean;
  /** A background job Claude Code stopped while it waits on you (parked-jobs.ts); a reply or Open brings it back. */
  parked?: true;
  /** The folder the session runs in; what a relative link in its prose is relative to. */
  cwd?: string;
  /** The folder(s) its agent said it actually works in, when not `cwd`: what the file tree and the sidebar follow. */
  workDirs?: string[];
}

export interface PanelReplyModel {
  sessionId: string;
  /** Speech text: markdown stripped and flattened. spokenChars indexes THIS. */
  text: string;
  spokenChars: number;
  /**
   * The same reply with its markdown intact, for viewers that render rather
   * than speak. Without it a GUI receives text already flattened for TTS, so
   * every list marker shows up as a literal "- " and no block survives.
   */
  markdown?: string;
  /** A window whose branch could not be told from the other's (A8); the TUI preview says so. */
  shared?: boolean;
}

export interface SettingsOverlayRowModel {
  key: string;
  value: string;
  source: "env" | "file" | "default";
  help: string;
  selected: boolean;
  editing: boolean;
  ack?: string;
}

export interface SettingsOverlayModel {
  rows: SettingsOverlayRowModel[];
  selectedIndex: number;
  error?: string;
}

export type SessionActionKey = "voice" | "prioritize" | "rename" | "dismiss" | "close";

export interface SessionActionsOverlayRowModel {
  key: SessionActionKey;
  value: string;
  help: string;
  selected: boolean;
  editing: boolean;
  ack?: string;
  /** The dismiss row is armed only between its first and confirming Enter. */
  confirming?: boolean;
}

export interface SessionActionsOverlayModel {
  /** Captured when the modal opens; never derived from the fading theater cursor. */
  target: {
    sessionId: string;
    label: string;
  };
  rows: SessionActionsOverlayRowModel[];
  selectedIndex: number;
  error?: string;
}

export interface RestoreSessionsOverlayRowModel {
  id: string;
  label: string;
  selected: boolean;
}

export interface RestoreSessionsOverlayModel {
  rows: RestoreSessionsOverlayRowModel[];
  selectedIndex: number;
  error?: string;
}

export interface TerminalComposerModel {
  target: { sessionId: string; label: string };
  text: string;
  error?: string;
}

export type SessionStartKey = "backend" | "cwd" | "start";

export interface SessionStartOverlayRowModel {
  /** A fixed row, or a start option's name from the agent's table. */
  key: SessionStartKey | (string & {});
  value: string;
  help: string;
  selected: boolean;
  editing: boolean;
}

export interface SessionStartOverlayModel {
  rows: SessionStartOverlayRowModel[];
  selectedIndex: number;
  starting: boolean;
  error?: string;
}

export interface TerminalQuestionState {
  sessionId: string;
  itemId: string;
  selectedIndices: number[];
  submitted: boolean;
}

export interface PanelModel {
  rows: PanelRowModel[];
  mode: DashboardMode;
  live: PanelLiveState;
  reply: PanelReplyModel | null;
  /**
   * The conversation for whichever session is showing, as an ordered stack of
   * items. `reply` is the same turn flattened to one string and stays until both
   * apps render this instead.
   */
  conversation?: PublishedConversation | null;
  /** Every visible session's conversation, so a viewer never depends on the daemon's cursor. */
  conversations?: Record<string, PublishedConversation> | null;
  /** Theater-only parked-session output. Footer rendering intentionally ignores it. */
  preview?: PanelReplyModel | null;
  /** Theater-only presentation state. Footer rendering intentionally ignores it. */
  panelOpen: boolean;
  settingsOverlay?: SettingsOverlayModel | null;
  sessionActionsOverlay?: SessionActionsOverlayModel | null;
  restoreSessionsOverlay?: RestoreSessionsOverlayModel | null;
  terminalComposer?: TerminalComposerModel | null;
  sessionStartOverlay?: SessionStartOverlayModel | null;
  terminalQuestion?: TerminalQuestionState | null;
}

export interface PublishedSessionRow {
  id: string;
  label: string;
  execution?: SessionExecution;
  /**
   * Which agent this session runs, because the answer changes what a client
   * should send it. Images are the first case: Claude resizes anything past
   * 1568px on the long edge, while OpenAI's tile models fit to 2048 — so a
   * phone that assumes one ceiling either wastes bytes or throws away detail
   * the model would have used.
   */
  /** `conch` was conch's own practice session, which had no agent and no terminal; setup's practice turn is gone. */
  backend?: "claude" | "codex" | "conch";
  /** Which account it is on, in words: its profile's name, or its sign-in's (`claudeSignInId`). */
  accountLabel?: string;
  claudeAccountId?: string;
  /** A sign-in's id (claude-session-sign-ins.ts), on a Claude row in the Default profile signed in as one. Never a token. */
  claudeSignInId?: string;
  codexAccountId?: string;
  /**
   * Present on a subagent row: the session it runs inside. A viewer indents
   * it under that row and never treats it as a session of its own — it has
   * no process to type into or raise, and it is never the one being announced.
   */
  parentSessionId?: string;
  /**
   * Present when another listed session's process started this one (C15). A
   * viewer indents it under that row and says so; everything else about it —
   * composer, announcement, close — is that of any session.
   */
  startedBySessionId?: string;
  context?: SessionContextUsage;
  usageLimit?: string;
  /**
   * The model and effort the session runs, from its own record, and a change conch is driving
   * or just drove (session-settings.ts). Absent values are unknown: a viewer says "default".
   * Never on a subagent row.
   */
  settings?: PublishedSessionSettings;
  status: SessionStatus | null;
  /** Epoch-ms for the status currently visible on this row. */
  at?: number;
  /** Resolved transcript file for on-demand history viewers. */
  transcriptPath?: string;
  /**
   * The folder the session runs in. An agent writes links the way it writes
   * paths — `output/x/review-guide.md` — and a viewer that opens one has to
   * know what that is relative to (A13: handed to LaunchServices unresolved,
   * a Codex reply's link answered -50 in a Finder alert).
   */
  cwd?: string;
  /** The folder(s) its agent said it actually works in, when not `cwd` (`conch_working_folders`). */
  workDirs?: string[];
  /** Resolved effective voice, whether pinned or automatically assigned. */
  voice?: string;
  /** Present only for sessions explicitly promoted in the hand-off order. */
  prioritized?: boolean;
  /** Present only for the row currently selected by external navigation. */
  navSelected?: boolean;
  needsResponse: boolean;
  detail?: string;
  paused: boolean;
  /** Same field as `PanelRowModel.pauseExempt`, carried onto the wire. Absent means false. */
  pauseExempt?: boolean;
  muted: boolean;
  live: PanelConchState | null;
  active: boolean;
  /** Present when the daemon knows the session's process and can try to raise its terminal (C10). */
  revealable?: boolean;
  /** Why the row has no terminal to type into or raise: a closed Codex thread, or one an app-server hosts. */
  noTerminal?: string;
  messageRoute?: "codex-app";
  /** A Claude Code background job with no window attached; an app can offer "Open in Terminal". Older apps ignore it. */
  attachable?: boolean;
  /**
   * A Claude Code background agent parked waiting on you: Claude Code stopped its process when it asked, and `detail`
   * is what it asked (parked-jobs.ts). Its status is `needs`; it is `attachable`, and a send to it brings it back
   * before the words go in, so it carries no `noTerminal`. Once back it is the same row, live, without this. Older
   * apps show it as any row that needs you.
   */
  parked?: true;
  /** Same as `PanelRowModel.waitingOnAgents`. Absent means false; older apps show plain working. */
  waitingOnAgents?: true;
  /**
   * What a working row's agent is doing right now, as one line for the sidebar (`live-activity.ts`): its running step
   * ("Running the test suite"), else its words from the last minute. Only on a row working on its own turn, a live
   * sub-agent's included; changes at most once a second. Absent from older daemons, which older apps never read.
   */
  activity?: RowActivity;
  /**
   * How many things this live session started are still running (resource-ledger.ts): its row's "3 still running".
   * Absent at none.
   */
  stillRunning?: number;
  /** What it uses all told, its own processes and its leftovers, when that is yellow or red (resource-load.ts). */
  resourceLevel?: "yellow" | "red";
  /**
   * The chief of staff's inbox items routed to this session and still its own: not taken back, done or dropped
   * (chief-route.ts `routeJournal`). Ids only, from the daemon's record, never read off anyone's words. Absent at none.
   */
  inboxItems?: string[];
  /**
   * The permission prompt a `needs` row is showing, so an app can put Allow /
   * Deny in front of the person rather than only a red mark. `answerable:
   * false` where conch can't press keys at the agent's dialog (Codex).
   */
  approval?: { id: string; name: string; summary: string; answerable?: false };
  snippet?: string;
  /** A finished deliverable attached to this waiting row. Carries the link so
   * external consumers can render it, not just the summary. */
  review?: {
    summary: string;
    link?: string;
    scene?: ReviewScene;
    at?: number;
    /** The identity it was filed with. Absent from an older daemon, which is why every
     * reader still falls back to recomputing its own key. */
    id?: string;
    /** When it was looked at; absent means nobody has. */
    viewedAt?: number;
    /** When it was approved, which marks it done (`SessionReview.approvedAt`); absent means it wasn't. Older apps ignore it. */
    approvedAt?: number;
    /** Its agent asked for your yes (`SessionReview.asksApproval`), and what a yes does (`approvalLabel`). Only these offer Approve. */
    asksApproval?: true;
    approvalLabel?: string;
    /** Which artifact, which version of it, and what kind of thing (`SessionReview`). Absent from an older daemon. */
    artifact?: string;
    version?: number;
    kind?: DeliverableKind;
    /** A snapshot of it from the Mac, for an app that can't draw its kind (`features.deliverables` 4). */
    preview?: ReviewPreview;
    /** A folder deliverable's paths to point at, relative to it (`SessionReview.focus`). */
    focus?: string[];
    /** Which of `focus` were opened, and when (`SessionReview.seen`). Older apps ignore it. */
    seen?: Record<string, number>;
    /** Why the link its agent gave was not published (`SessionReview.linkRefused`). Older apps ignore it. */
    linkRefused?: string;
    /** The session folders beyond `cwd` that held its files when it was filed (`SessionReview.roots`). */
    roots?: string[];
    /** A `url` deliverable's picture from the Mac, and what each look at it found (`SessionReview.snapshot`, `.access`). */
    snapshot?: ReviewSnapshot;
    access?: ReviewAccess;
  };
  /**
   * Every deliverable the session is still holding, oldest first, the last of which is
   * `review`. Absent from an older daemon; an app that wants them all and finds none reads
   * `review` alone, which is exactly what it does today.
   */
  reviews?: Array<{
    summary: string; link?: string; scene?: ReviewScene; at?: number; id?: string; viewedAt?: number; approvedAt?: number;
    asksApproval?: true; approvalLabel?: string; artifact?: string; version?: number; kind?: DeliverableKind; preview?: ReviewPreview; focus?: string[];
    seen?: Record<string, number>; linkRefused?: string; roots?: string[]; snapshot?: ReviewSnapshot; access?: ReviewAccess;
  }>;
}

/**
 * What became of one send, against the id its sender gave it.
 *
 * `inject-accepted` closes the request with the delivery still running, so the answer that
 * matters is usually known only after nothing is listening. Publishing it here is how a
 * terminal outcome reaches a client that has already hung up, reconnected, or been
 * relaunched: it reads the snapshot it gets anyway and matches on `opId`.
 *
 * The fields after `at` are exactly the socket answer's (`injectDeliveryReceipt`), so the
 * late outcome and the immediate one cannot describe the same send differently.
 */
export interface PublishedRestore {
  restored: Array<{ conversationId: string; label: string }>;
  offered: Array<{ conversationId: string; label: string }>;
}

export interface PublishedDelivery {
  opId: string;
  sessionId: string;
  /** Epoch-ms the outcome was observed. */
  at: number;
  kind: "inject-done";
  delivered: boolean;
  staged?: true;
  reason?: string;
  onClipboard?: true;
  error?: string;
}

export interface PublishedState {
  v: 1;
  /**
   * Window snapshots the daemon is waiting on the Mac app to take, while it waits (`WindowPreviews`):
   * the app answers each over the socket with the file it wrote. Older apps ignore it.
   */
  previewRequests?: PreviewRequest[];
  /**
   * What this daemon can do, versioned per capability and separate from `v`.
   *
   * An app that finds no `features` is talking to a daemon from before them: it must show an
   * honest latest-deliverable-only view rather than presenting local guesses as shared truth.
   * Unknown means unknown.
   */
  features: {
    deliverables: 4;
    viewedState: 1;
    /** `set-settings`, and `rows[].settings` / `sessionSettings` (session-settings.ts). */
    sessionSettings?: 1;
    sessionHosts?: 1;
    /** `session-start` takes `help: true` (Help with conch, from a client that can't name the folder). */
    helpSession?: 1;
    chiefRouteCancel?: 1;
    chiefItemApprove?: 1;
  };
  /** Stable identity of the daemon installation that owns every local session key. */
  ownerDeviceId: string;
  execution?: ExecutionCatalog;
  ts: number;
  mode: DashboardMode;
  live: {
    state: PanelConchState;
    label: string;
    partial?: string;
    level?: number;
    transcriptPrefix?: string;
    /// `truncated` marks a tail: the publisher caps long text and keeps the
    /// END, so a client cannot tell a capped long reply from a short whole one
    /// by looking. Declared on the PUBLISHED shape only — the in-memory model
    /// is never capped and must not imply it might be.
    reading?: { text: string; spokenChars: number; truncated?: boolean };
    /// A finished dictation for the composer. Applied once, by `id`, and only
    /// to the session that ASKED for it.
    dictated?: { text: string; id: number; sessionId: string };
  };
  reply?: PanelReplyModel & { truncated?: boolean };
  preview?: PanelReplyModel & { truncated?: boolean };
  /** The showing session's conversation, windowed and capped for the wire. */
  conversation?: PublishedConversation;
  /** Recent terminal delivery outcomes, so an accepted send can still be resolved. */
  deliveries?: PublishedDelivery[];
  /**
   * Every visible session's conversation, keyed by id.
   *
   * Published for all rows rather than for "the one that is showing" because
   * there is no such thing: the terminal dashboard and the Mac app hold
   * INDEPENDENT cursors, so any single choice is wrong for one of them. Trying
   * to make them agree produced a stack that silently fell back to the old pane
   * whenever the two disagreed, which was most of the time. A viewer should ask
   * for the session it is showing and always find it.
   */
  conversations?: Record<string, PublishedConversation>;
  rows: PublishedSessionRow[];
  dismissed: string[];
  dismissedRows: Array<{ id: string; label: string }>;
  /** C9b Cut B: who makes this daemon's sound. Absent from older daemons means local. */
  audioControl?: AudioControl;
  /** What a yielded daemon could not say itself; the holder's app carries it over. */
  audioOutbox?: AudioOutboxItem[];
  /** What is on screen and whose it is (`screen-context.ts`). Absent until something was observed. */
  showing?: PublishedShowing;
  /**
   * The phone, for setup (`phone-setup.ts`): the setting, whether one has paired, and how far its own setup got, which
   * the Mac's setup window mirrors. Absent from older daemons.
   */
  phone?: PublishedPhone;
  /**
   * Where the natural voices stand (`voice-env.ts`): checking, setting up, ready, or off and why.
   * The Mac app's Settings shows it beside the session voices. Absent from older daemons and in
   * CONCH_TTS=server mode, which conch does not set up.
   */
  naturalVoices?: NaturalVoicesStatus;
  /**
   * Sessions conch brought back after the Mac restarted, and ones it holds for the person to bring back because
   * it wasn't watching when the Mac went down (`restart-recovery.ts`). Absent when there is nothing to say.
   */
  restore?: PublishedRestore;
  /**
   * What a runaway guard stopped conch doing because it kept failing (`runaway.ts`): a worker it stopped
   * restarting, the ceiling on processes reached, sessions it stopped bringing back on its own. The Mac app says
   * each until it is over. Absent when nothing has tripped.
   */
  guards?: GuardTrip[];
  /**
   * Where the speech engine stands (`speech-engine.ts`): checking, downloading
   * the whisper model (with progress), ready, or off and why — and where each
   * part came from (the app, seashell, Homebrew). Settings shows it beside the
   * natural voices; onboarding reads it as setup status. Absent from older daemons.
   */
  speechEngine?: SpeechEngineStatus;
  /**
   * Per agent: the per-session settings conch can set (model, effort), the choices each agent
   * offers, and its own defaults read from its config — read-only (session-settings.ts).
   * Absent from older daemons, which also have no `set-settings` (`features.sessionSettings`).
   */
  sessionSettings?: SessionSettingsCatalog;
  /**
   * How many pieces of sea glass approving results has earned, ever (`SessionLedger.seaGlass`): always present, 0 when
   * none. 2026-10-05, the user's decision: one per approval, one back for an approval undone within 10 s. The name is
   * agreed with the lagoon (the brand repo's sanitize.mjs passes it on as is). Absent only from an older daemon, which
   * can't approve: that is how an app knows whether to offer Approve.
   */
  seaGlass: number;
  /**
   * Failure tickets (failure-tickets.ts): how many are open, being fixed, and new since Settings › Failures was last
   * shown. Counts only: the tickets themselves are the Mac app's to ask for (`failure-tickets`), never published.
   * Absent from older daemons.
   */
  failures?: FailureDigest;
  /**
   * What sessions left running (resource-ledger.ts): every resource with its owner, age, CPU, memory and what conch is
   * asking about it. The sessions file's alone, written by `writeSessionsFile`; the phone gets each row's
   * `stillRunning`. Absent from older daemons.
   */
  resources?: PublishedResources;
  /**
   * The teams at work (team-desk.ts): each one's name, task and members, by session id, which the Mac sidebar draws under
   * a header of the team's own instead of their folders. Absent with none, and from older daemons.
   */
  teams?: TeamSummary[];
  /**
   * Agents running on this Mac that conch has no row for, each with why and the one thing that would bring it in: the
   * sidebar's Not in conch (elsewhere.ts, 2026-11-12). Absent when there are none, and from older daemons.
   */
  elsewhere?: ElsewhereAgent[];
  /**
   * The user's own sidebar groups, which session is in which, and the order he dragged sessions and sections into
   * (sidebar-groups.ts, 2026-11-12). Absent until he has arranged anything, and from older daemons: the apps then group
   * by folder alone.
   */
  sidebarGroups?: SidebarGroups;
  /**
   * conch's chief of staff (chief-route.ts `ChiefRouter.journal`): its session; its routes whose first try is still to
   * come, each with the item, the session it goes to and when; the items whose route is waiting to be tried again; and
   * the items held for it to see to. `live` is absent until the first complete session read; otherwise it says whether
   * the recorded session is running. Ids only. Absent when there is no chief, and from older daemons.
   */
  chief?: { sessionId: string; live?: boolean; pending: Array<{ item: string; to: string; at: number }>; waiting: string[]; held: string[]; needsYou?: string[] };
  /** A bounded inbox projection: no user words, only the chief's review note. */
  chiefInbox?: PublishedChiefInbox;
}

const MAX_PUBLISHED_CONVERSATION_CHARS = 4_000;

/**
 * The snapshot is rewritten on every panel render. Keep reply-sized fields
 * bounded to the final 4,000 characters (the part being read next), and rebase
 * spoken progress so it remains meaningful within the published suffix.
 */
function publishedReply<T extends { text: string; spokenChars: number; markdown?: string }>(
  reply: T,
): T {
  if (reply.text.length <= MAX_PUBLISHED_CONVERSATION_CHARS) return { ...reply };

  const removedChars = reply.text.length - MAX_PUBLISHED_CONVERSATION_CHARS;
  return {
    ...reply,
    // Say so. This keeps the TAIL, so a long reply reaches a client with its
    // beginning missing — which reads as a random snippet rather than as a
    // truncation, and a client cannot tell the difference by looking. The Mac
    // panel wants the bound; the phone can fetch the whole thing from /reply,
    // but only if it knows there is more to fetch.
    truncated: true,
    // The markdown copy is capped to its own tail. It cannot align exactly with
    // the speech text (markdown syntax has no spoken counterpart), so viewers
    // locate reading progress by PROPORTION rather than by character offset.
    ...(reply.markdown && reply.markdown.length > MAX_PUBLISHED_CONVERSATION_CHARS
      ? { markdown: reply.markdown.slice(reply.markdown.length - MAX_PUBLISHED_CONVERSATION_CHARS) }
      : {}),
    text: reply.text.slice(removedChars),
    spokenChars: Math.max(
      0,
      Math.min(MAX_PUBLISHED_CONVERSATION_CHARS, reply.spokenChars - removedChars),
    ),
  };
}

function publishedLiveState(live: PanelLiveState): PublishedState["live"] {
  return {
    state: live.state,
    label: live.label,
    ...(live.partial ? { partial: live.partial } : {}),
    ...(live.level !== undefined ? { level: live.level } : {}),
    ...(live.transcriptPrefix
      ? { transcriptPrefix: live.transcriptPrefix }
      : {}),
    ...(live.dictated ? { dictated: live.dictated } : {}),
    ...(live.reading
      ? { reading: publishedReply(live.reading) }
      : {}),
  };
}

/**
 * Patch conversation-only progress onto the last complete panel snapshot.
 * Registry/session reconciliation stays on the full render path; live partials
 * and chunk progress can therefore publish without rescanning every session.
 */
export function refreshPublishedConversationState(
  current: PublishedState,
  live: PanelLiveState,
  contentSessionId: string | null,
  now: number,
): PublishedState {
  const { reply: previousReply, ...withoutReply } = current;
  const reply = contentSessionId && live.reading?.text
    ? publishedReply({
      sessionId: contentSessionId,
      text: live.reading.text,
      spokenChars: live.reading.spokenChars,
    })
    : contentSessionId && previousReply?.sessionId === contentSessionId
      ? { ...previousReply }
      : undefined;

  return {
    ...withoutReply,
    ts: now,
    live: publishedLiveState(live),
    ...(reply ? { reply } : {}),
  };
}

/**
 * Which text the reply pane should show, and how far speech has got through it.
 *
 * These are two different strings and conflating them is a bug the user has
 * reported repeatedly: the pane showed only the first line of the last reply
 * rather than all of it. What conch SPEAKS for a finished turn is a one-line
 * announce; what the pane should SHOW is the whole reply. The old rule
 * preferred the spoken text whenever it existed, so the moment a turn was
 * announced the pane collapsed to that single line and stayed there.
 *
 * Speaking is the only time the two must agree, because `spokenChars` indexes
 * the spoken string to highlight progress. Otherwise the transcript wins, and
 * progress resets to zero rather than pointing into a string it does not index.
 */
export function panelReplyText(
  live: Pick<PanelLiveState, "state" | "reading">,
  transcriptText: string,
): { text: string; spokenChars: number } {
  if (live.state === "speaking" && live.reading?.text) {
    return { text: live.reading.text, spokenChars: live.reading.spokenChars };
  }
  if (transcriptText) return { text: transcriptText, spokenChars: 0 };
  return {
    text: live.reading?.text ?? "",
    spokenChars: live.reading?.spokenChars ?? 0,
  };
}

/**
 * What a reader needs to tell deliverables apart: which artifact, which version, what kind.
 * Older apps ignore all three. `kindSource` stays in the ledger: no surface acts on it.
 */
function publishedDeliverableFacts(
  review: SessionReview,
): Pick<SessionReview, "artifact" | "version" | "kind" | "preview" | "focus" | "seen" | "linkRefused" | "roots" | "snapshot" | "access" | "asksApproval" | "approvalLabel"> {
  return {
    ...(review.artifact ? { artifact: review.artifact } : {}),
    ...(review.version !== undefined ? { version: review.version } : {}),
    ...(review.kind ? { kind: review.kind } : {}),
    ...(review.preview ? { preview: { ...review.preview } } : {}),
    // The paths the agent pointed at, never a listing: the apps read the tree themselves.
    ...(review.focus?.length ? { focus: [...review.focus] } : {}),
    // Which of those were opened, for the Mac's tree to grey (and the phone's, later).
    ...(review.seen && Object.keys(review.seen).length ? { seen: { ...review.seen } } : {}),
    ...(review.linkRefused ? { linkRefused: review.linkRefused } : {}),
    // What the phone's file access checks this one's files against, beside the row's own folders.
    ...(review.roots?.length ? { roots: [...review.roots] } : {}),
    // The Mac's picture of a page, which the phone shows first, and whether either device was shown a sign-in page.
    ...(review.snapshot ? { snapshot: { ...review.snapshot } } : {}),
    ...(review.access ? { access: { ...review.access } } : {}),
    // Its agent asked for your yes, and what a yes does (2026-10-05): the names agreed with the lagoon. Only these offer
    // Approve.
    ...(review.asksApproval ? { asksApproval: true as const, ...(review.approvalLabel ? { approvalLabel: review.approvalLabel } : {}) } : {}),
  };
}

/** Build the versioned, renderer-independent state exposed to external consumers. */
export function buildPublishedState(
  ownerDeviceId: string,
  model: PanelModel,
  snippets: ReadonlyMap<string, string>,
  dismissed: ReadonlySet<string>,
  now: number,
  options: {
    runtimeLabel?: string;
    transcriptPathForSessionId?(sessionId: string): string | undefined;
    /** Resolve the effective voice, including stable automatic assignment. */
    voiceForLabel?(label: string): string | undefined;
    /** Resolve labels for dismissed sessions, which are intentionally absent from rows. */
    labelForSessionId?(sessionId: string): string | undefined;
    prioritizedSessionIds?: ReadonlySet<string>;
    contextForSessionId?(sessionId: string): SessionContextUsage | undefined;
    audio?: { control: AudioControl; outbox: AudioOutboxItem[] };
    /** Terminal delivery outcomes recent enough for a client to still be waiting on one. */
    deliveries?: readonly PublishedDelivery[];
    /** Window snapshots the Mac app is asked to take (`WindowPreviews`). */
    previewRequests?: readonly PreviewRequest[];
    /** The permission prompt a session is showing; asked only of rows that need you. */
    approvalForSessionId?(sessionId: string, transcriptPath: string | undefined): PendingApproval | null;
    showing?: PublishedShowing;
    naturalVoices?: NaturalVoicesStatus;
    speechEngine?: SpeechEngineStatus;
    sessionSettings?: SessionSettingsCatalog;
    settingsForSessionId?(sessionId: string, backend: "claude" | "codex"): PublishedSessionSettings | undefined;
    /** The sea glass approving has earned (`SessionLedger.seaGlass`); 0 when not given. */
    seaGlass?: number;
  } = {},
): PublishedState {
  return {
    v: 1,
    // 2: deliverables carry `artifact`, `version` and `kind`, and a session command removes them.
    // 3: a deliverable's scene carries the agent's `marks` (agent ink).
    // 4: a deliverable the phone can't draw carries a snapshot of it from the Mac (`preview`).
    features: { deliverables: 4, viewedState: 1, sessionHosts: 1, helpSession: 1, chiefRouteCancel: 1, chiefItemApprove: 1, ...(options.settingsForSessionId ? { sessionSettings: 1 as const } : {}) },
    ownerDeviceId,
    execution: deviceExecutionCatalog(ownerDeviceId, options.runtimeLabel ?? ownerDeviceId,
      // A row on a sign-in reads as the sign-in, but its profile is Default: never named after the sign-in here.
      model.rows.flatMap((row) => row.claudeAccountId ? [{ id: row.claudeAccountId,
        label: row.claudeSignInId ? "Default" : row.accountLabel ?? row.claudeAccountId }] : []),
      model.rows.flatMap((row) => row.codexAccountId ? [{ id: row.codexAccountId, label: row.accountLabel ?? row.codexAccountId }] : [])),
    ts: now,
    ...(options.audio ? { audioControl: options.audio.control, audioOutbox: options.audio.outbox } : {}),
    ...(options.deliveries?.length ? { deliveries: [...options.deliveries] } : {}),
    ...(options.previewRequests?.length ? { previewRequests: [...options.previewRequests] } : {}),
    ...(options.naturalVoices ? { naturalVoices: { ...options.naturalVoices } } : {}),
    ...(options.speechEngine ? { speechEngine: structuredClone(options.speechEngine) } : {}),
    ...(options.sessionSettings ? { sessionSettings: structuredClone(options.sessionSettings) } : {}),
    mode: { ...model.mode },
    live: publishedLiveState(model.live),
    ...(model.reply ? { reply: publishedReply(model.reply) } : {}),
    ...(model.conversation ? { conversation: model.conversation } : {}),
    ...(model.conversations && Object.keys(model.conversations).length
      ? { conversations: model.conversations }
      : {}),
    ...(model.preview ? { preview: publishedReply(model.preview) } : {}),
    rows: model.rows.map((row) => {
      const transcriptPath = options.transcriptPathForSessionId?.(row.sessionId);
      const approval = row.status === "needs" ? options.approvalForSessionId?.(row.sessionId, transcriptPath) : null;
      const voice = options.voiceForLabel?.(row.label)?.trim();
      const context = options.contextForSessionId?.(row.sessionId);
      // A subagent runs inside its parent's process: nothing of its own to change.
      const settings = row.parentSessionId
        ? undefined
        : options.settingsForSessionId?.(row.sessionId, row.backend ?? "claude");
      return {
        id: row.sessionId,
        label: row.label,
        execution: sessionExecution(ownerDeviceId, row.backend ?? "claude", row.claudeAccountId ?? row.codexAccountId),
        ...(row.backend ? { backend: row.backend } : {}),
        ...(row.accountLabel ? { accountLabel: row.accountLabel } : {}),
        ...(row.claudeAccountId ? { claudeAccountId: row.claudeAccountId } : {}),
        ...(row.claudeSignInId ? { claudeSignInId: row.claudeSignInId } : {}),
        ...(row.codexAccountId ? { codexAccountId: row.codexAccountId } : {}),
        ...(row.usageLimit ? { usageLimit: row.usageLimit } : {}),
        ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
        ...(row.startedBySessionId ? { startedBySessionId: row.startedBySessionId } : {}),
        status: row.status,
        ...(row.at !== undefined ? { at: row.at } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
        ...(voice ? { voice } : {}),
        ...(context ? { context: { ...context } } : {}),
        ...(settings ? { settings } : {}),
        ...(options.prioritizedSessionIds?.has(row.sessionId)
          ? { prioritized: true as const }
          : {}),
        ...(row.navSelected ? { navSelected: true as const } : {}),
        needsResponse: row.status === "needs",
        ...(row.detail !== undefined ? { detail: row.detail } : {}),
        paused: row.paused,
        ...(row.pauseExempt ? { pauseExempt: true as const } : {}),
        muted: row.muted,
        live: row.liveGlyph,
        active: row.active,
        ...(row.revealable ? { revealable: true as const } : {}),
        ...(row.noTerminal ? { noTerminal: row.noTerminal } : {}),
        ...(row.messageRoute ? { messageRoute: row.messageRoute } : {}),
        ...(row.attachable ? { attachable: true as const } : {}),
        ...(row.parked ? { parked: true as const } : {}),
        ...(row.waitingOnAgents ? { waitingOnAgents: true as const } : {}),
        ...(approval
          ? {
            approval: {
              id: approval.id,
              name: approval.name,
              summary: approval.summary,
              ...(approval.answerable === false ? { answerable: false as const } : {}),
            },
          }
          : {}),
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.workDirs ? { workDirs: row.workDirs } : {}),
        ...(snippets.has(row.sessionId)
          ? { snippet: snippets.get(row.sessionId)! }
          : {}),
        ...(row.review
          ? {
            review: {
              summary: row.review.summary,
              ...(row.review.link ? { link: row.review.link } : {}),
              // What the pill brings forward and what to check there, as published.
              ...(row.review.scene ? { scene: row.review.scene } : {}),
              // Latch time — external viewers need it to pick the NEWEST review
              // when more than one is pending, instead of guessing.
              ...(row.review.at !== undefined ? { at: row.review.at } : {}),
              // The identity the deliverable was filed with. Older apps ignore it and keep
              // recomputing their own key; newer ones stop guessing.
              ...(row.review.id ? { id: row.review.id } : {}),
              ...(row.review.viewedAt !== undefined ? { viewedAt: row.review.viewedAt } : {}),
              ...(row.review.approvedAt !== undefined ? { approvedAt: row.review.approvedAt } : {}),
              ...publishedDeliverableFacts(row.review),
            },
          }
          : {}),
        // Beside `review`, never instead of it: an older app keeps reading the newest one and
        // behaves exactly as it does now.
        ...(row.reviews?.length
          ? {
            reviews: row.reviews.map((held) => ({
              summary: held.summary,
              ...(held.link ? { link: held.link } : {}),
              ...(held.scene ? { scene: held.scene } : {}),
              ...(held.at !== undefined ? { at: held.at } : {}),
              ...(held.id ? { id: held.id } : {}),
              ...(held.viewedAt !== undefined ? { viewedAt: held.viewedAt } : {}),
              // Approved (2026-10-05): done, so no surface counts it as waiting (`reviewReady`).
              ...(held.approvedAt !== undefined ? { approvedAt: held.approvedAt } : {}),
              ...publishedDeliverableFacts(held),
            })),
          }
          : {}),
      };
    }),
    dismissed: [...dismissed],
    dismissedRows: [...dismissed].map((id) => ({
      id,
      label: options.labelForSessionId?.(id)?.trim() || id.slice(0, 8),
    })),
    ...(options.showing ? { showing: options.showing } : {}),
    // Always, 0 when none: the lagoon's jar reads it as is.
    seaGlass: options.seaGlass ?? 0,
  };
}

export interface PanelSessionState extends LatchedState {
  label: string;
  detail?: string;
  /** The NEWEST deliverable. Everything that shows one still reads this. */
  review?: SessionReview;
  /** Every deliverable this session is still holding, oldest first. */
  reviews?: SessionReview[];
  /**
   * The highest version this session has filed of each artifact, by artifact (`filedVersions`), so a
   * number the apps showed ("v3") is never given to a different filing: past a Remove, the cap, or a
   * restart, the next filing counts on from here. Saved with the deliverables.
   *
   * ponytail: one entry per artifact the session has ever filed, for as long as the session lives;
   * sessions file tens. Keep the newest few hundred if one ever files thousands.
   */
  versions?: Record<string, number>;
}

export interface BuildPanelModelOptions {
  sessions: readonly SessionInfo[];
  sessionStates: ReadonlyMap<string, PanelSessionState>;
  pausedSessionIds: ReadonlySet<string>;
  /** Sessions resumed by name out of a global pause (`SessionLedger.resumedSessionIds`); optional so an older caller that never passed one still builds rows, all reading `pauseExempt` false. */
  resumedSessionIds?: ReadonlySet<string>;
  /** Accepted while older model builders migrate; rows never expose destructive state. */
  mutedSessionIds?: ReadonlySet<string>;
  live: PanelLiveState;
  mode: DashboardMode;
  activeSessionId: string | null;
  navSelectedId: string | null;
  reply?: PanelReplyModel | null;
  panelOpen?: boolean;
  contextBySessionId?: ReadonlyMap<string, SessionContextUsage>;
  usageLimitBySessionId?: ReadonlyMap<string, string>;
  /** Epoch-ms the rows are built for; decides whether a latch is past `LATCH_GRACE_MS`. */
  now?: number;
}

const ROW_LIVE_STATES = new Set<PanelConchState>(["listening", "recording", "speaking", "transcribing"]);

/** Build rows in the canonical panel order used by rendering and interaction. */
export function buildPanelRows(options: BuildPanelModelOptions): PanelRowModel[] {
  const now = options.now ?? Date.now();
  const rows = options.sessions
    .map((session): PanelRowModel => {
      const latched = options.sessionStates.get(session.sessionId);
      const visibleState = reconcilePanelState(session, latched, now);
      const status = visibleState?.status ?? null;
      // Only while the latch a Stop left as its agents ran is what shows. A new
      // turn of its own (the agents reporting back) is a newer registry `busy`,
      // which wins the reconcile and is plain working again.
      const waitingOnAgents = status === "working" && latched?.backgroundWork === true
        && visibleState?.at === latched.at;
      // A deliverable is an attribute of a row, not a fourth status, and it is
      // published for as long as the latch holds one — whatever the status.
      // Hiding it while the session worked meant replying to the agent (which
      // starts a turn) pulled the thing you were reading out of both apps.
      // Whether it is READY to look at is `reviewReady`, derived from status.
      //
      // Its `at` is the FILING time, carried unchanged through every later
      // latch. It used to be `latched.at`, the time of the session's latest
      // event, so every turn-end or notification gave the same deliverable a
      // new identity: the Mac snapped back to the conversation mid-read and the
      // terminal's "opened" mark reset.
      //
      // It was once hidden unless `waiting` (so it vanished whenever the
      // registry said `needs`), then hidden while `working`. Neither status
      // makes a deliverable stale; only a newer one does (`carriedReview`).
      const review = latched?.review ? { ...latched.review } : undefined;
      const reviews = latched?.reviews?.map((held) => ({ ...held }));
      // A subagent is never the active session: it is part of its parent's
      // turn, and the announcement that follows belongs to the parent.
      const active = !session.parentSessionId && session.sessionId === options.activeSessionId;
      return {
        sessionId: session.sessionId,
        label: sessionLabel(session, session.cwd),
        ...(session.backend ? { backend: session.backend } : {}),
        ...(session.accountLabel ? { accountLabel: session.accountLabel } : {}),
        ...(session.claudeAccountId ? { claudeAccountId: session.claudeAccountId } : {}),
        ...(session.claudeSignInId ? { claudeSignInId: session.claudeSignInId } : {}),
        ...(session.codexAccountId ? { codexAccountId: session.codexAccountId } : {}),
        ...(options.usageLimitBySessionId?.get(session.sessionId)
          ? { usageLimit: options.usageLimitBySessionId.get(session.sessionId)! } : {}),
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
        ...(session.startedBySessionId ? { startedBySessionId: session.startedBySessionId } : {}),
        ...(waitingOnAgents ? { waitingOnAgents: true as const } : {}),
        ...(options.contextBySessionId?.get(session.sessionId)
          ? { context: { ...options.contextBySessionId.get(session.sessionId)! } }
          : {}),
        status,
        ...(visibleState?.at !== undefined ? { at: visibleState.at } : {}),
        // A parked job's question is its own record's, newer than any latch from when it last ran.
        ...(status === "needs" && (session.parked?.needs ?? latched?.detail)
          ? { detail: session.parked?.needs ?? latched!.detail! }
          : review
            ? { detail: review.summary }
            : {}),
        ...(review ? { review } : {}),
        ...(reviews?.length ? { reviews } : {}),
        paused: options.pausedSessionIds.has(session.sessionId),
        ...(options.resumedSessionIds?.has(session.sessionId) ? { pauseExempt: true as const } : {}),
        // Kept on the v1 wire until every installed viewer has moved past it.
        // No runtime mode may make this true again.
        muted: false,
        liveGlyph: active && ROW_LIVE_STATES.has(options.live.state) ? options.live.state : null,
        active,
        navSelected: session.sessionId === options.navSelectedId,
        // A known process is what the title's click can try to raise (C10).
        ...(session.pid ? { revealable: true } : {}),
        ...(session.noTerminal ? { noTerminal: session.noTerminal } : {}),
        ...(session.messageRoute ? { messageRoute: session.messageRoute } : {}),
        ...(session.jobId && !session.pid ? { attachable: true } : {}),
        ...(session.parked ? { parked: true as const } : {}),
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.workDirs ? { workDirs: session.workDirs } : {}),
      };
    });
  const top = rows
    .filter((row) => !row.parentSessionId)
    .sort((a, b) => (
      STATUS_RANK[a.status ?? "working"] - STATUS_RANK[b.status ?? "working"]
      || a.label.localeCompare(b.label)
    ));
  // Folder-style: a subagent sits directly under its parent, oldest first,
  // rather than competing with sessions on status. One whose parent is not in
  // the list has nowhere to sit and is dropped, not promoted to a session.
  // A session another session started (C15) sits under its starter too, after
  // the starter's subagents and in status order among its siblings — but it IS
  // a session, so one whose starter is not listed simply stays at the top.
  const listed = new Set(top.map((row) => row.sessionId));
  const placed = new Set<string>();
  const place = (parent: PanelRowModel): PanelRowModel[] => {
    if (placed.has(parent.sessionId)) return [];
    placed.add(parent.sessionId);
    return [
      parent,
      ...rows
        .filter((row) => row.parentSessionId === parent.sessionId)
        .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.label.localeCompare(b.label)),
      ...top.filter((row) => row.startedBySessionId === parent.sessionId).flatMap(place),
    ];
  };
  const roots = top.filter((row) => !row.startedBySessionId || !listed.has(row.startedBySessionId));
  // `placed` also makes this total: a cycle in a bogus tree has no root, and
  // its rows still land at the end rather than vanishing.
  return [...roots, ...top].flatMap(place);
}

/** The row this one is drawn under, if any: its parent session (C4) or its starter (C15). */
export function nestedUnder(
  row: Pick<PanelRowModel, "parentSessionId" | "startedBySessionId">,
): string | undefined {
  return row.parentSessionId ?? row.startedBySessionId;
}

export interface NumberedPanelSessionRow {
  n: number;
  s: SessionInfo;
  label: string;
}

/**
 * Pair number shortcuts with the exact status-sorted rows the panel paints.
 * Missing session metadata leaves a hole instead of shifting later shortcuts.
 */
export function numberPanelSessionRows(
  rows: readonly Pick<PanelRowModel, "sessionId" | "label">[],
  sessions: readonly SessionInfo[],
): NumberedPanelSessionRow[] {
  const sessionsById = new Map(sessions.map((session) => [session.sessionId, session]));
  // Only rows conch can address take a number: an agent's row sits between them unnumbered.
  return rows
    .flatMap((row) => {
      const session = sessionsById.get(row.sessionId);
      return session ? [{ s: session, label: row.label }] : [];
    })
    .slice(0, 9)
    .map((row, index) => ({ n: index + 1, ...row }));
}

/** Resolve label-based auto-follow against the exact order visible in the panel. */
export function activeSessionIdForRows(
  rows: readonly Pick<PanelRowModel, "sessionId" | "label" | "parentSessionId">[],
  live: Pick<PanelLiveState, "state" | "label">,
  options: {
    preferredSessionId?: string | null;
    liveSessionIds?: ReadonlySet<string>;
  } = {},
): string | null {
  if (!ROW_LIVE_STATES.has(live.state)) return null;
  if (options.preferredSessionId && options.liveSessionIds?.has(options.preferredSessionId)) {
    return options.preferredSessionId;
  }
  // Never a subagent row: conch speaks for sessions, and a subagent's label
  // is its task description, which is no address at all.
  return rows.find((row) => !row.parentSessionId && row.label === live.label)?.sessionId ?? null;
}

/** Run a panel commit only when its async inputs still belong to the newest render. */
export function commitLatestPanelRender(
  generation: number,
  latestGeneration: number,
  commit: () => void,
): boolean {
  if (generation !== latestGeneration) return false;
  commit();
  return true;
}

/**
 * Attach transcript text only when it still belongs to the cursor that will be
 * painted. Empty output is still a real selected view: it must not fall through
 * to another session's live content. The daemon captures `requestedSessionId`
 * before its async read, so a later cursor move cannot mislabel stale text.
 */
export function previewForPanelSelection(
  navSelectedId: string | null,
  requestedSessionId: string | null,
  text: string,
  markdown?: string,
  shared = false,
): PanelReplyModel | null {
  if (
    !navSelectedId
    || navSelectedId !== requestedSessionId
  ) return null;
  return {
    sessionId: navSelectedId,
    text,
    spokenChars: 0,
    ...(markdown ? { markdown } : {}),
    ...(shared ? { shared } : {}),
  };
}

/** Build the semantic dashboard once; renderers decide how it looks. */
export function buildPanelModel(options: BuildPanelModelOptions): PanelModel {
  const rows = buildPanelRows(options);

  return {
    rows,
    mode: { ...options.mode },
    live: {
      ...options.live,
      ...(options.live.reading ? { reading: { ...options.live.reading } } : {}),
    },
    reply: options.reply ? { ...options.reply } : null,
    panelOpen: options.panelOpen ?? true,
  };
}

const STATUS_GLYPH: Record<SessionStatus, string> = {
  needs: "\x1b[33m❗ needs a response\x1b[0m",
  waiting: "\x1b[32m○ waiting for you\x1b[0m",
  working: "\x1b[36m● working…\x1b[0m",
};

const REVIEW_GLYPH = "\x1b[32m✓ needs review\x1b[0m";

const LIVE_GLYPH: Partial<Record<PanelConchState, string>> = {
  listening: "\x1b[32m● mic open\x1b[0m",
  recording: "\x1b[31m● recording\x1b[0m",
  speaking: "\x1b[33m▶ speaking\x1b[0m",
  transcribing: "\x1b[36m… transcribing\x1b[0m",
};

/** The legacy row view, kept byte-for-byte so footer mode does not drift. */
export function dashboardRowsForModel(model: PanelModel): string[] {
  return model.rows.map((row) => {
    const cursor = row.navSelected ? "\x1b[36m▸\x1b[0m " : "  ";
    // A subagent (C4) or a started session (C15) is indented under its row; every other row is unchanged.
    const label = nestedUnder(row) ? `  ↳ ${row.label}` : row.label;
    if (row.paused) {
      return `${cursor}\x1b[2m${label.slice(0, 26).padEnd(27)}⏸ manual\x1b[0m`;
    }
    // Footer mode historically keyed its live glyph by label. Keep that exact
    // behavior here; theater uses the unambiguous active/liveGlyph model fields.
    const legacyLiveGlyph = row.label === model.live.label ? LIVE_GLYPH[model.live.state] : undefined;
    const glyph = legacyLiveGlyph
      ?? (reviewReady(row)
        ? REVIEW_GLYPH
        : row.status
          ? STATUS_GLYPH[row.status]
          : "\x1b[2m· idle\x1b[0m");
    const detail = row.review?.summary ?? row.detail;
    return `${cursor}${label.slice(0, 26).padEnd(27)}${glyph}${detail ? ` \x1b[2m(${detail})\x1b[0m` : ""}`;
  });
}

/** Global mode occupies one permanent slot so rows never jump on toggle. */
export function dashboardModeBanner({ muted, paused, holding }: DashboardMode): string {
  void muted; // v1 wire compatibility; runtime mode is exclusively auto/manual.
  if (paused) return `  \x1b[1;35m⏸ MANUAL · holding ${holding} · no parked cursor: p for auto\x1b[0m`;
  return "";
}

/** Compose the pinned panel chrome, including its always-reserved mode line. */
export function dashboardPanelLines(rows: string[], columns: number, mode: DashboardMode): string[] {
  const rule = "  \x1b[2m" + "─".repeat(Math.max(10, columns - 4)) + "\x1b[0m";
  return [
    "",
    "  \x1b[1mconch\x1b[0m",
    dashboardModeBanner(mode),
    rule,
    ...rows,
  ];
}

/**
 * Keep the newest per-session latch when LIFO handling delivers events out of
 * occurrence order. Equal timestamps accept the incoming event; only a known-
 * older event is stale.
 */
export function latestLatchedState(
  current: LatchedState | undefined,
  incoming: LatchedState,
): LatchedState {
  return current && current.at > incoming.at ? current : incoming;
}

export interface SessionReview {
  summary: string;
  link?: string;
  scene?: ReviewScene;
  /** Epoch-ms the deliverable was filed. */
  at: number;
  /**
   * Minted once at filing (`reviewIdentity`), and carried unchanged from there: through the
   * latch, the reviews file, a daemon restart, and onto the wire. Every surface that needs to
   * say "this deliverable, the one I already looked at" keys on this rather than recomputing
   * a key of its own.
   */
  id: string;
  /**
   * When this deliverable was looked at, epoch-ms; absent means nobody has.
   *
   * It lives on the record, not in whichever window happened to show it. Four surfaces each
   * kept their own set — the terminal's, the Mac pill's, the phone sheet's, and the Mac's
   * notification set — all of them in memory, so every relaunch marked everything unread and
   * the Mac and the phone never agreed. A panel of tabs that greys what you have already
   * reviewed cannot be built on that.
   */
  viewedAt?: number;
  /**
   * Which of a folder's `focus` paths were opened (in the Mac's viewer), each by the path as it is in `focus`, epoch-ms.
   * Absent means none.
   *
   * 2026-10-29: the user suggested changing the colour once it has been viewed, so he knows he has seen it, and
   * resetting it when the agent points at it again. On the record, like `viewedAt`, so it outlives a relaunch and the
   * phone can agree later; and on THIS filing, so a newer version that points at a path again starts with it unseen.
   * Whether the file changed since is the Mac's to judge: it has the file (`ConchFileFocus.seen`).
   */
  seen?: Record<string, number>;
  /**
   * When you approved it, epoch-ms; absent means you haven't (`approveReview`).
   *
   * 2026-10-05, the user's decision: approving a result marks it done. It leaves the review queue (it is no longer
   * ready for you, on any surface) and earns one piece of sea glass (`SessionLedger.seaGlass`).
   * On the record, like `viewedAt`, so it outlives a restart and is the same answer on the Mac, the phone and the
   * lagoon.
   *
   * Since 2026-10-05 (later the same day), only a result whose agent asked can be approved (`asksApproval`), and
   * approving it tells the agent (review-approval.ts).
   */
  approvedAt?: number;
  /**
   * Its agent is waiting on your yes to go on (`review_to_front`'s `approval`): only such a result offers Approve, and
   * approving it sends the session `Approved: <label>.` once the undo window closes (review-approval.ts). 2026-10-05:
   * the user, after using #502, didn't see the point of the Approve button and suggested showing it only when the agent
   * flags in the review that it is asking him to approve the work. Absent on everything else.
   */
  asksApproval?: true;
  /** What approving does, in the agent's words ("Open the PR"), at most 40 characters; only with `asksApproval`. */
  approvalLabel?: string;
  /** What kind of thing it is (`deliverables.ts`), and whether the agent said so or conch read it off the link. */
  kind?: DeliverableKind;
  kindSource?: DeliverableKindSource;
  /**
   * Which artifact this filing is a version of: the same across republishes, where `id` is
   * this filing's own. Absent only on a record from before artifacts (`artifactOf`).
   */
  artifact?: string;
  /** Which filing of its artifact this is, from 1; one past the highest filed before it (`nextVersion`). */
  version?: number;
  /** The newest snapshot of it from the Mac, for a phone that can't draw its kind (`review-preview.ts`). */
  preview?: ReviewPreview;
  /**
   * A folder deliverable's paths to point at, relative to the folder (`checkFocusShape`): the tree opens expanded to
   * them and marks them. Only these travel; the apps list the folder themselves when they show it.
   */
  focus?: string[];
  /**
   * Why the link its agent gave was not published (`linkRefusalNote`), when one was given and refused: shown where the
   * deliverable would be. It used to say only "No deliverable link was published for this review.", which read as an
   * agent that never gave one. Absent when there was no link, or it was published.
   */
  linkRefused?: string;
  /**
   * The session folders that held its files (its link, its marks' images) when it was filed, where the folder the
   * session started in did not (review-roots.ts `rootsHolding`): where it was then, a folder it declared, its
   * repository. The phone's file access checks those files against these as well as the row's own folders, since where
   * a session is moves on and a filed deliverable must not go with it. Set by the daemon alone; the socket refuses it.
   */
  roots?: string[];
  /**
   * A `url` deliverable's picture as conch's Mac app drew it when it was published, with the review pane's sign-ins
   * (page-access.ts): the phone has none of the Mac's cookies, so it shows this first, as the Mac saw the page then, and
   * the live page a tap away. Only when the Mac drew the page itself, never a sign-in screen. A file in conch's capture
   * folder, kept while this deliverable is held and deleted with it (`SessionLedger`). Set by the daemon alone.
   */
  snapshot?: ReviewSnapshot;
  /**
   * What the login-wall check found when it was published (page-access.ts): `mac`, conch's review pane, and
   * `anonymous`, a device with none of its cookies, the phone. The Mac says "sign in here once" over a page that asked it
   * to; the phone says the live page needs sign-in. Set by the daemon alone.
   */
  access?: ReviewAccess;
}

/** What a deliverable keeps of its login-wall check: the two looks, without the words the agent was told. */
export interface ReviewAccess {
  mac: AccessState;
  anonymous: AccessState;
}

/**
 * Which artifact a held filing is a version of. One filed before artifacts existed is its
 * link's, else its own — the same fallback the apps group by (`DeliverableGroups`).
 */
export function artifactOf(review: Pick<SessionReview, "artifact" | "link" | "id">): string {
  return review.artifact ?? review.link ?? review.id;
}

/**
 * The version a new filing of `artifact` gets: one past the highest this session has filed of it,
 * what it still holds or what `filed` remembers (`PanelSessionState.versions`), not a count, so a
 * filing removed or dropped by the cap never has its number reused. A record from before versions
 * counts as its place among its artifact's filings.
 */
export function nextVersion(
  held: readonly Pick<SessionReview, "artifact" | "link" | "id" | "version">[],
  artifact: string,
  filed?: Readonly<Record<string, number>>,
): number {
  return 1 + held
    .filter((one) => artifactOf(one) === artifact)
    .reduce((top, one, index) => Math.max(top, one.version ?? index + 1), filed?.[artifact] ?? 0);
}

/**
 * `versions` with `reviews` counted in: the highest version filed of each artifact
 * (`PanelSessionState.versions`). Undefined only when there is nothing to remember.
 */
export function filedVersions(
  versions: Readonly<Record<string, number>> | undefined,
  reviews: readonly Pick<SessionReview, "artifact" | "link" | "id" | "version">[],
): Record<string, number> | undefined {
  const next = { ...versions };
  for (const one of reviews) {
    if (one.version !== undefined) next[artifactOf(one)] = Math.max(next[artifactOf(one)] ?? 0, one.version);
  }
  return Object.keys(next).length ? next : undefined;
}

/**
 * A deliverable as it is held: minted ONCE, at filing, with its identity, its kind, its
 * artifact and its version (`nextVersion`, counting on from `versions`). The same filing arriving
 * again (a replayed event) keeps the version it has.
 */
export function fileReview(
  sessionId: string,
  review: {
    summary: string;
    link?: string;
    scene?: ReviewScene;
    kind?: DeliverableKind;
    key?: string;
    focus?: string[];
    linkRefused?: string;
    roots?: string[];
    /** The agent is waiting on your yes (`review_to_front`'s `approval`), checked before it gets here. */
    approval?: { label?: string };
  },
  at: number,
  held: readonly SessionReview[] | undefined,
  versions?: Readonly<Record<string, number>>,
): SessionReview {
  const id = reviewIdentity(sessionId, { summary: review.summary, link: review.link, at });
  const facts = deliverableFacts(review);
  const version = held?.find((one) => one.id === id)?.version ?? nextVersion(held ?? [], facts.artifact, versions);
  return {
    summary: review.summary,
    ...(review.link ? { link: review.link } : {}),
    ...(review.scene ? { scene: review.scene } : {}),
    at,
    id,
    ...facts,
    version,
    ...(review.focus?.length ? { focus: [...review.focus] } : {}),
    ...(review.linkRefused && !review.link ? { linkRefused: review.linkRefused } : {}),
    ...(review.roots?.length ? { roots: [...review.roots] } : {}),
    ...(review.approval ? { asksApproval: true as const, ...(review.approval.label ? { approvalLabel: review.approval.label } : {}) } : {}),
  };
}

/**
 * Whether a row's deliverable is work waiting to be LOOKED at: the star, the
 * "to look at" count, the apps' Ready for you. A deliverable stays on a working
 * row (it is still the session's artifact) but a session that went back to work
 * is not waiting on you; and one you have looked at (`viewedAt`, on any device)
 * is not waiting on you either. It used to be held-and-not-working alone, so
 * looking changed nothing: the Mac's mark and pill stayed green and kept walking
 * through what the user had already opened.
 *
 * Any held deliverable nobody has looked at keeps the row ready, not only the
 * newest. Derived from `status` and `viewedAt` rather than published as a field,
 * so every app applies the same rule (`ReadyForYou` in ConchDesign) to old and
 * new daemons alike — an old daemon never publishes `viewedAt`, so there the
 * rule is the old one unchanged.
 *
 * One you approved (`approvedAt`) is done, so it is not waiting on you either:
 * 2026-10-05, the user's decision. Approving stamps `viewedAt` too, so this is
 * already true of everything this daemon approves; it is said here anyway so the
 * rule never depends on the two being written together.
 */
export function reviewReady(row: {
  status: SessionStatus | null;
  review?: { viewedAt?: number; approvedAt?: number };
  reviews?: readonly { viewedAt?: number; approvedAt?: number }[];
}): boolean {
  if (row.review === undefined || row.status === "working") return false;
  const held = row.reviews?.length ? row.reviews : [row.review];
  return held.some((one) => one.viewedAt === undefined && one.approvedAt === undefined);
}

/**
 * How long an approval can be taken back (`unapproveReview`): the Mac's ⌘Z and the lagoon's Undo toast. Past it, an
 * approval stands and its sea glass is kept. 2026-10-05, the user's decision. It is also how long the daemon holds the
 * `Approved: …` message before the agent is sent it (review-approval.ts), so an undo inside it reaches nobody.
 */
export const UNAPPROVE_WINDOW_MS = 10_000;

/**
 * Approve one held deliverable: `approvedAt` now, and `viewedAt` now too if nobody had looked at it (approving
 * something is looking at it). `undefined` when nothing changed, like `markReviewViewed`: an identity this session
 * doesn't hold changes nothing, and approving one already approved neither restamps it nor earns a second piece of
 * sea glass. That idempotence is the rule (2026-10-05, the user's decision), so a double click, the Mac and the lagoon
 * approving the same result, or a retried request, each count once.
 */
export function approveReview(
  held: readonly SessionReview[] | undefined,
  review: string,
  now: number,
): SessionReview[] | undefined {
  if (!held?.length) return undefined;
  const index = held.findIndex((one) => one.id === review);
  if (index < 0 || held[index]!.approvedAt !== undefined) return undefined;
  return held.map((one, at) => at === index ? { ...one, viewedAt: one.viewedAt ?? now, approvedAt: now } : one);
}

/** What taking an approval back did: the deliverables now, or why nothing changed. */
export type UnapproveResult =
  | { ok: true; held: SessionReview[] }
  /** `reason` is said to whoever asked, as the socket's refusal. `missing`: no such deliverable; `late`: past the window. */
  | { ok: false; why: "missing" | "not-approved" | "late"; reason: string };

/**
 * Take an approval back, within `UNAPPROVE_WINDOW_MS` of it: `approvedAt` goes, `viewedAt` stays (you did look). Past
 * the window it is refused in words, and the approval and its sea glass stand. One that isn't approved has nothing to
 * take back (`not-approved`), which the socket answers as an unchanged ack, not an error: a second ⌘Z is harmless.
 */
export function unapproveReview(
  held: readonly SessionReview[] | undefined,
  review: string,
  now: number,
): UnapproveResult {
  const index = held?.findIndex((one) => one.id === review) ?? -1;
  if (!held || index < 0) {
    return { ok: false, why: "missing", reason: `nothing to take back: no deliverable with id ${review}` };
  }
  const approvedAt = held[index]!.approvedAt;
  if (approvedAt === undefined) return { ok: false, why: "not-approved", reason: "nothing to take back: it isn't approved" };
  if (now - approvedAt > UNAPPROVE_WINDOW_MS) {
    const seconds = Math.round((now - approvedAt) / 1000);
    return {
      ok: false,
      why: "late",
      reason: `too late to take back: it was approved ${seconds} s ago, and an approval can only be undone within ${UNAPPROVE_WINDOW_MS / 1000} s`,
    };
  }
  return {
    ok: true,
    held: held.map((one, at) => {
      if (at !== index) return one;
      const { approvedAt: _taken, ...rest } = one;
      return rest;
    }),
  };
}

/**
 * Which review a session's next latched state should carry.
 *
 * A review outlives the event that happens to arrive after it. `review_to_front`
 * latches one, and moments later that same session's Stop hook lands a
 * review-less `turn-end` — and because the latch REPLACES the whole record, the
 * review was erased within a second of being filed. That was the only reason a
 * session could not surface its own finished work through the tool, even though
 * `requiredReviewSession` defaults `session` to the caller and refuses to name
 * anyone else; the plugin documented the `conch:review` marker as the
 * workaround for a tool that could not keep its own result.
 *
 * A review belongs to the finished deliverable, not to the last message about
 * the session, so it survives until the session starts a new turn — which is
 * also the only status the panel refuses to draw a review row in.
 */
/**
 * How many deliverables one session keeps.
 *
 * Measured, not guessed. Eight sessions each publishing this many — with a scene and a long
 * link on every one — is 34.6 KB, 53% of the 64 KiB control frame, which leaves room for
 * everything else a row carries. Eight each would be 67%, twelve 97%.
 *
 * The oldest fall off, superseded and lone ones first (`capReviews`), so an artifact's newest
 * two versions stay for the apps' before/after compare. `review` is always the newest, so
 * nothing that reads one deliverable is affected by this at all.
 */
export const MAX_SESSION_REVIEWS = 6;

/**
 * Every deliverable a session is still holding, oldest first.
 *
 * `carriedReview` answers "which ONE", and is unchanged — the row, the star and the pill all
 * still mean the newest. This answers "which ones", which is what a panel of tabs needs and
 * what the model could not say before: `incoming ?? prior?.review` kept exactly one, so a
 * session that filed three deliverables had destroyed two of them.
 *
 * Identity decides what is a second deliverable, not arrival: republishing the same one is
 * the same one. That is why #268 had to land first.
 */
export function carriedReviews(
  prior: readonly SessionReview[] | undefined,
  incoming: SessionReview | undefined,
): SessionReview[] | undefined {
  const kept = prior ?? [];
  if (!incoming) return kept.length ? [...kept] : undefined;
  const others = kept.filter((review) => review.id !== incoming.id);
  return capReviews([...others, incoming].sort((a, b) => a.at - b.at));
}

/**
 * Down to `MAX_SESSION_REVIEWS`, oldest first within each step, in this order:
 *
 * 1. A STALE version: one with two or more newer filings of its artifact held. Measured on
 *    2026-09-20, one session's six held deliverables were six filings of ONE link, so dropping
 *    the oldest filing threw away other artifacts while keeping five stale copies of one.
 * 2. An artifact held at ONE version, never the newest filing of all (the one just published).
 * 3. A PREVIOUS version: the one just behind its artifact's newest.
 *
 * Steps 2 and 3 are the 2026-10-03 change. The apps compare an artifact's newest version with
 * the one before it (a before/after, ConchDesign `VersionCompare`), and step 1 alone used to
 * drop that previous version as soon as the session filed six other things: an agent that
 * edited a photo, published the after, then published five more results had left nothing to
 * compare the after with. So the newest two of an artifact outlast a lone older artifact, and
 * a previous version goes only when every artifact held is a newest-and-previous pair, where
 * it keeps the artifact itself (its newest) rather than losing the whole thing. The total is
 * bounded exactly as before; only which filing goes changed. The newest filing of an artifact
 * never goes while an older one of it stays, so a tab never shows an old version as current.
 */
export function capReviews(held: readonly SessionReview[]): SessionReview[] {
  const next = [...held];
  while (next.length > MAX_SESSION_REVIEWS) next.splice(cappedIndex(next), 1);
  return next;
}

/** Which of `held` (oldest first, over the cap) goes next, by `capReviews`' three steps. */
function cappedIndex(held: readonly SessionReview[]): number {
  // How many newer filings of its artifact each one has: 0 is its newest, 1 the previous.
  const newer = held.map((one, index) =>
    held.filter((later, laterIndex) => laterIndex > index && artifactOf(later) === artifactOf(one)).length);
  const alone = (index: number) => held.every((other, at) => at === index || artifactOf(other) !== artifactOf(held[index]!));
  const stale = newer.findIndex((count) => count >= 2);
  if (stale >= 0) return stale;
  const single = held.findIndex((_, index) => index < held.length - 1 && alone(index));
  if (single >= 0) return single;
  // Every artifact is a pair (or the newest filing alone), so there is a previous version to drop.
  return Math.max(newer.findIndex((count) => count === 1), 0);
}

/**
 * Mark one held deliverable as looked at, or nothing if there was nothing to change.
 *
 * Here rather than in the daemon because the interesting parts are rules, not effects.
 * Marking one that is ALREADY marked must not restamp it — a second window opening the same
 * deliverable would otherwise make it look freshly read — and an identity this session does
 * not hold must change nothing at all, rather than marking whatever is nearest.
 *
 * With `path`, one of a folder's `focus` paths was opened: it is `seen` now, and the deliverable is looked at if it
 * wasn't. A path is restamped each time it is opened, unlike the deliverable: the Mac counts a file changed since it
 * was seen as unseen again, and opening it again is what makes it seen. A path that isn't in this filing's focus
 * changes nothing; nor does one opened within a second of the last time, so a pane drawn twice doesn't write twice.
 *
 * `undefined` means nothing changed, so the caller knows not to persist or republish.
 */
export function markReviewViewed(
  held: readonly SessionReview[] | undefined,
  review: string,
  now: number,
  path?: string,
): SessionReview[] | undefined {
  if (!held?.length) return undefined;
  const index = held.findIndex((one) => one.id === review);
  if (index < 0) return undefined;
  const one = held[index]!;
  if (path === undefined) {
    if (one.viewedAt !== undefined) return undefined;
    return held.map((each, at) => at === index ? { ...each, viewedAt: now } : each);
  }
  if (!one.focus?.includes(path)) return undefined;
  const last = one.seen?.[path];
  if (last !== undefined && now - last < 1_000 && one.viewedAt !== undefined) return undefined;
  const marked: SessionReview = { ...one, viewedAt: one.viewedAt ?? now, seen: { ...one.seen, [path]: now } };
  return held.map((each, at) => at === index ? marked : each);
}

/**
 * Put a snapshot on one held deliverable, in place of any before it. Like `markReviewViewed`, an
 * identity this session does not hold changes nothing (`undefined`), rather than the nearest.
 */
export function attachReviewPreview(
  held: readonly SessionReview[] | undefined,
  review: string,
  preview: ReviewPreview,
): SessionReview[] | undefined {
  if (!held?.some((one) => one.id === review)) return undefined;
  return held.map((one) => one.id === review ? { ...one, preview: { ...preview } } : one);
}

/**
 * Put what a login-wall check found on one held deliverable (page-access.ts): its access, and the Mac's picture when it
 * drew the page. Like `attachReviewPreview`, an identity this session does not hold changes nothing (`undefined`).
 */
export function attachReviewAccess(
  held: readonly SessionReview[] | undefined,
  review: string,
  found: { access: ReviewAccess; snapshot?: ReviewSnapshot },
): SessionReview[] | undefined {
  if (!held?.some((one) => one.id === review)) return undefined;
  return held.map((one) => {
    if (one.id !== review) return one;
    const { snapshot: _replaced, ...rest } = one;
    return { ...rest, access: { mac: found.access.mac, anonymous: found.access.anonymous }, ...(found.snapshot ? { snapshot: { ...found.snapshot } } : {}) };
  });
}

/**
 * Take deliverables off a session: one filing by its `review` id, or every filing of an
 * `artifact`. The user once had one removed by hand-editing reviews.json, because nothing
 * else could.
 *
 * Like `markReviewViewed`, `undefined` means nothing matched and nothing changed — an id this
 * session does not hold removes nothing rather than whatever is nearest. An empty array means
 * the session holds none now.
 */
export function removeReviews(
  held: readonly SessionReview[] | undefined,
  which: { review: string } | { artifact: string },
): SessionReview[] | undefined {
  const kept = (held ?? []).filter((one) => "review" in which ? one.id !== which.review : artifactOf(one) !== which.artifact);
  return held?.length && kept.length < held.length ? kept : undefined;
}

export function carriedReview(
  prior: { review?: SessionReview } | undefined,
  _status: SessionStatus,
  incoming: SessionReview | undefined,
): SessionReview | undefined {
  // An artifact outlives the turn that produced it. It used to be cleared the
  // moment the session went back to work, which meant REPLYING to the agent
  // that filed it destroyed the thing you were replying about — the user
  // asked where the artifact was, and it had been deleted by his own question.
  //
  // That also contradicted what conch tells agents, verbatim: "conch's apps
  // show ONE artifact per session beside the conversation... it stays there
  // until you send another." Only a newer artifact replaces it now, which is
  // what the contract always said and what `review_to_front` is for.
  //
  // The status rule was right about one thing and wrong about the other: a
  // session going back to work should stop ADVERTISING a finished deliverable
  // as the reason it needs you, and that lives in the row's status, not here.
  return incoming ?? prior?.review;
}

/**
 * Map Claude Code's registry `status` onto a panel state. The registry is the
 * authoritative source of "is this session working or waiting on me". Claude
 * Code writes exactly four values:
 *  - `idle` → the turn is done, ready for your next prompt (waiting)
 *  - `shell` → the turn is done too; a `run_in_background` Bash (a dev server,
 *    a watcher) is still running beside it. That command never finishes on its
 *    own, so reading it as working left rows "working" for hours (waiting)
 *  - `busy` → a turn is running, including while background subagents do (working)
 *  - `waiting` → a permission prompt, dialog or elicitation is open (needs)
 *  - anything else (unknown/future status) → null, i.e. defer to the latched value
 */
export function registryToPanel(status: string | undefined): SessionStatus | null {
  switch (status) {
    case "idle":
    case "shell":
      return "waiting";
    case "busy":
      return "working";
    case "waiting":
      return "needs";
    default:
      return null;
  }
}

/**
 * Reconcile a panel row from two signals — the latched hook event and the
 * registry status — by trusting whichever is NEWER. This is the core of BUG A
 * (a row reading waiting while its session was actually working):
 *
 *  - The registry updates on real state changes, so when a session resumes work
 *    WITHOUT firing UserPromptSubmit (auto-compaction continue, background-
 *    subagent auto-continue, /resume, steering input) its newer `busy` status
 *    overrides the stale "waiting" latch.
 *  - A just-received latch (e.g. "working" the instant you submit) is newer than
 *    the last registry snapshot, so it wins — no "waiting" flicker before the
 *    registry catches up.
 *
 * A "needs" (permission prompt) therefore shows while it's the newest signal and
 * auto-clears the moment a newer event or status change lands. Ties go to the
 * latch (an event we were explicitly handed). With neither signal, null → dim idle.
 *
 * Hook-originated latches carry their event time, so LIFO queue handling cannot
 * make an older state appear newer than either a later hook or registry update.
 *
 * One exception to newest-wins: Claude Code rewrites its registry only when the
 * status CHANGES, so a correct, stable `busy` keeps an old timestamp and a
 * mistaken newer latch (a Stop while the session is still busy) would beat it
 * forever. Once a latch is `LATCH_GRACE_MS` old, a disagreeing registry status
 * wins outright, whatever the latch says.
 */
export function reconcileStatus(
  session: Pick<SessionInfo, "status" | "statusUpdatedAt" | "backend" | "parentSessionId" | "parked">,
  latched: LatchedState | undefined,
  now: number,
): SessionStatus | null {
  return reconcilePanelState(session, latched, now)?.status ?? null;
}

/**
 * How long a latch that disagrees with Claude Code's registry stands before the
 * registry corrects it. A hook and Claude's own registry write for the same
 * transition land milliseconds apart (Claude writes after a blocking hook
 * returns), so this only has to let a just-latched event show before that write
 * lands. 5 s covers the gap with room to spare and still clears a wrong latch
 * before anyone acts on it.
 */
export const LATCH_GRACE_MS = 5_000;

function reconcilePanelState(
  session: Pick<SessionInfo, "status" | "statusUpdatedAt" | "backend" | "parentSessionId" | "parked">,
  latched: LatchedState | undefined,
  now: number,
): { status: SessionStatus; at?: number } | null {
  // A parked job (parked-jobs.ts) is asking you something, and has no process to say anything newer: needs you,
  // since it parked, whatever a latch from when it last ran says. A live session's prose question reads `idle` and
  // shows as waiting ("needs vs waiting asks the same of you", below); a parked one is shown as needing you because
  // nothing else will ever announce it, and the apps draw a needs row's question under its name.
  if (session.parked) return { status: "needs", at: session.parked.since };
  const reg = registryToPanel(session.status);
  const regAt = session.statusUpdatedAt ?? 0;
  // Past the grace, Claude Code's registry corrects any disagreeing latch, a
  // needs included (an idle_prompt question reads `idle` there, and needs vs
  // waiting asks the same of you). Never a Stop that saw live background
  // agents. Only Claude Code's own registry is authoritative: a Codex row's
  // status is written by conch's hook with the latch's own timestamp or guessed
  // from thread activity, and a subagent row's `busy` is conch's, not Claude's.
  const registryCorrects = latched !== undefined
    && latched.status !== reg
    && !latched.backgroundWork
    && session.backend !== "codex"
    && !session.parentSessionId
    && now - latched.at > LATCH_GRACE_MS;
  if (latched && latched.at >= regAt && !registryCorrects) return latched;
  if (reg) {
    return {
      status: reg,
      ...(session.statusUpdatedAt !== undefined ? { at: session.statusUpdatedAt } : {}),
    };
  }
  return latched ?? null;
}

/**
 * Sort order: what needs you first, then waiting, then working. A deliverable is
 * an attribute of a waiting row, so its ✓ never changes the natural order.
 */
export const STATUS_RANK: Record<SessionStatus, number> = {
  needs: 1,
  waiting: 2,
  working: 3,
};
