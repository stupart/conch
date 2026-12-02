import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 2026-12-02, review of #660: scripts/build-app.sh installs a signed conch.app, which the daemon trusts as the app, so it
// installs only reviewed code. `--check-only` stops after deciding, so the decision runs here with no Xcode and no build,
// in a scratch checkout of a scratch origin, never this one.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// Git here reads no user or system config: a hook, a credential helper or an fsmonitor of the Mac's would slow or change
// what the script decides, and the gate runs this file beside everything else.
// Nor does it inherit where another repository is: under a git hook, GIT_DIR and GIT_INDEX_FILE name the repository
// being pushed, and a `git commit` here would land there (it did, 2026-12-02).
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
/** Each test spawns the script a few times, each a dozen processes: generous, for a loaded Mac. */
const SLOW_MS = 30_000;

const git = (cwd: string, ...args: string[]): string => {
  const run = Bun.spawnSync(["git", "-c", "user.name=conch", "-c", "user.email=conch@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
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

/** The script, with no terminal on stdin, as an agent's shell has none. */
const script = (work: string, ...args: string[]) =>
  Bun.spawnSync(["/bin/bash", join(work, "scripts", "build-app.sh"), ...args], { cwd: work, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
/** Its decision. */
const decide = (work: string, ...args: string[]) => script(work, "--check-only", ...args).exitCode;
/** The provenance stamp it printed, the `key=value` lines the build phase writes into Info.plist. */
const stamp = (work: string, ...args: string[]) => Object.fromEntries(script(work, ...args).stdout.toString().split("\n")
  .filter((line) => /^ConchBuild\w+=/.test(line))
  .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

test("a clean checkout at origin/main may be installed; one with a changed or an untracked file may not", () => {
  const work = checkout();
  expect(decide(work)).toBe(0);
  writeFileSync(join(work, "README.md"), "conch, changed\n");
  expect(decide(work)).toBe(1);
  git(work, "checkout", "--quiet", "--", "README.md");
  writeFileSync(join(work, "new.ts"), "");
  expect(decide(work)).toBe(1);
  rmSync(join(work, "new.ts"));
  expect(decide(work)).toBe(0);
}, SLOW_MS);

test("a commit not on origin/main may not be installed, nor --unreviewed with no terminal, nor with no origin to ask", () => {
  const work = checkout();
  git(work, "commit", "--quiet", "--allow-empty", "-m", "ahead");
  expect(decide(work)).toBe(1);
  // --unreviewed is confirmed only at a terminal: with none on stdin, it is refused all the same.
  expect(decide(work, "--unreviewed")).toBe(1);
  git(work, "reset", "--quiet", "--hard", "origin/main");
  expect(decide(work)).toBe(0);
  git(work, "remote", "set-url", "origin", join(work, "..", "nowhere.git"));
  expect(decide(work)).toBe(1);
}, SLOW_MS);

test("a reviewed build is stamped with its commit; an unreviewed one also with its branch and the session that started it", () => {
  const work = checkout();
  const head = git(work, "rev-parse", "HEAD");
  expect(stamp(work, "--check-only")).toEqual({ ConchBuildReviewed: "true", ConchBuildCommit: head });
  // The unreviewed stamp is reached only past a terminal, so it is printed on its own: no fetch, no check, no build.
  // The session it ran under is asked of the checkout's `conch agent whoami`, here stand-ins: one that never answers is
  // given up on, and the stamp goes on without it.
  git(work, "checkout", "--quiet", "-b", "feat/try");
  mkdirSync(join(work, "src"));
  writeFileSync(join(work, "src", "cli.ts"), "setTimeout(() => {}, 60_000);\n");
  expect(stamp(work, "--print-stamp", "unreviewed")).toEqual({
    ConchBuildReviewed: "false", ConchBuildCommit: head, ConchBuildBranch: "feat/try", ConchBuildStartedBy: "",
  });
  // Under a session conch knows, it names it, as the real one answers.
  writeFileSync(join(work, "src", "cli.ts"), `if (Bun.argv.slice(2).join(" ") === "agent whoami --json") {
  console.log(JSON.stringify({ caller: "verified", session: "s-alpha", label: "Alpha", backend: "claude" }));
}\n`);
  expect(stamp(work, "--print-stamp", "unreviewed").ConchBuildStartedBy).toBe("s-alpha");
}, SLOW_MS);
