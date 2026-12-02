import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import {
  HOOKS_WIRED_LINE,
  downloadModel,
  formatBytes,
  formatProgress,
  hardDependencyInstallCommand,
  missingHardDependencies,
  parseSetupArgs,
  progressReporter,
  renderHardDependencyFailure,
  renderSetupReady,
  runInstall,
  runSetupIntegrations,
} from "../src/install.ts";

describe("one-command setup", () => {
  test("enables the service and plugin by default and parses either opt-out order", () => {
    // `appInstalled` is pinned so the answer does not depend on whether the
    // machine running the tests has the Mac app in /Applications.
    expect(parseSetupArgs([], false)).toEqual({ service: true, plugin: true });
    expect(parseSetupArgs(["--no-service"], false)).toEqual({
      service: false,
      plugin: true,
    });
    expect(parseSetupArgs(["--no-plugin", "--no-service"], false)).toEqual({
      service: false,
      plugin: false,
    });
    expect(parseSetupArgs(["--no-service", "--no-plugin"], false)).toEqual({
      service: false,
      plugin: false,
    });
  });

  test("leaves the service to an installed Mac app unless --service forces it", () => {
    // The app hosts its own daemon; a launchd service next to it is a second
    // daemon fighting over the socket and the mic (install-journeys, path 2
    // step 3). Forgetting `--no-service` used to be how that happened.
    const left = parseSetupArgs([], true);
    expect(left.service).toBe(false);
    expect(left.plugin).toBe(true);
    expect(left.serviceNotice).toBeTruthy();

    expect(parseSetupArgs(["--service"], true)).toEqual({ service: true, plugin: true });
    expect(parseSetupArgs(["--no-plugin", "--service"], true)).toEqual({
      service: true,
      plugin: false,
    });
    // An explicit opt-out is not a surprise, so it gets no notice.
    expect(parseSetupArgs(["--no-service"], true)).toEqual({ service: false, plugin: true });
    // Without the app nothing changes, and forcing is a no-op.
    expect(parseSetupArgs(["--service"], false)).toEqual({ service: true, plugin: true });
  });

  test("rejects unknown setup options before doing installation work", () => {
    expect(() => parseSetupArgs(["--no-service", "--mystery"]))
      .toThrow("unknown setup option: --mystery");
  });

  test("runs the shared service then plugin installers with the CLI runtime paths", async () => {
    const calls: string[] = [];
    const cfg = {} as Config;
    const completion = await runSetupIntegrations(
      cfg,
      {
        service: true,
        plugin: true,
        absBun: "/absolute/bun",
        absCli: "/absolute/conch/src/cli.ts",
      },
      {
        service: async (receivedCfg, action) => {
          expect(receivedCfg).toBe(cfg);
          calls.push(`service:${action}`);
        },
        plugin: async (absBun, absCli) => {
          calls.push(`plugin:${absBun}:${absCli}`);
          return true;
        },
      },
    );

    expect(calls).toEqual([
      "service:install",
      "plugin:/absolute/bun:/absolute/conch/src/cli.ts",
    ]);
    expect(completion).toEqual({ service: "installed", plugin: "installed" });
  });

  test("does not call integrations that the user opted out of", async () => {
    const completion = await runSetupIntegrations(
      {} as Config,
      {
        service: false,
        plugin: false,
        absBun: "/absolute/bun",
        absCli: "/absolute/cli.ts",
      },
      {
        service: async () => {
          throw new Error("service should not run");
        },
        plugin: async () => {
          throw new Error("plugin should not run");
        },
      },
    );

    expect(completion).toEqual({ service: "skipped", plugin: "skipped" });
  });

  test("surfaces plugin failure so setup cannot print an unconditional ready claim", async () => {
    const completion = await runSetupIntegrations(
      {} as Config,
      {
        service: false,
        plugin: true,
        absBun: "/absolute/bun",
        absCli: "/absolute/cli.ts",
      },
      {
        service: async () => {},
        plugin: async () => false,
      },
    );

    expect(completion).toEqual({ service: "skipped", plugin: "failed" });
  });

  test("creates the Claude settings directory on a fresh or Codex-only machine", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-setup-hooks-"));
    const claudeDir = join(root, "not-created-yet", ".claude");
    try {
      await runInstall({ claudeDir } as Config);
      const settings = JSON.parse(
        readFileSync(join(claudeDir, "settings.json"), "utf8"),
      );
      expect(settings.hooks.Stop).toHaveLength(1);
      expect(settings.hooks.Notification).toHaveLength(1);
      expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
      // It creates the directory for its hooks and nothing else. This used to
      // assert conch had written a CLAUDE.md here — on a machine with no
      // ~/.claude at all, installing a voice tool would CREATE the user's
      // global instruction file just to hold conch's own review contract.
      expect(existsSync(join(claudeDir, "CLAUDE.md"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ready output lists what was installed and, with no service, says to start the daemon", () => {
    const ready = renderSetupReady({ service: "installed", plugin: "installed" }, { color: false });
    expect(ready).toContain("background service");
    expect(ready).not.toContain("conch daemon`");

    const skipped = renderSetupReady({ service: "skipped", plugin: "skipped" }, { color: false });
    expect(skipped).toContain("`conch daemon`");
    expect(skipped).not.toContain("background service");
  });

  test("ready output never sends anyone to wire Codex", () => {
    // It used to LEAD with "Run `conch install --codex`", so the first
    // instruction a new person received was the one thing that does not work:
    // Codex 0.144.1 never executes ~/.codex/hooks.json, proven with a bare
    // `touch` hook that did not fire. An unfinished integration should be
    // named honestly and left off, not put at the top of the getting-started.
    // conch follows Codex without its hooks, so it is named as working, not "unfinished" (2026-10-09).
    const ready = renderSetupReady(
      { service: "installed", plugin: "installed" },
      { codexNeedsInstall: true, color: false },
    );
    expect(ready).not.toContain("conch install --codex");
  });

  test("hard-dependency guidance is copyable and includes Homebrew when absent", () => {
    const missing = missingHardDependencies(
      { whisperCli: "/missing/whisper-cli" },
      () => null,
      () => false,
    );
    // tmux is not one: sessions outside tmux are typed into through their own window.
    expect(missing.map(({ formula }) => formula)).toEqual([
      "sox",
      "whisper-cpp",
    ]);
    expect(hardDependencyInstallCommand(missing)).toBe(
      "brew install sox whisper-cpp",
    );
    const failure = renderHardDependencyFailure(missing, false);
    expect(failure).toContain("https://brew.sh");
    expect(failure.split("\n")).toContain("brew install sox whisper-cpp");
  });

  test("the app's own sox and whisper-cli satisfy setup, with no Homebrew at all", () => {
    const app = "/Applications/conch.app/Contents/Helpers";
    const present = new Set([`${app}/sox`, `${app}/whisper-cli`]);
    expect(missingHardDependencies(
      { whisperCli: `${app}/whisper-cli`, soxBin: `${app}/sox` },
      () => null,
      (path) => present.has(path),
    )).toEqual([]);
    // A bare `sox` (nothing bundled) is looked up on PATH, as it always was.
    expect(missingHardDependencies(
      { whisperCli: `${app}/whisper-cli`, soxBin: "sox" },
      (binary) => (binary === "sox" ? "/opt/homebrew/bin/sox" : null),
      (path) => present.has(path),
    )).toEqual([]);
  });

});

// Path 1 of docs/install-journeys.md: the three places `conch setup` went
// quiet — a download that looked hung, hooks that open sessions never reloaded,
// and a manual mode persisted from an old install that nobody was told about.
test("setup --service with the Mac app hosting the daemon leaves the service to it, and still installs the plugin", async () => {
  const calls: string[] = [];
  const completion = await runSetupIntegrations(
    {} as Config,
    { service: true, plugin: true, absBun: "/absolute/bun", absCli: "/absolute/cli.ts" },
    {
      service: async () => { calls.push("service"); },
      plugin: async () => { calls.push("plugin"); return true; },
      serviceRefusal: () => "conch's Mac app started the daemon running here",
    },
  );
  expect(calls).toEqual(["plugin"]);
  expect(completion).toEqual({ service: "skipped", plugin: "installed" });
});

describe("setup says what it does", () => {
  test("sizes read the way a person says them, and an unknown size is said rather than guessed", () => {
    expect(formatBytes(885_098)).toBe("885 KB");
    expect(formatBytes(574_041_195)).toBe("574 MB");
    expect(formatBytes(1_620_000_000)).toBe("1.62 GB");
    expect(formatProgress(120_000_000, 574_041_195)).toBe("120 MB / 574 MB (20%)");
    expect(formatProgress(574_041_195, 574_041_195)).toBe("574 MB / 574 MB (100%)");
    expect(formatProgress(120_000_000)).toBe("120 MB / size unknown");
    expect(formatProgress(120_000_000, 0)).toBe("120 MB / size unknown");
  });

  test("progress redraws in place on a terminal and prints once per 10% when piped", () => {
    const tty: string[] = [];
    const redraw = progressReporter(10_000_000, { write: (text) => tty.push(text), tty: true });
    for (let done = 0; done <= 10_000_000; done += 1_000_000) redraw(done);
    expect(tty).toHaveLength(11);
    expect(tty.every((text) => text.startsWith("\r"))).toBe(true);
    redraw(10_000_000); // same text again: nothing to redraw
    expect(tty).toHaveLength(11);

    const piped: string[] = [];
    const print = progressReporter(10_000_000, { write: (text) => piped.push(text), tty: false });
    for (let done = 0; done <= 10_000_000; done += 10_000) print(done);
    expect(piped).toHaveLength(11);
    expect(piped[0]).toBe("   0 KB / 10 MB (0%)\n");
    expect(piped[10]).toBe("   10 MB / 10 MB (100%)\n");
    expect(piped.some((text) => text.includes("\r"))).toBe(false);

    const unknown: string[] = [];
    const every100 = progressReporter(undefined, { write: (text) => unknown.push(text), tty: false });
    for (let done = 0; done <= 250_000_000; done += 1_000_000) every100(done);
    expect(unknown).toEqual([
      "   0 KB / size unknown\n",
      "   100 MB / size unknown\n",
      "   200 MB / size unknown\n",
    ]);
  });

  test("a download says size and destination before the first byte, then the bytes, and refuses an error page", async () => {
    const body = new Uint8Array(2_000_000);
    // On 127.0.0.1, as in speech-engine.test.ts: a default (`::`) bind can share its port with another 127.0.0.1 server.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/sized") return new Response(body);
        if (path === "/chunked") {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(body.subarray(0, 1_000_000));
              controller.enqueue(body.subarray(1_000_000));
              controller.close();
            },
          }));
        }
        return new Response("<html>not found</html>", { status: 404 });
      },
    });
    const root = mkdtempSync(join(tmpdir(), "conch-setup-download-"));
    const lines: string[] = [];
    const out = { write: (text: string) => void lines.push(text), tty: false };
    try {
      const dest = join(root, "model.bin");
      await downloadModel({ url: `${server.url}sized`, label: "test model", minBytes: 1_000 }, dest, out);
      expect(lines[0]).toContain(dest);
      expect(lines.at(-1)).toContain("(100%)");
      expect(lines.length).toBeLessThanOrEqual(12);
      expect(readFileSync(dest).length).toBe(2_000_000);
      expect(existsSync(`${dest}.part`)).toBe(false);

      lines.length = 0;
      const chunked = join(root, "chunked.bin");
      await downloadModel({ url: `${server.url}chunked`, label: "chunked model", minBytes: 1_000 }, chunked, out);
      expect(lines[0]).toContain("size unknown");
      expect(lines).toHaveLength(2); // one progress line per 100 MB when the size is unknown
      expect(lines[1]).toMatch(/^ {3}\d+ [KM]B \/ size unknown\n$/);
      expect(readFileSync(chunked).length).toBe(2_000_000);

      const small = join(root, "small.bin");
      await expect(downloadModel({ url: `${server.url}sized`, label: "x", minBytes: 5_000_000 }, small, out))
        .rejects.toThrow("too small");
      expect(existsSync(`${small}.part`)).toBe(false);
      expect(existsSync(small)).toBe(false);

      await expect(downloadModel({ url: `${server.url}missing`, label: "x", minBytes: 1 }, join(root, "missing.bin"), out))
        .rejects.toThrow("HTTP 404");
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("says the /hooks step for open sessions only when hooks were actually written", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-setup-hooks-line-"));
    const claudeDir = join(root, ".claude");
    const log = spyOn(console, "log").mockImplementation(() => {});
    const said = () => log.mock.calls.some((args) => args.join(" ").includes(HOOKS_WIRED_LINE));
    try {
      await runInstall({ claudeDir } as Config);
      expect(said()).toBe(true);

      log.mockClear();
      await runInstall({ claudeDir } as Config); // already wired: open sessions have nothing to reload
      expect(said()).toBe(false);
    } finally {
      log.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ready output says which mode the daemon starts in and the one way to flip it", () => {
    const manual = renderSetupReady(
      { service: "installed", plugin: "installed" },
      { color: false, paused: true },
    );
    expect(manual).toContain("MODE — manual");
    expect(manual).not.toContain("MODE — auto");

    const auto = renderSetupReady(
      { service: "installed", plugin: "installed" },
      { color: false, paused: false },
    );
    expect(auto).toContain("MODE — auto");
    expect(auto).not.toContain("MODE — manual");

    // No state passed reads as auto, the daemon's own default.
    expect(renderSetupReady({ service: "skipped", plugin: "skipped" }, { color: false }))
      .toContain("MODE — auto");
  });
});
