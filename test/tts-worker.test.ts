import { afterEach, describe, expect, test } from "bun:test";
import { WAIT_MS } from "./wait-for.ts";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import {
  ManagedTtsWorker,
  resolveMlxAudioPython,
  TtsWorkerTimeoutError,
  TtsWorkerUnavailableError,
  type TtsWorkerProcess,
} from "../src/tts-worker.ts";
import { parseWav } from "../src/tts-wav.ts";
import { Breaker } from "../src/runaway.ts";

const MODEL = "mock/Kokoro";
const MOCK_WORKER = join(import.meta.dir, "fixtures", "mock-tts-worker.py");
const PYTHON = Bun.which("python3");
const roots: string[] = [];
const harnesses: WorkerHarness[] = [];

interface WorkerHarness {
  worker: ManagedTtsWorker;
  root: string;
  recordPath: string;
  pids: number[];
  exits: Promise<number>[];
  kills: Array<{ pid: number; signal: number | NodeJS.Signals | undefined }>;
}

function makeHarness(options: {
  wedgeFlush?: boolean;
  malformedReady?: boolean;
  log?: (message: string) => void;
  /** More of the mock's flags: --slow-ms, --ready-delay-ms. */
  flags?: string[];
  now?: () => number;
  healthCheckMs?: number;
  startupTimeoutMs?: number;
} = {}): WorkerHarness {
  if (!PYTHON) throw new Error("python3 is required for the TTS worker protocol test");
  const root = mkdtempSync(join(tmpdir(), "conch-tts-worker-test-"));
  roots.push(root);
  const recordPath = join(root, "requests.jsonl");
  const pids: number[] = [];
  const exits: Promise<number>[] = [];
  const kills: WorkerHarness["kills"] = [];
  const spawn = (command: string[]): TtsWorkerProcess => {
    const child = Bun.spawn(command, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    pids.push(child.pid);
    exits.push(child.exited);
    return {
      pid: child.pid,
      stdin: {
        write(data) {
          const written = child.stdin.write(data);
          return typeof written === "number" ? written : 0;
        },
        flush: () => {
          const flushed = child.stdin.flush();
          if (!options.wedgeFlush) return flushed;
          void Promise.resolve(flushed).catch(() => {});
          return new Promise<number>(() => {});
        },
        end: () => child.stdin.end(),
      },
      stdout: child.stdout,
      exited: child.exited,
      kill(signal) {
        kills.push({ pid: child.pid, signal });
        child.kill(signal);
      },
      unref() {
        child.unref();
      },
    };
  };
  const command = [PYTHON, "-u", MOCK_WORKER, "--model", MODEL, "--record", recordPath];
  if (options.malformedReady) command.push("--malformed-ready");
  command.push(...(options.flags ?? []));
  const worker = new ManagedTtsWorker({
    enabled: true,
    model: MODEL,
    voices: ["af_heart", "am_adam"],
    speed: 1.35,
    command,
    spawn,
    startupTimeoutMs: options.startupTimeoutMs ?? 2_000,
    retryDelaysMs: [0],
    periodicRetryMs: 1_000,
    outputDir: root,
    log: options.log ?? (() => {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.healthCheckMs ? { healthCheckMs: options.healthCheckMs } : {}),
  });
  const harness = { worker, root, recordPath, pids, exits, kills };
  harnesses.push(harness);
  return harness;
}

async function closeHarness(harness: WorkerHarness): Promise<void> {
  harness.worker.close();
  await Promise.allSettled(harness.exits);
}

function request(
  worker: ManagedTtsWorker,
  text: string,
  timeoutMs = 1_000,
) {
  return worker.synthesize({
    text,
    voice: "af_heart",
    speed: 1.35,
    timeoutMs,
  });
}

function protocolRecords(path: string): Array<{
  mock_pid: number;
  request: Record<string, unknown>;
}> {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitUntil(predicate: () => boolean, timeoutMs = WAIT_MS): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("condition did not become true before timeout");
    await Bun.sleep(5);
  }
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await closeHarness(harness);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("managed TTS worker JSONL protocol", () => {
  test("round-trips Unicode, newlines, and quotes across two requests on one warm Python PID", async () => {
    const harness = makeHarness();
    const text = "Hello, 海 🐚.\nShe said \"warm worker\" and used \\\\ safely.";
    let firstPath = "";
    let secondPath = "";
    try {
      expect(await harness.worker.start()).toBeTrue();
      const warmPid = harness.worker.snapshot().pid;
      if (warmPid === null) throw new Error("mock worker did not expose a PID");
      expect(harness.worker.availableVoices()).toEqual(["af_heart", "am_adam"]);

      const first = await request(harness.worker, text);
      const second = await request(harness.worker, "Second request, same model.");
      firstPath = first.path;
      secondPath = second.path;

      expect(harness.worker.snapshot()).toMatchObject({
        status: "ready",
        pid: warmPid,
        requests: 2,
        spawnAttempts: 1,
      });
      expect(harness.pids).toEqual([warmPid]);
      expect(first).toMatchObject({ sampleRate: 16_000, samples: 160, latencyMs: 1 });
      expect(second).toMatchObject({ sampleRate: 16_000, samples: 160, latencyMs: 1 });
      for (const path of [first.path, second.path]) {
        const parsed = parseWav(new Uint8Array(readFileSync(path)));
        expect(parsed).toMatchObject({
          format: 1,
          channels: 1,
          sampleRate: 16_000,
          bitsPerSample: 16,
        });
        expect(parsed?.data.byteLength).toBe(320);
      }

      const records = protocolRecords(harness.recordPath);
      expect(records).toHaveLength(2);
      expect(records.map((record) => record.mock_pid)).toEqual([warmPid, warmPid]);
      expect(records[0]?.request).toMatchObject({
        op: "synthesize",
        text,
        voice: "af_heart",
        speed: 1.35,
      });
      expect(records[1]?.request).toMatchObject({
        op: "synthesize",
        text: "Second request, same model.",
      });
    } finally {
      for (const path of [firstPath, secondPath]) {
        if (path) {
          try { unlinkSync(path); } catch {}
        }
      }
      await closeHarness(harness);
    }
  });

  test("a hung request is SIGKILLed, replaced, and the next request succeeds", async () => {
    const harness = makeHarness();
    let recoveredPath = "";
    try {
      expect(await harness.worker.start()).toBeTrue();
      const firstPid = harness.worker.snapshot().pid!;
      const firstGeneration = harness.worker.snapshot().generation;

      await expect(request(harness.worker, "__hang__", 40))
        .rejects.toBeInstanceOf(TtsWorkerTimeoutError);
      await harness.worker.settled();

      expect(harness.kills).toContainEqual({ pid: firstPid, signal: "SIGKILL" });
      expect(harness.pids).toHaveLength(2);
      expect(harness.worker.snapshot()).toMatchObject({
        status: "ready",
        hardRestarts: 1,
        spawnAttempts: 2,
      });
      expect(harness.worker.snapshot().generation).toBeGreaterThan(firstGeneration);

      const recovered = await request(harness.worker, "healthy after timeout");
      recoveredPath = recovered.path;
      expect(parseWav(new Uint8Array(readFileSync(recovered.path)))).not.toBeNull();
      expect(protocolRecords(harness.recordPath).map((record) => record.request.text))
        .toEqual(["__hang__", "healthy after timeout"]);
    } finally {
      if (recoveredPath) {
        try { unlinkSync(recoveredPath); } catch {}
      }
      await closeHarness(harness);
    }
  });

  test("a wedged stdin flush cannot hide the request timeout from the caller", async () => {
    const harness = makeHarness({ wedgeFlush: true });
    try {
      expect(await harness.worker.start()).toBeTrue();
      const firstPid = harness.worker.snapshot().pid!;

      await expect(request(harness.worker, "__hang__", 40))
        .rejects.toBeInstanceOf(TtsWorkerTimeoutError);
      await harness.worker.settled();

      expect(harness.kills).toContainEqual({ pid: firstPid, signal: "SIGKILL" });
      expect(harness.worker.snapshot()).toMatchObject({
        status: "ready",
        hardRestarts: 1,
        spawnAttempts: 2,
      });
    } finally {
      await closeHarness(harness);
    }
  });

  test("a child crash fails the active request and starts a usable replacement", async () => {
    const harness = makeHarness();
    let recoveredPath = "";
    try {
      expect(await harness.worker.start()).toBeTrue();
      const firstGeneration = harness.worker.snapshot().generation;

      await expect(request(harness.worker, "__crash__"))
        .rejects.toThrow(/worker protocol stdout closed|Kokoro worker exited/);
      await harness.worker.settled();

      expect(harness.pids).toHaveLength(2);
      expect(harness.worker.snapshot()).toMatchObject({
        status: "ready",
        spawnAttempts: 2,
      });
      expect(harness.worker.snapshot().generation).toBeGreaterThan(firstGeneration);

      const recovered = await request(harness.worker, "healthy after crash");
      recoveredPath = recovered.path;
      expect(parseWav(new Uint8Array(readFileSync(recovered.path)))).not.toBeNull();
    } finally {
      if (recoveredPath) {
        try { unlinkSync(recoveredPath); } catch {}
      }
      await closeHarness(harness);
    }
  });

  test("a malformed ready handshake is SIGKILLed and never poisons the voice cache", async () => {
    const harness = makeHarness({ malformedReady: true });
    try {
      expect(await harness.worker.start()).toBeFalse();
      await harness.worker.settled();

      expect(harness.worker.isReady()).toBeFalse();
      expect(harness.worker.availableVoices()).toEqual([]);
      expect(harness.worker.snapshot()).toMatchObject({
        status: "down",
        hardRestarts: 1,
        spawnAttempts: 1,
      });
      expect(harness.kills).toContainEqual({
        pid: harness.pids[0]!,
        signal: "SIGKILL",
      });
    } finally {
      await closeHarness(harness);
    }
  });

  test("a malformed success result fails the request, hard-restarts, and leaves a usable replacement", async () => {
    const harness = makeHarness();
    let recoveredPath = "";
    try {
      expect(await harness.worker.start()).toBeTrue();
      const firstPid = harness.worker.snapshot().pid!;

      await expect(request(harness.worker, "__malformed_result__"))
        .rejects.toThrow("worker returned an invalid synthesis result");
      await harness.worker.settled();

      expect(harness.kills).toContainEqual({ pid: firstPid, signal: "SIGKILL" });
      expect(harness.worker.snapshot()).toMatchObject({
        status: "ready",
        hardRestarts: 1,
        spawnAttempts: 2,
      });

      const recovered = await request(harness.worker, "healthy after malformed result");
      recoveredPath = recovered.path;
      expect(parseWav(new Uint8Array(readFileSync(recovered.path)))).not.toBeNull();
    } finally {
      if (recoveredPath) {
        try { unlinkSync(recoveredPath); } catch {}
      }
      await closeHarness(harness);
    }
  });

  test("close rejects pending work, removes its WAV, and SIGKILLs the owned child", async () => {
    const harness = makeHarness();
    expect(await harness.worker.start()).toBeTrue();
    const pid = harness.worker.snapshot().pid!;
    const pending = request(harness.worker, "__write_then_hang__", 5_000);
    await waitUntil(() => readdirSync(harness.root).some((name) => name.endsWith(".wav")));

    harness.worker.close();
    await expect(pending).rejects.toBeInstanceOf(TtsWorkerUnavailableError);
    await Promise.allSettled(harness.exits);

    expect(harness.worker.snapshot()).toMatchObject({ status: "stopped", pid: null });
    expect(harness.worker.isReady()).toBeFalse();
    expect(await harness.worker.start()).toBeFalse();
    expect(harness.kills).toContainEqual({ pid, signal: "SIGKILL" });
    expect(readdirSync(harness.root).filter((name) => name.endsWith(".wav"))).toEqual([]);
  });
});

describe("Kokoro restarts (runaway guard)", () => {
  /** A worker that says it is ready at once, and dies when told to: the load that works and then falls over. */
  function flakyWorkers() {
    const deaths: Array<(code: number) => void> = [];
    const spawn = (): TtsWorkerProcess => {
      let die!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { die = resolve; });
      deaths.push(die);
      const ready = JSON.stringify({
        type: "ready", protocol: 1, model: MODEL, voices: ["af_heart"], sample_rate: 24_000, pid: 1, load_ms: 1, warmup_ms: 1,
      });
      return {
        pid: 90_000 + deaths.length,
        stdin: { write: () => 0, flush: () => 0, end: () => {} },
        stdout: new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode(`${ready}\n`)) }),
        exited,
        kill: () => die(137),
        unref: () => {},
      };
    };
    return { spawn, deaths };
  }

  test("a worker that loads and then dies is restarted five times in ten minutes, then left on say", async () => {
    let now = 0;
    const restarts = new Breaker({ name: "kokoro", what: "restarting Kokoro", now: () => now });
    const { spawn, deaths } = flakyWorkers();
    const lines: string[] = [];
    const worker = new ManagedTtsWorker({
      enabled: true, model: MODEL, voices: ["af_heart"], speed: 1, command: ["kokoro"], spawn,
      retryDelaysMs: [0], periodicRetryMs: 30_000, startupTimeoutMs: 1_000, restarts, log: (line) => lines.push(line),
    });
    try {
      expect(await worker.start()).toBeTrue(); // the load: not a restart
      for (let death = 1; death <= 5; death++) {
        deaths.at(-1)!(1);
        for (let i = 0; i < 20 && deaths.length === death; i++) await Bun.sleep(1);
        for (let i = 0; i < 20 && !worker.isReady(); i++) await Bun.sleep(1);
        expect(worker.isReady()).toBeTrue();
        now += 60_000;
      }
      expect(deaths).toHaveLength(6);
      deaths.at(-1)!(1);
      for (let i = 0; i < 20 && worker.snapshot().status !== "down"; i++) await Bun.sleep(1);
      expect(worker.snapshot()).toMatchObject({ status: "down", spawnAttempts: 6 });
      expect(deaths).toHaveLength(6);
      // The fifth restart tripped it a minute ago: four minutes of its five-minute cool-down are left.
      expect(lines.at(-1)).toBe("kokoro worker keeps failing, so it is not being restarted for 4 min; using say");
      // Speech asking for it while the breaker is open spawns nothing either.
      worker.requestRecovery("synth while down");
      await Bun.sleep(5);
      expect(deaths).toHaveLength(6);
    } finally {
      worker.close();
    }
  });
});

