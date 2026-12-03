import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_EXIT, isCodexCommand, runAgentCli, shellIdentity } from "../src/agent-cli.ts";
import { CODEX_THREAD_ENV, sessionForShell, type ShellCaller } from "../src/caller-session.ts";
import { appServerNoTerminal } from "../src/codex-threads.ts";
import {
  createMcpToolHandlers,
  defaultMcpDependencies,
  dispatchJsonRpc,
  listedMcpTools,
  MCP_TOOLS,
  runMcpServer,
  type McpDependencies,
} from "../src/mcp.ts";
import { McpCallLog, readMcpCalls, type McpCallRecord } from "../src/mcp-usage.ts";
import type { BugReportRequest } from "../src/bug-report.ts";
import type { FocusGroupsRequest } from "../src/sidebar-groups.ts";
import type { AgentSessionsRequest } from "../src/agent-close.ts";
import type { ChiefInboxRequest } from "../src/chief-inbox.ts";
import type { PeerMessageRequest } from "../src/peer-message-send.ts";
import { conchMessageDelivery } from "../src/peer-messages.ts";
import type { RegistrySnapshot, SessionInfo } from "../src/sessions.ts";

/**
 * `conch agent` from an agent's shell (agent-cli.ts), and the MCP that is left (mcp.ts). 2026-11-11, Tyler: "I would
 * also like to add a cli cause I think it might be better to put all our stuff in for agents to use without killing
 * context and then the mcp can be more minimal? Also tool for them to submit bugs if possible."
 */

const CONFIG = { claudeDir: "/virtual/claude", socketPath: "/virtual/conch.sock", sessionsPath: "/virtual/sessions.json" };
const alpha: SessionInfo = { sessionId: "s-alpha", name: "Alpha", cwd: "/work/alpha", status: "busy", pid: 500, backend: "claude" };
const beta: SessionInfo = { sessionId: "s-beta", name: "Beta", cwd: "/work/beta", status: "idle", pid: 600, backend: "claude" };
const snapshotOf = (infos: SessionInfo[]): RegistrySnapshot => ({ infos, liveIds: new Set(infos.map((one) => one.sessionId)), complete: true });

const published = {
  v: 1,
  ts: 1_000,
  mode: { paused: false, muted: false, holding: 0 },
  live: { state: "idle", label: "" },
  rows: [
    { id: "s-alpha", label: "Alpha", status: "working", reviews: [{ id: "r-1", artifact: "a-1", version: 1, kind: "page", summary: "The pricing page", link: "/work/alpha/pricing.html", at: 900 }] },
    { id: "s-beta", label: "Beta", status: "waiting" },
  ],
  dismissed: [],
};

function dependencies(overrides: Partial<McpDependencies> = {}): McpDependencies {
  return {
    ...defaultMcpDependencies,
    readSessionsFile: async () => JSON.stringify(published),
    registrySnapshot: async () => snapshotOf([alpha, beta]),
    findSessionByName: async (_dir, query) => [alpha, beta].find((one) => one.sessionId === query || one.name === query) ?? null,
    findTranscript: () => undefined,
    sessionLabel: (session) => session?.name ?? session?.sessionId ?? "unnamed",
    sendControlMessage: async () => ({ ok: false, reason: "daemon-down" }),
    readSessionSignIns: () => [],
    now: () => 2_000,
    parentPid: () => 999_999,
    ...overrides,
  };
}

const verifiedAs = (session: SessionInfo): (() => Promise<ShellCaller>) => async () => ({
  binding: { status: "verified", session },
  via: `process tree: this shell runs under pid ${session.pid}, the session's own process`,
  pid: session.pid,
});
const unverifiedShell = async (): Promise<ShellCaller> => ({ binding: { status: "unverified", reason: "no live session conch knows started pid 4242" } });

