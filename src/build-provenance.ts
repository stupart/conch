import { join } from "node:path";
import { cachedPlist, conchAppBundle, type PlistReader } from "./app-peer.ts";

/**
 * Telling the user, once, that the installed conch.app is an unreviewed build (2026-12-02).
 *
 * scripts/build-app.sh installs a clean checkout at origin/main, and anything else only when the commit's short sha is
 * typed at a terminal. It stamps each build's Info.plist with which of the two it was (`ConchBuildReviewed`,
 * `ConchBuildCommit`, and for an unreviewed build `ConchBuildBranch` and `ConchBuildStartedBy`, the conch session it ran
 * under when the script could tell). While an unreviewed build is installed the app's window says so (ConchDesign
 * BuildProvenance), and the daemon tells the user once for each such commit, here.
 *
 * It catches honest mistakes and an unreviewed build made by an unmodified script, not deliberate forgery: the stamp is
 * written by build-app.sh from a checkout an agent can edit, an unreviewed branch can delete the window's line, and any
 * process can write the commits told about into state.json to keep this quiet.
 *
 * The rule for a missing stamp is the app's: a development build (`ConchDaemonSource` checkout) with none is unreviewed,
 * since every build build-app.sh makes now carries one; a release (`bundled`) is never stamped and is said nothing of.
 */

/** What is remembered for a development build with no stamp, which names no commit. */
export const UNSTAMPED = "unstamped";
/** How many commits told about are remembered: switching between a few builds doesn't say one again. */
export const TOLD_KEPT = 8;

export interface BuildNoticeStep {
  /** What to tell the user, when there is something new to tell. */
  notice?: { title: string; body: string };
  /** The commits told about (or `UNSTAMPED`), oldest first, with this one once it is told. */
  told: string[];
}

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * From the app's Info.plist (undefined when there is no app to read) and the commits already told about: what to say,
 * and what to remember. An unreviewed build is said once for its commit, whatever was installed between; the last
 * `TOLD_KEPT` are remembered. `place` names a session the build ran under, as the daemon knows it.
 */
export function unreviewedBuildStep(
  info: Readonly<Record<string, unknown>> | undefined,
  told: readonly string[],
  place: (session: string) => string = (session) => session,
): BuildNoticeStep {
  const kept = [...told];
  if (!info || info.ConchBuildReviewed === true) return { told: kept };
  const until = "conch's window says so until a reviewed build (scripts/build-app.sh at origin/main) replaces it";
  const tell = (key: string, notice: { title: string; body: string }): BuildNoticeStep =>
    kept.includes(key) ? { told: kept } : { notice, told: [...kept, key].slice(-TOLD_KEPT) };
  if (info.ConchBuildReviewed === undefined) {
    if (text(info.ConchDaemonSource)?.toLowerCase() !== "checkout") return { told: kept };
    return tell(UNSTAMPED, {
      title: "conch.app may be unreviewed code",
      body: `It carries no build stamp, so conch can't say it was built from reviewed code: ${until}.`,
    });
  }
  const commit = text(info.ConchBuildCommit) ?? UNSTAMPED;
  const short = commit === UNSTAMPED ? "an unknown commit" : commit.slice(0, 8);
  const session = text(info.ConchBuildStartedBy);
  return tell(commit, {
    title: "conch.app is an unreviewed build",
    body: `Built from ${text(info.ConchBuildBranch) ?? "an unknown branch"} at ${short}, not a clean checkout at origin/main`
      + `${session ? `, under the session ${place(session)}` : ""}: ${until}.`,
  });
}

/**
 * As the daemon starts: reads the stamp of the app it runs for (`conchAppBundle`), tells the user when there is
 * something new to tell, and remembers it once it reached them. A notice that reached no one is tried at the next start.
 */
export async function tellOfUnreviewedBuild(deps: {
  told(): readonly string[];
  remember(told: string[]): void;
  /** Whether the notice reached the user (the notifier's `sent`). */
  notify(notice: { title: string; body: string }): Promise<boolean>;
  place?(session: string): string;
  bundle?(): Promise<string | undefined>;
  readPlist?: PlistReader;
}): Promise<void> {
  const bundle = await (deps.bundle ?? (async () => (await conchAppBundle())?.bundle))();
  const info = bundle ? await (deps.readPlist ?? cachedPlist)(join(bundle, "Contents", "Info.plist")) : undefined;
  const step = unreviewedBuildStep(info, deps.told(), deps.place);
  if (step.notice && await deps.notify(step.notice)) deps.remember(step.told);
}
