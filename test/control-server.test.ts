import { afterEach, describe, expect, test } from "bun:test";
import { WAIT_MS, waitFor } from "./wait-for.ts";
import { connect, type Socket } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createConfigController, injectTimeoutFor, runDaemon } from "../src/daemon.ts";
import { loadConfig } from "../src/config.ts";
import {
  INJECT_DELIVERY_WAIT_MS,
  createControlServer,
  applyConfigControlMessage,
  applyRuntimeControlMessage,
  phoneStamped,
  acquireControlOwnership,
  type ControlApplication,
  type ControlEnvelope,
  type ControlServer,
  type ControlServerOptions,
  type LocalControlSessions,
  type RoutingRefusal,
} from "../src/control-server.ts";
import { unsetSetting, writeSetting, type SessionControlResponse } from "../src/settings.ts";
import { loadDeviceId } from "../src/device-identity.ts";
import { createPhoneBridgeApplication, forwardToDaemonSocket } from "../src/phone-bridge.ts";
import { AppPeers } from "../src/app-peer.ts";
import { appLayoutSave, type SidebarGroups } from "../src/sidebar-groups.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function within<T>(promise: Promise<T>, label = "socket response"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const fixtures: Array<{ root: string; servers: ControlServer[]; clients: Socket[] }> = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    for (const client of f.clients) client.destroy();
    for (const server of f.servers) await within(server.close(), "server close");
    rmSync(f.root, { recursive: true, force: true });
  }
});

async function fixture(overrides: {
  application?: Partial<ControlApplication>;
  sessions?: Partial<LocalControlSessions>;
  stale?: boolean;
  persistentIdentity?: boolean;
  deliveryWaitMs?: number;
  onDelivery?: ControlServerOptions["onDelivery"];
  sidebarGroups?: ControlServerOptions["sidebarGroups"];
  configAuthority?: ControlServerOptions["configAuthority"];
} = {}) {
  // A short /tmp path also fits Darwin's sockaddr_un limit.
  const root = mkdtempSync("/tmp/conch-control-");
  const socketPath = join(root, "control.sock");
  const calls: { [K in keyof ControlApplication]: Array<Parameters<ControlApplication[K]>[0]> } = {
    configuration: [], session: [], runtime: [], turn: [], device: [],
  };
  const reads: { resolve: unknown[]; current: string[] } = { resolve: [], current: [] };
  const logs: string[] = [];
  const application: ControlApplication = {
    configuration(message) {
      calls.configuration.push(message);
      return { kind: "config-error", error: "stub configuration" };
    },
    session(message) {
      calls.session.push(message);
      return { kind: "session-error", error: "stub session" };
    },
    runtime(message) {
      calls.runtime.push(message);
      return { kind: "app-error-ack" };
    },
    turn(event) { calls.turn.push(event); },
    device(message) {
      calls.device.push(message);
      return { kind: "ack" };
    },
    ...overrides.application,
  };
  const sessions: LocalControlSessions = {
    resolve(value) { reads.resolve.push(value); return value; },
    current(sessionId) {
      reads.current.push(sessionId);
      return { published: true, label: "canonical", cwd: "/local", pid: 42, transcriptPath: "/local/turn.jsonl" };
    },
    ...overrides.sessions,
  };
  const options: ControlServerOptions = {
    socketPath,
    ownerDeviceId: overrides.persistentIdentity ? await loadDeviceId(root) : "this-mac",
    log: (line) => logs.push(line), sessions, application,
    ...(overrides.deliveryWaitMs === undefined ? {} : { deliveryWaitMs: overrides.deliveryWaitMs }),
    ...(overrides.onDelivery === undefined ? {} : { onDelivery: overrides.onDelivery }),
    ...(overrides.sidebarGroups === undefined ? {} : { sidebarGroups: overrides.sidebarGroups }),
    ...(overrides.configAuthority === undefined ? {} : { configAuthority: overrides.configAuthority }),
  };
  if (overrides.stale) writeFileSync(socketPath, "leftover");
  const server = createControlServer(options);
  const cleanup = { root, servers: [server], clients: [] as Socket[] };
  fixtures.push(cleanup);
  expect(await server.start()).toBe(true);

  async function peer(options: { endOnReply?: boolean } = {}) {
    const socket = connect({ path: socketPath, allowHalfOpen: true });
    cleanup.clients.push(socket);
    const ready = deferred<void>();
    const finished = deferred<string>();
    let data = "";
    socket.on("data", (chunk) => { data += chunk.toString(); });
    socket.once("connect", () => ready.resolve());
    socket.once("end", () => {
      finished.resolve(data);
      if (options.endOnReply !== false) socket.end();
    });
    socket.on("error", () => {}); // oversized frames may reset the peer
    socket.once("close", () => finished.resolve(data));
    await within(ready.promise, "connect");
    return { socket, done: finished.promise };
  }
  async function request(value: unknown) {
    const p = await peer();
    p.socket.write(JSON.stringify(value) + "\n");
    return within(p.done);
  }
  return { ...cleanup, socketPath, options, server, calls, reads, logs, application, sessions, peer, request };
}

const inject = {
  type: "inject", sessionId: "local-key", label: "caller label", announce: " deliver this ",
  cwd: "/untrusted", pid: 999, transcriptPath: "/untrusted/file", eventAt: 1,
};

