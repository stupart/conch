/** Turn a markdown reply into something worth hearing. */

import { withoutCodexCitations } from "./codex-citations.ts";
import { open as openFile, realpath, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { selectWindowBranch, type WindowIdentity } from "./conversation.ts";
import { checkFocusShape, FOCUS_MAX, inferDeliverableKind, isPackagePath } from "./deliverables.ts";
import { describeTempFolders, tempFolders } from "./temp-folders.ts";
import { servedStoreFolders } from "./conch-store.ts";
import { atlasCopiesFolder, isMarkdownName } from "./atlas-copies.ts";

const BARE_URL = /(?:<)?\bhttps?:\/\/[^\s<>"'`]+(?:>)?/gi;
const FILESYSTEM_PATH = /(^|[\s([{'":=])((?:(?:~?|\.\.?)\/|[A-Za-z0-9_.-]+\/)[^\s)\]}>,"'`]+)/g;
const LONG_CLI_FLAG =
  /(^|[\s([{'"])(--[A-Za-z0-9][A-Za-z0-9_-]*(?:=(?:"[^"]*"|'[^']*'|[^\s)\]}]*))?)/g;

// Glyphs a screen reads fine but a voice announces literally — an arrow becomes
// "right arrow", a ⭐ becomes "star", an emoji gets a whole spoken name. Dropped
// rather than translated: they are decoration in a reply, and the sentence still
// reads correctly without them. Deliberately EXCLUDES General Punctuation
// (em dash, ellipsis) — those are real prosody and should survive.
const DECORATIVE_GLYPH = new RegExp(
  [
    "\\p{Extended_Pictographic}", // emoji
    "[\\u2190-\\u21FF]", // arrows  → ← ↑ ↓ ⇒
    "[\\u2600-\\u27BF]", // misc symbols + dingbats  ✅ ✗ ★ ➜ ⚠
    "[\\u2B00-\\u2BFF]", // misc symbols and arrows  ⭐
    "[\\u25A0-\\u25FF]", // geometric shapes  ● ○ ▶ (conch's own status glyphs)
    "[\\u2022\\u2023\\u25E6]", // bullets
    "[\\uFE00-\\uFE0F\\u200D]", // variation selectors + ZWJ (emoji sequence glue)
  ].join("|"),
  "gu",
);

function retainTrailingPunctuation(replacement: string, matched: string): string {
  const trailing = matched.match(/[)\]}.,;:!?]+$/)?.[0] ?? "";
  return replacement + trailing;
}

/** Turn implementation details into words that are useful when spoken aloud. */
export function speakable(text: string): string {
  return text
    .replace(BARE_URL, (url) => {
      const wrapped = url.startsWith("<") && url.endsWith(">");
      return wrapped ? "a link" : retainTrailingPunctuation("a link", url);
    })
    .replace(FILESYSTEM_PATH, (matched, prefix: string, path: string) => {
      const trailing = path.match(/[.,;:!?]+$/)?.[0] ?? "";
      const unpunctuated = trailing ? path.slice(0, -trailing.length) : path;
      const name = basename(unpunctuated.replace(/\/+$/, ""));
      return name ? `${prefix}${name}${trailing}` : matched;
    })
    .replace(LONG_CLI_FLAG, "$1")
    .replace(DECORATIVE_GLYPH, " ")
    .replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, "")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripMarkdown(md: string): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of md.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) kept.push(line);
  }
  const plain = kept
    .join(" ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // links/images -> their text
    .replace(/[`*#>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return speakable(plain);
}

export function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])(?<!\d\.)\s+/).filter(Boolean);
}

/**
 * First N sentences, kept WHOLE under the char cap — a mid-sentence chop
 * here silently swallowed words between announcement and read-aloud
 * (observed live). Only a single over-cap monster sentence still gets cut.
 */
export function firstSentences(text: string, count: number, maxChars: number): string {
  const parts = splitSentences(text).slice(0, count);
  const out: string[] = [];
  let len = 0;
  for (const s of parts) {
    if (out.length && len + s.length + 1 > maxChars) break;
    out.push(s);
    len += s.length + 1;
  }
  let joined = out.join(" ");
  if (joined.length > maxChars) joined = joined.slice(0, maxChars);
  return joined.trim();
}

/**
 * How many leading sentences are fully contained in the announcement?
 * The reader resumes AFTER what was actually spoken — never assume.
 */
export function countCoveredSentences(announce: string, sentences: string[]): number {
  let covered = 0;
  let offset = 0;
  for (const s of sentences) {
    const sentence = s.trim();
    const at = announce.indexOf(sentence, offset);
    if (at === -1) break;
    covered++;
    offset = at + sentence.length;
  }
  return covered;
}

export const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_TRANSCRIPT_CACHE_CAP = 64;
const utf8 = new TextDecoder();

export interface TranscriptVersion {
  size: number;
  mtimeNs: string;
  /** File identity catches an atomic replacement even if size/mtime collide. */
  dev?: string;
  ino?: string;
}

export interface OpenTranscriptFile {
  version: TranscriptVersion;
  read(offset: number, length: number): Promise<Uint8Array>;
  close(): void | Promise<void>;
}

export interface TranscriptSource {
  open(transcriptPath: string): Promise<OpenTranscriptFile | null>;
}

/**
 * Where a prompt count may resume: the count of complete lines before `from`.
 *
 * `from` MUST be a line boundary. A count taken at an arbitrary file size
 * includes the provisional trailing fragment, so resuming past a half-written
 * record would drop the prompt that fragment becomes — hence `promptCursor`
 * reports the stable offset, never the file size.
 */
export interface PromptResume {
  from: number;
  count: number;
}

/** A prompt count another process can resume from, with the version it describes. */
export interface PromptCursor extends PromptResume {
  version: TranscriptVersion;
}

export interface TranscriptReader {
  lastAssistantText(transcriptPath: string): Promise<string>;
  countUserPrompts(transcriptPath: string, resume?: PromptResume): Promise<number>;
}

interface AssistantAccumulator {
  texts: string[];
  error: unknown | null;
  /** Codex task_complete is authoritative over every agent_message fallback. */
  codexTaskComplete?: string;
  codexAgentMessage?: string;
}

interface TranscriptAccumulator {
  assistant: AssistantAccumulator;
  /** Undefined until this path has received its one required full count scan. */
  userPrompts: number | undefined;
  /** Prompt counting rejects on a parseable-but-invalid schema, as before. */
  userPromptError: unknown | null;
}

interface TranscriptParseState {
  /** Reducer state after every newline-terminated line. */
  stable: TranscriptAccumulator;
  /** Raw unterminated final line, provisionally parsed for the public result. */
  trailing: Uint8Array;
}

interface TranscriptCacheEntry extends TranscriptParseState {
  version: TranscriptVersion;
}

type TranscriptRequirement = "assistant" | "prompts";
type TranscriptFormat = "claude" | "codex";

class TranscriptReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptReadError";
  }
}

function sameFileIdentity(a: TranscriptVersion, b: TranscriptVersion): boolean {
  return (a.dev === undefined || b.dev === undefined || a.dev === b.dev)
    && (a.ino === undefined || b.ino === undefined || a.ino === b.ino);
}

function sameVersion(a: TranscriptVersion, b: TranscriptVersion): boolean {
  return a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && sameFileIdentity(a, b);
}

function canAppend(previous: TranscriptVersion, next: TranscriptVersion): boolean {
  return next.size > previous.size && sameFileIdentity(previous, next);
}

/** A cursor may only be trusted inside the file it was committed against. */
function usableResume(resume: PromptResume | undefined, version: TranscriptVersion): boolean {
  return resume !== undefined
    && Number.isSafeInteger(resume.from) && resume.from > 0 && resume.from <= version.size
    && Number.isSafeInteger(resume.count) && resume.count >= 0;
}

