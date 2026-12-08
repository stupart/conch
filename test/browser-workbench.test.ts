import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addBrowserProfile,
  cachedBrowserSignIns,
  checkBrowserProfileName,
  DEFAULT_BROWSER_PROFILE,
  findBrowserProfile,
  readBrowserProfiles,
  siteOfHost,
  type BrowserProfile,
  type BrowserProfileSignIns,
} from "../src/browser-profiles.ts";
import {
  BROWSER_APP_DOWN,
  BROWSER_KINDS,
  BROWSER_OPEN_RESOLVE_MS,
  BROWSER_TABS_PER_SESSION,
  BrowserWorkbench,
  pausedRefusal,
  createBrowserService,
  decodeBrowserMessage,
  fileTabStore,
  BROWSER_CLI_USAGE,
  requestBrowser,
  runBrowserCli,
  withBrowserState,
  writeReadFile,
  type BrowserMessage,
  type BrowserSend,
  type BrowserTab,
} from "../src/browser-workbench.ts";
import { sessionForCallerPid, type CallerBinding } from "../src/caller-session.ts";
import { appServerNoTerminal } from "../src/codex-threads.ts";
import { createControlServer, type ControlApplication } from "../src/control-server.ts";
import { captureFolder } from "../src/page-capture.ts";
import { isMacAppOnlyRequest } from "../src/phone-bridge.ts";
import type { SessionInfo } from "../src/sessions.ts";

/**
 * The Workbench's daemon half (src/browser-workbench.ts, browser-profiles.ts, caller-session.ts): the profiles, the
 * control messages and who may send them, the command channel to the Mac app (driven here by a pretend app over a real
 * control socket), and how agent B's `open` finds the session that ran it. The app's page script is held to the rules
 * about secrets in workbench-script.test.ts; the MCP tools in mcp.test.ts.
 */

const scratch = mkdtempSync(join(tmpdir(), "conch-workbench-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const fresh = (name: string) => mkdtempSync(join(scratch, `${name}-`));
const WORK = "7d4e1c2a-9b3f-4a5e-8c6d-0f1e2d3c4b5a";
/** The tab ids a refusal names, each once, in order. */
const tabsNamed = (text: string) => [...new Set(text.match(/tab-[0-9a-f]{8}/g) ?? [])];

/** A real PNG header (the daemon reads the size from it), then filler. */
function pngBytes(width: number, height: number): Buffer {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

describe("browser profiles: one per account, the default built in", () => {

  test("add makes a UUID profile, stored without the default, its owner's alone", () => {
    const file = join(fresh("p"), "conf", "browser-profiles.json");
    const added = addBrowserProfile("  Work ", file, () => WORK.toUpperCase());
    expect(added).toEqual({ added: true, profile: { id: WORK, name: "Work" }, profiles: [{ id: "default", name: "Default" }, { id: WORK, name: "Work" }] });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ id: WORK, name: "Work" }]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readBrowserProfiles(file)).toEqual(added.profiles);
  });

  test("add is idempotent by name, ignoring case, and the default's name is the default", () => {
    const file = join(fresh("p"), "browser-profiles.json");
    let minted = 0;
    const mint = () => { minted += 1; return crypto.randomUUID(); };
    const first = addBrowserProfile("Work", file, mint);
    const again = addBrowserProfile("WORK", file, mint);
    expect(again).toEqual({ added: false, profile: first.profile, profiles: first.profiles });
    expect(addBrowserProfile("default", file, mint)).toMatchObject({ added: false, profile: { id: "default", name: "Default" } });
    expect(minted).toBe(1);
    expect(readBrowserProfiles(file)).toHaveLength(2);
  });

  test("a name is 1-60 printable characters on one line", () => {
    expect(checkBrowserProfileName("Personal")).toEqual({ ok: true, name: "Personal" });
    expect(checkBrowserProfileName("é".repeat(60))).toMatchObject({ ok: true });
    for (const bad of ["", "   ", "x".repeat(61), "Work\nPersonal", "tab\there", "bell\u0007", "line sep", 42, null]) {
      expect(checkBrowserProfileName(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: "a profile's name must be 1–60 printable characters" });
    }
    expect(() => addBrowserProfile("", join(fresh("p"), "x.json"))).toThrow("printable");
  });

  test("a hand-edited file never takes the browser away: bad entries are skipped, the default is always first", () => {
    const file = join(fresh("p"), "browser-profiles.json");
    writeFileSync(file, "{not json");
    expect(readBrowserProfiles(file)).toEqual([{ id: "default", name: "Default" }]);
    writeFileSync(file, JSON.stringify([
      { id: WORK, name: "Work" },
      { id: WORK, name: "Again" },
      { id: "default", name: "Mine" },
      { id: "not-a-uuid", name: "Bad" },
      { id: crypto.randomUUID(), name: "work" },
      { id: crypto.randomUUID(), name: "" },
      "nope",
    ]));
    expect(readBrowserProfiles(file)).toEqual([{ id: "default", name: "Default" }, { id: WORK, name: "Work" }]);
  });

  test("a profile is named by id or by name, ignoring case", () => {
    const profiles = [{ ...DEFAULT_BROWSER_PROFILE }, { id: WORK, name: "Work" }];
    expect(findBrowserProfile(profiles, "work")?.id).toBe(WORK);
    expect(findBrowserProfile(profiles, WORK.toUpperCase())?.name).toBe("Work");
    expect(findBrowserProfile(profiles, "Default")?.id).toBe("default");
    expect(findBrowserProfile(profiles, "Personal")).toBeUndefined();
  });
});

