import { basename, dirname } from "node:path";

/** A conservative prefilter. A long gap is only a proxy for a new topic, so candidates still need human review. */
export function routingCandidate(input: { text: string; title: string | null; cwd: string | null; firstOfTopic: boolean }): boolean {
  const text = input.text.trim();
  if (text.length < 12 || text.length > 8_000 || text.includes("\0")) return false;
  // Skip machine framing, command invocations, and typical pasted logs. A normal prose question may contain a code block.
  if (/^(?:<|\/|```|\{|\[\s*\{|\$\s|(?:error|exception|traceback|stdout|stderr):)/i.test(text)) return false;
  if ((text.match(/\n/g)?.length ?? 0) > 35 || /(?:^|\n)\s*(?:at\s+\S+\s*\(|traceback \(most recent call last\)|\d+\s+(?:pass|fail)\b)/im.test(text)) return false;
  const skip = new Set(["worktree", "worktrees", "projects", "project", "documents", "desktop", "workspace", "session", "assistant", "working", "update", "changes", "using", "where", "which", "their", "about", "there", "should", "please", "could", "would", "these", "those", "implement", "design", "fixes", "files"]);
  const folder = input.cwd ? basename(input.cwd) : "";
  const parent = input.cwd ? basename(dirname(input.cwd)) : "";
  const hints = `${input.title ?? ""} ${folder} ${parent}`.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
  const words = new Set(text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
  const named = hints.some((hint) => !skip.has(hint) && words.has(hint));
  // Longer requests with an action are plausible topic starts; review decides whether context is really sufficient.
  const opening = input.firstOfTopic && text.length >= 60 && /\b(?:add|build|change|check|create|design|find|fix|help|implement|improve|investigate|make|move|review|start|update|write|work)\b/i.test(text);
  return named || opening;
}

export interface RoutingSampleCandidate { at: number; session: string; project: string; digest: string }

/** Round-robin weeks and folders, with bounded representation from any one session or folder. */
export function chooseRoutingCandidates<T extends RoutingSampleCandidate>(candidates: readonly T[], limit: number): T[] {
  const weeks = new Map<number, Map<string, T[]>>();
  for (const candidate of [...candidates].sort((a, b) => a.at - b.at || a.digest.localeCompare(b.digest))) {
    const week = Math.floor(candidate.at / (7 * 86_400_000));
    const projects = weeks.get(week) ?? new Map<string, T[]>();
    const list = projects.get(candidate.project) ?? [];
    list.push(candidate);
    projects.set(candidate.project, list);
    weeks.set(week, projects);
  }
  const selected: T[] = [];
  const sessions = new Map<string, number>();
  const projects = new Map<string, number>();
  const seen = new Set<string>();
  const orderedWeeks = [...weeks.entries()].sort(([a], [b]) => b - a)
    .map(([, folders]) => ({ folders: [...folders.entries()], cursor: 0 }));
  let advanced = true;
  while (selected.length < limit && advanced) {
    advanced = false;
    for (const week of orderedWeeks) {
      let added = false;
      for (let checked = 0; checked < week.folders.length && !added; checked++) {
        const [project, queue] = week.folders[week.cursor % week.folders.length]!;
        week.cursor += 1;
        while (queue.length) {
          const next = queue.shift()!;
          if (seen.has(next.digest) || (sessions.get(next.session) ?? 0) >= 3 || (projects.get(project) ?? 0) >= 20) continue;
          selected.push(next);
          seen.add(next.digest);
          sessions.set(next.session, (sessions.get(next.session) ?? 0) + 1);
          projects.set(project, (projects.get(project) ?? 0) + 1);
          advanced = true;
          added = true;
          break;
        }
      }
      if (selected.length >= limit) break;
    }
  }
  return selected;
}
