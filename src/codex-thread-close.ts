/**
 * Closing a Codex thread an app-server hosts.
 *
 * Such a row has no pid: its holder is the server, which hosts other threads too, so nothing is typed at it or
 * signalled (`codexThreadRoute`). Close threw the row's reason, and the conversation stayed in the list with no way to
 * be rid of it (the user, 2026-11-29, a thread on Codex's shared daemon).
 *
 * What the protocol offers (codex-cli 0.172.0, `codex app-server generate-ts`, and
 * `app-server/src/request_processors/thread_processor.rs` at `rust-v0.172.0`):
 *
 * - `thread/unsubscribe` drops only the CALLING connection's subscription. conch's connection has none, so it answers
 *   `notSubscribed` and the thread stays loaded. Even with no subscriber left the server keeps a thread for its
 *   `thread_unload_delay_secs` (thirty minutes), a delay fixed when the thread was loaded.
 * - `thread/archive` shuts the loaded thread down at once, a running turn included, releases its writer lock and
 *   moves its rollout to `archived_sessions/`. Archived, it is in no list and can't be resumed.
 * - `thread/unarchive` moves the rollout back where it was and loads nothing.
 *
 * So a close is the pair: archive to unload it, unarchive so it "stays resumable" like any session conch closes. Both
 * name one thread (and the helpers it spawned, which Codex archives and restores with it); no other thread is touched.
 * Tried against a private server in a temp `CODEX_HOME`: the lock was released at the archive, and the rollout was back
 * at its own path, `notLoaded`, after the unarchive.
 *
 * Only the shared daemon listens where conch can connect (`<codexHome>/app-server-control/app-server-control.sock`,
 * websocket frames). The ChatGPT app's server speaks on a private stdio, and a socket may be gone or refuse: then the
 * row is dismissed from conch instead, and the answer says Codex still holds the thread.
 *
 * Once the archive has been sent that answer is no longer known to be true, whatever came back: the restore is tried
 * again on a new connection, and if that fails too the answer says the conversation may be archived.
 */
import { join } from "node:path";

/**
 * One request on an initialized app-server connection: its result, or a throw. `AppServerRefused` when the server
 * answered with an error; anything else means no answer came (a timeout, a dropped socket), so what it did is unknown.
 */
