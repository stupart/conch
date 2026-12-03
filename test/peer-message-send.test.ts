import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallerBinding } from "../src/caller-session.ts";
import { appServerNoTerminal } from "../src/codex-threads.ts";
import { createControlServer, validateSocketTurnEvent, type ControlServer } from "../src/control-server.ts";
import type { TurnEvent } from "../src/hook.ts";
import { forwardToDaemonSocket, isMacAppOnlyRequest } from "../src/phone-bridge.ts";
import {
  createPeerMessenger,
  decodePeerMessageRequest,
  fileJournal,
  memoryJournal,
  placePeerCaller,
  resolvePeerTarget,
  type PeerJournal,
  type PeerMessageReply,
  type PeerMessageRequest,
  type PeerMessageSession,
  type PeerMessengerDeps,
} from "../src/peer-message-send.ts";
import { receivedPeerMessage } from "../src/peer-messages.ts";
import type { SessionInfo } from "../src/sessions.ts";

// `conch agent message` (2026-11-12; first-class 2026-12-03): one session's message to another, Codex included.
const sessions: PeerMessageSession[] = [
  { sessionId: "s-harbor", label: "harbor", name: "harbor", cwd: "/Users/example/harbor", pid: 4242, status: "waiting" },
  { sessionId: "s-lantern", label: "lantern", cwd: "/Users/example/lamp", pid: 5151, status: "waiting" },
  { sessionId: "s-tide-1", label: "tidepool", cwd: "/Users/example/tide", pid: 6161 },
  { sessionId: "s-tide-2", label: "tidepool", cwd: "/Users/example/tide", pid: 6262 },
  { sessionId: "s-reef", label: "reef", pid: 7171 },
  { sessionId: "s-kelp", label: "kelp", pid: 8181 },
  { sessionId: "agent-a0123456789abcdef", label: "Flaky test hunt", parentSessionId: "s-harbor" },
  { sessionId: "t-closed", label: "old thread", unreachable: "closed: no Codex process has this thread open" },
];
const verified = (sessionId: string): CallerBinding => ({ status: "verified", session: { sessionId } as SessionInfo });

type Over = Partial<PeerMessengerDeps> & { outcomes?: unknown[]; journal?: PeerJournal };

/** A messenger over the sessions above: who asks is the "pid" given as a session id, and each try takes the next outcome. */
function post(over: Over = {}) {
  const delivered: TurnEvent[] = [];
  const logs: string[] = [];
  const outcomes = [...(over.outcomes ?? [])];
  const state = { clock: 1_800_000_000_000, ids: 0 };
  const journal = over.journal ?? memoryJournal();
  const messenger = createPeerMessenger({
    caller: async (_pid, claimed) => verified(claimed ?? "s-harbor"),
    sessions: () => sessions,
    deliver: async (event) => {
      const outcome = outcomes.length > 1 ? outcomes.shift() : outcomes[0] ?? true;
      if (outcome === true) delivered.push(event);
      return outcome;
    },
    autoSubmit: () => true,
    log: (line) => void logs.push(line),
    now: () => state.clock,
    newId: () => `0000000000${String(++state.ids).padStart(2, "0")}`,
    sleep: async (ms) => { state.clock += ms; await Bun.sleep(1); },
    ...over,
    journal,
  });
  /** A request from the session `as` (the stand-in caller reads its claim). */
  const ask = (request: Partial<PeerMessageRequest> & { as?: string }): Promise<PeerMessageReply> => {
    const { as = "s-harbor", ...rest } = request;
    return messenger.handle({ kind: "peer-message", action: "send", text: "Is port 5173 free?", ...rest, caller: as } as PeerMessageRequest, 1234);
  };
  /** The daemon's timer, `ms` later; what it starts is let run. */
  const tick = async (ms: number) => {
    state.clock += ms;
    messenger.tick();
    await Bun.sleep(2);
  };
  return { messenger, ask, delivered, logs, journal, tick };
}

const outcome = (reply: PeerMessageReply) => (reply.kind === "peer-message-refused" ? reply.code : reply.kind === "peer-message-sent" ? reply.state : reply.kind);
const until = async (what: () => boolean) => { for (let i = 0; i < 200 && !what(); i += 1) await Bun.sleep(1); };

