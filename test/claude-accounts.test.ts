import { afterEach, beforeEach, expect, test } from "bun:test";
import { waitFor } from "./wait-for.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addClaudeAccount, accountStorePath, claudeAccountEnvironment, claudeProfileIdentity, decodeClaudeAuth, readClaudeAccountStatus, readClaudeAccounts, removeClaudeAccount } from "../src/claude-accounts.ts";
import { accountRegistrySnapshot, accountResumableSessions, assertClaudeAccountIdle, findAccountTranscript, sessionTranscript } from "../src/claude-account-sessions.ts";
import {
  attachTerminalCommand, backgroundSessionCommand, closeSession, launchOnRotatingLogin, restartRequest, startClaudeAccountLogin, startRequestFromArgv,
  terminalSessionCommand,
} from "../src/session-lifecycle.ts";
import { forkRequest } from "../src/session-fork.ts";
import { validateControlResponse, validateRuntimeControlMessage } from "../src/settings.ts";

let root: string;
let oldConfig: string | undefined;
let oldClaude: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "conch-accounts-"));
  oldConfig = process.env.CONCH_CONFIG_DIR;
  oldClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CONCH_CONFIG_DIR = join(root, "conch");
  process.env.CLAUDE_CONFIG_DIR = join(root, "default");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
});
afterEach(() => {
  if (oldConfig === undefined) delete process.env.CONCH_CONFIG_DIR; else process.env.CONCH_CONFIG_DIR = oldConfig;
  if (oldClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldClaude;
  rmSync(root, { recursive: true, force: true });
});

function history(home: string, id: string, text: string) {
  const directory = join(home, "projects", "-work-demo");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "user", cwd: "/work/demo", sessionId: id, message: { role: "user", content: text } }) + "\n");
  return path;
}
function registry(home: string, id: string, pid = 42, status = "idle") {
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", `${pid}.json`), JSON.stringify({ sessionId: id, pid, cwd: "/work/demo", kind: "interactive", entrypoint: "cli", status }));
}

test("profiles persist only metadata, reject duplicates, and removal preserves Claude files", () => {
  const account = addClaudeAccount("Work");
  expect(readClaudeAccounts().map((a) => a.label)).toEqual(["Default", "Work"]);
  expect(statSync(accountStorePath()).mode & 0o777).toBe(0o600);
  expect(Object.keys(JSON.parse(readFileSync(accountStorePath(), "utf8"))[0]).sort()).toEqual(["configDir", "id", "label"]);
  expect(() => addClaudeAccount("work")).toThrow("different account name");
  mkdirSync(account.configDir, { recursive: true });
  const credential = join(account.configDir, ".credentials.json");
  writeFileSync(credential, "do not copy or remove");
  const link = join(root, "linked");
  symlinkSync(account.configDir, link);
  expect(() => addClaudeAccount("Duplicate", link)).toThrow("already registered");
  expect(() => removeClaudeAccount("default")).toThrow("cannot be removed");
  removeClaudeAccount(account.id);
  expect(readFileSync(credential, "utf8")).toBe("do not copy or remove");
  expect(readClaudeAccounts()).toHaveLength(1);
  expect(() => terminalSessionCommand({ backend: "claude", claudeAccountId: account.id })).toThrow("removed");
});

// 2026-12-08: Claude Code 2.1.339 stopped Default's running sessions on "This session belongs to another account" each
// time claude-swap moved the login; claude-swap 1.5's docs give Claude Code's own switch for it.
test("while rotation is on, the Claude sessions conch starts on Default's login start without the account question; no others do", () => {
  delete process.env.CLAUDE_CONFIG_DIR;
  const work = addClaudeAccount("Work", join(root, "work"));
  const off = "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1";
  launchOnRotatingLogin(true);
  try {
    expect(terminalSessionCommand({ backend: "claude", cwd: "/work/demo" })).toBe(`cd -- '/work/demo' && exec env ${off} claude`);
    expect(terminalSessionCommand({ backend: "claude", cwd: "/work/demo", claudeAccountId: "default", resumeSessionId: "abc" }))
      .toBe(`cd -- '/work/demo' && exec env -u CLAUDE_CONFIG_DIR ${off} claude --resume 'abc'`);
    expect(backgroundSessionCommand({ backend: "claude", cwd: "/work/demo" })).toEndWith(` -u CONCH_CLAUDE_SIGN_IN -u CLAUDE_CONFIG_DIR ${off} claude`);
    expect(terminalSessionCommand(restartRequest({ backend: "claude", cwd: "/work/demo", sessionId: "abc" }, []).request))
      .toBe(`cd -- '/work/demo' && exec env ${off} claude --resume 'abc'`);
    expect(terminalSessionCommand(forkRequest({ backend: "claude", cwd: "/work/demo", sessionId: "abc" }, []).request))
      .toBe(`cd -- '/work/demo' && exec env ${off} claude --resume 'abc' --fork-session`);
    // A profile's login never moves; Codex has no such question.
    expect(terminalSessionCommand({ backend: "claude", cwd: "/work/demo", claudeAccountId: work.id })).not.toContain(off);
    expect(terminalSessionCommand({ backend: "codex", cwd: "/work/demo" })).toBe("cd -- '/work/demo' && exec codex --no-daemon");
  } finally {
    launchOnRotatingLogin(false);
  }
  expect(terminalSessionCommand({ backend: "claude", cwd: "/work/demo" })).toBe("cd -- '/work/demo' && exec claude");
});

