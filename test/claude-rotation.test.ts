import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addingDirectory, cancelAddingAccount, describeSwapEvent, finishAddingAccount, profileKeychainService, removeFromRotation,
  RotationSupervisor, rotationEnvironment, startAddingAccount, swapExecutable, switchRotation, switcherCommand,
} from "../src/claude-rotation.ts";
import type { ClaudeWebLogin } from "../src/claude-web-login.ts";
import { accountRequestError } from "../src/claude-accounts.ts";

// 2026-10-09: the user wants one account that rotates to the next Max account, by logging out and in, when one hits
// its limit. claude-swap switches; conch installs it, adds accounts, runs its switcher and reports it.
const SWITCH = JSON.stringify({ schemaVersion: 1, event: "switch", ts: "2026-10-09T10:00:00Z", trigger: "proactive",
  from: { number: 1, email: "alex@acme.dev" }, to: { number: 2, email: "sam@acme.dev" }, warnings: [], dryRun: false });

describe("finding and running claude-swap", () => {
  test("on PATH, or where `uv tool install` puts it", () => {
    expect(swapExecutable(() => "/opt/bin/cswap", "/Users/alex")).toBe("/opt/bin/cswap");
    const home = mkdtempSync(join(tmpdir(), "home-"));
    expect(swapExecutable(() => null, home)).toBeUndefined();
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(join(home, ".local", "bin", "cswap"), "");
    expect(swapExecutable(() => null, home)).toBe(join(home, ".local", "bin", "cswap"));
  });

  test("it works on the Default profile alone, never one named by CLAUDE_CONFIG_DIR or an API key", () => {
    const env = rotationEnvironment({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/x", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t" });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  test("the account actions the app sends", () => {
    for (const action of ["rotation-status", "rotation-install", "rotation-add", "rotation-add-account"]) {
      expect(accountRequestError({ kind: "claude-accounts", action })).toBeUndefined();
      expect(accountRequestError({ kind: "codex-accounts", action })).toBe("Unknown account action");
    }
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-switch", slot: 2 })).toBeUndefined();
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-remove" })).toBe("Choose an account");
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-switch", slot: "2" })).toBe("Invalid account number");
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-switch", slot: 0 })).toBe("Invalid account number");
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-finish-add" })).toBe("Choose an account");
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-finish-add", id: "add-1" })).toBeUndefined();
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-add-account", email: "sam@acme.dev" })).toBeUndefined();
    expect(accountRequestError({ kind: "claude-accounts", action: "rotation-add-account", email: "not an email" })).toBe("Invalid email");
  });
});

describe("what conch says about the switcher", () => {
  test("the switcher is run with the threshold the setting holds", () => {
    expect(switcherCommand("/opt/bin/cswap", 95)).toEqual(["/opt/bin/cswap", "auto", "--json", "--threshold", "95"]);
  });

  test("a switch, by who it left and who it went to", () => {
    expect(describeSwapEvent(SWITCH)).toBe("switched Claude from alex@acme.dev (near its limit) to sam@acme.dev");
    expect(describeSwapEvent(SWITCH.replace('"proactive"', '"at-limit"'))).toContain("(at its limit)");
    expect(describeSwapEvent(SWITCH.replace('"dryRun":false', '"dryRun":true'))).toBeUndefined();
  });

  // claude-swap 1.3 to 1.5 (evaluated 2026-12-08): it also leaves an account that is rate-limited but whose usage it can't
  // read, and otherwise stays on it when no other account has a recent reading with room, every tick.
  test("claude-swap 1.5's own: a switch away from an account it can't read, and staying on one with nowhere verified to go", () => {
    expect(describeSwapEvent(JSON.stringify({
      schemaVersion: 1, event: "switch", ts: "2026-12-08T23:00:00Z", trigger: "active-stale",
      from: { number: 1, email: "harbor@example.test" }, to: { number: 3, email: "quay@example.test" }, warnings: [], dryRun: false,
    }))).toBe("switched Claude from harbor@example.test (its usage couldn't be read) to quay@example.test");
    const staying = { schemaVersion: 1, event: "no-switch", ts: "2026-12-08T23:00:00Z", reason: "no-verified-target", detail: "7d unread; staying" };
    expect(describeSwapEvent(JSON.stringify(staying))).toBe(
      "claude-swap can't read the usage of the account in use and stays on it: no other account has a recent reading with room");
    for (const reason of ["active-usage-stale", "active-usage-refreshed", "already-consuming-priority"]) {
      expect(describeSwapEvent(JSON.stringify({ ...staying, reason }))).toBeUndefined();
    }
  });

  test("everything exhausted and a dead sign-in are said; polls, sleeps and passing errors aren't", () => {
    expect(describeSwapEvent(JSON.stringify({ event: "all-exhausted" }))).toContain("every Claude account in the rotation is at its limit");
    expect(describeSwapEvent(JSON.stringify({ event: "account-quarantined", number: 2, email: "sam@acme.dev" }))).toContain("sam@acme.dev left the rotation");
    for (const quiet of [{ event: "poll" }, { event: "sleep" }, { event: "no-switch" }, { event: "error", transient: true, message: "x" }]) {
      expect(describeSwapEvent(JSON.stringify(quiet))).toBeUndefined();
    }
    expect(describeSwapEvent("not json")).toBeUndefined();
  });

  // 2026-11-12: the switcher sat on an account that had run out for eight minutes, saying "no-viable-target" every tick
  // to no one. The one account with room had a `cswap run` session on it, which it skips.
  test("a switcher with nowhere to go says so, once, until it switches or half an hour has passed", () => {
    const stuck = JSON.stringify({ schemaVersion: 1, event: "no-switch", ts: "2026-11-12T00:46:00Z", reason: "no-viable-target" });
    expect(describeSwapEvent(stuck)).toContain("has nowhere to go");
    expect(describeSwapEvent(stuck)).toContain("`cswap run` session");
    expect(describeSwapEvent(JSON.stringify({ event: "no-switch", reason: "below-threshold" }))).toBeUndefined();
    const said: string[] = [];
    const switched: Array<[number | undefined, number | undefined]> = [];
    const supervisor = new RotationSupervisor((line) => said.push(line), () => undefined, (to, from) => switched.push([to, from]));
    const at = Date.parse("2026-11-12T00:46:00Z");
    for (let tick = 0; tick < 5; tick++) supervisor.heard(stuck, at + tick * 60_000);
    expect(said).toHaveLength(1);
    supervisor.heard(stuck, at + 31 * 60_000);
    expect(said).toHaveLength(2);
    supervisor.heard(SWITCH, at + 32 * 60_000);
    expect(switched).toEqual([[2, 1]]);
    supervisor.heard(stuck, at + 33 * 60_000);
    expect(said).toHaveLength(4);
    supervisor.heard(SWITCH.replace('"dryRun":false', '"dryRun":true'), at + 34 * 60_000);
    expect(switched).toHaveLength(1);
  });

  test("the supervisor runs `cswap auto --json` while on, reports its switches, and stops when off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cswap-"));
    const cswap = join(dir, "cswap");
    writeFileSync(cswap, `#!/bin/sh\n[ "$1 $2" = "auto --json" ] || exit 9\necho '${SWITCH}'\nsleep 30\n`);
    chmodSync(cswap, 0o755);
    const said: string[] = [];
    const supervisor = new RotationSupervisor((line) => said.push(line), () => cswap);
    supervisor.set(true);
    // A shell started under a loaded gate can take seconds to print.
    for (let i = 0; i < 300 && !said.length; i++) await Bun.sleep(50);
    expect(supervisor.running).toBe(true);
    expect(said).toEqual(["switched Claude from alex@acme.dev (near its limit) to sam@acme.dev"]);
    supervisor.set(false);
    expect(supervisor.running).toBe(false);
  }, 20_000);

  test("on, with claude-swap missing, says so rather than failing quietly", () => {
    const said: string[] = [];
    new RotationSupervisor((line) => said.push(line), () => undefined).set(true);
    expect(said).toEqual(["account rotation is on, but claude-swap isn't installed"]);
  });
});

