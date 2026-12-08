import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRuntimeControlMessage, type RuntimeControlDispatchOptions } from "../src/control-server.ts";
import { acceptBackgroundTrust, backgroundTrustReport, startBackgroundProcess } from "../src/background-sessions.ts";
import { acceptClaudeTrust, sessionFolder, terminalSessionCommand } from "../src/session-lifecycle.ts";
import { validateRuntimeControlMessage } from "../src/settings.ts";
import { helpSessionDir } from "../src/help-session.ts";
import { conchHome } from "../src/home.ts";
import { shellQuote } from "../src/agent-adapter.ts";
import { probeCommand } from "../src/probe.ts";
import { paneTarget, resolveTmux } from "../src/tmux-binary.ts";
import { waitFor } from "./wait-for.ts";

/**
 * 2026-10-05: the user tried to start a new background session on a Claude account; it never started and the sheet
 * stayed open. A background Claude session from the phone, folder field blank, sat on Claude's
 * "Quick safety check … Yes, I trust this folder" in the home folder: the daemon asked about a folder only when the
 * start named one, so it asked nothing and had no yes to type.
 */
type Start = Extract<Parameters<typeof applyRuntimeControlMessage>[0], { kind: "session-start" }>;

function gate(trusted: (cwd: string) => boolean | null) {
  const started: Start[] = [];
  const asked: string[] = [];
  const lines: string[] = [];
  const options = {
    listResumable: () => ({ sessions: [], complete: true }),
    close: () => {},
    report: () => {},
    folderTrusted: (_backend: string, cwd: string) => { asked.push(cwd); return trusted(cwd); },
    start: (message: Start) => { started.push(message); return message.host === "background" ? { backgroundId: "conch-00000000-0000-4000-8000-000000000000" } : undefined; },
    log: (line: string) => lines.push(line),
  } as unknown as RuntimeControlDispatchOptions;
  return { options, started, asked, lines };
}

