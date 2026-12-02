import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
