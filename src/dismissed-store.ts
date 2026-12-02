import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Dismissed sessions, kept across daemon restarts.
 *
 * Dismissal lived in the daemon's memory alone, so every restart — an update, a crash, the app relaunching its
 * daemon — brought every dismissed session back to the list (2026-10-02: four of them reappeared after one).
 * The ids are written here when the set changes, and read back at start. A dismissed session that has ended is
 * still pruned on a complete registry read (session-ledger.ts `forgetGone`), so this never grows past the live ones.
 */
export function loadDismissed(file: string): Set<string> {
  try {
    const stored = JSON.parse(readFileSync(file, "utf8")) as { dismissed?: unknown };
    return new Set(Array.isArray(stored.dismissed) ? stored.dismissed.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256) : []);
  } catch {
    return new Set();
  }
}

/**
 * The dismissals a close made (an agent's `conch agent close`, or the person's Close of a Codex thread), each with
 * whether its session has been seen ended since: one of these runs again, resumed from conch or a terminal, and shows
 * again (agent-close.ts `resumedSinceClose`), the daemon restarted in between or not. A dismissal the person made with
 * Dismiss is never among them.
 */
export function loadClosedByAgents(file: string, dismissed: ReadonlySet<string>): Map<string, boolean> {
  try {
    const stored = JSON.parse(readFileSync(file, "utf8")) as { closedByAgents?: unknown };
    const closed = stored.closedByAgents;
    if (!closed || typeof closed !== "object" || Array.isArray(closed)) return new Map();
    return new Map(Object.entries(closed).filter((entry): entry is [string, boolean] => dismissed.has(entry[0]) && typeof entry[1] === "boolean"));
  } catch {
    return new Map();
  }
}

/** A writer that writes only when the dismissals, or which of them an agent's close made, have changed since it last wrote. */
export function dismissedWriter(
  file: string,
  initial: ReadonlySet<string>,
  initialClosed: ReadonlyMap<string, boolean> = new Map(),
): (ids: ReadonlySet<string>, closedByAgents?: ReadonlyMap<string, boolean>) => void {
  const stored = (ids: ReadonlySet<string>, closedByAgents: ReadonlyMap<string, boolean>) => {
    const closed = [...closedByAgents].filter(([id]) => ids.has(id)).sort(([a], [b]) => a.localeCompare(b));
    return { dismissed: [...ids].sort(), ...(closed.length ? { closedByAgents: Object.fromEntries(closed) } : {}) };
  };
  let written = JSON.stringify(stored(initial, initialClosed));
  return (ids, closedByAgents = new Map()) => {
    const now = stored(ids, closedByAgents);
    if (JSON.stringify(now) === written) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(now, null, 2) + "\n", { mode: 0o600 });
      renameSync(temp, file);
      written = JSON.stringify(now);
    } catch {}
  };
}