/**
 * conch's Mac app, for a test: another process on this Mac, running this same binary, whose signature the check takes
 * for the app's when the test started it as the app (`fromProcess(..., apps)`). Any other process is not the app: this
 * one included, which stands in for the daemon, whose own forwarder carries the phone's requests to its socket.
 */
function signedApp() {
  const apps = new Set<number>();
  const peers = new AppPeers({ app: async () => ({ executable: realpathSync(process.execPath) }),
    signature: async (pid) => apps.has(pid) ? { ok: true } : { ok: false, why: "not the app", settled: true } });
  return { apps, peers };
}

/** One request from a process of its own: the app when `apps` is given, else a session's shell. */
async function fromProcess(socketPath: string, body: unknown, apps?: Set<number>) {
  const child = Bun.spawn([process.execPath, "-e",
    `import { connect } from "node:net"; let reply = ""; const socket = connect(process.argv[1]);`
      + ` socket.on("connect", () => socket.write(process.argv[2] + "\\n")); socket.on("data", (b) => { reply += b; });`
      + ` socket.on("end", () => process.stdout.write(reply));`,
    socketPath, JSON.stringify(body)], { stdout: "pipe", stderr: "pipe" });
  apps?.add(child.pid);
  const [answer, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(exit).toBe(0);
  return JSON.parse(answer);
}

/** The paired phone, through the bridge and the daemon's own forwarder to `socketPath`. */
function phoneTo(socketPath: string) {
  const phone = createPhoneBridgeApplication({
    getState: () => null, replyFor: async () => "", acceptUpload: async () => ({ error: "unavailable" }), log: () => {},
    forwardControl: (line) => forwardToDaemonSocket(socketPath, phoneStamped(line, "phone-proof")),
  }, { token: "test-token" });
  return async (body: unknown) => {
    const reply = await phone.handle(new Request("https://conch.invalid/control", {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" }, body: JSON.stringify(body),
    }))!;
    expect(reply.status).toBe(200);
    return reply.json();
  };
}

/** conch's CLI in a shell, against `socketPath`: its exit code. */
async function cli(socketPath: string, args: string[]): Promise<number> {
  const run = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), ...args],
    { env: { ...process.env, CONCH_SOCKET: socketPath }, stdout: "pipe", stderr: "pipe" });
  return run.exited;
}

