import type { AnswerKey } from "../src/agent-adapter.ts";
import { afterAll, describe, expect, test, setSystemTime } from "bun:test";
import { PromptSubmissions, promptDigest } from "../src/delivery-evidence.ts";
import { unwrapPastedContent } from "../src/conversation.ts";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config.ts";
import type { TurnEvent } from "../src/hook.ts";
import { captureVerdict, InboxFile, noteSend, type ChiefInbox } from "../src/chief-inbox.ts";
import { ChiefRouter } from "../src/chief-route.ts";
import { reviewVersions } from "../src/chief-review-versions.ts";
import { AudioHolder } from "../src/audio-holder.ts";
import { AudioSinkLease } from "../src/daemon.ts";
import { MISSING_GRACE_MS, SessionLedger } from "../src/session-ledger.ts";
import { PauseController } from "../src/pause-controller.ts";
import { SpeechManager, type SpeechBackend } from "../src/speech-manager.ts";
import type { WatchdogProcess } from "../src/audio-watchdog.ts";
import { DictationController, type CapturedAudio, type DictationEvent, type RecorderHandle } from "../src/dictation-controller.ts";
import type { InjectTextResult } from "../src/inject.ts";
import * as realInject from "../src/inject.ts";
import { hasUnreapedUIChild, runUICommand } from "../src/pasteboard.ts";
import { startBackgroundProcess } from "../src/background-sessions.ts";
import { paneTarget, resolveTmux } from "../src/tmux-binary.ts";
import { probeCommand } from "../src/probe.ts";
import { WAIT_MS, waitFor as waitUntil } from "./wait-for.ts";
import { shellQuote } from "../src/agent-adapter.ts";
import type { ProviderCommandResult } from "../src/provider-rename.ts";
import { collectContinuousResult, createDictationSession, type ListenHooks, type ListenResult, type RuntimeDictationSession } from "../src/listen.ts";
import { addressParkedWindow, registrySnapshot, type SessionInfo } from "../src/sessions.ts";
import { buildPanelModel, buildPublishedState, reviewReady, UNAPPROVE_WINDOW_MS, type SessionReview } from "../src/panel.ts";
import { approvedInjectEvent, HeldApprovalMessages, reviewApprovalActions } from "../src/review-approval.ts";
import { reviewIdentity } from "../src/records-receipts.ts";
import { deliverableFacts } from "../src/deliverables.ts";
import { deliverableStoreDir } from "../src/deliverable-store.ts";
import { injectDeliveryReceipt } from "../src/control-server.ts";

/** A filed deliverable as the daemon stamps it: the same identity and facts, from the same recipe. */
const filedAs = <R extends { summary: string; link?: string; at: number }>(sessionId: string, review: R, version = 1) =>
  ({ ...review, id: reviewIdentity(sessionId, review), ...deliverableFacts(review), version });
/** The same deliverable as a row publishes it: how its kind was decided stays in the ledger. */
const onWire = <R extends { kindSource?: unknown }>({ kindSource: _decided, ...wire }: R) => wire;
/** The daemon re-checks a deliverable's file, so the one these tests publish has to exist. */
const HERO_V3 = join(mkdtempSync(join(tmpdir(), "conch-voice-loop-hero-")), "hero-v3.png");
/**
 * The session's own folder, where HERO_V3 is its live work. Without one, a file in a temp folder is
 * filed as conch's own copy (deliverable-store.ts), and these tests are about identity, not copies.
 */
const HERO_DIR = join(HERO_V3, "..");
writeFileSync(HERO_V3, "png");
afterAll(() => rmSync(join(HERO_V3, ".."), { recursive: true, force: true }));
import { voiceFor } from "../src/speak.ts";
import { getLiveState, setState } from "../src/status.ts";
import {
  APPROVAL_KEYBOARD,
  APPROVAL_NO_ALWAYS,
  APPROVAL_REASK,
  approvalAnnounce,
  approvalDetail,
} from "../src/approval.ts";
import { createVoiceLoop, type VoiceLoop, type VoiceLoopDeps } from "../src/voice-loop.ts";
import type { DeadTarget, TargetToCheck } from "../src/dead-target.ts";
import { EventQueue } from "../src/event-queue.ts";
import type { RecordObservation } from "../src/records-receipts.ts";

/**
 * The voice loop, executed. `runDaemon` still runs in no test, but since cut
 * four the loop is a function of its dependencies: a real SpeechManager over
 * a backend that records every utterance, a real ledger, lease, holder and
 * PauseController, and a terminal and an ear that touch nothing. No sox, no
 * osascript, no daemon. Most of these were exact-text guards on daemon.ts.
 */

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function waitFor(what: string, condition: () => boolean, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** A dictation session that hears what its script says and nothing else. */
class FakeSession {
  state: "idle" | "running" | "draining" = "idle";
  readonly micOpen = false;
  started = 0;
  readonly #queued: DictationEvent[] = [];
  readonly #waiting: Array<(event: DictationEvent) => void> = [];
  #barriers = 0;

  constructor(private readonly heard: string[], private readonly order: string[]) {}

  start(): void {
    this.started++;
    this.state = "running";
    this.order.push("start");
    for (const text of this.heard) {
      this.#deliver({ kind: "transcript", text, rawPath: "", finalBytes: 0 } as DictationEvent);
    }
  }
  hear(text: string): void {
    this.#deliver({ kind: "transcript", text, rawPath: "", finalBytes: 32_000 } as DictationEvent);
  }
  resume(): void {
    this.state = "running";
  }
  nextEvent(): Promise<DictationEvent> {
    const next = this.#queued.shift();
    return next ? Promise.resolve(next) : new Promise((resolve) => this.#waiting.push(resolve));
  }
  acknowledge(): void {
    this.state = "idle";
  }
  requestBarrier(reason: string) {
    const id = ++this.#barriers;
    this.#deliver({ kind: "barrier", id, reason });
    return { id, reason, done: Promise.resolve() };
  }
  requestTimeout() {
    return this.requestBarrier("timeout");
  }
  readonly windows: number[] = [];
  setIdleWindowSecs(seconds: number): void { this.windows.push(seconds); }
  async abort(): Promise<void> {
    this.state = "idle";
  }
  #deliver(event: DictationEvent): void {
    const waiter = this.#waiting.shift();
    if (waiter) waiter(event);
    else this.#queued.push(event);
  }
}

interface Options {
  hostedSend?: VoiceLoopDeps["hostedSend"];
  observeRecords?: VoiceLoopDeps["observeRecords"];
  reviewFiled?: VoiceLoopDeps["reviewFiled"];
  cfg?: Partial<Config>;
  paused?: boolean;
  /** Utterances play until the test finishes them. */
  holdSpeech?: boolean;
  failSpeech?: (text: string) => boolean;
  /** Cues play until the test ends them. */
  holdCues?: boolean;
  sessionGone?: (sessionId: string) => boolean | Promise<boolean>;
  window?: (sessionId: string) => SessionInfo | undefined;
  freshStatus?: (sessionId: string) => Promise<string | undefined>;
  /** Where the session's transcript says it is now; absent means the daemon reads no transcript. */
  sessionFolder?: (sessionId: string) => string | undefined;
  inject?: (text: string) => InjectTextResult;
  key?: (key: string) => InjectTextResult;
  answerKeys?: (keys: readonly AnswerKey[]) => InjectTextResult;
  /** What the session's terminal shows; absent means conch can't read it (today's rules). */
  screen?: () => string | null;
  /** The dead-target check (`dead-target.ts`); absent means none runs. */
  deadTarget?: NonNullable<NonNullable<VoiceLoopDeps["terminal"]>["deadTarget"]>;
  /** The picker takes the keys without recording an answer, as one laid out unlike the measured one did. */
  pickerIgnoresKeys?: boolean;
  beforeKey?: (key: string) => void | Promise<void>;
  command?: (line: string) => ProviderCommandResult;
  /** One script per mic window, in order. */
  heard?: string[][];
  gap?: (...args: Parameters<NonNullable<VoiceLoopDeps["ear"]>["listenGap"]>) => ListenResult | Promise<ListenResult>;
  dictationSession?: () => RuntimeDictationSession;
  /** The ledger to run over: a restarted daemon's, restored from its reviews file. */
  ledger?: SessionLedger;
  /** What macOS says of the daemon's Accessibility; absent means the loop is never told, as before. */
  accessibilityTrusted?: boolean;
  /** The agent's hook reports (`delivery-evidence.ts`); absent means a send with no transcript is trusted, as before. */
  promptSubmitted?: VoiceLoopDeps["promptSubmitted"];
  /** Told of each prompt as it is typed, with whose it was (chief-inbox.ts). */
  typed?: VoiceLoopDeps["typed"];
  chiefNoticeReady?: VoiceLoopDeps["chiefNoticeReady"];
  /** Whether a speaker is playing while the mic listens; absent means nothing is asked. */
  otherOutput?: VoiceLoopDeps["otherOutput"];
  /** Where a session's transcript is now, looked up again. */
  transcriptFor?: VoiceLoopDeps["transcriptFor"];
  /** The conversation a process holds now, by its registry file; absent means a send watches only the id it addressed. */
  processConversation?: VoiceLoopDeps["processConversation"];
  /** Every session that reported these words since; with `liveSessionIds`, a viewer's new job can confirm a send. */
  promptSubmittedBy?: VoiceLoopDeps["promptSubmittedBy"];
  /** The panel's rows now. */
  liveSessionIds?: VoiceLoopDeps["liveSessionIds"];
  /** A real terminal in place of the recording one, and real waits: the end-to-end tests over tmux. */
  terminal?: VoiceLoopDeps["terminal"];
  realTime?: boolean;
  /** Brings a parked background agent back before a send (parked-jobs.ts); absent means none is. */
  bringBackParked?: VoiceLoopDeps["bringBackParked"];
  /** The daemon's pause, resume and explicit speak; absent means they do nothing. */
  control?: VoiceLoopDeps["control"];
}

function harness(options: Options = {}) {
  setState("idle");
  const cfg: Config = {
    ...loadConfig({ env: {}, settingsPath: `/tmp/conch-voice-loop-test-${process.pid}/settings.json` }),
    bargeThresholdPct: 0,
    readFull: false,
    bell: false,
    micCues: false,
    revealOnTurn: false,
    awayAfterSecs: 0,
    typingGraceSecs: 0,
    voiceQa: false,
    ...options.cfg,
  };
  const order: string[] = [];
  const said: string[] = [];
  const playing = new Map<string, { finish(): void; cancelled: boolean }>();
  const backend: SpeechBackend = {
    speakCancellable: (_cfg, text) => {
      said.push(text);
      order.push(`said:${text}`);
      if (options.failSpeech?.(text)) throw new Error("synthetic speech failure");
      const done = deferred();
      const entry = { finish: () => done.resolve(), cancelled: false };
      playing.set(text, entry);
      if (!options.holdSpeech) done.resolve();
      return { done: done.promise, cancel: () => { entry.cancelled = true; done.resolve(); } };
    },
    stopSpeaking() {},
  };
  const cues: string[] = [];
  const cueExits: Array<(code: number) => void> = [];
  const spawnAudio = (command: string[]): WatchdogProcess => {
    const path = command.at(-1)!;
    cues.push(path);
    order.push(`cue:${path}`);
    const exited = deferred<number>();
    cueExits.push(exited.resolve);
    if (!options.holdCues) exited.resolve(0);
    return { exited: exited.promise, kill: () => exited.resolve(137) };
  };
  // The daemon's gate throws on an open mic; recording lets a test read the verdict.
  const violations: string[] = [];
  let voice!: VoiceLoop;
  const speech = new SpeechManager(backend, async (operation, task) => {
    if (voice.capturing()) violations.push(operation);
    return task();
  }, { spawnAudio, warn: () => {}, observeRecords: options.observeRecords });
  const ledger = options.ledger ?? new SessionLedger();
  const lease = new AudioSinkLease();
  const holder = new AudioHolder();
  // Its view of the exchange as the daemon gives it.
  const pause = new PauseController({
    initialPaused: options.paused ?? false,
    pending: ledger.pending,
    currentTurn: () => voice.current().reciting ?? voice.current().handling,
    currentTurnGeneration: () => voice.current().handlingPauseGeneration,
    activeSession: () => voice.current().dictation,
    cancelCurrentSpeech: () => speech.cancelCurrent(),
    cancelPendingAudio: () => speech.cancelPendingAudio(),
    persist: () => {},
    render: () => {},
    setModeState: () => {},
    log: () => {},
    speak: async () => {},
    liveSessionIds: async () => null,
    userRespondedSince: async () => false,
    enqueue: () => {},
  });
  const logs: string[] = [];
  const presented: unknown[][] = [];
  const latch: Array<string | undefined> = [];
  const errors: unknown[][] = [];
  const texts: string[] = [];
  /** The pid each text was typed at: the process the loop thinks holds the session. */
  const textPids: Array<number | undefined> = [];
  const keys: string[] = [];
  const keyPids: Array<number | undefined> = [];
  const answered: AnswerKey[][] = [];
  const commands: string[] = [];
  const clipboard: string[] = [];
  const gone: string[] = [];
  const sessions: FakeSession[] = [];
  const hooks: ListenHooks[] = [];
  const heard = [...(options.heard ?? [])];
  let barges = 0;
  // The daemon's queue, draining into this loop as the daemon's does; tests that submit through it see turns wait.
  const queue = new EventQueue({
    handle: (event) => voice.handle(event),
    handoffOrder: () => "oldest",
    prioritized: new Set(),
    shuttingDown: () => false,
    consumeStopKey: () => voice.consumeStop(),
    onError: (event, error) => void errors.push(["queue", event.type, error]),
    onIdle: () => {},
    log: () => {},
    trace: () => {},
  });
  const deps: VoiceLoopDeps = {
    observeRecords: options.observeRecords,
    reviewFiled: options.reviewFiled,
    hostedSend: options.hostedSend,
    cfg,
    ...(options.realTime ? {} : { sleep: async () => {} }),
    log: (message) => void logs.push(message),
    ledger,
    pause,
    queue,
    speech,
    audio: { lease, holder },
    quietOverrideBlocked: () => false,
    window: options.window ?? (() => undefined),
    ...(options.freshStatus ? { freshStatus: options.freshStatus } : {}),
    ...(options.sessionFolder ? { sessionFolder: async (sessionId: string) => options.sessionFolder!(sessionId) } : {}),
    sessionGone: async (sessionId) => {
      gone.push(sessionId);
      return options.sessionGone ? await options.sessionGone(sessionId) : false;
    },
    render: () => {},
    presentElsewhere: (...args) => void presented.push(args),
    phoneLatch: { arm: (text) => void latch.push(text), clear: () => void latch.push("clear") },
    raiseWindow: async () => true,
    reportError: (...args) => void errors.push(args),
    prewarmEar: () => void order.push("prewarm"),
    control: options.control ?? (async () => {}),
    ...(options.accessibilityTrusted === undefined ? {} : { accessibilityTrusted: () => options.accessibilityTrusted! }),
    ...(options.promptSubmitted ? { promptSubmitted: options.promptSubmitted } : {}),
    ...(options.typed ? { typed: options.typed } : {}),
    ...(options.chiefNoticeReady ? { chiefNoticeReady: options.chiefNoticeReady } : {}),
    ...(options.otherOutput ? { otherOutput: options.otherOutput } : {}),
    ...(options.transcriptFor ? { transcriptFor: options.transcriptFor } : {}),
    ...(options.processConversation ? { processConversation: options.processConversation } : {}),
    ...(options.promptSubmittedBy ? { promptSubmittedBy: options.promptSubmittedBy } : {}),
    ...(options.liveSessionIds ? { liveSessionIds: options.liveSessionIds } : {}),
    ...(options.bringBackParked ? { bringBackParked: options.bringBackParked } : {}),
    terminal: options.terminal ?? {
      injectText: async (_cfg, pid, text, beforeInject) => {
        texts.push(text);
        textPids.push(pid);
        order.push(`text:${text}`);
        if (beforeInject && !(await beforeInject())) return { via: "none", interrupted: true };
        return options.inject?.(text) ?? { via: "tmux" };
      },
      injectKey: async (_cfg, pid, key, beforeInject) => {
        await options.beforeKey?.(key);
        if (beforeInject && !(await beforeInject())) return { via: "none", interrupted: true };
        keys.push(key);
        keyPids.push(pid);
        order.push(`key:${key}`);
        return options.key?.(key) ?? { via: "tmux" };
      },
      injectKeys: async (_cfg, _pid, sequence) => {
        answered.push([...sequence]);
        order.push("answer");
        // What Claude Code writes once its picker takes the keys.
        if (!options.pickerIgnoresKeys && latestTranscript) {
          appendFileSync(latestTranscript, JSON.stringify({ type: "user", toolUseResult: { answers: {} } }) + "\n");
        }
        return options.answerKeys?.(sequence) ?? { via: "tmux" };
      },
      injectProviderCommand: async (_cfg, _target, line) => {
        commands.push(line);
        return options.command?.(line) ?? { kind: "delivered", via: "tmux" };
      },
      toClipboard: async (text) => void clipboard.push(text),
      ...(options.screen ? { readSessionScreen: async () => options.screen!() } : {}),
      ...(options.deadTarget ? { deadTarget: options.deadTarget } : {}),
    },
    ear: {
      createDictationSession: (_cfg, listenHooks = {}) => {
        hooks.push(listenHooks);
        if (options.dictationSession) return options.dictationSession();
        const session = new FakeSession(heard.shift() ?? [], order);
        sessions.push(session);
        return session as unknown as RuntimeDictationSession;
      },
      listenGap: async (...args) => options.gap?.(...args) ?? { text: "" },
      armBargeRecorder: () => {
        barges++;
        throw new Error("these tests never arm a barge recorder");
      },
      killActiveRecorders: () => undefined,
    },
  };
  voice = createVoiceLoop(deps);
  return {
    voice, cfg, ledger, lease, holder, speech, said, playing, cues, cueExits, violations, order, queue,
    logs, presented, latch, errors, texts, textPids, keys, keyPids, answered, commands, clipboard, gone, sessions, hooks,
    barges: () => barges,
    /** The daemon's registry pass when only `live` are listed: what is gone is forgotten, and closed workers let go. */
    registryPass: (live: string[]) => {
      ledger.forgetGone(new Set(live));
      voice.releaseClosedWorkers(ledger.dismissedSessionIds);
    },
  };
}

type Harness = ReturnType<typeof harness>;

/** State events reach the loop only after intake accepted them (`eventOrder.accept`). */
function accepted(h: Harness, event: TurnEvent): TurnEvent {
  h.ledger.eventOrder.accept(event);
  return event;
}

const turnEnd = (over: Partial<TurnEvent> = {}): TurnEvent => ({
  type: "turn-end", sessionId: "s1", label: "alpha", announce: "alpha: the build is green.", eventAt: 1, ...over,
});
const wake = (over: Partial<TurnEvent> = {}): TurnEvent => ({
  type: "wake", sessionId: "s1", label: "alpha", announce: "", origin: "user", ...over,
});
const interrupt = (): TurnEvent => ({ type: "interrupt", sessionId: "s1", label: "alpha", announce: "", origin: "user" });
const inject = (text: string, over: Partial<TurnEvent> = {}): TurnEvent => ({
  type: "inject", sessionId: "s1", label: "alpha", announce: text, origin: "user", ...over,
});

/** The transcript a test made last: the one its session's picker writes answers to. */
let latestTranscript: string | undefined;
function transcript(...lines: unknown[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "conch-voice-loop-")), "session.jsonl");
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return latestTranscript = path;
}
const assistant = (...content: unknown[]) => ({ type: "assistant", message: { role: "assistant", content } });
const user = (...content: unknown[]) => ({ type: "user", message: { role: "user", content } });
const bash = { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "git push origin main", description: "Push" } };
const ask = { name: "Bash", summary: "git push origin main" };
const pendingBash = () => transcript(user({ type: "text", text: "push it" }), assistant(bash));
const permission = (path: string, over: Partial<TurnEvent> = {}): TurnEvent => ({
  type: "needs-you", ntype: "permission_prompt", sessionId: "s1", label: "alpha", announce: "", transcriptPath: path, eventAt: 1, ...over,
});
const busy = () => ({ sessionId: "s1", status: "busy" }) as SessionInfo;

