/**
 * The conversation, as a thing both apps can render.
 *
 * Everything conch showed until now was ONE string: `lastAssistantText` flattened
 * a whole turn into the latest reply, and the apps replaced it wholesale every
 * turn. That single decision is why long answers arrive as fragments, why the
 * previous reply vanishes when a new turn starts, and why "show work" is a list
 * of dead links rather than the tool calls it describes.
 *
 * Shape (the user's, and it is the right one): an ordered stack of keys plus a
 * map from key to content.
 *
 *     order: ["a", "b", "c"]          items: { a: …, b: …, c: … }
 *
 * Two operations, and the second is the one an append-only log cannot express:
 *   - APPEND a new key when a message starts
 *   - MUTATE the value at the last key while it streams
 *
 * Stable keys are not merely convenient. SwiftUI's `ForEach` re-measures and
 * rebuilds any row whose identity changes, so identity IS the scroll-jank fix:
 * with stable ids, appending to the end leaves every existing row untouched.
 *
 * The same shape serves the wire. Sending `order` plus only the items whose
 * `rev` changed is what stops a growing conversation being re-sent to the phone
 * over a metered relay on every render.
 */

import { withoutCodexCitations } from "./codex-citations.ts";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  SUBAGENT_ROW_PREFIX,
  parseTaskNotice,
  resumedAgentOf,
  sidechainTranscriptPath,
  subagentRowId,
  taskNotificationText,
} from "./agent-activity.ts";
import { conchHome } from "./home.ts";
import {
  CONCH_REPLY_NAME,
  SEND_MESSAGE_TOOL,
  conchMessageCommand,
  conchMessageDelivery,
  crossSessionDeliveryNotice,
  receivedPeerMessage,
  resolvePeer,
  sendMessageDelivery,
  sentPeerMessage,
  type PeerDirectory,
  type PeerMessage,
} from "./peer-messages.ts";
import { isWindowKey } from "./window-key.ts";

export type { PeerMessage } from "./peer-messages.ts";

export type ConversationItemKind =
  | "user"
  | "assistant"
  | "thinking"
  | "tool"
  | "material"
  | "review";

export type ConversationMaterialKind =
  | "image"
  | "document"
  | "system_note"
  | "interruption"
  | "command_output"
  | "task"
  /** A message from another agent session; the item's `peer` says who. */
  | "peer_message";

export interface ConversationMaterial {
  kind: ConversationMaterialKind;
  title: string;
  detail?: string;
  /** Exact local Mac path; the phone bridge scopes downloads to published paths. */
  path?: string;
  /** Small transcript-embedded images can render without materialising a file. */
  dataUrl?: string;
  status?: "done" | "error";
}

export interface ConversationToolDetail {
  /** What sort of operation this was, so a viewer can render it as one. */
  kind?: ToolKind;
  name: string;
  /** Provider wire name retained for evidence joins; renderers should use name. */
  wireName?: string;
  status: "running" | "done" | "error";
  /** Tool output, kept separate so a viewer can collapse it. */
  result?: string;
  /**
   * The subagent this Task/Agent call started (C4): its row id, and its own
   * transcript once the reader knows where the parent's lives. A viewer can
   * open that transcript from the block that started it — the row for a
   * finished agent is gone, but the file is not.
   *
   * `waiting`: it stopped with background work of its own still running, and is still out (Claude Code's "is waiting
   * on its own background work"). `stopped`: why it ended, when not by finishing ("stopped: usage limit"); a
   * SendMessage that resumes it clears both, at `resumedAt` (epoch-ms).
   */
  subagent?: { id: string; transcriptPath?: string; waiting?: true; stopped?: string; resumedAt?: number };
}

export interface ConversationItem {
  /** Stable across renders. Both formats supply one; index is the fallback. */
  id: string;
  /** Bumped whenever content changes, so the wire can send only what moved. */
  rev: number;
  kind: ConversationItemKind;
  /** Markdown, never flattened for speech — viewers render, the speaker strips. */
  text: string;
  at?: number;
  tool?: ConversationToolDetail;
  /** Present when this row IS a plan, so viewers render a checklist. */
  plan?: PlanStep[];
  /** Present when the agent is WAITING on you to choose. */
  question?: AgentQuestion;
  /**
   * Every question in the call, when it asks more than one (`question` is the
   * first). Claude Code shows them as tabs and records nothing until all are
   * answered, so a viewer that knows only the first cannot tell which one the
   * terminal is on.
   */
  questions?: AgentQuestion[];
  /** Present when this row changed a file, so viewers can show the lines. */
  change?: FileChange;
  /** Machine-authored context rendered as itself rather than as something the user said. */
  material?: ConversationMaterial;
  review?: { summary: string; link?: string };
  /** Present when this row is something the user sent through conch itself, summed up (`SentReceipt`). */
  receipt?: SentReceipt;
  /**
   * Present when this row is a message between agent sessions (peer-messages.ts): one another session sent this
   * one (a `material` row, never `user`, so nothing reads it as the user's), or one this session sent (its `tool` row).
   */
  peer?: PeerMessage;
}

export interface Conversation {
  sessionId: string;
  /** The key stack, oldest first. */
  order: string[];
  items: Record<string, ConversationItem>;
  /**
   * True when this is one window of a session that has two, and nothing exact
   * said which branch of the shared transcript is this window's — so it is
   * the whole file, and a viewer should say so (A8).
   */
  shared?: boolean;
}

export function emptyConversation(sessionId = ""): Conversation {
  return { sessionId, order: [], items: {} };
}

export type ConversationFormat = "claude" | "codex";

/** Put an item in, preserving `rev` semantics: a changed value is a new revision. */
export function upsertConversationItem(
  conversation: Conversation,
  item: Omit<ConversationItem, "rev">,
): void {
  const existing = conversation.items[item.id];
  if (!existing) {
    conversation.order.push(item.id);
    conversation.items[item.id] = { ...item, rev: 1 };
    return;
  }
  const unchanged = existing.text === item.text
    && existing.kind === item.kind
    && existing.tool?.status === item.tool?.status
    && existing.tool?.result === item.tool?.result
    // An agent waiting, stopped or resumed changes its block without changing its status (2026-11-12).
    && JSON.stringify(existing.tool?.subagent) === JSON.stringify(item.tool?.subagent)
    && JSON.stringify(existing.material) === JSON.stringify(item.material)
    && JSON.stringify(existing.receipt) === JSON.stringify(item.receipt)
    && JSON.stringify(existing.peer) === JSON.stringify(item.peer);
  if (unchanged) return;
  conversation.items[item.id] = { ...item, rev: existing.rev + 1 };
}

/**
 * The question a picker on screen is asking, when the transcript doesn't hold it
 * yet (Claude Code 2.1.280 may write an AskUserQuestion call only once it is
 * answered): added as the running question row it will become, so every card
 * that answers transcript questions answers this one. Nothing is added while the
 * conversation already has a running question.
 */
export function withHeldQuestion(
  conversation: Conversation,
  held: { id: string; questions: AgentQuestion[] } | null,
): Conversation {
  if (!held?.questions.length || latestAnswerableQuestions(conversation).length) return conversation;
  const first = held.questions[0]!;
  upsertConversationItem(conversation, {
    id: `tool:${held.id}`,
    kind: "tool",
    text: first.question,
    tool: { name: "AskUserQuestion", wireName: "AskUserQuestion", kind: "question", status: "running" },
    question: first,
    ...(held.questions.length > 1 ? { questions: held.questions } : {}),
  });
  return conversation;
}

/**
 * A block's words: `text` on a text block, `thinking` on a thinking block. Claude Code keeps a thinking block's
 * words in `thinking`, and this read `text` for every kind, so no Claude thinking ever reached a conversation. In
 * 2.1.280 that is where a turn's running commentary often lands ("I found the issue: …", between tool calls), and
 * a long turn read as nothing but "Worked … steps" (2026-10-02). A redacted block's `thinking` is empty and
 * still makes no row.
 */
function textFromClaudeParts(parts: any[], type: string): string {
  return parts
    .filter((part) => part?.type === type)
    .map((part) => (typeof part[type] === "string" && type !== "text" ? part[type] : typeof part.text === "string" ? part.text : ""))
    .join("\n")
    .trim();
}

/**
 * Machine-written content that Claude Code files under `type: "user"`.
 *
 * The same disguise as tool results, and just as misleading: a
 * `<task-notification>` telling you a background command was killed rendered as
 * a message YOU had sent: the user asked why conch showed them sending
 * messages like <task-notification> that they never sent.
 *
 * Returns an explicit material shape. Renderers can now distinguish an image,
 * interruption, system note, command output, and task without either assigning
 * it to the user or extending another suppression list.
 */
/**
 * Pasted text as Claude Code records it (2.1.280): `\n\n<pasted_content id="6a36">\n…\n</pasted_content
 * id="6a36">\n`. conch pastes every long message, so each one showed its tags, and the app's "Sent"
 * bubble, which gives way only to the same words, stayed beside it: the message appeared twice.
 */
export function unwrapPastedContent(text: string): string {
  return text.includes("<pasted_content ") ? text.replace(PASTED_CONTENT, "$2").trim() : text;
}
const PASTED_CONTENT = /<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">/g;

/** A compaction summary or a meta record, as the note it is; null for anything the user said. */
function claudeOwnRecord(entry: any, text: string): ConversationMaterial | null {
  const detail = text.replace(/^\s*<local-command-caveat>([\s\S]*?)<\/local-command-caveat>/, "$1").trim();
  if (entry.isCompactSummary === true) return { kind: "system_note", title: "Earlier conversation summarised", detail };
  if (entry.isMeta === true) return { kind: "system_note", title: "Added by Claude Code", detail };
  return null;
}

export function classifyInjectedUserText(
  text: string,
): ConversationMaterial | null {
  const head = text.trimStart();
  if (head.startsWith("<task-notification>")) {
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim() ?? "";
    const status = /<status>([\s\S]*?)<\/status>/.exec(text)?.[1]?.trim() ?? "";
    return {
      kind: "task",
      title: "Background task",
      detail: summary || status || "Background task finished",
      // "killed" and "failed" are not successes; anything else reads as done.
      status: /kill|fail|error/i.test(status) ? "error" : "done",
    };
  }
  const wrapper = /^<(system-reminder|local-command-stdout|local-command-stderr|command-name|command-message)>([\s\S]*?)<\/\1>/.exec(head);
  if (wrapper) {
    const tag = wrapper[1]!;
    const detail = wrapper[2]!.trim();
    if (tag === "system-reminder") {
      return { kind: "system_note", title: "System note", ...(detail ? { detail } : {}) };
    }
    const error = tag === "local-command-stderr";
    return {
      kind: "command_output",
      title: tag === "command-name" ? "Local command" : error ? "Local command error" : "Local command output",
      ...(detail ? { detail } : {}),
      status: error ? "error" : "done",
    };
  }
  // Claude Code writes this itself when you interrupt; it is an artifact of the
  // interruption, not a thing you said.
  if (/^\[Request interrupted by user/.test(head)) {
    return { kind: "interruption", title: "Request interrupted", detail: head };
  }
  // The note Claude Code attaches after an agent READS an image — it describes the
  // file that was just looked at, and is filed under the user's name because that
  // is where tool results live. The user saw their own conversation claiming they
  // had said "[Image: original 2880x1640, displayed at 2000x1139...]". Same shape
  // as the task-notification bug: machine text wearing a person's voice.
  if (/^\[Image: /.test(head)) {
    return { kind: "image", title: "Image", detail: head };
  }
  return null;
}

const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "svg",
]);
const DOCUMENT_EXTENSIONS = new Set(["pdf", "txt", "md", "markdown"]);
const MAX_INLINE_IMAGE_BASE64 = 512 * 1024;

function pathMaterial(line: string): ConversationMaterial | null {
  const path = line.trim();
  if (!path.startsWith("/") || /[\u0000-\u001f]/.test(path)) return null;
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  if (IMAGE_EXTENSIONS.has(extension)) {
    return { kind: "image", title: path.split("/").pop() || "Image", path };
  }
  if (DOCUMENT_EXTENSIONS.has(extension)) {
    return { kind: "document", title: path.split("/").pop() || "Document", path };
  }
  return null;
}

function splitMaterialPaths(text: string): { text: string; materials: ConversationMaterial[] } {
  const kept: string[] = [];
  const materials: ConversationMaterial[] = [];
  for (const line of text.split("\n")) {
    const material = pathMaterial(line);
    if (material) materials.push(material);
    else kept.push(line);
  }
  return { text: kept.join("\n").trim(), materials };
}

/**
 * Something the user sent through conch itself, as the one line they need to see.
 *
 * A canvas, a Show and a video from the phone or the Mac each reach the session as one message written for the agent:
 * the picture's path, the files beside it, how to draw an answer back. Rendered as it was written, their own
 * conversation showed them a 320 pt picture of the screen they were already looking at, under the agent's instructions.
 * The user said there was no need for a picture, in the conversation, of the work they could already see behind it,
 * and that it was repetitive.
 *
 * So the apps get this instead: what it was, their own words from it, a thumbnail, and what a click opens. The
 * transcript is untouched; the agent still reads every line.
 */
export interface SentReceipt {
  kind: "canvas" | "show" | "video";
  /** "Marked up Invite page", "Showed Invite page · 0:23", "Sent a video · 0:42". */
  title: string;
  /** What is in it, a line each: the counts, then his notes or what he said, quoted and cut short. */
  detail?: string;
  /** The picture: the canvas's flat.png, a Show's first frame, a video's contact sheet. */
  thumb?: string;
  /** What a click opens: the picture, or the recording itself. */
  open?: string;
}

/**
 * Where conch keeps what these messages point at: `~/.cache/conch/canvas/<uuid>/` for a canvas and a Show
 * (`CanvasFolder`), `~/.cache/conch/uploads/` for what the phone sent (`phone-uploads.ts`) and a video's contact sheet
 * from the Mac's composer. A message is a receipt only when its paths are there: conch wrote those files, so the words
 * around them are conch's too.
 */
