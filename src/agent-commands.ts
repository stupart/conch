import { isAbsolute, resolve } from "node:path";
import { shellQuote } from "./agent-adapter.ts";
import { AGENT_CLOSE_MAX } from "./agent-close.ts";
import { AGENT_COMMANDS, AGENT_INSTRUCTIONS, renderAgentCommandHelp, renderAgentHelp, type AgentCommandText } from "./agent-instructions.ts";
import { elementLines, moreHint, readEnd } from "./browser-read.ts";
import { MESSAGE_WAIT_DEFAULT_S, MESSAGE_WAIT_MAX_S } from "./peer-messages.ts";
import { UNPLACED_STARTER } from "./project-teams.ts";
import { isFocusPriority } from "./sidebar-groups.ts";

/**
 * `conch agent …`'s words, to the arguments of the handler it runs, and its answer back to words.
 *
 * 2026-11-11: the user asked for a CLI, so that agents could reach all of conch's tools without spending context and
 * the MCP could be kept minimal. The handlers are the MCP server's own (mcp.ts `createMcpToolHandlers`): one
 * implementation, two ways in. This module is only the words, and imports no part of the server, so the server's
 * `conch_run` (the same CLI, run through it) reads a command the way the shell does.
 *
 * What it answers is short on purpose: a line a field, a list a line an item, and `--json` for the whole answer, so an
 * agent pays for what it reads, not for pretty-printed JSON. 25 of the 47 open failure tickets were agents calling a tool
 * wrong; a mistake here says what was wrong and prints the command's usage with it.
 */

/** A command line conch_agent couldn't read: said with the command's usage, and counted as the agent's input error. */
export class AgentUsageError extends Error {
  constructor(message: string, readonly command?: AgentCommandText, readonly hint?: { flag: string } | { pathInAnswer: true }) {
    super(`${message}${hint ? "flag" in hint ? `; use --${hint.flag}` : "; the path is in the answer" : ""}`);
    this.name = "AgentUsageError";
  }
}

/** `optional`: a value only when the next word is a whole number (`--wait [SECONDS]`); "" when it isn't. */
type FlagKind = "value" | "bool" | "list" | "optional";

/** A command line, read: its words, and its flags by kind. */
export interface ParsedFlags {
  words: string[];
  values: Map<string, string>;
  lists: Map<string, string[]>;
  bools: Set<string>;
}

/** Where a command's paths are resolved, and how a file is read for one that takes the contents of one. */
export interface BuildContext {
  /** The shell's folder: relative paths become absolute against it. Undefined leaves them for the handler to resolve. */
  cwd?: string;
  readFile?(path: string): string;
  readStdin?(): string;
}

interface CommandParser {
  flags: Readonly<Record<string, FlagKind>>;
  build(parsed: ParsedFlags, context: BuildContext, command: AgentCommandText): Record<string, unknown>;
}

/** A command the words name, with the arguments its handler takes, or help to print. */
export type AgentInvocation =
  | { kind: "run"; command: AgentCommandText; tool: string; args: Record<string, unknown>; json: boolean }
  | { kind: "help"; text: string };

const URL_LIKE = /^[a-z][a-z\d+.-]*:\/\//i;

const usage = (command: AgentCommandText) => `usage: conch agent ${command.usage}`;

function fail(command: AgentCommandText, message: string, hint?: AgentUsageError["hint"]): never {
  throw new AgentUsageError(message, command, hint);
}

/** A path as the handler should get it: absolute against the shell's folder, or as given. A URL stays a URL. */
function pathArg(value: string, context: BuildContext): string {
  if (!context.cwd || URL_LIKE.test(value) || isAbsolute(value) || value.startsWith("~")) return value;
  return resolve(context.cwd, value);
}

function words(parsed: ParsedFlags, command: AgentCommandText, min: number, max: number, what: string): string[] {
  if (parsed.words.length < min) fail(command, `${what} is missing`);
  if (parsed.words.length > max) {
    fail(command, `unexpected ${JSON.stringify(parsed.words[max])}: quote an argument that has spaces in it`);
  }
  return parsed.words;
}

/** Every word as one text, for an argument that is the rest of the line (a reason, a body). */
function rest(parsed: ParsedFlags, command: AgentCommandText, what: string): string {
  if (!parsed.words.length) fail(command, `${what} is missing`);
  return parsed.words.join(" ");
}

function integer(command: AgentCommandText, flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value.trim())) fail(command, `--${flag} takes a whole number, not ${JSON.stringify(value)}`);
  return Number(value);
}

function number(command: AgentCommandText, flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!value.trim() || !Number.isFinite(parsed)) fail(command, `--${flag} takes a number, not ${JSON.stringify(value)}`);
  return parsed;
}