describe("Kokoro by mode (D1)", () => {
  const WHY = "unloaded — manual mode; reloads in auto mode";

  test("manual mode unloads the warm worker after the grace, speech then goes to say, and auto mode reloads it", async () => {
    const logs: string[] = [];
    const harness = makeHarness({ log: (message) => { logs.push(message); } });
    expect(await harness.worker.start()).toBeTrue();
    const firstPid = harness.worker.snapshot().pid!;

    // p then p again inside the grace: the pending unload is cancelled, nothing is killed.
    harness.worker.unloadAfter(200, WHY);
    harness.worker.prewarm("auto mode");
    await Bun.sleep(250);
    expect(harness.worker.snapshot()).toMatchObject({ status: "ready", pid: firstPid });
    expect(harness.kills).toEqual([]);

    // The grace elapses: SIGKILLed, one log line, and speech is refused without a restart —
    // the request path's recovery request and a boot start() are both no-ops while unloaded.
    harness.worker.unloadAfter(20, WHY);
    await waitUntil(() => harness.worker.snapshot().status === "unloaded");
    expect(harness.kills).toContainEqual({ pid: firstPid, signal: "SIGKILL" });
    expect(logs.filter((line) => line === `kokoro worker ${WHY}`)).toHaveLength(1);
    expect(harness.worker.isReady()).toBeFalse();
    await expect(request(harness.worker, "hello")).rejects.toBeInstanceOf(TtsWorkerUnavailableError);
    harness.worker.requestRecovery("speech requested while unavailable");
    expect(await harness.worker.start()).toBeFalse();
    await harness.worker.settled();
    await Bun.sleep(20);
    expect(harness.pids).toHaveLength(1);
    expect(harness.worker.snapshot().status).toBe("unloaded");

    // Auto mode reloads it; a second signal while warming is no second spawn.
    harness.worker.prewarm("auto mode");
    harness.worker.prewarm("auto mode");
    await harness.worker.settled();
    expect(harness.worker.snapshot()).toMatchObject({ status: "ready", spawnAttempts: 2 });
    expect(harness.pids).toHaveLength(2);
    expect(logs.filter((line) => line === "kokoro worker reloading — auto mode")).toHaveLength(1);
    expect((await request(harness.worker, "hello again")).samples).toBeGreaterThan(0);
  });

  test("booting in manual mode never loads it, and a grace landing mid-synthesis waits for the request", async () => {
    // Boot: unload before start(); start() is then a no-op and nothing is spawned until auto mode.
    const cold = makeHarness();
    cold.worker.unloadAfter(0, WHY);
    expect(cold.worker.snapshot().status).toBe("unloaded");
    expect(await cold.worker.start()).toBeFalse();
    expect(cold.pids).toHaveLength(0);
    cold.worker.prewarm("auto mode");
    await cold.worker.settled();
    expect(cold.worker.snapshot().status).toBe("ready");
    expect(cold.pids).toHaveLength(1);

    // Mid-synthesis the grace retries: the request still ends the way it would have (a
    // timeout and a hard restart), and the replacement is unloaded once it is ready.
    const busy = makeHarness();
    expect(await busy.worker.start()).toBeTrue();
    const pending = request(busy.worker, "__hang__", 150);
    busy.worker.unloadAfter(20, WHY);
    await Bun.sleep(60);
    expect(busy.worker.snapshot().status).not.toBe("unloaded");
    await expect(pending).rejects.toBeInstanceOf(TtsWorkerTimeoutError);
    await waitUntil(() => busy.worker.snapshot().status === "unloaded");
    expect(busy.pids).toHaveLength(2);
    expect(busy.kills.map((kill) => kill.pid).sort()).toEqual([...busy.pids].sort());
  });
});

