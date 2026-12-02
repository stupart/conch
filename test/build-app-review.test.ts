import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 2026-12-02, review of #660: scripts/build-app.sh installs a signed conch.app, which the daemon trusts as the app, so it
// installs only reviewed code. `--check-only` stops after deciding, so the decision runs here with no Xcode and no build,
// in a scratch checkout of a scratch origin, never this one.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-c", "user.name=conch", "-c", "user.email=conch@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
};

/** A checkout of a scratch origin whose main holds the script, clean and at origin/main. */
function checkout(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conch-build-app-")));
  roots.push(root);
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(root, "clone", "--quiet", origin, work);
  mkdirSync(join(work, "scripts"));
  copyFileSync(join(import.meta.dir, "..", "scripts", "build-app.sh"), join(work, "scripts", "build-app.sh"));
  writeFileSync(join(work, "README.md"), "conch\n");
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "start");
  git(work, "push", "--quiet", "origin", "HEAD:main");
  return work;
}

/** The script's decision, with no terminal on stdin, as an agent's shell has none. */
const decide = (work: string, ...args: string[]) =>
  Bun.spawnSync(["/bin/bash", join(work, "scripts", "build-app.sh"), "--check-only", ...args], { cwd: work, stdin: "ignore", stdout: "pipe", stderr: "pipe" }).exitCode;

test("a clean checkout at origin/main may be installed; a changed tree, a commit not on origin/main, or no origin to ask may not", () => {
  const work = checkout();
  expect(decide(work)).toBe(0);
  writeFileSync(join(work, "README.md"), "conch, changed\n");
  expect(decide(work)).toBe(1);
  git(work, "checkout", "--quiet", "--", "README.md");
  writeFileSync(join(work, "new.ts"), "");
  expect(decide(work)).toBe(1);
  rmSync(join(work, "new.ts"));
  expect(decide(work)).toBe(0);
  git(work, "commit", "--quiet", "--allow-empty", "-m", "ahead");
  expect(decide(work)).toBe(1);
  // --unreviewed is confirmed only at a terminal: with none on stdin, it is refused all the same.
  expect(decide(work, "--unreviewed")).toBe(1);
  git(work, "reset", "--quiet", "--hard", "origin/main");
  expect(decide(work)).toBe(0);
  git(work, "remote", "set-url", "origin", join(work, "..", "nowhere.git"));
  expect(decide(work)).toBe(1);
});
