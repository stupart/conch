import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { compactRead, READ_INLINE_MAX, readView, ReadViewError, wholeReadText, type ReadView } from "./browser-read.ts";
import {
  addBrowserProfile,
  DEFAULT_BROWSER_PROFILE,
  findBrowserProfile,
  isBrowserProfileId,
  siteOfHost,
  type BrowserProfile,
  type BrowserProfileSignIns,
} from "./browser-profiles.ts";
import type { CallerBinding } from "./caller-session.ts";
import { ControlFrameReader, encodeControlFrame } from "./control-framing.ts";
import { conchHome } from "./home.ts";
import { ownCapture } from "./page-capture.ts";

/**
 * The Workbench: conch's in-app browser. Live browser tabs an agent drives and the user watches, and takes over by
 * clicking in them, in the Mac app's Workdesk, the pane beside the conversation that was the deliverables pane (the
 * user, 2026-10-09: agents' pages should be tabs in that pane, as the deliverables are; 2026-10-16: a deliverable is
 * one type of item there, a browser tab another).
 *
 * The user opens tabs too (2026-10-16: he asked to sign in within a browser inside conch and have agents use that
 * browser in the app, so he can watch them work): the Workdesk's + sends `browser-tab-open` for the session in view,
 * and the tab is the session's like any other, so its agents see it in `browser_tabs` and act in it, signed in with its
 * profile. "Pause agents" on a tab (`browser-tab-event` `paused`) refuses their commands there (`pausedRefusal`) until
 * he turns it off. The daemon keeps every tab, his included, across restarts (`fileTabStore`), and the app reloads each
 * at its last address on its profile when it first sees it.
 *
 * The daemon owns the tabs (which session's, what address, which profile) and the profiles (browser-profiles.ts); the
 * Mac app owns the pages, one live web view per tab while it's in use; one left alone sleeps and wakes when shown or
 * given a command, which nothing here needs to know (ConchDesign `Workbench.asleep`). An agent's command
 * goes the way `conch_capture`'s page does (page-capture.ts), since the daemon can't call the app: it is named on the
 * sessions file (`browserRequests`, with the tabs and the profiles), the app says at once that it has it (`ack`), runs
 * it against the page, and answers over the socket (`browser-answer`).
 *
 * Secrets never pass through here. The app's script never reads a password or a hidden field's value, and refuses to
 * type into a password field (ConchDesign `WorkbenchScript`); the answers are read field by field into the shapes
 * below, so nothing else the app might send (cookies, storage) has anywhere to go; and what an agent types travels
 * only in the reply to the app's own ack, never on the sessions file.
 *
 * Everything here is this Mac's alone: the sessions file is read by this Mac's app, never sent to the phone or a second
 * Mac, and a phone may not send any of these kinds (phone-bridge.ts `MAC_APP_ONLY_DECODERS`).
 */

/** Said, word for word, when the Mac app isn't there to hold the pages. */
export const BROWSER_APP_DOWN = "conch's Mac app isn't running, so its browser isn't open; open it and try again";

/** How long the Mac app has to say it has a command (it reads the sessions file every quarter second; App Nap stretches it). */
export const BROWSER_ACK_MS = 10_000;
/** How long the MCP server waits on the daemon: past the daemon's own deadline, so its words arrive first. */
export const BROWSER_REPLY_MS = 50_000;
/** Commands in flight at once, across every tab. The app runs one tab's in order. */
export const BROWSER_IN_FLIGHT = 6;
export const BROWSER_TABS_PER_SESSION = 8;
export const BROWSER_TABS_MAX = 32;
/** An agent's tab must have been untouched this long before the app may reclaim it. */
export const BROWSER_RECLAIM_IDLE_MS = 15 * 60_000;
const BROWSER_RECLAIM_MS = 4_000;
/** A tab of a session no longer live is dropped once nobody has used it for this long; any tab, after a week. */
export const BROWSER_ENDED_TAB_MS = 24 * 60 * 60 * 1000;
export const BROWSER_TAB_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
/** Only a small, recent set of tab ids and closure reasons is kept, never their pages. */
const CLOSED_PER_SESSION = 16;
const CLOSED_MAX = 256;
type TabClosure = "user" | "idle" | "agent" | "unavailable";
interface ClosedTab { id: string; sessionId: string; closedAt: number; closedBy: TabClosure }
export const BROWSER_URL_MAX = 4096;
export const BROWSER_TEXT_MAX = 4000;
export const BROWSER_TARGET_MAX = 500;
/**
 * What one `read` may bring back over the socket: well inside one control frame (64 KiB) with the rest of the reply
 * round it. Only an app or a client from before 2026-12-03 reads a page this way (`readPageResult`'s `whole` false).
 */
export const BROWSER_READ_TEXT_MAX = 12_000;
export const BROWSER_READ_LINKS_MAX = 150;
export const BROWSER_READ_BUTTONS_MAX = 100;
export const BROWSER_READ_FIELDS_MAX = 100;
/** The headings a read lists (ConchDesign `WorkbenchScript.headingsMax`). */
export const BROWSER_READ_HEADINGS_MAX = 60;
/**
 * 2026-12-03: what a read of the whole page may hold, which the app hands over in a file (`<request>.read.json` in the
 * capture folder) rather than an answer on the socket: a ceiling for conch's own memory, not a view's size, and said
 * when a page reaches it (browser-read.ts `readNotes`). The app's script stops at the same (ConchDesign
 * `WorkbenchScript.ceiling`).
 */
export const BROWSER_READ_CEILING = { text: 5_000_000, elements: 25_000, headings: 5_000, images: 5_000 } as const;
/** The largest whole read the daemon takes from the app's file: the ceiling's words and elements, as JSON, with room. */
export const BROWSER_READ_FILE_MAX = 48 * 1024 * 1024;
/** A field's value in a whole read; past it, the read says how long the value is (`valueChars`). */
const BROWSER_READ_VALUE_MAX = 10_000;
/** An image's address: a signed one carries its signature in the query, often a few thousand characters. */
const BROWSER_IMAGE_URL_MAX = 16_384;
/** How long the whole reads written for agents (`--full` too large to answer) are kept in their temp folder. */
const BROWSER_READ_KEPT_MS = 24 * 60 * 60 * 1000;
/** A whole read the app wrote and nobody took (the daemon gave up first), swept after this long. */
const BROWSER_READ_STALE_MS = 10 * 60_000;
/** The longest an agent's `browser_ask` reason may be: one short line, as the Workdesk shows it ("Sign in to Mobbin"). */
export const BROWSER_ASK_REASON_MAX = 80;
/** How often the daemon reads the sign-ins report again while an ask waits on a sign-in (`checkAsks`). */
export const BROWSER_ASK_CHECK_MS = 2_000;

/** The app's own deadline for each command, from the request; the daemon waits a few seconds past it. */
export const BROWSER_OP_MS = { open: 30_000, read: 12_000, click: 15_000, type: 12_000, screenshot: 15_000 } as const;
/**
 * A read of the whole page: longer, for a page of megabytes; and one that scrolls the page to its bottom first, longer
 * again (the script scrolls for at most 20 s), inside the 50 s an agent's command waits (`BROWSER_REPLY_MS`).
 */
export const BROWSER_READ_WHOLE_MS = 20_000;
export const BROWSER_READ_SCROLL_MS = 40_000;
const DAEMON_SLACK_MS = 5_000;

/**
 * The kinds `decodeBrowserMessage` takes. `browser-open` is agent B's, decoded by its own `decodeBrowserOpenRequest`
 * (browser-open.ts) and answered by this service too (`createBrowserService`).
 */
export const BROWSER_KINDS = ["browser-profiles", "browser-command", "browser-answer", "browser-tab-event", "browser-tab-open"] as const;
/** How long `browser-open` gives the lookup of its caller: inside the 15 s the shim waits (`BROWSER_OPEN_REPLY_MS`). */
export const BROWSER_OPEN_RESOLVE_MS = 8_000;
export const BROWSER_OPS = ["open", "read", "click", "type", "screenshot", "tabs", "close", "ask"] as const;
export type BrowserOp = (typeof BROWSER_OPS)[number];
/** The commands the app runs against a page. */
export type BrowserAppOp = keyof typeof BROWSER_OP_MS;

export interface BrowserTab {
  id: string;
  sessionId: string;
  /** Where it is; "" for a tab the user opened and hasn't sent anywhere yet (its address field is waiting for him). */
  url: string;
  title?: string;
  profile: string;
  /** Epoch-ms it was opened: the app brings a tab this new to the front for the session in view. */
  openedAt: number;
  /**
   * Epoch-ms an agent last ran a command in it, or the user opened it: a command naming no tab runs in its session's
   * most recent, so the tab he just opened to sign in is the one an agent's next command reaches.
   */
  usedAt: number;
  /** Who opened it: "user" for the user's own, from the Workdesk's +; absent for an agent's (browser_open, `open`). */
  opener?: "user";
  /** The user paused agents in it: their commands there are refused (`pausedRefusal`) until he turns it off. */
  paused?: true;
  /** Epoch-ms the page last moved under anyone's hand (the app's report): with `usedAt`, what keeps a tab. */
  movedAt?: number;
  /** Its agent asked the user to act in it (`browser_ask`): waiting until answered, then kept for the agent to read. */
  ask?: BrowserAsk;
  /**
   * An agent typed in it since it last went anywhere (`browser type`): what it typed may be in a form nobody has sent,
   * so conch never closes the tab to make room (`openAgent`). Cleared when the page moves to another address.
   */
  typed?: true;
}

/**
 * An agent's request that the user do something in a tab, in one short line ("Sign in to Mobbin"). 2026-10-18: after
 * an agent asked the user to sign in to Mobbin in a tab of his Workdesk, he missed it, since the tab had no emphasis
 * and sat at the far left. While it waits, the tab says "Needs you", comes forward in the Mac
 * app (a direct request may take the stage), and the session's row says it needs him; the strip under its address bar
 * has Done. It is answered by Done, or by conch seeing the tab's profile sign in to the site it was asked on, and its
 * agent is told either way (`askAnsweredMessage`). The tab closing takes it with it; the agent's own click, type or open
 * there withdraws it, since the agent is acting in the tab again.
 */
export interface BrowserAsk {
  reason: string;
  /** Epoch-ms it was asked. */
  at: number;
  /**
   * The site the tab was on when it was asked, and whether its profile was signed in there then (absent: conch couldn't
   * say). A sign-in seen there since answers it; a profile already signed in there never does, so Done is the answer.
   */
  site?: string;
  signedIn?: boolean;
  /** Answered: the user's Done, or a sign-in conch saw. */
  done?: { at: number; by: BrowserAskAnswer };
}

export type BrowserAskAnswer = "user" | "sign-in";

/** A tab as the sessions file carries it: its ask only while it waits, and only what the Mac app shows of it. */
export type PublishedBrowserTab = Omit<BrowserTab, "ask" | "typed"> & { ask?: { reason: string; at: number } };

