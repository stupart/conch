/**
 * A Codex reply without the memory citation it ends with.
 *
 * Codex is told to close a final answer that drew on its memory with a block for its own app to read:
 * `<oai-mem-citation>`, holding `<citation_entries>` (a file, a line range and a note each) and `<rollout_ids>`. Nothing
 * here read it, so both apps drew the tags and ids as the end of the reply (the user's report, 2026-12-16).
 *
 * Only a whole block that ends the text goes, and only one whose tag starts a line: a reply that writes about the
 * tag, shows one in a code fence, or opens one it never closes keeps its words. A rollout holds whole messages, so
 * there is no half-arrived block to allow for.
 */
const CITATION_AT_END = /(?:^|\r?\n)<oai-mem-citation>[ \t]*\r?\n(?:(?!<\/?oai-mem-citation>)[\s\S])*<\/oai-mem-citation>\s*$/;

export function withoutCodexCitations(text: string): string {
  return text.includes("<oai-mem-citation>") ? text.replace(CITATION_AT_END, "").trimEnd() : text;
}