describe("who a message may go to", () => {
  test("a session named exactly: its id, its label, its registry name, its folder", () => {
    for (const name of ["s-lantern", "LANTERN", "lamp"]) {
      expect(resolvePeerTarget(name, sessions)).toEqual({ session: sessions[1]! });
    }
    expect(resolvePeerTarget("harbor", sessions)).toEqual({ session: sessions[0]! });
  });

  test("never one of two, and never part of a name", () => {
    expect(resolvePeerTarget("tidepool", sessions)).toMatchObject({ code: "ambiguous" });
    expect((resolvePeerTarget("tidepool", sessions) as { error: string }).error).toContain("s-tide-1 (\"tidepool\")");
    expect(resolvePeerTarget("lant", sessions)).toMatchObject({ code: "partial-name" });
    const none = resolvePeerTarget("nowhere", sessions) as { code: string; error: string };
    expect(none.code).toBe("no-such-session");
    expect(none.error).toContain("\"harbor\", \"lantern\"");
    expect(none.error).not.toContain("Flaky test hunt");
  });
});

/**
 * Who is sending is found from the process on the connection, never taken from the request: a Claude Code session and
 * a Codex TUI are their processes' ancestors; a Codex app-server's thread is the one its client names, among the threads
 * that app-server hosts.
 */
describe("every pairing, placed by its own process", () => {
  const infos: SessionInfo[] = [
    { sessionId: "claude-a", pid: 100, backend: "claude" },
    { sessionId: "codex-b", pid: 200, backend: "codex" },
    { sessionId: "t-c", pid: 0, backend: "codex", noTerminal: appServerNoTerminal(300), messageRoute: "codex-app" },
    { sessionId: "claude-d", pid: 400, backend: "claude" },
  ];
  // A shell under each session, a conch CLI under it; an MCP server under Codex's app-server; a process under none.
  const parents = new Map([[101, 100], [102, 101], [201, 200], [202, 201], [301, 300], [401, 400], [402, 401], [501, 1]]);
  const place = (pid: number | null, claimed?: string) =>
    placePeerCaller(pid, claimed, { infos, claudeDir: "/virtual/claude", parents: async () => parents, read: async () => { throw new Error("no registry file"); } });
  const placed = async (pid: number | null, claimed?: string) => {
    const binding = await place(pid, claimed);
    return binding.status === "verified" ? binding.session.sessionId : "unverified";
  };

  test("Claude to Codex, Codex to Claude, Codex to Codex and Claude to Claude each deliver, from the session that sent it", async () => {
    const live: PeerMessageSession[] = infos.map((info) => ({ sessionId: info.sessionId, label: info.sessionId, ...(info.pid ? { pid: info.pid } : {}) }));
    const delivered: TurnEvent[] = [];
    const messenger = createPeerMessenger({
      caller: (pid, claimed) => place(pid, claimed), sessions: () => live, autoSubmit: () => true, journal: memoryJournal(), log: () => {},
      deliver: async (event) => { delivered.push(event); return true; },
    });
    const pairs: Array<[number, string | undefined, string, string]> = [
      [102, undefined, "codex-b", "claude-a"], // Claude Code to a Codex TUI
      [202, undefined, "claude-d", "codex-b"], // a Codex TUI to Claude Code
      [301, "t-c", "codex-b", "t-c"], // a Codex app thread, through its MCP server, to a Codex TUI
      [402, undefined, "claude-a", "claude-d"], // Claude Code to Claude Code
    ];
    for (const [pid, claimed, to] of pairs) {
      const reply = await messenger.handle({ kind: "peer-message", action: "send", to, text: "hello", ...(claimed ? { caller: claimed } : {}) }, pid);
      expect(outcome(reply)).toBe("delivered");
    }
    expect(delivered.map((event) => [event.sessionId, receivedPeerMessage(event.announce)?.peer.session])).toEqual([
      ["codex-b", "claude-a"], ["claude-d", "codex-b"], ["codex-b", "t-c"], ["claude-a", "claude-d"],
    ]);
  });

  test("a process conch can't place, an app-server thread it can't name, and a claim its tree contradicts are no one", async () => {
    expect(await placed(501)).toBe("unverified");
    expect(await placed(null)).toBe("unverified");
    expect(await placed(301)).toBe("unverified");
    expect(await placed(301, "t-elsewhere")).toBe("unverified");
    expect(await placed(102, "codex-b")).toBe("unverified");
    expect(await placePeerCaller(102, undefined, { infos, claudeDir: "/c", parents: async () => parents, proofUnavailable: "the kernel didn't answer" }))
      .toEqual({ status: "unverified", reason: "the kernel didn't answer" });
  });
});