test("new, resume, attach, stop and restart retain the chosen profile, with quoted terminal arguments", async () => {
  const account = addClaudeAccount("Work", join(root, "work's account"));
  const start = { backend: "claude" as const, cwd: "/work/demo", claudeAccountId: account.id };
  const command = terminalSessionCommand(start);
  expect(command).toContain("-u ANTHROPIC_API_KEY");
  expect(command).toContain("-u CLAUDE_CODE_OAUTH_TOKEN");
  expect(command).toContain("work'\\''s account'");
  expect(command).not.toContain("HOME=");
  expect(terminalSessionCommand({ ...start, resumeSessionId: "abc" })).toBe(command + " --resume 'abc'");
  expect(startRequestFromArgv(["claude", "--account", account.id]).claudeAccountId).toBe(account.id);
  expect(restartRequest({ ...start, sessionId: "abc" }, []).request.claudeAccountId).toBe(account.id);
  expect(attachTerminalCommand("bg-123", "/work/demo", account.id)).toContain("CLAUDE_CONFIG_DIR=");
  let argv: string[] = [];
  await closeSession({ backend: "claude", pid: 0, jobId: "bg-123", claudeAccountId: account.id }, {
    which: () => "/bin/claude", spawn: (args) => { argv = args; return { exited: Promise.resolve(0), cancel() {} }; },
  });
  expect(argv).toContain(`CLAUDE_CONFIG_DIR=${account.configDir}`);
  expect(argv.slice(-3)).toEqual(["/bin/claude", "stop", "bg-123"]);
  expect(terminalSessionCommand({ backend: "claude", cwd: "/work/demo" })).toBe("cd -- '/work/demo' && exec claude");
  expect(terminalSessionCommand({ backend: "claude", claudeAccountId: "default" })).not.toContain("-u ANTHROPIC_API_KEY");
});

test("sign-in opens the official CLI in its isolated profile without reading credentials", async () => {
  const account = addClaudeAccount("Work");
  let command = "";
  await startClaudeAccountLogin(account, {
    which: () => "/bin/claude", isDirectory: () => true,
    spawn: (args) => { command = args.at(-1)!; return { exited: Promise.resolve(0), cancel() {} }; },
  });
  expect(command).toContain(`CLAUDE_CONFIG_DIR='${account.configDir}' claude auth login`);
  expect(command).not.toContain("credentials");
  expect(existsSync(account.configDir)).toBe(false);
});

test("status drops tokens and inherited API credentials, without changing the parent environment", () => {
  const account = addClaudeAccount("Work");
  const status = decodeClaudeAuth(account, JSON.stringify({ loggedIn: true, email: "person@example.com", subscriptionType: "max", accessToken: "secret", refreshToken: "secret" }));
  expect(status).toEqual({ ...account, status: "signed-in", email: "person@example.com", subscription: "max" });
  expect(decodeClaudeAuth(account, "bad json").status).toBe("unavailable");
  expect(decodeClaudeAuth(account, '{"loggedIn":false}').status).toBe("signed-out");
  const oldKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test-only";
  try {
    expect(claudeAccountEnvironment(account.configDir).ANTHROPIC_API_KEY).toBeUndefined();
    expect(claudeAccountEnvironment(account.configDir, false).ANTHROPIC_API_KEY).toBe("test-only");
    expect(process.env.ANTHROPIC_API_KEY).toBe("test-only");
  } finally {
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = oldKey;
  }
});

