import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONCH_START_REPLY_MS,
  createMcpToolHandlers,
  defaultMcpDependencies,
  dispatchJsonRpc,
  type McpDependencies,
  type McpToolHandlers,
} from "../src/mcp.ts";
import { applyRuntimeControlMessage, createControlServer, type ControlServer } from "../src/control-server.ts";
import { acceptStarter, dropStarted, EMPTY_STARTED_SESSIONS, recordStarted, type LiveSession } from "../src/agent-close.ts";
import { awaitForkStart, FORK_WAIT_MS } from "../src/session-fork.ts";
import { followStart, LATE_START_WITHIN_MS, startedSessionFor, type PendingStart, type StartFollow } from "../src/session-start-wait.ts";
import { validateControlMessage, validateControlResponse, type ControlResult, type RuntimeControlMessage } from "../src/settings.ts";
import type { ClaudeSessionSignIn } from "../src/claude-session-sign-ins.ts";
import type { SessionInfo } from "../src/sessions.ts";
import { editSidebarGroups, EMPTY_SIDEBAR_GROUPS, joinStartersTeam, type FocusGroupsRequest, type SidebarGroups } from "../src/sidebar-groups.ts";

// 2026-11-10: the user wanted a session that was out of credits to have conch start a Fable agent for him on another
// account. `conch_start` starts a session through the daemon, on a
// sign-in when asked, and answers once conch sees it running; the asking agent then waits on its reply.

const CONFIG = { claudeDir: "/virtual/claude", socketPath: "/virtual/conch.sock", sessionsPath: "/virtual/sessions.json" };
const SIGN_INS: ClaudeSessionSignIn[] = [
  { id: "abc-1", label: "Work Max", addedAt: 1 },
  { id: "def-2", label: "Personal", addedAt: 2 },
];
/** Anything that looks like a token at all: none is ever in conch's list, and none may come out of here. */
const TOKEN_SHAPED = /sk-ant-[A-Za-z0-9_-]{8,}/;
const FOLDER = tmpdir();

type Sent = Parameters<McpDependencies["sendControlMessage"]>[1];
type StartMessage = Extract<RuntimeControlMessage, { kind: "session-start" }>;

function fakes(reply: (message: Sent) => ControlResult, sent: Array<{ message: Sent; timeoutMs?: number }> = [], overrides: Partial<McpDependencies> = {}): McpDependencies {
  return {
    ...defaultMcpDependencies,
    async readSessionsFile() { return null; },
    async registrySnapshot() { return { infos: [], liveIds: new Set<string>(), complete: true }; },
    readSessionSignIns: () => SIGN_INS,
    async sendControlMessage(_socket, message, timeoutMs) {
      sent.push({ message, timeoutMs });
      return reply(message);
    },
    now: () => 1_000_000,
    parentPid: () => 999_999,
    ...overrides,
  };
}

const started = (extra: Record<string, unknown> = {}): ControlResult =>
  ({ ok: true, response: { kind: "session-started", backend: "claude", resumed: false, sessionId: "new-1", label: "Fable · research", ...extra } as never });

async function call(handlers: McpToolHandlers, args: unknown, name = "conch_start") {
  const response = await dispatchJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, handlers);
  const result = response?.result as { content: Array<{ text: string }>; isError?: boolean };
  const text = result.content[0]!.text;
  return { error: result.isError === true, text, json: () => JSON.parse(text) };
}

