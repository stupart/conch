import { expect, test } from "bun:test";
import type { InboxItem } from "../src/chief-inbox.ts";
import type { SessionReview } from "../src/panel.ts";
import { createPullRequestReader, deliverableVersion, readPullRequest, reviewVersions } from "../src/chief-review-versions.ts";

const artifact = "0123456789abcdef";
const filing = (id: string, at: number): SessionReview => ({ id, at, summary: "Synthetic result", artifact });
const item: InboxItem = { id: "i-1", text: "Synthetic request", at: 1, source: "terminal", status: "review",
  owner: { sessionId: "lead" }, links: [], deliveries: [] };

test("a deliverable pin names the filing the app opens, and a PR GitHub doesn't answer for is left unpinned", async () => {
  const sessions = new Map([
    ["lead", { reviews: [filing("lead-old", 1), filing("lead-new", 2)] }],
    ["other", { reviews: [filing("other-new", 3)] }],
  ]);
  expect(deliverableVersion(item, artifact, sessions)).toMatchObject({ kind: "deliverable", ref: artifact, version: "lead-new", artifact });
  expect(deliverableVersion(item, "lead-old", sessions)).toMatchObject({ kind: "deliverable", ref: "lead-old", version: "lead-old", artifact });
  const pr = "https://github.com/acme/site/pull/12";
  expect(await reviewVersions({ ...item, links: [{ kind: "pr", ref: pr }] }, sessions, async () => undefined)).toEqual({ versions: [], unpinned: [pr] });
  expect(await readPullRequest("https://example.com/not-a-github-pr")).toBeUndefined();
});

test("local versions are resolved after slow PR checks finish", async () => {
  const sessions = new Map([["lead", { reviews: [filing("v1", 1)] }]]);
  const pr = "https://github.com/acme/site/pull/12";
  let finish!: (result: { head: string }) => void;
  const checked = reviewVersions({ ...item, links: [{ kind: "deliverable", ref: artifact }, { kind: "pr", ref: pr }] }, sessions,
    () => new Promise((resolve) => { finish = resolve; }));
  sessions.set("lead", { reviews: [filing("v1", 1), filing("v2", 2)] });
  finish({ head: "a".repeat(40) });
  expect(await checked).toMatchObject({ versions: [
    { kind: "deliverable", ref: artifact, version: "v2", artifact }, { kind: "pr", ref: pr, version: "a".repeat(40) },
  ], unpinned: [] });
});

test("an approval starts a fresh PR read even if an earlier read is still running", async () => {
  const heads: Array<(result: unknown) => void> = [];
  const reader = createPullRequestReader(async () => new Promise((resolve) => { heads.push(resolve); }));
  const ref = "https://github.com/acme/site/pull/12";
  const original = reader(ref);
  const shared = reader(ref);
  const approval = reader(ref, true);
  heads[0]!({ headRefOid: "a".repeat(40) });
  heads[1]!({ headRefOid: "b".repeat(40) });
  expect(await original).toEqual({ head: "a".repeat(40) });
  expect(await shared).toEqual({ head: "a".repeat(40) });
  expect(await approval).toEqual({ head: "b".repeat(40) });
});

test("a GitHub PR linked as a URL is pinned when user sign-off is requested", async () => {
  const sessions = new Map<string, { reviews: SessionReview[] }>();
  const read = createPullRequestReader(async (args) => args.join(" ") === "pr view 12 --repo github.com/acme/site --json headRefOid"
    ? { headRefOid: "a".repeat(40) } : undefined);
  for (const ref of ["https://github.com/acme/site/pull/12", "https://github.com/acme/site/pull/12/files?view=diff#file",
    "http://www.github.com./%61cme/site/pull/12.patch"]) {
    const linked = { ...item, links: [{ kind: "url" as const, ref }] };
    expect(await reviewVersions(linked, sessions, read)).toEqual({
      versions: [{ kind: "pr", ref, version: "a".repeat(40) }], unpinned: [],
    });
    expect(await reviewVersions(linked, sessions, async () => undefined)).toEqual({ versions: [], unpinned: [ref] });
  }
  expect(await reviewVersions({ ...item, links: [{ kind: "url", ref: "https://example.com/page" }] }, sessions))
    .toEqual({ versions: [], unpinned: [] });
});
