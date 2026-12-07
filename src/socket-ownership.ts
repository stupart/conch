import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, fchmodSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { release, tmpdir } from "node:os";
import { join } from "node:path";

export interface SocketOwnership {
  readonly socketPath: string;
  readonly active: boolean;
  release(): void;
}

let flock: ((fd: number, operation: number) => number) | undefined;
let getsockopt: ((fd: number, level: number, name: number, value: Int32Array | Uint32Array | Uint8Array, length: Uint32Array) => number) | null | undefined;
let pidinfo: ((pid: number, flavor: number, arg: bigint, buffer: Buffer, size: number) => number) | null | undefined;

function libSystem(): void {
  if (getsockopt !== undefined) return;
  try {
    const symbols = dlopen("/usr/lib/libSystem.B.dylib", {
      getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    }).symbols;
    getsockopt = symbols.getsockopt;
    pidinfo = symbols.proc_pidinfo;
  } catch { getsockopt = null; pidinfo = null; }
}

/** The descriptor under a net.Socket the daemon accepted (`_handle.fd`, Bun 1.4), or null. */
function socketFd(socket: unknown): number | null {
  if (process.platform !== "darwin") return null;
  const fd = (socket as { _handle?: { fd?: unknown } } | null | undefined)?._handle?.fd;
  return typeof fd === "number" && Number.isSafeInteger(fd) && fd >= 0 ? fd : null;
}

/** SOL_LOCAL (0) and its options, from <sys/un.h>. */
const SOL_LOCAL = 0, LOCAL_PEERPID = 2, LOCAL_PEERUUID = 4, LOCAL_PEERTOKEN = 6;

/**
 * The process at the other end of a connection the daemon accepted, as the kernel says now (macOS `LOCAL_PEERPID`: the
 * last process to use the connection's other end), never as anything the client wrote. Null when it can't be read: not
 * macOS, the connection closed, or a socket whose descriptor Bun doesn't expose (`_handle.fd`, Bun 1.4's net.Socket).
 */
export function socketPeerPid(socket: unknown): number | null {
  const fd = socketFd(socket);
  if (fd === null) return null;
  libSystem();
  if (!getsockopt) return null;
  const pid = new Int32Array(1);
  const length = new Uint32Array([4]);
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, pid, length) !== 0 || length[0] !== 4) return null;
  return pid[0]! > 1 ? pid[0]! : null;
}

/**
 * Who connected, as the kernel had it when the daemon accepted the connection: read then, never later.
 *
 * A pid alone is not who asked. A process can connect, write a request and `exec` another program, conch's Mac app
 * itself, keeping its pid and its start time: checked afterwards, the pid runs the app, signed. So a connection is held
 * to the program that made it. The kernel gives a process a new pid version at every exec (the audit token's
 * `val[7]`, <bsm/libbsm.h> `audit_token_to_pidversion`; `LOCAL_PEERTOKEN` reads the peer's token as it is at that
 * moment), and keeps, for the connection, the UUID of the executable the connecting process ran when it first used
 * the socket (`LOCAL_PEERUUID`; measured 2026-12-02: unchanged by a later exec in the same process, the connecting
 * perl's still after it exec'd /bin/sh and wrote). A request is taken from the process that connected only while it
 * still runs that program (`askingPeer`).
 *
 * What the kernel can't tell apart: processes sharing one socket. A forked child writing on a descriptor it inherited
 * becomes the connection's last user, so `askingPeer` sees another pid and refuses; anything else that shares the
 * descriptor is the same program, or has exec'd and is caught by its version and image. Left open: an exec that comes
 * before the daemon accepts, by a program built with the app's executable UUID (the UUID is the binary's LC_UUID, which
 * a binary can copy); only a per-message audit token (a Mach message, as XPC uses) would close it.
 */
export interface ConnectionPeer {
  pid: number;
  /** Its pid version when the daemon accepted the connection. */
  version: number;
  /** The UUID of the executable it connected with, as hex. */
  image: string;
}

/** What a live process runs now: its pid version and its main executable's UUID. */
export interface ProcessImage { version: number; image: string }
export type ProcessImageProbe = (pid: number) => ProcessImage | null;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");

/** Read as the connection is accepted (control-server.ts). Null when the kernel can't say, and then nothing is proven. */
export function connectionPeer(socket: unknown): ConnectionPeer | null {
  const fd = socketFd(socket);
  if (fd === null) return null;
  libSystem();
  if (!getsockopt) return null;
  // audit_token_t, <mach/message.h>: unsigned int val[8]; val[5] the pid, val[7] its version.
  const token = new Uint32Array(8);
  const tokenLength = new Uint32Array([32]);
  const uuid = new Uint8Array(16);
  const uuidLength = new Uint32Array([16]);
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, token, tokenLength) !== 0 || tokenLength[0] !== 32) return null;
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERUUID, uuid, uuidLength) !== 0 || uuidLength[0] !== 16) return null;
  const pid = token[5]! | 0;
  return pid > 1 ? { pid, version: token[7]! | 0, image: hex(uuid) } : null;
}

