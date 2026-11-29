import { expect, test } from "bun:test";
import { AppServerRefused, closeHostedCodexThread, CodexTurnRunning, type AppServerConnect } from "../src/codex-thread-close.ts";

// 2026-11-29: a thread on Codex's shared app-server ("hosted by codex app-server (pid 50457), which has no terminal to
// type into") could not be closed from conch. A stand-in for the server at each home's socket: what it has loaded, which
// of those are mid-turn and what it holds archived, changed by the requests a real one answers. `dropAfterArchive`
// loses the connection once, after the archive is done and before its answer.
interface Server { loaded: string[]; active?: string[]; archived: string[]; dropAfterArchive?: boolean }
function servers(at: Record<string, Server>): AppServerConnect {
  return async (socketPath, talk) => {
    const server = at[socketPath];
    if (!server) throw new Error("nothing answers on its socket");
    return talk(async (method, params) => {
      const { threadId } = params as { threadId: string };
      if (method === "thread/read") {
        const type = !server.loaded.includes(threadId) ? "notLoaded" : server.active?.includes(threadId) ? "active" : "idle";
        return { thread: { id: threadId, status: { type } } };
      }
      if (method === "thread/archive") {
        server.loaded = server.loaded.filter((id) => id !== threadId);
        server.active = server.active?.filter((id) => id !== threadId);
        server.archived.push(threadId);
        if (server.dropAfterArchive) { server.dropAfterArchive = false; throw new Error("Codex closed the connection"); }
        return {};
      }
      if (method === "thread/unarchive") {
        if (!server.archived.includes(threadId)) throw new AppServerRefused("not archived");
        server.archived = server.archived.filter((id) => id !== threadId);
        return { thread: { id: threadId, status: { type: "notLoaded" } } };
      }
      throw new Error(`unexpected ${method}`);
    });
  };
}
const SOCKET = "/home/.codex/app-server-control/app-server-control.sock";

test("a thread Codex's shared server hosts is unloaded there and stays resumable, with its neighbours left loaded", async () => {
  const shared: Server = { loaded: ["inbox", "other"], archived: [] };
  const dismissed: string[] = [];
  const closed = await closeHostedCodexThread("inbox", {
    codexHomes: ["/home/.codex"], stopTurn: false, connect: servers({ [SOCKET]: shared }), dismiss: () => dismissed.push("inbox"),
  });
  expect(closed).toEqual({ via: "server" });
  expect(shared).toEqual({ loaded: ["other"], archived: [] });
  expect(dismissed).toEqual([]);
});

test("where no reachable server has it loaded, the row is dismissed, nothing is archived, and the answer says why", async () => {
  // One home has no daemon listening; the other's daemon doesn't have this thread open (the ChatGPT app's server does).
  const elsewhere: Server = { loaded: ["other"], archived: [] };
  const dismissed: string[] = [];
  const closed = await closeHostedCodexThread("inbox", {
    codexHomes: ["/gone/.codex", "/home/.codex"], stopTurn: true, connect: servers({ [SOCKET]: elsewhere }), dismiss: () => dismissed.push("inbox"),
  });
  expect(closed.via).toBe("dismissed");
  expect(closed.note).toBeTruthy();
  expect(dismissed).toEqual(["inbox"]);
  expect(elsewhere).toEqual({ loaded: ["other"], archived: [] });
});

test("a connection lost after the archive went out still restores the thread, and the row is not dismissed as still open", async () => {
  const shared: Server = { loaded: ["inbox"], archived: [], dropAfterArchive: true };
  const dismissed: string[] = [];
  const closed = await closeHostedCodexThread("inbox", {
    codexHomes: ["/home/.codex"], stopTurn: false, connect: servers({ [SOCKET]: shared }), dismiss: () => dismissed.push("inbox"),
  });
  expect(closed).toEqual({ via: "server" });
  expect(shared).toEqual({ loaded: [], archived: [], dropAfterArchive: false });
  expect(dismissed).toEqual([]);
});

test("a thread mid-turn is left running unless the close may stop the turn", async () => {
  const shared: Server = { loaded: ["inbox"], active: ["inbox"], archived: [] };
  const dismissed: string[] = [];
  const close = (stopTurn: boolean) => closeHostedCodexThread("inbox", {
    codexHomes: ["/home/.codex"], stopTurn, connect: servers({ [SOCKET]: shared }), dismiss: () => dismissed.push("inbox"),
  });
  await expect(close(false)).rejects.toBeInstanceOf(CodexTurnRunning);
  expect(shared).toEqual({ loaded: ["inbox"], active: ["inbox"], archived: [] });
  expect(dismissed).toEqual([]);
  expect(await close(true)).toEqual({ via: "server" });
  expect(shared).toEqual({ loaded: [], active: [], archived: [] });
});