let promptCursorSink: ((transcriptPath: string, cursor: PromptCursor) => void) | undefined;

/**
 * Let the daemon persist the prompt counts it already pays for.
 *
 * Only the daemon installs a sink. A hook is a fresh process that reads
 * cursors and never writes them, so counting in a hook stays a pure read.
 */
export function setPromptCursorSink(
  sink: ((transcriptPath: string, cursor: PromptCursor) => void) | undefined,
): void {
  promptCursorSink = sink;
}

/**
 * The committed part of a count: complete lines only.
 *
 * A poisoned prefix (a parseable-but-invalid entry before the cursor) is never
 * published — a resumed count would return a number where the full scan
 * throws, which is exactly the difference this must not introduce.
 */
function cursorFromEntry(entry: TranscriptCacheEntry): PromptCursor | null {
  if (entry.stable.userPrompts === undefined || entry.stable.userPromptError !== null) return null;
  return {
    from: entry.version.size - entry.trailing.length,
    count: entry.stable.userPrompts,
    version: entry.version,
  };
}

function cloneAccumulator(accumulator: TranscriptAccumulator): TranscriptAccumulator {
  return {
    assistant: {
      texts: [...accumulator.assistant.texts],
      error: accumulator.assistant.error,
      codexTaskComplete: accumulator.assistant.codexTaskComplete,
      codexAgentMessage: accumulator.assistant.codexAgentMessage,
    },
    userPrompts: accumulator.userPrompts,
    userPromptError: accumulator.userPromptError,
  };
}

function cloneParseState(state: TranscriptParseState): TranscriptParseState {
  return {
    stable: cloneAccumulator(state.stable),
    trailing: state.trailing.slice(),
  };
}

function emptyParseState(countPrompts: boolean): TranscriptParseState {
  return {
    stable: {
      assistant: { texts: [], error: null },
      userPrompts: countPrompts ? 0 : undefined,
      userPromptError: null,
    },
    trailing: new Uint8Array(0),
  };
}

function parsedEntry(lineBytes: Uint8Array): { parsed: boolean; entry?: any } {
  const line = utf8.decode(lineBytes).trim();
  if (!line) return { parsed: false };
  try {
    return { parsed: true, entry: JSON.parse(line) };
  } catch {
    return { parsed: false }; // tolerate malformed and partial lines mid-write
  }
}

export function isRealUserPrompt(entry: any): boolean {
  if (entry.origin?.kind === "task-notification" || entry.promptSource === "system") return false;
  // Hook-injected turns wear isMeta. A /goal loop re-prompts its session
  // through the Stop hook, which lands as a user entry — so conch read it as
  // "you already replied by text", held the mic, and moved on to announce the
  // next report. In a loop that is EVERY iteration: you start dictating, the
  // loop turns over, and your words are discarded mid-sentence. The machine
  // prompting itself is not you replying.
  if (entry.isMeta === true) return false;
  const content = entry.message?.content;
  if (typeof content === "string" && content.startsWith("<task-notification>")) return false;
  return typeof content === "string"
    ? content.trim().length > 0
    : Array.isArray(content)
      && content.some((block: any) => block?.type === "text" && block.text?.trim());
}

function reduceAssistant(assistant: AssistantAccumulator, entry: any): void {
  try {
    if (entry.type === "user") {
      assistant.texts = [];
      assistant.error = null;
      return;
    }
    if (entry.type !== "assistant") return;

    const content: Array<{ type: string; text?: string }> = entry.message?.content ?? [];
    // A tool call is the stable boundary before the final response. It also
    // supersedes a malformed older assistant entry that the reverse parser
    // would never reach.
    if (content.some((part) => part.type === "tool_use")) {
      assistant.texts = [];
      assistant.error = null;
      return;
    }
    const texts = content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "");
    if (texts.length && assistant.error === null) assistant.texts.push(texts.join("\n"));
  } catch (error) {
    // Preserve the old reverse parser's rejection for a malformed assistant
    // schema, while still allowing a later user/tool boundary to supersede it.
    assistant.error = error;
  }
}

function reduceCodexAssistant(assistant: AssistantAccumulator, entry: any): void {
  if (entry?.type !== "event_msg") return;
  const payload = entry.payload;
  if (
    payload?.type === "task_complete"
    && typeof payload.last_agent_message === "string"
  ) {
    assistant.codexTaskComplete = payload.last_agent_message;
  } else if (
    payload?.type === "agent_message"
    && payload.phase !== "commentary"
    && typeof payload.message === "string"
  ) {
    assistant.codexAgentMessage = payload.message;
  }
}

/**
 * A prompt the user gave Codex. Codex 0.151+ writes no `user_message` event: a
 * submitted or steered prompt is an `item_completed` whose item is a
 * `UserMessage`. None of the 2026 rollouts on the user's Mac (0.151–0.156) has a
 * `user_message`, so this count sat at zero and no send to Codex could be confirmed.
 */
function isCodexUserPrompt(entry: any): boolean {
  if (entry?.type !== "event_msg") return false;
  return entry.payload?.type === "user_message"
    || (entry.payload?.type === "item_completed" && entry.payload.item?.type === "UserMessage");
}

function reduceLine(
  accumulator: TranscriptAccumulator,
  lineBytes: Uint8Array,
  format: TranscriptFormat,
): void {
  const parsed = parsedEntry(lineBytes);
  if (!parsed.parsed) return;
  const entry = parsed.entry;
  if (format === "codex") {
    reduceCodexAssistant(accumulator.assistant, entry);
  } else {
    reduceAssistant(accumulator.assistant, entry);
  }
  if (accumulator.userPrompts !== undefined && accumulator.userPromptError === null) {
    try {
      const isPrompt = format === "codex"
        ? isCodexUserPrompt(entry)
        : entry.type === "user" && isRealUserPrompt(entry);
      if (isPrompt) accumulator.userPrompts++;
    } catch (error) {
      accumulator.userPromptError = error;
    }
  }
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (!first.length) return second;
  if (!second.length) return first;
  const combined = new Uint8Array(first.length + second.length);
  combined.set(first);
  combined.set(second, first.length);
  return combined;
}

function concatByteParts(parts: Uint8Array[], length: number): Uint8Array {
  if (!length) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!.slice();
  const combined = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return combined;
}

/** Commit complete lines and retain the final fragment for append reconstruction. */
function appendBytes(
  state: TranscriptParseState,
  bytes: Uint8Array,
  format: TranscriptFormat,
): void {
  const combined = concatBytes(state.trailing, bytes);
  let lineStart = 0;
  for (let i = 0; i < combined.length; i++) {
    if (combined[i] !== 0x0a) continue;
    reduceLine(state.stable, combined.subarray(lineStart, i), format);
    lineStart = i + 1;
  }
  state.trailing = combined.slice(lineStart);
}

function materializedAccumulator(
  state: TranscriptParseState,
  format: TranscriptFormat,
): TranscriptAccumulator {
  const accumulator = cloneAccumulator(state.stable);
  if (state.trailing.length) reduceLine(accumulator, state.trailing, format);
  return accumulator;
}

function materializeAssistant(
  state: TranscriptParseState,
  format: TranscriptFormat,
): string {
  const assistant = materializedAccumulator(state, format).assistant;
  if (assistant.error !== null) throw assistant.error;
  if (format === "codex") {
    return withoutCodexCitations(assistant.codexTaskComplete ?? assistant.codexAgentMessage ?? "");
  }
  // Newline joins keep an entry-boundary code fence line-anchored.
  return assistant.texts.join("\n");
}

function materializePromptCount(
  state: TranscriptParseState,
  format: TranscriptFormat,
): number {
  const accumulator = materializedAccumulator(state, format);
  if (accumulator.userPromptError !== null) throw accumulator.userPromptError;
  return accumulator.userPrompts ?? 0;
}

