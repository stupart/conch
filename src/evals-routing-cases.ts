/** Text a program wrote rather than a person: framing (a routed item, a hook, a slash command's record), JSON or a pasted log. */
export function machineText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.includes("\0") || /^(?:<|\/|```|\{|\[\s*\{|\$\s|(?:error|exception|traceback|stdout|stderr):)/i.test(trimmed)) return true;
  return (trimmed.match(/\n/g)?.length ?? 0) > 35 || /(?:^|\n)\s*(?:at\s+\S+\s*\(|traceback \(most recent call last\)|\d+\s+(?:pass|fail)\b)/im.test(trimmed);
}

/**
 * A message that can be a case: at least 12 characters, not machine text, not a slash command. Nothing about its words
 * is preferred, so a case that names its session's subject is no likelier than one that doesn't.
 */
export function humanAsk(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= 12 && trimmed.length <= 8_000 && !machineText(trimmed);
}

/** A roster label from a session's first message, roughly as conch's automatic ones are made: its first 60 characters. */
export function derivedLabel(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= 60 ? flat : `${flat.slice(0, 59).trimEnd()}…`;
}

export interface RoutingSampleCandidate { at: number; session: string; project: string; digest: string }

/**
 * Round-robin weeks and folders, with bounded representation from any one session or folder. `accept` is asked only
 * of a candidate that would otherwise be taken, so a costly check runs on few.
 */
export function chooseRoutingCandidates<T extends RoutingSampleCandidate>(candidates: readonly T[], limit: number, accept: (candidate: T) => boolean = () => true): T[] {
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
          if (seen.has(next.digest) || (sessions.get(next.session) ?? 0) >= 3 || (projects.get(project) ?? 0) >= 20 || !accept(next)) continue;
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

/** The two lists as one, the shorter spread evenly through the longer, so any prefix keeps about the same mix. */
export function interleave<T>(a: readonly T[], b: readonly T[]): T[] {
  const [longer, shorter] = a.length >= b.length ? [a, b] : [b, a];
  const total = longer.length + shorter.length;
  const out: T[] = [];
  let long = 0;
  let short = 0;
  for (let index = 0; index < total; index++) {
    const due = Math.floor((index + 1) * shorter.length / total);
    if (short < due || long >= longer.length) out.push(shorter[short++]!);
    else out.push(longer[long++]!);
  }
  return out;
}