describe("conch_start: a new session, on the account asked for, answered once it runs", () => {
  test("starts a Claude session on a sign-in named by label, with the model and the task, and says how to wait for its answer", async () => {
    const sent: Array<{ message: Sent; timeoutMs?: number }> = [];
    const handlers = createMcpToolHandlers(CONFIG, fakes(() => started(), sent));
    const reply = await call(handlers, { signIn: "work max", model: "fable", effort: "high", prompt: "Summarise the open PRs", folder: FOLDER, label: "Fable · research" });
    expect(reply.error).toBe(false);
    expect(sent).toEqual([{
      message: {
        kind: "session-start", backend: "claude", cwd: FOLDER, claudeSignInId: "abc-1",
        options: { model: "fable", effort: "high" }, prompt: "Summarise the open PRs", label: "Fable · research", wait: true,
      },
      timeoutMs: CONCH_START_REPLY_MS,
    }]);
    expect(reply.json()).toEqual({
      outcome: "started",
      sessionId: "new-1",
      label: "Fable · research",
      backend: "claude",
      folder: FOLDER,
      account: "Work Max",
      model: "fable",
      note: expect.any(String),
      next: expect.stringContaining("new-1"),
    });
    // Long enough for the daemon's own launch and wait, and under Codex's 60 s tool timeout.
    expect(CONCH_START_REPLY_MS).toBeGreaterThan(FORK_WAIT_MS + 10_000);
    expect(CONCH_START_REPLY_MS).toBeLessThan(60_000);
  });

  test("with nothing named: Claude, in your own cwd, on Default's rotating login, in Terminal", async () => {
    const sent: Array<{ message: Sent; timeoutMs?: number }> = [];
    const reply = (await call(createMcpToolHandlers(CONFIG, fakes(() => started(), sent)), {})).json();
    expect(sent[0]!.message).toEqual({ kind: "session-start", backend: "claude", cwd: process.cwd(), wait: true });
    expect(reply).toMatchObject({ outcome: "started", sessionId: "new-1", account: "Default (its rotating login)", folder: process.cwd() });
    // No task given, so no wait to describe.
    expect(reply.next).toBeUndefined();
  });

  test("by id too; a relative folder is your cwd's; Codex's effort is its reasoning effort, in the background", async () => {
    const sent: Array<{ message: Sent; timeoutMs?: number }> = [];
    const handlers = createMcpToolHandlers(CONFIG, fakes(() => started(), sent));
    await call(handlers, { signIn: "def-2", folder: "src" });
    expect(sent[0]!.message).toMatchObject({ claudeSignInId: "def-2", cwd: join(process.cwd(), "src") });
    await call(handlers, { backend: "codex", model: "gpt-6-sol", effort: "xhigh", host: "background" });
    expect(sent[1]!.message).toEqual({
      kind: "session-start", backend: "codex", cwd: process.cwd(), host: "background",
      options: { model: "gpt-6-sol", "reasoning-effort": "xhigh" }, wait: true,
    });
  });

  test("a sign-in conch doesn't have is refused with the ones it has, by label and id; nothing starts", async () => {
    const sent: Array<{ message: Sent; timeoutMs?: number }> = [];
    const handlers = createMcpToolHandlers(CONFIG, fakes(() => started(), sent));
    const unknown = await call(handlers, { signIn: "Wrok" });
    expect(unknown.error).toBe(true);
    expect(unknown.text).toContain(`"Work Max" (abc-1), "Personal" (def-2)`);
    const none = await call(createMcpToolHandlers(CONFIG, fakes(() => started(), sent, { readSessionSignIns: () => [] })), { signIn: "Work Max" });
    expect(none.error).toBe(true);
    const unreadable = await call(createMcpToolHandlers(CONFIG, fakes(() => started(), sent, { readSessionSignIns: () => { throw new Error("Invalid Claude sign-in in conch's list"); } })), { signIn: "Work Max" });
    expect(unreadable.error).toBe(true);
    // A token pasted as a sign-in is never said back.
    const pasted = await call(handlers, { signIn: `sk-ant-oat01-${"x".repeat(40)}` });
    expect(pasted.text).not.toMatch(TOKEN_SHAPED);
    expect(sent).toEqual([]);
  });

  test("its arguments are checked before anything is sent", async () => {
    const sent: Array<{ message: Sent; timeoutMs?: number }> = [];
    const handlers = createMcpToolHandlers(CONFIG, fakes(() => started(), sent));
    const refused = async (args: Record<string, unknown>) => (await call(handlers, args)).text;
    expect(await refused({ backend: "codex", signIn: "Work Max" })).toBe("refused: a sign-in is for a Claude session: Codex signs in with its own accounts");
    expect(await refused({ backend: "gemini" })).toBe("backend must be claude or codex");
    expect(await refused({ host: "tmux" })).toBe("host must be terminal or background");
    expect(await refused({ folder: join(FOLDER, "not-there-at-all") })).toBe(`refused: ${join(FOLDER, "not-there-at-all")} is not a folder that exists`);
    expect(await refused({ effort: "ultra" })).toBe("effort for Claude Code is one of low, medium, high, xhigh, max");
    expect(await refused({ model: "fable; rm -rf ~" })).toStartWith("refused: --model must be letters, digits");
    expect(await refused({ prompt: "--help" })).toBe("refused: prompt cannot start with -");
    expect(await refused({ prompt: "one\ntwo" })).toBe("refused: prompt must be one line without control characters");
    expect(await refused({ label: "x".repeat(81) })).toBe("label must be at most 80 characters");
    expect(await refused({ account: "Work Max" })).toBe(`unknown argument "account": use signIn, one of conch's Claude sign-ins by label or id`);
    expect(await refused({ cwd: "/tmp" })).toBe(`unknown argument "cwd": use folder`);
    expect(await refused({ signIn: "" })).toBe("signIn must be a non-empty string");
    expect(sent).toEqual([]);
  });

  test("the daemon's answer is the agent's: a start that didn't run is never said to have started", async () => {
    const error = (text: string): ControlResult => ({ ok: true, response: { kind: "session-error", error: text } as never });
    const died = await call(createMcpToolHandlers(CONFIG, fakes(() => error(
      "the new session's agent exited as soon as it started, in Terminal (ttys012). Its tab shows:\nconch: the Claude sign-in \"Work Max\" isn't in your Keychain any more, so this session didn't start.",
    ))), { signIn: "Work Max" });
    expect(died.error).toBe(true);
    expect(died.text).toContain("isn't in your Keychain any more");

    const down = await call(createMcpToolHandlers(CONFIG, fakes(() => ({ ok: false, reason: "daemon-down" }))), {});
    expect(down.error).toBe(true);
    const trust = await call(createMcpToolHandlers(CONFIG, fakes(() => ({ ok: true, response: { kind: "session-needs-trust", backend: "claude", cwd: FOLDER } as never }))), {});
    expect(trust.error).toBe(true);

    const running = (await call(createMcpToolHandlers(CONFIG, fakes(() => started({ sessionId: undefined, label: undefined, running: "Terminal (ttys012)" }))), {})).json();
    expect(running).toMatchObject({ outcome: "running", running: "Terminal (ttys012)" });
    expect(running.sessionId).toBeUndefined();
  });

  test("conch_sessions lists the sign-ins it can start on, label and id only, and nothing when there are none", async () => {
    const listed = (await call(createMcpToolHandlers(CONFIG, fakes(() => started())), {}, "conch_sessions")).json();
    expect(listed.claudeSignIns).toEqual([{ label: "Work Max", id: "abc-1" }, { label: "Personal", id: "def-2" }]);
    const none = (await call(createMcpToolHandlers(CONFIG, fakes(() => started(), [], { readSessionSignIns: () => [] })), {}, "conch_sessions")).json();
    expect(none.claudeSignIns).toBeUndefined();
    const broken = (await call(createMcpToolHandlers(CONFIG, fakes(() => started(), [], { readSessionSignIns: () => { throw new Error("x"); } })), {}, "conch_sessions")).json();
    expect(broken.claudeSignIns).toBeUndefined();
    expect(broken.sessions).toEqual([]);
  });
});

