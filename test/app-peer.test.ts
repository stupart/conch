import { afterEach, expect, test } from "bun:test";
import { waitFor } from "./wait-for.ts";
import { chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_TEAM_SETTING, APP_UPDATED, AppPeers, appRequirement, appSigningTeams, CONCH_APP_TEAM, codesignProbe, conchAppOf,
  type ConchApp, type SignatureProbe, type SignatureVerdict,
} from "../src/app-peer.ts";
import type { ProcessIdentityProbe } from "../src/process-identity.ts";
import { PEER_CHANGED, type ConnectionPeer, type ProcessImageProbe } from "../src/socket-ownership.ts";

// 2026-12-02 security reviews: only conch's own Mac app speaks for the user, known by its process's code signature.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function bundle() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conch-app-peer-")));
  roots.push(root);
  const app = join(root, "conch.app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"), "<plist><dict><key>CFBundleExecutable</key>\n\t<string>conch-mac</string></dict></plist>");
  writeFileSync(join(app, "Contents", "MacOS", "conch-mac"), "");
  mkdirSync(join(root, "elsewhere"));
  writeFileSync(join(root, "elsewhere", "conch-mac"), "");
  return { root, app, main: join(app, "Contents", "MacOS", "conch-mac"), sameName: join(root, "elsewhere", "conch-mac") };
}

const running = (executable: string): ProcessIdentityProbe => (pid) => ({ pid, birth: "1.000000", birthTimeMs: 1_000, executable, ttyDevice: null });
const signed: SignatureProbe = async () => ({ ok: true });
const unsigned: SignatureProbe = async () => ({ ok: false, why: "code object is not signed at all", settled: true });
/** A connection's peer as the kernel had it when it connected, and a probe saying it runs the same now. */
const on = (pid: number, version = 1): ConnectionPeer => ({ pid, version, image: "e2c0" });
const unchanged: ProcessImageProbe = () => ({ version: 1, image: "e2c0" });
const peers = (app: ConchApp | undefined, identify: ProcessIdentityProbe, signature: SignatureProbe, image = unchanged) =>
  new AppPeers({ app: async () => app, identify, signature, image });

test("the app is the bundle's main binary signed as conch's: not the same name elsewhere, nor the right binary unsigned", async () => {
  const b = bundle();
  const app = await conchAppOf({ CONCH_APP_BUNDLE: b.app }, "/opt/homebrew/bin/bun", 4321);
  expect(app).toEqual({ executable: b.main });
  expect(await peers(app, running(b.main), signed).isApp(on(77))).toBe(true);
  expect(await peers(app, running(b.sameName), signed).isApp(on(77))).toBe(false);
  expect(await peers(app, () => null, signed).isApp(on(77))).toBe(false);
  expect(await peers(app, running(b.main), unsigned).isApp(on(77))).toBe(false);
  expect(await peers(app, running(b.main), unsigned).refusal(on(77))).toEqual(expect.any(String));
  expect(await peers(app, running(b.main), signed).refusal(on(77))).toBeUndefined();
  expect(await peers(app, running(b.main), signed).refusal(null)).toEqual(expect.any(String));
  // The bundled daemon runs for the app it is inside.
  expect(await conchAppOf({}, join(b.app, "Contents", "Helpers", "conch-daemon"), 4321)).toEqual({ executable: b.main });
});

test("started by the app, its own parent is the app only when signed as it; a daemon with no app bundle has no app", async () => {
  const b = bundle();
  const app = await conchAppOf({ CONCH_APP_BUNDLE: b.app, CONCH_STARTED_BY: "app" }, "/opt/homebrew/bin/bun", 4321);
  expect(app).toEqual({ executable: b.main, parent: 4321 });
  expect(await peers(app, running("/usr/libexec/anything"), signed).isApp(on(4321))).toBe(true);
  expect(await peers(app, running("/usr/libexec/anything"), unsigned).isApp(on(4321))).toBe(false);
  const none = await conchAppOf({ CONCH_STARTED_BY: "app" }, "/opt/homebrew/bin/bun", 4321, { installedAppPath: b.app, checkoutRoot: b.root, sourceRoot: b.app });
  expect(none).toBeUndefined();
  expect(await peers(none, running(b.main), signed).isApp(on(4321))).toBe(false);
});

test("a process that has exec'd the app since it connected is not the app, signed or not, whenever the exec came", async () => {
  const b = bundle();
  const app = { executable: b.main };
  // It connected running something else, and runs the genuine app now: a new pid version.
  const execd: ProcessImageProbe = () => ({ version: 2, image: "e2c0" });
  expect(await peers(app, running(b.main), signed, execd).isApp(on(77, 1))).toBe(false);
  expect(await peers(app, running(b.main), signed, execd).refusal(on(77, 1))).toBe(PEER_CHANGED);
  // The exec came while codesign was asked about the pid: what it checked isn't what connected.
  let version = 1;
  const during = peers(app, running(b.main), async () => { version = 2; return { ok: true }; }, () => ({ version, image: "e2c0" }));
  expect(await during.isApp(on(77, 1))).toBe(false);
  // The kernel can't say what it runs now: nothing is proven.
  expect(await peers(app, running(b.main), signed, () => null).isApp(on(77))).toBe(false);
});