describe("a message, sent", () => {
  test("framed with who it is from and how to answer, delivered as conch's own peer inject, kept without its words", async () => {
    const p = post();
    expect(await p.ask({ to: "lantern" })).toEqual({ kind: "peer-message-sent", msgId: "000000000001", session: "s-lantern", label: "lantern", state: "delivered" });
    const event = p.delivered[0]!;
    expect(event).toMatchObject({ type: "inject", sessionId: "s-lantern", label: "lantern", peer: true });
    expect(receivedPeerMessage(event.announce)).toEqual({
      body: "Is port 5173 free?",
      peer: { direction: "received", name: "harbor", via: "conch", session: "s-harbor", msgId: "000000000001" },
    });
    expect(event.announce).toContain("conch agent message --reply 000000000001");
    expect(p.journal.find("000000000001")).toMatchObject({ from: "s-harbor", to: "s-lantern", chars: 18, state: "delivered" });
    // Who to whom, never the words.
    expect(JSON.stringify(p.journal.all())).not.toContain("5173");
    expect(p.logs.join("\n")).not.toContain("5173");
  });

  test("a sender conch can't place, itself, a subagent, a thread nothing holds open, auto-submit off: refused, and nothing typed", async () => {
    const unplaced = post({ caller: async () => ({ status: "unverified", reason: "no live session conch knows started pid 1234" }) });
    expect(outcome(await unplaced.ask({ to: "lantern" }))).toBe("unverified-caller");
    const stranger = post();
    expect(outcome(await stranger.ask({ to: "lantern", as: "s-unknown" }))).toBe("unverified-caller");
    expect(outcome(await stranger.ask({ to: "harbor" }))).toBe("self");
    expect(outcome(await stranger.ask({ to: "agent-a0123456789abcdef" }))).toBe("not-addressable");
    expect(outcome(await stranger.ask({ to: "old thread" }))).toBe("not-addressable");
    expect(outcome(await stranger.ask({ to: "tidepool" }))).toBe("ambiguous");
    const off = post({ autoSubmit: () => false });
    expect(outcome(await off.ask({ to: "lantern" }))).toBe("auto-submit-off");
    expect([...unplaced.delivered, ...stranger.delivered, ...off.delivered]).toEqual([]);
  });

  test("past 4,000 characters the rest is left for --show, which its receiver reads whole", async () => {
    const p = post();
    const long = `${"word ".repeat(1_100)}the end`;
    await p.ask({ to: "lantern", text: long });
    const typed = receivedPeerMessage(p.delivered[0]!.announce)!.body;
    expect(typed.length).toBeLessThan(4_200);
    expect(typed).toContain("conch agent message --show 000000000001");
    const shown = await p.messenger.handle({ kind: "peer-message", action: "show", msgId: "000000000001", caller: "s-lantern" }, 1);
    expect(shown).toMatchObject({ kind: "peer-message-shown", message: { text: long, from: "s-harbor" } });
    expect(outcome(await p.messenger.handle({ kind: "peer-message", action: "show", msgId: "000000000001", caller: "s-reef" }, 1))).toBe("not-yours");
  });
});