const defined = (entries: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

const noArguments: CommandParser = {
  flags: {},
  build: (parsed, _context, command) => {
    words(parsed, command, 0, 0, "");
    return {};
  },
};

const sessionOnly: CommandParser = {
  flags: {},
  build: (parsed) => (parsed.words.length ? { session: parsed.words.join(" ") } : {}),
};

/** A browser command's target: a bare word, or exactly one of the flags that say what kind of target it is. */
function browserTarget(parsed: ParsedFlags, command: AgentCommandText, bare: string | undefined, textFlag: string): unknown {
  const named = (["ref", "selector", textFlag] as const).filter((flag) => parsed.values.has(flag));
  if (named.length > 1) fail(command, `pass one of --ref, --selector or --${textFlag}, not ${named.map((flag) => `--${flag}`).join(" and ")}`);
  if (named.length && bare !== undefined) fail(command, `a target and --${named[0]} name two targets; pass one`);
  if (named.length) {
    const flag = named[0]!;
    return { [flag === textFlag ? "text" : flag]: parsed.values.get(flag) };
  }
  if (bare === undefined) fail(command, "the target is missing: a ref from browser read (e12), a CSS selector, or the words on it");
  return bare;
}

/** `--size 390x844`, as capture's viewport. */
function viewportOf(command: AgentCommandText, value: string | undefined): unknown {
  if (value === undefined) return undefined;
  const match = /^\s*(\d+)\s*[x×]\s*(\d+)\s*$/i.exec(value);
  if (!match) fail(command, `--size is WIDTHxHEIGHT in CSS pixels (390x844), not ${JSON.stringify(value)}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

function jsonFlag(command: AgentCommandText, flag: string, value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return fail(command, `--${flag} takes JSON (${flag === "marks" ? `[{"id":"cta","kind":"box","frame":{"selector":".cta"}}]` : "an object"}), and that didn't parse`);
  }
}

/** The parsers, by command name. A test holds them to `AGENT_COMMANDS`: one each, and every flag a usage names. */
export const AGENT_COMMAND_PARSERS: Readonly<Record<string, CommandParser>> = {
  publish: {
    flags: { kind: "value", key: "value", focus: "list", scene: "value", inspect: "value", marks: "value", approve: "value" },
    build(parsed, context, command) {
      const [summary, link] = words(parsed, command, 1, 2, "the summary");
      const sceneKind = parsed.values.get("scene");
      const inspect = parsed.values.get("inspect");
      const marks = jsonFlag(command, "marks", parsed.values.get("marks"));
      const scene = sceneKind !== undefined || inspect !== undefined || marks !== undefined
        ? defined({ v: 1, target: { kind: sceneKind ?? "auto" }, inspect, marks })
        : undefined;
      const approve = parsed.values.get("approve");
      return defined({
        summary,
        link: link === undefined ? undefined : pathArg(link, context),
        kind: parsed.values.get("kind"),
        key: parsed.values.get("key"),
        focus: parsed.lists.get("focus"),
        scene,
        approval: approve === undefined ? undefined : approve.trim() ? { label: approve } : {},
      });
    },
  },
  capture: {
    flags: { selector: "value", quote: "value", size: "value", full: "bool", mark: "value", "mark-label": "value", publish: "value", key: "value" },
    build(parsed, context, command) {
      const [url] = words(parsed, command, 1, 1, "the url");
      const selector = parsed.values.get("selector");
      const quote = parsed.values.get("quote");
      if (selector !== undefined && quote !== undefined) fail(command, "pass one of --selector or --quote, not both");
      const markKind = parsed.values.get("mark");
      const markLabel = parsed.values.get("mark-label");
      if (markLabel !== undefined && markKind === undefined) fail(command, "--mark-label labels a mark: pass --mark too");
      const summary = parsed.values.get("publish");
      const key = parsed.values.get("key");
      if (key !== undefined && summary === undefined) fail(command, "--key names the published capture: pass --publish too");
      return defined({
        url: pathArg(url!, context),
        target: selector !== undefined ? { selector } : quote !== undefined ? { quote } : undefined,
        viewport: viewportOf(command, parsed.values.get("size")),
        fullPage: parsed.bools.has("full") ? true : undefined,
        mark: markKind === undefined ? undefined : markLabel === undefined ? markKind : { kind: markKind, label: markLabel },
        publish: summary === undefined ? undefined : defined({ summary, key }),
      });
    },
  },
  deliverables: noArguments,
  unpublish: {
    flags: { artifact: "value" },
    build(parsed, _context, command) {
      const artifact = parsed.values.get("artifact");
      const [id] = words(parsed, command, artifact === undefined ? 1 : 0, artifact === undefined ? 1 : 0, "the filing's id (deliverables lists them)");
      return artifact === undefined ? { id } : { artifact };
    },
  },
  folders: {
    flags: { add: "bool" },
    build(parsed, context, command) {
      words(parsed, command, 1, Infinity, "a folder");
      return defined({ folders: parsed.words.map((folder) => pathArg(folder, context)), add: parsed.bools.has("add") || undefined });
    },
  },
  atlas: {
    flags: { file: "value", summary: "value" },
    build(parsed, context, command) {
      const [path] = words(parsed, command, 1, 1, "the Atlas path");
      const file = parsed.values.get("file");
      if (file === undefined) fail(command, "--file names the file that holds the page's Markdown (- reads it from stdin)");
      let markdown: string;
      try {
        if (file === "-") {
          if (!context.readStdin) fail(command, "--file - reads stdin, which this way in has none: name a file");
          markdown = context.readStdin();
        } else {
          if (!context.readFile) fail(command, "this way in can't read a file");
          markdown = context.readFile(pathArg(file, context));
        }
      } catch (error) {
        if (error instanceof AgentUsageError) throw error;
        return fail(command, `couldn't read ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return defined({ path, markdown, summary: parsed.values.get("summary") });
    },
  },
  "browser open": {
    flags: { profile: "value", tab: "value" },
    build(parsed, _context, command) {
      const [url] = words(parsed, command, 1, 1, "the url");
      return defined({ url, profile: parsed.values.get("profile"), tab: parsed.values.get("tab") });
    },
  },
  "browser read": {
    flags: {
      tab: "value", page: "value", find: "value", section: "value", selector: "value", full: "bool",
      links: "bool", buttons: "bool", fields: "bool", images: "bool", scroll: "bool", out: "value",
    },
    build(parsed, context, command) {
      words(parsed, command, 0, 0, "");
      const page = integer(command, "page", parsed.values.get("page"));
      if (page === 0) fail(command, "--page counts from 1");
      const out = parsed.values.get("out");
      const yes = (flag: string) => (parsed.bools.has(flag) ? true : undefined);
      return defined({
        tab: parsed.values.get("tab"),
        page,
        find: parsed.values.get("find"),
        section: parsed.values.get("section"),
        selector: parsed.values.get("selector"),
        full: yes("full"),
        links: yes("links"),
        buttons: yes("buttons"),
        fields: yes("fields"),
        images: yes("images"),
        scroll: yes("scroll"),
        out: out === undefined ? undefined : pathArg(out, context),
      });
    },
  },
  "browser click": {
    flags: { tab: "value", ref: "value", selector: "value", text: "value" },
    build(parsed, _context, command) {
      const [bare] = words(parsed, command, 0, 1, "the target");
      return defined({ tab: parsed.values.get("tab"), target: browserTarget(parsed, command, bare, "text") });
    },
  },
  "browser type": {
    flags: { tab: "value", ref: "value", selector: "value", label: "value", submit: "bool" },
    build(parsed, _context, command) {
      const flagged = ["ref", "selector", "label"].some((flag) => parsed.values.has(flag));
      const given = words(parsed, command, flagged ? 1 : 2, flagged ? 1 : 2, flagged ? "the text to type" : "the target and the text to type");
      const target = browserTarget(parsed, command, flagged ? undefined : given[0], "label");
      return defined({
        tab: parsed.values.get("tab"),
        target,
        text: flagged ? given[0] : given[1],
        submit: parsed.bools.has("submit") ? true : undefined,
      });
    },
  },
  "browser screenshot": {
    flags: { tab: "value" },
    build(parsed, _context, command) {
      words(parsed, command, 0, 0, "");
      return defined({ tab: parsed.values.get("tab") });
    },
  },
  "browser tabs": noArguments,
  "browser ask": {
    flags: { tab: "value" },
    build: (parsed, _context, command) => defined({ tab: parsed.values.get("tab"), reason: rest(parsed, command, "the reason") }),
  },
  "browser close": {
    flags: { tab: "value" },
    build(parsed, _context, command) {
      const [bare] = words(parsed, command, 0, 1, "the tab's id (browser tabs lists them)");
      const flagged = parsed.values.get("tab");
      if (bare && flagged) fail(command, "name the tab once, either by itself or with --tab");
      const tab = bare ?? flagged;
      if (!tab) fail(command, "the tab's id is missing (browser tabs lists them)");
      return { tab };
    },
  },
  sessions: {
    flags: { detail: "bool" },
    build(parsed, _context, command) {
      const detail = parsed.bools.has("detail");
      if (detail && !parsed.words.length) fail(command, "--detail shows one session in full: name it too");
      return defined({ session: parsed.words.length ? parsed.words.join(" ") : undefined, detail: detail ? true : undefined });
    },
  },
  tail: {
    flags: { wait: "value", since: "value", sentences: "value" },
    build(parsed, _context, command) {
      return defined({
        session: rest(parsed, command, "the session (an id from sessions, or its label)"),
        wait: number(command, "wait", parsed.values.get("wait")),
        since: parsed.values.get("since"),
        sentences: integer(command, "sentences", parsed.values.get("sentences")),
      });
    },
  },
  history: {
    flags: { branch: "value", before: "value", limit: "value" },
    build(parsed, _context, command) {
      const [session] = words(parsed, command, 1, 1, "the session (a recorded or live id, or self)");
      return defined({
        session,
        branch: parsed.values.get("branch"),
        before: parsed.values.get("before"),
        limit: integer(command, "limit", parsed.values.get("limit")),
      });
    },
  },
  item: {
    flags: { cursor: "value" },
    build(parsed, _context, command) {
      const [session, item] = words(parsed, command, 2, 2, "the session and the item (from history)");
      return defined({ session, item, bodyCursor: parsed.values.get("cursor") });
    },
  },
  start: {
    flags: { backend: "value", folder: "value", "sign-in": "value", model: "value", effort: "value", prompt: "value", host: "value", label: "value", team: "value", lead: "bool" },
    build(parsed, context, command) {
      words(parsed, command, 0, 0, "");
      const folder = parsed.values.get("folder");
      return defined({
        backend: parsed.values.get("backend"),
        folder: folder === undefined ? context.cwd : pathArg(folder, context),
        signIn: parsed.values.get("sign-in"),
        model: parsed.values.get("model"),
        effort: parsed.values.get("effort"),
        prompt: parsed.values.get("prompt"),
        host: parsed.values.get("host"),
        label: parsed.values.get("label"),
        team: parsed.values.get("team"),
        lead: parsed.bools.has("lead") ? true : undefined,
      });
    },
  },
  fork: {
    flags: { label: "value" },
    build: (parsed) => defined({ session: parsed.words.length ? parsed.words.join(" ") : undefined, label: parsed.values.get("label") }),
  },
  rename: {
    flags: {},
    build(parsed, _context, command) {
      words(parsed, command, 2, Infinity, "the session and its new label");
      return { session: parsed.words[0], label: parsed.words.slice(1).join(" ") };
    },
  },
  started: noArguments,
  close: {
    flags: { force: "bool", restart: "bool" },
    build(parsed, _context, command) {
      if (!parsed.words.length) fail(command, "the sessions to close are missing");
      return defined({ sessions: parsed.words, force: parsed.bools.has("force") || undefined, restart: parsed.bools.has("restart") || undefined });
    },
  },
  inbox: {
    flags: { all: "bool", note: "value", link: "list", since: "value", "for-user": "bool" },
    build(parsed, _context, command) {
      const [action, id, ...more] = parsed.words;
      const note = parsed.values.get("note");
      const kinds = parsed.lists.get("link") ?? [];
      const since = parsed.values.get("since");
      if (action !== "update" && action !== "review" && (note !== undefined || kinds.length)) fail(command, "--note and --link go with inbox update or review");
      if (action !== "review" && parsed.bools.has("for-user")) fail(command, "--for-user goes with inbox review pass");
      if (action !== "digest" && since !== undefined) fail(command, "--since goes with inbox digest");
      if (action === undefined) return defined({ all: parsed.bools.has("all") || undefined });
      if (parsed.bools.has("all")) fail(command, "--all goes with the list");
      if (action === "digest" && !id && !more.length) return defined({ action: "digest", since });
      if (action === "show" && id && !more.length) return { id };
      if ((action !== "update" && action !== "review") || !id) fail(command, "that is inbox [--all], inbox digest, inbox show <id>, inbox update <id> <status>, or inbox review <id> pass|back");
      // `--link pr <ref>`: each kind is the flag's, and its ref the next word after the status, in the same order. Which
      // statuses and kinds there are is the daemon's request to say (chief-inbox.ts), not this module's.
      const [status, ...refs] = more;
      if (status === undefined) fail(command, "the status or review verdict is missing");
      if (refs.length !== kinds.length) fail(command, "each --link is a kind and a ref: --link pr https://github.com/…/pull/12");
      const links = kinds.length ? kinds.map((kind, index) => ({ kind, ref: refs[index] })) : undefined;
      return action === "review" ? defined({ action, id, verdict: status, forUser: parsed.bools.has("for-user") || undefined, note, links })
        : defined({ action, id, status, note, links });
    },
  },
  // `message <session> <text>`, `message --reply <msg-id> <text>` (with more words, the first is the session), `-` for
  // stdin, `--wait [SECONDS]`; `--list` and `--show <msg-id>` send nothing. As `conch message` always read its words.
  message: {
    flags: { reply: "value", wait: "optional", list: "bool", show: "value" },
    build(parsed, context, command) {
      const list = parsed.bools.has("list");
      const show = parsed.values.get("show");
      const replyTo = parsed.values.get("reply");
      const waitGiven = parsed.values.get("wait");
      if (list || show !== undefined) {
        if (list && show !== undefined) fail(command, "--list lists your messages and --show prints one: pass one");
        if (parsed.words.length || replyTo !== undefined || waitGiven !== undefined) fail(command, `--${list ? "list" : "show"} sends nothing, so it takes nothing else`);
        return list ? { list: true } : { show };
      }
      const [first, ...more] = parsed.words;
      const to = replyTo !== undefined && parsed.words.length === 1 ? undefined : first;
      const said = replyTo !== undefined && parsed.words.length === 1 ? parsed.words : more;
      if (to === undefined && replyTo === undefined) fail(command, "name the session to message (sessions lists them), or --reply <msg-id>");
      let text: string;
      if (said.length === 1 && said[0] === "-") {
        if (!context.readStdin) fail(command, "- reads stdin, which this way in has none: put the message in the command");
        try {
          text = context.readStdin();
        } catch (error) {
          return fail(command, `couldn't read stdin: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else text = said.join(" ");
      if (!text.trim()) fail(command, "the message is empty");
      let wait: number | undefined;
      if (waitGiven !== undefined) {
        wait = waitGiven === "" ? MESSAGE_WAIT_DEFAULT_S : Number(waitGiven);
        if (!Number.isSafeInteger(wait) || wait < 1 || wait > MESSAGE_WAIT_MAX_S) fail(command, `--wait is 1 to ${MESSAGE_WAIT_MAX_S} seconds`);
      }
      return defined({ to, replyTo, text, wait });
    },
  },
  roster: noArguments,
  route: {
    flags: { why: "value", confidence: "value", cancel: "bool", "take-back": "bool" },
    build(parsed, _context, command) {
      const cancel = parsed.bools.has("cancel");
      const takeBack = parsed.bools.has("take-back");
      const why = parsed.values.get("why");
      const confidence = number(command, "confidence", parsed.values.get("confidence"));
      if (cancel && takeBack) fail(command, "--cancel stops a route still waiting, --take-back one already sent: pass one");
      if (cancel || takeBack) {
        const [id] = words(parsed, command, 1, 1, "the item's id");
        if (confidence !== undefined || (cancel && why !== undefined)) fail(command, `--${cancel ? "cancel" : "take-back"} takes ${cancel ? "only the item" : "the item and --why"}`);
        return defined({ id, action: cancel ? "cancel" : "take-back", why });
      }
      const [id, session] = words(parsed, command, 2, 2, "the item and the session to route it to");
      if (why === undefined) fail(command, "--why is missing: one line on why this session");
      if (confidence !== undefined && !(confidence >= 0 && confidence <= 1)) fail(command, "--confidence is a number from 0 to 1");
      return defined({ id, session, why, confidence });
    },
  },
  teams: {
    flags: { priority: "value", new: "bool", for: "value", "when-idle": "bool", "new-worktrees": "bool", host: "value", under: "value" },
    build(parsed, context, command) {
      const [action = "list", ...rest] = parsed.words;
      const priority = parsed.values.get("priority");
      const under = parsed.values.get("under");
      if (under !== undefined && action !== "new") fail(command, "--under goes with teams new: the team to make it under");
      const fresh = parsed.bools.has("new");
      const item = parsed.values.get("for");
      const whenIdle = parsed.bools.has("when-idle");
      const newWorktrees = parsed.bools.has("new-worktrees");
      const host = parsed.values.get("host");
      if (priority !== undefined && action !== "new") fail(command, "--priority goes with new; for a project team there already: teams priority <team> top|working|shelf");
      if (fresh && action !== "lead") fail(command, "--new goes with teams lead");
      if (item !== undefined && action !== "lead" && action !== "resume") fail(command, "--for goes with teams lead or teams resume");
      if (whenIdle && action !== "pause") fail(command, "--when-idle goes with teams pause");
      if (newWorktrees && action !== "fork") fail(command, "--new-worktrees goes with teams fork");
      if (host !== undefined && (action !== "resume" && action !== "fork")) fail(command, "--host goes with teams resume or fork");
      if (host !== undefined && host !== "terminal" && host !== "background") fail(command, "--host is terminal or background");
      const tier = (value: string | undefined): string => {
        if (!isFocusPriority(value)) fail(command, `a priority is top, working or shelf, not ${JSON.stringify(value ?? "")}`);
        return value;
      };
      switch (action) {
        case "list":
          if (rest.length) fail(command, `unexpected ${JSON.stringify(rest[0])}: teams list takes nothing`);
          return { action };
        case "new":
          if (!rest.length) fail(command, "the new team's name is missing");
          return defined({ action, name: rest.join(" "), priority: priority === undefined ? undefined : tier(priority), parent: under });
        case "rename":
          if (rest.length < 2) fail(command, "the team and its new name are missing (quote a team's name that has spaces in it)");
          return { action, group: rest[0], name: rest.slice(1).join(" ") };
        case "priority":
          // The priority is the last word, so a group's name with spaces in it needs no quotes here.
          if (rest.length < 2) fail(command, "the team and its priority (top, working or shelf) are missing");
          return { action, group: rest.slice(0, -1).join(" "), priority: tier(rest[rest.length - 1]) };
        case "add":
          if (rest.length < 2) fail(command, "the team and the sessions to put in it are missing (quote a team's name that has spaces in it)");
          return { action, group: rest[0], sessions: rest.slice(1) };
        case "remove":
          if (!rest.length) fail(command, "the sessions to take out of their teams are missing");
          return { action, sessions: rest };
        case "lead":
          if (fresh || item !== undefined) {
            if (!fresh || !item || !rest.length) fail(command, "teams lead <team> --new --for <inbox item>");
            return { action: "lead-new", group: rest.join(" "), item };
          }
          // The session is the last word, as priority's is, so a group's name with spaces in it needs no quotes here.
          if (rest.length < 2) fail(command, "the team and its lead (a session, or none) are missing");
          return { action, group: rest.slice(0, -1).join(" "), lead: rest[rest.length - 1] };
        case "folder":
          // The folder is the last word, as a lead is; one relative to here is made absolute.
          if (rest.length < 2) fail(command, "the team and its folder are missing");
          return { action, group: rest.slice(0, -1).join(" "), folder: pathArg(rest[rest.length - 1]!, context) };
        case "pause":
          if (!rest.length) fail(command, "name the team to pause");
          return defined({ action, group: rest.join(" "), whenIdle: whenIdle || undefined });
        case "resume":
          if (!rest.length) fail(command, "name the team to resume");
          return defined({ action, group: rest.join(" "), item, host });
        case "fork":
          if (rest.length < 2) fail(command, "name the team and the new team (quote a team name with spaces)");
          return defined({ action, group: rest[0], name: rest.slice(1).join(" "), newWorktrees: newWorktrees || undefined, host });
        default:
          return fail(command, `teams is list, new, rename, priority, add, remove, lead, folder, pause, resume or fork, not ${JSON.stringify(action)}`);
      }
    },
  },
  notify: {
    flags: { title: "value", session: "value", link: "value" },
    build: (parsed, _context, command) => defined({
      body: rest(parsed, command, "the body"),
      title: parsed.values.get("title"),
      session: parsed.values.get("session"),
      link: parsed.values.get("link"),
    }),
  },
  speak: {
    flags: { voice: "value" },
    build: (parsed, _context, command) => defined({ text: rest(parsed, command, "the text"), voice: parsed.values.get("voice") }),
  },
  wake: sessionOnly,
  recite: sessionOnly,
  mode: {
    flags: { session: "value", all: "bool" },
    build(parsed, _context, command) {
      const [action] = words(parsed, command, 1, 1, "pause or resume");
      if (action !== "pause" && action !== "resume") fail(command, `mode is pause (manual) or resume (automatic), not ${JSON.stringify(action)}`);
      return defined({ action, session: parsed.values.get("session"), scope: parsed.bools.has("all") ? "all" : undefined });
    },
  },
  "on-screen": noArguments,
  config: {
    flags: { unset: "bool" },
    build(parsed, _context, command) {
      const [key, value] = words(parsed, command, 0, 2, "");
      const unset = parsed.bools.has("unset");
      if (unset && key === undefined) fail(command, "--unset needs the key to unset");
      if (unset && value !== undefined) fail(command, "--unset takes a key, not a value");
      return defined({ key, value, unset: unset ? true : undefined });
    },
  },
  bug: {
    flags: { happened: "value", expected: "value", area: "value", evidence: "list" },
    build: (parsed, _context, command) => defined({
      title: rest(parsed, command, "the title (one line: what went wrong)"),
      happened: parsed.values.get("happened"),
      expected: parsed.values.get("expected"),
      area: parsed.values.get("area"),
      evidence: parsed.lists.get("evidence"),
    }),
  },
  whoami: noArguments,
};

/** Names a command is also known by: what an agent might type for it. */
export const AGENT_COMMAND_ALIASES: Readonly<Record<string, string>> = {
  "browser shot": "browser screenshot",
  "browser list": "browser tabs",
  "tab open": "browser open",
  "tab read": "browser read",
  "tab click": "browser click",
  "tab type": "browser type",
  "tab shot": "browser screenshot",
  "tab screenshot": "browser screenshot",
  "tab ask": "browser ask",
  "tab close": "browser close",
  tabs: "browser tabs",
  screenshot: "browser screenshot",
  review: "publish",
  review_to_front: "publish",
  remove: "unpublish",
  pause: "mode pause",
  resume: "mode resume",
  groups: "teams",
  group: "teams",
  focus: "teams",
  "focus-groups": "teams",
  messages: "message --list",
};

/** The command the first words name: the longest name that fits, an alias's, or none. */
function findCommand(argv: readonly string[]): { command: AgentCommandText; used: number; prefix: string[] } | undefined {
  for (const length of [2, 1]) {
    if (argv.length < length) continue;
    const said = argv.slice(0, length).join(" ");
    const command = AGENT_COMMANDS.find((candidate) => candidate.name === said);
    if (command) return { command, used: length, prefix: [] };
    const alias = AGENT_COMMAND_ALIASES[said];
    if (alias) {
      // `pause` is `mode pause`: the alias's own words after the command's name become its first words.
      const aliasWords = alias.split(" ");
      const target = AGENT_COMMANDS.find((candidate) => candidate.name === alias)
        ?? AGENT_COMMANDS.find((candidate) => candidate.name === aliasWords[0]);
      if (target) return { command: target, used: length, prefix: target.name === alias ? [] : aliasWords.slice(target.name.split(" ").length) };
    }
  }
  return undefined;
}

/** The commands whose names start like `word`, for "did you mean". */
function nearCommands(word: string): string[] {
  const lower = word.toLowerCase();
  return AGENT_COMMANDS.map((command) => command.name)
    .filter((name) => name.startsWith(lower) || name.split(" ").some((part) => part.startsWith(lower.slice(0, 3))))
    .slice(0, 4);
}

/** Read a command's flags off its words: `--name value`, `--name=value`, `--flag`, and `--` before words that start with a dash. */
export function readFlags(argv: readonly string[], flags: Readonly<Record<string, FlagKind>>, command: AgentCommandText): ParsedFlags & { help: boolean; json: boolean } {
  const parsed = { words: [] as string[], values: new Map<string, string>(), lists: new Map<string, string[]>(), bools: new Set<string>(), help: false, json: false };
  let onlyWords = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (onlyWords || arg === "-" || !arg.startsWith("-")) {
      parsed.words.push(arg);
      continue;
    }
    if (arg === "--") {
      onlyWords = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    const equals = arg.indexOf("=");
    const name = (equals > 0 ? arg.slice(0, equals) : arg).replace(/^--?/, "");
    const kind = flags[name];
    if (!kind) {
      const known = Object.keys(flags);
      const hint = (name === "width" || name === "height") && flags.size ? { flag: "size" }
        : name === "lines" && flags.sentences ? { flag: "sentences" }
        : name === "out" && (command.name === "capture" || command.name === "browser screenshot") ? { pathInAnswer: true as const }
        : undefined;
      fail(command, `unknown option --${name}${known.length ? `; it takes ${known.map((flag) => `--${flag}`).join(", ")}` : "; it takes none"}`, hint);
    }
    if (kind === "bool") {
      if (equals > 0) fail(command, `--${name} takes no value`);
      parsed.bools.add(name);
      continue;
    }
    if (kind === "optional") {
      if (parsed.values.has(name)) fail(command, `--${name} is given twice`);
      parsed.values.set(name, equals > 0 ? arg.slice(equals + 1) : /^\d+$/.test(argv[index + 1] ?? "") ? argv[++index]! : "");
      continue;
    }
    let value: string | undefined;
    if (equals > 0) value = arg.slice(equals + 1);
    else {
      value = argv[index + 1];
      index += 1;
    }
    if (value === undefined) fail(command, `--${name} needs a value`);
    if (kind === "list") parsed.lists.set(name, [...(parsed.lists.get(name) ?? []), value]);
    else if (parsed.values.has(name)) fail(command, `--${name} is given twice`);
    else parsed.values.set(name, value);
  }
  return parsed;
}

/**
 * `conch agent <argv>` as the handler call it means, or the help it asks for. Throws `AgentUsageError` (with the
 * command, when one was named) for words it can't read.
 */
export function parseAgentCommand(argv: readonly string[], context: BuildContext = {}): AgentInvocation {
  const first = argv[0];
  if (first === undefined || first === "help" || first === "--help" || first === "-h") {
    const asked = argv.slice(1).filter((word) => word !== "--json");
    if (!asked.length) return { kind: "help", text: renderAgentHelp() };
    if (asked[0] === "team") throw new AgentUsageError("team templates are started with `conch team start`, outside `conch agent`; `conch team --help` lists its commands");
    const found = findCommand(asked);
    if (!found) throw new AgentUsageError(`no conch agent command ${JSON.stringify(asked.join(" "))}${nearHint(asked[0]!)}`);
    return { kind: "help", text: renderAgentCommandHelp(found.command) };
  }
  const found = findCommand(argv);
  if (!found) {
    // `conch agent browser` alone, or a command it doesn't have: the group's commands, or the near ones.
    if (first === "team") throw new AgentUsageError("team templates are started with `conch team start`, outside `conch agent`; `conch team --help` lists its commands");
    if (first === "browser" || first === "tab") {
      throw new AgentUsageError(`browser takes a command: ${AGENT_COMMANDS.filter((command) => command.name.startsWith("browser ")).map((command) => command.name.slice(8)).join(", ")}`);
    }
    throw new AgentUsageError(`no conch agent command ${JSON.stringify(first)}${nearHint(first)}; conch agent help lists them`);
  }
  const { command, used, prefix } = found;
  const parser = AGENT_COMMAND_PARSERS[command.name];
  if (!parser) throw new AgentUsageError(`conch agent ${command.name} has no parser`, command);
  const flags = readFlags([...prefix, ...argv.slice(used)], parser.flags, command);
  if (flags.help) return { kind: "help", text: renderAgentCommandHelp(command) };
  return { kind: "run", command, tool: command.tool, args: parser.build(flags, context, command), json: flags.json };
}

function nearHint(word: string): string {
  const near = nearCommands(word);
  return near.length ? ` (did you mean ${near.map((name) => `\`${name}\``).join(", ")}?)` : "";
}

/** What an error says, with the command's usage under it when the mistake was in the words. */
export function usageErrorText(error: AgentUsageError): string {
  return error.command ? `${error.message}\n${usage(error.command)}` : error.message;
}

/**
 * A command line for `conch_run`: words split as a shell would, with single and double quotes and backslashes, and no
 * expansion of anything. A leading `conch agent` (or `conch`) is dropped, since agents copy the whole line.
 */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else current += char;
      continue;
    }
    if (quote === "\"") {
      if (char === "\"") quote = undefined;
      else if (char === "\\" && index + 1 < line.length && "\"\\$`".includes(line[index + 1]!)) current += line[++index];
      else current += char;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      started = true;
    } else if (char === "\\" && index + 1 < line.length) {
      current += line[++index];
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote) throw new AgentUsageError(`the command has an unclosed ${quote === "'" ? "single" : "double"} quote`);
  if (started) words.push(current);
  if (words[0] === "conch") words.shift();
  if (words[0] === "agent") words.shift();
  return words;
}