describe("operation-owned record observations", () => {
  test("delivery captures the original native owner and reports transport evidence without prompt content", async () => {
    const events: RecordObservation[] = [];
    let nativeId = "native-before";
    const h = harness({
      observeRecords: (event) => events.push(event),
      window: () => ({ ...busy(), backend: "codex", agentSessionId: nativeId }),
      inject: () => { nativeId = "native-after"; return { via: "tmux" }; },
    });
    expect(await h.voice.handle(inject("sensitive message"))).toBe(true);
    const delivery = events.filter(({ kind }) => kind === "delivery");
    expect(delivery.map(({ state }) => state)).toEqual(["accepted", "delivered"]);
    expect(delivery.at(-1)?.code).toBe("transport-submitted");
    expect(delivery.map(({ nativeId }) => nativeId)).toEqual(["native-before", "native-before"]);
    expect(new Set(delivery.map(({ actionId }) => actionId)).size).toBe(1);
    expect(JSON.stringify(delivery)).not.toContain("sensitive message");
  });

  test("staging, known transport failure and thrown transport remain distinct receipts", async () => {
    // The code the receipt keeps IS the reason the sender is told, so the journal and
    // the sentence on the phone can never disagree about the same send.
    const scenarios: Array<{
      options: Options;
      result: boolean | "staged" | { delivered: false; reason: string };
      state: RecordObservation["state"];
      code: string;
    }> = [
      { options: { cfg: { autoSubmit: false } }, result: "staged", state: "staged", code: "staged-not-submitted" },
      { options: { inject: () => ({ via: "none", failed: true, reason: "automation-failed" }) }, result: { delivered: false, reason: "automation-failed" }, state: "failed", code: "automation-failed" },
      { options: { inject: () => { throw Error("synthetic uncertainty"); } }, result: { delivered: false, reason: "transport-error" }, state: "unknown", code: "transport-error" },
    ];
    for (const scenario of scenarios) {
      const events: RecordObservation[] = [];
      const h = harness({ ...scenario.options, observeRecords: (event) => events.push(event) });
      expect(await h.voice.handle(inject("test"))).toEqual(scenario.result);
      const delivery = events.filter(({ kind }) => kind === "delivery");
      expect(delivery.map(({ state }) => state)).toEqual(["accepted", scenario.state]);
      expect(delivery.at(-1)?.code).toBe(scenario.code);
    }
  });

  test("busy provider queuing and exhausted transcript confirmation record their actual evidence", async () => {
    const path = transcript(user({ type: "text", text: "prior" }));
    try {
      for (const busyNow of [true, false]) {
        const events: RecordObservation[] = [];
        const h = harness({ window: busyNow ? busy : undefined, observeRecords: (event) => events.push(event) });
        expect(await h.voice.handle(inject("next", { transcriptPath: path })))
          .toEqual(busyNow ? true : { delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
        const delivery = events.filter(({ kind }) => kind === "delivery");
        expect(delivery.map(({ state }) => state)).toEqual(["accepted", busyNow ? "delivered" : "unknown"]);
        expect(delivery.at(-1)?.code).toBe(busyNow ? "provider-input-queued" : "delivery-unconfirmed");
      }
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("a failed Return retry cannot disprove that the original submission landed", async () => {
    const path = transcript(user({ type: "text", text: "prior" }));
    try {
      for (const retry of [
        { via: "none", failed: true, reason: "front-window-changed" },
        { via: "none" },
      ] as const) {
        const events: RecordObservation[] = [];
        const h = harness({ key: () => retry, observeRecords: (event) => events.push(event) });
        expect(await h.voice.handle(inject("possibly submitted", { transcriptPath: path })))
          .toEqual({ delivered: false, reason: "reason" in retry ? retry.reason : "delivery-failed" });
        expect(h.texts).toEqual(["possibly submitted"]);
        expect(h.keys).toEqual(["Enter"]);
        const delivery = events.filter(({ kind }) => kind === "delivery");
        expect(delivery.map(({ state }) => state)).toEqual(["accepted", "unknown"]);
        expect(delivery.at(-1)?.code).toBe("reason" in retry ? retry.reason : "delivery-failed");
        expect(new Set(delivery.map(({ actionId }) => actionId)).size).toBe(1);
      }
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("provider commands have their own action and publication receipts follow accepted state only", async () => {
    const events: RecordObservation[] = [];
    const h = harness({ paused: true, observeRecords: (event) => events.push(event) });
    expect(await h.voice.handle(inject("/model"))).toBe(true);
    expect(events.map(({ state }) => state)).toEqual(["accepted", "delivered"]);
    events.length = 0;
    const published = (at: number): TurnEvent => ({
      type: "review-published", sessionId: "s1", label: "alpha", announce: "private announcement",
      eventAt: at, review: { summary: "private result", link: "https://example.test/private" },
    });
    await h.voice.handle(accepted(h, published(2_000)));
    await h.voice.handle(accepted(h, published(1_000)));
    expect(events.map(({ state }) => state)).toEqual(["published"]);
    expect(events[0]?.observedAt).toBe(2_000);
    expect(JSON.stringify(events)).not.toContain("private");
    expect(h.said).toEqual([]);
  });

  test("speech gets the event session and a broken receipt observer cannot change a send", async () => {
    const events: RecordObservation[] = [];
    const h = harness({ observeRecords: (event) => events.push(event) });
    await h.voice.speak(h.cfg, "read this", "display-only", true, "s1");
    expect(events.map(({ state }) => state)).toEqual(["queued", "started", "unknown"]);
    expect(events.every(({ sessionId }) => sessionId === "s1")).toBeTrue();
    const broken = harness({ observeRecords: () => { throw Error("optional journal unavailable"); } });
    expect(await broken.voice.handle(inject("still delivered"))).toBe(true);
  });
});

/**
 * A14. Immediate `handle` calls (the inject/interrupt path that skips the
 * drain) used to reset the shared `stopKey` and `micOpen` under a queued
 * exchange mid-await. Cut four pinned that as it behaved; these are the
 * flipped pins. Only events that start an exchange reset them now.
 */
describe("a shared transcript confirms only this window's send (finding 9)", () => {
  const KEY = "5e5e5e08-0008-4000-8000-000000000008#39889";
  const preamble = (bridge: string | undefined, leafUuid: string) => [
    { type: "last-prompt", leafUuid },
    ...(bridge ? [{ type: "bridge-session", bridgeSessionId: `cse_${bridge}` }] : []),
  ];
  const prompt = (uuid: string, parentUuid: string | null, text: string) =>
    ({ type: "user", uuid, parentUuid, message: { role: "user", content: text } });
  const reply = (uuid: string, parentUuid: string) =>
    ({ type: "assistant", uuid, parentUuid, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
  const windowA = (bridge?: string) => () => ({ sessionId: KEY, status: "idle", ...(bridge ? { bridgeSessionId: `session_${bridge}` } : {}) }) as SessionInfo;

  async function send(options: { sessionId: string; window?: () => SessionInfo; bridges: boolean; lands: "A" | "B" }) {
    const bridge = (name: string) => (options.bridges ? name : undefined);
    const path = transcript(...preamble(bridge("A"), "u1"), prompt("u1", null, "shared"), ...preamble(bridge("A"), "u1"), reply("a1", "u1"));
    const events: RecordObservation[] = [];
    try {
      const h = harness({
        window: options.window,
        observeRecords: (event) => events.push(event),
        inject: () => {
          const landed = options.lands === "A"
            ? [...preamble(bridge("A"), "a1"), prompt("u3", "a1", "A sends")]
            : [...preamble(bridge("B"), "a1"), prompt("u2", "a1", "B sends")];
          appendFileSync(path, landed.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
          return { via: "tmux" };
        },
      });
      const result = await h.voice.handle(inject("hello", { sessionId: options.sessionId, transcriptPath: path }));
      const last = events.filter(({ kind }) => kind === "delivery").at(-1);
      return { result, state: last?.state, code: last?.code, said: h.said, keys: h.keys };
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  }

  test("the other window's prompt does not confirm this window's send", async () => {
    expect(await send({ sessionId: KEY, window: windowA("A"), bridges: true, lands: "B" }))
      .toMatchObject({
        result: { delivered: false, reason: "delivery-unconfirmed", onClipboard: true },
        state: "unknown",
        code: "delivery-unconfirmed",
      });
  });

  test("this window's own prompt still confirms its send", async () => {
    expect(await send({ sessionId: KEY, window: windowA("A"), bridges: true, lands: "A" }))
      .toMatchObject({ result: true, state: "delivered", code: "transcript-advanced" });
  });

  test("a prompt nothing attributes reports unconfirmed, not delivered and not failed", async () => {
    for (const scenario of [
      { window: windowA(), bridges: true },
      { window: windowA("A"), bridges: false },
      { window: undefined, bridges: true },
    ]) {
      const outcome = await send({ sessionId: KEY, ...scenario, lands: "A" });
      // Nothing about the clipboard here: these words were not put on one.
      expect(outcome).toMatchObject({
        result: { delivered: false, reason: "delivery-unattributed" },
        state: "unknown",
        code: "delivery-unattributed",
      });
      expect(outcome.said.some((line) => line.includes("didn't send"))).toBe(false);
    }
  });

  /**
   * Rank 7's tail. An unattributable prompt is not a failure to retry: a prompt DID land,
   * and conch cannot tell whose it is. Pressing Return again types into a session that may
   * already have taken the words — so the keys stop the moment attribution comes back
   * unknown, and conch reports the uncertainty instead of acting on it.
   */
  test("an unattributable prompt stops the keys at once instead of re-pressing Return", async () => {
    const outcome = await send({ sessionId: KEY, window: windowA(), bridges: true, lands: "A" });
    expect(outcome.code).toBe("delivery-unattributed");
    expect(outcome.keys).toEqual([]);
  });

  test("a lone session confirms on any new prompt, as before", async () => {
    expect(await send({ sessionId: "s1", bridges: true, lands: "B" }))
      .toMatchObject({ result: true, state: "delivered", code: "transcript-advanced" });
  });
});

/**
 * Sends that went into the input box and never submitted (2026-09-23). Every send to a
 * Codex session was reported delivered without a look: conch could not find a hookless
 * Codex rollout, and counted a prompt event current Codex never writes. Seven of them sat
 * unsent in the composer. And a send typed into an open permission prompt approved it.
 */
describe("a send that did not submit is caught, not reported delivered", () => {
  const codexPrompt = (text: string) => JSON.stringify({
    timestamp: "2026-09-23T04:00:00Z",
    type: "event_msg",
    payload: { type: "item_completed", item: { type: "UserMessage", id: text, content: [{ type: "text", text }] } },
  }) + "\n";
  function codexSession() {
    const path = join(mkdtempSync(join(tmpdir(), "conch-unsent-")), "rollout-2026-09-23T14-00-00-codex.jsonl");
    writeFileSync(path, codexPrompt("prior"));
    // The session list is the only thing that knows where a hookless Codex rollout is.
    const window = () => ({ sessionId: "s1", backend: "codex", status: "idle", transcriptPath: path }) as SessionInfo;
    return { path, window, cleanup: () => rmSync(join(path, ".."), { recursive: true, force: true }) };
  }

  test("a Codex send is confirmed from the session's own rollout", async () => {
    const codex = codexSession();
    try {
      const events: RecordObservation[] = [];
      const h = harness({
        window: codex.window,
        observeRecords: (event) => events.push(event),
        inject: () => { appendFileSync(codex.path, codexPrompt("hello")); return { via: "osascript-focused" }; },
      });
      expect(await h.voice.handle(inject("hello"))).toBe(true);
      expect(events.filter(({ kind }) => kind === "delivery").at(-1)?.code).toBe("transcript-advanced");
      expect(h.keys).toEqual([]);
      expect(h.errors).toEqual([]);
    } finally { codex.cleanup(); }
  });

  test("a Codex send whose turn started before Codex wrote the prompt down is delivered, with no Return pressed again", async () => {
    // 2026-11-11: Codex auto-compacted first and wrote the prompt nearly two minutes on; the turn it started at once was
    // the words going in, and two more Returns went into the running turn.
    const codex = codexSession();
    try {
      const events: RecordObservation[] = [];
      const h = harness({
        window: codex.window,
        observeRecords: (event) => events.push(event),
        inject: () => {
          appendFileSync(codex.path, `${JSON.stringify({
            timestamp: new Date().toISOString(), type: "event_msg",
            payload: { type: "task_started", turn_id: "t1", turn_attribution: { turn_id: "t1", turn_trigger: "user" } },
          })}\n`);
          return { via: "tmux" };
        },
      });
      expect(await h.voice.handle(inject("hello"))).toBe(true);
      expect(events.filter(({ kind }) => kind === "delivery").at(-1)?.code).toBe("provider-turn-started");
      expect(h.keys).toEqual([]);
      expect(h.errors).toEqual([]);
    } finally { codex.cleanup(); }
  });

  test("a Codex send that never submits is re-sent, then reported, and recorded with its steps", async () => {
    const codex = codexSession();
    try {
      const h = harness({ window: codex.window, inject: () => ({ via: "osascript-focused" }) });
      expect(await h.voice.handle(inject("hello")))
        .toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
      expect(h.keys).toEqual(["Enter", "Enter"]);
      expect(h.errors).toHaveLength(1);
      const [operation, message, sessionId, state] = h.errors[0] as [string, string, string, Record<string, unknown>];
      expect([operation, message, sessionId]).toEqual(["inject", "Typed, but the session never took it. The words are on the clipboard.", "s1"]);
      expect(state).toMatchObject({ label: "alpha", chars: 5, code: "delivery-unconfirmed", route: "osascript-focused", resends: 2 });
      expect(Array.isArray(state.steps)).toBe(true);
    } finally { codex.cleanup(); }
  });

  test("nothing is typed into a session with a dialog open", async () => {
    const h = harness({ window: () => ({ sessionId: "s1", status: "waiting" }) as SessionInfo });
    expect(await h.voice.handle(inject("words")))
      .toEqual({ delivered: false, reason: "session-awaiting-answer" });
    expect(h.texts).toEqual([]);
    expect(h.keys).toEqual([]);
  });

  test("Return is not pressed again once a dialog has opened", async () => {
    const path = transcript(user({ type: "text", text: "prior" }));
    try {
      let status = "idle";
      const h = harness({
        window: () => ({ sessionId: "s1", status }) as SessionInfo,
        inject: () => { status = "waiting"; return { via: "osascript-focused" }; },
      });
      expect(await h.voice.handle(inject("words", { transcriptPath: path })))
        .toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
      expect(h.texts).toEqual(["words"]);
      expect(h.keys).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("a Return that needed re-sending is on record even though the send landed", async () => {
    const path = transcript(user({ type: "text", text: "prior" }));
    try {
      const h = harness({
        key: () => { appendFileSync(path, JSON.stringify(user({ type: "text", text: "words" })) + "\n"); return { via: "tmux" }; },
      });
      expect(await h.voice.handle(inject("words", { transcriptPath: path }))).toBe(true);
      expect(h.keys).toEqual(["Enter"]);
      expect(h.errors.map((entry) => entry[1])).toEqual(["The Return was lost; the prompt went in after 1 re-send."]);
      expect(h.errors[0]?.[3]).toMatchObject({ code: "transcript-advanced", resends: 1, route: "tmux" });
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });
});

describe("a first message to a new session is confirmed by the agent, never by its keystrokes", () => {
  // 2026-10-02: a new background session's first message was reported delivered on its keystrokes, because
  // Claude Code had written no transcript yet to count against, and it sat unsent in the input box while the
  // phone said "Sent".
  const fresh = () => ({ sessionId: "s1", backend: "claude", status: "idle" }) as SessionInfo;
  const screenWith = (box: string) => [
    "─────────────────────────────────────────── alpha ─", `❯ ${box}`,
    "────────────────────────────────────────────────────", "  ⏵⏵ bypass permissions on",
  ].join("\n");
  const codeOf = (events: RecordObservation[]) => events.filter(({ kind }) => kind === "delivery").at(-1);

  test("its hook naming the words confirms it", async () => {
    const seen = new PromptSubmissions();
    const events: RecordObservation[] = [];
    const h = harness({
      window: fresh,
      observeRecords: (event) => events.push(event),
      promptSubmitted: (id, since, words) => seen.submitted(id, since, words),
      inject: (text) => { seen.note("s1", promptDigest(text)); return { via: "tmux" }; },
    });
    expect(await h.voice.handle(inject("hello there"))).toBe(true);
    expect(codeOf(events)).toMatchObject({ state: "delivered", code: "prompt-hook-confirmed" });
    expect(h.keys).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  test("the transcript it writes with its first prompt confirms it", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "conch-first-prompt-")), "s1.jsonl");
    const events: RecordObservation[] = [];
    try {
      const h = harness({
        window: fresh,
        observeRecords: (event) => events.push(event),
        promptSubmitted: () => false,
        transcriptFor: () => path,
        inject: (text) => {
          writeFileSync(path, JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: text } }) + "\n");
          return { via: "tmux" };
        },
      });
      expect(await h.voice.handle(inject("hello"))).toBe(true);
      expect(codeOf(events)).toMatchObject({ state: "delivered", code: "transcript-advanced" });
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("words left in the box get Return again, and count once the agent takes them", async () => {
    const seen = new PromptSubmissions();
    let enters = 0;
    const h = harness({
      window: fresh,
      promptSubmitted: (id, since, words) => seen.submitted(id, since, words),
      key: () => { enters += 1; seen.note("s1", promptDigest("hello")); return { via: "tmux" }; },
      screen: () => screenWith(enters ? "" : "hello"),
    });
    expect(await h.voice.handle(inject("hello"))).toBe(true);
    expect(h.keys).toEqual(["Enter"]);
    expect(h.errors.map((entry) => entry[1])).toEqual(["The Return was lost; the prompt went in after 1 re-send."]);
  });

  test("keys a starting session dropped: nothing confirms them, so they are not reported delivered", async () => {
    const events: RecordObservation[] = [];
    const h = harness({ window: fresh, observeRecords: (event) => events.push(event), promptSubmitted: () => false, screen: () => screenWith("") });
    expect(await h.voice.handle(inject("hello"))).toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
    // An empty box is no proof either way, so no Return goes after words that may not be there.
    expect(h.keys).toEqual([]);
    expect(codeOf(events)).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
    expect(h.said.at(-1)).toBe("I typed that but it didn't send. Your words are on the clipboard — just paste and press return.");
  });

  test("words that stay in the box through three Returns are reported as still there", async () => {
    const h = harness({ window: fresh, promptSubmitted: () => false, screen: () => screenWith("hello") });
    expect(await h.voice.handle(inject("hello"))).toMatchObject({ delivered: false, reason: "delivery-unconfirmed" });
    expect(h.keys).toEqual(["Enter", "Enter"]);
    expect(h.said.at(-1)).toBe("I typed that but it didn't send. It's still in the session's input box — press return there.");
  });

  // 2026-10-05: the transcript lookup threw for a session on a second Claude account ("Account profiles must have
  // separate directories"), after the words were typed, and the delivery errored out with nothing said.
  test("a transcript lookup that throws is no evidence, and costs nothing: the hook still confirms", async () => {
    let checks = 0;
    const events: RecordObservation[] = [];
    const h = harness({
      window: fresh,
      observeRecords: (event) => events.push(event),
      promptSubmitted: () => ++checks > 1,
      transcriptFor: () => { throw new Error("Account profiles must have separate directories"); },
    });
    expect(await h.voice.handle(inject("hello"))).toBe(true);
    expect(codeOf(events)).toMatchObject({ state: "delivered", code: "prompt-hook-confirmed" });
  });

  test("every check throwing leaves an honest 'not confirmed', never an aborted send", async () => {
    const events: RecordObservation[] = [];
    const h = harness({
      window: fresh,
      observeRecords: (event) => events.push(event),
      promptSubmitted: () => { throw new Error("hook ledger broke"); },
      transcriptFor: () => { throw new Error("Account profiles must have separate directories"); },
      screen: () => { throw new Error("capture-pane broke"); },
    });
    expect(await h.voice.handle(inject("hello"))).toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
    expect(codeOf(events)).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
    expect(h.keys).toEqual([]);
    expect(h.clipboard).toEqual(["hello"]);
  });

  test("a dialog that opens meanwhile never gets a Return meant for the words", async () => {
    let reads = 0;
    const h = harness({
      window: () => (reads ? { ...fresh(), status: "waiting" } as SessionInfo : fresh()),
      promptSubmitted: () => { reads += 1; return false; },
      screen: () => screenWith("hello"),
    });
    expect(await h.voice.handle(inject("hello"))).toMatchObject({ delivered: false });
    expect(h.keys).toEqual([]);
  });

  test("a Codex row, or a loop given no hook reports, keeps the rule it had", async () => {
    const cases: Options[] = [
      { window: () => ({ ...fresh(), backend: "codex" }) as SessionInfo, promptSubmitted: () => false },
      { window: fresh },
    ];
    for (const options of cases) {
      const events: RecordObservation[] = [];
      const h = harness({ ...options, observeRecords: (event) => events.push(event) });
      expect(await h.voice.handle(inject("hello"))).toBe(true);
      expect(codeOf(events)?.code).toBe("transport-submitted");
    }
  });

  test("a counted send is confirmed by the hook too, before its transcript moves", async () => {
    const path = transcript(user({ type: "text", text: "prior" }));
    const seen = new PromptSubmissions();
    const events: RecordObservation[] = [];
    try {
      const h = harness({
        window: fresh,
        observeRecords: (event) => events.push(event),
        promptSubmitted: (id, since, words) => seen.submitted(id, since, words),
        inject: (text) => { seen.note("s1", promptDigest(text)); return { via: "tmux" }; },
      });
      expect(await h.voice.handle(inject("hello", { transcriptPath: path }))).toBe(true);
      expect(codeOf(events)?.code).toBe("transcript-advanced");
      expect(h.keys).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });
});

/**
 * 2026-10-05: the user had a message reported as failed to send though it had gone through. The words went in, and the
 * conversation that took them was not the one conch was watching: the session's count never moved, the hook's
 * report came in under another id, so three Returns later conch called it lost and put the words on the
 * clipboard. A process that starts a new conversation keeps its pid and its terminal, so the evidence for a
 * send is looked for in that process, by the same words, since the send began.
 */
describe("words a process took into a new conversation are delivered, not lost", () => {
  const P = 94777;
  const words = "do we have a dev server running or its off now? also is the metadata right for the about page?";
  const row = () => ({ sessionId: "s1", backend: "claude", status: "idle", pid: P }) as SessionInfo;
  const screenWith = (box: string) => [
    "─────────────────────────────────────────── alpha ─", `❯ ${box}`,
    "────────────────────────────────────────────────────", "  ⏵⏵ bypass permissions on",
  ].join("\n");
  const codeOf = (events: RecordObservation[]) => events.filter(({ kind }) => kind === "delivery").at(-1);
  /** The session's transcript as conch counts it: one older prompt, and it never moves. */
  const counted = () => transcript(user({ type: "text", text: "prior" }));
  const send = (path: string) => inject(words, { transcriptPath: path, pid: P });
  const promptRecord = (text: string) =>
    JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: text } }) + "\n";

  test("the hook's report under the new id, from the process typed at, confirms it: no Return again, nothing on the clipboard", async () => {
    const path = counted();
    const before = readFileSync(path, "utf8");
    const seen = new PromptSubmissions();
    const events: RecordObservation[] = [];
    try {
      const h = harness({
        window: row,
        observeRecords: (event) => events.push(event),
        promptSubmitted: (id, since, said, pid) => seen.submitted(id, since, said, pid),
        // Typed, and the process takes the words into a conversation it started as they arrived: s2, same pid.
        inject: (text) => { seen.note("s2", promptDigest(text), Date.now(), P); return { via: "osascript-focused" }; },
      });
      expect(await h.voice.handle(send(path))).toBe(true);
      expect(codeOf(events)).toMatchObject({ state: "delivered", code: "transcript-advanced" });
      expect(h.textPids).toEqual([P]);
      expect(h.keys).toEqual([]);
      expect(h.clipboard).toEqual([]);
      expect(h.errors).toEqual([]);
      expect(h.said.some((line) => line.includes("didn't send"))).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("a report that arrives while the box is read stops the Return meant for words already taken", async () => {
    const path = counted();
    const seen = new PromptSubmissions();
    try {
      const h = harness({
        window: row,
        promptSubmitted: (id, since, said, pid) => seen.submitted(id, since, said, pid),
        inject: () => ({ via: "osascript-focused" }),
        // The box still shows the words when it is read, and the hook's report lands just then.
        screen: () => { seen.note("s2", promptDigest(words), Date.now(), P); return screenWith(words); },
      });
      expect(await h.voice.handle(send(path))).toBe(true);
      expect(h.keys).toEqual([]);
      expect(h.clipboard).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  // 2026-12-08: a message that starts a turn after Default's login moved gets Claude Code 2.1.339's account question in
  // the box's place, "Exit Claude Code" highlighted, and a screen read can fail. Either way the box went unseen, and
  // Return was pressed again, twice.
  test("a Claude send not seen to go in gets Return again only into a box seen holding the words", async () => {
    const question = [
      "─".repeat(52), "", "  This session belongs to another account", "",
      "  Started as    harbor@example.test", "  Logged in as  quay@example.test", "",
      "  ❯ Exit Claude Code", "    Change login", "    Copy to quay@example.test and continue",
      "    Continue, and don't ask again for harbor@example.test → quay@example.test", "", "", "  Enter to confirm · Esc to exit",
    ].join("\n");
    for (const shown of [null, question]) {
      const path = counted();
      try {
        const h = harness({ window: row, promptSubmitted: () => false, inject: () => ({ via: "tmux" }), screen: () => shown });
        await h.voice.handle(send(path));
        expect([shown === null ? "unread" : "question", h.keys]).toEqual([shown === null ? "unread" : "question", []]);
      } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
    }
  });

  test("the same words from another process are not this send's evidence", async () => {
    const path = counted();
    const seen = new PromptSubmissions();
    const events: RecordObservation[] = [];
    try {
      const h = harness({
        window: row,
        observeRecords: (event) => events.push(event),
        promptSubmitted: (id, since, said, pid) => seen.submitted(id, since, said, pid),
        inject: (text) => { seen.note("s2", promptDigest(text), Date.now(), 5151); return { via: "osascript-focused" }; },
      });
      expect(await h.voice.handle(send(path))).toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
      expect(codeOf(events)).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
      expect(h.keys).toEqual(["Enter", "Enter"]);
      expect(h.clipboard).toEqual([words]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("with no hook, the new conversation's transcript in the same process confirms it", async () => {
    const path = counted();
    const before = readFileSync(path, "utf8");
    const fresh = join(mkdtempSync(join(tmpdir(), "conch-new-conversation-")), "s2.jsonl");
    const events: RecordObservation[] = [];
    const asked: number[] = [];
    try {
      const h = harness({
        window: row,
        observeRecords: (event) => events.push(event),
        promptSubmitted: () => false,
        // The process's registry file names the conversation it started: s2.
        processConversation: async (pid) => { asked.push(pid); return pid === P ? { sessionId: "s2" } : undefined; },
        transcriptFor: (id) => (id === "s2" ? fresh : undefined),
        // Claude Code writes the new conversation's file with its first prompt, which is these words.
        inject: (text) => { writeFileSync(fresh, promptRecord(text)); return { via: "osascript-focused" }; },
      });
      expect(await h.voice.handle(send(path))).toBe(true);
      expect(codeOf(events)).toMatchObject({ state: "delivered", code: "transcript-advanced" });
      expect(new Set(asked)).toEqual(new Set([P]));
      expect(h.keys).toEqual([]);
      expect(h.clipboard).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally {
      rmSync(join(path, ".."), { recursive: true, force: true });
      rmSync(join(fresh, ".."), { recursive: true, force: true });
    }
  });

  test("another conversation's transcript is evidence only for its own process, and only with these words' opening", async () => {
    for (const scenario of [
      // The process typed at still holds s1; s2, whose transcript has the words, is another process's.
      { holds: (pid: number) => (pid === 5151 ? { sessionId: "s2" } : { sessionId: "s1" }), recorded: words },
      // The process did start s2, but s2's prompt is not these words.
      { holds: () => ({ sessionId: "s2" }), recorded: "something else entirely, typed by hand" },
      // A tail of the words is not the words (#506).
      { holds: () => ({ sessionId: "s2" }), recorded: words.slice(-30) },
    ]) {
      const path = counted();
      const fresh = join(mkdtempSync(join(tmpdir(), "conch-new-conversation-")), "s2.jsonl");
      const events: RecordObservation[] = [];
      try {
        const h = harness({
          window: row,
          observeRecords: (event) => events.push(event),
          promptSubmitted: () => false,
          processConversation: async (pid) => scenario.holds(pid),
          transcriptFor: (id) => (id === "s2" ? fresh : undefined),
          inject: () => { writeFileSync(fresh, promptRecord(scenario.recorded)); return { via: "osascript-focused" }; },
        });
        expect(await h.voice.handle(send(path))).toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
        expect(codeOf(events)).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
      } finally {
        rmSync(join(path, ".."), { recursive: true, force: true });
        rmSync(join(fresh, ".."), { recursive: true, force: true });
      }
    }
  });

  test("a window parked on this row's job still names its old id: that is not a new conversation to read", async () => {
    const path = counted();
    const looked: string[] = [];
    try {
      const h = harness({
        window: () => ({ ...row(), sessionId: "5e5e5e11", jobId: "5e5e5e11", kind: "bg" }) as SessionInfo,
        promptSubmitted: () => false,
        processConversation: async () => ({ sessionId: "5e5e5e10", parkedJobId: "5e5e5e11" }),
        transcriptFor: (id) => { looked.push(id); return undefined; },
        inject: () => ({ via: "osascript-focused" }),
      });
      await h.voice.handle(inject(words, { sessionId: "5e5e5e11", transcriptPath: path, pid: P }));
      expect(looked).not.toContain("5e5e5e10");
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("a first prompt is confirmed the same way: by the process's report under another id", async () => {
    const seen = new PromptSubmissions();
    const events: RecordObservation[] = [];
    const h = harness({
      window: row,
      observeRecords: (event) => events.push(event),
      promptSubmitted: (id, since, said, pid) => seen.submitted(id, since, said, pid),
      inject: (text) => { seen.note("s2", promptDigest(text), Date.now(), P); return { via: "tmux" }; },
    });
    expect(await h.voice.handle(inject(words, { pid: P }))).toBe(true);
    expect(codeOf(events)).toMatchObject({ state: "delivered", code: "prompt-hook-confirmed" });
    expect(h.keys).toEqual([]);
  });

  test("a first prompt's Return is not pressed again once the words were taken while the box was read", async () => {
    const seen = new PromptSubmissions();
    const h = harness({
      window: row,
      promptSubmitted: (id, since, said, pid) => seen.submitted(id, since, said, pid),
      inject: () => ({ via: "tmux" }),
      screen: () => { seen.note("s2", promptDigest(words), Date.now(), P); return screenWith(words); },
    });
    expect(await h.voice.handle(inject(words, { pid: P }))).toBe(true);
    expect(h.keys).toEqual([]);
    expect(h.clipboard).toEqual([]);
  });
});

/**
 * 2026-10-05 20:54, as it was on disk. The row "About page wireframe for the new website" was job 5e5e5e11,
 * finished, shown in window 94777. The words typed there became a NEW background job, 5e5e5e12, which Claude
 * Code started on a spare process from that window: its hook reported them with pid 0, the window's registry
 * file never changed, and the job's transcript was not the one conch counted. conch called the send lost and
 * put the words on the clipboard, and the user was told a send had failed that had gone through.
 *
 * Each test turns one condition and shows both outcomes: what the rule counts, and the line it never crosses.
 */
describe("a send typed into a viewer on a finished job, taken by the job Claude Code starts for it", () => {
  const VIEWER = 94777;
  const FINISHED = "5e5e5e11-0011-4000-8000-000000000011";
  const NEW_JOB = "5e5e5e12-0012-4000-8000-000000000012";
  const OTHER = "5e5e5e13-0013-4000-8000-000000000013";
  const words = "do we have a dev server running or its off now? also do we have all the metadata correct for the about page?";
  /** The finished job's row, shown in the viewer window: the route is the window's pid. */
  const jobRow = () => ({
    sessionId: FINISHED, backend: "claude", kind: "bg", jobId: "5e5e5e11", status: "idle", pid: VIEWER,
  }) as SessionInfo;
  /** A window running its own conversation, not a viewer. */
  const windowRow = () => ({ sessionId: "5e5e5e10", backend: "claude", kind: "interactive", status: "idle", pid: VIEWER }) as SessionInfo;
  const codeOf = (events: RecordObservation[]) => events.filter(({ kind }) => kind === "delivery").at(-1);

  /**
   * One send to `row`. The panel shows `rows` when it begins; `report` is the hook's report, made as the words
   * go in, by `reporter` with pid 0, at `at` (now, unless given). The finished job's transcript never moves.
   */
  async function send(options: {
    row?: () => SessionInfo;
    rows?: string[];
    reporter?: string;
    at?: (since: number) => number;
    parkedJobId?: string;
    counted?: boolean;
  } = {}) {
    const row = options.row ?? jobRow;
    const path = options.counted === false ? undefined : transcript(user({ type: "text", text: "So nothing new from mara?" }));
    const rows = [...(options.rows ?? [FINISHED, OTHER])];
    const seen = new PromptSubmissions();
    const events: RecordObservation[] = [];
    let since = 0;
    try {
      const h = harness({
        window: row,
        observeRecords: (event) => events.push(event),
        promptSubmitted: (id, from, said, pid) => seen.submitted(id, from, said, pid),
        promptSubmittedBy: (from, said) => seen.reportedBy(from, said),
        liveSessionIds: () => rows,
        processConversation: async (pid) => (pid === VIEWER
          ? { sessionId: "5e5e5e10", ...(options.parkedJobId ? { parkedJobId: options.parkedJobId } : {}) }
          : undefined),
        inject: (text) => {
          since = Date.now();
          seen.note(options.reporter ?? NEW_JOB, promptDigest(text), options.at?.(since) ?? since, 0);
          // Its SessionStart came first: by the time it reports, the panel shows the new job as a row too.
          rows.push(NEW_JOB);
          return { via: "osascript-focused" };
        },
      });
      const outcome = await h.voice.handle(inject(words, {
        sessionId: row().sessionId, pid: VIEWER, ...(path ? { transcriptPath: path } : {}),
      }));
      return { outcome, receipt: codeOf(events), h };
    } finally {
      if (path) rmSync(join(path, ".."), { recursive: true, force: true });
    }
  }
  const unconfirmed = { delivered: false, reason: "delivery-unconfirmed", onClipboard: true } as const;

  test("the new job's report of these words, with pid 0, confirms it, and says where the words went", async () => {
    const { outcome, receipt, h } = await send();
    expect(outcome).toBe(true);
    expect(receipt).toMatchObject({ state: "delivered", code: "prompt-new-session" });
    expect(h.keys).toEqual([]);
    expect(h.clipboard).toEqual([]);
    expect(h.said.some((line) => line.includes("didn't send"))).toBe(false);
    // Named where the person can see where the message went: the log, and the send's record.
    expect(h.logs.some((line) => line.includes("confirmed sent") && line.includes(NEW_JOB))).toBe(true);
    expect(h.errors).toHaveLength(1);
    const [operation, message, sessionId, state] = h.errors[0] as [string, string, string, Record<string, unknown>];
    expect([operation, sessionId]).toEqual(["inject", FINISHED]);
    expect(message).toContain(NEW_JOB);
    expect(state).toMatchObject({ takenBy: NEW_JOB, code: "prompt-new-session", route: "osascript-focused" });
  });

  test("a session the panel already showed reporting the same words never counts", async () => {
    expect((await send({ reporter: NEW_JOB })).outcome).toBe(true);
    const known = await send({ reporter: OTHER });
    expect(known.outcome).toEqual(unconfirmed);
    expect(known.receipt).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
    expect(known.h.clipboard).toEqual([words]);
  });

  test("a report from before the send began never counts", async () => {
    expect((await send({ at: (since) => since })).outcome).toBe(true);
    // The same words, reported two seconds before these were typed: someone else's send, or an earlier one.
    const earlier = await send({ at: (since) => since - 2_000 });
    expect(earlier.outcome).toEqual(unconfirmed);
    expect(earlier.receipt).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
  });

  test("only a viewer: a window running its own conversation gets no such rule", async () => {
    // The window's own registry file says it is parked on a job: a viewer, though the row is the window.
    expect((await send({ row: windowRow, rows: ["5e5e5e10", OTHER], parkedJobId: "5e5e5e11" })).outcome).toBe(true);
    const own = await send({ row: windowRow, rows: ["5e5e5e10", OTHER] });
    expect(own.outcome).toEqual(unconfirmed);
    expect(own.receipt).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
    expect(own.h.clipboard).toEqual([words]);
  });

  test("a viewer's job with no transcript to count is confirmed the same way", async () => {
    const { outcome, receipt, h } = await send({ counted: false });
    expect(outcome).toBe(true);
    expect(receipt).toMatchObject({ state: "delivered", code: "prompt-new-session" });
    expect(h.logs.some((line) => line.includes(NEW_JOB))).toBe(true);
  });
});

/**
 * The same, end to end over real tmux: a stand-in for Claude Code's terminal (`fixtures/fake-claude-tui.ts`) in a
 * pane on the suite's own conch server (`CONCH_TMUX_SOCKET`, test/preload.ts), real keys sent to it, its real
 * screen read back. Only its hook is a stand-in: a file of the fingerprints it took. The Mac's clipboard and
 * windows are never touched: the clipboard is a list here, and there is no keystroke fallback.
 */
const suiteTmux = process.env.CONCH_TMUX_SOCKET?.startsWith("conch-test-") ?? false;
describe.skipIf(!resolveTmux().found || !suiteTmux)("a first message, typed into a real terminal", () => {
  const fixture = join(import.meta.dir, "fixtures", "fake-claude-tui.ts");

  async function agent(options: { startingMs?: number; lostReturns?: number; transcript?: boolean } = {}) {
    // Real sends share one process-wide UI scope: a test before this one that left a fake helper running in it
    // holds every send here at "input is suspended", which reads as a delivery bug when it is a leak.
    expect(hasUnreapedUIChild(), "an earlier test left a UI child running in the process-wide scope").toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "conch-first-prompt-e2e-"));
    const evidence = join(dir, "submitted.txt");
    writeFileSync(evidence, "");
    // Written, like Claude Code's own, only with the first prompt.
    const transcript = options.transcript ? join(dir, "session.jsonl") : undefined;
    const { name, pane } = await startBackgroundProcess(
      `exec ${shellQuote(process.execPath)} ${shellQuote(fixture)} ${shellQuote(evidence)} ${options.startingMs ?? 0} ${options.lostReturns ?? 0}${transcript ? ` ${shellQuote(transcript)}` : ""}`, dir);
    const target = paneTarget(pane)!;
    const pid = Number((await probeCommand([...target.tmux, "display-message", "-p", "-t", target.pane, "#{pane_pid}"], [0]))?.trim());
    // Typed only once it has drawn: keys a shell takes before the agent runs are not the case under test.
    await waitUntil(async () => /ready|Starting/.test((await probeCommand([...target.tmux, "capture-pane", "-p", "-t", target.pane], [0])) ?? ""));
    const submitted: NonNullable<VoiceLoopDeps["promptSubmitted"]> = (_id, since, words) =>
      readFileSync(evidence, "utf8").split("\n").some((line) => {
        const [at, digest] = line.split(" ");
        return Number(at) >= since && digest === promptDigest(words);
      });
    /** Each prompt the agent took, as it wrote it down. */
    const prompts = () => readFileSync(evidence, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line.split(" ").slice(2).join(" ")) as string);
    const clipboard: string[] = [];
    const terminal = (injectOptions: realInject.InjectTextOptions = {}): NonNullable<VoiceLoopDeps["terminal"]> => ({
      injectText: (cfg, sessionPid, text, beforeInject, opts) =>
        realInject.injectText({ ...cfg, keystrokeFallback: false }, sessionPid, text, beforeInject, { ...opts, ...injectOptions, clipboardFallback: false }),
      injectKey: (cfg, sessionPid, key, beforeInject) => realInject.injectKey({ ...cfg, keystrokeFallback: false }, sessionPid, key, beforeInject),
      injectProviderCommand: async () => { throw new Error("no provider commands here"); },
      toClipboard: async (text) => void clipboard.push(text),
      readSessionScreen: realInject.readSessionScreen,
    });
    /** The send buffers left on the suite's tmux server. */
    const buffers = async () => ((await probeCommand([...target.tmux, "list-buffers", "-F", "#{buffer_name}"], [0, 1])) ?? "")
      .split("\n").filter((buffer) => buffer.startsWith("conch-send-"));
    const cleanup = async () => {
      await probeCommand([...target.tmux, "kill-session", "-t", name], [0, 1]);
      rmSync(dir, { recursive: true, force: true });
    };
    return { pid, evidence, transcript, prompts, submitted, terminal, clipboard, buffers, cleanup };
  }

  const run = async (a: Awaited<ReturnType<typeof agent>>, options: {
    text?: string;
    promptSubmitted?: VoiceLoopDeps["promptSubmitted"];
    transcriptFor?: VoiceLoopDeps["transcriptFor"];
    injectOptions?: realInject.InjectTextOptions;
  } = {}) => {
    const events: RecordObservation[] = [];
    const h = harness({
      realTime: true,
      terminal: a.terminal(options.injectOptions),
      window: () => ({ sessionId: "s1", backend: "claude", status: "idle", pid: a.pid }) as SessionInfo,
      promptSubmitted: options.promptSubmitted ?? a.submitted,
      ...(options.transcriptFor ? { transcriptFor: options.transcriptFor } : {}),
      observeRecords: (event) => events.push(event),
    });
    const outcome = await h.voice.handle(inject(options.text ?? "hello from conch", { pid: a.pid }));
    return { outcome, h, receipt: events.filter(({ kind }) => kind === "delivery").at(-1) };
  };

  /** A message as long as the one of 2026-10-05: 3,580 characters on one line. */
  const longMessage = (() => {
    const sentences = [
      "Okay so here is everything I want from the next pass on the onboarding flow.",
      "Start with the first screen and make the copy shorter, it reads like a manual right now.",
      "Then the permissions step should explain why the microphone matters before it asks.",
      "Keep the shell animation but slow it down a little so it feels calm rather than busy.",
    ];
    let text = "";
    for (let index = 0; text.length < 3_580; index++) text += `${index ? " " : ""}${sentences[index % sentences.length]} (${index + 1})`;
    return `${text.slice(0, 3_579)}.`;
  })();

  test("an agent that takes the prompt confirms it", async () => {
    const a = await agent();
    try {
      const { outcome, receipt } = await run(a);
      expect(outcome).toBe(true);
      expect(receipt).toMatchObject({ state: "delivered", code: "prompt-hook-confirmed" });
      expect(readFileSync(a.evidence, "utf8").trim().split("\n")).toHaveLength(1);
    } finally { await a.cleanup(); }
  }, 60_000);

  test("a lost Return: the words are read in its box, Return is pressed again, and then it counts", async () => {
    const a = await agent({ lostReturns: 1 });
    try {
      const { outcome, receipt, h } = await run(a);
      expect(outcome).toBe(true);
      expect(receipt).toMatchObject({ state: "delivered", code: "prompt-hook-confirmed" });
      expect(h.logs).toContain('words still in the input box of "alpha" — pressing Return again (try 1)');
      // Sent once: the second Return did not send it twice.
      expect(readFileSync(a.evidence, "utf8").trim().split("\n")).toHaveLength(1);
    } finally { await a.cleanup(); }
  }, 60_000);

  test("an agent still starting drops the keys: never reported delivered (the 2026-10-02 'Sent')", async () => {
    const a = await agent({ startingMs: 60_000 });
    try {
      const { outcome, receipt, h } = await run(a);
      expect(outcome).toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
      expect(receipt).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
      expect(readFileSync(a.evidence, "utf8")).toBe("");
      // No box was drawn, so no Return was sent after words that were never there.
      expect(h.logs.some((line) => line.includes("pressing Return again"))).toBe(false);
      expect(a.clipboard).toEqual(["hello from conch"]);
    } finally { await a.cleanup(); }
  }, 60_000);

  // 2026-10-05: only part of the user's message went in, and he had to send the whole of it from the terminal.
  test("a long message goes in as one paste and arrives whole", async () => {
    expect(longMessage).toHaveLength(3_580);
    expect(longMessage).not.toContain("\n");
    const a = await agent();
    try {
      const { outcome, receipt } = await run(a, { text: longMessage });
      expect(outcome).toBe(true);
      expect(receipt).toMatchObject({ state: "delivered", code: "prompt-hook-confirmed" });
      // One prompt, all of it: the paste's tags off, every character there.
      const prompts = a.prompts();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toStartWith("\n\n<pasted_content id=");
      expect(unwrapPastedContent(prompts[0]!)).toBe(longMessage);
      expect(readFileSync(a.evidence, "utf8").split(" ")[1]).toBe(promptDigest(longMessage));
      // The send's own tmux buffer went with the paste.
      expect(await a.buffers()).toEqual([]);
    } finally { await a.cleanup(); }
  }, 60_000);

  test("a message across lines is one paste: its newlines stay in it, and only the Return sends it", async () => {
    const text = "first line\nsecond line\nthird line";
    const a = await agent();
    try {
      const { outcome, receipt } = await run(a, { text });
      expect(outcome).toBe(true);
      expect(receipt).toMatchObject({ state: "delivered", code: "prompt-hook-confirmed" });
      expect(a.prompts()).toEqual([text]);
    } finally { await a.cleanup(); }
  }, 60_000);

  test("with no hook, the transcript confirms a long paste by its opening, tags and all", async () => {
    const a = await agent({ transcript: true });
    try {
      const { outcome, receipt } = await run(a, { text: longMessage, promptSubmitted: () => false, transcriptFor: () => a.transcript });
      expect(outcome).toBe(true);
      expect(receipt).toMatchObject({ state: "delivered", code: "transcript-advanced" });
    } finally { await a.cleanup(); }
  }, 60_000);

  // The route it went by: `send-keys -l`. tmux wrote it in 1,022-byte reads, the agent took each long one as a
  // paste of its own and kept none of them, and what it recorded was the tail. The real Claude Code 2.1.280, sent
  // a message like this one that way in a throwaway home, recorded exactly its last 514 characters. A prompt was
  // written all the same, and counting any prompt as the send's would have called that delivered.
  test("typed as keys, the same message loses all but its tail, and the tail is never taken for it", async () => {
    const a = await agent({ transcript: true });
    const typed = (pane: string, text: string) => {
      const target = paneTarget(pane)!;
      return runUICommand([...target.tmux, "send-keys", "-t", target.pane, "-l", "--", text]);
    };
    try {
      const { outcome, receipt, h } = await run(a, {
        text: longMessage, transcriptFor: () => a.transcript, injectOptions: { pasteTmuxText: typed },
      });
      for (const prompt of a.prompts()) {
        expect(prompt.length).toBeLessThan(longMessage.length);
        expect(longMessage.endsWith(prompt)).toBe(true);
      }
      expect(outcome).toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
      expect(receipt).toMatchObject({ state: "unknown", code: "delivery-unconfirmed" });
      expect(a.clipboard).toEqual([longMessage]);
      // The box is empty once it took the tail, so no Return went after words that were not there.
      expect(h.logs.some((line) => line.includes("pressing Return again"))).toBe(false);
    } finally { await a.cleanup(); }
  }, 60_000);
});

describe("A14: an immediate interrupt leaves the running exchange's stop and mic alone", () => {
  test("A: a stop followed by an immediate interrupt still stops — the announcement does not play", async () => {
    const registry = deferred<boolean>();
    let checks = 0;
    const h = harness({
      sessionGone: () => (++checks === 1 ? registry.promise : true),
      key: () => ({ via: "tmux" }),
    });
    const event = accepted(h, turnEnd());
    const turn = h.voice.handle(event); // parks at the registry check
    await waitFor("the registry check", () => h.gone.length === 1);
    h.voice.stop("spacebar");
    void h.voice.handle(interrupt());
    await waitFor("the Escape", () => h.keys.length === 1);
    registry.resolve(false);
    await turn;
    expect(h.keys).toEqual(["Escape"]); // the interrupt itself still ran
    expect(h.said).toEqual([]);
  });

  test("B: an interrupt under a live dictation keeps the gate shut — its failure line is held and logged, not spoken over the mic", async () => {
    const h = harness({ key: () => ({ via: "none" }) });
    void h.voice.handle(wake({ compose: true }));
    await waitFor("the dictation to start", () => h.sessions[0]?.started === 1);
    expect(h.voice.capturing()).toBe(true);
    await h.voice.handle(interrupt());
    // The session itself reports micOpen false; the loop's own flag is what holds.
    expect(h.voice.capturing()).toBe(true);
    expect(h.said).toEqual([]);
    expect(h.logs).toContain('⚠ could not reach "alpha" to stop it');
    expect(h.logs).toContain('held "alpha" — the mic is open');
    await h.voice.close();

    // A14's first finding stands: with no mic open, an interrupt failure speaks.
    const idle = harness({ key: () => ({ via: "none" }) });
    await idle.voice.handle(interrupt());
    expect(idle.said).toEqual(["Couldn't reach alpha to stop it."]);
  });
});

// SessionLedger.forget() deliberately keeps lastTurn. Clearing it passed the
// whole suite and would turn this line into "Nothing to wake."
test("a bare wake after the last session to speak closed and was forgotten says the session is closed", async () => {
  let checks = 0;
  const h = harness({ sessionGone: () => ++checks > 1 }); // live for its turn, gone from then on
  await h.voice.handle(accepted(h, turnEnd({ sessionId: "x1", label: "xray", announce: "xray: done." })));
  expect(h.ledger.lastTurn?.sessionId).toBe("x1");
  // The registry no longer lists it, read after read.
  h.ledger.forgetGone(new Set(), 0);
  h.ledger.forgetGone(new Set(), MISSING_GRACE_MS);
  expect(h.ledger.isKnown("x1")).toBe(false);
  await h.voice.handle(wake({ sessionId: "", label: "" }));
  expect(h.said).toEqual(["xray: done.", "That session is closed."]);
});

test("a turn from a session one read says has closed is skipped, and what it holds is kept", async () => {
  // One registry read may fall in a host's restart (Codex's shared app-server, 2026-12-01): forgetting is forgetGone's.
  const h = harness({ sessionGone: () => true });
  h.ledger.sessionStates.set("s1", { label: "alpha", status: "waiting", at: 0, review: { summary: "ready", at: 1, id: "r1" } });
  await h.voice.handle(accepted(h, turnEnd()));
  expect({ said: h.said, cues: h.cues, typed: [...h.texts, ...h.keys], mic: h.sessions.length, review: h.ledger.sessionStates.get("s1")?.review?.id })
    .toEqual({ said: [], cues: [], typed: [], mic: 0, review: "r1" });
});

describe("inject and interrupt", () => {
  // Sending IS the interruption: you have moved on, and no answer to the
  // previous turn is worth hearing over your own next question.
  test("sending a message stops whatever is being read", async () => {
    const h = harness({ holdSpeech: true });
    void h.voice.speak(h.cfg, "a long reply being read", "alpha", true);
    await waitFor("the reading", () => h.said.length === 1);
    await h.voice.handle(inject("next question please"));
    expect(h.playing.get("a long reply being read")?.cancelled).toBe(true);
    expect(h.texts).toEqual(["next question please"]);
  });

  // B4: a slash line is the agent's own command. The message route would
  // match it against a question, offer it to voice Q&A and re-press Return
  // into the picker a bare `/model` opens.
  test("a slash line takes the provider door, never the message route", async () => {
    const h = harness();
    await h.voice.handle(inject("/model opus"));
    expect(h.commands).toEqual(["/model opus"]);
    expect(h.texts).toEqual([]);

    const failing = harness({ command: () => ({ kind: "unroutable", reason: "session has no routable pid" }) });
    await failing.voice.handle(inject("/compact"));
    expect(failing.errors).toEqual([
      ["session-command", "Could not type /compact into the session: session has no routable pid", "s1", { line: "/compact" }],
    ]);
    expect(failing.texts).toEqual([]);
  });

  // Both agents queue typed input mid-turn but write it to the transcript only
  // when that turn starts, so confirming by transcript growth re-pressed Return
  // into a working session and reported a queued message as failed.
  test("a message to a busy session counts as queued, without re-pressing Return", async () => {
    const h = harness({ window: busy });
    await h.voice.handle(inject("and another thing", { transcriptPath: pendingBash() }));
    expect(h.keys).toEqual([]);
    expect(h.logs).toContain('injected into "alpha" via tmux — queued behind the running turn');
  });

  describe("reading the input box after the Return", () => {
    // Claude Code 2.1.280 as a Terminal tab shows it: the box is the ❯ line under a rule.
    const screenWith = (box: string) => [
      "❯ an earlier message", "", "⏺ Working on it", "",
      "─────────────────────────────────────────── alpha ─", `❯ ${box}`,
      "────────────────────────────────────────────────────", "  ⏵⏵ bypass permissions on",
    ].join("\n");

    test("busy: words still in the box get another Return, and count as queued once it empties", async () => {
      let enters = 0;
      const h = harness({
        window: busy,
        key: () => { enters += 1; return { via: "tmux" }; },
        screen: () => screenWith(enters ? "" : "and another thing"),
      });
      expect(await h.voice.handle(inject("and another thing", { transcriptPath: pendingBash() }))).toBe(true);
      expect(h.keys).toEqual(["Enter"]);
      expect(h.logs).toContain('words still in the input box of "alpha" — pressing Return again (try 1)');
      expect(h.logs).toContain('injected into "alpha" via tmux — queued behind the running turn');
    });

    test("busy: words that stay in the box through three Returns are reported, not called queued", async () => {
      const h = harness({ window: busy, screen: () => screenWith("and another thing") });
      expect(await h.voice.handle(inject("and another thing", { transcriptPath: pendingBash() })))
        .toMatchObject({ delivered: false, reason: "delivery-unconfirmed" });
      expect(h.keys).toEqual(["Enter", "Enter"]);
      expect(h.logs.some((line) => line.includes("queued behind"))).toBe(false);
      expect(h.said.at(-1)).toBe("I typed that but it didn't send. It's still in the session's input box — press return there.");
    });

    test("busy: a dialog that opens meanwhile never gets the Return meant for the words", async () => {
      // The dialog opens after the Return, while the words are read back off the screen.
      let screens = 0;
      const h = harness({
        window: () => (screens ? ({ ...busy(), status: "waiting" }) as SessionInfo : busy()),
        screen: () => { screens += 1; return screenWith("and another thing"); },
      });
      await h.voice.handle(inject("and another thing", { transcriptPath: pendingBash() }));
      expect(h.keys).toEqual([]);
    });

    test("busy: a box it can't read changes nothing", async () => {
      const h = harness({ window: busy, screen: () => null });
      expect(await h.voice.handle(inject("and another thing", { transcriptPath: pendingBash() }))).toBe(true);
      expect(h.keys).toEqual([]);
    });

    test("idle: an emptied box means the Return landed, so it is not pressed again", async () => {
      // 2026-09-23 21:46: the prompt reached the transcript 1.5 s after the Return, through a
      // parked window, and a second Return was reported as a lost one.
      const h = harness({ screen: () => screenWith("") });
      await h.voice.handle(inject("carry on", { transcriptPath: pendingBash() }));
      expect(h.keys).toEqual([]);
    });
  });

  test("only real keystrokes in a real pane count as queued; a clipboard landing does not", async () => {
    const path = pendingBash();
    const clipped = harness({ window: busy, inject: () => ({ via: "clipboard", reason: "window-not-focusable" }) });
    await clipped.voice.handle(inject("words that never landed", { transcriptPath: path }));
    expect(clipped.logs.some((line) => line.includes("queued behind"))).toBe(false);
    expect(clipped.said).toEqual(["Couldn't reach the session's window — your words are on the clipboard, just paste."]);

    const focused = harness({ window: busy, inject: () => ({ via: "osascript-focused" }) });
    await focused.voice.handle(inject("typed into the pane", { transcriptPath: path }));
    expect(focused.keys).toEqual([]);
    expect(focused.logs).toContain('injected into "alpha" via osascript-focused — queued behind the running turn');
  });

  // The app clears its draft when the daemon ACCEPTS a send (A8), so an inject
  // that stops, or lands on the clipboard, must hand the words back.
  test("undelivered text goes back to the composer: an interrupted inject says nothing, a clipboard landing says where the words are", async () => {
    const before = getLiveState().dictated?.id ?? 0;
    const stopped = harness({ inject: () => ({ via: "none", interrupted: true }) });
    await stopped.voice.handle(inject("half a thought"));
    expect(getLiveState().dictated).toEqual({ text: "half a thought", id: expect.any(Number), sessionId: "s1" });
    expect(stopped.said).toEqual([]);

    const clipped = harness({ inject: () => ({ via: "clipboard" }) });
    await clipped.voice.handle(inject("the whole message"));
    expect(getLiveState().dictated).toEqual({ text: "the whole message", id: expect.any(Number), sessionId: "s1" });
    expect(clipped.said).toEqual(["Couldn't reach the session's window — your words are on the clipboard, just paste."]);
  });
});

describe("an inject says whether it landed", () => {
  // The phone waits on this (`awaitDelivery` → inject-done `delivered`) to show
  // "delivered" or "not delivered" instead of guessing from the ack.
  test("true only when the words reached the session", async () => {
    expect(await harness().voice.handle(inject("typed into a pane"))).toBe(true);
    // Not just "no": what stopped it, and whether the words survived on the Mac's
    // clipboard — the phone shows that as a sentence instead of a shrug.
    expect(await harness({ inject: () => ({ via: "clipboard" }) }).voice.handle(inject("on the clipboard")))
      .toEqual({ delivered: false, reason: "clipboard-fallback", onClipboard: true });
    expect(await harness({ inject: () => ({ via: "none", interrupted: true }) }).voice.handle(inject("cut off")))
      .toEqual({ delivered: false, reason: "delivery-interrupted" });
    expect(await harness().voice.handle(inject("/model opus"))).toBe(true);
    const unroutable = harness({ command: () => ({ kind: "unroutable", reason: "session has no routable pid" }) });
    expect(await unroutable.voice.handle(inject("/compact"))).toBe(false);
  });

  /**
   * The send that started this: 2026-09-16, three messages from the phone, a modal dialog
   * open on the Mac swallowing every AppleScript call. conch fell back to the clipboard,
   * refused to claim delivery, said why out loud on the Mac — and told the phone "failed".
   * The user, in another room, had no way to learn that a popup was eating his messages.
   */
  test("a dialog blocking the Mac says so, and says where the words are", async () => {
    const events: RecordObservation[] = [];
    const h = harness({
      inject: () => ({ via: "clipboard", reason: "system-dialog-blocking" }),
      observeRecords: (event) => events.push(event),
    });
    expect(await h.voice.handle(inject("the message that never arrived")))
      .toEqual({ delivered: false, reason: "system-dialog-blocking", onClipboard: true });
    expect(events.filter(({ kind }) => kind === "delivery").at(-1)?.code).toBe("system-dialog-blocking");
    // The daemon log names it too — it used to read "phone inject into … failed" and stop there.
    expect(h.logs).toContain('phone inject into "alpha" failed (system-dialog-blocking)');
  });
});

/**
 * A send macOS refused for want of a permission says which one, on the phone, in the Mac app and aloud: the apps put
 * an Open Settings beside `accessibility-permission-denied` (`ConchPermissionTrouble`), where "the Mac wouldn't let
 * conch type" sent the user nowhere.
 */
describe("a send stopped by a missing permission names it", () => {
  test("keystrokes System Events refused for Accessibility: the reason, and the line, are Accessibility's", async () => {
    const h = harness({ inject: () => ({ via: "clipboard", reason: "accessibility-permission-denied" }) });
    expect(await h.voice.handle(inject("words")))
      .toEqual({ delivered: false, reason: "accessibility-permission-denied", onClipboard: true });
    expect(h.said).toEqual(["macOS is blocking conch from typing into Terminal. Turn conch on under Privacy and Security, Accessibility."]);
  });

  test("a refusal osascript gave no words for is Accessibility's when macOS says conch isn't trusted", async () => {
    const untrusted = harness({ accessibilityTrusted: false, inject: () => ({ via: "none", failed: true, reason: "automation-failed" }) });
    expect(await untrusted.voice.handle(inject("words"))).toEqual({ delivered: false, reason: "accessibility-permission-denied" });
    expect(untrusted.said).toEqual(["macOS is blocking conch from typing into Terminal. Turn conch on under Privacy and Security, Accessibility. Your words are in the draft."]);
    // Trusted, or never asked, it stays what inject said: nothing is blamed on a grant conch holds.
    for (const trusted of [true, undefined]) {
      const h = harness({ accessibilityTrusted: trusted, inject: () => ({ via: "none", failed: true, reason: "automation-failed" }) });
      expect(await h.voice.handle(inject("words"))).toEqual({ delivered: false, reason: "automation-failed" });
      expect(h.said).toEqual(["Couldn't deliver that. Your words are in the draft. Review them before trying again."]);
    }
    const clipped = harness({ accessibilityTrusted: false, inject: () => ({ via: "clipboard", reason: "automation-failed" }) });
    expect(await clipped.voice.handle(inject("words"))).toEqual({ delivered: false, reason: "accessibility-permission-denied", onClipboard: true });
  });

  test("typed, never taken, and conch isn't trusted: the keys went nowhere, and Accessibility is why", async () => {
    const path = transcript(user({ type: "text", text: "prior" }));
    try {
      const h = harness({ accessibilityTrusted: false, inject: () => ({ via: "osascript-focused" }) });
      expect(await h.voice.handle(inject("words", { transcriptPath: path })))
        .toEqual({ delivered: false, reason: "accessibility-permission-denied", onClipboard: true });
      expect(h.clipboard).toEqual(["words"]);
      expect(h.said.at(-1)).toBe("macOS is blocking conch from typing into Terminal. Turn conch on under Privacy and Security, Accessibility. Your words are on the clipboard.");
      // Trusted, the same send is only unconfirmed.
      const trusted = harness({ accessibilityTrusted: true, inject: () => ({ via: "osascript-focused" }) });
      expect(await trusted.voice.handle(inject("words", { transcriptPath: path })))
        .toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
      // tmux keys never pass through Accessibility, so nothing about them is blamed on it.
      const tmux = harness({ accessibilityTrusted: false, inject: () => ({ via: "tmux" }) });
      expect(await tmux.voice.handle(inject("words", { transcriptPath: path })))
        .toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("Automation's refusal keeps its own words", async () => {
    const h = harness({ accessibilityTrusted: false, inject: () => ({ via: "clipboard", reason: "automation-permission-denied" }) });
    expect(await h.voice.handle(inject("words")))
      .toEqual({ delivered: false, reason: "automation-permission-denied", onClipboard: true });
    expect(h.said).toEqual(["macOS is blocking conch from controlling Terminal. Turn conch on under Privacy and Security, Automation."]);
  });
});

describe("a held mic (setup's microphone check) holds as an open dictation does", () => {
  test("held, the mic counts open: speak holds its lines, turns wait in the queue, and release lets them through", async () => {
    const h = harness();
    const held = await h.voice.holdMic(200, () => {}, "Microphone check");
    if (!("release" in held)) throw new Error(held.refused);
    expect(h.voice.capturing()).toBe(true);
    expect(h.queue.busy()).toBe(true);
    await h.voice.speak(h.cfg, "a failure line", "beta");
    expect(h.logs).toContain('held "beta" — the mic is open');
    // A turn behind a held mic waits, as it waits behind a dictation: not dropped, not read over it.
    void h.queue.submit(accepted(h, turnEnd()));
    await Bun.sleep(30);
    expect(h.said).toEqual([]);
    held.release();
    held.release(); // once is all a release does
    expect(h.voice.capturing()).toBe(false);
    await waitFor("the held turn", () => h.said.includes("alpha: the build is green."));
    expect(h.violations).toEqual([]);
    await h.voice.close();
  });

  test("refused, with why, when the ear is elsewhere or a mic is already open, and nothing is left held", async () => {
    const phone = harness();
    phone.lease.request("phone", 1);
    expect(await phone.voice.holdMic(50, () => {}, "Microphone check")).toEqual({ refused: "the phone has the audio" });
    const otherMac = harness();
    otherMac.holder.yield("mac-b-owner", 1, 60_000);
    expect(await otherMac.voice.holdMic(50, () => {}, "Microphone check")).toEqual({ refused: "another Mac has the audio" });
    const holding = harness();
    expect("release" in await holding.voice.holdMic(50, () => {}, "Microphone check")).toBe(true);
    expect(await holding.voice.holdMic(50, () => {}, "Microphone check")).toEqual({ refused: "the mic is already open" });
    for (const h of [phone, otherMac]) {
      expect(h.voice.capturing()).toBe(false);
      expect(h.queue.busy()).toBe(false);
    }
    const dictating = harness();
    void dictating.voice.handle(wake({ compose: true }));
    await waitFor("the dictation", () => dictating.sessions[0]?.started === 1);
    expect(await dictating.voice.holdMic(50, () => {}, "Microphone check")).toEqual({ refused: "the mic is already open" });
    expect(dictating.queue.busy()).toBe(false);
    await dictating.voice.close();
  });

  test("while conch speaks it waits a moment, not a reply: refused past the bound with the reservation released", async () => {
    const h = harness({ holdSpeech: true });
    void h.voice.speak(h.cfg, "a long reply", "alpha", true);
    await waitFor("the line", () => h.said.length === 1);
    const waiting = h.voice.holdMic(80, () => {}, "Microphone check");
    await Bun.sleep(20);
    // Reserved while it waits, as every capture is, so nothing new starts to play.
    expect(h.voice.capturing()).toBe(true);
    expect(await waiting).toEqual({ refused: "conch is speaking" });
    expect(h.voice.capturing()).toBe(false);
    expect(h.queue.busy()).toBe(false);
    // A line that ends within the bound is waited for, and then the mic is held.
    const taken = h.voice.holdMic(2_000, () => {}, "Microphone check");
    await Bun.sleep(20);
    h.playing.get("a long reply")!.finish();
    expect("release" in await taken).toBe(true);
    expect(h.violations).toEqual([]);
  });

  test("the phone taking the audio refuses at once, even mid-turn, and even while the hold waits for quiet", async () => {
    const h = harness({ holdSpeech: true });
    void h.queue.submit(accepted(h, turnEnd()));
    await waitFor("the reading", () => h.said.length === 1);
    h.lease.request("phone", 1);
    // Not "conch is speaking" after waiting on the queue: the ear is elsewhere, and that is the answer.
    expect(await h.voice.holdMic(80, () => {}, "Microphone check")).toEqual({ refused: "the phone has the audio" });
    h.lease.request("mac", 1);
    h.playing.get("alpha: the build is green.")!.finish();
    await h.voice.close();

    // Claimed while the hold waited for a line to finish: re-checked after the wait, as every capture is.
    const late = harness({ holdSpeech: true });
    void late.voice.speak(late.cfg, "a line", "alpha", true);
    await waitFor("the line", () => late.said.length === 1);
    const waiting = late.voice.holdMic(2_000, () => {}, "Microphone check");
    await Bun.sleep(20);
    late.lease.request("phone", 1);
    late.playing.get("a line")!.finish();
    expect(await waiting).toEqual({ refused: "the phone has the audio" });
    expect(late.voice.capturing()).toBe(false);
    expect(late.queue.busy()).toBe(false);
  });

  test("held, it shows as a dictation's open mic does: recording", async () => {
    const h = harness();
    setState("idle");
    const held = await h.voice.holdMic(200, () => {}, "Microphone check");
    if (!("release" in held)) throw new Error(held.refused);
    expect(getLiveState()).toMatchObject({ state: "recording", label: "Microphone check" });
    held.release();
    await h.voice.close();
  });

  test("a Stop while the mic is held closes it, and the turn waiting behind it is still read", async () => {
    const h = harness();
    let stopped = 0;
    const held = await h.voice.holdMic(200, () => void stopped++, "Microphone check");
    if (!("release" in held)) throw new Error(held.refused);
    void h.queue.submit(accepted(h, turnEnd()));
    // What the socket's stop does while the mic is open (control-server's stop contract): stopSpacebar, then stop.
    h.voice.stop("spacebar");
    expect(stopped).toBe(1);
    expect(h.logs).toContain("⏹ spacebar — closing the held mic");
    // The recorder exits and lets the mic go, as the microphone check does once its recording ends (setup.ts).
    held.release();
    expect(h.voice.capturing()).toBe(false);
    await waitFor("the turn behind it", () => h.said.includes("alpha: the build is green."));
    expect(h.violations).toEqual([]);
    await h.voice.close();
  });

  test("a Stop pressed while it waited for a line to finish is spent there, never on the turn after the hold", async () => {
    const h = harness({ holdSpeech: true });
    void h.voice.speak(h.cfg, "a line", "alpha", true);
    await waitFor("the line", () => h.said.length === 1);
    const waiting = h.voice.holdMic(2_000, () => {}, "Microphone check");
    await Bun.sleep(20);
    // Cuts the line; the hold then has the mic.
    h.voice.stop("spacebar");
    const held = await waiting;
    if (!("release" in held)) throw new Error(held.refused);
    void h.queue.submit(accepted(h, turnEnd()));
    await Bun.sleep(20);
    held.release();
    await waitFor("the turn after the hold", () => h.said.includes("alpha: the build is green."));
    await h.voice.close();
  });

  test("a dictation asked for while the mic is held is refused at the door, with why; other requests are not", async () => {
    const h = harness();
    expect(h.voice.refusal(wake())).toBeNull();
    const held = await h.voice.holdMic(200, () => {}, "Microphone check");
    if (!("release" in held)) throw new Error(held.refused);
    expect(h.voice.refusal(wake())).toBe("Microphone check has the mic");
    expect(h.voice.refusal(wake({ compose: true }))).toBe("Microphone check has the mic");
    expect(h.voice.refusal(turnEnd())).toBeNull();
    expect(h.voice.refusal(inject("words"))).toBeNull();
    held.release();
    expect(h.voice.refusal(wake())).toBeNull();
    await h.voice.close();
  });

  test("a turn being read holds the queue: refused past the bound, and the queue is the turn's again", async () => {
    const h = harness({ holdSpeech: true });
    void h.queue.submit(accepted(h, turnEnd()));
    await waitFor("the reading", () => h.said.length === 1);
    expect(await h.voice.holdMic(80, () => {}, "Microphone check")).toEqual({ refused: "conch is speaking" });
    expect(h.voice.capturing()).toBe(false);
    expect(h.queue.busy()).toBe(true); // still the turn's
    h.playing.get("alpha: the build is green.")!.finish();
    expect(h.violations).toEqual([]);
    await h.voice.close();
  });
});

describe("the speech funnel", () => {
  // The user was mid-dictation when another session's turn ended and conch read it
  // over the top of him. Dropped, not deferred: the turn stays latched.
  test("speech does not start while a mic is open, and the state never claims it does", async () => {
    const h = harness();
    void h.voice.handle(wake({ compose: true }));
    await waitFor("the dictation", () => h.sessions[0]?.started === 1);
    setState("listening", "alpha");
    await h.voice.speak(h.cfg, "another session's turn", "beta", true);
    expect(h.said).toEqual([]);
    expect(getLiveState().state).toBe("listening");
    expect(h.logs).toContain('held "beta" — the mic is open');
    await h.voice.close();
  });

  // The queue was gated, but every direct speak() went around it: failure
  // lines, acknowledgements, error fallbacks.
  test("manual mode holds what conch volunteers, before the state is set", async () => {
    const h = harness({ paused: true });
    await h.voice.speak(h.cfg, "a dialog is blocking me", "alpha");
    expect(h.said).toEqual([]);
    expect(getLiveState().state).toBe("idle");
    expect(h.logs).toContain('held "alpha" — manual mode');
  });

  // Manual is about conch volunteering; a recite or a wake's confirmation is
  // a person asking for sound.
  test("what a person asked for still plays in manual mode: a line, a recite's heading, a wake's courtesy line", async () => {
    const h = harness({ paused: true });
    await h.voice.speak(h.cfg, "you asked for this", "alpha", true);
    await h.voice.handle({
      type: "recite", sessionId: "s1", label: "alpha", announce: "", origin: "user",
      transcriptPath: transcript(assistant({ type: "text", text: "Here is the whole reply." })),
    });
    void h.voice.handle(wake());
    await waitFor("the courtesy line", () => h.said.includes("Mic open for alpha."));
    expect(h.said.slice(0, 3)).toEqual(["you asked for this", "alpha:", "Here is the whole reply."]);
    await waitFor("the mic", () => h.sessions[0]?.started === 1);
    await h.voice.close();
  });

  // 2026-10-08: the user asked how to turn speech off altogether. Manual holds only what conch
  // volunteers; Read replies aloud off (settings `speak`) is silence, a person's own recite included.
  test("Read replies aloud off: nothing is said, a recite included, and no state claims a reading", async () => {
    const h = harness({ paused: true, cfg: { speak: false } });
    await h.voice.speak(h.cfg, "you asked for this", "alpha", true);
    await h.voice.handle({
      type: "recite", sessionId: "s1", label: "alpha", announce: "", origin: "user",
      transcriptPath: transcript(assistant({ type: "text", text: "Here is the whole reply." })),
    });
    expect(h.said).toEqual([]);
    expect(getLiveState().state).toBe("idle");
    expect(h.logs).toContain("not reciting — Read replies aloud is off");
    expect(h.voice.speakBlocker(true)).toBe("voice-off");
    await h.voice.close();
  });

  test("the phone owning the voice: the state names the session, the bound is armed, nothing is synthesised here", async () => {
    const h = harness();
    h.lease.request("phone", 1);
    await h.voice.speak(h.cfg, "read on the phone", "alpha", true);
    expect(h.said).toEqual([]);
    expect(getLiveState()).toMatchObject({ state: "speaking", label: "alpha" });
    expect(h.latch).toEqual(["read on the phone"]);

    h.lease.request("mac", 1);
    await h.voice.speak(h.cfg, "read here", "alpha", true);
    expect(h.latch).toEqual(["read on the phone", "clear"]);
    expect(h.said).toEqual(["read here"]);
  });

  // C9b Cut B, outbox site 2 (F3, F6).
  test("another Mac holding the audio: only a line a person asked for is handed over, and no state is set", async () => {
    const h = harness();
    h.holder.yield("mac-b-owner", 1, 60_000);
    await h.voice.speak(h.cfg, "you asked", "alpha", true, "s1");
    await h.voice.speak(h.cfg, "conch volunteered", "alpha", false, "s1");
    expect(h.presented).toEqual([["mac-b-owner", "you asked", voiceFor(h.cfg, "alpha"), "alpha", "s1"]]);
    expect(h.said).toEqual([]);
    expect(getLiveState().state).toBe("idle");
  });
});

describe("the dashboard latch", () => {
  test("only a Stop reclassified as background work latches the flag the registry cannot correct", async () => {
    const h = harness({ cfg: { workingMic: false } });
    const working = (sessionId: string, over: Partial<TurnEvent> = {}): TurnEvent =>
      ({ type: "working", sessionId, label: sessionId, announce: "", eventAt: 1_000, ...over });
    await h.voice.handle(accepted(h, working("background", { backgroundWork: true })));
    await h.voice.handle(accepted(h, working("prompt")));
    expect(h.ledger.sessionStates.get("background")).toMatchObject({ status: "working", backgroundWork: true });
    expect(h.ledger.sessionStates.get("prompt")?.status).toBe("working");
    expect(h.ledger.sessionStates.get("prompt")?.backgroundWork).toBeUndefined();
  });
});

describe("turns and the audio holder", () => {
  // C9b Cut B, F1 and outbox site 1 (F6): audible somewhere, voiced elsewhere.
  test("a yielded turn keeps its checks and hands the announcement over: no bell, no reading, no mic", async () => {
    const h = harness({ cfg: { bell: true } });
    h.holder.yield("mac-b-owner", 1, 60_000);
    const event = accepted(h, turnEnd());
    await h.voice.handle(event);
    expect(h.gone).toEqual(["s1"]);
    expect(h.ledger.sessionStates.get("s1")?.status).toBe("waiting");
    expect(h.presented).toEqual([["mac-b-owner", event.announce, voiceFor(h.cfg, "alpha"), "alpha", "s1"]]);
    expect(h.ledger.lastTurn).toBe(event);
    expect(h.cues).toEqual([]);
    expect(h.said).toEqual([]);
    expect(h.sessions).toEqual([]);
  });

  test("a wake is refused before its courtesy line while another Mac holds the audio", async () => {
    const h = harness();
    h.holder.yield("mac-b-owner", 1, 60_000);
    await h.voice.handle(wake());
    expect(h.said).toEqual([]);
    expect(h.presented).toEqual([]);
    expect(h.gone).toEqual([]);
    expect(h.sessions).toEqual([]);
    expect(h.logs).toContain("wake refused — mac-b-ow has the audio");
  });

  // D2: reload an idle-unloaded whisper-server under whatever plays first.
  test("a wake prewarms before its courtesy line; a finished turn prewarms before the bell", async () => {
    const w = harness();
    void w.voice.handle(wake());
    await waitFor("the mic", () => w.sessions[0]?.started === 1);
    expect(w.order.slice(0, 2)).toEqual(["prewarm", "said:Mic open for alpha."]);
    await w.voice.close();

    let checks = 0;
    const t = harness({ cfg: { bell: true }, sessionGone: () => ++checks > 1 });
    await t.voice.handle(accepted(t, turnEnd()));
    expect(t.order.slice(0, 3)).toEqual(["prewarm", `cue:${t.cfg.bellSound}`, "said:alpha: the build is green."]);
  });

  // The phone owns the ear as well as the voice.
  test("the phone holding the audio: no barge recorder, no speaking state, no open cue, no mic", async () => {
    const h = harness({ cfg: { bargeThresholdPct: 10, micCues: true } });
    h.lease.request("phone", 1);
    await h.voice.handle(accepted(h, turnEnd()));
    expect(h.barges()).toBe(0);
    expect(getLiveState().state).toBe("idle");
    expect(h.said).toEqual([]);
    expect(h.cues).toEqual([]);
    expect(h.sessions.map((session) => session.started)).toEqual([0]);
    expect(h.logs).toContain('mic held — the phone has the ear ("alpha")');
  });

  // The claim landed and the Mac opened its mic in the same second, then both
  // machines transcribed the user and both injected.
  test("the phone claiming the audio during the announcement keeps the Mac's mic shut", async () => {
    const h = harness({ holdSpeech: true, cfg: { micCues: true } });
    const turn = h.voice.handle(accepted(h, turnEnd()));
    await waitFor("the announcement", () => h.said.length === 1);
    h.lease.request("phone", 1);
    h.playing.get("alpha: the build is green.")!.finish();
    await turn;
    expect(h.cues).toEqual([]);
    expect(h.sessions.map((session) => session.started)).toEqual([0]);
    expect(h.logs).toContain('mic held — the phone has the ear ("alpha")');
  });

  test("another Mac taking the audio during the announcement keeps this Mac's mic shut", async () => {
    const h = harness({ holdSpeech: true, cfg: { micCues: true } });
    const turn = h.voice.handle(accepted(h, turnEnd()));
    await waitFor("the announcement", () => h.said.length === 1);
    h.holder.yield("mac-b-owner", 1, 60_000);
    h.playing.get("alpha: the build is green.")!.finish();
    await turn;
    expect(h.cues).toEqual([]);
    expect(h.sessions.map((session) => session.started)).toEqual([0]);
    expect(h.logs).toContain('mic held — the other Mac has the ear ("alpha")');
  });

  test("the mic reservation re-checks the holder after waiting for the lane to go quiet", async () => {
    const h = harness({ holdSpeech: true });
    void h.speech.speak(h.cfg, "the lane is busy");
    await waitFor("the lane", () => h.said.length === 1);
    void h.voice.handle(wake({ compose: true }));
    await waitFor("the reservation", () => h.voice.capturing());
    h.holder.yield("mac-b-owner", 1, 60_000);
    h.playing.get("the lane is busy")!.finish();
    await waitFor("the reservation to give up", () => !h.voice.capturing());
    await Bun.sleep(30);
    expect(h.sessions.map((session) => session.started)).toEqual([0]);
  });

  test("the barge path re-checks the holder after the lane goes quiet, before arming a recorder", async () => {
    const h = harness({ holdSpeech: true, cfg: { bargeThresholdPct: 10 } });
    void h.speech.speak(h.cfg, "the lane is busy");
    await waitFor("the lane", () => h.said.length === 1);
    const turn = h.voice.handle(accepted(h, turnEnd()));
    await waitFor("the announcement to wait for quiet", () => getLiveState().state === "speaking");
    h.holder.yield("mac-b-owner", 1, 60_000);
    h.playing.get("the lane is busy")!.finish();
    await turn;
    expect(h.barges()).toBe(0);
    expect(h.said).toEqual(["the lane is busy"]);
  });
});

/** Synthetic provider state; the production pending-approval reader observes each change. */
function replaceApproval(path: string, next: "resolved" | "new-request"): void {
  const entries = next === "resolved"
    ? [assistant(bash), user({ type: "tool_result", tool_use_id: "tu_1", content: "answered by keyboard" })]
    // Same tool/summary, distinct native ID: textual equality does not authorize it.
    : [assistant({ ...bash, id: "tu_new" })];
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

describe("permission request lifetime", () => {
  test("a prompt still announces when bypass-permissions is on", async () => {
    // The user's own settings.json had `"bypass-permissions": true`, and every
    // permission prompt on the machine went silent: he was never told of a
    // permission question, only that the session was working.
    //
    // The setting only decides how conch STARTS sessions — it adds the agent's
    // bypass flag to the command line — so it cannot bind a session conch did
    // not start, one already running when it was switched on, or a Codex thread
    // under `approval_policy = "on-request"`. A prompt that fired at all is
    // proof the bypass did not apply to that session, so it must be announced.
    const path = pendingBash();
    const h = harness({ cfg: { bypassPermissions: true }, heard: [[]] });
    const turn = h.voice.handle(accepted(h, permission(path)));
    try {
      await waitFor("the permission announcement", () => h.said.includes(approvalAnnounce("alpha", ask)));
    } finally {
      h.voice.stop("test cleanup");
      await turn;
    }
  });

  test("keyboard resolution closes an idle permission mic without another voice event", async () => {
    const path = pendingBash();
    const h = harness({ heard: [[]] });
    const turn = h.voice.handle(accepted(h, permission(path)));
    try {
      await waitFor("permission mic", () => h.sessions[0]?.started === 1);
      replaceApproval(path, "resolved");
      await waitFor("stale permission mic to close", () => !h.voice.capturing());
      await turn;
      expect(h.keys).toEqual([]);
    } finally {
      h.voice.stop("test cleanup");
      await turn;
    }
  });

  for (const next of ["resolved", "new-request"] as const) {
    test(`${next} during the announcement cancels the mic and approval`, async () => {
      const path = pendingBash();
      const h = harness({ holdSpeech: true, heard: [["yes"]] });
      const announce = approvalAnnounce("alpha", ask);
      const turn = h.voice.handle(accepted(h, permission(path)));
      await waitFor("permission announcement", () => h.playing.has(announce));
      replaceApproval(path, next);
      h.playing.get(announce)!.finish();
      await turn;
      expect(h.keys).toEqual([]);
      expect(h.sessions).toEqual([]);
    });

    test(`${next} while listening cannot use the captured yes`, async () => {
      const path = pendingBash();
      const h = harness({ heard: [[]] });
      const turn = h.voice.handle(accepted(h, permission(path)));
      await waitFor("permission mic", () => h.sessions[0]?.started === 1);
      replaceApproval(path, next);
      h.sessions[0]!.hear("yes");
      await turn;
      expect(h.keys).toEqual([]);
      expect(h.voice.capturing()).toBe(false);
    });
  }

  test("a request resolved during the bell is never announced", async () => {
    const path = pendingBash();
    const h = harness({ holdCues: true, cfg: { bell: true }, heard: [["yes"]] });
    const turn = h.voice.handle(accepted(h, permission(path)));
    await waitFor("attention bell", () => h.cueExits.length === 1);
    replaceApproval(path, "resolved");
    // Finish every cue the old path erroneously reaches, so this fails on its assertions.
    h.cfg.micCues = false;
    h.cueExits[0]!(0);
    await turn;
    expect(h.said).toEqual([]);
    expect(h.keys).toEqual([]);
  });

  test("the final injection callback rejects a replacement request", async () => {
    const path = pendingBash();
    const h = harness({ heard: [["yes"]], beforeKey: () => replaceApproval(path, "new-request") });
    await h.voice.handle(accepted(h, permission(path)));
    expect(h.keys).toEqual([]);
  });

  test("replacement while conch explains it can't grant always cancels the yes that follows", async () => {
    const path = pendingBash();
    const h = harness({ holdSpeech: true, heard: [["always"], ["yes"]] });
    const announce = approvalAnnounce("alpha", ask);
    const confirmation = APPROVAL_NO_ALWAYS;
    const turn = h.voice.handle(accepted(h, permission(path)));
    await waitFor("permission announcement", () => h.playing.has(announce));
    h.playing.get(announce)!.finish();
    await waitFor("always confirmation", () => h.playing.has(confirmation));
    replaceApproval(path, "new-request");
    h.playing.get(confirmation)!.finish();
    await turn;
    expect(h.keys).toEqual([]);
    expect(h.sessions).toHaveLength(1);
  });

  test("manual resolution during the second always listen invalidates its yes", async () => {
    const path = pendingBash();
    const h = harness({ heard: [["always"], []] });
    const turn = h.voice.handle(accepted(h, permission(path)));
    await waitFor("second permission mic", () => h.sessions[1]?.started === 1);
    replaceApproval(path, "resolved");
    h.sessions[1]!.hear("yes");
    await turn;
    expect(h.keys).toEqual([]);
  });

  for (const next of ["resolved", "new-request"] as const) {
    test(`an alternative after our Escape handles ${next} without answering a new ask`, async () => {
      const path = pendingBash();
      const h = harness({ heard: [["no, use main instead"]], key: () => {
        replaceApproval(path, next);
        return { via: "tmux" };
      } });
      await h.voice.handle(accepted(h, permission(path)));
      expect(h.keys).toEqual(["Escape"]);
      expect(h.texts).toEqual(next === "resolved" ? ["use main instead"] : []);
    });
  }

  test("always never walks to the dialog's always row: the yes that follows is a plain Enter", async () => {
    const path = pendingBash();
    const h = harness({ heard: [["always"], ["yes"]] });
    await h.voice.handle(accepted(h, permission(path)));
    expect(h.keys).toEqual(["Enter"]);
  });
});

/** B5: the four-way decision, by voice. */
describe("permission by voice", () => {
  test("only a permission prompt, for a tool still waiting, gets a voice — and the row says what", async () => {
    const h = harness({ heard: [["yes"]] });
    const event = accepted(h, permission(pendingBash()));
    await h.voice.handle(event);
    expect(event.approval).toMatchObject(ask);
    expect(h.gone).toEqual(["s1"]); // treated as the announced turn it is
    expect(h.ledger.sessionStates.get("s1")?.detail).toBe(approvalDetail(ask));
    expect(h.said[0]).toBe(approvalAnnounce("alpha", ask));
    expect(h.keys).toEqual(["Enter"]);

    // bypass-permissions is deliberately NOT one of the quiet cases: it decides
    // how conch starts sessions, not whether a prompt that already fired is
    // real. Its own test is above.
    const idle = harness();
    await idle.voice.handle(accepted(idle, permission(pendingBash(), { ntype: "idle_prompt" })));
    const answered = harness();
    await answered.voice.handle(accepted(answered, permission(transcript(
      assistant(bash), user({ type: "tool_result", tool_use_id: "tu_1", content: "ok" }),
    ))));
    for (const quiet of [idle, answered]) {
      expect(quiet.said).toEqual([]);
      expect(quiet.sessions).toEqual([]);
    }
  });

  test("a permission announcement is held by manual mode like any announced turn", async () => {
    const h = harness({ paused: true });
    const event = accepted(h, permission(pendingBash()));
    await h.voice.handle(event);
    expect(h.said).toEqual([]);
    expect(h.sessions).toEqual([]);
    expect(h.ledger.pending.get("s1")).toBe(event);
    expect(h.ledger.lastTurn).toBe(event);
  });

  test("announce, then listen — and the mic is held while the ear is elsewhere", async () => {
    const here = harness({ heard: [["no"]] });
    await here.voice.handle(accepted(here, permission(pendingBash())));
    const announced = here.order.indexOf(`said:${approvalAnnounce("alpha", ask)}`);
    expect(announced).toBeGreaterThan(-1);
    expect(here.order.indexOf("start")).toBeGreaterThan(announced);
    expect(here.keys).toEqual(["Escape"]);

    const phone = harness({ heard: [["yes"]] });
    phone.lease.request("phone", 1);
    await phone.voice.handle(accepted(phone, permission(pendingBash())));
    expect(phone.latch).toEqual([approvalAnnounce("alpha", ask)]);
    expect(phone.sessions).toEqual([]);
    expect(phone.logs).toContain('mic held — the phone has the ear ("alpha")');

    const other = harness({ heard: [["yes"]] });
    other.holder.yield("mac-b-owner", 1, 60_000);
    await other.voice.handle(accepted(other, permission(pendingBash())));
    expect(other.said).toEqual([]);
    expect(other.sessions).toEqual([]);
    expect(other.logs).toContain('mic held — the other Mac has the ear ("alpha")');
  });

  test("unclear is re-asked once, then left for the keyboard", async () => {
    const h = harness({ heard: [["banana split"], ["purple monkey dishwasher"]] });
    await h.voice.handle(accepted(h, permission(pendingBash())));
    expect(h.said).toEqual([approvalAnnounce("alpha", ask), APPROVAL_REASK, APPROVAL_KEYBOARD]);
    expect(h.keys).toEqual([]);
    expect(h.sessions).toHaveLength(2);
  });

  test("always is never granted: conch says why and asks for yes or no once", async () => {
    // Claude Code 2.1.280's always option grants something different per tool
    // (measured: folder access for a Bash command), reached by a blind Down, Enter.
    const insists = harness({ heard: [["always"], ["always"]] });
    await insists.voice.handle(accepted(insists, permission(pendingBash())));
    expect(insists.said).toEqual([approvalAnnounce("alpha", ask), APPROVAL_NO_ALWAYS, APPROVAL_KEYBOARD]);
    expect(insists.keys).toEqual([]);

    const no = harness({ heard: [["always"], ["no"]] });
    await no.voice.handle(accepted(no, permission(pendingBash())));
    expect(no.keys).toEqual(["Escape"]);
  });

  test("instead is Escape, then the alternative typed as the next prompt", async () => {
    const h = harness({ heard: [["no, use main instead"]] });
    await h.voice.handle(accepted(h, permission(pendingBash())));
    expect(h.order.filter((step) => step.startsWith("key:") || step.startsWith("text:")))
      .toEqual(["key:Escape", "text:use main instead"]);
    expect(h.ledger.injectedAt.has("s1")).toBe(true);
  });

  test("alternative prompts observe direct delivery without adding keys or confirmation retries", async () => {
    const scenarios: Array<{ result: InjectTextResult; autoSubmit: boolean; state: RecordObservation["state"]; code: string }> = [
      { result: { via: "tmux" }, autoSubmit: true, state: "delivered", code: "transport-submitted" },
      { result: { via: "tmux" }, autoSubmit: false, state: "staged", code: "staged-not-submitted" },
      { result: { via: "none", failed: true, reason: "automation-failed" }, autoSubmit: true, state: "failed", code: "automation-failed" },
      { result: { via: "clipboard" }, autoSubmit: true, state: "failed", code: "clipboard-fallback" },
      { result: { via: "none", interrupted: true }, autoSubmit: true, state: "unknown", code: "delivery-interrupted" },
    ];
    for (const scenario of scenarios) {
      const path = pendingBash();
      const events: RecordObservation[] = [];
      let nativeId = "original-native-id";
      const h = harness({
        heard: [["no, use main instead"]], cfg: { autoSubmit: scenario.autoSubmit },
        observeRecords: (event) => events.push(event),
        window: () => ({ ...busy(), backend: "claude", agentSessionId: nativeId }),
        inject: () => { nativeId = "replacement-native-id"; return scenario.result; },
      });
      try {
        await h.voice.handle(accepted(h, permission(path)));
        expect(h.keys).toEqual(["Escape"]);
        expect(h.texts).toEqual(["use main instead"]);
        const delivery = events.filter(({ kind }) => kind === "delivery");
        expect(delivery.map(({ state }) => state)).toEqual(["accepted", scenario.state]);
        expect(delivery[0]?.code).toBe("alternative-prompt-accepted");
        expect(delivery.at(-1)?.code).toBe(scenario.code);
        expect(delivery.map(({ nativeId }) => nativeId)).toEqual(["original-native-id", "original-native-id"]);
        expect(new Set(delivery.map(({ actionId }) => actionId)).size).toBe(1);
        expect(JSON.stringify(delivery)).not.toContain("use main instead");
      } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
    }
  });

  test("a thrown alternative transport records uncertainty and preserves the thrown outcome", async () => {
    const path = pendingBash();
    const events: RecordObservation[] = [];
    const h = harness({
      heard: [["no, use main instead"]], observeRecords: (event) => events.push(event),
      inject: () => { throw Error("synthetic transport uncertainty"); },
    });
    try {
      await expect(h.voice.handle(accepted(h, permission(path)))).rejects.toThrow("synthetic transport uncertainty");
      expect(h.keys).toEqual(["Escape"]);
      const delivery = events.filter(({ kind }) => kind === "delivery");
      expect(delivery.map(({ state }) => state)).toEqual(["accepted", "unknown"]);
      expect(delivery.at(-1)?.code).toBe("delivery-outcome-unknown");
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  // reserveNormalMic is the invariant: no mic while TTS speaks.
  test("the permission mic waits for the lane to go quiet before it opens", async () => {
    const h = harness({ holdSpeech: true, heard: [["yes"]] });
    const announce = approvalAnnounce("alpha", ask);
    const turn = h.voice.handle(accepted(h, permission(pendingBash())));
    await waitFor("the announcement", () => h.said.includes(announce));
    void h.speech.speak(h.cfg, "something queued behind it");
    h.playing.get(announce)!.finish();
    await waitFor("the queued line", () => h.said.includes("something queued behind it"));
    await Bun.sleep(30);
    expect(h.sessions.map((session) => session.started)).toEqual([0]);
    expect(h.voice.capturing()).toBe(true); // reserved, waiting for quiet
    h.playing.get("something queued behind it")!.finish();
    await turn;
    expect(h.sessions.map((session) => session.started)).toEqual([1]);
    expect(h.keys).toEqual(["Enter"]);
  });
});

describe("the mic, the cue and the composer", () => {
  // The user found that clicking the mic turned it on, though conch said it was reading first.
  // A dictation into the composer is visual; a voice wake still announces.
  test("a composer dictation opens the mic without announcing or cueing first", async () => {
    const h = harness({ cfg: { micCues: true } });
    void h.voice.handle(wake({ compose: true }));
    await waitFor("the mic", () => h.sessions[0]?.started === 1);
    expect(h.said).toEqual([]);
    expect(h.cues).toEqual([]);
    await h.voice.close();
  });

  // `mic cue took 3.9s` on a 3.9s open: the cue was the wait. It is fired, and
  // the audio gate still keeps the mic shut until it has finished sounding.
  test("a voice wake fires its open cue without waiting for it, and the mic still waits for the cue to end", async () => {
    const h = harness({ holdCues: true, cfg: { micCues: true } });
    void h.voice.handle(wake());
    await waitFor("the decision to listen", () => h.logs.some((line) => line.startsWith('listening → "alpha"')));
    expect(h.said).toEqual(["Mic open for alpha."]);
    expect(h.cues).toEqual(["/System/Library/Sounds/Tink.aiff"]);
    await Bun.sleep(30);
    expect(h.sessions.map((session) => session.started)).toEqual([0]);
    h.cueExits[0]!(0);
    await waitFor("the mic", () => h.sessions[0]?.started === 1);
    await h.voice.close();
  });

  // "0.0s after the press" measured the daemon agreeing with itself; the arm
  // is the moment a person can talk.
  test("press-to-open is measured at the arm, once, and the decision line claims no timing", async () => {
    const h = harness();
    void h.voice.handle(wake({ compose: true }));
    await waitFor("the mic", () => h.sessions[0]?.started === 1);
    expect(h.logs.find((line) => line.startsWith("listening → "))).not.toContain("after the press");
    h.hooks[0]!.onState?.("armed");
    h.hooks[0]!.onState?.("armed");
    expect(h.logs.filter((line) => /^mic armed \d+\.\ds after the press$/.test(line))).toHaveLength(1);
    await h.voice.close();
  });

  // The daemon log lives for weeks in /tmp: it records which session got a
  // dictation and how long it was, and at most a short classifier preview.
  test("dictated and injected words never reach the log in full", async () => {
    const path = transcript(assistant({ type: "text", text: "First part of the reply. Second part follows. A third closes it." }));
    const composer = harness({ cfg: { readFull: true }, gap: () => ({ text: "please also add a regression test" }) });
    await composer.voice.handle(accepted(composer, turnEnd({ compose: true, transcriptPath: path, announce: "alpha: First part of the reply." })));
    const sent = harness();
    await sent.voice.handle(inject("tell the database team the migration is ready"));
    expect(sent.texts).toEqual(["tell the database team the migration is ready"]);
    const logs = [...composer.logs, ...sent.logs];
    expect(logs).toContain("dictated → composer (33 chars)");
    expect(logs).toContain('heard → "alpha" (45 chars)');
    expect(logs.filter((line) => line.includes("regression test") || line.includes("migration is ready"))).toEqual([]);
  });

  test("a composer dictation heard mid-read goes back to the composer, never into the session", async () => {
    const path = transcript(assistant({ type: "text", text: "First part of the reply. Second part follows. A third closes it." }));
    const h = harness({ cfg: { readFull: true }, gap: () => ({ text: "please also add a regression test" }) });
    const before = getLiveState().dictated?.id ?? 0;
    await h.voice.handle(accepted(h, turnEnd({ compose: true, transcriptPath: path, announce: "alpha: First part of the reply." })));
    expect(getLiveState().dictated).toEqual({ text: "please also add a regression test", id: expect.any(Number), sessionId: "s1" });
    expect(h.texts).toEqual([]);
  });
});

/** Real controller/FIFO/reducer, with synthetic bytes and no processes or files. */
function failingDictation(stage: "capture" | "read" | "transcribe", firstResult?: Promise<void>) {
  const recorders: Array<{ finish(text: string, error?: string): void; stops: string[] }> = [];
  const callbacks = new Set<() => void>();
  const controller = new DictationController({
    backend: {
      open() {
        const result = deferred<CapturedAudio>();
        const stops: string[] = [];
        const recorder = {
          stops,
          finish(text: string, error?: string) {
            result.resolve({ rawPath: text, finalBytes: 32_000, ...(error ? { error } : {}) });
          },
        };
        recorders.push(recorder);
        return {
          finished: result.promise,
          stop(reason) {
            stops.push(reason);
            recorder.finish("but keep the comments");
          },
        } satisfies RecorderHandle;
      },
      read(capture) {
        if (stage === "read" && capture.rawPath === "failed fragment") throw new Error("synthetic read failure");
        return new TextEncoder().encode(capture.rawPath);
      },
    },
    transcriber: {
      async transcribe(pcm) {
        const text = new TextDecoder().decode(pcm);
        if (text !== "failed fragment") await firstResult;
        return stage === "transcribe" && text === "failed fragment"
          ? { text: "", error: "synthetic transcription failure" }
          : { text };
      },
    },
    minimumBytes: 16_000,
    deleteRaw() {},
    clock: {
      setTimeout(callback) { callbacks.add(callback); return callback; },
      clearTimeout(handle) { callbacks.delete(handle as () => void); },
    },
  });
  const session: RuntimeDictationSession = {
    controller,
    get micOpen() { return controller.micOpen; },
    get state() { return controller.state; },
    start: (capture) => controller.start(capture),
    resume: (capture) => controller.resume(capture),
    nextEvent: () => controller.nextEvent(),
    acknowledge: (event) => controller.acknowledge(event),
    requestBarrier: (reason) => controller.requestBarrier(reason),
    requestTimeout: () => controller.requestTimeout(),
    setIdleWindowSecs: (seconds) => controller.scheduleTimeout(seconds * 1000),
    abort: () => controller.requestBarrier("manual-reply").done,
  };
  return { controller, session, recorders };
}

describe("dictation failure recovery", () => {
  test("draft recovery completes even when the post-drain warning fails", async () => {
    const audio = failingDictation("transcribe");
    const h = harness({
      dictationSession: () => audio.session,
      cfg: { interruptOnManualReply: false },
      failSpeech: (text) => text.startsWith("Dictation was incomplete"),
    });
    const before = getLiveState().dictated?.id ?? 0;
    const turn = h.voice.handle(wake());
    const outcome = turn.then(() => null, (error) => error);
    await waitFor("first synthetic recorder", () => audio.recorders.length === 1);
    audio.recorders[0]!.finish("make the change");
    await waitFor("first result to drain", () => audio.recorders.length === 2 && audio.controller.finalWorkerIdle);
    audio.recorders[1]!.finish("failed fragment");
    expect(await outcome).toEqual(new Error("synthetic speech failure"));
    expect(h.texts).toEqual([]);
    expect(getLiveState().dictated).toEqual({
      text: "make the change but keep the comments", id: expect.any(Number), sessionId: "s1",
    });
    expect(h.voice.capturing()).toBe(false);
    expect(h.violations).toEqual([]);
  });

  test("a failed tail cancels an earlier send already waiting for its barrier", async () => {
    const first = deferred<void>();
    const audio = failingDictation("transcribe", first.promise);
    const h = harness({ dictationSession: () => audio.session, cfg: { interruptOnManualReply: false } });
    const before = getLiveState().dictated?.id ?? 0;
    const turn = h.voice.handle(wake());
    await waitFor("first synthetic recorder", () => audio.recorders.length === 1);
    audio.recorders[0]!.finish("make the change. Send.");
    await waitFor("second synthetic recorder", () => audio.recorders.length === 2);
    audio.recorders[1]!.finish("failed fragment");
    await waitFor("failed capture queued before send", () => audio.recorders.length === 3);
    first.resolve();
    await turn;
    expect(h.texts).toEqual([]);
    expect(getLiveState().dictated).toEqual({
      text: "make the change. but keep the comments", id: expect.any(Number), sessionId: "s1",
    });
    expect(audio.controller.state).toBe("idle");
    expect(h.violations).toEqual([]);
  });

  test("one utterance drained twice is recovered once, not repeated in the draft", async () => {
    // The user's report: a sentence arrived in the composer six times, space-joined,
    // until he closed the conversation bar. The published dictation itself held the
    // repeats, so nothing on the app side could have deduplicated them — the
    // recovery joined a drain backlog in which the same words appeared again and
    // again. Here the buffered segment and the words the drain hands back are the
    // SAME utterance, which is exactly the shape that corrupted the draft.
    const audio = failingDictation("transcribe");
    const h = harness({ dictationSession: () => audio.session, cfg: { interruptOnManualReply: false } });
    const before = getLiveState().dictated?.id ?? 0;
    const turn = h.voice.handle(wake());
    await waitFor("first synthetic recorder", () => audio.recorders.length === 1);
    // The same words the exit drain will hand back when it stops the live recorder.
    audio.recorders[0]!.finish("but keep the comments");
    await waitFor("first result to drain", () => audio.recorders.length === 2 && audio.controller.finalWorkerIdle);
    audio.recorders[1]!.finish("failed fragment");
    await turn;
    expect(h.texts).toEqual([]);
    // Published ONCE, and the sentence appears once inside it.
    expect(getLiveState().dictated).toEqual({
      text: "but keep the comments", id: expect.any(Number), sessionId: "s1",
    });
    expect(h.violations).toEqual([]);
  });

  for (const stage of ["capture", "read", "transcribe"] as const) {
    test(`a ${stage} failure preserves good speech as a draft and never submits it`, async () => {
      const audio = failingDictation(stage);
      const h = harness({ dictationSession: () => audio.session, cfg: { interruptOnManualReply: false } });
      const before = getLiveState().dictated?.id ?? 0;
      const turn = h.voice.handle(wake());
      await waitFor("first synthetic recorder", () => audio.recorders.length === 1);
      audio.recorders[0]!.finish("make the change");
      await waitFor("first result to drain", () => audio.recorders.length === 2 && audio.controller.finalWorkerIdle);
      audio.recorders[1]!.finish("failed fragment", stage === "capture" ? "synthetic capture failure" : undefined);
      await turn;
      expect(h.texts).toEqual([]);
      expect(h.keys).toEqual([]);
      expect(getLiveState().dictated).toEqual({
        text: "make the change but keep the comments", id: expect.any(Number), sessionId: "s1",
      });
      expect(h.errors.some((entry) => String(entry[1]).includes("incomplete"))).toBe(true);
      expect(h.said.at(-1)).toBe("Dictation was incomplete. Your recovered words are in the draft. Review them or retry before sending.");
      expect(h.voice.capturing()).toBe(false);
      expect(audio.controller.state).toBe("idle");
      expect(h.violations).toEqual([]);
    });
  }
});

describe("an event naming a background job's hidden window", () => {
  // The wire shape a conch MCP server that started before #187 sends for
  // `review_to_front(session: "conch")`: the window's stale id and pid. The
  // daemon's socket door (`addressWindow`) runs it through
  // `addressParkedWindow`; the loop latches it; the published row carries it.
  test("a review sent to the window's stale id lands on the job's row in published state", async () => {
    const claudeDir = mkdtempSync(join(tmpdir(), "conch-stale-window-"));
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    const register = (pid: number, entry: object) => writeFileSync(
      join(claudeDir, "sessions", `${pid}.json`),
      JSON.stringify({ pid, cwd: "/Users/t", entrypoint: "cli", status: "idle", ...entry }),
    );
    // The window must be a live pid to route; this process is.
    register(process.pid, { sessionId: "pred", kind: "interactive", name: "conch", parkedJobId: "succjob" });
    register(72858, { sessionId: "succ", kind: "bg", name: "conch", jobId: "succjob" });
    const options = { configDir: join(claudeDir, "conch-config"), codexHome: join(claudeDir, "codex"), processParents: async () => null };
    try {
      const rows = (await registrySnapshot(claudeDir, options))!.infos;
      expect(rows.map((row) => row.sessionId)).toEqual(["succ"]);
      const wire: TurnEvent = {
        type: "turn-end", sessionId: "pred", pid: process.pid, label: "conch",
        announce: "conch has work ready for your review: the stale-id fix", eventAt: 1,
        review: { summary: "the stale-id fix", link: "https://example.com/pr" },
      };
      const event = await addressParkedWindow(claudeDir, wire, (id) => rows.some((row) => row.sessionId === id)) as TurnEvent;
      // Manual mode: the latch happens, nothing is spoken or opened.
      const h = harness({ paused: true });
      await h.voice.handle(accepted(h, event));
      const published = buildPublishedState("device", buildPanelModel({
        sessions: rows,
        sessionStates: h.ledger.sessionStates,
        pausedSessionIds: new Set(),
        live: { state: "idle", label: "", partial: "" },
        mode: { muted: false, paused: false, holding: 0 },
        activeSessionId: null,
        navSelectedId: null,
      }), new Map(), new Set(), Date.now());
      expect(published.rows.map((row) => row.id)).toEqual(["succ"]);
      expect(published.rows[0]!.review).toMatchObject({ summary: "the stale-id fix", link: "https://example.com/pr" });
      expect(h.ledger.sessionStates.has("pred")).toBe(false);
    } finally {
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });
});

/**
 * A deliverable has ONE identity from filing until a newer one replaces it.
 * Its published `at` used to be the session's LATEST latch time, so every
 * turn-end or notification re-stamped it: the Mac keyed the pane on it and
 * snapped back to the conversation while it was being read. And it was not
 * published at all while the session worked, so replying to the agent pulled
 * it out of both apps.
 */
describe("a deliverable keeps one identity from filing until a newer one", () => {
  const modelFor = (h: Harness) => buildPanelModel({
    sessions: [{ sessionId: "s1", name: "alpha" } as SessionInfo],
    sessionStates: h.ledger.sessionStates,
    pausedSessionIds: new Set(),
    live: { state: "idle", label: "", partial: "" },
    mode: { muted: false, paused: false, holding: 0 },
    activeSessionId: null,
    navSelectedId: null,
  });
  const rowFor = (h: Harness) => modelFor(h).rows[0]!;
  const publishedReview = (h: Harness) =>
    buildPublishedState("device", modelFor(h), new Map(), new Set(), Date.now()).rows[0]!.review;

  test("routine events neither re-stamp it nor hide it while the session works", async () => {
    const h = harness({ paused: true });
    const review = { summary: "hero v3", link: HERO_V3 };
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 1_000, review, cwd: HERO_DIR })));
    const filed = filedAs("s1", { ...review, at: 1_000 });
    expect(h.ledger.sessionStates.get("s1")?.review).toEqual(filed);
    expect(rowFor(h).review).toEqual(filed);
    expect(reviewReady(rowFor(h))).toBe(true);

    // Replying to the agent starts a turn.
    await h.voice.handle(accepted(h, { type: "working", sessionId: "s1", label: "alpha", announce: "", eventAt: 2_000 }));
    expect(rowFor(h).status).toBe("working");
    expect(rowFor(h).review).toEqual(filed);
    expect(publishedReview(h)).toEqual(onWire(filed));
    expect(reviewReady(rowFor(h))).toBe(false);

    await h.voice.handle(accepted(h, { type: "needs-you", ntype: "idle_prompt", sessionId: "s1", label: "alpha", announce: "", eventAt: 3_000 }));
    expect(rowFor(h).status).toBe("needs");
    expect(publishedReview(h)).toEqual(onWire(filed));
    expect(reviewReady(rowFor(h))).toBe(true);

    await h.voice.handle(accepted(h, turnEnd({ eventAt: 4_000 })));
    expect(rowFor(h)).toMatchObject({ status: "waiting", at: 4_000 });
    expect(publishedReview(h)).toEqual(onWire(filed));
    expect(reviewReady(rowFor(h))).toBe(true);

    // Sending it again, even unchanged, is a newer deliverable.
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 5_000, review, cwd: HERO_DIR })));
    // …and the next version of the same artifact.
    expect(publishedReview(h)).toEqual(onWire(filedAs("s1", { ...review, at: 5_000 }, 2)));
  });

  test("its identity is minted once at filing, survives republishing, and moves only for a newer one", async () => {
    const h = harness({ paused: true });
    const review = { summary: "hero v3", link: HERO_V3 };
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 1_000, review, cwd: HERO_DIR })));
    const first = rowFor(h).review?.id;
    expect(first).toBeTruthy();

    // Routine events carry the record forward. None of them re-stamp it.
    await h.voice.handle(accepted(h, { type: "working", sessionId: "s1", label: "alpha", announce: "", eventAt: 2_000 }));
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 4_000 })));
    expect(rowFor(h).review?.id).toBe(first);
    expect(publishedReview(h)?.id).toBe(first);

    // A newer deliverable is a different one, even filing the identical text again.
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 5_000, review, cwd: HERO_DIR })));
    expect(rowFor(h).review?.id).not.toBe(first);

    // Two deliverables differing only in what they say are still two deliverables: the
    // filing time alone would collide inside a millisecond.
    expect(reviewIdentity("s1", { ...review, at: 5_000 }))
      .not.toBe(reviewIdentity("s1", { summary: "hero v4", link: review.link, at: 5_000 }));
  });

  /**
   * Since PR #191 the deliverable lived only in the in-memory latch, so every
   * daemon restart erased each session's current one from both apps. It is
   * written out when filed and restored on start with the same `at`; status is
   * not, and still comes from the registry and hooks.
   */
  test("it survives a daemon restart with the same identity; status does not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conch-reviews-"));
    const reviewsPath = join(dir, "reviews.json");
    try {
      const before = harness({ paused: true, ledger: new SessionLedger(reviewsPath) });
      const review = { summary: "hero v3", link: HERO_V3 };
      await before.voice.handle(accepted(before, turnEnd({ eventAt: 1_000, review, cwd: HERO_DIR })));
      const filed = filedAs("s1", { ...review, at: 1_000 });

      // The restart: a new ledger over the same file, and nothing else carried.
      const restarted = new SessionLedger(reviewsPath);
      restarted.restoreReviews();
      const after = harness({ paused: true, ledger: restarted });
      expect(publishedReview(after)).toEqual(onWire(filed));

      // The registry says busy, newer than nothing: the row works, the review stays.
      const registry = buildPanelModel({
        sessions: [{ sessionId: "s1", name: "alpha", status: "busy", statusUpdatedAt: 500 } as SessionInfo],
        sessionStates: restarted.sessionStates,
        pausedSessionIds: new Set(),
        live: { state: "idle", label: "", partial: "" },
        mode: { muted: false, paused: false, holding: 0 },
        activeSessionId: null,
        navSelectedId: null,
      }).rows[0]!;
      expect(registry.status).toBe("working");
      expect(registry.review).toEqual(filed);

      // A hook after the restart sets status and carries the same record.
      await after.voice.handle(accepted(after, { type: "working", sessionId: "s1", label: "alpha", announce: "", eventAt: 2_000 }));
      expect(rowFor(after)).toMatchObject({ status: "working", at: 2_000 });
      expect(publishedReview(after)).toEqual(onWire(filed));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * `review_to_front` used to send a synthetic `turn-end`: a publication mid-turn
 * latched the row waiting while the agent worked, opened the mic for a reply,
 * and the real Stop announced again. It is its own event now.
 */
describe("a publication is not the end of a turn", () => {
  const rowFor = (h: Harness) => buildPanelModel({
    sessions: [{ sessionId: "s1", name: "alpha" } as SessionInfo],
    sessionStates: h.ledger.sessionStates,
    pausedSessionIds: new Set(),
    live: { state: "idle", label: "", partial: "" },
    mode: { muted: false, paused: false, holding: 0 },
    activeSessionId: null,
    navSelectedId: null,
  }).rows[0]!;
  const review = { summary: "hero v3", link: HERO_V3 };
  const announce = "alpha has work ready for your review: hero v3";
  const published = (over: Partial<TurnEvent> = {}): TurnEvent => ({
    type: "review-published", sessionId: "s1", label: "alpha", announce, eventAt: 2_000, review, cwd: HERO_DIR, ...over,
  });

  test("mid-turn it files the deliverable and says so once; the turn works on until its own Stop", async () => {
    // Live for its turn's own check, gone from then on, so the Stop's mic window closes.
    let checks = 0;
    const h = harness({ sessionGone: () => ++checks > 1 });
    await h.voice.handle(accepted(h, { type: "working", sessionId: "s1", label: "alpha", announce: "", eventAt: 1_000 }));
    await h.voice.handle(accepted(h, published()));
    expect(rowFor(h)).toMatchObject({ status: "working", review: { ...review, at: 2_000 } });
    expect(reviewReady(rowFor(h))).toBe(false);
    expect(h.said).toEqual([announce]);
    expect(h.sessions).toHaveLength(0); // no mic opened for a reply
    expect(h.ledger.lastTurn ?? null).toBeNull();

    await h.voice.handle(accepted(h, turnEnd({ eventAt: 3_000 })));
    expect(rowFor(h)).toMatchObject({ status: "waiting", review: { ...review, at: 2_000 } });
    expect(reviewReady(rowFor(h))).toBe(true);
    expect(h.said).toEqual([announce, "alpha: the build is green."]);
    expect(h.ledger.lastTurn?.type).toBe("turn-end");
  });

  test("its scene is filed with it and published on the row as rows[].review.scene", async () => {
    const h = harness({ paused: true });
    const scene = { v: 1 as const, target: { kind: "conversation" as const }, inspect: "Check that Save stays reachable" };
    await h.voice.handle(accepted(h, published({ review: { ...review, scene } })));
    const state = buildPublishedState("device", buildPanelModel({
      sessions: [{ sessionId: "s1", name: "alpha" } as SessionInfo],
      sessionStates: h.ledger.sessionStates,
      pausedSessionIds: new Set(),
      live: { state: "idle", label: "", partial: "" },
      mode: { muted: false, paused: false, holding: 0 },
      activeSessionId: null,
      navSelectedId: null,
    }), new Map(), new Set(), Date.now());
    expect(state.rows[0]!.review).toEqual(onWire(filedAs("s1", { ...review, scene, at: 2_000 })));
  });

  test("in manual it files silently and holds nothing for replay", async () => {
    const h = harness({ paused: true });
    await h.voice.handle(accepted(h, published()));
    expect(rowFor(h).review).toEqual(filedAs("s1", { ...review, at: 2_000 }));
    expect(h.said).toEqual([]);
    expect(h.ledger.pending.size).toBe(0);
  });

  test("a Stop that lands first does not make it stale, and an older one replayed later does not replace a newer one", async () => {
    const h = harness({ paused: true });
    const stop = accepted(h, turnEnd({ eventAt: 3_000 }));
    const publication = accepted(h, published());
    await h.voice.handle(stop);
    await h.voice.handle(publication);
    expect(rowFor(h)).toMatchObject({ status: "waiting", review: { ...review, at: 2_000 } });

    await h.voice.handle(accepted(h, published({ eventAt: 5_000, review: { summary: "hero v4" } })));
    await h.voice.handle(publication);
    expect(rowFor(h).review).toEqual(filedAs("s1", { summary: "hero v4", at: 5_000 }));
  });

  test("a version removed is not given again, through a publication or a turn's marker", async () => {
    const h = harness({ paused: true });
    for (const at of [2_000, 3_000, 4_000]) {
      await h.voice.handle(accepted(h, published({ eventAt: at, review: { summary: `hero at ${at}`, key: "hero" } })));
    }
    const held = () => h.ledger.sessionStates.get("s1")!;
    expect(held().reviews!.map((one) => one.version)).toEqual([1, 2, 3]);
    expect(h.ledger.removeDeliverables("s1", { review: held().review!.id })).toBe(true);
    // The turn ending goes through the latch, which rebuilds the session's state: the numbers go with it.
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 4_500 })));
    await h.voice.handle(accepted(h, published({ eventAt: 5_000, review: { summary: "hero again", key: "hero" } })));
    expect(held().review).toMatchObject({ summary: "hero again", version: 4 });
    // A turn's own marker files through the latch, and counts on the same way.
    expect(h.ledger.removeDeliverables("s1", { review: held().review!.id })).toBe(true);
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 6_000, review: { summary: "hero from the marker", key: "hero" } })));
    expect(held().review).toMatchObject({ summary: "hero from the marker", version: 5 });
  });
});

/**
 * The socket checked a review's link was a string and nothing more, and the socket is not only
 * the MCP server's: a raw write could file `/etc/hosts`, which the phone then fetches. The daemon
 * runs the same `checkReviewLink` the MCP process does, against the folder IT knows the session
 * by — the event's own `cwd` is part of what a raw write controls.
 */
describe("the daemon checks a deliverable's link itself", () => {
  const withFolder = async (run: (folder: string) => Promise<void>): Promise<void> => {
    const folder = mkdtempSync(join(tmpdir(), "conch-review-link-"));
    try {
      await run(folder);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
  const published = (review: TurnEvent["review"], over: Partial<TurnEvent> = {}): TurnEvent => ({
    type: "review-published", sessionId: "s1", label: "alpha", announce: "alpha has work ready", eventAt: 2_000, review, ...over,
  });

  test("a publication whose link fails the check is refused and recorded, not filed", async () => {
    await withFolder(async (folder) => {
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: folder } as SessionInfo) });
      // The event claims the whole disk as its folder; the daemon knows better.
      await h.voice.handle(accepted(h, published({ summary: "hosts", link: "/etc/hosts" }, { cwd: "/" })));
      await h.voice.handle(accepted(h, published({ summary: "missing", link: join(folder, "gone.png") })));
      expect(h.ledger.sessionStates.get("s1")?.review).toBeUndefined();
      expect(h.errors.map(([operation, , sessionId]) => [operation, sessionId])).toEqual([
        ["review-link", "s1"],
        ["review-link", "s1"],
      ]);
      expect(String(h.errors[0]![1])).toContain("outside this session's folder");
    });
  });

  test("a link inside the session's folder is filed, made absolute against that folder", async () => {
    await withFolder(async (folder) => {
      writeFileSync(join(folder, "page.html"), "<h1>ok</h1>");
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: folder } as SessionInfo) });
      await h.voice.handle(accepted(h, published({ summary: "the page", link: "page.html" })));
      expect(h.ledger.sessionStates.get("s1")?.review).toMatchObject({ link: join(folder, "page.html"), kind: "page" });
      expect(h.errors).toEqual([]);
    });
  });

  // Agent ink: the marks ride the scene into the published state, and the daemon runs the tool's image check itself.
  const box = { id: "cta", kind: "box" as const, frame: { selector: ".cta" }, label: "Moved up" };
  const inked = (link: string, marks: NonNullable<NonNullable<TurnEvent["review"]>["scene"]>["marks"]) =>
    ({ summary: "the page", link, scene: { v: 1 as const, target: { kind: "link" as const }, marks } });
  const publishedRow = (h: ReturnType<typeof harness>) => buildPublishedState("device", buildPanelModel({
    sessions: [{ sessionId: "s1", name: "alpha" } as SessionInfo],
    sessionStates: h.ledger.sessionStates,
    pausedSessionIds: new Set(),
    live: { state: "idle", label: "", partial: "" },
    mode: { muted: false, paused: false, holding: 0 },
    activeSessionId: null,
    navSelectedId: null,
  }), new Map(), new Set(), Date.now()).rows[0]!;

  test("a publication's marks are published on the row, on review and on every held filing", async () => {
    await withFolder(async (folder) => {
      writeFileSync(join(folder, "page.html"), "<h1>ok</h1>");
      writeFileSync(join(folder, "still.png"), "png");
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: folder } as SessionInfo) });
      const marks = [box, { id: "pin", kind: "pin" as const, frame: { image: join(folder, "still.png") }, at: [0.5, 0.5] as [number, number] }];
      await h.voice.handle(accepted(h, published(inked("page.html", marks))));
      const row = publishedRow(h);
      expect(row.review?.scene?.marks).toEqual(marks);
      expect(row.reviews?.at(-1)?.scene?.marks).toEqual(marks);
      expect(h.errors).toEqual([]);
    });
  });

  test("a mark's image that fails the check refuses the publication, against the folder the daemon knows", async () => {
    await withFolder(async (folder) => {
      writeFileSync(join(folder, "page.html"), "<h1>ok</h1>");
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: folder } as SessionInfo) });
      const elsewhere = join(import.meta.dir, "..", "assets", "conch-icon-1024.png");
      // The event claims the image's folder as its own; the daemon knows better.
      await h.voice.handle(accepted(h, published(
        inked("https://example.com", [{ id: "pin", kind: "pin", frame: { image: elsewhere }, at: [0, 0] }]),
        { cwd: join(import.meta.dir, "..") },
      )));
      expect(h.ledger.sessionStates.get("s1")?.review).toBeUndefined();
      expect(h.errors.map(([operation, , sessionId]) => [operation, sessionId])).toEqual([["review-marks", "s1"]]);
      expect(String(h.errors[0]![1])).toContain("scene marks[0] frame.image ");
    });
  });

  // A folder deliverable: the daemon runs the tool's folder and focus checks itself, on the disk as it is now.
  test("a folder is filed as kind folder with its focus resolved again, and published without a listing", async () => {
    await withFolder(async (folder) => {
      mkdirSync(join(folder, "module", "src"), { recursive: true });
      writeFileSync(join(folder, "module", "src", "setup.ts"), "export {};");
      writeFileSync(join(folder, "module", "hidden-from-the-wire.ts"), "");
      // Named through a symlink inside the folder: filed by where it leads, as the disk says now.
      symlinkSync(join(folder, "module", "src"), join(folder, "module", "latest"));
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: folder } as SessionInfo) });
      await h.voice.handle(accepted(h, published({ summary: "the layout", link: "module", focus: ["latest/setup.ts", "src"] })));
      expect(h.ledger.sessionStates.get("s1")?.review).toMatchObject({
        link: join(folder, "module"), kind: "folder", version: 1, focus: ["src/setup.ts", "src"],
      });
      const row = publishedRow(h);
      expect(row.review?.focus).toEqual(["src/setup.ts", "src"]);
      expect(JSON.stringify(row)).not.toContain("hidden-from-the-wire");
      expect(h.errors).toEqual([]);
    });
  });

  test("a focus the tool would refuse is refused by the daemon too, and nothing is filed", async () => {
    await withFolder(async (folder) => {
      mkdirSync(join(folder, "module"), { recursive: true });
      mkdirSync(join(folder, "outside"), { recursive: true });
      writeFileSync(join(folder, "outside", "secret.txt"), "");
      writeFileSync(join(folder, "notes.md"), "# n");
      // A symlink passes the socket's shape check; only the disk can say where it leads.
      symlinkSync(join(folder, "outside"), join(folder, "module", "out"));
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: folder } as SessionInfo) });
      await h.voice.handle(accepted(h, published({ summary: "escape", link: "module", focus: ["out/secret.txt"] })));
      await h.voice.handle(accepted(h, published({ summary: "not a folder", link: "notes.md", focus: ["x"] })));
      await h.voice.handle(accepted(h, published({ summary: "wrong kind", link: "module", kind: "image" })));
      expect(h.ledger.sessionStates.get("s1")?.review).toBeUndefined();
      expect(h.errors.map(([operation]) => operation)).toEqual(["review-focus", "review-link", "review-link"]);
      expect(String(h.errors[0]![1])).toContain("focus[0] out/secret.txt is outside the folder");
    });
  });

  test("a marker's refused link is dropped and its summary kept, as the hook's own check does", async () => {
    await withFolder(async (folder) => {
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: folder } as SessionInfo) });
      await h.voice.handle(accepted(h, turnEnd({ eventAt: 3_000, review: { summary: "done", link: "/etc/hosts" } })));
      const review = h.ledger.sessionStates.get("s1")?.review;
      expect(review).toMatchObject({ summary: "done" });
      expect(review?.link).toBeUndefined();
      // And says why where the link would be, rather than looking like a review that never had one.
      expect(review?.linkRefused).toContain("outside this session's folder");
      expect(h.errors.map(([operation]) => operation)).toEqual(["review-link"]);
    });
  });
});