/**
 * A Mac asleep, for a test: wall-clock that leaps a quarter of an hour on every look while `asleep` is set, the way
 * the worker's timers see it when they fire on the wake (awake-time.ts).
 */
function sleepyClock() {
  let offset = 0;
  const clock = {
    asleep: false,
    now: () => {
      if (clock.asleep) offset += 15 * 60_000;
      return Date.now() + offset;
    },
  };
  return clock;
}

describe("a sleeping Mac is not a hung worker (2026-10-23)", () => {
  // Overnight, in manual mode: "kokoro worker hard restart: synthesis timeout" in the same second as "phone relay:
  // process was suspended for 974s", every half hour; then startups killed across the next sleep, then `say`.

  test("a line the Mac slept through is answered, not timed out and restarted", async () => {
    const clock = sleepyClock();
    const logs: string[] = [];
    // Each line takes 300 ms; its budget is 100 ms awake.
    const harness = makeHarness({ flags: ["--slow-ms", "300"], now: clock.now, log: (line) => { logs.push(line); } });
    expect(await harness.worker.start()).toBeTrue();
    const pid = harness.worker.snapshot().pid;

    clock.asleep = true;
    const slept = request(harness.worker, "started just before the Mac slept", 100);
    await Bun.sleep(320);
    clock.asleep = false;
    const result = await slept;
    expect(result.samples).toBeGreaterThan(0);
    rmSync(result.path, { force: true });
    expect(harness.worker.snapshot()).toMatchObject({ status: "ready", pid, hardRestarts: 0, spawnAttempts: 1 });
    expect(logs.filter((line) => line.includes("hard restart"))).toEqual([]);

    // Awake, the same budget still catches the same slowness: the watchdog is not switched off, only told the time.
    await expect(request(harness.worker, "awake and too slow", 100)).rejects.toBeInstanceOf(TtsWorkerTimeoutError);
    expect(logs).toContain("kokoro worker hard restart: synthesis timeout");
  });

  test("a startup the Mac slept through comes up, rather than being killed and retried into `say`", async () => {
    const clock = sleepyClock();
    const sleeping = makeHarness({ flags: ["--ready-delay-ms", "300"], startupTimeoutMs: 100, now: clock.now });
    // Asleep for the whole load, which takes three times its budget in wall time and none of it awake. Waking at a
    // fixed 320 ms raced the load itself: on a busy Mac python had not said ready by then, and the 100 ms left killed it.
    clock.asleep = true;
    expect(await sleeping.worker.start()).toBeTrue();
    clock.asleep = false;
    expect(sleeping.worker.snapshot()).toMatchObject({ status: "ready", spawnAttempts: 1 });
    expect(sleeping.kills).toEqual([]);

    // Awake, a load slower than its budget is still killed.
    const awake = makeHarness({ flags: ["--ready-delay-ms", "300"], startupTimeoutMs: 100 });
    expect(await awake.worker.start()).toBeFalse();
    expect(awake.kills).toContainEqual({ pid: awake.pids[0]!, signal: "SIGKILL" });
  });

  test("a health check never starts in the tick a sleep ends, only after a whole interval awake since", async () => {
    const clock = sleepyClock();
    const harness = makeHarness({ healthCheckMs: 40, now: clock.now });
    expect(await harness.worker.start()).toBeTrue();
    // DarkWakes: every tick comes back late, so nothing starts that the next sleep would cut in half.
    clock.asleep = true;
    await Bun.sleep(250);
    expect(harness.worker.snapshot().requests).toBe(0);
    // Awake for good: the first check waits an interval from the wake, then runs, and its WAV is deleted unplayed.
    clock.asleep = false;
    await waitUntil(() => harness.worker.snapshot().requests >= 1);
    expect(harness.worker.snapshot()).toMatchObject({ status: "ready", hardRestarts: 0, spawnAttempts: 1 });
    await waitUntil(() => !readdirSync(harness.root).some((name) => name.endsWith(".wav")));
    expect(readdirSync(harness.root).filter((name) => name.endsWith(".wav"))).toEqual([]);
  });

  test("manual mode (D1): a voice kept warm is not health-checked; auto mode checks it again", async () => {
    const harness = makeHarness({ healthCheckMs: 30 });
    harness.worker.setHealthChecks(false);
    expect(await harness.worker.start()).toBeTrue();
    await Bun.sleep(200);
    expect(harness.worker.snapshot().requests).toBe(0);
    expect(harness.worker.isReady()).toBeTrue();

    harness.worker.setHealthChecks(true);
    await waitUntil(() => harness.worker.snapshot().requests >= 1);

    // And off again stops the next one: the count holds.
    harness.worker.setHealthChecks(false);
    await Bun.sleep(30);
    const count = harness.worker.snapshot().requests;
    await Bun.sleep(200);
    expect(harness.worker.snapshot().requests).toBe(count);
  });
});