describe("the control messages, checked field by field, and the phone's to send none of them", () => {
  test("each kind decodes to its shape", () => {
    expect(decodeBrowserMessage({ kind: "browser-profiles", action: "list" })).toEqual({ kind: "browser-profiles", action: "list" });
    expect(decodeBrowserMessage({ kind: "browser-profiles", action: "add", name: "Work" })).toEqual({ kind: "browser-profiles", action: "add", name: "Work" });
    expect(decodeBrowserMessage({ kind: "browser-open", url: "https://acme.dev", callerPid: 4242 })).toBeNull();
    expect(decodeBrowserMessage({ kind: "browser-command", sessionId: "s1", op: "type", tab: "tab-1a2b3c4d", target: "Email", text: "a@b.c", submit: true, extra: 1 }))
      .toEqual({ kind: "browser-command", sessionId: "s1", op: "type", tab: "tab-1a2b3c4d", target: { auto: "Email" }, text: "a@b.c", submit: true });
    expect(decodeBrowserMessage({ kind: "browser-command", sessionId: "s1", op: "click", target: { ref: "e3" } }))
      .toEqual({ kind: "browser-command", sessionId: "s1", op: "click", target: { ref: "e3" } });
    // 2026-11-11: a read of one part names it by a selector, and by nothing else; a read naming nothing reads it all.
    expect(decodeBrowserMessage({ kind: "browser-command", sessionId: "s1", op: "read", target: { selector: " main .docs " } }))
      .toEqual({ kind: "browser-command", sessionId: "s1", op: "read", target: { selector: "main .docs" } });
    expect(decodeBrowserMessage({ kind: "browser-command", sessionId: "s1", op: "read", target: { ref: "e3" } }))
      .toEqual({ refused: "a read's target is {selector}: the part of the page to read" });
    expect(decodeBrowserMessage({ kind: "browser-command", sessionId: "s1", op: "read", target: "main" }))
      .toEqual({ refused: "a read's target is {selector}: the part of the page to read" });
    expect(decodeBrowserMessage({ kind: "browser-command", sessionId: "s1", op: "read" }))
      .toEqual({ kind: "browser-command", sessionId: "s1", op: "read" });
    expect(decodeBrowserMessage({ kind: "browser-answer", request: "r1", ack: true })).toEqual({ kind: "browser-answer", request: "r1", ack: true });
    expect(decodeBrowserMessage({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", url: "https://acme.dev/", title: "Acme", closed: true }))
      .toEqual({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", url: "https://acme.dev/", title: "Acme", closed: true });
    expect(decodeBrowserMessage({ kind: "page-capture" })).toBeNull();
    expect(decodeBrowserMessage("browser-open")).toBeNull();
    // The user's own: a tab he opens, blank or at an address, and his hand on one (paused, or a blank one's profile).
    expect(decodeBrowserMessage({ kind: "browser-tab-open", sessionId: "s1", profile: "default", extra: 1 }))
      .toEqual({ kind: "browser-tab-open", sessionId: "s1", profile: "default" });
    expect(decodeBrowserMessage({ kind: "browser-tab-open", sessionId: "s1", url: "" })).toEqual({ kind: "browser-tab-open", sessionId: "s1" });
    expect(decodeBrowserMessage({ kind: "browser-tab-open", sessionId: "s1", url: "https://acme.dev/" }))
      .toEqual({ kind: "browser-tab-open", sessionId: "s1", url: "https://acme.dev/" });
    expect(decodeBrowserMessage({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", paused: false, profile: WORK }))
      .toEqual({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", paused: false, profile: WORK });
    // An agent's ask, its reason trimmed; and the user's Done on it.
    expect(decodeBrowserMessage({ kind: "browser-command", sessionId: "s1", op: "ask", tab: "tab-1a2b3c4d", reason: " Sign in to Mobbin " }))
      .toEqual({ kind: "browser-command", sessionId: "s1", op: "ask", tab: "tab-1a2b3c4d", reason: "Sign in to Mobbin" });
    expect(decodeBrowserMessage({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", askDone: true }))
      .toEqual({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", askDone: true });
    expect(decodeBrowserMessage({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", askDone: "yes" }))
      .toEqual({ kind: "browser-tab-event", tab: "tab-1a2b3c4d" });
  });

  test("a malformed one is refused with why", () => {
    const refused = (value: unknown) => {
      const decoded = decodeBrowserMessage(value);
      return decoded && "refused" in decoded ? decoded.refused : `not refused: ${JSON.stringify(decoded)}`;
    };
    expect(refused({ kind: "browser-profiles", action: "remove" })).toBe('action must be "list" or "add"');
    expect(refused({ kind: "browser-profiles", action: "add" })).toBe("add needs the profile's name");
    expect(refused({ kind: "browser-command", op: "read" })).toBe("browser-command needs its session");
    expect(refused({ kind: "browser-command", sessionId: "s1", op: "eval" })).toContain("op must be one of");
    expect(refused({ kind: "browser-command", sessionId: "s1", op: "close" })).toBe("close names the tab it closes");
    expect(refused({ kind: "browser-command", sessionId: "s1", op: "read", tab: "../x" })).toBe("tab must be a tab's id");
    expect(refused({ kind: "browser-command", sessionId: "s1", op: "click", target: { ref: "e1", text: "x" } })).toContain("exactly one of");
    expect(refused({ kind: "browser-command", sessionId: "s1", op: "type", target: "Email", text: "x".repeat(4001) })).toContain("text must be up to");
    for (const reason of [undefined, "", "  ", "x".repeat(81), "two\nlines", 7]) {
      expect(refused({ kind: "browser-command", sessionId: "s1", op: "ask", reason }), String(reason)).toContain("reason must be one short line of 1 to 80 printable characters");
    }
    expect(refused({ kind: "browser-tab-event" })).toBe("a tab event names its tab");
    expect(refused({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", paused: "yes" })).toBe("paused must be true or false");
    expect(refused({ kind: "browser-tab-event", tab: "tab-1a2b3c4d", profile: "a\nb" })).toBe("profile must name a profile");
    expect(refused({ kind: "browser-tab-open" })).toBe("a new tab names its session");
    expect(refused({ kind: "browser-tab-open", sessionId: "s1", url: "file:///etc/hosts" })).toBe("url must be an http(s) URL");
  });

  test("every kind is the Mac app's, the CLI's or an agent's on this Mac: a phone sends none, shaped or not", () => {
    const shaped: Record<string, Record<string, unknown>> = {
      "browser-profiles": { action: "add", name: "Work" },
      "browser-open": { url: "https://acme.dev", callerPid: 4242 },
      "browser-command": { sessionId: "s1", op: "read" },
      "browser-answer": { request: "r1", ack: true },
      "browser-tab-event": { tab: "tab-1a2b3c4d", closed: true },
      "browser-tab-open": { sessionId: "s1" },
    };
    for (const kind of [...BROWSER_KINDS, "browser-open"]) {
      expect(isMacAppOnlyRequest({ kind, ...shaped[kind] }), kind).toBe(true);
      expect(isMacAppOnlyRequest({ kind, bogus: true }), `${kind} malformed`).toBe(true);
      expect(isMacAppOnlyRequest({ kind: "control-envelope", body: { kind, ...shaped[kind] } }), `${kind} enveloped`).toBe(true);
    }
  });
});

describe("which session ran a process: walked up to the agent, as the MCP server finds its own caller", () => {
  const claude: SessionInfo = { sessionId: "claude-1", pid: 500, backend: "claude" };
  const other: SessionInfo = { sessionId: "claude-2", pid: 600, backend: "claude" };
  // open shim 900 → zsh 800 → claude 500 → Terminal 100 → launchd 1
  const parents = new Map([[900, 800], [800, 500], [500, 100], [100, 1], [950, 700], [700, 650], [650, 1]]);
  const resolve = (pid: unknown, infos: SessionInfo[], read?: (path: string) => Promise<string>) =>
    sessionForCallerPid(pid, { infos, claudeDir: "/virtual/claude", parents: async () => parents, read: read ?? (async () => { throw new Error("no file"); }) });

  test("a filtered headless registry process is explained and cannot bind to a terminal with the same session id", async () => {
    const read = async (path: string) => {
      if (path.endsWith("/700.json")) return JSON.stringify({ sessionId: "claude-1", kind: "interactive", entrypoint: "sdk-cli" });
      throw new Error("no file");
    };
    expect(await resolve(950, [claude], read)).toMatchObject({ status: "unverified", excluded: { kind: "interactive", entrypoint: "sdk-cli" } });
    const headless = async (path: string) => path.endsWith("/700.json")
      ? JSON.stringify({ sessionId: "job-1", kind: "headless", entrypoint: "cli" }) : Promise.reject(new Error("no file"));
    expect(await resolve(950, [claude], headless)).toMatchObject({ status: "unverified", excluded: { kind: "headless", entrypoint: "cli" } });
  });

  test("the nearest session process above the caller is its session", async () => {
    expect(await resolve(900, [claude, other])).toEqual({ status: "verified", session: claude });
    // The agent itself calling.
    expect(await resolve(500, [claude, other])).toEqual({ status: "verified", session: claude });
    // A Codex its Bash tool started is the Codex, not the Claude above it.
    const codex: SessionInfo = { sessionId: "codex-1", pid: 800, backend: "codex" };
    expect(await resolve(900, [claude, codex])).toEqual({ status: "verified", session: codex });
  });

  test("a background session with no pid on its row is found by its registry file", async () => {
    const background: SessionInfo = { sessionId: "bg-1", backend: "claude" };
    const read = async (path: string) => {
      if (path === "/virtual/claude/sessions/700.json") return JSON.stringify({ sessionId: "bg-1" });
      throw new Error("no file");
    };
    expect(await resolve(950, [claude, background], read)).toEqual({ status: "verified", session: background });
    // A file naming a session conch doesn't know is a refusal, not a walk past it.
    const stranger = async (path: string) => (path.endsWith("/700.json") ? JSON.stringify({ sessionId: "gone" }) : Promise.reject(new Error("no")));
    expect(await resolve(950, [claude], stranger)).toEqual({ status: "unverified", reason: "pid 700 (an ancestor of 950) is not a live session conch knows" });
  });

  test("a pid several rows share, or a Codex app-server's, can't say which: refused", async () => {
    const twin: SessionInfo = { sessionId: "claude-1b", pid: 500, backend: "claude" };
    expect(await resolve(900, [claude, twin])).toMatchObject({ status: "unverified", reason: expect.stringContaining("runs 2 sessions") });
    const thread: SessionInfo = { sessionId: "thread-1", backend: "codex", noTerminal: appServerNoTerminal(500) };
    expect(await resolve(900, [thread])).toMatchObject({ status: "unverified", reason: expect.stringContaining("Codex app-server") });
  });

  test("no session above it, or no pid at all: refused", async () => {
    expect(await resolve(950, [claude])).toEqual({ status: "unverified", reason: "no live session conch knows started pid 950" });
    expect(await resolve(1, [claude])).toEqual({ status: "unverified", reason: "callerPid must be the calling process's pid" });
    expect(await resolve("500", [claude])).toMatchObject({ status: "unverified" });
  });
});

/** A control server with the Workbench behind it, as the daemon wires it, and a pretend Mac app reading the sessions file. */
async function served(options: { appRunning?: () => boolean; ackMs?: number; timeoutMs?: number; binding?: CallerBinding; store?: string; live?: string[]; signIns?: () => Map<string, BrowserProfileSignIns>; tell?: (sessionId: string, text: string) => void; now?: () => number; readFiles?: string } = {}) {
  const dir = mkdtempSync("/tmp/conch-wb-");
  const socketPath = join(dir, "s.sock");
  const folder = captureFolder(join(dir, "captures"));
  const profilesFile = join(dir, "browser-profiles.json");
  let profiles: BrowserProfile[] = readBrowserProfiles(profilesFile);
  let published = 0;
  const workbench = new BrowserWorkbench({
    publish: () => { published += 1; },
    folder: () => folder,
    now: options.now ?? Date.now,
    profiles: () => profiles,
    // The app's stand-in here answers as soon as it can: room for a loaded Mac's pauses, which the 2 s ack and 4 s
    // command these had did not leave (2026-12-08). A test of the deadlines passes its own.
    ackMs: options.ackMs ?? 10_000,
    timeoutMs: options.timeoutMs ?? 15_000,
    ...(options.appRunning ? { appRunning: options.appRunning } : {}),
    ...(options.store ? { store: fileTabStore(options.store) } : {}),
  });
  const callers: number[] = [];
  const service = createBrowserService({
    workbench,
    profiles: () => profiles,
    addProfile: (name) => {
      const added = addBrowserProfile(name, profilesFile);
      profiles = added.profiles;
      return added;
    },
    resolveCaller: async (pid) => {
      callers.push(pid);
      return options.binding ?? { status: "verified", session: { sessionId: "session-1", pid: 500 } };
    },
    publish: () => { published += 1; },
    ...(options.appRunning ? { appRunning: options.appRunning } : {}),
    ...(options.live ? { liveSession: (id: string) => options.live!.includes(id) } : {}),
    ...(options.signIns ? { signIns: options.signIns } : {}),
    ...(options.tell ? { tell: options.tell } : {}),
    ...(options.readFiles ? { writeRead: (read: Record<string, unknown>, tab: string) => writeReadFile(read, tab, options.readFiles) } : {}),
  });
  const server = createControlServer({
    socketPath,
    ownerDeviceId: "mac",
    log: () => {},
    sessions: { resolve: (value) => value, current: () => ({ published: false }) },
    application: {} as unknown as ControlApplication,
    browser: service,
  });
  expect(await server.start()).toBe(true);
  const exchange = (value: unknown) => new Promise<Record<string, any>>((resolve, reject) => {
    const socket = connect({ path: socketPath });
    let data = "";
    socket.on("data", (chunk) => { data += chunk.toString(); });
    socket.on("end", () => resolve(JSON.parse(data)));
    socket.on("error", reject);
    socket.write(`${JSON.stringify(value)}\n`);
  });
  /** What the sessions file says: the daemon's state, with the Workbench's. */
  const sessionsFile = () => JSON.parse(JSON.stringify(withBrowserState({ v: 1, rows: [] }, workbench)));
  /** The Mac app: once a command shows up on the file, ack it (hearing what to type), then answer it. */
  const app = async (answer: (request: Record<string, any>, typed: string | undefined) => Record<string, unknown>) => {
    let requests: Array<Record<string, any>> = [];
    while (!(requests = sessionsFile().browserRequests ?? []).length) await Bun.sleep(5);
    const request = requests[0]!;
    const ack = await exchange({ kind: "browser-answer", request: request.id, ack: true });
    expect(ack.kind).toBe("browser-ack");
    const reply = await exchange({ kind: "browser-answer", request: request.id, ...answer(request, ack.text) });
    return { request, ack, reply };
  };
  const command = (message: Omit<Extract<BrowserMessage, { kind: "browser-command" }>, "kind">) =>
    requestBrowser(socketPath, { kind: "browser-command", ...message } as BrowserMessage, 8_000);
  /** An agent's read of the current tab in the view it names, the app reading `page` whole into the file the daemon asked for. */
  const read = async (page: Record<string, unknown>, view: Record<string, unknown>) => {
    const [reply] = await Promise.all([
      command({ sessionId: "session-1", op: "read", view }),
      app((request) => {
        const path = join(request.folder, `${request.id}.read.json`);
        writeFileSync(path, JSON.stringify(page), { mode: 0o600 });
        return { result: { path, url: page.url, title: page.title } };
      }),
    ]);
    if (!reply.ok || reply.reply.kind !== "browser-result") throw new Error(JSON.stringify(reply));
    return reply.reply.result as Record<string, any>;
  };
  return {
    socketPath, folder, workbench, service, exchange, app, command, read, sessionsFile, callers, profilesFile,
    published: () => published,
    close: async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

describe("profiles over the socket", () => {
  test("list and add, as the Mac app's Settings and the CLI send them; add publishes the new list", async () => {
    const h = await served();
    try {
      expect(await requestBrowser(h.socketPath, { kind: "browser-profiles", action: "list" }, 5_000))
        .toEqual({ ok: true, reply: { kind: "browser-profiles", profiles: [{ id: "default", name: "Default" }] } });
      const before = h.published();
      const added = await requestBrowser(h.socketPath, { kind: "browser-profiles", action: "add", name: "Work" }, 5_000);
      if (!added.ok || added.reply.kind !== "browser-profiles") throw new Error(JSON.stringify(added));
      expect(added.reply.created).toMatchObject({ name: "Work", id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect(added.reply.profiles).toHaveLength(2);
      expect(h.published()).toBe(before + 1);
      // Again, in another case: the same profile, nothing new.
      const again = await requestBrowser(h.socketPath, { kind: "browser-profiles", action: "add", name: "work" }, 5_000);
      expect(again).toEqual({ ok: true, reply: { kind: "browser-profiles", profiles: added.reply.profiles, created: added.reply.created! } });
      expect(h.published()).toBe(before + 1);
      expect(h.sessionsFile().browserProfiles).toEqual(added.reply.profiles);
      expect(await h.exchange({ kind: "browser-profiles", action: "add", name: "x".repeat(61) }))
        .toEqual({ kind: "browser-error", error: "a profile's name must be 1–60 printable characters" });
    } finally {
      await h.close();
    }
  });
});

describe("agent B's open: a page an agent opens becomes a tab of its session", () => {
  test("the session from callerPid, a new tab on the sessions file, and the tab's id back", async () => {
    const h = await served();
    try {
      const reply = await h.exchange({ kind: "browser-open", url: "https://accounts.google.com/signin", callerPid: 4242 });
      expect(reply).toEqual({ kind: "browser-opened", tabId: expect.stringMatching(/^tab-[0-9a-f]{8}$/), sessionId: "session-1" });
      expect(h.callers).toEqual([4242]);
      const [tab] = h.sessionsFile().browserTabs;
      expect(tab).toMatchObject({ id: reply.tabId, sessionId: "session-1", url: "https://accounts.google.com/signin", profile: "default" });
      // No command: the app loads a new tab's address when it first sees it.
      expect(h.sessionsFile().browserRequests).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  test("no session, the app down, an unknown profile, or not http(s): a browser-error, and `open` does what it always did", async () => {
    const lost = await served({ binding: { status: "unverified", reason: "no live session conch knows started pid 4242" } });
    try {
      expect(await lost.exchange({ kind: "browser-open", url: "https://acme.dev", callerPid: 4242 }))
        .toEqual({ kind: "browser-error", error: "conch can't tell which session opened it: no live session conch knows started pid 4242" });
      expect(await lost.exchange({ kind: "browser-open", url: "file:///etc/hosts", callerPid: 4242 }))
        .toEqual({ kind: "browser-error", error: "url must be an http or https link" });
      expect(lost.sessionsFile().browserTabs).toEqual([]);
    } finally {
      await lost.close();
    }
    const down = await served({ appRunning: () => false });
    try {
      expect(await down.exchange({ kind: "browser-open", url: "https://acme.dev", callerPid: 4242 })).toEqual({ kind: "browser-error", error: BROWSER_APP_DOWN });
      expect(down.callers).toEqual([]);
    } finally {
      await down.close();
    }
    const h = await served();
    try {
      expect((await h.exchange({ kind: "browser-open", url: "https://acme.dev", callerPid: 4242, profile: "Personal" })).error)
        .toBe('there\'s no browser profile "Personal"; conch has "Default"');
    } finally {
      await h.close();
    }
  });
});

describe("agent B's open is answered inside the shim's wait", () => {
  test("a caller lookup that hangs is a browser-error, so the shim opens the link elsewhere", async () => {
    const workbench = new BrowserWorkbench({ publish: () => {}, folder: () => "/tmp", now: Date.now, profiles: () => [{ ...DEFAULT_BROWSER_PROFILE }] });
    const service = createBrowserService({
      workbench,
      profiles: () => [{ ...DEFAULT_BROWSER_PROFILE }],
      resolveCaller: () => new Promise(() => {}),
      resolveMs: 30,
      publish: () => {},
    });
    const started = Date.now();
    expect(await service.handle({ kind: "browser-open", url: "https://acme.dev", callerPid: 4242 }))
      .toEqual({ kind: "browser-error", error: "conch can't tell which session opened it: finding its session took too long" });
    // Its 30 ms, not the default: a loaded Mac's pause of a few seconds is no reason to fail.
    expect(Date.now() - started).toBeLessThan(BROWSER_OPEN_RESOLVE_MS);
    expect(workbench.tabs()).toEqual([]);
  });
});

describe("an agent's command, held open until the Mac app has run it", () => {
  test("open makes a tab, and the app's answer is its address and title", async () => {
    const h = await served();
    try {
      const [reply, { request }] = await Promise.all([
        h.command({ sessionId: "session-1", op: "open", url: "https://acme.dev/pricing" }),
        h.app(() => ({ result: { url: "https://acme.dev/pricing", title: "Pricing · Acme" } })),
      ]);
      expect(request).toMatchObject({ op: "open", url: "https://acme.dev/pricing", fresh: true, deadline: expect.any(Number) });
      if (!reply.ok || reply.reply.kind !== "browser-result") throw new Error(JSON.stringify(reply));
      expect(reply.reply.tab).toEqual({ id: request.tab, url: "https://acme.dev/pricing", title: "Pricing · Acme", profile: "default", profileName: "Default", current: true, openedBy: "agent" });
      expect(reply.reply.result).toEqual({ url: "https://acme.dev/pricing", title: "Pricing · Acme" });
      expect(h.sessionsFile().browserRequests).toBeUndefined();
      expect(h.sessionsFile().browserTabs[0]).toMatchObject({ id: request.tab, title: "Pricing · Acme" });
    } finally {
      await h.close();
    }
  });

  test("what an agent types is handed over in the ack's reply, never on the sessions file", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/login", "default");
      let fileDuring = "";
      const [reply, { request, ack }] = await Promise.all([
        h.command({ sessionId: "session-1", op: "type", target: { auto: "Email" }, text: "agent@example.com", submit: true }),
        h.app((_, typed) => {
          fileDuring = JSON.stringify(h.sessionsFile());
          return { result: { url: "https://acme.dev/home", title: "Home", typed: 'field "Email"', submitted: true } };
        }),
      ]);
      expect(request).toMatchObject({ op: "type", target: { auto: "Email" }, submit: true });
      expect(JSON.stringify(request)).not.toContain("agent@example.com");
      expect(fileDuring).not.toContain("agent@example.com");
      expect(ack).toEqual({ kind: "browser-ack", text: "agent@example.com" });
      expect(reply).toMatchObject({ ok: true, reply: { kind: "browser-result", op: "type", result: { url: "https://acme.dev/home", title: "Home", typed: 'field "Email"', submitted: true } } });
    } finally {
      await h.close();
    }
  });

  test("read comes back in its own shape: no secret's value, nothing the app adds on", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/login", "default");
      const [reply] = await Promise.all([
        h.command({ sessionId: "session-1", op: "read" }),
        h.app(() => ({
          result: {
            url: "https://acme.dev/login", title: "Sign in", text: "Sign in\n\n\n\nto Acme",
            links: [{ ref: "e1", text: "Docs", href: "https://acme.dev/docs" }, { ref: "bad ref", text: "x" }],
            buttons: [{ ref: "e2", text: "Sign in" }],
            fields: [{ ref: "e3", type: "password", name: "password", value: "hunter2-SECRET" }, { ref: "e4", type: "email", name: "email", value: "t@acme.dev" }],
            cookies: "session=abc123", localStorage: { token: "xyz" },
          },
        })),
      ]);
      if (!reply.ok || reply.reply.kind !== "browser-result") throw new Error(JSON.stringify(reply));
      expect(reply.reply.result).toEqual({
        url: "https://acme.dev/login", title: "Sign in", text: "Sign in\n\nto Acme",
        links: [{ ref: "e1", text: "Docs", href: "https://acme.dev/docs" }],
        buttons: [{ ref: "e2", text: "Sign in" }],
        fields: [{ ref: "e3", type: "password", name: "password" }, { ref: "e4", type: "email", name: "email", value: "t@acme.dev" }],
      });
      expect(JSON.stringify(reply)).not.toMatch(/hunter2|abc123|xyz/);
    } finally {
      await h.close();
    }
  });

  // 2026-11-11: `browser read --selector`: the part to read goes to the app on the request, and its headings come back.
  test("a read of one part puts its selector on the app's request, and the part and its headings come back", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/docs", "default");
      const [reply, { request }] = await Promise.all([
        h.command({ sessionId: "session-1", op: "read", target: { selector: "main" } }),
        h.app(() => ({ result: { url: "https://acme.dev/docs", title: "Docs", text: "Install", links: [], buttons: [], fields: [], headings: [{ level: 2, text: "Install" }], scope: "main" } })),
      ]);
      expect(request).toMatchObject({ op: "read", target: { selector: "main" } });
      if (!reply.ok || reply.reply.kind !== "browser-result") throw new Error(JSON.stringify(reply));
      expect(reply.reply.result).toMatchObject({ text: "Install", headings: [{ level: 2, text: "Install" }], scope: "main" });
    } finally {
      await h.close();
    }
  });

  test("a screenshot is a PNG of conch's own in the capture folder, held to a capture's rule", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/", "default");
      const [reply, { request }] = await Promise.all([
        h.command({ sessionId: "session-1", op: "screenshot" }),
        h.app((request) => {
          const path = join(request.folder, `${request.id}.png`);
          writeFileSync(path, pngBytes(2560, 1720));
          chmodSync(path, 0o600);
          return { result: { path, url: "https://acme.dev/", title: "Acme" } };
        }),
      ]);
      expect(request.folder).toBe(h.folder);
      expect(reply).toMatchObject({ ok: true, reply: { result: { path: join(h.folder, `${request.id}.png`), width: 2560, height: 1720, url: "https://acme.dev/", title: "Acme" } } });
      // Readable by others, or not where it was asked: refused.
      const [refused] = await Promise.all([
        h.command({ sessionId: "session-1", op: "screenshot" }),
        h.app((request) => {
          const path = join(request.folder, `${request.id}.png`);
          writeFileSync(path, pngBytes(10, 10));
          chmodSync(path, 0o644);
          return { result: { path } };
        }),
      ]);
      expect(refused).toEqual({ ok: true, reply: { kind: "browser-error", error: "the Mac app's screenshot was refused" } });
    } finally {
      await h.close();
    }
  });

  test("a command naming no tab runs in the session's most recent; another session's tab is refused", async () => {
    const h = await served();
    try {
      const first = h.workbench.open("session-1", "https://a.dev/", "default");
      await Bun.sleep(5);
      const second = h.workbench.open("session-1", "https://b.dev/", "default");
      const theirs = h.workbench.open("session-2", "https://c.dev/", "default");
      if (!first.ok || !second.ok || !theirs.ok) throw new Error("tabs");
      const [, { request }] = await Promise.all([
        h.command({ sessionId: "session-1", op: "click", target: { text: "Next" } }),
        h.app(() => ({ result: { url: "https://b.dev/next", title: "Next", clicked: 'link "Next"' } })),
      ]);
      expect(request.tab).toBe(second.tab.id);
      const [, again] = await Promise.all([
        h.command({ sessionId: "session-1", op: "read", tab: first.tab.id }),
        h.app(() => ({ result: { url: "https://a.dev/", title: "A", text: "" } })),
      ]);
      expect(again.request.tab).toBe(first.tab.id);
      expect(h.workbench.current("session-1")?.id).toBe(first.tab.id);
      expect(await h.command({ sessionId: "session-1", op: "read", tab: theirs.tab.id }))
        .toMatchObject({ ok: true, reply: { kind: "browser-error" } });
      expect(await h.command({ sessionId: "session-3", op: "read" }))
        .toMatchObject({ ok: true, reply: { kind: "browser-error" } });
      const tabs = await h.command({ sessionId: "session-1", op: "tabs" });
      expect(tabs).toMatchObject({ ok: true, reply: { kind: "browser-result", tabs: [{ id: first.tab.id, current: true }, { id: second.tab.id }] } });
      expect(await h.command({ sessionId: "session-1", op: "close", tab: second.tab.id }))
        .toEqual({ ok: true, reply: { kind: "browser-result", op: "close", result: { closed: second.tab.id } } });
      expect(h.sessionsFile().browserTabs.map((tab: BrowserTab) => tab.id)).toEqual([first.tab.id, theirs.tab.id]);
    } finally {
      await h.close();
    }
  });

  test("the app's own error comes through; the app down is said at once, and silence is said after the ack wait", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/", "default");
      const [refused] = await Promise.all([
        h.command({ sessionId: "session-1", op: "type", target: { auto: "Password" }, text: "x" }),
        h.app(() => ({ error: "agents don't type passwords; sign in yourself in the tab", result: { url: "https://acme.dev/login", title: "Sign in" } })),
      ]);
      expect(refused).toEqual({ ok: true, reply: { kind: "browser-error", error: "agents don't type passwords; sign in yourself in the tab" } });
    } finally {
      await h.close();
    }
    const down = await served({ appRunning: () => false });
    try {
      expect(await down.command({ sessionId: "session-1", op: "open", url: "https://acme.dev/" }))
        .toEqual({ ok: true, reply: { kind: "browser-error", error: BROWSER_APP_DOWN } });
      expect(down.sessionsFile().browserTabs).toEqual([]);
    } finally {
      await down.close();
    }
    const quiet = await served({ ackMs: 50 });
    try {
      expect(await quiet.command({ sessionId: "session-1", op: "open", url: "https://acme.dev/" }))
        .toEqual({ ok: true, reply: { kind: "browser-error", error: BROWSER_APP_DOWN } });
      // A tab nobody could show is no tab.
      expect(quiet.sessionsFile().browserTabs).toEqual([]);
      expect(quiet.sessionsFile().browserRequests).toBeUndefined();
    } finally {
      await quiet.close();
    }
  });

  /**
   * 2026-12-03: an agent gave up on conch's browser for Chrome because "conch's reader cuts long pages short": the app's
   * script and the daemon each kept 12,000 characters and 150 links, whatever page an agent asked for.
   */
  test("a page five times the old cut is read to its end: its last page, a find past the cut, the 400th link", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/long", "default");
      const lines = Array.from({ length: 1_200 }, (_, i) => `Line ${i} of the long page goes on about nothing much.`);
      lines[900] = "Here is the hidden treasure map.";
      lines.push("The very last words of the document.");
      const links = Array.from({ length: 400 }, (_, i) => ({ ref: `e${i + 1}`, text: `Result ${i}`, href: `https://acme.dev/r/${i}` }));
      const whole = { url: "https://acme.dev/long", title: "Long", text: lines.join("\n"), links, buttons: [], fields: [] };
      expect(whole.text.length).toBeGreaterThan(5 * 12_000);
      // The app: the whole page in a file when the daemon asks for it whole, else what it has always sent, cut to fit.
      const app = () => h.app((request) => {
        if (!request.whole) return { result: { ...whole, text: whole.text.slice(0, 12_000), links: links.slice(0, 150), truncated: true } };
        const path = join(request.folder, `${request.id}.read.json`);
        writeFileSync(path, JSON.stringify(whole), { mode: 0o600 });
        return { result: { path, url: whole.url, title: whole.title } };
      });
      const read = async (view: Record<string, unknown>) => {
        const [reply] = await Promise.all([h.command({ sessionId: "session-1", op: "read", view } as never), app()]);
        if (!reply.ok || reply.reply.kind !== "browser-result") throw new Error(JSON.stringify(reply));
        return reply.reply.result as Record<string, any>;
      };
      const first = await read({});
      const pages = first.page.of as number;
      expect(pages).toBeGreaterThan(25);
      const last = await read({ page: pages });
      expect(last.page).toEqual({ at: pages, of: pages });
      expect(last.text).toEndWith("The very last words of the document.");
      expect((await read({ find: "treasure map" })).text).toBe("Here is the hidden treasure map.");
      expect((await read({ find: "Result 399" })).links).toEqual([{ ref: "e400", text: "Result 399", href: "/r/399" }]);
    } finally {
      await h.close();
    }
  });

  test("a page that changes between pages says so; the page asked for is of the page as it is now", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/feed", "default");
      const page = (word: string) => ({
        url: "https://acme.dev/feed", title: "Feed", links: [], buttons: [], fields: [],
        text: Array.from({ length: 300 }, (_, i) => `${word} line ${i} goes on for a while here.`).join("\n"),
      });
      expect((await h.read(page("Old"), {})).note).toBeUndefined();
      expect((await h.read(page("Old"), { page: 2 })).note).toBeUndefined();
      const moved = await h.read(page("New"), { page: 3 });
      expect(moved.note).toContain("the page changed since your last read of it");
      expect(moved.text).toStartWith("New line");
    } finally {
      await h.close();
    }
  });

  test("images lists each picture by its whole address, words and size, a page at a time; a data: one by its kind and length alone", async () => {
    const h = await served();
    try {
      h.workbench.open("session-1", "https://acme.dev/listing", "default");
      const signed = `https://cdn.acme.dev/plan.jpg?X-Amz-Expires=300&X-Amz-Signature=${"a1".repeat(600)}`;
      const page = {
        url: "https://acme.dev/listing", title: "Listing", text: "Floor plans", links: [], buttons: [], fields: [],
        images: [
          { ref: "e1", src: signed, alt: "Floor plan", width: 1200, height: 800 },
          { ref: "e2", src: `data:image/png;base64,${"QUJD".repeat(5_000)}`, alt: "Logo", width: 64, height: 64 },
          { ref: "e3", src: "https://acme.dev/hero.webp", width: 1600, height: 900, kind: "background" },
          ...Array.from({ length: 30 }, (_, i) => ({ ref: `e${4 + i}`, src: `https://acme.dev/photo/${i}.jpg`, alt: `Photo ${i}`, width: 300, height: 200, shown: false })),
        ],
      };
      const listed = await h.read(page, { list: "images" });
      expect(listed.total).toBe(33);
      expect(listed.page).toEqual({ at: 1, of: 2 });
      expect(listed.images.slice(0, 3)).toEqual([
        { ref: "e1", src: signed, alt: "Floor plan", width: 1200, height: 800 },
        { ref: "e2", src: "data:image/png;base64", dataChars: 20_022, alt: "Logo", width: 64, height: 64 },
        { ref: "e3", src: "https://acme.dev/hero.webp", width: 1600, height: 900, kind: "background" },
      ]);
      expect(JSON.stringify(listed)).not.toContain("QUJD");
      expect((await h.read(page, { list: "images", page: 2 })).images.at(-1)).toEqual({ ref: "e33", src: "https://acme.dev/photo/29.jpg", alt: "Photo 29", width: 300, height: 200, shown: false });
      expect((await h.read(page, { list: "images", find: "floor" })).images.map((image: { ref: string }) => image.ref)).toEqual(["e1"]);
      // Pictures aren't in the words: the first page says how many there are, and the way to them.
      expect((await h.read(page, {})).more).toContain("images: true for its 33 images");
    } finally {
      await h.close();
    }
  });

  test("the whole read of a long page goes to a file, its path and size in the answer; a short one is answered whole unless a file is asked for", async () => {
    const files = fresh("reads");
    const h = await served({ readFiles: files });
    try {
      h.workbench.open("session-1", "https://acme.dev/long", "default");
      const long = {
        url: "https://acme.dev/long", title: "Long", buttons: [], fields: [],
        text: [...Array.from({ length: 4_000 }, (_, i) => `Line ${i} of a long page.`), "The end."].join("\n"),
        links: Array.from({ length: 400 }, (_, i) => ({ ref: `e${i + 1}`, text: `Result ${i}`, href: `https://acme.dev/r/${i}` })),
      };
      const filed = await h.read(long, { full: true });
      expect(filed.file.path.startsWith(`${files}/`)).toBe(true);
      expect(filed.file.bytes).toBe(statSync(filed.file.path).size);
      expect(statSync(filed.file.path).mode & 0o777).toBe(0o600);
      expect(filed).not.toHaveProperty("text");
      const written = readFileSync(filed.file.path, "utf8");
      expect(written).toContain("Line 3999 of a long page.\nThe end.");
      expect(written).toContain('link e400 "Result 399" https://acme.dev/r/399');
      const short = { url: "https://acme.dev/short", title: "Short", text: "Just this.", links: [], buttons: [], fields: [] };
      expect(await h.read(short, { full: true })).toMatchObject({ whole: true, text: "Just this." });
      expect((await h.read(short, { full: true, file: true })).file.path.startsWith(`${files}/`)).toBe(true);
    } finally {
      await h.close();
    }
  });

  test("the user's own hand: a tab he navigates follows, one he closes goes", async () => {
    const h = await served();
    try {
      const opened = h.workbench.open("session-1", "https://acme.dev/", "default");
      if (!opened.ok) throw new Error("tab");
      expect(await h.exchange({ kind: "browser-tab-event", tab: opened.tab.id, url: "https://acme.dev/billing", title: "Billing" })).toEqual({ kind: "browser-ack" });
      expect(h.sessionsFile().browserTabs[0]).toMatchObject({ url: "https://acme.dev/billing", title: "Billing" });
      expect(await h.exchange({ kind: "browser-tab-event", tab: opened.tab.id, closed: true })).toEqual({ kind: "browser-ack" });
      expect(h.sessionsFile().browserTabs).toEqual([]);
      expect(await h.exchange({ kind: "browser-tab-event", tab: opened.tab.id, closed: true })).toEqual({ kind: "browser-error", error: "no such tab" });
    } finally {
      await h.close();
    }
  });
});

describe("the user's own tabs: opened from the Workdesk, shared with the session's agents, his to pause", () => {
  test("the +: a blank tab of his in the session in view, which its agents see and act in", async () => {
    const h = await served({ live: ["session-1"] });
    try {
      const opened = await h.exchange({ kind: "browser-tab-open", sessionId: "session-1" });
      expect(opened).toEqual({ kind: "browser-opened", tabId: expect.stringMatching(/^tab-[0-9a-f]{8}$/), sessionId: "session-1" });
      const [tab] = h.sessionsFile().browserTabs;
      // Blank: the app focuses its address field. No command: nothing for the app to run.
      expect(tab).toMatchObject({ id: opened.tabId, sessionId: "session-1", url: "", profile: "default", opener: "user" });
      expect(h.sessionsFile().browserRequests).toBeUndefined();
      // The session's agent sees it, says whose it is, and its next command naming no tab runs there.
      expect(await h.command({ sessionId: "session-1", op: "tabs" })).toEqual({
        ok: true,
        reply: { kind: "browser-result", op: "tabs", tabs: [{ id: opened.tabId, url: "", profile: "default", profileName: "Default", current: true, openedBy: "user" }] },
      });
      // He signs in there and the page moves; the agent reads it where it is now.
      expect(await h.exchange({ kind: "browser-tab-event", tab: opened.tabId, url: "https://acme.dev/dashboard", title: "Dashboard" })).toEqual({ kind: "browser-ack" });
      const [read, { request }] = await Promise.all([
        h.command({ sessionId: "session-1", op: "read" }),
        h.app(() => ({ result: { url: "https://acme.dev/dashboard", title: "Dashboard", text: "Welcome back" } })),
      ]);
      expect(request.tab).toBe(opened.tabId);
      expect(read).toMatchObject({ ok: true, reply: { kind: "browser-result", op: "read", tab: { id: opened.tabId, openedBy: "user" }, result: { text: "Welcome back" } } });
      // Another session's agent can't reach it.
      expect(await h.command({ sessionId: "session-2", op: "read", tab: opened.tabId }))
        .toMatchObject({ ok: true, reply: { kind: "browser-error" } });
    } finally {
      await h.close();
    }
  });

  test("at an address and on a profile he picked; never for a session conch isn't showing", async () => {
    const h = await served({ live: ["session-1"] });
    try {
      const work = await h.exchange({ kind: "browser-profiles", action: "add", name: "Work" });
      const opened = await h.exchange({ kind: "browser-tab-open", sessionId: "session-1", url: "https://acme.dev/login", profile: "Work" });
      expect(h.workbench.tab(opened.tabId)).toMatchObject({ url: "https://acme.dev/login", profile: work.created.id, opener: "user" });
      expect(await h.exchange({ kind: "browser-tab-open", sessionId: "session-9" })).toEqual({ kind: "browser-error", error: "that session isn't one conch is showing now" });
      expect(await h.exchange({ kind: "browser-tab-open", sessionId: "session-1", profile: "Personal" }))
        .toEqual({ kind: "browser-error", error: 'there\'s no browser profile "Personal"; conch has "Default", "Work"' });
      expect(h.workbench.tabsOf("session-9")).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("the profile picker moves a blank tab to another profile; once it has been somewhere, it keeps its own", async () => {
    const h = await served({ live: ["session-1"] });
    try {
      const work = await h.exchange({ kind: "browser-profiles", action: "add", name: "Work" });
      const { tabId } = await h.exchange({ kind: "browser-tab-open", sessionId: "session-1" });
      expect(await h.exchange({ kind: "browser-tab-event", tab: tabId, profile: work.created.id })).toEqual({ kind: "browser-ack" });
      expect(h.workbench.tab(tabId)?.profile).toBe(work.created.id);
      expect(await h.exchange({ kind: "browser-tab-event", tab: tabId, profile: "Nobody" }))
        .toEqual({ kind: "browser-error", error: 'there\'s no browser profile "Nobody"; conch has "Default", "Work"' });
      await h.exchange({ kind: "browser-tab-event", tab: tabId, url: "https://acme.dev/" });
      expect(await h.exchange({ kind: "browser-tab-event", tab: tabId, profile: "default" }))
        .toEqual({ kind: "browser-error", error: "a tab keeps its profile once it has been somewhere; open a new tab for another" });
      expect(h.workbench.tab(tabId)?.profile).toBe(work.created.id);
      // An agent's tab always opened somewhere, so it never moves either.
      const agents = h.workbench.open("session-1", "https://b.dev/", "default");
      if (!agents.ok) throw new Error("tab");
      expect((await h.exchange({ kind: "browser-tab-event", tab: agents.tab.id, profile: "Work" })).kind).toBe("browser-error");
      // And an agent can't open a blank one.
      expect(h.workbench.open("session-1", "", "default")).toEqual({ ok: false, error: "an agent's tab opens at an address" });
    } finally {
      await h.close();
    }
  });

  test("Pause agents: every command that reaches the tab is refused with why, until he turns it off", async () => {
    const h = await served({ live: ["session-1"] });
    try {
      const { tabId } = await h.exchange({ kind: "browser-tab-open", sessionId: "session-1", url: "https://bank.example/" });
      expect(await h.exchange({ kind: "browser-tab-event", tab: tabId, paused: true })).toEqual({ kind: "browser-ack" });
      expect(h.sessionsFile().browserTabs[0]).toMatchObject({ id: tabId, paused: true });
      const refused: BrowserSend = { ok: true, reply: { kind: "browser-error", error: pausedRefusal(tabId) } };
      expect(pausedRefusal(tabId)).toStartWith(`the user has taken over this tab (${tabId})`);
      // Named, or the one a command naming none runs in; reading, clicking, typing, going elsewhere and closing alike.
      expect(await h.command({ sessionId: "session-1", op: "read", tab: tabId })).toEqual(refused);
      expect(await h.command({ sessionId: "session-1", op: "read" })).toEqual(refused);
      expect(await h.command({ sessionId: "session-1", op: "click", target: { text: "Transfer" } })).toEqual(refused);
      expect(await h.command({ sessionId: "session-1", op: "type", tab: tabId, target: { auto: "Amount" }, text: "100" })).toEqual(refused);
      expect(await h.command({ sessionId: "session-1", op: "screenshot" })).toEqual(refused);
      expect(await h.command({ sessionId: "session-1", op: "open", tab: tabId, url: "https://elsewhere.example/" })).toEqual(refused);
      expect(await h.command({ sessionId: "session-1", op: "close", tab: tabId })).toEqual(refused);
      // Nothing was put on the file for the app to run.
      expect(h.sessionsFile().browserRequests).toBeUndefined();
      // The agent is told, and may still open a tab of its own.
      expect(await h.command({ sessionId: "session-1", op: "tabs" })).toMatchObject({ ok: true, reply: { tabs: [{ id: tabId, paused: true, openedBy: "user" }] } });
      const [own] = await Promise.all([
        h.command({ sessionId: "session-1", op: "open", url: "https://docs.example/" }),
        h.app(() => ({ result: { url: "https://docs.example/", title: "Docs" } })),
      ]);
      expect(own).toMatchObject({ ok: true, reply: { kind: "browser-result", op: "open" } });
      // Handed back: the agent's command runs in it again.
      expect(await h.exchange({ kind: "browser-tab-event", tab: tabId, paused: false })).toEqual({ kind: "browser-ack" });
      expect(h.workbench.tab(tabId)?.paused).toBeUndefined();
      const [again] = await Promise.all([
        h.command({ sessionId: "session-1", op: "read", tab: tabId }),
        h.app(() => ({ result: { url: "https://bank.example/", title: "Bank", text: "" } })),
      ]);
      expect(again).toMatchObject({ ok: true, reply: { kind: "browser-result", op: "read" } });
    } finally {
      await h.close();
    }
  });

  test("an agent's open --tab and close leave his tab, and one waiting on its ask, alone; its tabs say whose each is", async () => {
    const h = await served({ live: ["session-1"] });
    try {
      const { tabId: his } = await h.exchange({ kind: "browser-tab-open", sessionId: "session-1", url: "https://bank.example/" });
      const asked = h.workbench.open("session-1", "https://mobbin.com/login", "default");
      const done = h.workbench.open("session-1", "https://acme.dev/", "default");
      if (!asked.ok || !done.ok) throw new Error("tab");
      await h.command({ sessionId: "session-1", op: "ask", tab: asked.tab.id, reason: "Sign in to Mobbin" });
      const tabs = await h.command({ sessionId: "session-1", op: "tabs" });
      if (!tabs.ok || tabs.reply.kind !== "browser-result") throw new Error(JSON.stringify(tabs));
      expect(tabs.reply.tabs!.map((tab) => [tab.id, tab.openedBy])).toEqual([[his, "user"], [asked.tab.id, "agent"], [done.tab.id, "agent"]]);
      for (const tab of [his, asked.tab.id]) {
        for (const op of ["open", "close"] as const) {
          const sent = await h.command({ sessionId: "session-1", op, tab, ...(op === "open" ? { url: "https://elsewhere.example/" } : {}) });
          if (!sent.ok || sent.reply.kind !== "browser-error") throw new Error(JSON.stringify(sent));
          expect(tabsNamed(sent.reply.error)).toEqual([tab]);
        }
      }
      expect(h.sessionsFile().browserRequests).toBeUndefined();
      expect(await h.command({ sessionId: "session-1", op: "close", tab: done.tab.id }))
        .toEqual({ ok: true, reply: { kind: "browser-result", op: "close", result: { closed: done.tab.id } } });
      expect(h.workbench.tab(his)?.url).toBe("https://bank.example/");
      expect(h.workbench.tab(asked.tab.id)?.ask).toMatchObject({ reason: "Sign in to Mobbin" });
      expect(h.workbench.tab(asked.tab.id)?.ask?.done).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  test("his tabs survive a restart, blank or paused, on their profile at their last address", () => {
    const file = join(fresh("tabs"), "browser-tabs.json");
    let now = 1_000_000;
    const options = { publish: () => {}, folder: () => "/tmp", now: () => now, profiles: () => [{ ...DEFAULT_BROWSER_PROFILE }], store: fileTabStore(file) };
    const before = new BrowserWorkbench(options);
    const blank = before.open("session-1", "", WORK, "user");
    const bank = before.open("session-1", "https://bank.example/", "default", "user");
    if (!blank.ok || !bank.ok) throw new Error("tabs");
    before.setPaused(bank.tab.id, true);
    now += 1_000;
    before.update(bank.tab.id, { url: "https://bank.example/accounts", title: "Accounts" });
    const after = new BrowserWorkbench(options);
    expect(after.tabs()).toEqual([
      { id: blank.tab.id, sessionId: "session-1", url: "", profile: WORK, openedAt: 1_000_000, usedAt: 1_000_000, opener: "user", movedAt: 1_000_000 },
      {
        id: bank.tab.id, sessionId: "session-1", url: "https://bank.example/accounts", title: "Accounts", profile: "default",
        openedAt: 1_000_000, usedAt: 1_000_000, opener: "user", paused: true, movedAt: 1_001_000,
      },
    ]);
    // A tab he keeps using is kept though no agent has touched it for over a week; one nobody has is not.
    now += 8 * 24 * 60 * 60 * 1000;
    after.update(bank.tab.id, { url: "https://bank.example/statements" });
    expect(new BrowserWorkbench(options).tabs().map((tab) => tab.id)).toEqual([bank.tab.id]);
    // Blank is his alone: an agent's tab with no address on disk is no tab.
    writeFileSync(file, JSON.stringify([{ id: "tab-00000001", sessionId: "s", url: "", profile: "default", usedAt: now, openedAt: now }]));
    expect(new BrowserWorkbench(options).tabs()).toEqual([]);
  });
});

describe("the tabs themselves", () => {
  test("closed, expired, foreign and unknown tabs stay distinct and recent closures survive a restart", async () => {
    let now = 1_000_000;
    const store = join(fresh("closed-tabs"), "tabs.json");
    const h = await served({ now: () => now, store });
    try {
      const user = h.workbench.open("s1", "https://example.test/user", "default");
      const idle = h.workbench.open("s1", "https://example.test/idle", "default");
      const other = h.workbench.open("s2", "https://example.test/other", "default");
      if (!user.ok || !idle.ok || !other.ok) throw new Error("tabs");
      await h.exchange({ kind: "browser-tab-event", tab: user.tab.id, closed: true });
      now += 25 * 60 * 60 * 1000;
      h.workbench.pruneEnded(new Set(["s2"]));
      expect(h.workbench.missingTab("s1", user.tab.id)).toBe("user");
      expect(h.workbench.missingTab("s1", idle.tab.id)).toBe("idle");
      expect(h.workbench.missingTab("s1", other.tab.id)).toBe("other-session");
      expect(h.workbench.missingTab("s1", "tab-00000000")).toBe("unknown");
      for (const tab of [user.tab.id, idle.tab.id, other.tab.id]) {
        expect(await h.command({ sessionId: "s1", op: "read", tab })).toMatchObject({ ok: true, reply: { kind: "browser-error" } });
      }
      const reloaded = new BrowserWorkbench({ publish() {}, folder: () => "/tmp", now: () => now,
        profiles: () => [{ ...DEFAULT_BROWSER_PROFILE }], store: fileTabStore(store) });
      expect(reloaded.missingTab("s1", user.tab.id)).toBe("user");
      expect(reloaded.missingTab("s1", idle.tab.id)).toBe("idle");
      expect(readFileSync(store, "utf8")).not.toContain("example.test/user");
      const longAfter = new BrowserWorkbench({ publish() {}, folder: () => "/tmp", now: () => now + 15 * 24 * 60 * 60 * 1000,
        profiles: () => [{ ...DEFAULT_BROWSER_PROFILE }], store: fileTabStore(store) });
      expect(longAfter.missingTab("s2", other.tab.id)).toBe("unknown");
      const closed: string[] = [];
      for (let i = 0; i < 17; i++) {
        const tab = reloaded.open("s3", "https://example.test/", "default");
        if (!tab.ok) throw new Error("tab");
        closed.push(tab.tab.id);
        reloaded.close(tab.tab.id);
      }
      expect(reloaded.missingTab("s3", closed[0]!)).toBe("unknown");
      expect(reloaded.missingTab("s3", closed.at(-1)!)).toBe("agent");
    } finally {
      await h.close();
    }
  });
  const options = (store?: string, now = () => 1_000_000) => ({
    publish: () => {}, folder: () => "/tmp", now, profiles: () => [{ ...DEFAULT_BROWSER_PROFILE }], ...(store ? { store: fileTabStore(store) } : {}),
  });

  test("kept across a daemon restart, readable by their owner alone; a week unused and they are gone", () => {
    const file = join(fresh("tabs"), "conf", "browser-tabs.json");
    const before = new BrowserWorkbench(options(file));
    const kept = before.open("session-1", "https://acme.dev/", "default");
    if (!kept.ok) throw new Error("tab");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new BrowserWorkbench(options(file)).tabs()).toEqual([kept.tab]);
    const later = new BrowserWorkbench(options(file, () => 1_000_000 + 8 * 24 * 60 * 60 * 1000));
    expect(later.tabs()).toEqual([]);
    // A file that isn't tabs is no tabs.
    writeFileSync(file, JSON.stringify([{ id: "../../x", sessionId: "s", url: "https://a.dev", profile: "default", usedAt: 1_000_000 }, { id: "tab-1", url: "javascript:x" }]));
    expect(new BrowserWorkbench(options(file)).tabs()).toEqual([]);
  });

  test("a session keeps at most eight; a day after its session ends, its tabs go", () => {
    let now = 1_000_000;
    const workbench = new BrowserWorkbench(options(undefined, () => now));
    for (let i = 0; i < BROWSER_TABS_PER_SESSION; i += 1) expect(workbench.open("s1", `https://a.dev/${i}`, "default").ok).toBe(true);
    expect(workbench.open("s1", "https://a.dev/9", "default")).toMatchObject({ ok: false });
    expect(workbench.open("s2", "https://b.dev/", "default").ok).toBe(true);
    workbench.pruneEnded(new Set(["s2"]));
    expect(workbench.tabs()).toHaveLength(9);
    now += 25 * 60 * 60 * 1000;
    workbench.pruneEnded(new Set(["s2"]));
    expect(workbench.tabs().map((tab) => tab.sessionId)).toEqual(["s2"]);
  });

  test("at capacity an agent hears which idle tab the app reclaimed, or how to reuse the oldest", async () => {
    let now = 1_000_000;
    const h = await served({ now: () => now });
    try {
      const tabs: BrowserTab[] = [];
      for (let i = 0; i < 8; i++) {
        const opened = h.workbench.open("session-1", `https://example.com/${i}`, "default", i === 1 ? "user" : undefined);
        if (!opened.ok) throw new Error(opened.error);
        tabs.push(opened.tab);
        now += 1_000;
      }
      now += 20 * 60_000;
      const opening = h.service.handle({ kind: "browser-command", sessionId: "session-1", op: "open", url: "https://example.com/new" });
      const decision = h.workbench.published().browserRequests?.[0];
      expect(decision).toMatchObject({ op: "reclaim" });
      // It names no tab: an app that doesn't know reclaims would wake and badge the one named before refusing.
      expect(h.workbench.tab(decision!.tab)).toBeUndefined();
      expect(decision!.candidates!.map((one) => one.id)).not.toContain(tabs[1]!.id);
      expect(await h.service.handle({ kind: "browser-command", sessionId: "session-1", op: "close", tab: tabs[2]!.id }))
        .toMatchObject({ kind: "browser-error" });
      expect(h.workbench.tab(tabs[2]!.id)).toBeDefined();
      await h.workbench.answer({ kind: "browser-answer", request: decision!.id, ack: true });
      await h.workbench.answer({ kind: "browser-answer", request: decision!.id, result: { reclaimed: tabs[0]!.id } });
      await Promise.resolve();
      const load = h.workbench.published().browserRequests?.[0];
      expect(load).toMatchObject({ op: "open", fresh: true });
      await h.workbench.answer({ kind: "browser-answer", request: load!.id, result: { url: "https://example.com/new" } });
      expect(await opening).toMatchObject({ kind: "browser-result", result: { reclaimed: tabs[0]!.id } });
      expect(h.workbench.tab(tabs[0]!.id)).toBeUndefined();
      expect(h.workbench.tab(tabs[1]!.id)?.opener).toBe("user");
      expect(h.workbench.tabsOf("session-1")).toHaveLength(8);

      // The app closes none: the agent is pointed at its own oldest tab, never the user's older one.
      const refused = h.service.handle({ kind: "browser-command", sessionId: "session-1", op: "open", url: "https://example.com/again" });
      const noRoom = h.workbench.published().browserRequests?.[0];
      expect(noRoom).toMatchObject({ op: "reclaim" });
      await h.workbench.answer({ kind: "browser-answer", request: noRoom!.id, result: {} });
      const reply = await refused;
      if (reply.kind !== "browser-error") throw new Error("expected refusal");
      expect(tabsNamed(reply.error)).toEqual([tabs[2]!.id]);
    } finally {
      await h.close();
    }
  });

  test("a tab whose ask was answered lately, or that the agent typed in since it last moved, is never one the app may close", async () => {
    let now = 1_000_000;
    const h = await served({ now: () => now });
    try {
      const tabs: BrowserTab[] = [];
      for (let i = 0; i < BROWSER_TABS_PER_SESSION; i++) {
        const opened = h.workbench.open("session-1", `https://example.com/${i}`, "default");
        if (!opened.ok) throw new Error(opened.error);
        tabs.push(opened.tab);
      }
      h.workbench.askUser(tabs[0]!.id, "Sign in to Example");
      await Promise.all([
        h.command({ sessionId: "session-1", op: "type", tab: tabs[1]!.id, target: { auto: "Note" }, text: "half a message" }),
        h.app(() => ({ result: { url: "https://example.com/1", title: "Example", typed: "Note" } })),
      ]);
      now += 19 * 60_000;
      h.workbench.answerAsk(tabs[0]!.id, "user");
      now += 60_000;
      const offered = async () => {
        const opening = h.service.handle({ kind: "browser-command", sessionId: "session-1", op: "open", url: "https://example.com/new" });
        const decision = h.workbench.published().browserRequests![0]!;
        await h.workbench.answer({ kind: "browser-answer", request: decision.id, result: {} });
        await opening;
        return decision.candidates!.map((candidate) => candidate.id);
      };
      expect(await offered()).toEqual(tabs.slice(2).map((tab) => tab.id));
      // The typed-in page moves on: what was typed went with it, and once idle again it may go.
      await h.exchange({ kind: "browser-tab-event", tab: tabs[1]!.id, url: "https://example.com/sent" });
      now += 20 * 60_000;
      expect(await offered()).toEqual(tabs.map((tab) => tab.id));
    } finally {
      await h.close();
    }
  });

  test("at capacity the hint names only a tab of the agent's own that is free now, or none", async () => {
    const workbench = new BrowserWorkbench(options());
    const tabs: BrowserTab[] = [];
    for (let i = 0; i < BROWSER_TABS_PER_SESSION; i++) {
      const opened = workbench.open("s1", `https://a.dev/${i}`, "default", i === 0 ? "user" : undefined);
      if (!opened.ok) throw new Error(opened.error);
      tabs.push(opened.tab);
    }
    workbench.setPaused(tabs[1]!.id, true);
    workbench.askUser(tabs[2]!.id, "Sign in to A");
    // tabs[3] has a command running.
    const running = workbench.ask(tabs[3]!, { op: "read" });
    const named = async () => {
      const opened = await workbench.openAgent("s1", "https://a.dev/new", "default");
      if (opened.ok) throw new Error("expected refusal");
      return tabsNamed(opened.error);
    };
    expect(await named()).toEqual([tabs[4]!.id]);
    for (const tab of tabs.slice(4)) workbench.askUser(tab.id, "Pick an account");
    expect(await named()).toEqual([]);
    await workbench.answer({ kind: "browser-answer", request: workbench.published().browserRequests![0]!.id, error: "stopped" });
    expect(await running).toEqual({ ok: false, error: "stopped" });
    expect(await named()).toEqual([tabs[3]!.id]);
  });

});

/**
 * An agent asking the user to act in a tab (`browser_ask`). 2026-10-18: an agent asked the user in words
 * to sign in to Mobbin, and he missed the tab, which had no emphasis and sat at the far left. The ask is
 * the tab's own, on the sessions file while it waits (the Mac app's Needs you); Done, or a sign-in conch sees, answers it
 * and the agent is told; the agent's own click or type withdraws it; the tab closing takes it.
 */
describe("browser_ask: the user asked to act in a tab, and the agent told when they have", () => {
  const mobbin = (signedIn: boolean) => new Map<string, BrowserProfileSignIns>([["default", { checkedAt: 5, sites: signedIn ? [{ domain: "mobbin.com" }] : [] }]]);
  const tabsOf = async (h: Awaited<ReturnType<typeof served>>) => {
    const sent = await h.command({ sessionId: "session-1", op: "tabs" });
    if (!sent.ok || sent.reply.kind !== "browser-result") throw new Error("tabs");
    return sent.reply.tabs ?? [];
  };

  test("the tab carries it on the sessions file while it waits; Done answers it, once, and the agent hears it", async () => {
    const told: Array<[string, string]> = [];
    const h = await served({ signIns: () => mobbin(false), tell: (session, text) => told.push([session, text]) });
    try {
      const opened = h.workbench.open("session-1", "https://mobbin.com/login", "default");
      if (!opened.ok) throw new Error("tab");
      const before = Date.now();
      const asked = await h.command({ sessionId: "session-1", op: "ask", reason: "Sign in to Mobbin" });
      expect(asked).toMatchObject({ ok: true, reply: { kind: "browser-result", op: "ask", tab: { id: opened.tab.id }, result: { asked: "Sign in to Mobbin", answersOnSignIn: "mobbin.com" } } });
      // Nothing for the app to run in the page: only what the Workdesk shows, the reason and when.
      expect(h.sessionsFile().browserRequests).toBeUndefined();
      const [published] = h.sessionsFile().browserTabs;
      expect(published.ask).toEqual({ reason: "Sign in to Mobbin", at: expect.any(Number) });
      expect(published.ask.at).toBeGreaterThanOrEqual(before);
      expect(Object.keys(published.ask)).toEqual(["reason", "at"]);
      const [waiting] = await tabsOf(h);
      expect(waiting!.ask).toEqual({ reason: "Sign in to Mobbin", askedAt: new Date(published.ask.at).toISOString(), state: "waiting" });

      expect(await h.exchange({ kind: "browser-tab-event", tab: opened.tab.id, askDone: true })).toEqual({ kind: "browser-ack" });
      expect(told).toEqual([["session-1", `Done: Sign in to Mobbin (conch's browser, ${opened.tab.id}).`]]);
      expect(h.sessionsFile().browserTabs[0].ask).toBeUndefined();
      const [done] = await tabsOf(h);
      expect(done!.ask).toMatchObject({ reason: "Sign in to Mobbin", state: "done", answeredAt: expect.any(String) });
      // A second press, or a sign-in after, says nothing again.
      expect(await h.exchange({ kind: "browser-tab-event", tab: opened.tab.id, askDone: true })).toEqual({ kind: "browser-ack" });
      h.service.checkAsks();
      expect(told).toHaveLength(1);
      expect(await h.exchange({ kind: "browser-tab-event", tab: "tab-00000000", askDone: true })).toEqual({ kind: "browser-error", error: "no such tab" });
    } finally {
      await h.close();
    }
  });

  test("a sign-in conch sees answers it; a profile already signed in there leaves it to Done", async () => {
    let report = mobbin(false);
    const told: Array<[string, string]> = [];
    const h = await served({ signIns: () => report, tell: (session, text) => told.push([session, text]) });
    try {
      const login = h.workbench.open("session-1", "https://mobbin.com/login", "default");
      const already = h.workbench.open("session-1", "https://app.mobbin.com/settings", "default");
      if (!login.ok || !already.ok) throw new Error("tabs");
      await h.command({ sessionId: "session-1", op: "ask", tab: login.tab.id, reason: "Sign in to Mobbin." });
      h.service.checkAsks();
      expect(told).toEqual([]);
      report = mobbin(true);
      // Asked where the profile is signed in already: no sign-in can answer it, so it waits on Done.
      const settings = await h.command({ sessionId: "session-1", op: "ask", tab: already.tab.id, reason: "Turn on two-factor" });
      expect(settings).toMatchObject({ ok: true, reply: { result: { asked: "Turn on two-factor" } } });
      if (!settings.ok || settings.reply.kind !== "browser-result") throw new Error("ask");
      expect(settings.reply.result).not.toHaveProperty("answersOnSignIn");
      h.service.checkAsks();
      expect(told).toEqual([["session-1", `Signed in to mobbin.com: Sign in to Mobbin (conch's browser, ${login.tab.id}).`]]);
      const tabs = await tabsOf(h);
      expect(tabs.map((tab) => tab.ask?.state)).toEqual(["signed-in", "waiting"]);
      expect(h.sessionsFile().browserTabs.map((tab: BrowserTab) => tab.ask?.reason)).toEqual([undefined, "Turn on two-factor"]);
      h.service.checkAsks();
      expect(told).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  test("the agent's own click or type withdraws it, and nobody is told; a read doesn't; closing the tab takes it", async () => {
    const told: string[] = [];
    const h = await served({ tell: (_, text) => told.push(text) });
    try {
      const opened = h.workbench.open("session-1", "https://acme.dev/login", "default");
      if (!opened.ok) throw new Error("tab");
      await h.command({ sessionId: "session-1", op: "ask", reason: "Pick the workspace" });
      await Promise.all([h.command({ sessionId: "session-1", op: "read" }), h.app(() => ({ result: { url: "https://acme.dev/login", title: "Acme" } }))]);
      expect(h.sessionsFile().browserTabs[0].ask).toMatchObject({ reason: "Pick the workspace" });
      await Promise.all([h.command({ sessionId: "session-1", op: "click", target: { text: "Acme Inc" } }), h.app(() => ({ result: { url: "https://acme.dev/home", title: "Home" } }))]);
      expect(h.sessionsFile().browserTabs[0].ask).toBeUndefined();
      expect((await tabsOf(h))[0]).not.toHaveProperty("ask");
      expect(told).toEqual([]);
      // A new ask replaces the last; the tab closing takes it with it.
      await h.command({ sessionId: "session-1", op: "ask", reason: "Sign in" });
      await h.command({ sessionId: "session-1", op: "ask", reason: "Sign in again" });
      expect(h.sessionsFile().browserTabs[0].ask.reason).toBe("Sign in again");
      expect(await h.exchange({ kind: "browser-tab-event", tab: opened.tab.id, closed: true })).toEqual({ kind: "browser-ack" });
      expect(h.sessionsFile().browserTabs).toEqual([]);
      expect(h.workbench.asking()).toEqual([]);
      expect(told).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("a tab the user paused agents in can still be asked in: it is a word to them, not a command in the page", async () => {
    const h = await served({ appRunning: () => false });
    try {
      expect(await h.command({ sessionId: "session-1", op: "ask", reason: "Sign in" }))
        .toMatchObject({ ok: true, reply: { kind: "browser-error" } });
      const opened = h.workbench.open("session-1", "", "default", "user");
      if (!opened.ok) throw new Error("tab");
      h.workbench.setPaused(opened.tab.id, true);
      const asked = await h.command({ sessionId: "session-1", op: "ask", reason: "Open your bank and sign in" });
      // With the app closed, the agent hears the user sees it when they open it; a blank tab has no site to sign in to.
      expect(asked).toMatchObject({ ok: true, reply: { kind: "browser-result", op: "ask", result: { asked: "Open your bank and sign in", appClosed: true } } });
      if (!asked.ok || asked.reply.kind !== "browser-result") throw new Error("ask");
      expect(asked.reply.result).not.toHaveProperty("answersOnSignIn");
      expect(await h.command({ sessionId: "session-2", op: "ask", tab: opened.tab.id, reason: "Sign in" }))
        .toMatchObject({ ok: true, reply: { kind: "browser-error" } });
    } finally {
      await h.close();
    }
  });

  test("an ask survives a restart, waiting or answered; a malformed one on disk is dropped, never the tab", () => {
    const file = join(fresh("asks"), "browser-tabs.json");
    let now = 2_000_000;
    const options = { publish: () => {}, folder: () => "/tmp", now: () => now, profiles: () => [{ ...DEFAULT_BROWSER_PROFILE }], store: fileTabStore(file) };
    const before = new BrowserWorkbench(options);
    const a = before.open("session-1", "https://mobbin.com/login", "default");
    const b = before.open("session-1", "https://acme.dev/", "default");
    if (!a.ok || !b.ok) throw new Error("tabs");
    before.askUser(a.tab.id, "Sign in to Mobbin", { site: "mobbin.com", signedIn: false });
    before.askUser(b.tab.id, "Approve the consent screen");
    now += 1_000;
    expect(before.answerAsk(b.tab.id, "user")).toEqual({ reason: "Approve the consent screen", at: 2_000_000, done: { at: 2_001_000, by: "user" } });
    expect(before.answerAsk(b.tab.id, "user")).toBeUndefined();
    const after = new BrowserWorkbench(options);
    expect(after.tabs().map((tab) => tab.ask)).toEqual([
      { reason: "Sign in to Mobbin", at: 2_000_000, site: "mobbin.com", signedIn: false },
      { reason: "Approve the consent screen", at: 2_000_000, done: { at: 2_001_000, by: "user" } },
    ]);
    expect(after.asking().map((tab) => tab.id)).toEqual([a.tab.id]);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved[0].ask = { reason: "x".repeat(200), at: 1 };
    saved[1].ask = { reason: "Fine", at: 5, site: "../etc", signedIn: "no", done: { at: "soon", by: "agent" } };
    writeFileSync(file, JSON.stringify(saved));
    expect(new BrowserWorkbench(options).tabs().map((tab) => tab.ask)).toEqual([undefined, { reason: "Fine", at: 5 }]);
  });

});

describe("conch browser, from the CLI", () => {
  test("profiles lists and adds; open sends this process's pid and the profile; anything else is the usage", async () => {
    const sent: BrowserMessage[] = [];
    const send = async (_: string, message: BrowserMessage) => {
      sent.push(message);
      if (message.kind === "browser-open") return { ok: true as const, reply: { kind: "browser-opened" as const, tabId: "tab-1a2b3c4d", sessionId: "session-1" } };
      return { ok: true as const, reply: { kind: "browser-profiles" as const, profiles: [{ id: "default", name: "Default" }, { id: WORK, name: "Work" }], ...(message.kind === "browser-profiles" && message.action === "add" ? { created: { id: WORK, name: "Work" } } : {}) } };
    };
    expect(await runBrowserCli(["profiles"], "/s", send, 4242)).toEqual({ code: 0, lines: [`Default${" ".repeat(17)} default`, `Work${" ".repeat(20)} ${WORK}`] });
    expect((await runBrowserCli(["profiles", "add", "Work", "Stuff"], "/s", send, 4242)).lines[0]).toBe(`[conch] Work (${WORK})`);
    expect(await runBrowserCli(["open", "--profile", "Work", "https://acme.dev"], "/s", send, 4242))
      .toEqual({ code: 0, lines: ["[conch] opened tab-1a2b3c4d for session session-1"] });
    expect(sent).toEqual([
      { kind: "browser-profiles", action: "list" },
      { kind: "browser-profiles", action: "add", name: "Work Stuff" },
      { kind: "browser-open", url: "https://acme.dev", callerPid: 4242, profile: "Work" },
    ]);
    for (const args of [[], ["tabs"], ["open"], ["open", "--profile"], ["profiles", "add"], ["profiles", "remove", "Work"]]) {
      expect(await runBrowserCli(args, "/s", send, 4242), args.join(" ")).toEqual({ code: 2, lines: [BROWSER_CLI_USAGE] });
    }
    expect(await runBrowserCli(["profiles"], "/s", async () => ({ ok: false, reason: "daemon-down" }), 4242)).toEqual({ code: 1, lines: ["[conch] daemon not running"] });
    expect(await runBrowserCli(["open", "https://a.dev"], "/s", async () => ({ ok: true, reply: { kind: "browser-error", error: "nope" } }), 4242))
      .toEqual({ code: 1, lines: ["[conch] nope"] });
  });
});

describe("the daemon's wiring", () => {
  test("the Workbench is on the sessions file alone, never the state the phone is sent", () => {
    const daemon = readFileSync(join(import.meta.dir, "..", "src/daemon.ts"), "utf8");
    expect(daemon).not.toMatch(/lastPublishedPanelState = [^;]*browser/);
  });
});

describe("which sites a profile is signed in to", () => {
  test("a host's site, as the Mac app names them (BrowserSignInsTests has the same cases)", () => {
    expect(siteOfHost(".mobbin.com")).toBe("mobbin.com");
    expect(siteOfHost("accounts.google.com")).toBe("google.com");
    expect(siteOfHost("WWW.GitHub.com.")).toBe("github.com");
    expect(siteOfHost(".bbc.co.uk")).toBe("bbc.co.uk");
    expect(siteOfHost("my.bank.com.au")).toBe("bank.com.au");
    expect(siteOfHost("acme-git-main-team.vercel.app")).toBe("acme-git-main-team.vercel.app");
    expect(siteOfHost(".stupart.github.io")).toBe("stupart.github.io");
    expect(siteOfHost("api.acme.up.railway.app")).toBe("acme.up.railway.app");
    expect(siteOfHost("vercel.app")).toBe("vercel.app");
    expect(siteOfHost("vercel.com")).toBe("vercel.com");
    expect(siteOfHost("notvercel.app")).toBe("notvercel.app");
    for (const host of ["localhost", "127.0.0.1", "", "a..b.com", "evil.com/path"]) expect(siteOfHost(host)).toBeUndefined();
  });

  test("the report is read again only when the file changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "conch-sign-ins-"));
    try {
      const file = join(dir, "browser-sign-ins.json");
      const read = cachedBrowserSignIns(() => file);
      expect(read().size).toBe(0);
      writeFileSync(file, JSON.stringify({ profiles: { default: { checkedAt: 5, sites: [{ domain: "mobbin.com" }] } } }));
      const first = read();
      expect(first.get("default")?.sites).toEqual([{ domain: "mobbin.com" }]);
      expect(read()).toBe(first);
      writeFileSync(file, JSON.stringify({ profiles: { default: { checkedAt: 6, sites: [] } } }));
      expect(read().get("default")).toEqual({ checkedAt: 6, sites: [] });
      rmSync(file);
      expect(read().size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents are told whether a tab's profile is signed in to its site, and which profiles are when it isn't", async () => {
    let report = new Map<string, BrowserProfileSignIns>();
    const h = await served({ signIns: () => report });
    try {
      const added = await requestBrowser(h.socketPath, { kind: "browser-profiles", action: "add", name: "Work" }, 5_000);
      if (!added.ok || added.reply.kind !== "browser-profiles" || !added.reply.created) throw new Error("profile");
      const work = added.reply.created.id;
      const mobbin = h.workbench.open("session-1", "https://mobbin.com/discover", "default");
      const github = h.workbench.open("session-1", "https://github.com/stupart", "default");
      const blank = h.workbench.open("session-1", "", "default", "user");
      if (!mobbin.ok || !github.ok || !blank.ok) throw new Error("tabs");
      const tabs = async () => {
        const sent = await h.command({ sessionId: "session-1", op: "tabs" });
        if (!sent.ok || sent.reply.kind !== "browser-result") throw new Error("tabs");
        return sent.reply.tabs ?? [];
      };
      // No report yet: nothing is said either way.
      expect((await tabs()).map((tab) => [tab.signedIn, tab.signedInOn])).toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined]]);
      report = new Map([
        ["default", { checkedAt: 5, sites: [{ domain: "mobbin.com" }] }],
        [work, { checkedAt: 5, sites: [{ domain: "github.com" }] }],
      ]);
      expect((await tabs()).map((tab) => [tab.signedIn, tab.signedInOn])).toEqual([[true, undefined], [false, ["Work"]], [undefined, undefined]]);
    } finally {
      await h.close();
    }
  });
});