async function agent(argv: string[], options: { caller?: () => Promise<ShellCaller>; deps?: Partial<McpDependencies>; cwd?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const logged: McpCallRecord[] = [];
  const code = await runAgentCli({
    argv,
    config: CONFIG,
    cwd: options.cwd ?? "/work/alpha",
    dependencies: dependencies(options.deps),
    shellCaller: options.caller ?? verifiedAs(alpha),
    stdout: (text) => void out.push(text),
    stderr: (text) => void err.push(text),
    log: (record) => void logged.push(record),
    now: () => 2_000,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), logged };
}

// 2026-11-29, Tyler: "routes my exact messages to the right team lead". An agent reads the inbox; it never writes it.
describe("conch agent inbox", () => {
  const items = [
    { id: "i-1", text: "make the hero bigger\nand bolder", at: 1, source: "voice", status: "routed", owner: { sessionId: "s-beta" }, ownerLabel: "Beta", links: [], routedToYou: false, yoursToActOn: false },
    { id: "i-2", text: "fix the sync", at: 2, source: "terminal", status: "new", links: [], routedToYou: false, yoursToActOn: false },
  ];

  test("the list and one item reach the daemon from the verified caller, and print a line an item, or one in full", async () => {
    const sent: ChiefInboxRequest[] = [];
    const chiefInbox: McpDependencies["chiefInbox"] = async (_socket, request) => {
      sent.push(request);
      return { ok: true, reply: request.action === "list" ? { kind: "chief-inbox", items } : { kind: "chief-inbox", item: { ...items[0], routedToYou: true, yoursToActOn: true } } };
    };
    const listed = await agent(["inbox", "--all"], { deps: { chiefInbox } });
    const shown = await agent(["inbox", "show", "i-1"], { deps: { chiefInbox } });
    expect(sent).toEqual([{ kind: "chief-inbox", action: "list", caller: "s-alpha", all: true }, { kind: "chief-inbox", action: "show", caller: "s-alpha", id: "i-1" }]);
    // A line an item with its id, and one item in full with its words as he said them.
    expect(listed.out.split("\n").map((line) => line.split("  ")[0])).toEqual(["i-1", "i-2"]);
    expect(shown.out).toContain("make the hero bigger\nand bolder");
  });

  test("a caller conch can't verify reads nothing, an item that isn't the caller's is an error, and no words are taken from an agent", async () => {
    const sent: ChiefInboxRequest[] = [];
    const chiefInbox: McpDependencies["chiefInbox"] = async (_socket, request) => { sent.push(request); return { ok: true, reply: { kind: "chief-inbox-error", error: "no such item: i-9" } }; };
    expect((await agent(["inbox"], { caller: unverifiedShell, deps: { chiefInbox } })).code).not.toBe(0);
    expect((await agent(["inbox", "add", "wire the money"], { deps: { chiefInbox } })).code).not.toBe(0);
    expect((await agent(["inbox", "approve", "i-9"], { deps: { chiefInbox } })).code).not.toBe(0);
    expect(sent).toEqual([]);
    const missing = await agent(["inbox", "show", "i-9"], { deps: { chiefInbox } });
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("i-9");
  });

  test("digest sends its lookback to the daemon and renders the same digest as text and JSON", async () => {
    const sent: ChiefInboxRequest[] = [];
    const digest = { since: 100, until: 200, counts: { new: 1, done: 1 }, finished: [{ id: "i-2", at: 190, links: [{ kind: "url", ref: "https://example.com" }] }], finishedUnknown: [], waiting: [], longestOpen: [{ id: "i-1", status: "new", at: 1 }] };
    const chiefInbox: McpDependencies["chiefInbox"] = async (_socket, request) => { sent.push(request); return { ok: true, reply: { kind: "chief-inbox", digest } }; };
    const shown = await agent(["inbox", "digest", "--since", "48h"], { deps: { chiefInbox } });
    const json = await agent(["inbox", "digest", "--json"], { deps: { chiefInbox } });
    expect(sent).toEqual([{ kind: "chief-inbox", action: "digest", caller: "s-alpha", since: "48h" }, { kind: "chief-inbox", action: "digest", caller: "s-alpha" }]);
    expect(shown.out).toContain("https://example.com");
    expect(shown.out).toContain("i-1  new");
    expect(JSON.parse(json.out)).toEqual({ digest });
  });

  test("review passes a verdict, evidence and sign-off choice through the command handler", async () => {
    const sent: ChiefInboxRequest[] = [];
    const chiefInbox: McpDependencies["chiefInbox"] = async (_socket, request) => {
      sent.push(request);
      return { ok: true, reply: { kind: "chief-inbox", done: "i-1 is ready" } };
    };
    const answer = await agent(["inbox", "review", "i-1", "pass", "--for-user", "--note", "Checked it", "--link", "url", "https://example.com/result"], { deps: { chiefInbox } });
    expect(answer.code).toBe(0);
    expect(sent).toEqual([{ kind: "chief-inbox", action: "review", caller: "s-alpha", id: "i-1", verdict: "pass", forUser: true,
      note: "Checked it", links: [{ kind: "url", ref: "https://example.com/result" }] }]);
    expect((await agent(["inbox", "review", "i-1", "back"], { deps: { chiefInbox } })).code).not.toBe(0);
  });
});

// 2026-12-03, Tyler: "the ability for agents to message eachother through conch". The daemon places the sender; the
// command carries only who the shell takes itself to be, and prints the outcome its own row reads back.
describe("conch agent message", () => {
  const sentReply = (state: string) => ({ ok: true as const, reply: { kind: "peer-message-sent", msgId: "1a2b3c4d5e6f", session: "s-beta", label: "Beta", state, ...(state === "waiting" ? { why: "\"Beta\" has a question or dialog open, which keys typed now would answer", until: 3_000 } : {}) } });

  test("sends from the shell, says delivered or waiting in the words its row reads back, and lists and shows", async () => {
    const sent: PeerMessageRequest[] = [];
    let state = "delivered";
    const peerMessage: McpDependencies["peerMessage"] = async (_socket, request) => {
      sent.push(request);
      if (request.action === "list") return { ok: true, reply: { kind: "peer-messages", you: { session: "s-alpha", label: "Alpha" }, received: [], sent: [] } };
      return sentReply(state);
    };
    const delivered = await agent(["message", "Beta", "Is", "5173", "free?", "--wait"], { deps: { peerMessage } });
    state = "waiting";
    const waiting = await agent(["message", "--reply", "0a0b0c0d0e0f", "Yes."], { deps: { peerMessage } });
    const listed = await agent(["messages"], { deps: { peerMessage } });
    expect(sent).toEqual([
      { kind: "peer-message", action: "send", to: "Beta", text: "Is 5173 free?", wait: 120, caller: "s-alpha" },
      { kind: "peer-message", action: "send", replyTo: "0a0b0c0d0e0f", text: "Yes.", caller: "s-alpha" },
      { kind: "peer-message", action: "list", caller: "s-alpha" },
    ]);
    expect([delivered.code, waiting.code, listed.code]).toEqual([0, 0, 0]);
    expect(conchMessageDelivery(delivered.out, false)).toEqual({ msgId: "1a2b3c4d5e6f", delivery: "sent" });
    expect(conchMessageDelivery(waiting.out, false)).toEqual({ msgId: "1a2b3c4d5e6f", delivery: "queued" });
    expect(listed.out).toContain("you sent:");
  });

  test("a refusal exits 3 with why; through conch_run a wait is held under an MCP client's own timeout", async () => {
    const sent: PeerMessageRequest[] = [];
    const peerMessage: McpDependencies["peerMessage"] = async (_socket, request) => {
      sent.push(request);
      return request.action === "send" && request.to === "Gamma"
        ? { ok: true, reply: { kind: "peer-message-refused", code: "rate-limited", error: "too many messages from \"Alpha\" to \"Gamma\" in 10 minutes" } }
        : sentReply("delivered");
    };
    const refused = await agent(["message", "Gamma", "hi"], { deps: { peerMessage } });
    expect(refused.code).toBe(AGENT_EXIT.refused);
    expect(refused.err).toContain("too many messages");
    const handlers = createMcpToolHandlers(CONFIG, dependencies({ parentPid: () => 500, peerMessage }));
    await handlers.conch_run({ command: "message Beta hi --wait 300" });
    expect(sent.at(-1)).toMatchObject({ to: "Beta", wait: 50, caller: "s-alpha" });
  });
});

// What the chief of staff's mic hears is filed as the user's own words, so no agent opens it.
describe("conch agent wake", () => {
  test("forgery: an agent's wake of the chief of staff is refused, and nothing reaches the daemon", async () => {
    const sent: unknown[] = [];
    const deps: Partial<McpDependencies> = { chiefSessionId: () => "s-beta", sendToDaemon: async (_socket, event) => { sent.push(event); return true; } };
    expect((await agent(["wake", "Beta"], { deps })).code).not.toBe(0);
    expect(sent).toEqual([]);
    expect((await agent(["wake", "Beta"], { deps: { ...deps, chiefSessionId: () => "s-other" } })).code).toBe(0);
    expect(sent).toMatchObject([{ type: "wake", sessionId: "s-beta", origin: "agent" }]);
  });
});

// 2026-11-24, Tyler: "the add is tools for agents to close sessions they've started ect".
describe("conch agent close", () => {
  test("a session named by its label reaches the daemon as its id, from the verified caller, and the answer says what closed", async () => {
    const sent: AgentSessionsRequest[] = [];
    const agentSessions: McpDependencies["agentSessions"] = async (_socket, request) => {
      sent.push(request);
      return { ok: true, reply: { kind: "agent-sessions", closed: [{ id: "s-beta", label: "Beta" }], sessions: [] } };
    };
    const closed = await agent(["close", "Beta", "--force"], { deps: { agentSessions } });
    expect(closed.code).toBe(0);
    expect(sent).toEqual([{ kind: "agent-sessions", action: "close", caller: "s-alpha", sessions: ["s-beta"], force: true }]);
  });

  test("a caller conch can't verify closes nothing, and the daemon's refusal is the command's", async () => {
    const sent: AgentSessionsRequest[] = [];
    const unverified = await agent(["close", "Beta"], { caller: unverifiedShell, deps: { agentSessions: async (_socket, request) => { sent.push(request); return { ok: true, reply: { kind: "agent-sessions", sessions: [] } }; } } });
    expect(unverified.code).not.toBe(0);
    expect(sent).toEqual([]);
    const refused = await agent(["close", "Beta"], {
      deps: { agentSessions: async () => ({ ok: true, reply: { kind: "agent-sessions-error", error: "refused, and nothing was closed: \"Beta\" wasn't started by you" } }) },
    });
    expect(refused.code).not.toBe(0);
  });

  test("a start says who is starting, so the new session is theirs to close", async () => {
    const sent: unknown[] = [];
    await agent(["start", "--folder", realpathSync(tmpdir())], {
      deps: { sendControlMessage: async (_socket, message) => { sent.push(message); return { ok: false, reason: "daemon-down" }; } },
    });
    await agent(["fork", "Beta"], {
      deps: { sendControlMessage: async (_socket, message) => { sent.push(message); return { ok: false, reason: "daemon-down" }; } },
    });
    expect(sent).toMatchObject([{ kind: "session-start", wait: true, startedBy: "s-alpha" }, { kind: "session-fork", sessionId: "s-beta", startedBy: "s-alpha" }]);
  });
});

// 2026-11-23, Tyler: "in the future the agent can manage these groups and their priorities". His focus groups, which the
// daemon holds and changes; the command names sessions as rename does.
describe("conch agent teams", () => {
  test("a session named by its label reaches the daemon as its id, and the groups print a line each", async () => {
    const sent: FocusGroupsRequest[] = [];
    const focusGroups: McpDependencies["focusGroups"] = async (_socket, request) => {
      sent.push(request);
      return { ok: true, reply: {
        kind: "focus-groups",
        done: "put s-beta in Ship",
        groups: [{ id: "group:ship", name: "Ship", priority: "top", sessions: [{ id: "s-beta", label: "Beta" }], notRunning: 2 }, { id: "group:later", name: "Later", priority: "shelf", sessions: [], notRunning: 0 }],
        ungrouped: 1,
      } };
    };
    const added = await agent(["teams", "add", "Ship", "Beta"], { deps: { focusGroups } });
    expect(added.code).toBe(0);
    expect(sent).toEqual([{ kind: "focus-groups", action: "add", group: "Ship", sessions: ["s-beta"] }]);
    expect(added.out).toContain('Ship (top) group:ship: s-beta "Beta"');
    expect(added.out).toContain("Later (shelf) group:later");
    expect(added.logged).toMatchObject([{ tool: "conch_focus_groups", outcome: "ok", via: "cli" }]);
  });

  test("what the daemon can't do is the agent's to correct, and with no daemon nothing changed", async () => {
    const refusedChange = await agent(["teams", "priority", "Nowhere", "top"], {
      deps: { focusGroups: async () => ({ ok: true, reply: { kind: "focus-groups-error", error: "example refusal" } }) },
    });
    expect(refusedChange.code).toBe(AGENT_EXIT["input-error"]);
    expect(refusedChange.err).toContain("example refusal");
    const down = await agent(["teams"], { deps: { focusGroups: async () => ({ ok: false, reason: "daemon-down" }) } });
    expect(down.code).toBe(AGENT_EXIT.failed);
    expect(down.out).toBe("");
  });
});

describe("conch agent, from a shell", () => {
  test("whoami says which session conch takes the shell for, and how it knows", async () => {
    const mine = await agent(["whoami"]);
    expect(mine.code).toBe(0);
    expect(mine.out.split("\n")).toEqual([
      "caller: verified",
      "session: s-alpha",
      "label: Alpha",
      "backend: claude",
      "cwd: /work/alpha",
      "via: process tree: this shell runs under pid 500, the session's own process",
    ]);
    const nobody = await agent(["whoami"], { caller: unverifiedShell });
    expect(nobody.code).toBe(0);
    expect(nobody.out).toContain("caller: unverified");
    expect(nobody.out).toContain("reason: no live session conch knows started pid 4242");
  });

  test("a command on your own session runs as that session, and is refused, saying why, when conch can't tell", async () => {
    const mine = await agent(["deliverables"]);
    expect(mine.code).toBe(0);
    expect(mine.out).toContain("sessionId: s-alpha");
    expect(mine.out).toContain('- id=r-1 artifact=a-1 version=1 kind=page summary="The pricing page" link=/work/alpha/pricing.html at=900 superseded=false');
    const nobody = await agent(["deliverables"], { caller: unverifiedShell });
    expect(nobody.code).toBe(AGENT_EXIT.refused);
    expect(nobody.err).toContain("conch cannot verify which session is calling (no live session conch knows started pid 4242)");
    expect(nobody.err).toContain("The conch_run tool runs the same command with your MCP server's own proof of who you are (command: \"deliverables\")");
    expect(nobody.out).toBe("");
  });

  test("every command is logged as the tool it runs, marked via cli, under the verified session", async () => {
    const { logged, out } = await agent(["deliverables", "--json"]);
    // 2026-11-11: with what it printed, in bytes, as an MCP call logs what it answered.
    expect(logged).toEqual([{ ts: 2_000, tool: "conch_deliverables", session: "s-alpha", backend: "claude", ms: expect.any(Number), outcome: "ok", via: "cli", bytes: Buffer.byteLength(out) }]);
    // A command named but called wrong is the agent's input error, under the tool's name, as a bad tool call was.
    const wrong = await agent(["capture", "https://x.dev", "--sel", ".a"]);
    expect(wrong.code).toBe(AGENT_EXIT["input-error"]);
    expect(wrong.err).toContain("unknown option --sel");
    expect(wrong.err).toContain("usage: conch agent capture <url>");
    expect(wrong.logged).toMatchObject([{ tool: "conch_capture", outcome: "input-error", via: "cli", bytes: Buffer.byteLength(wrong.err) }]);
  });

  test("a session name that matches none lists the live sessions, which the log leaves out", async () => {
    const missing = await agent(["tail", "Gamma"]);
    expect(missing.code).toBe(AGENT_EXIT["input-error"]);
    expect(missing.err).toContain('no live session matching "Gamma"; live sessions: s-alpha "Alpha", s-beta "Beta"');
    expect(missing.err).toContain("usage: conch agent tail <session>");
    expect(missing.logged[0]!.error).toBe('no live session matching "<session>"');
  });

  test("relative paths are the shell's folder's", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "conch-agent-folders-")));
    const recorded: Array<{ id: string; folders: readonly string[] }> = [];
    const result = await agent(["folders", "."], { cwd: folder, deps: { setWorkingFolders: (id, folders) => void recorded.push({ id, folders }) } });
    expect(result.code).toBe(0);
    expect(recorded).toEqual([{ id: "s-alpha", folders: [folder] }]);
  });

  test("help is printed whole, and --json prints the answer as one line of JSON", async () => {
    const help = await agent(["help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("conch agent <command> [--json]");
    const json = await agent(["whoami", "--json"]);
    expect(JSON.parse(json.out)).toMatchObject({ caller: "verified", session: "s-alpha" });
    expect(json.out).not.toContain("\n");
  });
});