describe("on the wire", () => {
  test("a start an agent waits on carries wait, and a label only with it", () => {
    const start = (extra: Record<string, unknown>) => validateControlMessage({ kind: "session-start", backend: "claude", cwd: "/work/demo", ...extra });
    expect(start({ wait: true, label: "Fable · research", claudeSignInId: "abc-1" })).toEqual({
      ok: true, value: { kind: "session-start", backend: "claude", cwd: "/work/demo", claudeSignInId: "abc-1", wait: true, label: "Fable · research" },
    });
    expect(start({ wait: false })).toEqual({ ok: false, err: "wait must be true when present" });
    expect(start({ label: "x" })).toEqual({ ok: false, err: "label names a session conch waits to see start: send it with wait" });
    expect(start({ wait: true, label: "a\u0007b" }).ok).toBe(false);
    expect(start({ wait: true, claudeAccountId: "work", claudeSourceAccountId: "default", resumeSessionId: "11111111-2222-4333-8444-555555555555" }).ok).toBe(false);
    // A start that doesn't wait is as it was.
    expect(start({})).toEqual({ ok: true, value: { kind: "session-start", backend: "claude", cwd: "/work/demo" } });
  });

  test("the answer carries the session's label, or where it runs", () => {
    const answer = (extra: Record<string, unknown>) => validateControlResponse({ kind: "session-started", backend: "claude", resumed: false, ...extra });
    expect(answer({ sessionId: "new-1", label: "Fable · research" })).toEqual({
      ok: true, value: { kind: "session-started", backend: "claude", resumed: false, sessionId: "new-1", label: "Fable · research" },
    });
    expect(answer({ running: "Terminal (ttys012)" })).toMatchObject({ ok: true, value: { running: "Terminal (ttys012)" } });
    expect(answer({ label: 7 }).ok).toBe(false);
    expect(answer({ running: "x".repeat(5_000) }).ok).toBe(false);
  });

  describe("through a real control server", () => {
    const servers: ControlServer[] = [];
    afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });

    test("conch_start's request reaches the daemon's start as sent, and its answer comes back to the agent", async () => {
      const dir = mkdtempSync("/tmp/conch-start-");
      const socketPath = join(dir, "c.sock");
      const starts: StartMessage[] = [];
      const logs: string[] = [];
      const created = createControlServer({
        socketPath, ownerDeviceId: "this-mac", log: (line) => logs.push(line),
        sessions: { resolve: (value) => value, current: () => ({ published: true, label: "demo" }) },
        application: {
          configuration: () => ({ kind: "config-error", error: "stub" }),
          session: () => ({ kind: "session-error", error: "stub" }),
          runtime: (message) => applyRuntimeControlMessage(message, {
            listResumable: () => ({ sessions: [], complete: true }),
            folderTrusted: () => true,
            log: (line) => logs.push(line),
            start: async (message) => {
              starts.push(message);
              return { sessionId: "new-1", label: message.label ?? "demo" };
            },
            close: () => {},
            report: () => {},
          }),
          turn: () => {},
          device: () => ({ kind: "ack" }),
        },
      });
      servers.push(created);
      expect(await created.start()).toBe(true);
      try {
        const handlers = createMcpToolHandlers({ ...CONFIG, socketPath }, { ...fakes(() => started()), sendControlMessage: defaultMcpDependencies.sendControlMessage });
        const reply = await call(handlers, { signIn: "Personal", model: "fable", prompt: "Look into X", folder: dir, label: "Fable · X" });
        expect(reply.error).toBe(false);
        expect(reply.json()).toMatchObject({ outcome: "started", sessionId: "new-1", label: "Fable · X", account: "Personal" });
        expect(starts).toEqual([{
          kind: "session-start", backend: "claude", cwd: dir, claudeSignInId: "def-2", options: { model: "fable" },
          prompt: "Look into X", wait: true, label: "Fable · X",
        }]);
        expect(logs.join("\n")).toContain("sign-in=def-2");
        for (const text of [reply.text, ...logs]) expect(text).not.toMatch(TOKEN_SHAPED);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("knowing the session a start opened", () => {
  const session = (extra: Partial<SessionInfo>): SessionInfo => ({ sessionId: "s", backend: "claude", pid: 100, startedAt: 50_000, ...extra });
  const pending = (extra: Partial<PendingStart> = {}): PendingStart => ({ backend: "claude", at: 50_000, before: new Set(["old"]), ...extra });
  const look = (ttys: Record<number, string>, panePid?: number) => ({
    ttyOf: async (pid: number) => ttys[pid] ?? "??",
    backgroundPid: async () => panePid,
  });

  test("by the Terminal tab it opened: a session conch didn't have, of the same agent, running on that tty", async () => {
    const sessions = [
      session({ sessionId: "old", pid: 1 }),
      session({ sessionId: "other-tab", pid: 2 }),
      session({ sessionId: "codex-here", pid: 3, backend: "codex" }),
      session({ sessionId: "agent", pid: 3, parentSessionId: "x" }),
      session({ sessionId: "stale", pid: 3, startedAt: 10_000 }),
      session({ sessionId: "new", pid: 3 }),
    ];
    const ttys = { 1: "ttys012", 2: "ttys009", 3: "ttys012" };
    expect((await startedSessionFor(sessions, pending({ tty: "ttys012" }), look(ttys)))?.sessionId).toBe("new");
    expect((await startedSessionFor(sessions, pending({ tty: "/dev/ttys012" }), look(ttys)))?.sessionId).toBe("new");
    expect(await startedSessionFor(sessions.slice(0, 5), pending({ tty: "ttys012" }), look(ttys))).toBeUndefined();
    // Codex's, when it was Codex that started.
    expect((await startedSessionFor(sessions, pending({ backend: "codex", tty: "ttys012" }), look(ttys)))?.sessionId).toBe("codex-here");
  });

  test("by the background host's pane, whose process the agent is", async () => {
    const sessions = [session({ sessionId: "elsewhere", pid: 7 }), session({ sessionId: "new", pid: 8, startedAt: undefined })];
    expect((await startedSessionFor(sessions, pending({ backgroundId: "conch-x" }), look({}, 8)))?.sessionId).toBe("new");
    expect(await startedSessionFor(sessions, pending({ backgroundId: "conch-x" }), look({}, undefined))).toBeUndefined();
    // Nowhere to know it by: nothing is guessed.
    expect(await startedSessionFor(sessions, pending(), look({ 7: "ttys001", 8: "ttys001" }, 8))).toBeUndefined();
  });

  test("a resumed conversation already in the old listing is found by its new terminal", async () => {
    const resumed = session({ sessionId: "old", pid: 9, startedAt: 50_000 });
    const ask = { ...pending({ tty: "ttys012" }), resuming: "old" };
    expect((await startedSessionFor([resumed], ask, look({ 9: "ttys012" })))?.sessionId).toBe("old");
    expect(await startedSessionFor([resumed], ask, look({ 9: "ttys009" }))).toBeUndefined();
  });
});

// 2026-12-08: a lead may start the lead of a team under its own with --lead. Whether it may is asked of the daemon's own
// rule before anything starts: a session told it leads a team must be that team's lead.
describe("conch_start --lead asks first", () => {
  const layout: SidebarGroups = { v: 1, placements: {}, rows: {}, sections: [], groups: [
    { id: "group:product", name: "Product", lead: "p-lead" },
    { id: "group:web", name: "Web", parent: "group:product", goal: "Ship the web app" },
    { id: "group:docs", name: "Docs", lead: "d-lead", parent: "group:product" },
  ] };
  /** The daemon, as far as a project team's request goes: the edit the socket applies, for the session asking. */
  const daemon = (asked: FocusGroupsRequest[]): McpDependencies["focusGroups"] => async (_socket, request) => {
    asked.push(request);
    if (request.action !== "lead" && request.action !== "add") return { ok: true, reply: { kind: "focus-groups" } };
    // The session it started is the starter's (agent-close.ts `startedUnder`): here, the one this start made.
    const edited = editSidebarGroups(layout, request, { newId: () => "group:new", headOf: (id) => id, isChief: (id) => id === "chief", startedUnder: (_caller, session) => session === "new-1" });
    return { ok: true, reply: edited.ok ? { kind: "focus-groups", done: edited.said, ...(edited.team ? { team: edited.team } : {}) } : { kind: "focus-groups-error", error: edited.error } };
  };
  const as = (session: string): Partial<McpDependencies> => ({ shellCaller: async () => ({ binding: { status: "verified", session: { sessionId: session } as SessionInfo } }) });

  test("a sibling's lead and a session that leads nothing are refused, and nothing is started", async () => {
    for (const who of ["d-lead", "worker"]) {
      const sent: Array<{ message: Sent; timeoutMs?: number }> = [];
      const asked: FocusGroupsRequest[] = [];
      const reply = await call(createMcpToolHandlers(CONFIG, fakes(() => started(), sent, { ...as(who), focusGroups: daemon(asked) })), { team: "Web", lead: true, host: "background" });
      expect(reply.error).toBe(true);
      expect(sent).toEqual([]);
      expect(asked.map((one) => one.action)).toEqual(["lead"]);
    }
  });

  test("a lead above the team starts it on a lead's brief, then names it", async () => {
    const sent: Array<{ message: Sent; timeoutMs?: number }> = [];
    const asked: FocusGroupsRequest[] = [];
    const reply = await call(createMcpToolHandlers(CONFIG, fakes(() => started(), sent, { ...as("p-lead"), focusGroups: daemon(asked) })), { team: "Product › Web", lead: true, host: "background" });
    expect(reply.json()).toMatchObject({ outcome: "started", sessionId: "new-1", team: "Product › Web", lead: "yes" });
    expect(sent.map(({ message }) => (message as StartMessage).prompt?.includes('"Web"'))).toEqual([true]);
    expect(asked.map((one) => [one.action, "session" in one ? one.session : null])).toEqual([["lead", null], ["add", null], ["lead", "new-1"]]);
  });
});

// 2026-12-21: on a heavily loaded Mac, agents' background starts came up after the wait, and the daemon stopped looking
// for them as it answered: none was labelled, kept as its starter's, or put in its starter's project team.
describe("a start that outlasts the agent's wait", () => {
  const WHERE = "conch's background host (conch-1)";
  const LAYOUT: SidebarGroups = { ...EMPTY_SIDEBAR_GROUPS, groups: [{ id: "group:a", name: "Harbor", lead: "lead-1" }] };

  /**
   * A start on a fake clock, its session up from `appearsAt` in the background host's pane, followed as the daemon
   * follows one: the real wait, the real match, and the starter kept and placed by agent-close.ts and sidebar-groups.ts.
   */
  function following(appearsAt: number, extra: { gone?: (at: number) => boolean; stopped?: (at: number) => boolean } = {}) {
    let clock = 0;
    const labels = new Map<string, string>([["new-1", "quiet-otter-3c"]]);
    const live = (): LiveSession[] => [{ sessionId: "lead-1", label: "Lead" }, ...(clock >= appearsAt ? [{ sessionId: "new-1", label: labels.get("new-1")! }] : [])];
    const state = { started: EMPTY_STARTED_SESSIONS, layout: LAYOUT, logs: [] as string[], finds: 0, renames: 0, kept: 0 };
    const pending: PendingStart = { backend: "claude", at: 0, before: new Set(["lead-1"]), backgroundId: "conch-1" };
    const follow: StartFollow = {
      find: async () => {
        state.finds += 1;
        const sessions: SessionInfo[] = clock >= appearsAt ? [{ sessionId: "new-1", backend: "claude", pid: 4242, startedAt: appearsAt }] : [];
        const found = await startedSessionFor(sessions, pending, { ttyOf: async () => "??", backgroundPid: async () => (clock >= appearsAt ? 4242 : undefined) });
        return found && { sessionId: found.sessionId, label: labels.get(found.sessionId)! };
      },
      wait: (adopted) => awaitForkStart({
        adopted, noun: "the new session", where: WHERE,
        state: async () => (extra.gone?.(clock) ? "gone" : "unknown"),
        lastWords: async () => undefined,
        look: () => {},
        sleep: async (ms) => { clock += ms; },
        now: () => clock,
      }),
      gone: async () => extra.gone?.(clock) ?? false,
      rename: (sessionId, _from, to) => {
        state.renames += 1;
        labels.set(sessionId, to);
        return to;
      },
      keepStarter: (sessionId, by) => {
        state.kept += 1;
        if (!acceptStarter(sessionId, by, live()).ok) return;
        state.started = recordStarted(state.started, { sessionId, by, at: clock });
        const team = state.layout.groups.find((group) => group.lead === by)?.id ?? state.layout.placements[by];
        state.layout = joinStartersTeam(state.layout, sessionId, team, { chief: false, paused: false }) ?? state.layout;
      },
      dropStarter: (sessionId) => { state.started = dropStarted(state.started, sessionId); },
      log: (line) => state.logs.push(line),
      stopped: () => extra.stopped?.(clock) ?? false,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
    };
    return { follow, state, labels, at: () => clock };
  }
  const asked = { backend: "claude" as const, where: WHERE, label: "Fable · research", agent: { by: "lead-1" } };
  /** What the follow does after its answer runs on the fake clock, so it has all happened once the real one moves on. */
  const afterwards = () => Bun.sleep(5);

  test("its session, seen minutes later, is labelled, kept as its starter's and put in its starter's team", async () => {
    const { follow, state, labels } = following(3 * 60_000);
    expect(await followStart(follow, asked)).toEqual({ running: WHERE });
    expect(labels.get("new-1")).toBe("quiet-otter-3c");
    await afterwards();
    expect(labels.get("new-1")).toBe("Fable · research");
    expect(state.started.started).toEqual([{ sessionId: "new-1", by: "lead-1", at: expect.any(Number) }]);
    expect(state.layout.placements).toEqual({ "new-1": "group:a" });
    expect(state.logs).toEqual([`the claude session an agent started is "Fable · research" (seen after the wait)`]);
  });

  test("seen within the wait, it is answered and given all that once, and never again", async () => {
    const { follow, state } = following(3_000);
    expect(await followStart(follow, asked)).toEqual({ sessionId: "new-1", label: "Fable · research" });
    const finds = state.finds;
    await afterwards();
    expect({ finds: state.finds, renames: state.renames, kept: state.kept }).toEqual({ finds, renames: 1, kept: 1 });
    expect(state.layout.placements).toEqual({ "new-1": "group:a" });
    expect(state.logs).toEqual([`the claude session an agent started is "Fable · research"`]);
  });

  test("it stops looking once what it ran in has gone, after ten minutes, or as the daemon closes", async () => {
    const gone = following(Infinity, { gone: (at) => at >= 2 * 60_000 });
    expect(await followStart(gone.follow, asked)).toEqual({ running: WHERE });
    await afterwards();
    expect(gone.state.logs).toEqual([`the claude session an agent started in ${WHERE} ended before conch saw it`]);
    expect(gone.at()).toBeLessThan(3 * 60_000);

    const late = following(Infinity);
    expect(await followStart(late.follow, asked)).toEqual({ running: WHERE });
    await afterwards();
    expect(late.state.logs).toEqual([`the claude session an agent started in ${WHERE} wasn't seen within 10 minutes of the wait, so conch stopped looking for it`]);
    expect(late.at()).toBeLessThan(LATE_START_WITHIN_MS + 60_000);

    const closing = following(5 * 60_000, { stopped: (at) => at >= 60_000 });
    expect(await followStart(closing.follow, asked)).toEqual({ running: WHERE });
    await afterwards();
    expect(closing.at()).toBeLessThan(2 * 60_000);
    expect({ logs: closing.state.logs, renames: closing.state.renames, kept: closing.state.kept }).toEqual({ logs: [], renames: 0, kept: 0 });
  });

  test("the agent is told conch will still label it and keep it as theirs, and that a team it named is its own to fill", async () => {
    const verified: Partial<McpDependencies> = { shellCaller: async () => ({ binding: { status: "verified", session: { sessionId: "lead-1" } as SessionInfo } }) };
    const running = () => started({ sessionId: undefined, label: undefined, running: WHERE });
    const reply = (await call(createMcpToolHandlers(CONFIG, fakes(running, [], verified)), { label: "Fable · research", team: "Harbor", host: "background" })).json();
    expect(reply).toMatchObject({ outcome: "running", running: WHERE, teamProblem: "it isn't in Harbor yet: once it appears in conch_sessions, conch agent teams add Harbor <its id>" });
    expect(reply.note).toContain(`gives it the label "Fable · research" and keeps it as yours, in your project team if you are in one`);
    const plain = (await call(createMcpToolHandlers(CONFIG, fakes(running)), {})).json();
    expect(plain.note).toBe("its agent is running, but conch can't see it as a session yet; it appears in conch_sessions once it does. Don't start another");
    expect(plain.teamProblem).toBeUndefined();
  });

  test("a start that is no agent's, the chief of staff's, is answered and not looked for after the wait", async () => {
    const { follow, state, at } = following(3 * 60_000);
    expect(await followStart(follow, { backend: "claude", where: WHERE, label: "Chief of staff" })).toEqual({ running: WHERE });
    const [finds, clock] = [state.finds, at()];
    await afterwards();
    expect({ finds: state.finds, clock: at(), renames: state.renames, logs: state.logs }).toEqual({ finds, clock, renames: 0, logs: [] });
  });
});