/** A cswap that records its arguments, CLAUDE_CONFIG_DIR and what it was given on stdin. */
function fakeSwap(): { cswap: string; calls: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), "cswap-"));
  const cswap = join(dir, "cswap");
  const record = join(dir, "calls");
  writeFileSync(cswap, `#!/bin/sh\nread -r answer || answer=-\nprintf '%s|%s|%s\\n' "$*" "\${CLAUDE_CONFIG_DIR:-default}" "$answer" >> '${record}'\n`);
  chmodSync(cswap, 0o755);
  return { cswap, calls: () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n") : [] };
}

/** Claude's sign-in, faked: `finish(0)` writes who signed in to the folder, as Claude does, and exits. */
function fakeSignIn(email = "sam@acme.dev") {
  let account: { configDir: string } | undefined;
  let exit!: (code: number) => void;
  let options: { email?: string } | undefined;
  const done = new Promise<number>((resolve) => { exit = resolve; });
  const login: ClaudeWebLogin = { url: "https://claude.com/cai/oauth/authorize?x=1", done, cancel: () => exit(143) };
  return {
    start: (async (given: { configDir: string }, opts?: { email?: string }) => { account = given; options = opts; return login; }) as never,
    folder: () => account!.configDir,
    options: () => options,
    finish(code: number) {
      if (code === 0) writeFileSync(join(account!.configDir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email } }));
      exit(code);
    },
  };
}

