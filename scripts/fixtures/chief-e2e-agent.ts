/** A tiny Claude-shaped process for chief-e2e.ts. It has no provider account and never leaves the sandbox. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.300 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, email: "sandbox@example.test" })); process.exit(0); }

const root = process.env.CHIEF_E2E_ROOT!;
const bun = process.env.CHIEF_E2E_BUN!;
const cli = process.env.CHIEF_E2E_CLI!;
const claude = process.env.CLAUDE_CONFIG_DIR!;
const resumeAt = args.indexOf("--resume");
const requested = resumeAt >= 0 ? args[resumeAt + 1] : undefined;
const id = requested && /^[a-f0-9-]{36}$/i.test(requested) && !args.includes("--fork-session") ? requested : crypto.randomUUID();
const cwd = process.cwd();
const project = cwd.replace(/[^a-zA-Z0-9]/g, "-");
const transcript = join(claude, "projects", project, `${id}.jsonl`);
const registry = join(claude, "sessions", `${process.pid}.json`);
const control = join(root, "control", id);
const received = join(root, "received", `${id}.jsonl`);
for (const dir of [join(claude, "sessions"), join(claude, "projects", project), control, join(root, "received")]) mkdirSync(dir, { recursive: true });
if (!existsSync(transcript)) writeFileSync(transcript, "");
writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId: id, cwd, startedAt: Date.now(), kind: "interactive", entrypoint: "cli", status: "idle", name: `sandbox-${id.slice(0, 8)}` }));
writeFileSync(join(control, "ready"), JSON.stringify({ id, pid: process.pid, cwd }));

async function run(argv: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([bun, cli, ...argv], { cwd, env: process.env, stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined && child.stdin && typeof child.stdin !== "number") { child.stdin.write(input); child.stdin.end(); }
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

const hook = (event: string, prompt?: string) => run(["hook"], JSON.stringify({
  hook_event_name: event, session_id: id, cwd, transcript_path: transcript, ...(prompt !== undefined ? { prompt } : {}),
}));

// What Claude Code does with a launch's own files, as conch launches the chief with them (chief-session.ts
// `chiefLaunchArgs`): it starts the MCP servers `--mcp-config` names, each a child of this process, and runs the
// SessionStart hooks `--settings` names. Nothing here is sent by the driver: only what conch put on the command line.
const flag = (name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const servers: Array<ReturnType<typeof Bun.spawn>> = [];
const mcpConfig = flag("--mcp-config");
if (mcpConfig) {
  const config = JSON.parse(readFileSync(mcpConfig, "utf8")) as { mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }> };
  for (const server of Object.values(config.mcpServers ?? {})) {
    if (!server.command) continue;
    servers.push(Bun.spawn([server.command, ...(server.args ?? [])], { cwd, env: { ...process.env, ...(server.env ?? {}) }, stdin: "pipe", stdout: "ignore", stderr: "ignore" }));
  }
}
const settings = flag("--settings");
if (settings) {
  const hooks = (JSON.parse(readFileSync(settings, "utf8")) as { hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string }> }>> }).hooks ?? {};
  for (const one of (hooks.SessionStart ?? []).flatMap((entry) => entry.hooks ?? [])) {
    if (one.type !== "command" || !one.command) continue;
    const started = Bun.spawn(["/bin/sh", "-c", one.command], { cwd, env: process.env, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    started.stdin.write(JSON.stringify({ hook_event_name: "SessionStart", session_id: id, cwd, transcript_path: transcript, source: requested ? "resume" : "startup" }));
    started.stdin.end();
  }
}

let turns = Promise.resolve();
/** A line the driver asked the next reply to end with (a `conch:review` deliverable), after the run's mark. */
let nextReply: string | undefined;
function take(text: string): void {
  if (!text) return;
  appendFileSync(received, JSON.stringify(text) + "\n");
  // A Claude Code typed-prompt record, written before its hook fires. Each submission has its own evidence id.
  appendFileSync(transcript, JSON.stringify({ type: "user", uuid: crypto.randomUUID(), timestamp: new Date().toISOString(),
    sessionId: id, cwd, promptSource: "typed", origin: { kind: "human" }, entrypoint: "cli", userType: "external",
    message: { role: "user", content: text } }) + "\n");
  const reply = nextReply === undefined ? `${process.env.CHIEF_E2E_MARK} done.` : `${process.env.CHIEF_E2E_MARK} done.\n\n${nextReply}`;
  nextReply = undefined;
  turns = turns.then(async () => {
    await hook("UserPromptSubmit", text);
    // The run's mark leads the reply, so a Stop hook's trace line (its head) says which run it came from.
    appendFileSync(transcript, JSON.stringify({ type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date().toISOString(),
      sessionId: id, message: { role: "assistant", content: [{ type: "text", text: reply }], stop_reason: "end_turn" } }) + "\n");
    await hook("Stop");
  });
}