async function readExact(
  file: OpenTranscriptFile,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  try {
    bytes = await file.read(offset, length);
  } catch (error) {
    throw new TranscriptReadError(error instanceof Error ? error.message : String(error));
  }
  if (bytes.length !== length) {
    throw new TranscriptReadError(
      `short transcript read: expected ${length} bytes, got ${bytes.length}`,
    );
  }
  return bytes;
}

async function scanForward(
  file: OpenTranscriptFile,
  start: number,
  end: number,
  state: TranscriptParseState,
  format: TranscriptFormat,
): Promise<void> {
  let lineParts = state.trailing.length ? [state.trailing] : [];
  let linePartsLength = state.trailing.length;
  state.trailing = new Uint8Array(0);

  for (let offset = start; offset < end;) {
    const length = Math.min(TRANSCRIPT_READ_CHUNK_BYTES, end - offset);
    const chunk = await readExact(file, offset, length);
    let lineStart = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0x0a) continue;
      const lineEnd = chunk.subarray(lineStart, i);
      if (lineParts.length) {
        lineParts.push(lineEnd);
        linePartsLength += lineEnd.length;
        reduceLine(
          state.stable,
          concatByteParts(lineParts, linePartsLength),
          format,
        );
        lineParts = [];
        linePartsLength = 0;
      } else {
        reduceLine(state.stable, lineEnd, format);
      }
      lineStart = i + 1;
    }
    if (lineStart < chunk.length) {
      const rest = chunk.subarray(lineStart);
      lineParts.push(rest);
      linePartsLength += rest.length;
    }
    offset += length;
  }
  state.trailing = concatByteParts(lineParts, linePartsLength);
}

type TailAnchor =
  | { start: number; error: unknown | null }
  | null;

/**
 * Find the newest newline-terminated user/tool boundary in a byte window.
 * The final unterminated line is deliberately never an anchor: future bytes
 * may complete or mutate it, so it must stay in `trailing`.
 */
function findTailAnchor(bytes: Uint8Array, atStartOfFile: boolean): TailAnchor {
  let lineEnd = bytes.length;
  for (let i = bytes.length - 1; i >= 0; i--) {
    if (bytes[i] !== 0x0a) continue;
    const lineStart = i + 1;
    const terminated = lineEnd < bytes.length && bytes[lineEnd] === 0x0a;
    if (terminated) {
      const parsed = parsedEntry(bytes.subarray(lineStart, lineEnd));
      if (parsed.parsed) {
        const entry = parsed.entry;
        try {
          if (entry.type === "user") return { start: lineEnd + 1, error: null };
          if (entry.type === "assistant") {
            const content: Array<{ type: string }> = entry.message?.content ?? [];
            if (content.some((part) => part.type === "tool_use")) {
              return { start: lineEnd + 1, error: null };
            }
          }
        } catch (error) {
          return { start: lineEnd + 1, error };
        }
      }
    }
    lineEnd = i;
  }

  if (!atStartOfFile) return null;
  return { start: 0, error: null };
}

/** Read backward only as far as the boundary that begins the final reply. */
async function scanClaudeAssistantTail(file: OpenTranscriptFile): Promise<TranscriptParseState> {
  let position = file.version.size;
  let nextLength = TRANSCRIPT_READ_CHUNK_BYTES;
  let window: Uint8Array = new Uint8Array(0);

  while (position > 0) {
    const length = Math.min(nextLength, position);
    position -= length;
    window = concatBytes(await readExact(file, position, length), window);
    const anchor = findTailAnchor(window, position === 0);
    if (anchor) {
      const state = emptyParseState(false);
      state.stable.assistant.error = anchor.error;
      appendBytes(state, window.subarray(anchor.start), "claude");
      return state;
    }
    nextLength = Math.min(nextLength * 2, Number.MAX_SAFE_INTEGER);
  }

  return emptyParseState(false);
}

interface CodexAssistantEvent {
  taskComplete?: string;
  agentMessage?: string;
}

function codexAssistantEvent(lineBytes: Uint8Array): CodexAssistantEvent {
  const parsed = parsedEntry(lineBytes);
  if (!parsed.parsed || parsed.entry?.type !== "event_msg") return {};
  const payload = parsed.entry.payload;
  if (
    payload?.type === "task_complete"
    && typeof payload.last_agent_message === "string"
  ) {
    return { taskComplete: payload.last_agent_message };
  }
  if (
    payload?.type === "agent_message"
    && payload.phase !== "commentary"
    && typeof payload.message === "string"
  ) {
    return { agentMessage: payload.message };
  }
  return {};
}

/**
 * Walk a rollout backward in bounded chunks. The first complete task_complete
 * encountered is the newest authoritative result; absent one, retain only the
 * newest non-commentary agent_message while continuing the search. `carry`
 * holds at most one cross-chunk JSONL line instead of the whole rollout.
 */
async function scanCodexAssistantTail(file: OpenTranscriptFile): Promise<TranscriptParseState> {
  const state = emptyParseState(false);
  let position = file.version.size;
  let carry: Uint8Array = new Uint8Array(0);
  let trailingKnown = false;
  let latestAgentMessage: string | undefined;

  const inspectStableLine = (lineBytes: Uint8Array): boolean => {
    const event = codexAssistantEvent(lineBytes);
    if (event.taskComplete !== undefined) {
      state.stable.assistant.codexTaskComplete = event.taskComplete;
      state.stable.assistant.codexAgentMessage = latestAgentMessage;
      return true;
    }
    if (latestAgentMessage === undefined && event.agentMessage !== undefined) {
      latestAgentMessage = event.agentMessage;
    }
    return false;
  };

  while (position > 0) {
    const length = Math.min(TRANSCRIPT_READ_CHUNK_BYTES, position);
    position -= length;
    const window = concatBytes(await readExact(file, position, length), carry);
    let segmentEnd = window.length;
    let foundNewline = false;

    for (let i = window.length - 1; i >= 0; i--) {
      if (window[i] !== 0x0a) continue;
      foundNewline = true;
      const lineBytes = window.subarray(i + 1, segmentEnd);
      if (!trailingKnown) {
        state.trailing = lineBytes.slice();
        trailingKnown = true;
        // A complete task_complete in the provisional final line is already
        // the newest authoritative event. Keep it raw for append reconstruction,
        // but do not walk the rest of a multi-gigabyte rollout to rediscover an
        // older event that cannot win.
        if (codexAssistantEvent(lineBytes).taskComplete !== undefined) {
          return state;
        }
      } else if (inspectStableLine(lineBytes)) {
        return state;
      }
      segmentEnd = i;
    }

    carry = foundNewline ? window.slice(0, segmentEnd) : window;
  }

  if (!trailingKnown) {
    // A one-line file without LF is provisional until a future append.
    state.trailing = carry;
  } else if (inspectStableLine(carry)) {
    return state;
  }
  state.stable.assistant.codexAgentMessage = latestAgentMessage;
  return state;
}

function scanAssistantTail(
  file: OpenTranscriptFile,
  format: TranscriptFormat,
): Promise<TranscriptParseState> {
  return format === "codex"
    ? scanCodexAssistantTail(file)
    : scanClaudeAssistantTail(file);
}

function hasRequirement(entry: TranscriptCacheEntry, requirement: TranscriptRequirement): boolean {
  return requirement === "assistant" || entry.stable.userPrompts !== undefined;
}

async function closeQuietly(file: OpenTranscriptFile): Promise<void> {
  try {
    await file.close();
  } catch {}
}

/**
 * A path/size/mtime cache shared by reply-tail reads and prompt counts.
 *
 * - Initial assistant reads walk backward from EOF to the nearest boundary.
 * - The first exact prompt count streams the file once in bounded chunks.
 * - Append-only growth consumes exactly the newly appended byte range.
 * - The raw final fragment stays provisional so a partial JSON line can become
 *   valid after a later append without rereading any old bytes.
 */