/**
 * The daemon checks a link against the same folders the hook and `review_to_front` do (review-roots.ts), from what it
 * knows itself: the folder the registry says the session started in, the ones it declared, and the one its own
 * transcript says it is in now (`sessionFolder`). A link it files outside the folder the session started in carries
 * the folders it was checked against (`roots`), which the phone's file access checks again.
 */
describe("the daemon files what the hook published, by the same folders", () => {
  const onDisk = async (run: (disk: string) => Promise<void>): Promise<void> => {
    // Outside every temp folder, which are always allowed: TMPDIR points elsewhere while it runs.
    const base = realpathSync(mkdtempSync(join(tmpdir(), "conch-daemon-roots-")));
    const saved = process.env.TMPDIR;
    const savedUserTemp = process.env.CONCH_USER_TEMP_DIR;
    mkdirSync(join(base, "temp"));
    process.env.TMPDIR = join(base, "temp");
    process.env.CONCH_USER_TEMP_DIR = join(base, "temp");
    try {
      await run(base);
    } finally {
      process.env.TMPDIR = saved;
      process.env.CONCH_USER_TEMP_DIR = savedUserTemp;
      rmSync(base, { recursive: true, force: true });
    }
  };
  const tree = (base: string) => {
    const start = join(base, "Internal");
    const now = join(base, "Clients", "morrow");
    for (const dir of [join(start, "review-2026-09-30"), now]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(now, "page.html"), "<h1>ok</h1>");
    writeFileSync(join(start, "review-2026-09-30", "emails.md"), "# emails");
    return { start, now };
  };
  const published = (review: TurnEvent["review"], over: Partial<TurnEvent> = {}): TurnEvent => ({
    type: "review-published", sessionId: "s1", label: "alpha", announce: "alpha has work ready", eventAt: 2_000, review, ...over,
  });
  const row = (h: ReturnType<typeof harness>) => buildPublishedState("device", buildPanelModel({
    sessions: [{ sessionId: "s1", name: "alpha" } as SessionInfo],
    sessionStates: h.ledger.sessionStates,
    pausedSessionIds: new Set(),
    live: { state: "idle", label: "", partial: "" },
    mode: { muted: false, paused: false, holding: 0 },
    activeSessionId: null,
    navSelectedId: null,
  }), new Map(), new Set(), Date.now()).rows[0]!;

  test("a link under the folder the transcript says the session is in now is filed, with that folder as a root", async () => {
    await onDisk(async (base) => {
      const { start, now } = tree(base);
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: start } as SessionInfo), sessionFolder: () => now });
      await h.voice.handle(accepted(h, turnEnd({ eventAt: 3_000, review: { summary: "the page", link: join(now, "page.html") } })));
      expect(h.ledger.sessionStates.get("s1")?.review).toMatchObject({ link: join(now, "page.html"), roots: [now] });
      expect(row(h).review).toMatchObject({ link: join(now, "page.html"), roots: [now] });
      // Under the folder it started in: nothing more to carry, the row's own folder covers it.
      await h.voice.handle(accepted(h, published({ summary: "the pack", link: join(start, "review-2026-09-30") }, { eventAt: 4_000 })));
      const pack = h.ledger.sessionStates.get("s1")?.review;
      expect(pack).toMatchObject({ link: join(start, "review-2026-09-30"), kind: "folder" });
      expect(pack?.roots).toBeUndefined();
      expect(h.errors).toEqual([]);
    });
  });

  test("without the transcript's word, the same link is refused, and the refusal says why", async () => {
    await onDisk(async (base) => {
      const { start, now } = tree(base);
      const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: start } as SessionInfo) });
      // The event's own cwd is no root while the daemon knows the session.
      await h.voice.handle(accepted(h, turnEnd({ eventAt: 3_000, cwd: now, review: { summary: "the page", link: join(now, "page.html") } })));
      const review = h.ledger.sessionStates.get("s1")?.review;
      expect(review?.link).toBeUndefined();
      expect(review?.linkRefused)
        .toBe(`The link ${join(now, "page.html")} wasn't published: it is outside this session's folder (${start}) and the temp folders.`);
      expect(row(h).review?.linkRefused).toBe(review?.linkRefused);
      expect(h.errors.map(([operation]) => operation)).toEqual(["review-link"]);
    });
  });

  test("a turn whose link the hook refused files its summary with the hook's reason", async () => {
    const h = harness({ paused: true, window: () => ({ sessionId: "s1", cwd: "/work" } as SessionInfo) });
    const linkRefused = "The link /x/y wasn't published: it is outside this session's folder (/work) and the temp folder.";
    await h.voice.handle(accepted(h, turnEnd({ eventAt: 3_000, review: { summary: "done", linkRefused } })));
    expect(h.ledger.sessionStates.get("s1")?.review).toMatchObject({ summary: "done", linkRefused });
    expect(row(h).review?.linkRefused).toBe(linkRefused);
    expect(row(h).reviews?.at(-1)?.linkRefused).toBe(linkRefused);
  });

  test("a saved deliverable keeps its refusal and its folders across a restart", async () => {
    await onDisk(async (base) => {
      const { start, now } = tree(base);
      const path = join(base, "reviews.json");
      const ledger = new SessionLedger(path);
      const h = harness({ ledger, paused: true, window: () => ({ sessionId: "s1", cwd: start } as SessionInfo), sessionFolder: () => now });
      await h.voice.handle(accepted(h, turnEnd({ eventAt: 3_000, review: { summary: "done", linkRefused: "The link /x wasn't published: it does not exist." } })));
      await h.voice.handle(accepted(h, turnEnd({ eventAt: 4_000, review: { summary: "the page", link: join(now, "page.html") } })));
      const after = new SessionLedger(path);
      after.restoreReviews();
      expect(after.sessionStates.get("s1")?.reviews?.map(({ summary, link, linkRefused, roots }) => ({ summary, link, linkRefused, roots }))).toEqual([
        { summary: "done", link: undefined, linkRefused: "The link /x wasn't published: it does not exist.", roots: undefined },
        { summary: "the page", link: join(now, "page.html"), linkRefused: undefined, roots: [now] },
      ]);
    });
  });
});