test("a process's signature is asked once for as long as it runs that program; a new pid version or executable is asked again", async () => {
  const b = bundle();
  let version = 1;
  let image = "e2c0";
  let answer = { ok: false, why: "codesign took more than 2s", settled: false } as Awaited<ReturnType<SignatureProbe>>;
  const app = new AppPeers({ app: async () => ({ executable: b.main }), identify: running(b.main), signature: async () => answer, image: () => ({ version, image }) });
  // A slow codesign is no answer for good: not the app this time, asked again next time.
  expect(await app.isApp(on(77, version))).toBe(false);
  answer = { ok: true };
  expect(await app.isApp(on(77, version))).toBe(true);
  answer = { ok: false, why: "code failed to satisfy specified code requirement(s)", settled: true };
  expect(await app.isApp(on(77, version))).toBe(true);
  image = "f00d";
  expect(await app.isApp({ pid: 77, version, image })).toBe(false);
  image = "e2c0";
  version = 2;
  expect(await app.isApp(on(77, version))).toBe(false);
});

test("an app replaced on disk while it runs is told to reopen, and asked again, not refused for good", async () => {
  const b = bundle();
  let answer: SignatureVerdict = { ok: false, why: "the code on disk does not match what is running", settled: false, updated: true };
  const app = peers({ executable: b.main }, running(b.main), async () => answer);
  expect(await app.refusal(on(77))).toBe(APP_UPDATED);
  answer = { ok: true };
  expect(await app.refusal(on(77))).toBeUndefined();
});

test("codesign says so when a running program's file was replaced under it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conch-replaced-")));
  roots.push(root);
  const program = join(root, "bun");
  copyFileSync(process.execPath, program, constants.COPYFILE_FICLONE);
  const child = Bun.spawn([program, "-e", "setTimeout(() => {}, 20_000)"], { stdout: "ignore", stderr: "ignore" });
  try {
    await waitFor(async () => (await codesignProbe("anchor apple generic")(child.pid)).ok, { everyMs: 50 });
    copyFileSync("/bin/cat", join(root, "next"));
    renameSync(join(root, "next"), program);
    expect(await codesignProbe("anchor apple generic")(child.pid)).toMatchObject({ ok: false, settled: false, updated: true });
  } finally { child.kill(); }
});

test("a terminal or launchd daemon asks about the installed app only for its own checkout", async () => {
  const b = bundle();
  const checkout = join(b.root, "checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  writeFileSync(join(checkout, "src", "cli.ts"), "");
  const alias = join(b.root, "conch");
  symlinkSync(checkout, alias);
  const paths = { installedAppPath: b.app, checkoutRoot: alias, sourceRoot: checkout };
  const plist = join(b.app, "Contents", "Info.plist");
  const declare = (source: string) => writeFileSync(plist, `<plist><dict><key>CFBundleExecutable</key><string>conch-mac</string><key>ConchDaemonSource</key><string>${source}</string></dict></plist>`);
  declare("checkout");
  for (const env of [{}, { CONCH_STARTED_BY: "launchd" }]) {
    expect(await conchAppOf(env, "/opt/homebrew/bin/bun", 4321, paths)).toEqual({ executable: b.main });
  }
  expect(await conchAppOf({}, "/opt/homebrew/bin/bun", 4321, { ...paths, sourceRoot: b.root })).toBeUndefined();
  expect(await conchAppOf({ CONCH_APP_BUNDLE: join(b.root, "missing.app") }, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
  declare("bundled");
  expect(await conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
  writeFileSync(plist, "<plist><dict><!-- <key>ConchDaemonSource</key><string>checkout</string> --><key>ConchDaemonSource</key><string>bundled</string></dict></plist>");
  expect(await conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
  declare("checkout");
  const binary = Bun.spawnSync(["/usr/bin/plutil", "-convert", "binary1", plist], { stdout: "ignore", stderr: "ignore" });
  expect(binary.exitCode).toBe(0);
  expect(await conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toEqual({ executable: b.main });
  rmSync(plist);
  expect(await conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
});

test("the team that signs the app is conch's, and one settings.json names only when it is a team ID", () => {
  const logs: string[] = [];
  expect(appSigningTeams({})).toEqual([CONCH_APP_TEAM]);
  expect(appSigningTeams({ [APP_TEAM_SETTING]: " ABCDE12345 " })).toEqual([CONCH_APP_TEAM, "ABCDE12345"]);
  expect(appSigningTeams({ [APP_TEAM_SETTING]: "ABCDE12345\" or anchor trusted or \"" }, (line) => logs.push(line))).toEqual([CONCH_APP_TEAM]);
  expect(logs.length).toBe(1);
});

test("codesign that refuses the process, or is slow, means it isn't the app", async () => {
  const requirement = appRequirement([CONCH_APP_TEAM]);
  // This test's own process (bun) is not conch's Mac app.
  expect(await codesignProbe(requirement)(process.pid)).toMatchObject({ ok: false, settled: true });
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conch-codesign-")));
  roots.push(root);
  const slow = join(root, "codesign");
  writeFileSync(slow, "#!/bin/sh\nexec sleep 60\n");
  chmodSync(slow, 0o755);
  const started = Date.now();
  expect(await codesignProbe(requirement, 100, slow)(process.pid)).toMatchObject({ ok: false, settled: false });
  // The stand-in runs a minute: answering inside 15 s is not waiting for it, however loaded the Mac.
  expect(Date.now() - started).toBeLessThan(15_000);
});