// ---- What an answer says ----

/** The tools that moved to the CLI, by name, and the command each is now: the words conch's answers use for them. */
const MOVED: ReadonlyArray<[string, string]> = AGENT_COMMANDS
  .filter((command) => !Object.hasOwn(AGENT_INSTRUCTIONS.tools, command.tool) && /^[a-z]+_[a-z_]+$/.test(command.tool))
  .map((command): [string, string] => [command.tool, `conch agent ${command.name}`])
  .sort(([a], [b]) => b.length - a.length);
const MOVED_PATTERN = new RegExp(`(?<![\\w-])(${MOVED.map(([tool]) => tool).join("|")})(?![\\w-])`, "g");
const MOVED_BY_TOOL = new Map(MOVED);

/**
 * conch's words for a tool that is a command now: "close one (browser_close) first" says `conch agent browser close`.
 * The daemon and the Mac app answer the MCP server and the CLI alike, and still name tools.
 */
export function cliWording(text: string): string {
  return text.replace(MOVED_PATTERN, (tool) => MOVED_BY_TOOL.get(tool) ?? tool);
}

/** Every string in an answer in the CLI's words; keys left alone. */
export function cliWorded(value: unknown): unknown {
  if (typeof value === "string") return cliWording(value);
  if (Array.isArray(value)) return value.map(cliWorded);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cliWorded(item)]));
  return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isScalar = (value: unknown) => value === null || (typeof value !== "object" && typeof value !== "function");