/**
 * The pid version and executable UUID `pid` runs now: `proc_pidinfo` flavor 17, PROC_PIDUNIQIDENTIFIERINFO, from XNU's
 * bsd/sys/proc_info_private.h (struct proc_uniqidentifierinfo, 56 bytes: p_uuid[16], p_uniqueid, p_puniqueid, then the
 * int32 p_idversion at 32). It answers for any process unprivileged, conch's hardened app included, and its version is
 * the one `task_info(TASK_AUDIT_TOKEN)` gives (checked 2026-12-02). Null when it can't be read, and then nothing matches.
 */
export function processImage(pid: number): ProcessImage | null {
  if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 1) return null;
  libSystem();
  if (!pidinfo) return null;
  const info = Buffer.alloc(56);
  try { if (pidinfo(pid, 17, 0n, info, info.length) !== info.length) return null; } catch { return null; }
  return { version: info.readInt32LE(32), image: hex(info.subarray(0, 16)) };
}

/** Said when the process asking on a connection isn't running what it connected with. */
export const PEER_CHANGED = "the program on this connection changed since it connected";

/**
 * Said in place of any other reason, by every refusal that rests on knowing who is asking, while this Mac's kernel
 * doesn't answer the daemon's start-up check (`verifyPeerProof`): the other reasons would name the wrong cause.
 */
export const PEER_PROOF_UNAVAILABLE = "this Mac's conch can't verify which program is asking (process information unavailable on this macOS)";

/**
 * The one message the user gets when a macOS update breaks this: what stopped working, what still works, and what to do.
 * Kept as its parts, so each is said wherever the message is (`peerProofText`): in the notice and in every refusal.
 */
export interface PeerProofNotice {
  stopped: readonly string[];
  works: readonly string[];
  action: string;
}

export function peerProofNotice(): PeerProofNotice {
  return {
    stopped: [
      "saving the sidebar layout",
      "starting or naming project team leads and editing team templates from the app",
      "the chief of staff's routing",
      // settings.ts `MAC_ONLY_SETTINGS`: no one can change them until then, short of the file.
      "changing the settings only the Mac app changes (edit settings.json and restart conch for those)",
      // control-server.ts `socketSendOrigin`: the composer's sends still go in, as nobody's words. The keyboard in the
      // chief's own window, the mic and the phone still file.
      "filing what you type to the chief of staff from the Mac",
    ],
    works: ["sessions", "voice", "sending", "deliverables"],
    action: "conch needs updating for this macOS",
  };
}

/** The notice as said: once, plainly. */
export function peerProofText(notice: PeerProofNotice = peerProofNotice()): string {
  return `${PEER_PROOF_UNAVAILABLE}, so these have stopped working: ${notice.stopped.join("; ")}. Everything else still works `
    + `(${notice.works.join(", ")}, and the rest); ${notice.action}.`;
}

let proofUnavailable: string | undefined;

/** What the start-up check found failing, or nothing. While it is set no connection proves anyone (`askingPeer`). */
export function peerProofUnavailable(): string | undefined { return proofUnavailable; }
export function setPeerProofUnavailable(why: string | undefined): void { proofUnavailable = why; }

/** Whether `peer` still runs the program it connected with: the same pid version and executable. */
export function sameProgram(peer: ConnectionPeer, now: ProcessImageProbe = processImage): boolean {
  const current = now(peer.pid);
  return current !== null && current.version === peer.version && current.image === peer.image;
}

/**
 * The process asking on a connection now, held to the one that connected (`connected`, `connectionPeer`): that one,
 * still running what it connected with; `changed` when another process wrote on it or the one that connected exec'd;
 * null when the kernel can't say, which proves nothing.
 */
export function askingPeer(socket: unknown, connected: ConnectionPeer | null, now: ProcessImageProbe = processImage, lastUser = socketPeerPid): ConnectionPeer | { changed: string } | null {
  return proofUnavailable === undefined ? holdsTo(socket, connected, now, lastUser) : null;
}

function holdsTo(socket: unknown, connected: ConnectionPeer | null, now: ProcessImageProbe, lastUser: (socket: unknown) => number | null): ConnectionPeer | { changed: string } | null {
  if (!connected) return null;
  const pid = lastUser(socket);
  if (pid === null) return null;
  const current = now(connected.pid);
  if (!current) return null;
  return pid === connected.pid && current.version === connected.version && current.image === connected.image ? connected : { changed: PEER_CHANGED };
}

export interface PeerProofProbes {
  connected?: (socket: unknown) => ConnectionPeer | null;
  image?: ProcessImageProbe;
  lastUser?: (socket: unknown) => number | null;
}

/**
 * Whether this Mac's kernel says who is asking, as the daemon reads it (`connectionPeer`, `processImage`,
 * `askingPeer`): the daemon connects to a scratch socket of its own and must find itself, its pid, pid version and
 * executable UUID all read and agreeing. What failed, or nothing when it works.
 */
