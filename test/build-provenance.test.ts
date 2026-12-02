import { expect, test } from "bun:test";
import { tellOfUnreviewedBuild, unreviewedBuildStep } from "../src/build-provenance.ts";

// conch.app's provenance stamp (scripts/build-app.sh), as the daemon reads it from the app's Info.plist as it starts.

const COMMIT = "7165dc4ed9370ba2d12c7f358277febe546eda28";
const unreviewed = {
  ConchDaemonSource: "checkout", ConchBuildReviewed: false, ConchBuildCommit: COMMIT,
  ConchBuildBranch: "feat/build-provenance", ConchBuildStartedBy: "s-alpha",
};
const reviewed = { ConchDaemonSource: "checkout", ConchBuildReviewed: true, ConchBuildCommit: COMMIT };

test("an unreviewed build is told once for its commit, whatever was installed between", () => {
  const first = unreviewedBuildStep(unreviewed, [], (session) => (session === "s-alpha" ? "Alpha" : session));
  expect(first.told).toEqual([COMMIT]);
  expect(first.notice?.body).toContain("7165dc4e");
  expect(first.notice?.body).toContain("feat/build-provenance");
  expect(first.notice?.body).toContain("Alpha");
  // A restart on the same build, and a switch back to it from a reviewed one, say nothing.
  expect(unreviewedBuildStep(unreviewed, [COMMIT])).toEqual({ told: [COMMIT] });
  expect(unreviewedBuildStep(reviewed, [COMMIT])).toEqual({ told: [COMMIT] });
  // Another commit is told, and the oldest of eight is forgotten to make room.
  const eight = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", COMMIT];
  const other = unreviewedBuildStep({ ...unreviewed, ConchBuildCommit: "c9" }, eight);
  expect(other.notice).toBeDefined();
  expect(other.told).toEqual(["c2", "c3", "c4", "c5", "c6", "c7", COMMIT, "c9"]);
  // A development build with no stamp is unreviewed; a release carries none and is said nothing of; no app, nothing.
  const unstamped = unreviewedBuildStep({ ConchDaemonSource: "checkout" }, [COMMIT]);
  expect(unstamped.told).toEqual([COMMIT, "unstamped"]);
  expect(unstamped.notice).toBeDefined();
  expect(unreviewedBuildStep({ ConchDaemonSource: "checkout" }, ["unstamped"])).toEqual({ told: ["unstamped"] });
  expect(unreviewedBuildStep({ ConchDaemonSource: "bundled" }, [])).toEqual({ told: [] });
  expect(unreviewedBuildStep(undefined, [COMMIT])).toEqual({ told: [COMMIT] });
});

test("a notice that reached no one isn't remembered, so the next start tells it", async () => {
  let told: string[] = [];
  const start = (reached: boolean) => tellOfUnreviewedBuild({
    told: () => told,
    remember: (commits) => { told = commits; },
    notify: async () => reached,
    bundle: async () => "/Applications/conch.app",
    readPlist: async (file) => (file === "/Applications/conch.app/Contents/Info.plist" ? unreviewed : undefined),
  });
  await start(false);
  expect(told).toEqual([]);
  await start(true);
  expect(told).toEqual([COMMIT]);
});