export type AppServerCall = (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
/** A short-lived connection to the app-server listening at `socketPath`. Throws when nothing answers there. */
export type AppServerConnect = <T>(socketPath: string, talk: (call: AppServerCall) => Promise<T>) => Promise<T>;

/** The server answered a request with an error: it did not do what was asked. */
export class AppServerRefused extends Error {}

/** The thread is mid-turn and the close was not allowed to stop it: nothing was closed. */
export class CodexTurnRunning extends Error {
  constructor() { super("Codex is mid-turn in this conversation, so it was not closed"); }
}

/** The app-server pid a row's reason names (`appServerNoTerminal`), or null for a row nothing like that hosts. */
export function appServerHost(noTerminal: string | undefined): number | null {
  const pid = noTerminal && /^hosted by codex app-server \(pid (\d+)\)/.exec(noTerminal)?.[1];
  return pid ? Number(pid) : null;
}

/** Where the app-server daemon of a Codex home listens. */
export const appServerControlSocket = (codexHome: string): string =>
  join(codexHome, "app-server-control", "app-server-control.sock");

export interface HostedCloseResult {
  /** `server`: Codex's server was asked to unload it. `dismissed`: conch only stopped listing it. */
  via: "server" | "dismissed";
  /** What the person should know beyond "closed". */
  note?: string;
}

// The whole close stays well inside the 45 s the daemon gives a session-close to answer (`requestTimeoutMs`): 3 s to
// connect and initialize, 3 s to read, 12 s for the archive (Codex itself waits 10 s for the thread to shut down), 5 s
// for the restore, and at worst 8 s more for the restore again on a new connection.
const READ_MS = 3_000;
const ARCHIVE_MS = 12_000;
const UNARCHIVE_MS = 5_000;

/**
 * Close a thread an app-server hosts: through the server when one of `codexHomes` has a daemon that says it has the
 * thread loaded, else by `dismiss`, with a note that says so. A server that doesn't have it loaded is never asked to
 * archive it: that is another home's daemon, or the thread is the ChatGPT app's. `codexHomes` is empty for a thread
 * whose server is known not to listen anywhere.
 *
 * A thread mid-turn is closed only with `stopTurn` (the archive ends the turn); without it this throws
 * `CodexTurnRunning` and nothing is closed or dismissed.
 */
export async function closeHostedCodexThread(
  threadId: string,
  options: { codexHomes: readonly string[]; stopTurn: boolean; connect?: AppServerConnect; dismiss: () => void },
): Promise<HostedCloseResult> {
  const connect = options.connect ?? connectAppServer;
  let why = "conch can't reach the Codex server that has it open";
  for (const home of new Set(options.codexHomes)) {
    const socket = appServerControlSocket(home);
    // Whether the archive went out. Before it, a failure means this server did nothing. After it, the thread may be
    // archived whatever came back, so it is never again said to be open.
    let archiveSent = false;
    let refused: string | undefined;
    try {
      const closed = await connect(socket, async (call): Promise<HostedCloseResult | null> => {
        const read = await call("thread/read", { threadId }, READ_MS).catch(() => null);
        const status = (read as { thread?: { status?: { type?: unknown } } } | null)?.thread?.status?.type;
        if (typeof status !== "string" || status === "notLoaded") return null;
        if (status === "active" && !options.stopTurn) throw new CodexTurnRunning();
        archiveSent = true;
        try {
          if (await call("thread/archive", { threadId }, ARCHIVE_MS) === undefined) throw new Error("Codex's answer to the archive was empty");
        } catch (error) {
          if (!(error instanceof AppServerRefused)) throw error;
          // It answered no: nothing was archived, and no other home's server has a thread this one has loaded.
          archiveSent = false;
          refused = error.message;
          return null;
        }
        await call("thread/unarchive", { threadId }, UNARCHIVE_MS);
        return { via: "server" };
      });
      if (closed) return closed;
      if (refused) { why = `Codex's server didn't close it (${refused})`; break; }
    } catch (error) {
      if (error instanceof CodexTurnRunning) throw error;
      if (archiveSent) {
        // A refused restore the first time is not asked again: the server has answered.
        const restored = error instanceof AppServerRefused ? false : await connect(socket, async (call) => {
          await call("thread/unarchive", { threadId }, UNARCHIVE_MS);
          return true;
        }).catch(() => false);
        if (restored) return { via: "server" };
        return {
          via: "server",
          note: `Codex was asked to close it and didn't confirm (${(error as Error).message}), so it may have been left archived: if it is missing from Codex, restore it from Codex's archived conversations to resume it`,
        };
      }
    }
  }
  options.dismiss();
  return {
    via: "dismissed",
    note: `removed from conch only: ${why}, so Codex still holds the conversation and drops it when it unloads it`,
  };
}

/**
 * The real connection: JSON-RPC in websocket text frames over the daemon's unix socket, `initialize` first. Each request
 * has its own time to be answered, everything still waiting is failed when the socket closes, and the socket is closed
 * when `talk` settles.
 */
export const connectAppServer: AppServerConnect = async (socketPath, talk) => {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let ended: Error | undefined;
  const end = (error: Error) => {
    ended ??= error;
    for (const entry of pending.values()) entry.reject(ended);
    pending.clear();
  };
  const socket = new WebSocket(`ws+unix://${socketPath}`);
  try {
    await new Promise<void>((resolve, reject) => {
      // A socket file nobody accepts on would otherwise hold the close for as long as the system lets it.
      const timer = setTimeout(() => reject(new Error("its socket didn't answer within 2 s")), 2_000);
      socket.onopen = () => { clearTimeout(timer); resolve(); };
      socket.onerror = () => { clearTimeout(timer); const error = new Error("nothing answers on its socket"); end(error); reject(error); };
      socket.onclose = () => { clearTimeout(timer); const error = new Error("Codex closed the connection"); end(error); reject(error); };
    });
    socket.onmessage = (event) => {
      let message: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown } };
      try { message = JSON.parse(String(event.data)); } catch { return; }
      // A request the server puts to its clients carries an id of its own numbering, which can equal one of ours: only
      // a message with no method is an answer.
      if (message.method !== undefined || typeof message.id !== "number" || !pending.has(message.id)) return;
      const entry = pending.get(message.id)!; pending.delete(message.id);
      if (message.error) entry.reject(new AppServerRefused(typeof message.error.message === "string" ? message.error.message.slice(0, 300) : "Codex refused it"));
      else entry.resolve(message.result);
    };
    let id = 0;
    const call: AppServerCall = (method, params = {}, timeoutMs = 3_000) => new Promise((resolve, reject) => {
      if (ended) { reject(ended); return; }
      const key = ++id;
      const timer = setTimeout(() => {
        if (pending.delete(key)) reject(new Error(`Codex didn't answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      pending.set(key, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      socket.send(JSON.stringify({ id: key, method, params }));
    });
    await call("initialize", { clientInfo: { name: "conch_close", version: "1" }, capabilities: { experimentalApi: false } });
    socket.send('{"method":"initialized"}');
    return await talk(call);
  } finally {
    socket.close();
  }
};