/**
 * What the agent is told when the user has answered its ask: the composer's own send, as Approve's `Approved: …` is
 * (review-approval.ts), so an agent that ended its turn to wait hears it as the user's word.
 */
export function askAnsweredMessage(tab: Pick<BrowserTab, "id">, ask: Pick<BrowserAsk, "reason" | "site">, by: BrowserAskAnswer): string {
  const reason = ask.reason.trim().replace(/[.!?…]+$/, "");
  return by === "user"
    ? `Done: ${reason} (conch's browser, ${tab.id}).`
    : `Signed in to ${ask.site ?? "the site"}: ${reason} (conch's browser, ${tab.id}).`;
}

/**
 * Said to an agent whose command reaches a tab the user paused agents in: the reason first, in the words he would use,
 * then what to do. The Mac app refuses a command already on its way with the same words (ConchDesign
 * `Workbench.pausedRefusal`).
 */
export function pausedRefusal(tab: string): string {
  return `the user has taken over this tab (${tab}): Pause agents is on there, so conch won't run your commands in it. Ask them to hand it back, or open a tab of your own with conch agent browser open <url>`;
}

/** What a click or a type is aimed at: a ref from `read`, a CSS selector, visible text, or any of them (`auto`). */
export type BrowserTarget = { ref: string } | { selector: string } | { text: string } | { auto: string };

/** A command the Mac app is to run, on the sessions file. What an agent types is not on it (`BrowserWorkbench.answer`). */
export interface BrowserAppRequest {
  id: string;
  /**
   * The tab it runs in; "" for a reclaim, which names none: an app from before reclaims, reading one, wakes the tab it
   * names and shows an agent at work there before it refuses, and no tab is the app's to touch until it has agreed.
   */
  tab: string;
  op: BrowserAppOp | "reclaim";
  /** Reclaim only these tabs, after the app checks what is shown, loading and recently used. */
  candidates?: Array<{ id: string; touched: number }>;
  /** Epoch-ms: the latest use an eligible tab may have had. */
  reclaimBefore?: number;
  /** open: where to go. */
  url?: string;
  /** open: the tab was made for this request, so the address it already loads is this one. */
  fresh?: true;
  /** click, type; a read's `{selector}`, the part of the page it reads. */
  target?: BrowserTarget;
  /** type: press Return (submit the form) after typing. */
  submit?: boolean;
  /**
   * read: the whole page, every word and element up to `BROWSER_READ_CEILING`, its images, its open shadow roots and
   * its same-site frames, written to `<id>.read.json` in `folder` (2026-12-03). An app from before reads it as before.
   */
  whole?: true;
  /** read: scroll the page to its bottom first, then back, so what it loads as it is scrolled is read too. */
  scroll?: true;
  /** screenshot, a whole read: where to write `<id>.png` or `<id>.read.json`, conch's capture folder (ConchDesign `PageCapture.folder` checks it). */
  folder?: string;
  /** Epoch-ms by which the app gives up and says so. */
  deadline: number;
}

export type BrowserMessage =
  | { kind: "browser-profiles"; action: "list" }
  | { kind: "browser-profiles"; action: "add"; name: string }
  | { kind: "browser-open"; url: string; callerPid: number; profile?: string }
  | {
    kind: "browser-command";
    sessionId: string;
    op: BrowserOp;
    tab?: string;
    url?: string;
    profile?: string;
    target?: BrowserTarget;
    text?: string;
    submit?: boolean;
    /** ask: what the user is asked to do in the tab, one short line. */
    reason?: string;
    /**
     * read: what part of the whole page to answer with (browser-read.ts `ReadView`; its selector is `target`), which the
     * daemon reads whole and answers compact (2026-12-03). Absent, from a client from before: the read as it came.
     */
    view?: ReadView;
  }
  | { kind: "browser-answer"; request: string; ack?: true; error?: string; result?: Record<string, unknown> }
  | {
    kind: "browser-tab-event";
    tab: string;
    url?: string;
    title?: string;
    closed?: true;
    /** The user's "Pause agents in this tab", on or off. */
    paused?: boolean;
    /** A tab he opened and hasn't sent anywhere, moved to another profile (by id or name). */
    profile?: string;
    /** His Done on the strip under its address bar: what its agent asked of him there is done. */
    askDone?: true;
  }
  /** The user's + in the Workdesk: a tab of his own for a session, blank (its address field waiting) or at `url`. */
  | { kind: "browser-tab-open"; sessionId: string; url?: string; profile?: string };

/** A tab as an agent is told of it. */
export interface BrowserTabView {
  id: string;
  url: string;
  title?: string;
  profile: string;
  profileName: string;
  /** The tab a command naming none runs in. */
  current?: true;
  /**
   * Who opened it: "agent" for the session's agent's own (its to reuse or close), "user" for one the user opened in the
   * Workdesk (to sign in, often): theirs, which an agent acts in once they say so, and never closes or sends elsewhere.
   */
  openedBy: "agent" | "user";
  /** The user paused agents in it: commands there are refused until they turn it off. */
  paused?: true;
  /**
   * Whether the tab's profile is signed in to the site it is on, as conch's Mac app last read the profile's cookies
   * (`browser-sign-ins.json`); absent when it can't say (no report yet, a blank tab, an address that isn't a site).
   */
  signedIn?: boolean;
  /** Not signed in to it here, but these profiles are: open the page again with browser_open's profile set to one. */
  signedInOn?: string[];
  /** Your last `browser_ask` in it, and whether the user has answered it (Done, or a sign-in conch saw). */
  ask?: { reason: string; askedAt: string; state: "waiting" | "done" | "signed-in"; answeredAt?: string };
}

export type BrowserReply =
  | { kind: "browser-profiles"; profiles: BrowserProfile[]; created?: BrowserProfile }
  | { kind: "browser-opened"; tabId: string; sessionId: string; reclaimed?: string }
  | { kind: "browser-result"; op: BrowserOp; tab?: BrowserTabView; tabs?: BrowserTabView[]; result?: Record<string, unknown> }
  | { kind: "browser-ack"; text?: string }
  | { kind: "browser-error"; error: string };

type Decoded<T> = T | { error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** Typed text may hold a newline or a tab (a textarea); nothing else unprintable. */
const TYPED_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** An http(s) address with a host, as given; null for anything else. */
export function webUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > BROWSER_URL_MAX || CONTROL.test(value)) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname ? value : null;
  } catch {
    return null;
  }
}

const TAB_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const isBrowserTabId = (value: unknown): value is string => typeof value === "string" && TAB_ID.test(value);

function oneLine(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() && value.length <= max && !CONTROL.test(value) ? value : null;
}

/** An ask's reason: one printable line of 1 to `BROWSER_ASK_REASON_MAX` characters, trimmed. */
export function askReason(value: unknown): { reason: string } | { error: string } {
  const reason = typeof value === "string" ? oneLine(value.trim(), BROWSER_ASK_REASON_MAX) : null;
  return reason
    ? { reason }
    : { error: `reason must be one short line of 1 to ${BROWSER_ASK_REASON_MAX} printable characters, saying what the user is to do in the tab ("Sign in to Mobbin")` };
}

/** `target`: a string (any of ref, selector or text), or exactly one of `{ref}`, `{selector}`, `{text}`. */
export function parseBrowserTarget(value: unknown): Decoded<BrowserTarget> {
  if (typeof value === "string") {
    const what = oneLine(value.trim(), BROWSER_TARGET_MAX);
    return what ? { auto: what } : { error: `target must be 1 to ${BROWSER_TARGET_MAX} printable characters on one line` };
  }
  const keys = isRecord(value) ? Object.keys(value) : [];
  const how = keys.length === 1 && ["ref", "selector", "text", "auto"].includes(keys[0]!) ? keys[0] as "ref" | "selector" | "text" | "auto" : null;
  if (!how) return { error: "target must be a string, or exactly one of {ref}, {selector} or {text}" };
  const what = oneLine((value as Record<string, unknown>)[how], BROWSER_TARGET_MAX);
  if (!what) return { error: `target.${how} must be 1 to ${BROWSER_TARGET_MAX} printable characters on one line` };
  return { [how]: what.trim() } as BrowserTarget;
}

/**
 * Every kind the Workbench takes on the socket, checked field by field: the MCP server, the CLI, agent B's `open` shim
 * and the Mac app are its senders, but the socket takes any local writer. Null for anything that isn't one of these
 * kinds; `{refused}` for one that is, malformed (a phone's is refused before this, by the same decoder).
 */