export function createTranscriptReader(
  source: TranscriptSource,
  cacheCap = DEFAULT_TRANSCRIPT_CACHE_CAP,
  format: TranscriptFormat = "claude",
): TranscriptReader {
  if (!Number.isSafeInteger(cacheCap) || cacheCap < 1) {
    throw new Error("cacheCap must be a positive safe integer");
  }
  const cache = new Map<string, TranscriptCacheEntry>();
  const pending = new Map<string, Promise<void>>();

  const remember = (transcriptPath: string, entry: TranscriptCacheEntry): void => {
    cache.delete(transcriptPath);
    cache.set(transcriptPath, entry);
    while (cache.size > cacheCap) {
      const oldestPath = cache.keys().next().value;
      if (oldestPath === undefined) break;
      cache.delete(oldestPath);
    }
  };

  const load = async (
    transcriptPath: string,
    requirement: TranscriptRequirement,
    resume?: PromptResume,
  ): Promise<TranscriptCacheEntry | null> => {
    for (;;) {
      const inFlight = pending.get(transcriptPath);
      if (inFlight) {
        await inFlight.catch(() => {});
        continue; // Re-open and re-stat after the older version settles.
      }

      let file: OpenTranscriptFile | null;
      try {
        file = await source.open(transcriptPath);
      } catch {
        file = null;
      }
      if (!file) {
        cache.delete(transcriptPath);
        return null;
      }

      const raced = pending.get(transcriptPath);
      if (raced) {
        await closeQuietly(file);
        await raced.catch(() => {});
        continue;
      }

      const version = file.version;
      const cached = cache.get(transcriptPath);
      if (cached && sameVersion(cached.version, version) && hasRequirement(cached, requirement)) {
        await closeQuietly(file);
        remember(transcriptPath, cached);
        return cached;
      }

      const refresh = (async (): Promise<void> => {
        try {
          let state: TranscriptParseState;
          if (
            cached
            && canAppend(cached.version, version)
            && (requirement === "assistant" || cached.stable.userPrompts !== undefined)
          ) {
            state = cloneParseState(cached);
            await scanForward(file!, cached.version.size, version.size, state, format);
          } else if (requirement === "prompts") {
            // A cursor another process committed replaces the byte-zero scan:
            // same reducer, same lines, started at a line boundary someone
            // already counted. An unusable cursor just scans from zero.
            const from = usableResume(resume, version) ? resume!.from : 0;
            state = emptyParseState(true);
            if (from) state.stable.userPrompts = resume!.count;
            await scanForward(file!, from, version.size, state, format);
          } else {
            state = await scanAssistantTail(file!, format);
          }
          remember(transcriptPath, { ...state, version });
        } finally {
          await closeQuietly(file!);
        }
      })();
      pending.set(transcriptPath, refresh);

      try {
        await refresh;
      } catch (error) {
        // Match the old file readers: transient I/O yields an empty result and
        // is never cached, so the next render/gate retries.
        if (error instanceof TranscriptReadError) return null;
        throw error;
      } finally {
        if (pending.get(transcriptPath) === refresh) pending.delete(transcriptPath);
      }

      const loaded = cache.get(transcriptPath);
      if (loaded && sameVersion(loaded.version, version) && hasRequirement(loaded, requirement)) {
        return loaded;
      }
    }
  };

  return {
    async lastAssistantText(transcriptPath) {
      const entry = await load(transcriptPath, "assistant");
      return entry ? materializeAssistant(entry, format) : "";
    },
    async countUserPrompts(transcriptPath, resume) {
      const entry = await load(transcriptPath, "prompts", resume);
      if (!entry) return 0;
      const count = materializePromptCount(entry, format);
      const cursor = promptCursorSink && cursorFromEntry(entry);
      if (cursor) {
        // A diagnostic-grade cache: a sink that fails must never fail a count.
        try {
          promptCursorSink!(transcriptPath, cursor);
        } catch {}
      }
      return count;
    },
  };
}

const fileTranscriptSource: TranscriptSource = {
  async open(transcriptPath) {
    let handle: FileHandle | undefined;
    try {
      handle = await openFile(transcriptPath, "r");
      const transcriptHandle = handle;
      const info = await transcriptHandle.stat({ bigint: true });
      if (!info.isFile() || info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        await transcriptHandle.close();
        return null;
      }
      const version: TranscriptVersion = {
        size: Number(info.size),
        mtimeNs: String(info.mtimeNs),
        dev: String(info.dev),
        ino: String(info.ino),
      };
      return {
        version,
        async read(offset, length) {
          const bytes = new Uint8Array(length);
          let total = 0;
          while (total < length) {
            const { bytesRead } = await transcriptHandle.read(
              bytes,
              total,
              length - total,
              offset + total,
            );
            if (!bytesRead) break;
            total += bytesRead;
          }
          return total === length ? bytes : bytes.subarray(0, total);
        },
        close: () => transcriptHandle.close(),
      };
    } catch {
      if (handle) await handle.close().catch(() => {});
      return null;
    }
  },
};

/**
 * Apply Codex's event schema to the same bounded, cached transcript reader used
 * by Claude Code. A task_complete message is authoritative; older rollouts
 * without one fall back to the latest non-commentary agent_message.
 */
export function createCodexTranscriptReader(
  source: TranscriptSource,
  cacheCap = DEFAULT_TRANSCRIPT_CACHE_CAP,
): TranscriptReader {
  return createTranscriptReader(source, cacheCap, "codex");
}

const claudeTranscriptReader = createTranscriptReader(fileTranscriptSource);
const codexTranscriptReader = createCodexTranscriptReader(fileTranscriptSource);

export function isCodexTranscriptPath(transcriptPath: string): boolean {
  return /^rollout-.*\.jsonl$/.test(basename(transcriptPath));
}

function readerForPath(transcriptPath: string): TranscriptReader {
  return isCodexTranscriptPath(transcriptPath)
    ? codexTranscriptReader
    : claudeTranscriptReader;
}

/**
 * The FINAL message of the last turn, not just any trailing text block.
 *
 * A turn's transcript looks like: interim text -> tool calls -> interim
 * text -> tool calls -> final summary (possibly split across entries).
 * Naively taking "the last text seen" can surface a stale interim note
 * ("let me look into it") when the real ending says the work is done.
 * So: walk backwards, skip meta lines, and collect the trailing run of
 * assistant text — stopping at the first tool call or user entry, which
 * by construction is where the final message begins.
 */
export function lastAssistantText(transcriptPath: string): Promise<string> {
  return readerForPath(transcriptPath).lastAssistantText(transcriptPath);
}

/**
 * How many times you'd prompted this session when a turn fired — the "where we
 * were" mark.
 *
 * `resume` is a cursor a previous count committed (see `src/prompt-cursor.ts`).
 * It changes only how much of the file is read, never the number: an absent,
 * stale or unusable cursor scans from byte zero exactly as before.
 */
export async function transcriptMark(transcriptPath: string, resume?: PromptResume): Promise<number> {
  return readerForPath(transcriptPath).countUserPrompts(transcriptPath, resume);
}

/**
 * True if you typed another prompt to this session since `mark` — i.e. you already
 * responded directly and the conversation moved on, so conch shouldn't still read
 * that turn aloud or nag you for input on it. Counting prompt ENTRIES (not lines)
 * is robust to trailing newlines and interleaved tool_result/meta entries.
 */
export async function userRespondedSince(
  transcriptPath: string | undefined,
  mark: number | undefined,
  window?: WindowIdentity,
): Promise<boolean> {
  // Unknown is not a reply: another window's prompt must not cancel this one.
  return (await promptSince(transcriptPath, mark, window)) === true;
}