function conchFolders(): { canvas: string; uploads: string } {
  const data = join(conchHome(), ".cache", "conch");
  return { canvas: join(data, "canvas"), uploads: join(data, "uploads") };
}

const CANVAS_ID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/** The canvas folder `path` is in when it is `<canvas>/<uuid>/<name>` with a name `file` accepts; else null. */
function canvasFolderOf(path: string, file: RegExp): string | null {
  const { canvas } = conchFolders();
  if (!path.startsWith(`${canvas}/`)) return null;
  const [id, name, ...rest] = path.slice(canvas.length + 1).split("/");
  return !rest.length && id && CANVAS_ID.test(id) && name && file.test(name) ? join(canvas, id) : null;
}

/** Whether `path` is a file the phone sent with an extension `file` accepts (`sanitizeUploadId` names them). */
function isPhoneUpload(path: string, file: RegExp): boolean {
  const { uploads } = conchFolders();
  return path.startsWith(`${uploads}/`) && /^[A-Za-z0-9_-]{6,64}\.[a-z0-9]+$/.test(path.slice(uploads.length + 1))
    && file.test(path);
}

/** "Invite page (http://localhost:3000/invite)" as "Invite page": where it was is for the agent (`CanvasController.label`). */
function withoutPlace(label: string): string {
  return /^(.+?) \((?:[a-z][a-z0-9+.-]*:\/\/|\/|~\/).*\)$/i.exec(label)?.[1] ?? label;
}

/** One line, no longer than `max`, cut with an ellipsis. */
function clipped(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

const quoted = (words: string, max: number) => `“${clipped(words, max)}”`;
const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
/** His notes, a line each, as many as a quiet row holds. */
const noteLines = (notes: readonly string[]) => notes.slice(0, 2).map((note) => quoted(note, 80));

/** The line an agent answered a canvas by, as the Mac's canvas wrote it until it went (2026-11-11), and the canvas it names. */
const CANVAS_ANSWER = /^To mark your answer on this canvas, frame your marks \{canvas: "([^"]+)"\}\.$/;
/** A frame or a spoken line's time (`CanvasStoryboard.stamp`), then what is there. */
const STAMP = String.raw`\[\d+:\d{2}\]`;
const SHOW_FRAME = new RegExp(`^${STAMP} (.+?) — (.*)$`);
const VIDEO_FRAME = new RegExp(`^${STAMP} frame \\d{2,} — `);
const SPOKEN = new RegExp(`^${STAMP} (.*)$`);
/** What a video's message says of its sound (`VideoStoryboard.unheard`). */
const VIDEO_UNHEARD = "No transcript: conch sends a video's frames, not its sound.";

type ReceiptBlock = { end: number; receipt: SentReceipt };

/**
 * A canvas sent as a still, as the Mac's canvas wrote it until it went (2026-11-11): its flat.png on its own line,
 * "[canvas] The user marked up …", his notes by number, where the clean screen and the marks are, and how to answer on it.
 */
function canvasStill(lines: readonly string[], start: number): ReceiptBlock | null {
  const picture = lines[start]!;
  const folder = canvasFolderOf(picture, /^flat\.png$/);
  const said = folder ? /^\[canvas\] (?:The user|Tyler) marked up (.+)\.$/.exec(lines[start + 1] ?? "") : null;
  if (!folder || !said) return null;
  let at = start + 2;
  const notes: string[] = [];
  for (let note; (note = /^\d+\. .+?: "(.*)"$/.exec(lines[at] ?? "")); at += 1) notes.push(note[1]!);
  const marks = join(folder, "canvas.json");
  const rest = lines[at] ?? "";
  const withScreen = rest === `Clean screen + marks: ${join(folder, "raw.png")}, ${marks}`;
  const alone = rest.startsWith("conch can't see the screen") && rest.endsWith(`. Marks: ${marks}`);
  const answer = CANVAS_ANSWER.exec(lines[at + 1] ?? "");
  if (!(withScreen || alone) || answer?.[1]?.toUpperCase() !== folder.split("/").pop()!.toUpperCase()) return null;
  const detail = [notes.length ? counted(notes.length, "note") : "", ...noteLines(notes)].filter(Boolean).join("\n");
  return {
    end: at + 1,
    receipt: {
      kind: "canvas",
      title: `Marked up ${withoutPlace(said[1]!)}`,
      ...(detail ? { detail } : {}),
      thumb: picture,
      open: picture,
    },
  };
}

/**
 * A Show, as the Mac wrote it until it went (2026-11-11): "[canvas] The user showed … (0:23).", its storyboard, a line a
 * frame with what he said there, the recording, and how to answer on its canvas. Every file in the one canvas folder.
 */
function canvasShow(lines: readonly string[], start: number): ReceiptBlock | null {
  const showed = /^\[canvas\] (?:The user|Tyler) showed (.+) \((\d+:\d{2})\)\.$/.exec(lines[start]!);
  const storyboard = showed ? /^Storyboard: (.+)$/.exec(lines[start + 1] ?? "")?.[1] : undefined;
  const folder = storyboard ? canvasFolderOf(storyboard, /^storyboard\.md$/) : null;
  if (!showed || !folder) return null;
  let at = start + 2;
  const frames: string[] = [];
  const words: string[] = [];
  const notes: string[] = [];
  for (let frame; (frame = SHOW_FRAME.exec(lines[at] ?? "")); at += 1) {
    if (canvasFolderOf(frame[1]!, /^frame-\d{2,}\.png$/) !== folder) return null;
    frames.push(frame[1]!);
    const heard = /^"(.*?)" · (.*)$/.exec(frame[2]!);
    if (heard?.[1]) words.push(heard[1]);
    for (const note of (heard?.[2] ?? frame[2]!).matchAll(/: "([^"]*)"/g)) if (note[1]) notes.push(note[1]);
  }
  const recording = join(folder, "show.mp4");
  if (!frames.length || lines[at] !== `The recording, for people (agents can't watch video): ${recording}`) return null;
  if (!CANVAS_ANSWER.test(lines[at + 1] ?? "")) return null;
  // What he said over it; a silent Show, his notes.
  const detail = words.length ? quoted(words.join(" "), 140) : noteLines(notes).join("\n");
  return {
    end: at + 1,
    receipt: {
      kind: "show",
      title: `Showed ${withoutPlace(showed[1]!)} · ${showed[2]}`,
      ...(detail ? { detail } : {}),
      thumb: frames[0],
      open: recording,
    },
  };
}

/**
 * A video from the phone or the Mac's composer (`VideoStoryboard.prompt`): "[video] The user sent a video from their phone
 * (0:42).", its contact sheet and a line a frame, that its sound isn't sent, and the video. The contact sheet is conch's,
 * in its uploads folder, either way. From the phone the video is one it uploaded there too; from the Mac it is the file
 * he dropped, wherever it is, and one longer than two minutes says how much of it was read.
 *
 * Until 2026-11-12 a video's sound was transcribed, and its message said "frames and words" and ended with what he said,
 * timed, in place of the line about its sound. Those messages are still in every conversation sent before then, so they
 * are read too, and their words are the receipt's detail.
 */
function sentVideo(lines: readonly string[], start: number): ReceiptBlock | null {
  const sent = /^\[video\] (?:The user|Tyler) sent a video from (?:their|his) (phone|Mac) \((\d+:\d{2})\)\.(?: The frames(?: and words)? below are its first \d+:\d{2}\.)?$/
    .exec(lines[start]!);
  const sheet = sent
    ? /^Contact sheet: (.+) — (\d+) frames?, left to right and down, each stamped with its time:$/.exec(lines[start + 1] ?? "")
    : null;
  if (!sent || !sheet || !isPhoneUpload(sheet[1]!, /\.(jpg|png)$/)) return null;
  let at = start + 2;
  for (let frame = 0; frame < Number(sheet[2]); frame += 1, at += 1) {
    if (!VIDEO_FRAME.test(lines[at] ?? "")) return null;
  }
  const words: string[] = [];
  if (lines[at] === "What he said:") {
    for (let line; (line = SPOKEN.exec(lines[at + 1] ?? "")); at += 1) words.push(line[1]!);
    at += 1;
  } else if (lines[at] === VIDEO_UNHEARD) {
    at += 1;
  }
  const video = /^The video itself, for people \(agents can't watch video\): (.+)$/.exec(lines[at] ?? "")?.[1];
  if (!video || !(sent[1] === "Mac" ? isAbsolute(video) : isPhoneUpload(video, /\.mp4$/))) return null;
  return {
    end: at,
    receipt: {
      kind: "video",
      title: `Sent a video · ${sent[2]}`,
      ...(words.length ? { detail: quoted(words.join(" "), 140) } : {}),
      thumb: sheet[1]!,
      open: video,
    },
  };
}

/**
 * Take what conch sent out of a message of the user's: each canvas, Show and video it carries becomes a receipt,
 * and the lines around them — their own words, a picture they pasted — are left as they were. A block that is not
 * exactly conch's format is left as it was too, so the worst a changed format can do is show what it always showed.
 */
export function splitSentReceipts(text: string): { text: string; receipts: SentReceipt[] } {
  // "The user" since 2026-12-05; the name conch's first user had, in what was sent before then, is still read.
  if (!/\[(?:canvas|video)\] (?:The user|Tyler) /.test(text)) return { text, receipts: [] };
  const lines = text.split("\n");
  const trimmed = lines.map((line) => line.trim());
  const kept: string[] = [];
  const receipts: SentReceipt[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const block = canvasStill(trimmed, index) ?? canvasShow(trimmed, index) ?? sentVideo(trimmed, index);
    if (!block) {
      kept.push(lines[index]!);
      continue;
    }
    receipts.push(block.receipt);
    index = block.end;
  }
  return receipts.length ? { text: kept.join("\n").trim(), receipts } : { text, receipts: [] };
}

/** A receipt as words, for anything that reads only an item's text: an older app, the overlay, a search. */
function receiptText(receipt: SentReceipt): string {
  return receipt.detail ? `${receipt.title}\n${receipt.detail}` : receipt.title;
}

/**
 * A message's receipts as rows of the user's. A message that is nothing but one is that row, under the message's own
 * id; beside their words, each is its own row after them, as a picture they pasted is.
 */
function upsertReceipts(
  conversation: Conversation,
  id: string,
  receipts: readonly SentReceipt[],
  alone: boolean,
  at: number | undefined,
): void {
  for (const [index, receipt] of receipts.entries()) {
    upsertConversationItem(conversation, {
      id: alone && index === 0 ? id : `${id}:receipt:${index}`,
      kind: "user",
      text: receiptText(receipt),
      at,
      receipt,
    });
  }
}

/** The user's own marks on a canvas they sent, read from its canvas.json once (`attachCanvasCounts`). */
const canvasCounts = new Map<string, { marks: number; notes: number } | null>();
const MAX_CANVAS_COUNTS = 256;

/**
 * Put the count of the user's marks on each canvas receipt: "2 marks · 1 note". The message names only the notes with
 * words in them, so the rest are counted from the canvas.json beside the picture — once, since a sent canvas does
 * not change. The reducer reads lines, never files, so this runs once per read, as `attachSidechainPaths` does.
 *
 * It replaces a receipt's row rather than writing into it: the row may be shared with the cached build of an
 * unchanged transcript (`readConversationTail`), and the next read starts from that build again.
 */
export async function attachCanvasCounts(conversation: Conversation): Promise<void> {
  for (const key of conversation.order) {
    const item = conversation.items[key];
    const receipt = item?.receipt;
    if (!item || receipt?.kind !== "canvas" || !receipt.thumb) continue;
    const marks = join(dirname(receipt.thumb), "canvas.json");
    if (!canvasCounts.has(marks)) {
      if (canvasCounts.size >= MAX_CANVAS_COUNTS) canvasCounts.delete(canvasCounts.keys().next().value!);
      canvasCounts.set(marks, await Bun.file(marks).json().then((document) => {
        const his = (document?.marks as any[] ?? []).filter((mark) => mark?.author === "you");
        const notes = his.filter((mark) => mark.kind === "note" && String(mark.text ?? "").trim()).length;
        return { marks: his.filter((mark) => mark.kind !== "note").length, notes };
      }).catch(() => null));
    }
    const counts = canvasCounts.get(marks);
    if (!counts) continue;
    const said = (receipt.detail ?? "").split("\n").filter((line) => line.startsWith("“"));
    const summary = [counts.marks ? counted(counts.marks, "mark") : "", counts.notes ? counted(counts.notes, "note") : ""]
      .filter(Boolean).join(" · ");
    const detail = [summary, ...said].filter(Boolean).join("\n");
    const marked = detail ? { ...receipt, detail } : receipt;
    conversation.items[key] = { ...item, receipt: marked, text: receiptText(marked) };
  }
}

/**
 * Where a picture too big to send inline is kept, so the conversation can still show it: a file the Mac draws from its
 * path and the phone fetches through the bridge, as any material with a path. A screenshot dropped on the composer is
 * ~0.5 MB of base64 and more, over MAX_INLINE_IMAGE_BASE64, and showed as "Image attachment" with no picture
 * (2026-10-09: the user reported images not showing as images in the chat). Named by the picture's own hash, so a
 * transcript read again writes nothing new; the oldest go past MAX_CACHED_IMAGES.
 */
export function conversationImagesDir(): string {
  return process.env.CONCH_CONVERSATION_IMAGES_DIR
    || join(process.env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "conversation-images");
}
const MAX_CACHED_IMAGES = 400;
const IMAGE_EXTENSION_FOR: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp",
};
const cachedImagePaths = new Map<string, string>();