/** One request on the daemon's socket from this process itself: the peer the daemon proves is this session's. */
function askDaemon(body: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = connect(process.env.CONCH_SOCKET!);
    let data = "";
    const timer = setTimeout(() => { client.destroy(); reject(new Error("socket timed out")); }, 30_000);
    client.on("connect", () => client.write(JSON.stringify(body) + "\n"));
    client.on("data", (part) => {
      data += part.toString();
      if (!data.includes("\n")) return;
      clearTimeout(timer); client.destroy(); resolve(data.split("\n")[0]!);
    });
    client.on("error", (error) => { clearTimeout(timer); reject(error); });
  });
}

// tmux bracketed paste preserves newlines and trailing spaces; only the subsequent Return submits the prompt.
process.stdin.setRawMode?.(true);
process.stdout.write("\x1b[?2004h");
let input = "";
let text = "";
let pasting = false;
let endKeys = 0;
const open = "\x1b[200~";
const close = "\x1b[201~";
// A long paste arrives in chunks that can split a character: decoded as a stream, its bytes come through whole.
const decoder = new TextDecoder();
// Claude Code's input box, drawn as its screen has it (agent-adapter.ts `claudeInputBoxText`), so conch can tell an empty
// box from a draft before it types a notice into the chief.
function draw(): void {
  process.stdout.write(`\x1b[2J\x1b[H────────────\r\n❯ ${text.replace(/[\r\n\t]/g, " ").slice(0, 60)}\r\n────────────`);
}
draw();
process.stdin.on("data", (chunk: Buffer) => {
  input += decoder.decode(chunk, { stream: true });
  while (input.length) {
    if (pasting) {
      const at = input.indexOf(close);
      if (at < 0) {
        const n = Math.max(0, input.length - close.length + 1);
        text += input.slice(0, n); input = input.slice(n); break;
      }
      text += input.slice(0, at); input = input.slice(at + close.length); pasting = false;
    } else if (input.startsWith(open)) {
      input = input.slice(open.length); pasting = true;
    } else if (open.startsWith(input)) break;
    else {
      const char = input[0]!; input = input.slice(1);
      if (char === "\r" || char === "\n") { const submitted = text; text = ""; take(submitted); }
      else if (char === "\x04") { if (++endKeys >= 2) process.exit(0); }
      else text += char;
    }
  }
  draw();
});

// A test can ask this process to launch a real conch CLI child. The socket peer and process walk therefore see the
// same ancestry they would see for a command run by Claude; the driver never supplies an identity to the CLI.
setInterval(() => {
  for (const file of readdirSync(control).filter((name) => name.endsWith(".request"))) {
    const path = join(control, file);
    let request: { argv?: string[]; claim?: string; socket?: unknown; nextReply?: string };
    try { request = JSON.parse(readFileSync(path, "utf8")); rmSync(path); } catch { continue; }
    void (async () => {
      try {
        if (request.nextReply !== undefined) nextReply = request.nextReply;
        const result = request.socket !== undefined ? { code: 0, stdout: await askDaemon(request.socket), stderr: "" }
          : request.nextReply !== undefined ? { code: 0, stdout: "", stderr: "" }
          : request.claim !== undefined ? await hook("UserPromptSubmit", request.claim) : await run(request.argv ?? []);
        writeFileSync(join(control, `${file}.result`), JSON.stringify(result));
      } catch (error) {
        writeFileSync(join(control, `${file}.result`), JSON.stringify({ code: -1, stdout: "", stderr: String(error) }));
      }
    })();
  }
}, 50);

process.on("exit", () => {
  for (const server of servers) { try { server.kill(); } catch {} }
  if (existsSync(registry)) rmSync(registry, { force: true });
});
// Stopped by conch's close or the driver's cleanup: as Claude Code does, its servers go with it.
for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));