test("live and resumable sessions keep account identity and ambiguous transcripts never fall through", async () => {
  const work = addClaudeAccount("Work");
  const accounts = readClaudeAccounts();
  const home = accounts[0]!.configDir;
  const id = "11111111-1111-4111-8111-111111111111";
  history(home, id, "Personal task");
  const workPath = history(work.configDir, id, "Work task");
  registry(home, id, 41);
  registry(work.configDir, id, 42);
  const live = await accountRegistrySnapshot(home);
  const claude = live!.infos.filter((s) => s.backend !== "codex");
  expect(claude).toHaveLength(2);
  expect(new Set(claude.map((s) => s.sessionId)).size).toBe(2);
  expect(claude.find((s) => s.claudeAccountId === work.id)?.transcriptPath).toBe(workPath);
  expect(findAccountTranscript(home, id)).toBeUndefined();
  const historyRows = accountResumableSessions({ configDir: join(root, "conch"), codexHome: "" }, accounts).sessions;
  expect(historyRows).toHaveLength(2);
  expect(new Set(historyRows.map((s) => s.claudeAccountId))).toEqual(new Set(["default", work.id]));
  await expect(assertClaudeAccountIdle(work)).rejects.toThrow("live sessions");
  rmSync(join(work.configDir, "sessions"), { recursive: true });
  await expect(assertClaudeAccountIdle(work)).resolves.toBeUndefined();
  mkdirSync(join(work.configDir, "sessions"));
  writeFileSync(join(work.configDir, "sessions", "broken.json"), "{");
  await expect(assertClaudeAccountIdle(work)).rejects.toThrow("Could not check");
});

// 2026-10-05: the first message to a new session on a second account. Its row named the account's own folder, and
// the daemon handed that folder to the account-aware lookup as the DEFAULT one, which read the account list, found
// the folder twice, and threw after the words were typed. The user found only part of his message sent and had to
// send the whole of it again from the terminal.
test("a session's transcript is looked for in its own account's folder, and the look never throws", () => {
  const work = addClaudeAccount("Work");
  const home = readClaudeAccounts()[0]!.configDir;
  const id = "22222222-2222-4222-8222-222222222222";
  // The cause, kept on record: an account's folder is not a default one.
  expect(() => findAccountTranscript(work.configDir, id)).toThrow("Account profiles must have separate directories");
  // A new session has written nothing yet: not found, and no throw.
  expect(sessionTranscript(home, id, { claudeConfigDir: work.configDir })).toBeUndefined();
  const workPath = history(work.configDir, id, "Work task");
  expect(sessionTranscript(home, id, { claudeConfigDir: work.configDir })).toBe(workPath);
  // Only that account's folder: the same id under another account is not this session's.
  const homePath = history(home, id, "Personal task");
  expect(sessionTranscript(home, id, { claudeConfigDir: home })).toBe(homePath);
  expect(sessionTranscript(home, id, { claudeConfigDir: work.configDir })).toBe(workPath);
  // A path the row already knows wins; a row with no account searches every one, ambiguity refused as before.
  expect(sessionTranscript(home, id, { transcriptPath: "/known/path.jsonl", claudeConfigDir: work.configDir })).toBe("/known/path.jsonl");
  expect(sessionTranscript(home, id)).toBeUndefined();
});

// 2026-10-28: the user tapped Allow on a Bash prompt in a session on his Blueprint account, and nothing was pressed. The
// daemon read whether the dialog was up by handing that account's folder to the account-aware registry read as the
// DEFAULT one, 2026-10-05's trap again, and it threw for every Allow and Deny on a second account from 2026-10-11 on.
test("a second account's session is read, dialog and all, from the default folder's snapshot", async () => {
  const work = addClaudeAccount("Work");
  const home = readClaudeAccounts()[0]!.configDir;
  const id = "33333333-3333-4333-8333-333333333333";
  registry(work.configDir, id, 43, "waiting");
  const live = await accountRegistrySnapshot(home);
  expect(live!.infos.find((s) => s.sessionId === id)).toMatchObject({ status: "waiting", claudeAccountId: work.id, claudeConfigDir: work.configDir });
  // The cause, kept on record: an account's folder is not a default one (the daemon's side: permission-request.test.ts).
  await expect(accountRegistrySnapshot(work.configDir)).rejects.toThrow("Account profiles must have separate directories");
});