/**
 * Did a prompt land in this conversation since `mark`?
 *
 * `mark` counts the whole file. That is exact for a lone session, but two
 * windows of one id write one transcript (A8), so the other window's prompt
 * moves the count too. Pass `window` for a window key and the new prompts are
 * attributed to branches. The answer is "unknown" when nothing exact says
 * whose they are.
 */
export async function promptSince(
  transcriptPath: string | undefined,
  mark: number | undefined,
  window?: WindowIdentity,
): Promise<boolean | "unknown"> {
  if (!transcriptPath || mark == null) return false;
  const count = await readerForPath(transcriptPath).countUserPrompts(transcriptPath);
  if (count <= mark) return false;
  if (!window || isCodexTranscriptPath(transcriptPath)) return true;
  return windowPromptSince(transcriptPath, count - mark, window);
}

const ATTRIBUTION_TAIL_BYTES = 512 * 1024;
const MAX_ATTRIBUTION_TAIL_BYTES = 32 * 1024 * 1024;

/**
 * This window's branch of a transcript two windows may share (A8), by the one
 * signal that is exact: the bridge-session preamble. `shared` is the answer
 * that nothing named the branch, and callers must treat what they read as
 * unattributed rather than guess. Prompt confirmation and permission dialogs
 * ask this same question, so a window can never be told about one branch and
 * answer on another.
 */
export function windowBranch(
  lines: readonly string[],
  window: WindowIdentity,
): { lines: readonly string[]; shared: boolean } {
  return selectWindowBranch(lines, { bridgeSessionId: window.bridgeSessionId });
}

/**
 * Whether any of the file's last `fresh` prompts is on this window's branch.
 *
 * Only the bridge-session signal decides. The `startedAt` fallback picks the
 * one leaf newer than the window, and when only the other window is typing,
 * that leaf is the other window's prompt.
 */
async function windowPromptSince(
  transcriptPath: string,
  fresh: number,
  window: WindowIdentity,
): Promise<boolean | "unknown"> {
  const file = Bun.file(transcriptPath);
  for (let tailBytes = ATTRIBUTION_TAIL_BYTES; ; tailBytes *= 2) {
    const start = Math.max(0, file.size - tailBytes);
    let lines = (await file.slice(start).text()).split("\n");
    if (start > 0) lines = lines.slice(1);
    const prompts = lines.filter((line) => {
      try {
        const entry = JSON.parse(line);
        return entry?.type === "user" && isRealUserPrompt(entry);
      } catch {
        return false;
      }
    }).slice(-fresh);
    if (prompts.length < fresh && start > 0 && tailBytes < MAX_ATTRIBUTION_TAIL_BYTES) continue;
    const branch = windowBranch(lines, window);
    if (branch.shared) return "unknown";
    const mine = new Set(branch.lines);
    // A record with no uuid is on no chain, so the branch filter passes it
    // through. That says nothing about whose prompt it was.
    if (prompts.some((line) => mine.has(line) && typeof JSON.parse(line).uuid === "string")) return true;
    return prompts.length < fresh || prompts.some((line) => typeof JSON.parse(line).uuid !== "string")
      ? "unknown"
      : false;
  }
}

/**
 * Does the tail of a reply actually solicit the user? Used to suppress
 * idle_prompt announcements for sessions that are just... idle ("I'll ping
 * you when it lands, enjoy the 4th") rather than blocked on an answer.
 */
export function looksLikeAwaitingReply(text: string): boolean {
  const tail = splitSentences(text).slice(-3).join(" ");
  if (tail.includes("?")) return true;
  return /\b(let me know|tell me|your call|which (one|way|option)|should i|do you want|want me to|say the word|waiting on you|give me the go)\b/i.test(tail);
}

// The link runs to the end of the line: `\S+` stopped at the first space, and
// the trailing `$` then failed, so a path with a space dropped the whole marker.
const REVIEW_MARKER = /^conch:review[^\S\r\n]+([^|\r\n]+?)(?:[^\S\r\n]*\|[^\S\r\n]*([^\r\n]*?))?[^\S\r\n]*$/gim;

/** A published summary is cut here; `review_to_front` reports when it was. */
export const REVIEW_SUMMARY_MAX = 200;

export function sanitizeReviewSummary(raw: string, max = REVIEW_SUMMARY_MAX): string {
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim()
    .slice(0, max);
}

/** A scene's `inspect` line is refused past this, never cut: it is one short thing to check. */
export const REVIEW_INSPECT_MAX = 200;
export const REVIEW_SCENE_KINDS = ["auto", "link", "conversation", "terminal"] as const;
export type ReviewSceneKind = (typeof REVIEW_SCENE_KINDS)[number];

/** What a click on the Ready pill should bring forward for a review, and what to check there (scene v1). */
export interface ReviewScene {
  v: 1;
  target: { kind: ReviewSceneKind };
  inspect?: string;
  /** Agent ink: what the agent drew over it, for the apps to draw where they show it: conch's own panel, side panel or canvas. */
  marks?: ReviewMark[];
}

/**
 * Agent ink: one mark an agent draws over what it published, pointing at the thing it changed or
 * wants checked. The frame says what the mark is drawn on, and so what its numbers mean:
 *
 * - `canvas`: the user's canvas the agent is answering; its numbers are 0-1 of that canvas.
 * - `image`: an image file under the session's folder or a temp folder; its numbers are 0-1 of the image. A still
 *   the user sent sits in conch's own hidden cache, which the check refuses: an agent copies it out first.
 * - `selector`, `quote`: an element, or text, in the linked page. conch finds it in its own view
 *   of the page (the panel or the side panel; never a browser) and places the mark on it, so these take no numbers.
 *
 * (0, 0) is the top left. No colour: conch draws every mark in the agent's own.
 */
export interface ReviewMark {
  id: string;
  kind: ReviewMarkKind;
  frame: { canvas: string } | { image: string } | { selector: string } | { quote: string };
  at?: [number, number];
  to?: [number, number];
  rect?: [number, number, number, number];
  pts?: Array<[number, number]>;
  /** The note that pops beside the mark; for `text`, the text. */
  label?: string;
}

export const REVIEW_MARK_KINDS = ["arrow", "box", "ellipse", "highlight", "text", "pin", "stroke"] as const;
export type ReviewMarkKind = (typeof REVIEW_MARK_KINDS)[number];
export const REVIEW_MARKS_MAX = 12;
export const REVIEW_MARK_POINTS_MAX = 64;
export const REVIEW_MARK_LABEL_MAX = 80;
/** How long each frame may be. A selector or a quote names one thing; past 120 it is a paragraph, not a name. */
export const REVIEW_MARK_FRAME_MAX = { canvas: 200, image: 1024, selector: 120, quote: 120 } as const;
/**
 * Every held deliverable is published on every state change, and the newest twice (`review` and
 * the last of `reviews`), so a scene's marks are bounded as a whole as well as field by field.
 * Eight sessions each holding six, every one at this cap, publish about 230 KB more.
 */
export const REVIEW_MARKS_MAX_BYTES = 4096;

/** The geometry each kind takes on a canvas or an image; every field listed is required. */
const MARK_GEOMETRY: Readonly<Record<ReviewMarkKind, readonly ("at" | "to" | "rect" | "pts")[]>> = {
  arrow: ["at", "to"], // from at, pointing at to
  box: ["rect"],
  ellipse: ["rect"],
  highlight: ["rect"],
  text: ["at"],
  pin: ["at"],
  stroke: ["pts"],
};
const MARK_FIELDS = ["id", "kind", "frame", "at", "to", "rect", "pts", "label"];

/** One line of printable text, 1 to `max` characters, or null. */
function markText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() && value.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
    ? value
    : null;
}

/** From 0 to 1, and so finite: NaN and the infinities fail the comparison. */
const unit = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;
const point = (value: unknown): value is [number, number] => Array.isArray(value) && value.length === 2 && value.every(unit);

