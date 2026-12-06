import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRuntimeControlMessage, gitWorktreeProbe, type RuntimeControlDispatchOptions } from "../src/control-server.ts";
import { terminalSessionCommand } from "../src/session-lifecycle.ts";
import { shellQuote } from "../src/agent-adapter.ts";

/**
 * 2026-12-01: of agents whose `conch agent start --backend codex --folder <worktree>` was refused because Codex
 * didn't trust the worktree, which pushed them into the main checkout, the user said to trust those worktrees. A linked worktree of a
 * checkout Codex already trusts launches trusted, for that launch only; nothing else does.
 */
type Start = Extract<Parameters<typeof applyRuntimeControlMessage>[0], { kind: "session-start" }>;

// Real repositories: git's own answer is what is under test, never a user's config or hooks.
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function git(dir: string, ...args: string[]): void {
  const run = Bun.spawnSync(["git", "-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env: gitEnv, stdout: "ignore", stderr: "pipe" });
  if (!run.success) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
}

let root = "";
let main = "";
let worktree = "";
let untrustedWorktree = "";
let outside = "";
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "conch-worktree-trust-")));
  main = join(root, "main");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "first");
  worktree = join(main, ".worktrees", "fix");
  git(main, "worktree", "add", "-q", worktree, "-b", "fix");
  const other = join(root, "other");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "main");
  git(other, "commit", "-q", "--allow-empty", "-m", "first");
  untrustedWorktree = join(root, "other-fix");
  git(other, "worktree", "add", "-q", untrustedWorktree, "-b", "fix");
  outside = join(root, "plain");
  mkdirSync(outside);
});

/** Codex trusts the main checkout and nothing else. */
function gate() {
  const started: Start[] = [];
  const options = {
    listResumable: () => ({ sessions: [], complete: true }),
    close: () => {},
    report: () => {},
    folderTrusted: (backend: string, cwd: string) => backend === "codex" && cwd === main,
    worktreeProbe: gitWorktreeProbe,
    start: (message: Start) => { started.push(message); },
  } as unknown as RuntimeControlDispatchOptions;
  return { options, started };
}

async function startIn(cwd: string, backend: "codex" | "claude" = "codex") {
  const g = gate();
  const reply = await applyRuntimeControlMessage({ kind: "session-start", backend, cwd }, g.options);
  return { reply, started: g.started };
}

describe("a git worktree of a checkout Codex trusts is trusted for that launch", () => {
  test("a worktree of a trusted repo launches trusted: the launch carries Codex's per-launch trust for the worktree's top-level", async () => {
    const { reply, started } = await startIn(worktree);
    expect(reply).toMatchObject({ kind: "session-started", backend: "codex" });
    expect(started).toEqual([{ kind: "session-start", backend: "codex", cwd: worktree, trustFolder: true, trustedWorktree: worktree }]);
    expect(terminalSessionCommand(started[0]!)).toContain(shellQuote(`projects."${worktree}".trust_level="trusted"`));
    // Claude takes no such answer at launch: it is asked, as before.
    expect((await startIn(worktree, "claude")).reply).toEqual({ kind: "session-needs-trust", backend: "claude", cwd: worktree });
  });

  test("a worktree of an untrusted repo is refused", async () => {
    expect((await startIn(untrustedWorktree)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: untrustedWorktree });
  });

  test("a plain untrusted folder is refused", async () => {
    expect((await startIn(outside)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: outside });
  });

  test("a symlink and a .. path that resolve outside the trusted repo's worktrees are refused", async () => {
    const link = join(worktree, "out");
    symlinkSync(outside, link);
    expect((await startIn(link)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: link });
    const climb = `${worktree}/../../../plain`; // not joined: join would resolve the route itself
    expect((await startIn(climb)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: climb });
  });

  test("a nested path inside a worktree gets that worktree's answer, its top-level trusted", async () => {
    const nested = join(worktree, "src", "deep");
    mkdirSync(nested, { recursive: true });
    const { started } = await startIn(nested);
    expect(started).toEqual([{ kind: "session-start", backend: "codex", cwd: nested, trustFolder: true, trustedWorktree: worktree }]);
    expect(terminalSessionCommand(started[0]!)).toContain(`${shellQuote(`projects."${nested}".trust_level="trusted"`)} -c ${shellQuote(`projects."${worktree}".trust_level="trusted"`)}`);
    const untrustedNested = join(untrustedWorktree, "src");
    mkdirSync(untrustedNested);
    expect((await startIn(untrustedNested)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: untrustedNested });
  });

  // Review, 2026-12-01: a plain folder whose `.git` file names a trusted repository's worktree was taken for that worktree.
  test("a folder whose own .git file names a trusted repo's worktree, which the repo doesn't name back, is refused", async () => {
    const spoof = join(root, "spoof");
    mkdirSync(spoof);
    writeFileSync(join(spoof, ".git"), `gitdir: ${join(main, ".git", "worktrees", "fix")}\n`);
    expect((await startIn(spoof)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: spoof });
  });

  // Second review, 2026-12-01: a folder whose `.git` is a symlink to a real worktree's `.git` file resolved, on both
  // sides of the back-pointer, to that worktree's.
  test("a folder whose .git is a symlink to a trusted worktree's .git is refused", async () => {
    const evil = join(root, "evil");
    mkdirSync(evil);
    symlinkSync(join(worktree, ".git"), join(evil, ".git"));
    expect((await startIn(evil)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: evil });
  });

  test("a folder named through a symlink launches in, and trusts, its canonical path", async () => {
    const link = join(root, "link-to-fix");
    symlinkSync(worktree, link);
    const { started } = await startIn(link);
    expect(started).toEqual([{ kind: "session-start", backend: "codex", cwd: worktree, trustFolder: true, trustedWorktree: worktree }]);
    expect(terminalSessionCommand(started[0]!)).toStartWith(`cd -- ${shellQuote(worktree)} && `);
  });

  test("a worktree whose path holds a quote is asked about, and a quote or backslash can't end the override's key", async () => {
    const quoted = join(main, ".worktrees", 'say "hi"');
    git(main, "worktree", "add", "-q", quoted, "-b", "quoted");
    expect((await startIn(quoted)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: quoted });
    expect(terminalSessionCommand({ backend: "codex", trustFolder: true, cwd: '/tmp/a"b\\c' }))
      .toContain(shellQuote('projects."/tmp/a\\"b\\\\c".trust_level="trusted"'));
  });

  test("a separate clone nested under a trusted repo is refused, as is a plain folder of the checkout itself", async () => {
    const clone = join(main, "vendor", "lib");
    mkdirSync(clone, { recursive: true });
    git(clone, "init", "-q", "-b", "main");
    git(clone, "commit", "-q", "--allow-empty", "-m", "first");
    expect((await startIn(clone)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: clone });
    const untracked = join(main, "notes");
    mkdirSync(untracked);
    expect((await startIn(untracked)).reply).toEqual({ kind: "session-needs-trust", backend: "codex", cwd: untracked });
  });
});
