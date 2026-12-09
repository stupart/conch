import { claudeInputBoxText } from "./claude-input-box.ts";

/**
 * What an agent shows when its account runs out, word for word, in one place (2026-11-12: the user reported that the
 * account didn't switch because a message in the terminal held it). Claude Code may reword any of it;
 * test/claude-limit-menu.test.ts holds the screens these are read from, so a change shows up there first.
 *
 * Claude Code 2.1.322's usage-limit menu (`rate_limit_options_menu`), read from its bundle, as it stopped every Default
 * session on 2026-11-12:
 *
 *     ❯ 1. Stop and wait for limit to reset
 *       2. Wait here, then continue automatically at <reset time>
 *       3. Add funds to continue with usage credits
 *
 * Its rows change with the plan and the account (an "Upgrade your plan", an "Ask your admin for more usage", the stop
 * row first or last), so the stop row is found by its words, never by its number.
 */
export const CLAUDE_LIMIT_STOP = "Stop and wait for limit to reset";

/**
 * The menu's other rows, by how each starts. One of them beside the stop row is what tells the menu from a reply that
 * merely mentions it. conch never chooses any of these: waiting on the account that ran out, or paying, is yours.
 */
export const CLAUDE_LIMIT_OTHER_ROWS = [
  "Wait here, then continue automatically",
  "Add funds to continue with",
  "Switch to usage credits",
  "Ask your admin for more usage",
  "Upgrade your plan",
  "Don’t continue automatically",
] as const;

