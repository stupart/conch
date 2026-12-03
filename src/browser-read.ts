/**
 * `browser read`'s answer as an agent gets it: compact, unless it asks for all of it.
 *
 * 2026-11-11: reading a page was what conch's results cost agents most. 175 reads in 7 days of Claude Code transcripts
 * on this Mac came to 1.5 MB, 8.6 KB each on average (p50 6.3 KB, p90 19.7 KB): a third the page's words, a third its
 * links (their full addresses alone 18%), 11% its buttons, and most of the rest the JSON's indentation. After a read,
 * agents acted on a ref (53 of the next calls) or opened another page (55); neither needs every word of a long page. So
 * a read shows one page of the words (`READ_PAGE_CHARS`, cut at a line), the links, buttons and fields that are in it,
 * same-site links by their path, and says how to get the rest: the next page, the lines that mention some words (find),
 * the section under a heading (section), one part of the page by a CSS selector (the Mac app reads only that part), or
 * the whole read as it was before (full).
 *
 * 2026-12-03: an agent gave up on conch's browser for the user's Chrome: "Conch's reader cuts long pages short, so I'm
 * pulling the signed picture addresses with one small script in a Chrome tab instead." The app's script and the daemon
 * each kept 12,000 characters and 150 links of any page, so the pages and the finds ran out before the page did, and a
 * read had no pictures at all. Now the views are of the whole page (browser-workbench.ts reads it whole, through a
 * file): its last page holds its last words, a find looks through all of it, and every link, button, field and image
 * is listed by kind, a page at a time (`list`). What a read can't hold (past conch's ceiling, a frame from another
 * site) it says, with why (`readNotes`), and the whole read too large to answer goes to a file (`wholeReadText`).
 *
 * Pure: the daemon answers `conch agent browser read` with it (browser-workbench.ts), the MCP server and the CLI fall
 * back on it for a daemon from before, and the evals and tests run it on reads as the Mac app's script returns them
 * (ConchDesign `WorkbenchScript`).
 */

/** The words one page of a read shows: about 500 tokens. A read's median page had 1,013 characters, its p90 8,344. */
export const READ_PAGE_CHARS = 2_000;
/** The most of each kind of element one view of the words lists; the median read had 19 links, 13 buttons and 1 field. */
export const READ_SHOWN = { links: 40, buttons: 25, fields: 30 } as const;
/** A list of one kind (`--links`, `--buttons`, `--fields`, `--images`): this many a page. An image's address is often long. */
export const READ_LIST_PAGE = { links: 50, buttons: 50, fields: 50, images: 20 } as const;
export type ReadKind = keyof typeof READ_LIST_PAGE;
export const READ_KINDS = Object.keys(READ_LIST_PAGE) as ReadKind[];
/** The most lines a page of a find shows, and how much of a long line round the words. */
export const READ_FIND_LINES = 40;
export const READ_FIND_LINE_CHARS = 300;
/** The headings the outline of a page names. */
export const READ_SECTIONS_SHOWN = 20;
/** The longest a link's address is shown: a longer one is a ref's to click, not an address to type (831 had a query). */
export const READ_HREF_MAX = 120;
/** The longest find or section words, and a selector (the browser's own target limit). */
export const READ_WORDS_MAX = 200;
export const READ_SELECTOR_MAX = 500;
/** The highest page an agent may name: a page of 5 MB is 2,500 pages of words. */
export const READ_PAGE_MAX = 1_000_000;
/** The whole read (`full`) is answered as it is up to this many bytes of JSON, well inside a control frame (64 KiB). */
export const READ_INLINE_MAX = 48_000;
/**
 * A view's share of that frame, in bytes of JSON: a page of a list holds about this many of its elements (a signed
 * image address can be thousands of characters), and a page of a find this many lines and of each kind it shows. One
 * element is a page however long it is; the pages are the same for the same read, so `page` goes on where it was.
 */
export const READ_LIST_BYTES = 24_000;
export const READ_FIND_BYTES = { lines: 12_000, elements: 6_000 } as const;
/** A field's value as a view shows it; the whole read has more, and a view says how long it is (`valueChars`). */
export const READ_VALUE_SHOWN = 500;
/** The longest path `out` takes. */
export const READ_OUT_MAX = 1_024;