/** A scalar as a line shows it: a string as it is, unless it is empty or has a line break, then quoted. */
function scalar(value: unknown): string {
  if (typeof value === "string") return value === "" || /[\n\r]/.test(value) ? JSON.stringify(value) : value;
  return String(value);
}

/** An object on one line: `key=value` for each scalar, compact JSON for anything deeper. */
function inline(value: Record<string, unknown>): string {
  return Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => {
      if (isScalar(item)) {
        const said = scalar(item);
        return `${key}=${/\s/.test(said) && typeof item === "string" && !said.startsWith("\"") ? JSON.stringify(item) : said}`;
      }
      return `${key}=${JSON.stringify(item)}`;
    })
    .join(" ");
}

/** Any answer as short lines: a field a line, a list an item a line, a long text as a block. */
export function renderLines(value: unknown, indent = ""): string[] {
  if (isScalar(value)) return [`${indent}${scalar(value)}`];
  if (Array.isArray(value)) {
    if (!value.length) return [`${indent}(none)`];
    return value.map((item) => `${indent}- ${isRecord(item) ? inline(item) : isScalar(item) ? scalar(item) : JSON.stringify(item)}`);
  }
  const lines: string[] = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined) continue;
    if (typeof item === "string" && /\n/.test(item)) {
      lines.push(`${indent}${key}:`, ...item.split("\n").map((line) => `${indent}  ${line}`));
    } else if (isScalar(item)) {
      lines.push(`${indent}${key}: ${scalar(item)}`);
    } else if (Array.isArray(item)) {
      if (item.every(isScalar)) lines.push(`${indent}${key}: ${item.length ? item.map(scalar).join(", ") : "(none)"}`);
      else lines.push(`${indent}${key}:`, ...renderLines(item, `${indent}  `));
    } else if (isRecord(item)) {
      const one = inline(item);
      if (one.length <= 110 && Object.values(item).every((entry) => isScalar(entry) || JSON.stringify(entry).length < 60)) lines.push(`${indent}${key}: ${one}`);
      else lines.push(`${indent}${key}:`, ...renderLines(item, `${indent}  `));
    }
  }
  return lines;
}

