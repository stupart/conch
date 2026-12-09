import { sendCodexAppMessage } from "./codex-app-delivery.ts";
import { claudeAccountQuestionShown } from "./claude-limit-menu.ts";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Config } from "./config.ts";
import type { TurnEvent } from "./hook.ts";
import { presentedTo, type AudioHolder } from "./audio-holder.ts";
import { voiceFor } from "./speak.ts";
import type { SpeechManager } from "./speech-manager.ts";
import { createRecordOperation, emitRecordObservation, reviewPublicationObservation, type RecordObservationScope, type RecordObserver } from "./records-receipts.ts";
import * as listen from "./listen.ts";
import type { ListenHooks, RuntimeDictationSession } from "./listen.ts";
import type { RecorderHandle } from "./dictation-controller.ts";
import * as inject from "./inject.ts";
import {
  APPROVAL_KEYBOARD,
  APPROVAL_NO_ALWAYS,
  APPROVAL_KEYS,
  APPROVAL_REASK,
  approvalAnnounce,
  approvalDetail,
  classifyApprovalAnswer,
  pendingApproval,
  type PendingApproval,
} from "./approval.ts";
import { adapterFor, adapterForTranscript, inputBoxHoldsWords, transcriptFormatFor } from "./agent-adapter.ts";
import { claudeTranscriptSince, codexTurnStartedSince } from "./delivery-evidence.ts";
import { voiceUnconfirmed, type SendOrigin } from "./chief-inbox.ts";
import { injectProviderCommand as providerCommand, isProviderCommandLine } from "./provider-rename.ts";
import { classifyReadingGap, parseNameAddress, wordOverlapRatio } from "./commands.ts";
import { checkReviewLink, linkRefusalNote, markImagesRefusal, resolveReviewFocus, lastAssistantText, splitSentences, stripMarkdown, countCoveredSentences, userRespondedSince, transcriptMark, promptSince, type ReviewScene } from "./snippet.ts";
import {
  lastAssistantReply,
  latestAnswerableQuestion,
  pendingQuestion,
  readConversationTail,
  withSharedNote,
  type Conversation,
  textQuestionAnswers,
  type AgentQuestion,
  type QuestionAnswer,
  type WindowIdentity,
} from "./conversation.ts";
import { isWindowKey, parseWindowKey } from "./window-key.ts";
import { artifactKey, deliverableFacts, folderRefusal } from "./deliverables.ts";
import { discardStoredCopy, storeTempDeliverable, type StoredDeliverable } from "./deliverable-store.ts";
import { refusedVerdict, type ReviewVerdict } from "./review-verdict.ts";
import { checkApprovalRequest } from "./review-approval.ts";
import type { AudioSurface } from "./surfaces.ts";
import { reviewLinkScope, rootsHolding, type LinkScope } from "./review-roots.ts";
import { deadTarget, type DeadTarget } from "./dead-target.ts";
import { clipboardFallbackError } from "./app-errors.ts";
import { recordTelemetry } from "./telemetry.ts";
import { askClaude, type AskClaude } from "./model.ts";
import { routeVoicePrompt } from "./voice-qa.ts";
import {
  clearReadingProgress,
  getLiveState,
  publishDictation,
  setMicLevel,
  setReadingProgress,
  setState,
  setTranscriptPrefix,
  type ConchState,
} from "./status.ts";
import { findSessionBySpokenName, findTranscript, sessionLabel, type SessionInfo } from "./sessions.ts";
import { eventTimestamp, refreshTurnIdentity, type SessionLedger } from "./session-ledger.ts";
import type { EventQueue } from "./event-queue.ts";
import { sessionHasLiveBackgroundWork } from "./agent-activity.ts";
import { carriedReview, carriedReviews, fileReview, filedVersions, latestLatchedState, nextVersion, type SessionReview, type SessionStatus } from "./panel.ts";
import { gateTurnForControls } from "./instant-controls.ts";
import {
  emitRecorderTrace,
  emitRecorderTraces,
  createRecorderParent,
  updateRecorderTrace,
} from "./diagnostics.ts";
import {
  DictationReducer,
  classifySpokenChoice,
  classifySpokenChoices,
  type DictationActionReadyEffect,
  type DictationReducerEffect,
  type ExternalDictationAction,
} from "./dictation-reducer.ts";
import { assertNormalMicClosed as assertAudioGate } from "./audio-gate.ts";
import {
  createManualReplyListenGuard,
  interruptForManualReply,
  manualReplyListenBaseline,
  ManualReplyInterrupt,
  watchManualReplyDuringSpeech,
  type ManualReplyListenGuard,
  type ReplyCursor,
} from "./manual-reply.ts";
import type { PauseController } from "./pause-controller.ts";

/**
 * The voice loop: wake → speak → listen → deliver (cut four of the daemon
 * split, see docs/architecture.md).
 *
 * Everything that makes sound, opens the mic or types into a session for a
 * turn lives here, closing over its own state instead of `runDaemon`'s. The
 * daemon keeps intake (`enqueue`), the audio lease and holder, the phone
 * speech latch, the one window-raise door, device commands and shutdown, and
 * hands the loop what it needs as `VoiceLoopDeps`. This module must never
 * import `daemon.ts`; the daemon re-exports the helpers below.
 *
 * The mic must never open while TTS is speaking: every capture start sits
 * behind `reserveNormalMic()` → `speech.quiescent()`, and the speech manager's
 * gate asks `capturing()` — the same answer the stop contract uses. Setup's
 * microphone check (setup.ts) holds the mic through the same gate
 * (`holdMic`).
 */

/**
 * How the log quotes something a person said: enough to see why it was
 * classified as it was ("stop", "yes", an echo of the reading), never the
 * prose. Text that is delivered is logged by length alone.
 */
const SPOKEN_PREVIEW_CHARS = 24;

/** How long a Return gets to clear the input box before the box is read. */
const INPUT_BOX_SETTLE_MS = 600;

/** How many times a command's input box is read before conch says the line is still in it: 1.8 s at most. */
const COMMAND_BOX_LOOKS = 3;

/** How long Claude Code gets to record a picker's answers after the last key; under 3 s measured. */
const ANSWER_RECORD_WAIT_MS = 5_000;
const ANSWER_RECORD_POLL_MS = 300;

function transcriptSize(path: string): number {
  try { return statSync(path).size; } catch { return 0; }
}

/** Whether a record written since byte `from` carries a picker's answers (`toolUseResult.answers`). */
async function answersSince(path: string, from: number): Promise<boolean> {
  let text: string;
  try { text = await Bun.file(path).slice(from).text(); } catch { return false; }
  return text.split("\n").some((line) => {
    if (!line.includes('"answers"')) return false;
    try {
      const answers = JSON.parse(line)?.toolUseResult?.answers;
      return !!answers && typeof answers === "object";
    } catch { return false; }
  });
}
function spokenPreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= SPOKEN_PREVIEW_CHARS) return JSON.stringify(flat);
  return `${JSON.stringify(flat.slice(0, SPOKEN_PREVIEW_CHARS))}… (${flat.length} chars)`;
}

export type AudioSink = "mac" | "phone";

/** Sink-aware reservation seam, exported so the post-await race stays tested. */
export async function reserveNormalMicForSink(options: {
  sink(): AudioSink;
  /** C9b Cut B: false while another Mac holds this daemon's audio. Re-checked after the await, like the sink. */
  voicedHere?(): boolean;
  shuttingDown(): boolean;
  setReserved(value: boolean): void;
  quiescent(): Promise<void>;
}): Promise<boolean> {
  const here = (): boolean => options.sink() === "mac" && (options.voicedHere?.() ?? true);
  if (!here()) return false;
  options.setReserved(true);
  await options.quiescent();
  if (!options.shuttingDown() && here()) return true;
  options.setReserved(false);
  return false;
}

/** Only a genuine turn end, or an explicitly opted-in reclassified Stop, owns audio. */
export function shouldHandleTurnAudibly(
  event: Pick<TurnEvent, "type" | "backgroundWork" | "approval">,
  workingMic: boolean,
): boolean {
  return event.type === "turn-end"
    || (event.type === "working" && event.backgroundWork === true && workingMic)
    // A permission dialog with a voice is an announced turn: same gates, same holds (B5).
    || (event.type === "needs-you" && event.approval !== undefined);
}

/**
 * A daemon-time background-work check may learn more than the hook-time scan.
 * Mutate the queued object itself: ordering and manual-mode replay both
 * retain this exact reference.
 */
export function downgradeTurnWithLiveBackgroundWork(
  event: TurnEvent,
  hasLiveWork: boolean,
): TurnEvent {
  if (event.type === "turn-end" && hasLiveWork && !event.review) {
    event.type = "working";
    event.backgroundWork = true;
  }
  return event;
}

/** Resolve a wake without carrying a prior turn's read-aloud discriminator forward. */
export function resolveWakeTarget(wake: TurnEvent, lastTurn: TurnEvent | null): TurnEvent | null {
  const target = wake.sessionId ? wake : lastTurn;
  if (!target) return null;
  // Intent belongs to the REQUEST, not to whichever session it resolves to.
  // A bare wake resolves to the last session that spoke, and that remembered
  // event knows nothing about the button just pressed — so asking for the
  // composer and being answered into the session is exactly the confusion
  // this whole change exists to remove.
  return {
    ...target,
    type: "wake",
    ...(wake.compose ? { compose: true as const } : {}),
  };
}

/** Wake/adopted exchanges listen first; ordinary turns read the remaining response first. */
export function startsConversationByListening(event: Pick<TurnEvent, "type">, announcedCapture = false): boolean {
  return event.type === "wake" || announcedCapture;
}

/** Ordinals are safe to rewrite only while the transcript still contains an unanswered option row. */
export function choiceReplyForConversation(heard: string, conversation: Conversation): string {
  const question = latestAnswerableQuestion(conversation);
  if (!question) return heard;
  if (question.multiSelect) {
    const selected = classifySpokenChoices(heard, question.options);
    if (!selected) return heard;
    return question.options
      .filter((_, index) => selected.has(index))
      .map((option) => option.label)
      .join(", ");
  }
  const selected = classifySpokenChoice(heard, question.options);
  return selected === null ? heard : question.options[selected]!.label;
}

export type NameAddressRoute = {
  kind: "deliver";
  event: TurnEvent;
  text: string;
  addressed?: { name: string; label: string };
};

export interface NameAddressRouteOptions {
  findSession?: (claudeDir: string, name: string) => Promise<SessionInfo | null>;
  labelFor?: (session: SessionInfo, cwd: string | undefined) => string;
  transcriptFor?: (claudeDir: string, sessionId: string) => string | undefined;
}

/** Resolve a raw spoken address without mutating the event held by daemon state. */
export async function resolveNameAddressRoute(
  claudeDir: string,
  event: TurnEvent,
  text: string,
  options: NameAddressRouteOptions = {},
): Promise<NameAddressRoute> {
  const findSession = options.findSession ?? findSessionBySpokenName;
  const labelFor = options.labelFor ?? sessionLabel;
  const transcriptFor = options.transcriptFor ?? findTranscript;

  for (const candidate of parseNameAddress(text)) {
    let session: SessionInfo | null;
    try {
      session = await findSession(claudeDir, candidate.name);
    } catch {
      continue;
    }
    if (!session) continue;
    if (!candidate.rest) continue;

    const label = labelFor(session, session.cwd);
    const transcriptPath = transcriptFor(claudeDir, session.sessionId);
    const addressed = { name: candidate.name, label };

    return {
      kind: "deliver",
      addressed,
      event: event.sessionId === session.sessionId
        ? event
        : {
          ...event,
          sessionId: session.sessionId,
          label,
          cwd: session.cwd,
          pid: session.pid,
          transcriptPath,
        },
      text: candidate.rest,
    };
  }

  return { kind: "deliver", event, text };
}

/**
 * Wire listen-phase state and live partials into the status renderer.
 *
 * The prefix provider is conversation-scoped. Reading it at render events keeps
 * the theater transcript aligned with the reducer's accepted buffer instead of
 * guessing which final transcriptions will survive command reduction.
 */
export function listenHooks(
  label: string,
  transcriptPrefix?: () => string,
  status: {
    setState(state: ConchState, label?: string, partial?: string): void;
    setTranscriptPrefix(prefix: string): void;
    setMicLevel?(level: number): void;
  } = { setState, setTranscriptPrefix, setMicLevel },
  /** Called the first time the recorder actually arms — the honest "you can talk now". */
  onArmed?: () => void,
): ListenHooks & { settle(): void } {
  const refreshTranscriptPrefix = (): void => {
    if (transcriptPrefix) status.setTranscriptPrefix(transcriptPrefix());
  };
  // The words of a capture that has ended but is still being transcribed: its
  // last live partial, kept on screen until its transcript joins the committed
  // prefix (`settle`). The next recorder arms before that, and clearing the
  // partial there made the sentence just said vanish from the composer until
  // the speaker talked again — beside "Transcribing…", the look of a mic that
  // had stopped (2026-11-11: the user asked that a capture stop ending and
  // transcribing mid-speech).
  let current = "";
  let ending = "";
  let shown: ConchState = "listening";
  const show = (state: ConchState, partial: string): void => {
    shown = state;
    status.setState(state, label, ending && partial ? `${ending} ${partial}` : ending || partial);
  };
  const ended = (): void => {
    if (!current) return;
    ending = ending ? `${ending} ${current}` : current;
    current = "";
  };
  // A newly-created conversation may adopt an already-open barge recorder, in
  // which case no initial "armed" transition fires. Reset eagerly so that path
  // cannot publish another turn's committed prefix.
  refreshTranscriptPrefix();
  return {
    onState: (state) => {
      // Refresh before the visible state transition: setState intentionally
      // preserves the prefix, so theater never paints a stale one in between.
      refreshTranscriptPrefix();
      if (state === "armed") {
        // A recorder arms when the one before it has ended.
        ended();
        onArmed?.();
        show("listening", "");
      }
      else if (state === "capturing") show("recording", "");
      else {
        ended();
        show("transcribing", "");
      }
    },
    onPartial: (text) => {
      // Footer remains the current capture only; theater separately reads the
      // authoritative committed prefix installed immediately afterward.
      current = text;
      show("recording", text);
      refreshTranscriptPrefix();
    },
    onLevel: (level) => status.setMicLevel?.(level),
    settle: () => {
      if (!ending) return;
      ending = "";
      // The prefix first: in the same tick, the apps see one change, not a gap.
      refreshTranscriptPrefix();
      show(shown, current);
    },
  };
}

/**
 * A session's last reply, for showing or saying. A window of a shared
 * session reads its own branch through the conversation loader, with its
 * registry entry (A8) — the file-level reader returns whichever window wrote
 * last. Anything else keeps the cached reader it always used. `shared` is
 * the loader's word that the branch could not be told apart, so the whole
 * file came back: the TUI preview and the voice say so, as the apps do.
 */
export async function lastReplyFor(
  path: string,
  sessionId: string,
  window: SessionInfo | undefined,
): Promise<{ text: string; shared: boolean }> {
  if (!isWindowKey(sessionId)) return { text: await lastAssistantText(path), shared: false };
  const conversation = await readConversationTail(path, sessionId, transcriptFormatFor(path), {
    window,
  });
  return { text: lastAssistantReply(conversation), shared: conversation.shared === true };
}

/**
 * How long the Mac must have had no keyboard or mouse before another session's message (`conch message`) may bring a
 * Terminal window to the front to be typed. The user's own sends raise it at once, since he asked; an agent's would
 * take the front from whatever he is doing, so a session conch can only reach that way is refused while he is at the
 * Mac.
 */
export const PEER_RAISE_IDLE_SECS = 60;

/** Seconds since the user last touched keyboard or mouse (macOS HID idle time). */
/** Seconds since the last keyboard/mouse/trackpad event, or `null` if the HID probe
 *  couldn't be read — callers must fail SAFE (don't gate / don't auto-silence) on null. */