/** What part of a read an agent asked for. Nothing: the first page. */
export interface ReadView {
  /** The whole read: every word, link, button, field and image. */
  full?: boolean;
  /** A page of the words (of the section, when one is named), of a find's matches, or of a list, from 1. */
  page?: number;
  /** The lines, links, buttons, fields and images that mention these words (any case). */
  find?: string;
  /** The words under the heading that says this, to the next heading of its level or above. */
  section?: string;
  /** A CSS selector: the Mac app reads only the part of the page it selects. */
  selector?: string;
  /** Every one of a kind of element, a page at a time (with find, those that say the words). */
  list?: ReadKind;
  /** Scroll the page to its bottom before reading it, so what it loads as it is scrolled is in the read. */
  scroll?: boolean;
  /** The whole read, written to a file however small (conch's own, in a temp folder), not answered. */
  file?: boolean;
  /** The whole read, written to this file. The caller's own process writes it, never the daemon. */
  out?: string;
}

/** A view an agent can't have: what it asked doesn't fit the page (a page past the end, a section it doesn't have). */
export class ReadViewError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const oneLine = (value: string) => !/[\n\r\u0000-\u001f\u007f]/.test(value);
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/**
 * The view a call's arguments ask for, or what is wrong with them: `full`, `page`, `find`, `section`, `selector`,
 * `links`, `buttons`, `fields` or `images` (a list), `scroll`, `out`, and the daemon's own `file`.
 */
export function readView(args: Record<string, unknown>): ReadView | { error: string } {
  const view: ReadView = {};
  for (const name of ["full", "scroll", "file", ...READ_KINDS]) {
    if (Object.hasOwn(args, name) && typeof args[name] !== "boolean") return { error: `${name} must be true or false` };
  }
  if (args.full === true) view.full = true;
  if (args.scroll === true) view.scroll = true;
  if (args.file === true) Object.assign(view, { full: true, file: true });
  const kinds = READ_KINDS.filter((kind) => args[kind] === true);
  // A view as the daemon is sent it names its list by kind.
  if (Object.hasOwn(args, "list")) {
    if (!READ_KINDS.includes(args.list as ReadKind)) return { error: `list must be one of ${READ_KINDS.join(", ")}` };
    if (!kinds.includes(args.list as ReadKind)) kinds.push(args.list as ReadKind);
  }
  if (kinds.length > 1) return { error: `pass one of ${READ_KINDS.join(", ")}: each lists one kind` };
  if (kinds.length) view.list = kinds[0];
  if (Object.hasOwn(args, "page")) {
    const page = args.page;
    if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > READ_PAGE_MAX) return { error: "page must be a whole number from 1" };
    view.page = page;
  }
  for (const [name, max] of [["find", READ_WORDS_MAX], ["section", READ_WORDS_MAX], ["selector", READ_SELECTOR_MAX]] as const) {
    if (!Object.hasOwn(args, name)) continue;
    const value = args[name];
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || trimmed.length > max || !oneLine(trimmed)) return { error: `${name} must be 1 to ${max} characters on one line` };
    view[name] = trimmed;
  }
  if (Object.hasOwn(args, "out")) {
    const out = typeof args.out === "string" ? args.out.trim() : "";
    if (!out || out.length > READ_OUT_MAX || !oneLine(out)) return { error: `out must be a file's path, 1 to ${READ_OUT_MAX} characters on one line` };
    Object.assign(view, { out, full: true, file: true });
  }
  if (view.find !== undefined && view.section !== undefined) return { error: "pass one of find or section: find looks through the whole page" };
  if (view.full && (view.page !== undefined || view.find !== undefined || view.section !== undefined || view.list)) {
    return { error: `${view.out !== undefined ? "out writes" : "full is"} the whole read: pass it alone, or with selector or scroll` };
  }
  if (view.list && view.section !== undefined) return { error: `${view.list} lists every one of the page (or of selector's part): narrow it with find, not section` };
  return view;
}

type Item = Record<string, unknown>;