/** The line above the menu, and the synthetic reply in the transcript: "You've hit your weekly limit · resets …". */
export const CLAUDE_LIMIT_LINE = /You['’]ve (?:hit|reached) your ([^·\n.]{1,40}?) limit\b/;

/**
 * What Claude Code puts in the prompt when "Stop and wait" closes the menu on a session it had armed to carry on by
 * itself (2.1.322 `prefillRateLimitAutoContinue`). It is Claude Code's own placeholder, replaced by whatever is typed
 * next (`consumeRateLimitAutoContinuePrefill`), so a prompt holding only this counts as empty.
 */
export const CLAUDE_LIMIT_PREFILL = "continue";

/** Codex's status line when a /goal stops on the account's usage (codex-cli 0.167.1). Codex's limits are its own. */
export const CODEX_GOAL_LIMIT = "Goal hit usage limits (/goal resume)";

export interface LimitMenuRow {
  number: number;
  label: string;
  highlighted: boolean;
}

export interface ClaudeLimitMenu {
  rows: LimitMenuRow[];
  /** Index into `rows` of "Stop and wait for limit to reset". */
  stop: number;
  /** Index into `rows` of the highlighted row. */
  highlighted: number;
  /** "weekly", "session", "Fable": what ran out, when the screen says. */
  limit?: string;
}

const ROW = /^\s*(❯)?\s*(\d{1,2})\.\s+(\S.*?)\s*$/;

function row(line: string | undefined): LimitMenuRow | undefined {
  const match = line === undefined ? null : ROW.exec(line);
  return match ? { number: Number(match[2]), label: match[3]!, highlighted: match[1] !== undefined } : undefined;
}

/**
 * Claude Code's usage-limit menu, when it is what the screen is asking: numbered rows 1…n in one block, exactly one
 * highlighted, the stop row and at least one other of the menu's own rows among them, and no input box under them (a
 * reply quoting the menu sits above the prompt; the menu takes the prompt's place, as every Claude Code picker does).
 * Null for anything else, which is left alone.
 */
export function readClaudeLimitMenu(screen: string): ClaudeLimitMenu | null {
  const lines = screen.split("\n");
  let stopAt = -1;
  for (let index = lines.length - 1; index >= 0 && stopAt < 0; index -= 1) {
    if (row(lines[index])?.label.startsWith(CLAUDE_LIMIT_STOP)) stopAt = index;
  }
  if (stopAt < 0) return null;
  let first = stopAt;
  while (row(lines[first - 1])) first -= 1;
  let last = stopAt;
  while (row(lines[last + 1])) last += 1;
  const rows = lines.slice(first, last + 1).map((line) => row(line)!);
  if (rows.some((one, index) => one.number !== index + 1)) return null;
  if (!rows.some((one) => CLAUDE_LIMIT_OTHER_ROWS.some((start) => one.label.startsWith(start)))) return null;
  const highlighted = rows.flatMap((one, index) => one.highlighted ? [index] : []);
  if (highlighted.length !== 1) return null;
  if (claudeInputBoxText(lines.slice(last + 1).join("\n")) !== null) return null;
  let limit: string | undefined;
  for (const line of lines.slice(0, first)) limit = CLAUDE_LIMIT_LINE.exec(line)?.[1]?.trim() ?? limit;
  return { rows, stop: stopAt - first, highlighted: highlighted[0]!, ...(limit ? { limit } : {}) };
}

/**
 * Claude Code's other way of stopping at a limit (2.1.33x, seen 2026-12-04 for the Fable limit): no menu, just the
 * turn ended with one line and the prompt back, empty. The lines, from two sessions' screens and transcripts that day:
 *
 *     You've hit your Fable limit · resets 6am (America/New_York)
 *     You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.
 *     You're out of usage credits. Run /usage-credits to keep using Fable 5.2 or /model to switch models.
 */
export const CLAUDE_LIMIT_PLAIN_LINES = [CLAUDE_LIMIT_LINE, /You['’]re out of usage credits\b/, /Run \/usage-credits to (?:continue|keep using)\b/] as const;

/** How far above the prompt the line may sit: the line, a hint or two, blank rows. A reply long since scrolled past isn't it. */
const PLAIN_LINE_ROWS = 12;

/**
 * The limit line a session stopped on with no menu: the prompt is shown, and one of Claude Code's limit lines is among
 * the last rows above it. Undefined for the menu (`readClaudeLimitMenu`), a screen with no prompt, or any other. The
 * screen alone can't tell a reply that quotes the line: the caller also needs the transcript to end at a limit.
 */
export function readClaudeLimitLine(screen: string): string | undefined {
  if (readClaudeLimitMenu(screen)) return undefined;
  const lines = screen.split("\n");
  let box = -1;
  for (let index = lines.length - 1; index > 0 && box < 0; index -= 1) {
    if (/^\s*❯/.test(lines[index]!) && /^\s*─{3,}/.test(lines[index - 1]!)) box = index - 1;
  }
  if (box < 0) return undefined;
  const above = lines.slice(0, box).filter((line) => line.trim() !== "").slice(-PLAIN_LINE_ROWS);
  for (let index = above.length - 1; index >= 0; index -= 1) {
    if (CLAUDE_LIMIT_PLAIN_LINES.some((pattern) => pattern.test(above[index]!))) return above[index]!.replace(/^[\s⎿│●⏺]+/u, "").trim().slice(0, 200);
  }
  return undefined;
}

/**
 * The one key that moves the menu toward "Stop and wait": Up or Down to reach it, then Enter, and Enter only once the
 * stop row has been highlighted on `stopLooks` looks running (two), so a Down that lands late can't turn it into
 * another row's Enter. Undefined: look again first. Never a number key, which would choose a row outright.
 */
export function limitMenuKey(menu: ClaudeLimitMenu, stopLooks: number): "Up" | "Down" | "Enter" | undefined {
  if (menu.highlighted > menu.stop) return "Up";
  if (menu.highlighted < menu.stop) return "Down";
  return stopLooks >= 2 ? "Enter" : undefined;
}

/**
 * Claude Code's question when the login a session runs on has moved to another account (2.1.339; 2026-12-08 the user
 * reported sessions stopped on it after Default's login moved). Read from the 2.1.339 bundle and a screen recording of
 * it that day: no numbers on its rows, the first highlighted, the start and logged-in accounts in a column 14 wide.
 *
 *     This session belongs to another account
 *
 *     Started as    harbor@example.test
 *     Logged in as  quay@example.test
 *
 *     ❯ Exit Claude Code
 *       Change login
 *       Copy to quay@example.test and continue
 *       Continue, and don't ask again for harbor@example.test → quay@example.test
 *
 *     Enter to confirm · Esc to exit
 *
 * "Continue, and don't ask again" opens a second question before it takes (`CLAUDE_ACCOUNT_CONFIRM`). The recording
 * also shows the question asked again straight after it was answered that way, without that row: Claude Code doesn't
 * always offer it, so it is found by its words, never its place. "Copy to" leaves the conversation with the account
 * that started it and goes on in a copy.
 *
 * conch never answers it: with "Exit Claude Code" first, a key that lands a look late ends the session. It reads it so
 * that nothing it sends reaches a session showing it (`sendRefusal`).
 */
export const CLAUDE_ACCOUNT_HEADING = "This session belongs to another account";
/** The row that carries on as the account logged in, for good for that pair of accounts, by how it starts. */
export const CLAUDE_ACCOUNT_KEEP = "Continue, and don't ask again for";
/** The dialog's other rows, by how each starts: one of them beside the heading is what tells the dialog from a reply
 * that mentions it. */
export const CLAUDE_ACCOUNT_OTHER_ROWS = ["Exit Claude Code", "Change login", "Copy to "] as const;
/**
 * The question "Continue, and don't ask again" asks next, "Go Back" highlighted:
 *
 *     Continue this session as quay@example.test?
 *
 *     Continuing this conversation in a new account shares its history, including the files that Claude read, with that
 *     account. You won't be asked again about sessions started as harbor@example.test while you're logged in as
 *     quay@example.test.
 *
 *       Continue
 *     ❯ Go Back
 *
 *     Enter to confirm · Esc to cancel
 */
export const CLAUDE_ACCOUNT_CONFIRM = "Continue this session as";
export const CLAUDE_ACCOUNT_CONFIRM_ROWS = { proceed: "Continue", back: "Go Back" } as const;

export interface PickerRow {
  label: string;
  highlighted: boolean;
}

export interface ClaudeAccountDialog {
  /** The account the session was started on, and the one Default's login is on now, as the dialog names them. */
  startedAs: string;
  loggedInAs: string;
  rows: PickerRow[];
  highlighted: number;
  /** Index into `rows` of "Continue, and don't ask again for …"; absent when Claude Code doesn't offer it. */
  keep?: number;
}

export interface ClaudeAccountConfirm {
  /** "Continue this session as <account>?" */
  account: string;
  /** From its last sentence, when the screen holds it whole. */
  startedAs?: string;
  rows: PickerRow[];
  highlighted: number;
  /** Index into `rows` of "Continue". */
  proceed: number;
}

const ACCOUNT_LINE = (label: string) => new RegExp(`^\\s*${label}\\s+(\\S+@\\S+)\\s*$`);
const STARTED_AS = ACCOUNT_LINE("Started as");
const LOGGED_IN_AS = ACCOUNT_LINE("Logged in as");
const PICKER_ROW = /^\s*(❯)?\s*(?:(\d{1,2})\.\s+)?(\S.*?)\s*$/;

/**
 * The picker rows from `start`: the lines up to the next blank one, each `❯ Label` or `  Label` (numbered or not, as
 * long as all or none are, 1…n), exactly one highlighted, and no prompt under them: a picker takes the prompt's place.
 */
function pickerRows(lines: readonly string[], start: number): { rows: PickerRow[]; highlighted: number } | null {
  let first = start;
  while (first < lines.length && lines[first]!.trim() === "") first += 1;
  let end = first;
  while (end < lines.length && lines[end]!.trim() !== "") end += 1;
  const parsed = lines.slice(first, end).map((line) => PICKER_ROW.exec(line)!);
  if (!parsed.length) return null;
  const numbered = parsed.filter((match) => match[2] !== undefined);
  if (numbered.length && (numbered.length !== parsed.length || parsed.some((match, index) => Number(match[2]) !== index + 1))) return null;
  const rows = parsed.map((match) => ({ label: match[3]!, highlighted: match[1] !== undefined }));
  const highlighted = rows.flatMap((one, index) => one.highlighted ? [index] : []);
  if (highlighted.length !== 1) return null;
  if (claudeInputBoxText(lines.slice(end).join("\n")) !== null) return null;
  return { rows, highlighted: highlighted[0]! };
}

function lastLine(lines: readonly string[], test: (line: string) => boolean): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) if (test(lines[index]!)) return index;
  return -1;
}

const nextFilled = (lines: readonly string[], from: number): number => {
  let index = from;
  while (index < lines.length && lines[index]!.trim() === "") index += 1;
  return index;
};

/**
 * Claude Code's "This session belongs to another account", when it is what the screen is asking: the heading, then the
 * start and logged-in accounts, then its rows in one block with exactly one highlighted, one of them one of the dialog's
 * own, and no prompt under them (a reply quoting the dialog sits above the prompt). `keep` is the "Continue, and don't
 * ask again" row, found by its words. Null for anything else, which is left alone.
 */
export function readClaudeAccountDialog(screen: string): ClaudeAccountDialog | null {
  const lines = screen.split("\n");
  const heading = lastLine(lines, (line) => line.trim() === CLAUDE_ACCOUNT_HEADING);
  if (heading < 0) return null;
  const startedLine = nextFilled(lines, heading + 1);
  const startedAs = STARTED_AS.exec(lines[startedLine] ?? "")?.[1];
  const loggedInAs = LOGGED_IN_AS.exec(lines[startedLine + 1] ?? "")?.[1];
  if (!startedAs || !loggedInAs) return null;
  const picker = pickerRows(lines, startedLine + 2);
  if (!picker) return null;
  if (!picker.rows.some((one) => CLAUDE_ACCOUNT_OTHER_ROWS.some((start) => one.label.startsWith(start)))) return null;
  const keep = picker.rows.findIndex((one) => one.label.replaceAll("’", "'").startsWith(CLAUDE_ACCOUNT_KEEP));
  return { startedAs, loggedInAs, ...picker, ...(keep >= 0 ? { keep } : {}) };
}

/** The question "Continue, and don't ask again" opens: its heading, its two rows, one highlighted, and no prompt under. */
export function readClaudeAccountConfirm(screen: string): ClaudeAccountConfirm | null {
  const lines = screen.split("\n");
  const heading = lastLine(lines, (line) => line.trim().startsWith(`${CLAUDE_ACCOUNT_CONFIRM} `));
  const account = heading < 0 ? undefined : new RegExp(`^${CLAUDE_ACCOUNT_CONFIRM} (\\S+@\\S+)\\?$`).exec(lines[heading]!.trim())?.[1];
  if (!account) return null;
  // The question's sentences, then its rows: the rows are the block whose every line is one of the two.
  const labels: readonly string[] = Object.values(CLAUDE_ACCOUNT_CONFIRM_ROWS);
  let start = nextFilled(lines, heading + 1);
  const body: string[] = [];
  while (start < lines.length && !labels.includes(PICKER_ROW.exec(lines[start]!)?.[3] ?? "")) {
    body.push(lines[start]!.trim());
    start += 1;
  }
  const picker = pickerRows(lines, start);
  if (!picker || picker.rows.length !== 2 || !labels.every((label) => picker.rows.some((one) => one.label === label))) return null;
  const said = body.join(" ").replace(/\s+/g, " ");
  const startedAs = /sessions started as (\S+@\S+) while you['’]re logged in as/.exec(said)?.[1];
  return {
    account, ...(startedAs ? { startedAs } : {}), ...picker,
    proceed: picker.rows.findIndex((one) => one.label === CLAUDE_ACCOUNT_CONFIRM_ROWS.proceed),
  };
}

/** The headings of the account question and of the two it asks after a row is chosen ("Copy to" asks the second). */
const ACCOUNT_QUESTION_HEADINGS = [
  new RegExp(`^${CLAUDE_ACCOUNT_HEADING}$`), new RegExp(`^${CLAUDE_ACCOUNT_CONFIRM} \\S+\\?$`), /^Copy this session to \S+\?$/,
];

/**
 * One of the account question's screens is up: its heading, with no prompt under it (a reply quoting it sits above the
 * prompt). True even when the rest of it can't be read.
 */
export function claudeAccountQuestionShown(screen: string): boolean {
  const lines = screen.split("\n");
  const heading = lastLine(lines, (line) => ACCOUNT_QUESTION_HEADINGS.some((one) => one.test(line.trim())));
  return heading >= 0 && claudeInputBoxText(lines.slice(heading).join("\n")) === null;
}

/** Why conch sends nothing into a session now (`sendRefusal`); also a delivery's failure reason. */
export type SendRefusal = "session-account-question" | "session-screen-unreadable";

/**
 * The one check before conch sends a key or a word into a session, on its screen read just before (inject.ts, and the
 * trust prompt's answerers, which read it themselves): nothing while the account question is up, whose first row,
 * highlighted, is "Exit Claude Code" and whose Escape exits too; and no bare Return, Enter or Escape (`bareKey`) into a
 * screen that couldn't be read at all. Claude Code's registry status is no help here: nothing says it reads "waiting"
 * while the question is up.
 */
export function sendRefusal(screen: string | null, bareKey: boolean): SendRefusal | undefined {
  if (screen === null) return bareKey ? "session-screen-unreadable" : undefined;
  return claudeAccountQuestionShown(screen) ? "session-account-question" : undefined;
}

/** Claude's prompt, ready for a message: shown, and empty but for Claude Code's own "continue". */
export function claudePromptReady(screen: string): "empty" | "holds words" | "not shown" {
  const box = claudeInputBoxText(screen);
  if (box === null) return "not shown";
  return box === "" || box === CLAUDE_LIMIT_PREFILL ? "empty" : "holds words";
}

/** A Codex screen whose /goal stopped on the account's usage limits. */
export function codexGoalLimited(screen: string): boolean {
  return screen.includes(CODEX_GOAL_LIMIT);
}