function cachedAttachmentImage(mediaType: string, data: string): string | undefined {
  const extension = IMAGE_EXTENSION_FOR[mediaType.toLowerCase()];
  if (!extension) return undefined;
  const memo = `${data.length}:${data.slice(0, 96)}:${data.slice(-96)}`;
  const known = cachedImagePaths.get(memo);
  if (known && existsSync(known)) return known;
  try {
    const dir = conversationImagesDir();
    const path = join(dir, `${createHash("sha256").update(data).digest("hex").slice(0, 32)}.${extension}`);
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, Buffer.from(data, "base64"), { mode: 0o600 });
      pruneCachedImages(dir);
    }
    cachedImagePaths.set(memo, path);
    return path;
  } catch {
    return undefined;
  }
}

function pruneCachedImages(dir: string): void {
  try {
    const files = readdirSync(dir).map((name) => join(dir, name));
    if (files.length <= MAX_CACHED_IMAGES) return;
    const oldestFirst = files
      .map((path) => ({ path, at: statSync(path).mtimeMs }))
      .sort((a, b) => a.at - b.at);
    for (const { path } of oldestFirst.slice(0, files.length - MAX_CACHED_IMAGES)) unlinkSync(path);
  } catch {}
}

function attachmentMaterial(part: any): ConversationMaterial | null {
  if (part?.type !== "image" && part?.type !== "document") return null;
  const image = part.type === "image";
  const source = part.source;
  const mediaType = typeof source?.media_type === "string" ? source.media_type : "image/png";
  const data = typeof source?.data === "string" ? source.data : "";
  const inline = image && data && data.length <= MAX_INLINE_IMAGE_BASE64;
  const kept = image && data && !inline ? cachedAttachmentImage(mediaType, data) : undefined;
  return {
    kind: image ? "image" : "document",
    title: image ? "Image attachment" : "Document attachment",
    ...(inline ? { dataUrl: `data:${mediaType};base64,${data}` } : {}),
    ...(kept ? { path: kept } : {}),
  };
}

/** Claude Code's stand-in for a pasted image, `[Image #10]`, glued to the words after it. */
const IMAGE_PLACEHOLDER = /\[Image #\d+\]\s*/g;

/** The words of a message whose pictures are shown beside it: their stand-ins said nothing the pictures don't. */
function withoutImagePlaceholders(text: string, attachments: readonly ConversationMaterial[]): string {
  return attachments.some((material) => material.kind === "image") ? text.replace(IMAGE_PLACEHOLDER, "").trim() : text;
}

function upsertMaterials(conversation: Conversation, key: string, materials: readonly ConversationMaterial[], at?: number): void {
  for (const [index, material] of materials.entries()) {
    upsertConversationItem(conversation, {
      id: `${key}:material:${index}`,
      kind: "material",
      text: material.detail ?? material.title,
      at,
      material,
    });
  }
}

/**
 * A message another session sent this one, as its own row (peer-messages.ts). A material, not a `user` row: every
 * reader that asks "did the user say something" asks `kind === "user"`, and this was never them (`startsTurn` is the
 * question for "did a turn start here"). The words are the row's text, so an app too old to know `peer` still shows
 * them, under the title.
 */
function upsertReceivedPeer(
  conversation: Conversation,
  id: string,
  received: { peer: PeerMessage; body: string },
  at: number | undefined,
): void {
  upsertConversationItem(conversation, {
    id,
    kind: "material",
    text: received.body,
    at,
    material: { kind: "peer_message", title: `From ${received.peer.name}` },
    peer: received.peer,
  });
}

/** The command line a shell tool ran, whole (`summariseToolInput` keeps one line of it): Claude's, or Codex's. */
function commandOf(input: unknown): string | undefined {
  if (typeof input === "string") {
    const embedded = /exec_command\(\s*\{\s*cmd\s*:\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(input);
    return embedded?.[2] ? unescapeInner(embedded[2]) : input;
  }
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "cmd"]) {
    const value = record[key];
    if (typeof value === "string") return value;
    // Codex's `shell` tool: `["bash", "-lc", "<the line>"]`.
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
      return /^-l?c$/.test(String(value[1] ?? "")) ? String(value.at(-1)) : value.join(" ");
    }
  }
  return undefined;
}

/**
 * The message a tool call sent another session, when it is one: Claude Code's SendMessage, or a shell running
 * `conch message`. A `--reply` names no session, only the message it answers; when that message is in this
 * conversation, the reply is named for whoever sent it. Null for any other call.
 */
function sentPeerOf(conversation: Conversation, name: string, input: unknown): { peer: PeerMessage; body: string } | null {
  if (name === SEND_MESSAGE_TOOL) return sentPeerMessage(input);
  if (toolKind(name, input) !== "command_execution") return null;
  const command = commandOf(input);
  const sent = command && command.includes("message") ? conchMessageCommand(command) : null;
  if (!sent?.peer.replyTo || sent.peer.name !== CONCH_REPLY_NAME) return sent;
  for (let index = conversation.order.length - 1; index >= 0; index -= 1) {
    const original = conversation.items[conversation.order[index]!]?.peer;
    if (original?.direction !== "received" || original.msgId !== sent.peer.replyTo) continue;
    const { name: from, pid, session, agentId } = original;
    return { ...sent, peer: { ...sent.peer, name: from, ...(pid ? { pid } : {}), ...(session ? { session } : {}), ...(agentId ? { agentId } : {}) } };
  }
  return sent;
}

/** A sent message, with what its call's result said about delivery. */
function deliveredPeer(
  peer: PeerMessage,
  toolUseResult: unknown,
  resultText: string,
  isError: boolean,
): PeerMessage {
  const delivery = peer.via === "conch"
    ? conchMessageDelivery(resultText, isError)
    : sendMessageDelivery(toolUseResult, resultText, isError);
  return { ...peer, ...delivery };
}

/**
 * Claude Code's later word that a message this session sent was held or expired, onto the row that sent it. False
 * when no row in this conversation sent that message, so the notice is shown as itself.
 */
function noteDelivery(conversation: Conversation, notice: { msgId: string; delivery: PeerMessage["delivery"]; note: string }): boolean {
  for (let index = conversation.order.length - 1; index >= 0; index -= 1) {
    const item = conversation.items[conversation.order[index]!];
    if (item?.peer?.direction !== "sent" || item.peer.msgId !== notice.msgId) continue;
    upsertConversationItem(conversation, {
      ...item,
      peer: { ...item.peer, delivery: notice.delivery, ...(notice.note ? { deliveryNote: notice.note } : {}) },
    });
    return true;
  }
  return false;
}

/**
 * Whether a turn starts at this row: something the user said, or a message another session sent, which Claude Code
 * and Codex both answer as a turn of its own. What a turn boundary means (a question no longer pending, where the
 * reply being read starts) is the same for both; who said it is not. A peer message that arrived mid-turn joins
 * that turn instead.
 */
export function startsTurn(item: ConversationItem | undefined): boolean {
  return item?.kind === "user" || (item?.peer?.direction === "received" && !item.peer.queued);
}

/**
 * Every peer message with its other end named as conch knows it now: the live row it came from or went to, by pid,
 * conch id, subagent id or exact name (`resolvePeer`). Run on each publish, since rows come and go and are renamed;
 * a row it changes is replaced, never written into (it may be the cached build's), and its revision moves so a
 * viewer holding the old one takes the new.
 */
export function withPeerSessions(conversation: Conversation, directory: PeerDirectory): Conversation {
  for (const key of conversation.order) {
    const item = conversation.items[key];
    if (!item?.peer) continue;
    const peer = resolvePeer(item.peer, directory);
    if (peer === item.peer) continue;
    conversation.items[key] = {
      ...item,
      rev: item.rev + 1,
      peer,
      ...(item.material?.kind === "peer_message"
        ? { material: { ...item.material, title: `From ${peer.label ?? peer.name}` } }
        : {}),
    };
  }
  return conversation;
}

/**
 * Fold one Claude transcript line into the conversation.
 *
 * The trap this exists to avoid: Claude Code records TOOL RESULTS as entries of
 * `type: "user"`. In a live transcript sampled while building this, 75 of 80
 * "user" entries were tool results and only 5 were things the user actually
 * typed. Treating them alike turns a conversation into machine noise, and
 * treating one as a turn boundary is the bug that made a backward scan stop
 * immediately.
 */
export function reduceClaudeLine(conversation: Conversation, entry: any): void {
  if (!entry || typeof entry !== "object") return;
  const id = typeof entry.uuid === "string" ? entry.uuid : undefined;
  const at = Date.parse(entry.timestamp ?? "") || undefined;
  const parts: any[] = Array.isArray(entry.message?.content) ? entry.message.content : [];

  // A background agent reporting back. Claude Code files this three ways
  // (a user message, a queued command, a queue operation) depending on what
  // the parent was doing; whichever arrives, the block that started the agent
  // says what became of it. Then carry on: the user-message form is also a task material.
  const notice = taskNotificationText(entry);
  if (notice) noteSubagent(conversation, notice, at);

  // A message from another session that arrived while this one was busy, queued as one of the user's would be but
  // with `origin.kind: "peer"` (2.1.280–2.1.309). Only theirs were read, so these were never shown at all. Keyed by
  // the record's own uuid, as the record store keys it, so the two copies are recognised as one.
  const queuedPeer = entry.type === "attachment" && entry.attachment?.type === "queued_command"
    && entry.attachment.origin?.kind === "peer" ? entry.attachment : null;
  if (queuedPeer) {
    const prompt = typeof queuedPeer.prompt === "string"
      ? queuedPeer.prompt
      : Array.isArray(queuedPeer.prompt) ? textFromClaudeParts(queuedPeer.prompt, "text") : "";
    const received = receivedPeerMessage(unwrapPastedContent(prompt), queuedPeer.origin);
    const key = id ?? `queued:${typeof queuedPeer.source_uuid === "string" ? queuedPeer.source_uuid : conversation.order.length}`;
    if (received) {
      upsertReceivedPeer(conversation, key, { ...received, peer: { ...received.peer, queued: true } }, Date.parse(queuedPeer.timestamp ?? "") || at);
    }
    return;
  }

  // What the user sent while the session was busy. Claude Code records it only as a queued
  // command (`origin.kind: "human"`), never as a user record: across their transcripts from
  // three days, 107 such messages, none written again as a normal one. So a message sent
  // mid-turn never appeared in the conversation, and its pending bubble never cleared.
  const queued = entry.type === "attachment" && entry.attachment?.type === "queued_command"
    && entry.attachment.origin?.kind === "human" ? entry.attachment : null;
  if (queued) {
    // Its pictures as well as its words: a screenshot sent mid-turn arrives here, base64 beside "[Image #10]".
    const attachments = Array.isArray(queued.prompt)
      ? queued.prompt.map(attachmentMaterial).filter((material: ConversationMaterial | null): material is ConversationMaterial => material !== null)
      : [];
    const text = withoutImagePlaceholders(unwrapPastedContent(typeof queued.prompt === "string"
      ? queued.prompt.trim()
      : Array.isArray(queued.prompt) ? textFromClaudeParts(queued.prompt, "text").trim() : ""), attachments);
    const key = `queued:${typeof queued.source_uuid === "string" ? queued.source_uuid : id ?? conversation.order.length}`;
    const when = Date.parse(queued.timestamp ?? "") || at;
    if (text) {
      // A canvas sent while the session was busy is queued like anything else.
      const sent = splitSentReceipts(text);
      if (sent.text) upsertConversationItem(conversation, { id: key, kind: "user", text: sent.text, at: when });
      upsertReceipts(conversation, key, sent.receipts, !sent.text, when);
    }
    upsertMaterials(conversation, key, attachments, when);
    return;
  }

  if (entry.type === "user") {
    const results = parts.filter((part) => part?.type === "tool_result");
    if (results.length) {
      // Attach output to the call it answers, rather than emitting a row that
      // reads as the user saying something.
      for (const result of results) {
        const callId = typeof result.tool_use_id === "string" ? result.tool_use_id : null;
        const target = callId ? conversation.items[`tool:${callId}`] : undefined;
        if (!target?.tool) continue;
        // An Agent's result names the agent it started. For a background one
        // the result arrives at launch, so the block is still RUNNING: the
        // agent is out there, and only its task notification ends it.
        const launched = subagentLaunch(entry.toolUseResult);
        const resultText = claudeResultText(result.content);
        // SendMessage to an agent that had stopped resumes it: its block runs again.
        const resumed = !result.is_error ? resumedAgentOf(entry.toolUseResult, resultText) : undefined;
        if (resumed) resumeSubagent(conversation, subagentRowId(resumed), at);
        upsertConversationItem(conversation, {
          ...target,
          tool: {
            ...target.tool,
            status: result.is_error ? "error" : launched?.async ? "running" : "done",
            result: resultText,
            ...(launched ? { subagent: { id: launched.id } } : {}),
          },
          ...(target.peer
            ? { peer: deliveredPeer(target.peer, entry.toolUseResult, resultText, result.is_error === true) }
            : {}),
        });
      }
      return;
    }
    const rawText = unwrapPastedContent(typeof entry.message?.content === "string"
      ? entry.message.content
      : textFromClaudeParts(parts, "text"));
    // Another session's message, from Claude Code's SendMessage (a meta turn, `origin.kind: "peer"`) or typed in by
    // `conch message`: its own row. It was Claude Code's note, tags and all, under "Added by Claude Code"; conch's
    // would have been the user's own bubble.
    const received = rawText ? receivedPeerMessage(rawText, entry.origin) : null;
    if (received) {
      upsertReceivedPeer(conversation, id ?? `peer:${conversation.order.length}`, received, at);
      return;
    }
    // Claude Code saying a message this session sent was held, or expired: said on the row that sent it.
    const notice = entry.isMeta === true ? crossSessionDeliveryNotice(rawText) : null;
    if (notice && noteDelivery(conversation, notice)) return;
    // Claude Code's own records under the user's name, flagged as such: the summary it
    // writes when it compacts ("This session is being continued from a previous
    // conversation…"), and meta records — command caveats, "continued from another
    // machine", a whole skill's instructions when one loads. Measured across 40 recent
    // transcripts: 25 summaries and 66 meta records with text, every one a "you said" bubble.
    const injected = rawText
      ? classifyInjectedUserText(rawText) ?? claudeOwnRecord(entry, rawText)
      : null;
    if (injected) {
      // Claude's dimensions note belongs to the image immediately above it,
      // when there is one, rather than becoming a duplicate image row.
      const previousImage = injected.kind === "image"
        ? conversation.order
          .slice()
          .reverse()
          .map((key) => conversation.items[key])
          .find((item) => item?.material?.kind === "image" || item?.receipt)
        : undefined;
      // A receipt's picture is summed up already: its dimensions are the agent's business.
      if (previousImage?.receipt) return;
      if (previousImage?.material) {
        upsertConversationItem(conversation, {
          ...previousImage,
          material: { ...previousImage.material, detail: injected.detail },
        });
      } else {
        upsertConversationItem(conversation, {
          id: id ?? `material:${conversation.order.length}`,
          kind: "material",
          text: injected.detail ?? injected.title,
          at,
          material: injected,
        });
      }
      return;
    }

    // What conch sent first, so its pictures are receipts rather than materials; then the rest as it always was.
    const attachments = parts
      .map(attachmentMaterial)
      .filter((material): material is ConversationMaterial => material !== null);
    const sent = splitSentReceipts(withoutImagePlaceholders(rawText, attachments));
    const split = splitMaterialPaths(sent.text);
    const materials = [...split.materials, ...attachments];
    const key = id ?? `user:${conversation.order.length}`;
    if (split.text) {
      upsertConversationItem(conversation, {
        id: key,
        kind: "user",
        text: split.text,
        at,
      });
    }
    upsertReceipts(conversation, key, sent.receipts, !split.text, at);
    for (const [index, material] of materials.entries()) {
      upsertConversationItem(conversation, {
        id: `${id ?? `material:${conversation.order.length}`}:material:${index}`,
        kind: "material",
        text: material.detail ?? material.title,
        at,
        material,
      });
    }
    return;
  }

  if (entry.type !== "assistant") return;

  const thinking = textFromClaudeParts(parts, "thinking");
  if (thinking) {
    upsertConversationItem(conversation, {
      id: `${id ?? conversation.order.length}:thinking`,
      kind: "thinking",
      text: thinking,
      at,
    });
  }
  const text = textFromClaudeParts(parts, "text");
  if (text) {
    upsertConversationItem(conversation, {
      id: id ?? `assistant:${conversation.order.length}`,
      kind: "assistant",
      text,
      at,
    });
  }
  for (const call of parts.filter((part) => part?.type === "tool_use")) {
    const callId = typeof call.id === "string" ? call.id : `${id}:${call.name}`;
    const steps = planSteps(call.input);
    const questions = agentQuestions(call.input);
    const asked = questions[0] ?? null;
    const changed = toolKind(String(call.name ?? ""), call.input) === "file_change"
      ? fileChange(call.input)
      : null;
    // A message to another session reads as the message, "→ sent to …", not as the call that sent it.
    const sent = sentPeerOf(conversation, String(call.name ?? ""), call.input);
    upsertConversationItem(conversation, {
      id: `tool:${callId}`,
      kind: "tool",
      // The question itself, not "AskUserQuestion(...)" — this row is the one
      // thing on screen a person has to act on, so it says what it is asking.
      text: asked ? asked.question : sent?.body || summariseToolInput(call.input),
      at,
      tool: {
        name: toolDisplayName(String(call.name ?? "tool")),
        wireName: String(call.name ?? "tool"),
        kind: toolKind(String(call.name ?? ""), call.input),
        status: "running",
      },
      ...(steps.length ? { plan: steps } : {}),
      ...(asked ? { question: asked } : {}),
      ...(questions.length > 1 ? { questions } : {}),
      ...(changed ? { change: changed } : {}),
      ...(sent ? { peer: sent.peer } : {}),
    });
  }
}

