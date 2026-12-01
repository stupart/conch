import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateRouting, parseClaudeReply, parseRoutingArgs, parseRoutingCases, type RoutingCase, type RoutingModel } from "../src/evals-routing.ts";

const sessions = [
  { id: "s-orchard", label: "Orchard planning", cwd: "/work/orchard" },
  { id: "s-harbor", label: "Harbor design", cwd: "/work/harbor" },
];
const one = (message: string, expected = "s-orchard"): RoutingCase => ({ message, expected, sessions });
const usage = { input: 100, output: 20, usd: 0.001 };

// All cases and model responses are invented. The model is a stub: no account, tools or network is needed.
describe("routing evaluation", () => {
  test("scores right, wrong, asked and invalid independently and buckets only routes", async () => {
    const answers = [
      { route: "s-orchard", ask: false, why: "planning", confidence: 0.9 },
      { route: "s-harbor", ask: false, why: "design", confidence: 0.7 },
      { route: null, ask: true, why: "unclear", confidence: 0.2 },
      { route: "missing", ask: false, why: "unknown", confidence: 1 },
      { route: "s-orchard", ask: true, why: "contradiction", confidence: 1 },
    ];
    const call: RoutingModel = async ({ prompt }) => {
      // The stub chooses to answer only when it receives both the roster and the message.
      if (!prompt.includes("Orchard planning") || !prompt.includes("harbor")) throw new Error("fixture missing");
      return { text: JSON.stringify(answers.shift()), usage };
    };
    const report = await evaluateRouting(Array.from({ length: 5 }, () => one("Can you compare the harbor plans?")), { model: "sonnet", limit: 5, call });
    expect({ attempted: report.attempted, right: report.right, wrong: report.wrong, asked: report.asked, invalid: report.invalid, accuracy: report.accuracy, meets: report.meets95Percent })
      .toEqual({ attempted: 5, right: 1, wrong: 1, asked: 1, invalid: 2, accuracy: 0.25, meets: false });
    expect(report.buckets).toEqual([
      { min: 0, max: 0.5, right: 0, wrong: 0, accuracy: null },
      { min: 0.5, max: 0.7, right: 0, wrong: 0, accuracy: null },
      { min: 0.7, max: 0.8, right: 0, wrong: 1, accuracy: 0 },
      { min: 0.8, max: 0.9, right: 0, wrong: 0, accuracy: null },
      { min: 0.9, max: 1, right: 1, wrong: 0, accuracy: 1 },
    ]);
    expect(report.usage).toEqual({ measured: 5, input: 500, output: 100, total: 600, meanTokens: 120, priced: 5, usd: 0.005 });
  });

  test("accepts valid JSONL and rejects cases whose answer cannot be in the roster", () => {
    expect(parseRoutingCases(`${JSON.stringify(one("Plan the orchard"))}\n`)).toEqual([one("Plan the orchard")]);
    expect(() => parseRoutingCases(JSON.stringify(one("Plan the orchard", "missing")))).toThrow();
    expect(() => parseRoutingCases(JSON.stringify({ ...one("Plan the orchard"), sessions: [sessions[0], sessions[0]] }))).toThrow();
  });

  test("counts cached input from Claude's print output and accepts missing usage", () => {
    expect(parseClaudeReply(JSON.stringify({ result: "{}", usage: { input_tokens: 11, cache_creation_input_tokens: 13, cache_read_input_tokens: 17, output_tokens: 7 }, total_cost_usd: 0.04 })))
      .toEqual({ text: "{}", usage: { input: 41, output: 7, usd: 0.04 } });
    expect(parseClaudeReply('{"result":"{}"}')).toEqual({ text: "{}", usage: null });
    expect(() => parseClaudeReply('{"is_error":true,"result":"failure"}')).toThrow();
  });

  test("a slow first twenty stops a longer evaluation", async () => {
    let clock = 0;
    const call: RoutingModel = async () => {
      clock += 30_001;
      return { text: '{"route":"s-orchard","ask":false,"why":"planning","confidence":1}', usage: null };
    };
    const report = await evaluateRouting(Array.from({ length: 30 }, () => one("Plan the orchard")), { model: "sonnet", limit: 30, call, now: () => clock });
    expect([report.attempted, report.right, report.stoppedEarly, report.meets95Percent, report.usage.meanTokens]).toEqual([20, 20, true, true, null]);
  });

  test("keeps completed results when the model stops answering", async () => {
    let called = 0;
    const call: RoutingModel = async () => {
      if (++called === 2) throw new Error("unavailable");
      return { text: '{"route":null,"ask":true,"why":"unclear","confidence":0.4}', usage };
    };
    const report = await evaluateRouting([one("Plan the orchard"), one("Plan the orchard")], { model: "sonnet", limit: 2, call });
    expect({ attempted: report.attempted, asked: report.asked, askRate: report.askRate, accuracy: report.accuracy, modelFailed: report.modelFailed, total: report.usage.total })
      .toEqual({ attempted: 1, asked: 1, askRate: 1, accuracy: null, modelFailed: true, total: 120 });
  });

  test("the command accepts a cases file and limit, and refuses missing or invalid values", () => {
    expect(parseRoutingArgs(["--cases", "cases.jsonl", "--limit", "3", "--json"]))
      .toEqual({ cases: "cases.jsonl", model: "sonnet", limit: 3, json: true });
    expect("error" in parseRoutingArgs(["--cases", "cases.jsonl", "--limit", "0"])).toBe(true);
    expect("error" in parseRoutingArgs([])).toBe(true);
  });

  test("the CLI keeps the caller's login, runs tool-free in a temporary folder and reports a JSON score", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-routing-test-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const casesPath = join(root, "cases.jsonl");
      const detailsPath = join(root, "details.json");
      writeFileSync(casesPath, `${JSON.stringify(one("Plan the orchard"))}\n`);
      const answer = JSON.stringify({ result: JSON.stringify({ route: "s-orchard", ask: false, why: "planning", confidence: 0.96 }), usage: { input_tokens: 20, output_tokens: 5 }, total_cost_usd: 0.002 });
      const fakeClaude = join(bin, "claude");
      const profile = join(root, "signed-in-profile");
      writeFileSync(fakeClaude, `#!/bin/sh\nfail() { printf '%s' "$1" > "$EXPECTED_HOME/failure"; exit "$1"; }\ncase " $* " in *" --tools  --safe-mode "*) ;; *) fail 42 ;; esac\n[ "$HOME" = "$EXPECTED_HOME" ] || fail 43\n[ "$CLAUDE_CONFIG_DIR" = "$EXPECTED_PROFILE" ] || fail 44\ncase "$(basename "$PWD")" in conch-routing-eval-*) ;; *) fail 45 ;; esac\n[ -z "$CLAUDECODE" ] || fail 46\ncat >/dev/null\nprintf '%s' '${answer}'\n`);
      chmodSync(fakeClaude, 0o755);
      const proc = Bun.spawn([process.execPath, "src/cli.ts", "evals", "routing", "--cases", casesPath, "--json", "--details", detailsPath], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, CLAUDE_CONFIG_DIR: profile, CONCH_CONFIG_DIR: join(root, "conch"), TMPDIR: root, EXPECTED_HOME: root, EXPECTED_PROFILE: profile, CLAUDECODE: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      const code = await proc.exited;
      const failure = join(root, "failure");
      expect({ code, stderr, failure: existsSync(failure) ? readFileSync(failure, "utf8") : null }).toEqual({ code: 0, stderr: "", failure: null });
      const result = JSON.parse(stdout) as { right: number; accuracy: number; usage: { total: number }; results?: unknown };
      const details = JSON.parse(readFileSync(detailsPath, "utf8")) as Array<{ route: string }>;
      expect({ right: result.right, accuracy: result.accuracy, tokens: result.usage.total, route: details[0]?.route })
        .toEqual({ right: 1, accuracy: 1, tokens: 25, route: "s-orchard" });
      expect(result.results).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