describe("conch bug", () => {
  const report = ["bug", "The pill never lit after a publish", "--happened", "publish said filed, no pill", "--expected", "the Ready pill", "--area", "publish"];

  test("the daemon files it and the answer gives the ticket's number; it carries the verified session", async () => {
    const sent: BugReportRequest[] = [];
    const filed = await agent(report, {
      deps: {
        fileBug: async (_socket, request) => {
          sent.push(request);
          return { ok: true, reply: { kind: "bug-filed", outcome: "opened", ticket: 48, status: "open", count: 1, sessions: 1, said: "filed as #48, a new ticket in Settings › Failures on this Mac" } };
        },
      },
    });
    expect(filed.code).toBe(0);
    expect(filed.out).toContain("ticket: 48");
    expect(filed.out).toContain("outcome: opened");
    expect(filed.out).toContain("session: s-alpha");
    expect(sent).toEqual([expect.objectContaining({
      kind: "bug-report",
      from: "s-alpha",
      report: { title: "The pill never lit after a publish", happened: "publish said filed, no pill", expected: "the Ready pill", area: "publish" },
      via: expect.stringContaining("process tree"),
      backend: "claude",
    })]);
    expect(filed.logged).toMatchObject([{ tool: "conch_bug", outcome: "ok", via: "cli" }]);
  });

  test("from a shell conch can't tie to a session it is filed under none, and says so", async () => {
    const sent: BugReportRequest[] = [];
    const filed = await agent(report, {
      caller: unverifiedShell,
      deps: { fileBug: async (_socket, request) => (sent.push(request), { ok: true, reply: { kind: "bug-filed", outcome: "counted", ticket: 48, status: "open", count: 2, sessions: 1, said: "…" } }) },
    });
    expect(filed.code).toBe(0);
    expect(sent[0]!.from).toBe("unverified");
    expect(sent[0]!.via).toBe("unverified: no live session conch knows started pid 4242");
    expect(filed.out).toContain("filed under no session");
  });

  test("its words are checked before anything is sent, and a refusal is the daemon's", async () => {
    const missing = await agent(["bug", "Something broke", "--expected", "it works"]);
    expect(missing.code).toBe(AGENT_EXIT["input-error"]);
    expect(missing.err).toContain("happened is missing: --happened says what you saw");
    const limited = await agent(report, { deps: { fileBug: async () => ({ ok: true, reply: { kind: "bug-error", refused: true, error: "refused: this session has filed 5 bugs in the last hour, the most it may." } }) } });
    expect(limited.code).toBe(AGENT_EXIT.refused);
    expect(limited.err).toContain("filed 5 bugs in the last hour");
  });

  test("a daemon older than conch bug: nothing is filed, and it says so rather than that it may have been", async () => {
    const written: unknown[] = [];
    const older = await agent(report, { deps: { fileBug: async () => ({ ok: false, reason: "older" }), recordBugOffline: (record) => void written.push(record) } });
    expect(older.code).toBe(AGENT_EXIT.failed);
    expect(older.err).toContain("conch's daemon is older than conch bug and can't file it, so nothing was filed");
    expect(written).toEqual([]);
  });

  test("the daemon down: the report goes in conch's records, for the desk to file when it starts", async () => {
    const written: unknown[] = [];
    const offline = await agent(report, {
      deps: {
        fileBug: async () => ({ ok: false, reason: "daemon-down" }),
        recordBugOffline: (record) => void written.push(record),
      },
    });
    expect(offline.code).toBe(0);
    expect(offline.out).toContain("outcome: recorded");
    expect(offline.out).toContain("no ticket number yet");
    expect(written).toEqual([expect.objectContaining({ source: "bug", operation: "publish", message: "The pill never lit after a publish", sessionId: "s-alpha" })]);
  });
});