const items = (value: unknown): Item[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const words = (value: unknown) => (typeof value === "string" ? value : "");

/** A link's address as a read shows it: a same-site one by its path (or its #fragment on this page), any other whole. */
export function compactHref(href: string, pageUrl: string, max: number = READ_HREF_MAX): string {
  const cap = (text: string) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  let page: URL;
  let link: URL;
  try {
    page = new URL(pageUrl);
    link = new URL(href);
  } catch {
    return cap(href);
  }
  if (link.origin !== page.origin || !/^https?:$/.test(link.protocol)) return cap(href);
  if (link.pathname === page.pathname && link.search === page.search && link.hash) return cap(link.hash);
  return cap(`${link.pathname}${link.search}${link.hash}`);
}

/**
 * Where each element's words appear in the page's words: the next place after the element before it, as the page has
 * them in order, else the first; undefined for one whose words aren't there at all (an icon's aria-label, a field
 * known by its placeholder: 1,477 of 4,010 buttons in the reads above), which the page's first view lists. Lines are
 * joined with spaces, as an element's own words are, so a card link over two lines is found.
 */
function placed(list: Item[], flat: string, wordsOf: (item: Item) => string): Array<number | undefined> {
  let cursor = 0;
  return list.map((item) => {
    const said = wordsOf(item).replace(/…$/, "").trim();
    if (said.length < 2) return undefined;
    let at = flat.indexOf(said, cursor);
    if (at < 0) at = flat.indexOf(said);
    if (at < 0) return undefined;
    if (at >= cursor) cursor = at + said.length;
    return at;
  });
}

/** The page's words cut into pages of about `size` characters, each ending at a line (else a space) when one is near. */
export function textPages(text: string, start: number, end: number, size = READ_PAGE_CHARS): Array<[number, number]> {
  const pages: Array<[number, number]> = [];
  let at = start;
  while (at < end) {
    let stop = Math.min(end, at + size);
    if (stop < end) {
      const line = text.lastIndexOf("\n", stop - 1);
      const space = text.lastIndexOf(" ", stop - 1);
      if (line > at + size / 2) stop = line + 1;
      else if (space > at + size / 2) stop = space + 1;
    }
    pages.push([at, stop]);
    at = stop;
  }
  return pages.length ? pages : [[start, start]];
}

/** Where a heading's words start a line, from `from` on; -1 when no line starts with them. */
function lineStart(text: string, said: string, from: number): number {
  const wanted = said.replace(/…$/, "").trim();
  if (!wanted) return -1;
  for (let at = text.indexOf(wanted, from); at >= 0; at = text.indexOf(wanted, at + 1)) {
    if (at === 0 || text[at - 1] === "\n") return at;
  }
  return -1;
}

interface Heading { level: number; text: string }

function headingsOf(value: unknown): Heading[] {
  return items(value).flatMap((heading) =>
    typeof heading.level === "number" && typeof heading.text === "string" && heading.text ? [{ level: heading.level, text: heading.text }] : []);
}

/**
 * Words as an agent types them off a screenshot, to match the page's: its typography as plain keys (an ellipsis as three
 * dots, curly quotes straight, dashes as hyphens, no zero-width spaces), in lower case. The page script's `plain` is the
 * same, for a click's words (ConchDesign WorkbenchScript.swift).
 */
export function plainWords(value: string): string {
  return value
    .replace(/[​-‍⁠﻿­]/g, "")
    .replace(/…/g, "...")
    .replace(/[‘’‚‛′ʼ]/g, "'")
    .replace(/[“”„‟″«»]/g, "\"")
    .replace(/[‐-―−]/g, "-")
    .toLowerCase();
}

/** The first that matches, by the same words, then words it starts with, then words it holds (any case). */
function bestMatch<T>(candidates: T[], wordsOf: (candidate: T) => string, wanted: string): T | undefined {
  const lower = plainWords(wanted);
  const said = (candidate: T) => plainWords(wordsOf(candidate).replace(/…$/, "").trim());
  return candidates.find((one) => said(one) === lower)
    ?? candidates.find((one) => said(one).startsWith(lower))
    ?? candidates.find((one) => said(one).includes(lower));
}

/** The span of the words a section covers, and what it is called; a `ReadViewError` when the page has no such part. */
function sectionSpan(text: string, headings: Heading[], name: string): { start: number; end: number; section: string; note?: string } {
  const starts: number[] = [];
  let cursor = 0;
  for (const heading of headings) {
    const at = lineStart(text, heading.text, cursor);
    starts.push(at);
    if (at >= 0) cursor = at + 1;
  }
  const found = headings.map((heading, index) => ({ heading, index })).filter(({ index }) => starts[index]! >= 0);
  const match = bestMatch(found, ({ heading }) => heading.text, name);
  if (match) {
    const start = starts[match.index]!;
    const next = found.find(({ heading, index }) => index > match.index && heading.level <= match.heading.level && starts[index]! > start);
    return { start, end: next ? starts[next.index]! : text.length, section: match.heading.text };
  }
  // No heading says it (or the Mac app is older than headings): the line that does, and on from there.
  const lines: Array<{ at: number; line: string }> = [];
  for (let at = 0; at < text.length;) {
    const stop = text.indexOf("\n", at);
    const end = stop < 0 ? text.length : stop;
    if (end > at) lines.push({ at, line: text.slice(at, end) });
    at = end + 1;
  }
  const line = bestMatch(lines, (one) => one.line, name);
  if (line) {
    return {
      start: line.at,
      end: text.length,
      section: line.line.length > 120 ? `${line.line.slice(0, 119)}…` : line.line,
      note: headings.length ? "no heading says that: from the line that does, to the end" : "conch's Mac app didn't say where headings are, so this runs from the line that says it to the end",
    };
  }
  const outline = headings.filter((heading) => heading.level <= 3).slice(0, READ_SECTIONS_SHOWN).map((heading) => heading.text);
  throw new ReadViewError(`nothing on the page is a heading or a line that says "${name}"${outline.length ? `; its sections: ${outline.join(" · ")}` : ""}`);
}

/** The elements of one view: those whose words are in [start, end), and (on a page's first view) those placed nowhere. */
function inSpan(list: Item[], at: Array<number | undefined>, start: number, end: number, unplaced: boolean): Item[] {
  return list.filter((_, index) => {
    const position = at[index];
    return position === undefined ? unplaced : position >= start && position < end;
  });
}

/** At most `max`, and how many were left out. */
function capped(list: Item[], max: number): { shown: Item[]; left: number } {
  return { shown: list.slice(0, max), left: Math.max(0, list.length - max) };
}

/** Links as a view shows them: each address compact, and a link the same as one before it (words and address) once. */
function shownLinks(list: Item[], pageUrl: string, dedupe = true, hrefMax = READ_HREF_MAX): Item[] {
  const seen = new Set<string>();
  return list.flatMap((link) => {
    const href = typeof link.href === "string" ? compactHref(link.href, pageUrl, hrefMax) : undefined;
    const key = `${words(link.text)}\u0000${href ?? ""}`;
    if (dedupe && seen.has(key)) return [];
    seen.add(key);
    return [{ ref: link.ref, text: words(link.text), ...(href ? { href } : {}) }];
  });
}

const encoder = new TextEncoder();
/** An item's size as a reply carries it: the bytes of its JSON. */
const bytesOf = (item: unknown) => encoder.encode(typeof item === "string" ? item : JSON.stringify(item)).length;

/**
 * A page's worth of a list, from 1: the slice, and how many pages there are (at least one). A page holds at most `per`
 * items and about `budget` bytes of them, and at least one.
 */
function pageOf<T>(list: T[], per: number, page: number, budget = Infinity): { shown: T[]; pages: number } {
  const ranges: Array<[number, number]> = [];
  let start = 0;
  let used = 0;
  list.forEach((item, index) => {
    const cost = budget === Infinity ? 0 : bytesOf(item);
    if (index > start && (index - start >= per || used + cost > budget)) {
      ranges.push([start, index]);
      start = index;
      used = 0;
    }
    used += cost;
  });
  ranges.push([start, list.length]);
  const [from, to] = ranges[page - 1] ?? [0, 0];
  return { shown: list.slice(from, to), pages: ranges.length };
}

/** A field as a view shows it: a long value cut to `READ_VALUE_SHOWN`, saying how long it is. */
function shownField(field: Item): Item {
  const value = typeof field.value === "string" ? field.value : undefined;
  if (value === undefined || value.length <= READ_VALUE_SHOWN) return field;
  return { ...field, value: value.slice(0, READ_VALUE_SHOWN), valueChars: Math.max(typeof field.valueChars === "number" ? field.valueChars : 0, value.length) };
}

/**
 * What a read left out or did, and why, in words an agent acts on: the page was past conch's ceiling, it has frames
 * (read, or from other sites and not), it was scrolled first and how far, it changed since the last page of it was read,
 * or the app that read it is older than reading whole pages or parts. The daemon (browser-workbench.ts) and the app's
 * script set what this reads (`cut`, `frames`, `scrolled`, `changed`, `older`).
 */
export function readNotes(read: Record<string, unknown>, view: ReadView = {}): string[] {
  const notes: string[] = [];
  if (read.changed === true) {
    notes.push("the page changed since your last read of it, so this page may not follow on from the one before, and refs from before may name other things now: read it again from page 1 if you need all of it");
  }
  // An app from before 2026-11-11 reads the whole page whatever it is asked; one from before 2026-12-03 cuts it short.
  if (view.selector && typeof read.scope !== "string") notes.push("conch's Mac app read the whole page: the one running is older than reading one part");
  if (read.older === true) notes.push("conch's Mac app is older than reading whole pages, so it cut this one short (at about 12,000 characters and 150 links): update conch to read it to its end");
  if (isRecord(read.cut)) {
    const had = Object.entries(read.cut).filter(([, total]) => typeof total === "number");
    const held = (kind: string) => (kind === "text" ? words(read.text).length : items(read[kind]).length);
    const named = (kind: string) => (kind === "text" ? "characters of words" : kind);
    if (had.length) {
      notes.push(`this page is larger than conch reads at once: it has ${had.map(([kind, total]) => `${(total as number).toLocaleString("en-US")} ${named(kind)}`).join(", ")}, and this read holds the first ${had.map(([kind]) => `${held(kind).toLocaleString("en-US")} ${named(kind)}`).join(", ")}; read the rest a part at a time with a selector`);
    }
  }
  const frames = items(read.frames);
  const inRead = frames.filter((frame) => frame.read === true).length;
  const outside = frames.filter((frame) => frame.read !== true).map((frame) => words(frame.src) || "a frame with no address");
  if (inRead) notes.push(`the words of ${plural(inRead, "frame")} on the page follow its own words, each under [frame <address>], with no refs: to act in one, open its address with browser open`);
  if (outside.length) {
    notes.push(`${plural(outside.length, "frame")} from another site ${outside.length === 1 ? "isn't" : "aren't"} in this read, as a page can't reach into ${outside.length === 1 ? "it" : "them"}: ${outside.slice(0, 3).join(", ")}${outside.length > 3 ? ` and ${outside.length - 3} more` : ""}; open one with browser open to read it`);
  }
  if (isRecord(read.scrolled)) {
    const { steps, from, to, stopped, box } = read.scrolled;
    const n = (value: unknown) => (typeof value === "number" ? value.toLocaleString("en-US") : "?");
    const where = typeof box === "string" && box ? ` (the page scrolls inside ${box}, not the window)` : "";
    if (stopped === "none") notes.push("nothing on the page scrolls, so it was read as it was");
    else if (stopped === "end") notes.push(`scrolled to the bottom first (${plural(typeof steps === "number" ? steps : 0, "step")}), until the page stopped growing: ${n(from)} to ${n(to)} pixels tall${where}; then back to where it was`);
    else notes.push(`stopped scrolling at conch's ${stopped === "time" ? "time" : "step"} limit (${plural(typeof steps === "number" ? steps : 0, "step")}) before the page's end, which grew from ${n(from)} to ${n(to)} pixels tall${where}: there may be more below, which scrolling again may load`);
  }
  return notes;
}

/** An image as a line shows it: its size, its words and its address; a `data:` address by its kind and length alone. */
function imageLine(image: Item): string {
  const width = typeof image.width === "number" ? image.width : 0;
  const height = typeof image.height === "number" ? image.height : 0;
  const background = image.kind === "background";
  const size = width && height ? `${width}x${height}${background ? " on the page" : ""}` : "not loaded yet";
  const data = typeof image.dataChars === "number" ? ` (${image.dataChars.toLocaleString("en-US")} characters, not shown)` : "";
  const flags = `${background ? " (background)" : ""}${image.shown === false ? " (not shown on the page)" : ""}`;
  return `image ${String(image.ref)} ${size} ${JSON.stringify(words(image.alt))} ${words(image.src)}${data}${flags}`;
}

/** A read's elements, a line each, as `conch agent browser read` prints them and its file holds them. */
export function elementLines(answer: Record<string, unknown>): string[] {
  const quoted = (text: unknown) => JSON.stringify(String(text ?? ""));
  const lines: string[] = [];
  for (const link of items(answer.links)) lines.push(`link ${String(link.ref)} ${quoted(link.text)}${link.href ? ` ${String(link.href)}` : ""}`);
  for (const button of items(answer.buttons)) lines.push(`button ${String(button.ref)} ${quoted(button.text)}`);
  for (const field of items(answer.fields)) {
    const named = field.label ?? field.name;
    const value = typeof field.value === "string" ? field.value : undefined;
    const more = value !== undefined && typeof field.valueChars === "number" ? ` (the first ${value.length.toLocaleString("en-US")} of ${field.valueChars.toLocaleString("en-US")} characters)` : "";
    lines.push(`field ${String(field.ref)} ${String(field.type ?? "text")}${named ? ` ${quoted(named)}` : ""}${value !== undefined ? ` = ${quoted(value)}${more}` : ""}${field.checked !== undefined ? ` checked=${String(field.checked)}` : ""}${field.disabled ? " disabled" : ""}`);
  }
  for (const image of items(answer.images)) lines.push(imageLine(image));
  return lines;
}

/**
 * The whole read as a file holds it: what page it is and what was left out, every word, then every element a line,
 * each link and image by its whole address.
 */
export function wholeReadText(read: Record<string, unknown>): string {
  const head = [
    `tab ${String(read.tab ?? "?")}: ${words(read.title)}`,
    words(read.url),
    ...(typeof read.scope === "string" ? [`part ${read.scope}`] : []),
    ...readNotes(read).map((note) => `note: ${note}`),
  ];
  return [...head, "", words(read.text), "", ...elementLines(read), ""].join("\n");
}

/**
 * How to get more, in the words of the way the agent called it: flags for the CLI, arguments for the MCP tool. Absent
 * when the view showed everything there was.
 */
export function moreHint(answer: Record<string, unknown>, style: "cli" | "tool"): string | undefined {
  const flag = (name: string, value?: string) => (style === "cli" ? `--${name}${value ? ` ${value}` : ""}` : `${name}: ${value ?? "true"}`);
  const page = isRecord(answer.page) ? answer.page : undefined;
  const hidden = isRecord(answer.hidden) ? Object.entries(answer.hidden) : [];
  const narrowed = answer.find !== undefined || typeof answer.list === "string";
  const parts: string[] = [];
  if (page && typeof page.at === "number" && typeof page.of === "number" && page.at < page.of) {
    parts.push(`${flag("page", String(page.at + 1))} for page ${page.at + 1} of ${page.of}`);
  }
  if (hidden.length) {
    parts.push(`${hidden.map(([kind, count]) => `${count} more ${kind}`).join(", ")} in this part: ${hidden.map(([kind]) => flag(kind)).join(" or ")} lists every one`);
  }
  if (typeof answer.imageCount === "number" && answer.imageCount > 0) parts.push(`${flag("images")} for its ${plural(answer.imageCount, "image")}`);
  if (!parts.length) return undefined;
  if (!narrowed) parts.push(`${flag("find", "WORDS")}, ${flag("section", "HEADING")} or ${flag("selector", "CSS")} to narrow it`);
  parts.push(`${style === "cli" ? "--full" : "full: true"} for the whole read`);
  return parts.join("; ");
}

/** Where a view that shows the last of what it asked for ends, said: the end of the page, of a find, of a list. */
export function readEnd(answer: Record<string, unknown>): string {
  const page = isRecord(answer.page) ? answer.page : undefined;
  const of = page ? ` (page ${String(page.at)} of ${String(page.of)})` : "";
  if (isRecord(answer.file)) return "the whole read is in that file";
  if (answer.whole === true) return "that is the whole read";
  if (typeof answer.list === "string") return `all ${String(answer.total ?? 0)} ${answer.list}${answer.find !== undefined ? ` that say "${String(answer.find)}"` : ""}${of}`;
  if (answer.find !== undefined) return `everything that says "${String(answer.find)}"${of}`;
  const what = typeof answer.section === "string" ? `the section "${answer.section}"` : typeof answer.scope === "string" ? `the part ${answer.scope}` : "the page";
  return page ? `page ${String(page.at)} of ${String(page.of)}, the end of ${what}` : `all of ${what}`;
}

/** The answer with its way to more, when there is more. */
function withMore(answer: Record<string, unknown>): Record<string, unknown> {
  const more = moreHint(answer, "tool");
  return more ? { ...answer, more } : answer;
}

/**
 * A read (`readPageResult`'s, with its tab) as the view asks for it. `full` is the whole read; anything else is compact.
 * Throws `ReadViewError` for a page past the end or a section the page lacks.
 */
export function compactRead(read: Record<string, unknown>, view: ReadView = {}): Record<string, unknown> {
  const text = words(read.text);
  const url = words(read.url);
  const head: Record<string, unknown> = {
    ...(read.tab !== undefined ? { tab: read.tab } : {}),
    url,
    title: words(read.title),
    ...(typeof read.scope === "string" ? { scope: read.scope } : {}),
  };
  const notes = readNotes(read, view);
  const tail = (answer: Record<string, unknown>) => ({
    ...answer,
    ...(read.truncated === true ? { truncated: true } : {}),
    ...(read.popup === true ? { popup: true } : {}),
    ...(notes.length ? { note: notes.join("; ") } : {}),
  });
  if (view.full) {
    return tail({
      ...head,
      whole: true,
      text,
      links: items(read.links),
      buttons: items(read.buttons),
      fields: items(read.fields),
      ...(items(read.images).length ? { images: items(read.images) } : {}),
      ...(items(read.headings).length ? { headings: items(read.headings) } : {}),
    });
  }
  const flat = text.replace(/\n/g, " ");
  // A button with no words, or a link with neither words nor an address, says nothing an agent could act on: 678 of
  // 9,736 elements in the reads above. `full` still lists them, and hidden fields.
  const links = items(read.links).filter((link) => words(link.text).trim() || typeof link.href === "string");
  const buttons = items(read.buttons).filter((button) => words(button.text).trim());
  // A hidden field is the page's own (a CSRF token, a form's id): nothing an agent types into. `full` lists it.
  const fields = items(read.fields).filter((field) => field.type !== "hidden").map(shownField);
  const images = items(read.images).filter((image) => typeof image.src === "string" && image.src);
  const headings = headingsOf(read.headings);
  const wanted = view.find !== undefined ? plainWords(view.find) : "";
  const says = (item: Item, keys: string[]) => keys.some((key) => plainWords(words(item[key])).includes(wanted));
  const number = view.page ?? 1;
  const pastEnd = (said: string) => new ReadViewError(`page ${number} is past the end: ${said}`);

  // Every one of a kind, a page at a time: what a view of the words leaves out for want of room is here.
  if (view.list) {
    const kind = view.list;
    const all = {
      // Each link once with its own ref, its address whole when on another site and by its path on this one.
      links: () => shownLinks(links, url, false, Infinity).filter((link) => !wanted || says(link, ["text", "href"])),
      buttons: () => buttons.filter((button) => !wanted || says(button, ["text"])),
      fields: () => fields.filter((field) => !wanted || says(field, ["label", "name", "type", "value"])),
      images: () => images.filter((image) => !wanted || says(image, ["alt", "src"])),
    }[kind]();
    const { shown, pages } = pageOf<Item>(all, READ_LIST_PAGE[kind], number, READ_LIST_BYTES);
    if (number > pages) throw pastEnd(`the list of ${kind} has ${plural(pages, "page")}`);
    if (!all.length) notes.push(wanted ? `no ${kind.slice(0, -1)} on the page says "${view.find}"` : `the page has no ${kind}`);
    return withMore(tail({
      ...head,
      list: kind,
      ...(view.find !== undefined ? { find: view.find } : {}),
      total: all.length,
      [kind]: shown,
      ...(pages > 1 ? { page: { at: number, of: pages } } : {}),
    }));
  }

  if (view.find !== undefined) {
    const lines = text.split("\n");
    const matching = lines.flatMap((line, index) => (plainWords(line).includes(wanted) ? [index] : []));
    const found = {
      links: shownLinks(links.filter((link) => says(link, ["text", "href"])), url),
      buttons: buttons.filter((button) => says(button, ["text"])),
      fields: fields.filter((field) => says(field, ["label", "name", "type", "value"])),
      images: images.filter((image) => says(image, ["alt", "src"])),
    };
    // Lines by their place, sized as shown: a long one is cut round the words (at most `READ_FIND_LINE_CHARS`).
    const lined = pageOf(matching.map((index) => ({ index, line: lines[index]!.slice(0, READ_FIND_LINE_CHARS + 2) })), READ_FIND_LINES, number, READ_FIND_BYTES.lines);
    const parts = {
      lines: { shown: lined.shown.map((one) => one.index), pages: lined.pages },
      links: pageOf(found.links, READ_SHOWN.links, number, READ_FIND_BYTES.elements),
      buttons: pageOf(found.buttons, READ_SHOWN.buttons, number, READ_FIND_BYTES.elements),
      fields: pageOf(found.fields, READ_SHOWN.fields, number, READ_FIND_BYTES.elements),
      images: pageOf(found.images, READ_LIST_PAGE.images, number, READ_FIND_BYTES.elements),
    };
    const pages = Math.max(...Object.values(parts).map((part) => part.pages));
    if (number > pages) throw pastEnd(`what says "${view.find}" has ${plural(pages, "page")}`);
    const shownLines: string[] = [];
    let previous = -2;
    for (const index of parts.lines.shown) {
      if (previous >= 0 && index !== previous + 1) shownLines.push("…");
      const line = lines[index]!;
      if (line.length <= READ_FIND_LINE_CHARS) shownLines.push(line);
      else {
        const hit = plainWords(line).indexOf(wanted);
        const start = Math.max(0, Math.min(hit - 120, line.length - READ_FIND_LINE_CHARS));
        const piece = line.slice(start, start + READ_FIND_LINE_CHARS);
        shownLines.push(`${start > 0 ? "…" : ""}${piece}${start + READ_FIND_LINE_CHARS < line.length ? "…" : ""}`);
      }
      previous = index;
    }
    if (!matching.length && !Object.values(found).some((list) => list.length)) notes.push(`nothing on the page says "${view.find}"`);
    return withMore(tail({
      ...head,
      find: view.find,
      lines: matching.length,
      text: shownLines.join("\n"),
      links: parts.links.shown,
      buttons: parts.buttons.shown,
      fields: parts.fields.shown,
      ...(parts.images.shown.length ? { images: parts.images.shown } : {}),
      ...(pages > 1 ? { page: { at: number, of: pages } } : {}),
    }));
  }

  const at = {
    links: placed(links, flat, (link) => words(link.text)),
    buttons: placed(buttons, flat, (button) => words(button.text)),
    fields: placed(fields, flat, (field) => words(field.label)),
  };
  let span = { start: 0, end: text.length };
  let section: string | undefined;
  if (view.section !== undefined) {
    const found = sectionSpan(text, headings, view.section);
    span = { start: found.start, end: found.end };
    section = found.section;
    if (found.note) notes.push(found.note);
  }
  const pages = textPages(text, span.start, span.end);
  if (number > pages.length) throw pastEnd(`${section ? `the section "${section}"` : "this page"} has ${plural(pages.length, "page")} of words`);
  const [start, end] = pages[number - 1]!;
  // Elements whose words aren't in the text (an icon's label) are the whole page's, so its first page lists them.
  const first = section === undefined && number === 1;
  const viewLinks = capped(shownLinks(inSpan(links, at.links, start, end, first), url), READ_SHOWN.links);
  const viewButtons = capped(inSpan(buttons, at.buttons, start, end, first), READ_SHOWN.buttons);
  // A form is often the reason for a read, and small (12 fields at p90): every page of the whole page lists them all.
  const viewFields = capped(section === undefined ? fields : inSpan(fields, at.fields, start, end, false), READ_SHOWN.fields);
  const hidden = Object.fromEntries(Object.entries({ links: viewLinks.left, buttons: viewButtons.left, fields: viewFields.left }).filter(([, left]) => left));
  const outline = first ? headings.filter((heading) => heading.level <= 3).map((heading) => heading.text) : [];
  const sections = outline.length > READ_SECTIONS_SHOWN
    ? [...outline.slice(0, READ_SECTIONS_SHOWN), `(and ${outline.length - READ_SECTIONS_SHOWN} more)`]
    : outline;
  return withMore(tail({
    ...head,
    ...(section !== undefined ? { section } : {}),
    text: text.slice(start, end).trim(),
    ...(pages.length > 1 ? { page: { at: number, of: pages.length } } : {}),
    ...(outline.length > 1 ? { sections } : {}),
    links: viewLinks.shown,
    buttons: viewButtons.shown,
    fields: viewFields.shown,
    ...(Object.keys(hidden).length ? { hidden } : {}),
    // Pictures aren't in the words: the first page says how many, and the way to them.
    ...(first && images.length ? { imageCount: images.length } : {}),
  }));
}