describe("control server over a real Unix socket", () => {
  test("only a proved Mac app can change authority settings; a phone can change an ordinary setting", async () => {
    const values = [
      ["chief-leads", true], ["chief-route-delay", 10], ["lead-model", "opus"], ["chief-model", "opus"],
      ["bypass-permissions", true], ["failure-autofix", true], ["app-signing-team", "ABCDE12345"],
    ] as const;
    const root = mkdtempSync("/tmp/conch-config-auth-");
    try {
      const settingsPath = join(root, "settings.json");
      const cfg = loadConfig({ env: {}, settingsPath });
      const controller = createConfigController(cfg, { env: {}, settingsPath });
      const application = { configuration: (message: Parameters<typeof controller.handle>[0]) => applyConfigControlMessage(message, controller, { settingsPath, set: writeSetting, unset: unsetSetting }) };
      const { apps, peers } = signedApp();
      const f = await fixture({ configAuthority: peers, application });
      const fromPhone = phoneTo(f.socketPath);
      const refused = { kind: "config-error", code: "mac-only-setting" };
      for (const [key, value] of values) {
        expect(await fromProcess(f.socketPath, { kind: "set-config", key, value }, apps)).toMatchObject({ kind: "config-ack", key });
        const before = readFileSync(settingsPath, "utf8");
        for (const body of [{ kind: "set-config", key, value }, { kind: "unset-config", key }]) {
          // A bare socket write by a process that isn't the app, and the phone, through the daemon's own forwarder.
          expect(JSON.parse(await f.request(body))).toMatchObject(refused);
          expect(await fromPhone({ kind: "control-envelope", body })).toMatchObject(refused);
        }
        expect(readFileSync(settingsPath, "utf8")).toBe(before);
        expect(await fromProcess(f.socketPath, { kind: "unset-config", key }, apps)).toMatchObject({ kind: "config-ack", key });
      }
      // A session's shell: another process, as the app is, but not signed as it.
      expect(await fromProcess(f.socketPath, { kind: "set-config", key: "chief-leads", value: false })).toMatchObject(refused);
      expect(cfg.chiefLeads).toBe(true);
      expect(JSON.parse(await f.request({ kind: "set-config", key: "chief-route-delay-phone", value: 15 }))).toMatchObject(refused);
      expect(await fromPhone({ kind: "set-config", key: "read-full", value: false })).toMatchObject({ kind: "config-ack" });
      expect(cfg.readFull).toBe(false);
      const snapshot = JSON.parse(await f.request({ kind: "get-config" }));
      expect(snapshot.macOnlySettings).toEqual(["chief-leads", "chief-route-delay", "chief-route-delay-phone", "lead-model", "chief-model", "bypass-permissions", "failure-autofix", "app-signing-team"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("only a proved Mac app puts back a backed-up file or switches a plugin or MCP server; previews and lists stay open", async () => {
    const root = mkdtempSync("/tmp/conch-mac-only-");
    try {
      // conch's settings, with a backup beside it that turns the chief's fresh leads on.
      const settingsPath = join(root, "settings.json");
      writeFileSync(settingsPath, JSON.stringify({ "chief-leads": false }));
      writeFileSync(`${settingsPath}.conch-backup-1`, JSON.stringify({ "chief-leads": true }));
      const homes = { claudeHome: join(root, "claude"), claudeStatePath: join(root, "claude.json"), codexHome: join(root, "codex") };
      mkdirSync(join(homes.claudeHome, "plugins"), { recursive: true });
      writeFileSync(join(homes.claudeHome, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "tool@market": [{ scope: "user" }] } }));
      const claudeSettings = join(homes.claudeHome, "settings.json");
      writeFileSync(claudeSettings, JSON.stringify({ enabledPlugins: { "tool@market": false } }, null, 2) + "\n");
      const toolsAsked: unknown[] = [];
      const runtime: ControlApplication["runtime"] = (message) => applyRuntimeControlMessage(message, {
        listResumable: () => ({ sessions: [], complete: true }), start: () => {}, close: () => {}, report: () => {},
        configWrite: { homes },
        accountTools: async (request) => {
          toolsAsked.push(request.action);
          return { kind: "account-tools", backend: request.backend, accountId: request.accountId, accounts: [], items: [], library: [] };
        },
      });
      const { apps, peers } = signedApp();
      const f = await fixture({ configAuthority: peers, application: { runtime } });
      const fromPhone = phoneTo(f.socketPath);
      const rollback = { kind: "config-rollback", file: settingsPath };
      const toggle = { kind: "config-toggle", agent: "claude", scope: "user", capability: "plugin", id: "tool@market", enabled: true };
      const tools = { kind: "account-tools", backend: "claude", accountId: "default", requestId: "r1", action: "toggle-mcp", id: "server", enabled: true };
      const refused = { kind: "session-error", code: "mac-only" };
      const before = [readFileSync(settingsPath, "utf8"), readFileSync(claudeSettings, "utf8")];
      const skill = { kind: "skills-library", action: "toggle", path: join(root, "skill", "SKILL.md"), agent: "claude", enabled: true, planHash: "0".repeat(64) };
      for (const body of [rollback, toggle, tools, skill]) {
        expect(await fromPhone(body)).toMatchObject(refused);
        expect(JSON.parse(await f.request(body))).toMatchObject(refused);
        // A session's shell, writing to the socket itself.
        expect(await fromProcess(f.socketPath, body)).toMatchObject(refused);
      }
      expect(await cli(f.socketPath, ["config-rollback", settingsPath])).not.toBe(0);
      expect(await cli(f.socketPath, ["config-toggle", "claude", "plugin", "tool@market", "on"])).not.toBe(0);
      expect([readFileSync(settingsPath, "utf8"), readFileSync(claudeSettings, "utf8"), toolsAsked]).toEqual([...before, []]);
      // Reading stays open: a toggle's preview and the Tools list, from the phone.
      expect(await fromPhone({ ...toggle, preview: true })).toMatchObject({ kind: "config-toggle", applied: false });
      expect(await fromPhone({ kind: "account-tools", backend: "claude", accountId: "default", action: "list" })).toMatchObject({ kind: "account-tools" });
      // The app does each.
      expect(await fromProcess(f.socketPath, rollback, apps)).toMatchObject({ kind: "config-rollback", restoredFrom: `${settingsPath}.conch-backup-1` });
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ "chief-leads": true });
      expect(await fromProcess(f.socketPath, toggle, apps)).toMatchObject({ kind: "config-toggle", applied: true });
      expect(JSON.parse(readFileSync(claudeSettings, "utf8")).enabledPlugins).toEqual({ "tool@market": true });
      expect(await fromProcess(f.socketPath, tools, apps)).toMatchObject({ kind: "account-tools" });
      expect(toolsAsked).toEqual(["list", "toggle-mcp"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("where no Mac app can be proved, a refusal names what does it without conch; where one can, only a backup's by-hand way", async () => {
    const requests = [
      { kind: "config-toggle", agent: "claude", scope: "user", capability: "plugin", id: "tool@market", enabled: true },
      { kind: "account-tools", backend: "claude", accountId: "default", requestId: "r1", action: "add-mcp", id: "server", url: "https://mcp.invalid" },
      { kind: "skills-library", action: "add", entryId: "entry", agent: "claude", accountId: "default", planHash: "0".repeat(64) },
      { kind: "config-rollback", file: "/tmp/conch-nowhere/settings.json" },
    ];
    const fallbacks = async (server: Awaited<ReturnType<typeof fixture>>) => Promise.all(requests.map(async (body) => {
      const reply = JSON.parse(await server.request(body));
      expect(reply).toMatchObject({ kind: "session-error", code: "mac-only" });
      return reply.fallbacks;
    }));
    // No app for this daemon (a launchd daemon the app doesn't own, or no Mac app at all): nobody, the app included.
    const unprovable = await fixture({ configAuthority: new AppPeers({ app: async () => undefined }) });
    expect(await fallbacks(unprovable)).toEqual([
      ["claude-plugin", "claude-mcp", "codex-mcp"], ["claude-plugin", "claude-mcp", "codex-mcp"], ["copy-skill"], ["copy-backup"],
    ]);
    // An app this daemon can prove, and a caller that isn't it.
    const provable = await fixture({ configAuthority: signedApp().peers });
    expect(await fallbacks(provable)).toEqual([[], [], [], ["copy-backup"]]);
  });

  test("the daemon's layout save refuses a connection that isn't conch's signed Mac app, and saves the app's", async () => {
    const held: SidebarGroups = { v: 1, groups: [{ id: "group:one", name: "One" }], placements: {}, rows: {}, sections: [] };
    let layout = held;
    // This test's process stands in for the app: it runs the app's binary, so only its signature is in question.
    const app = { executable: realpathSync(process.execPath) };
    const server = (peers: AppPeers) => fixture({ sidebarGroups: {
      save: appLayoutSave({ peers, held: () => layout, save: (next) => { layout = next; return { ok: true, value: next }; } }),
    } });
    const renamed: SidebarGroups = { ...held, groups: [{ id: "group:one", name: "Renamed" }] };
    // The daemon's own check, codesign included, of this process (bun): not conch's Mac app.
    const refusing = await server(new AppPeers({ app: async () => app }));
    expect(JSON.parse(await refusing.request({ kind: "sidebar-groups", layout: renamed }))).toMatchObject({ kind: "sidebar-groups-error", error: expect.any(String) });
    expect(layout).toEqual(held);
    const saving = await server(new AppPeers({ app: async () => app, signature: async () => ({ ok: true }) }));
    expect(JSON.parse(await saving.request({ kind: "sidebar-groups", layout: renamed }))).toEqual({ kind: "sidebar-groups", layout: renamed });
    expect(layout).toEqual(renamed);
  });

  test("a layout save whose check takes too long is refused within the Mac app's wait, not saved after it gave up", async () => {
    const held: SidebarGroups = { v: 1, groups: [{ id: "group:one", name: "One" }], placements: {}, rows: {}, sections: [] };
    let layout = held;
    const peers = new AppPeers({ app: async () => ({ executable: realpathSync(process.execPath) }), signature: () => new Promise(() => {}) });
    const f = await fixture({ sidebarGroups: {
      save: appLayoutSave({ peers, held: () => layout, save: (next) => { layout = next; return { ok: true, value: next }; }, checkMs: 100 }),
    } });
    const started = Date.now();
    expect(JSON.parse(await f.request({ kind: "sidebar-groups", layout: { ...held, groups: [{ id: "group:one", name: "Renamed" }] } })))
      .toMatchObject({ kind: "sidebar-groups-error", error: expect.any(String) });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(layout).toEqual(held);
  });
  test("ping is answered pong with this pid, from the loop itself: no resolver, no application entry", async () => {
    // The Mac app's liveness probe (DaemonHealth). The resolver below never settles: a ping that waited on anything
    // the daemon does would never be answered, and would read as a frozen daemon.
    const never = new Promise<never>(() => {});
    const f = await fixture({
      sessions: { resolve: () => never },
      application: { runtime: () => never },
    });
    const reply = JSON.parse(await f.request({ kind: "ping" }));
    expect(reply.kind).toBe("pong");
    expect(reply.pid).toBe(process.pid);
    expect(typeof reply.uptimeMs).toBe("number");
    expect(reply.uptimeMs).toBeGreaterThan(0);
    expect(f.reads).toEqual({ resolve: [], current: [] });
    expect(f.calls).toEqual({ configuration: [], session: [], runtime: [], turn: [], device: [] });
    expect(f.logs).toEqual([]);
  });

  test("persisted owner envelopes survive a server restart and foreign owners never read local state", async () => {
    const f = await fixture({ persistentIdentity: true });
    const learnedId = f.options.ownerDeviceId;
    for (let boot = 0; boot < 2; boot += 1) {
      if (boot === 1) {
        await f.server.close();
        const ownerDeviceId = await loadDeviceId(f.root);
        expect(ownerDeviceId).toBe(learnedId);
        const restarted = createControlServer({ ...f.options, ownerDeviceId });
        f.servers.push(restarted);
        expect(await restarted.start()).toBe(true);
      }
      for (const ownerDeviceId of [undefined, learnedId]) {
        expect(await f.request({ kind: "control-envelope", ownerDeviceId, body: inject })).toBe('{"kind":"ack"}\n');
      }
      expect(f.calls.turn).toHaveLength((boot + 1) * 2);
      const beforeReads = structuredClone(f.reads);
      const beforeCalls = structuredClone(f.calls);
      const refusal: RoutingRefusal = JSON.parse(await f.request({
        kind: "control-envelope", ownerDeviceId: "foreign-device", body: inject,
      }));
      expect(refusal).toMatchObject({ kind: "routing-error", code: "foreign-owner" });
      expect(f.reads).toEqual(beforeReads);
      expect(f.calls).toEqual(beforeCalls);
    }
  });

  test("an address the daemon resolves asynchronously is what the turn entry receives", async () => {
    // The daemon's resolve reads the registry to re-address a window parked on
    // a background job, so it returns a promise; dispatching the promise
    // itself would drop every event.
    const f = await fixture({
      sessions: { resolve: async (value) => ({ ...(value as object), sessionId: "job-row" }) },
    });
    expect(await f.request({ type: "turn-end", sessionId: "stale-window", label: "conch", announce: "", eventAt: 1 })).toBe('{"kind":"ack"}\n');
    expect(f.calls.turn).toHaveLength(1);
    expect(f.calls.turn[0]).toMatchObject({ type: "turn-end", sessionId: "job-row" });
  });

  test("A1 persisted-owner inject equals an unwrapped turn and foreign inject has zero local reads", async () => {
    const f = await fixture({ persistentIdentity: true });
    expect(await f.request(inject)).toBe('{"kind":"ack"}\n');
    expect(await f.request({ kind: "control-envelope", ownerDeviceId: await loadDeviceId(f.root), body: inject })).toBe('{"kind":"ack"}\n');
    expect(f.calls.turn).toHaveLength(2);
    expect({ ...f.calls.turn[1], eventAt: 0 }).toEqual({ ...f.calls.turn[0], eventAt: 0 });
    expect(f.calls.turn[1]).toMatchObject({ type: "inject", sessionId: "local-key", label: "canonical", announce: "deliver this", cwd: "/local", pid: 42, transcriptPath: "/local/turn.jsonl" });
    f.reads.resolve.length = 0;
    f.reads.current.length = 0;
    const response = JSON.parse(await f.request({ kind: "control-envelope", ownerDeviceId: "other-mac", body: inject }));
    expect(response).toMatchObject({ kind: "routing-error", code: "foreign-owner" });
    expect(f.reads).toEqual({ resolve: [], current: [] });
    expect(f.calls.turn).toHaveLength(2);
  });

  test("newline framing waits for a complete line and ignores a second line in the frame", async () => {
    const f = await fixture();
    const p = await f.peer();
    p.socket.write('{"kind":"get-');
    await Bun.sleep(25);
    expect(f.reads.resolve).toEqual([]);
    p.socket.write('config"}\n{"kind":"system-woke"}\n');
    expect(await within(p.done)).toBe('{"kind":"config-error","error":"stub configuration"}\n');
    expect(f.calls.configuration).toEqual([{ kind: "get-config" }]);
    expect(f.calls.device).toEqual([]);
    expect(f.reads.resolve).toHaveLength(1);
  });

  test("append-before-cap destroys an oversized frame even when its final chunk contains newline", async () => {
    const f = await fixture();
    const p = await f.peer({ endOnReply: false });
    const json = JSON.stringify({ kind: "get-config" });
    const frame = json + " ".repeat(65_536 - json.length) + "\n";
    expect(frame.length).toBe(65_537);
    p.socket.write(frame);
    expect(JSON.parse(await within(p.done)).kind).toBe("protocol-error");
    // The server destroyed its side rather than leaving an open half-connection.
    expect(p.socket.writableEnded).toBe(false);
    // Bun 1.4 emits `end` after `destroy()`. The EOF handler used to parse and
    // dispatch the refused frame from there, so an oversized mutation reached
    // the application with no acknowledgement (A16). Refused means refused.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.calls.configuration).toHaveLength(0);
    await within(f.server.close(), "destroyed connection to close");
  });

  test("one handled request ignores later data while its runtime result is pending", async () => {
    const entered = deferred<void>();
    const result = deferred<SessionControlResponse>();
    const f = await fixture();
    f.application.runtime = (message) => {
      f.calls.runtime.push(message);
      entered.resolve();
      return result.promise;
    };
    try {
      const p = await f.peer();
      p.socket.write('{"kind":"resumable"}\n');
      await within(entered.promise, "runtime entry");
      p.socket.write('{"kind":"get-config"}\n' + "x".repeat(64_001));
      await Bun.sleep(25);
      result.resolve({ kind: "app-error-ack" });
      expect(await within(p.done)).toBe('{"kind":"app-error-ack"}\n');
      expect(f.calls.runtime).toEqual([{ kind: "resumable" }]);
      expect(f.calls.configuration).toEqual([]);
      expect(f.reads.resolve).toHaveLength(1);
    } finally {
      result.resolve({ kind: "app-error-ack" });
    }
  });

  test.each(["", "  \t "])("empty or whitespace EOF closes without dispatch: %j", async (frame) => {
    const f = await fixture();
    const p = await f.peer();
    p.socket.end(frame);
    expect(JSON.parse(await within(p.done)).kind).toBe("protocol-error");
    expect(f.reads.resolve).toEqual([]);
    expect(Object.values(f.calls).flat()).toEqual([]);
  });

  test("accepted turn is delivered synchronously and replies with an ack without awaiting completion", async () => {
    const completion = deferred<void>();
    const f = await fixture();
    const synchronous: number[] = [];
    const current = f.sessions.current;
    f.sessions.current = (id) => {
      // Any deferred delivery runs after this checkpoint, even a microtask.
      queueMicrotask(() => synchronous.push(f.calls.turn.length));
      return current(id);
    };
    f.application.turn = (event) => {
      f.calls.turn.push(event);
      // A void consumer must ignore even an accidentally returned work promise.
      return completion.promise;
    };
    try {
      expect(await f.request(inject)).toBe('{"kind":"ack"}\n');
      expect(synchronous).toEqual([1]);
      expect(f.calls.turn).toHaveLength(1);
      expect(f.calls.turn[0]).toMatchObject({
        type: "inject", sessionId: "local-key", label: "canonical", announce: "deliver this",
        cwd: "/local", pid: 42, transcriptPath: "/local/turn.jsonl",
      });
      expect(f.calls.turn[0]!.eventAt).toBeGreaterThan(1);
    } finally {
      completion.resolve();
    }
  });

  test.each([
    inject, { kind: "get-config" }, { type: "pause" },
    { kind: "session-start", backend: "claude" }, { kind: "audio-sink", sink: "phone" },
  ])("foreign-owner envelope is refused before any local reader or application entry: %j", async (body) => {
    const f = await fixture();
    const envelope: ControlEnvelope = { kind: "control-envelope", ownerDeviceId: "other-mac", body };
    const reply: RoutingRefusal = JSON.parse(await f.request(envelope));
    expect(reply).toEqual({
      kind: "routing-error", code: "foreign-owner", ownerDeviceId: "other-mac",
      error: "this daemon cannot route to a foreign owner",
    });
    expect(f.reads).toEqual({ resolve: [], current: [] });
    expect(Object.values(f.calls).flat()).toEqual([]);
  });

  test.each([undefined, "this-mac"])("local envelope preserves the legacy body: owner %j", async (ownerDeviceId) => {
    const f = await fixture();
    const body = { kind: "get-config" } as const;
    expect(await f.request({ kind: "control-envelope", ownerDeviceId, body })).toBe(await f.request(body));
    expect(f.reads.resolve).toEqual([body, body]);
    expect(f.calls.configuration).toEqual([body, body]);
    expect(f.reads.current).toEqual([]);
  });

  test("configuration, session, runtime, turn and device are decoded before their five entries", async () => {
    const f = await fixture();
    expect(JSON.parse(await f.request({ kind: "set-config", key: "read-full", value: true, extra: 1 })).kind).toBe("config-error");
    expect(JSON.parse(await f.request({ kind: "session-command", sessionId: " local ", command: "dismiss", extra: 1 })).kind).toBe("session-error");
    expect(JSON.parse(await f.request({ kind: "resumable", query: "  project ", extra: 1 })).kind).toBe("app-error-ack");
    expect(await f.request({ type: "pause" })).toBe('{"kind":"ack"}\n');
    expect(JSON.parse(await f.request({ kind: "system-woke", extra: 1 })).kind).toBe("ack");
    expect(f.calls).toEqual({
      configuration: [{ kind: "set-config", key: "read-full", value: true }],
      session: [{ kind: "session-command", sessionId: "local", command: "dismiss" }],
      runtime: [{ kind: "resumable", query: "project" }],
      turn: [{ type: "pause", sessionId: "", label: "", announce: "" }],
      device: [{ kind: "system-woke" }],
    });
    expect(f.reads.current).toEqual([]);
  });

  test("local resolution precedes classification and canonical inject lookup", async () => {
    const f = await fixture();
    f.sessions.resolve = (value) => {
      f.reads.resolve.push(value);
      return { ...(value as object), sessionId: "window-key" };
    };
    await f.request(inject);
    expect(f.reads.current).toEqual(["window-key"]);
    expect(f.calls.turn[0]!.sessionId).toBe("window-key");
    await f.request({ kind: "session-command", sessionId: "agent-id", command: "dismiss" });
    expect(f.calls.session[0]!.sessionId).toBe("window-key");
  });

  test("malformed and unpublished requests never reach the application", async () => {
    const f = await fixture({ sessions: { current: () => ({ published: false }) } });
    for (const body of [inject, { ...inject, announce: "" }, { kind: "session-command", command: "bogus" }, { kind: "session-start", backend: "bogus" }]) {
      expect(JSON.parse(await f.request(body)).kind).toBe("session-error");
    }
    expect(JSON.parse(await f.request({ kind: "set-config", key: "bogus" })).kind).toBe("config-error");
    expect(JSON.parse(await f.request({ type: "bogus" })).kind).toBe("session-error");
    const p = await f.peer();
    p.socket.end("not json");
    expect(JSON.parse(await within(p.done)).kind).toBe("protocol-error");
    expect(Object.values(f.calls).flat()).toEqual([]);
  });

  test("auxiliary device coercions remain permissive and labels remain presentation", async () => {
    const f = await fixture();
    for (const body of [
      { kind: "audio-sink", sink: { bad: true } }, { kind: "audio-sink", sink: "phone" },
      { kind: "phone-spoke", reason: 7, text: "x".repeat(65) },
      { kind: "phone-speaking", speaking: "true", label: 7, session: { ownerDeviceId: "foreign", localSessionKey: "ignored" } },
      { kind: "phone-speaking", speaking: true, label: "l".repeat(130) },
      { kind: "phone-device", footprintMB: "12.7", battery: 0.515, batteryState: false, uptime: "121", freeGB: 2, lowPower: true, thermal: "nominal" },
      { kind: "phone-device", footprintMB: "nonsense", freeGB: "2", lowPower: "true" },
      { kind: "open-pairing" },
      { kind: "phone-showing", sessionId: "s-1" }, { kind: "phone-showing" }, { kind: "phone-showing", sessionId: 7 },
    ]) expect(await f.request(body)).toBe('{"kind":"ack"}\n');
    expect(f.calls.device).toEqual([
      { kind: "audio-sink", sink: "mac" }, { kind: "audio-sink", sink: "phone" },
      { kind: "phone-spoke", reason: "unknown", text: "x".repeat(60) },
      { kind: "phone-speaking", speaking: false, label: "" },
      { kind: "phone-speaking", speaking: true, label: "l".repeat(120) },
      expect.objectContaining({ kind: "phone-device" }),
      expect.objectContaining({ kind: "phone-device" }),
      { kind: "open-pairing" },
      { kind: "phone-showing", sessionId: "s-1" }, { kind: "phone-showing" }, { kind: "phone-showing" },
    ]);
    expect(f.reads.current).toEqual([]);
  });

  test("close releases the path so a second start binds and handles requests", async () => {
    const f = await fixture();
    await f.server.close();
    expect(existsSync(f.socketPath)).toBe(false);
    const second = createControlServer(f.options);
    f.servers.push(second);
    expect(await second.start()).toBe(true);
    expect(JSON.parse(await f.request({ kind: "get-config" })).kind).toBe("config-error");
    // Closing the old handle twice must never unlink the new listener.
    await f.server.close();
    expect(existsSync(f.socketPath)).toBe(true);
    await second.close();
    expect(await f.server.start()).toBe(true);
    expect(await f.request({ type: "pause" })).toBe('{"kind":"ack"}\n');
  });

  /**
   * The Mac app takes the front back from the Terminal window conch raised to
   * type, so it must hear when the keystrokes are DONE, not when the line was
   * accepted. Only its inject carries `awaitDelivery`.
   */
  test("an awaitDelivery inject is answered inject-done only once its delivery settles", async () => {
    const delivery = deferred<void>();
    const f = await fixture();
    f.application.turn = (event) => {
      f.calls.turn.push(event);
      return delivery.promise;
    };
    const p = await f.peer();
    let answered = false;
    void p.done.then(() => { answered = true; });
    p.socket.write(JSON.stringify({ ...inject, awaitDelivery: true }) + "\n");
    await waitFor(() => f.calls.turn.length);
    expect(f.calls.turn).toHaveLength(1);
    expect(f.calls.turn[0]).toMatchObject({ type: "inject", awaitDelivery: true });
    expect(answered).toBe(false);
    delivery.resolve();
    expect(JSON.parse(await within(p.done))).toMatchObject({ kind: "inject-done", delivered: false, error: "delivery outcome is unknown" });
  });

  test("an inject that does not ask still returns at acceptance, never waiting on delivery", async () => {
    const delivery = deferred<void>();
    const f = await fixture();
    f.application.turn = (event) => {
      f.calls.turn.push(event);
      return delivery.promise;
    };
    try {
      expect(await within(forwardToDaemonSocket(f.socketPath, JSON.stringify(inject)))).toBe('{"kind":"ack"}');
      expect(f.calls.turn).toHaveLength(1);
      expect(f.calls.turn[0]!.awaitDelivery).toBeUndefined();
    } finally {
      delivery.resolve();
    }
  });

  // The phone shows "delivered" or "not delivered" from this, so the outcome
  // rides the answer; a delivery with no outcome is explicitly unconfirmed.
  test("inject-done carries whether the words landed", async () => {
    for (const landed of [true, false]) {
      const f = await fixture({ application: { turn: () => Promise.resolve(landed) } });
      expect(JSON.parse(await f.request({ ...inject, awaitDelivery: true }))).toEqual({
        kind: "inject-done", delivered: landed,
      });
    }
  });

  /**
   * "Failed" alone is unusable from another room. On 2026-09-16 a dialog was open on
   * the user's Mac, every AppleScript call was blocked, and three sends from his phone
   * died with nothing on screen saying so. The cause the daemon already knew now
   * rides the answer, with whether the words survived on the Mac's clipboard.
   */
  test("inject-done carries why a send didn't land, and whether the words are on the clipboard", async () => {
    const f = await fixture({
      application: { turn: () => Promise.resolve({ delivered: false, reason: "system-dialog-blocking", onClipboard: true }) },
    });
    expect(JSON.parse(await f.request({ ...inject, awaitDelivery: true }))).toEqual({
      kind: "inject-done", delivered: false, reason: "system-dialog-blocking", onClipboard: true,
    });

    // A failure conch cannot name says only that it did not land: an invented cause
    // sends someone to fix the wrong thing.
    const unnamed = await fixture({ application: { turn: () => Promise.resolve({ delivered: false }) } });
    expect(JSON.parse(await unnamed.request({ ...inject, awaitDelivery: true }))).toEqual({
      kind: "inject-done", delivered: false,
    });
  });

  // Bounded: a delivery still running past the wait is answered as taken, not
  // left to the phone bridge's forward timeout, which would read as a failure.
  test("a delivery still running at the bound is answered inject-accepted", async () => {
    const delivery = deferred<boolean>();
    const f = await fixture({ deliveryWaitMs: 40, application: { turn: () => delivery.promise } });
    try {
      expect(JSON.parse(await f.request({ ...inject, awaitDelivery: true }))).toEqual({ kind: "inject-accepted" });
    } finally {
      delivery.resolve(true);
    }
  });

  /**
   * The defect the user hit: `inject-accepted` closed the request and the phone called it
   * "Sent". A failure twenty-one seconds later had nowhere to go, so a message that never
   * landed sat on his screen looking delivered. Acceptance is not an outcome — the
   * TERMINAL one has to reach the client that is still holding the words, even though
   * the request it arrived on is long closed.
   */
  test("a send that fails after the accepted answer still reports its terminal outcome", async () => {
    const delivery = deferred<boolean | { delivered: false; reason: string }>();
    const settled: unknown[] = [];
    const f = await fixture({
      deliveryWaitMs: 40,
      application: { turn: () => delivery.promise },
      onDelivery: (entry) => void settled.push(entry),
    });
    const opId = "11111111-2222-3333-4444-555555555555";
    expect(JSON.parse(await f.request({ ...inject, awaitDelivery: true, opId })))
      .toEqual({ kind: "inject-accepted", opId });
    expect(settled).toEqual([]);

    delivery.resolve({ delivered: false, reason: "system-dialog-blocking" });
    await within(Promise.resolve(delivery.promise));
    await Bun.sleep(5);
    expect(settled).toEqual([{
      opId, sessionId: "local-key", at: expect.any(Number),
      kind: "inject-done", delivered: false, reason: "system-dialog-blocking",
    }]);
  });

  test("a delivery that settles inside the bound reports the same outcome once", async () => {
    const settled: unknown[] = [];
    const f = await fixture({
      application: { turn: () => Promise.resolve(true) },
      onDelivery: (entry) => void settled.push(entry),
    });
    const opId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    expect(JSON.parse(await f.request({ ...inject, awaitDelivery: true, opId })))
      .toEqual({ kind: "inject-done", delivered: true, opId });
    await Bun.sleep(5);
    expect(settled).toEqual([{ opId, sessionId: "local-key", at: expect.any(Number), kind: "inject-done", delivered: true }]);
  });

  // No operation id, nothing to correlate: hooks and the CLI keep the old wire exactly.
  test("a send without an operation id publishes no delivery", async () => {
    const settled: unknown[] = [];
    const f = await fixture({
      application: { turn: () => Promise.resolve(true) },
      onDelivery: (entry) => void settled.push(entry),
    });
    expect(JSON.parse(await f.request({ ...inject, awaitDelivery: true })))
      .toEqual({ kind: "inject-done", delivered: true });
    await Bun.sleep(5);
    expect(settled).toEqual([]);
  });

  test("the bound sits under the phone bridge's inject forward budget", () => {
    expect(INJECT_DELIVERY_WAIT_MS).toBeGreaterThan(5_000);
    expect(INJECT_DELIVERY_WAIT_MS).toBeLessThan(injectTimeoutFor(JSON.stringify(inject)) - 2_000);
  });

  test("awaitDelivery must be true when present", async () => {
    const f = await fixture();
    expect(JSON.parse(await f.request({ ...inject, awaitDelivery: false }))).toEqual({
      kind: "session-error", error: "awaitDelivery must be true when present",
    });
    expect(f.calls.turn).toEqual([]);
  });

  test("start replaces a stale path, makes it private, and respects a live owner", async () => {
    const f = await fixture({ stale: true });
    expect(statSync(f.socketPath).isSocket()).toBe(true);
    expect(statSync(f.socketPath).mode & 0o777).toBe(0o600);
    const second = createControlServer(f.options);
    f.servers.push(second);
    expect(await second.start()).toBe(false);
    await second.close();
    expect(existsSync(f.socketPath)).toBe(true);
    expect(JSON.parse(await f.request({ kind: "get-config" })).kind).toBe("config-error");
  });
});


describe("atomic daemon socket ownership", () => {
  test("simultaneous starters admit one owner and losing cleanup preserves its socket", async () => {
    const f = await fixture();
    await f.server.close();
    const first = createControlServer(f.options);
    const second = createControlServer(f.options);
    f.servers.push(first, second);
    const results = await Promise.all([first.start(), second.start()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await (results[0] ? second : first).close();
    expect(await f.request({ kind: "app-error", context: "test", error: "synthetic" })).not.toBeUndefined();
  });

  test("closing an old owner preserves a replacement socket path", async () => {
    const f = await fixture();
    renameSync(f.socketPath, join(f.root, "detached.sock"));
    writeFileSync(f.socketPath, "replacement sentinel");
    const replacement = statSync(f.socketPath).ino;
    await f.server.close();
    expect(existsSync(f.socketPath)).toBe(true);
    expect(statSync(f.socketPath).ino).toBe(replacement);
  });
});


test("a competing daemon never initializes child services", async () => {
  const f = await fixture();
  let initialized = false;
  await runDaemon({ socketPath: f.socketPath } as never, async () => { initialized = true; });
  expect(initialized).toBe(false);
});

test("a supplied ownership token cannot be reused after close to replace a new owner", async () => {
  const f = await fixture();
  await f.server.close();
  const ownership = (await acquireControlOwnership(f.socketPath))!;
  const first = createControlServer({ ...f.options, ownership });
  f.servers.push(first);
  expect(await first.start()).toBe(true);
  await first.close();
  const replacement = createControlServer(f.options);
  f.servers.push(replacement);
  expect(await replacement.start()).toBe(true);
  expect(await first.start()).toBe(false);
});

test("every concurrent start awaits publication of the owned socket", async () => {
  const f = await fixture();
  await f.server.close();
  const ownership = (await acquireControlOwnership(f.socketPath))!;
  const server = createControlServer({ ...f.options, ownership });
  f.servers.push(server);
  const first = server.start();
  try {
    expect(await server.start()).toBe(true);
    expect(existsSync(f.socketPath)).toBe(true);
  } finally { await first; }
});