describe("which session a shell is", () => {
  const table = (entries: Array<[number, number, string]>) => async () => ({
    parents: new Map(entries.map(([pid, ppid]) => [pid, ppid])),
    names: new Map(entries.map(([pid, , name]) => [pid, name])),
  });

  test("the nearest session above the shell, read cheaply when it is Claude's", async () => {
    const asked: boolean[] = [];
    const found = await shellIdentity({
      pid: 900,
      env: {},
      claudeDir: CONFIG.claudeDir,
      table: table([[900, 800, "bun"], [800, 500, "zsh"], [500, 1, "claude"]]),
      snapshot: async (skipCodex) => (asked.push(skipCodex), snapshotOf([alpha])),
    });
    expect(found).toEqual({ binding: { status: "verified", session: alpha }, via: "process tree: this shell runs under pid 500, the session's own process", pid: 500 });
    // Claude's sessions alone: the Codex probe a fresh process can't afford was never run.
    expect(asked).toEqual([true]);
  });

  test("a Codex between the shell and that Claude is read again in full, and the Codex wins", async () => {
    const codex: SessionInfo = { sessionId: "codex-1", pid: 850, backend: "codex" };
    const found = await shellIdentity({
      pid: 900,
      env: {},
      claudeDir: CONFIG.claudeDir,
      table: table([[900, 850, "bun"], [850, 500, "/opt/homebrew/bin/codex"], [500, 1, "claude"]]),
      snapshot: async (skipCodex) => snapshotOf(skipCodex ? [alpha] : [alpha, codex]),
    });
    expect(found.binding).toEqual({ status: "verified", session: codex });
  });

  test("a Codex is its executable, or node running its script; a shell that only mentions it is not", () => {
    expect(isCodexCommand("/opt/homebrew/Caskroom/codex/0.167.1/bin/codex --yolo")).toBe(true);
    expect(isCodexCommand("node /usr/local/lib/node_modules/@openai/codex/bin/codex.js")).toBe(true);
    expect(isCodexCommand("codex app-server")).toBe(true);
    expect(isCodexCommand("/bin/zsh -c eval 'conch agent tail codex-thread'")).toBe(false);
    expect(isCodexCommand("claude --resume x")).toBe(false);
  });

  test("no session above the shell (the owner's terminal) is unverified, with why", async () => {
    const found = await shellIdentity({ pid: 900, env: {}, claudeDir: CONFIG.claudeDir, table: table([[900, 1, "zsh"]]), snapshot: async () => snapshotOf([alpha]) });
    expect(found.binding).toEqual({ status: "unverified", reason: "no live session conch knows started pid 900" });
  });

  test("under a Codex app-server, CODEX_THREAD_ID names the thread, and only one that app-server hosts", async () => {
    const thread = (id: string, appServer: number): SessionInfo => ({ sessionId: id, backend: "codex", noTerminal: appServerNoTerminal(appServer) });
    const infos = [thread("t-1", 700), thread("t-2", 700), thread("t-9", 701)];
    const parents = async () => new Map([[900, 700], [700, 1]]);
    const shell = (env: Record<string, string>) => sessionForShell({ pid: 900, env, infos, claudeDir: CONFIG.claudeDir, parents });
    expect((await shell({ [CODEX_THREAD_ENV]: "t-2" })).binding).toEqual({ status: "verified", session: infos[1] });
    expect((await shell({ [CODEX_THREAD_ENV]: "t-2" })).via).toBe("CODEX_THREAD_ID, one of the threads Codex app-server pid 700 hosts");
    // A thread of another app-server is no proof, whatever the variable says.
    expect((await shell({ [CODEX_THREAD_ENV]: "t-9" })).binding).toEqual({
      status: "unverified", reason: "CODEX_THREAD_ID t-9 is not a thread the Codex app-server above this shell (pid 700) hosts",
    });
    const none = (await shell({})).binding;
    expect(none.status).toBe("unverified");
    expect(none.status === "unverified" && none.reason).toContain("this shell has no CODEX_THREAD_ID to say which");
  });
});

