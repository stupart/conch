import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { conchHome } from "./home.ts";
import { join } from "node:path";

/**
 * Manual mode, on disk, so a process without the daemon can still honour it.
 *
 * This used to live inside `daemon.ts`, which meant only the daemon could read
 * it — and a hook cannot import the daemon without dragging the whole thing
 * into a short-lived process. That gap had a voice: with no daemon running,
 * every Claude Code hook fell back to speaking for itself, and since manual
 * mode was daemon state, it announced turns aloud on a Mac whose owner had
 * explicitly asked for silence. The user heard conch talking with the app closed.
 *
 * It is one boolean in one file. Both sides read it from here now.
 *
 * And, beside it, the daemon's memory of the last few unreviewed conch.app commits it told the user about
 * (build-provenance.ts), so a restart, or a switch back to one of them, doesn't say it again.
 */
const STATE_FILE = join(conchHome(), ".config/conch/state.json");

export interface DaemonState {
  paused: boolean;
  /** The unreviewed conch.app commits told about, oldest first, or `unstamped` (build-provenance.ts). */
  unreviewedBuildsTold?: string[];
  /** Sessions stopped at a usage limit with no menu, as conch first saw each (limit-recovery.ts `LimitStop`). */
  limitStops?: Array<{ session: string; at: number; seen: number; kind: "ours" | "old" }>;
}

/** Legacy quiet state upgrades to the only lossless mode before runtime sees it. */
export function daemonStateFromUnknown(value: unknown): DaemonState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { paused: false };
  }
  const state = value as { paused?: unknown; muted?: unknown; unreviewedBuildsTold?: unknown; limitStops?: unknown };
  const stops = (Array.isArray(state.limitStops) ? state.limitStops : []).flatMap((one: unknown) => {
    const stop = one as { session?: unknown; at?: unknown; seen?: unknown; kind?: unknown } | null;
    return stop && typeof stop.session === "string" && stop.session.length > 0 && stop.session.length <= 200
      && Number.isFinite(stop.at) && Number.isFinite(stop.seen) && (stop.kind === "ours" || stop.kind === "old")
      ? [{ session: stop.session, at: stop.at as number, seen: stop.seen as number, kind: stop.kind as "ours" | "old" }] : [];
  }).slice(-100);
  const told = Array.isArray(state.unreviewedBuildsTold)
    ? state.unreviewedBuildsTold.filter((one): one is string => typeof one === "string" && one.length > 0)
    : [];
  return {
    paused: state.paused === true || state.muted === true, ...(told.length ? { unreviewedBuildsTold: told } : {}),
    ...(stops.length ? { limitStops: stops } : {}),
  };
}

export function readState(): DaemonState {
  try {
    const decoded: unknown = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    const state = daemonStateFromUnknown(decoded);
    if (typeof decoded === "object" && decoded !== null && "muted" in decoded) writeState(state);
    return state;
  } catch {
    return { paused: false };
  }
}

/** Changes some of it, keeping the rest as it is on disk. */
export function updateState(change: Partial<DaemonState>): void {
  writeState({ ...readState(), ...change });
}

export function writeState(state: DaemonState): void {
  try {
    mkdirSync(join(conchHome(), ".config/conch"), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state) + "\n");
  } catch {}
}