test("a failed transport keeps the words as a draft and never presses Return", async () => {
  const h = harness({ inject: () => ({ via: "none", failed: true, reason: "automation-failed" }) });
  const before = getLiveState().dictated?.id ?? 0;
  expect(await h.voice.handle(inject("words that never landed"))).toEqual({ delivered: false, reason: "automation-failed" });
  expect(h.keys).toEqual([]);
  expect(getLiveState().dictated).toEqual({ text: "words that never landed", id: expect.any(Number), sessionId: "s1" });
});


/** Real capture queue and reducer, entirely synthetic audio and clock. */
function continuousAudio() {
  const captures: Array<{ finish(text: string, bytes?: number): void; stopReasons: string[] }> = [];
  const pending = new Map<string, Promise<void>>();
  const contents = new Map<string, string>();
  const failures = new Map<string, string>();
  const windows: number[] = [];
  let started = 0;
  const controller = new DictationController({
    minimumBytes: 16_000,
    backend: {
      open({ sequence }) {
        const end = deferred<CapturedAudio>();
        const stopReasons: string[] = [];
        const rawPath = `fake-${sequence}`;
        const capture = { stopReasons, finish(text: string, bytes = 32_000) {
          contents.set(rawPath, text);
          end.resolve({ rawPath, finalBytes: bytes, finalizedAt: 1000 + sequence });
        } };
        captures.push(capture);
        return { finished: end.promise, stop(reason) {
          stopReasons.push(reason);
          end.resolve({ rawPath, finalBytes: 6_000, cause: reason, finalizedAt: 1000 + sequence });
        } };
      },
      read: () => new Uint8Array(1),
    },
    transcriber: { async transcribe(_pcm, capture) {
      await pending.get(capture.rawPath);
      const failure = failures.get(capture.rawPath);
      return failure ? { text: "", error: failure } : { text: contents.get(capture.rawPath) ?? "tail" };
    } },
    deleteRaw() {},
    clock: { setTimeout: () => 1, clearTimeout() {} },
  });
  const session: RuntimeDictationSession = {
    controller,
    get micOpen() { return controller.micOpen; },
    get state() { return controller.state; },
    start(capture) { started++; controller.start(capture); },
    resume(capture) { controller.resume(capture); },
    nextEvent: () => controller.nextEvent(),
    acknowledge: (event) => controller.acknowledge(event),
    requestBarrier: (reason) => controller.requestBarrier(reason),
    requestTimeout: () => controller.requestTimeout(),
    setIdleWindowSecs(seconds) { windows.push(seconds); },
    abort: async () => { controller.requestBarrier("abort"); },
  };
  return { session, captures, contents, failures, pending, windows, starts: () => started };
}