// 2026-11-06: after a restart, seashell read as two windows, #996 and #1372. The second was the session, resumed in
// Default; the first, the retired profile's entry from the last boot, its pid by then a Terminal tab's login.
test("a profile's leftover entry whose pid is someone else's now is dropped once the conversation runs elsewhere", async () => {
  const old = addClaudeAccount("Old");
  const home = readClaudeAccounts()[0]!.configDir;
  const id = "44444444-4444-4444-8444-444444444444";
  const lstart = (pid: number) => Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).stdout.toString().trim();
  const other = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    const entry = (pid: number, procStart: string) => JSON.stringify({ sessionId: id, pid, procStart, cwd: "/work/demo", kind: "interactive", entrypoint: "cli", status: "idle" });
    mkdirSync(join(home, "sessions"), { recursive: true });
    mkdirSync(join(old.configDir, "sessions"), { recursive: true });
    writeFileSync(join(home, "sessions", `${process.pid}.json`), entry(process.pid, lstart(process.pid)));
    writeFileSync(join(old.configDir, "sessions", `${other.pid}.json`), entry(other.pid, "Mon Oct 26 16:32:49 2026"));
    const rows = (await accountRegistrySnapshot(home))!.infos.filter((s) => s.agentSessionId === id || s.sessionId === id);
    expect(rows).toEqual([expect.objectContaining({ sessionId: id, pid: process.pid, claudeAccountId: "default" })]);
    // With nothing live holding it, the leftover is still read, as a lone dead entry always was.
    rmSync(join(home, "sessions", `${process.pid}.json`));
    expect((await accountRegistrySnapshot(home))!.infos.filter((s) => s.sessionId === id).map((s) => s.pid)).toEqual([other.pid]);
  } finally {
    other.kill();
  }
});

test("wire validation rejects unsafe paths, invalid ids, and accounts on Codex", () => {
  expect(validateRuntimeControlMessage({ kind: "claude-accounts", action: "add", label: "Work", configDir: "relative" }).ok).toBe(false);
  expect(validateRuntimeControlMessage({ kind: "claude-accounts", action: "remove", id: "../../secret" }).ok).toBe(false);
  expect(validateRuntimeControlMessage({ kind: "session-start", backend: "codex", claudeAccountId: "default" }).ok).toBe(false);
  expect(validateRuntimeControlMessage({ kind: "session-start", backend: "claude", claudeAccountId: "default" })).toMatchObject({ ok: true, value: { claudeAccountId: "default" } });
  const parsed = validateControlResponse({ kind: "claude-accounts", accounts: [{ ...readClaudeAccounts()[0], status: "unchecked", token: "never return this" }] });
  expect(parsed.ok).toBe(true);
  expect(JSON.stringify(parsed)).not.toContain("never return this");
});


test("an unset default config stays unset so the existing Keychain login is retained", () => {
  delete process.env.CLAUDE_CONFIG_DIR;
  const command = terminalSessionCommand({ backend: "claude", claudeAccountId: "default", cwd: "/work/demo" });
  expect(command).toBe("cd -- '/work/demo' && exec env -u CLAUDE_CONFIG_DIR claude");
});

/**
 * `claude auth status` refreshes an expired sign-in before it answers, and a refresh uses up the token it was given. Killed
 * partway, or run twice at once, it lost a profile's sign-in: Blueprint's said "Login expired" about once a day (2026-11-02).
 */
test("a status check is never killed, and one profile never has two running at once", async () => {
  const bin = join(root, "status-bin");
  mkdirSync(bin);
  const log = join(root, "status-log");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho start >> "${log}"\nsleep 0.6\necho done >> "${log}"\nprintf '%s' '{"loggedIn":true,"email":"person@example.com"}'\n`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const account = { id: "work", label: "Work", configDir: join(root, "status-profile") };
    const [first, second] = await Promise.all([readClaudeAccountStatus(account), readClaudeAccountStatus(account)]);
    expect(first.status).toBe("signed-in");
    expect(second.email).toBe("person@example.com");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start", "done"]);
    // Too slow for the caller: it hears "unavailable", and the check still finishes and saves what it renewed.
    writeFileSync(log, "");
    expect((await readClaudeAccountStatus(account, false, 100)).status).toBe("unavailable");
    await waitFor(() => readFileSync(log, "utf8").includes("done"));
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start", "done"]);
  } finally {
    process.env.PATH = path;
  }
});

test("who a profile is signed in as comes from Claude Code's own file, with no process and no network", () => {
  const configDir = join(root, "identity-profile");
  mkdirSync(configDir);
  const account = { id: "work", label: "Work", configDir };
  expect(claudeProfileIdentity(account)).toBeUndefined();
  writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "person@example.com", organizationUuid: "org-a", accessToken: "secret" } }));
  expect(claudeProfileIdentity(account)).toEqual({ email: "person@example.com", organizationId: "org-a" });
  writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "bad\nline" } }));
  expect(claudeProfileIdentity(account)).toBeUndefined();
});