describe("TTS worker config", () => {
  function config(env: Record<string, string | undefined> = {}) {
    const root = mkdtempSync(join(tmpdir(), "conch-tts-worker-config-"));
    roots.push(root);
    return loadConfig({ env, settingsPath: join(root, "settings.json") });
  }

  test("defaults to worker and accepts worker, server, say, and legacy auto", () => {
    expect(config().ttsEngine).toBe("worker");
    expect(config({ CONCH_TTS: "worker" }).ttsEngine).toBe("worker");
    expect(config({ CONCH_TTS: "server" }).ttsEngine).toBe("server");
    expect(config({ CONCH_TTS: "say" }).ttsEngine).toBe("say");
    expect(config({ CONCH_TTS: "auto" }).ttsEngine).toBe("worker");
  });

  test("port zero remains a server-only switch and does not disable worker mode", () => {
    const cfg = config({
      CONCH_TTS: "worker",
      CONCH_TTS_PORT: "0",
      CONCH_TTS_WORKER_PYTHON: "/custom/python",
    });
    expect(cfg).toMatchObject({
      ttsEngine: "worker",
      ttsPort: 0,
      ttsWorkerPython: "/custom/python",
    });
  });

  test("resolves the worker interpreter from the mlx_audio launcher shebang", () => {
    if (!PYTHON) throw new Error("python3 is required for the TTS worker config test");
    const root = mkdtempSync(join(tmpdir(), "conch-tts-worker-shebang-"));
    roots.push(root);
    const launcher = join(root, "mlx_audio.server");
    writeFileSync(launcher, `#!${PYTHON}\n`);

    expect(resolveMlxAudioPython("", launcher)).toBe(PYTHON);
    expect(resolveMlxAudioPython(PYTHON, "/missing/launcher")).toBe(PYTHON);
    expect(resolveMlxAudioPython("", join(root, "missing"))).toBeNull();
  });
});
