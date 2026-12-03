import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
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

export interface PullRequestState { head: string }

/**
 * Run without a shell, bounded in time and output. The deadline answers whether or not `gh` ever closes its output, so
 * a GitHub that is slow or unreachable is an unpinned link (`reviewVersions`), never a review that waits.
 */
async function ghJson(args: string[]): Promise<any> {
  let child: Bun.Subprocess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => { child?.kill(); resolve(undefined); }, 4_000); });
  const reading = (async () => {
    child = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout as ReadableStream<Uint8Array>).text()]);
    if (code !== 0 || output.length > 64_000) return undefined;
    return JSON.parse(output);
  })().catch(() => undefined);
  try { return await Promise.race([reading, deadline]); } finally { clearTimeout(timer); }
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
      const found = await run(["pr", "view", String(pr.number), "--repo", repository, "--json", "headRefOid"]);
      if (!found || typeof found.headRefOid !== "string" || !/^[a-f0-9]{40,64}$/i.test(found.headRefOid)) return undefined;
      return { head: found.headRefOid.toLowerCase() };
    })().catch(() => undefined);
    if (!fresh) {
      pending.set(ref, checking);
      void checking.finally(() => { if (pending.get(ref) === checking) pending.delete(ref); });
    }
    return checking;
  };
}
export const readPullRequest = createPullRequestReader();

/** The most of a file read to fingerprint its bytes; past it, its size and modification time stand in. */
const FINGERPRINT_READ_MAX = 16 * 1024 * 1024;

/**
 * What conch can see of a filing's content, so a filing that says the same thing again is not a new version: a local
 * file's bytes (`sha256:`); else where it points, a folder's focus with it (`link:`), or a summary with no link. A
 * page or a folder whose contents changed behind the same address isn't seen.
 */
export function deliverableFingerprint(review: Pick<SessionReview, "summary" | "link" | "focus">): string {
  const link = review.link;
  const path = link === undefined ? undefined : link.startsWith("file:") ? (() => { try { return fileURLToPath(link); } catch { return undefined; } })()
    : isAbsolute(link) ? link : undefined;
  try {
    const stat = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
    if (stat?.isFile()) {
      return stat.size <= FINGERPRINT_READ_MAX ? `sha256:${new Bun.CryptoHasher("sha256").update(readFileSync(path!)).digest("hex")}`
        : `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    }
  } catch { /* unreadable now: named by where it points */ }
  return `link:${new Bun.CryptoHasher("sha256").update(JSON.stringify(link === undefined ? [review.summary] : [link, review.focus ?? []])).digest("hex")}`;
}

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
  return { kind: "deliverable", ref, version: first.id, artifact: first.artifact, fingerprint: deliverableFingerprint(first) };
}

/** The versions conch could read, and the linked refs it couldn't (GitHub unreachable, a filing it no longer holds). */
export interface VersionCheck { versions: ReviewedVersion[]; unpinned: string[] }
export async function reviewVersions(item: InboxItem, sessions: ReadonlyMap<string, { review?: SessionReview; reviews?: SessionReview[] }>,
  readPr: (ref: string) => Promise<PullRequestState | undefined> = readPullRequest): Promise<VersionCheck> {
  const links = item.links.filter(versionedLink);
  // Resolve local filings only after the asynchronous PR reads, just before the caller commits the transition.
  const prs = await Promise.all(links.map((link) => link.kind !== "deliverable" ? readPr(link.ref) : Promise.resolve(undefined)));
  const versions: ReviewedVersion[] = [];
  const unpinned: string[] = [];
  links.forEach((link, index) => {
    const found = link.kind === "deliverable" ? deliverableVersion(item, link.ref, sessions)
      : prs[index] ? { kind: "pr" as const, ref: link.ref, version: prs[index]!.head } : undefined;
    if (found) versions.push(found);
    else unpinned.push(link.ref);
  });
  return { versions, unpinned };
}

/** Whether the version read now is not the one reviewed: by content where both have a fingerprint, else by filing. */
export function versionChanged(reviewed: ReviewedVersion, now: ReviewedVersion): boolean {
  if (reviewed.kind === "deliverable" && reviewed.fingerprint !== undefined && now.fingerprint !== undefined) return reviewed.fingerprint !== now.fingerprint;
  return reviewed.version !== now.version;
}
