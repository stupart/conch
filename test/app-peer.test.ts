import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conchAppOf, isConchApp } from "../src/app-peer.ts";

// 2026-12-02 security review: only conch's own Mac app speaks for the user in a team request, known by its process.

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

const running = (executable: string) => () => ({ pid: 77, birth: "1.000000", birthTimeMs: 1_000, executable, ttyDevice: null });

test("the app is the process running the main binary of the bundle this daemon runs for, never one with the same name elsewhere", () => {
  const b = bundle();
  const app = conchAppOf({ CONCH_APP_BUNDLE: b.app }, "/opt/homebrew/bin/bun", 4321);
  expect(app).toEqual({ executable: b.main });
  expect(isConchApp(77, app, running(b.main))).toBe(true);
  expect(isConchApp(77, app, running(b.sameName))).toBe(false);
  expect(isConchApp(77, app, () => null)).toBe(false);
  // The bundled daemon runs for the app it is inside.
  expect(conchAppOf({}, join(b.app, "Contents", "Helpers", "conch-daemon"), 4321)).toEqual({ executable: b.main });
});

test("started by the app, its own parent is the app; a daemon with no app bundle has no app", () => {
  const b = bundle();
  const app = conchAppOf({ CONCH_APP_BUNDLE: b.app, CONCH_STARTED_BY: "app" }, "/opt/homebrew/bin/bun", 4321);
  expect(app).toEqual({ executable: b.main, parent: 4321 });
  expect(isConchApp(4321, app, () => null)).toBe(true);
  const none = conchAppOf({ CONCH_STARTED_BY: "app" }, "/opt/homebrew/bin/bun", 4321);
  expect(none).toBeUndefined();
  expect(isConchApp(4321, none, running(b.main))).toBe(false);
});

test("a terminal or launchd daemon recognizes the installed app only for its own checkout", () => {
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
    const app = conchAppOf(env, "/opt/homebrew/bin/bun", 4321, paths);
    expect(app).toEqual({ executable: b.main });
    expect(isConchApp(77, app, running(b.main))).toBe(true);
    expect(isConchApp(77, app, running(b.sameName))).toBe(false);
    expect(isConchApp(4321, app, () => null)).toBe(false);
  }
  expect(conchAppOf({}, "/opt/homebrew/bin/bun", 4321, { ...paths, sourceRoot: b.root })).toBeUndefined();
  expect(conchAppOf({ CONCH_APP_BUNDLE: join(b.root, "missing.app") }, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
  declare("bundled");
  expect(conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
  writeFileSync(plist, "<plist><dict><!-- <key>ConchDaemonSource</key><string>checkout</string> --><key>ConchDaemonSource</key><string>bundled</string></dict></plist>");
  expect(conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
  declare("checkout");
  const binary = Bun.spawnSync(["/usr/bin/plutil", "-convert", "binary1", plist], { stdout: "ignore", stderr: "ignore" });
  expect(binary.exitCode).toBe(0);
  expect(conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toEqual({ executable: b.main });
  rmSync(b.main);
  symlinkSync(b.sameName, b.main);
  expect(conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
  rmSync(plist);
  expect(conchAppOf({}, "/opt/homebrew/bin/bun", 4321, paths)).toBeUndefined();
});
