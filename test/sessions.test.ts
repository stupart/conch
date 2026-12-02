import { expect, test, describe } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AmbiguousSessionError, findSessionByName, findSessionBySpokenName, findSession, IncompleteReads, INCOMPLETE_REPORT_AFTER_MS, INCOMPLETE_REPORT_EVERY_MS, isEngageable, processConversation, registrySnapshot, setWorkingFolders, workingFolderOverrides, renameSessionLabel, sessionGoneFromSnapshot, sessionLabel, setLabelOverride } from "../src/sessions.ts";
import { activeSessionIdForRows, buildPanelRows } from "../src/panel.ts";
import { setVoiceOverride, voiceFor } from "../src/speak.ts";
import { loadConfig } from "../src/config.ts";

describe("isEngageable — only top-level interactive CLI sessions get engaged", () => {
  test("a real interactive CLI session passes", () => {
    expect(isEngageable({ kind: "interactive", entrypoint: "cli" })).toBe(true);
  });

  test("a headless sdk-cli routine (e.g. a nightly cron job) is dropped", () => {
    expect(isEngageable({ kind: "interactive", entrypoint: "sdk-cli" })).toBe(false);
  });

  test("a non-interactive kind is dropped", () => {
    expect(isEngageable({ kind: "headless", entrypoint: "cli" })).toBe(false);
  });

  test("missing fields are tolerated (older registries pass — conservative)", () => {
    expect(isEngageable({})).toBe(true);
    expect(isEngageable({ kind: "interactive" })).toBe(true);
    expect(isEngageable({ entrypoint: "cli" })).toBe(true);
  });

  test("a positively non-cli entrypoint is dropped even with no kind", () => {
    expect(isEngageable({ entrypoint: "sdk-cli" })).toBe(false);
  });
});

describe("registrySnapshot — torn-file salvage + completeness (FEATURE C safety)", () => {
  function makeRegistry(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "conch-reg-"));
    mkdirSync(join(root, "sessions"), { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(root, "sessions", name), body);
    return root;
  }
  const engageable = (id: string) => JSON.stringify({ sessionId: id, name: id, kind: "interactive", entrypoint: "cli", status: "busy" });
  const headless = (id: string) => JSON.stringify({ sessionId: id, name: id, kind: "interactive", entrypoint: "sdk-cli", status: "busy" });

  test("engageable sessions land in infos; headless are excluded but stay in liveIds", () => {
    const root = makeRegistry({ "1.json": engageable("aaa"), "2.json": headless("bbb") });
    return registrySnapshot(root, { configDir: join(root, "conch-config") }).then((snap) => {
      expect(snap).not.toBeNull();
      expect(snap!.infos.map((s) => s.sessionId)).toEqual(["aaa"]);
      expect(snap!.liveIds.has("aaa")).toBe(true);
      expect(snap!.liveIds.has("bbb")).toBe(true); // liveness ≠ engageability
      expect(snap!.complete).toBe(true);
      rmSync(root, { recursive: true, force: true });
    });
  });

  test("an empty or torn file whose process is gone is debris: the read is complete, and it names no live session", async () => {
    const root = makeRegistry({ "1.json": engageable("aaa"), "2.json": "", "3.json": '{"sessionId":"ddd","kind":"inter' });
    const snap = await registrySnapshot(root, { configDir: join(root, "conch-config"), isPidAlive: (pid) => pid === 1 });
    expect(snap!.complete).toBe(true);
    expect(snap!.liveIds.has("ddd")).toBe(false);
    expect(snap!.infos.map((s) => s.sessionId)).toEqual(["aaa"]);
    rmSync(root, { recursive: true, force: true });
  });

  test("a torn mid-write file → complete=false, but its id is SALVAGED into liveIds (not treated as closed)", () => {
    const root = makeRegistry({ "1.json": engageable("aaa"), "2.json": '{"sessionId":"ccc","kind":"inter' /* truncated */ });
    return registrySnapshot(root, { configDir: join(root, "conch-config"), isPidAlive: () => true }).then((snap) => {
      expect(snap!.complete).toBe(false);
      expect(snap!.liveIds.has("ccc")).toBe(true); // salvaged — a held reply for ccc survives resume
      expect(snap!.infos.map((s) => s.sessionId)).toEqual(["aaa"]); // unparseable → not rendered
      rmSync(root, { recursive: true, force: true });
    });
  });

  test("a torn live reciting id never retargets to a complete same-label session", async () => {
    const root = makeRegistry({
      "1.json": JSON.stringify({
        sessionId: "other",
        name: "duplicate",
        kind: "interactive",
        entrypoint: "cli",
        status: "busy",
      }),
      "2.json": '{"sessionId":"reciting","name":"duplicate","kind":"inter',
    });
    const snap = await registrySnapshot(root, { configDir: join(root, "conch-config"), isPidAlive: () => true });
    const live = { state: "speaking" as const, label: "duplicate", partial: "" };
    const rows = buildPanelRows({
      sessions: snap!.infos,
      sessionStates: new Map(),
      pausedSessionIds: new Set(),
      mutedSessionIds: new Set(),
      live,
      mode: { muted: false, paused: false, holding: 0 },
      activeSessionId: null,
      navSelectedId: null,
    });

    expect(snap!.infos.map((session) => session.sessionId)).toEqual(["other"]);
    expect(snap!.liveIds).toEqual(new Set(["other", "reciting"]));
    expect(activeSessionIdForRows(rows, live, {
      preferredSessionId: "reciting",
      liveSessionIds: snap!.liveIds,
    })).toBe("reciting");
    expect(activeSessionIdForRows(rows, live, {
      preferredSessionId: "reciting",
      liveSessionIds: new Set(["other"]),
    })).toBe("other");
    rmSync(root, { recursive: true, force: true });
  });

  test("unreadable registry dir → null (total uncertainty; callers keep everything)", () => {
    const root = join(tmpdir(), "conch-does-not-exist-xyz");
    return registrySnapshot(root, { configDir: `${root}-config` }).then((snap) => {
      expect(snap).toBeNull();
    });
  });
});

