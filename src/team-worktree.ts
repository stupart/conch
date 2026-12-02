import { appendFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gitWorktreeProbe } from "./control-server.ts";

export interface TeamWorktree { top: string; repo: string; folder: string }

/** A file-form .git may be a linked worktree or submodule; when git can't verify it, never fork into it. */
export function hasGitFile(folder: string): boolean {
  let current = folder;
  for (;;) {
    try { return !lstatSync(join(current, ".git")).isDirectory(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Only a linked worktree named by its repository counts, including a folder below its root. */
export async function teamWorktree(folder: string): Promise<TeamWorktree | undefined> {
  const real = gitWorktreeProbe.realpath(folder);
  if (!real) return;
  const result = await gitWorktreeProbe.revParse(real, ["--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
  if (!result || result.length !== 3) return;
  const [top, gitDir, commonDir] = result.map((path) => gitWorktreeProbe.realpath(path));
  if (!top || !gitDir || !commonDir || gitDir === commonDir || dirname(gitDir) !== join(commonDir, "worktrees") || basename(commonDir) !== ".git") return;
  const named = gitWorktreeProbe.readFile(join(gitDir, "gitdir"))?.trim();
  if (!named || !gitWorktreeProbe.isFile(join(top, ".git")) || gitWorktreeProbe.realpath(resolve(gitDir, named)) !== gitWorktreeProbe.realpath(join(top, ".git"))) return;
  const repo = dirname(commonDir);
  const rel = relative(top, real);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return;
  return { top, repo, folder: real };
}

/** Create a distinct worktree at the original's HEAD, under the repository's ignored .worktrees folder. */
export async function forkTeamWorktree(original: TeamWorktree): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const run = async (args: string[]): Promise<{ code: number; out: string; error: string }> => {
    const proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "-C", original.repo, ...args], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000,
    });
    const [out, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out.trim(), error: error.trim() };
  };
  // Recheck the repository's own worktree record, not just the snapshot's path.
  const checked = await teamWorktree(original.folder);
  if (!checked || checked.top !== original.top || checked.repo !== original.repo) throw new Error("the original worktree is no longer available");
  const head = await run(["-C", original.top, "rev-parse", "--verify", "HEAD^{commit}"]);
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(head.out)) throw new Error("couldn't read the original worktree's commit");
  const ignored = await run(["check-ignore", "-q", ".worktrees"]);
  if (ignored.code === 1) appendFileSync(join(original.repo, ".git", "info", "exclude"), "\n.worktrees/\n");
  else if (ignored.code !== 0) throw new Error("couldn't check whether .worktrees is ignored");
  const parent = join(original.repo, ".worktrees");
  mkdirSync(parent, { recursive: true });
  if (realpathSync(parent) !== parent) throw new Error(".worktrees must be a real directory inside the repository");
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const target = join(parent, `team-fork-${suffix}`);
  const added = await run(["worktree", "add", "-b", `team/fork-${suffix}`, target, head.out]);
  if (added.code !== 0) throw new Error(`couldn't create a fresh worktree: ${added.error || "git refused"}`);
  return join(target, relative(original.top, original.folder));
}