export async function idleSeconds(): Promise<number | null> {
  try {
    const proc = Bun.spawn(["ioreg", "-c", "IOHIDSystem"], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const m = out.match(/HIDIdleTime"?\s*=\s*(\d+)/);
    return m ? Number(m[1]) / 1e9 : null;
  } catch {
    return null;
  }
}

const CUE_SOUND = {
  open: "/System/Library/Sounds/Tink.aiff", // mic opened, start talking
  close: "/System/Library/Sounds/Bottle.aiff", // window closed on silence
  sent: "/System/Library/Sounds/Pop.aiff", // dictation submitted
};

/**
 * What conch says aloud when macOS stopped a send for want of a permission: the one it lacks, and where to turn it on.
 * The apps show the same cause (`ConchSendFailure`), with the button that opens the place.
 */
export const PERMISSION_LINES: Readonly<Record<string, string>> = {
  "automation-permission-denied": "macOS is blocking conch from controlling Terminal. Turn conch on under Privacy and Security, Automation.",
  "accessibility-permission-denied": "macOS is blocking conch from typing into Terminal. Turn conch on under Privacy and Security, Accessibility.",
};

/**
 * A delivered send's receipt code when the words went to a session Claude Code started for them from the viewer
 * they were typed into, not to the conversation addressed: delivered, and the code keeps where.
 */
export const NEW_SESSION_CODE = "prompt-new-session";

export interface VoiceLoopDeps {
  observeRecords?: RecordObserver;
  /** A new deliverable version was actually filed, including a legacy conch:review marker. */
  reviewFiled?(filing: SessionReview): void;
  cfg: Config;
  sleep?: (ms: number) => Promise<void>;
  log(message: string): void;
  /** Carries `lastTurn`, which both the loop and the daemon write. */
  ledger: SessionLedger;
  pause: PauseController;
  queue: Pick<EventQueue, "consumeCancellation" | "busy" | "exclusive" | "pending" | "active" | "removePending">;
  speech: SpeechManager;
  /** Read-only here: the daemon owns the phone lease and the holder record. */
  audio: {
    lease: { readonly sink: AudioSink; isPhone(): boolean };
    holder: Pick<AudioHolder, "holder" | "isLocal">;
  };
  /** A modal or a meeting holds quiet. */
  quietOverrideBlocked(): boolean;
  /** The registry entry the dashboard last committed for this session or window. */
  window(sessionId: string): SessionInfo | undefined;
  /** Claude Code's registry status for a session, read now rather than from the last snapshot. */
  freshStatus?(sessionId: string): Promise<string | undefined>;
  /**
   * The folder a session is in now, from its own transcript (`transcriptFolder`), never from what an event
   * claims. Optional so a test that doesn't give it reads no transcript: a link is then checked against the
   * folders the registry knows alone.
   */
  sessionFolder?(sessionId: string): Promise<string | undefined>;
  /** The registry check: true when a complete snapshot says the session exited. */
  sessionGone(sessionId: string): Promise<boolean>;
  /**
   * Whether this session's agent reported submitting these words at or after `since` (epoch ms): its
   * `UserPromptSubmit` hook's fingerprint (`delivery-evidence.ts`). Given `pid`, the process the words were
   * typed at, a report from any session in that same process counts too: a process that started a new
   * conversation reports the words under the new id. Optional so a test that doesn't give it keeps the rule
   * it was written to: a send with no transcript to watch is trusted on its keystrokes.
   */
  promptSubmitted?(sessionId: string, since: number, words: string, pid?: number): boolean;
  /**
   * Told of every prompt just before its words are typed into a session, with whose they are (chief-inbox.ts
   * `SendOrigin`): what lets the daemon tell its own typing into the chief of staff from the user's keyboard.
   */
  typed?(sessionId: string, words: string, origin: SendOrigin, unconfirmed?: boolean): void;
  /**
   * Whether a chief notice (chief-notify.ts) may be typed now: right before its first key (`box`: its input box is read
   * again, and must be empty, so the notice never joins a message the user has started), and between keys, where the
   * box holds the notice itself and only the session's state is asked.
   */
  chiefNoticeReady?(sessionId: string, box: boolean): boolean | Promise<boolean>;
  /**
   * A session whose prompts are kept as the user's exact words (the chief of staff's, chief-inbox.ts): what he said is
   * typed as he said it, and "the first one" is not swapped for the label of an option an agent wrote.
   */
  verbatim?(sessionId: string): boolean;
  /**
   * Whether a speaker is playing now, or null when that can't be read (mic-claim.ts `readOtherOutputRunning`). Asked
   * while the mic listens, never while conch itself speaks: what was heard over other sound is marked unconfirmed
   * (chief-inbox.ts `voiceUnconfirmed`). Absent, nothing is asked and nothing is marked.
   */
  otherOutput?(): boolean | null;
  /**
   * Every session whose hook reported these words at or after `since`, the latest first
   * (`PromptSubmissions.reportedBy`). Optional, with `liveSessionIds`: without both, only the session
   * addressed and its own process confirm a send.
   */
  promptSubmittedBy?(since: number, words: string): string[];
  /** The sessions the panel shows as live rows now: what a send already knew of when it began. */
  liveSessionIds?(): Iterable<string>;
  /**
   * Where a session's transcript is now, looked up again. Claude Code writes a new session's file only with
   * its first prompt, so a send to a session that had none yet finds it here, afterwards.
   */
  transcriptFor?(sessionId: string): string | undefined;
  /**
   * The conversation a Claude Code process holds now, from its own registry file, read fresh
   * (`processConversation`). Optional: without it, a send watches only the session it addressed.
   */
  processConversation?(pid: number): Promise<{ sessionId: string; parkedJobId?: string } | undefined>;
  /**
   * A background agent Claude Code stopped while it waits on you (parked-jobs.ts) has nothing to type into until it is
   * attached. Called before words go to a session: the event re-routed to the window brought up for it when its row is
   * parked, the event as it was when not; throws, with a sentence the apps show, when it couldn't be brought back.
   * Optional so a test that doesn't give it never attaches anything. `windowless`: a background job running with no
   * window is given a hidden one too (another session's message, which has no composer to fall back on).
   */
  bringBackParked?(event: TurnEvent, options?: { windowless?: boolean }): Promise<TurnEvent>;
  render(): void;
  // Property signatures, not methods, for these two: the exact-site guards count their calls by name and open paren.
  presentElsewhere: (holder: string, text: string, voice: string, label: string, localSessionKey: string) => void;
  phoneLatch: { arm(text?: string): void; clear(): void };
  raiseWindow: (pid: number, why: string) => Promise<boolean>;
  reportError(operation: string, message: string, sessionId?: string, state?: Record<string, unknown>): void;
  /** Reload an idle-unloaded whisper-server under whatever plays before the mic opens. */
  prewarmEar(): void;
  /**
   * Whether macOS lets the daemon's keystrokes land (`src/accessibility.ts`), asked, never prompted for. Optional so a
   * test that doesn't give it never reads the real Mac's answer: a send is then judged by what inject reported alone.
   */
  accessibilityTrusted?: () => boolean | null;
  /** Pause, resume and an explicit speak, called after the loop's per-event reset. */
  control(event: TurnEvent): Promise<void>;
  hostedSend?: typeof sendCodexAppMessage;
  terminal?: {
    injectText: typeof inject.injectText;
    injectKey: typeof inject.injectKey;
    /** Optional so a test terminal without it can never reach real keys. */
    injectKeys?: typeof inject.injectKeys;
    injectProviderCommand: typeof providerCommand;
    toClipboard: typeof inject.toClipboard;
    /** Optional: a test terminal without it reads no screen, which is today's behaviour. */
    readSessionScreen?: typeof inject.readSessionScreen;
    /** Optional: a test terminal without it checks no target before typing (`dead-target.ts`). */
    deadTarget?: typeof deadTarget;
  };
  ear?: {
    createDictationSession: typeof listen.createDictationSession;
    listenGap: typeof listen.listenGap;
    armBargeRecorder: typeof listen.armBargeRecorder;
    killActiveRecorders: typeof listen.killActiveRecorders;
  };
}

export interface VoiceLoop {
  /**
   * An inject resolves true when submitted, "staged" when placed without Return, or a
   * `SendFailure` naming what stopped it — which is what the phone and the Mac app show.
   */
  handle(event: TurnEvent): Promise<boolean | "staged" | inject.SendFailure | void>;
  /**
   * File a `review-published` now and say what became of it (review-verdict.ts). Its later turn
   * through `handle` only announces it. The daemon's door for publications, off the speech queue.
   */
  filePublication(event: TurnEvent): Promise<ReviewVerdict>;
  /** `askedBy`: the session whose `conch agent speak` this is (`TurnEvent.askedBy`); its close stops the line. */
  speak(speechCfg: Config, text: string, label?: string, volunteered?: boolean, sessionId?: string, askedBy?: string): Promise<void>;
  speakBlocker(volunteered: boolean): "voice-off" | "mic-open" | "manual" | null;
  /** Exactly the mic gate, a held mic included — never just `micOpen` (see the stop contract in control-server.ts). */
  capturing(): boolean;
  /**
   * Setup's microphone check (setup.ts): the mic held as an open dictation
   * holds it, or why not. Released once its recorder is gone; a Stop meanwhile
   * calls `stopRecorder`. `label` is what the open mic shows as.
   */
  holdMic(quietWithinMs: number, stopRecorder: () => void, label: string): Promise<{ release(): void } | { refused: string }>;
  /**
   * Why a request is turned away at the door rather than queued, or null. A
   * dictation asked for while the mic is held would wait behind it and open a
   * second mic minutes later, long after it was wanted.
   */
  refusal(event: TurnEvent): string | null;
  /** The permission prompt this session is showing, for the published row. */
  pendingApprovalFor(sessionId: string, transcriptPath: string | undefined): PendingApproval | null;
  /** The questions a picker on screen is asking, from the hook, while it is open. */
  heldQuestionFor(sessionId: string): { id: string; questions: AgentQuestion[] } | null;
  /**
   * An agent closed this session, which it started, and its row is gone: nothing it has still to say is said, now or
   * later, until it runs again (`ledger.agentClosedSessionIds`). Its exchange stops without being parked for replay, and
   * what was held of it is dropped. Its replies still queued are still filed: a `conch:review` in one is a published
   * result, kept under the session as any deliverable is. A worker's last reply was for the agent that started it,
   * which has read it.
   */
  closeWorker(session: Readonly<{ sessionId: string; label: string }>): void;
  /**
   * An agent is about to close this session: file the `conch:review` of each reply of its still in the queue now,
   * while the session is listed, before its process ends. Once a Claude session's process has ended its registry file
   * is gone, and a reply the queue reached then would find the session gone and be forgotten unfiled. Each is still
   * said as usual should the close not happen; `closeWorker` takes them out once it does.
   */
  fileQueuedReplies(sessionId: string): Promise<void>;
  /**
   * Let go of each closed session (`closeWorker`) that is no longer dismissed (`stillDismissed`): restored, or forgotten
   * once it is gone from the registry. Not while the queue holds anything of it, which the id still turns away.
   */
  releaseClosedWorkers(stillDismissed: ReadonlySet<string>): void;
  /** Space: the guaranteed stop. Drains and submits whatever was already captured. */
  stop(src: string): void;
  consumeStop(): boolean;
  /** Synchronous, never awaits: a device transfer cancels, flips and acks in one tick (F5). */
  closeMic(reason: string): void;
  /** Seal the loop for shutdown; resolves when the open dictation, if any, has drained. */
  close(): Promise<void> | undefined;
  current(): {
    reciting: TurnEvent | null;
    handling: TurnEvent | null;
    handlingPauseGeneration: number | null;
    dictation: RuntimeDictationSession | null;
  };
}

export function createVoiceLoop(deps: VoiceLoopDeps): VoiceLoop {
  const { cfg, log, ledger, pause, speech, presentElsewhere, raiseWindow, sessionGone, prewarmEar, control } = deps;
  const recordScope = (sessionId: string, transcriptPath?: string): Omit<RecordObservationScope, "actionId"> => {
    const target = deps.window(sessionId);
    return {
      sessionId,
      ...(target ? { provider: target.backend ?? "claude", nativeId: target.agentSessionId ?? target.sessionId } : {}),
      ...(transcriptPath ?? target?.transcriptPath ? { transcriptPath: transcriptPath ?? target?.transcriptPath } : {}),
    };
  };
  const eventQueue = deps.queue;
  const audioLease = deps.audio.lease;
  const audioHolder = deps.audio.holder;
  const explicitQuietOverrideBlocked = deps.quietOverrideBlocked;
  const renderSessionPanel = deps.render;
  const recordDaemonError = deps.reportError;
  const armPhoneSpeechLatch = (text: string): void => deps.phoneLatch.arm(text);
  const clearPhoneSpeechLatch = (): void => deps.phoneLatch.clear();
  const {
    injectedAt,
    pending,
    sessionStates,
    eventOrder,
    pausedSessionIds,
    resumedSessionIds,
    dismissedSessionIds,
    sessionHeldTurns,
    dismissedHeldTurns,
    agentClosedSessionIds,
  } = ledger;
  // The moved bodies call these by name; tests swap in terminals and ears that touch nothing.
  const { injectText, injectKey, injectProviderCommand, toClipboard } = deps.terminal ?? {
    injectText: inject.injectText,
    injectKey: inject.injectKey,
    injectProviderCommand: providerCommand,
    toClipboard: inject.toClipboard,
  };
  const injectKeys = deps.terminal ? deps.terminal.injectKeys : inject.injectKeys;
  const readSessionScreen = deps.terminal ? deps.terminal.readSessionScreen : inject.readSessionScreen;
  const findDeadTarget = deps.terminal ? deps.terminal.deadTarget : deadTarget;
  const { createDictationSession, listenGap, armBargeRecorder, killActiveRecorders } = deps.ear ?? listen;
  // A window of a shared transcript counts only its own branch's prompts (A8).
  // With no registry entry it gets `{}`, which attributes nothing: unknown.
  const sharedWindow = (sessionId: string): WindowIdentity | undefined =>
    isWindowKey(sessionId) ? deps.window(sessionId) ?? {} : undefined;
  const replyCursor = (event: Pick<TurnEvent, "sessionId" | "transcriptPath" | "mark">): ReplyCursor => ({
    transcriptPath: event.transcriptPath,
    mark: event.mark,
    window: sharedWindow(event.sessionId),
  });
  // Read cfg.haikuTimeoutSecs at call time — the config socket mutates cfg in
  // place for live settings, so a fresh read here honors `conch set haiku-timeout`
  // without a daemon restart.
  const askHaiku: AskClaude = (prompt, opts) =>
    askClaude(prompt, { timeoutMs: cfg.haikuTimeoutSecs * 1000, ...opts });
  const resetConversationTranscriptPrefix = (): void => setTranscriptPrefix("");
  const resetReadingProgress = (): void => clearReadingProgress();
  const updateReadingProgress = (text: string, spokenChars: number): void => {
    setReadingProgress(text, spokenChars);
  };
  let stopKey = false; // spacebar pressed while reciting — the guaranteed interrupt
  let micOpen = false; // true while a dictation/permission listen is in flight — spacebar closes it
  // Whether a speaker played while the mic was open for this event, asked from the moment it opens. A speaker heard
  // while conch's own cue was still in it counts like any other: the cue may have hidden another sound, and conch
  // can't say it didn't. Not knowing is only when the speaker couldn't be read at all.
  const heard = { other: false, quiet: false, unread: false };
  const otherHeard = (): boolean | null => (heard.other ? true : heard.unread || !heard.quiet ? null : false);
  if (deps.otherOutput) {
    const timer = setInterval(() => {
      if (!micOpen) return;
      let playing: boolean | null = null;
      try { playing = deps.otherOutput!(); } catch {}
      if (playing === true) heard.other = true;
      else if (playing === false) heard.quiet = true;
      else heard.unread = true;
    }, 200);
    (timer as { unref?: () => void }).unref?.();
  }
  /** Whose a mic transcript is, and whether it is left unconfirmed: an agent's wake is not the user speaking to it. */
  const heardBy = (event: TurnEvent): { origin: SendOrigin; unconfirmed?: true } => {
    if (event.origin === "agent") return { origin: "agent-wake" };
    const unconfirmed = deps.otherOutput !== undefined
      && voiceUnconfirmed({ openedBy: event.type === "wake" && event.origin === "user" ? "user" : "auto", otherOutput: otherHeard() });
    return { origin: "mic", ...(unconfirmed ? { unconfirmed: true as const } : {}) };
  };
  let micRequestedAt: number | null = null; // set when a wake is accepted, cleared when the mic opens
  let activeDictation: {
    session: RuntimeDictationSession;
    requestExternal(action: ExternalDictationAction, barrierReason?: string): void;
    done: Promise<void>;
  } | null = null;
  let shuttingDown = false; // set by close(): no fresh mic, no fresh speech past shutdown
  let normalMicReserved = false;
  let bargeHandoffOpen = false;
  let heldMic: string | null = null; // what holds the mic (holdMic): setup's microphone check
  let stopHeldMic: (() => void) | null = null; // its recorder's stop: a Stop closes that mic too
  // The turn currently being handled, used by PauseController's scoped edge.
  let recitingEvent: TurnEvent | null = null;
  let handlingEvent: TurnEvent | null = null;
  let handlingPauseGeneration: number | null = null;
  /** Replies an agent's close filed while they waited in the queue (`fileQueuedReplies`): not filed again. */
  const filedAtClose = new WeakSet<TurnEvent>();
  /** Lines a session asked for itself (`askedBy`), playing or waiting in the speech lane: its close stops them. */
  const askedSpeech = new Set<{ askedBy: string; cancel(): void }>();

  const normalMicOpen = (): boolean => Boolean(
    activeDictation?.session.micOpen || micOpen || normalMicReserved || bargeHandoffOpen || heldMic !== null
  );
  const assertNormalMicClosed = (operation: string): void => assertAudioGate(normalMicOpen, operation);

  const reserveNormalMic = async (): Promise<boolean> => {
    // The phone holding the voice means it holds the EAR too. Gating only the
    // announce path left the Mac's mic opening anyway: it transcribed the user
    // from across the room, tried to inject, failed to the clipboard, and lost
    // the words — while the phone was delivering the same sentence correctly.
    // Two open mics is not a degraded mode, it is a broken one.
    return reserveNormalMicForSink({
      sink: () => audioLease.sink,
      voicedHere: () => audioHolder.isLocal(),
      shuttingDown: () => shuttingDown,
      setReserved: (value) => { normalMicReserved = value; },
      quiescent: () => speech.quiescent(),
    });
  };

  /**
   * A held mic (setup's microphone check) is held the way an open dictation
   * holds it, not by a policy of its own. It takes the queue, so turns wait behind it exactly as
   * they wait behind a dictation, which runs inside the drain; it counts in
   * `normalMicOpen`, so `speak` holds its lines, the speech lane stays shut
   * and a stop sees a mic; and it reserves through the one reservation every
   * capture uses. Refused, with why, when the ear is elsewhere, a mic is
   * already open, or conch is still talking after `quietWithinMs` — a moment
   * for a line to finish, not a whole reply. Held, it shows as a dictation's
   * mic does ("recording"), and a Stop ends it through `stopRecorder`.
   */
  // `label` is what the open mic shows as: "Microphone check" for setup's (setup.ts).
  const holdMic = async (quietWithinMs: number, stopRecorder: () => void, label: string): Promise<{ release(): void } | { refused: string }> => {
    const elsewhere = (): string => (audioLease.isPhone() ? "the phone has the audio" : "another Mac has the audio");
    if (audioLease.isPhone() || !audioHolder.isLocal()) return { refused: elsewhere() };
    const deadline = Date.now() + quietWithinMs;
    // A turn being read, or its reply listened for, holds the queue.
    while (eventQueue.busy() && !normalMicOpen() && Date.now() < deadline) await Bun.sleep(50);
    if (normalMicOpen()) return { refused: "the mic is already open" };
    let releaseQueue!: () => void;
    const queueReleased = new Promise<void>((resolve) => { releaseQueue = resolve; });
    let queueTaken = false;
    // `exclusive` runs this synchronously when the queue is free, so `queueTaken` is known on the next line.
    const queueDone = eventQueue.exclusive(async () => {
      queueTaken = true;
      await queueReleased;
    });
    if (!queueTaken) return { refused: "conch is speaking" };
    let quiet = false;
    const reserved = await reserveNormalMicForSink({
      sink: () => audioLease.sink,
      voicedHere: () => audioHolder.isLocal(),
      shuttingDown: () => shuttingDown,
      setReserved: (value) => { normalMicReserved = value; },
      quiescent: () => Promise.race([
        speech.quiescent().then(() => { quiet = true; }),
        Bun.sleep(Math.max(0, deadline - Date.now())),
      ]),
    });
    if (reserved && quiet) {
      heldMic = label;
      normalMicReserved = false;
      stopHeldMic = stopRecorder;
      // An open mic, shown as a dictation's is: the menu bar and the phone say it is recording. The queue's idle
      // puts the state back at rest once it is released.
      setState("recording", label);
      let held = true;
      return {
        release: () => {
          if (!held) return;
          held = false;
          heldMic = null;
          stopHeldMic = null;
          // A Stop while it held the mic was for it, never for the turn after it.
          stopKey = false;
          releaseQueue();
        },
      };
    }
    normalMicReserved = false;
    releaseQueue();
    await queueDone;
    if (!reserved) return { refused: shuttingDown ? "conch is shutting down" : elsewhere() };
    return { refused: "conch is speaking" };
  };

  /**
   * Why `speak` would drop a line right now, or null when it will reach the
   * speech lane. Kept in step with the two checks at the top of `speak` — the
   * synchronous `audio-present` entry has to answer "held" without awaiting.
   */
  const speakBlocker = (volunteered: boolean): "voice-off" | "mic-open" | "manual" | null =>
    !cfg.speak ? "voice-off" : normalMicOpen() ? "mic-open" : pause.paused && !volunteered ? "manual" : null;

  const speak = async (
    speechCfg: Config,
    text: string,
    label = "",
    // True when a person asked for this sound directly — a recite, an explicit
    // `conch speak`. Those are answers, not conch volunteering, so manual mode
    // does not silence them.
    volunteered = false,
    // The session this line belongs to, when the caller knows it; a yielded
    // daemon tags the outbox item with it so the holder can name it (C9b).
    sessionId = "",
    // The session that asked for this line itself (`conch agent speak`): its close by an agent stops it (`closeWorker`).
    askedBy?: string,
  ): Promise<void> => {
    // The phone owning the voice has to mean it HERE, at the one place every
    // path funnels through. Gating the announce path alone left wake, recite,
    // explicit speak, mode acknowledgements and every error fallback
    // still talking — the user heard the Mac and the phone reading the same reply
    // simultaneously. A per-call-site gate is a list you can forget to add to;
    // this is not.
    // The state names the SESSION being read, not the device making the sound.
    // Moving it below the gate stopped the Mac claiming to read while silent,
    // but broke the thing that made it useful: liveGlyph is only set for the
    // ACTIVE row, active is only set when live.state is a live state, so with
    // the phone owning the audio no row was ever marked speaking and the
    // ledger said "Waiting for you" for a session being read aloud.
    //
    // Above the gate, so it is set on both paths. Known limit: while the phone
    // reads, the Mac cannot see when it finishes, so this clears when the Mac
    // would have stopped rather than when the phone actually does. The phone
    // reporting its own speech is the honest fix and is not this change.
    // Never talk over someone who is talking.
    //
    // conch has always guarded the other direction — the mic must not open
    // while TTS is speaking, or the loop hears itself — but nothing stopped
    // speech STARTING while a mic was already open. The user was mid-dictation
    // when another session's turn ended and conch began reading it to him,
    // over the top of the sentence he was still speaking.
    //
    // Dropped rather than deferred. The turn stays latched on its row and can
    // be recited whenever he wants it, so nothing is lost that cannot be asked
    // for again — whereas holding audio behind an open mic invites the deadlock
    // where each is waiting on the other.
    //
    // First of all: Read replies aloud is off (settings `speak`), so nothing is said, here or on the phone, and no
    // state claims a reading. Even a line a person asked for: off is off. Everything still shows as text.
    if (!speechCfg.speak) return;
    if (normalMicOpen()) {
      log(`held "${label || "announcement"}" — the mic is open`);
      return;
    }

    // Manual mode means conch does not speak FIRST. That has to be true here,
    // at the funnel, not only in the announcement queue.
    //
    // The queue is gated, so turn-ends hold correctly — but every direct
    // speak() call went around it: failure lines, acknowledgements, error
    // fallbacks. The user heard a session announce "a system dialog is open on
    // the Mac and it's blocking me" while in manual, and diagnosed it exactly:
    // he guessed the clipboard path was ignoring manual mode.
    //
    // Deliberately not gated on `spoken`: an explicit `conch speak` and a
    // recite are things a person just asked for out loud, and manual is about
    // conch volunteering, not about refusing to answer.
    if (pause.paused && !volunteered) {
      log(`held "${label || "announcement"}" — manual mode`);
      return;
    }

    // C9b Cut B, outbox site 2 of 2 (F6): another Mac holds this daemon's
    // audio. Only what a person asked for out loud travels — a recite, an
    // explicit `conch speak`; every other line returns silently, exactly as
    // the phone branch below does. Between the manual check and the state
    // change, so nothing is ever left latched "speaking" (F3).
    const holder = presentedTo(audioHolder.holder, audioLease.sink);
    if (holder) {
      if (volunteered) presentElsewhere(holder, text, voiceFor(speechCfg, label), label, sessionId);
      else log(`held "${label || "announcement"}" — ${holder.slice(0, 8)} has the audio`);
      return;
    }

    setState("speaking", label);
    if (audioLease.sink === "phone") {
      armPhoneSpeechLatch(text);
      return;
    }
    clearPhoneSpeechLatch();
    const scope = sessionId ? recordScope(sessionId) : undefined;
    if (!askedBy) return speech.speak(speechCfg, text, label, scope);
    const line = speech.speakCancellable(speechCfg, text, label, scope);
    const asked = { askedBy, cancel: line.cancel };
    askedSpeech.add(asked);
    try {
      await line.done;
    } finally {
      askedSpeech.delete(asked);
    }
  };

  /**
   * Raise a session window unless you're actively typing right now. Read at call
   * time so `conch set reveal-typing-grace` applies live. An unreadable idle
   * time reveals (the raise is the normal behavior; the gate is the exception).
   */
  const revealUnlessTyping = async (pid: number): Promise<void> => {
    if (cfg.revealTypingGraceSecs > 0) {
      const idle = await idleSeconds();
      if (idle !== null && idle < cfg.revealTypingGraceSecs) return;
    }
    await raiseWindow(pid, "turn-end");
  };

  const micCue = async (cueCfg: Config, kind: "open" | "close" | "sent"): Promise<void> => {
    if (!cueCfg.micCues) return;
    const started = Date.now();
    await speech.playCue(CUE_SOUND[kind], `${kind} mic cue`);
    // Reported only when it is slow enough to be felt. The cue is a sound plus
    // a deliberate settle, so it is never free — but if it grows into seconds
    // it is indistinguishable from the mic being broken, which is exactly how
    // the last two delays were experienced.
    const took = Date.now() - started;
    if (kind === "open" && took > 700) log(`mic cue took ${(took / 1000).toFixed(1)}s`);
  };

  const ringBell = async (): Promise<void> => {
    if (cfg.bell) await speech.playCue(cfg.bellSound, "attention bell");
  };

  // Record that conch just drove a session, and prune stale entries so this
  // map can't grow without bound over a long-lived daemon. Anything older than
  // the suppress window is irrelevant (the needs-you guard won't consult it).
  function markInjected(sessionId: string): void {
    const now = Date.now();
    injectedAt.set(sessionId, now);
    if (injectedAt.size > 64) {
      for (const [id, t] of injectedAt) {
        if (now - t > cfg.recentInjectSuppressMs) injectedAt.delete(id);
      }
    }
  }

  /**
   * The one settlement for a dictation that could not be completed (#227),
   * shared by ordinary dictation and the read gap: nothing that hit an error is
   * submitted, every word that WAS captured goes back to the draft, and the
   * same sentence says so. Returns what to say once the mic has drained.
   */
  function recoverIncompleteDictation(event: TurnEvent, captured: readonly string[]): string {
    // One utterance can reach here several times over. The mic's exit drain
    // pushes EVERY late transcript it finds, and overlapping captures of the
    // same sentence each transcribe to the same words — so the backlog holds
    // one sentence N times, not N things you said. Joining that blind is what
    // put a sentence into the composer six times, space-joined, and the app
    // appends a dictation rather than replacing it, so it lands whole.
    // Words already recovered are that artifact: a drain is a backlog, never a
    // conversation, and nobody says the same sentence twice inside one breath.
    // ponytail: exact repeats only. A phrase Whisper repeated INSIDE a single
    // transcript is a transcription artifact — collapse it in transcribe.ts if
    // it recurs, not here, where splitting text would corrupt real speech.
    const seen = new Set<string>();
    const recovered = captured.filter((text) => {
      const key = text.trim();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    publishDictation(recovered.join(" "), event.sessionId);
    return captured.some((text) => text.trim())
      ? "Dictation was incomplete. Your recovered words are in the draft. Review them or retry before sending."
      : "Dictation failed. Please try again.";
  }

  const consumeStopKey = () => {
    const s = stopKey;
    stopKey = false;
    return s;
  };

  function latestVisibleTurn(): TurnEvent | null {
    return ledger.lastTurn && !dismissedSessionIds.has(ledger.lastTurn.sessionId) ? ledger.lastTurn : null;
  }

  /**
   * What a session actually wants from you.
   *
   * This used to print the notification's internal type with the underscores
   * swapped for spaces, so a session sat there saying "permission prompt". It
   * is wrong twice over: Claude Code fires `permission_prompt` for an
   * `AskUserQuestion` as well, so a plain multiple-choice question announced
   * itself as a permission request — the user saw exactly that and said so —
   * and even when it IS a permission prompt, the internal name is not the words
   * a person would use.
   *
   * "Needs an answer" is true of both, which is the point: one honest phrase
   * beats two guesses at which kind of asking this is.
   */
  function describeNeed(ntype: string | undefined): string | undefined {
    switch (ntype) {
      case "permission_prompt":
      case "elicitation_dialog":
        return "needs an answer";
      case "idle_prompt":
        // Already covered by the row being idle; saying it twice adds nothing.
        return undefined;
      default:
        return ntype ? ntype.replace(/_/g, " ") : undefined;
    }
  }

  function setSessionState(
    sessionId: string,
    label: string,
    status: SessionStatus,
    detail?: string,
    eventAt?: number,
    review?: TurnEvent["review"],
    backgroundWork?: boolean,
  ): boolean {
    if (!sessionId) return true; // nothing to latch; preserve the event's non-panel behavior
    // Legacy clients without eventAt may still work, but their latch is oldest
    // possible truth and can never clobber a timestamped hook or registry state.
    const at = eventTimestamp(eventAt);
    const prior = sessionStates.get(sessionId);
    // A review is stamped with the time it was FILED, here, once. Later latches
    // carry that exact record forward, so its identity never moves until a
    // newer review replaces it.
    const minted = review ? fileReview(sessionId, review, at, prior?.reviews, prior?.versions) : undefined;
    const carried = carriedReview(prior, status, minted);
    const held = carriedReviews(prior?.reviews, minted);
    const versions = minted ? filedVersions(prior?.versions, [minted]) : prior?.versions;
    const incoming = {
      label,
      status,
      detail: detail ?? carried?.summary,
      at,
      ...(carried ? { review: carried } : {}),
      ...(held?.length ? { reviews: held } : {}),
      ...(versions ? { versions } : {}),
      ...(backgroundWork ? { backgroundWork: true as const } : {}),
    };
    if (latestLatchedState(prior, incoming) !== incoming) return false;
    sessionStates.set(sessionId, incoming);
    // A newly filed deliverable is written out, so a daemon restart keeps it.
    if (carried !== prior?.review) ledger.saveReviews();
    if (minted?.artifact && !(prior?.reviews ?? (prior?.review ? [prior.review] : [])).some((one) => one.id === minted.id)) {
      deps.reviewFiled?.(minted);
    }
    if (review && carried) emitRecordObservation(deps.observeRecords, reviewPublicationObservation(recordScope(sessionId), carried));
    void renderSessionPanel();
    return true;
  }

  /**
   * The folders a session's deliverable may sit under (review-roots.ts), from what the daemon knows
   * about the session itself: the folder its registry entry started in, the ones it declared, and the
   * one its transcript says it is in now. Never the event's own `cwd` while the session is known: the
   * socket is not only the hooks', and a raw write controls that. The same rule the hook and
   * `review_to_front` check with, so what they publish the daemon files.
   */
  async function linkScope(event: TurnEvent): Promise<LinkScope> {
    const window = deps.window(event.sessionId);
    const now = window ? await deps.sessionFolder?.(event.sessionId).catch(() => undefined) : undefined;
    return reviewLinkScope({ now, started: window?.cwd ?? event.cwd, workDirs: window?.workDirs }, tmpdir());
  }

  /**
   * The daemon's own check of a deliverable's link: `checkReviewLink`, the one `review_to_front`
   * and the `conch:review` marker already pass. The socket checked only that a link was a
   * string, and it is not only the MCP server's, so a raw write could file `/etc/hosts` for the
   * phone to fetch. Checked against the folders the daemon knows the session by (`linkScope`), not
   * the one the event claims. The link as checked (absolute) and whether it is a folder (kind
   * `folder`, its tree); undefined for none; refused with a note for the person (`linkRefusalNote`)
   * and the reason for the agent, which hears it in `review_to_front`'s verdict (review-verdict.ts).
   * A folder link with another kind said for it is refused here too (`folderRefusal`).
   */
  async function vettedReviewLink(
    event: TurnEvent,
    scope: LinkScope,
  ): Promise<{ ok: true; link: string; folder: boolean } | { ok: false; note: string; reason: string } | undefined> {
    const link = event.review?.link;
    if (link === undefined) return undefined;
    const checked = await checkReviewLink(link, scope.cwd, scope.roots);
    const reason = !checked.ok
      ? checked.reason
      : folderRefusal({ kind: event.review?.kind, isFolder: checked.folder === true, hasFocus: event.review?.focus !== undefined });
    if (checked.ok && !reason) return { ok: true, link: checked.link, folder: checked.folder === true };
    log(`refused a deliverable link from "${event.label}": ${reason}`);
    recordDaemonError("review-link", `Refused a deliverable's link: ${reason}`, event.sessionId, { link });
    return { ok: false, note: linkRefusalNote(link, checked.ok ? reason! : checked.why), reason: reason! };
  }

  /**
   * A folder deliverable's `focus`, resolved on the disk again (`resolveReviewFocus`): the socket checked only its shape,
   * and the socket is not only the MCP server's. The paths as filed (none for none), or why it was refused.
   */
  async function vettedFocus(event: TurnEvent, folder: string | undefined): Promise<{ ok: true; focus?: string[] } | { ok: false; reason: string }> {
    const focus = event.review?.focus;
    if (focus === undefined) return { ok: true };
    const resolved = folder ? await resolveReviewFocus(folder, focus) : { ok: false as const, reason: "focus needs a folder link" };
    if (resolved.ok) return { ok: true, focus: resolved.focus };
    log(`refused a deliverable's focus from "${event.label}": ${resolved.reason}`);
    recordDaemonError("review-focus", `Refused a deliverable's focus: ${resolved.reason}`, event.sessionId);
    return resolved;
  }

  /**
   * The folders beyond the one the session started in that hold a filing's files, its link and its marks' images
   * (`SessionReview.roots`): the phone checks them against these as well as the row's own folders, since where the
   * session is now moves on. Undefined when the folder it started in, a temp folder, or conch's own store of copies
   * (deliverable-store.ts) holds them all. Of the paths as FILED: a copy's, where one was made.
   */
  async function filedRoots(event: TurnEvent, scope: LinkScope, link: string | undefined, scene: ReviewScene | undefined): Promise<string[] | undefined> {
    const images = (scene?.marks ?? []).flatMap((mark) => "image" in mark.frame ? [mark.frame.image] : []);
    const paths = [...(link?.startsWith("/") ? [link] : []), ...images];
    const held = paths.length ? await rootsHolding(paths, scope.roots, deps.window(event.sessionId)?.cwd ?? event.cwd) : [];
    return held.length ? held : undefined;
  }

  /** The same check for the images a publication's marks are drawn on (`markImagesRefusal`); why it was refused, or null. */
  async function vettedMarkImages(event: TurnEvent, scope: LinkScope): Promise<string | null> {
    const refusal = await markImagesRefusal(event.review?.scene, scope.roots);
    if (!refusal) return null;
    log(`refused a deliverable's marks from "${event.label}": ${refusal}`);
    recordDaemonError("review-marks", `Refused a deliverable's marks: ${refusal}`, event.sessionId);
    return refusal;
  }

  /**
   * A deliverable's files that sit in a temp folder, copied into conch's own store before it is filed
   * (`storeTempDeliverable`), and the review to file in their place: the link and its marks' images
   * pointing at the copies, and the artifact still named by the original (`key`), so publishing
   * /tmp/hero.png again is its next version rather than a new artifact. A reboot used to take the
   * file and leave the deliverable listed, "Couldn't find hero.png" (2026-10-03).
   */
  async function storedReview(
    sessionId: string,
    review: NonNullable<TurnEvent["review"]>,
    vetted: { link: string; folder: boolean } | undefined,
    scope: LinkScope,
  ): Promise<{ review: NonNullable<TurnEvent["review"]>; stored: StoredDeliverable }> {
    const images = (review.scene?.marks ?? []).flatMap((mark) => "image" in mark.frame ? [mark.frame.image] : []);
    const facts = deliverableFacts({ ...review, ...(vetted ? { link: vetted.link } : {}) });
    const prior = sessionStates.get(sessionId);
    const stored = await storeTempDeliverable({
      ...(vetted ? { link: vetted.link } : {}),
      folder: vetted?.folder === true,
      markImages: images,
      roots: scope.roots,
      artifact: facts.artifact,
      version: nextVersion(prior?.reviews ?? [], facts.artifact, prior?.versions),
    });
    if (stored.notCopied) log(`kept a deliverable of "${sessionId}" where it is: ${stored.notCopied}`);
    if (!stored.copies.size) return { review: { ...review, ...(vetted ? { link: vetted.link } : {}) }, stored };
    const copied = (path: string) => stored.copies.get(path) ?? path;
    const scene = review.scene?.marks
      ? {
        ...review.scene,
        marks: review.scene.marks.map((mark) => "image" in mark.frame ? { ...mark, frame: { image: copied(mark.frame.image) } } : mark),
      }
      : review.scene;
    const link = vetted ? copied(vetted.link) : undefined;
    return {
      review: {
        ...review,
        ...(link ? { link } : {}),
        ...(scene ? { scene } : {}),
        // Named by the original, as it would have been uncopied (`deliverableFacts`).
        ...(link !== vetted?.link ? { key: review.key ?? artifactKey(vetted!.link, review.summary) } : {}),
      },
      stored,
    };
  }

  /**
   * An agent published a result (`review_to_front`). That is not the end of
   * its turn.
   *
   * It used to arrive as a synthetic `turn-end`, so a publication mid-turn
   * latched the row `waiting` while the agent still worked, raised its window,
   * opened the mic for a reply, and then the real Stop announced and opened it
   * again. It also shared the turn's ordering, so a Stop that landed first made
   * the publication stale and it was never filed at all. Now it files the
   * deliverable onto whatever status the session has and says so once. Status,
   * reading, the mic and `lastTurn` stay with the turn's own hooks, and nothing
   * is held for replay: the row keeps the deliverable.
   *
   * Filing and saying so are two steps (`filePublication`, `announceReview`): the daemon files a
   * publication the moment it arrives, so its sender hears whether it was filed, and only the
   * announcement waits its turn in the queue. Arriving through `handle` alone, it does both.
   */
  async function publishReview(event: TurnEvent): Promise<void> {
    const verdict = await filePublication(event);
    if (verdict.kind === "review-filed") await announceReview(event);
  }

  /** One filing at a time: each reads what the session holds and writes it back, across awaits. */
  let filingTail: Promise<unknown> = Promise.resolve();

  /**
   * File a publication now, and say what became of it (review-verdict.ts): filed, under its real
   * id, artifact, version and link, or refused and why. Every refusal used to end in the log and
   * an errors file, with the agent already told "accepted". `audio` is what the announcement will
   * do, by the gate `announceReview` keeps.
   */
  function filePublication(event: TurnEvent): Promise<ReviewVerdict> {
    const run = filingTail.then(() => fileNow(event));
    filingTail = run.catch(() => {});
    return run;
  }

  async function fileNow(event: TurnEvent): Promise<ReviewVerdict> {
    const { sessionId, label } = event;
    if (!sessionId || !event.review) return refusedVerdict("a publication names its session and carries a review");
    const scope = await linkScope(event);
    const vetted = await vettedReviewLink(event, scope);
    if (vetted?.ok === false) return refusedVerdict(vetted.reason);
    const images = await vettedMarkImages(event, scope);
    if (images) return refusedVerdict(images);
    const focus = await vettedFocus(event, vetted?.folder ? vetted.link : undefined);
    if (!focus.ok) return refusedVerdict(focus.reason);
    // Asked again here, as the link is: the socket is not only the MCP server's (review-approval.ts). Only a result its
    // agent asked about offers Approve, and approving it tells the agent (2026-10-05).
    const approval = event.review.approval === undefined ? undefined : checkApprovalRequest(event.review.approval, { exact: true });
    if (approval && !approval.ok) {
      log(`refused a deliverable's approval request from "${label}": ${approval.reason}`);
      return refusedVerdict(approval.reason);
    }
    const at = eventTimestamp(event.eventAt);
    // Refused before anything is copied, and asked again below: something may file meanwhile.
    const newer = () => {
      const prior = sessionStates.get(sessionId)?.review;
      return prior !== undefined && prior.at > at;
    };
    const supersededReason = "a newer publication from this session was filed after this one was sent, so this older one was not";
    if (newer()) return refusedVerdict(supersededReason);
    const { focus: _asSent, linkRefused: _unsent, roots: _claimed, approval: _asked, ...sent } = event.review;
    const { review: toFile, stored } = await storedReview(sessionId, sent, vetted, scope);
    // `roots` only as the daemon found them, of the paths as filed, whatever the event carried.
    const roots = await filedRoots(event, scope, toFile.link, toFile.scene);
    // From here to the save, nothing awaits: what the session holds is read and written in one go.
    const prior = sessionStates.get(sessionId);
    // A replayed or reordered older publication never displaces a newer one.
    if (newer()) {
      if (stored.dir) discardStoredCopy(stored.dir);
      return refusedVerdict(supersededReason);
    }
    const review = fileReview(
      sessionId,
      { ...toFile, roots, ...(focus.focus ? { focus: focus.focus } : {}), ...(approval?.ok ? { approval: approval.approval } : {}) },
      at,
      prior?.reviews,
      prior?.versions,
    );
    // No latch yet: the oldest-truth latch a restored review gets
    // (`restoreReviews`), so the registry or the next hook decides status.
    const held = carriedReviews(prior?.reviews, review);
    const versions = filedVersions(prior?.versions, [review])!;
    sessionStates.set(
      sessionId,
      prior
        ? { ...prior, review, ...(held?.length ? { reviews: held } : {}), versions }
        : { label, status: "waiting", at: 0, review, ...(held?.length ? { reviews: held } : {}), versions },
    );
    ledger.saveReviews();
    if (review.artifact && !(prior?.reviews ?? (prior?.review ? [prior.review] : [])).some((one) => one.id === review.id)) {
      deps.reviewFiled?.(review);
    }
    emitRecordObservation(deps.observeRecords, reviewPublicationObservation(recordScope(sessionId, event.transcriptPath), review));
    void renderSessionPanel();
    filedPublications.add(event);
    return {
      kind: "review-filed",
      filing: {
        id: review.id,
        artifact: review.artifact!,
        version: review.version!,
        kind: review.kind!,
        ...(review.link ? { link: review.link } : {}),
        ...(review.focus?.length ? { focus: review.focus } : {}),
      },
      ...(vetted?.ok && review.link !== vetted.link ? { copiedFrom: vetted.link } : {}),
      ...(stored.notCopied ? { notCopied: stored.notCopied } : {}),
      audio: announcedTo(sessionId),
    };
  }

  /** Publications `filePublication` filed, whose turn in the queue only says so. */
  const filedPublications = new WeakSet<TurnEvent>();
  /** Turns whose `conch:review` link was filed as conch's copy: a replay files that same copy. */
  const copiedMarkers = new WeakSet<TurnEvent>();

  /** Where a publication's announcement goes: the gate `announceReview` keeps, as it stands now (surfaces.ts `audio`). */
  function announcedTo(sessionId: string): AudioSurface {
    if (pause.paused || pausedSessionIds.has(sessionId) || dismissedSessionIds.has(sessionId)) return "manual";
    if (audioLease.sink !== "mac") return "phone";
    return audioHolder.isLocal() ? "mac" : "other-mac";
  }

  /** Say a filed publication once, unless manual mode, the phone or another Mac has the voice. */
  async function announceReview(event: TurnEvent): Promise<void> {
    const { sessionId, label } = event;
    if (pause.paused || pausedSessionIds.has(sessionId) || dismissedSessionIds.has(sessionId)) {
      return log(`filed a review for "${label}" — manual, not announced`);
    }
    // The phone reads published state itself, as it does for a turn.
    if (audioLease.sink !== "mac") return;
    if (cfg.awayAfterSecs && ((await idleSeconds()) ?? 0) >= cfg.awayAfterSecs) return;
    log(`review published by "${label}"`);
    // Another Mac holding the audio gets nothing: `speak` holds a line nobody
    // asked for, and the two outbox sites stay the only ones (C9b Cut B).
    if (audioHolder.isLocal() && !normalMicOpen()) await ringBell();
    await speak(cfg, event.announce, label, false, sessionId);
  }

  /**
   * Permission prompts Claude Code's PermissionRequest hook reported, by
   * session. On 2.1.280 the transcript holds nothing while a dialog is up, so
   * this is the only record of what it asks. The hook fires just before the
   * dialog opens; while it is open Claude's registry reads `waiting`.
   */
  const hookApprovals = new Map<string, { approval: PendingApproval; at: number }>();
  /** Long enough for the registry to catch up with a dialog the hook just announced. */
  const HOOK_APPROVAL_GRACE_MS = 10_000;
  /**
   * Questions an AskUserQuestion picker is asking, from the same hook: the
   * transcript may not hold them until they are answered, so they are kept on
   * the same terms as `hookApprovals`.
   */
  const hookQuestions = new Map<string, { id: string; questions: AgentQuestion[]; at: number }>();
  /** When conch last saw a picker's answer recorded, per session, until the session asks for something else. */
  const answeredAt = new Map<string, number>();
  /** How long after an answer a row's "waiting" may be the picker that answer closed. */
  const ANSWER_SETTLE_MS = 15_000;

  /**
   * Whether a session the last registry read calls "waiting" still is. Just after a picker's answer, that read can be
   * the picker the answer closed: refusing then turned the user's message away a second after he submitted the card
   * (2026-10-11). So for a moment after an answer, Claude Code is asked afresh, a few times, before conch calls it a
   * dialog. Otherwise it is, as before.
   */
  async function stillWaiting(sessionId: string): Promise<boolean> {
    const at = answeredAt.get(sessionId);
    if (at === undefined || Date.now() - at > ANSWER_SETTLE_MS || !deps.freshStatus) return true;
    for (let tries = 0; tries < 12; tries++) {
      if ((await deps.freshStatus(sessionId)) !== "waiting") return false;
      await (deps.sleep ?? Bun.sleep)(250);
    }
    return true;
  }

  function heldQuestionShowing(
    sessionId: string,
    status = deps.window(sessionId)?.status,
  ): { id: string; questions: AgentQuestion[] } | null {
    const held = hookQuestions.get(sessionId);
    if (!held) return null;
    if (status === "waiting" || Date.now() - held.at < HOOK_APPROVAL_GRACE_MS) return held;
    hookQuestions.delete(sessionId);
    return null;
  }

  /**
   * The permission prompt a session is showing: the hook's record while the
   * dialog is up (or just announced), else what the transcript names (older
   * Claude Code, and Codex).
   */
  function approvalShowing(
    sessionId: string,
    transcriptPath: string | undefined,
    status = deps.window(sessionId)?.status,
  ): PendingApproval | null {
    const held = hookApprovals.get(sessionId);
    if (held) {
      if (status === "waiting" || Date.now() - held.at < HOOK_APPROVAL_GRACE_MS) return held.approval;
      hookApprovals.delete(sessionId);
    }
    return transcriptPath ? pendingApproval(transcriptPath, sharedWindow(sessionId)) : null;
  }

  /**
   * Press the permission dialog's keys for `approve` — the same `APPROVAL_KEYS`
   * a spoken answer presses — and only while the prompt it names is still the
   * one up: re-read before every key, so a click can never answer a newer one.
   */
  async function answerApproval(
    event: TurnEvent,
    approve: NonNullable<TurnEvent["approve"]>,
  ): Promise<true | inject.SendFailure> {
    const refuse = (reason: string): inject.SendFailure => {
      log(`did not answer the permission in "${event.label}": ${reason}`);
      recordDaemonError("permission-answer", `Could not answer the permission: ${reason}`, event.sessionId, {});
      return { delivered: false, reason };
    };
    const path = event.transcriptPath;
    // Read now: a Deny sent after the dialog closed would be an Escape into a running turn.
    const status = deps.freshStatus ? await deps.freshStatus(event.sessionId) : deps.window(event.sessionId)?.status;
    const ask = approvalShowing(event.sessionId, path, status);
    if (!ask || ask.id !== approve.id) return refuse("that permission is no longer waiting");
    if (hookApprovals.has(event.sessionId) && status !== "waiting") {
      return refuse("the permission dialog is not open");
    }
    if (ask.answerable === false) return refuse("conch can't answer this agent's permission prompt; answer it in the terminal");
    const stillUp = (): boolean => approvalShowing(event.sessionId, path)?.id === approve.id;
    for (const key of APPROVAL_KEYS[approve.kind]) {
      const { via, interrupted, failed, reason } = await injectKey(cfg, event.pid, key, stillUp);
      if (interrupted) return refuse("the permission changed before conch could answer it");
      if (via === "none" || failed) return refuse(reason ?? "could not reach the session's window");
      await Bun.sleep(150); // let the dialog move before the next key, as a spoken answer does
    }
    log(`answered the permission in "${event.label}": ${approve.kind} (${ask.name})`);
    return true;
  }

  /**
   * Whether the session's input box still holds these words: null when the box can't be
   * read (Codex, a terminal conch can't see, no box on screen), which leaves today's rules.
   */
  async function inputBoxHolds(event: TurnEvent, words: string, backend?: SessionInfo["backend"]): Promise<boolean | null> {
    const boxOf = inputBoxReader(event, backend);
    if (!boxOf || !readSessionScreen) return null;
    const screen = await readSessionScreen(event.pid);
    const box = screen === null ? null : boxOf(screen);
    return box === null ? null : inputBoxHoldsWords(box, words);
  }

  /**
   * Claude Code's account question is what a session's dialog is (claude-limit-menu.ts): said to the daemon, which tells
   * the user once a session.
   */
  async function accountQuestionShowing(event: TurnEvent): Promise<boolean> {
    const screen = readSessionScreen ? await readSessionScreen(event.pid).catch(() => null) : null;
    const asking = screen !== null && claudeAccountQuestionShown(screen);
    if (asking && event.pid) inject.sawAccountQuestion(event.pid, true);
    return asking;
  }

  /** How this session's agent draws its input box, or null when conch has no reading of it (Codex) or no screen to read. */
  function inputBoxReader(event: TurnEvent, backend?: SessionInfo["backend"]): ((screen: string) => string | null) | null {
    if (!readSessionScreen) return null;
    // A session with no transcript yet is known by its row's agent instead, when the caller names it.
    return event.transcriptPath ? adapterForTranscript(event.transcriptPath).inputBoxText
      : backend ? adapterFor(backend).inputBoxText : null;
  }

  /** Press Return while the words still sit in the session's input box: twice at most. */
  async function submitWhatIsInTheBox(
    event: TurnEvent,
    words: string,
    beforeInject?: () => boolean | Promise<boolean>,
  ): Promise<"sent" | "stuck" | "unknown"> {
    for (let pressed = 0; ; pressed += 1) {
      await (deps.sleep ?? Bun.sleep)(INPUT_BOX_SETTLE_MS);
      const holds = await inputBoxHolds(event, words);
      if (holds === null) return "unknown";
      if (!holds) return "sent";
      // A dialog that opened since would take the Return as its answer.
      if (pressed === 2 || deps.window(event.sessionId)?.status === "waiting") return "stuck";
      if (beforeInject && !(await beforeInject())) return "unknown";
      log(`words still in the input box of "${event.label}" — pressing Return again (try ${pressed + 1})`);
      const retry = await injectKey(cfg, event.pid, "Enter", beforeInject).catch(() => null);
      if (!retry || retry.interrupted || ("failed" in retry && retry.failed) || retry.via === "none") return "stuck";
    }
  }

  /**
   * The questions this session's agent is waiting on: read fresh from its
   * transcript, else the ones the hook reported for a picker still on screen.
   */
  async function pendingQuestions(event: TurnEvent): Promise<AgentQuestion[]> {
    return (await pendingQuestionRow(event))?.questions ?? [];
  }

  /** The question row this session is waiting on, with the id its card was drawn from. */
  async function pendingQuestionRow(event: TurnEvent): Promise<{ id: string; questions: AgentQuestion[] } | null> {
    const written = event.transcriptPath
      ? pendingQuestion(await readConversationTail(
        event.transcriptPath,
        event.sessionId,
        transcriptFormatFor(event.transcriptPath),
        { window: deps.window(event.sessionId) },
      ))
      : null;
    if (written) return written;
    const held = heldQuestionShowing(event.sessionId);
    // The same id `withHeldQuestion` publishes the row under.
    return held ? { id: `tool:${held.id}`, questions: held.questions } : null;
  }

  /**
   * Type `answers` into the picker of the question this session is waiting
   * on. "as-message" where the agent's picker isn't known (Codex): the
   * summary then goes in as an ordinary message, as it always did.
   */
  async function answerQuestion(
    event: TurnEvent,
    answers: QuestionAnswer[],
    beforeInject?: () => boolean | Promise<boolean>,
  ): Promise<true | inject.SendFailure | "as-message"> {
    const refuse = (reason: string): inject.SendFailure => {
      log(`did not answer "${event.label}": ${reason}`);
      recordDaemonError("question-answer", `Could not answer the question: ${reason}`, event.sessionId, {});
      return { delivered: false, reason };
    };
    const transcriptPath = event.transcriptPath ?? deps.window(event.sessionId)?.transcriptPath;
    if (!transcriptPath) return refuse("the session's transcript was not found");
    if (transcriptPath !== event.transcriptPath) event = { ...event, transcriptPath };
    const adapter = adapterForTranscript(transcriptPath);
    if (!adapter.questionKeys) return "as-message";
    // Keys typed into a prompt that is no longer a picker become a message.
    const pending = await pendingQuestionRow(event);
    const questions = pending?.questions ?? [];
    if (!pending || !questions.length) return refuse("the session is no longer waiting on a question");
    // The card names the row it answered. Another question since (a follow-up, or the other
    // app answering first) is not this one, however similar.
    if (event.questionId && event.questionId !== pending.id) return refuse("that question is no longer the one waiting");
    // Known only from the hook: digits typed after the picker closed would become a message.
    if (questions === hookQuestions.get(event.sessionId)?.questions) {
      const status = deps.freshStatus ? await deps.freshStatus(event.sessionId) : deps.window(event.sessionId)?.status;
      if (status !== "waiting") return refuse("the question is no longer open");
    }
    const keys = adapter.questionKeys(questions, answers);
    if (typeof keys === "string") return refuse(keys);
    if (!injectKeys) return refuse("answering is unavailable here");
    const receipt = createRecordOperation(deps.observeRecords, recordScope(event.sessionId, transcriptPath), "delivery", event.announce.length);
    receipt.emit("accepted", "question-answer-accepted");
    const recordedFrom = transcriptSize(transcriptPath);
    let sent: inject.InjectTextResult;
    try { sent = await injectKeys(cfg, event.pid, keys, beforeInject); }
    catch (error) { receipt.emit("unknown", "delivery-outcome-unknown"); throw error; }
    if (sent.interrupted) {
      receipt.emit("unknown", "delivery-interrupted");
      return { delivered: false, reason: "interrupted" };
    }
    if (sent.via === "none" || sent.failed) {
      receipt.emit("failed", sent.reason ?? "delivery-failed");
      return refuse(sent.reason ?? "could not reach the session's window");
    }
    // Keys can all land and still not answer: typed into a picker laid out differently from
    // the one measured, the user's numbers only moved its highlight, and conch said "answered"
    // (2026-09-23: the user reported it simply hadn't worked). The answer counts once Claude Code records it.
    if (!(await answerRecorded(transcriptPath, recordedFrom))) {
      receipt.emit("failed", "question-answer-not-recorded");
      return refuse("the picker didn't take the answer; answer it in the terminal");
    }
    receipt.emit("delivered", "transport-submitted");
    // Answered, and recorded: the hook's copy of these questions is spent. Kept until the session's next event, it
    // outlived the answer while the row still read "waiting", and the words the user sent a second after submitting the
    // card were refused as answers to questions already answered (2026-10-11).
    hookQuestions.delete(event.sessionId);
    answeredAt.set(event.sessionId, Date.now());
    log(`answered ${questions.length} question${questions.length === 1 ? "" : "s"} in "${event.label}" via ${sent.via}`);
    return true;
  }

  /** Whether Claude Code has recorded a picker's answers since byte `from` of its transcript. */
  async function answerRecorded(transcriptPath: string, from: number): Promise<boolean> {
    for (let waited = 0; ; waited += ANSWER_RECORD_POLL_MS) {
      if (await answersSince(transcriptPath, from)) return true;
      if (waited >= ANSWER_RECORD_WAIT_MS) return false;
      await (deps.sleep ?? Bun.sleep)(ANSWER_RECORD_POLL_MS);
    }
  }

  /**
   * A session started, resumed, cleared or compacted (Claude Code's SessionStart).
   *
   * Stopped and resumed, a session is a new process in a new terminal under its
   * old id, and conch kept the old one until the first prompt, so a message sent
   * from conch meanwhile was typed at the old window. The daemon re-reads the
   * registry as it accepts this; here every turn held for the session is pointed
   * at the new process, and the row reads idle.
   *
   * Silent by construction: it returns before the per-event reset below and
   * never reaches `handleTurn`, so nothing is spoken, no mic opens, and it is
   * never the session's last turn. Held deliverables ride along in the latch.
   * A dismissed session stays dismissed (see the dismissed gate in
   * control-server.ts): hiding a conversation is the person's choice, and a
   * resume that followed an exit already lost the dismissal when the registry
   * saw the old process go.
   */
  function sessionStarted(event: TurnEvent): void {
    if (!event.sessionId) return;
    const identity = { pid: event.pid, cwd: event.cwd, label: event.label };
    let refreshed = ledger.refreshIdentity(event.sessionId, identity);
    // An exchange already under way for it replies to where the session is now.
    for (const current of new Set([handlingEvent, recitingEvent])) {
      if (current?.sessionId === event.sessionId && refreshTurnIdentity(current, identity)) refreshed += 1;
    }
    // Compaction also runs mid-turn (auto-compact) in the same process: the
    // session is still working, so it keeps whatever status it had.
    if (event.startSource !== "compact") {
      // A new process shows no dialog the old one was showing.
      hookApprovals.delete(event.sessionId);
      hookQuestions.delete(event.sessionId);
      setSessionState(event.sessionId, event.label, "waiting", undefined, event.eventAt);
    }
    log(`session ${event.startSource ?? "start"} — "${event.label}"${event.pid ? ` in pid ${event.pid}` : ""}${refreshed ? `, ${refreshed} held turn(s) moved to it` : ""}`);
  }

  /**
   * One of the agent's own commands (B4), typed and submitted ONCE through the door B2 built for `/model`
   * (`injectProviderCommand`): never typed again, and never put on the clipboard.
   *
   * A message is confirmed by its words reaching the transcript, and pressed again when they don't. A command never
   * could be: `/status`, `/context`, `/model` and `/permissions` write nothing there, so through that loop every one
   * would look lost, and a Return pressed again lands in the picker the command just opened, or sends whatever is
   * typed next. So it was trusted once typed and submitted. Now the composers offer commands as they are typed
   * (2026-11-04: the user asked for slash commands in the mobile and desktop apps), it is confirmed
   * by the screen where conch can read the session's input box: the box emptied, so the agent took it. Still holding
   * the line after a few looks, the Return was lost, and it is said to be staged — in the box, waiting for a Return in
   * the terminal — rather than sent, or pressed again. Where the box can't be read (Codex, a terminal conch can't see,
   * a picker drawn over it) it is sent once typed and submitted, as it always was.
   *
   * Nothing is typed into an open dialog, whose Return would answer it, nor into a terminal that no longer holds the
   * session: refused as a message is, with the line back in the draft.
   */
  async function typeCommand(event: TurnEvent): Promise<boolean | "staged" | inject.SendFailure> {
    const line = event.announce.trim();
    // Under the sender's id, as a message's receipt is (`deliverToSession`): the journal and the phone's outcome then
    // describe one send.
    const receipt = createRecordOperation(
      deps.observeRecords,
      { ...recordScope(event.sessionId, event.transcriptPath), ...(event.opId ? { actionId: event.opId } : {}) },
      "delivery",
      line.length,
    );
    receipt.emit("accepted", "provider-command-accepted");
    const target = deps.window(event.sessionId);
    const refuse = (reason: string, why: string): inject.SendFailure => {
      receipt.emit("failed", reason);
      publishDictation(line, event.sessionId);
      log(`did not type ${line} into "${event.label}": ${why}`);
      recordDaemonError("session-command", `Did not type ${line} into the session: ${why}`, event.sessionId, { line, code: reason });
      // Said, not waited on: the sender's answer and the next event don't wait for the sentence to end.
      const notice = inject.dialogFailureSentence(reason, event.label);
      if (notice) void speak(cfg, notice, event.label, false, event.sessionId).catch((error) => log(`could not say why ${line} was not typed: ${error}`));
      return { delivered: false, reason };
    };
    if (target?.status === "waiting" && await stillWaiting(event.sessionId)) {
      return approvalShowing(event.sessionId, event.transcriptPath ?? target.transcriptPath, "waiting")
        ? refuse("session-awaiting-permission", "a permission prompt is open in it, and Return would answer it")
        : refuse("session-awaiting-answer", "a dialog is open in it, and Return would answer it");
    }
    const dead = await deadTargetOf(event);
    if (dead) return refuse(dead.reason, dead.detail);

    let delivery: Awaited<ReturnType<typeof injectProviderCommand>>;
    deps.typed?.(event.sessionId, line, event.sendOrigin ?? "unknown");
    try { delivery = await injectProviderCommand(cfg, { pid: event.pid }, line); }
    catch (error) { receipt.emit("unknown", "delivery-outcome-unknown"); throw error; }
    if (delivery.kind !== "delivered") {
      receipt.emit("failed", delivery.reason);
      log(`could not type ${line} into "${event.label}": ${delivery.reason}`);
      recordDaemonError(
        "session-command",
        `Could not type ${line} into the session: ${delivery.reason}`,
        event.sessionId,
        { line },
      );
      return false;
    }
    const seen = await commandLeftTheBox(event, line, target?.backend);
    if (seen === "in-box") {
      receipt.emit("staged", "command-still-in-box");
      log(`typed ${line} into "${event.label}" via ${delivery.via}, and it is still in its input box — not pressing Return again`);
      recordDaemonError(
        "session-command",
        `Typed ${line}, and it is still in the session's input box: press Return there`,
        event.sessionId,
        { line, route: delivery.via },
      );
      return "staged";
    }
    receipt.emit("delivered", seen === "left" ? "command-left-box" : "transport-submitted");
    log(`typed ${line} into "${event.label}" via ${delivery.via}${seen === "left" ? " — its input box emptied" : ""}`);
    return true;
  }

  /**
   * What the screen says of a command just typed and submitted: its input box emptied (`left`), it still holds the
   * line after every look (`in-box`), or conch has no reading of the box (`unread`). Looks only; never a key.
   */
  async function commandLeftTheBox(
    event: TurnEvent,
    line: string,
    backend?: SessionInfo["backend"],
  ): Promise<"left" | "in-box" | "unread"> {
    if (!inputBoxReader(event, backend)) return "unread";
    for (let look = 0; look < COMMAND_BOX_LOOKS; look += 1) {
      await (deps.sleep ?? Bun.sleep)(INPUT_BOX_SETTLE_MS);
      const holds = await inputBoxHolds(event, line, backend).catch(() => null);
      if (holds === null) return "unread";
      if (!holds) return "left";
    }
    return "in-box";
  }

  /**
   * An inject that THREW comes back as a failure that says so: in words on the row, on the card and on the phone, with
   * a record in errors.jsonl, and a message's words back in the draft. It used to leave as a bare `false`, which the
   * apps show as "Not delivered." with nothing behind it, and nothing on record but the daemon log: the user's Allow
   * for a Bash prompt (2026-10-28), which a throw in the status read stopped before any key was pressed.
   */
  async function handle(event: TurnEvent): Promise<boolean | "staged" | inject.SendFailure | void> {
    if (event.type !== "inject") return handleEvent(event);
    try {
      return await handleEvent(event);
    } catch (error) {
      log(`error handling inject "${event.label}": ${error}`);
      const asking = event.approve ? "permission" : event.answers ? "question" : null;
      if (asking) {
        const reason = `conch ran into an error answering the ${asking}. If it's still asking, answer it in the terminal`;
        recordDaemonError(`${asking}-answer`, `Could not answer the ${asking}: ${reason}`, event.sessionId, { label: event.label, error: String(error) });
        return { delivered: false, reason };
      }
      // Another session's message, or a route of the chief's (`deliverPeerMessage`), is neither his draft nor a send
      // of his to file: the one waiting on it is told, as it is of any other refusal.
      if (event.peer || event.sendOrigin === "route" || event.chiefNotice) return { delivered: false, reason: "delivery-threw", uncertain: true };
      // It may have gone in before the throw: the words are kept, and the sentence claims no more than that.
      publishDictation(event.announce, event.sessionId);
      recordDaemonError("inject", "Could not deliver the prompt. Review the recovered draft before retrying.", event.sessionId, {
        label: event.label, chars: event.announce.length, error: String(error),
      });
      return { delivered: false, reason: "conch ran into an error partway, so it can't tell whether your words went in. They're in the draft: check the session before sending again" };
    }
  }

  async function handleEvent(event: TurnEvent): Promise<boolean | "staged" | inject.SendFailure | void> {
    // Inject and interrupt arrive immediately, not through the drain, so a
    // queued exchange may be mid-await right now: they must not touch its stop
    // or its mic (A14). The per-event reset sits below them. A session start,
    // which is silent, is handled here too.
    if (event.type === "session-start") return sessionStarted(event);
    if (event.type === "interrupt") return void (await interruptSession(event));
    if (event.type === "inject") {
      // Another session's message is not the user answering: none of what follows is his (`deliverPeerMessage`). Nor is
      // the chief of staff's route of an item (chief-route.ts): his words, framed by the daemon, typed exactly as they
      // are, never matched to a choice on screen or answered for him, and never raising a window while he is at the Mac.
      if (event.peer || event.sendOrigin === "route" || event.chiefNotice) return deliverPeerMessage(event);
      // Answering STOPS the reading.
      //
      // Typing into Claude Code directly interrupts a read, because conch
      // watches the transcript for a manual reply. A message sent through conch
      // did not: the reading paused while the keystrokes went in and then
      // carried on, so the one route conch fully controls behaved worse than
      // the one it merely observes. The user: a message he sends a session as
      // text should stop the reading.
      //
      // Sending IS the interruption — you have already moved on, and no answer
      // to the previous turn is worth hearing over your own next question.
      speech.cancelCurrent();

      // A parked agent is brought back before anything below types at it: its command line, its question card's
      // keys and its message alike.
      const reached = await reachParked(event, event.announce);
      if ("failure" in reached) return reached.failure;
      event = reached.event;

      // A slash line IS the agent's own command (B4), so it takes the door B2
      // built for `/model` rather than the message route below: no spoken-
      // choice matching, no voice Q&A, submitted even with auto-submit off,
      // and no confirm-by-transcript loop — that loop re-presses Return when
      // the transcript does not grow, and a bare `/model` is a picker, so the
      // retries would choose for you.
      //
      // Only a plain message is a command. An answer to a question card or a
      // permission carries a readable summary in `announce`, and an option
      // named `/compact` would have been typed into the picker as a command.
      if (isProviderCommandLine(event.announce) && !event.answers && !event.approve) return typeCommand(event);

      // An answer to the question the session is waiting on (the Mac's question
      // card): typed as the picker's own keys. Pasting the option's words and
      // pressing Return, as this used to, left Return to confirm whatever was
      // highlighted, and a card that knew only the first of four questions
      // kept sending that one answer to each question in turn (2026-09-23).
      if (event.answers) {
        const answered = await answerQuestion(event, event.answers);
        if (answered !== "as-message") return answered;
      }
      // Allow / Always allow / Deny on the Mac's permission card.
      if (event.approve) return answerApproval(event, event.approve);

      // The phone's voice path: text transcribed ON the phone, delivered into
      // the named session through the exact machinery Mac dictation uses —
      // exact-pane focus, confirm-by-transcript, clipboard fallback, telemetry.
      // Name-addressing is deliberately disabled: the published session id is
      // the only target the phone is authorized to drive.
      const target: TurnEvent = {
        ...event,
        type: "turn-end",
      };
      // Filled in by the delivery itself when it fails, so the caller is told WHY —
      // a dialog blocking the Mac, a withdrawn Automation permission, a window that
      // could not be reached — instead of a bare "failed" it can do nothing with.
      const failure: inject.SendFailure = { delivered: false };
      const delivered = await deliver(target, event.announce, undefined, undefined, {
        allowNameAddressing: false,
        failure,
      });
      log(`phone inject into "${event.label}" ${delivered === "staged" ? "staged" : delivered ? "delivered" : "failed"}${delivered === false && failure.reason ? ` (${failure.reason})` : ""}`);
      // The outcome goes back to whoever is waiting on it (`awaitDelivery`):
      // the phone shows "delivered", or the reason it did not, rather than guessing.
      return delivered === false ? failure : delivered;
    }
    stopKey = false; // a stale press from a past exchange must not skip this one
    micOpen = false; // no listen in flight yet for this event
    heard.other = heard.quiet = heard.unread = false;
    if (event.type === "speak" && event.askedBy && agentClosedSessionIds.has(event.askedBy)) {
      return log(`dropped a line "${event.askedBy}" asked for: an agent closed it`);
    }
    // Pause, resume and an explicit speak stay in the daemon: they need its
    // resume transitions, the modal check and the pause origins.
    if (event.type === "pause" || event.type === "resume" || event.type === "speak") return control(event);
    handlingEvent = event;
    handlingPauseGeneration = pause.capture();
    try {
      await handleTurn(event, handlingPauseGeneration);
    } finally {
      if (handlingEvent === event) {
        handlingEvent = null;
        handlingPauseGeneration = null;
      }
    }
  }

  /**
   * A finished turn's row state and its `conch:review`, filed: false when the row already has something newer, and
   * nothing was. A marker's review keeps its summary when its link is refused, as the hook's own check does,
   * and says why where the link would be (`linkRefused`): the hook's reason, or the daemon's own.
   * A link in a temp folder is filed as conch's own copy, as a publication's is (`storedReview`). A
   * turn held for manual mode is handled again when it replays: one already filed against a copy is
   * filed as it was (the same link, so the same deliverable), not vetted again, since the copy sits
   * in conch's hidden store, which the link check refuses by design.
   */
  async function fileTurn(event: TurnEvent): Promise<boolean> {
    let markerCopy: string | undefined;
    if (event.review && !copiedMarkers.has(event)) {
      const { link: _unchecked, linkRefused, ...rest } = event.review;
      const scope = event.review.link === undefined ? undefined : await linkScope(event);
      const vetted = scope && await vettedReviewLink(event, scope);
      if (vetted?.ok) {
        const { review, stored } = await storedReview(event.sessionId, rest, vetted, scope!);
        markerCopy = stored.dir;
        if (stored.dir) copiedMarkers.add(event);
        event.review = { ...review, roots: await filedRoots(event, scope!, review.link, undefined) };
      } else {
        event.review = { ...rest, roots: undefined, ...(vetted ? { linkRefused: vetted.note } : linkRefused ? { linkRefused } : {}) };
      }
    }
    if (setSessionState(event.sessionId, event.label, "waiting", event.review?.summary, event.eventAt, event.review)) return true;
    // Older than what the row has: nothing was filed, so its copy is nobody's.
    if (markerCopy) discardStoredCopy(markerCopy);
    return false;
  }

  async function handleTurn(event: TurnEvent, pauseGeneration: number): Promise<void> {
    const interruptedByPause = (): boolean => pause.interrupted(pauseGeneration);
    if (!eventOrder.isCurrent(event)) return;
    // Filed already by the daemon's own door (`filePublication`): only the announcement is left.
    if (event.type === "review-published") return filedPublications.delete(event) ? announceReview(event) : publishReview(event);

    if (
      event.type === "turn-end"
      && event.transcriptPath
      && sessionHasLiveBackgroundWork(event.transcriptPath)
    ) {
      downgradeTurnWithLiveBackgroundWork(event, true);
      log(`"${event.label}" still has live background work — downgrading to working`);
    }

    // Quiet state belongs to the conversation, not the device currently
    // speaking it. The phone owns playback only; it must not bypass a scoped
    // manual/dismiss gate and make that session audible from another surface.
    // B5: a permission dialog is the one needs-you that gets a voice — unless
    // the setting already skips every prompt, and only when the transcript
    // names a tool still waiting on its result (an AskUserQuestion fires the
    // same notification and is not a permission).
    // NOT gated on cfg.bypassPermissions. That setting only decides how conch
    // STARTS sessions (session-lifecycle.ts adds the agent's bypass flag); it
    // cannot bind a session conch did not start, one already running when it
    // was turned on, or a Codex thread under `approval_policy = "on-request"`.
    // Reading it as "no prompt can happen" silenced every permission prompt on
    // a machine with it on — the user's: he got no notice of permission
    // questions, only that the session was working. A prompt
    // that fired is proof the bypass did not apply to that session.
    // The hook's record of the dialog, when it sent one (see `hookApprovals`).
    // Anything the session asks for next is not the picker an earlier answer closed.
    if (event.type === "needs-you") answeredAt.delete(event.sessionId);
    if (event.type === "needs-you" && event.approval?.id.startsWith("hook:")) {
      hookApprovals.set(event.sessionId, { approval: event.approval, at: Date.now() });
    } else if (event.type === "needs-you" && event.asking) {
      hookQuestions.set(event.sessionId, { ...event.asking, at: Date.now() });
    } else if (event.type === "turn-end" || event.type === "working") {
      hookApprovals.delete(event.sessionId);
      hookQuestions.delete(event.sessionId);
    }
    const approval = event.type === "needs-you" && event.ntype === "permission_prompt"
      ? approvalShowing(event.sessionId, event.transcriptPath)
      : null;
    // On the event, so the audibility predicate and every gate below see it;
    // cleared on a replay whose dialog was answered meanwhile.
    if (approval) event.approval = approval;
    else delete event.approval;
    const controlledTurn = shouldHandleTurnAudibly(event, cfg.workingMic);
    const audibleTurn = controlledTurn && audioLease.sink === "mac";
    // C9b Cut B (F1): a yielded turn is audible SOMEWHERE, so the checks
    // below keep running on `audibleTurn`. Only the sound is gated on HERE.
    const voicedHere = audibleTurn && audioHolder.isLocal();
    if (
      audibleTurn
      && await sessionGone(event.sessionId)
    ) {
      log(`skipping "${event.label}" — session closed`);
      // Only skipped: what the session holds is forgotten by complete reads that keep missing it (session-ledger.ts
      // `forgetGone`), never on this one read, which may fall in a host's restart.
      if (ledger.lastTurn?.sessionId === event.sessionId) ledger.lastTurn = null;
      void renderSessionPanel();
      return;
    }
    // A session an agent closed is still filed below, interrupted or not: nothing would replay its turn to file it later.
    if (shuttingDown || (!agentClosedSessionIds.has(event.sessionId) && (interruptedByPause() || consumeStopKey()))) return;
    if (!eventOrder.isCurrent(event)) return;

    // Dashboard status — visual, and updated even while manual. Ordinary
    // `working` and all `needs-you` events are visual-only. A Stop reclassified
    // as background-working may opt back into the normal bell/voice/mic path.
    if (event.type === "working") {
      if (!setSessionState(event.sessionId, event.label, "working", undefined, event.eventAt, undefined, event.backgroundWork)) return;
      if (!audibleTurn) return;
    }
    if (event.type === "needs-you") {
      const kind = approval ? approvalDetail(approval) : describeNeed(event.ntype);
      setSessionState(event.sessionId, event.label, "needs", kind, event.eventAt);
      if (!approval) return; // stripped: no bell, no announcement, no permission mic
    }
    // Filed already by an agent's close of its session, before it ended the process (`fileQueuedReplies`).
    if (event.type === "turn-end" && !filedAtClose.delete(event) && !(await fileTurn(event))) return;

    if (eventQueue.consumeCancellation(event)) {
      return log(`cancelled queued ${event.type} for "${event.label}"`);
    }
    // Filed above, as a person's dismissed session is; only the announcement, the hand-off and the mic are dropped.
    if (agentClosedSessionIds.has(event.sessionId)) return log(`dropped "${event.label}"'s ${event.type}: an agent closed it`);

    const controlDisposition = gateTurnForControls(event, controlledTurn, {
      globalPaused: pause.paused,
      settingsOpen: explicitQuietOverrideBlocked(),
      globalHeldTurns: pending,
      pausedSessionIds,
      resumedSessionIds,
      sessionHeldTurns,
      dismissedSessionIds,
      dismissedHeldTurns,
    });
    if (controlDisposition) {
      if (controlDisposition === "session-dismissed") {
        return log(`dismissed — holding latest turn for "${event.label}"`);
      }
      if (controlledTurn || event.ntype === "idle_prompt") ledger.lastTurn = event;
      if (controlDisposition === "session-paused") {
        return log(`quiet: holding "${event.label}"'s latest turn — it plays when you let it speak`);
      }
      void renderSessionPanel();
      return log(`manual — holding "${event.label}" (${pending.size} waiting)`);
    }

    // Nobody's there: don't announce to an empty room, don't open the mic,
    // don't burn battery on sox/whisper. Telegram (the other hook) still
    // pings the phone. `conch wake` always cuts through.
    // Only reach for ioreg when the away-timer is actually armed (default off) —
    // and never while another Mac holds the audio: HID idle is THIS Mac's
    // physical presence, not the session's (C9b Cut B, F7).
    if (event.type !== "wake" && event.type !== "recite" && cfg.awayAfterSecs && audioHolder.isLocal()) {
      const idle = await idleSeconds() ?? 0; // null probe → 0 → not away (fail safe)
      if (idle >= cfg.awayAfterSecs) {
        log(`away (idle ${Math.round(idle / 60)}m) — staying quiet for "${event.label}"`);
        if (audibleTurn || event.ntype === "idle_prompt") ledger.lastTurn = event; // wake still finds it
        return;
      }
    }

    if (approval) {
      await permissionLoop(event, approval, pauseGeneration);
      return;
    }

    if (event.type === "recite") {
      // Read replies aloud is off (settings `speak`): a recite has nothing to do, and must not put the app in a
      // "speaking" state for a reading that will never be heard.
      if (!cfg.speak) {
        log("not reciting — Read replies aloud is off");
        return;
      }
      const rememberedTurn = latestVisibleTurn();
      const target: TurnEvent | null = event.sessionId
        ? event
        : rememberedTurn
          ? { ...rememberedTurn, type: "recite", announce: "" }
          : null;
      if (!target) {
        log("nothing to recite — no session has spoken yet");
        return;
      }
      recitingEvent = target;
      try {
        const targetGone = await sessionGone(target.sessionId);
        if (shuttingDown || interruptedByPause() || consumeStopKey()) return;
        if (targetGone) {
          log(`nothing to recite — "${target.label}" is closed`);
          return;
        }
        if (!target.transcriptPath) {
          log(`nothing to recite for "${target.label}" — transcript not found`);
          return;
        }
        const [latestReply, currentMark] = await Promise.all([
          lastReplyFor(target.transcriptPath, target.sessionId, deps.window(target.sessionId)),
          transcriptMark(target.transcriptPath),
        ]);
        const latest = stripMarkdown(latestReply.text);
        target.mark = currentMark;
        if (shuttingDown || interruptedByPause() || consumeStopKey()) return;
        if (!latest.trim()) {
          log(`nothing to recite for "${target.label}" — no assistant output`);
          return;
        }

        log(`recite -> "${target.label}"`);
        if (cfg.revealOnTurn && target.pid) void raiseWindow(target.pid, "recite");
        resetReadingProgress();
        await speak(cfg, `${target.label}:`, target.label, true, target.sessionId);
        if (shuttingDown || interruptedByPause()) return;
        // event.announce is intentionally empty, so conversationLoop starts at
        // sentence zero. autoTurn=false avoids the keyboard-activity mic gate.
        await conversationLoop(
          target,
          "",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          pauseGeneration,
        );
      } finally {
        recitingEvent = null;
      }
      return;
    }

    if (event.type === "wake") {
      // C9b Cut B: the ear is on the other Mac. Refused before the courtesy
      // line, so nothing below can speak or open a mic here (F6).
      const heldBy = presentedTo(audioHolder.holder, audioLease.sink);
      if (heldBy) return log(`wake refused — ${heldBy.slice(0, 8)} has the audio`);
      const target = resolveWakeTarget(event, latestVisibleTurn()); // named wake carries its own session
      if (!target) {
        log("wake with nothing to wake — no session has announced yet");
        return void (await speak(cfg, "Nothing to wake. No session has spoken yet.", "", true));
      }
      recitingEvent = target;
      try {
        const targetGone = await sessionGone(target.sessionId);
        if (shuttingDown || interruptedByPause()) return;
        if (consumeStopKey()) return;
        if (targetGone) {
          if (ledger.lastTurn?.sessionId === target.sessionId) ledger.lastTurn = null;
          log("wake target closed");
          return void (await speak(cfg, "That session is closed.", "", true));
        }
        // Manual mode is a promise that conch does nothing you did not ask
        // for, and opening the mic is the loudest thing it does. Anything conch
        // cannot attribute to a person pressing something is refused, exactly
        // like an announcement — not just agent calls, because the whole
        // complaint was a mic that opened with no visible cause. Default-deny
        // is what makes that a guarantee rather than a list of known senders.
        //
        // Per-session manual counts as manual. Wakes are otherwise treated as
        // explicit overrides that bypass `pausedSessionIds` entirely, which is
        // right for a person and wrong for everyone else: without this an agent
        // could open the mic on the one session you had specifically quieted.
        const sessionIsManual = pause.paused
          || pausedSessionIds.has(target.sessionId);
        if (sessionIsManual && event.origin !== "user") {
          // "refused", not "held": nothing is stored to replay later.
          log(
            `manual — refused wake for "${target.label}"`
            + ` (${event.origin ?? "no origin"}, not you)`,
          );
          return;
        }
        log(`wake -> "${target.label}" (${event.origin ?? "unattributed"})`);
        // Stamped so the mic can report how long it took to open. A person
        // pressing a button experiences ONE number — click to "listening" —
        // and every time that number grew, the cause was somewhere nobody was
        // measuring: a TTS announcement, then a cold transcript scan. It is
        // cheap to make the path say so itself rather than reconstruct it from
        // two log timestamps after the fact.
        micRequestedAt = Date.now();
        // D2: the mic WILL open. Reload an idle-unloaded whisper-server under
        // the courtesy line below rather than under the first utterance.
        prewarmEar();
        if (cfg.revealOnTurn && target.pid) void raiseWindow(target.pid, "wake"); // surface it, no focus steal
        resetReadingProgress();
        // The courtesy line must never delay the thing it is announcing.
        //
        // The mic opens AFTER this resolves, so a sick TTS holds it shut: Kokoro
        // has been hard-restarting on this machine and falling back to `say`,
        // which itself has timed out at eighteen seconds. The user pressed the
        // mic button and nothing happened — the wake had arrived and been
        // handled, and conch was still busy telling him the mic was open.
        //
        // Bounded rather than dropped, and still awaited: opening the mic while
        // the confirmation plays is what makes the loop hear itself, which is
        // the one thing the audio gate exists to prevent. Three seconds is long
        // enough for four words and short enough to feel like a button.
        // Not for a dictation into the composer. That exchange is VISUAL —
        // you clicked a mic beside a text field and you are watching it — so
        // the spoken line buys nothing and costs the two things that make a
        // button feel broken. It delays the mic (this wake announced for three
        // seconds and the mic opened five seconds after the click, because TTS
        // had fallen back to `say` again), and while it plays the live state is
        // `speaking`, which the composer renders as "reading" — so the control
        // you pressed to talk reports that conch is reading TO you. The user
        // reported clicking it turned it on, but it said reading first, oddly.
        // A voice wake still announces: there, the speech IS the interface.
        if (!target.compose) {
          await Promise.race([
            speak(cfg, `Mic open for ${target.label}.`, target.label, true),
            Bun.sleep(3_000),
          ]);
        }
        if (interruptedByPause()) return;
        await conversationLoop(target, "", undefined, undefined, undefined, undefined, undefined, undefined, false, pauseGeneration);
      } finally {
        recitingEvent = null;
      }
      return;
    }

    log(`${event.type}${event.ntype ? `/${event.ntype}` : ""} from "${event.label}" (${event.sessionId.slice(0, 8)})`);
    recitingEvent = event;
    try {
      // Already handled it yourself: if you typed a reply to this session (so the
      // conversation moved on) since this fired, don't read it aloud or nag for
      // input. Covers the live path AND pause-replay (both flow through here).
      if (audibleTurn && (await userRespondedSince(event.transcriptPath, event.mark, sharedWindow(event.sessionId)))) {
        return log(`skipping "${event.label}" — you already responded, conversation moved on`);
      }
      if (interruptedByPause()) return;

      // An audible Stop reads the reply, then opens the mic — barge-able from the
      // very first sentence.
      const conversationParent = createRecorderParent("conversation");
      let conversationSequence = 0;
      const nextConversationSequence = () => ++conversationSequence;
      resetReadingProgress();
      // D2: every gate has passed, so the mic will open once the reply is read.
      // Reload an idle-unloaded whisper-server now, under the bell and the
      // announcement, so the first utterance after a long quiet is warm.
      if (audibleTurn) prewarmEar();
      // The hook hands the bell to the daemon so it cannot ring over a live mic.
      // Track the exact turn before this first cancellable audio boundary.
      if (voicedHere) await ringBell();
      if (interruptedByPause()) return;

      // C9b Cut B, outbox site 1 of 2 (F6): audible somewhere, but not here.
      // The announcement goes to the holder's Mac; no reading, no mic, and
      // the turn stays latched so a later wake or recite still finds it.
      if (audibleTurn && !voicedHere) {
        presentElsewhere(audioHolder.holder, event.announce, voiceFor(cfg, event.label), event.label, event.sessionId);
        ledger.lastTurn = event;
        return;
      }

      // Surface the session's window as conch starts talking to it — raised so
      // you can watch, but WITHOUT stealing focus (AXRaise). Suppressed while
      // you're mid-keystroke: yanking a window forward as you type is the one
      // way a no-focus-steal raise still interrupts you. Explicit wake/recite
      // is never gated — you asked for those.
      if (event.type === "turn-end" && cfg.revealOnTurn && event.pid) {
        void revealUnlessTyping(event.pid);
      }

      const announce = await speakInterruptible(
        event,
        event.announce,
        false,
        conversationParent,
        nextConversationSequence,
        interruptedByPause,
      );
      if (shuttingDown) return;
      if (interruptedByPause()) {
        // A triggered barge may already have transferred recorder ownership.
        // Let conversationLoop attach and abort that capture instead of orphaning it.
        if (announce.initialCapture) {
          await conversationLoop(
            event,
            "",
            undefined,
            undefined,
            announce.initialCapture,
            announce.captureParent,
            conversationParent,
            nextConversationSequence,
            true,
            pauseGeneration,
          );
        }
        return;
      }
      if (announce.cut && !announce.heard && !announce.initialCapture && !stopKey) {
        log("announce cut by a noise blip — re-speaking");
        await speakInterruptible(event, event.announce, true, undefined, undefined, interruptedByPause);
        if (interruptedByPause()) return;
      }
      ledger.lastTurn = event;
      await conversationLoop(
        event,
        announce.heard,
        announce.diagnosticId,
        announce.diagnosticIds,
        announce.initialCapture,
        announce.captureParent,
        conversationParent,
        nextConversationSequence,
        true, // autoTurn — the mic here is gate-able (skips if you're handling it by text)
        pauseGeneration,
      );
    } catch (error) {
      if (error instanceof ManualReplyInterrupt) {
        ledger.lastTurn = event;
        log(`stopped reading "${event.label}" — you replied by text`);
        return;
      }
      throw error;
    } finally {
      recitingEvent = null;
    }
  }

  /**
   * Speak with the barge-in recorder armed: your voice (above speaker
   * bleed) kills playback mid-word. `cut` distinguishes "finished cleanly"
   * from "cancelled" — a cancellation with an empty transcript is a false
   * trigger (noise blip) and the caller should re-speak, not skip content.
   */
  /** Gated on the sink like `speak`: this one also arms the Mac's recorder. */
  async function speakInterruptible(
    event: TurnEvent,
    text: string,
    disabled: boolean,
    traceParent?: string,
    nextTraceSequence?: () => number,
    interrupted: () => boolean = () => false,
  ): Promise<{
    heard: string;
    cut: boolean;
    diagnosticId?: string;
    diagnosticIds?: string[];
    initialCapture?: RecorderHandle;
    captureParent?: string;
  }> {
    const speechScope = recordScope(event.sessionId, event.transcriptPath);
    if (interrupted()) return { heard: "", cut: true };
    // The phone owns the voice AND the ear: this path both speaks and arms the
    // Mac's recorder, so it must return before either. So does another Mac
    // holding this daemon's audio (C9b Cut B) — the announcement itself was
    // handed over at the turn site; the remaining chunks stay silent here.
    if (audioLease.isPhone() || !audioHolder.isLocal()) return { heard: "", cut: false };
    setState("speaking", event.label);
    if (!cfg.bargeThresholdPct || disabled) {
      const playback = speech.speakCancellable(cfg, text, event.label, speechScope);
      await watchManualReplyDuringSpeech(
        replyCursor(event),
        playback,
        () => cfg.interruptOnManualReply,
      );
      return { heard: "", cut: false };
    }
    // Finish any canary already admitted while the mic was closed, then enter
    // the manager's audio FIFO. Its actual-start gate checks this precondition
    // again before the intentional high-threshold barge recorder is armed.
    await speech.quiescent();
    if (audioLease.isPhone() || !audioHolder.isLocal()) return { heard: "", cut: false };
    if (stopKey || interrupted()) return { heard: "", cut: true };
    assertNormalMicClosed("barge-in TTS");
    const result = await speech.runInterruptible(cfg, text, event.label, async (startSpeech) => {
      if (audioLease.isPhone() || !audioHolder.isLocal()) return { heard: "", cut: false };
      if (interrupted()) return { heard: "", cut: true };
      const barge = armBargeRecorder(cfg, traceParent, nextTraceSequence?.() ?? 1);
      const speechRun = startSpeech();
      let cut = false;
      let disposed = false;
      const watch = setInterval(() => {
        if (barge.triggered()) {
          cut = true;
          speechRun.cancel(); // your voice wins mid-sentence
        }
      }, 120);
      try {
        await watchManualReplyDuringSpeech(
          replyCursor(event),
          speechRun,
          () => cfg.interruptOnManualReply,
        );
        if (!barge.triggered()) {
          await barge.abort();
          disposed = true;
          return { heard: "", cut: false };
        }
        // This fresh barge capture becomes a new reducer session below. Clear
        // any completed turn's committed prefix before recording is visible.
        resetConversationTranscriptPrefix();
        setState("recording", event.label);
        const initialCapture = barge.adopt();
        disposed = Boolean(initialCapture);
        // Keep the authoritative gate conservatively closed between adoption
        // and the controller's synchronous attached() handshake.
        bargeHandoffOpen = Boolean(initialCapture);
        return {
          heard: "",
          cut,
          ...(initialCapture ? { initialCapture } : {}),
          captureParent: barge.parent,
        };
      } finally {
        clearInterval(watch);
        if (!disposed) await barge.abort().catch(() => {});
      }
    }, speechScope);
    return result ?? { heard: "", cut: true };
  }

  /**
   * Another agent session's words, typed into this one (`conch message`, 2026-11-12). Through the delivery the user's
   * sends take, from the dialog refusal to the transcript's confirmation and the Codex app's route, with nothing of
   * his touched: the reading he is listening to goes on; the words are never an answer to a question on screen, a
   * voice question or his draft; a refusal goes back to the sender, never aloud; his clipboard is never the fallback;
   * and a Terminal window is raised to type only once he has left the Mac alone (`PEER_RAISE_IDLE_SECS`).
   */
  async function deliverPeerMessage(event: TurnEvent): Promise<boolean | "staged" | inject.SendFailure> {
    const failure: inject.SendFailure = { delivered: false };
    // Another session's message to a background job with nothing to type into (parked, or running with no window) has it
    // attached out of sight first, as a reply of his to a parked one does (`reachParked`), quietly: nothing in a draft
    // and nothing said, and a job that can't be brought back is the sender's to hear of.
    if (event.peer && deps.bringBackParked) {
      try {
        event = await deps.bringBackParked(event, { windowless: true });
      } catch (error) {
        log(`message from another session into "${event.label}" not delivered: ${error instanceof Error ? error.message : String(error)}`);
        return { delivered: false, reason: "parked-unreachable" };
      }
    }
    const delivered = await deliverToSession({ ...event, type: "turn-end" }, event.announce, undefined, undefined, failure);
    log(`${event.peer ? "message from another session" : event.chiefNotice ? "chief notification" : "routed item"} into "${event.label}" ${delivered === "staged" ? "staged" : delivered ? "delivered" : "not delivered"}${delivered === false && failure.reason ? ` (${failure.reason})` : ""}`);
    return delivered === false ? failure : delivered;
  }

  /** Inject a prompt utterance and report how it went. */
  async function deliver(
    event: TurnEvent,
    text: string,
    diagnosticIds?: string | Iterable<string | undefined>,
    beforeInject?: () => boolean | Promise<boolean>,
    options: {
      allowNameAddressing?: boolean;
      /** Filled with the cause when delivery fails, for whoever is waiting on the send. */
      failure?: inject.SendFailure;
      /** Whose words these are, when the event doesn't say: the mic's, for a transcript. */
      origin?: SendOrigin;
      /** Heard by the mic over other sound (`heardBy`). */
      unconfirmed?: true;
    } = {},
  ): Promise<boolean | "staged"> {
    // Held here, since what follows may hand on another event: a parked session's, or the one a name addressed.
    const origin: SendOrigin = options.origin ?? event.sendOrigin ?? "unknown";
    // What was said or typed, before choice matching rewrites it: the draft a refusal hands back.
    const written = text;
    // A reply spoken to a parked agent after a wake: brought back first, like a typed one (`handle`), which has
    // already been, so this finds its row live and changes nothing.
    const reached = await reachParked(event, written, beforeInject);
    if ("failure" in reached) {
      if (options.failure) options.failure.reason = reached.failure.reason;
      return false;
    }
    event = reached.event;
    // What choice matching made of his words, for a session whose prompts are kept as he said them (`deps.verbatim`).
    let matched: { said: string; label: string } | undefined;
    if (event.transcriptPath && !deps.window(event.sessionId)?.messageRoute) {
      try {
        const conversation = await readConversationTail(
          event.transcriptPath,
          event.sessionId,
          transcriptFormatFor(event.transcriptPath),
          { window: deps.window(event.sessionId) },
        );
        const reply = choiceReplyForConversation(text, conversation);
        if (reply !== text) {
          log(`matched spoken choice -> ${spokenPreview(reply)}`);
          matched = { said: text, label: reply };
        }
        text = reply;
      } catch {}
    }
    if (options.allowNameAddressing !== false) {
      const addressed = await resolveNameAddressRoute(cfg.claudeDir, event, text);
      if (addressed.addressed) {
        log(`addressed "${addressed.addressed.name}" -> "${addressed.addressed.label}"`);
      }
      event = addressed.event;
      text = addressed.text;
    }

    return routeVoicePrompt(cfg.voiceQa, text, event.transcriptPath, {
      askClaude: askHaiku,
      speak: (answer) => speak(cfg, answer, event.label),
      inject: async (prompt) => (deps.window(event.sessionId)?.messageRoute ? undefined : await answerWithWords(event, prompt, beforeInject, options.failure, written))
        ?? deliverToSession(
          { ...event, sendOrigin: origin, ...(options.unconfirmed ? { heardOverSound: true as const } : {}) },
          // The label is for the picker's keys (`answerWithWords`). Typed as a prompt, it would be an option an agent
          // wrote, kept as his words: "the first one" goes in as he said it.
          matched && prompt === matched.label && deps.verbatim?.(event.sessionId) ? matched.said : prompt,
          diagnosticIds,
          beforeInject,
          options.failure,
        ),
      ...(beforeInject ? { canContinue: beforeInject } : {}),
    });
  }

  /**
   * A parked agent (`deps.bringBackParked`), brought back before words go to it, or why it couldn't be: then nothing
   * was typed anywhere, the words are back in the draft, and the reason is said as well as shown, as any refused send's.
   */
  async function reachParked(
    event: TurnEvent,
    words: string,
    beforeInject?: () => boolean | Promise<boolean>,
  ): Promise<{ event: TurnEvent } | { failure: inject.SendFailure }> {
    if (!deps.bringBackParked) return { event };
    try {
      return { event: await deps.bringBackParked(event) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      publishDictation(words, event.sessionId);
      deps.reportError("inject", `Could not bring a parked session back for a reply: ${reason}`, event.sessionId, {
        label: event.label, chars: words.length,
      });
      if (!beforeInject || await beforeInject()) {
        await speak(cfg, `Couldn't bring ${event.label} back. Your words are in the draft.`, event.label, false, event.sessionId);
      }
      return { failure: { delivered: false, reason } };
    }
  }

  /**
   * Words for a session whose agent is waiting on a question become that
   * question's answer (`textQuestionAnswers`), typed as its picker's keys.
   * Undefined when nothing is waiting, or the agent's picker isn't known:
   * the words then go in as an ordinary message.
   */
  async function answerWithWords(
    event: TurnEvent,
    words: string,
    beforeInject?: () => boolean | Promise<boolean>,
    failure?: inject.SendFailure,
    /** The words as they were written, for the draft; `words` may be choice matching's rewrite. */
    written = words,
  ): Promise<boolean | undefined> {
    // The row's transcript when the event names none: the message route below falls back to it
    // too, and without it here a waiting question was never seen, and the words were refused as
    // typing into an open dialog instead of answering it.
    const transcriptPath = event.transcriptPath ?? deps.window(event.sessionId)?.transcriptPath;
    if (!transcriptPath || !adapterForTranscript(transcriptPath).questionKeys) return undefined;
    if (transcriptPath !== event.transcriptPath) event = { ...event, transcriptPath };
    const questions = await pendingQuestions(event).catch(() => []);
    if (!questions.length) return undefined;
    const answers = textQuestionAnswers(questions, words);
    const answered = typeof answers === "string"
      ? { delivered: false as const, reason: answers }
      : await answerQuestion(event, answers, beforeInject);
    if (answered === true) return true;
    if (answered === "as-message") return undefined;
    if (failure) failure.reason = answered.reason;
    if (typeof answers === "string") log(`did not answer "${event.label}": ${answers}`);
    if (answered.reason === "interrupted") return false;
    // Never lost, never silent: the words go back to the draft, as a refused message's do, and
    // the reason is said as well as shown (the phone and the card read it from the receipt).
    publishDictation(written, event.sessionId);
    if (!beforeInject || await beforeInject()) {
      // A sentence the daemon wrote is said as written; a code is never read out.
      const reason = answered.reason ?? "";
      const why = reason.includes(" ")
        ? `Couldn't answer that: ${reason}.`
        : PERMISSION_LINES[reason] ?? "Couldn't answer that question.";
      await speak(cfg, `${why} Your words are in the draft.`, event.label, false, event.sessionId);
    }
    return false;
  }

  /**
   * The terminal an event's pid names, if it no longer holds the session: a `claude attach`
   * window on a stopped job, or a process that has gone. Read now, not from the last snapshot,
   * since the row keeps its pid until the registry is read again. What the row knows about the
   * pid (its job, the process bound to it) counts only when it is still the row's pid.
   */
  async function deadTargetOf(event: TurnEvent): Promise<DeadTarget | null> {
    if (!findDeadTarget || !event.pid) return null;
    const row = deps.window(event.sessionId);
    const same = row?.pid === event.pid;
    try {
      // The session's own account: each Claude account keeps its own job roster and registry. Reading the
      // default one for a session on another account found none of its jobs, and refused every send to a
      // live background job as stopped (2026-10-02, a Blueprint-account session resumed into a job).
      return await findDeadTarget(row?.claudeConfigDir ?? cfg.claudeDir, {
        pid: event.pid,
        ...(same && row?.jobId ? { jobId: row.jobId } : {}),
        ...(same && row?.processIdentity ? { processIdentity: row.processIdentity } : {}),
        ...(same && row?.procStart ? { procStart: row.procStart } : {}),
      });
    } catch {
      return null; // a check that breaks must not cost the send
    }
  }

  /** The original session delivery path, reached only after local voice routing. */
  async function deliverToSession(
    event: TurnEvent,
    text: string,
    diagnosticIds?: string | Iterable<string | undefined>,
    beforeInject?: () => boolean | Promise<boolean>,
    failure?: inject.SendFailure,
  ): Promise<boolean | "staged"> {
    // The journal's identity for this delivery IS the sender's operation id, when it named
    // one: the durable receipt (#240) and the outcome the phone acts on then describe one
    // send, rather than two records nothing can line up afterwards.
    const receipt = createRecordOperation(
      deps.observeRecords,
      { ...recordScope(event.sessionId, event.transcriptPath), ...(event.opId ? { actionId: event.opId } : {}) },
      "delivery",
      text.length,
    );
    receipt.emit("accepted", "delivery-accepted");
    // Another session's message (`deliverPeerMessage`): what it would have done with the user's words when they don't
    // land (his draft, a spoken line, his clipboard, a failure filed as his send's) is not done.
    // A route (`sendOrigin: route`) is delivered the same quiet way.
    const quiet = event.peer === true || event.sendOrigin === "route" || event.chiefNotice === true;
    // Whose the words are, said as they are typed (`deps.typed`). One nobody named is nobody's.
    const typing = (): void => deps.typed?.(event.sessionId, text, event.peer ? "peer" : event.sendOrigin ?? "unknown", event.heardOverSound === true);
    const draft = (words: string, sessionId: string): void => {
      if (!quiet) publishDictation(words, sessionId);
    };
    const say: typeof speak = quiet ? async () => {} : speak;
    const clip = (words: string): Promise<void> => (quiet ? Promise.resolve() : toClipboard(words));
    const noticeReady = event.chiefNotice && deps.chiefNoticeReady ? (box: boolean) => deps.chiefNoticeReady!(event.sessionId, box) : undefined;
    const noticeKeys = noticeReady ? () => noticeReady(false) : undefined;
    let receiptCode = "delivery-unconfirmed";
    let uncertain = false;
    // Whether the words survived on the Mac's clipboard. Worth saying: it is the
    // difference between a message to retype and one that is a paste away.
    let onClipboard = false;
    const performDelivery = async (): Promise<boolean | "staged"> => {
      // Every send that did not go through cleanly leaves one record in errors.jsonl with what
      // it takes to see why: the route, the length (never the words), the receipt code and the
      // inject's own step timeline. Diagnosing the unsent Codex messages (2026-09-23) meant
      // lining up the daemon log, an undated step log and Codex's rollouts by hand.
      const steps: string[] = [];
      const reportSend = (message: string, detail: Record<string, unknown> = {}): void => void (quiet ||
        recordDaemonError("inject", message, event.sessionId, {
          label: event.label, chars: text.length, code: receiptCode, ...detail, steps,
        }));
      let committed = false;
      const commit = (): void => {
        if (committed) return;
        committed = true;
        if (typeof diagnosticIds === "string") {
          emitRecorderTrace(diagnosticIds, { finalSubmittedPayload: text });
        } else if (diagnosticIds) {
          emitRecorderTraces(diagnosticIds, { finalSubmittedPayload: text });
        }
        markInjected(event.sessionId);
        // Which session got a dictation and how long it was, never the words: the
        // log lives for weeks in /tmp. The words are in the session it reached,
        // and a failed delivery keeps them as the recovered draft.
        log(`heard → "${event.label}" (${text.length} chars)`);
      };
      // A refused keystroke that osascript gave no words for is Accessibility's when macOS says conch isn't trusted:
      // the reason the apps then show is the one with a fix (`accessibility-permission-denied`), not "wouldn't let".
      const permissionReason = (reason?: string): string | undefined =>
        reason === "automation-failed" && deps.accessibilityTrusted?.() === false ? "accessibility-permission-denied" : reason;
      const failedDelivery = async (reason?: string): Promise<false> => {
        reason = permissionReason(reason);
        receiptCode = reason ?? "delivery-failed";
        // A failed retry cannot disprove that the original submission landed.
        uncertain ||= reason === "transport-error" || reason === "submit-error";
        draft(text, event.sessionId);
        log(`delivery to "${event.label}" failed${reason ? ` (${reason})` : ""}`);
        reportSend("Could not deliver the prompt. Review the recovered draft before retrying.");
        if (!beforeInject || await beforeInject()) {
          await say(cfg, inject.dialogFailureSentence(reason, event.label) ?? (reason && PERMISSION_LINES[reason]
            ? `${PERMISSION_LINES[reason]} Your words are in the draft.`
            : "Couldn't deliver that. Your words are in the draft. Review them before trying again."), event.label, false, event.sessionId);
        }
        return false;
      };
      // The terminal the row names no longer holds the session (`dead-target.ts`): nothing is
      // typed, nothing goes on the clipboard, and the words go back to the draft with a reason
      // the apps put on the row. A resume registers the new process, and a retry goes there.
      const refused = async (dead: DeadTarget): Promise<false> => {
        receiptCode = dead.reason;
        draft(text, event.sessionId);
        log(`not typing into "${event.label}": ${dead.detail}`);
        reportSend("Nothing typed: the session isn't running in that terminal any more. The words went back to the draft.", {
          pid: event.pid, ...(dead.jobId ? { jobId: dead.jobId } : {}), detail: dead.detail,
        });
        if (!beforeInject || await beforeInject()) {
          await say(cfg, "That session isn't running in its terminal any more. Resume it, and I'll pick it up. Your words are in the draft.", event.label, false, event.sessionId);
        }
        return false;
      };

      // The process the words are typed at. A background job's row with no window carries 0, and nothing is
      // typed there, so it names no process to hear from.
      const typedAt = event.pid && event.pid > 0 ? event.pid : undefined;
      /** The agent's hook named these words: under the id the send addressed, or any id in the process typed at. */
      const hookSaid = (since: number): boolean => deps.promptSubmitted?.(event.sessionId, since, text, typedAt) === true;
      /**
       * The words, written down by a conversation the process typed at started since conch last looked. A
       * process that starts a new conversation keeps its terminal, and its registry file then names the new
       * id, so the words are looked for in that conversation's transcript as well as in the one addressed.
       * Only for that same process, and only a prompt that opens with these words since the send began
       * (`claudeTranscriptSince`). On 2026-10-05 a send was reported unconfirmed and put on the clipboard while
       * its words were already in a conversation conch was not watching. The user reported a message saying
       * the send had failed when it had worked.
       */
      const newConversationSaid = async (since: number): Promise<"transcript-advanced" | "provider-input-queued" | null> => {
        if (!typedAt || !deps.processConversation) return null;
        const now = await deps.processConversation(typedAt);
        if (!now || now.sessionId === parseWindowKey(event.sessionId).sessionId) return null;
        // A window parked on the job this row is still names its own id from before it parked: the job's
        // transcript is the one being counted, and the window's old one is not a new conversation.
        if (now.parkedJobId && now.parkedJobId === target?.jobId) return null;
        const written = await claudeTranscriptSince(deps.transcriptFor?.(now.sessionId), since, text);
        return written.submitted ? "transcript-advanced" : written.queued ? "provider-input-queued" : null;
      };

      // The sessions the panel showed as rows when the words went in, the one addressed among them; set just
      // before they are typed. Unset, nothing but the session addressed and its own process confirms a send.
      let knownAtSend: ReadonlySet<string> | undefined;
      /** The new session that took the words, when it was one Claude Code started for them (`newSessionTook`). */
      let takenBy: string | undefined;
      /**
       * Whether the window typed at is a viewer on a background job: the row is the job, shown in that window,
       * or the window's own registry file says it is parked on one.
       */
      const typedAtViewer = async (): Promise<boolean> => {
        if (!typedAt) return false;
        if (target?.jobId) return true;
        return Boolean((await deps.processConversation?.(typedAt))?.parkedJobId);
      };
      /**
       * A session Claude Code started for these words from the viewer they were typed into. A viewer on a
       * background job that has finished takes a new prompt as a new job: Claude Code claims a spare process,
       * gives it a new id and the words, and the window's own registry file never changes. Nothing ties that
       * job to the window, so its hook reports the words under an id the send never addressed, with pid 0.
       * That happened on 2026-10-05: job 5e5e5e12 took a send typed into window 94777, which was showing the
       * finished job 5e5e5e11, and conch called the send lost and put the words on the clipboard. The user
       * reported a message saying the send had failed when it had worked.
       *
       * So, for a send typed into a viewer only, these exact words reported at or after the send began count
       * from a session that was not a row when the send began. A session conch already showed never counts:
       * a prompt there is that session's own. Returns the session that took them.
       */
      const newSessionTook = async (since: number): Promise<string | undefined> => {
        if (!knownAtSend || !deps.promptSubmittedBy) return undefined;
        const known = knownAtSend;
        const fresh = deps.promptSubmittedBy(since, text).find((sessionId) => !known.has(sessionId));
        return fresh && (await typedAtViewer()) ? fresh : undefined;
      };
      /** Where the words went, when that was a new session: on record, and that session counts as just prompted. */
      const recordNewSession = (via: inject.InjectTextResult["via"]): void => {
        if (!takenBy) return;
        markInjected(takenBy);
        reportSend(`Delivered, to a new session Claude Code started from this window (${takenBy}), not the conversation addressed.`, {
          route: via, takenBy,
        });
      };
      const whereItWent = (): string => (takenBy ? `, in a new session Claude Code started from that window: ${takenBy}` : "");

      /**
       * A send to a Claude session with no transcript yet, confirmed only by what the agent itself says: its hook
       * naming these words, the file it writes with them, or them queued behind its turn. Words still in the box
       * get Return again, twice at most, as a counted send's do. An answer of `{ box }` is "never confirmed", and
       * the caller says so with the rest; a boolean is the outcome itself.
       */
      const confirmFirstPrompt = async (
        via: inject.InjectTextResult["via"],
        since: number,
      ): Promise<boolean | { box: boolean | null; resends: number }> => {
        // Each read of the evidence answers for itself: one that throws is "no evidence", never the end of the
        // send. On 2026-10-05 the transcript lookup threw for a session on a second Claude account, after the
        // words were typed, and the whole delivery errored out with nothing said. The user reported only part
        // of his message got through, and he had to send the whole of it from the terminal.
        const said = async (): Promise<string | null> => {
          try {
            if (hookSaid(since)) return "prompt-hook-confirmed";
          } catch {}
          try {
            const written = await claudeTranscriptSince(
              deps.transcriptFor?.(event.sessionId) ?? deps.window(event.sessionId)?.transcriptPath, since, text);
            if (written.submitted) return "transcript-advanced";
            if (written.queued) return "provider-input-queued";
          } catch {}
          try {
            const rotated = await newConversationSaid(since);
            if (rotated) return rotated;
          } catch {}
          try {
            takenBy = await newSessionTook(since);
            return takenBy ? NEW_SESSION_CODE : null;
          } catch {
            return null;
          }
        };
        let resends = 0;
        let box: boolean | null = null;
        const confirmed = (code: string): true => {
          receiptCode = code;
          commit();
          log(`injected into "${event.label}" via ${via} — the agent confirmed it (${code})${whereItWent()}`);
          recordTelemetry("inject", {
            route: via, confirmed: true, firstPrompt: true, resends, chars: text.length, latencyMs: Date.now() - since,
            ...(takenBy ? { newSession: true } : {}),
          });
          if (resends) reportSend(`The Return was lost; the prompt went in after ${resends} re-send${resends > 1 ? "s" : ""}.`, { route: via, resends });
          recordNewSession(via);
          return true;
        };
        // Claude Code reports a prompt within a second of the Return; a fresh one still drawing its
        // first screen takes longer, so each wait is longer than a counted send's.
        for (let attempt = 0; attempt < 3; attempt++) {
          for (let waited = 0; waited < 1_500 + attempt * 600; waited += 300) {
            await (deps.sleep ?? Bun.sleep)(300);
            if (beforeInject && !(await beforeInject())) return false;
            const code = await said();
            if (code) return confirmed(code);
          }
          // A dialog opened since the words went in; a Return now would answer it.
          if (deps.window(event.sessionId)?.status === "waiting") break;
          box = await inputBoxHolds(event, text, "claude").catch(() => null);
          // An empty box is no proof: a session still starting drops keys before it draws one.
          if (box !== true || attempt === 2) continue;
          const stopped = await deadTargetOf(event);
          if (stopped) return refused(stopped);
          // The words can be taken while the box is read: a Return now goes to a session that already has them.
          const late = await said();
          if (late) return confirmed(late);
          resends++;
          log(`words still in the input box of "${event.label}" — pressing Return again (try ${resends})`);
          let retry: inject.InjectTextResult;
          try {
            retry = await injectKey(cfg, event.pid, "Enter", beforeInject);
          } catch {
            return failedDelivery("submit-error");
          }
          if (retry.interrupted) { receiptCode = "delivery-interrupted"; uncertain = true; draft(text, event.sessionId); return false; }
          if (("failed" in retry && retry.failed) || retry.via === "none" || retry.via === "clipboard") return failedDelivery(retry.reason);
        }
        return { box, resends };
      };

      // A hookless Codex session's rollout is known only to the live session list:
      // `findTranscript` reads conch's hook registry and Claude's projects folder, and
      // the inject routes resolved the path that way alone. So every send to Codex
      // skipped the confirmation below and was reported delivered; 7 of the ~60 sends to
      // an idle Codex session from 9/14 to 9/23 sat unsent in its composer for minutes, or for good.
      const target = deps.window(event.sessionId);
      const transcriptPath = event.transcriptPath ?? target?.transcriptPath;
      // Keys typed into a dialog answer it. Claude Code's `waiting` is a permission prompt,
      // question or other dialog on screen (`registryToPanel`). On 2026-09-23 a send was typed
      // into an open permission prompt: the words went nowhere and the Return approved the
      // pending command. A question conch can see never gets here: the words answered it
      // (`answerWithWords`). What is left is refused, named when conch knows what it is.
      if (target?.status === "waiting" && await stillWaiting(event.sessionId)) {
        return failedDelivery(approvalShowing(event.sessionId, transcriptPath, "waiting")
          ? "session-awaiting-permission"
          : await accountQuestionShowing(event) ? "session-account-question" : "session-awaiting-answer");
      }
      if (target?.messageRoute === "codex-app" && target.backend === "codex" && target.codexHome && !target.pid) {
        if (!cfg.autoSubmit) {
          receiptCode = "staged-not-submitted";
          draft(text, event.sessionId);
          return "staged";
        }
        // Tests supplying a fake terminal must never reach the real desktop.
        const send = deps.hostedSend ?? (deps.terminal ? undefined : sendCodexAppMessage);
        if (!send) return failedDelivery("hosted-app-unavailable");
        if (noticeReady && !(await noticeReady(true))) return failedDelivery("session-awaiting-answer");
        typing();
        const delivered = await send({
          codexHome: target.codexHome, threadId: target.agentSessionId ?? target.sessionId,
          text, cwd: target.cwd, messageId: event.opId, beforeSend: noticeKeys ?? beforeInject,
        });
        if (!delivered.delivered) {
          uncertain = delivered.uncertain === true;
          return failedDelivery(delivered.reason);
        }
        receiptCode = delivered.mode === "steered" ? "provider-input-steered" : "provider-turn-started";
        commit();
        recordTelemetry("inject", { route: "codex-app", confirmed: true, chars: text.length });
        return true;
      }
      const dead = await deadTargetOf(event);
      if (dead) return refused(dead);

      // Baseline the target session's user-prompt count so we can CONFIRM the
      // prompt actually submitted. null ⇒ no transcript to watch, skip confirmation.
      const beforeCount = cfg.autoSubmit && transcriptPath ? await transcriptMark(transcriptPath) : null;
      // What was already a row before anything is typed: a session Claude Code starts for these words is not.
      if (deps.liveSessionIds && deps.promptSubmittedBy) {
        try {
          knownAtSend = new Set([...deps.liveSessionIds(), event.sessionId].map((id) => parseWindowKey(id).sessionId));
        } catch {}
      }
      const injectStartedAt = Date.now();
      let result: inject.InjectTextResult;
      if (noticeReady && !(await noticeReady(true))) return failedDelivery("session-awaiting-answer");
      typing();
      try {
        // Another session's message never falls back to the user's clipboard, and raises a window only when he isn't
        // using the Mac.
        result = quiet
          ? await injectText(cfg, event.pid, text, noticeKeys ?? beforeInject, {
            steps, clipboardFallback: false, raiseWindow: ((await idleSeconds()) ?? 0) >= PEER_RAISE_IDLE_SECS,
          })
          : await injectText(cfg, event.pid, text, beforeInject, { steps });
      } catch {
        return failedDelivery("transport-error");
      }
      const { via, interrupted, reason } = result;
      // Undelivered words go back to the composer (A8). The app clears its
      // draft the moment the daemon ACCEPTS a send, which is before anything is
      // typed anywhere — so an inject that then stops (interrupted) or lands
      // on the clipboard had already erased the only copy on screen. The
      // dictation channel exists to hand text to a composer once, by id, for
      // exactly one session; a failed delivery is the same shape.
      if (interrupted) {
        receiptCode = "delivery-interrupted";
        uncertain = true;
        draft(text, event.sessionId);
        return false;
      }

      if (via === "clipboard") {
        const named = permissionReason(reason);
        receiptCode = named ?? "clipboard-fallback";
        onClipboard = true;
        draft(text, event.sessionId);
        // Name the cause: "keystroke-fallback-off" means the session isn't in a
        // tmux pane AND typing is disabled, so EVERY utterance lands here — a
        // config problem, not a transient one. Without this the log line is
        // identical either way and the real cause takes an hour to find.
        log(`injected into "${event.label}" via ${via}${named ? ` (${named})` : ""}`);
        recordTelemetry("inject", {
          route: via,
          confirmed: false,
          chars: text.length,
          ...(named ? { reason: named } : {}),
        });
        const failure = clipboardFallbackError({
          sessionId: event.sessionId,
          label: event.label,
          cwd: event.cwd,
          reason: named,
        });
        recordDaemonError(
          failure.operation,
          failure.message,
          failure.sessionId,
          { ...failure.state, chars: text.length, steps },
        );
        if (beforeInject && !(await beforeInject())) return false;
        // Name the actual obstacle. A modal dialog on the Mac blocks every
        // AppleScript call for as long as it is up, so this is not a session
        // problem and not something retrying fixes — it stays broken until
        // someone dismisses the popup, and saying so is the difference between
        // a fixable minute and a baffling one.
        await say(
          cfg,
          PERMISSION_LINES[receiptCode]
            ?? (receiptCode === "system-dialog-blocking"
              ? "The Mac didn't answer in time. It's very busy, or a dialog is open. Send again in a moment."
              : "Couldn't reach the session's window — your words are on the clipboard, just paste."),
          event.label,
          false,
          event.sessionId,
        );
        // NOT delivered. The words are on a clipboard, not in the session, and
        // saying otherwise is the failure that cost the user a real message:
        // the phone was told "delivered", cleared his draft, and the text
        // existed only on a Mac he was nowhere near. Whoever is standing at the
        // machine can still paste — that is what the spoken line above is for —
        // but the caller must not be told this reached the agent.
        return false;
      }
      if (("failed" in result && result.failed) || via === "none") return failedDelivery(reason);
      if (!cfg.autoSubmit) {
        receiptCode = "staged-not-submitted";
        draft(text, event.sessionId);
        log(`staged text in "${event.label}" via ${via} — waiting for explicit send`);
        recordTelemetry("inject", { route: via, confirmed: false, staged: true, chars: text.length });
        return "staged";
      }
      // Only routes that put real keystrokes into a real pane can be read back: a blind or
      // clipboard fallback has no box to read and no Return worth pressing again.
      const keysLanded = via === "tmux" || via === "osascript-focused";
      let stuckInBox = false;
      let resends = 0;
      // No transcript to count against: a Claude session that has not taken its first prompt yet, whose file
      // Claude Code writes only with that prompt. Every first message to a new background session was reported
      // delivered here on its keystrokes alone, and on 2026-10-02 one sat unsent in its input box while the
      // phone said "Sent". What the agent itself says decides instead (`delivery-evidence.ts`).
      const firstPrompt = beforeCount === null && keysLanded && (target?.backend ?? "claude") === "claude"
        && deps.promptSubmitted !== undefined;
      if (firstPrompt) {
        const first = await confirmFirstPrompt(via, injectStartedAt);
        if (typeof first === "boolean") return first;
        stuckInBox = first.box === true;
        resends = first.resends;
      } else if (beforeCount === null) {
        receiptCode = "transport-submitted";
        commit();
        log(`injected into "${event.label}" via ${via}`); // no transcript to confirm against — trust it
        // Trusted, not seen. This is how every unsent Codex message was reported, so it is on record.
        reportSend("Delivered without confirmation: no transcript to watch for the prompt.", { route: via });
        return true;
      }

      // A busy session cannot be confirmed this way, and demanding it anyway is a
      // trap. Both agents accept typed input mid-turn and queue it themselves,
      // but neither writes the prompt to its transcript until it STARTS that
      // turn — so the mark cannot move, every retry re-presses Return into a
      // working session, and a message that queued perfectly gets reported as
      // failed. The phone then keeps the draft and you send it twice.
      //
      // A busy session can't be confirmed from its transcript, but its input box can be
      // read: words still sitting there after the Return were never sent. The user
      // reported the words sitting in the input box, needing only Enter. 27 of 75 sends
      // on 2026-09-23 took this path, each trusted on one Return.
      if (!firstPrompt && keysLanded && deps.window(event.sessionId)?.status === "busy") {
        stuckInBox = (await submitWhatIsInTheBox(event, text, beforeInject)) === "stuck";
      }
      if (!firstPrompt && keysLanded && !stuckInBox && deps.window(event.sessionId)?.status === "busy") {
        receiptCode = "provider-input-queued";
        commit();
        log(`injected into "${event.label}" via ${via} — queued behind the running turn`);
        recordTelemetry("inject", {
          route: via,
          confirmed: true,
          queued: true,
          chars: text.length,
          latencyMs: Date.now() - injectStartedAt,
        });
        return true;
      }

      uncertain = true; // Submission may have happened even if the transcript never confirms it.
      // The osascript path can type the text without the Return landing ("typed but
      // didn't send"). Watch the transcript for a NEW user prompt; if it doesn't
      // appear, re-press Return (the text is sitting in the input) a couple of times;
      // if it still won't take, drop the words on the clipboard so they survive.
      // A shared transcript also moves when the OTHER window sends (A8): only a
      // prompt on this window's branch confirms, and one nobody can attribute
      // stays unknown.
      let landed: boolean | "unknown" = false;
      let landedCode = "transcript-advanced";
      // What says the words went in, read again on each look. Each new read answers for itself: one that
      // throws is no evidence, never the end of the send.
      const landedNow = async (): Promise<boolean | "unknown"> => {
        // The agent's hook naming these words settles it, and says whose they are, which a shared
        // transcript's count cannot.
        try {
          if (hookSaid(injectStartedAt)) return true;
        } catch {}
        const counted = await promptSince(transcriptPath, beforeCount ?? undefined, sharedWindow(event.sessionId));
        if (counted !== false) return counted;
        // Codex can start the turn long before it writes the prompt down (an auto-compaction first): that turn is the
        // words going in (delivery-evidence.ts `codexTurnStartedSince`).
        try {
          if (await codexTurnStartedSince(transcriptPath, injectStartedAt)) {
            landedCode = "provider-turn-started";
            return true;
          }
        } catch {}
        // The count stays still when the process took the words into a new conversation: that one's
        // transcript is where they are.
        try {
          const code = await newConversationSaid(injectStartedAt);
          if (code) {
            landedCode = code;
            return true;
          }
        } catch {}
        // Or a viewer's finished job never took them, and Claude Code started a new one with them.
        try {
          takenBy = await newSessionTook(injectStartedAt);
        } catch {}
        if (takenBy) landedCode = NEW_SESSION_CODE;
        return takenBy !== undefined;
      };
      const confirmedSent = (): true => {
        receiptCode = landedCode;
        commit();
        log(`injected into "${event.label}" via ${via} — confirmed sent${resends ? ` (after ${resends} re-send${resends > 1 ? "s" : ""})` : ""}${whereItWent()}`);
        recordTelemetry("inject", {
          route: via,
          confirmed: true,
          resends,
          chars: text.length,
          latencyMs: Date.now() - injectStartedAt,
          ...(takenBy ? { newSession: true } : {}),
        });
        // Sent, but only because conch pressed Return again: the first one was lost.
        if (resends) reportSend(`The Return was lost; the prompt went in after ${resends} re-send${resends > 1 ? "s" : ""}.`, { route: via, resends, latencyMs: Date.now() - injectStartedAt });
        recordNewSession(via);
        return true;
      };
      // Codex writes the prompt 1.5–4s after the Return (its rollouts, 9/14–9/23);
      // Claude Code well inside the first wait. Look every 300ms so neither waits
      // longer than it must, and press Return again only after a whole wait with nothing.
      const firstWaitMs = target?.backend === "codex" ? 4_000 : 900;
      // A first prompt was watched for already, by what the agent says rather than a count.
      for (let attempt = 0; attempt < 3 && !stuckInBox && !firstPrompt; attempt++) {
        for (let waited = 0; landed === false && waited < firstWaitMs + attempt * 600; waited += 300) {
          await (deps.sleep ?? Bun.sleep)(300);
          if (beforeInject && !(await beforeInject())) return false;
          landed = await landedNow();
        }
        if (landed === true) return confirmedSent();
        // A prompt DID land and nothing can say whose it is. Re-pressing Return here types
        // into a session that may already have taken these words — so the keys stop at once
        // and the uncertainty is reported below, rather than acted on.
        if (landed === "unknown") break;
        // A dialog opened since the words went in; a Return now would answer it.
        if (deps.window(event.sessionId)?.status === "waiting") break;
        // The box emptied, so the Return landed and the transcript is only slow to say so: a
        // session behind a parked window forwards keys, and one wrote the prompt 1.5 s after
        // the Return (2026-09-23 21:46). Pressing again was reported as a lost Return.
        const holds = attempt < 2 ? await inputBoxHolds(event, text) : null;
        if (attempt < 2 && holds === false) continue;
        // Return again only into a box seen holding the words, as for a first prompt. A screen that couldn't be read, or
        // with no box on it, may have a question in the box's place: Claude Code's account question puts "Exit Claude
        // Code" there, highlighted (claude-limit-menu.ts). Codex's box can't be read at all, so its rule is unchanged.
        if (attempt < 2 && holds === null && inputBoxReader(event) !== null) continue;
        if (attempt < 2) {
          // The job behind a window can stop while conch waits on it; a Return there answers nothing.
          const stopped = await deadTargetOf(event);
          if (stopped) return refused(stopped);
          // One more look before the key. The evidence can arrive while the box and the job are read, and a
          // Return into a session that already took the words sends whatever is in its box next, or an empty
          // prompt.
          landed = await landedNow();
          if (landed === true) return confirmedSent();
          if (landed === "unknown") break;
          resends++;
          log(`not confirmed yet — re-pressing Return (try ${attempt + 1})`);
          let retry: inject.InjectTextResult;
          try {
            retry = await injectKey(cfg, event.pid, "Enter", beforeInject);
          } catch {
            return failedDelivery("submit-error");
          }
          if (retry.interrupted) { receiptCode = "delivery-interrupted"; uncertain = true; draft(text, event.sessionId); return false; }
          if (("failed" in retry && retry.failed) || retry.via === "none" || retry.via === "clipboard") return failedDelivery(retry.reason);
        }
      }
      if (beforeInject && !(await beforeInject())) return false;
      if (landed === "unknown") {
        // A prompt did land, but on a branch nothing exact names. It may be
        // this one, so neither "delivered" nor "didn't send" is true.
        receiptCode = "delivery-unattributed";
        draft(text, event.sessionId);
        log(`inject into "${event.label}" via ${via} unconfirmed — a prompt landed in the shared transcript but its window is unknown`);
        recordTelemetry("inject", { route: via, confirmed: false, unattributed: true, chars: text.length, latencyMs: Date.now() - injectStartedAt });
        reportSend("A prompt landed in the shared transcript, but not provably this window's.", { route: via, resends, latencyMs: Date.now() - injectStartedAt });
        await say(cfg, "Couldn't confirm that landed. Another window shares this session. Check it before sending again.", event.label, false, event.sessionId);
        return false;
      }
      // Keystrokes from a process macOS doesn't trust can vanish without an error: typed, by osascript's account, and
      // never there. When Accessibility is off, that is the cause, and the one thing to say.
      const untrusted = via === "osascript-focused" && deps.accessibilityTrusted?.() === false;
      if (untrusted) receiptCode = "accessibility-permission-denied";
      log(`⚠ inject into "${event.label}" via ${via} NOT confirmed — words placed on clipboard${untrusted ? " (accessibility-permission-denied)" : ""}`);
      recordTelemetry("inject", {
        route: via,
        confirmed: false,
        resends,
        chars: text.length,
        reason: "never-confirmed",
        latencyMs: Date.now() - injectStartedAt,
      });
      reportSend(stuckInBox
        ? "Typed into a busy session, and the words stayed in its input box through three Returns. They are on the clipboard too."
        : "Typed, but the session never took it. The words are on the clipboard.", { route: via, resends, latencyMs: Date.now() - injectStartedAt });
      draft(text, event.sessionId);
      await clip(text);
      onClipboard = !quiet;
      if (beforeInject && !(await beforeInject())) return false;
      await say(cfg, untrusted
        ? `${PERMISSION_LINES["accessibility-permission-denied"]} Your words are on the clipboard.`
        : stuckInBox
          ? "I typed that but it didn't send. It's still in the session's input box — press return there."
          : "I typed that but it didn't send. Your words are on the clipboard — just paste and press return.", event.label, false, event.sessionId);
      // Three attempts and the transcript never grew, so the text is sitting
      // unsent in an input box at best. 15 of the user's sends landed here
      // today against 57 confirmed — a 21% failure rate reported to him as
      // success.
      return false;
    };
    try {
      const outcome = await performDelivery();
      receipt.emit(outcome === true ? "delivered" : outcome === "staged" ? "staged" : uncertain ? "unknown" : "failed", receiptCode);
      // The same code the receipt keeps is the one the client is told, so the
      // journal and the sentence on the phone can never disagree about a send.
      if (failure && outcome === false) {
        failure.reason = receiptCode;
        if (onClipboard) failure.onClipboard = true;
        // Said only to a route's sender (chief-route.ts) and another session's (peer-message-send.ts), which never try
        // again what may have gone in.
        if (uncertain && (event.peer || event.sendOrigin === "route" || event.chiefNotice)) failure.uncertain = true;
      }
      return outcome;
    } catch (error) {
      receipt.emit("unknown", "delivery-outcome-unknown");
      throw error;
    }
  }

  /** Shared handling for anything heard while reading aloud (gap or barge-in). */
  async function onReadingUtterance(
    event: TurnEvent,
    text: string,
    spokenChunk: string,
    diagnosticId?: string,
    diagnosticIds?: string[],
    beforeInject?: () => boolean | Promise<boolean>,
  ): Promise<"stop" | "seed" | "handled" | "keep-reading" | "echo"> {
    const traceIds = diagnosticIds ?? [diagnosticId];
    const intent = classifyReadingGap(text);
    log(`heard mid-read: ${spokenPreview(text)} -> ${intent}`);
    // Echo guard runs AFTER classification and ONLY for would-be prompts: a
    // command like "stop reading" naturally overlaps a message about reading,
    // and dismissing it as echo was exactly what broke stop (live). Commands
    // are always honored; only long injectable prose can be a real echo.
    if (intent === "prompt" && spokenChunk && wordOverlapRatio(text, spokenChunk) > 0.6) {
      log(`barge echo guard: mic heard the reading itself (${spokenPreview(text)})`);
      emitRecorderTraces(traceIds, { intent: "echo", bufferCountAfterReduction: 0 });
      return "echo";
    }
    if (intent === "prompt" && text.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).length <= 3) {
      // a 1-3 word fragment mid-read ("I thought...") is someone starting
      // to talk, not a prompt — stop reading and hand them the mic instead
      // of injecting the fragment (observed live: killed the read AND sent junk)
      log("short mid-read fragment — pausing the reading to listen properly");
      for (const id of traceIds) updateRecorderTrace(id, { intent: "prompt", bufferCountAfterReduction: 1 });
      return "seed";
    }
    switch (intent) {
      case "stop":
        emitRecorderTraces(traceIds, { intent: "stop", bufferCountAfterReduction: 0 });
        return "stop";
      case "discard":
        emitRecorderTraces(traceIds, { intent: "discard", bufferCountAfterReduction: 0 });
        markInjected(event.sessionId); // "no response" also suppresses the follow-up needs-you nag
        await speak(cfg, "Okay.", event.label, false, event.sessionId);
        return "handled";
      case "prompt":
        for (const id of traceIds) updateRecorderTrace(id, { intent: "prompt", bufferCountAfterReduction: 0 });
        // A composer dictation goes BACK to the app, not into the session.
        // Same capture, same transcription, different destination — which is
        // the whole feature: it lets spoken and typed text be one message
        // instead of two, and lets you edit what you said before sending it.
        if (event.compose) {
          publishDictation(text, event.sessionId);
          log(`dictated → composer (${text.length} chars)`);
          return "handled";
        }
        await deliver(event, text, diagnosticIds ?? diagnosticId, beforeInject, heardBy(event));
        return "handled";
      default:
        emitRecorderTraces(traceIds, { intent, bufferCountAfterReduction: 0 });
        return "keep-reading"; // repeat/continue: just keep going
    }
  }

  /** Commands (continue/repeat/cancel) keep the mic cycling; a real prompt injects; silence idles. */
  async function conversationLoop(
    event: TurnEvent,
    pendingHeard = "",
    pendingDiagnosticId?: string,
    pendingDiagnosticIds?: string[],
    announcedCapture?: RecorderHandle,
    announcedCaptureParent?: string,
    suppliedTraceParent?: string,
    suppliedNextTraceSequence?: () => number,
    autoTurn = false, // true only for the automatic turn-end path — the mic is gate-able; a wake is not
    pauseGeneration = pause.capture(),
  ): Promise<void> {
    const interruptedByPause = (): boolean => pause.interrupted(pauseGeneration);
    const reciteOnly = event.type === "recite";
    let lastSpoken = event.announce;
    let sentences: string[] | null = null;
    let cursor = 0; // derived from the actual announcement once the full reply is loaded
    // Recite is read-only: keyboard controls may still cancel it, but it never
    // arms a barge/gap recorder or transitions into a normal dictation session.
    let bargeOff = reciteOnly; // also set when the echo guard proves the threshold is too low for this room
    let falseTriggers = 0; // noise blips that cancelled speech but transcribed to nothing
    const seededSegments: Array<{
      text: string;
      diagnosticId?: string;
      diagnosticIds: string[];
      finalizedAt?: number;
    }> = [];
    // A wake just reopens the mic (per the README); it must NOT recite the last
    // message from the top — the user says "continue" if they want to hear it.
    let skipReading = startsConversationByListening(event, Boolean(announcedCapture)) || interruptedByPause();
    let initialDictationCapture = announcedCapture;
    let initialCaptureParent = announcedCaptureParent;
    let deferredInitialExternal: ExternalDictationAction | undefined;
    let gapHandoff: { session: listen.RuntimeDictationSession; hooks: listen.ListenHooks; done(): void } | undefined;
    const traceParent = suppliedTraceParent ?? announcedCaptureParent ?? createRecorderParent("conversation");
    let localTraceSequence = 0;
    const nextTraceSequence = suppliedNextTraceSequence ?? (() => ++localTraceSequence);

    try {
    // A normal cancelled read has no recorder ownership to settle. An adopted
    // barge capture is the exception: attach it below, then abort the session.
    if (interruptedByPause() && !announcedCapture) return;

    const interruptReadForManualReply = (): Promise<void> => interruptForManualReply(
      replyCursor(event),
      () => cfg.interruptOnManualReply,
    );

    // Load + split the full message once, resuming after what the announcement
    // actually covered. Shared by the read-full phase and "continue".
    const ensureSentences = async (): Promise<string[]> => {
      if (!sentences) {
        const reply = await lastReplyFor(event.transcriptPath!, event.sessionId, deps.window(event.sessionId));
        sentences = splitSentences(stripMarkdown(reply.text));
        cursor = autoTurn
          ? event.review ? sentences.length : countCoveredSentences(event.announce, sentences)
          : countCoveredSentences(event.announce, sentences);
        // Said once, before what is left, when the branch was not told apart (A8).
        if (reply.shared) sentences = withSharedNote(sentences, cursor);
        const text = sentences.join(" ");
        updateReadingProgress(text, sentences.slice(0, cursor).join(" ").length);
      }
      return sentences;
    };

    // Something said while the announcement was playing (announce barge-in)
    if (pendingHeard) {
      const action = await onReadingUtterance(
        event,
        pendingHeard,
        event.announce,
        pendingDiagnosticId,
        pendingDiagnosticIds,
        () => !interruptedByPause(),
      );
      if (interruptedByPause()) return;
      if (action === "handled") return;
      if (action === "stop") skipReading = true;
      if (action === "seed") {
        const diagnosticIds = (pendingDiagnosticIds ?? [pendingDiagnosticId])
          .filter((id): id is string => Boolean(id));
        const diagnosticId = pendingDiagnosticId ?? diagnosticIds[0];
        seededSegments.push({
          text: pendingHeard,
          ...(diagnosticId ? { diagnosticId } : {}),
          diagnosticIds,
        });
        skipReading = true;
      }
      if (action === "echo") bargeOff = true;
    }

    // Read-full phase: keep speaking chunks. You can interject two ways:
    // in the short gap between chunks, or by BARGING IN while it speaks —
    // a high-threshold recorder runs during playback and kills the speech
    // the moment your voice (louder than speaker bleed) starts.
    if (consumeStopKey()) {
      skipReading = true; // spacebar during the announcement
      if (initialDictationCapture) deferredInitialExternal = "spacebar";
    }

    if (
      !skipReading
      && (cfg.readFull || reciteOnly)
      && event.type !== "needs-you"
      && event.transcriptPath
    ) {
      sentences = await ensureSentences();
      if (interruptedByPause()) return;
      reading: while (cursor < sentences.length) {
        if (interruptedByPause()) return;
        await interruptReadForManualReply();
        if (interruptedByPause()) return;
        // gap between chunks: with barging available it's just a beat; with
        // barging off (echo/noise) or disabled, it's the only voice interrupt,
        // so keep it real
        const noVoiceInterrupt = bargeOff || !cfg.bargeThresholdPct;
        const gapSecs = reciteOnly
          ? 0
          : noVoiceInterrupt ? Math.max(cfg.gapSecs, 0.6) : cfg.gapSecs;
        if (gapSecs > 0) {
          // A read gap precedes the conversation reducer/hooks, so it must not
          // briefly expose the previous completed turn's transcript prefix.
          resetConversationTranscriptPrefix();
          setState("listening", event.label);
          let gapExternal: ExternalDictationAction | undefined;
          let resolveGapDone!: () => void;
          const gapDone = new Promise<void>((resolve) => {
            resolveGapDone = resolve;
          });
          let gapActive: typeof activeDictation = null;
          let gapResult!: Awaited<ReturnType<typeof listenGap>>;
          const gapHooks: listen.ListenHooks = {};
          try {
            if (!(await reserveNormalMic())) break reading;
            if (interruptedByPause()) {
              normalMicReserved = false;
              return;
            }
            if (stopKey) {
              deferredInitialExternal = "spacebar";
              normalMicReserved = false;
              break reading;
            }
            // Conservative before listenGap synchronously starts its controller;
            // onSessionStarted replaces this flag with the concrete session.
            micOpen = true;
            normalMicReserved = false;
            gapResult = await listenGap(cfg, gapSecs, {
              handoff: true,
              hooks: gapHooks,
              parent: traceParent,
              traceSequence: nextTraceSequence,
              onSessionStarted(gapSession) {
                let closing = false;
                gapActive = {
                  session: gapSession,
                  requestExternal(action, barrierReason) {
                    gapExternal ??= action;
                    if (closing || gapSession.state !== "running") return;
                    closing = true;
                    gapSession.requestBarrier(barrierReason ?? `gap-${action}`);
                  },
                  done: gapDone,
                };
                activeDictation = gapActive;
                micOpen = true;
              },
            });
            if (gapResult.activeSession) {
              gapHandoff = { session: gapResult.activeSession, hooks: gapHooks, done: resolveGapDone };
              // The gap deadline belongs to reading. Replace it before any
              // asynchronous dictation setup can let that short window fire.
              gapHandoff.session.setIdleWindowSecs(
                classifyReadingGap(gapResult.text) === "stop" ? cfg.listenWindowSecs : cfg.holdSubmitSecs,
                gapResult.finalizedAt,
              );
            }
          } finally {
            normalMicReserved = false;
            if (!gapHandoff) {
              if (activeDictation === gapActive) activeDictation = null;
              micOpen = false;
              resolveGapDone();
            }
          }
          if (interruptedByPause()) {
            emitRecorderTraces(
              gapResult.diagnosticIds ?? [gapResult.diagnosticId],
              { intent: "pause", bufferCountAfterReduction: 0 },
            );
            return;
          }
          const {
            text: gapText,
            error: gapError,
            diagnosticId: gapDiagnosticId,
            diagnosticIds: gapDiagnosticIds,
          } = gapResult;
          const stoppedByKey = consumeStopKey();
          const external = gapExternal ?? (stoppedByKey ? "spacebar" : undefined);
          if (gapError) {
            // Settled here, ahead of the spacebar and the handoff, because both
            // of those turn what was captured into a submitted prompt: the gap
            // collector returns successful text AND the error beside it. The
            // fragment is recovered for review, never sent.
            emitRecorderTraces(gapDiagnosticIds ?? [gapDiagnosticId], { intent: "transcription-error", bufferCountAfterReduction: 0 });
            recordDaemonError(
              "dictation",
              "Dictation incomplete. Review the recovered draft or retry before sending.",
              event.sessionId,
              { stage: "gap" },
            );
            const warning = recoverIncompleteDictation(event, gapText ? [gapText] : []);
            if (!shuttingDown && !interruptedByPause()) {
              await speak(cfg, warning, event.label, false, event.sessionId);
            }
            return;
          }
          if (external) {
            const diagnosticIds = (gapDiagnosticIds ?? [gapDiagnosticId])
              .filter((id): id is string => Boolean(id));
            if (gapText) {
              for (const id of diagnosticIds) {
                updateRecorderTrace(id, { intent: "prompt", bufferCountAfterReduction: 1 });
              }
              const diagnosticId = gapDiagnosticId ?? diagnosticIds[0];
              seededSegments.push({
                text: gapText,
                ...(diagnosticId ? { diagnosticId } : {}),
                diagnosticIds,
              });
            } else {
              emitRecorderTraces(diagnosticIds, {
                intent: `gap-${external}`,
                bufferCountAfterReduction: 0,
              });
            }
            deferredInitialExternal = external;
            break reading; // spacebar during the gap
          }
          if (gapHandoff) {
            // Keep both the hot successor and the serial STT worker. Commands
            // enter the reducer too, so any TTS waits for its drain barrier.
            if (classifyReadingGap(gapText) !== "stop") {
              const diagnosticIds = (gapDiagnosticIds ?? [gapDiagnosticId]).filter((id): id is string => Boolean(id));
              seededSegments.push({ text: gapText, diagnosticId: gapDiagnosticId, diagnosticIds, finalizedAt: gapResult.finalizedAt });
            } else {
              emitRecorderTraces(gapDiagnosticIds ?? [gapDiagnosticId], { intent: "stop", bufferCountAfterReduction: 0 });
              gapHandoff.session.setIdleWindowSecs(cfg.listenWindowSecs, gapResult.finalizedAt);
            }
            break reading;
          }
          if (gapText) {
            const action = await onReadingUtterance(
              event,
              gapText,
              "",
              gapDiagnosticId,
              gapDiagnosticIds,
              () => !interruptedByPause(),
            );
            if (interruptedByPause()) return;
            if (action === "stop") break reading;
            if (action === "seed") {
              const diagnosticIds = (gapDiagnosticIds ?? [gapDiagnosticId])
                .filter((id): id is string => Boolean(id));
              const diagnosticId = gapDiagnosticId ?? diagnosticIds[0];
              seededSegments.push({
                text: gapText,
                ...(diagnosticId ? { diagnosticId } : {}),
                diagnosticIds,
              });
              break reading;
            }
            if (action === "handled") return;
          } else {
            emitRecorderTraces(gapDiagnosticIds ?? [gapDiagnosticId], { intent: "gap-empty", bufferCountAfterReduction: 0 });
          }
        }
        await interruptReadForManualReply();
        if (interruptedByPause()) return;
        const chunk = sentences.slice(cursor, cursor + cfg.continueSentences).join(" ");
        lastSpoken = chunk;
        const result = await speakInterruptible(
          event,
          chunk,
          bargeOff,
          traceParent,
          nextTraceSequence,
          interruptedByPause,
        );
        if (shuttingDown) return;
        // The cursor advances ONLY when a chunk is spoken in full (below). Every
        // early exit here leaves it at this chunk's start, so a "stop" followed
        // by "continue" re-reads this chunk rather than skipping ahead.
        if (result.initialCapture) {
          initialDictationCapture = result.initialCapture;
          initialCaptureParent = result.captureParent;
          // The capture has already been adopted, so it must enter the
          // controller even when the same keypress also cancelled playback.
          if (consumeStopKey()) deferredInitialExternal = "spacebar";
          break reading;
        }
        if (interruptedByPause()) return;
        if (consumeStopKey()) {
          emitRecorderTrace(result.diagnosticId, { intent: "spacebar", bufferCountAfterReduction: 0 });
          break reading; // spacebar: guaranteed stop
        }
        if (result.cut && !result.heard) {
          // false trigger: re-speak the same chunk (cursor unmoved);
          // a second blip in one read means the room is noisy, gaps only
          falseTriggers++;
          if (falseTriggers >= 2) {
            bargeOff = true;
            log("two noise blips cancelled speech — barge-in off for this read");
          }
          continue;
        }
        if (!result.heard) {
          cursor += cfg.continueSentences; // spoken in full — advance to the next chunk
          updateReadingProgress(
            sentences.join(" "),
            sentences.slice(0, Math.min(cursor, sentences.length)).join(" ").length,
          );
          continue;
        }
        const action = await onReadingUtterance(
          event,
          result.heard,
          chunk,
          result.diagnosticId,
          result.diagnosticIds,
          () => !interruptedByPause(),
        );
        if (interruptedByPause()) return;
        if (action === "stop") break reading;
        if (action === "seed") {
          seededSegments.push({
            text: result.heard,
            ...(result.diagnosticId ? { diagnosticId: result.diagnosticId } : {}),
            diagnosticIds: (result.diagnosticIds ?? [result.diagnosticId])
              .filter((id): id is string => Boolean(id)),
          });
          break reading;
        }
        if (action === "handled") return;
        // interrupted for nothing (echo / keep-reading): re-speak the chunk,
        // with barging off for the rest of this read if it was echo
        if (action === "echo") bargeOff = true;
      }
    }

    if (reciteOnly) return;

    // A shutdown can complete an active read-gap barrier while this function is
    // awaiting it. Never open a fresh controller after shutdown took its
    // recorder/controller snapshot.
    if (shuttingDown) {
      emitRecorderTraces(
        seededSegments.flatMap((segment) => segment.diagnosticIds),
        { intent: "shutdown", bufferCountAfterReduction: null },
      );
      return;
    }
    if (interruptedByPause() && !initialDictationCapture) {
      emitRecorderTraces(
        seededSegments.flatMap((segment) => segment.diagnosticIds),
        { intent: "pause", bufferCountAfterReduction: 0 },
      );
      return;
    }

    // One controller spans the whole dictation exchange. SoX keeps producing
    // ordered paths while the single worker transcribes older paths; only the
    // reducer mutates held text or authorizes a cue/TTS/injection at a barrier.
    const reducer = new DictationReducer({ holdSubmit: cfg.holdSubmit });
    const reportArmed = (): void => {
      if (!micRequestedAt) return;
      const took = Date.now() - micRequestedAt;
      micRequestedAt = null;
      log(`mic armed ${(took / 1000).toFixed(1)}s after the press`);
    };
    const dictationHooks = listenHooks(
      event.label,
      () => reducer.snapshot.buffer.map((segment) => segment.text).join(" "),
      undefined,
      reportArmed,
    );
    if (gapHandoff) Object.assign(gapHandoff.hooks, dictationHooks);
    const session = gapHandoff?.session ?? createDictationSession(cfg, dictationHooks, {
      parent: traceParent ?? initialCaptureParent,
      traceSequence: nextTraceSequence,
    });
    const barrierRequests = new Map<number, number>();
    let timeoutRequestId: number | undefined;
    let reductionSequence = 0;
    let terminal = false;
    let incompleteDictation: string[] | null = null;
    let incompleteWarning: string | undefined;
    let deferredExternal: ExternalDictationAction | undefined;
    let deferredExternalBarrierReason: string | undefined;
    let awaitingInitialBarge = Boolean(initialDictationCapture);
    let emptyBargeBarrierId: number | undefined;
    const pendingTimeoutDiagnosticIds: string[] = [];
    const seedDiagnosticGroups = new Map<string, string[]>();
    let resolveDictationDone!: () => void;
    const dictationDone = new Promise<void>((resolve) => {
      resolveDictationDone = resolve;
    });
    let manualReplyEvent!: ReplyCursor;
    let manualReplyGuard: ManualReplyListenGuard | null = null;
    let manualReplyWatch: Promise<void> | null = null;
    let manualReplyWatchError: unknown;
    const interruptedByManualReply = (): boolean => manualReplyGuard?.interrupted === true;

    const applyEffects = (
      effects: DictationReducerEffect[],
      options: { timeoutOwnsBarrier?: boolean } = {},
    ): DictationActionReadyEffect | undefined => {
      let ready: DictationActionReadyEffect | undefined;
      for (const effect of effects) {
        if (effect.type === "trace") {
          const tracePatch = {
            intent: effect.intent,
            bufferCountAfterReduction: effect.bufferCountAfterReduction,
          };
          for (const diagnosticId of expandDiagnosticIds([effect.diagnosticId])) {
            if (effect.intent === "empty-transcript") emitRecorderTrace(diagnosticId, tracePatch);
            else updateRecorderTrace(diagnosticId, tracePatch);
          }
        } else if (effect.type === "request-barrier") {
          if (options.timeoutOwnsBarrier) {
            timeoutRequestId = effect.requestId;
          } else {
            const ticket = session.requestBarrier(effect.reason);
            barrierRequests.set(ticket.id, effect.requestId);
          }
        } else if (effect.type === "action-ready") {
          ready = effect;
        }
      }
      return ready;
    };

    const beginExternalAction = (action: ExternalDictationAction, barrierReason?: string): void => {
      const effects = reducer.requestExternalAction(action);
      if (!effects.length) {
        deferredExternal ??= action;
        deferredExternalBarrierReason ??= barrierReason;
        return;
      }
      if (barrierReason) {
        for (const effect of effects) {
          if (effect.type === "request-barrier") effect.reason = barrierReason;
        }
      }
      applyEffects(effects);
    };

    const requestExternal = (action: ExternalDictationAction, barrierReason?: string): void => {
      // An idle session here means executeAction is speaking. Queue the stop;
      // the event loop will create its FIFO barrier after playback completes.
      if (session.state !== "running" || reducer.snapshot.pendingAction) {
        deferredExternal ??= action;
        deferredExternalBarrierReason ??= barrierReason;
        return;
      }
      beginExternalAction(action, barrierReason);
    };
    let attachedInitialCapture = Boolean(gapHandoff);
    if (initialDictationCapture) {
      // Ownership was transferred out of the barge helper already. Attach and
      // establish controller ownership synchronously before any transcript or
      // audio-gate await can leave this adopted SoX process hot.
      micOpen = true;
      try {
        session.start(initialDictationCapture);
        attachedInitialCapture = true;
        bargeHandoffOpen = false;
      } catch (error) {
        micOpen = false;
        void Promise.resolve(killActiveRecorders()).catch(() => {});
        bargeHandoffOpen = false;
        throw error;
      }
      activeDictation = { session, requestExternal, done: dictationDone };
      if (interruptedByPause()) {
        void session.abort().catch((error) => log(`pause interrupt cleanup failed: ${error}`));
      }
    }
    // Started here, awaited where it is USED — never before the mic opens.
    //
    // The baseline calls countUserPrompts, which on a cold cache reads the
    // whole transcript: measured at 3.8s on the user's 189MB conch session. The
    // daemon log shows what that costs from the outside — a wake at 23:18:44
    // and `listening` at 23:18:56, TWELVE seconds after the click, then three
    // on the next wake once the cache was warm. The reader is incremental for
    // appends, so only the first scan is expensive; the bug is that the first
    // scan sat between arming the recorder and telling anyone it was listening.
    //
    // Nothing needs it to OPEN a microphone. It is needed when the manual-reply
    // guard is built, which is after listening has begun, so it is awaited
    // there. It cannot reject into an unhandled rejection while it waits: a
    // failure degrades to the event's own values, the same shape the paused
    // branch already uses.
    const manualReplyBaseline: Promise<ReplyCursor> =
      interruptedByPause()
        ? Promise.resolve(replyCursor(event))
        : manualReplyListenBaseline({ ...replyCursor(event), type: event.type }).catch((error) => {
          log(`transcript baseline failed, replies may not interrupt: ${error}`);
          return replyCursor(event);
        });
    if (interruptedByPause() && !initialDictationCapture) return;

    const expandDiagnosticIds = (ids: Iterable<string>): string[] => {
      const expanded: string[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        for (const grouped of seedDiagnosticGroups.get(id) ?? [id]) {
          if (!seen.has(grouped)) {
            seen.add(grouped);
            expanded.push(grouped);
          }
        }
      }
      return expanded;
    };

    const emitTerminalRows = (action: DictationActionReadyEffect): void => {
      emitRecorderTraces(expandDiagnosticIds(action.actionDiagnosticIds));
      emitRecorderTraces(expandDiagnosticIds(action.discardedDiagnosticIds));
    };

    const executeAction = async (
      action: DictationActionReadyEffect,
    ): Promise<"resume" | "done" | "manual-reply"> => {
      if (shuttingDown || interruptedByPause()) {
        emitRecorderTraces(expandDiagnosticIds([
          ...action.payloadDiagnosticIds,
          ...action.actionDiagnosticIds,
          ...action.discardedDiagnosticIds,
        ]), interruptedByPause() ? { intent: "pause", bufferCountAfterReduction: 0 } : {});
        return "done";
      }
      switch (action.action) {
        case "send":
        case "timeout":
        case "spacebar": {
          if (action.payload) {
            if (event.compose) {
              publishDictation(action.payload, event.sessionId);
              return "done";
            }
            if (interruptedByPause()) return "done";
            const delivered = await deliver(
              event,
              action.payload,
              expandDiagnosticIds(action.finalSubmittedDiagnosticIds),
              async () => {
                if (interruptedByPause()) return false;
                if (manualReplyGuard && !(await manualReplyGuard.closeBeforeSubmit())) return false;
                return !interruptedByPause();
              },
              heardBy(event),
            );
            if (!delivered) return interruptedByPause() ? "done" : "manual-reply";
            if (delivered === true) await micCue(cfg, "sent");
          } else {
            emitTerminalRows(action);
            await micCue(cfg, "close");
          }
          if (action.action === "spacebar") consumeStopKey();
          return "done";
        }
        case "discard": {
          emitTerminalRows(action);
          markInjected(event.sessionId);
          await speak(cfg, "Okay.", event.label, false, event.sessionId);
          if (interruptedByPause()) return "done";
          return action.shouldResume ? "resume" : "done";
        }
        case "repeat":
          emitTerminalRows(action);
          await speak(cfg, lastSpoken, event.label, false, event.sessionId);
          if (interruptedByPause()) return "done";
          return "resume";
        case "continue": {
          emitTerminalRows(action);
          if (!event.transcriptPath) {
            await speak(cfg, "I don't have the full message for this one.", event.label, false, event.sessionId);
            if (interruptedByPause()) return "done";
            return "resume";
          }
          const full = await ensureSentences();
          if (interruptedByPause()) return "done";
          const chunk = full.slice(cursor, cursor + cfg.continueSentences).join(" ");
          if (!chunk) {
            await speak(cfg, "That's the whole message.", event.label, false, event.sessionId);
            if (interruptedByPause()) return "done";
            return "resume";
          }
          lastSpoken = chunk;
          await speak(cfg, chunk, event.label, false, event.sessionId);
          if (interruptedByPause()) return "done";
          cursor += cfg.continueSentences;
          updateReadingProgress(
            full.join(" "),
            full.slice(0, Math.min(cursor, full.length)).join(" ").length,
          );
          return "resume";
        }
      }
    };

    // Mic gate (auto turns only): the bell + read already happened — you got the
    // heads-up. Now, only open the mic if you're NOT handling this by keyboard.
    // Skip it when you're actively typing (idle < grace) OR you already sent a text
    // reply to this session (userRespondedSince). A wake is explicit and never gated.
    if (autoTurn && !initialDictationCapture && !gapHandoff && !deferredInitialExternal) {
      const idle = cfg.typingGraceSecs > 0 ? await idleSeconds() : null;
      if (interruptedByPause()) return;
      const activelyTyping = idle !== null && idle < cfg.typingGraceSecs;
      const responded = activelyTyping ? false : await userRespondedSince(event.transcriptPath, event.mark, sharedWindow(event.sessionId));
      if (interruptedByPause()) return;
      const gone = await sessionGone(event.sessionId);
      if (interruptedByPause()) return;
      if (activelyTyping || responded || gone) {
        emitRecorderTraces(
          seededSegments.flatMap((segment) => segment.diagnosticIds),
          { intent: "text-handled", bufferCountAfterReduction: null },
        );
        if (gone) return log(`mic held — "${event.label}" closed`);
        return log(activelyTyping
          ? `mic held — you're typing (space or \`conch wake\` to talk to "${event.label}")`
          : `mic held — you replied to "${event.label}" by text`);
      }
    }

    // The phone owns the EAR as well as the voice. This is the main listen
    // path and it never consulted the lease: the log shows the claim landing
    // and the Mac opening its mic in the same second anyway, then both machines
    // transcribing the user and both injecting. The gap was that only the
    // reading-gap branch of this loop ever called reserveNormalMic.
    // Another Mac holding this daemon's audio holds the ear too (C9b Cut B).
    if (audioLease.isPhone() || !audioHolder.isLocal()) {
      log(`mic held — ${audioLease.isPhone() ? "the phone" : "the other Mac"} has the ear ("${event.label}")`);
      emitRecorderTraces(
        seededSegments.flatMap((segment) => segment.diagnosticIds),
        { intent: "text-handled", bufferCountAfterReduction: null },
      );
      return;
    }
    if (!initialDictationCapture && !gapHandoff && !deferredInitialExternal) {
      // Fired, not awaited. This was the whole delay: the daemon's own timing
      // print says `mic cue took 3.9s` on a 3.9s open, so the courtesy sound
      // WAS the wait. A 0.56s tink costs ~0.8s of fixed afplay overhead in a
      // shell and considerably more here, where it contends with the warm TTS
      // worker for the audio device.
      //
      // It also read as dishonest: the cue's job is to tell you the mic is
      // open, and it was playing to completion BEFORE that was true. Firing it
      // means it now sounds at roughly the moment it describes.
      //
      // The trade, stated plainly: sox may arm while the tink is still audible
      // and capture a little of it, which the awaited 350ms decay used to
      // prevent. That is a short system sound, not speech, and VAD is there to
      // find speech — against a guaranteed multi-second delay on every single
      // press, which is what made the button feel broken. If a stray leading
      // token ever shows up in a transcript, this is the line that did it.
      // ...and not at all for a composer dictation, which is why the mic still
      // waited 1.4s after the await was removed. Firing the cue does not
      // decouple it: the very next thing on this path is reserveNormalMic,
      // which awaits `quiescent()` — the audio gate that keeps the mic shut
      // while conch is making any sound, and the reason the loop cannot hear
      // itself. The cue is a sound, so the gate correctly waits for it. The
      // measurements agreed exactly: `mic cue took 1.4s`, `mic armed 1.4s
      // after the press`.
      //
      // So the gate stays and the sound goes. Pressing a mic beside a text
      // field and watching it is already the feedback; a tink that costs a
      // second and a half of latency to say what the button just said is a bad
      // trade. A voice wake still cues, because there nothing is being watched.
      if (!event.compose) void micCue(cfg, "open");
      if (shuttingDown || interruptedByPause()) {
        emitRecorderTraces(
          seededSegments.flatMap((segment) => segment.diagnosticIds),
          {
            intent: interruptedByPause() ? "pause" : "shutdown",
            bufferCountAfterReduction: interruptedByPause() ? 0 : null,
          },
        );
        return;
      }
    }
    const initialWindow = seededSegments.length ? cfg.holdSubmitSecs : cfg.listenWindowSecs;
    // Deliberately carries no timing. This line prints when conch DECIDES to
    // listen, and the recorder has not been armed yet — so the "0.0s after the
    // press" it used to claim was true and useless: it measured the daemon
    // agreeing with itself. The number a person feels is press to armed, and
    // that is reported from the arm itself, below.
    log(`listening → "${event.label}" (start within ${initialWindow}s)${seededSegments.length ? " · holding" : ""}...`);
    if (shuttingDown || (interruptedByPause() && !initialDictationCapture)) return;
    let needsCapture = attachedInitialCapture || Boolean(initialDictationCapture)
      || (!deferredInitialExternal && !interruptedByPause());
    if (needsCapture && !attachedInitialCapture) {
      if (!(await reserveNormalMic())) return;
      if (interruptedByPause() && !initialDictationCapture) {
        normalMicReserved = false;
        return;
      }
      if (stopKey) {
        deferredInitialExternal ??= "spacebar";
        needsCapture = Boolean(initialDictationCapture); // an adopted barge must still attach, then drain
      }
      if (needsCapture) {
        micOpen = true;
        try {
          session.start(initialDictationCapture);
          bargeHandoffOpen = false;
        } catch (error) {
          micOpen = false;
          await Promise.resolve(killActiveRecorders()).catch(() => {});
          bargeHandoffOpen = false;
          throw error;
        } finally {
          normalMicReserved = false;
        }
      } else {
        normalMicReserved = false;
      }
    }
    activeDictation = { session, requestExternal, done: dictationDone };
    if (interruptedByPause() && session.state === "running") {
      void session.abort().catch((error) => log(`pause interrupt cleanup failed: ${error}`));
    } else if (session.state === "running") {
      manualReplyEvent = await manualReplyBaseline;
      manualReplyGuard = createManualReplyListenGuard(
        manualReplyEvent,
        session,
        dictationDone,
        () => cfg.interruptOnManualReply,
        () => {
          // Synchronous and before session.abort(): even a voice-submit barrier
          // already ahead in FIFO must not authorize an injection now.
          terminal = true;
        },
      );
      manualReplyWatch = manualReplyGuard.done.catch((error) => {
        manualReplyWatchError = error;
      });
    }

    // Establish controller ownership before reducing a seed. Non-hold mode can
    // request a terminal barrier immediately; after a drained gap external-stop,
    // the closed controller supplies that FIFO sentinel without reopening SoX.
    if (!interruptedByPause()) {
      for (const seed of seededSegments) {
        if (seed.diagnosticId) seedDiagnosticGroups.set(seed.diagnosticId, seed.diagnosticIds);
        applyEffects(reducer.consume({
          type: "transcript",
          sequence: ++reductionSequence,
          text: seed.text,
          ...(seed.diagnosticId ? { diagnosticId: seed.diagnosticId } : {}),
        }));
      }
      if (seededSegments.length) session.setIdleWindowSecs(cfg.holdSubmitSecs, seededSegments.at(-1)?.finalizedAt);
      if (deferredInitialExternal) {
        if (needsCapture) requestExternal(deferredInitialExternal);
        else beginExternalAction(deferredInitialExternal);
      }
    }

    try {
      while (!terminal) {
        const controllerEvent = await session.nextEvent();
        const pauseDisposition = pause.interceptDictationEvent(
          pauseGeneration,
          controllerEvent,
          session,
          (dropped) => {
            if (dropped.kind === "timeout") return;
            emitRecorderTrace(dropped.diagnosticId, {
              intent: "pause",
              bufferCountAfterReduction: 0,
            });
          },
        );
        if (pauseDisposition.intercepted) {
          terminal = pauseDisposition.terminal;
          continue;
        }
        if (interruptedByManualReply()) {
          if (controllerEvent.kind === "barrier") {
            session.acknowledge(controllerEvent);
          } else if (controllerEvent.kind !== "timeout") {
            emitRecorderTrace(controllerEvent.diagnosticId, {
              intent: "manual-reply",
              bufferCountAfterReduction: reducer.snapshot.buffer.length,
            });
          }
          continue;
        }
        let effects: DictationReducerEffect[] = [];

        if (controllerEvent.kind === "transcript") {
          const initialBargeResult = awaitingInitialBarge;
          awaitingInitialBarge = false;
          if (controllerEvent.cause === "timeout" && !controllerEvent.text) {
            if (controllerEvent.diagnosticId) pendingTimeoutDiagnosticIds.push(controllerEvent.diagnosticId);
            continue;
          }
          if (initialBargeResult && controllerEvent.text) {
            const readingIntent = classifyReadingGap(controllerEvent.text);
            const isEcho = readingIntent === "prompt"
              && lastSpoken
              && wordOverlapRatio(controllerEvent.text, lastSpoken) > 0.6;
            if (isEcho) {
              emitRecorderTrace(controllerEvent.diagnosticId, { intent: "echo", bufferCountAfterReduction: 0 });
              emptyBargeBarrierId = session.requestBarrier("barge-echo").id;
              continue;
            }
            if (readingIntent === "stop") {
              emitRecorderTrace(controllerEvent.diagnosticId, { intent: "stop", bufferCountAfterReduction: 0 });
              log(`heard mid-read: ${spokenPreview(controllerEvent.text)} -> stop`);
              continue; // reading is already stopped; keep the continuous mic open
            }
          }
          const heldBefore = reducer.snapshot.buffer.length;
          effects = reducer.consume({
            type: "transcript",
            sequence: ++reductionSequence,
            text: controllerEvent.text,
            ...(controllerEvent.diagnosticId ? { diagnosticId: controllerEvent.diagnosticId } : {}),
          });
          // Its words are in the committed prefix now (or were a command): the
          // partial that stood in for them can go.
          dictationHooks.settle();
          const trace = effects.find((effect) => effect.type === "trace");
          if (trace?.type === "trace") {
            log(`heard: ${spokenPreview(controllerEvent.text)} -> ${trace.intent}${reducer.snapshot.buffer.length ? " (holding)" : ""}`);
          }
          if (reducer.snapshot.buffer.length > heldBefore) {
            session.setIdleWindowSecs(cfg.holdSubmitSecs, controllerEvent.finalizedAt);
          }
          if (initialBargeResult && !controllerEvent.text) {
            emptyBargeBarrierId = session.requestBarrier("barge-empty").id;
          }
        } else if (controllerEvent.kind === "short") {
          if (controllerEvent.cause === "timeout" && controllerEvent.diagnosticId) {
            pendingTimeoutDiagnosticIds.push(controllerEvent.diagnosticId);
          } else {
            emitRecorderTrace(controllerEvent.diagnosticId, {
              intent: "false-start",
              bufferCountAfterReduction: reducer.snapshot.buffer.length,
            });
          }
          if (awaitingInitialBarge) {
            awaitingInitialBarge = false;
            emptyBargeBarrierId = session.requestBarrier("barge-empty").id;
          }
          continue;
        } else if (controllerEvent.kind === "timeout") {
          const diagnosticId = pendingTimeoutDiagnosticIds[0];
          if (diagnosticId) seedDiagnosticGroups.set(diagnosticId, [...pendingTimeoutDiagnosticIds]);
          effects = reducer.consume({
            type: "timeout",
            sequence: ++reductionSequence,
            ...(diagnosticId ? { diagnosticId } : {}),
          });
          pendingTimeoutDiagnosticIds.length = 0;
          applyEffects(effects, { timeoutOwnsBarrier: true });
          continue;
        } else if (controllerEvent.kind === "error") {
          dictationHooks.settle();
          emitRecorderTrace(controllerEvent.diagnosticId, {
            intent: `${controllerEvent.stage}-error`,
            bufferCountAfterReduction: reducer.snapshot.buffer.length,
          });
          log(`listen error: ${controllerEvent.error}`);
          // A failed fragment cannot authorize a send, including one already
          // waiting behind this capture. Drain the recorder in finally and
          // recover every successful fragment for an explicit review/retry.
          incompleteDictation = reducer.snapshot.buffer.map((segment) => segment.text);
          recordDaemonError(
            "dictation",
            "Dictation incomplete. Review the recovered draft or retry before sending.",
            event.sessionId,
            { stage: controllerEvent.stage },
          );
          terminal = true;
          continue;
        } else {
          const requestId = barrierRequests.get(controllerEvent.id)
            ?? (controllerEvent.reason === "timeout" ? timeoutRequestId : undefined);
          effects = reducer.consume({
            type: "barrier",
            sequence: ++reductionSequence,
            id: String(controllerEvent.id),
            reason: controllerEvent.reason,
            ...(requestId !== undefined ? { requestId } : {}),
          });
          session.acknowledge(controllerEvent);
          barrierRequests.delete(controllerEvent.id);
          if (controllerEvent.reason === "timeout") timeoutRequestId = undefined;
        }

        const action = applyEffects(effects);
        if (!action && controllerEvent.kind === "barrier" && controllerEvent.id === emptyBargeBarrierId) {
          emptyBargeBarrierId = undefined;
          micOpen = false;
          // A hot successor can reduce a real command before this older
          // echo/empty barrier. Its correlated barrier owns the next action;
          // never resume through it or the controller still has an unacked gate.
          if (reducer.snapshot.pendingAction) continue;

          // Real prompt-like tail also disproves the false trigger. Keep it in
          // the held buffer and resume silently instead of self-hearing a replay.
          if (!shuttingDown && reducer.snapshot.buffer.length === 0) {
            await speak(cfg, lastSpoken, event.label, false, event.sessionId);
          }
          if (interruptedByPause()) {
            terminal = true;
            continue;
          }
          if (interruptedByManualReply()) continue;
          if (deferredExternal) {
            const external = deferredExternal;
            const barrierReason = deferredExternalBarrierReason;
            deferredExternal = undefined;
            deferredExternalBarrierReason = undefined;
            beginExternalAction(external, barrierReason);
          } else {
            if (!(await reserveNormalMic())) {
              terminal = true;
              continue;
            }
            if (interruptedByPause()) {
              normalMicReserved = false;
              terminal = true;
              continue;
            }
            if (interruptedByManualReply()) {
              normalMicReserved = false;
              continue;
            }
            if (deferredExternal) {
              const external = deferredExternal;
              const barrierReason = deferredExternalBarrierReason;
              deferredExternal = undefined;
              deferredExternalBarrierReason = undefined;
              normalMicReserved = false;
              beginExternalAction(external, barrierReason);
              continue;
            }
            if (interruptedByPause()) {
              normalMicReserved = false;
              terminal = true;
              continue;
            }
            micOpen = true;
            try {
              session.resume();
            } catch (error) {
              micOpen = false;
              throw error;
            } finally {
              normalMicReserved = false;
            }
            setState("listening", event.label);
          }
          continue;
        }
        if (!action && controllerEvent.kind === "barrier" && deferredExternal && session.state === "idle") {
          const external = deferredExternal;
          const barrierReason = deferredExternalBarrierReason;
          deferredExternal = undefined;
          deferredExternalBarrierReason = undefined;
          beginExternalAction(external, barrierReason);
          continue;
        }
        if (!action) continue;
        micOpen = false;
        if (interruptedByPause()) {
          terminal = true;
          continue;
        }
        if (!action.shouldResume && !action.payload && manualReplyGuard) {
          if (!(await manualReplyGuard.closeBeforeSubmit())) {
            emitRecorderTraces(expandDiagnosticIds([
              ...action.payloadDiagnosticIds,
              ...action.actionDiagnosticIds,
              ...action.discardedDiagnosticIds,
            ]), { intent: "manual-reply", bufferCountAfterReduction: 0 });
            continue;
          }
          if (interruptedByPause()) {
            terminal = true;
            continue;
          }
        }
        if (!action.shouldResume) activeDictation = null;
        let result: "resume" | "done" | "manual-reply";
        try {
          result = await executeAction(action);
        } catch (error) {
          // A cue/playback/injection failure must not strand rows after the
          // reducer has cleared its buffer. deliver() remains the only path
          // that annotates finalSubmittedPayload; this is disposition only.
          emitRecorderTraces(expandDiagnosticIds([
            ...action.payloadDiagnosticIds,
            ...action.actionDiagnosticIds,
            ...action.discardedDiagnosticIds,
          ]));
          throw error;
        }
        if (interruptedByPause()) {
          terminal = true;
          continue;
        }
        if (result === "manual-reply") {
          emitRecorderTraces(expandDiagnosticIds([
            ...action.payloadDiagnosticIds,
            ...action.actionDiagnosticIds,
            ...action.discardedDiagnosticIds,
          ]), { intent: "manual-reply", bufferCountAfterReduction: 0 });
        }
        if (result === "manual-reply" || interruptedByManualReply()) {
          terminal = true;
          continue;
        }
        if (result === "done") {
          terminal = true;
        } else {
          if (deferredExternal) {
            const external = deferredExternal;
            const barrierReason = deferredExternalBarrierReason;
            deferredExternal = undefined;
            deferredExternalBarrierReason = undefined;
            beginExternalAction(external, barrierReason);
            continue;
          }
          session.setIdleWindowSecs(cfg.holdSubmitSecs);
          if (!(await reserveNormalMic())) {
            terminal = true;
            continue;
          }
          if (interruptedByPause()) {
            normalMicReserved = false;
            terminal = true;
            continue;
          }
          if (interruptedByManualReply()) {
            normalMicReserved = false;
            terminal = true;
            continue;
          }
          if (deferredExternal) {
            const external = deferredExternal;
            const barrierReason = deferredExternalBarrierReason;
            deferredExternal = undefined;
            deferredExternalBarrierReason = undefined;
            normalMicReserved = false;
            beginExternalAction(external, barrierReason);
            continue;
          }
          if (interruptedByPause()) {
            normalMicReserved = false;
            terminal = true;
            continue;
          }
          micOpen = true;
          try {
            session.resume();
          } catch (error) {
            micOpen = false;
            throw error;
          } finally {
            normalMicReserved = false;
          }
          activeDictation = { session, requestExternal, done: dictationDone };
          setState("listening", event.label);
        }
      }
    } finally {
      if (session.state === "running" || session.state === "draining") {
        const ticket = session.requestBarrier("conversation-exit");
        let exitBarrierReached = false;
        const exitIntent = interruptedByPause()
          ? "pause"
          : interruptedByManualReply()
            ? "manual-reply"
            : "conversation-exit";
        while (true) {
          const pendingEvent = await session.nextEvent();
          if (pendingEvent.kind === "transcript") {
            if (incompleteDictation && pendingEvent.text) incompleteDictation.push(pendingEvent.text);
            emitRecorderTrace(pendingEvent.diagnosticId, {
              intent: exitIntent,
              bufferCountAfterReduction: reducer.snapshot.buffer.length,
            });
          } else if (pendingEvent.kind === "short") {
            emitRecorderTrace(pendingEvent.diagnosticId, {
              intent: interruptedByPause()
                ? "pause"
                : interruptedByManualReply()
                  ? "manual-reply"
                  : "conversation-exit-short",
              bufferCountAfterReduction: reducer.snapshot.buffer.length,
            });
          } else if (pendingEvent.kind === "error") {
            emitRecorderTrace(pendingEvent.diagnosticId, {
              intent: interruptedByPause()
                ? "pause"
                : interruptedByManualReply()
                  ? "manual-reply"
                  : `${pendingEvent.stage}-error`,
              bufferCountAfterReduction: reducer.snapshot.buffer.length,
            });
          } else if (pendingEvent.kind === "barrier") {
            session.acknowledge(pendingEvent);
            if (pendingEvent.id === ticket.id) exitBarrierReached = true;
            if (exitBarrierReached && session.state !== "draining") break;
          }
        }
        await ticket.done;
      }
      activeDictation = null;
      micOpen = false;
      bargeHandoffOpen = false;
      if (incompleteDictation && !shuttingDown && !interruptedByPause() && !interruptedByManualReply()) {
        incompleteWarning = recoverIncompleteDictation(event, incompleteDictation);
      }
      const pendingIds = expandDiagnosticIds(
        reducer.snapshot.buffer.flatMap((segment) => segment.diagnosticId ? [segment.diagnosticId] : []),
      );
      if (interruptedByPause()) {
        emitRecorderTraces(pendingIds, { intent: "pause", bufferCountAfterReduction: 0 });
      } else if (interruptedByManualReply()) {
        emitRecorderTraces(pendingIds, { intent: "manual-reply", bufferCountAfterReduction: 0 });
      } else {
        emitRecorderTraces(pendingIds);
      }
      resolveDictationDone();
    }
    if (manualReplyWatch) await manualReplyWatch;
    if (manualReplyWatchError && !(manualReplyWatchError instanceof ManualReplyInterrupt)) {
      throw manualReplyWatchError;
    }
    if (interruptedByManualReply() || manualReplyWatchError instanceof ManualReplyInterrupt) {
      log(`closed mic for "${event.label}" — you replied by text`);
    }
    if (incompleteWarning && !shuttingDown && !interruptedByPause() && !interruptedByManualReply()) {
      // Recovery is already published and the mic drained. A failed warning
      // must never prevent the words from reaching their addressed composer.
      await speak(cfg, incompleteWarning, event.label, false, event.sessionId);
    }
    } finally {
      // Covers every early return between gap transfer and the normal loop's
      // cleanup (pause, shutdown, remote ear, or setup failure).
      if (gapHandoff) {
        const session = gapHandoff.session;
        try {
          if (session.state === "running" || session.state === "draining") {
            const ticket = session.requestBarrier("handoff-exit");
            let exitBarrierReached = false;
            while (true) {
              const pending = await session.nextEvent();
              if (pending.kind === "barrier") {
                session.acknowledge(pending);
                if (pending.id === ticket.id) exitBarrierReached = true;
                if (exitBarrierReached && session.state !== "draining") break;
              }
            }
            await ticket.done;
          }
        } finally {
          if (activeDictation?.session === session) activeDictation = null;
          micOpen = false;
          gapHandoff.done();
        }
      }
    }
  }

  /**
   * The four-way decision, by voice (B5).
   *
   * Announce the tool and what it wants, listen, and press what a person
   * would press: "yes" is Enter on the highlighted row, "no" is Escape, "no,
   * use main instead" is Escape and then the alternative typed as the next
   * prompt, and "always" walks Down to the don't-ask-again row — after a
   * second spoken yes, because that one outlives the prompt and is the only
   * blind two-key walk through a menu conch cannot see. Unclear is re-asked
   * once, then left for the keyboard with the row still saying what it needs.
   */
  async function permissionLoop(event: TurnEvent, ask: PendingApproval, pauseGeneration: number): Promise<void> {
    const interruptedByPause = (): boolean => pause.interrupted(pauseGeneration);
    const transcriptPath = event.transcriptPath;
    let stale = false;
    const currentApproval = (allowResolved = false): boolean => {
      if (stale || shuttingDown || interruptedByPause()) return false;
      const current = approvalShowing(event.sessionId, transcriptPath);
      if ((allowResolved && !current) || (ask.id && current?.id === ask.id
        && current.name === ask.name && current.summary === ask.summary)) return true;
      stale = true;
      log(`permission changed or resolved for "${event.label}" — dropping the old voice answer`);
      return false;
    };
    const stillPending = (): boolean => currentApproval();
    const say = async (text: string): Promise<void> => {
      if (stillPending()) await speak(cfg, text, event.label, false, event.sessionId);
    };
    if (!stillPending()) return;
    log(`permission from "${event.label}": ${ask.name} — ${ask.summary}`);
    if (cfg.revealOnTurn && event.pid) void raiseWindow(event.pid, "permission");
    await ringBell();
    if (!stillPending()) return;
    await say(approvalAnnounce(event.label, ask));
    if (!stillPending() || consumeStopKey()) return;
    // APPROVAL_KEYS are the rows of Claude Code's dialog. Codex's approval UI
    // is not that dialog, so the blind key walk below must never be aimed at
    // one: announced, and the row says it needs you, but the answer is yours.
    if (ask.answerable === false) return;
    // The same holds as an announced turn: the ear is elsewhere, or you are typing.
    if (audioLease.isPhone() || !audioHolder.isLocal()) {
      return log(`mic held — ${audioLease.isPhone() ? "the phone" : "the other Mac"} has the ear ("${event.label}")`);
    }
    const idle = cfg.typingGraceSecs > 0 ? await idleSeconds() : null;
    if (!stillPending()) return;
    if (idle !== null && idle < cfg.typingGraceSecs) {
      return log(`mic held — you're typing (answer "${event.label}" by keyboard)`);
    }
    let heard = await listenForApproval(event, stillPending);
    if (!stillPending() || !heard) return;
    let answer = classifyApprovalAnswer(heard);
    if (!answer) {
      log(`heard: ${spokenPreview(heard.join(" "))} -> unclear, asking once more`);
      await say(APPROVAL_REASK);
      if (!stillPending()) return;
      heard = await listenForApproval(event, stillPending);
      if (!stillPending() || !heard) return;
      answer = classifyApprovalAnswer(heard);
    }
    if (!answer) {
      log(`heard: ${spokenPreview(heard.join(" "))} -> unclear, leaving "${event.label}" for the keyboard`);
      return void (await say(APPROVAL_KEYBOARD));
    }
    log(`heard: ${spokenPreview(heard.join(" "))} -> ${answer.kind}`);
    if (answer.kind === "always") {
      // Never granted by voice (see APPROVAL_NO_ALWAYS); asked once more for yes or no.
      await say(APPROVAL_NO_ALWAYS);
      if (!stillPending()) return;
      heard = await listenForApproval(event, stillPending);
      if (!stillPending() || !heard) return;
      answer = classifyApprovalAnswer(heard);
      if (!answer || answer.kind === "always") {
        log(`heard: ${spokenPreview(heard.join(" "))} -> no once or no, leaving "${event.label}" for the keyboard`);
        return void (await say(APPROVAL_KEYBOARD));
      }
      log(`heard: ${spokenPreview(heard.join(" "))} -> ${answer.kind}`);
    }
    for (const key of APPROVAL_KEYS[answer.kind]) {
      if (!stillPending()) return;
      const { via, interrupted } = await injectKey(cfg, event.pid, key, stillPending);
      if (interrupted || interruptedByPause()) return;
      if (via === "none") return void (await say("Could not reach the session's window to answer — do it by hand."));
      log(`sent ${key} via ${via}`);
      await Bun.sleep(150); // let the dialog move before the next key
      if (key === "Down" && !stillPending()) return;
    }
    if (answer.kind === "instead") {
      // Our Escape may have resolved this ask. A new ask still cannot receive
      // the alternative, including one arriving while input routing awaits.
      const mayTypeAlternative = (): boolean => currentApproval(true);
      if (!mayTypeAlternative()) return;
      await Bun.sleep(400);
      if (!mayTypeAlternative()) return;
      const receipt = createRecordOperation(deps.observeRecords, recordScope(event.sessionId, event.transcriptPath), "delivery", answer.text.length);
      receipt.emit("accepted", "alternative-prompt-accepted");
      let delivery: inject.InjectTextResult;
      // What he said to do instead, heard by the mic: his as any transcript is (`heardBy`), or not.
      const said = heardBy(event);
      deps.typed?.(event.sessionId, answer.text, said.origin, said.unconfirmed === true);
      try { delivery = await injectText(cfg, event.pid, answer.text, mayTypeAlternative); }
      catch (error) { receipt.emit("unknown", "delivery-outcome-unknown"); throw error; }
      const { via, interrupted } = delivery;
      const failed = Boolean(delivery.failed) || via === "none" || via === "clipboard";
      const staged = !failed && !interrupted && !cfg.autoSubmit;
      // Observe this direct send without adding retries or changing the permission
      // lifetime. The Escape above is a control action, not a prompt delivery.
      if (interrupted) receipt.emit("unknown", "delivery-interrupted");
      else if (failed) {
        receipt.emit("failed", delivery.reason ?? (via === "clipboard" ? "clipboard-fallback" : "delivery-failed"));
      } else if (staged) receipt.emit("staged", "staged-not-submitted");
      else receipt.emit("delivered", "transport-submitted");
      // The same settlement as every other delivery: only a submitted prompt is
      // bookkept as one, and anything short of that — interrupted, failed, left
      // on the clipboard, or staged for an explicit send — goes back to the
      // draft instead of existing nowhere.
      if (interrupted || failed || staged) publishDictation(answer.text, event.sessionId);
      if (interrupted || interruptedByPause()) return;
      if (via === "none") return void (await say("Could not type the alternative — do it by hand."));
      if (via === "clipboard") return void (await say("The alternative is on the clipboard — paste it into the session."));
      if (failed) return void (await say("Couldn't deliver that. Your words are in the draft. Review them before trying again."));
      if (staged) return void log(`staged the alternative in "${event.label}" via ${via} — waiting for explicit send`);
      markInjected(event.sessionId);
      log(`told "${event.label}" instead (${answer.text.length} chars) via ${via}`);
    }
  }

  /** One mic window for a permission answer: what was heard, or null when the window closed with nothing to decide (interrupted, spacebar, error, silence). */
  function listenForApproval(event: TurnEvent, stillPending: () => boolean): Promise<string[] | null> {
    return oneMicWindow(event.label, stillPending, "permission", "listening for yes, always, or no...");
  }

  /**
   * One mic window that belongs to no delivery: a permission answer's. Its cue, then the one
   * reservation every capture uses (`reserveNormalMic`, which waits on `speech.quiescent()`), then a dictation session
   * until the first words, a Stop, an error or silence. What was heard comes back to the caller, which decides what it
   * is; nothing here types, pastes or delivers. `tag` names the window in its traces and barriers.
   */
  async function oneMicWindow(label: string, stillPending: () => boolean, tag: "permission", announce: string): Promise<string[] | null> {
    const pauseGeneration = pause.capture();
    const interruptedByPause = (): boolean => pause.interrupted(pauseGeneration);
    if (shuttingDown || !stillPending()) return null;
    await micCue(cfg, "open");
    if (shuttingDown || interruptedByPause() || !stillPending()) return null;
    log(announce);
    const session = createDictationSession(
      cfg,
      listenHooks(label, () => ""),
      { tag },
    );
    const texts: string[] = [];
    const diagnosticIds: string[] = [];
    let closing = false;
    let externalReason: ExternalDictationAction | undefined;
    let listenError: string | undefined;
    let resolveWindowDone!: () => void;
    const windowDone = new Promise<void>((resolve) => {
      resolveWindowDone = resolve;
    });

    const requestExternal = (action: ExternalDictationAction, barrierReason?: string): void => {
      externalReason ??= action;
      if (closing) return;
      closing = true;
      session.requestBarrier(barrierReason ?? `${tag}-${action}`);
    };

    if (shuttingDown || !stillPending()) return null;
    if (!(await reserveNormalMic())) return null;
    if (interruptedByPause() || !stillPending()) {
      normalMicReserved = false;
      return null;
    }
    if (stopKey) {
      normalMicReserved = false;
      consumeStopKey();
      await micCue(cfg, "close");
      log(`⏹ spacebar — closed the ${tag} mic`);
      return null;
    }
    micOpen = true;
    try {
      session.start();
    } catch (error) {
      micOpen = false;
      throw error;
    } finally {
      normalMicReserved = false;
    }
    activeDictation = { session, requestExternal, done: windowDone };
    // Keyboard resolution may produce no microphone event. Close promptly,
    // then drain normally; an in-flight transcript cannot revive this ask.
    const pendingWatch = setInterval(() => {
      if (!stillPending() && !closing) {
        closing = true;
        session.requestBarrier(`${tag}-stale`);
      }
    }, 120);
    try {
      while (true) {
        const controllerEvent = await session.nextEvent();
        const pauseDisposition = pause.interceptDictationEvent(
          pauseGeneration,
          controllerEvent,
          session,
          (dropped) => {
            if (dropped.kind === "timeout") return;
            emitRecorderTrace(dropped.diagnosticId, {
              intent: "pause",
              bufferCountAfterReduction: 0,
            });
          },
        );
        if (pauseDisposition.intercepted) {
          if (pauseDisposition.terminal) break;
          continue;
        }
        if (!stillPending()) {
          if (controllerEvent.kind === "barrier") session.acknowledge(controllerEvent);
          break;
        }
        if (controllerEvent.kind === "transcript") {
          if (controllerEvent.diagnosticId) diagnosticIds.push(controllerEvent.diagnosticId);
          if (controllerEvent.text) texts.push(controllerEvent.text);
          if (controllerEvent.text && !closing) {
            closing = true;
            session.requestBarrier(`${tag}-decision`);
          }
          continue;
        }
        if (controllerEvent.kind === "short") {
          emitRecorderTrace(controllerEvent.diagnosticId, {
            intent: controllerEvent.cause === "timeout" ? `${tag}-timeout` : "false-start",
            bufferCountAfterReduction: 0,
          });
          continue;
        }
        if (controllerEvent.kind === "timeout") {
          closing = true;
          continue;
        }
        if (controllerEvent.kind === "error") {
          listenError ??= controllerEvent.error;
          emitRecorderTrace(controllerEvent.diagnosticId, { intent: `${tag}-error`, bufferCountAfterReduction: 0 });
          if (!closing) {
            closing = true;
            session.requestBarrier(`${tag}-error`);
          }
          continue;
        }
        session.acknowledge(controllerEvent);
        break;
      }
    } finally {
      clearInterval(pendingWatch);
      if (session.state === "running" || session.state === "draining") {
        const ticket = session.requestBarrier(`${tag}-exit`);
        let exitBarrierReached = false;
        while (true) {
          const pendingEvent = await session.nextEvent();
          if (pendingEvent.kind === "transcript" && pendingEvent.diagnosticId) {
            diagnosticIds.push(pendingEvent.diagnosticId);
            if (pendingEvent.text) texts.push(pendingEvent.text);
          } else if (pendingEvent.kind === "short") {
            emitRecorderTrace(pendingEvent.diagnosticId, { intent: `${tag}-exit-short`, bufferCountAfterReduction: 0 });
          } else if (pendingEvent.kind === "error") {
            emitRecorderTrace(pendingEvent.diagnosticId, { intent: `${tag}-error`, bufferCountAfterReduction: 0 });
          } else if (pendingEvent.kind === "barrier") {
            session.acknowledge(pendingEvent);
            if (pendingEvent.id === ticket.id) exitBarrierReached = true;
            if (exitBarrierReached && session.state !== "draining") break;
          }
        }
        await ticket.done;
      }
      activeDictation = null;
      micOpen = false;
      resolveWindowDone();
    }

    if (interruptedByPause()) {
      emitRecorderTraces(diagnosticIds, { intent: "pause", bufferCountAfterReduction: 0 });
      return null;
    }
    if (!stillPending()) {
      emitRecorderTraces(diagnosticIds, { intent: `${tag}-stale`, bufferCountAfterReduction: 0 });
      return null;
    }
    if (externalReason) {
      emitRecorderTraces(diagnosticIds, { intent: `${tag}-${externalReason}`, bufferCountAfterReduction: 0 });
      if (externalReason === "spacebar") consumeStopKey();
      if (shuttingDown || !stillPending()) return null;
      await micCue(cfg, "close");
      log(`⏹ closed the ${tag} mic`);
      return null;
    }
    if (listenError) {
      emitRecorderTraces(diagnosticIds, { intent: `${tag}-error`, bufferCountAfterReduction: 0 });
      log(`listen error: ${listenError}`);
      return null;
    }
    if (!texts.length) {
      emitRecorderTraces(diagnosticIds, { intent: `${tag}-timeout`, bufferCountAfterReduction: 0 });
      await micCue(cfg, "close");
      log("no speech — back to idle");
      return null;
    }
    emitRecorderTraces(diagnosticIds, { intent: `${tag}-answer`, bufferCountAfterReduction: 0 });
    return texts;
  }

  /**
   * Stop a session mid-turn.
   *
   * Escape is what a person presses, and it is the only signal both Claude Code
   * and Codex agree on — neither exposes a "cancel" an outside process could
   * call, so conch presses the key the same way you would. Watching an agent go
   * down the wrong path with no way to stop it from your phone was the gap.
   *
   * The pid comes from the registry rather than the caller: a phone knows a
   * session by its id, and nothing off-machine should be able to name a process
   * to send keystrokes to.
   */
  async function interruptSession(event: TurnEvent): Promise<void> {
    const known = deps.window(event.sessionId);
    const label = known?.name || event.label || event.sessionId.slice(0, 8);
    const { via } = await injectKey(cfg, known?.pid, "Escape");
    if (via === "none") {
      log(`⚠ could not reach "${label}" to stop it`);
      recordDaemonError("interrupt", "Couldn't reach the session to stop it.", event.sessionId, { label });
      await speak(cfg, `Couldn't reach ${label} to stop it.`, label, false, event.sessionId);
      return;
    }
    log(`⏹ stopped "${label}" via ${via}`);
  }

  // Space remains the guaranteed stop while reciting or mid-exchange. Unlike
  // mode controls, it intentionally drains/submits every already-captured tail.
  function stop(src: string): void {
    // A held mic is the mic open: a Stop closes it. Its recorder stops, which releases the mic, and its holder still
    // reads what it caught. Nothing is armed for a turn that comes after.
    if (stopHeldMic) {
      stopHeldMic();
      log(`⏹ ${src} — closing the held mic`);
      return;
    }
    stopKey = true;
    speech.cancelCurrent();
    speech.cancelPendingAudio();
    activeDictation?.requestExternal("spacebar");
    log(activeDictation?.session.micOpen || micOpen ? `⏹ ${src} — closing mic` : `⏹ ${src} — stopped`);
  }

  return {
    handle,
    filePublication,
    speak,
    speakBlocker,
    capturing: normalMicOpen,
    holdMic,
    refusal: (event) => (event.type === "wake" && heldMic !== null ? `${heldMic} has the mic` : null),
    pendingApprovalFor: (sessionId, transcriptPath) => approvalShowing(sessionId, transcriptPath),
    heldQuestionFor: (sessionId) => heldQuestionShowing(sessionId),
    closeWorker: ({ sessionId, label }) => {
      agentClosedSessionIds.add(sessionId);
      // No hold: its exchange is not parked for replay.
      pause.interrupt({ sessionId });
      // Held for quiet mode, its dismissed row, or a resume still checking: each was filed when it was held.
      pause.discardSession(sessionId);
      sessionHeldTurns.delete(sessionId);
      dismissedHeldTurns.delete(sessionId);
      ledger.latestTurnBySession.delete(sessionId);
      if (ledger.lastTurn?.sessionId === sessionId) ledger.lastTurn = null;
      // Its own `conch agent speak`: playing or waiting for the lane, it stops; still queued, it is taken out, so nothing
      // rests on the id outliving its registry file. One already taken from the queue meets the check in `handle`.
      for (const asked of askedSpeech) if (asked.askedBy === sessionId) asked.cancel();
      // So are its replies, once filed (`fileQueuedReplies`), and what else it would have said. One with a deliverable
      // not yet filed stays, to be filed when it comes up.
      eventQueue.removePending((event) => (event.type === "speak" && event.askedBy === sessionId) || (event.sessionId === sessionId
        && (event.type === "working" || event.type === "needs-you" || (event.type === "turn-end" && (!event.review || filedAtClose.has(event))))));
      log(`an agent closed "${label}" (${sessionId}): nothing more of it is said`);
    },
    fileQueuedReplies: async (sessionId) => {
      // Not the one being handled now, which files itself.
      const queued = [eventQueue.active, ...eventQueue.pending].filter((event): event is TurnEvent => !!event && event !== handlingEvent
        && event.type === "turn-end" && event.sessionId === sessionId && !!event.review && !filedAtClose.has(event) && eventOrder.isCurrent(event));
      for (const event of queued) {
        filedAtClose.add(event);
        if (!(await fileTurn(event))) filedAtClose.delete(event);
      }
    },
    releaseClosedWorkers: (stillDismissed) => {
      const queued = [eventQueue.active, ...eventQueue.pending];
      for (const sessionId of agentClosedSessionIds) {
        if (stillDismissed.has(sessionId) || queued.some((event) => event?.sessionId === sessionId || event?.askedBy === sessionId)) continue;
        agentClosedSessionIds.delete(sessionId);
      }
    },
    stop,
    consumeStop: consumeStopKey,
    closeMic: (reason) => activeDictation?.requestExternal("spacebar", reason),
    close() {
      shuttingDown = true;
      // Close the controller's rearm gate synchronously before the daemon takes
      // its recorder snapshot. No await is allowed before this request.
      const dictationAtShutdown = activeDictation;
      dictationAtShutdown?.requestExternal("spacebar", "shutdown");
      return dictationAtShutdown?.done;
    },
    current: () => ({
      reciting: recitingEvent,
      handling: handlingEvent,
      handlingPauseGeneration,
      dictation: activeDictation?.session ?? null,
    }),
  };
}