export function decodeBrowserMessage(value: unknown): BrowserMessage | { refused: string } | null {
  if (!isRecord(value) || typeof value.kind !== "string" || !(BROWSER_KINDS as readonly string[]).includes(value.kind)) return null;
  const no = (refused: string) => ({ refused });
  switch (value.kind) {
    case "browser-profiles": {
      if (value.action === "list") return { kind: "browser-profiles", action: "list" };
      if (value.action !== "add") return no('action must be "list" or "add"');
      if (typeof value.name !== "string") return no("add needs the profile's name");
      return { kind: "browser-profiles", action: "add", name: value.name };
    }
    case "browser-command": {
      const sessionId = oneLine(value.sessionId, 256);
      if (!sessionId) return no("browser-command needs its session");
      const op = BROWSER_OPS.find((known) => known === value.op);
      if (!op) return no(`op must be one of ${BROWSER_OPS.join(", ")}`);
      if (value.tab !== undefined && !isBrowserTabId(value.tab)) return no("tab must be a tab's id");
      if ((op === "close") && value.tab === undefined) return no("close names the tab it closes");
      let url: string | null | undefined;
      if (op === "open") {
        url = webUrl(value.url);
        if (!url) return no("url must be an http(s) URL");
      }
      if (value.profile !== undefined && !oneLine(value.profile, 80)) return no("profile must name a profile");
      let target: BrowserTarget | undefined;
      if (op === "click" || op === "type") {
        const parsed = parseBrowserTarget(value.target);
        if ("error" in parsed) return no(parsed.error);
        target = parsed;
      }
      // 2026-11-11: a read of one part of the page names it by a CSS selector (`browser read --selector`).
      if (op === "read" && value.target !== undefined) {
        const parsed = parseBrowserTarget(value.target);
        if ("error" in parsed) return no(parsed.error);
        if (!("selector" in parsed)) return no("a read's target is {selector}: the part of the page to read");
        target = parsed;
      }
      // 2026-12-03: the part of the whole page to answer with. Where the agent's own file goes (`out`) is its process's
      // to write, never the daemon's, and the part read is `target`'s.
      let view: ReadView | undefined;
      if (op === "read" && value.view !== undefined) {
        if (!isRecord(value.view)) return no("a read's view is an object (browser-read.ts ReadView)");
        const parsed = readView(value.view);
        if ("error" in parsed) return no(parsed.error);
        const { out: _out, selector: _selector, ...rest } = parsed;
        view = rest;
      }
      let text: string | undefined;
      if (op === "type") {
        if (typeof value.text !== "string" || value.text.length > BROWSER_TEXT_MAX || TYPED_CONTROL.test(value.text)) {
          return no(`text must be up to ${BROWSER_TEXT_MAX} characters`);
        }
        if (value.submit !== undefined && typeof value.submit !== "boolean") return no("submit must be true or false");
        text = value.text;
      }
      let reason: string | undefined;
      if (op === "ask") {
        const parsed = askReason(value.reason);
        if ("error" in parsed) return no(parsed.error);
        reason = parsed.reason;
      }
      return {
        kind: "browser-command",
        sessionId,
        op,
        ...(typeof value.tab === "string" ? { tab: value.tab } : {}),
        ...(url ? { url } : {}),
        ...(typeof value.profile === "string" ? { profile: value.profile } : {}),
        ...(target ? { target } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(op === "type" && value.submit === true ? { submit: true } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(view ? { view } : {}),
      };
    }
    case "browser-answer": {
      if (typeof value.request !== "string" || !value.request || value.request.length > 64) return no("an answer names its request");
      return {
        kind: "browser-answer",
        request: value.request,
        ...(value.ack === true ? { ack: true as const } : {}),
        ...(typeof value.error === "string" ? { error: value.error } : {}),
        ...(isRecord(value.result) ? { result: value.result } : {}),
      };
    }
    case "browser-tab-event": {
      if (!isBrowserTabId(value.tab)) return no("a tab event names its tab");
      const url = value.url === undefined ? undefined : webUrl(value.url);
      if (value.paused !== undefined && typeof value.paused !== "boolean") return no("paused must be true or false");
      if (value.profile !== undefined && !oneLine(value.profile, 80)) return no("profile must name a profile");
      return {
        kind: "browser-tab-event",
        tab: value.tab,
        ...(url ? { url } : {}),
        ...(typeof value.title === "string" ? { title: value.title } : {}),
        ...(value.closed === true ? { closed: true as const } : {}),
        ...(typeof value.paused === "boolean" ? { paused: value.paused } : {}),
        ...(typeof value.profile === "string" ? { profile: value.profile } : {}),
        ...(value.askDone === true ? { askDone: true as const } : {}),
      };
    }
    case "browser-tab-open": {
      const sessionId = oneLine(value.sessionId, 256);
      if (!sessionId) return no("a new tab names its session");
      let url: string | null | undefined;
      if (value.url !== undefined && value.url !== "") {
        url = webUrl(value.url);
        if (!url) return no("url must be an http(s) URL");
      }
      if (value.profile !== undefined && !oneLine(value.profile, 80)) return no("profile must name a profile");
      return {
        kind: "browser-tab-open",
        sessionId,
        ...(url ? { url } : {}),
        ...(typeof value.profile === "string" ? { profile: value.profile } : {}),
      };
    }
  }
  return null;
}

/** A short line from the app (a title, a link's words), whitespace folded, cut to `max`; undefined when there is none. */
function said(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, " ").trim();
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The page's words: line breaks kept (they are its layout), runs of blank lines and spaces folded, cut to `max`. */
function pageText(value: unknown, max: number): { text: string; cut: boolean } {
  if (typeof value !== "string") return { text: "", cut: false };
  const text = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > max ? { text: `${text.slice(0, max - 1)}…`, cut: true } : { text, cut: false };
}

const REF = /^e\d{1,6}$/;
/** Field types whose value is never returned, whatever the app sends: a password's, a hidden field's. */
const SECRET_TYPES = new Set(["password", "hidden"]);

/**
 * An image's address as a read may carry it: an http(s) one whole (a signed one is long), a `blob:` one, or a `data:`
 * one by its kind alone, with how long it is (`dataChars`): never its body. Undefined for anything else.
 */
function imageAddress(src: unknown, dataChars: unknown): { src: string; dataChars?: number } | undefined {
  if (typeof src !== "string" || !src) return undefined;
  // Its kind alone, however long its body: the app's script sends no more, and an older one's body stops here.
  if (/^data:/i.test(src)) {
    const kind = /^data:[\w.+/-]*(?:;[\w.+=-]+)*/i.exec(src.slice(0, 200))?.[0] ?? "data:";
    const chars = typeof dataChars === "number" && Number.isInteger(dataChars) && dataChars > 0 ? dataChars : src.length;
    return { src: kind.slice(0, 100), dataChars: chars };
  }
  if (src.length > BROWSER_IMAGE_URL_MAX || CONTROL.test(src)) return undefined;
  if (/^blob:https?:\/\/[^\s/]+\/[\w-]+$/i.test(src) && src.length <= 300) return { src };
  try {
    const url = new URL(src);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname ? { src } : undefined;
  } catch {
    return undefined;
  }
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);

/**
 * `read`'s answer, rebuilt from the fields it is allowed to have: the page's title and address, its words, its links
 * and buttons each with a ref, and its fields, never a password's or a hidden field's value (checked here again, after
 * the app's script, which already leaves them out). `whole` (2026-12-03): a read of the whole page, from the app's file,
 * to `BROWSER_READ_CEILING`, with its images, and what the app says it left out (`cut`, past the ceiling; `frames`) or
 * did (`scrolled`); without it, a read as the socket carried it before, cut to fit.
 */
export function readPageResult(value: Record<string, unknown>, whole = false): Record<string, unknown> {
  const max = whole
    ? { text: BROWSER_READ_CEILING.text, links: BROWSER_READ_CEILING.elements, buttons: BROWSER_READ_CEILING.elements, fields: BROWSER_READ_CEILING.elements, headings: BROWSER_READ_CEILING.headings, images: BROWSER_READ_CEILING.images }
    : { text: BROWSER_READ_TEXT_MAX, links: BROWSER_READ_LINKS_MAX, buttons: BROWSER_READ_BUTTONS_MAX, fields: BROWSER_READ_FIELDS_MAX, headings: BROWSER_READ_HEADINGS_MAX, images: 0 };
  // What the app said it left out past the ceiling, and what is past it here: each kind's whole count.
  const cutBy: Record<string, number> = {};
  if (whole && isRecord(value.cut)) {
    for (const kind of ["text", "links", "buttons", "fields", "headings", "images"]) {
      const total = count(value.cut[kind]);
      if (total !== undefined) cutBy[kind] = total;
    }
  }
  const { text, cut } = pageText(value.text, max.text);
  if (whole && cut && typeof value.text === "string") cutBy.text = Math.max(cutBy.text ?? 0, value.text.length);
  const list = (kind: keyof typeof max, items: unknown) => {
    const all = Array.isArray(items) ? items.filter(isRecord) : [];
    if (whole && all.length > max[kind]) cutBy[kind] = Math.max(cutBy[kind] ?? 0, all.length);
    return all.slice(0, max[kind]);
  };
  const links = list("links", value.links).flatMap((link) => {
    if (typeof link.ref !== "string" || !REF.test(link.ref)) return [];
    const href = webUrl(link.href) ?? undefined;
    return [{ ref: link.ref, text: said(link.text, 120) ?? "", ...(href ? { href: !whole && href.length > 400 ? `${href.slice(0, 399)}…` : href } : {}) }];
  });
  const buttons = list("buttons", value.buttons).flatMap((button) =>
    typeof button.ref === "string" && REF.test(button.ref) ? [{ ref: button.ref, text: said(button.text, 120) ?? "" }] : []);
  const valueMax = whole ? BROWSER_READ_VALUE_MAX : 500;
  const fields = list("fields", value.fields).flatMap((field) => {
    if (typeof field.ref !== "string" || !REF.test(field.ref)) return [];
    const type = said(field.type, 40)?.toLowerCase() ?? "text";
    const secret = SECRET_TYPES.has(type) || field.secret === true;
    const chars = whole ? count(field.valueChars) : undefined;
    return [{
      ref: field.ref,
      type,
      ...(said(field.label, 120) ? { label: said(field.label, 120) } : {}),
      ...(said(field.name, 120) ? { name: said(field.name, 120) } : {}),
      ...(!secret && typeof field.value === "string" ? { value: field.value.slice(0, valueMax) } : {}),
      ...(!secret && typeof field.value === "string" && (field.value.length > valueMax || (chars ?? 0) > field.value.length)
        ? { valueChars: Math.max(chars ?? 0, field.value.length) } : {}),
      ...(!secret && typeof field.checked === "boolean" ? { checked: field.checked } : {}),
      ...(field.disabled === true ? { disabled: true } : {}),
    }];
  });
  // 2026-11-11: the page's headings, which `browser read` cuts the words into sections by (browser-read.ts), and the
  // selector a read of one part was limited to. An app from before sends neither.
  const headings = list("headings", value.headings).flatMap((heading) => {
    const words = said(heading.text, 120);
    const level = typeof heading.level === "number" && Number.isInteger(heading.level) ? Math.min(6, Math.max(1, heading.level)) : undefined;
    return words && level ? [{ level, text: words }] : [];
  });
  // 2026-12-03: the page's pictures, each with its ref, address, words and size; a data: one never with its body.
  const images = list("images", value.images).flatMap((image) => {
    const address = typeof image.ref === "string" && REF.test(image.ref) ? imageAddress(image.src, image.dataChars) : undefined;
    if (!address) return [];
    return [{
      ref: image.ref as string,
      ...address,
      ...(said(image.alt, 300) ? { alt: said(image.alt, 300) } : {}),
      width: count(image.width) ?? 0,
      height: count(image.height) ?? 0,
      ...(image.kind === "background" ? { kind: "background" } : {}),
      ...(image.shown === false ? { shown: false } : {}),
    }];
  });
  const frames = whole && Array.isArray(value.frames)
    ? value.frames.filter(isRecord).slice(0, 50).map((frame) => ({ src: webUrl(frame.src) ?? said(frame.src, 300) ?? "", read: frame.read === true }))
    : [];
  const scrolled = whole && isRecord(value.scrolled) && ["end", "time", "steps", "none"].includes(String(value.scrolled.stopped))
    ? {
      steps: count(value.scrolled.steps) ?? 0,
      from: count(value.scrolled.from) ?? 0,
      to: count(value.scrolled.to) ?? 0,
      stopped: String(value.scrolled.stopped),
      ...(said(value.scrolled.box, 120) ? { box: said(value.scrolled.box, 120) } : {}),
    }
    : undefined;
  const scope = said(value.scope, BROWSER_TARGET_MAX);
  return {
    url: webUrl(value.url) ?? said(value.url, BROWSER_URL_MAX) ?? "",
    title: said(value.title, 300) ?? "",
    text,
    links,
    buttons,
    fields,
    ...(headings.length ? { headings } : {}),
    ...(images.length ? { images } : {}),
    ...(scope ? { scope } : {}),
    ...(whole && Object.keys(cutBy).length ? { cut: cutBy } : {}),
    ...(frames.length ? { frames } : {}),
    ...(scrolled ? { scrolled } : {}),
    ...(!whole && (cut || value.truncated === true) ? { truncated: true } : {}),
    ...(value.popup === true ? { popup: true } : {}),
  };
}

/**
 * The whole read the app says it wrote, trusted for nothing: `<request>.read.json` directly in the capture folder, 0600,
 * under `BROWSER_READ_FILE_MAX`, JSON of an object. Read once and removed; with it, any the app wrote after the daemon
 * had given up on them, once they are `BROWSER_READ_STALE_MS` old.
 */
export async function takeReadFile(path: unknown, folder: string, name: string, now = Date.now()): Promise<{ ok: true; read: Record<string, unknown> } | { ok: false; why: string }> {
  try {
    for (const old of readdirSync(folder)) {
      if (!old.endsWith(".read.json") || old === name) continue;
      const found = statSync(join(folder, old), { throwIfNoEntry: false });
      if (found?.isFile() && now - found.mtimeMs > BROWSER_READ_STALE_MS) rmSync(join(folder, old), { force: true });
    }
  } catch {}
  if (typeof path !== "string" || !path.startsWith("/")) return { ok: false, why: "no file named" };
  const [real, home] = await Promise.all([realpath(path).catch(() => null), realpath(folder).catch(() => null)]);
  if (!real || !home || dirname(real) !== home || basename(real) !== name) return { ok: false, why: `not ${name} in conch's capture folder` };
  try {
    const found = await lstat(real);
    if (!found.isFile()) return { ok: false, why: "not a file" };
    if ((found.mode & 0o077) !== 0) return { ok: false, why: "a read must be readable by its owner alone (0600)" };
    if (found.size > BROWSER_READ_FILE_MAX) return { ok: false, why: "the read is larger than conch takes" };
    const read: unknown = JSON.parse(await readFile(real, "utf8"));
    return isRecord(read) ? { ok: true, read } : { ok: false, why: "the read isn't an object" };
  } catch (error) {
    return { ok: false, why: error instanceof Error ? error.message : String(error) };
  } finally {
    await unlink(real).catch(() => {});
  }
}

/** Where the whole reads written for agents go: a temp folder of conch's own, its owner's alone. */
export function readFilesFolder(root: string = tmpdir()): string {
  return join(root, "conch-reads");
}

/**
 * The whole read in a file an agent reads (browser-read.ts `wholeReadText`), for a `--full` too large to answer or one
 * asked for as a file: `<tab>-<time>.txt` in `readFilesFolder`, 0600; those a day old go as it is written.
 */
export function writeReadFile(read: Record<string, unknown>, tab: string, folder: string = readFilesFolder(), now = Date.now()): { path: string; bytes: number } {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    for (const old of readdirSync(folder)) {
      const found = statSync(join(folder, old), { throwIfNoEntry: false });
      if (found?.isFile() && now - found.mtimeMs > BROWSER_READ_KEPT_MS) rmSync(join(folder, old), { force: true });
    }
  } catch {}
  const text = wholeReadText(read);
  const path = join(folder, `${tab}-${new Date(now).toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 4)}.txt`);
  writeFileSync(path, text, { mode: 0o600 });
  return { path, bytes: Buffer.byteLength(text) };
}

/** What a read holds, as said beside the file it went to. */
function readHolds(read: Record<string, unknown>): string {
  const n = (key: string) => (Array.isArray(read[key]) ? (read[key] as unknown[]).length : 0);
  const chars = typeof read.text === "string" ? read.text.length : 0;
  return `${chars.toLocaleString("en-US")} characters of words, ${n("links")} links, ${n("buttons")} buttons, ${n("fields")} fields, ${n("images")} images`;
}

/** Whether two reads of a page are the same page: its words and every element it lists, as the agent sees them. */
function readVersion(read: Record<string, unknown>): string {
  return String(Bun.hash(JSON.stringify([read.url, read.text, read.links, read.buttons, read.fields, read.images])));
}

/** The page after a command: where it is now, what it is called, and whether the command's own words came back. */
function pageAfter(value: Record<string, unknown>): Record<string, unknown> {
  return {
    url: webUrl(value.url) ?? said(value.url, BROWSER_URL_MAX) ?? "",
    title: said(value.title, 300) ?? "",
    ...(value.loading === true ? { loading: true } : {}),
    ...(value.popup === true ? { popup: true } : {}),
  };
}

export type BrowserOutcome = { ok: true; result: Record<string, unknown> } | { ok: false; error: string };

/** When a tab was last of use to anyone: an agent's command, or its page moving (the user's hand, a redirect). */
function lastTouched(tab: Pick<BrowserTab, "usedAt" | "movedAt">): number {
  return Math.max(tab.usedAt, tab.movedAt ?? 0);
}

/** When a tab was last of use, for closing it to make room: as `lastTouched`, or its agent's ask, asked or answered. */
function idleSince(tab: Pick<BrowserTab, "usedAt" | "movedAt" | "ask">): number {
  return Math.max(lastTouched(tab), tab.ask?.at ?? 0, tab.ask?.done?.at ?? 0);
}

/** The host a tab is on, for a log line that names no more of where it was than that. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

const SITE = /^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})+$/;

/** An ask read back from disk, each field checked; undefined for anything that isn't one. */
function loadedAsk(value: unknown): BrowserAsk | undefined {
  if (!isRecord(value)) return undefined;
  const parsed = askReason(value.reason);
  if ("error" in parsed || typeof value.at !== "number" || !Number.isFinite(value.at)) return undefined;
  const done = isRecord(value.done) && typeof value.done.at === "number" && Number.isFinite(value.done.at)
    && (value.done.by === "user" || value.done.by === "sign-in")
    ? { at: value.done.at, by: value.done.by as BrowserAskAnswer }
    : undefined;
  return {
    reason: parsed.reason,
    at: value.at,
    ...(typeof value.site === "string" && SITE.test(value.site) ? { site: value.site } : {}),
    ...(typeof value.signedIn === "boolean" ? { signedIn: value.signedIn } : {}),
    ...(done ? { done } : {}),
  };
}

interface PendingCommand {
  request: BrowserAppRequest;
  /** What an agent types: handed over in the reply to the app's ack, never published. */
  text?: string;
  started: boolean;
  ackTimer: ReturnType<typeof setTimeout>;
  done(outcome: BrowserOutcome): void;
}

/** Where the tabs are kept between daemon starts. */
export function browserTabsPath(): string {
  return join(process.env.CONCH_CONFIG_DIR ?? join(conchHome(), ".config", "conch"), "browser-tabs.json");
}

export interface BrowserTabStore {
  load(): unknown;
  save(tabs: readonly BrowserTab[], closed: readonly ClosedTab[]): void;
}

/** The tabs on disk, readable by their owner alone: a tab's address may carry what a page put in it. */
export function fileTabStore(file: string = browserTabsPath()): BrowserTabStore {
  return {
    load() {
      try {
        return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
      } catch {
        return [];
      }
    },
    save(tabs, closed) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        // Old readers ignore these records: they have no URL or profile and are not open tabs.
        writeFileSync(temp, JSON.stringify([...tabs, ...closed]) + "\n", { mode: 0o600 });
        renameSync(temp, file);
      } finally {
        if (existsSync(temp)) unlinkSync(temp);
      }
    },
  };
}

