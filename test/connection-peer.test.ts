import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { AppPeers } from "../src/app-peer.ts";
import { provenCaller } from "../src/chief-route.ts";
import type { SessionInfo } from "../src/sessions.ts";
import {
  askingPeer, checkPeerProof, connectionPeer, PEER_CHANGED, peerProofNotice, peerProofUnavailable, processImage,
  setPeerProofUnavailable, verifyPeerProof, type ConnectionPeer,
} from "../src/socket-ownership.ts";

// 2026-12-02 review: a process could connect, write a request and exec conch's Mac app, keeping its pid and start time.
// The kernel, asked on a real socket, says the program on the connection is no longer the one that connected.

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const done of cleanup.splice(0)) done();
  setPeerProofUnavailable(undefined);
});

/** A scratch socket, and the first connection to it with who connected, as the daemon reads it on accept. */
async function listen(): Promise<{ path: string; accepted: Promise<{ socket: Socket; connected: ConnectionPeer | null }> }> {
  const dir = mkdtempSync(join(tmpdir(), "conch-peer-"));
  const path = join(dir, "s.sock");
  let accept: (value: { socket: Socket; connected: ConnectionPeer | null }) => void = () => {};
  const accepted = new Promise<{ socket: Socket; connected: ConnectionPeer | null }>((resolve) => { accept = resolve; });
  const server: Server = createServer((socket) => accept({ socket, connected: connectionPeer(socket) }));
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanup.push(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { path, accepted };
}

/** perl: connect, wait for the go, then what `then` says, holding the socket across an exec. */
function perl(path: string, then: string) {
  const child = Bun.spawn(["/usr/bin/perl", "-MSocket", "-e",
    `$^F = 100; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; connect($s, pack_sockaddr_un(${JSON.stringify(path)})) or die; sysread($s, my $go, 3); ${then}`],
  { stdout: "ignore", stderr: "ignore" });
  cleanup.push(() => child.kill());
  return child;
}

async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 3_000; !done() && Date.now() < end;) await Bun.sleep(10);
}

test("a process that writes and then execs another program is no longer the one that connected", async () => {
  const { path, accepted } = await listen();
  const child = perl(path, `syswrite($s, "hi\\n"); exec "/bin/sleep", "5"`);
  const { socket, connected } = await accepted;
  expect(connected?.pid).toBe(child.pid);
  expect(askingPeer(socket, connected)).toEqual(connected!);
  socket.write("go\n");
  await until(() => processImage(child.pid)?.version !== connected!.version);
  expect(askingPeer(socket, connected)).toEqual({ changed: PEER_CHANGED });
});

test("a forked child writing on the socket it inherited is not the process that connected", async () => {
  const { path, accepted } = await listen();
  perl(path, `if (fork() == 0) { syswrite($s, "hi\\n"); sleep 5; exit 0 } sleep 5`);
  const { socket, connected } = await accepted;
  let wrote = false;
  socket.once("data", () => { wrote = true; });
  socket.write("go\n");
  await until(() => wrote);
  expect(askingPeer(socket, connected)).toEqual({ changed: PEER_CHANGED });
});

test("on this Mac the daemon's start-up check finds the daemon itself on its own connection", async () => {
  expect(await checkPeerProof()).toBeUndefined();
});

/** Each fact the user is told when proof is unavailable: what stopped, what still works, what to do. */
function namesEveryFact(text: string | undefined): void {
  const notice = peerProofNotice();
  for (const fact of [...notice.stopped, ...notice.works, notice.action]) expect(text).toContain(fact);
}

test("a start-up check that misses once on a busy Mac refuses nothing, and one that keeps failing lifts as soon as it passes", async () => {
  // 2026-12-07: a daemon restarted beside other work had its one test connection go unanswered for 3 s, and refused
  // the chief's routes for the whole run.
  const logs: string[] = [];
  const told: string[] = [];
  let answers: Array<string | undefined> = ["its own test connection wasn't answered within 3 s", undefined];
  expect(await verifyPeerProof({ log: (line) => logs.push(line), notify: (body) => told.push(body), check: async () => answers.shift(), retryMs: 1 })).toBe(true);
  expect([peerProofUnavailable(), told]).toEqual([undefined, []]);
  // Failing every time it is asked at start, it is refused and said; passing later, it works again without a restart.
  let passes = false;
  expect(await verifyPeerProof({ log: (line) => logs.push(line), notify: (body) => told.push(body), check: async () => (passes ? undefined : "no answer"), retryMs: 1, againMs: 5 })).toBe(false);
  expect(peerProofUnavailable()).toBe("no answer");
  expect(told).toHaveLength(1);
  passes = true;
  await Bun.sleep(40);
  expect(peerProofUnavailable()).toBeUndefined();
});

test("when the kernel can't say what a process runs, the daemon says so, and no app, chief or asker is proven", async () => {
  const logs: string[] = [];
  const told: string[] = [];
  expect(await verifyPeerProof({ log: (line) => logs.push(line), notify: (body) => told.push(body), check: () => checkPeerProof({ image: () => null }), retryMs: 1 })).toBe(false);
  expect(peerProofUnavailable()).toEqual(expect.any(String));
  expect(told.length).toBe(1);
  // The one message names what stopped, what still works and what to do: in the notice and in each refusal.
  const notice = peerProofNotice();
  expect([notice.stopped.length, notice.works.length > 0, notice.action.length > 0]).toEqual([5, true, true]);
  namesEveryFact(told[0]);
  // This process, at the app's path, signed, still running what it would have connected with: not the app.
  const self: ConnectionPeer = { pid: process.pid, ...processImage(process.pid)! };
  const peers = new AppPeers({ app: async () => ({ executable: realpathSync(process.execPath) }), signature: async () => ({ ok: true }) });
  expect(await peers.isApp(self)).toBe(false);
  namesEveryFact(await peers.refusal(self));
  // The chief, walked up to its own session: not proven either.
  const chief = { status: "verified", session: { sessionId: "chief" } as SessionInfo } as const;
  const proven = await provenCaller("chief", process.pid, { walk: async () => chief, isChief: () => true, chiefOnly: true });
  expect("caller" in proven).toBe(false);
  namesEveryFact("error" in proven ? proven.error : undefined);
  // A real connection's asker: nobody.
  const { path, accepted } = await listen();
  perl(path, "sleep 5");
  const { socket, connected } = await accepted;
  expect(askingPeer(socket, connected)).toBeNull();
});