function startSyntheticGap(
  audio: ReturnType<typeof continuousAudio>, text: string,
  cfg: Config, seconds: number,
  options: Parameters<NonNullable<VoiceLoopDeps["ear"]>["listenGap"]>[2],
): Promise<ListenResult> {
  const result = collectContinuousResult({ ...cfg, listenWindowSecs: seconds }, options?.hooks ?? {}, undefined, {
    ...options, sessionFactory: () => audio.session,
  });
  audio.captures[0]!.finish(text);
  return result;
}

describe("FIX8 continuous handoff and truthful delivery", () => {
  test("gap collector transfers the running controller without stopping its 6 KB successor", async () => {
    const audio = continuousAudio();
    const h = harness();
    const result = collectContinuousResult(h.cfg, {}, undefined, {
      handoff: true, sessionFactory: () => audio.session,
    });
    audio.captures[0]!.finish("please add");
    const heard = await result as ListenResult & { activeSession?: RuntimeDictationSession };
    const observed = { same: heard.activeSession === audio.session, state: audio.session.state, stopped: [...(audio.captures[1]?.stopReasons ?? [])] };
    const ticket = audio.session.requestBarrier("test-cleanup");
    while (true) { const e = await audio.session.nextEvent(); if(e.kind === "barrier") {audio.session.acknowledge(e); if(e.id === ticket.id) break;} }
    expect(observed).toEqual({ same: true, state: "running", stopped: [] });
  });

  test("read gap keeps its controller and in-flight next transcript through normal dictation", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const audio = continuousAudio();
    const blocked = deferred();
    audio.pending.set("fake-2", blocked.promise);
    const h = harness({ cfg: { readFull: true, holdSubmit: true }, window: busy,
      gap: async (_cfg, _seconds, options) => {
        const first = await startSyntheticGap(audio, "please add", _cfg, _seconds, options);
        audio.captures[1]!.finish("the regression");
        return first;
      },
    });
    const run = h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
    await waitFor("handoff or replacement", () => h.sessions.length > 0 || audio.windows.length > 0);
    const replacements = h.sessions.length;
    blocked.resolve();
    await Bun.sleep(5);
    h.voice.stop("spacebar");
    await run;
    if (audio.session.state === "running") { const ticket = audio.session.requestBarrier("cleanup"); while(true) {const e=await audio.session.nextEvent(); if(e.kind==="barrier"){audio.session.acknowledge(e);if(e.id===ticket.id)break;}} }
    expect(replacements).toBe(0);
    expect(audio.starts()).toBe(1);
    expect(h.texts).toEqual(["please add the regression tail"]);
    expect(h.violations).toEqual([]);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("non-hold handoff includes a 6 KB tail stopped by the send barrier", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const audio = continuousAudio();
    const h = harness({ cfg: { readFull: true, holdSubmit: false }, window: busy,
      gap: async (_cfg, _seconds, options) => startSyntheticGap(audio, "please add", _cfg, _seconds, options),
    });
    await h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
    expect(audio.captures[1]!.stopReasons).toEqual(["dictation-send"]);
    expect(h.texts).toEqual(["please add tail"]);
    expect(audio.starts()).toBe(1);
    expect(h.violations).toEqual([]);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("a handed-off continue command drains before TTS and rearms only after playback", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const audio = continuousAudio();
    const h = harness({ cfg: { readFull: true, continueSentences: 1 }, holdSpeech: true, window: busy,
      gap: async (_cfg, _seconds, options) => {
        return startSyntheticGap(audio, "continue", _cfg, _seconds, options);
      },
    });
    const run = h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
    await waitFor("empty announcement", () => h.playing.has(""));
    h.playing.get("")!.finish();
    await waitFor("continued reading", () => h.said.includes("First sentence."));
    expect(audio.session.state).toBe("idle");
    expect(audio.captures).toHaveLength(2);
    expect(h.voice.capturing()).toBe(false);
    h.playing.get("First sentence.")!.finish();
    await waitFor("same controller rearmed", () => audio.captures.length === 3);
    h.voice.stop("spacebar"); await run;
    expect(audio.starts()).toBe(1);
    expect(h.sessions).toEqual([]);
    expect(h.violations).toEqual([]);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("a remote ear taking ownership during handoff drains the old controller and resolves close", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const audio = continuousAudio();
    const h = harness({ cfg: { readFull: true },
      gap: async (_cfg, _seconds, options) => {
        const result = await startSyntheticGap(audio, "please add", _cfg, _seconds, options);
        h.lease.request("phone", 1);
        return result;
      },
    });
    await h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
    await h.voice.close();
    expect(audio.session.state).toBe("idle");
    expect(audio.captures[1]!.stopReasons).toEqual(["handoff-exit"]);
    expect(h.voice.capturing()).toBe(false);
    expect(h.texts).toEqual([]);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("shutdown during transfer waits for queued STT and never reopens or submits", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const audio = continuousAudio();
    const blocked = deferred();
    audio.pending.set("fake-2", blocked.promise);
    let closeDone = false;
    let closing: Promise<void> | undefined;
    const h = harness({ cfg: { readFull: true },
      gap: async (_cfg, _seconds, options) => {
        const result = await startSyntheticGap(audio, "please add", _cfg, _seconds, options);
        audio.captures[1]!.finish("the queued words");
        closing = h.voice.close()?.then(() => { closeDone = true; });
        return result;
      },
    });
    const run = h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
    await waitFor("shutdown requested", () => Boolean(closing));
    const closedBeforeStt = closeDone;
    blocked.resolve();
    await Promise.all([run, closing]);
    expect(closedBeforeStt).toBe(false);
    expect(closeDone).toBe(true);
    expect(audio.session.state).toBe("idle");
    expect(audio.captures).toHaveLength(2);
    expect(h.sessions).toEqual([]);
    expect(h.texts).toEqual([]);
    expect(h.voice.capturing()).toBe(false);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("FIX8 final review: a shutdown queued behind handoff cleanup does not strand its done promise", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const audio = continuousAudio();
    const releaseOldLoop = deferred<DictationEvent>();
    const next = audio.session.nextEvent;
    const barrierIds: number[] = [];
    audio.session.nextEvent = async () => {
      const event = await Promise.race([next(), releaseOldLoop.promise]);
      if (event.kind === "barrier") barrierIds.push(event.id);
      return event;
    };
    const request = audio.session.requestBarrier;
    let cleanupId = 0;
    audio.session.requestBarrier = (reason) => {
      const ticket = request(reason);
      if (reason === "handoff-exit") {
        cleanupId = ticket.id;
        // Models recorder shutdown occurring after the voice loop has already
        // requested its cleanup barrier, before either reaches acknowledgement.
        audio.session.controller.shutdown();
      }
      return ticket;
    };
    const h = harness({ cfg: { readFull: true },
      gap: async (_cfg, _seconds, options) => {
        const result = await startSyntheticGap(audio, "please add", _cfg, _seconds, options);
        h.lease.request("phone", 1);
        return result;
      },
    });
    let completed = false;
    const run = h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path }))).then(() => { completed = true; });
    await waitFor("all real barriers acknowledged", () => cleanupId > 0 && audio.session.state === "closed");
    await Bun.sleep(0);
    const completedAfterLastAck = { completed, cleanupId, barrierIds: [...barrierIds], capturing: h.voice.capturing() };
    // Release the old buggy loop without leaving a hanging test task. This
    // fabricated replay is used only after recording the regression verdict.
    releaseOldLoop.resolve({ kind: "barrier", id: cleanupId, reason: "test-release" });
    await run;
    expect(completedAfterLastAck).toEqual({ completed: true, cleanupId: 1, barrierIds: [1, 2], capturing: false });
    expect(h.voice.capturing()).toBe(false);
    expect(h.texts).toEqual([]);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("a long handed-off composer prompt retains its trailing capture in the draft", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const audio = continuousAudio();
    const h = harness({ cfg: { readFull: true, holdSubmit: true },
      gap: async (_cfg, _seconds, options) => {
        return startSyntheticGap(audio, "please add all these details", _cfg, _seconds, options);
      },
    });
    const run = h.voice.handle(accepted(h, turnEnd({ compose: true, announce: "", transcriptPath: path })));
    await waitFor("held draft", () => audio.windows.length > 1);
    h.voice.stop("spacebar"); await run;
    expect(h.texts).toEqual([]);
    expect(getLiveState().dictated?.text).toBe("please add all these details tail");
    expect(h.violations).toEqual([]);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("runtime partials reach the composer after empty gap hooks are handed off", async () => {
    const path = transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
    const captured = deferred<CapturedAudio>();
    let active!: RuntimeDictationSession;
    const h = harness({ cfg: { readFull: true, holdSubmit: true },
      gap: async (_cfg, _seconds, options) => {
        // An adopted fake capture avoids recorder spawning and real STT. The
        // runtime controller's partial callback and the voice hooks are real.
        active = createDictationSession(_cfg, options?.hooks ?? {});
        active.start({ finished: captured.promise, stop(reason) {
          captured.resolve({ rawPath: "", finalBytes: 0, cause: reason });
        } });
        options?.onSessionStarted?.(active);
        return { text: "please add", activeSession: active };
      },
    });
    const run = h.voice.handle(accepted(h, turnEnd({ compose: true, announce: "", transcriptPath: path })));
    await waitFor("normal reducer owns the gap", () => h.logs.some((line) => line.includes("· holding")));
    active.controller.publishPartial({ generation: active.controller.generation, sequence: active.controller.activeSequence!, text: "these final words" });
    const partial = getLiveState().partial;
    const prefix = getLiveState().transcriptPrefix;
    h.voice.stop("spacebar"); await run;
    expect(partial).toBe("these final words");
    expect(prefix).toBe("please add");
    expect(h.texts).toEqual([]);
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("held text sets the 8 second deadline with diagnostics disabled", async () => {
    const h = harness({ cfg: { holdSubmit: true, holdSubmitSecs: 8, listenWindowSecs: 30 } });
    const run = h.voice.handle(wake());
    await waitFor("microphone", () => h.sessions[0]?.started === 1);
    h.sessions[0]!.hear("keep these words");
    await Bun.sleep(5);
    const windows = [...h.sessions[0]!.windows];
    h.voice.stop("spacebar"); await run;
    expect(windows).toEqual([8]);
  });

  test("autoSubmit false stages text without retries, submitted annotations or sent claim", async () => {
    const path = transcript(user({ type: "text", text: "previous" }));
    const h = harness({ cfg: { autoSubmit: false } });
    const result = await h.voice.handle(inject("review before sending", { transcriptPath: path }));
    expect({ result, keys: h.keys, marked: h.ledger.injectedAt.has("s1"), warnings: h.said }).toEqual({ result: "staged", keys: [], marked: false, warnings: [] });
    expect(h.logs).toContain('phone inject into "alpha" staged');
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  test("a rejected input transaction recovers the addressed draft and returns failure", async () => {
    const h = harness({ inject: () => { throw new Error("synthetic input suspended"); } });
    const result = await h.voice.handle(inject("recover after rejection"));
    expect(result).toEqual({ delivered: false, reason: "transport-error" });
    expect(h.ledger.injectedAt.has("s1")).toBe(false);
    expect(getLiveState().dictated).toMatchObject({ text: "recover after rejection", sessionId: "s1" });
    expect(h.keys).toEqual([]);
  });

  test("failed transport returns recoverable draft without marking submission", async () => {
    const h = harness({ inject: () => ({ via: "none", failed: true, reason: "automation-failed" } as unknown as InjectTextResult) });
    const result = await h.voice.handle(inject("recover this"));
    expect(result).toEqual({ delivered: false, reason: "automation-failed" });
    expect(h.ledger.injectedAt.has("s1")).toBe(false);
    expect(getLiveState().dictated?.text).toBe("recover this");
    expect(h.said.join(" ")).not.toContain("clipboard");
  });
});

/**
 * Finding 4 (A8): two windows, one transcript, a permission dialog open in
 * each. The newest unresolved tool in the FILE belongs to whichever window
 * asked last — so only a window's own branch may be announced to it or
 * answered with its keys, and an ask nothing attributes is left alone.
 */
describe("a shared transcript answers only this window's permission (finding 4)", () => {
  const SESSION = "5e5e5e08-0008-4000-8000-000000000008";
  const KEY_A = `${SESSION}#39889`;
  const KEY_B = `${SESSION}#21210`;
  const preamble = (bridge: string | undefined, leafUuid: string) => [
    { type: "last-prompt", leafUuid },
    ...(bridge ? [{ type: "bridge-session", bridgeSessionId: `cse_${bridge}` }] : []),
  ];
  const prompt = (uuid: string, parentUuid: string | null, text: string) =>
    ({ type: "user", uuid, parentUuid, message: { role: "user", content: text } });
  const reply = (uuid: string, parentUuid: string, ...content: unknown[]) =>
    ({ type: "assistant", uuid, parentUuid, message: { role: "assistant", content } });
  const tool = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
  const ASK_A = { name: "Bash", summary: "git push origin main" };
  const ASK_B = { name: "Bash", summary: "rm -rf build" };
  /** A asks first; B's dialog is written last, so the file's newest is B's. */
  const shared = (bridges = true) => {
    const bridge = (name: string) => (bridges ? name : undefined);
    return transcript(
      ...preamble(bridge("A"), "u1"), prompt("u1", null, "shared"),
      ...preamble(bridge("A"), "u1"), reply("a1", "u1", { type: "text", text: "ok" }),
      ...preamble(bridge("A"), "a1"), prompt("u2", "a1", "push it"),
      ...preamble(bridge("A"), "u2"), reply("a2", "u2", tool("tu_A", "git push origin main")),
      ...preamble(bridge("B"), "a1"), prompt("u3", "a1", "clean it"),
      ...preamble(bridge("B"), "u3"), reply("a3", "u3", tool("tu_B", "rm -rf build")),
    );
  };
  const registry = (key: string, bridge?: string) => () =>
    ({ sessionId: key, status: "idle", ...(bridge ? { bridgeSessionId: `session_${bridge}` } : {}) }) as SessionInfo;

  test("each window hears its own branch's ask and answers it in its own window", async () => {
    for (const window of [
      { key: KEY_A, bridge: "A", pid: 39889, ask: ASK_A },
      { key: KEY_B, bridge: "B", pid: 21210, ask: ASK_B },
    ]) {
      const path = shared();
      const h = harness({ heard: [["yes"]], window: registry(window.key, window.bridge) });
      try {
        const event = accepted(h, permission(path, { sessionId: window.key, pid: window.pid }));
        await h.voice.handle(event);
        expect(event.approval).toMatchObject(window.ask);
        expect(h.said[0]).toBe(approvalAnnounce("alpha", window.ask));
        expect(h.ledger.sessionStates.get(window.key)?.detail).toBe(approvalDetail(window.ask));
        expect(h.keys).toEqual(["Enter"]);
        expect(h.keyPids).toEqual([window.pid]);
      } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
    }
  });

  test("the other window's newer ask cannot capture this window's answer", async () => {
    const path = shared();
    // B opens a second dialog while A is being answered. Revalidation that
    // reads the file's tail finds B and drops A's yes on the floor.
    const h = harness({ heard: [["yes"]], window: registry(KEY_A, "A"), beforeKey: () => {
      appendFileSync(path, [
        ...preamble("B", "a3"), prompt("u4", "a3", "and the dist too"),
        ...preamble("B", "u4"), reply("a4", "u4", tool("tu_B2", "rm -rf dist")),
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    } });
    try {
      await h.voice.handle(accepted(h, permission(path, { sessionId: KEY_A, pid: 39889 })));
      expect(h.keys).toEqual(["Enter"]);
      expect(h.keyPids).toEqual([39889]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("an ask nothing can attribute is left for the keyboard", async () => {
    for (const window of [registry(KEY_A), undefined]) {
      const path = shared();
      const h = harness({ heard: [["yes"]], window });
      try {
        const event = accepted(h, permission(path, { sessionId: KEY_A, pid: 39889 }));
        await h.voice.handle(event);
        expect(event.approval).toBeUndefined();
        expect(h.said).toEqual([]);
        expect(h.sessions).toEqual([]);
        expect(h.keys).toEqual([]);
        expect(h.ledger.sessionStates.get(KEY_A)?.detail).toBe("needs an answer");
      } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
    }
  });
});

/**
 * Finding 3: one settlement for an incomplete dictation, wherever it happened.
 * A gap can return good text AND an error (listen.ts collects both); nothing
 * that hit an error may be submitted, and what was captured is recovered.
 */
describe("one settlement for an incomplete dictation (finding 3)", () => {
  const readingTurn = () => transcript(assistant({ type: "text", text: "First sentence. Second sentence." }));
  const INCOMPLETE = "Dictation was incomplete. Your recovered words are in the draft. Review them or retry before sending.";

  /** The first capture fails in transcription while its successor's good words land: both come back. */
  function failingGap(audio: ReturnType<typeof continuousAudio>, after?: () => void) {
    let calls = 0;
    return async (
      cfg: Config,
      seconds: number,
      options: Parameters<NonNullable<VoiceLoopDeps["ear"]>["listenGap"]>[2],
    ): Promise<ListenResult> => {
      if (++calls > 1) return { text: "" };
      const blocked = deferred();
      audio.pending.set("fake-1", blocked.promise);
      audio.failures.set("fake-1", "synthetic transcription failure");
      const result = collectContinuousResult({ ...cfg, listenWindowSecs: seconds }, options?.hooks ?? {}, undefined, {
        ...options, sessionFactory: () => audio.session,
      });
      audio.captures[0]!.finish("lost fragment");
      await waitFor("the gap successor", () => audio.captures.length > 1);
      audio.captures[1]!.finish("but keep the comments");
      blocked.resolve();
      const settled = await result;
      after?.();
      return settled;
    };
  }

  test("a gap that returns text and an error recovers the draft and submits nothing", async () => {
    const path = readingTurn();
    const audio = continuousAudio();
    const h = harness({ cfg: { readFull: true, holdSubmit: false }, window: busy, gap: failingGap(audio) });
    const before = getLiveState().dictated?.id ?? 0;
    try {
      await h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
      expect(h.texts).toEqual([]);
      expect(getLiveState().dictated).toEqual({ text: "but keep the comments", id: expect.any(Number), sessionId: "s1" });
      expect(h.said.at(-1)).toBe(INCOMPLETE);
      expect(h.errors.some((entry) => String(entry[1]).includes("incomplete"))).toBe(true);
      expect(h.violations).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("an external spacebar cannot submit that fragment either", async () => {
    const path = readingTurn();
    const audio = continuousAudio();
    let h!: Harness;
    h = harness({ cfg: { readFull: true, holdSubmit: false }, window: busy,
      gap: failingGap(audio, () => h.voice.stop("spacebar")) });
    const before = getLiveState().dictated?.id ?? 0;
    try {
      await h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
      expect(h.texts).toEqual([]);
      expect(getLiveState().dictated).toEqual({ text: "but keep the comments", id: expect.any(Number), sessionId: "s1" });
      expect(h.said.at(-1)).toBe(INCOMPLETE);
      expect(h.violations).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("a short tail captured just before the handoff still reaches the prompt", async () => {
    const path = readingTurn();
    const audio = continuousAudio();
    let h!: Harness;
    h = harness({ cfg: { readFull: true, holdSubmit: false }, window: busy,
      gap: async (cfg, seconds, options) => {
        const result = collectContinuousResult({ ...cfg, listenWindowSecs: seconds }, options?.hooks ?? {}, undefined, {
          ...options, sessionFactory: () => audio.session,
        });
        h.voice.stop("spacebar"); // space while the capture is still under the minimum
        return result;
      },
    });
    try {
      await h.voice.handle(accepted(h, turnEnd({ announce: "", transcriptPath: path })));
      expect(audio.captures[0]!.stopReasons).toEqual(["gap-spacebar"]);
      expect(h.texts).toEqual(["tail"]);
      expect(h.violations).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });
});

/** Finding 15: an alternative prompt settles like every other delivery. */
describe("an alternative prompt recovers its draft (finding 15)", () => {
  test("staged, not submitted: the words go back to the draft and nothing is bookkept as sent", async () => {
    const path = pendingBash();
    const h = harness({ heard: [["no, use main instead"]], cfg: { autoSubmit: false } });
    const before = getLiveState().dictated?.id ?? 0;
    try {
      await h.voice.handle(accepted(h, permission(path)));
      expect(h.keys).toEqual(["Escape"]);
      expect(h.texts).toEqual(["use main instead"]);
      expect(h.ledger.injectedAt.has("s1")).toBe(false);
      expect(getLiveState().dictated).toEqual({ text: "use main instead", id: expect.any(Number), sessionId: "s1" });
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("a failed transport recovers the draft instead of reporting the alternative told", async () => {
    const path = pendingBash();
    const h = harness({
      heard: [["no, use main instead"]],
      inject: () => ({ via: "tmux", failed: true, reason: "front-window-changed" } as unknown as InjectTextResult),
    });
    try {
      await h.voice.handle(accepted(h, permission(path)));
      expect(h.ledger.injectedAt.has("s1")).toBe(false);
      expect(getLiveState().dictated?.text).toBe("use main instead");
      expect(h.said.at(-1)).toBe("Couldn't deliver that. Your words are in the draft. Review them before trying again.");
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });
});

describe("answering the question a session is waiting on", () => {
  // Claude Code 2.1.280's picker, measured in a pseudo-terminal (see claudeQuestionKeys):
  // words typed or pasted into it, then Return, recorded OPTION 1 ("hello there" -> "D1").
  const question = (header: string, labels: string[], multiSelect = false) => ({
    header, question: `Pick ${header}?`, multiSelect,
    options: labels.map((label) => ({ label, description: `Option ${label}` })),
  });
  const asking = (...questions: unknown[]) => transcript(
    user({ type: "text", text: "ask me" }),
    assistant({ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input: { questions } }),
  );
  const answeredAlready = (...questions: unknown[]) => transcript(
    user({ type: "text", text: "ask me" }),
    assistant({ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input: { questions } }),
    user({ type: "tool_result", tool_use_id: "tu_ask", content: "answered" }),
  );
  const two = () => asking(question("Alpha", ["A1", "A2", "A3"]), question("Beta", ["B1", "B2"]));

  test("the card's answers are typed as the picker's keys, never as words", async () => {
    const h = harness();
    const sent = await h.voice.handle(inject("Alpha: A2; Beta: B1", {
      transcriptPath: two(),
      answers: [{ choices: [1] }, { choices: [0] }],
    }));
    expect(sent).toBe(true);
    expect(h.answered).toEqual([[{ press: "2" }, { press: "1" }, { press: "1" }]]);
    expect(h.texts).toEqual([]);
  });

  test("an answer for a question that is no longer waiting is refused, not typed", async () => {
    const h = harness();
    const sent = await h.voice.handle(inject("A2", {
      transcriptPath: answeredAlready(question("Alpha", ["A1", "A2"])),
      answers: [{ choices: [1] }],
    }));
    expect(sent).toMatchObject({ delivered: false, reason: "the session is no longer waiting on a question" });
    expect(h.answered).toEqual([]);
    expect(h.texts).toEqual([]);
  });

  test("an answer names the question row it was drawn from; any other question is refused", async () => {
    const h = harness();
    const path = asking(question("Alpha", ["A1", "A2"]));
    const stale = await h.voice.handle(inject("A2", { transcriptPath: path, answers: [{ choices: [1] }], questionId: "tool:tu_earlier" }));
    expect(stale).toMatchObject({ delivered: false, reason: "that question is no longer the one waiting" });
    expect(h.answered).toEqual([]);
    expect(await h.voice.handle(inject("A2", { transcriptPath: path, answers: [{ choices: [1] }], questionId: "tool:tu_ask" }))).toBe(true);
    expect(h.answered).toEqual([[{ press: "2" }]]);
  });

  test("a question the user has since talked past is not waiting, though it never got a result", async () => {
    const h = harness();
    const sent = await h.voice.handle(inject("A2", {
      transcriptPath: transcript(
        user({ type: "text", text: "ask me" }),
        assistant({ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input: { questions: [question("Alpha", ["A1", "A2"])] } }),
        user({ type: "text", text: "never mind, do X" }),
      ),
      answers: [{ choices: [1] }],
    }));
    expect(sent).toMatchObject({ delivered: false, reason: "the session is no longer waiting on a question" });
    expect(h.answered).toEqual([]);
  });

  test("words for a lone question become its answer: the option they name, or words of your own", async () => {
    const h = harness();
    const path = asking(question("Delta", ["D1", "D2"]));
    expect(await h.voice.handle(inject("d2", { transcriptPath: path }))).toBe(true);
    expect(await h.voice.handle(inject("something\nelse entirely", { transcriptPath: path }))).toBe(true);
    expect(h.answered).toEqual([
      [{ press: "2" }],
      [{ press: "3" }, { type: "something else entirely" }, "Enter"],
    ]);
    expect(h.texts).toEqual([]);
  });

  test("words while several questions wait are refused with the reason, never guessed", async () => {
    const h = harness();
    const sent = await h.voice.handle(inject("A2", { transcriptPath: two() }));
    expect(sent).toMatchObject({ delivered: false });
    expect((sent as { reason: string }).reason).toContain("asking 2 questions at once");
    expect(h.answered).toEqual([]);
    expect(h.texts).toEqual([]);
  });

  test("words for a lone multi-select question are words of your own, typed with the measured keys", async () => {
    // The user's typed answer to "Ship tonight" from the phone, refused twice (2026-09-28): "takes its
    // options, not words of your own". The picker offers "Type something" on multi-select too.
    const h = harness();
    const path = asking(question("Gamma", ["G1", "G2", "G3"], true));
    expect(await h.voice.handle(inject("Lets test everything, then deploy", { transcriptPath: path }))).toBe(true);
    expect(await h.voice.handle(inject("g1, G3", { transcriptPath: path }))).toBe(true);
    expect(h.answered).toEqual([
      ["Down", "Down", "Down", { type: "Lets test everything, then deploy" }, "Down", "Enter", { press: "1" }],
      [{ press: "1" }, { press: "3" }, "Right", { press: "1" }],
    ]);
    expect(h.texts).toEqual([]);
  });

  test("the card's multi-select answer carries ticked options and words together", async () => {
    const h = harness();
    const sent = await h.voice.handle(inject("Gamma: G1, G3, plus mine", {
      transcriptPath: asking(question("Gamma", ["G1", "G2", "G3"], true)),
      answers: [{ choices: [0, 2], text: "plus mine" }],
      questionId: "tool:tu_ask",
    }));
    expect(sent).toBe(true);
    expect(h.answered).toEqual([[{ press: "1" }, { press: "3" }, "Down", "Down", "Down", { type: "plus mine" }, "Down", "Enter", { press: "1" }]]);
  });

  test("words refused while several questions wait go back to the draft, and the reason is said", async () => {
    const before = getLiveState().dictated?.id ?? 0;
    const h = harness();
    const sent = await h.voice.handle(inject("A2 please", { transcriptPath: two() }));
    const reason = "the session is asking 2 questions at once, so words alone can't say which one they answer: fill in its question card and press Submit answers";
    expect(sent).toEqual({ delivered: false, reason });
    expect(getLiveState().dictated).toEqual({ text: "A2 please", id: expect.any(Number), sessionId: "s1" });
    expect(h.said).toEqual([`Couldn't answer that: ${reason}. Your words are in the draft.`]);
    expect(h.answered).toEqual([]);
    expect(h.texts).toEqual([]);
  });

  test("a phone message reaches the waiting question through the row's transcript when the event names none", async () => {
    // The 20:19 shape: the session's row says a dialog is up. With the question visible it is
    // answered, never refused as typing into a dialog.
    const path = asking(question("Gamma", ["G1", "G2", "G3"], true));
    const h = harness({ window: () => ({ sessionId: "s1", status: "waiting", transcriptPath: path }) as SessionInfo });
    expect(await h.voice.handle(inject("my own words"))).toBe(true);
    expect(h.answered).toEqual([["Down", "Down", "Down", { type: "my own words" }, "Down", "Enter", { press: "1" }]]);
    expect(h.texts).toEqual([]);
  });

  test("a dialog that is no question conch can see refuses the words, and names a permission prompt when it knows one", async () => {
    const waiting = () => ({ sessionId: "s1", status: "waiting" }) as SessionInfo;
    const permissionUp = harness({ window: waiting });
    expect(await permissionUp.voice.handle(inject("words", { transcriptPath: pendingBash() })))
      .toEqual({ delivered: false, reason: "session-awaiting-permission" });
    const unknown = harness({ window: waiting });
    expect(await unknown.voice.handle(inject("words", { transcriptPath: transcript(user({ type: "text", text: "go" })) })))
      .toEqual({ delivered: false, reason: "session-awaiting-answer" });
    for (const h of [permissionUp, unknown]) {
      expect(h.texts).toEqual([]);
      expect(h.keys).toEqual([]);
      expect(h.answered).toEqual([]);
    }
  });

  test("a dialog refusal keeps the draft and sends a session-specific sentence to both app receipts", async () => {
    const waiting = () => ({ sessionId: "s1", status: "waiting" }) as SessionInfo;
    const cases = [
      { path: transcript(user({ type: "text", text: "go" })), code: "session-awaiting-answer" },
      { path: pendingBash(), code: "session-awaiting-permission" },
    ];
    const messages: string[] = [];
    for (const one of cases) {
      const h = harness({ window: waiting });
      const result = await h.voice.handle(inject("kept words", { transcriptPath: one.path }));
      expect(result).toEqual({ delivered: false, reason: one.code });
      expect(getLiveState().dictated).toMatchObject({ sessionId: "s1", text: "kept words" });
      expect(h.texts).toEqual([]);
      expect(h.keys).toEqual([]);
      const receipt = injectDeliveryReceipt(result, "alpha");
      expect(receipt).toMatchObject({ kind: "inject-done", delivered: false });
      expect(receipt.reason).toContain("alpha");
      expect(receipt.reason).toContain(" "); // Both apps parse a reason with spaces as a written sentence.
      expect(h.said.at(-1)).toContain("alpha");
      messages.push(receipt.reason!);
    }
    expect(messages[0]).not.toBe(messages[1]);
  });

  test("with no question waiting, words are an ordinary message", async () => {
    const h = harness();
    // Typed as a message (whether it then confirms is the message path's business).
    await h.voice.handle(inject("carry on", { transcriptPath: pendingBash() }));
    expect(h.texts[0]).toBe("carry on");
    expect(h.answered).toEqual([]);
  });

  test("keys the picker takes without recording an answer are a failure, not \"answered\"", async () => {
    // The user's answer to a question with previews: every key landed, only the highlight moved.
    const h = harness({
      pickerIgnoresKeys: true,
      // The session writes on meanwhile. The tool's own schema names an `answers` field too.
      answerKeys: () => {
        appendFileSync(latestTranscript!, JSON.stringify({ type: "attachment", attachment: { type: "tools", schema: { answers: { description: "User answers collected by the permission component" } } } }) + "\n");
        return { via: "tmux" };
      },
    });
    const sent = await h.voice.handle(inject("Delta: D2", {
      // An earlier question's recorded answer is not this one's.
      transcriptPath: transcript(
        { type: "user", toolUseResult: { answers: { "Earlier?": "yes" } } },
        user({ type: "text", text: "ask me" }),
        assistant({ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input: { questions: [question("Delta", ["D1", "D2"])] } }),
      ),
      answers: [{ choices: [1] }],
    }));
    expect(sent).toMatchObject({ delivered: false, reason: "the picker didn't take the answer; answer it in the terminal" });
    expect(h.answered).toEqual([[{ press: "2" }]]);
  });

  test("a question with previews is answered with that picker's keys", async () => {
    const withPreview = { ...question("Ring", ["Morrow assets", "Unnamed shapes"]), options: [{ label: "Morrow assets", preview: "[a]" }, { label: "Unnamed shapes", preview: "[b]" }] };
    const h = harness();
    expect(await h.voice.handle(inject("Ring: Unnamed shapes", { transcriptPath: asking(withPreview), answers: [{ choices: [1] }] }))).toBe(true);
    expect(await h.voice.handle(inject("my own idea", { transcriptPath: asking(withPreview) }))).toBe(true);
    expect(h.answered).toEqual([[{ press: "2" }, "Enter"], [{ press: "n" }, { type: "my own idea" }, "Enter"]]);
  });

  test("a failed key send is reported, with its reason", async () => {
    const h = harness({ answerKeys: () => ({ via: "none", failed: true, reason: "front-window-changed" }) });
    const sent = await h.voice.handle(inject("D1", {
      transcriptPath: asking(question("Delta", ["D1", "D2"])),
      answers: [{ choices: [0] }],
    }));
    expect(sent).toMatchObject({ delivered: false, reason: "front-window-changed" });
    // Words that failed the same way go back to the draft, and a code is never read aloud.
    const before = getLiveState().dictated?.id ?? 0;
    const words = await h.voice.handle(inject("my own words", { transcriptPath: asking(question("Delta", ["D1", "D2"])) }));
    expect(words).toMatchObject({ delivered: false, reason: "front-window-changed" });
    expect(getLiveState().dictated).toEqual({ text: "my own words", id: expect.any(Number), sessionId: "s1" });
    expect(h.said).toEqual(["Couldn't answer that question. Your words are in the draft."]);
  });
});

describe("answering a permission prompt from the Mac card", () => {
  // The user had a confirm prompt that never surfaced in conch. The card sends
  // `approve` with the prompt's id; the loop presses the same keys a spoken answer does.
  const approve = (kind: "once" | "deny", id: string, path = pendingBash()) =>
    inject("Allow Bash", { transcriptPath: path, pid: 4242, approve: { kind, id } });

  test("Allow and Deny press the dialog's own keys", async () => {
    for (const [kind, keys] of [["once", ["Enter"]], ["deny", ["Escape"]]] as const) {
      const h = harness();
      expect(await h.voice.handle(approve(kind, "tu_1"))).toBe(true);
      expect(h.keys).toEqual([...keys]);
      expect(h.texts).toEqual([]);
    }
  });

  test("a click for a prompt that is no longer the one up presses nothing", async () => {
    const h = harness();
    const sent = await h.voice.handle(approve("once", "tu_older"));
    expect(sent).toMatchObject({ delivered: false, reason: "that permission is no longer waiting" });
    expect(h.keys).toEqual([]);
  });

  test("a prompt answered just before a key would land gets no key", async () => {
    // The dialog resolves (answered at the keyboard) as conch is about to press: nothing lands.
    let path = "";
    const h = harness({
      beforeKey: () => { writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify(user({ type: "tool_result", tool_use_id: "tu_1", content: "ok" })) + "\n"); },
    });
    path = pendingBash();
    const sent = await h.voice.handle(approve("once", "tu_1", path));
    expect(sent).toMatchObject({ delivered: false, reason: "the permission changed before conch could answer it" });
    expect(h.keys).toEqual([]);
  });

  // 2026-10-28: the user's Allow for a Bash prompt in a session on his Blueprint account. Reading whether the dialog was
  // still up threw ("Account profiles must have separate directories"), the throw left the loop, and the apps had only
  // a bare "Not delivered." to show, with nothing on record but the daemon log.
  test("an answer that throws presses nothing more, and comes back saying so, on record", async () => {
    const h = harness({ freshStatus: async () => { throw new Error("Account profiles must have separate directories"); } });
    const sent = await h.voice.handle(approve("once", "tu_1"));
    expect(sent).toEqual({
      delivered: false,
      reason: "conch ran into an error answering the permission. If it's still asking, answer it in the terminal",
    });
    expect(h.keys).toEqual([]);
    expect(h.errors).toEqual([[
      "permission-answer",
      "Could not answer the permission: conch ran into an error answering the permission. If it's still asking, answer it in the terminal",
      "s1",
      { label: "alpha", error: "Error: Account profiles must have separate directories" },
    ]]);
  });
});

describe("a send that throws", () => {
  test("says so in words, keeps the words in the draft, and leaves a record", async () => {
    const h = harness({ command: () => { throw new Error("osascript went away"); } });
    const sent = await h.voice.handle(inject("/compact"));
    expect(sent).toEqual({
      delivered: false,
      reason: "conch ran into an error partway, so it can't tell whether your words went in. They're in the draft: check the session before sending again",
    });
    expect(getLiveState().dictated).toEqual({ text: "/compact", id: expect.any(Number), sessionId: "s1" });
    expect(h.errors).toEqual([[
      "inject",
      "Could not deliver the prompt. Review the recovered draft before retrying.",
      "s1",
      { label: "alpha", chars: 8, error: "Error: osascript went away" },
    ]]);
  });
});

describe("a permission prompt known only from Claude Code's PermissionRequest hook", () => {
  // 2.1.280 writes nothing to the transcript while its dialog is up: the hook's record is
  // the only source. Here the transcript has no pending tool at all, as measured.
  const hookAsk = { id: "hook:0123456789abcdef", name: "Bash", summary: "touch look.txt" };
  const quiet = () => transcript(user({ type: "text", text: "run it" }));
  const needs = (path: string) =>
    permission(path, { approval: hookAsk, announce: "alpha needs you: Bash — touch look.txt" });
  const dialog = (status: string) => ({ ...busy(), status }) as SessionInfo;

  test("is announced, and published for the card, while Claude's registry says the dialog is up", async () => {
    const path = quiet();
    const h = harness({ heard: [[]], window: () => dialog("waiting") });
    const turn = h.voice.handle(accepted(h, needs(path)));
    try {
      await waitFor("the permission announcement", () => h.said.includes(approvalAnnounce("alpha", hookAsk)));
      expect(h.voice.pendingApprovalFor("s1", path)).toEqual(hookAsk);
    } finally {
      h.voice.stop("test cleanup");
      await turn;
    }
  });

  test("a card answer presses keys only once a fresh read says the dialog is open", async () => {
    const path = quiet();
    for (const [status, expectKeys] of [["waiting", ["Enter"]], ["busy", []]] as const) {
      const h = harness({ heard: [[]], window: () => dialog(status) });
      const turn = h.voice.handle(accepted(h, needs(path)));
      h.voice.stop("no voice answer in this test");
      await turn;
      const sent = await h.voice.handle(inject("Allow Bash", { transcriptPath: path, pid: 4242, approve: { kind: "once", id: hookAsk.id } }));
      expect(h.keys).toEqual([...expectKeys]);
      if (status === "busy") expect(sent).toMatchObject({ delivered: false, reason: "the permission dialog is not open" });
      else expect(sent).toBe(true);
    }
  });

  test("a dialog Claude's registry never shows as open is dropped once the grace is over", async () => {
    const path = quiet();
    const h = harness({ heard: [[]], window: () => dialog("busy") });
    const turn = h.voice.handle(accepted(h, needs(path)));
    h.voice.stop("no voice answer in this test");
    await turn;
    // Just announced: the registry may not have caught up yet, so it still shows.
    expect(h.voice.pendingApprovalFor("s1", path)).toEqual(hookAsk);
    try {
      setSystemTime(new Date(Date.now() + 11_000));
      expect(h.voice.pendingApprovalFor("s1", path)).toBeNull();
    } finally {
      setSystemTime();
    }
  });

  test("the session moving on (its next prompt starting) forgets it", async () => {
    const path = quiet();
    const h = harness({ heard: [[]], window: () => dialog("waiting") });
    const turn = h.voice.handle(accepted(h, needs(path)));
    h.voice.stop("no voice answer in this test");
    await turn;
    expect(h.voice.pendingApprovalFor("s1", path)).toEqual(hookAsk);
    await h.voice.handle(accepted(h, turnEnd({ type: "working", transcriptPath: path, eventAt: 2 })));
    expect(h.voice.pendingApprovalFor("s1", path)).toBeNull();
  });
});

describe("a question known only from Claude Code's PermissionRequest hook", () => {
  // The transcript holds nothing yet; the hook sent the questions (measured 2026-09-23).
  const asking = { id: "hook:fedcba9876543210", questions: [{ header: "Delta", question: "Pick delta?", multiSelect: false, options: [{ label: "D1" }, { label: "D2" }] }] };
  const quiet = () => transcript(user({ type: "text", text: "ask me" }));
  const needs = (path: string) => ({
    type: "needs-you" as const, ntype: "elicitation_dialog", sessionId: "s1", label: "alpha",
    announce: "alpha is asking: Pick delta?", transcriptPath: path, eventAt: 1, asking,
  });
  const picker = (status: string) => ({ ...busy(), status }) as SessionInfo;

  test("is held while the picker is open, and answered through its keys by card or by words", async () => {
    const byCard = harness({ window: () => picker("waiting") });
    const cardPath = quiet();
    await byCard.voice.handle(accepted(byCard, needs(cardPath)));
    expect(byCard.voice.heldQuestionFor("s1")?.questions.map((q) => q.header)).toEqual(["Delta"]);
    expect(await byCard.voice.handle(inject("Delta: D2", { transcriptPath: cardPath, answers: [{ choices: [1] }], questionId: `tool:${asking.id}` }))).toBe(true);
    expect(byCard.answered).toEqual([[{ press: "2" }]]);
    const byWords = harness({ window: () => picker("waiting") });
    const wordsPath = quiet();
    await byWords.voice.handle(accepted(byWords, needs(wordsPath)));
    expect(await byWords.voice.handle(inject("d1", { transcriptPath: wordsPath }))).toBe(true);
    expect(byWords.answered).toEqual([[{ press: "1" }]]);
    expect([...byCard.texts, ...byWords.texts]).toEqual([]);
  });

  // 2026-10-11: the user answered a two-question card, sent a message a second later, and it was refused ("the session is
  // asking 2 questions at once…"): the hook's copy of the questions outlived the answer while the row still read
  // "waiting", until the session's next event.
  test("once answered, the questions are spent: the next words are a message, not another answer", async () => {
    // The last registry read still says "waiting" (the picker just answered); Claude Code itself, asked afresh, doesn't.
    let asked = 0;
    const h = harness({
      window: () => picker("waiting"),
      freshStatus: async () => (asked++ === 0 ? "waiting" : "busy"),
      // Claude Code's hook saying the prompt went in, as it does for a message it takes.
      promptSubmitted: (_id, _since, words) => words === "what were the sims being used for?",
    });
    const path = quiet();
    await h.voice.handle(accepted(h, needs(path)));
    expect(await h.voice.handle(inject("Delta: D2", { transcriptPath: path, answers: [{ choices: [1] }], questionId: `tool:${asking.id}` }))).toBe(true);
    expect(h.voice.heldQuestionFor("s1")).toBeNull();
    expect(await h.voice.handle(inject("what were the sims being used for?", { transcriptPath: path }))).toBe(true);
    expect(h.answered).toEqual([[{ press: "2" }]]);
    expect(h.texts).toEqual(["what were the sims being used for?"]);
  });

  test("a session still waiting after its answer, or asking again, is still refused rather than typed into", async () => {
    const h = harness({ window: () => picker("waiting"), freshStatus: async () => "waiting" });
    const path = quiet();
    await h.voice.handle(accepted(h, needs(path)));
    expect(await h.voice.handle(inject("Delta: D2", { transcriptPath: path, answers: [{ choices: [1] }], questionId: `tool:${asking.id}` }))).toBe(true);
    expect(await h.voice.handle(inject("hello", { transcriptPath: path }))).toMatchObject({ delivered: false, reason: "session-awaiting-answer" });
    expect(h.texts).toEqual([]);
  });

  test("once a fresh read says the picker is gone, nothing is typed", async () => {
    const path = quiet();
    const h = harness({ window: () => picker("busy") });
    await h.voice.handle(accepted(h, needs(path)));
    const sent = await h.voice.handle(inject("Delta: D2", { transcriptPath: path, answers: [{ choices: [1] }] }));
    expect(sent).toMatchObject({ delivered: false, reason: "the question is no longer open" });
    expect(h.answered).toEqual([]);
  });

  test("the session moving on forgets it", async () => {
    const path = quiet();
    const h = harness({ window: () => picker("waiting") });
    await h.voice.handle(accepted(h, needs(path)));
    await h.voice.handle(accepted(h, turnEnd({ type: "working", transcriptPath: path, eventAt: 2 })));
    expect(h.voice.heldQuestionFor("s1")).toBeNull();
  });
});

/**
 * A background agent Claude Code stopped while it waits on you (parked-jobs.ts, 2026-10-24): its row carries pid 0
 * until something attaches it, and nothing was typed anywhere. A reply now brings it back first — the daemon attaches
 * it out of sight and waits for its row to be live — and then goes in as any send does, at the window it came back
 * in. One that can't be brought back types nothing and goes back to the draft with the reason.
 */
describe("a reply to a parked background agent", () => {
  const parkedRow = {
    sessionId: "s1", pid: 0, jobId: "5e5e5e03", kind: "bg", status: "idle",
    parked: { since: 1, needs: "confirm: start onboarding walkthrough or next step?" },
  } as SessionInfo;
  const liveRow = { sessionId: "s1", pid: 42934, jobId: "5e5e5e03", kind: "bg", status: "idle" } as SessionInfo;
  /** The daemon's `ParkedJobAttacher.forDelivery`, over a row that comes back as `liveRow`. */
  function attacher() {
    let row = parkedRow;
    const asked: TurnEvent[] = [];
    return {
      row: () => row,
      asked,
      bringBack: async (event: TurnEvent): Promise<TurnEvent> => {
        asked.push(event);
        if (!row.parked) return event;
        row = liveRow;
        return { ...event, pid: liveRow.pid };
      },
    };
  }

  test("a typed or phone send brings it back, then is typed at the window it came back in", async () => {
    const parked = attacher();
    const h = harness({ window: parked.row, bringBackParked: parked.bringBack });
    expect(await h.voice.handle(inject("yea start on the onboarding walkthrough", { pid: 0 }))).toBe(true);
    expect(parked.asked[0]).toMatchObject({ type: "inject", sessionId: "s1", pid: 0 });
    expect(h.texts).toEqual(["yea start on the onboarding walkthrough"]);
    expect(h.textPids).toEqual([42934]);
    expect(h.clipboard).toEqual([]);
  });

  test("one that can't be brought back types nothing, and the words go back to the draft with why", async () => {
    const reason = "couldn't bring the parked session back: it didn't come back within 60 seconds. Open it in Terminal and send again";
    const h = harness({ window: () => parkedRow, bringBackParked: async () => { throw new Error(reason); } });
    expect(await h.voice.handle(inject("go on the critic", { pid: 0 }))).toEqual({ delivered: false, reason });
    expect(h.texts).toEqual([]);
    expect(h.keys).toEqual([]);
    expect(h.clipboard).toEqual([]);
    expect(getLiveState().dictated).toEqual({ text: "go on the critic", id: expect.any(Number), sessionId: "s1" });
    expect(h.said).toEqual(["Couldn't bring alpha back. Your words are in the draft."]);
    const [operation, message, sessionId] = h.errors[0] as [string, string, string];
    expect([operation, sessionId]).toEqual(["inject", "s1"]);
    expect(message).toContain(reason);
  });

  test("a reply spoken after a wake is brought back before it is typed", async () => {
    const parked = attacher();
    const h = harness({ heard: [["ship 485"]], window: parked.row, bringBackParked: parked.bringBack });
    const run = h.voice.handle(wake({ pid: 0 }));
    await waitFor("the mic", () => h.sessions.length > 0);
    h.voice.stop("spacebar");
    await run;
    expect(parked.asked[0]).toMatchObject({ type: "wake", sessionId: "s1" });
    expect(h.texts).toEqual(["ship 485"]);
    expect(h.textPids).toEqual([42934]);
  });
});

/**
 * Claude Code's SessionStart, as the loop gets it. Stopped and resumed
 * (`claude --resume`, same id), a session is a new process in a new terminal,
 * and everything conch held for it still named the old one: a message sent
 * from conch was typed at the old window (2026-09-26, the "conch" session).
 */
describe("a session that starts again in a new process", () => {
  const started = (over: Partial<TurnEvent> = {}): TurnEvent => ({
    type: "session-start", sessionId: "s1", label: "alpha", announce: "", cwd: "/work", pid: 222, eventAt: 5, startSource: "resume", ...over,
  });
  const fix = { summary: "the stale-id fix", link: "https://example.com/pr" };

  test("a resume moves the held turn to the new process, so what is said next is typed there", async () => {
    const h = harness({ paused: true, heard: [["ship it"]] });
    await h.voice.handle(accepted(h, turnEnd({ pid: 111, cwd: "/old", eventAt: 1 })));
    const held = h.ledger.pending.get("s1")!;
    expect(held.pid).toBe(111);

    await h.voice.handle(started());
    // The same held object, still held and still replayable, now naming the new process.
    expect(h.ledger.pending.get("s1")).toBe(held);
    expect(held).toMatchObject({ pid: 222, cwd: "/work", type: "turn-end", announce: "alpha: the build is green." });
    expect(h.ledger.lastTurn).toBe(held);

    // A bare wake answers the last session to speak: into the new terminal.
    const run = h.voice.handle(wake({ sessionId: "", label: "" }));
    await waitFor("the mic", () => h.sessions.length > 0);
    h.voice.stop("spacebar"); // send what was heard
    await run;
    expect(h.texts).toEqual(["ship it"]);
    expect(h.textPids).toEqual([222]);
  });

  test("with no registry entry to name the process yet, held turns keep what was known", async () => {
    const h = harness({ paused: true });
    await h.voice.handle(accepted(h, turnEnd({ pid: 111, cwd: "/old", eventAt: 1 })));
    // The hook's label is then only the folder's name.
    await h.voice.handle(started({ pid: undefined, label: "work" }));
    expect(h.ledger.pending.get("s1")).toMatchObject({ pid: 111, cwd: "/old", label: "alpha" });
  });

  test("it is silent: no bell, no reading, no mic, and never the session's last turn", async () => {
    const h = harness({ cfg: { bell: true } }); // auto mode, audio here
    await h.voice.handle(started());
    await h.voice.handle(started({ startSource: "startup", sessionId: "s2", eventAt: 6 }));
    expect(h.said).toEqual([]);
    expect(h.cues).toEqual([]);
    expect(h.order).toEqual([]);
    expect(h.sessions).toHaveLength(0);
    expect(h.presented).toEqual([]);
    expect(h.latch).toEqual([]);
    expect(h.ledger.lastTurn).toBeNull();
    expect(h.ledger.pending.size).toBe(0);
    expect(getLiveState().state).toBe("idle");
  });

  test("the row reads idle and keeps its deliverable, over the old process's working", async () => {
    const h = harness({ paused: true });
    await h.voice.handle(accepted(h, turnEnd({ pid: 111, eventAt: 1, announce: "alpha has work ready for your review: the stale-id fix", review: fix })));
    await h.voice.handle(accepted(h, turnEnd({ type: "working", pid: 111, eventAt: 2 }))); // stopped mid-turn
    const filed = h.ledger.sessionStates.get("s1")!;
    expect(filed.status).toBe("working");

    await h.voice.handle(started());
    const now = h.ledger.sessionStates.get("s1")!;
    expect(now.status).toBe("waiting");
    expect(now.review).toBe(filed.review!);
    expect(now.reviews).toEqual(filed.reviews!);
    expect(h.said).toEqual([]);
  });

  test("a compaction, which also runs mid-turn, leaves the status alone", async () => {
    const h = harness();
    await h.voice.handle(accepted(h, turnEnd({ type: "working", pid: 111, eventAt: 2 })));
    await h.voice.handle(started({ startSource: "compact", pid: 111 }));
    expect(h.ledger.sessionStates.get("s1")?.status).toBe("working");
  });

  test("/clear starts a new id: the old session's deliverable and held turn are left as they were", async () => {
    const h = harness({ paused: true });
    await h.voice.handle(accepted(h, turnEnd({ pid: 111, eventAt: 1, review: fix })));
    const before = structuredClone(h.ledger.sessionStates.get("s1"));
    await h.voice.handle(started({ sessionId: "s2", startSource: "clear", pid: 111 }));
    expect(h.ledger.sessionStates.get("s1")).toEqual(before!);
    expect(h.ledger.pending.get("s1")?.pid).toBe(111);
    expect(h.ledger.sessionStates.get("s2")?.status).toBe("waiting");
  });

  test("a dismissed session stays dismissed, and the turn held for its restore goes to the new process", async () => {
    const h = harness();
    h.ledger.dismissedSessionIds.add("s1");
    await h.voice.handle(accepted(h, turnEnd({ pid: 111, eventAt: 1 })));
    expect(h.ledger.dismissedHeldTurns.get("s1")?.pid).toBe(111);

    await h.voice.handle(started());
    expect(h.ledger.dismissedSessionIds.has("s1")).toBe(true);
    expect(h.ledger.dismissedHeldTurns.get("s1")?.pid).toBe(222);
    expect(h.said).toEqual([]);
  });
});

/**
 * A send to a terminal the session has left (`dead-target.ts`). The user's "conch" ran as a
 * background job he watched through a `claude attach` window (pid 10231); stopped, the job
 * leaves that window open on nothing, and the row names it until the registry says otherwise.
 * Nothing is typed there: the words go back to the draft with a reason the row can show, and
 * once the resumed session has registered, the same send goes to it.
 */
describe("a send to a terminal the session has left", () => {
  const stoppedJob: DeadTarget = {
    reason: "session-stopped", jobId: "5e5e5e13",
    detail: "pid 10231 is `claude attach 5e5e5e13`, and job 5e5e5e13 is not in Claude Code's daemon roster",
  };
  const attachRow = { sessionId: "s1", pid: 10231, jobId: "5e5e5e13", kind: "bg", status: "idle" } as SessionInfo;

  test("is refused before a key, off the clipboard, with its reason, and the words go back to the draft", async () => {
    const asked: Array<[string, TargetToCheck]> = [];
    const h = harness({
      window: () => attachRow,
      deadTarget: async (claudeDir, target) => { asked.push([claudeDir, target]); return target.pid === 10231 ? stoppedJob : null; },
    });
    const before = getLiveState().dictated?.id ?? 0;
    expect(await h.voice.handle(inject("did the fix land?", { pid: 10231 })))
      .toEqual({ delivered: false, reason: "session-stopped" });
    // Nothing typed, no Return, nothing on the clipboard.
    expect(h.texts).toEqual([]);
    expect(h.keys).toEqual([]);
    expect(h.clipboard).toEqual([]);
    // The words are back in the composer for this session.
    expect(getLiveState().dictated).toEqual({ text: "did the fix land?", id: expect.any(Number), sessionId: "s1" });
    // The check was asked about the pid it would have typed at, with what the row knows of it.
    expect(asked).toEqual([[h.cfg.claudeDir, { pid: 10231, jobId: "5e5e5e13" }]]);
    expect(h.said).toEqual(["That session isn't running in its terminal any more. Resume it, and I'll pick it up. Your words are in the draft."]);
    expect(h.logs).toContain(`not typing into "alpha": ${stoppedJob.detail}`);
    expect(h.errors).toHaveLength(1);
    const [operation, , sessionId, state] = h.errors[0] as [string, string, string, Record<string, unknown>];
    expect([operation, sessionId]).toEqual(["inject", "s1"]);
    expect(state).toMatchObject({ code: "session-stopped", pid: 10231, jobId: "5e5e5e13", detail: stoppedJob.detail });
  });

  test("the check reads the session's own account, whose roster holds its jobs", async () => {
    // A job on another account is in that account's roster, never the default one's.
    const dirs: string[] = [];
    const accountRow = { ...attachRow, claudeConfigDir: "/accounts/work" } as SessionInfo;
    const h = harness({ window: () => accountRow, deadTarget: async (claudeDir) => { dirs.push(claudeDir); return null; } });
    expect(await h.voice.handle(inject("words", { pid: 10231 }))).toBe(true);
    expect(dirs).toEqual(["/accounts/work"]);
  });

  test("a live target is typed into as before", async () => {
    const h = harness({ window: () => attachRow, deadTarget: async () => null });
    expect(await h.voice.handle(inject("words", { pid: 10231 }))).toBe(true);
    expect(h.texts).toEqual(["words"]);
    expect(h.textPids).toEqual([10231]);
  });

  test("a row whose pid has moved on lends the check nothing it knew about the old one", async () => {
    const asked: TargetToCheck[] = [];
    const h = harness({ window: () => attachRow, deadTarget: async (_dir, target) => { asked.push(target); return null; } });
    await h.voice.handle(inject("words", { pid: 95117 }));
    expect(asked).toEqual([{ pid: 95117 }]);
  });

  test("a check that throws costs nothing: the send goes ahead", async () => {
    const h = harness({ deadTarget: async () => { throw new Error("ps fell over"); } });
    expect(await h.voice.handle(inject("words", { pid: 10231 }))).toBe(true);
    expect(h.texts).toEqual(["words"]);
  });

  test("once the resumed session has registered, the same send goes to its new terminal", async () => {
    let row: SessionInfo = attachRow;
    const h = harness({
      window: () => row,
      deadTarget: async (_dir, target) => target.pid === 10231 ? stoppedJob : null,
    });
    expect(await h.voice.handle(inject("did the fix land?", { pid: 10231 })))
      .toEqual({ delivered: false, reason: "session-stopped" });
    expect(h.texts).toEqual([]);

    // Resumed in a new terminal: its SessionStart arrives, and the registry now names that process.
    await h.voice.handle({ type: "session-start", sessionId: "s1", label: "alpha", announce: "", pid: 95117, eventAt: 5, startSource: "resume" });
    row = { sessionId: "s1", pid: 95117, kind: "interactive", status: "idle" } as SessionInfo;
    // Retried, the send carries the row's pid as the socket scopes it (control-server.ts).
    expect(await h.voice.handle(inject("did the fix land?", { pid: 95117 }))).toBe(true);
    expect(h.texts).toEqual(["did the fix land?"]);
    expect(h.textPids).toEqual([95117]);
  });

  test("a job that stops while conch waits on it gets no Return pressed again", async () => {
    const path = transcript(user({ type: "text", text: "prior" }));
    try {
      let checks = 0;
      const h = harness({
        window: () => attachRow,
        // Live when the words go in; gone by the time a Return would be pressed again.
        deadTarget: async () => ++checks === 1 ? null : stoppedJob,
        inject: () => ({ via: "osascript-focused" }),
      });
      const outcome = await h.voice.handle(inject("words", { pid: 10231, transcriptPath: path }));
      expect(outcome).toEqual({ delivered: false, reason: "session-stopped" });
      expect(h.texts).toEqual(["words"]);
      expect(h.keys).toEqual([]);
      expect(h.clipboard).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });
});

describe("hosted message delivery", () => {
  const hosted = (): SessionInfo => ({ sessionId: "s1", agentSessionId: "native-app-thread", backend: "codex", pid: 0, codexHome: "/fake/profile", messageRoute: "codex-app", noTerminal: "hosted", status: "busy" });
  test("a known terminal wins over leftover app metadata for message delivery", async () => {
    const h = harness({
      window: () => ({ ...hosted(), pid: 123, noTerminal: undefined }),
      hostedSend: async () => { throw Error("terminal input must not go to the app"); },
    });
    expect(await h.voice.handle(inject("hello terminal", { pid: 123 }))).toBe(true);
    expect(h.texts).toContain("hello terminal");
  });
  test("uses native thread identity and API acknowledgement without keys or clipboard", async () => {
    const observations: RecordObservation[] = [];
    const received: Parameters<NonNullable<VoiceLoopDeps["hostedSend"]>>[0][] = [];
    const h = harness({ window: hosted, observeRecords: e => observations.push(e), hostedSend: async input => {
      received.push(input); return { delivered: true, mode: "steered", turnId: "current" };
    } });
    expect(await h.voice.handle(inject("hello", { opId: "op-hosted" }))).toBe(true);
    expect(received[0]).toMatchObject({ codexHome: "/fake/profile", threadId: "native-app-thread", text: "hello", messageId: "op-hosted" });
    expect(h.texts).toEqual([]); expect(h.keys).toEqual([]); expect(h.clipboard).toEqual([]);
    expect(observations.filter(e => e.kind === "delivery").at(-1)).toMatchObject({ state: "delivered", code: "provider-input-steered" });
  });
  test("an uncertain app send records uncertainty and never retries in a terminal", async () => {
    const observations: RecordObservation[] = [];
    const h = harness({ window: hosted, observeRecords: e => observations.push(e), hostedSend: async () => ({ delivered: false, reason: "hosted-delivery-unconfirmed", uncertain: true }) });
    expect(await h.voice.handle(inject("keep my draft"))).toEqual({ delivered: false, reason: "hosted-delivery-unconfirmed" });
    expect(h.texts).toEqual([]); expect(h.keys).toEqual([]); expect(h.clipboard).toEqual([]);
    expect(observations.filter(e => e.kind === "delivery").at(-1)?.state).toBe("unknown");
  });
  test("auto-submit off keeps a staged draft without contacting the app", async () => {
    const h = harness({ window: hosted, cfg: { autoSubmit: false }, hostedSend: async () => { throw Error("must not send"); } });
    expect(await h.voice.handle(inject("draft"))).toBe("staged"); expect(h.texts).toEqual([]);
  });
});

/**
 * `review_to_front` waits for the daemon's verdict now (review-verdict.ts): the daemon files a publication the moment it
 * arrives (`filePublication`) and says what became of it, and only the announcement takes a turn in the queue. Every
 * refusal used to end in the log, with the agent already told "accepted"; a file in a temp folder used to be filed by a
 * path a reboot took away.
 */
describe("a publication's verdict, and what it files", () => {
  // A home of its own, so the store of copies is its own: ~/Library/Application Support/conch/deliverables under it.
  const scratch = () => {
    const base = mkdtempSync(join(tmpdir(), "conch-verdict-loop-"));
    const saved = process.env.CONCH_HOME;
    process.env.CONCH_HOME = join(base, "home");
    const store = deliverableStoreDir();
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    return {
      base, store, project,
      ledger: () => new SessionLedger(undefined, undefined, join(base, "previews"), store),
      done: () => {
        process.env.CONCH_HOME = saved;
        rmSync(base, { recursive: true, force: true });
      },
    };
  };
  const publication = (review: TurnEvent["review"], over: Partial<TurnEvent> = {}): TurnEvent => ({
    type: "review-published", sessionId: "s1", label: "alpha", announce: "alpha has work ready", eventAt: 2_000, review, ...over,
  });

  test("a legacy review marker and review_to_front each send a signed-off item back to review when they file new bytes, never the same bytes again", async () => {
    const s = scratch();
    try {
      let router: ChiefRouter | undefined;
      const h = harness({ paused: true, ledger: s.ledger(), reviewFiled: (filing) => router?.deliverablePublished(filing) });
      const link = join(s.project, "result.html");
      writeFileSync(link, "<p>first</p>");
      const first = await h.voice.filePublication(publication({ summary: "Synthetic result", link }, { eventAt: 1_000 }));
      if (first.kind !== "review-filed") throw new Error(first.reason);
      let disk = JSON.stringify({ v: 1, chief: { sessionId: "chief", since: 1 }, items: [{ id: "i-1", text: "Synthetic request", at: 1, source: "terminal",
        status: "review", links: [{ kind: "deliverable", ref: first.filing.artifact }], deliveries: [] }] });
      const file = new InboxFile("/virtual/inbox", { read: () => disk, write: (_path, text) => { disk = text; }, log: () => {} });
      router = new ChiefRouter({ file, readable: () => file.inbox, isChief: (id) => id === "chief", sessions: () => [],
        isHelp: () => false, groupOf: () => undefined, delaySeconds: () => 3, deliver: async () => ({ delivered: true }), log: () => {},
        versions: (item) => reviewVersions(item, h.ledger.sessionStates, async () => undefined) });
      const signOff = async () => {
        await router!.review({ kind: "chief-inbox", action: "review", caller: "chief", id: "i-1", verdict: "pass", forUser: true });
        expect((await router!.userApprove("i-1", file.inbox.items[0]!.reviewId!)).kind).toBe("chief-inbox");
        expect(file.inbox.items[0]).toMatchObject({ status: "done", signedOffBy: "user" });
      };
      await signOff();
      await h.voice.handle(accepted(h, turnEnd({ eventAt: 2_000, review: { summary: "Synthetic result", link } })));
      await h.voice.filePublication(publication({ summary: "Synthetic result, again", link }, { eventAt: 3_000 }));
      expect(file.inbox.items[0]).toMatchObject({ status: "done", signedOffBy: "user" });

      writeFileSync(link, "<p>second</p>");
      await h.voice.handle(accepted(h, turnEnd({ eventAt: 4_000, review: { summary: "Synthetic result", link } })));
      expect(file.inbox.items[0]).toMatchObject({ status: "review", notes: [{ by: "conch" }] });
      expect(file.inbox.items[0]!.signedOffBy).toBeUndefined();
      await signOff();
      writeFileSync(link, "<p>third</p>");
      expect((await h.voice.filePublication(publication({ summary: "Synthetic result", link }, { eventAt: 5_000 }))).kind).toBe("review-filed");
      expect(file.inbox.items[0]!.status).toBe("review");
    } finally { s.done(); }
  });

  test("filed: the id, artifact, version, kind and link it was filed under, and what conch's voice does with it", async () => {
    const s = scratch();
    try {
      writeFileSync(join(s.project, "page.html"), "<h1>ok</h1>");
      const h = harness({ ledger: s.ledger(), window: () => ({ sessionId: "s1", cwd: s.project } as SessionInfo) });
      const event = publication({ summary: "the page", link: join(s.project, "page.html") });
      const verdict = await h.voice.filePublication(event);
      const held = h.ledger.sessionStates.get("s1")!.review!;
      expect(verdict).toEqual({
        kind: "review-filed",
        filing: { id: held.id, artifact: held.artifact!, version: 1, kind: "page", link: join(s.project, "page.html") },
        audio: "mac",
      });
      // Filed already: its turn in the queue only announces, and files nothing twice.
      expect(h.said).toEqual([]);
      await h.voice.handle(event);
      expect(h.said).toEqual(["alpha has work ready"]);
      expect(h.ledger.sessionStates.get("s1")!.reviews).toHaveLength(1);
      // Arriving through `handle` alone, as before, it does both.
      await h.voice.handle(publication({ summary: "the page again", link: join(s.project, "page.html") }, { eventAt: 3_000 }));
      expect(h.ledger.sessionStates.get("s1")!.reviews!.map((one) => one.version)).toEqual([1, 2]);
    } finally {
      s.done();
    }
  });

  test("audio says where the announcement goes: manual, the phone, another Mac, or this Mac", async () => {
    const s = scratch();
    try {
      writeFileSync(join(s.project, "a.md"), "# a");
      const link = join(s.project, "a.md");
      const audio = async (h: ReturnType<typeof harness>, at: number) =>
        ((await h.voice.filePublication(publication({ summary: `a ${at}`, link }, { eventAt: at }))) as { audio?: string }).audio;
      const window = () => ({ sessionId: "s1", cwd: s.project } as SessionInfo);
      expect(await audio(harness({ paused: true, ledger: s.ledger(), window }), 1)).toBe("manual");
      const phone = harness({ ledger: s.ledger(), window });
      phone.lease.request("phone", 1);
      expect(await audio(phone, 2)).toBe("phone");
      const yielded = harness({ ledger: s.ledger(), window });
      yielded.holder.yield("mac-2", 9, 60_000);
      expect(await audio(yielded, 3)).toBe("other-mac");
      expect(await audio(harness({ ledger: s.ledger(), window }), 4)).toBe("mac");
    } finally {
      s.done();
    }
  });

  test("refused, with the daemon's own reason: a link outside its folders, an older publication, no review", async () => {
    const s = scratch();
    try {
      writeFileSync(join(s.project, "page.html"), "<h1>ok</h1>");
      const h = harness({ ledger: s.ledger(), window: () => ({ sessionId: "s1", cwd: s.project } as SessionInfo) });
      const reason = async (review: TurnEvent["review"], at = 2_000) => {
        const verdict = await h.voice.filePublication(publication(review, { eventAt: at }));
        return verdict.kind === "review-refused" ? verdict.reason : `filed ${JSON.stringify(verdict)}`;
      };
      expect(await reason({ summary: "hosts", link: "/etc/hosts" })).toMatch(/^link \/private\/etc\/hosts is outside this session's folder/);
      expect(await reason({ summary: "newer", link: join(s.project, "page.html") }, 5_000)).toStartWith("filed");
      expect(await reason({ summary: "older", link: join(s.project, "page.html") }, 4_000))
        .toBe("a newer publication from this session was filed after this one was sent, so this older one was not");
      expect(await reason(undefined)).toBe("a publication names its session and carries a review");
      // Nothing refused was filed.
      expect(h.ledger.sessionStates.get("s1")!.reviews!.map((one) => one.summary)).toEqual(["newer"]);
    } finally {
      s.done();
    }
  });

  test("a file in a temp folder is filed as conch's copy, named by the original, its marks on the copy, and outlives the original", async () => {
    const s = scratch();
    try {
      const shots = join(s.base, "shots");
      mkdirSync(shots);
      const shot = join(shots, "hero.png");
      writeFileSync(shot, "png");
      const h = harness({ ledger: s.ledger(), window: () => ({ sessionId: "s1", cwd: s.project } as SessionInfo) });
      const scene = { v: 1 as const, target: { kind: "link" as const }, marks: [{ id: "cta", kind: "pin" as const, frame: { image: shot }, at: [0.5, 0.5] as [number, number] }] };
      const verdict = await h.voice.filePublication(publication({ summary: "the hero", link: shot, scene }));
      if (verdict.kind !== "review-filed") throw new Error(verdict.reason);
      const copy = verdict.filing.link!;
      expect(copy).toStartWith(join(s.store, verdict.filing.artifact));
      expect(verdict.copiedFrom).toBe(shot);
      // The artifact is the original's, as if it had not been copied: publishing it again is its next version.
      expect(verdict.filing.artifact).toBe(deliverableFacts({ summary: "the hero", link: shot }).artifact);
      const held = h.ledger.sessionStates.get("s1")!.review!;
      expect(held.link).toBe(copy);
      expect(held.scene?.marks?.[0]?.frame).toEqual({ image: copy });
      // The id is the filing's own, minted from the link it was filed under: what review_remove takes.
      expect(verdict.filing.id).toBe(reviewIdentity("s1", { summary: "the hero", link: copy, at: 2_000 }));
      rmSync(shots, { recursive: true });
      expect(readFileSync(copy, "utf8")).toBe("png");
      const again = await h.voice.filePublication(publication({ summary: "the hero, v2", link: copy.replace(copy, shot) }, { eventAt: 3_000 }));
      // The original is gone now, so a second publication of it is refused, in words.
      expect(again).toMatchObject({ kind: "review-refused" });
    } finally {
      s.done();
    }
  });

  test("a conch:review line's link in a temp folder is copied too, as a publication's is", async () => {
    const s = scratch();
    try {
      const shot = join(s.base, "render.png");
      writeFileSync(shot, "png");
      const h = harness({ paused: true, ledger: s.ledger(), window: () => ({ sessionId: "s1", cwd: s.project } as SessionInfo) });
      const turn = accepted(h, turnEnd({ eventAt: 3_000, review: { summary: "the render", link: shot } }));
      await h.voice.handle(turn);
      const held = h.ledger.sessionStates.get("s1")!.review!;
      expect(held.link).toStartWith(`${s.store}/`);
      expect(held.artifact).toBe(deliverableFacts({ summary: "the render", link: shot }).artifact);
      // Held for manual mode and replayed on resume, the same turn files the same copy: one deliverable, not a second
      // one refused for sitting in conch's hidden store.
      await h.voice.handle(turn);
      const after = h.ledger.sessionStates.get("s1")!;
      expect(after.reviews).toHaveLength(1);
      expect(after.review).toMatchObject({ id: held.id, link: held.link });
      expect(after.review!.linkRefused).toBeUndefined();
      expect(readdirSync(join(s.store, held.artifact!))).toHaveLength(1);
    } finally {
      s.done();
    }
  });

  test("two publications at once are both filed: each reads what the session holds after the other wrote it", async () => {
    const s = scratch();
    try {
      writeFileSync(join(s.project, "a.md"), "# a");
      writeFileSync(join(s.project, "b.md"), "# b");
      const h = harness({ ledger: s.ledger(), window: () => ({ sessionId: "s1", cwd: s.project } as SessionInfo) });
      const [a, b] = await Promise.all([
        h.voice.filePublication(publication({ summary: "a", link: join(s.project, "a.md") }, { eventAt: 2_000 })),
        h.voice.filePublication(publication({ summary: "b", link: join(s.project, "b.md") }, { eventAt: 2_001 })),
      ]);
      expect([a.kind, b.kind]).toEqual(["review-filed", "review-filed"]);
      expect(h.ledger.sessionStates.get("s1")!.reviews!.map((one) => one.summary)).toEqual(["a", "b"]);
    } finally {
      s.done();
    }
  });
});

/**
 * Approve only when the agent asks, and approving tells the agent (2026-10-05). After using #502 the user saw no point in
 * an Approve button on every result and suggested showing it only when the agent flags in the review that it is asking
 * him to approve some work. Here: the daemon files the request (checked again where it files it), and the
 * held `Approved: …` goes to the session through the loop's own delivery path, as the composer's send does, confirmed by
 * the agent's own evidence. The rules around it are test/approve-when-asked.test.ts's.
 */
describe("Approve when the agent asks: filed by the loop, and the held message delivered through it", () => {
  const publication = (review: TurnEvent["review"], over: Partial<TurnEvent> = {}): TurnEvent => ({
    type: "review-published", sessionId: "s1", label: "alpha", announce: "alpha has work ready", eventAt: 2_000, review, ...over,
  });

  test("the request is filed as asksApproval and approvalLabel, and the daemon refuses one that isn't clean", async () => {
    const project = mkdtempSync(join(tmpdir(), "conch-approval-filed-"));
    try {
      writeFileSync(join(project, "pr.md"), "# the PR");
      const link = join(project, "pr.md");
      const h = harness({ window: () => ({ sessionId: "s1", cwd: project } as SessionInfo) });
      expect((await h.voice.filePublication(publication({ summary: "the PR", link, approval: { label: "Open the PR" } }))).kind).toBe("review-filed");
      expect(h.ledger.sessionStates.get("s1")!.review).toMatchObject({ asksApproval: true, approvalLabel: "Open the PR" });
      expect((await h.voice.filePublication(publication({ summary: "notes", link }, { eventAt: 3_000 }))).kind).toBe("review-filed");
      const plain = h.ledger.sessionStates.get("s1")!.review!;
      expect(plain.asksApproval).toBeUndefined();
      expect(plain.approvalLabel).toBeUndefined();
      expect((await h.voice.filePublication(publication({ summary: "ship", link, approval: {} }, { eventAt: 4_000 }))).kind).toBe("review-filed");
      expect(h.ledger.sessionStates.get("s1")!.review).toMatchObject({ asksApproval: true });
      expect("approvalLabel" in h.ledger.sessionStates.get("s1")!.review!).toBe(false);

      // The socket is not only the MCP server's: what it would refuse, the filing refuses too, and files nothing.
      for (const approval of [{ label: "m".repeat(41) }, { label: " Open the PR" }, { label: "" }, { label: "ok", why: "x" }] as never[]) {
        const verdict = await h.voice.filePublication(publication({ summary: "bad", link, approval }, { eventAt: 5_000 }));
        expect(verdict.kind, JSON.stringify(approval)).toBe("review-refused");
      }
      expect(h.ledger.sessionStates.get("s1")!.reviews).toHaveLength(3);
      expect(h.logs.filter((line) => line.startsWith('refused a deliverable\'s approval request from "alpha"'))).toHaveLength(4);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  /** The daemon's wiring (daemon.ts), over this loop: held for the window on a hand-moved clock, then `handle`d. */
  function approvals(h: ReturnType<typeof harness>) {
    let now = 1_000_000;
    const timers = new Map<number, { at: number; run: () => void }>();
    let next = 1;
    const deliveries: Promise<unknown>[] = [];
    const held = new HeldApprovalMessages({
      holdMs: UNAPPROVE_WINDOW_MS,
      timers: {
        set: (run, ms) => { const id = next++; timers.set(id, { at: now + ms, run }); return id; },
        clear: (id) => void timers.delete(id as number),
      },
      deliver: (sessionId, text) => void deliveries.push(h.voice.handle(approvedInjectEvent({ sessionId }, "alpha", text))),
    });
    const actions = reviewApprovalActions({ ledger: h.ledger, held, now: () => now, log: () => {}, changed: () => {} });
    return {
      approve: () => actions.approve({ sessionId: "s1", label: "alpha" }, "pr"),
      unapprove: () => actions.unapprove({ sessionId: "s1", label: "alpha" }, "pr"),
      advance: async (ms: number) => {
        now += ms;
        for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
        return Promise.all(deliveries.splice(0));
      },
    };
  }
  const asking = (): SessionReview => ({ summary: "The PR is ready", at: 1, id: "pr", asksApproval: true, approvalLabel: "Open the PR" });

  test("after 10 s, `Approved: <label>.` is typed into the session by the composer's path, and the agent confirms it", async () => {
    const seen = new PromptSubmissions();
    const events: RecordObservation[] = [];
    const h = harness({
      window: () => ({ sessionId: "s1", backend: "claude", status: "idle" }) as SessionInfo,
      observeRecords: (event) => events.push(event),
      promptSubmitted: (id, since, words) => seen.submitted(id, since, words),
      inject: (text) => { seen.note("s1", promptDigest(text)); return { via: "tmux" }; },
    });
    h.ledger.sessionStates.set("s1", { label: "alpha", status: "waiting", at: 1, review: asking(), reviews: [asking()] });
    const a = approvals(h);
    expect(a.approve()).toEqual({ ok: true, changed: true });
    expect(await a.advance(UNAPPROVE_WINDOW_MS - 1)).toEqual([]);
    expect(h.texts).toEqual([]);
    expect(await a.advance(1)).toEqual([true]);
    expect(h.texts).toEqual(["Approved: Open the PR."]);
    // The delivery's own receipt: accepted, then confirmed by the agent's hook naming those words.
    const delivery = events.filter(({ kind }) => kind === "delivery");
    expect(delivery.map(({ state }) => state)).toEqual(["accepted", "delivered"]);
    expect(delivery.at(-1)?.code).toBe("prompt-hook-confirmed");
    // Once only.
    expect(await a.advance(60_000)).toEqual([]);
    expect(h.texts).toEqual(["Approved: Open the PR."]);
  });

  test("an undo inside the window means nothing is typed; a second approve types it once", async () => {
    const h = harness({ window: () => ({ sessionId: "s1", backend: "claude", status: "idle" }) as SessionInfo });
    h.ledger.sessionStates.set("s1", { label: "alpha", status: "waiting", at: 1, review: asking(), reviews: [asking()] });
    const a = approvals(h);
    a.approve();
    await a.advance(9_000);
    expect(a.unapprove()).toEqual({ ok: true, changed: true });
    await a.advance(60_000);
    expect(h.texts).toEqual([]);
    a.approve();
    await a.advance(2_000);
    expect(a.approve()).toEqual({ ok: true, changed: false });
    await a.advance(60_000);
    expect(h.texts).toEqual(["Approved: Open the PR."]);
  });

  test("a session waiting on a dialog isn't typed into, and the send says why, as a composer send's does", async () => {
    const h = harness({ window: () => ({ sessionId: "s1", backend: "claude", status: "waiting" }) as SessionInfo });
    h.ledger.sessionStates.set("s1", { label: "alpha", status: "waiting", at: 1, review: asking(), reviews: [asking()] });
    const a = approvals(h);
    a.approve();
    const [outcome] = await a.advance(UNAPPROVE_WINDOW_MS);
    expect(outcome).toMatchObject({ delivered: false, reason: "session-awaiting-answer" });
    expect(h.texts).toEqual([]);
  });
});

/**
 * A slash command from the composer (2026-11-04: the composers now offer them as you type). A message is confirmed by
 * its words reaching the transcript and pressed again when they don't; a command can't be, since `/status`, `/context`,
 * `/model` and `/permissions` write nothing there, and a Return pressed again lands in the picker the command opened.
 * So a command is typed once, never pressed again, never put on the clipboard, and confirmed by its input box where
 * conch can read it. A message keeps every rule it had.
 */
describe("a slash command is typed once and confirmed by the screen", () => {
  // Claude Code 2.1.280 as a Terminal tab shows it: the box is the ❯ line under a rule.
  const screenWith = (box: string) => [
    "❯ an earlier message", "", "⏺ Done.", "",
    "─────────────────────────────────────────── alpha ─", `❯ ${box}`,
    "────────────────────────────────────────────────────", "  ⏵⏵ bypass permissions on",
  ].join("\n");
  const quiet = () => transcript(user({ type: "text", text: "an earlier message" }));
  const delivery = (events: RecordObservation[]) => events.filter(({ kind }) => kind === "delivery");

  test("a transcript that never moves costs a message two Returns and the clipboard, and a command neither", async () => {
    const path = quiet();
    // The message: as before.
    const message = harness();
    expect(await message.voice.handle(inject("status please", { transcriptPath: path })))
      .toEqual({ delivered: false, reason: "delivery-unconfirmed", onClipboard: true });
    expect(message.keys).toEqual(["Enter", "Enter"]);
    expect(message.clipboard).toEqual(["status please"]);

    // The command: typed once, by the provider door, and nothing after it.
    const events: RecordObservation[] = [];
    const command = harness({ observeRecords: (event) => events.push(event) });
    expect(await command.voice.handle(inject("/status", { transcriptPath: path, opId: "op-status" }))).toBe(true);
    expect(command.commands).toEqual(["/status"]);
    expect(command.texts).toEqual([]);
    expect(command.keys).toEqual([]);
    expect(command.clipboard).toEqual([]);
    expect(command.errors).toEqual([]);
    // Nothing on screen to read: sent once typed and submitted, as it always was, under the sender's own id.
    expect(delivery(events).map(({ state, code }) => [state, code]))
      .toEqual([["accepted", "provider-command-accepted"], ["delivered", "transport-submitted"]]);
    expect(new Set(delivery(events).map(({ actionId }) => actionId))).toEqual(new Set(["op-status"]));
  });

  test("an emptied input box confirms it", async () => {
    const events: RecordObservation[] = [];
    const h = harness({ observeRecords: (event) => events.push(event), screen: () => screenWith("") });
    expect(await h.voice.handle(inject("/context", { transcriptPath: quiet() }))).toBe(true);
    expect(h.keys).toEqual([]);
    expect(delivery(events).at(-1)).toMatchObject({ state: "delivered", code: "command-left-box" });
    expect(h.logs).toContain('typed /context into "alpha" via tmux — its input box emptied');
  });

  test("a picker drawn over the box is no reason to doubt it, nor to press anything", async () => {
    // `/model` with no name: Claude Code's picker takes the box's place.
    const picker = ["⏺ Done.", "", " Select model", " ❯ 1. Default (recommended) ✔", "   2. Opus", "", " Enter to confirm · Esc to exit"].join("\n");
    const events: RecordObservation[] = [];
    const h = harness({ observeRecords: (event) => events.push(event), screen: () => picker });
    expect(await h.voice.handle(inject("/model", { transcriptPath: quiet() }))).toBe(true);
    expect(h.keys).toEqual([]);
    expect(delivery(events).at(-1)).toMatchObject({ state: "delivered", code: "transport-submitted" });
  });

  test("still in the box after every look, it is staged: no Return again, nothing on the clipboard, nothing back in the draft", async () => {
    const events: RecordObservation[] = [];
    let looks = 0;
    const h = harness({ observeRecords: (event) => events.push(event), screen: () => { looks += 1; return screenWith("/status"); } });
    const before = getLiveState().dictated?.id ?? 0;
    expect(await h.voice.handle(inject("/status", { transcriptPath: quiet() }))).toBe("staged");
    expect(looks).toBe(3);
    expect(h.commands).toEqual(["/status"]);
    expect(h.keys).toEqual([]);
    expect(h.clipboard).toEqual([]);
    expect(h.said).toEqual([]);
    // The line is in the session's box; another copy in the draft would be typed after it.
    expect(getLiveState().dictated?.id ?? 0).toBe(before);
    expect(delivery(events).at(-1)).toMatchObject({ state: "staged", code: "command-still-in-box" });
    expect(h.errors).toEqual([[
      "session-command", "Typed /status, and it is still in the session's input box: press Return there", "s1", { line: "/status", route: "tmux" },
    ]]);
  });

  test("nothing is typed into an open dialog, and the line goes back to the draft, answered before the reason is said", async () => {
    // The spoken reason never finishes: the refusal is answered all the same.
    const h = harness({ window: () => ({ sessionId: "s1", status: "waiting" }) as SessionInfo, holdSpeech: true });
    expect(await h.voice.handle(inject("/compact"))).toEqual({ delivered: false, reason: "session-awaiting-answer" });
    await Bun.sleep(0);
    expect(h.said).toHaveLength(1);
    expect(h.commands).toEqual([]);
    expect(h.keys).toEqual([]);
    expect(h.clipboard).toEqual([]);
    expect(getLiveState().dictated).toEqual({ text: "/compact", id: expect.any(Number), sessionId: "s1" });
    expect(h.errors).toEqual([[
      "session-command", "Did not type /compact into the session: a dialog is open in it, and Return would answer it", "s1",
      { line: "/compact", code: "session-awaiting-answer" },
    ]]);
  });

  test("nor into a terminal the session has left", async () => {
    const stopped: DeadTarget = { reason: "session-stopped", detail: "pid 10231 is `claude attach 5e5e5e13`, and the job is gone" };
    const h = harness({ deadTarget: async () => stopped });
    expect(await h.voice.handle(inject("/compact", { pid: 10231 }))).toEqual({ delivered: false, reason: "session-stopped" });
    expect(h.commands).toEqual([]);
    expect(getLiveState().dictated).toEqual({ text: "/compact", id: expect.any(Number), sessionId: "s1" });
  });

  test("an answer to a permission whose summary starts with a slash is an answer, never a command", async () => {
    const h = harness();
    expect(await h.voice.handle(inject("/compact", { approve: { kind: "once", id: "tool:gone" } })))
      .toEqual({ delivered: false, reason: "that permission is no longer waiting" });
    expect(h.commands).toEqual([]);
    expect(h.texts).toEqual([]);
  });

  test("a path is a message, as before", async () => {
    const h = harness();
    expect(await h.voice.handle(inject("/Users/you/shot.png what is this?"))).toBe(true);
    expect(h.commands).toEqual([]);
    expect(h.texts).toEqual(["/Users/you/shot.png what is this?"]);
  });
});

// 2026-11-29: what is said to the chief of staff is filed as the user's own words (chief-inbox.ts), so everything conch
// types there is kept as whose it was, and a prompt of those words is his only when the sender was him.
describe("what conch types into the chief is his only when he sent it", () => {
  /** The ledger the daemon keeps of the loop's typing, and what a prompt of those words would then be. */
  function ledger() {
    let inbox: ChiefInbox = { v: 1, items: [] };
    return {
      typed: ((_sessionId, words, origin, unconfirmed) => { inbox = noteSend(inbox, words, origin, 1_000, unconfirmed); }) as NonNullable<VoiceLoopDeps["typed"]>,
      filed: (words: string) => {
        const verdict = captureVerdict({ text: words, at: 2_000, sends: inbox.sends ?? [] });
        return verdict.file ? verdict.source : false;
      },
    };
  }

  test("a composer's send is; a team's task, another session's message, and a send nobody named are not", async () => {
    const kept = ledger();
    const h = harness({ typed: kept.typed });
    await h.voice.handle(inject("make the hero bigger", { sendOrigin: "phone-composer" }));
    await h.voice.handle(inject("New task for the team (t1): ship it", { sendOrigin: "team" }));
    await h.voice.handle(inject("carry on"));
    await h.voice.handle(inject("do this now", { peer: true }));
    expect(["make the hero bigger", "New task for the team (t1): ship it", "carry on", "do this now"].map(kept.filed)).toEqual(["phone", false, false, false]);
  });

  test("what the mic heard is his voice; forgery: what it heard in a window an agent's wake opened is not", async () => {
    for (const [origin, filed] of [["user", "voice"], ["agent", false]] as const) {
      const kept = ledger();
      const h = harness({ heard: [["ship it"]], typed: kept.typed });
      const run = h.voice.handle(wake({ origin }));
      await waitFor("the mic", () => h.sessions.length > 0);
      h.voice.stop("spacebar");
      await run;
      expect(h.texts, origin).toEqual(["ship it"]);
      expect(kept.filed("ship it"), origin).toBe(filed);
    }
  });

  test("what he said to do instead at a permission prompt is judged as any transcript is: not filed when conch couldn't tell what else played", async () => {
    const path = pendingBash();
    try {
      const kept = ledger();
      const h = harness({ heard: [["no, use main instead"]], typed: kept.typed, otherOutput: () => null });
      await h.voice.handle(accepted(h, permission(path)));
      expect(h.texts).toEqual(["use main instead"]);
      expect(kept.filed("use main instead")).toBe(false);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });
});

describe("another session's message (`conch message`), delivered without touching the user's", () => {
  // 2026-11-12: an agent's message goes in by the path his sends take, and none of what that path does with HIS words.
  const peer = (text: string, over: Partial<TurnEvent> = {}) => inject(text, { peer: true, ...over });

  test("a dialog open refuses it, and nothing is typed, said, or filed as his send", async () => {
    const h = harness({ window: () => ({ sessionId: "s1", status: "waiting" }) as SessionInfo });
    expect(await h.voice.handle(peer("words"))).toEqual({ delivered: false, reason: "session-awaiting-answer" });
    expect(h.texts).toEqual([]);
    expect(h.said).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  test("its words are never the answer to a question on screen", async () => {
    const path = transcript(
      user({ type: "text", text: "ask me" }),
      assistant({ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input: { questions: [{ header: "Alpha", question: "Pick?", options: [{ label: "A1" }, { label: "A2" }] }] } }),
    );
    try {
      const h = harness({ key: () => { appendFileSync(path, JSON.stringify(user({ type: "text", text: "A1" })) + "\n"); return { via: "tmux" }; } });
      await h.voice.handle(peer("A1", { transcriptPath: path }));
      expect(h.answered).toEqual([]);
      expect(h.texts).toEqual(["A1"]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("it never falls back to his clipboard, and says whether a window may be raised", async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const h = harness({
      terminal: {
        injectText: async (_cfg, _pid, _text, _before, options) => {
          seen.push(options as Record<string, unknown> | undefined);
          return { via: "none", failed: true, reason: "would-take-focus" };
        },
        injectKey: async () => ({ via: "tmux" }),
        injectKeys: async () => ({ via: "tmux" }),
        injectProviderCommand: async () => ({ kind: "delivered", via: "tmux" }),
        toClipboard: async () => { throw new Error("an agent's words never go on the clipboard"); },
      },
    });
    expect(await h.voice.handle(peer("words"))).toEqual({ delivered: false, reason: "would-take-focus" });
    expect(seen[0]).toMatchObject({ clipboardFallback: false });
    expect(typeof seen[0]?.raiseWindow).toBe("boolean");
    expect(h.said).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  test("the user's own send keeps every one of those", async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const h = harness({
      terminal: {
        injectText: async (_cfg, _pid, _text, _before, options) => {
          seen.push(options as Record<string, unknown> | undefined);
          return { via: "none", failed: true, reason: "window-not-focusable" };
        },
        injectKey: async () => ({ via: "tmux" }),
        injectKeys: async () => ({ via: "tmux" }),
        injectProviderCommand: async () => ({ kind: "delivered", via: "tmux" }),
        toClipboard: async () => {},
      },
    });
    expect(await h.voice.handle(inject("words"))).toMatchObject({ delivered: false });
    expect(seen[0]?.clipboardFallback).toBeUndefined();
    expect(seen[0]?.raiseWindow).toBeUndefined();
    expect(h.said.length).toBeGreaterThan(0);
  });

  // 2026-12-03: a parked or windowless background job had nothing to type into, and every message to one was refused.
  test("a background job is brought up for it first; one that can't be is the sender's to hear of, with nothing said or drafted", async () => {
    const asked: Array<{ windowless?: boolean } | undefined> = [];
    const h = harness({ bringBackParked: async (event, options) => { asked.push(options); return { ...event, pid: 42934 }; } });
    expect(await h.voice.handle(peer("framed words", { pid: 0 }))).toBe(true);
    expect(asked).toEqual([{ windowless: true }]);
    expect(h.textPids).toEqual([42934]);
    const down = harness({ bringBackParked: async () => { throw new Error("it didn't come back within 60 seconds"); } });
    expect(await down.voice.handle(peer("framed words", { pid: 0 }))).toEqual({ delivered: false, reason: "parked-unreachable" });
    expect(down.texts).toEqual([]);
    expect(down.said).toEqual([]);
    expect(getLiveState().dictated?.text).not.toBe("framed words");
  });

  test("a Codex app thread gets it by the app's own route", async () => {
    const received: Parameters<NonNullable<VoiceLoopDeps["hostedSend"]>>[0][] = [];
    const h = harness({
      window: () => ({ sessionId: "s1", agentSessionId: "thread-1", backend: "codex", pid: 0, codexHome: "/fake/profile", messageRoute: "codex-app", noTerminal: "hosted", status: "idle" }) as SessionInfo,
      hostedSend: async (input) => { received.push(input); return { delivered: true, mode: "started", turnId: "t" }; },
    });
    expect(await h.voice.handle(peer("framed words"))).toBe(true);
    expect(received[0]).toMatchObject({ threadId: "thread-1", text: "framed words" });
    expect(h.texts).toEqual([]);
  });
});

describe("the chief of staff's route of an item (chief-route.ts), delivered as framed", () => {
  const frame = '<from-user-1a2b3c4d item="i-1" via="conch chief of staff">\nA1\n</from-user-1a2b3c4d>\n\nconch\'s note on the item';

  test("typed exactly as framed, said to be the route's, and never matched to the option on screen it names", async () => {
    const path = transcript(
      user({ type: "text", text: "ask me" }),
      assistant({ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input: { questions: [{ header: "Alpha", question: "Pick?", options: [{ label: "A1" }, { label: "A2" }] }] } }),
    );
    try {
      const origins: string[] = [];
      const h = harness({
        typed: (_sessionId, words, origin) => void origins.push(`${origin}:${words}`),
        key: () => { appendFileSync(path, JSON.stringify(user({ type: "text", text: frame })) + "\n"); return { via: "tmux" }; },
      });
      expect(await h.voice.handle(inject(frame, { sendOrigin: "route", transcriptPath: path }))).toBe(true);
      expect(h.answered).toEqual([]);
      expect(h.texts).toEqual([frame]);
      expect(origins).toEqual([`route:${frame}`]);
      expect(h.said).toEqual([]);
    } finally { rmSync(join(path, ".."), { recursive: true, force: true }); }
  });

  test("a throw on its way is the chief's to hear of, and puts nothing in a draft or on record", async () => {
    const h = harness({ window: () => { throw new Error("the registry went away"); } });
    expect(await h.voice.handle(inject(frame, { sendOrigin: "route" }))).toEqual({ delivered: false, reason: "delivery-threw", uncertain: true });
    expect(getLiveState().dictated?.text).not.toBe(frame);
    expect(h.errors).toEqual([]);
    expect(h.said).toEqual([]);
  });

  test("a chief notice takes the quiet path with conch as its sender", async () => {
    const origins: string[] = [];
    const h = harness({ typed: (_sessionId, _words, origin) => void origins.push(origin) });
    expect(await h.voice.handle(inject("conch inbox: i-1 done.", { sendOrigin: "conch", chiefNotice: true }))).toBe(true);
    expect(h.texts).toEqual(["conch inbox: i-1 done."]);
    expect(origins).toEqual(["conch"]);
    expect(h.said).toEqual([]);
    const busy = harness({ chiefNoticeReady: () => false });
    expect(await busy.voice.handle(inject("conch inbox: i-1 done.", { sendOrigin: "conch", chiefNotice: true }))).toEqual({ delivered: false, reason: "session-awaiting-answer" });
    expect(busy.texts).toEqual([]);
  });
});

/**
 * An agent's `conch agent close` of a session it started (daemon.ts `agentSessions`, then `voice.closeWorker`). The
 * worker's last reply was for that agent, which has read it, so conch says nothing more of it; what it published is
 * still filed.
 */
describe("a worker an agent closed", () => {
  const worker = { sessionId: "worker", label: "Worker" };
  const workerTurn = (over: Partial<TurnEvent> = {}): TurnEvent =>
    turnEnd({ sessionId: "worker", label: "Worker", announce: "Worker: fixed it.", ...over });
  const drained = (h: Harness) => waitFor("the queue to drain", () => !h.queue.busy() && h.queue.pending.length === 0);
  const line = (announce: string, askedBy?: string): TurnEvent =>
    ({ type: "speak", sessionId: "", label: "", announce, origin: askedBy ? "agent" : "user", ...(askedBy ? { askedBy } : {}) });
  /** Its explicit speak played as the daemon's `handleControl` plays one. */
  const speaking = (options: Options = {}): Harness => {
    let h!: Harness;
    h = harness({ ...options, control: (event) => h.voice.speak(h.cfg, event.announce, event.label, true, event.sessionId, event.askedBy) });
    return h;
  };

  // Review, 2026-12-02: the close took the worker's queued reply out before the loop filed its `conch:review`, which a
  // person's dismiss still files.
  test("a reply of its that reaches the queue after the close is filed, and nothing of it is said, held or listened for", async () => {
    const h = harness();
    const gate = deferred();
    const busy = h.queue.exclusive(() => gate.promise);
    const review = { summary: "the stale-id fix" };
    h.voice.closeWorker(worker);
    void h.queue.submit(accepted(h, workerTurn({ eventAt: 1_000, review })));
    gate.resolve();
    await busy;
    await drained(h);
    expect(h.ledger.sessionStates.get("worker")?.review).toEqual(filedAs("worker", { ...review, at: 1_000 }));
    expect(h.said).toEqual([]);
    expect(h.sessions).toEqual([]);
    expect([...h.ledger.pending.keys(), ...h.ledger.sessionHeldTurns.keys(), ...h.ledger.dismissedHeldTurns.keys()]).toEqual([]);
  });

  // Second review, 2026-12-02: a Claude worker's registry file goes with its process, so when the queue reached its
  // reply the session read as gone and was forgotten before the reply was filed.
  test("its queued reply's deliverable is filed before its process ends, though by the queue's turn it is gone", async () => {
    let ended = false;
    const h = harness({ sessionGone: async (sessionId) => ended && sessionId === "worker" });
    const gate = deferred();
    const busy = h.queue.exclusive(() => gate.promise);
    const review = { summary: "the stale-id fix" };
    void h.queue.submit(accepted(h, workerTurn({ eventAt: 1_000, review })));
    // The close, as the daemon makes it: filed while listed, then the process ends, then the row goes.
    await h.voice.fileQueuedReplies("worker");
    ended = true;
    h.voice.closeWorker(worker);
    gate.resolve();
    await busy;
    await drained(h);
    expect(h.ledger.sessionStates.get("worker")?.review).toEqual(filedAs("worker", { ...review, at: 1_000 }));
    expect(h.said).toEqual([]);
  });

  test("its reply being read stops there, opens no mic, and is not kept to replay", async () => {
    const h = harness({ holdSpeech: true });
    void h.queue.submit(accepted(h, workerTurn()));
    await waitFor("the reply", () => h.said.length === 1);
    h.voice.closeWorker(worker);
    await drained(h);
    expect(h.playing.get("Worker: fixed it.")?.cancelled).toBe(true);
    expect(h.sessions).toEqual([]);
    expect([...h.ledger.pending.keys(), ...h.ledger.sessionHeldTurns.keys(), ...h.ledger.dismissedHeldTurns.keys()]).toEqual([]);
  });

  test("what was held of it, in manual mode, its own quiet or its dismissed row, is dropped; another session's stays", () => {
    const h = harness();
    const other = turnEnd({ sessionId: "other", label: "Other", announce: "Other: done." });
    for (const held of [h.ledger.pending, h.ledger.sessionHeldTurns, h.ledger.dismissedHeldTurns]) {
      held.set("worker", workerTurn());
      held.set("other", other);
    }
    h.voice.closeWorker(worker);
    expect([[...h.ledger.pending.keys()], [...h.ledger.sessionHeldTurns.keys()], [...h.ledger.dismissedHeldTurns.keys()]])
      .toEqual([["other"], ["other"], ["other"]]);
  });

  // Review, 2026-12-02: a worker's `conch agent speak` never becomes the current turn, so its close left it talking.
  test("a line it asked for stops, playing or queued; yours and another session's still play", async () => {
    const h = speaking({ holdSpeech: true });
    void h.queue.submit(line("on it", "worker"));
    await waitFor("the worker's line", () => h.said.length === 1);
    void h.queue.submit(line("and one more thing", "worker"));
    void h.queue.submit(line("the line you asked for"));
    void h.queue.submit(line("the lead's line", "lead"));
    h.voice.closeWorker(worker);
    for (const count of [2, 3]) {
      await waitFor("the next line", () => h.said.length === count);
      h.playing.get(h.said.at(-1)!)!.finish();
    }
    await drained(h);
    expect([...h.said].sort()).toEqual(["on it", "the lead's line", "the line you asked for"]);
    expect(Object.fromEntries([...h.playing].map(([text, { cancelled }]) => [text, cancelled])))
      .toEqual({ "on it": true, "the line you asked for": false, "the lead's line": false });
  });

  // Second review, 2026-12-02: a Claude worker's registry file goes with its process, and the next registry pass let go
  // of its id while its line still waited behind another session's reply, so the line played.
  test("a line it asked for, still queued when the registry pass lets its id go, never plays", async () => {
    const h = speaking();
    const gate = deferred();
    const busy = h.queue.exclusive(() => gate.promise);
    void h.queue.submit(line("and one more thing", "worker"));
    h.voice.closeWorker(worker);
    h.registryPass([]);
    expect(h.ledger.agentClosedSessionIds.has("worker")).toBe(false);
    gate.resolve();
    await busy;
    await drained(h);
    expect(h.said).toEqual([]);
  });
});