export async function checkPeerProof(probes: PeerProofProbes = {}, dir = tmpdir(), timeoutMs = 3_000): Promise<string | undefined> {
  if (process.platform !== "darwin") return "this isn't macOS";
  const connected = probes.connected ?? connectionPeer, image = probes.image ?? processImage, lastUser = probes.lastUser ?? socketPeerPid;
  const path = join(dir, `conch-peer-check-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`);
  return new Promise((resolve) => {
    let client: Socket | undefined;
    let done = false;
    const finish = (why?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client?.destroy();
      server.close();
      try { unlinkSync(path); } catch { /* gone */ }
      resolve(why);
    };
    const timer = setTimeout(() => finish(`its own test connection wasn't answered within ${timeoutMs / 1000} s`), timeoutMs);
    const server = createServer((socket) => {
      socket.on("error", () => {});
      const at = connected(socket);
      socket.once("data", () => {
        const self = image(process.pid);
        if (!at) return finish("getsockopt LOCAL_PEERTOKEN or LOCAL_PEERUUID didn't answer for its own test connection");
        if (!self) return finish("proc_pidinfo PROC_PIDUNIQIDENTIFIERINFO didn't answer for the daemon itself");
        if (at.pid !== process.pid || at.version !== self.version || at.image !== self.image) {
          return finish(`its own test connection named pid ${at.pid}, version ${at.version}, executable ${at.image}, and proc_pidinfo pid ${process.pid}, version ${self.version}, executable ${self.image}`);
        }
        const asking = holdsTo(socket, at, image, lastUser);
        finish(asking && "pid" in asking ? undefined : "asked again, its own test connection didn't hold to the daemon itself");
      });
    });
    server.on("error", (error) => finish(`its test socket failed (${error.message})`));
    server.listen(path, () => {
      client = connect(path, () => client!.write("x"));
      client.on("error", (error) => finish(`its test connection failed (${error.message})`));
    });
  });
}

/** This Mac's macOS version, for the log; Darwin's when it can't be read. */
function macOSVersion(): string {
  try {
    const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8");
    const version = /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
    if (version) return `macOS ${version}`;
  } catch { /* below */ }
  return `Darwin ${release()}`;
}

/**
 * The daemon's start-up check (`checkPeerProof`). When it fails, every proof of who is asking is refused, saying so
 * (`PEER_PROOF_UNAVAILABLE`), never allowed: the log says what failed and on which macOS, and the user is told once,
 * since the chief of staff's routing, team leads, team templates, layout saves, the Mac-only settings and filing the Mac
 * composer's words to the chief are all refused until it is fixed.
 */
export async function verifyPeerProof(deps: {
  log(line: string): void;
  notify?(body: string): void;
  check?: () => Promise<string | undefined>;
  /** How long between tries, and between looks again once it has failed; for tests. */
  retryMs?: number;
  againMs?: number;
}): Promise<boolean> {
  const check = deps.check ?? (() => checkPeerProof());
  // One check is one connection answered within three seconds, and a daemon just started on a busy Mac can miss that
  // (2026-12-07: the chief's sandbox, restarting its daemon beside other work, was refused everything for that reason).
  // A miss is not the kernel saying no: it is asked a few times before anything is refused.
  let why = await check();
  for (let tries = 1; why !== undefined && tries < 4; tries += 1) {
    deps.log(`peer proof: the start-up check failed (${why}); trying again`);
    await new Promise((resolve) => setTimeout(resolve, deps.retryMs ?? 2_000));
    why = await check();
  }
  setPeerProofUnavailable(why);
  if (why === undefined) return true;
  deps.log(`PEER PROOF UNAVAILABLE on ${macOSVersion()}: ${why}. ${peerProofText()}`);
  deps.notify?.(peerProofText());
  // And looked at again while it is refused, so one bad start doesn't cost the whole run: a pass lifts it, and says so.
  const again = setInterval(() => {
    void check().then((now) => {
      if (now !== undefined) return;
      clearInterval(again);
      setPeerProofUnavailable(undefined);
      deps.log("peer proof: the check passes now; conch can verify which program is asking again");
    }).catch(() => {});
  }, deps.againMs ?? 60_000);
  (again as { unref?: () => void }).unref?.();
  return false;
}

/** Keep the lock file: unlinking it would let two owners lock different inodes. */
export function lockSocketPath(socketPath: string): SocketOwnership | null {
  flock ??= dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols.flock;
  const fd = openSync(socketPath + ".lock", constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    // LOCK_EX | LOCK_NB. The kernel drops ownership even after a hard crash.
    if (flock(fd, 2 | 4) !== 0) {
      closeSync(fd);
      return null;
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  let released = false;
  return {
    socketPath,
    get active() { return !released; },
    release() {
      if (released) return;
      released = true;
      closeSync(fd);
    },
  };
}
