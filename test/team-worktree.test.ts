import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forkTeamWorktree, memberWorktree, removeTeamWorktree, teamWorktree } from "../src/team-worktree.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

test("a fork gets its own ignored worktree at the original commit, taken away with its branch if nothing starts there", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conch-team-worktree-")));
  folders.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repo, ...args], { env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git("init");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "file"), "original\n");
  git("add", "file");
  git("commit", "-m", "fixture");
  mkdirSync(join(repo, ".worktrees"));
  const original = join(repo, ".worktrees", "original");
  git("worktree", "add", "-b", "test/original", original);
  const worktree = await teamWorktree(original);
  expect(worktree).toEqual({ top: original, repo, folder: original });
  const fork = await forkTeamWorktree(worktree!);
  expect(fork.folder).not.toBe(original);
  expect(readFileSync(join(fork.folder, "file"), "utf8")).toBe("original\n");
  expect((await teamWorktree(fork.folder))?.top).toBe(fork.folder);
  expect(git("check-ignore", "-q", ".worktrees")).toBe("");
  writeFileSync(join(fork.folder, "file"), "fork\n");
  expect(readFileSync(join(original, "file"), "utf8")).toBe("original\n");
  await removeTeamWorktree(fork);
  expect(existsSync(fork.top)).toBe(false);
  expect(git("branch", "--list", fork.branch)).toBe("");
  expect(readFileSync(join(original, "file"), "utf8")).toBe("original\n");
});

test("a member in two worktrees, or in a .git file git can't verify, is recorded with what is known", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conch-member-worktree-")));
  folders.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", repo, ...args], { env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init");
  git("-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "fixture");
  const first = join(repo, ".worktrees", "first");
  const second = join(repo, ".worktrees", "second");
  git("worktree", "add", "-b", "test/first", first);
  git("worktree", "add", "-b", "test/second", second);
  const twice = await memberWorktree(first, [first, second]);
  expect(twice.worktree).toBe(first);
  expect(twice.note).toBeDefined();
  // A submodule's folder has a .git file that isn't a linked worktree's.
  const unverified = join(root, "module");
  mkdirSync(unverified);
  writeFileSync(join(unverified, ".git"), "gitdir: ../nowhere\n");
  const module = await memberWorktree(unverified);
  expect(module.worktree).toBeUndefined();
  expect(module.note).toBeDefined();
});