describe("held, not refused, while the receiver can't take it", () => {
  test("a dialog open: the sender hears waiting; conch types it in once it can, in order, and the sender sees delivered", async () => {
    const p = post({ outcomes: [{ delivered: false, reason: "session-awaiting-permission" }, { delivered: false, reason: "session-awaiting-permission" }, true] });
    const first = await p.ask({ to: "lantern", text: "first" });
    expect(first).toMatchObject({ state: "waiting", why: "\"lantern\" has a permission prompt open, which keys typed now would answer", until: 1_800_000_000_000 + 30 * 60_000 });
    // A second message to it waits its turn behind the first.
    expect(outcome(await p.ask({ to: "lantern", text: "second" }))).toBe("waiting");
    const listed = await p.ask({ action: "list" } as Partial<PeerMessageRequest>);
    expect(listed.kind === "peer-messages" && listed.sent.map((one) => one.state)).toEqual(["waiting", "waiting"]);
    // Tried again after 15 s, 30 s, then every minute: here the second message's own try was the head's second.
    await p.tick(20_000);
    expect(p.delivered).toEqual([]);
    await p.tick(15_000);
    await until(() => p.delivered.length === 2);
    expect(p.delivered.map((event) => receivedPeerMessage(event.announce)?.body)).toEqual(["first", "second"]);
    const after = await p.ask({ action: "list" } as Partial<PeerMessageRequest>);
    expect(after.kind === "peer-messages" && after.sent.map((one) => one.state)).toEqual(["delivered", "delivered"]);
  });

  test("never typed in within 30 minutes, it expires, and the sender is told on its next command, once", async () => {
    const p = post({ outcomes: [{ delivered: false, reason: "would-take-focus" }] });
    await p.ask({ to: "lantern" });
    for (let minute = 1; minute <= 30; minute += 1) await p.tick(60_000);
    const listed = await p.ask({ action: "list" } as Partial<PeerMessageRequest>);
    expect(listed.kind === "peer-messages" && listed.sent[0]?.state).toBe("expired");
    expect(listed.kind === "peer-messages" && listed.notices?.length).toBe(1);
    const again = await p.ask({ action: "list" } as Partial<PeerMessageRequest>);
    expect(again.kind === "peer-messages" && again.notices).toBeUndefined();
  });

  test("one still held when conch restarts is lost, and said to be", async () => {
    const journal = memoryJournal();
    await post({ journal, outcomes: [{ delivered: false, reason: "session-awaiting-answer" }] }).ask({ to: "lantern" });
    const restarted = post({ journal });
    const listed = await restarted.ask({ action: "list" } as Partial<PeerMessageRequest>);
    expect(listed.kind === "peer-messages" && listed.sent[0]).toMatchObject({ msgId: "000000000001", state: "expired", why: expect.stringContaining("conch restarted") });
    await restarted.tick(60_000);
    expect(restarted.delivered).toEqual([]);
  });

  test("typed in but not seen to go in, it is never typed again", async () => {
    const p = post({ outcomes: [{ delivered: false, reason: "delivery-unconfirmed", uncertain: true }, true] });
    expect(outcome(await p.ask({ to: "lantern" }))).toBe("uncertain");
    await p.tick(120_000);
    expect(p.delivered).toEqual([]);
  });

  test("read by its receiver with --show while held, it isn't typed in as well", async () => {
    const p = post({ outcomes: [{ delivered: false, reason: "session-awaiting-answer" }, true] });
    await p.ask({ to: "lantern" });
    const pending = await p.ask({ action: "list", as: "s-lantern" } as Partial<PeerMessageRequest>);
    expect(pending.kind === "peer-messages" && pending.received.map((one) => [one.msgId, one.state])).toEqual([["000000000001", "waiting"]]);
    await p.messenger.handle({ kind: "peer-message", action: "show", msgId: "000000000001", caller: "s-lantern" }, 1);
    await p.tick(60_000);
    expect(p.delivered).toEqual([]);
  });
});