function checkReviewMark(value: unknown, hasLink: boolean): { ok: true; mark: ReviewMark } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false, reason }) as const;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return no("must be an object");
  const mark = value as Record<string, unknown>;
  const extra = Object.keys(mark).find((key) => !MARK_FIELDS.includes(key));
  if (extra) return no(`has unknown field "${extra}"`);
  if (typeof mark.id !== "string" || !/^[\w-]{1,32}$/.test(mark.id)) return no("id must be 1 to 32 letters, digits, - or _");
  const kind = REVIEW_MARK_KINDS.find((known) => known === mark.kind);
  if (!kind) return no(`kind must be one of ${REVIEW_MARK_KINDS.join(", ")}`);

  const frame = mark.frame;
  const where = typeof frame === "object" && frame !== null && !Array.isArray(frame) && Object.keys(frame).length === 1
    ? (Object.keys(REVIEW_MARK_FRAME_MAX) as (keyof typeof REVIEW_MARK_FRAME_MAX)[]).find((known) => Object.hasOwn(frame, known))
    : undefined;
  if (!where) return no("frame must be exactly one of {canvas}, {image}, {selector} or {quote}");
  const anchor = markText((frame as Record<string, unknown>)[where], REVIEW_MARK_FRAME_MAX[where]);
  if (!anchor) return no(`frame.${where} must be one line of 1 to ${REVIEW_MARK_FRAME_MAX[where]} characters`);
  if (where === "image" && (!anchor.startsWith("/") || inferDeliverableKind(anchor) !== "image")) {
    return no("frame.image must be the absolute path of an image file");
  }
  const onElement = where === "selector" || where === "quote";
  if (onElement && !hasLink) return no(`frame.${where} names something in the linked page; pass link, or draw on a canvas or an image`);
  if (onElement && kind === "stroke") return no(`a stroke is its pts, so it is drawn on a canvas or an image, not a ${where}`);

  const takes = onElement ? [] : MARK_GEOMETRY[kind];
  for (const field of ["at", "to", "rect", "pts"] as const) {
    if (Object.hasOwn(mark, field) && !takes.includes(field)) {
      return no(onElement
        ? `takes no ${field}: conch places it on what the ${where} names`
        : `(${kind}) takes ${takes.join(" and ")}, not ${field}`);
    }
    if (!Object.hasOwn(mark, field) && takes.includes(field)) return no(`(${kind}) needs ${takes.join(" and ")}`);
  }
  for (const field of ["at", "to"] as const) {
    if (Object.hasOwn(mark, field) && !point(mark[field])) return no(`${field} must be [x, y], each from 0 to 1 of the ${where}`);
  }
  const rect = mark.rect;
  if (rect !== undefined && !(Array.isArray(rect) && rect.length === 4 && rect.every(unit) && rect[2] > 0 && rect[3] > 0)) {
    return no(`rect must be [x, y, width, height], each from 0 to 1 of the ${where}, with a width and height above 0`);
  }
  const pts = mark.pts;
  if (pts !== undefined && !(Array.isArray(pts) && pts.length >= 2 && pts.length <= REVIEW_MARK_POINTS_MAX && pts.every(point))) {
    return no(`pts must be 2 to ${REVIEW_MARK_POINTS_MAX} points [x, y], each from 0 to 1 of the ${where}`);
  }
  const label = Object.hasOwn(mark, "label") ? markText(mark.label, REVIEW_MARK_LABEL_MAX) : undefined;
  if (label === null) return no(`label must be one line of 1 to ${REVIEW_MARK_LABEL_MAX} characters`);
  if (kind === "text" && label === undefined) return no("(text) needs a label: it is the text");
  return {
    ok: true,
    mark: {
      id: mark.id,
      kind,
      frame: { [where]: anchor } as ReviewMark["frame"],
      ...(mark.at !== undefined ? { at: mark.at as [number, number] } : {}),
      ...(mark.to !== undefined ? { to: mark.to as [number, number] } : {}),
      ...(rect !== undefined ? { rect: rect as [number, number, number, number] } : {}),
      ...(pts !== undefined ? { pts: pts as Array<[number, number]> } : {}),
      ...(label !== undefined ? { label } : {}),
    },
  };
}

function checkReviewMarks(value: unknown, hasLink: boolean): { ok: true; marks: ReviewMark[] } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false, reason }) as const;
  if (!Array.isArray(value) || value.length < 1 || value.length > REVIEW_MARKS_MAX) {
    return no(`marks must be a list of 1 to ${REVIEW_MARKS_MAX} marks`);
  }
  const marks: ReviewMark[] = [];
  for (const [index, candidate] of value.entries()) {
    const checked = checkReviewMark(candidate, hasLink);
    if (!checked.ok) return no(`marks[${index}] ${checked.reason}`);
    if (marks.some((mark) => mark.id === checked.mark.id)) return no(`marks[${index}] id "${checked.mark.id}" is taken; each mark needs its own`);
    marks.push(checked.mark);
  }
  const bytes = Buffer.byteLength(JSON.stringify(marks));
  if (bytes > REVIEW_MARKS_MAX_BYTES) {
    return no(`marks are ${bytes} bytes; at most ${REVIEW_MARKS_MAX_BYTES}: fewer marks or points, shorter labels, or three decimals`);
  }
  return { ok: true, marks };
}

/**
 * The images a scene's marks are drawn on, through `checkLocalFile`: an app draws on the image
 * itself, and the phone fetches it, so each passes the rule a linked file does. Async, so it runs
 * where the link is checked (`review_to_front`, and the daemon filing a publication), against the
 * same folders the link is (`reviewLinkScope`). Null when every one passes, else why not.
 */
export async function markImagesRefusal(scene: ReviewScene | undefined, roots: readonly string[]): Promise<string | null> {
  for (const [index, mark] of (scene?.marks ?? []).entries()) {
    if (!("image" in mark.frame)) continue;
    const checked = await checkLocalFile(mark.frame.image, roots);
    if (!checked.ok) {
      return `scene marks[${index}] frame.image ${checked.reason === SAFE_REVIEW_LINK
        ? "must be an existing, non-executable file"
        : checked.reason.replace(/^link /, "")}`;
    }
  }
  return null;
}

/**
 * The one scene check, wherever a scene arrives: `review_to_front`, the
 * daemon's socket, and the saved reviews. Returns the scene as published, or
 * why not. `target.ref` is reserved until conch issues verified surface
 * references, so it is refused rather than silently dropped, and `link` needs
 * a link to open. Its marks are checked here too, all but their images, which
 * need the disk (`markImagesRefusal`).
 */
export function checkReviewScene(
  value: unknown,
  hasLink: boolean,
): { ok: true; scene: ReviewScene } | { ok: false; reason: string } {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const refuse = (reason: string) => ({ ok: false, reason: `scene ${reason}` }) as const;
  if (!record(value)) return refuse("must be an object");
  const extra = Object.keys(value).find((key) => key !== "v" && key !== "target" && key !== "inspect" && key !== "marks");
  if (extra) return refuse(`has unknown field "${extra}"`);
  if (value.v !== 1) return refuse("v must be 1");
  const target = value.target;
  if (!record(target)) return refuse("target must be an object with a kind");
  if (Object.hasOwn(target, "ref")) {
    return refuse("target.ref is not accepted yet: conch does not issue surface references, so omit it");
  }
  const extraTarget = Object.keys(target).find((key) => key !== "kind");
  if (extraTarget) return refuse(`target has unknown field "${extraTarget}"`);
  const kind = REVIEW_SCENE_KINDS.find((known) => known === target.kind);
  if (!kind) return refuse(`target.kind must be one of ${REVIEW_SCENE_KINDS.join(", ")}`);
  if (kind === "link" && !hasLink) return refuse('target.kind "link" needs a link to open; pass link, or use "auto"');
  let inspect: string | undefined;
  if (Object.hasOwn(value, "inspect")) {
    if (typeof value.inspect !== "string") return refuse("inspect must be a string");
    inspect = sanitizeReviewSummary(value.inspect, Infinity);
    if (!inspect) return refuse("inspect must be a non-empty string");
    if (inspect.length > REVIEW_INSPECT_MAX) {
      return refuse(`inspect is ${inspect.length} characters; at most ${REVIEW_INSPECT_MAX}, one short thing to check`);
    }
  }
  const marks = Object.hasOwn(value, "marks") ? checkReviewMarks(value.marks, hasLink) : undefined;
  if (marks && !marks.ok) return refuse(marks.reason);
  return {
    ok: true,
    scene: { v: 1, target: { kind }, ...(inspect !== undefined ? { inspect } : {}), ...(marks ? { marks: marks.marks } : {}) },
  };
}

