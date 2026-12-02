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

/** A worktree a fork created: the member's folder in it, its top, its repository and its branch. */
export interface ForkedWorktree { folder: string; top: string; repo: string; branch: string }

async function git(repo: string, args: string[]): Promise<{ code: number; out: string; error: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "-C", repo, ...args], {
    env: { ...env, GIT_TERMINAL_PROMPT: "0" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000,
  });
  const [out, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out.trim(), error: error.trim() };
}

/** Create a distinct worktree at the original's HEAD, under the repository's ignored .worktrees folder. */
export async function forkTeamWorktree(original: TeamWorktree): Promise<ForkedWorktree> {
  const run = (args: string[]) => git(original.repo, args);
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
  const branch = `team/fork-${suffix}`;
  const added = await run(["worktree", "add", "-b", branch, target, head.out]);
  if (added.code !== 0) throw new Error(`couldn't create a fresh worktree: ${added.error || "git refused"}`);
  return { folder: join(target, relative(original.top, original.folder)), top: target, repo: original.repo, branch };
}

/** Take away a worktree a fork created when nothing started in it, and its branch, which has no commit of its own. */
export async function removeTeamWorktree(created: ForkedWorktree): Promise<void> {
  const removed = await git(created.repo, ["worktree", "remove", "--force", created.top]);
  if (removed.code !== 0) throw new Error(removed.error || "git refused to remove it");
  const branch = await git(created.repo, ["branch", "-D", created.branch]);
  if (branch.code !== 0) throw new Error(branch.error || "git refused to delete its branch");
}

/**
 * The git worktree a member's own folder is in, for a team pause's snapshot, and what couldn't be recorded. Never a
 * reason to stop a pause: one member in a submodule, or declaring folders in two worktrees, would otherwise keep its
 * whole team from pausing. A fork starts from the folder alone, and refuses one whose .git file git can't verify.
 */
export async function memberWorktree(cwd: string | undefined, workDirs: readonly string[] = []): Promise<{ worktree?: string; note?: string }> {
  const look = async (folder: string): Promise<TeamWorktree | "unverified" | undefined> => {
    try { return (await teamWorktree(folder)) ?? (hasGitFile(folder) ? "unverified" : undefined); } catch { return "unverified"; }
  };
  const own = cwd ? await look(cwd) : undefined;
  const worktree = own && own !== "unverified" ? own.top : undefined;
  const notes: string[] = [];
  if (own === "unverified") notes.push("git can't verify its folder's worktree (a submodule?), so a fork will refuse it");
  const others = await Promise.all(workDirs.filter((folder) => folder !== cwd).map(look));
  if (others.some((tree) => tree === "unverified" || (tree && tree.top !== worktree))) {
    notes.push("it also works in folders of another git worktree, which only its own folder's is recorded for");
  }
  return { ...(worktree ? { worktree } : {}), ...(notes.length ? { note: notes.join("; ") } : {}) };
}