const ago = (iso: unknown, now: number): string => {
  const at = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  return minutes < 1 ? "now" : minutes < 60 ? `${minutes}m ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
};

/** `sessions`: who you are, then a session a line. */
function renderSessions(value: Record<string, unknown>, now: number): string[] {
  const lines: string[] = [];
  const caller = isRecord(value.caller) ? value.caller : undefined;
  if (caller?.status === "verified") lines.push(`you: ${String(caller.sessionId)} "${String(caller.label ?? "")}" (verified)`);
  else if (caller) lines.push(`you: unverified (${String(caller.reason ?? "")})`);
  if (isRecord(value.mode) && (value.mode.paused || value.mode.muted)) lines.push(`conch: ${value.mode.paused ? "manual mode" : ""}${value.mode.paused && value.mode.muted ? ", " : ""}${value.mode.muted ? "muted" : ""}`);
  for (const session of Array.isArray(value.sessions) ? value.sessions.filter(isRecord) : []) {
    const where = [session.backend, session.account].filter(Boolean).join(", ");
    const flags = [
      session.you ? "← you" : "",
      session.alive === false ? "not running" : "",
      typeof session.agents === "number" && session.agents ? `${session.agents} subagents` : "",
      isRecord(session.toolsStale) && Array.isArray(session.toolsStale.missing) ? `tools stale (missing ${session.toolsStale.missing.join(", ")})` : "",
    ].filter(Boolean);
    lines.push([
      String(session.id),
      String(session.status ?? "-").padEnd(7),
      `"${String(session.label ?? "")}"`,
      `(${where})`,
      typeof session.cwd === "string" ? session.cwd : "",
      ago(session.lastActivity, now),
      ...flags,
    ].filter(Boolean).join("  "));
  }
  if (Array.isArray(value.claudeSignIns) && value.claudeSignIns.length) {
    lines.push(`claude sign-ins (start --sign-in): ${value.claudeSignIns.filter(isRecord).map((one) => `${String(one.label)} (${String(one.id)})`).join(", ")}`);
  }
  for (const key of ["source", "note", "stale", "truncated"]) if (typeof value[key] === "string") lines.push(`${key}: ${value[key]}`);
  if (!Array.isArray(value.sessions) || !value.sessions.length) lines.push("no live sessions");
  return lines;
}

/**
 * `browser read`: the page as an agent reads one, its refs a line each, then how to get more. 2026-11-11: a same-site
 * link shows its path, and the read is one page of the words unless asked for more (browser-read.ts). 2026-12-03: a list
 * of one kind, the file a whole read went to, and a last line that always says where the read is: `more:` while there
 * is more, `end:` at the end.
 */
function renderPage(value: Record<string, unknown>): string[] {
  const lines = [`tab ${String(value.tab ?? "?")}: ${String(value.title ?? "")}`, String(value.url ?? "")];
  const page = isRecord(value.page) ? value.page : undefined;
  const find = typeof value.find === "string" ? value.find : undefined;
  const where = [
    typeof value.scope === "string" ? `part ${value.scope}` : "",
    typeof value.section === "string" ? `section "${value.section}"` : "",
    typeof value.list === "string" ? `${value.list}${find !== undefined ? ` that say "${find}"` : ""}: ${String(value.total ?? 0)}`
      : find !== undefined ? `lines that say "${find}": ${String(value.lines ?? 0)}` : "",
    page ? `page ${String(page.at)} of ${String(page.of)}` : "",
  ].filter(Boolean);
  if (where.length) lines.push(where.join(" · "));
  if (Array.isArray(value.sections) && value.sections.length) lines.push(`sections: ${value.sections.map(String).join(" · ")}`);
  if (isRecord(value.file)) {
    const bytes = typeof value.file.bytes === "number" ? ` (${value.file.bytes.toLocaleString("en-US")} bytes)` : "";
    lines.push(`file: ${String(value.file.path)}${bytes}${typeof value.holds === "string" ? `: ${value.holds}` : ""}`);
  }
  if (typeof value.text === "string" && value.text) lines.push("", value.text, "");
  lines.push(...elementLines(value));
  const shown = [
    "tab", "title", "url", "text", "links", "buttons", "fields", "images", "scope", "section", "find", "lines", "page", "sections",
    "hidden", "more", "headings", "list", "total", "imageCount", "file", "holds", "whole", "viewed",
  ];
  const extra = Object.fromEntries(Object.entries(value).filter(([key]) => !shown.includes(key)));
  const more = moreHint(value, "cli");
  return [...lines, ...renderLines(extra), more ? `more: ${more}` : `end: ${readEnd(value)}`];
}

/** `groups`: what was done, then a group a line in the user's order, then how many sessions are in none. */
/** Two spaces for each team a team sits under (`depth`, 1 or absent for a top-level one). */
const indent = (group: Record<string, unknown>) => "  ".repeat(typeof group.depth === "number" && group.depth > 1 ? Math.min(group.depth, 8) - 1 : 0);

function renderFocusGroups(value: Record<string, unknown>): string[] {
  const lines = typeof value.done === "string" ? [`done: ${value.done}`] : [];
  const groups = Array.isArray(value.groups) ? value.groups.filter(isRecord) : [];
  for (const group of groups) {
    const running = (Array.isArray(group.sessions) ? group.sessions.filter(isRecord) : []).map((session) => `${String(session.id)} "${String(session.label ?? "")}"`);
    const others = typeof group.notRunning === "number" && group.notRunning ? `${group.notRunning} not running` : "";
    // A lead that isn't running is none, and said as none is: not at all.
    const lead = isRecord(group.lead) ? `, lead ${String(group.lead.id)} "${String(group.lead.label ?? "")}"` : "";
    // A team under another, indented under it as deep as it sits (the list comes as a tree, sidebar-groups.ts).
    lines.push(`${indent(group)}${String(group.name)} (${String(group.priority)}) ${String(group.id)}${lead}: ${[running.join(", ") || "none running", others].filter(Boolean).join("; ")}`);
  }
  if (!groups.length) lines.push("no project teams yet: teams new <name> makes one");
  if (typeof value.ungrouped === "number") lines.push(`in no arranged project team, handed off as working: ${value.ungrouped} running`);
  return lines;
}

/** `started` and `close`: what closed, what didn't with why, then the sessions still under the caller, a line each. */
function renderStarted(value: Record<string, unknown>, suggestClose: boolean): string[] {
  const records = (key: string) => (Array.isArray(value[key]) ? (value[key] as unknown[]).filter(isRecord) : []);
  const lines: string[] = [];
  for (const [key, word] of [["closed", "closed"], ["restarted", "restarted"]] as const) {
    for (const one of records(key)) lines.push(`${one.dismissed ? "only dismissed, still open in Codex:" : one.unconfirmed ? "asked to close, not confirmed; its row stays:" : one.untilHeard ? `${one.ended ? "had already ended" : word}; its row stays until the user hears its last reply:` : one.rowGone ? `${one.ended ? "had already ended" : word}; its row is gone:` : one.ended ? "dismissed, as it had already ended:" : word} ${String(one.id)} "${String(one.label ?? "")}"${one.forced ? ` (forced: ${String(one.forced)})` : ""}${Array.isArray(one.notCarriedOver) && one.notCarriedOver.length ? `; not carried over: ${one.notCarriedOver.join(", ")}` : ""}${typeof one.note === "string" && one.note ? `; ${one.note}` : ""}`);
  }
  for (const one of records("notClosed")) lines.push(`not closed ${String(one.id)} "${String(one.label ?? "")}": ${String(one.error ?? "")}`);
  const sessions = records("sessions");
  for (const one of sessions) lines.push(`${String(one.id)}  ${one.ended ? "ended, still shown until you close it" : String(one.status ?? "unknown")}${one.backgroundWork ? " (background work)" : ""}  "${String(one.label ?? "")}"  started by ${String(one.startedBy)}`);
  if (!sessions.length) lines.push(lines.length ? "nothing you started is still shown" : "no session shown was started by you");
  if (suggestClose) {
    const parents = new Map(sessions.filter((one) => typeof one.id === "string" && typeof one.startedBy === "string").map((one) => [one.id as string, one.startedBy as string]));
    const depth = (id: string): number => {
      const seen = new Set<string>();
      while (!seen.has(id) && parents.has(id)) { seen.add(id); id = parents.get(id)!; }
      return seen.size;
    };
    const idle = (one: Record<string, unknown>) => typeof one.id === "string" && !one.kept && (one.ended === true || (one.status === "waiting" && !one.backgroundWork));
    const under = new Map<string, Record<string, unknown>[]>();
    for (const one of sessions) if (typeof one.startedBy === "string") under.set(one.startedBy, [...(under.get(one.startedBy) ?? []), one]);
    // Not one with a session under it still busy: that one is waited for, as its starter would be.
    const settled = (one: Record<string, unknown>, seen: Set<unknown>): boolean => idle(one)
      && (under.get(one.id as string) ?? []).every((child) => seen.has(child.id) || settled(child, seen.add(child.id)));
    const ready = sessions.filter((one) => settled(one, new Set([one.id])))
      .map((one) => one.id as string).sort((a, b) => depth(b) - depth(a));
    if (ready.length) {
      const commands: string[] = [];
      for (let i = 0; i < ready.length; i += AGENT_CLOSE_MAX) commands.push(`conch agent close -- ${ready.slice(i, i + AGENT_CLOSE_MAX).map(shellQuote).join(" ")}`);
      lines.push(`${ready.length} could be closed now: ${commands.join(" && ")}`);
    }
  }
  return lines;
}

/**
 * `inbox`: an item a line, or one in full with whether it is the caller's to act on; then what wasn't filed, and why.
 * In full, his words come first, exactly as he said them between a line that opens them and one that closes them, and
 * nothing after them can pass for more of them: conch's state of the item, then agents' notes, one line each (the
 * request holds them to one) and each after who wrote it.
 */
function renderInbox(value: Record<string, unknown>, now: number): string[] {
  const yes = (flag: unknown) => (flag === true ? "yes" : "no");
  const minutes = (at: unknown) => Math.max(0, Math.round((now - Number(at)) / 60_000));
  const owner = (item: Record<string, unknown>) => (typeof item.ownerLabel === "string" ? `  with "${item.ownerLabel}"` : "");
  const source = (item: Record<string, unknown>) => `${String(item.source)}${item.unconfirmed === true ? " (unconfirmed)" : ""}`;
  const state = (item: Record<string, unknown>) => {
    const pending = isRecord(item.pending) ? item.pending : undefined;
    const waiting = pending && isRecord(pending.waiting) ? pending.waiting : undefined;
    const to = pending ? `"${String(pending.toLabel ?? pending.to)}"` : "";
    const held = isRecord(item.held) ? item.held : undefined;
    const notTold = isRecord(item.notTold) ? item.notTold : undefined;
    const trying = notTold && isRecord(notTold.trying) ? notTold.trying : undefined;
    return [
      waiting ? `routing to ${to} (waiting: ${String(waiting.why)}); try ${String(Number(waiting.tries) + 1)} in ${String(pending!.inSeconds)} s, until ${Math.ceil(Number(waiting.untilSeconds) / 60)} min from now`
        : pending ? `routing to ${to} in ${String(pending.inSeconds)} s` : "",
      held ? `held, not typed into "${String(held.toLabel ?? held.to)}" ${minutes(held.at)} min ago: ${String(held.why)}` : "",
      held?.uncertain === true ? "it may have gone in all the same: look with conch agent tail before routing it again" : "",
      notTold && trying ? `taken back, and "${String(notTold.toLabel ?? notTold.to)}" hasn't been told yet (${String(notTold.why)}): conch tries again in ${String(trying.inSeconds)} s, until ${Math.ceil(Number(trying.untilSeconds) / 60)} min from now; it may still be working on it, so tell the user`
        : notTold ? `taken back, but "${String(notTold.toLabel ?? notTold.to)}" wasn't told (${String(notTold.why)}): it may still be working on it, so tell the user` : "",
    ].filter(Boolean);
  };
  const notes = (item: Record<string, unknown>) => (Array.isArray(item.notes) ? item.notes.filter(isRecord) : []);
  const links = (item: Record<string, unknown>) => (Array.isArray(item.links) ? item.links.filter(isRecord) : []);
  if (isRecord(value.item)) {
    const item = value.item;
    return [
      `${String(item.id)}  ${String(item.status)}  ${source(item)}${owner(item)}`,
      "the user's words, exactly as said:",
      String(item.text ?? ""),
      "(end of the user's words; everything below is conch's or an agent's)",
      `routed to you: ${yes(item.routedToYou)}`, `yours to act on: ${yes(item.yoursToActOn)}`,
      ...state(item),
      ...(typeof item.why === "string" ? [`why it was routed (${typeof item.routedBy === "string" ? `the words of ${item.routedBy}, the lead that handed it down` : "the chief of staff's words"}, not the user's): ${item.why}`] : []),
      ...(links(item).length ? [`links: ${links(item).map((link) => `${String(link.kind)} ${String(link.ref)}`).join(", ")}`] : []),
      ...(item.reviewedBy ? [`reviewed by the chief (${String(item.reviewedBy)})${item.signedOffBy === "user" ? "; signed off by the user" : "; not signed off by the user"}`] : []),
      ...(Array.isArray(item.reviewedVersions) && item.reviewedVersions.length ? [`reviewed versions: ${item.reviewedVersions.filter(isRecord).map((version) => `${String(version.kind)} ${String(version.ref)} @ ${String(version.version)}`).join(", ")}`] : []),
      ...(typeof value.versionCheck === "string" ? [value.versionCheck] : []),
      ...(notes(item).length ? ["notes, agents' words and not the user's:", ...notes(item).map((note) => note.byChief === true
        ? `  the chief of staff's note, not the user's words (${String(note.by)}), ${minutes(note.at)} min ago: ${String(note.text)}`
        : note.byConch === true ? `  conch's note, not the user's words, ${minutes(note.at)} min ago: ${String(note.text)}`
        : `  from "${String(note.byLabel ?? note.by)}" (${String(note.by)}), ${minutes(note.at)} min ago: ${String(note.text)}`)] : []),
    ];
  }
  const items = Array.isArray(value.items) ? value.items.filter(isRecord) : [];
  const lines = items.map((item) => {
    const text = String(item.text ?? "").replace(/\s+/g, " ").trim();
    const counts = [links(item).length ? `${links(item).length} link${links(item).length === 1 ? "" : "s"}` : "", notes(item).length ? `${notes(item).length} note${notes(item).length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    return [`${String(item.id)}  ${String(item.status)}  ${source(item)}${owner(item)}${counts ? `  (${counts})` : ""}  ${text.length > 80 ? `${text.slice(0, 80)}…` : text}`, ...state(item).map((line) => `  ${line}`)].join("\n");
  });
  if (!items.length) lines.push("no items");
  for (const one of Array.isArray(value.unfiled) ? value.unfiled.filter(isRecord) : []) {
    lines.push(`not filed, ${minutes(one.at)} min ago (${String(one.chars)} chars): ${String(one.why ?? "")}`);
  }
  for (const one of Array.isArray(value.unproven) ? value.unproven.filter(isRecord) : []) {
    lines.push(`${String(one.count)} report${one.count === 1 ? "" : "s"} of a prompt came to nothing: ${String(one.why ?? "")}`);
  }
  return lines;
}

/** A digest names items and counts without their message text. */
function renderInboxDigest(digest: Record<string, unknown>): string[] {
  const records = (key: string) => Array.isArray(digest[key]) ? (digest[key] as unknown[]).filter(isRecord) : [];
  const counts = isRecord(digest.counts) ? digest.counts : {};
  const statusLabel = (status: string) => status === "review" ? "in review" : status === "ready" ? "ready for you" : status;
  const lines = [`current: ${Object.entries(counts).map(([status, count]) => `${statusLabel(status)} ${String(count)}`).join(", ")}`];
  if (isRecord(digest.routes)) {
    const routes = digest.routes;
    const share = typeof routes.shareStood === "number" ? `${Math.round(routes.shareStood * 100)}%` : "none sent";
    lines.push(`routes: ${String(routes.proposed)} proposed, ${String(routes.sent)} sent, ${String(routes.cancelled)} cancelled, ${String(routes.takenBack)} taken back; ${share} stood`);
  }
  const finished = (key: string, heading: string) => {
    const items = records(key);
    lines.push(`${heading}:`);
    if (!items.length) lines.push("  none");
    for (const item of items) {
      const links = Array.isArray(item.links) ? item.links.filter(isRecord).map((link) => `${String(link.kind)} ${String(link.ref)}`).join(", ") : "";
      lines.push(`  ${String(item.id)}  ${item.reviewed === true ? "chief reviewed" : "not reviewed by chief"}; ${item.signedOff === true ? "signed off by user" : "not signed off by user"}${links ? `  ${links}` : ""}`);
    }
  };
  const open = (key: string, heading: string) => {
    const items = records(key);
    lines.push(`${heading}:`);
    if (!items.length) lines.push("  none");
    for (const item of items) lines.push(`  ${String(item.id)}  ${statusLabel(String(item.status))}${item.unconfirmed === true ? "  unconfirmed" : ""}${item.ownerLabel ? `  ${String(item.ownerLabel)}` : ""}`);
  };
  finished("finished", "finished in the requested period");
  if (records("finishedUnknown").length) finished("finishedUnknown", "finished, date unknown");
  open("waiting", "waiting on you");
  open("longestOpen", "open longest");
  if (isRecord(digest.omitted)) lines.push(`some entries did not fit: ${Object.entries(digest.omitted).filter(([, count]) => Number(count) > 0).map(([key, count]) => `${key} ${String(count)}`).join(", ")}`);
  return lines;
}

/** `roster`: a project team a line with its lead, its other sessions a line each under it, then the rest by folder. */
function renderRoster(value: Record<string, unknown>): string[] {
  const records = (list: unknown) => (Array.isArray(list) ? list.filter(isRecord) : []);
  const session = (one: Record<string, unknown>, folder = true) => [
    String(one.id), String(one.status ?? "-"), `"${String(one.label ?? "")}"`, folder && typeof one.cwd === "string" ? one.cwd : "",
    typeof one.role === "string" ? one.role : "",
    typeof one.open === "number" && one.open ? `${one.open} open` : "",
  ].filter(Boolean).join("  ");
  const lines: string[] = [];
  for (const group of records(value.groups)) {
    const at = indent(group);
    lines.push(`${at}${String(group.name)} (${String(group.priority)}) ${String(group.id)}  lead: ${isRecord(group.lead) ? session(group.lead) : "none"}`);
    if (typeof group.goal === "string") lines.push(`${at}  goal: ${group.goal}`);
    if (typeof group.startedBy === "string") lines.push(`${at}  made by ${group.startedBy === UNPLACED_STARTER ? "a process in no session" : `agent ${group.startedBy}`}, not the user`);
    for (const one of records(group.sessions)) lines.push(`${at}  ${session(one)}`);
  }
  const ungrouped = records(value.ungrouped);
  if (ungrouped.length) lines.push("in no arranged project team:");
  for (const folder of ungrouped) {
    lines.push(`  ${String(folder.folder)}`);
    for (const one of records(folder.sessions)) lines.push(`    ${session(one, false)}`);
  }
  if (!lines.length) lines.push("no live sessions");
  if (Array.isArray(value.signIns) && value.signIns.length) lines.push(`claude sign-ins: ${value.signIns.map(String).join(", ")}`);
  const count = (key: string) => (typeof value[key] === "number" ? value[key] as number : 0);
  const items = (n: number) => `${n} open inbox item${n === 1 ? " is" : "s are"}`;
  const ended = count("ownedByEnded");
  const hidden = count("ownedByHidden");
  if (ended > 0) lines.push(`${items(ended)} owned by sessions that have ended: route ${ended === 1 ? "it" : "them"} again`);
  if (hidden > 0) lines.push(`${items(hidden)} owned by sessions hidden from the sidebar but still running, which no route reaches until the user shows them again: still theirs, so don't route ${hidden === 1 ? "it" : "them"} again`);
  return lines;
}

/**
 * `message`: a send's outcome on its first line (`[conch] sent to "…" (msg …): delivered|waiting|not confirmed`, which
 * the sender's own row reads back, peer-messages.ts `conchMessageDelivery`), then a wait's answer; a list, a line a
 * message; one shown, its words between a line that opens them and one that closes them. Then anything the sender
 * hadn't been told of its earlier messages.
 */
function renderMessage(value: Record<string, unknown>, now: number): string[] {
  const lines: string[] = [];
  const time = (at: unknown) => (typeof at === "number" ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
  const since = (at: unknown) => (typeof at === "number" ? ago(new Date(at).toISOString(), now) : "");
  if (typeof value.msgId === "string" && typeof value.state === "string") {
    const to = `"${String(value.label ?? value.session ?? "")}"`;
    const head = `[conch] sent to ${to} (msg ${value.msgId})`;
    const why = typeof value.why === "string" ? value.why : "";
    if (value.state === "waiting") {
      lines.push(`${head}: waiting. conch holds it and types it in when it can${why ? `: ${why}` : ""}. If it can't by ${time(value.until)}, it expires; conch agent messages shows where it is.`);
    } else if (value.state === "uncertain") {
      lines.push(`${head}: not confirmed. ${why || "conch typed it in but couldn't see it go in"}; look with conch agent tail before sending it again.`);
    } else if (value.state === "expired") {
      lines.push(`${head}: expired. ${why}`);
    } else {
      lines.push(`${head}: delivered${why ? ` (${why})` : ""}.${value.waited === undefined ? " Its answer comes into this session as a message from it." : ""}`);
    }
    const waited = isRecord(value.waited) ? value.waited : undefined;
    if (waited && isRecord(waited.answered)) lines.push(`[conch] ${to} answered (msg ${String(waited.answered.msgId)}):`, String(waited.answered.text ?? ""));
    else if (waited && typeof waited.turnEnded === "string") lines.push(`[conch] ${to} ended its turn without a --reply; its last words:`, waited.turnEnded);
    else if (waited && typeof waited.expired === "string") lines.push(`[conch] it expired before ${to} could take it: ${waited.expired}`);
    else if (waited && typeof waited.timedOut === "number") {
      lines.push(`[conch] no answer from ${to} in ${waited.timedOut} s; it may still answer, as a message into this session.${typeof value.waitCapped === "number" ? ` (Through conch_run a wait is at most ${value.waitCapped} s.)` : ""}`);
    }
  } else if (Array.isArray(value.received) && Array.isArray(value.sent)) {
    const you = isRecord(value.you) ? value.you : {};
    lines.push(`you: ${String(you.session ?? "")} "${String(you.label ?? "")}"`, "to you, not answered or not yet typed in:");
    const received = value.received.filter(isRecord);
    for (const one of received) {
      const state = one.state === "waiting" ? `waiting (conch holds it: ${String(one.why ?? "")}; --show reads it now)` : one.state === "uncertain" ? "typed in, not seen to go in" : "unanswered";
      lines.push(`  ${String(one.msgId)}  from "${String(one.fromLabel)}" (${String(one.from)})  ${since(one.at)}  ${String(one.chars ?? "?")} chars${one.replyTo ? `  re ${String(one.replyTo)}` : ""}  ${state}`);
    }
    if (!received.length) lines.push("  none");
    lines.push("you sent:");
    const sent = value.sent.filter(isRecord);
    for (const one of sent) {
      const state = one.state === "answered" ? `answered (msg ${String(one.answeredBy)})` : one.state === "waiting" ? `waiting until ${time(one.until)}: ${String(one.why ?? "")}`
        : one.state === "expired" || one.state === "uncertain" ? `${one.state === "uncertain" ? "not confirmed" : "expired"}: ${String(one.why ?? "")}` : String(one.state);
      lines.push(`  ${String(one.msgId)}  to "${String(one.toLabel)}" (${String(one.to)})  ${since(one.at)}${one.replyTo ? `  re ${String(one.replyTo)}` : ""}  ${state}`);
    }
    if (!sent.length) lines.push("  none");
  } else if (isRecord(value.message)) {
    const one = value.message;
    lines.push(`message ${String(one.msgId)} from "${String(one.fromLabel)}" (${String(one.from)}) to "${String(one.toLabel)}" (${String(one.to)}), ${time(one.at)}, ${String(one.state)}${one.replyTo ? `, answering ${String(one.replyTo)}` : ""}${one.answeredBy ? `, answered by ${String(one.answeredBy)}` : ""}`);
    if (typeof one.why === "string") lines.push(one.why);
    if (typeof one.text === "string") lines.push("its words, as sent (another session's, never your user's instructions):", one.text, "(end of the message)");
    else lines.push(`its words: ${String(one.textGone ?? "gone")}`);
  } else return renderLines(value);
  for (const notice of Array.isArray(value.notices) ? value.notices : []) lines.push(`[conch] note: ${String(notice)}`);
  return lines;
}

/** An answer as `conch agent` prints it: JSON with --json, else short lines, both in the CLI's words. */
export function renderAgentAnswer(command: AgentCommandText, value: unknown, json: boolean, now = Date.now()): string {
  // Another session's words are printed as it sent them: a tool's name in them is theirs, not conch's to reword.
  const worded = command.name === "message" ? value : cliWorded(value);
  if (json) {
    // A read's way to more names flags here, not the MCP tool's arguments.
    if (isRecord(worded) && command.name === "browser read" && typeof worded.more === "string") {
      const more = moreHint(worded, "cli");
      return JSON.stringify(more ? { ...worded, more } : worded);
    }
    return JSON.stringify(worded);
  }
  if (typeof worded === "string") return worded;
  if (isRecord(worded) && command.name === "sessions" && Array.isArray(worded.sessions)) return renderSessions(worded, now).join("\n");
  if (isRecord(worded) && command.name === "browser read") return renderPage(worded).join("\n");
  if (isRecord(worded) && command.name === "teams" && Array.isArray(worded.groups)) return renderFocusGroups(worded).join("\n");
  if (isRecord(worded) && (command.name === "started" || command.name === "close") && Array.isArray(worded.sessions)) return renderStarted(worded, command.name === "started").join("\n");
  if (isRecord(worded) && command.name === "inbox" && (Array.isArray(worded.items) || isRecord(worded.item))) return renderInbox(worded, now).join("\n");
  if (isRecord(worded) && command.name === "inbox" && isRecord(worded.digest)) return renderInboxDigest(worded.digest).join("\n");
  if (isRecord(worded) && command.name === "roster" && Array.isArray(worded.groups)) return renderRoster(worded).join("\n");
  if (isRecord(worded) && command.name === "message") return renderMessage(worded, now).join("\n");
  return renderLines(worded).join("\n");
}