/** What an Agent tool_result says about the agent it started, if anything. */
function subagentLaunch(toolUseResult: unknown): { id: string; async: boolean } | null {
  const result = toolUseResult as { agentId?: unknown; isAsync?: unknown } | null | undefined;
  if (!result || typeof result !== "object" || typeof result.agentId !== "string" || !result.agentId) {
    return null;
  }
  return { id: subagentRowId(result.agentId), async: result.isAsync === true };
}

/**
 * A task notification on the subagent block it names, whichever form it arrives in. One that ends the agent ends a
 * running block once, and says why when it did not finish ("stopped: usage limit"). One that says it is waiting on its
 * own background work leaves it running: on 2026-11-12 the user saw conch show three subagents where Claude Code's own
 * UI said two more were running. That notification says `completed`, and conch took the word for the agent finishing.
 *
 * A copy queued before a SendMessage resumed the agent can be filed after it; it is about the agent's last run, not
 * this one, so it changes nothing.
 */
function noteSubagent(conversation: Conversation, text: string, at: number | undefined): void {
  const notice = parseTaskNotice(text);
  if (!notice || notice.outcome === "other") return;
  const subagentId = subagentRowId(notice.taskId);
  for (const key of conversation.order) {
    const item = conversation.items[key];
    const agent = item?.tool?.subagent;
    if (!item?.tool || agent?.id !== subagentId) continue;
    if (agent.resumedAt !== undefined && at !== undefined && at < agent.resumedAt) continue;
    const { waiting: _waiting, stopped: _stopped, ...rest } = agent;
    if (notice.outcome === "waiting") {
      if (item.tool.status === "running" && agent.waiting) continue;
      upsertConversationItem(conversation, {
        ...item,
        tool: { ...item.tool, status: "running", subagent: { ...rest, waiting: true } },
      });
      continue;
    }
    if (item.tool.status !== "running") continue;
    upsertConversationItem(conversation, {
      ...item,
      tool: {
        ...item.tool,
        status: notice.failed ? "error" : "done",
        subagent: { ...rest, ...(notice.stopped ? { stopped: notice.stopped } : {}) },
      },
    });
  }
}

/** A SendMessage resumed this agent: the block that started it runs again, from `at`. */
function resumeSubagent(conversation: Conversation, subagentId: string, at: number | undefined): void {
  for (const key of conversation.order) {
    const item = conversation.items[key];
    const agent = item?.tool?.subagent;
    if (!item?.tool || agent?.id !== subagentId) continue;
    const { waiting: _waiting, stopped: _stopped, resumedAt: _resumedAt, ...rest } = agent;
    upsertConversationItem(conversation, {
      ...item,
      tool: { ...item.tool, status: "running", subagent: { ...rest, ...(at !== undefined ? { resumedAt: at } : {}) } },
    });
  }
}

/**
 * Give every subagent block the path of the transcript it started, now that
 * the parent's own path is known. The reducer sees lines, not files, so this
 * runs once per read rather than once per line.
 */
export function attachSidechainPaths(conversation: Conversation, parentTranscriptPath: string): void {
  for (const key of conversation.order) {
    const agent = conversation.items[key]?.tool?.subagent;
    if (!agent || agent.transcriptPath) continue;
    agent.transcriptPath = sidechainTranscriptPath(
      parentTranscriptPath,
      agent.id.slice(SUBAGENT_ROW_PREFIX.length),
    );
  }
}

function claudeResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .join("\n")
      .trim();
  }
  return "";
}

/**
 * A tool's name as a person should read it.
 *
 * MCP tools arrive wire-named — `mcp__claude-in-chrome__computer` — which is
 * fine in a protocol and hostile in a conversation. The server is kept because
 * it is the useful half (figma vs linear vs chrome tells you what happened),
 * just separated from the plumbing.
 */
/**
 * What KIND of thing a tool call is, independent of which agent ran it.
 *
 * conch filed every tool call under one `tool` kind, so a session rendered as
 * an undifferentiated stripe of rows: the user saw nothing but a string of
 * tool calls. A shell command, a file edit and a web search are not the
 * same event and should not look the same: only once they are told apart can an
 * edit render as a diff and a command as a terminal line.
 *
 * The vocabulary is the set of distinctions any agent UI converges on: a
 * command, a file change, a search, a tool from a server, an agent.
 *
 * Claude and Codex name their tools differently for identical operations
 * (`Bash` vs `exec_command`, `Edit` vs `apply_patch`), which is exactly why the
 * mapping belongs here rather than in a renderer: one table, both backends, and
 * the apps never learn either vocabulary.
 */
export type ToolKind =
  | "command_execution"
  | "file_change"
  | "file_read"
  | "search"
  | "web_search"
  | "subagent"
  | "plan"
  | "question"
  | "mcp_tool_call"
  | "unknown";

const TOOL_KINDS: ReadonlyArray<readonly [ToolKind, RegExp]> = [
  ["command_execution", /^(bash|shell|exec_command|run_command|local_shell)$/i],
  ["file_change", /^(edit|write|multiedit|notebookedit|apply_patch|str_replace\w*)$/i],
  ["file_read", /^(read|notebookread|view|cat_file)$/i],
  ["search", /^(glob|grep|ls|find|list_dir|codebase_search)$/i],
  ["web_search", /^(websearch|webfetch|web_search|fetch|browse)$/i],
  // `write_stdin` is the ChatGPT app's Codex talking to a process it spawned —
  // in practice a nested agent, and what comes back is that agent's prose. It
  // used to fall through to command_execution, so a reply full of markdown
  // rendered as a raw monospace log with its asterisks showing. The user, side
  // by side with Codex's own terminal, which draws it as a table with bold and
  // links, asked for the formatting to be fixed.
  ["subagent", /^(task|agent|workflow|dispatch_agent|write_stdin)$/i],
  ["plan", /^(todowrite|update_plan|exit_plan_mode|todoread)$/i],
  ["question", /^(askuserquestion|ask_user_question|user_input)$/i],
];

/**
 * Codex calls almost everything `exec`.
 *
 * Where Claude names the tool it is using, Codex sends one `exec` call whose
 * argument is a line of JavaScript — `await tools.update_plan({...})`,
 * `await tools.exec_command({...})`, `await tools.apply_patch(...)`. Classifying
 * on the name alone therefore files every Codex action under one label, which
 * is most of why a Codex session looked like undifferentiated noise.
 */