export const SAFE_REVIEW_LINK =
  "link must be an http(s) URL or an existing, non-executable regular file";

/**
 * A refused link, said twice: `reason` to the agent that sent it (what to do instead), `why` to
 * the person who then sees a deliverable without it (`linkRefusalNote`), as a clause that starts
 * "it". The Mac used to say only "No deliverable link was published for this review." for a link
 * that was given and refused, so a refusal looked like an agent that never published one.
 */
export type LinkRefusal = { ok: false; reason: string; why: string };

/** How a refusal names the folders a link was checked against. */
function sessionFolders(roots: readonly string[]): string {
  return roots.length > 1
    ? `this session's folders (${roots.join(", ")})`
    : `this session's folder (${roots[0] ?? "none known"})`;
}

/** The longest `linkRefusalNote` the daemon files; the socket refuses a longer one. */
export const LINK_REFUSED_MAX = 1000;

/**
 * What the person reads where a deliverable's link was given and refused, in place of "No
 * deliverable link was published for this review.": the link, and why, in one sentence.
 */
export function linkRefusalNote(link: string, why: string): string {
  const shown = link.length > 300 ? `${link.slice(0, 299)}…` : link;
  return sanitizeReviewSummary(`The link ${shown} wasn't published: ${why}.`, LINK_REFUSED_MAX);
}

/** Keys and certificates, in whatever folder. */
const SECRET_FILE = /\.(pem|key|p8|p12|pfx|keychain|keychain-db)$/i;

/**
 * A `.key` is a private key, unless it is a Keynote deck: Keynote saves a deck as one zip, and a
 * PEM or DER key never begins `PK\x03\x04`. Only that signature lets a `.key` through; anything
 * else named `.key` stays refused.
 */
async function isKeynoteDeck(real: string): Promise<boolean> {
  if (!/\.key$/i.test(real)) return false;
  const file = await openFile(real, "r").catch(() => null);
  if (!file) return false;
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await file.read(head, 0, 4, 0);
    return bytesRead === 4 && head.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  } finally {
    await file.close();
  }
}

/**
 * Whether a local file may leave this Mac, and its real path when it may: the ONE check behind
 * both ways one does. A session publishing it (`checkReviewLink`), and every phone read of it
 * (`phone-bridge.ts` `/file`), which runs it again on the disk as it is NOW. Checked at publish
 * alone, a published file swapped for a symlink afterwards was followed wherever it pointed.
 *
 * A file sent to the phone has to be work, not whatever an agent can read. It must be a regular,
 * non-executable file under one of `roots` (the session's folder and the folders it works in) or
 * a temp folder, where screenshots and renders go: `/tmp` or macOS's per-user one, named the same
 * in every process whatever its `$TMPDIR` (temp-folders.ts), since the MCP server and the daemon
 * once disagreed and a publication said "accepted" was dropped. Or conch's own two stores
 * (conch-store.ts, under `~/Library/Application Support/conch`), where `conch_capture` keeps the pages it
 * drew and conch keeps its copies of deliverables that sat in a temp folder: only conch writes
 * there, and it outlives the temp folders' sweeps. Or a Markdown file in the folder of Atlas pages'
 * copies (atlas-copies.ts, `~/Documents/conch-notes/atlas`), which is how an agent shows the user a
 * wiki page wherever it works: Markdown alone, so nothing else kept there is sent anywhere. It must not be hidden or sit in a hidden folder
 * (~/.ssh, ~/.config, ~/.codex, ~/.claude, .env, .git), and it must not be a key or certificate.
 * `.worktrees` is the one hidden folder allowed: a repo's worktrees live there. All of it is
 * judged on the real path, so a symlink can't launder its target.
 */
export async function checkLocalFile(
  path: string,
  roots: readonly string[],
): Promise<{ ok: true; real: string } | LinkRefusal> {
  const real = await realpath(path).catch(() => null);
  const file = real ? await stat(real).catch(() => null) : null;
  if (!real || !file?.isFile() || (file.mode & 0o111) !== 0) {
    const why = !real ? "it does not exist" : !file?.isFile() ? "it is not a regular file" : "it is an executable file";
    return { ok: false, reason: SAFE_REVIEW_LINK, why };
  }
  const allowed = await Promise.all([...roots, ...tempFolders(), ...servedStoreFolders()].map((root) => realpath(root).catch(() => null)));
  const atlas = isMarkdownName(real) ? await realpath(atlasCopiesFolder()).catch(() => null) : null;
  const holds = (root: string | null) => root !== null && real.startsWith(root.endsWith("/") ? root : `${root}/`);
  if (!allowed.some(holds) && !holds(atlas)) {
    const where = sessionFolders(roots);
    return {
      ok: false,
      reason: `link ${real} is outside ${where} and ${describeTempFolders()}, so it is not sent to the phone;`
        + ` publish a copy under ${roots.length > 1 ? "one of those folders" : "your folder"} or /tmp.`
        + " If you actually work in its folder, add it with conch agent folders --add <dir> (not / or your home folder) and publish again",
      why: `it is outside ${where} and the temp folders`,
    };
  }
  if (real.split("/").some((part) => part.startsWith(".") && part !== ".worktrees") || (SECRET_FILE.test(real) && !await isKeynoteDeck(real))) {
    return {
      ok: false,
      reason: `link ${real} is a hidden file, in a hidden folder, or a key or certificate, so it is not`
        + " sent to the phone",
      why: "it is a hidden file, in a hidden folder, or a key or certificate",
    };
  }
  return { ok: true, real };
}

/**
 * Whether a folder may be published as a deliverable (kind `folder`, its tree), and its real path when it may: the
 * rule a linked file passes, for a directory. It must exist, and be one of `roots` (the session's folder and the
 * folders it works in) or inside one, or inside a temp folder. It must not be hidden or in a hidden folder (`.worktrees`
 * aside, as for a file), a package (an app, a document saved as a bundle: `isPackagePath`), or the home folder itself,
 * whose tree is everything you own (the Files tab hides it for the same reason). Judged on the real path, so a symlink
 * can't launder its target. Only the folder is checked here: the apps list it on the Mac when they show it, and the
 * phone is never sent a listing.
 */
