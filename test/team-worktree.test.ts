import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forkTeamWorktree, teamWorktree } from "../src/team-worktree.ts";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

test("a fork gets its own ignored worktree at the original commit", async () => {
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
  expect(fork).not.toBe(original);
  expect(readFileSync(join(fork, "file"), "utf8")).toBe("original\n");
  expect((await teamWorktree(fork))?.top).toBe(fork);
  expect(git("check-ignore", "-q", ".worktrees")).toBe("");
  writeFileSync(join(fork, "file"), "fork\n");
  expect(readFileSync(join(original, "file"), "utf8")).toBe("original\n");
});
