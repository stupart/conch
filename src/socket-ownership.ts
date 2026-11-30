import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, fchmodSync, openSync } from "node:fs";

export interface SocketOwnership {
  readonly socketPath: string;
  readonly active: boolean;
  release(): void;
}

let flock: ((fd: number, operation: number) => number) | undefined;
let getsockopt: ((fd: number, level: number, name: number, value: Int32Array, length: Uint32Array) => number) | null | undefined;

/**
 * The process at the other end of a connection the daemon accepted, as the kernel recorded it when that process
 * connected (macOS `LOCAL_PEERPID`), never as anything the client wrote. Null when it can't be read: not macOS, the
 * connection closed, or a socket whose descriptor Bun doesn't expose (`_handle.fd`, Bun 1.4's net.Socket).
 */
export function socketPeerPid(socket: unknown): number | null {
  if (process.platform !== "darwin") return null;
  const fd = (socket as { _handle?: { fd?: unknown } } | null | undefined)?._handle?.fd;
  if (typeof fd !== "number" || !Number.isSafeInteger(fd) || fd < 0) return null;
  if (getsockopt === undefined) {
    try {
      getsockopt = dlopen("/usr/lib/libSystem.B.dylib", {
        getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      }).symbols.getsockopt;
    } catch { getsockopt = null; }
  }
  if (!getsockopt) return null;
  const pid = new Int32Array(1);
  const length = new Uint32Array([4]);
  // SOL_LOCAL (0), LOCAL_PEERPID (2): <sys/un.h>.
  if (getsockopt(fd, 0, 2, pid, length) !== 0 || length[0] !== 4) return null;
  return pid[0]! > 1 ? pid[0]! : null;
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