describe("the MCP that is left", () => {
  test("a session started now is listed publishing and conch_run; one a hand-off serves keeps the moved tools it had", () => {
    expect(listedMcpTools().map((tool) => tool.name)).toEqual(["review_to_front", "conch_run"]);
    // A server older than this one, which listed every tool: the session keeps them all, so a call under way still lands.
    expect(listedMcpTools({}).map((tool) => tool.name)).toEqual(MCP_TOOLS.map((tool) => tool.name));
    // A server that said what it listed: those, and no more.
    expect(listedMcpTools({ inherited: ["review_to_front", "conch_run"] }).map((tool) => tool.name)).toEqual(["review_to_front", "conch_run"]);
    expect(listedMcpTools({ inherited: ["browser_open", "conch_sessions"] }).map((tool) => tool.name)).toEqual(["conch_sessions", "review_to_front", "browser_open", "conch_run"]);
  });

  test("a server that still lists a moved tool says, the first time it is called, which command it is now", async () => {
    const handlers = createMcpToolHandlers(CONFIG, dependencies());
    const context = { listed: listedMcpTools({}), movedHinted: new Set<string>() };
    const call = (id: number) => dispatchJsonRpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "conch_on_screen", arguments: {} } }, handlers, undefined, context);
    const first = (await call(1))?.result as { content: Array<{ text: string }> };
    expect(first.content).toHaveLength(2);
    expect(first.content[1]!.text).toContain("`conch agent on-screen`");
    expect(((await call(2))?.result as { content: unknown[] }).content).toHaveLength(1);
    // A session started now is told nothing: it never had the tool.
    const fresh = (await dispatchJsonRpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "conch_on_screen", arguments: {} } }, handlers))?.result as { content: unknown[] };
    expect(fresh.content).toHaveLength(1);
  });

  test("tools/list is the server's own list, and a CLI-only command is never a tool", async () => {
    const lines: string[] = [];
    const input = new Blob([
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "conch_bug", arguments: {} } })}\n`,
    ]).stream();
    await runMcpServer({ handlers: createMcpToolHandlers(CONFIG, dependencies()), input, writeLine: (line) => void lines.push(line), callLog: false });
    const [list, bug] = lines.map((line) => JSON.parse(line));
    expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["review_to_front", "conch_run"]);
    expect(bug.error).toEqual({ code: -32602, message: 'Unknown tool "conch_bug"' });
  });

  test("conch_run runs the command with this server's verified caller, answers its text, and logs the tool it ran", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "conch-run-log-")), "mcp-usage.jsonl");
    const log = new McpCallLog({ path, caller: async () => ({ session: "s-alpha", backend: "claude" }) });
    const handlers = createMcpToolHandlers(CONFIG, dependencies({ parentPid: () => 500 }));
    const run = async (command: string) => (await dispatchJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "conch_run", arguments: { command } } }, handlers, log.observe))?.result as { content: Array<{ text: string }>; isError?: boolean };
    const whoami = await run("conch agent whoami");
    expect(whoami.isError).toBeUndefined();
    expect(whoami.content[0]!.text).toContain("via: this MCP server's parent process, which is the session");
    expect((await run("deliverables --json")).content[0]!.text).toStartWith('{"sessionId":"s-alpha"');
    const wrong = await run("capture https://x.dev --sel .a");
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0]!.text).toContain("unknown option --sel");
    expect(wrong.content[0]!.text).toContain("usage: conch agent capture");
    const missing = await run('tail "Gamma"');
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain('live sessions: s-alpha "Alpha"');
    expect((await run("help")).content[0]!.text).toContain("conch agent <command> [--json]");
    await log.flush();
    expect(readMcpCalls(path).map(({ tool, outcome, via }) => ({ tool, outcome, via }))).toEqual([
      { tool: "conch_whoami", outcome: "ok", via: "run" },
      { tool: "conch_deliverables", outcome: "ok", via: "run" },
      { tool: "conch_run", outcome: "input-error", via: undefined },
      { tool: "conch_transcript_tail", outcome: "input-error", via: "run" },
      { tool: "conch_run", outcome: "ok", via: undefined },
    ]);
  });
});
