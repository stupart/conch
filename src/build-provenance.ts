import { join } from "node:path";
import { cachedPlist, conchAppBundle, type PlistReader } from "./app-peer.ts";

/**
 * Telling the user, once, that the installed conch.app is an unreviewed build (2026-12-02).
 *
 * scripts/build-app.sh installs a clean checkout at origin/main, and anything else only when the commit's short sha is
 * typed at a terminal, which a program can forge with a pty of its own. So it stamps each build's Info.plist with which
 * of the two it was (`ConchBuildReviewed`, `ConchBuildCommit`, and for an unreviewed build `ConchBuildBranch` and
 * `ConchBuildStartedBy`, the conch session it ran under when the script could tell), and an unreviewed build can't go
 * unseen: the app's window says so for as long as it is installed (ConchDesign BuildProvenance), and the daemon tells
 * the user once for each such commit, here. The stamp is only as honest as the checkout that wrote it: an agent that
 * rewrites build-app.sh can stamp "reviewed" too.
 *
 * The rule for a missing stamp is the app's: a development build (`ConchDaemonSource` checkout) with none is unreviewed,
 * since every build build-app.sh makes now carries one; a release (`bundled`) is never stamped and is said nothing of.
 */

/** What is remembered for a development build with no stamp, which names no commit. */
export const UNSTAMPED = "unstamped";

export interface BuildNoticeStep {
  /** What to tell the user, when there is something new to tell. */
  notice?: { title: string; body: string };
  /** What to remember as told: the unreviewed commit (or `UNSTAMPED`), or nothing once a reviewed build is installed. */
  told: string | undefined;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * From the app's Info.plist (undefined when there is no app to read) and the commit last told about: what to say, and
 * what to remember. An unreviewed build is said once for its commit; a reviewed one forgets it, so the same commit
 * installed unreviewed again is said again. `place` names a session the build ran under, as the daemon knows it.
 */
export function unreviewedBuildStep(
  info: Readonly<Record<string, unknown>> | undefined,
  told: string | undefined,
  place: (session: string) => string = (session) => session,
): BuildNoticeStep {
  if (!info) return { told };
  const until = "conch's window says so until a reviewed build (scripts/build-app.sh at origin/main) replaces it";
  if (info.ConchBuildReviewed === undefined) {
    if (text(info.ConchDaemonSource)?.toLowerCase() !== "checkout") return { told: undefined };
    if (told === UNSTAMPED) return { told };
    return {
      told: UNSTAMPED,
      notice: { title: "conch.app may be unreviewed code", body: `It carries no build stamp, so conch can't say it was built from reviewed code: ${until}.` },
    };
  }
  if (info.ConchBuildReviewed === true) return { told: undefined };
  const commit = text(info.ConchBuildCommit) ?? UNSTAMPED;
  if (told === commit) return { told };
  const short = commit === UNSTAMPED ? "an unknown commit" : commit.slice(0, 8);
  const session = text(info.ConchBuildStartedBy);
  return {
    told: commit,
    notice: {
      title: "conch.app is an unreviewed build",
      body: `Built from ${text(info.ConchBuildBranch) ?? "an unknown branch"} at ${short}, not a clean checkout at origin/main`
        + `${session ? `, under the session ${place(session)}` : ""}: ${until}.`,
    },
  };
}

/**
 * As the daemon starts: reads the stamp of the app it runs for (`conchAppBundle`), tells the user when there is
 * something new to tell, and remembers it once it reached them. A notice that reached no one is tried at the next start.
 */
export async function tellOfUnreviewedBuild(deps: {
  told(): string | undefined;
  remember(told: string | undefined): void;
  /** Whether the notice reached the user (the notifier's `sent`). */
  notify(notice: { title: string; body: string }): Promise<boolean>;
  place?(session: string): string;
  bundle?(): Promise<string | undefined>;
  readPlist?: PlistReader;
}): Promise<void> {
  const bundle = await (deps.bundle ?? (async () => (await conchAppBundle())?.bundle))();
  const info = bundle ? await (deps.readPlist ?? cachedPlist)(join(bundle, "Contents", "Info.plist")) : undefined;
  const told = deps.told();
  const step = unreviewedBuildStep(info, told, deps.place);
  if (step.notice && !await deps.notify(step.notice)) return;
  if (step.told !== told) deps.remember(step.told);
}