describe("answers", () => {
  test("a reply goes to whoever sent the message it names, and marks it answered; one between two others is refused", async () => {
    const p = post();
    await p.ask({ to: "lantern" });
    expect(await p.ask({ replyTo: "000000000001", text: "Free.", as: "s-lantern" })).toMatchObject({ state: "delivered", session: "s-harbor" });
    expect(receivedPeerMessage(p.delivered[1]!.announce)?.peer).toMatchObject({ name: "lantern", replyTo: "000000000001" });
    const listed = await p.ask({ action: "list" } as Partial<PeerMessageRequest>);
    expect(listed.kind === "peer-messages" && listed.sent[0]).toMatchObject({ state: "answered", answeredBy: "000000000002" });
    expect(outcome(await p.ask({ replyTo: "000000000001", as: "s-reef" }))).toBe("not-yours");
    expect(outcome(await p.ask({ to: "harbor", replyTo: "000000000001", as: "s-reef" }))).toBe("not-yours");
    expect(outcome(await p.ask({ replyTo: "ffffffffffff" }))).toBe("unknown-message");
  });

  test("--wait returns the reply, which goes to the wait and not into the sender's prompt as well", async () => {
    const p = post();
    const asking = p.ask({ to: "lantern", wait: 30 });
    await until(() => p.delivered.length === 1);
    await p.ask({ replyTo: "000000000001", text: "Free, and 5174 too.", as: "s-lantern" });
    expect(await asking).toMatchObject({ state: "delivered", waited: { answered: { msgId: "000000000002", text: "Free, and 5174 too." } } });
    expect(p.delivered.map((event) => event.sessionId)).toEqual(["s-lantern"]);
  });

  test("--wait gives a receiver's turn that ended without a reply, or says none came", async () => {
    let reads = 0;
    const ended = post({ replyTail: async () => (++reads === 1 ? { cursor: "c0", text: "earlier", midTurn: false } : { cursor: "c1", text: "Two nits.", midTurn: false }) });
    expect(await ended.ask({ to: "lantern", wait: 30 })).toMatchObject({ waited: { turnEnded: "Two nits." } });
    const quiet = post({ replyTail: async () => ({ cursor: "c0", text: "earlier", midTurn: false }) });
    expect(await quiet.ask({ to: "lantern", wait: 5 })).toMatchObject({ waited: { timedOut: 5 } });
  });

  test("--wait doesn't take a receiver still at work for done: what it said before a tool call isn't its turn's end", async () => {
    // 2026-12-03, a live trial: a Codex worker said "I'll send the reply", and the wait gave up four seconds before its reply.
    // Waiting when the message lands, at work from then on: its turn has begun and not ended.
    let reads = 0;
    const p = post({
      sessions: () => [sessions[0]!, { ...sessions[1]!, status: reads === 0 ? "waiting" as const : "working" as const }],
      replyTail: async () => (++reads === 1 ? { cursor: "c0", text: "earlier", midTurn: false } : { cursor: "c1", text: "I'll send the reply.", midTurn: false }),
    });
    expect(await p.ask({ to: "lantern", wait: 30 })).toMatchObject({ waited: { timedOut: 30 } });
  });
});

describe("limits", () => {
  test("12 to one session in ten minutes, then a cool-down; 40 from one sender in all", async () => {
    const p = post();
    for (let index = 0; index < 12; index += 1) expect(outcome(await p.ask({ to: "lantern" }))).toBe("delivered");
    const stopped = await p.ask({ to: "lantern" });
    expect(stopped).toMatchObject({ kind: "peer-message-refused", code: "rate-limited" });
    for (const to of ["reef", "kelp"]) for (let index = 0; index < 12; index += 1) await p.ask({ to });
    for (let index = 0; index < 4; index += 1) expect(outcome(await p.ask({ to: "s-tide-1" }))).toBe("delivered");
    expect(outcome(await p.ask({ to: "s-tide-2" }))).toBe("rate-limited");
    expect(p.delivered).toHaveLength(40);
    // Another sender is untouched; this one sends again after the cool-down.
    expect(outcome(await p.ask({ to: "lantern", as: "s-reef" }))).toBe("delivered");
    await p.tick(10 * 60_000 + 1);
    expect(outcome(await p.ask({ to: "s-tide-2" }))).toBe("delivered");
  });

  test("two agents answering each other forever stop at the pair's limit each way", async () => {
    const p = post();
    await p.ask({ to: "lantern", text: "hi" });
    let last = "000000000001";
    let sent = 1;
    for (let turn = 0; turn < 40; turn += 1) {
      const reply = await p.ask({ replyTo: last, text: "thanks!", as: turn % 2 ? "s-harbor" : "s-lantern" });
      if (reply.kind !== "peer-message-sent") break;
      last = reply.msgId;
      sent += 1;
    }
    expect(sent).toBe(24);
  });
});