export interface BrowserWorkbenchOptions {
  /** Write the sessions file again: a tab, a profile or a request appeared or went. */
  publish(): void;
  /** conch's capture folder, made if it isn't there (`captureFolder`): where screenshots are written. */
  folder(): string;
  now(): number;
  /** The profiles as they are now (`readBrowserProfiles`). */
  profiles(): BrowserProfile[];
  /** Whether the Mac app has been heard from lately (surfaces.ts `MacAppPresence`); absent, the ack alone says. */
  appRunning?(): boolean;
  store?: BrowserTabStore;
  ackMs?: number;
  /** Overrides every command's own wait (tests). */
  timeoutMs?: number;
  limit?: number;
}

/**
 * The tabs, and the broker between an agent waiting and the Mac app running its command. Modelled on `PageCaptures`:
 * the daemon names what it wants (`published`, written to the sessions file) and the app answers over the socket
 * (`answer`): an `ack` at once, then what the page said, or why not.
 */
export class BrowserWorkbench {
  readonly #options: BrowserWorkbenchOptions;
  #tabs: BrowserTab[] = [];
  readonly #closed = new Map<string, ClosedTab>();
  readonly #pending = new Map<string, PendingCommand>();
  readonly #reclaiming = new Set<string>();

  constructor(options: BrowserWorkbenchOptions) {
    this.#options = options;
    this.#tabs = this.#loaded(options.store?.load());
  }

