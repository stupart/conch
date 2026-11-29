/**
 * Closing a Codex thread an app-server hosts.
 *
 * Such a row has no pid: its holder is the server, which hosts other threads too, so nothing is typed at it or
 * signalled (`codexThreadRoute`). Close threw the row's reason, and the conversation stayed in the list with no way to
 * be rid of it (Tyler, 2026-11-29, a thread on Codex's shared daemon).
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
 */
import { join } from "node:path";

/** One request on an initialized app-server connection: its result, or a throw with what the server said. */
export type AppServerCall = (method: string, params?: unknown) => Promise<unknown>;
/** A short-lived connection to the app-server listening at `socketPath`. Throws when nothing answers there. */
export type AppServerConnect = <T>(socketPath: string, talk: (call: AppServerCall) => Promise<T>) => Promise<T>;

/** The app-server pid a row's reason names (`appServerNoTerminal`), or null for a row nothing like that hosts. */
export function appServerHost(noTerminal: string | undefined): number | null {
  const pid = noTerminal && /^hosted by codex app-server \(pid (\d+)\)/.exec(noTerminal)?.[1];
  return pid ? Number(pid) : null;
}

/** Where the app-server daemon of a Codex home listens. */
export const appServerControlSocket = (codexHome: string): string =>
  join(codexHome, "app-server-control", "app-server-control.sock");

export interface HostedCloseResult {
  /** `server`: Codex's server unloaded it. `dismissed`: conch only stopped listing it. */
  via: "server" | "dismissed";
  /** What the person should know beyond "closed". */
  note?: string;
}

/**
 * Close a thread an app-server hosts: through the server when one of `codexHomes` has a daemon that says it has the
 * thread loaded, else by `dismiss`, with a note that says so. A server that doesn't have it loaded is never asked to
 * archive it: that is another home's daemon, or the thread is the ChatGPT app's.
 */
export async function closeHostedCodexThread(
  threadId: string,
  options: { codexHomes: readonly string[]; connect?: AppServerConnect; dismiss: () => void },
): Promise<HostedCloseResult> {
  const connect = options.connect ?? connectAppServer;
  let why = "conch can't reach the Codex server that has it open";
  for (const home of new Set(options.codexHomes)) {
    // A home with no daemon listening is not why: only a server that had the thread and refused is.
    let asked = false;
    try {
      const closed = await connect(appServerControlSocket(home), async (call): Promise<HostedCloseResult | null> => {
        const read = await call("thread/read", { threadId }).catch(() => null);
        const status = (read as { thread?: { status?: { type?: unknown } } } | null)?.thread?.status?.type;
        if (typeof status !== "string" || status === "notLoaded") return null;
        asked = true;
        await call("thread/archive", { threadId });
        // From here it is closed. A failed restore is said, never turned into "not closed": a second close would find
        // nothing loaded, and the conversation would stay archived with nobody told.
        try {
          await call("thread/unarchive", { threadId });
        } catch (error) {
          return { via: "server", note: `Codex closed it but left it archived (${(error as Error).message}); unarchive it in Codex to resume it` };
        }
        return { via: "server" };
      });
      if (closed) return closed;
    } catch (error) {
      if (asked) why = `Codex's server didn't close it (${(error as Error).message})`;
    }
  }
  options.dismiss();
  return {
    via: "dismissed",
    note: `removed from conch only: ${why}, so Codex still holds the conversation and drops it when it unloads it`,
  };
}

/**
 * The real connection: JSON-RPC in websocket text frames over the daemon's unix socket, `initialize` first. Everything
 * still waiting is failed when the socket closes or `timeoutMs` runs out, and the socket is closed when `talk` settles.
 */
export const connectAppServer: AppServerConnect = async (socketPath, talk) => {
  const timeoutMs = 25_000;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let ended: Error | undefined;
  const end = (error: Error) => {
    ended ??= error;
    for (const entry of pending.values()) entry.reject(ended);
    pending.clear();
  };
  const socket = new WebSocket(`ws+unix://${socketPath}`);
  const timer = setTimeout(() => { end(new Error(`Codex didn't answer within ${Math.round(timeoutMs / 1000)} s`)); socket.close(); }, timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => { const error = new Error("nothing answers on its socket"); end(error); reject(error); };
      socket.onclose = () => { const error = new Error("Codex closed the connection"); end(error); reject(error); };
    });
    socket.onmessage = (event) => {
      let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
      try { message = JSON.parse(String(event.data)); } catch { return; }
      // Notifications, and requests the server puts to its clients, are not answers to anything asked here.
      if (typeof message.id !== "number" || !pending.has(message.id)) return;
      const entry = pending.get(message.id)!; pending.delete(message.id);
      if (message.error) entry.reject(new Error(typeof message.error.message === "string" ? message.error.message.slice(0, 300) : "Codex refused it"));
      else entry.resolve(message.result);
    };
    let id = 0;
    const call: AppServerCall = (method, params = {}) => new Promise((resolve, reject) => {
      if (ended) { reject(ended); return; }
      const key = ++id;
      pending.set(key, { resolve, reject });
      socket.send(JSON.stringify({ id: key, method, params }));
    });
    await call("initialize", { clientInfo: { name: "conch_close", version: "1" }, capabilities: { experimentalApi: false } });
    socket.send('{"method":"initialized"}');
    return await talk(call);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
};