describe("the trust question is about the folder the session will run in", () => {
  test("a start naming no folder is asked about the Mac's home, which is where it runs", async () => {
    for (const host of ["background", "terminal"] as const) {
      const g = gate(() => false);
      const reply = await applyRuntimeControlMessage({ kind: "session-start", backend: "claude", host, claudeAccountId: "work" }, g.options);
      expect(reply).toEqual({ kind: "session-needs-trust", backend: "claude", cwd: conchHome() });
      expect(g.asked).toEqual([conchHome()]);
      expect(g.started).toEqual([]);
    }
    // A non-default account's trust can't be read beforehand (null): a background start asks anyway, as with a folder.
    const unknown = gate(() => null);
    expect(await applyRuntimeControlMessage({ kind: "session-start", backend: "claude", host: "background", claudeAccountId: "work" }, unknown.options))
      .toEqual({ kind: "session-needs-trust", backend: "claude", cwd: conchHome() });
  });

  test("the launch runs in that same folder", () => {
    expect(sessionFolder({})).toBe(conchHome());
    expect(sessionFolder({ cwd: "   " })).toBe(conchHome());
    expect(sessionFolder({ cwd: " /tmp/p " })).toBe("/tmp/p");
    expect(terminalSessionCommand({ backend: "claude", host: "background" })).toStartWith(`cd -- ${shellQuote(conchHome())} && `);
  });

  test("a yes with no folder named is a yes for the default folder: it starts, and the launch carries it there", async () => {
    const g = gate(() => false);
    const reply = await applyRuntimeControlMessage({ kind: "session-start", backend: "claude", host: "background", claudeAccountId: "work", trustFolder: true }, g.options);
    expect(reply).toMatchObject({ kind: "session-started", backend: "claude", backgroundId: expect.any(String) });
    expect(g.started).toEqual([{ kind: "session-start", backend: "claude", host: "background", claudeAccountId: "work", trustFolder: true }]);
    // Codex takes its answer at launch, as a flag naming the folder: the default one, though none was sent.
    expect(terminalSessionCommand({ backend: "codex", trustFolder: true }))
      .toContain(shellQuote(`projects."${conchHome()}".trust_level="trusted"`));
  });

  test("a trusted default folder starts without asking", async () => {
    const g = gate(() => true);
    expect(await applyRuntimeControlMessage({ kind: "session-start", backend: "claude" }, g.options)).toMatchObject({ kind: "session-started" });
    expect(g.started).toHaveLength(1);
  });

  test("Help with conch from the phone names no folder: it is asked about conch's own, and its yes is taken", async () => {
    const wire = { kind: "session-start", backend: "claude", host: "background", help: true };
    const first = validateRuntimeControlMessage(wire);
    if (!first.ok) throw new Error(first.err);
    const g = gate(() => false);
    expect(await applyRuntimeControlMessage(first.value as Start, g.options))
      .toEqual({ kind: "session-needs-trust", backend: "claude", cwd: helpSessionDir() });
    expect(g.started).toEqual([]);
    // The phone's yes: the same request plus trustFolder, still naming no folder (help can't name one).
    const again = validateRuntimeControlMessage({ ...wire, trustFolder: true });
    if (!again.ok) throw new Error(again.err);
    expect(await applyRuntimeControlMessage(again.value as Start, g.options)).toMatchObject({ kind: "session-started" });
    expect(g.started).toEqual([{ kind: "session-start", host: "background", backend: "claude", trustFolder: true, cwd: helpSessionDir() }]);
  });

  test("a start's log line names only the folder's last part", async () => {
    const g = gate(() => false);
    await applyRuntimeControlMessage({ kind: "session-start", backend: "claude", host: "background", claudeAccountId: "work", cwd: "/Users/t/secret/project" }, g.options);
    expect(g.lines).toHaveLength(1);
    expect(g.lines[0]).toContain("folder=project");
    expect(g.lines[0]).not.toContain("secret");
  });

  test("only a yes never typed into a session still there is filed as an error", () => {
    const name = "conch-00000000-0000-4000-8000-000000000000";
    for (const outcome of ["answered", "not asked", "the session ended"] as const) expect(backgroundTrustReport(name, outcome).error).toBeUndefined();
    for (const outcome of ["never appeared", "still asking"] as const) expect(backgroundTrustReport(name, outcome).error).toBeString();
  });
});

describe("the Terminal path's typed yes", () => {
  test("a tab it couldn't read is looked at again, and the prompt behind it is answered", async () => {
    const trust = " ❯ No, exit\n   Yes, I trust this folder\n";
    const reads: (string | null)[] = [null, null, trust];
    let pressed = 0;
    const outcome = await acceptClaudeTrust("ttys012", {
      read: async () => (pressed ? "─────\n❯ \n─────" : reads.length > 1 ? reads.shift()! : reads[0]!),
      press: async () => { pressed += 1; return true; },
      sleep: async () => {},
      waitMs: 4_000,
    });
    expect(outcome).toBe("accepted");
    expect(pressed).toBe(1);
  });
});

// For real, on the suite's own tmux server (`CONCH_TMUX_SOCKET`, test/preload.ts), against a stand-in for Claude's
// trust prompt (fixtures/fake-claude-trust.ts) that takes Down/Up/Enter as Claude does and writes what it was told.
const tmux = resolveTmux().found;
const fixture = join(import.meta.dir, "fixtures", "fake-claude-trust.ts");

async function fakeClaude(delayMs: number, deafMs = 0): Promise<{ pane: string; out: string }> {
  const out = join(mkdtempSync(join(tmpdir(), "trust-")), "answer");
  const { pane } = await startBackgroundProcess(`exec ${shellQuote(process.execPath)} ${shellQuote(fixture)} ${shellQuote(out)} ${delayMs} ${deafMs}`, tmpdir());
  return { pane, out };
}

async function answerIn(out: string): Promise<string> {
  return await waitFor(() => { try { return readFileSync(out, "utf8").trim(); } catch { return ""; } });
}

async function screenOf(pane: string): Promise<string> {
  const target = paneTarget(pane)!;
  return (await probeCommand([...target.tmux, "capture-pane", "-p", "-t", target.pane], [0])) ?? "";
}

