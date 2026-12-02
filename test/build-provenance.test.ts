import { expect, test } from "bun:test";
import { tellOfUnreviewedBuild, unreviewedBuildStep } from "../src/build-provenance.ts";

// conch.app's provenance stamp (scripts/build-app.sh), as the daemon reads it from the app's Info.plist as it starts.

const COMMIT = "7165dc4ed9370ba2d12c7f358277febe546eda28";
const unreviewed = {
  ConchDaemonSource: "checkout", ConchBuildReviewed: false, ConchBuildCommit: COMMIT,
  ConchBuildBranch: "feat/build-provenance", ConchBuildStartedBy: "s-alpha",
};
const reviewed = { ConchDaemonSource: "checkout", ConchBuildReviewed: true, ConchBuildCommit: COMMIT };

test("an unreviewed build is told once for its commit, again only after a reviewed one replaced it", () => {
  const first = unreviewedBuildStep(unreviewed, undefined, (session) => (session === "s-alpha" ? "Alpha" : session));
  expect(first.told).toBe(COMMIT);
  expect(first.notice?.body).toContain("7165dc4e");
  expect(first.notice?.body).toContain("feat/build-provenance");
  expect(first.notice?.body).toContain("Alpha");
  // A restart on the same build.
  expect(unreviewedBuildStep(unreviewed, COMMIT)).toEqual({ told: COMMIT });
  // A reviewed build forgets it, so the same commit installed unreviewed again is told again.
  expect(unreviewedBuildStep(reviewed, COMMIT)).toEqual({ told: undefined });
  expect(unreviewedBuildStep(unreviewed, undefined).told).toBe(COMMIT);
  // A development build with no stamp is unreviewed; a release carries none and is said nothing of; no app, nothing changes.
  const unstamped = unreviewedBuildStep({ ConchDaemonSource: "checkout" }, COMMIT);
  expect(unstamped.told).toBe("unstamped");
  expect(unstamped.notice).toBeDefined();
  expect(unreviewedBuildStep({ ConchDaemonSource: "checkout" }, "unstamped")).toEqual({ told: "unstamped" });
  expect(unreviewedBuildStep({ ConchDaemonSource: "bundled" }, undefined)).toEqual({ told: undefined });
  expect(unreviewedBuildStep(undefined, COMMIT)).toEqual({ told: COMMIT });
});

test("a notice that reached no one isn't remembered, so the next start tells it", async () => {
  let told: string | undefined;
  const start = (reached: boolean) => tellOfUnreviewedBuild({
    told: () => told,
    remember: (commit) => { told = commit; },
    notify: async () => reached,
    bundle: async () => "/Applications/conch.app",
    readPlist: async (file) => (file === "/Applications/conch.app/Contents/Info.plist" ? unreviewed : undefined),
  });
  await start(false);
  expect(told).toBeUndefined();
  await start(true);
  expect(told).toBe(COMMIT);
});
