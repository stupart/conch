import { expect, test } from "bun:test";
import { closeHostedCodexThread, type AppServerConnect } from "../src/codex-thread-close.ts";

// 2026-11-29: a thread on Codex's shared app-server ("hosted by codex app-server (pid 50457), which has no terminal to
// type into") could not be closed from conch. A stand-in for the server at each home's socket: what it has loaded and
// what it holds archived, changed by the requests a real one answers.
function servers(at: Record<string, { loaded: string[]; archived: string[] }>): AppServerConnect {
  return async (socketPath, talk) => {
    const server = at[socketPath];
    if (!server) throw new Error("nothing answers on its socket");
    return talk(async (method, params) => {
      const { threadId } = params as { threadId: string };
      if (method === "thread/read") return { thread: { id: threadId, status: { type: server.loaded.includes(threadId) ? "idle" : "notLoaded" } } };
      if (method === "thread/archive") {
        server.loaded = server.loaded.filter((id) => id !== threadId);
        server.archived.push(threadId);
        return {};
      }
      if (method === "thread/unarchive") {
        server.archived = server.archived.filter((id) => id !== threadId);
        return { thread: { id: threadId, status: { type: "notLoaded" } } };
      }
      throw new Error(`unexpected ${method}`);
    });
  };
}

test("a thread Codex's shared server hosts is unloaded there and stays resumable, with its neighbours left loaded", async () => {
  const shared = { loaded: ["inbox", "other"], archived: [] as string[] };
  const dismissed: string[] = [];
  const closed = await closeHostedCodexThread("inbox", {
    codexHomes: ["/home/.codex"],
    connect: servers({ "/home/.codex/app-server-control/app-server-control.sock": shared }),
    dismiss: () => dismissed.push("inbox"),
  });
  expect(closed).toEqual({ via: "server" });
  expect(shared).toEqual({ loaded: ["other"], archived: [] });
  expect(dismissed).toEqual([]);
});

test("where no reachable server has it loaded, the row is dismissed, nothing is archived, and the answer says why", async () => {
  // One home has no daemon listening; the other's daemon doesn't have this thread open (the ChatGPT app's server does).
  const elsewhere = { loaded: ["other"], archived: [] as string[] };
  const dismissed: string[] = [];
  const closed = await closeHostedCodexThread("inbox", {
    codexHomes: ["/gone/.codex", "/home/.codex"],
    connect: servers({ "/home/.codex/app-server-control/app-server-control.sock": elsewhere }),
    dismiss: () => dismissed.push("inbox"),
  });
  expect(closed.via).toBe("dismissed");
  expect(closed.note).toBeTruthy();
  expect(dismissed).toEqual(["inbox"]);
  expect(elsewhere).toEqual({ loaded: ["other"], archived: [] });
});