export async function checkLocalFolder(
  path: string,
  roots: readonly string[],
): Promise<{ ok: true; real: string } | LinkRefusal> {
  const real = await realpath(path).catch(() => null);
  const found = real ? await stat(real).catch(() => null) : null;
  if (!real || !found?.isDirectory()) {
    return { ok: false, reason: `link ${path} is not a folder that exists`, why: "it is not a folder that exists" };
  }
  const own = (await Promise.all(roots.map((root) => realpath(root).catch(() => null)))).filter((root): root is string => Boolean(root));
  const temp = (await Promise.all(tempFolders().map((root) => realpath(root).catch(() => null)))).filter((root): root is string => Boolean(root));
  const under = (root: string) => real.startsWith(root.endsWith("/") ? root : `${root}/`);
  if (!own.some((root) => real === root || under(root)) && !temp.some(under)) {
    const where = sessionFolders(roots);
    return {
      ok: false,
      reason: `link ${real} is outside ${where} and ${describeTempFolders()}, so conch won't show it;`
        + ` publish a folder under ${roots.length > 1 ? "one of those" : "your own"}.`
        + " If you actually work in that folder, add it with conch agent folders --add <dir> (not / or your home folder) and publish again",
      why: `it is outside ${where} and the temp folders`,
    };
  }
  if (real === "/" || real === await realpath(homedir()).catch(() => homedir())) {
    return {
      ok: false,
      reason: `link ${real} is the home folder, a tree of everything you own; publish the project folder inside it`,
      why: "it is the home folder, a tree of everything you own",
    };
  }
  if (real.split("/").some((part) => part.startsWith(".") && part !== ".worktrees")) {
    return { ok: false, reason: `link ${real} is a hidden folder, or in one, so conch won't show it`, why: "it is a hidden folder, or in one" };
  }
  if (isPackagePath(real)) {
    const why = "it is a package (an app or a document saved as a bundle), not a folder of work";
    return { ok: false, reason: `link ${real} is a package (an app or a document saved as a bundle), not a folder of work`, why };
  }
  return { ok: true, real };
}

/** How long one raw `focus` path may be before it is resolved; `checkFocusShape` caps what is published. */
const FOCUS_RAW_MAX = 1024;

/**
 * A folder deliverable's `focus`, resolved against the folder on the disk as it is now: each path relative to the
 * folder, or absolute inside it (by the path it was published at or its real one). Each must exist, and its real path
 * must be inside the folder's real path: no `..` part at all, and no symlink out, whatever it points at. Returned as
 * published: relative to the folder's real path, POSIX, and through `checkFocusShape`'s caps. The same check runs where
 * the MCP server takes it and where the daemon files it, so a raw socket write gains nothing.
 */
export async function resolveReviewFocus(
  folder: string,
  focus: unknown,
): Promise<{ ok: true; focus: string[] } | { ok: false; reason: string }> {
  const refuse = (reason: string) => ({ ok: false, reason: `focus${reason.startsWith("[") ? "" : " "}${reason}` }) as const;
  if (!Array.isArray(focus) || focus.length === 0 || focus.length > FOCUS_MAX) {
    return refuse(`must be 1 to ${FOCUS_MAX} paths inside the folder`);
  }
  const root = await realpath(folder).catch(() => null);
  if (!root || !(await stat(root).catch(() => null))?.isDirectory()) return refuse(`needs the folder ${folder} to exist`);
  const resolved: string[] = [];
  for (const [index, raw] of focus.entries()) {
    const path = typeof raw === "string" ? raw.trim() : "";
    if (!path || path.length > FOCUS_RAW_MAX || path.includes("\0")) return refuse(`[${index}] must be a non-empty path`);
    // Refused before anything resolves: a path that walks out and back in is not a path in the folder.
    if (path.split(/[\\/]/).includes("..")) return refuse(`[${index}] ${path} has a .. part; name the path inside the folder`);
    const real = await realpath(isAbsolute(path) ? path : join(folder, path)).catch(() => null);
    if (!real) return refuse(`[${index}] ${path} is not in the folder`);
    if (real === root || !real.startsWith(`${root}/`)) {
      return refuse(`[${index}] ${path} is ${real === root ? "the folder itself" : `outside the folder (${real})`}`);
    }
    const inside = relative(root, real);
    if (!resolved.includes(inside)) resolved.push(inside);
  }
  return checkFocusShape(resolved);
}

/**
 * The one link check for every way a session publishes: `review_to_front`, the
 * `conch:review` marker, and the daemon filing either. Returns the link as
 * published (an http(s) URL unchanged, a file made absolute against `cwd` so the
 * apps open the file that was checked rather than resolving it against their own
 * cwd), or why it is not safe to hand an app and the phone. A local link must sit
 * under one of `roots`, the session's folders (`reviewLinkScope`), or a temp
 * folder. A folder passes `checkLocalFolder` and says so (`folder`): it is
 * published as its tree (kind `folder`).
 */
export async function checkReviewLink(
  link: string,
  cwd: string,
  roots: readonly string[] = [cwd],
): Promise<{ ok: true; link: string; folder?: true } | LinkRefusal> {
  const refused = (why: string): LinkRefusal => ({ ok: false, reason: SAFE_REVIEW_LINK, why });
  const trimmed = link.trim();
  if (!trimmed) return refused("it is empty");
  let url: URL | undefined;
  try {
    url = new URL(trimmed);
  } catch {
    // Not a URL; it may still be a filesystem path.
  }
  if (url) {
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname
      ? { ok: true, link: trimmed }
      : refused(`it is a ${url.protocol} link, not an http(s) URL or a file path`);
  }
  const path = resolve(cwd, trimmed);
  const checked = await checkLocalFile(path, roots);
  if (checked.ok) return { ok: true, link: path };
  if (!(await stat(path).catch(() => null))?.isDirectory()) return checked;
  const folder = await checkLocalFolder(path, roots);
  return folder.ok ? { ok: true, link: path, folder: true } : folder;
}

/** Last `conch:review …` marker line in a reply, or null. */
export function parseReviewRequest(text: string): { summary: string; link?: string } | null {
  let match: RegExpExecArray | null = null;
  for (const candidate of text.matchAll(REVIEW_MARKER)) match = candidate;
  if (!match) return null;
  const summary = sanitizeReviewSummary(match[1]!);
  if (!summary) return null;
  return { summary, ...(match[2] ? { link: match[2] } : {}) };
}

/** A `conch:review` line's review, with its link checked (`checkReviewLink`). */
export interface PublishableReview {
  summary: string;
  /** The link as published. */
  link?: string;
  /** The link the line gave, and why it was not published: the summary is still filed, without it. */
  refused?: { link: string; reason: string; why: string };
}

/**
 * A marker's review with its link through `checkReviewLink`: an unsafe link is dropped and the
 * summary kept, and the refusal comes back with it (`refused`) so the hook can say so, where it
 * used to vanish.
 */
export async function parsePublishableReview(
  text: string,
  cwd: string,
  roots: readonly string[] = [cwd],
): Promise<PublishableReview | null> {
  const review = parseReviewRequest(text);
  if (!review?.link) return review;
  const checked = await checkReviewLink(review.link, cwd, roots);
  return checked.ok
    ? { summary: review.summary, link: checked.link }
    : { summary: review.summary, refused: { link: review.link, reason: checked.reason, why: checked.why } };
}

const SUMMARY_PROMPT = [
  "In one spoken sentence under 120 characters, summarize what this coding-assistant reply accomplished or is asking for.",
  "Use plain words, no markdown, and no preamble:",
].join(" ");

export interface SpokenSnippetOptions {
  summarize?: boolean;
  askClaude?: (
    prompt: string,
    options?: { timeoutMs?: number; maxChars?: number },
  ) => Promise<string | null>;
}

export async function spokenSnippet(
  transcriptPath: string,
  sentences: number,
  maxChars: number,
  options: SpokenSnippetOptions = {},
): Promise<string> {
  // The Stop hook can fire before the final text is flushed to the
  // transcript; a couple of short retries beat announcing a stale line.
  for (let attempt = 0; attempt < 3; attempt++) {
    const text = await lastAssistantText(transcriptPath);
    if (text) {
      const plain = stripMarkdown(text);
      const fallback = firstSentences(plain, sentences, maxChars);
      if (!options.summarize || plain.length <= maxChars || !options.askClaude) {
        return fallback;
      }
      try {
        const summary = await options.askClaude(
          `${SUMMARY_PROMPT}\n\n${plain.slice(-6000)}`,
          { maxChars: 160 },
        );
        return summary?.trim() || fallback;
      } catch {
        return fallback;
      }
    }
    await Bun.sleep(400);
  }
  return "";
}
