import { expect, test } from "bun:test";
import { TeamLiveness } from "../src/team-pause.ts";
import type { SessionInfo } from "../src/sessions.ts";

const row = (sessionId: string, backend: "claude" | "codex"): SessionInfo => ({ sessionId, backend, cwd: "/work" } as SessionInfo);

test("a member whose registry still lists it after it closed is ended, not uncertain", () => {
  // Codex lists a closed thread for hours, and a killed Claude leaves its registry file: both rows say they have ended.
  const live = new TeamLiveness(["thread"]);
  const closed = new Set(["thread", "killed"]);
  live.observe({ infos: [row("thread", "codex"), row("killed", "claude"), row("running", "claude")],
    liveIds: new Set(["thread", "killed", "running"]), complete: true }, (session) => closed.has(session.sessionId), 1_000);
  expect(live.state("thread")).toEqual({ state: "ended" });
  expect(live.state("killed")).toEqual({ state: "ended" });
  expect(live.state("running").state).toBe("live");
});