describe("sessionGoneFromSnapshot — complete snapshots only", () => {
  test("complete snapshot, id absent → gone", () => {
    expect(sessionGoneFromSnapshot({
      infos: [],
      liveIds: new Set(["live"]),
      complete: true,
    }, "closed")).toBe(true);
  });

  test("complete snapshot, id present → live", () => {
    expect(sessionGoneFromSnapshot({
      infos: [],
      liveIds: new Set(["live"]),
      complete: true,
    }, "live")).toBe(false);
  });

  test("incomplete snapshot, id absent → uncertainty is live", () => {
    expect(sessionGoneFromSnapshot({
      infos: [],
      liveIds: new Set(),
      complete: false,
    }, "possibly-live")).toBe(false);
  });

  test("null snapshot → uncertainty is live", () => {
    expect(sessionGoneFromSnapshot(null, "possibly-live")).toBe(false);
  });

  test("empty session id → uncertainty is live", () => {
    expect(sessionGoneFromSnapshot({
      infos: [],
      liveIds: new Set(),
      complete: true,
    }, "")).toBe(false);
  });
});

describe("working folders an agent declared", () => {
  const options = () => ({
    sessionStates: new Map(),
    pausedSessionIds: new Set<string>(),
    mutedSessionIds: new Set<string>(),
    live: { state: "idle" as const, label: "", partial: "" },
    mode: { muted: false, paused: false, holding: 0 },
    activeSessionId: null,
    navSelectedId: null,
  });

  test("recorded per session, and read back as absolute paths only", () => {
    const root = mkdtempSync(join(tmpdir(), "conch-working-"));
    const path = join(root, "config", "working-folders.json");
    try {
      setWorkingFolders("session-wf", ["/repo/a", "/repo/b"], path);
      setWorkingFolders("session-other", ["/elsewhere"], path);
      expect(workingFolderOverrides(path)).toEqual({ "session-wf": ["/repo/a", "/repo/b"], "session-other": ["/elsewhere"] });
      writeFileSync(path, JSON.stringify({ "session-wf": ["/repo/a", "relative", 3], junk: "no", empty: [] }));
      expect(workingFolderOverrides(path)).toEqual({ "session-wf": ["/repo/a"] });
      writeFileSync(path, "not json");
      expect(workingFolderOverrides(path)).toEqual({});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the registry's row carries them beside its cwd, and the panel publishes them", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-working-"));
    const claudeDir = join(root, "claude");
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    // The suite's own config dir (test/preload.ts), which is where the daemon reads from.
    const shared = join(process.env.CONCH_CONFIG_DIR!, "working-folders.json");
    const id = "session-declared-folders";
    try {
      writeFileSync(join(claudeDir, "sessions", "1.json"), JSON.stringify({
        sessionId: id, cwd: "/work/start", kind: "interactive", entrypoint: "cli",
      }));
      writeFileSync(join(claudeDir, "sessions", "2.json"), JSON.stringify({
        sessionId: "session-undeclared", cwd: "/work/other", kind: "interactive", entrypoint: "cli",
      }));
      setWorkingFolders(id, ["/work/actual"]);
      const snap = await registrySnapshot(claudeDir, { configDir: join(root, "conch-config") });
      const declared = snap!.infos.find((session) => session.sessionId === id);
      expect(declared?.workDirs).toEqual(["/work/actual"]);
      expect(declared?.cwd).toBe("/work/start");
      expect(snap!.infos.find((session) => session.sessionId === "session-undeclared")?.workDirs).toBeUndefined();
      const rows = buildPanelRows({ sessions: snap!.infos, ...options() });
      expect(rows.find((row) => row.sessionId === id)?.workDirs).toEqual(["/work/actual"]);
      expect(rows.find((row) => row.sessionId === id)?.cwd).toBe("/work/start");
    } finally {
      rmSync(shared, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("conch session-label overrides", () => {
  function fixture(): {
    root: string;
    claudeDir: string;
    labelsPath: string;
    voicesPath: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "conch-labels-"));
    const claudeDir = join(root, "claude");
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    return {
      root,
      claudeDir,
      labelsPath: join(root, "config", "labels.json"),
      voicesPath: join(root, "config", "voices.json"),
    };
  }

  test("sessionLabel precedence is override > registry name > folder, and lookup matches override first", async () => {
    const f = fixture();
    try {
      const session = {
        sessionId: "session-a",
        name: "registry-name",
        cwd: "/work/folder-name",
        kind: "interactive",
        entrypoint: "cli",
      };
      writeFileSync(join(f.claudeDir, "sessions", "1.json"), JSON.stringify(session));
      writeFileSync(join(f.claudeDir, "sessions", "2.json"), JSON.stringify({
        ...session,
        sessionId: "session-b",
        name: "conch-name",
      }));

      expect(sessionLabel(session, session.cwd, { labelsPath: f.labelsPath })).toBe("registry-name");
      expect(sessionLabel({ sessionId: "folder-only", cwd: session.cwd }, session.cwd, {
        labelsPath: f.labelsPath,
      })).toBe("folder-name");

      setLabelOverride(session.sessionId, "  conch-name  ", { labelsPath: f.labelsPath });
      expect(sessionLabel(session, session.cwd, { labelsPath: f.labelsPath })).toBe("conch-name");
      // Both rows now SHOW "conch-name" (a's override, b's registry name), so
      // the name is refused with both, not given to the override by rank.
      await expect(findSessionByName(f.claudeDir, "CONCH-NAME", {
        labelsPath: f.labelsPath,
        configDir: join(f.root, "config"),
      })).rejects.toBeInstanceOf(AmbiguousSessionError);
      expect((await findSessionByName(f.claudeDir, "SESSION-A", {
        labelsPath: f.labelsPath,
        configDir: join(f.root, "config"),
      }))?.sessionId).toBe(session.sessionId);
      expect(await findSessionByName(f.claudeDir, "   ", {
        labelsPath: f.labelsPath,
        configDir: join(f.root, "config"),
      })).toBeNull();
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("spoken lookup preserves match precedence, retries without spaces, and misses safely", async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.claudeDir, "sessions", "1.json"), JSON.stringify({
        sessionId: "override",
        name: "registry-only",
        cwd: "/work/override",
        kind: "interactive",
        entrypoint: "cli",
      }));
      writeFileSync(join(f.claudeDir, "sessions", "2.json"), JSON.stringify({
        sessionId: "registry",
        name: "spoken target",
        cwd: "/work/registry",
        kind: "interactive",
        entrypoint: "cli",
      }));
      writeFileSync(join(f.claudeDir, "sessions", "3.json"), JSON.stringify({
        sessionId: "collapsed",
        name: "lowtide",
        cwd: "/work/collapsed",
        kind: "interactive",
        entrypoint: "cli",
      }));
      setLabelOverride("override", "spoken target", { labelsPath: f.labelsPath });

      // Two rows show "spoken target": refused, not the override's by rank.
      await expect(findSessionBySpokenName(f.claudeDir, "SPOKEN TARGET", {
        labelsPath: f.labelsPath,
        configDir: join(f.root, "config"),
      })).rejects.toBeInstanceOf(AmbiguousSessionError);
      expect((await findSessionBySpokenName(f.claudeDir, "low tide", {
        labelsPath: f.labelsPath,
        configDir: join(f.root, "config"),
      }))?.sessionId).toBe("collapsed");
      expect(await findSessionBySpokenName(f.claudeDir, "missing", {
        labelsPath: f.labelsPath,
        configDir: join(f.root, "config"),
      })).toBeNull();
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("an id wins, then an exact label, and a partial name two sessions share is refused with both", async () => {
    const f = fixture();
    const options = { labelsPath: f.labelsPath, configDir: join(f.root, "config") };
    const register = (n: number, entry: object) => writeFileSync(
      join(f.claudeDir, "sessions", `${n}.json`),
      JSON.stringify({ kind: "interactive", entrypoint: "cli", ...entry }),
    );
    try {
      register(1, { sessionId: "conch", name: "conch-ui", cwd: "/work/ui" });
      register(2, { sessionId: "s-api", name: "conch-api", cwd: "/work/api" });
      register(3, { sessionId: "s-docs", name: "docs", cwd: "/work/conch" });
      register(4, { sessionId: "s-api2", name: "api", cwd: "/work/api2" });

      // The exact id beats s-docs' folder and a partial of both conch-* names.
      expect((await findSessionByName(f.claudeDir, "conch", options))?.sessionId).toBe("conch");
      // An exact label beats "conch-api" containing it.
      expect((await findSessionByName(f.claudeDir, "api", options))?.sessionId).toBe("s-api2");
      // One partial match resolves to that one.
      expect((await findSessionByName(f.claudeDir, "UI", options))?.sessionId).toBe("conch");

      // Two partial matches: refused, never the first one the registry lists.
      const error = await findSessionByName(f.claudeDir, "conch-", options).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AmbiguousSessionError);
      const candidates = (error as AmbiguousSessionError).candidates;
      expect([...candidates].sort((a, b) => a.sessionId.localeCompare(b.sessionId))).toEqual([
        { sessionId: "conch", label: "conch-ui" },
        { sessionId: "s-api", label: "conch-api" },
      ]);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("persisted labels strip controls, cap at 40 code points, and reject empty input", () => {
    const f = fixture();
    try {
      const long = ` \u0000hello\n${"🦪".repeat(50)} `;
      const canonical = setLabelOverride("session-a", long, { labelsPath: f.labelsPath });
      expect(canonical.startsWith("hello")).toBe(true);
      expect(Array.from(canonical)).toHaveLength(40);
      expect(() => setLabelOverride("session-a", "\n\t\u0000", {
        labelsPath: f.labelsPath,
      })).toThrow("Session label cannot be empty");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("default label reads and writes stay inside the redirected config directory", async () => {
    const f = fixture();
    try {
      const configDir = join(f.root, "config");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(f.labelsPath, JSON.stringify({ "session-a": "Fixture label" }));
      const child = Bun.spawn([process.execPath, "--eval", `
        import { sessionLabel, setLabelOverride } from ${JSON.stringify(new URL("../src/sessions.ts", import.meta.url).pathname)};
        const info = { sessionId: "session-a", cwd: "/fixture", name: "Original" };
        if (sessionLabel(info, info.cwd) !== "Fixture label") throw new Error("label redirect was not applied");
        setLabelOverride(info.sessionId, "Changed fixture label");
      `], {
        env: { ...process.env, CONCH_CONFIG_DIR: configDir },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(readFileSync(f.labelsPath, "utf8"))).toEqual({ "session-a": "Changed fixture label" });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("voice-pin migration on rename persists one canonical operation and preserves the old pin", () => {
    const f = fixture();
    const cfg = loadConfig({
      env: { CONCH_TTS_VOICES: "af_heart,bf_emma" },
      settingsPath: join(f.root, "settings.json"),
    });
    try {
      setVoiceOverride("Old Label", "am_adam", { voicesPath: f.voicesPath });
      const result = renameSessionLabel("session-a", "Old Label", "  New Label\n  ", {
        labelsPath: f.labelsPath,
        voicesPath: f.voicesPath,
      });

      expect(result).toEqual({ label: "New Label", voiceMigrated: true });
      expect(JSON.parse(readFileSync(f.labelsPath, "utf8"))).toEqual({ "session-a": "New Label" });
      expect(JSON.parse(readFileSync(f.voicesPath, "utf8"))).toEqual({ "new label": "am_adam" });
      expect(voiceFor(cfg, "New Label", { voicesPath: f.voicesPath })).toBe("am_adam");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

describe("one session, two terminals", () => {
  function fixture(): { claudeDir: string; write: (pid: number, entry: object) => void; transcript: (cwd: string, id: string, lines: object[]) => void } {
    const claudeDir = mkdtempSync(join(tmpdir(), "conch-dupe-"));
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    return {
      claudeDir,
      write: (pid, entry) =>
        writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({
          pid, cwd: "/Users/t/morrow", kind: "interactive", entrypoint: "cli", ...entry,
        })),
      transcript: (cwd, id, lines) => {
        const dir = join(claudeDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
      },
    };
  }
  // Both windows are live: the pids are made up, so whether the Mac happens to be running one must not decide it.
  const opts = (claudeDir: string) => ({ configDir: join(claudeDir, "conch-config"), isPidAlive: () => true });

  test("two windows sharing one id both stay listed, each under its own name", async () => {
    const f = fixture();
    // Tyler had ~/morrow-site and ~/morrow-swap open in two terminals on one
    // resumed id, working in both. Collapsing them hid a session he was using.
    f.write(39889, { sessionId: "dup", name: "morrow site", startedAt: 1_000 });
    f.write(21210, { sessionId: "dup", name: "morrow-prime", startedAt: 9_000 });
    const snap = await registrySnapshot(f.claudeDir, opts(f.claudeDir));
    expect(snap!.infos.map((s) => s.pid).sort()).toEqual([21210, 39889]);
    expect(snap!.infos.map((s) => s.name).sort()).toEqual(["morrow site", "morrow-prime"]);
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("a dead window's leftover file is dropped when a live one holds its id, and kept when it is alone", async () => {
    const f = fixture();
    // After the Mac goes down every registry file is left behind; conch brings the conversation back as a new process.
    f.write(39889, { sessionId: "back", name: "before the restart", startedAt: 1_000 });
    f.write(21210, { sessionId: "back", name: "brought back", startedAt: 9_000 });
    f.write(31337, { sessionId: "alone", name: "not running", startedAt: 1_000 });
    const isPidAlive = (pid: number) => pid === 21210;
    const snap = await registrySnapshot(f.claudeDir, { ...opts(f.claudeDir), isPidAlive });
    expect(snap!.infos.map((s) => s.pid).sort()).toEqual([21210, 31337]);
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("a leftover file whose pid another process holds now is dropped when the session runs again", async () => {
    const f = fixture();
    // Before the restart, 39889 was this session; now it is someone else's, which the start time says.
    f.write(39889, { sessionId: "back", name: "before the restart", startedAt: 1_000, procStart: "Mon Oct 26 16:32:49 2026" });
    f.write(21210, { sessionId: "back", name: "brought back", startedAt: 9_000, procStart: "Fri Nov  6 21:52:36 2026" });
    const now = new Map([[39889, Date.UTC(2026, 10, 6, 0, 8, 16)], [21210, Date.UTC(2026, 10, 6, 21, 52, 36)]]);
    const processIdentity = (pid: number) => now.has(pid)
      ? { pid, birth: `${now.get(pid)! / 1000}.000000`, birthTimeMs: now.get(pid)!, executable: "/x", ttyDevice: null }
      : null;
    const snap = await registrySnapshot(f.claudeDir, { ...opts(f.claudeDir), processIdentity });
    expect(snap!.infos.map((s) => s.pid)).toEqual([21210]);
    expect(snap!.infos[0]).toMatchObject({ sessionId: "back", procStart: "Fri Nov  6 21:52:36 2026" });
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("a shared id resolves to one stable process, not whichever file came back first", async () => {
    const f = fixture();
    // Directory order is an APFS hash — not creation order, not sorted — so the
    // same two files are asserted both ways round. Whichever one the directory
    // hands over first, only "newest startedAt wins" answers both.
    for (const [older, newer] of [[39889, 21210], [21210, 39889]]) {
      f.write(older, { sessionId: "dup", name: "old window", startedAt: 1_000 });
      f.write(newer, { sessionId: "dup", name: "resumed", startedAt: 9_000 });
      expect((await findSession(f.claudeDir, "dup"))?.pid).toBe(newer);
    }
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("a rename shows up only where one window owns the id", async () => {
    const f = fixture();
    f.write(39889, { sessionId: "shared", name: "morrow site", startedAt: 1_000 });
    f.write(21210, { sessionId: "shared", name: "morrow-prime", startedAt: 9_000 });
    f.transcript("/Users/t/morrow", "shared", [{ type: "custom-title", customTitle: "morrow-prime" }]);
    const two = await registrySnapshot(f.claudeDir, opts(f.claudeDir));
    // the transcript keeps only the last title written, so it must not rename both
    expect(two!.infos.map((s) => s.name).sort()).toEqual(["morrow site", "morrow-prime"]);
    rmSync(join(f.claudeDir, "sessions", "21210.json"));
    const one = await registrySnapshot(f.claudeDir, opts(f.claudeDir));
    expect(one!.infos[0].name).toBe("morrow-prime"); // sole window: refresh is safe
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("the transcript's rename beats the name the registry cached at startup", async () => {
    const f = fixture();
    f.write(39889, { sessionId: "stale", name: "morrow site", startedAt: 1_000 });
    f.transcript("/Users/t/morrow", "stale", [
      { type: "custom-title", customTitle: "morrow site" },
      { type: "custom-title", customTitle: "morrow-prime" }, // last write wins
    ]);
    const snap = await registrySnapshot(f.claudeDir, opts(f.claudeDir));
    expect(snap!.infos[0].name).toBe("morrow-prime");
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("a derived registry name yields to the generated title", async () => {
    // Claude Code 2.1.25x+ writes `morrow-e9` into the registry at startup with
    // nameSource "derived". Treating it as a person's name masked every
    // generated title behind a cwd slug and two hex digits.
    const f = fixture();
    f.write(39889, { sessionId: "d1", name: "morrow-e9", nameSource: "derived", startedAt: 1_000 });
    f.transcript("/Users/t/morrow", "d1", [{ type: "ai-title", aiTitle: "Pull latest code changes" }]);
    const snap = await registrySnapshot(f.claudeDir, opts(f.claudeDir));
    expect(snap!.infos[0].name).toBe("Pull latest code changes");
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("a derived registry name with no title falls to the directory", async () => {
    // `Morrow` says where the work is; `morrow-e9` says the same with noise on.
    const f = fixture();
    f.write(39889, { sessionId: "d2", name: "morrow-e9", nameSource: "derived", startedAt: 1_000 });
    f.transcript("/Users/t/morrow", "d2", []);
    const snap = await registrySnapshot(f.claudeDir, opts(f.claudeDir));
    const info = snap!.infos[0];
    expect(info.name).toBeUndefined();
    expect(sessionLabel(info, info.cwd, { labelsPath: join(f.claudeDir, "conch-config", "labels.json") })).toBe("morrow");
    rmSync(f.claudeDir, { recursive: true, force: true });
  });

  test("a name a person typed still beats the generated title, explicitly sourced", async () => {
    // The old behaviour, now stated: "user" is what /rename writes, and an
    // absent nameSource (older Claude Code) reads the same way.
    const f = fixture();
    f.write(39889, { sessionId: "u1", name: "morrow site", nameSource: "user", startedAt: 1_000 });
    f.transcript("/Users/t/morrow", "u1", [{ type: "ai-title", aiTitle: "Pull latest code changes" }]);
    const snap = await registrySnapshot(f.claudeDir, opts(f.claudeDir));
    expect(snap!.infos[0].name).toBe("morrow site");
    rmSync(f.claudeDir, { recursive: true, force: true });
  });
});

describe("processConversation — the conversation a process holds now, from its own registry file", () => {
  function account(files: Record<string, unknown>): string {
    const root = mkdtempSync(join(tmpdir(), "conch-proc-"));
    mkdirSync(join(root, "sessions"), { recursive: true });
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(root, "sessions", name), typeof body === "string" ? body : JSON.stringify(body));
    }
    return root;
  }

  test("names the id the process's file names now, in whichever account has it", async () => {
    const first = account({ "111.json": { pid: 111, sessionId: "other" } });
    const second = account({ "94777.json": { pid: 94777, sessionId: "s2", kind: "interactive" } });
    try {
      expect(await processConversation([first, second], 94777)).toEqual({ sessionId: "s2" });
      expect(await processConversation([first, second], 111)).toEqual({ sessionId: "other" });
    } finally {
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  });

  test("says a window is parked on a job: its id is its own from before it parked", async () => {
    const root = account({ "94777.json": { pid: 94777, sessionId: "5e5e5e10", parkedJobId: "5e5e5e11" } });
    try {
      expect(await processConversation([root], 94777)).toEqual({ sessionId: "5e5e5e10", parkedJobId: "5e5e5e11" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("no file, a torn one, one for another pid, or no pid at all: nothing", async () => {
    const root = account({ "5.json": '{"pid":5,"sessionId":"s', "6.json": { pid: 7, sessionId: "s7" } });
    try {
      expect(await processConversation([root], 4)).toBeUndefined();
      expect(await processConversation([root], 5)).toBeUndefined();
      expect(await processConversation([root], 6)).toBeUndefined();
      expect(await processConversation([root], 0)).toBeUndefined();
      expect(await processConversation([], 5)).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test("reads incomplete for long are put down to the reader saying so, once an hour each, and a complete read starts over", () => {
  // An incomplete read forgets nothing: a Mac where one reader always says so would stop forgetting without a word.
  const reads = new IncompleteReads();
  const starved = { complete: false, incomplete: ["codex threads"] };
  expect(reads.observe(starved, 0).readers).toEqual([]);
  expect(reads.observe(starved, INCOMPLETE_REPORT_AFTER_MS).readers).toEqual([]);
  expect(reads.observe(starved, INCOMPLETE_REPORT_AFTER_MS + 1).readers).toEqual(["codex threads"]);
  expect(reads.observe({ complete: false, incomplete: ["codex threads", "claude registry"] }, INCOMPLETE_REPORT_AFTER_MS + 2).readers)
    .toEqual(["claude registry"]);
  expect(reads.observe(starved, INCOMPLETE_REPORT_AFTER_MS + INCOMPLETE_REPORT_EVERY_MS + 1).readers).toEqual(["codex threads"]);
  expect(reads.observe({ complete: true }, 2 * INCOMPLETE_REPORT_EVERY_MS).readers).toEqual([]);
  expect(reads.observe(starved, 2 * INCOMPLETE_REPORT_EVERY_MS + 1).readers).toEqual([]);
});
