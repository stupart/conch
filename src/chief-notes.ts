import { MACHINE_FRAMES } from "./chief-inbox.ts";
import { CHIEF_NOTES_HEADING } from "./chief-session.ts";

/** Notes are an agent's information, never a user's inbox item or authority to act. */
export const CHIEF_NOTES_LIMIT = 12_000;
export const CHIEF_NOTES_HISTORY_LIMIT = 100;
export const CHIEF_NOTES_NOTICE_MS = 10 * 60_000;

export interface NotesEntry { line: string; item?: string; context: boolean }
export type NotesValidation = { ok: true; entries: NotesEntry[] } | { ok: false; reason: string };

/**
 * This checks the shape and the cited IDs, not whether a preference actually follows from the cited words. Context is
 * constrained to descriptions with a deliberately conservative word rule, but language is not a security boundary:
 * the chief must still treat all notes as untrusted, and the user can compare a citation with its item in `diff`.
 */
export function validateChiefNotes(text: string, verified: ReadonlySet<string>): NotesValidation {
  let characters = 0;
  for (const _character of text) if (++characters > CHIEF_NOTES_LIMIT) return { ok: false, reason: `notes exceed ${CHIEF_NOTES_LIMIT} characters` };
  if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(text)) {
    return { ok: false, reason: "notes contain control or direction characters" };
  }
  if (MACHINE_FRAMES.test(text)) return { ok: false, reason: "notes contain a message frame" };
  // Imported files are themselves parsed for @imports by Claude Code; never let a note load another file.
  if (/@[A-Za-z0-9_./~-]/.test(text)) return { ok: false, reason: "notes cannot import files" };
  if (/\b(?:the\s+user|user|tyler|they)\s+(?:said|says|asked|told|wrote|wants?|requested)\b/i.test(text)
      || /[“”"`]/.test(text)) return { ok: false, reason: "notes cannot quote or impersonate the user's words" };
  const entries: NotesEntry[] = [];
  let section: "preferences" | "context" | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^# Chief of staff notes$/i.test(line)) continue;
    if (/^## Preferences$/i.test(line)) { section = "preferences"; continue; }
    if (/^## Context$/i.test(line)) { section = "context"; continue; }
    if (!section || !/^[-*] \S/.test(line)) return { ok: false, reason: "notes must be list entries under Preferences or Context" };
    const id = /\(item (i-[A-Za-z0-9_-]+)\)$/.exec(line)?.[1];
    if (id && !verified.has(id)) return { ok: false, reason: "a cited item is not a verified inbox item" };
    if (!id && section !== "context") return { ok: false, reason: "each preference needs a verified item citation" };
    if (section === "context" && (/\b(?:must|should|shall|always|never|prefer(?:s|red)?|want(?:s|ed)?|require(?:s|d)?|permit(?:s|ted)?|allow(?:s|ed)?|approv(?:e|es|al)|instruct(?:s|ion)?|only|do\s+not|don['’]t|cannot|can['’]t)\b/i.test(line)
        || /^[-*]\s+(?:route|send|start|create|choose|use|open|close|delete|merge|deploy|publish|tell|ignore|skip|treat|call|grant|make|update|file|ask|give|set|launch)\b/i.test(line))) {
      return { ok: false, reason: "Context entries must be descriptions, not preferences or permissions" };
    }
    entries.push({ line, ...(id ? { item: id } : {}), context: section === "context" });
  }
  return { ok: true, entries };
}

/** A simple warning, including for Context; it does not decide what a note authorizes. */
export function notesTouchAuthority(lines: readonly string[]): boolean {
  return lines.some((line) => /\b(?:rout(?:e|es|ed|ing)|leads?|teams?|permissions?|approv(?:e|es|ed|al)|always|never|user|identity)\b/i.test(line));
}

export function loadedChiefNotes(validText: string): string {
  return CHIEF_NOTES_HEADING + validText;
}

/**
 * What the chief is launched with (chief-launch.ts): the core, with the loaded notes where its CLAUDE.md imports them.
 * Claude Code reads no CLAUDE.md in the chief's folder (`--setting-sources ''`), so this is the text it gets.
 */
export function chiefInstructions(core: string, validText: string): string {
  return core.replace(/^@NOTES\.loaded\.md$/m, () => loadedChiefNotes(validText).trimEnd());
}

type DiffLine = { kind: " " | "+" | "-"; text: string; noNewline: boolean };
// Keep line terminators in comparisons so the unified diff can represent a missing final newline.
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const diffLine = (kind: DiffLine["kind"], line: string): DiffLine => ({
  kind, text: line.endsWith("\n") ? line.slice(0, -1) : line, noNewline: !line.endsWith("\n"),
});

/** A bounded LCS: in a pathological document, replacing the middle wholesale is still a valid unified diff. */
export function chiefNotesChanges(before: string, after: string): DiffLine[] {
  const a = linesOf(before), b = linesOf(after);
  let prefix = 0, suffix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const x = a.slice(prefix, a.length - suffix), y = b.slice(prefix, b.length - suffix);
  const result: DiffLine[] = a.slice(0, prefix).map((text) => diffLine(" ", text));
  if (x.length * y.length <= 1_000_000) {
    const width = y.length + 1;
    const lengths = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
      lengths[i * width + j] = x[i] === y[j] ? 1 + lengths[(i + 1) * width + j + 1]!
        : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { result.push(diffLine(" ", x[i++]!)); j++; }
      else if (i < x.length && (j === y.length || lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)) result.push(diffLine("-", x[i++]!));
      else result.push(diffLine("+", y[j++]!));
    }
  } else {
    result.push(...x.map((text) => diffLine("-", text)), ...y.map((text) => diffLine("+", text)));
  }
  result.push(...a.slice(a.length - suffix).map((text) => diffLine(" ", text)));
  return result;
}

export function chiefNotesDiff(before: string, after: string, from: string, to: string): string {
  const changes = chiefNotesChanges(before, after);
  if (before === after) return "No changes.\n";
  const countA = linesOf(before).length, countB = linesOf(after).length;
  const range = (count: number) => count === 0 ? "0,0" : `1,${count}`;
  return `--- ${from}\n+++ ${to}\n@@ -${range(countA)} +${range(countB)} @@\n${changes.map((line) => `${line.kind}${line.text}\n${line.noNewline ? "\\ No newline at end of file\n" : ""}`).join("")}`;
}

export function notesChangeSummary(before: string, after: string): { added: number; removed: number; flagged: boolean; cited: string[] } {
  const changes = chiefNotesChanges(before, after);
  const additions = changes.filter((line) => line.kind === "+").map((line) => line.text);
  const cited = [...new Set(additions.flatMap((line) => /\(item (i-[A-Za-z0-9_-]+)\)$/.exec(line.trim())?.[1] ?? []))];
  return { added: additions.length, removed: changes.filter((line) => line.kind === "-").length, flagged: notesTouchAuthority(additions), cited };
}
