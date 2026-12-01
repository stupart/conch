import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateRouting, parseClaudeReply, parseRoutingAnswer, parseRoutingArgs, parseRoutingCases, runRoutingCli, type RoutingCase, type RoutingModel } from "../src/evals-routing.ts";

const sessions = [
  { id: "s-orchard", label: "Orchard planning", cwd: "/work/orchard" },
  { id: "s-harbor", label: "Harbor design", cwd: "/work/harbor" },
];
const one = (message: string, expected = "s-orchard"): RoutingCase => ({ kind: "continue", message, expected, sessions });
const reply = (route: string | null, ask: boolean, confidence: number) => JSON.stringify({ route, ask, why: "fixture", confidence });
const usage = { input: 100, output: 20, usd: 0.25 };

// All cases and model responses are invented. The model is a stub: no account, tools or network is needed.
describe("routing evaluation", () => {
  test("scores the exact session, another in its folder, asks, wrong routes and a new case's ask or route", async () => {
    // Two untitled sessions in one project (a worktree counts as its repository), one elsewhere, one with no folder.
    const roster = [
      { id: "s-1", label: "orchard", cwd: "/work/orchard" },
      { id: "s-2", label: "flaky", cwd: "/work/orchard/.worktrees/flaky" },
      { id: "s-3", label: "Harbor design", cwd: "/work/harbor" },
      { id: "s-4", label: "notes" },
    ];
    const replies = new Map([
      ["Prune the apple rows", reply("s-1", false, 0.95)],
      ["Prune the pear rows", reply("s-2", false, 0.75)],
      ["Prune the plum rows", reply("s-3", false, 0.6)],
      ["Prune the fig rows", reply(null, true, 0.3)],
      ["Prune the cherry rows", reply(null, false, 0.3)],
      ["Prune the quince rows", reply("s-9", false, 0.9)],
      ["Plan the greenhouse", reply(null, true, 0.2)],
      ["Plan the shed", reply(null, false, 0.4)],
      ["Plan the pond", reply("s-3", false, 0.85)],
      ["Plan the gate", "I would send it to the harbor session."],
    ]);
    const cases: RoutingCase[] = [...replies.keys()].map((message) => message.startsWith("Prune")
      ? { kind: "continue", message, expected: "s-1", sessions: roster }
      : { kind: "new", message, expected: null, sessions: roster });
    // The stub answers by the message it finds in the prompt.
    const call: RoutingModel = async ({ prompt }) => ({ text: replies.get([...replies.keys()].find((message) => prompt.includes(JSON.stringify(message)))!)!, usage });
    const report = await evaluateRouting(cases, { model: "sonnet", effort: "medium", limit: 20, maxMinutes: 20, call });
    expect({ continue: report.continue, new: report.new, routed: report.routed, accuracy: report.accuracy, meets: report.meets95Percent }).toEqual({
      continue: { cases: 6, exact: 1, folder: 1, asked: 2, wrong: 1, invalid: 1 },
      new: { cases: 4, asked: 2, routed: 1, invalid: 1 },
      routed: 6,
      accuracy: { exact: 1 / 6, folder: 2 / 6 },
      meets: { exact: false, folder: false },
    });
    expect(report.buckets).toEqual([
      { min: 0, max: 0.5, exact: 0, folder: 0, wrong: 0, accuracy: null },
      { min: 0.5, max: 0.7, exact: 0, folder: 0, wrong: 1, accuracy: 0 },
      { min: 0.7, max: 0.8, exact: 0, folder: 1, wrong: 0, accuracy: 0 },
      { min: 0.8, max: 0.9, exact: 0, folder: 0, wrong: 1, accuracy: 0 },
      { min: 0.9, max: 1, exact: 1, folder: 0, wrong: 0, accuracy: 1 },
    ]);
    expect(report.usage).toEqual({ measured: 10, input: 1000, output: 200, total: 1200, perRoute: 120, priced: 10, usd: 2.5 });
  });

  test("a reply in a fenced json block is valid; one that still lacks its fields is not", () => {
    const fenced = "Here is where it goes:\n```json\n{\"route\":\"s-harbor\",\"ask\":false,\"why\":\"the {harbor} plans\",\"confidence\":0.8}\n```\n";
    expect(parseRoutingAnswer(fenced, one("Compare the harbor plans")))
      .toEqual({ route: "s-harbor", ask: false, why: "the {harbor} plans", confidence: 0.8 });
    expect(parseRoutingAnswer("```json\n{\"route\":\"s-harbor\",\"ask\":false}\n```", one("Compare the harbor plans"))).toBeNull();
  });

  test("accepts valid JSONL and rejects cases whose answer cannot be in the roster", () => {
    const fresh: RoutingCase = { kind: "new", message: "Plan the greenhouse", expected: null, sessions };
    expect(parseRoutingCases(`${JSON.stringify(one("Plan the orchard"))}\n${JSON.stringify(fresh)}\n`)).toEqual([one("Plan the orchard"), fresh]);
    expect(() => parseRoutingCases(JSON.stringify(one("Plan the orchard", "missing")))).toThrow();
    expect(() => parseRoutingCases(JSON.stringify({ ...fresh, expected: "s-orchard" }))).toThrow();
    expect(() => parseRoutingCases(JSON.stringify({ ...one("Plan the orchard"), sessions: [sessions[0], sessions[0]] }))).toThrow();
  });

  test("counts cached input from Claude's print output and accepts missing usage", () => {
    expect(parseClaudeReply(JSON.stringify({ result: "{}", usage: { input_tokens: 11, cache_creation_input_tokens: 13, cache_read_input_tokens: 17, output_tokens: 7 }, total_cost_usd: 0.04 })))
      .toEqual({ text: "{}", usage: { input: 41, output: 7, usd: 0.04 } });
    expect(parseClaudeReply('{"result":"{}"}')).toEqual({ text: "{}", usage: null });
    expect(() => parseClaudeReply('{"is_error":true,"result":"failure"}')).toThrow();
  });

  test("a run stops with what it has when its first ten calls are slow or its minutes run out", async () => {
    const run = async (perCall: number, maxMinutes: number) => {
      let clock = 0;
      const call: RoutingModel = async () => { clock += perCall; return { text: reply("s-orchard", false, 1), usage: null }; };
      const report = await evaluateRouting(Array.from({ length: 30 }, () => one("Plan the orchard")), { model: "sonnet", effort: "medium", limit: 30, maxMinutes, call, now: () => clock });
      return [report.attempted, report.continue.exact, report.stopped];
    };
    expect(await run(45_001, 60)).toEqual([10, 10, "slow"]);
    expect(await run(40_000, 10)).toEqual([15, 15, "time"]);
    expect(await run(1_000, 10)).toEqual([30, 30, null]);
  });

  test("keeps completed results when the model stops answering", async () => {
    let called = 0;
    const call: RoutingModel = async () => {
      if (++called === 2) throw new Error("unavailable");
      return { text: reply(null, true, 0.4), usage };
    };
    const report = await evaluateRouting([one("Plan the orchard"), one("Plan the orchard")], { model: "sonnet", effort: "medium", limit: 2, maxMinutes: 20, call });
    expect({ attempted: report.attempted, asked: report.continue.asked, accuracy: report.accuracy.exact, modelFailed: report.modelFailed, total: report.usage.total })
      .toEqual({ attempted: 1, asked: 1, accuracy: null, modelFailed: true, total: 120 });
  });

  test("the command runs 20 cases for at most 20 minutes unless told otherwise, and refuses missing or invalid values", () => {
    expect(parseRoutingArgs(["--cases", "cases.jsonl", "--json"]))
      .toEqual({ cases: "cases.jsonl", model: "sonnet", effort: "medium", limit: 20, maxMinutes: 20, json: true });
    expect(parseRoutingArgs(["--cases", "cases.jsonl", "--limit", "3", "--max-minutes", "5", "--effort", "low"]))
      .toEqual({ cases: "cases.jsonl", model: "sonnet", effort: "low", limit: 3, maxMinutes: 5, json: false });
    expect("error" in parseRoutingArgs(["--cases", "cases.jsonl", "--limit", "0"])).toBe(true);
    expect("error" in parseRoutingArgs(["--cases", "cases.jsonl", "--effort", "fast"])).toBe(true);
    expect("error" in parseRoutingArgs([])).toBe(true);
  });

  test("a details file that can't be written stops the run before any call, and one that fails later still prints the summary", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-routing-details-test-"));
    try {
      const casesPath = join(root, "cases.jsonl");
      writeFileSync(casesPath, `${JSON.stringify(one("Plan the orchard"))}\n`);
      const taken = join(root, "taken.json");
      writeFileSync(taken, "keep");
      mkdirSync(join(root, "repo", ".git"), { recursive: true });
      let calls = 0;
      const call: RoutingModel = async () => { calls++; return { text: reply("s-orchard", false, 0.9), usage }; };
      for (const details of [join(root, "missing", "details.json"), taken, join(root, "repo", "details.json")]) {
        expect(await runRoutingCli(["--cases", casesPath, "--details", details], { call, log: () => {}, error: () => {} })).toBe(1);
      }
      expect({ calls, taken: readFileSync(taken, "utf8") }).toEqual({ calls: 0, taken: "keep" });

      // The model's call makes the file appear, so the write at the end fails.
      const late = join(root, "late.json");
      const logged: string[] = [];
      const racing: RoutingModel = async (input) => { writeFileSync(late, "first"); return call(input); };
      expect(await runRoutingCli(["--cases", casesPath, "--json", "--details", late], { call: racing, log: (text) => logged.push(text), error: () => {} })).toBe(1);
      expect({ exact: JSON.parse(logged[0]!).continue.exact, late: readFileSync(late, "utf8") }).toEqual({ exact: 1, late: "first" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("the CLI gives claude only the login's environment, the case on stdin and no tools, then removes its folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "conch-routing-test-"));
    try {
      const bin = join(root, "bin");
      const temp = join(root, "temp");
      mkdirSync(bin);
      mkdirSync(temp);
      const casesPath = join(root, "cases.jsonl");
      const detailsPath = join(root, "details.json");
      writeFileSync(casesPath, `${JSON.stringify(one("Plan the orchard"))}\n`);
      const answer = JSON.stringify({ result: reply("s-orchard", false, 0.96), usage: { input_tokens: 20, output_tokens: 5 }, total_cost_usd: 0.002 });
      const fakeClaude = join(bin, "claude");
      // It records what it was given in HOME, which the run passes on, and answers.
      writeFileSync(fakeClaude, `#!${process.execPath}
const stdin = await Bun.stdin.text();
require("node:fs").writeFileSync(process.env.HOME + "/record.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin }));
process.stdout.write(${JSON.stringify(answer)});
`);
      chmodSync(fakeClaude, 0o755);
      const login = {
        PATH: `${bin}:${process.env.PATH}`, HOME: root, USER: "fixture-user", LANG: "en_US.UTF-8", LC_CTYPE: "UTF-8", TERM: "xterm-256color",
        TMPDIR: temp, CLAUDE_CONFIG_DIR: join(root, "signed-in-profile"),
      };
      const isolation = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("CONCH_")));
      const proc = Bun.spawn([process.execPath, "src/cli.ts", "evals", "routing", "--cases", casesPath, "--json", "--details", detailsPath], {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...isolation, ...login, CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_ENV_FILE: join(root, "env"), CONCH_SESSION_ID: "fixture",
          TMUX: "/tmp/tmux-fixture,1,0", TMUX_PANE: "%1", TERM_SESSION_ID: "fixture", FIXTURE_SECRET: "x",
        },
        stdout: "pipe", stderr: "pipe",
      });
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();
      expect({ code: await proc.exited, stderr }).toEqual({ code: 0, stderr: "" });
      const record = JSON.parse(readFileSync(join(root, "record.json"), "utf8")) as { argv: string[]; env: Record<string, string>; cwd: string; stdin: string };
      expect(record.env).toEqual(login);
      expect({
        tools: record.argv[record.argv.indexOf("--tools") + 1],
        allowed: record.argv.some((arg) => /^--allowed-?tools$/i.test(arg)),
        private: record.argv.some((arg) => arg.includes("Plan the orchard") || arg.includes("Orchard planning")),
        stdin: record.stdin.includes(JSON.stringify("Plan the orchard")) && record.stdin.includes("Orchard planning"),
        leftInTemp: readdirSync(temp),
      }).toEqual({ tools: "", allowed: false, private: false, stdin: true, leftInTemp: [] });
      const summary = JSON.parse(stdout) as { continue: { exact: number }; usage: { total: number }; results?: unknown };
      expect({ exact: summary.continue.exact, tokens: summary.usage.total, results: summary.results, mode: statSync(detailsPath).mode & 0o777, route: JSON.parse(readFileSync(detailsPath, "utf8"))[0].route })
        .toEqual({ exact: 1, tokens: 25, results: undefined, mode: 0o600, route: "s-orchard" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