const CODEX_INNER_TOOL = /\btools\.([a-z_]+)\s*\(/i;

export function toolKind(name: string, input?: unknown): ToolKind {
  // MCP first: an MCP server may expose a tool called `read` or `search`, and
  // it is still someone else's integration rather than the agent touching this
  // machine. Where it came from matters more than what it is called.
  if (name.startsWith("mcp__")) return "mcp_tool_call";

  if (typeof input === "string") {
    const inner = CODEX_INNER_TOOL.exec(input);
    if (inner) {
      const resolved = classifyName(inner[1]!);
      // `exec` running something we have no rule for is still code execution,
      // which is more honest than "unknown".
      if (resolved !== "unknown") return resolved;
      return "command_execution";
    }
    // A raw patch envelope with no tools.* wrapper is still a file change.
    if (input.includes("*** Begin Patch")) return "file_change";
  }

  const named = classifyName(name);
  if (named !== "unknown") return named;
  // `exec` with an argument shape we could not read is code running.
  return /^(exec|custom_tool_call)$/i.test(name) ? "command_execution" : "unknown";
}

function classifyName(name: string): ToolKind {
  if (!name) return "unknown";
  for (const [kind, pattern] of TOOL_KINDS) {
    if (pattern.test(name)) return kind;
  }
  return "unknown";
}

/**
 * A question an agent is waiting on you to answer.
 *
 * This is the one place conch's interaction model beats a screen outright. A
 * multiple-choice question is exactly the shape a voice loop answers well —
 * it can be read aloud with its options and answered by saying one, from
 * across the room, which is the whole point of the thing.
 *
 * The shape is Claude Code's `AskUserQuestion`: a header, the question, and
 * options that each carry a label and an explanation of what choosing it means.
 */
export interface AgentQuestion {
  /** A few words naming the decision, for a row that must stay one line. */
  header: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  /** More than one answer may be chosen. */
  multiSelect: boolean;
  /** Its options carry previews, which Claude Code shows in a side-by-side picker with other keys. */
  previews?: true;
}

/**
 * One answer per question, in order: the options picked (indexes into that
 * question's `options`; exactly one unless it is multiSelect), or words of
 * your own — beside ticked options on a multiSelect question, which Claude
 * Code records as one answer, "G1, G3, my words" (measured on 2.1.280).
 */
export type QuestionAnswer = { choices: number[] } | { text: string; choices?: number[] };

/**
 * Words sent to a session that is waiting on a question — typed in the
 * composer, said aloud, sent from the phone — as that question's answer.
 *
 * Claude Code's picker records option 1 for words typed or pasted into it
 * with no "Type something" first (measured on 2.1.280: "hello there", then
 * Return, recorded "D1"), so the words have to become a real answer: the
 * option they name (options, comma-separated, on a multiSelect question), or
 * words of your own. Every question takes those: Claude Code's picker offers
 * "Type something" on a multiSelect question too, and refusing them there is
 * how the user's typed answer to "Ship tonight" failed twice from the phone
 * (2026-09-28). A reason instead only when there are several questions at
 * once, where there is no telling which one the words are for.
 */
export function textQuestionAnswers(questions: readonly AgentQuestion[], text: string): QuestionAnswer[] | string {
  if (questions.length !== 1) {
    return `the session is asking ${questions.length} questions at once, so words alone can't say which one they answer: fill in its question card and press Submit answers`;
  }
  const question = questions[0]!;
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return "there is no answer to send";
  const said = line.toLowerCase();
  const named = (words: string) => question.options.findIndex((option) => option.label.trim().toLowerCase() === words);
  if (question.multiSelect) {
    const picked = said.split(",").map((part) => named(part.trim()));
    return picked.every((index) => index >= 0) ? [{ choices: [...new Set(picked)] }] : [{ text: line }];
  }
  const index = named(said);
  return index >= 0 ? [{ choices: [index] }] : [{ text: line }];
}

/**
 * Pull the first question out of an `AskUserQuestion` call: the one a voice
 * reads aloud, since a person listening cannot answer the third one first.
 * `agentQuestions` has them all.
 */
export function agentQuestion(input: unknown): AgentQuestion | null {
  return agentQuestions(input)[0] ?? null;
}

/**
 * Every question in an `AskUserQuestion` call, in order. Calls do carry more
 * than one: "Conch brand identity and strategy" asked four at once
 * (2026-09-23), and conch, knowing only the first, kept sending its answer to
 * whichever question the terminal had moved on to. A malformed question
 * voids the whole call rather than shifting every later answer by one.
 */
export function agentQuestions(input: unknown): AgentQuestion[] {
  if (!input || typeof input !== "object") return [];
  const raw = (input as any).questions;
  const list: unknown[] = Array.isArray(raw) ? raw : [raw];
  const parsed = list.map(parseAgentQuestion);
  return parsed.every((question): question is AgentQuestion => question !== null) ? parsed : [];
}

function parseAgentQuestion(value: unknown): AgentQuestion | null {
  if (!value || typeof value !== "object") return null;
  const first = value as any;
  const question = typeof first.question === "string" ? first.question.trim() : "";
  if (!question) return null;
  const options = Array.isArray(first.options)
    ? first.options
      .map((option: any) => ({
        label: String(option?.label ?? "").trim(),
        ...(typeof option?.description === "string" && option.description.trim()
          ? { description: option.description.trim() }
          : {}),
      }))
      .filter((option: { label: string }) => option.label)
    : [];
  if (!options.length) return null;
  const multiSelect = first.multiSelect === true;
  return {
    header: typeof first.header === "string" ? first.header.trim() : "",
    question,
    options,
    multiSelect,
    // Previews are for single-select questions only.
    ...(!multiSelect && first.options.some((option: any) => typeof option?.preview === "string" && option.preview.trim())
      ? { previews: true as const } : {}),
  };
}

/**
 * A question, as something to say out loud.
 *
 * Read as written, an option list is unusable by ear: descriptions are written
 * for a screen and are far too long to hold in your head while the next one is
 * being read. So only the labels are spoken, joined the way a person would say
 * them, with the header first because it names the decision before you are
 * asked to make one.
 */
export function spokenQuestion(asked: AgentQuestion): string {
  const labels = asked.options.map((option) => option.label);
  const choices = labels.length > 1
    ? `${labels.slice(0, -1).join(", ")}, or ${labels[labels.length - 1]}`
    : labels[0] ?? "";
  const lead = asked.header ? `${asked.header}. ` : "";
  const plural = asked.multiSelect ? "You can pick more than one." : "";
  return `${lead}${asked.question} Your options are: ${choices}.${plural ? ` ${plural}` : ""}`;
}

/**
 * What a file change actually changed.
 *
 * A row reading `Edit /Users/.../deliverable-card.tsx` tells you a file was
 * touched and nothing about what happened to it, which is the least useful
 * summary of the most consequential thing an agent does. The edit payload
 * already carries both sides, so the lines are right there to be counted and
 * shown.
 *
 * Deliberately not a unified diff with context. On a phone, and in a stack you
 * are scanning rather than reviewing, the changed lines ARE the story — and
 * carrying context lines would multiply what crosses the relay for something
 * nobody reads in that position.
 */
export interface FileChange {
  /** The basename, which is what a reader scanning the stack needs. */
  file: string;
  /**
   * Where that file actually is, exactly as the tool was given it.
   *
   * The basename alone cannot be located. `shot.mjs` is every `shot.mjs` in the
   * checkout, so nothing downstream could say WHICH file an agent edited —
   * fine for a line you scan past, useless to anything that wants to open it
   * or mark it in a tree, and a guess by name would confidently point at the
   * wrong file. The row's title was said to carry the path, but the title is
   * the tool's own text and neither app parses it.
   */
  path: string;
  removed: string[];
  added: string[];
  /** True when the payload was too large to carry whole. */
  truncated: boolean;
}

/** Enough to read a change; far short of what a big refactor would send. */
const DIFF_MAX_LINES = 40;

export function fileChange(input: unknown): FileChange | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  const path = typeof record.file_path === "string" ? record.file_path : "";
  if (!path) return null;

  const asLines = (value: unknown): string[] =>
    typeof value === "string" && value.length ? value.split("\n") : [];

  // A Write has no old side: the whole file is the addition.
  const removed = asLines(record.old_string);
  const added = asLines(record.new_string ?? record.content);
  if (!removed.length && !added.length) return null;

  // Trim the common head and tail. An edit usually restates several unchanged
  // lines on both sides to anchor itself, and showing those as both removed
  // and added is noise that hides the one line that moved.
  let head = 0;
  while (head < removed.length && head < added.length && removed[head] === added[head]) head++;
  let tail = 0;
  while (
    tail < removed.length - head
    && tail < added.length - head
    && removed[removed.length - 1 - tail] === added[added.length - 1 - tail]
  ) tail++;

  const trimmedRemoved = removed.slice(head, removed.length - tail);
  const trimmedAdded = added.slice(head, added.length - tail);
  const truncated = trimmedRemoved.length > DIFF_MAX_LINES
    || trimmedAdded.length > DIFF_MAX_LINES;

  return {
    file: path.split("/").pop() || path,
    path,
    removed: trimmedRemoved.slice(0, DIFF_MAX_LINES),
    added: trimmedAdded.slice(0, DIFF_MAX_LINES),
    truncated,
  };
}

/** One line of a plan, in the only two states that matter to a reader. */
export interface PlanStep {
  text: string;
  status: "pending" | "running" | "done";
}