  /**
   * Tabs from disk, each checked; a week untouched, or past the caps, and it is gone. A tab the user opened keeps who
   * opened it, whether he paused agents in it, and may be blank (he never sent it anywhere); an agent's always has an
   * address.
   */
  #loaded(value: unknown): BrowserTab[] {
    if (!Array.isArray(value)) return [];
    const now = this.#options.now();
    const tabs: BrowserTab[] = [];
    const epoch = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
    for (const entry of value) {
      if (!isRecord(entry) || !isBrowserTabId(entry.id) || tabs.some((tab) => tab.id === entry.id)) continue;
      if (entry.closedBy === "user" || entry.closedBy === "idle" || entry.closedBy === "agent" || entry.closedBy === "unavailable") {
        const sessionId = oneLine(entry.sessionId, 256);
        const closedAt = epoch(entry.closedAt);
        if (sessionId && closedAt !== undefined && closedAt <= now && now - closedAt < BROWSER_TAB_KEPT_MS) {
          this.#remember({ id: entry.id, sessionId, closedAt, closedBy: entry.closedBy });
        }
        continue;
      }
      const opener = entry.opener === "user" ? "user" as const : undefined;
      const url = webUrl(entry.url) ?? (opener && entry.url === "" ? "" : null);
      const sessionId = oneLine(entry.sessionId, 256);
      const usedAt = epoch(entry.usedAt) ?? 0;
      const openedAt = epoch(entry.openedAt) ?? usedAt;
      const movedAt = epoch(entry.movedAt);
      const ask = loadedAsk(entry.ask);
      const tab: BrowserTab = {
        id: entry.id,
        sessionId: sessionId ?? "",
        url: url ?? "",
        ...(said(entry.title, 300) ? { title: said(entry.title, 300) } : {}),
        profile: typeof entry.profile === "string" ? entry.profile : "",
        openedAt,
        usedAt,
        ...(opener ? { opener } : {}),
        ...(entry.paused === true ? { paused: true as const } : {}),
        ...(movedAt !== undefined ? { movedAt } : {}),
        ...(ask ? { ask } : {}),
        ...(entry.typed === true ? { typed: true as const } : {}),
      };
      if (url === null || !sessionId || !isBrowserProfileId(entry.profile)) continue;
      if (now - lastTouched(tab) > BROWSER_TAB_KEPT_MS) {
        const closedAt = lastTouched(tab) + BROWSER_TAB_KEPT_MS;
        if (now - closedAt < BROWSER_TAB_KEPT_MS) this.#remember({ id: tab.id, sessionId, closedAt, closedBy: "idle" });
        continue;
      }
      if (tabs.filter((kept) => kept.sessionId === sessionId).length >= BROWSER_TABS_PER_SESSION) continue;
      if (tabs.length >= BROWSER_TABS_MAX) continue;
      tabs.push(tab);
    }
    return tabs;
  }

  #changed(): void {
    try {
      this.#options.store?.save(this.#tabs, [...this.#closed.values()]);
    } catch {
      // Keeping them across a restart is a convenience; the tabs still work.
    }
    this.#options.publish();
  }

  /**
   * What the sessions file carries: the profiles and the tabs always (so the app knows this daemon has a browser), and
   * the commands waiting. A tab's ask only while it waits, as its reason and when: what the Workdesk shows.
   */
  published(): { browserProfiles: BrowserProfile[]; browserTabs: PublishedBrowserTab[]; browserRequests?: BrowserAppRequest[] } {
    const requests = [...this.#pending.values()].map((pending) => pending.request);
    return {
      browserProfiles: this.#options.profiles(),
      browserTabs: this.#tabs.map(({ ask, typed: _typed, ...tab }) => ({ ...tab, ...(ask && !ask.done ? { ask: { reason: ask.reason, at: ask.at } } : {}) })),
      ...(requests.length ? { browserRequests: requests } : {}),
    };
  }

  tabs(): BrowserTab[] {
    return this.#tabs.map((tab) => ({ ...tab }));
  }

  tab(id: string): BrowserTab | undefined {
    return this.#tabs.find((tab) => tab.id === id);
  }

  #remember(closed: ClosedTab): void {
    this.#closed.delete(closed.id);
    this.#closed.set(closed.id, closed);
    const own = [...this.#closed.values()].filter((one) => one.sessionId === closed.sessionId);
    while (own.length > CLOSED_PER_SESSION) this.#closed.delete(own.shift()!.id);
    while (this.#closed.size > CLOSED_MAX) this.#closed.delete(this.#closed.keys().next().value!);
  }

  /** A reason without exposing another session's identity or a closed tab's URL. */
  missingTab(sessionId: string, id: string): TabClosure | "other-session" | "unknown" {
    const open = this.tab(id);
    if (open) return open.sessionId === sessionId ? "unknown" : "other-session";
    const closed = this.#closed.get(id);
    if (!closed || this.#options.now() - closed.closedAt >= BROWSER_TAB_KEPT_MS) return "unknown";
    return closed.sessionId === sessionId ? closed.closedBy : "other-session";
  }

  /** A session's tabs, oldest first. */
  tabsOf(sessionId: string): BrowserTab[] {
    return this.#tabs.filter((tab) => tab.sessionId === sessionId);
  }

  /** The tab a command naming none runs in: the one its session used last. */
  current(sessionId: string): BrowserTab | undefined {
    return this.tabsOf(sessionId).reduce<BrowserTab | undefined>((best, tab) => (!best || tab.usedAt >= best.usedAt ? tab : best), undefined);
  }

  reclaiming(sessionId: string): boolean { return this.#reclaiming.has(sessionId); }

  /**
   * Why an agent's `open --tab` won't take a tab elsewhere, or its `close` close it; undefined when it may. One the user
   * opened is theirs, and one waiting on its agent's `browser ask` is held for the user's answer. (A tab they paused
   * agents in refuses everything.)
   */
  static notReusable(tab: BrowserTab, doing: "open" | "close" = "open"): string | undefined {
    if (tab.opener === "user") {
      return doing === "close"
        ? `tab ${tab.id} is one the user opened, so conch won't close it for you; leave it to them (conch agent browser tabs marks your own openedBy agent)`
        : `tab ${tab.id} is one the user opened, so conch won't take its page elsewhere; act in it as they asked, or open a tab of your own with conch agent browser open <url>`;
    }
    if (tab.ask && !tab.ask.done) {
      return doing === "close"
        ? `tab ${tab.id} is waiting on the user for your browser ask ("${tab.ask.reason}"), so conch won't close it; wait for their answer`
        : `tab ${tab.id} is waiting on the user for your browser ask ("${tab.ask.reason}"), so conch won't take it elsewhere; wait for their answer, or open another tab with conch agent browser open <url>`;
    }
    return undefined;
  }

  /** A session's tabs an agent's `open --tab` may take now: its own, not paused, not held for an ask, no command running. */
  #reusable(sessionId: string): BrowserTab[] {
    const busy = new Set([...this.#pending.values()].map((pending) => pending.request.tab));
    return this.tabsOf(sessionId).filter((tab) => !tab.paused && !BrowserWorkbench.notReusable(tab) && !busy.has(tab.id));
  }

  /** An agent may reclaim only its own idle tabs, after the app checks and closes one atomically with its UI. */
  async openAgent(sessionId: string, url: string, profile: string): Promise<
    { ok: true; tab: BrowserTab; reclaimed?: { id: string; host: string } } | { ok: false; error: string }
  > {
    if (this.reclaiming(sessionId)) return { ok: false, error: "conch is checking this session's tabs; try again in a moment" };
    if (!url) return { ok: false, error: "an agent's tab opens at an address" };
    const own = this.tabsOf(sessionId);
    if (own.length < BROWSER_TABS_PER_SESSION && this.#tabs.length < BROWSER_TABS_MAX) return this.open(sessionId, url, profile);
    const full = own.length >= BROWSER_TABS_PER_SESSION ? `this session has ${BROWSER_TABS_PER_SESSION} browser tabs open` : `conch has ${BROWSER_TABS_MAX} browser tabs open`;
    // The hint names only a tab `open --tab` would take: the agent's own, free now. Never the user's, nor one they hold.
    const refusal = () => {
      const oldest = this.#reusable(sessionId).sort((a, b) => idleSince(a) - idleSince(b))[0];
      if (oldest) return `${full}, and none has been idle long enough for conch to close it; reuse your tab ${oldest.id} with conch agent browser open <url> --tab ${oldest.id}`;
      return own.length
        ? `${full}, and none of this session's can be reused now (the user's own, paused, waiting on your browser ask, or busy); close one of your own tabs (openedBy agent in conch agent browser tabs), or wait for one to be free`
        : `${full}; close one, then try again`;
    };
    const now = this.#options.now();
    // Idle a while, its ask (asked or answered) included, and nothing typed there that a form may still hold.
    const candidates = this.#reusable(sessionId).filter((tab) => !tab.typed && now - idleSince(tab) >= BROWSER_RECLAIM_IDLE_MS)
      .map((tab) => ({ id: tab.id, touched: idleSince(tab) }));
    if (!candidates.length) return { ok: false, error: refusal() };
    this.#reclaiming.add(sessionId);
    try {
      const decision = await this.ask({ id: "" }, { op: "reclaim", candidates, reclaimBefore: now - BROWSER_RECLAIM_IDLE_MS });
      if (!decision.ok) return { ok: false, error: `${refusal()}; the app couldn't confirm a tab was closed (${decision.error})` };
      const id = decision.result.reclaimed;
      if (typeof id !== "string" || !candidates.some((candidate) => candidate.id === id)) return { ok: false, error: refusal() };
      const tab = this.tab(id);
      if (!tab || tab.sessionId !== sessionId || tab.opener) return { ok: false, error: `${refusal()}; the app closed ${id}` };
      const reclaimed = { id, host: hostOf(tab.url) };
      this.close(id, "idle");
      const opened = this.open(sessionId, url, profile);
      return opened.ok ? { ...opened, reclaimed } : { ok: false, error: `${opened.error}; the app closed ${id}` };
    } finally {
      this.#reclaiming.delete(sessionId);
    }
  }

  /**
   * A new tab for a session, at an address, on a profile; refused past the caps. The user's own (`opener` "user")
   * may be blank, `url` "", for him to type an address into.
   */
  open(sessionId: string, url: string, profile: string, opener?: "user"): { ok: true; tab: BrowserTab } | { ok: false; error: string } {
    if (this.tabsOf(sessionId).length >= BROWSER_TABS_PER_SESSION) {
      return {
        ok: false,
        error: opener
          ? `this session has ${BROWSER_TABS_PER_SESSION} tabs open; close one first`
          : `this session has ${BROWSER_TABS_PER_SESSION} tabs open; close one with conch agent browser close <id> first`,
      };
    }
    if (this.#tabs.length >= BROWSER_TABS_MAX) return { ok: false, error: `conch has ${BROWSER_TABS_MAX} browser tabs open; close some first` };
    if (url === "" && opener !== "user") return { ok: false, error: "an agent's tab opens at an address" };
    let id: string;
    do id = `tab-${crypto.randomUUID().slice(0, 8)}`; while (this.tab(id) || this.#closed.has(id));
    const now = this.#options.now();
    const tab: BrowserTab = { id, sessionId, url, profile, openedAt: now, usedAt: now, ...(opener ? { opener, movedAt: now } : {}) };
    this.#tabs.push(tab);
    this.#changed();
    return { ok: true, tab: { ...tab } };
  }

  /** The user's "Pause agents in this tab": on, his agents' commands there are refused; off, they run again. */
  setPaused(id: string, paused: boolean): boolean {
    const tab = this.tab(id);
    if (!tab) return false;
    if ((tab.paused === true) === paused) return true;
    if (paused) tab.paused = true;
    else delete tab.paused;
    this.#changed();
    return true;
  }

  /**
   * A blank tab of the user's, moved to another profile before he sends it anywhere: the app makes its page again on
   * that profile's store. A tab that has been somewhere keeps its profile, as an agent's does.
   */
  setProfile(id: string, profile: string): { ok: true } | { ok: false; error: string } {
    const tab = this.tab(id);
    if (!tab) return { ok: false, error: "no such tab" };
    if (tab.profile === profile) return { ok: true };
    if (tab.url !== "") return { ok: false, error: "a tab keeps its profile once it has been somewhere; open a new tab for another" };
    tab.profile = profile;
    this.#changed();
    return { ok: true };
  }

  /**
   * Its agent asks the user to do something in a tab (`browser_ask`): the reason, when, and the site and sign-in it was
   * asked on, which say whether a sign-in seen later answers it. A new ask replaces the last, answered or not.
   */
  askUser(id: string, reason: string, on: { site?: string; signedIn?: boolean } = {}): BrowserAsk | undefined {
    const tab = this.tab(id);
    if (!tab) return undefined;
    tab.ask = {
      reason,
      at: this.#options.now(),
      ...(on.site ? { site: on.site } : {}),
      ...(on.signedIn !== undefined ? { signedIn: on.signedIn } : {}),
    };
    this.#changed();
    return { ...tab.ask };
  }

  /** The ask waiting in a tab, answered: by the user's Done, or by a sign-in conch saw. Undefined when none waited. */
  answerAsk(id: string, by: BrowserAskAnswer): BrowserAsk | undefined {
    const ask = this.tab(id)?.ask;
    if (!ask || ask.done) return undefined;
    ask.done = { at: this.#options.now(), by };
    this.#changed();
    return { ...ask };
  }

  /** The agent acting in the tab again (its click, type or open): its waiting ask is withdrawn, nobody told. */
  withdrawAsk(id: string): boolean {
    const tab = this.tab(id);
    if (!tab?.ask || tab.ask.done) return false;
    delete tab.ask;
    this.#changed();
    return true;
  }

  /** The tabs whose ask still waits, oldest first. */
  asking(): BrowserTab[] {
    return this.#tabs.filter((tab) => tab.ask && !tab.ask.done).map((tab) => ({ ...tab, ask: { ...tab.ask! } }));
  }

  /** Take a tab away: the app closes its page when it is gone from the sessions file. */
  close(id: string, by: TabClosure = "agent"): boolean {
    const tab = this.tab(id);
    const before = this.#tabs.length;
    this.#tabs = this.#tabs.filter((tab) => tab.id !== id);
    if (this.#tabs.length === before) return false;
    if (tab) this.#remember({ id, sessionId: tab.sessionId, closedAt: this.#options.now(), closedBy: by });
    this.#changed();
    return true;
  }

  /** Where a tab is now and what it is called, from the app; `used` when an agent's command took it there. */
  update(id: string, page: { url?: unknown; title?: unknown }, used = false): void {
    const tab = this.tab(id);
    if (!tab) return;
    const url = webUrl(page.url);
    const title = said(page.title, 300);
    const moved = (url && url !== tab.url) || (title !== undefined && title !== tab.title);
    // Gone somewhere else: whatever was typed there went with the page it was typed in.
    if (url && url !== tab.url) delete tab.typed;
    if (url) tab.url = url;
    if (title !== undefined) tab.title = title;
    if (moved) tab.movedAt = this.#options.now();
    if (used) tab.usedAt = this.#options.now();
    if (moved || used) this.#changed();
  }

  /** Drop the tabs of sessions that ended a day ago and more: nobody can reach them from a row any more. */
  pruneEnded(live: ReadonlySet<string>): void {
    const now = this.#options.now();
    const kept = this.#tabs.filter((tab) => live.has(tab.sessionId) || now - lastTouched(tab) < BROWSER_ENDED_TAB_MS);
    if (kept.length === this.#tabs.length) return;
    for (const tab of this.#tabs) if (!kept.includes(tab)) this.#remember({ id: tab.id, sessionId: tab.sessionId, closedAt: now, closedBy: "idle" });
    this.#tabs = kept;
    this.#changed();
  }

  /** The Mac app's word that a tab moved, closed, or was paused under the user's own hand. A profile is the service's. */
  tabEvent(message: Extract<BrowserMessage, { kind: "browser-tab-event" }>): boolean {
    if (!this.tab(message.tab)) return false;
    if (message.closed) return this.close(message.tab, "user");
    if (message.paused !== undefined) this.setPaused(message.tab, message.paused);
    this.update(message.tab, message);
    return true;
  }

  /** Ask the Mac app to run a command against a tab's page: what the page said, or why there is nothing. */
  ask(
    tab: Pick<BrowserTab, "id">,
    command: {
      op: BrowserAppOp | "reclaim"; url?: string; fresh?: true; target?: BrowserTarget; text?: string; submit?: boolean;
      candidates?: Array<{ id: string; touched: number }>; reclaimBefore?: number; whole?: true; scroll?: true;
    },
  ): Promise<BrowserOutcome> {
    if (this.#options.appRunning && !this.#options.appRunning()) return Promise.resolve({ ok: false, error: BROWSER_APP_DOWN });
    const limit = this.#options.limit ?? BROWSER_IN_FLIGHT;
    if (this.#pending.size >= limit) {
      return Promise.resolve({ ok: false, error: `conch's browser is already running ${this.#pending.size} commands; wait for them, then try again` });
    }
    const whole = command.op === "read" && command.whole === true;
    let folder: string | undefined;
    if (command.op === "screenshot" || whole) {
      try {
        folder = this.#options.folder();
      } catch (error) {
        return Promise.resolve({ ok: false, error: `conch couldn't make its capture folder: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    const now = this.#options.now();
    const id = `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const ms = command.op === "reclaim" ? BROWSER_RECLAIM_MS
      : whole ? (command.scroll ? BROWSER_READ_SCROLL_MS : BROWSER_READ_WHOLE_MS)
      : BROWSER_OP_MS[command.op];
    const request: BrowserAppRequest = {
      id,
      tab: tab.id,
      op: command.op,
      ...(command.candidates ? { candidates: command.candidates } : {}),
      ...(command.reclaimBefore !== undefined ? { reclaimBefore: command.reclaimBefore } : {}),
      ...(command.url ? { url: command.url } : {}),
      ...(command.fresh ? { fresh: true as const } : {}),
      ...(command.target ? { target: command.target } : {}),
      ...(command.op === "type" ? { submit: command.submit === true } : {}),
      ...(whole ? { whole: true as const } : {}),
      ...(whole && command.scroll ? { scroll: true as const } : {}),
      ...(folder ? { folder } : {}),
      deadline: now + ms,
    };
    const timeoutMs = this.#options.timeoutMs ?? ms + (command.op === "reclaim" ? 1_000 : DAEMON_SLACK_MS);
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish({
        ok: false,
        error: `conch's browser didn't finish the ${command.op} in ${Math.round(timeoutMs / 1000)} s; the page may still be loading, so read it again`,
      }), timeoutMs);
      const ackTimer = setTimeout(() => {
        if (!this.#pending.get(id)?.started) finish({ ok: false, error: BROWSER_APP_DOWN });
      }, this.#options.ackMs ?? BROWSER_ACK_MS);
      const finish = (outcome: BrowserOutcome) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        clearTimeout(ackTimer);
        this.#options.publish();
        resolve(outcome);
      };
      this.#pending.set(id, { request, ...(command.text !== undefined ? { text: command.text } : {}), started: false, ackTimer, done: finish });
      this.#options.publish();
    });
  }

  /**
   * The app's answer to one command: that it has it (`ack`, answered with what to type, when it is a type), what the
   * page said, or why not. Each answer is read into its command's own shape; nothing else in it goes anywhere.
   */
  async answer(message: Extract<BrowserMessage, { kind: "browser-answer" }>): Promise<{ ok: true; text?: string } | { ok: false; error: string }> {
    const waiting = this.#pending.get(message.request);
    if (!waiting) return { ok: false, error: "no browser command is waiting on that request" };
    const { request } = waiting;
    if (message.ack) {
      waiting.started = true;
      clearTimeout(waiting.ackTimer);
      // The typing starts now, whatever comes of it: from here the page may hold words nobody has sent.
      const tab = request.op === "type" ? this.tab(request.tab) : undefined;
      if (tab && !tab.typed) {
        tab.typed = true;
        this.#changed();
      }
      return { ok: true, ...(waiting.text !== undefined ? { text: waiting.text } : {}) };
    }
    if (message.error !== undefined) {
      const page = isRecord(message.result) ? pageAfter(message.result) : undefined;
      if (page) this.update(request.tab, page);
      waiting.done({ ok: false, error: said(message.error, 400) ?? "conch's browser couldn't do that" });
      return { ok: true };
    }
    const result = message.result ?? {};
    let outcome: Record<string, unknown>;
    switch (request.op) {
      case "read": {
        // 2026-12-03: the whole page comes in a file, far past what an answer on the socket can carry. An app from
        // before answers with what it always read, cut short when the page is long: said, so the agent knows.
        if (request.whole && result.path !== undefined) {
          const taken = await takeReadFile(result.path, request.folder ?? "", `${request.id}.read.json`);
          if (!taken.ok) {
            waiting.done({ ok: false, error: "the Mac app's read of the page was refused" });
            return { ok: false, error: taken.why };
          }
          outcome = readPageResult({ ...taken.read, ...pageAfter(result) }, true);
        } else {
          outcome = readPageResult(result);
          if (request.whole && outcome.truncated === true) outcome.older = true;
        }
        break;
      }
      case "screenshot": {
        const file = await ownCapture(result.path, request.folder ?? "", `${request.id}.png`);
        if (!file.ok) {
          waiting.done({ ok: false, error: "the Mac app's screenshot was refused" });
          return { ok: false, error: file.why };
        }
        outcome = { path: file.path, width: file.width, height: file.height, ...pageAfter(result) };
        break;
      }
      case "click":
        outcome = { ...pageAfter(result), ...(said(result.clicked, 200) ? { clicked: said(result.clicked, 200) } : {}) };
        break;
      case "type":
        outcome = {
          ...pageAfter(result),
          ...(said(result.typed, 200) ? { typed: said(result.typed, 200) } : {}),
          ...(result.submitted === true ? { submitted: true } : {}),
        };
        break;
      case "open": {
        outcome = pageAfter(result);
        // Loaded again, even at the address it was at: a form it held is gone.
        const tab = this.tab(request.tab);
        if (tab?.typed) delete tab.typed;
        break;
      }
      case "reclaim":
        outcome = typeof result.reclaimed === "string" && request.candidates?.some((candidate) => candidate.id === result.reclaimed)
          ? { reclaimed: result.reclaimed } : {};
        break;
    }
    if (request.op !== "reclaim") this.update(request.tab, result, true);
    waiting.done({ ok: true, result: outcome });
    return { ok: true };
  }
}

export interface BrowserServiceDependencies {
  workbench: BrowserWorkbench;
  /** The profiles as they are now. */
  profiles(): BrowserProfile[];
  /** Add a profile by name (`addBrowserProfile`); the default writes `browser-profiles.json`. */
  addProfile?(name: string): { profile: BrowserProfile; profiles: BrowserProfile[]; added: boolean };
  /** The session a process was started by (caller-session.ts `sessionForCallerPid`), for `browser-open`. */
  resolveCaller(pid: number): Promise<CallerBinding>;
  /** How long that lookup may take (`BROWSER_OPEN_RESOLVE_MS`; tests shorten it). */
  resolveMs?: number;
  /** Write the sessions file again: the profiles changed. */
  publish(): void;
  /** Whether the Mac app has been heard from lately; absent, it is taken to be, and the ack decides. */
  appRunning?(): boolean;
  /** Whether a session is one conch is showing now, for a tab the user opens in it; absent, any session is. */
  liveSession?(sessionId: string): boolean;
  /** Each profile's signed-in sites, as the Mac app last reported them (`cachedBrowserSignIns`); absent, never said. */
  signIns?(): Map<string, BrowserProfileSignIns>;
  /**
   * Say something to a session's agent as the user's own word: the composer's send (`inject`), as Approve's message
   * goes. How an agent waiting on its `browser_ask` hears it was answered; absent, it reads it on browser_tabs alone.
   */
  tell?(sessionId: string, text: string): void;
  log?(line: string): void;
  /** Where a whole read too large to answer is written (`writeReadFile`; tests name a folder of their own). */
  writeRead?(read: Record<string, unknown>, tab: string): { path: string; bytes: number };
}

export interface BrowserService {
  handle(message: BrowserMessage): Promise<BrowserReply>;
  /**
   * The asks waiting on a sign-in, against the sign-ins report: one whose tab's profile is now signed in to the site it
   * was asked on is answered, and its agent told. Cheap when nothing waits; the daemon calls it every
   * `BROWSER_ASK_CHECK_MS`.
   */
  checkAsks(): void;
}

/** Every Workbench kind, answered: the profiles, agent B's `open`, an agent's command, the app's answers and its tabs' news. */
export function createBrowserService(deps: BrowserServiceDependencies): BrowserService {
  const { workbench } = deps;
  /** The last whole read of each tab (and part of one), by `readVersion`: whether the page changed between pages. */
  const readVersions = new Map<string, string>();
  const fail = (error: string): BrowserReply => ({ kind: "browser-error", error });
  const view = (tab: BrowserTab, current?: BrowserTab): BrowserTabView => {
    const profile = deps.profiles().find((known) => known.id === tab.profile);
    return {
      id: tab.id,
      url: tab.url,
      ...(tab.title ? { title: tab.title } : {}),
      profile: tab.profile,
      profileName: profile?.name ?? tab.profile,
      ...(current && current.id === tab.id ? { current: true as const } : {}),
      openedBy: tab.opener === "user" ? "user" : "agent",
      ...(tab.paused ? { paused: true as const } : {}),
      ...signedIn(tab),
      ...(tab.ask ? { ask: askView(tab.ask) } : {}),
    };
  };
  const iso = (ms: number) => new Date(ms).toISOString();
  const askView = (ask: BrowserAsk): NonNullable<BrowserTabView["ask"]> => ({
    reason: ask.reason,
    askedAt: iso(ask.at),
    state: !ask.done ? "waiting" : ask.done.by === "user" ? "done" : "signed-in",
    ...(ask.done ? { answeredAt: iso(ask.done.at) } : {}),
  });
  /** The site a tab is on, as the sign-ins report names sites; undefined for a blank tab or an address that isn't a site. */
  const siteOf = (tab: Pick<BrowserTab, "url">): string | undefined => {
    try {
      return siteOfHost(new URL(tab.url).hostname);
    } catch {
      return undefined;
    }
  };
  /** Whether a profile is signed in to a site, by the report; undefined when there is no report for the profile. */
  const signedInTo = (profile: string, site: string): boolean | undefined => {
    if (!deps.signIns) return undefined;
    let report: Map<string, BrowserProfileSignIns>;
    try {
      report = deps.signIns();
    } catch {
      return undefined;
    }
    const sites = report.get(profile)?.sites;
    return sites ? sites.some((known) => known.domain === site) : undefined;
  };
  /** An ask answered: its agent told, as the user's word, and the log says so. */
  const answered = (tab: BrowserTab, ask: BrowserAsk, by: BrowserAskAnswer) => {
    deps.log?.(`browser: ${tab.id}'s ask ("${ask.reason}") answered by ${by === "user" ? "the user's Done" : `a sign-in to ${ask.site}`}`);
    try {
      deps.tell?.(tab.sessionId, askAnsweredMessage(tab, ask, by));
    } catch (error) {
      deps.log?.(`browser: couldn't tell ${tab.sessionId} its ask was answered: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /** Whether the tab's profile is signed in to its site, and which others are when it isn't. Site names only. */
  const signedIn = (tab: BrowserTab): Pick<BrowserTabView, "signedIn" | "signedInOn"> => {
    if (!deps.signIns) return {};
    const site = siteOf(tab);
    if (!site) return {};
    let report: Map<string, BrowserProfileSignIns>;
    try {
      report = deps.signIns();
    } catch {
      return {};
    }
    const has = (id: string) => report.get(id)?.sites.some((known) => known.domain === site) === true;
    if (!report.has(tab.profile)) return {};
    if (has(tab.profile)) return { signedIn: true };
    const elsewhere = deps.profiles().filter((other) => other.id !== tab.profile && has(other.id)).map((other) => other.name);
    return { signedIn: false, ...(elsewhere.length ? { signedInOn: elsewhere } : {}) };
  };
  const profileFor = (named: string | undefined): BrowserProfile | string => {
    const profiles = deps.profiles();
    if (named === undefined) return profiles.find((profile) => profile.id === DEFAULT_BROWSER_PROFILE.id) ?? { ...DEFAULT_BROWSER_PROFILE };
    return findBrowserProfile(profiles, named)
      ?? `there's no browser profile "${named}"; conch has ${profiles.map((profile) => `"${profile.name}"`).join(", ")}`;
  };

  return {
    checkAsks() {
      if (!deps.signIns) return;
      const waiting = workbench.asking().filter((tab) => tab.ask!.site && tab.ask!.signedIn !== true);
      for (const tab of waiting) {
        if (signedInTo(tab.profile, tab.ask!.site!) !== true) continue;
        const ask = workbench.answerAsk(tab.id, "sign-in");
        if (ask) answered(tab, ask, "sign-in");
      }
    },

    async handle(message) {
      switch (message.kind) {
        case "browser-profiles": {
          if (message.action === "list") return { kind: "browser-profiles", profiles: deps.profiles() };
          try {
            const added = (deps.addProfile ?? ((name) => addBrowserProfile(name)))(message.name);
            if (added.added) deps.publish();
            return { kind: "browser-profiles", profiles: added.profiles, created: added.profile };
          } catch (error) {
            return fail(error instanceof Error ? error.message : String(error));
          }
        }
        case "browser-open": {
          // Agent B's `open`, redirected: a page an agent opened comes up as a tab of its session, or `open` does what it
          // always did. Only with the app there to show it, and only for a session conch can name.
          if (deps.appRunning && !deps.appRunning()) return fail(BROWSER_APP_DOWN);
          if (!webUrl(message.url)) return fail("url must be an http(s) URL");
          let timer: ReturnType<typeof setTimeout> | undefined;
          const binding = await Promise.race([
            deps.resolveCaller(message.callerPid),
            new Promise<CallerBinding>((resolve) => {
              timer = setTimeout(() => resolve({ status: "unverified", reason: "finding its session took too long" }), deps.resolveMs ?? BROWSER_OPEN_RESOLVE_MS);
            }),
          ]).finally(() => clearTimeout(timer));
          if (binding.status !== "verified") return fail(`conch can't tell which session opened it: ${binding.reason}`);
          const profile = profileFor(message.profile);
          if (typeof profile === "string") return fail(profile);
          const opened = await workbench.openAgent(binding.session.sessionId, message.url, profile.id);
          if (!opened.ok) return fail(opened.error);
          if (opened.reclaimed) logReclaimed(binding.session.sessionId, opened.reclaimed);
          deps.log?.(`browser: ${opened.tab.id} opened for ${binding.session.sessionId} by pid ${message.callerPid}`);
          return { kind: "browser-opened", tabId: opened.tab.id, sessionId: binding.session.sessionId, ...(opened.reclaimed ? { reclaimed: opened.reclaimed.id } : {}) };
        }
        case "browser-command":
          return command(message);
        case "browser-answer": {
          const answered = await workbench.answer(message);
          if (!answered.ok) return fail(answered.error);
          return { kind: "browser-ack", ...(answered.text !== undefined ? { text: answered.text } : {}) };
        }
        case "browser-tab-event": {
          // A blank tab of the user's moved to another profile first: refused whole when it can't be, so nothing in the
          // event half-happens.
          if (message.profile !== undefined && !message.closed) {
            if (!workbench.tab(message.tab)) return fail("no such tab");
            const profile = profileFor(message.profile);
            if (typeof profile === "string") return fail(profile);
            const moved = workbench.setProfile(message.tab, profile.id);
            if (!moved.ok) return fail(moved.error);
          }
          // His Done on what its agent asked of him there: answered, and the agent told. A second press, or one on an
          // ask already answered by a sign-in, says nothing again.
          if (message.askDone && !message.closed) {
            const tab = workbench.tab(message.tab);
            if (!tab) return fail("no such tab");
            const ask = workbench.answerAsk(tab.id, "user");
            if (ask) answered(tab, ask, "user");
          }
          return workbench.tabEvent(message) ? { kind: "browser-ack" } : fail("no such tab");
        }
        case "browser-tab-open": {
          // The user's +: a tab of his own in the session he is looking at, on the profile he picked, blank unless he
          // gave an address. Its session's agents see it in browser_tabs and may act in it, as in any tab of theirs.
          if (deps.liveSession && !deps.liveSession(message.sessionId)) return fail("that session isn't one conch is showing now");
          const profile = profileFor(message.profile);
          if (typeof profile === "string") return fail(profile);
          const opened = workbench.open(message.sessionId, message.url ?? "", profile.id, "user");
          if (!opened.ok) return fail(opened.error);
          deps.log?.(`browser: ${opened.tab.id} opened by the user for ${message.sessionId} on profile ${profile.id}`);
          return { kind: "browser-opened", tabId: opened.tab.id, sessionId: message.sessionId };
        }
      }
    },
  };

  /** A tab closed to make room, in the log by its id and host alone: where it was is the user's business. */
  function logReclaimed(sessionId: string, tab: { id: string; host: string }): void {
    deps.log?.(`browser: closed ${sessionId}'s idle tab ${tab.id}${tab.host ? ` (${tab.host})` : ""} to make room for a new one`);
  }

  async function command(message: Extract<BrowserMessage, { kind: "browser-command" }>): Promise<BrowserReply> {
    const { sessionId, op } = message;
    if (op !== "tabs" && workbench.reclaiming(sessionId)) return fail("conch is checking this session's tabs; try again in a moment");
    const own = message.tab === undefined ? undefined : workbench.tab(message.tab);
    if (message.tab !== undefined && own?.sessionId !== sessionId) {
      const why = workbench.missingTab(sessionId, message.tab);
      const explanation = why === "user" ? "the user closed it"
        : why === "idle" ? "conch closed it after it was idle"
        : why === "agent" ? "this session closed it"
        : why === "unavailable" ? "conch couldn't open it"
        : why === "other-session" ? "it belongs to another session"
        : "there's no such tab";
      return fail(`tab ${message.tab}: ${explanation}; conch agent browser tabs lists yours`);
    }
    if (op === "tabs") {
      const current = workbench.current(sessionId);
      return { kind: "browser-result", op, tabs: workbench.tabsOf(sessionId).map((tab) => view(tab, current)) };
    }
    if (op === "ask") {
      // A word to the user, not a command in the page: it reaches a tab they paused agents in too, since they hold it.
      const tab = own ?? workbench.current(sessionId);
      if (!tab) return fail("this session has no browser tab yet; open one with conch agent browser open <url>, then ask in it");
      const site = siteOf(tab);
      const signedIn = site ? signedInTo(tab.profile, site) : undefined;
      workbench.askUser(tab.id, message.reason!, { ...(site ? { site } : {}), ...(signedIn !== undefined ? { signedIn } : {}) });
      deps.log?.(`browser: ${tab.id} asks the user: "${message.reason}"`);
      const now = workbench.tab(tab.id) ?? tab;
      return {
        kind: "browser-result",
        op,
        tab: view(now, workbench.current(sessionId)),
        result: {
          asked: message.reason!,
          ...(deps.appRunning && !deps.appRunning() ? { appClosed: true } : {}),
          ...(site && signedIn !== true ? { answersOnSignIn: site } : {}),
        },
      };
    }
    // The user's hand on it: nothing an agent sends reaches a tab he paused agents in, closing it included.
    if (own?.paused) return fail(pausedRefusal(own.id));
    if (op === "close") {
      // The user's own tab, and one held for their answer to an ask, are theirs to close.
      const held = BrowserWorkbench.notReusable(own!, "close");
      if (held) return fail(held);
      workbench.close(own!.id);
      return { kind: "browser-result", op, result: { closed: own!.id } };
    }
    if (op === "open") {
      const named = message.profile === undefined ? undefined : profileFor(message.profile);
      if (typeof named === "string") return fail(named);
      if (own) {
        // Going elsewhere takes the page away: never the user's own tab's, nor one held for the user's answer to an ask.
        const held = BrowserWorkbench.notReusable(own);
        if (held) return fail(held);
        if (named && named.id !== own.profile) {
          return fail(`tab ${own.id} is on another profile; a tab keeps its profile, so open a new tab for ${named.name}`);
        }
        return run(own, { op: "open", url: message.url! });
      }
      if (deps.appRunning && !deps.appRunning()) return fail(BROWSER_APP_DOWN);
      const profile = named ?? profileFor(undefined) as BrowserProfile;
      const opened = await workbench.openAgent(sessionId, message.url!, profile.id);
      if (!opened.ok) return fail(opened.error);
      if (opened.reclaimed) logReclaimed(sessionId, opened.reclaimed);
      const reply = await run(opened.tab, { op: "open", url: message.url!, fresh: true });
      // A tab nobody could show is no tab: the agent hears why, and nothing is left behind for later.
      if (reply.kind === "browser-error" && reply.error === BROWSER_APP_DOWN) workbench.close(opened.tab.id, "unavailable");
      if (!opened.reclaimed) return reply;
      const reclaimed = opened.reclaimed.id;
      return reply.kind === "browser-error" ? fail(`${reply.error}; conch closed idle tab ${reclaimed}`)
        : reply.kind === "browser-result" ? { ...reply, result: { ...reply.result, reclaimed } } : reply;
    }
    const tab = own ?? workbench.current(sessionId);
    if (!tab) return fail("this session has no browser tab yet; open one with conch agent browser open <url>");
    if (tab.paused) return fail(pausedRefusal(tab.id));
    // Acting in the tab again, it no longer waits on the user there. Reading it or looking at it isn't acting.
    if (op === "click" || op === "type") workbench.withdrawAsk(tab.id);
    if (op === "read" && message.view) return readWhole(tab, message.view, message.target);
    return run(tab, {
      op,
      ...(message.target ? { target: message.target } : {}),
      ...(message.text !== undefined ? { text: message.text } : {}),
      ...(message.submit ? { submit: true } : {}),
    });
  }

  /**
   * 2026-12-03: a read of the whole page, answered as the agent asked for it (browser-read.ts `compactRead`): every page
   * of the words, every find and every list is of all of it. Each read reads the page afresh, so its refs are the ones
   * the page has now; a page after the first that comes from a page changed since the last read of it (its words or
   * elements differ) says so, since it may not follow on from the one before. The whole read itself (`full`) is answered
   * when it fits well inside a control frame, and written to a file otherwise, or when the agent asked for one.
   */
  async function readWhole(tab: BrowserTab, asked: ReadView, target: BrowserTarget | undefined): Promise<BrowserReply> {
    const outcome = await workbench.ask(tab, {
      op: "read",
      whole: true,
      ...(asked.scroll ? { scroll: true as const } : {}),
      ...(target ? { target } : {}),
    });
    if (!outcome.ok) return fail(outcome.error);
    const now = workbench.tab(tab.id) ?? tab;
    const selector = target && "selector" in target ? target.selector : undefined;
    const read: Record<string, unknown> = { tab: tab.id, ...outcome.result };
    const key = `${tab.id}\u0000${selector ?? ""}`;
    const version = readVersion(read);
    const before = readVersions.get(key);
    readVersions.delete(key);
    readVersions.set(key, version);
    while (readVersions.size > 64) readVersions.delete(readVersions.keys().next().value!);
    if ((asked.page ?? 1) > 1 && before !== undefined && before !== version) read.changed = true;
    let answer: Record<string, unknown>;
    try {
      answer = compactRead(read, { ...asked, ...(selector ? { selector } : {}) });
    } catch (error) {
      if (error instanceof ReadViewError) return fail(error.message);
      throw error;
    }
    if (asked.full && (asked.file || Buffer.byteLength(JSON.stringify(answer)) > READ_INLINE_MAX)) {
      try {
        const file = (deps.writeRead ?? writeReadFile)(read, tab.id);
        answer = {
          tab: tab.id,
          url: answer.url,
          title: answer.title,
          ...(typeof answer.scope === "string" ? { scope: answer.scope } : {}),
          file,
          holds: readHolds(read),
          ...(typeof answer.note === "string" ? { note: answer.note } : {}),
        };
      } catch (error) {
        return fail(`conch couldn't write the whole read to a file: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { kind: "browser-result", op: "read", tab: view(now, workbench.current(tab.sessionId)), result: { ...answer, viewed: true } };
  }

  async function run(tab: BrowserTab, spec: Omit<Parameters<BrowserWorkbench["ask"]>[1], "op"> & { op: BrowserAppOp }): Promise<BrowserReply> {
    const outcome = await workbench.ask(tab, spec);
    if (!outcome.ok) return fail(outcome.error);
    const now = workbench.tab(tab.id) ?? tab;
    return { kind: "browser-result", op: spec.op, tab: view(now, workbench.current(tab.sessionId)), result: outcome.result };
  }
}

/** The sessions file's state, with the Workbench's. Never the phone's or another Mac's (see the top). */
export function withBrowserState<State extends object>(state: State, workbench: Pick<BrowserWorkbench, "published">): State & ReturnType<BrowserWorkbench["published"]> {
  return { ...state, ...workbench.published() };
}

export type BrowserSend =
  | { ok: true; reply: BrowserReply }
  | { ok: false; reason: "daemon-down" | "no-reply"; diagnostic?: string };

/** The daemon's reply, read defensively: one of the shapes `createBrowserService` writes, or nothing. */
export function readBrowserReply(value: unknown): BrowserReply | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  switch (value.kind) {
    case "browser-error":
      return typeof value.error === "string" ? { kind: "browser-error", error: value.error } : null;
    case "browser-opened":
      return typeof value.tabId === "string" && typeof value.sessionId === "string"
        ? { kind: "browser-opened", tabId: value.tabId, sessionId: value.sessionId, ...(typeof value.reclaimed === "string" ? { reclaimed: value.reclaimed } : {}) }
        : null;
    case "browser-profiles":
      return Array.isArray(value.profiles) ? value as unknown as BrowserReply : null;
    case "browser-result":
      return BROWSER_OPS.includes(value.op as BrowserOp) ? value as unknown as BrowserReply : null;
    case "browser-ack":
      return value as unknown as BrowserReply;
  }
  return null;
}

/** The MCP server's and the CLI's side of the socket: one message, held open for the daemon's answer. */
export function requestBrowser(
  socketPath: string,
  message: BrowserMessage,
  timeoutMs = BROWSER_REPLY_MS,
): Promise<BrowserSend> {
  return new Promise((resolve) => {
    let frame: Buffer;
    try {
      frame = encodeControlFrame(JSON.stringify(message));
    } catch (error) {
      resolve({ ok: false, reason: "no-reply", diagnostic: error instanceof Error ? error.message : String(error) });
      return;
    }
    const socket = connect({ path: socketPath, allowHalfOpen: true });
    const reader = new ControlFrameReader();
    let connected = false;
    let settled = false;
    const finish = (result: BrowserSend) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down", diagnostic: "timed out" }), timeoutMs);
    socket.on("connect", () => {
      connected = true;
      socket.write(frame);
    });
    socket.on("data", (data) => {
      if (settled) return;
      try {
        const line = reader.push(typeof data === "string" ? Buffer.from(data) : data);
        if (line === undefined) return;
        const reply = readBrowserReply(JSON.parse(line));
        finish(reply ? { ok: true, reply } : { ok: false, reason: "no-reply", diagnostic: "the daemon's answer wasn't the browser's" });
      } catch (error) {
        finish({ ok: false, reason: "no-reply", diagnostic: error instanceof Error ? error.message : String(error) });
      }
    });
    socket.on("error", (error) => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down", diagnostic: error.message }));
    socket.on("close", () => finish({ ok: false, reason: connected ? "no-reply" : "daemon-down" }));
  });
}

/** `conch browser`'s usage. */
export const BROWSER_CLI_USAGE = "usage: conch browser profiles [add <name>] | conch browser open <url> [--profile <name>]";

/**
 * `conch browser`: the profiles, listed or added (what the Mac app's Settings sends), and `open`, which opens a page as a
 * tab of the session that ran it, by this process's pid, as agent B's `open` shim does. Lines to print, and the exit code.
 */
export async function runBrowserCli(
  args: readonly string[],
  socketPath: string,
  send: (socketPath: string, message: BrowserMessage, timeoutMs?: number) => Promise<BrowserSend> = requestBrowser,
  pid: number = process.pid,
): Promise<{ code: number; lines: string[] }> {
  const [what, ...rest] = args;
  let message: BrowserMessage;
  if (what === "profiles" && rest.length === 0) message = { kind: "browser-profiles", action: "list" };
  else if (what === "profiles" && rest[0] === "add" && rest.length > 1) message = { kind: "browser-profiles", action: "add", name: rest.slice(1).join(" ") };
  else if (what === "open" && rest.length >= 1) {
    const at = rest.indexOf("--profile");
    const profile = at >= 0 ? rest[at + 1] : undefined;
    const url = rest.find((_, index) => at < 0 || (index !== at && index !== at + 1));
    if (!url || (at >= 0 && !profile)) return { code: 2, lines: [BROWSER_CLI_USAGE] };
    message = { kind: "browser-open", url, callerPid: pid, ...(profile ? { profile } : {}) };
  } else {
    return { code: 2, lines: [BROWSER_CLI_USAGE] };
  }
  const sent = await send(socketPath, message, 10_000);
  if (!sent.ok) return { code: 1, lines: [sent.reason === "daemon-down" ? "[conch] daemon not running" : "[conch] the daemon didn't answer"] };
  const reply = sent.reply;
  switch (reply.kind) {
    case "browser-error":
      return { code: 1, lines: [`[conch] ${reply.error}`] };
    case "browser-profiles":
      return {
        code: 0,
        lines: [
          ...(reply.created ? [`[conch] ${reply.created.name} (${reply.created.id})`] : []),
          ...reply.profiles.map((profile) => `${profile.name.padEnd(24)} ${profile.id}`),
        ],
      };
    case "browser-opened":
      return { code: 0, lines: [`[conch] opened ${reply.tabId} for session ${reply.sessionId}${reply.reclaimed ? `; closed idle tab ${reply.reclaimed}` : ""}`] };
    default:
      return { code: 1, lines: ["[conch] the daemon's answer wasn't the browser's"] };
  }
}