describe("the request, as the control server reads it", () => {
  test("well formed, or said what is wrong; a client's pid is never what places it", () => {
    expect(decodePeerMessageRequest({ kind: "inject" })).toBeNull();
    expect(decodePeerMessageRequest({ kind: "peer-message", text: "hi" })).toEqual({ error: "name the session to message, or the message to reply to" });
    expect(decodePeerMessageRequest({ kind: "peer-message", to: "x", text: "   " })).toEqual({ error: "the message is empty" });
    expect(decodePeerMessageRequest({ kind: "peer-message", replyTo: "no spaces allowed", text: "hi" })).toEqual({ error: "replyTo is a message id" });
    expect(decodePeerMessageRequest({ kind: "peer-message", to: "x", text: "a".repeat(16_001) })).toMatchObject({ error: expect.stringContaining("the most is 16000") });
    expect(decodePeerMessageRequest({ kind: "peer-message", to: "x", text: "hi", wait: 601 })).toEqual({ error: "wait is 1 to 600 seconds" });
    expect(decodePeerMessageRequest({ kind: "peer-message", action: "show", msgId: "a b" })).toEqual({ error: "msgId is a message id" });
    // An older CLI's `callerPid` and `wait: true`, read as they were meant, the pid unread.
    expect(decodePeerMessageRequest({ kind: "peer-message", callerPid: 50, to: " x ", text: "hi", wait: true }))
      .toEqual({ kind: "peer-message", action: "send", to: "x", text: "hi", wait: 120 });
    expect(decodePeerMessageRequest({ kind: "peer-message", action: "list", caller: "s-1" })).toEqual({ kind: "peer-message", action: "list", caller: "s-1" });
  });

  test("a socket's inject can't claim to be one, and a phone can't send one", () => {
    expect(validateSocketTurnEvent({ type: "inject", sessionId: "s", label: "l", announce: "hi", peer: true }))
      .toEqual({ ok: false, err: "peer is set by conch message, never by a client" });
    expect(isMacAppOnlyRequest({ kind: "peer-message", to: "x", text: "hi" })).toBe(true);
  });
});

describe("over the control socket", () => {
  const roots: string[] = [];
  const servers: ControlServer[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  async function serve(peerMessages?: Parameters<typeof createControlServer>[0]["peerMessages"]) {
    const root = mkdtempSync("/tmp/conch-peer-");
    roots.push(root);
    const socketPath = join(root, "control.sock");
    const server = createControlServer({
      socketPath,
      ownerDeviceId: "this-mac",
      log: () => {},
      sessions: { resolve: (value) => value, current: () => ({ published: false }) },
      application: {
        configuration: () => ({ kind: "config-error", error: "stub" }),
        session: () => ({ kind: "session-error", error: "stub" }),
        runtime: () => ({ kind: "app-error-ack" }),
        turn: () => {},
        device: () => ({ kind: "ack" }),
      },
      ...(peerMessages ? { peerMessages } : {}),
    });
    servers.push(server);
    expect(await server.start()).toBe(true);
    return (body: unknown) => forwardToDaemonSocket(socketPath, JSON.stringify(body), 2_000).then((line) => JSON.parse(line));
  }

  test("answered by the messenger, which is told the process that connected, not the pid the request claims", async () => {
    const pids: Array<number | null> = [];
    const request = await serve({ handle: async (message, peerPid) => {
      pids.push(peerPid());
      return createPeerMessenger({
        caller: async () => verified("s-harbor"), sessions: () => sessions, deliver: async () => true,
        autoSubmit: () => true, journal: memoryJournal(), log: () => {}, newId: () => "abcdefabcdef",
      }).handle(message, peerPid());
    } });
    expect(await request({ kind: "peer-message", callerPid: 999, to: "lantern", text: "hi" }))
      .toEqual({ kind: "peer-message-sent", msgId: "abcdefabcdef", session: "s-lantern", label: "lantern", state: "delivered" });
    expect(pids).toEqual([process.pid]);
  });

  test("a malformed request, and a conch without the messenger, say so", async () => {
    const request = await serve();
    expect(await request({ kind: "peer-message", text: "hi" })).toMatchObject({ kind: "peer-message-refused", code: "invalid" });
    expect(await request({ kind: "peer-message", to: "x", text: "hi" })).toMatchObject({ kind: "peer-message-refused", code: "unsupported" });
  });
});

describe("the journal", () => {
  test("who sent which message to whom, and where it got, survives a restart, the latest state counting; never the words", () => {
    const dir = mkdtempSync(join(tmpdir(), "conch-peer-journal-"));
    try {
      const path = join(dir, "peer-messages.jsonl");
      fileJournal(path).add({ msgId: "m1", from: "a", fromLabel: "A", to: "b", toLabel: "B", at: 1, chars: 12, state: "waiting" });
      fileJournal(path).add({ msgId: "m1", from: "a", fromLabel: "A", to: "b", toLabel: "B", at: 1, chars: 12, state: "delivered", deliveredAt: 2 });
      expect(fileJournal(path).find("m1")).toEqual({ msgId: "m1", from: "a", fromLabel: "A", to: "b", toLabel: "B", at: 1, chars: 12, state: "delivered", deliveredAt: 2 });
      expect(fileJournal(path).all()).toHaveLength(1);
      expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
