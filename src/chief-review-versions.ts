import type { InboxItem, ReviewedVersion } from "./chief-inbox.ts";
import type { SessionReview } from "./panel.ts";
import { parseWindowKey } from "./window-key.ts";

/** GitHub PR URLs are also PRs when linked as `url`, including ordinary fragments and subpages. */
function githubPath(ref: string): string | undefined {
  try {
    const url = new URL(ref);
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    if ((url.protocol !== "https:" && url.protocol !== "http:") || (host !== "github.com" && host !== "www.github.com")
      || url.username || url.password) return undefined;
    return decodeURIComponent(url.pathname);
  } catch { return undefined; }
}

export function versionedLink(link: InboxItem["links"][number]): boolean {
  if (link.kind === "pr" || link.kind === "deliverable") return true;
  const path = link.kind === "url" ? githubPath(link.ref) : undefined;
  return path !== undefined && /^\/[^/]+\/[^/]+\/pull\/[^/]+(?:\/.*)?$/i.test(path);
}

/** `gh` only receives validated repository and number arguments, never a URL or a shell line. */
function pullRequest(ref: string): { owner: string; repo: string; number: number } | undefined {
  const path = githubPath(ref);
  const match = path && /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\.(?:diff|patch))?(?:\/.*)?$/i.exec(path);
  const number = Number(match?.[3]);
  return match && Number.isSafeInteger(number) ? { owner: match[1]!, repo: match[2]!, number } : undefined;
}

export interface PullRequestState { head: string; needsUser: boolean }

/** Run without a shell, with an asynchronous deadline and bounded expected output. */
async function ghJson(args: string[]): Promise<any> {
  let child: Bun.Subprocess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const running = child;
    timer = setTimeout(() => running.kill(), 4_000);
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout as ReadableStream<Uint8Array>).text()]);
    if (code !== 0 || output.length > 64_000) return undefined;
    return JSON.parse(output);
  } catch { return undefined; }
  finally { if (timer) clearTimeout(timer); }
}

/** Share concurrent ordinary reads, but start a new check on approval or the chief's next look. */
export function createPullRequestReader(run: (args: string[]) => Promise<any> = ghJson) {
  const pending = new Map<string, Promise<PullRequestState | undefined>>();
  return function read(ref: string, fresh = false): Promise<PullRequestState | undefined> {
    const pr = pullRequest(ref);
    if (!pr) return Promise.resolve(undefined);
    const existing = fresh ? undefined : pending.get(ref);
    if (existing) return existing;
    const checking = (async () => {
      // Do not let GH_HOST or a nearby checkout redirect a github.com link to a different host.
      const repository = `github.com/${pr.owner}/${pr.repo}`;
      const [found, repo] = await Promise.all([
        run(["pr", "view", String(pr.number), "--repo", repository, "--json", "state,baseRefName,headRefOid"]),
        run(["repo", "view", repository, "--json", "defaultBranchRef"]),
      ]);
      const defaultBranch = repo?.defaultBranchRef?.name;
      if (!found || typeof defaultBranch !== "string" || typeof found.baseRefName !== "string"
        || !["OPEN", "CLOSED", "MERGED"].includes(found.state) || typeof found.headRefOid !== "string"
        || !/^[a-f0-9]{40,64}$/i.test(found.headRefOid)) return undefined;
      return { head: found.headRefOid.toLowerCase(), needsUser: found.state === "OPEN" && found.baseRefName === defaultBranch };
    })().catch(() => undefined);
    if (!fresh) {
      pending.set(ref, checking);
      void checking.finally(() => { if (pending.get(ref) === checking) pending.delete(ref); });
    }
    return checking;
  };
}
export const readPullRequest = createPullRequestReader();

/** Resolve the exact filing the inbox opens, preferring the owner's newest when an artifact id was linked. */
export function deliverableVersion(item: InboxItem, ref: string, sessions: ReadonlyMap<string, { review?: SessionReview; reviews?: SessionReview[] }>): ReviewedVersion | undefined {
  const all = [...sessions].flatMap(([session, state]) => (state.reviews ?? (state.review ? [state.review] : []))
    .map((review) => ({ session, review })));
  const candidates = all.filter(({ review }) => review.id === ref || review.artifact === ref);
  const namedOwner = item.owner?.sessionId;
  const matches = namedOwner ? [...sessions.keys()].filter((id) => parseWindowKey(namedOwner).sessionId === namedOwner
    ? parseWindowKey(id).sessionId === namedOwner : id === namedOwner) : [];
  const owner = matches.length === 1 ? matches[0] : undefined;
  candidates.sort((a, b) => Number(b.session === owner) - Number(a.session === owner) || b.review.at - a.review.at);
  const first = candidates[0]?.review;
  if (!first?.artifact) return undefined;
  return { kind: "deliverable", ref, version: first.id, artifact: first.artifact };
}

export type VersionCheck = { versions: ReviewedVersion[]; needsUser: boolean } | { error: string };
export async function reviewVersions(item: InboxItem, sessions: ReadonlyMap<string, { review?: SessionReview; reviews?: SessionReview[] }>,
  readPr: (ref: string) => Promise<PullRequestState | undefined> = readPullRequest): Promise<VersionCheck> {
  const links = item.links.filter(versionedLink);
  // Resolve local filings only after the asynchronous PR reads, just before the caller commits the transition.
  const prs = await Promise.all(links.map((link) => link.kind !== "deliverable" ? readPr(link.ref) : Promise.resolve(undefined)));
  const results = links.map((link, index): { version: ReviewedVersion; needsUser: boolean } | undefined => {
    if (link.kind === "deliverable") {
      const version = deliverableVersion(item, link.ref, sessions);
      return version ? { version, needsUser: false } : undefined;
    }
    const found = prs[index];
    return found ? { version: { kind: "pr", ref: link.ref, version: found.head }, needsUser: found.needsUser } : undefined;
  });
  if (results.some((result) => !result)) return { error: "A linked PR or deliverable could not be checked; --for-user is required when a PR cannot be checked, and its exact version must be available before sign-off." };
  return { versions: results.map((result) => result!.version), needsUser: results.some((result) => result!.needsUser) };
}