describe("Claude accounts are claude-swap's list, added by signing in in the app", () => {
  // 2026-10-11: the user asked for the account store to live in the app and correct itself, rather than read only the
  // account he is signed in to on the device.
  test("adding signs in in a folder of its own, puts that account in the list, then leaves no copy behind", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const { cswap, calls } = fakeSwap();
    const signIn = fakeSignIn();
    const forgotten: string[] = [];
    let resynced = 0;
    const said: string[] = [];
    const started = await startAddingAccount({ home, cswap, start: signIn.start, forget: async (service) => { forgotten.push(service); },
      resync: async () => { resynced += 1; }, report: (line) => said.push(line) });
    expect(started?.url).toBe("https://claude.com/cai/oauth/authorize?x=1");
    const folder = signIn.folder();
    expect(folder).toBe(addingDirectory(started!.id, home));
    expect(folder.endsWith(join("claude-sign-ins", started!.id))).toBe(true);
    // Nothing touches the login your sessions use: claude-swap reads the new folder.
    signIn.finish(0);
    const result = await finishAddingAccount(started!.id, 5_000);
    expect(result).toMatchObject({ ok: true, email: "sam@acme.dev" });
    expect(calls()).toEqual([`add|${folder}|-`]);
    expect(forgotten).toEqual([profileKeychainService(folder)]);
    expect(existsSync(folder)).toBe(false);
    expect(resynced).toBe(1);
    expect(said).toEqual(["added sam@acme.dev to the Claude accounts"]);
  });

  test("closing the sign-in adds nothing and clears its folder", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const { cswap, calls } = fakeSwap();
    const signIn = fakeSignIn();
    const started = await startAddingAccount({ home, cswap, start: signIn.start, forget: async () => {}, resync: async () => {} });
    expect(cancelAddingAccount(started!.id)).toBe(true);
    expect(await finishAddingAccount(started!.id, 5_000)).toMatchObject({ ok: false });
    expect(calls()).toEqual([]);
    expect(existsSync(signIn.folder())).toBe(false);
  });

  test("signing an account in again pre-fills its email", async () => {
    const signIn = fakeSignIn();
    const started = await startAddingAccount({ home: mkdtempSync(join(tmpdir(), "home-")), email: "sam@acme.dev", start: signIn.start });
    expect(signIn.options()?.email).toBe("sam@acme.dev");
    cancelAddingAccount(started!.id);
  });

  test("a sign-in that never started leaves nothing behind", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    let folder = "";
    expect(await startAddingAccount({ home, start: (async (account: { configDir: string }) => { folder = account.configDir; return null; }) as never })).toBeNull();
    expect(folder).not.toBe("");
    expect(existsSync(folder)).toBe(false);
  });

  test("use now and remove go to claude-swap by number, on Default, and remove answers its question", async () => {
    const { cswap, calls } = fakeSwap();
    expect((await switchRotation(2, cswap)).ok).toBe(true);
    expect((await removeFromRotation(3, cswap)).ok).toBe(true);
    expect(calls()).toEqual(["switch 2|default|-", "remove 3|default|y"]);
  });

  test("a profile's Keychain item is named as Claude Code names it", () => {
    expect(profileKeychainService("/Users/alex/.config/conch/claude-sign-ins/add-1")).toBe("Claude Code-credentials-243abee3");
  });
});