const PLAN_STEP = /["']?step["']?\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*["']?status["']?\s*:\s*"([^"]*)"/g;

function planStatus(raw: unknown): PlanStep["status"] {
  const value = String(raw ?? "").toLowerCase();
  if (value === "completed" || value === "done") return "done";
  if (value === "in_progress" || value === "inprogress" || value === "running") return "running";
  return "pending";
}

/**
 * The steps of a plan, from either agent's way of writing one down.
 *
 * Claude sends `TodoWrite` with a `todos` array of objects; Codex sends a line
 * of JavaScript with the plan inline, and its object keys are sometimes quoted
 * and sometimes not. Extracting the pairs with a pattern rather than parsing
 * the argument as JSON is what survives both spellings.
 *
 * Agents emit these constantly. Rendered as a generic tool row they were pure
 * noise; rendered as a checklist they are the single most useful thing on
 * screen for "what is it actually doing".
 */
export function planSteps(input: unknown): PlanStep[] {
  if (input && typeof input === "object") {
    const todos = (input as any).todos ?? (input as any).plan;
    if (Array.isArray(todos)) {
      return todos
        .map((entry: any) => ({
          text: String(entry?.content ?? entry?.step ?? entry?.text ?? "").trim(),
          status: planStatus(entry?.status),
        }))
        .filter((step) => step.text);
    }
  }
  if (typeof input === "string" && input.includes("update_plan")) {
    const steps: PlanStep[] = [];
    PLAN_STEP.lastIndex = 0;
    for (let match = PLAN_STEP.exec(input); match; match = PLAN_STEP.exec(input)) {
      const text = match[1]!.replace(/\\(["'\\])/g, "$1").trim();
      if (text) steps.push({ text, status: planStatus(match[2]) });
    }
    return steps;
  }
  return [];
}

export function toolDisplayName(name: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!mcp) return name;
  // Server names arrive with plumbing on both ends: a `plugin_`/`claude_`
  // prefix, and the plugin's own name repeated inside the server's
  // (`plugin_figma_figma`). Strip the prefix and collapse the repeat, or the
  // label reads "figma-figma".
  const segments = mcp[1]!.split(/[-_]/).filter((part) => part && part !== "plugin");
  const deduped = segments.filter((part, index) => part !== segments[index - 1]);
  const server = (deduped.length > 1 && deduped[0] === "claude" ? deduped.slice(1) : deduped)
    .join("-");
  return server ? `${server} · ${mcp[2]!}` : mcp[2]!;
}

/** Undo one level of source-string escaping, for a command lifted out of code. */
function unescapeInner(text: string): string {
  return text.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, "\n");
}

/** A one-line gist of a tool's arguments — the row's title, not its payload. */
export function summariseToolInput(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") {
    // Codex's dominant tool takes a JavaScript snippet, so the raw first line
    // is the wrapper rather than the work: every shell row in a real rollout
    // read `const r = await tools.exec_command({cmd:"rg -n …`. Lift the command
    // out so the row says what actually ran.
    // `(?:\\.|(?!\1)[\s\S])*` rather than a lazy `[\s\S]*?`: a lazy match stops
    // at the first ESCAPED quote, so `cmd: "grep -n \"needle\" file"` was
    // truncated to `grep -n \"`. Escapes have to be consumed as units.
    const embedded = /exec_command\(\s*\{\s*cmd\s*:\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/.exec(input);
    if (embedded?.[2]) return unescapeInner(embedded[2]).split("\n")[0]!.slice(0, 160);
    return input.split("\n")[0]!.slice(0, 160);
  }
  if (typeof input !== "object") return String(input);
  const record = input as Record<string, unknown>;
  // The argument a human would recognise, in the order they would look for it.
  //
  // `description` leads deliberately: a tool that supplies one has already
  // written the human-facing label. Taking `command` first made every shell row
  // in a real transcript read "cd ~/conch" — the first line of the script, not
  // what it was for.
  for (const key of ["description", "cmd", "command", "file_path", "path", "pattern", "query", "url"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.split("\n")[0]!.slice(0, 160);
    }
  }
  // Nothing recognised: take the first short string argument rather than
  // nothing. Every MCP tool names its arguments differently, so the known-key
  // list can never be complete — on a real transcript this left rows for
  // `mcp__claude-in-chrome__computer` and `SendUserFile` with a bare tool name
  // and no indication of what they did. Long values are skipped because they
  // are payloads, not labels.
  for (const value of Object.values(record)) {
    if (typeof value !== "string") continue;
    const line = value.split("\n")[0]!.trim();
    if (line && line.length <= 160) return line;
  }
  return "";
}

/**
 * Fold one Codex rollout line into the conversation.
 *
 * Codex says the same things in a different vocabulary: `response_item` carries
 * agent_message / reasoning / function_call / custom_tool_call and their
 * outputs, where Claude uses content parts on a message.
 */
/**
 * One id for one thing Codex said, wherever it says it.
 *
 * A rollout records the same message twice: once as `response_item:message` and
 * again as `event_msg:agent_message`. Keying those on their position in the
 * file gave them two different ids, so every Codex reply and every one of the
 * user's own messages rendered TWICE in the stack — visible on screen as the
 * same paragraph repeated back to back.
 *
 * Deriving the id from the text collapses the mirror without having to pick a
 * winning stream, which matters because neither stream is complete: some turns
 * carry `message` and no `agent_message`, and the index counted more replies in
 * the event stream than the response stream. Reading both and de-duplicating
 * gets every message exactly once.
 *
 * The tradeoff is that two identical messages in one session become one row.
 * Sending the same words twice is rare; seeing everything twice was constant.
 */
function codexMessageId(kind: string, text: string, turn?: string): string {
  // Trimmed, because the two streams are not byte-identical: the response item
  // carries a trailing newline the event does not. Hashing raw text left every
  // message still doubled, differing only in that one character.
  const normalized = text.trim();
  let hash = 0x811c9dc5;
  for (let index = 0; index < normalized.length; index++) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // The turn keeps a repeated message ("continue", "yes") its own row: two copies of one
  // message share a turn, the same words sent again later do not.
  return `${kind}:${turn ? `${turn}:` : ""}${hash.toString(36)}`;
}

/**
 * A Codex tool's output as text. Current rollouts write it as a list of parts
 * (`[{type:"input_text", text:"Script completed\nWall time…\nOutput:\n"}, …]`), which
 * conch read as nothing: 3,034 of 3,146 tool rows on one rollout had no result. An image
 * part stays a marker, never its base64.
 */
function codexToolOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((part: any) => (typeof part?.text === "string" ? part.text : part?.type === "input_image" ? "[image]" : ""))
      .join("");
  }
  const content = (output as { content?: unknown } | null)?.content;
  return typeof content === "string" ? content : Array.isArray(content) ? codexToolOutput(content) : "";
}

/** How Codex's code-mode tool reports a run that did not complete: 20 "Script failed" and 2 aborts in six recent rollouts. */
const CODEX_TOOL_FAILED = /^(?:Script failed|aborted by user)\b/;

/** The turn a Codex rollout is in, from `task_started` and each item's own `turn_id`. */
const codexTurn = new WeakMap<Conversation, string>();

/** The words of a Codex item or message: its text parts, whichever casing the version writes. */
function codexItemText(content: unknown): string {
  return Array.isArray(content)
    ? content
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim()
    : "";
}

/** One Codex message into the conversation, keyed within its turn (see `codexMessageId`). */
function upsertCodexMessage(
  conversation: Conversation,
  role: "user" | "assistant",
  said: string,
  at: number | undefined,
): void {
  // A reply's memory citation is for Codex's own app, not for reading (codex-citations.ts).
  const text = role === "assistant" ? withoutCodexCitations(said) : said;
  // A reply that was nothing but its citation is no reply to show.
  if (!text && said) return;
  // Keyed on the whole message, so both of Codex's copies still collapse into one.
  const id = codexMessageId(role, text, codexTurn.get(conversation));
  // Codex can't receive Claude Code's SendMessage, so a peer message reaches it only as text `conch message` typed.
  const received = role === "user" ? receivedPeerMessage(text) : null;
  if (received) {
    upsertReceivedPeer(conversation, id, received, at);
    return;
  }
  const sent = role === "user" ? splitSentReceipts(text) : { text, receipts: [] };
  if (sent.text || !sent.receipts.length) upsertConversationItem(conversation, { id, kind: role, text: sent.text, at });
  upsertReceipts(conversation, id, sent.receipts, !sent.text, at);
}

/**
 * Codex answers its own `request_user_input_async` question (a plugin
 * sign-in link, an out-of-band approval — anything the human answers on a
 * delay, maybe from a different device) by filing a fresh `role: "user"`
 * turn that quotes the WHOLE question back first, verbatim: `"> " + the
 * question + "\n\n" + whichever option was picked`. The quoted half is the
 * agent's own prior words, not anything the user typed — rendering it whole
 * put an agent's paragraph in the user's mouth (the "Asset Generator" session,
 * 2026-09-21: a Blueprint OAuth explanation attributed to them for one word
 * of actual reply, "Signed in to Morrow").
 *
 * The record carries no field naming this as an echo — Codex files it as
 * ordinary `role: "user"` text, same as anything typed by hand, and the user
 * blockquotes things constantly. A leading "> " is not enough to
 * tell the two apart on its own, so this does not act on shape alone: it
 * only strips when the text AFTER the blank line exactly matches one of
 * the option labels `request_user_input_async` actually offered earlier in
 * this same conversation (tracked below, as each question is asked). A
 * genuine quote by the user never collides with those labels, so it always
 * survives whole; only the real echo — verified against what was actually
 * asked — gets shortened to the word they picked.
 */
function stripEchoedQuestion(text: string, knownOptions: ReadonlySet<string> | undefined): string {
  if (!knownOptions?.size || !text.startsWith("> ")) return text;
  const blankLine = text.indexOf("\n\n");
  if (blankLine === -1) return text;
  const reply = text.slice(blankLine + 2).trim();
  return reply && knownOptions.has(reply) ? reply : text;
}

/** One conversation's `request_user_input_async` option labels, seen so far. */
const codexQuestionOptions = new WeakMap<Conversation, Set<string>>();
const MAX_CODEX_QUESTION_OPTIONS = 64;

/** Extracts the option labels from a `request_user_input_async` call; `[]` for anything else. */
function codexAsyncQuestionOptions(name: unknown, parsedArguments: unknown): string[] {
  if (name !== "request_user_input_async" || !parsedArguments || typeof parsedArguments !== "object") return [];
  const questions = (parsedArguments as any).questions;
  const first = Array.isArray(questions) ? questions[0] : questions;
  const options = first && typeof first === "object" ? (first as any).options : undefined;
  return Array.isArray(options) ? options.filter((option): option is string => typeof option === "string") : [];
}

function rememberCodexQuestionOptions(conversation: Conversation, options: string[]): void {
  if (!options.length) return;
  let known = codexQuestionOptions.get(conversation);
  if (!known) {
    known = new Set();
    codexQuestionOptions.set(conversation, known);
  }
  for (const option of options) known.add(option);
  // Bounded so a session that asks hundreds of questions cannot grow this forever.
  if (known.size > MAX_CODEX_QUESTION_OPTIONS) {
    for (const option of known) {
      if (known.size <= MAX_CODEX_QUESTION_OPTIONS) break;
      known.delete(option);
    }
  }
}

/**
 * Why a Codex turn failed, from its `task_complete`; undefined for one that didn't.
 * Codex writes no reply for it and does not keep the error event itself, only this:
 * 31 such turns across the user's rollouts (usage limit, a bad API key, a policy
 * flag), each of which just went quiet in conch.
 */
export function codexTurnError(payload: any): string | undefined {
  const message = payload?.error?.message;
  return typeof message === "string" && message.trim() ? message.trim() : undefined;
}

export function reduceCodexLine(conversation: Conversation, entry: any): void {
  if (!entry || typeof entry !== "object") return;
  const at = Date.parse(entry.timestamp ?? "") || undefined;
  const payload = entry.payload;
  if (!payload || typeof payload !== "object") return;
  const ordinal = entry.ordinal ?? conversation.order.length;

  if (entry.type === "event_msg") {
    if (payload.type === "task_started" && typeof payload.turn_id === "string") {
      codexTurn.set(conversation, payload.turn_id);
      return;
    }
    // A turn that failed or was stopped leaves no reply, so without a row the session
    // just went quiet: the user couldn't tell a usage limit from a turn still
    // thinking.
    const failed = payload.type === "task_complete" ? codexTurnError(payload) : undefined;
    if (failed || payload.type === "turn_aborted") {
      const material: ConversationMaterial = failed
        ? { kind: "system_note", title: "Turn failed", detail: failed, status: "error" }
        : { kind: "interruption", title: "Request interrupted" };
      upsertConversationItem(conversation, {
        id: `turn-end:${payload.turn_id ?? ordinal}`,
        kind: "material",
        text: material.detail ?? material.title,
        at,
        material,
      });
      return;
    }
    // What the user said and what Codex replied, as Codex itself records them. Current
    // rollouts (0.151+) write `item_completed` UserMessage / AgentMessage and no longer the
    // `user_message` / `agent_message` events below; older ones write only those.
    if (payload.type === "item_completed") {
      const item = payload.item;
      if (typeof payload.turn_id === "string") codexTurn.set(conversation, payload.turn_id);
      if (item?.type === "UserMessage") {
        const text = stripEchoedQuestion(codexItemText(item.content), codexQuestionOptions.get(conversation));
        if (text) upsertCodexMessage(conversation, "user", text, at);
      } else if (item?.type === "AgentMessage") {
        // Commentary included, as the response_item copy it mirrors always was: Codex's
        // own transcript shows it, and it is what the phone reads as the turn in progress.
        const text = codexItemText(item.content);
        if (text) upsertCodexMessage(conversation, "assistant", text, at);
      }
      return;
    }
    // Codex says the same thing in three places. The index counted 286
    // `event_msg:agent_message` against 165 `response_item:agent_message`, so
    // the stream this did NOT read carried more replies than the one it did.
    if (
      payload.type === "agent_message"
      && payload.phase !== "commentary"
      && typeof payload.message === "string"
      && payload.message.trim()
    ) {
      upsertCodexMessage(conversation, "assistant", payload.message, at);
      return;
    }
    if (payload.type === "user_message" && typeof payload.message === "string") {
      const text = stripEchoedQuestion(payload.message, codexQuestionOptions.get(conversation));
      upsertCodexMessage(conversation, "user", text, at);
    }
    return;
  }
  if (entry.type !== "response_item") return;

  const id = typeof payload.id === "string" ? payload.id : String(ordinal);
  switch (payload.type) {
    case "agent_message": {
      // One agent of a team messaging another ("Message Type: NEW_TASK / Sender: /root"):
      // their traffic, not a reply to the user.
      if (payload.author || payload.recipient) return;
      const text = typeof payload.text === "string"
        ? payload.text
        : Array.isArray(payload.content)
          ? payload.content.map((part: any) => part?.text ?? "").join("")
          : "";
      if (text) upsertCodexMessage(conversation, "assistant", text, at);
      return;
    }
    // The one that carries what Codex actually SAID. Sampled on a live rollout,
    // a Codex turn contains `message` items and often no `agent_message` at all
    // — so ignoring this type left a session rendering as nothing but a string
    // of tool calls, which is exactly what the user saw.
    case "message": {
      // Only the assistant's. This raw stream is also where Codex puts what it injects:
      // developer instructions, `<skills_instructions>`, `<turn_aborted>`, `<model_switch>`
      // as developer messages, and `<environment_context>` / `<recommended_plugins>` as
      // user ones. Measured on one rollout: 24 of its 67 user-role messages were not
      // the user's. What they said comes from the user_message event or the UserMessage item.
      if (payload.role !== "assistant") return;
      const text = Array.isArray(payload.content)
        ? codexItemText(payload.content)
        : typeof payload.text === "string"
          ? payload.text
          : "";
      if (text) upsertCodexMessage(conversation, "assistant", text, at);
      return;
    }
    case "reasoning": {
      // `summary` is usually EMPTY and the real content sits in
      // `encrypted_content`, which is exactly what it sounds like. Emitting a
      // blank thinking row for every one of those is noise, so only a reasoning
      // item that actually carries readable text becomes a row.
      const text = typeof payload.text === "string"
        ? payload.text
        : Array.isArray(payload.summary)
          ? payload.summary
            .map((part: any) => (typeof part === "string" ? part : part?.text ?? ""))
            .join("\n")
            .trim()
          : "";
      if (text) upsertConversationItem(conversation, { id, kind: "thinking", text, at });
      return;
    }
    case "function_call":
    case "custom_tool_call": {
      const callId = typeof payload.call_id === "string" ? payload.call_id : id;
      // The RAW argument, not the parsed one: Codex's is a line of JavaScript
      // whose text is what identifies the operation and carries the plan.
      const raw = payload.arguments ?? payload.input;
      const parsed = parseMaybeJson(raw);
      const steps = planSteps(raw);
      const asked = agentQuestion(parsed);
      // Remembered so a much-later echoed answer (see `stripEchoedQuestion`)
      // can be told apart from a genuine quote of the user's own.
      rememberCodexQuestionOptions(conversation, codexAsyncQuestionOptions(payload.name, parsed));
      const sent = asked ? null : sentPeerOf(conversation, String(payload.name ?? ""), parsed);
      upsertConversationItem(conversation, {
        id: `tool:${callId}`,
        kind: "tool",
        text: asked ? asked.question : sent?.body || summariseToolInput(parsed),
        at,
        tool: {
          name: toolDisplayName(String(payload.name ?? "tool")),
          wireName: String(payload.name ?? "tool"),
          kind: asked ? "question" : toolKind(String(payload.name ?? ""), parsed),
          status: "running",
        },
        ...(steps.length ? { plan: steps } : {}),
        ...(asked ? { question: asked } : {}),
        ...(sent ? { peer: sent.peer } : {}),
      });
      return;
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      const callId = typeof payload.call_id === "string" ? payload.call_id : id;
      const target = conversation.items[`tool:${callId}`];
      if (!target?.tool) return;
      const output = codexToolOutput(payload.output);
      const failed = payload.output?.success === false || CODEX_TOOL_FAILED.test(output);
      upsertConversationItem(conversation, {
        ...target,
        tool: {
          ...target.tool,
          status: failed ? "error" : "done",
          result: output,
        },
        // Codex reports a command's exit code only in its output's words, so a refusal reads from what conch printed.
        ...(target.peer ? { peer: deliveredPeer(target.peer, undefined, output, failed || /Process exited with code [1-9]/.test(output)) } : {}),
      });
      return;
    }
    default:
      return;
  }
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * One transcript line, parsed once for both of its readers: `entry` is what the reducer folds (the trimmed line;
 * undefined for a blank or torn one), `strict` what `selectWindowBranch` has always read (the line as written; null
 * when that does not parse). They differ only for a line edged with something `trim` drops and JSON does not allow.
 */
export interface ParsedLine {
  entry: unknown;
  strict: unknown;
}

function parseLine(line: string): ParsedLine {
  const trimmed = line.trim();
  let entry: unknown;
  if (trimmed) {
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // A torn or half-written final line is normal on a live transcript.
    }
  }
  if (trimmed.length === line.length) return { entry, strict: entry === undefined ? null : entry };
  let strict: unknown = null;
  try {
    strict = JSON.parse(line);
  } catch {}
  return { entry, strict };
}

/** Fold a whole transcript's lines, in order, into a conversation. */
export function buildConversation(
  sessionId: string,
  lines: readonly string[],
  format: ConversationFormat,
): Conversation {
  return conversationOf(sessionId, lines.map(parseLine), format);
}

/**
 * `buildConversation` over lines already parsed. The reducers only read an entry and build fresh rows from it, so
 * the same parsed lines fold into the same conversation every time; a cached tail relies on that.
 */
function conversationOf(sessionId: string, lines: readonly ParsedLine[], format: ConversationFormat): Conversation {
  const conversation = emptyConversation(sessionId);
  const reduce = format === "codex" ? reduceCodexLine : reduceClaudeLine;
  for (const { entry } of lines) {
    if (entry === undefined) continue;
    try {
      reduce(conversation, entry);
    } catch {
      // An entry of a shape the reducer did not expect: what it folded before throwing stays, as it always did.
    }
  }
  return conversation;
}

/** Only a still-running question may reinterpret a spoken ordinal as a choice. */
export function latestAnswerableQuestion(conversation: Conversation): AgentQuestion | null {
  return latestAnswerableQuestions(conversation)[0] ?? null;
}

/** Every question of the newest call still waiting on an answer; empty when none is. */
export function latestAnswerableQuestions(conversation: Conversation): AgentQuestion[] {
  return pendingQuestion(conversation)?.questions ?? [];
}

/**
 * The question row the session is waiting on, and its questions; null when none is.
 * Only while nothing the user said comes after it: a question from a turn that has since moved
 * on (answered in the terminal, abandoned, its turn aborted) is still "running" in the
 * transcript, and answering it would type into whatever is on screen now.
 */
export function pendingQuestion(conversation: Conversation): { id: string; questions: AgentQuestion[] } | null {
  for (let index = conversation.order.length - 1; index >= 0; index -= 1) {
    const item = conversation.items[conversation.order[index]!];
    if (startsTurn(item)) return null;
    if (item?.question && item.tool?.status === "running") return { id: item.id, questions: item.questions ?? [item.question] };
  }
  return null;
}

/** The newest `count` items — what a bottom-anchored view actually shows. */
export function conversationWindow(
  conversation: Conversation,
  count: number,
): ConversationItem[] {
  return conversation.order
    .slice(Math.max(0, conversation.order.length - count))
    .map((id) => conversation.items[id])
    .filter((item): item is ConversationItem => item !== undefined);
}

/**
 * Read the end of a transcript as a conversation.
 *
 * Only the tail, always. Claude transcripts run to megabytes and Codex rollouts
 * reach 732 MB (openai/codex#24948); this is called on every render, so reading
 * a whole file was never an option. A window of items is all any viewer shows,
 * and the tail is where they are.
 *
 * A tail read starts mid-line, so the first fragment is dropped — it is not
 * valid JSON, and a half-entry would parse as a different shape if it parsed at
 * all. The cost is losing at most one item at the far edge of the window.
 */
/** Where a conversation read starts: the end of the transcript, this far back. */
const DEFAULT_TAIL_BYTES = 512 * 1024;

/**
 * How far back a conversation read may reach when the tail holds too little.
 *
 * A Codex rollout runs to hundreds of megabytes, with single event lines of a megabyte (an image, a large tool
 * result). The last 512 KB of one 243 MB rollout held three tool calls and nothing said, so the overlay showed that
 * session hours out of date (the user, 2026-09-14). Measured on that file: 8 MB reads in 8 ms and holds 3 of your
 * messages and 7 replies; 32 MB reads in 19 ms.
 */
const MAX_TAIL_BYTES = 32 * 1024 * 1024;

/** Enough of a conversation to show: this many messages from you or the agent. */
const MIN_TAIL_MESSAGES = 6;

/**
 * The depth each transcript last needed, so a busy session is not grown back up from 512 KB on every publish.
 */
// ponytail: grows per path and never shrinks or evicts; a few ints per transcript for the daemon's life.
const tailDepth = new Map<string, number>();

function saidMessages(conversation: Conversation): number {
  let count = 0;
  for (const key of conversation.order) {
    const item = conversation.items[key];
    if (item?.kind === "assistant" || startsTurn(item)) count++;
  }
  return count;
}

/** A transcript line, parsed, and the byte it starts at. */
interface TailLine extends ParsedLine {
  at: number;
}

/**
 * A transcript's tail as last read, parsed (`keepConversationTails`).
 *
 * `lines` is every newline-ended line that starts after byte `after` (-1: from the top of the file), oldest first,
 * and `rest` what follows the last newline: usually nothing, an unfinished line while an agent is mid-write. `last`
 * is the end of the last newline-ended line as written (at most `LAST_BYTES` of it), at `lastAt`. A file that grew
 * and still holds those bytes there, newline and all, was appended to, as both agents write: only what follows is new.
 */
interface ParsedTail {
  ino: number;
  size: number;
  mtimeMs: number;
  after: number;
  lines: TailLine[];
  rest: TailLine;
  last: Buffer | null;
  lastAt: number;
  /** The most bytes any read of this file has asked for: a line further back than that is let go. */
  deepest: number;
  /** What this version of the file was built into, per read (`builtKey`). */
  built: Map<string, { conversation: Conversation; wholeFile: boolean }>;
}

/**
 * The transcripts whose tails are kept parsed between reads, and those tails.
 *
 * Every render re-read and re-parsed the tail of all thirteen published conversations whether or not they had moved:
 * 41% of the daemon's JavaScript time in a 60 s profile with 15 sessions (2026-11-02), nearly all of it `JSON.parse`,
 * with most of the 41% of CPU spent off that thread being the collector clearing up after it. Kept, an unchanged
 * transcript costs an `fstat`, and one that grew costs parsing what was appended and folding its tail again. On the
 * user's thirteen, a render's conversations went from 24 ms (32 ms of CPU, the collector's included) to 0.4 ms, with
 * nothing new and with one transcript grown alike. The memory is the parsed tails themselves, about 50 MB for those
 * thirteen, as deep as each was read (512 KB for most, 16 and 32 MB for the two full of screenshots): what every
 * render used to allocate afresh and throw away. `MAX_KEPT_TAIL_BYTES` bounds it.
 */
const keptTails = new Map<string, ParsedTail>();
let keptPaths: ReadonlySet<string> = new Set();
let keptBytes = 0;

/** Lines conversation reads have parsed, in this process: what a kept tail saves, for the tests and the measurement. */
export const conversationTailParses = { lines: 0 };

/**
 * Keep these transcripts parsed between reads, and let every other go. The daemon names the conversations it is
 * about to publish; nothing else calls this, so a hook or an MCP server reads afresh every time, as it always did.
 * `maxBytes` is `MAX_KEPT_TAIL_BYTES` but for a test.
 */
export function keepConversationTails(paths: Iterable<string>, maxBytes = MAX_KEPT_TAIL_BYTES): void {
  keptPaths = new Set(paths);
  keptBytes = maxBytes;
  for (const path of keptTails.keys()) if (!keptPaths.has(path)) keptTails.delete(path);
}

/** How much of the last line is compared to tell an append from a rewrite: enough to be sure, not a screenshot's worth. */
const LAST_BYTES = 4096;

function readRange(fd: number, start: number, end: number): Buffer {
  const bytes = Buffer.allocUnsafe(Math.max(0, end - start));
  let filled = 0;
  while (filled < bytes.length) {
    const read = readSync(fd, bytes, filled, bytes.length - filled, start + filled);
    if (read === 0) break;
    filled += read;
  }
  return filled === bytes.length ? bytes : bytes.subarray(0, filled);
}

/** A line of `bytes`, read from byte `offset` of the file. One at the top of the file loses its byte-order mark, as `Blob.text()` drops it. */
function tailLine(bytes: Buffer, start: number, end: number, offset: number): TailLine {
  let text = bytes.toString("utf8", start, end);
  if (offset + start === 0 && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  conversationTailParses.lines++;
  return { at: offset + start, ...parseLine(text) };
}

/**
 * The lines of `bytes`, read from byte `offset`: each newline-ended one that starts after `after`, and what follows
 * the last newline. The same lines `text.split("\n")` gives of the decoded text, since a newline byte is never part
 * of a longer UTF-8 sequence.
 */
function splitLines(bytes: Buffer, offset: number, after: number): Pick<ParsedTail, "lines" | "rest" | "last" | "lastAt"> {
  const lines: TailLine[] = [];
  let start = 0;
  let lastStart = -1;
  for (let newline = bytes.indexOf(0x0a); newline !== -1; newline = bytes.indexOf(0x0a, start)) {
    if (offset + start > after) lines.push(tailLine(bytes, start, newline, offset));
    lastStart = start;
    start = newline + 1;
  }
  const lastFrom = Math.max(lastStart, start - 1 - LAST_BYTES);
  return {
    lines,
    rest: tailLine(bytes, start, bytes.length, offset),
    // A copy: a view would keep the whole read alive for one line.
    last: lastStart === -1 ? null : Buffer.from(bytes.subarray(lastFrom, start - 1)),
    lastAt: offset + lastFrom,
  };
}

function freshTail(fd: number, stat: Stats, after: number): ParsedTail {
  const start = Math.max(0, after);
  return {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    after,
    ...splitLines(readRange(fd, start, stat.size), start, after),
    deepest: 0,
    built: new Map(),
  };
}

/** The kept tail brought up to a file that only grew; null when it was replaced, cut short or written over. */
function appended(tail: ParsedTail, fd: number, stat: Stats): ParsedTail | null {
  if (stat.ino !== tail.ino || stat.size <= tail.size || !tail.last) return null;
  const bytes = readRange(fd, tail.lastAt, stat.size);
  const known = tail.last.length;
  if (bytes.length <= known || bytes[known] !== 0x0a || !bytes.subarray(0, known).equals(tail.last)) return null;
  const more = splitLines(bytes.subarray(known + 1), tail.lastAt + known + 1, tail.after);
  for (const line of more.lines) tail.lines.push(line);
  tail.rest = more.rest;
  if (more.last) {
    tail.last = more.last;
    tail.lastAt = more.lastAt;
  }
  tail.size = stat.size;
  tail.mtimeMs = stat.mtimeMs;
  tail.built.clear();
  return tail;
}

/** Reach further back than the kept tail: parse the lines from `after` up to the first one it holds. False when it holds none. */
function deepened(tail: ParsedTail, fd: number, after: number): boolean {
  const first = tail.lines[0]?.at ?? tail.rest.at;
  if (first <= tail.after) return false;
  const start = Math.max(0, after);
  // These bytes end with the newline before `first`, so every line in them is whole.
  tail.lines = splitLines(readRange(fd, start, first), start, after).lines.concat(tail.lines);
  tail.after = after;
  return true;
}

/** Let go of the lines no read as deep as `tail.deepest` keeps: the window slides on as the file grows. */
function letGo(tail: ParsedTail, floor: number): void {
  if (floor <= tail.after) return;
  let drop = 0;
  while (drop < tail.lines.length && tail.lines[drop]!.at <= floor) drop++;
  if (drop) tail.lines = tail.lines.slice(drop);
  tail.after = floor;
}

/**
 * A transcript's last `tailBytes`, parsed: what `file.slice(start).text().split("\n")` gave, the first fragment
 * dropped, but kept from the last read when the transcript is one `keepConversationTails` named and has not moved,
 * or has only grown. `key` names the build a read wants (`builtKey`): when this version of the file was built into
 * it already, nothing is read. Null for an empty or unreadable file. One synchronous stretch, so two reads of one
 * file in the same render can never interleave their updates.
 */
function parsedTail(
  path: string,
  tailBytes: number,
  keyFor: (after: number) => string,
): { tail: ParsedTail; start: number; key: string } | null {
  const keep = keptPaths.has(path);
  // A kept tail whose file hasn't moved, already built for this read, is answered on one `stat`: every render asks
  // for each published conversation, moved or not, and the open, `fstat` and close this was cost three file calls
  // each, 8,615 a minute in `conch evals`' scripted load (2026-11-11).
  if (keep) {
    const kept = keptTails.get(path);
    let stat: Stats | undefined;
    try {
      stat = statSync(path);
    } catch {
      return null;
    }
    if (!stat.size) return null;
    if (kept && kept.ino === stat.ino && kept.size === stat.size && kept.mtimeMs === stat.mtimeMs) {
      const start = Math.max(0, stat.size - tailBytes);
      const key = keyFor(start > 0 ? start : -1);
      if (kept.built.has(key)) return { tail: kept, start, key };
    }
  }
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.size) return null;
    const start = Math.max(0, stat.size - tailBytes);
    const after = start > 0 ? start : -1;
    const key = keyFor(after);
    let tail = keep ? keptTails.get(path) : undefined;
    const deepest = Math.max(tail?.deepest ?? 0, tailBytes);
    if (tail && (tail.ino !== stat.ino || tail.size !== stat.size || tail.mtimeMs !== stat.mtimeMs)) {
      tail = appended(tail, fd, stat) ?? undefined;
    }
    if (tail?.built.has(key)) return { tail, start, key };
    if (tail && after < tail.after && !deepened(tail, fd, after)) tail = undefined;
    tail ??= freshTail(fd, stat, after);
    tail.deepest = deepest;
    letGo(tail, stat.size - deepest);
    if (keep) keptTails.set(path, tail);
    return { tail, start, key };
  } catch {
    keptTails.delete(path);
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * The most file the kept lines may span, every transcript together. The user's thirteen published tails span 48 MB, two
 * of them 16 and 32 MB of screenshots (2026-11-02); thirteen tails at the 32 MB cap would hold 400 MB. Past this the
 * widest let their lines go: an unchanged one is still answered from its build, and one that grew is read afresh.
 */
const MAX_KEPT_TAIL_BYTES = 64 * 1024 * 1024;

function fitKeptTails(): void {
  const span = (tail: ParsedTail) => (tail.lines.length ? tail.size - tail.lines[0]!.at : 0);
  let total = 0;
  for (const tail of keptTails.values()) total += span(tail);
  for (const tail of [...keptTails.values()].sort((a, b) => span(b) - span(a))) {
    if (total <= keptBytes) return;
    total -= span(tail);
    tail.lines = [];
    tail.last = null;
    tail.after = tail.size;
    tail.rest = { at: tail.size, entry: undefined, strict: null };
  }
}

/** The lines a read from `after` keeps, oldest first. */
function linesAfter(tail: ParsedTail, after: number): TailLine[] {
  let low = 0;
  let high = tail.lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tail.lines[middle]!.at > after) high = middle;
    else low = middle + 1;
  }
  const lines = tail.lines.slice(low);
  if (tail.rest.at > after) lines.push(tail.rest);
  return lines;
}

/** Everything a build depends on besides the file: where the read starts, the reader, the id, and a window's branch. */
function builtKey(after: number, sessionId: string, format: ConversationFormat, window: WindowIdentity | undefined): string {
  const branch = format === "claude" && window && isWindowKey(sessionId)
    ? `${window.bridgeSessionId ?? ""}\u0000${window.startedAt ?? ""}`
    : "";
  return `${after}\u0000${format}\u0000${sessionId}\u0000${branch}`;
}

/**
 * A read's own copy of a build: its own stack and map, so `withHeldQuestion` can add a row, over rows shared with
 * the build. Nothing that reads a conversation writes into a row; `attachCanvasCounts` replaces the rows it changes.
 */
function copied(conversation: Conversation): Conversation {
  return {
    sessionId: conversation.sessionId,
    order: [...conversation.order],
    items: { ...conversation.items },
    ...(conversation.shared ? { shared: true } : {}),
  };
}

/**
 * The end of a transcript as a conversation. Unless the caller names `tailBytes`, a tail holding fewer than
 * `MIN_TAIL_MESSAGES` messages is read again twice as deep, up to `MAX_TAIL_BYTES` or the start of the file.
 */
export async function readConversationTail(
  transcriptPath: string,
  sessionId: string,
  format: ConversationFormat,
  options: { window?: WindowIdentity | undefined; tailBytes?: number } = {},
): Promise<Conversation> {
  if (options.tailBytes !== undefined) {
    return (await readConversationTailOnce(transcriptPath, sessionId, format, options.window, options.tailBytes)).conversation;
  }
  let tailBytes = tailDepth.get(transcriptPath) ?? DEFAULT_TAIL_BYTES;
  for (;;) {
    const { conversation, wholeFile } = await readConversationTailOnce(transcriptPath, sessionId, format, options.window, tailBytes);
    if (wholeFile || tailBytes >= MAX_TAIL_BYTES || saidMessages(conversation) >= MIN_TAIL_MESSAGES) {
      tailDepth.set(transcriptPath, tailBytes);
      return conversation;
    }
    tailBytes = Math.min(tailBytes * 2, MAX_TAIL_BYTES);
  }
}

async function readConversationTailOnce(
  transcriptPath: string,
  sessionId: string,
  format: ConversationFormat,
  window: WindowIdentity | undefined,
  tailBytes: number,
): Promise<{ conversation: Conversation; wholeFile: boolean }> {
  const read = parsedTail(transcriptPath, tailBytes, (after) => builtKey(after, sessionId, format, window));
  if (!read) return { conversation: emptyConversation(sessionId), wholeFile: true };
  let built = read.tail.built.get(read.key);
  if (!built) {
    const after = read.start > 0 ? read.start : -1;
    built = {
      conversation: buildTail(transcriptPath, linesAfter(read.tail, after), sessionId, format, window),
      wholeFile: read.start === 0,
    };
    read.tail.built.set(read.key, built);
    if (keptTails.get(transcriptPath) === read.tail) fitKeptTails();
  }
  // Canvas counts come from files beside the transcript, so they are put on every read, never kept with the build.
  const conversation = copied(built.conversation);
  await attachCanvasCounts(conversation);
  return { conversation, wholeFile: built.wholeFile };
}

function buildTail(
  transcriptPath: string,
  parsed: readonly ParsedLine[],
  sessionId: string,
  format: ConversationFormat,
  window: WindowIdentity | undefined,
): Conversation {
  const options = { window };
  let lines = parsed;
  // A key that names a window (`<id>#<pid>`) asks for that window's branch of
  // the file both windows write. A plain id is one window and reads as before.
  let shared = false;
  if (format === "claude" && options.window && isWindowKey(sessionId)) {
    ({ lines, shared } = selectWindowBranch(lines, options.window));
  }
  const conversation = conversationOf(sessionId, lines, format);
  if (shared) conversation.shared = true;
  if (format === "claude") attachSidechainPaths(conversation, transcriptPath);
  return conversation;
}

/** What the registry says about one window of a shared session (`~/.claude/sessions/<pid>.json`). */
export interface WindowIdentity {
  /** `session_<s>`; the transcript's `bridge-session` records carry `cse_<s>`. */
  bridgeSessionId?: string;
  /** When this window's process started, epoch ms. */
  startedAt?: number;
}

/** `session_01AV…` and `cse_01AV…` name the same bridge session: the suffix is the id. */
function bridgeSuffix(id: unknown): string {
  return typeof id === "string" ? id.replace(/^[a-z]+_/i, "") : "";
}

/**
 * Which branch of a shared transcript is this window's (A8).
 *
 * `claude --resume <id>` in a second terminal keeps the id, so two windows
 * write one file. Claude Code chains records by `parentUuid`, so the branches
 * separate exactly; what the file never says outright is which branch is
 * whose. Two exact signals do, and only these are used — never cwd (it moves
 * as a session `cd`s: one window wrote three) and never recency (the branch
 * written last is the one you are NOT looking at, as often as not). A
 * confidently wrong conversation is worse than a shared one, so with neither
 * signal the whole file is returned and marked shared.
 *
 * 1. Before every model call, Claude Code 2.1.266 writes a preamble —
 *    `last-prompt {leafUuid}` … `bridge-session {bridgeSessionId: "cse_<s>"}`
 *    — and the window's registry entry carries `bridgeSessionId:
 *    "session_<s>"`, the same suffix. The preamble names the leaf this window
 *    is about to extend, so its ANCHOR is the record that continues that leaf,
 *    and the branch is the chain through it. Walking down from the window's
 *    last anchor stops where another window's anchor takes over: a window idle
 *    since the other resumed from its leaf keeps its own history, not the
 *    other's work — which is exactly the `morrow site` / morrow-swap bug.
 * 2. Failing that, when exactly one branch's leaf is newer than the window's
 *    registry `startedAt`, it is that branch: the other's work predates this
 *    window entirely.
 */
export function selectWindowBranch(
  lines: readonly string[],
  window: WindowIdentity,
): { lines: readonly string[]; shared: boolean };
/** The same, over lines a cached tail parsed already (`ParsedLine.strict` is each one as read here). */
export function selectWindowBranch<Line extends ParsedLine>(
  lines: readonly Line[],
  window: WindowIdentity,
): { lines: readonly Line[]; shared: boolean };
export function selectWindowBranch(
  lines: readonly (string | ParsedLine)[],
  window: WindowIdentity,
): { lines: readonly (string | ParsedLine)[]; shared: boolean } {
  const entries: any[] = lines.map((line) => {
    if (typeof line !== "string") return line.strict;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
  const byUuid = new Map<string, any>();
  const children = new Map<string, any[]>();
  for (const entry of entries) {
    if (typeof entry?.uuid !== "string") continue;
    byUuid.set(entry.uuid, entry);
    if (typeof entry.parentUuid !== "string") continue;
    const siblings = children.get(entry.parentUuid) ?? [];
    siblings.push(entry);
    children.set(entry.parentUuid, siblings);
  }
  if (byUuid.size === 0) return { lines, shared: false };

  // The chain through `leaf`, in file order; records with no uuid are not on
  // any chain and pass through (the reducer ignores nearly all of them).
  const branch = (leaf: any) => {
    const keep = new Set<string>();
    for (let cur = leaf; cur; cur = byUuid.get(cur.parentUuid)) keep.add(cur.uuid);
    return lines.filter((_, index) => {
      const entry = entries[index];
      return typeof entry?.uuid !== "string" || keep.has(entry.uuid);
    });
  };

  const suffix = bridgeSuffix(window.bridgeSessionId);
  if (suffix) {
    // Each preamble waits for its anchor: the first record that IS the leaf it
    // named or continues from it. Resolved in one pass, in file order.
    const pending: Array<{ leaf: string; own: boolean }> = [];
    const anchors: Array<{ own: boolean; entry: any }> = [];
    let leafUuid: string | undefined;
    for (const entry of entries) {
      if (entry?.type === "last-prompt" && typeof entry.leafUuid === "string") {
        leafUuid = entry.leafUuid;
      } else if (entry?.type === "bridge-session" && leafUuid) {
        pending.push({ leaf: leafUuid, own: bridgeSuffix(entry.bridgeSessionId) === suffix });
      } else if (typeof entry?.uuid === "string") {
        for (let index = pending.length - 1; index >= 0; index -= 1) {
          const waiting = pending[index]!;
          if (entry.uuid !== waiting.leaf && entry.parentUuid !== waiting.leaf) continue;
          anchors.push({ own: waiting.own, entry });
          pending.splice(index, 1);
        }
      }
    }
    const mine = anchors.filter((anchor) => anchor.own).at(-1);
    if (mine) {
      const foreign = new Set(anchors.filter((anchor) => !anchor.own).map((anchor) => anchor.entry));
      let leaf = mine.entry;
      for (;;) {
        const own = (children.get(leaf.uuid) ?? []).filter((child) => !foreign.has(child));
        // ponytail: a fork below the last anchor that no preamble explains is
        // stopped at, not guessed — the branch ends here rather than wrongly.
        if (own.length !== 1) break;
        leaf = own[0];
      }
      return { lines: branch(leaf), shared: false };
    }
  }

  if (window.startedAt) {
    const leaves = [...byUuid.values()].filter((entry) => !children.has(entry.uuid));
    const newer = leaves.filter((leaf) => (Date.parse(leaf.timestamp ?? "") || 0) > window.startedAt!);
    if (newer.length === 1) return { lines: branch(newer[0]), shared: false };
  }
  return { lines, shared: true };
}

/**
 * The reply a session just gave: the trailing run of assistant text, thinking
 * skipped, ending at the first tool call or user turn — what `lastAssistantText`
 * reads from the file, taken from a conversation instead so that a window of a
 * shared session answers from its own branch.
 */
export function lastAssistantReply(conversation: Conversation): string {
  const texts: string[] = [];
  for (let index = conversation.order.length - 1; index >= 0; index -= 1) {
    const item = conversation.items[conversation.order[index]!];
    if (!item || item.kind === "thinking") continue;
    if (item.kind !== "assistant") break;
    texts.unshift(item.text);
  }
  return texts.join("\n").trim();
}

/** What the voice says for a shared window's reply (A8), as the apps' note does. */
export const SHARED_WINDOW_NOTE = "Shared with another window.";

/**
 * The sentences to read, with the shared note said once just before what is
 * left — at the cursor, so what the announcement already covered is still
 * matched against the reply's own sentences and never read twice.
 */
export function withSharedNote(sentences: readonly string[], cursor: number): string[] {
  if (cursor >= sentences.length) return [...sentences];
  return [...sentences.slice(0, cursor), SHARED_WINDOW_NOTE, ...sentences.slice(cursor)];
}

/** A conversation trimmed to what is worth putting on a wire. */
export interface PublishedConversation {
  sessionId: string;
  items: ConversationItem[];
  /** True when older items exist above the window, so a viewer can say so. */
  truncated: boolean;
  /** True when this window's branch could not be told from the other's (A8). */
  shared?: boolean;
}

const DEFAULT_WINDOW = 40;
const DEFAULT_ITEM_CHARS = 4_000;
/** Tool rows are titles; their output belongs behind a tap, not in every frame. */
const DEFAULT_TOOL_RESULT_CHARS = 400;
/**
 * A long tool result as its start and its END, with the cut named between them. Keeping
 * only the start showed a failing build's passing lines and hid the error, which is last.
 * The result stays over `chars`, so an app still reads it as cut and offers the whole of it.
 */
function cutMiddle(text: string, chars: number): string {
  const head = Math.round(chars * 0.375);
  const tail = chars - head;
  return `${text.slice(0, head)}\n… ${text.length - chars} characters cut …\n${text.slice(text.length - tail)}`;
}

/** Messages always carried, even when tool calls have pushed them out of the window. */
const MIN_SPOKEN_ITEMS = 6;

/**
 * Bound a conversation for publishing.
 *
 * Two independent caps, because they fail differently. The WINDOW bounds how
 * many items ride along — without it, a long session's every render would push
 * the whole history over a metered phone relay. The per-item cap bounds a single
 * enormous item, which one pasted file or one `cat` of a large file produces on
 * its own regardless of how few items there are.
 */
export function publishedConversation(
  conversation: Conversation,
  options: {
    windowSize?: number;
    itemChars?: number;
    toolResultChars?: number;
  } = {},
): PublishedConversation {
  const windowSize = options.windowSize ?? DEFAULT_WINDOW;
  const itemChars = options.itemChars ?? DEFAULT_ITEM_CHARS;
  const toolResultChars = options.toolResultChars ?? DEFAULT_TOOL_RESULT_CHARS;
  // Guarantee the window contains what was SAID, not only what was done.
  //
  // A plain "last N items" window is wrong for an agent mid-task: one Codex
  // session ran a Playwright loop that filled the entire window with tool
  // calls, so the pane showed a wall of commands and none of the replies: the
  // user saw nothing but a string of tool calls. The newest few
  // messages are pulled in even when they have scrolled past N, so a session
  // always shows its conversation and its work, not just its work.
  const recent = conversationWindow(conversation, windowSize);
  const inWindow = new Set(recent.map((item) => item.id));
  const spoken = conversation.order
    .map((id) => conversation.items[id])
    .filter((item): item is ConversationItem =>
      item !== undefined && (item.kind === "assistant" || startsTurn(item))
    )
    .slice(-MIN_SPOKEN_ITEMS)
    .filter((item) => !inWindow.has(item.id));
  const ordered = conversation.order
    .filter((id) => inWindow.has(id) || spoken.some((item) => item.id === id))
    .map((id) => conversation.items[id]!)
    .filter(Boolean);
  const items = ordered.map((item) => {
    // Keep the TAIL of a long message: the end is what was just said, and the
    // beginning is what has already scrolled past. Say so, though — an
    // unmarked cut lands mid-word and reads as a rendering bug rather than a
    // trim ("Serene digital vault…" arrived on screen as "erene digital").
    const text = item.text.length > itemChars
      ? `…${item.text.slice(item.text.length - itemChars)}`
      : item.text;
    const result = item.tool?.result;
    const materialDetail = item.material?.detail;
    return {
      ...item,
      text,
      ...(item.tool
        ? {
          tool: {
            ...item.tool,
            ...(result && result.length > toolResultChars
              ? { result: cutMiddle(result, toolResultChars) }
              : {}),
          },
        }
        : {}),
      ...(item.material
        ? {
          material: {
            ...item.material,
            ...(materialDetail && materialDetail.length > itemChars
              ? { detail: `${materialDetail.slice(0, itemChars)}…` }
              : {}),
          },
        }
        : {}),
    };
  });
  return {
    sessionId: conversation.sessionId,
    items,
    truncated: conversation.order.length > items.length,
    ...(conversation.shared ? { shared: true } : {}),
  };
}

export interface ConversationDelta {
  sessionId: string;
  /** The full key stack for the published window: cheap, and it encodes order. */
  order: string[];
  /** Only the items whose revision moved since the peer's last known state. */
  changed: ConversationItem[];
}

/**
 * What to send a viewer that already knows `known`.
 *
 * Re-sending every item on every render is the same "replace wholesale" mistake
 * one level up, and over the phone relay it is the one that would be felt.
 */
export function conversationDelta(
  conversation: Conversation,
  known: Readonly<Record<string, number>>,
  windowSize: number,
): ConversationDelta {
  const items = conversationWindow(conversation, windowSize);
  return {
    sessionId: conversation.sessionId,
    order: items.map((item) => item.id),
    changed: items.filter((item) => known[item.id] !== item.rev),
  };
}

/** Apply a delta to a viewer's copy. Mirrors what each app will do natively. */
export function applyConversationDelta(
  conversation: Conversation,
  delta: ConversationDelta,
): Conversation {
  const items = { ...conversation.items };
  for (const item of delta.changed) items[item.id] = item;
  // Drop anything no longer referenced, so a long session cannot grow forever.
  const order = delta.order;
  const kept: Record<string, ConversationItem> = {};
  for (const id of order) if (items[id]) kept[id] = items[id]!;
  return { sessionId: delta.sessionId, order, items: kept };
}