/** Until the stand-in has drawn its prompt: a loaded Mac can take seconds to start it. */
const promptShowing = (pane: string) => waitFor(async () => (await screenOf(pane)).includes("Yes, I trust this folder"));

describe.skipIf(!tmux)("typing the yes into a background session's trust prompt", () => {
  test("answered when the prompt is already showing", async () => {
    const { pane, out } = await fakeClaude(0);
    await promptShowing(pane);
    expect(await acceptBackgroundTrust(pane)).toBe("answered");
    expect(await answerIn(out)).toBe("trusted");
  }, 60_000);

  test("answered when the prompt is drawn late", async () => {
    const { pane, out } = await fakeClaude(1_500);
    const began = Date.now();
    expect(await acceptBackgroundTrust(pane)).toBe("answered");
    expect(Date.now() - began).toBeGreaterThan(1_000);
    expect(await answerIn(out)).toBe("trusted");
  }, 60_000);

  test("a capture that fails is looked at again, not taken as the end", async () => {
    const { pane, out } = await fakeClaude(300);
    let failed = 0;
    const flaky: typeof probeCommand = async (argv, ok, timeoutMs) => {
      if (argv.includes("capture-pane") && failed === 0) { failed += 1; return null; }
      return probeCommand(argv, ok, timeoutMs);
    };
    expect(await acceptBackgroundTrust(pane, flaky)).toBe("answered");
    expect(failed).toBe(1);
    expect(await answerIn(out)).toBe("trusted");
  }, 60_000);

  // 2026-11-09: a new background session sat on this prompt, logged "answered". The menu was drawn and not yet listening.
  test("keys the menu was too new to hear are pressed again, and it is answered only once the prompt has gone", async () => {
    const { pane, out } = await fakeClaude(0, 1_500);
    expect(await acceptBackgroundTrust(pane)).toBe("answered");
    expect(await answerIn(out)).toBe("trusted");
  }, 60_000);

  test("one key at a time, and never Enter on No: a lost Down does not choose to exit", async () => {
    const { pane, out } = await fakeClaude(300);
    const sent: string[][] = [];
    let lost = 0;
    const dropsTheFirstDown: typeof probeCommand = async (argv, ok, timeoutMs) => {
      if (argv.includes("send-keys")) {
        sent.push(argv.slice(argv.indexOf("send-keys") + 3));
        if (argv.at(-1) === "Down" && lost === 0) { lost += 1; return ""; }
      }
      return probeCommand(argv, ok, timeoutMs);
    };
    expect(await acceptBackgroundTrust(pane, dropsTheFirstDown)).toBe("answered");
    expect(sent).toEqual([["Down"], ["Down"], ["Enter"]]);
    expect(await answerIn(out)).toBe("trusted");
  }, 60_000);

  test("a prompt that never takes the keys is reported as still asking, and nothing is chosen", async () => {
    const { pane, out } = await fakeClaude(0, 60_000);
    await promptShowing(pane);
    expect(await acceptBackgroundTrust(pane, probeCommand, { waitMs: 1_500 })).toBe("still asking");
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  test("a prompt that never comes is reported as never appeared, the session still there", async () => {
    const { pane, out } = await fakeClaude(60_000);
    expect(await acceptBackgroundTrust(pane, probeCommand, { waitMs: 800 })).toBe("never appeared");
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  test("a session whose process exits is reported as ended", async () => {
    const { pane } = await startBackgroundProcess("sleep 0.8", tmpdir());
    expect(await acceptBackgroundTrust(pane, probeCommand, { waitMs: 30_000 })).toBe("the session ended");
  }, 60_000);

  test("a session at its input box without asking is left alone", async () => {
    const { pane } = await startBackgroundProcess(`printf '%s\\n' '──────────' '❯ ' '──────────'; exec /bin/cat`, tmpdir());
    expect(await acceptBackgroundTrust(pane, probeCommand, { waitMs: 30_000 })).toBe("not asked");
  }, 60_000);
});
