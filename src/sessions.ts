import { pidAlive, readProcessIdentity, registryProcessAlive, type ProcessIdentity, type ProcessIdentityProbe } from "./process-identity.ts";
import { conchHome } from "./home.ts";
import { basename, dirname, join } from "node:path";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  migrateVoiceOverride,
  type VoiceOverrideOptions,
} from "./speak.ts";
import { adapterFor, agentAdapters } from "./agent-adapter.ts";
import {
  defaultIsPidAlive,
  readCodexSessions,
  type CodexSessionEntry,
  type CodexSessionRegistryOptions,
} from "./codex-sessions.ts";
import { readCodexThreads } from "./codex-threads.ts";
import { claudeTranscriptGuess, hasConversation, liveTranscriptPath, readClaudeTitles, readClaudeTitlesIfThere, readContinuedIn } from "./claude-title.ts";
import { parseWindowKey, processParentTableWith, windowKey, windowPidFromAncestry } from "./window-key.ts";
import { noteRegistryEntries } from "./transcript-paths.ts";
import { readKeptFile } from "./kept-file.ts";
import { HELP_SESSION_LABEL, helpSessionDir } from "./help-session.ts";

const LABELS_FILE = join(conchHome(), ".config/conch/labels.json");
const MAX_SESSION_LABEL_LENGTH = 40;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

export interface LabelOverrideOptions {
  /** Injectable so tests and alternate front-ends never need to touch the real home directory. */
  labelsPath?: string;
}

export interface RenameSessionLabelOptions extends LabelOverrideOptions, VoiceOverrideOptions {}
export interface SessionLookupOptions extends LabelOverrideOptions, CodexSessionRegistryOptions {}

/**
 * A live `claude attach <jobId>` process's pid, keyed by job id — from one
 * system-wide `ps`. 2.1.280's `claude attach` writes no registry entry, so a
 * job's window is findable no other way; see `attachedWindow`. Injectable so
 * tests never shell out.
 */
export interface AttachProbeOptions {
  attachedJobPids?: () => Promise<ReadonlyMap<string, number> | null>;
}

export interface RegistrySnapshotOptions extends CodexSessionRegistryOptions, AttachProbeOptions {
  /** Additional Claude account roots must not enumerate Codex again. */
  skipCodex?: boolean;
  /** Every process's parent pid; injectable so a test can hand in a fake tree. Defaults to one `ps`. */
  processParents?: () => Promise<ReadonlyMap<number, number> | null>;
  /** Whether a registry entry's process is alive, for dropping a dead one a live one shares an id with. Injectable so a
   * test's made-up pids don't depend on what the Mac happens to be running; defaults to asking the system. */
  isPidAlive?: (pid: number) => boolean;
  /** The process holding a pid now, to tell an entry's own from a reused number (`registryProcessAlive`). Defaults to
   * the kernel's answer, and to none when `isPidAlive` is a test's: made-up pids come with made-up start times. */
  processIdentity?: ProcessIdentityProbe;
}

export interface SessionInfo {
  claudeAccountId?: string;
  /**
   * The sign-in this session runs on, in the Default profile (claude-session-sign-ins.ts), as its hook said; its label is
   * then `accountLabel`. A restart, fork or recovery relaunches with it.
   */
  claudeSignInId?: string;
  codexAccountId?: string;
  codexHome?: string;
  /** Message delivery can exist independently of a terminal. */
  messageRoute?: "codex-app";
  claudeConfigDir?: string;
  accountLabel?: string;
  /**
   * What conch addresses this by — the agent's session id, unless that id is
   * shared by two live windows, in which case it names the window. See
   * `window-key.ts`.
   */
  sessionId: string;
  /** The agent's own id, for resuming the session or asking if it is alive. */
  agentSessionId?: string;
  /** When this window started — the tie-break when one id has two of them. */
  startedAt?: number;
  /**
   * This window's bridge session (`session_<s>`, Claude Code 2.1.266). The
   * transcript's `bridge-session` records carry `cse_<s>`, which is how a
   * window of a shared transcript is matched to its own branch (A8).
   */
  bridgeSessionId?: string;
  /** Session implementation; absent on legacy Claude registry projections. */
  backend?: "claude" | "codex";
  /**
   * Present on a subagent row: the session it runs inside (C4). Such a row
   * never comes from the registry — Claude Code writes no entry for a
   * subagent — so nothing can wake, inject into or announce for it; it is
   * shown nested under its parent, and its transcript can be read.
   */
  parentSessionId?: string;
  /**
   * On a subagent row: when its agent stopped to wait on background work of its own (a push, a gate), epoch-ms.
   * Claude Code still counts it running, and so does conch; its row says what it is waiting on instead of its last
   * words (`liveBackgroundAgents`).
   */
  waitingOnOwnWorkSince?: number;
  /**
   * Present when another live session's process is an ancestor of this one's
   * (C15): a `codex` that Claude Code's Bash tool started, or a `claude` that
   * Codex's shell did. Read from the process tree and the registries' pids —
   * never from labels or timing. Unlike `parentSessionId` this row is a full
   * session: it has its own pid, is announced, and can be typed into.
   */
  startedBySessionId?: string;
  name?: string;
  /**
   * Who chose `name`. Claude Code 2.1.25x+ writes a registry name at start
   * whether or not anyone typed one: `"derived"` is its own cwd-slug-plus-hex
   * (`morrow-e9`), `"user"` is a /rename. Absent on older versions, where a
   * registry name only ever came from a person — so absent reads as "user".
   */
  nameSource?: "user" | "derived";
  cwd?: string;
  /** The folder(s) the agent said it actually works in (`conch_working_folders`), when not `cwd`. */
  workDirs?: string[];
  pid?: number;
  /**
   * When Claude Code says `pid` started (`procStart`, UTC `ps -o lstart=`): with the pid, which process it is. An entry
   * that outlived its process can name a pid another process holds now (`registryProcessAlive`). A Claude row's own
   * process only; not a background job's, whose `pid` is the window attached to it.
   */
  procStart?: string;
  /** Daemon-captured process binding; never inferred from PID liveness alone. */
  processIdentity?: ProcessIdentity;
  /** Claude Code's own live state: "busy" | "idle" | "shell" | "waiting" (authoritative for working-vs-waiting; see `registryToPanel`). */
  status?: string;
  /** epoch-ms the status was last set — compared against a latched panel state to pick the newer truth. */
  statusUpdatedAt?: number;
  /** "interactive" for a human-driven TUI; other kinds (headless/sdk) can't be talked to. */
  kind?: string;
  /** "cli" for a real terminal session; "sdk-cli" etc. are headless routines. */
  entrypoint?: string;
  /**
   * The session's own transcript, when it carries one.
   *
   * Claude sessions are found by id under the projects directory, so this stays
   * empty for them. A Codex thread cannot be: its rollout lives at a path only
   * Codex's database knows, and dropping it here meant every Codex row reached
   * the apps with no transcript at all — no conversation, no reply, nothing to
   * read.
   */
  transcriptPath?: string;
  /**
   * Why nothing can type into or raise this row, when nothing can (Codex): the
   * thread is closed — no process holds its writer lock — or its holder is an
   * app-server with no terminal. The pid is 0 either way; this says which, so
   * neither is reported as a pid conch failed to find.
   */
  noTerminal?: string;
  /**
   * A Claude Code background job's short id (`claude attach <jobId>`). Present
   * on a `bg` row: it is what `claude stop` and "Open in Terminal" name.
   */
  jobId?: string;
  /**
   * The agent's own process when `pid` routes somewhere else: a background
   * job's `pid` is the window attached to it, and this is the job itself.
   * Only the process tree needs it (C15).
   */
  agentPid?: number;
  /**
   * A background job Claude Code stopped while it waits on you (parked-jobs.ts):
   * no process and no registry entry, only its job record, which says since
   * when (epoch ms) and what it is asking (`needs`). Its row is the one its
   * live row will be once it is attached. Not `parkedJobId`, which is a live
   * window parked on a job.
   */
  parked?: { since: number; needs?: string };
}

/**
 * A session a voice loop can actually engage — a top-level CLI conversation.
 * Excludes headless/sdk-cli routines (e.g. a nightly cron job) that would otherwise
 * get announced + open the mic. Conservative: a session is only dropped when we can
 * positively identify it as non-interactive, so older registries (missing the fields)
 * still pass.
 *
 * `bg` passes: it is a conversation Claude Code moved out of its window to keep
 * running in the background — the same two kinds Claude Code itself counts as
 * live sessions. Dropping it froze the row on the moment it moved and left its
 * MCP calls with no caller. Its terminal is the window attached to it; see
 * `attachedWindow`.
 */
export function isEngageable(info: Pick<SessionInfo, "kind" | "entrypoint">): boolean {
  if (info.kind && info.kind !== "interactive" && info.kind !== "bg") return false;
  if (info.entrypoint && info.entrypoint !== "cli") return false;
  return true;
}

/**
 * Why a background Claude Code session's row has no terminal: no live window
 * is attached to it. The row carries pid 0, the way a Codex row with no
 * terminal does, so every existing "no routable pid" refusal applies; its
 * `jobId` is what "Open in Terminal" attaches.
 */
export const BG_NO_TERMINAL = "running in the background, not open in a terminal";

/** `claude attach <jobId>` as `ps -Ao pid=,args=` shows it: bare or path-prefixed, with room for flags in between. */
const ATTACH_ARGS = /(?:^|\/)claude(?:\s+\S+)*?\s+attach\s+([A-Za-z0-9][A-Za-z0-9_-]{0,63})\b/;

/** The job a `claude attach <jobId>` command line views; undefined for any other command. */
export function attachedJobId(args: string): string | undefined {
  return ATTACH_ARGS.exec(args)?.[1];
}

/**
 * jobId -> pid of a live `claude attach <jobId>` process, parsed from one
 * `ps -Ao pid=,args=`. Exported so the parser is unit-testable without a real
 * process; `defaultAttachedJobPids` is the only real caller.
 */
export function parseAttachedJobPids(psOutput: string): Map<string, number> {
  const byJob = new Map<string, number>();
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const attach = ATTACH_ARGS.exec(match[2]!);
    if (!attach) continue;
    const pid = Number(match[1]);
    const jobId = attach[1]!;
    // ponytail: pid as the tie-break for two attaches of one job (pids climb
    // monotonically outside wraparound); a real start-time compare would need
    // a process-identity probe this hot path doesn't otherwise make — upgrade
    // if double-attach turns out to happen in practice.
    const current = byJob.get(jobId);
    if (current === undefined || pid > current) byJob.set(jobId, pid);
  }
  return byJob;
}

/** One system-wide `ps`; null only when it cannot be read, matching `processParentTable`'s convention. */
async function defaultAttachedJobPids(): Promise<ReadonlyMap<string, number> | null> {
  try {
    const proc = Bun.spawn(["ps", "-Ao", "pid=,args="], { stdout: "pipe", stderr: "ignore" });
    const text = await new Response(proc.stdout).text();
    return await proc.exited === 0 ? parseAttachedJobPids(text) : null;
  } catch {
    return null;
  }
}

/**
 * The terminal window attached to a background job, if one is live.
 *
 * Claude Code 2.1.266 runs a background job under its own daemon (`claude
 * daemon run` → `claude --bg-pty-host` → the job), in a hidden pty. A window
 * attached to the job is a viewer: what is typed there is forwarded to the
 * job. conch's inject log proves it — text typed into window 61637 arrived in
 * job 5e5e5e13's transcript, same length, seconds later. So the window is the
 * route for everything conch types, stops, reveals or renames. The job's own
 * pid is not: its pty is hidden, and its ancestry runs through the daemon.
 *
 * Nothing documents which terminal is attached. The window's registry entry
 * carries `parkedJobId` naming the job, which is how Claude Code's own session
 * list pairs them (and it clears the field when the window takes its own
 * conversation back), so that is the signal — undocumented, read defensively,
 * and only trusted when `genuinelyParked` backs it up (below). Several windows
 * on one job (a second `claude attach`): the most recently started live one,
 * the terminal a person most likely has in front of them.
 *
 * A second source, checked only when no registry window answers: a live
 * `claude attach <jobId>` process. 2.1.280 writes NO registry entry for one —
 * ground truth (2026-09-23): job 5e5e5e13 was open in a visible Terminal tab
 * (pid 10231, ttys014, `claude attach 5e5e5e13`) with no window naming it
 * anywhere in the registry, so conch reported "running in the background, not
 * open in a terminal" for a job someone was actively looking at. This is the
 * only place that pid is findable — never `job.pid` itself; see the comment
 * on `pid:` in `toInfo` below for why.
 */
async function attachedWindow(
  claudeDir: string,
  job: any,
  entries: readonly any[],
  attachPids: () => Promise<ReadonlyMap<string, number> | null>,
): Promise<any> {
  if (job?.kind !== "bg" || typeof job.jobId !== "string" || !job.jobId) return undefined;
  let window: any;
  for (const entry of entries) {
    if (entry?.kind !== "interactive" || entry.parkedJobId !== job.jobId) continue;
    if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0 || !defaultIsPidAlive(entry.pid)) continue;
    if (!genuinelyParked(claudeDir, entry, job)) continue;
    window = newer(window, entry);
  }
  if (window) return window;
  const pid = (await attachPids())?.get(job.jobId);
  return pid && defaultIsPidAlive(pid) ? { pid } : undefined;
}

/**
 * Does the window's OWN transcript back up its `parkedJobId` — the one piece
 * of evidence beyond the bare field.
 *
 * Claude Code 2.1.280's daemon pre-spawns idle "bg-spare" job slots per
 * project directory (the registry's `spare: true`) and can leave a live
 * window's `parkedJobId` pointing at one it never backgrounded anything into.
 * Ground truth (2026-09-23): window 94777 kept running `claude --resume
 * 5e5e5e10` — 3,632 real lines, actively growing — the whole time its
 * `parkedJobId` named job 5e5e5e11, whose entire transcript was the two
 * metadata records (`ai-title`, `agent-name`) Claude Code wrote when the spare
 * got auto-named; never a `user` or `assistant` record, and no
 * `bridge-session` or other link to 5e5e5e10 either. Trusting the field alone
 * hid the real 3,632-line conversation behind that empty job's row — this
 * row's id really was 5e5e5e10 earlier the same day, before the daemon parked
 * it. Fixing this un-hides it: the window was simply never moved.
 *
 * A genuine background move leaves the SAME mark `movedToLiveSession` already
 * requires elsewhere: the window's own transcript ends in `continued-in`
 * naming the successor, with nothing written since (`readContinuedIn`,
 * 2.1.266). When the window's transcript cannot be read at all — a fresh
 * `claude attach` parked before it ever had a conversation of its own, the
 * existing "several windows on one job" case — there is nothing to disprove
 * the field with, so it is still trusted; only a transcript that actively
 * contradicts it withdraws that trust.
 */
function genuinelyParked(claudeDir: string, window: any, job: any): boolean {
  // The same decoy an hour later (2026-09-23): 5e5e5e11 took the about page
  // conversation over — 33 user and 62 assistant records, typed into from
  // window 94777 — and 2.1.280 wrote no `continued-in` into the window's
  // transcript for it. The window was that job's viewer, while conch showed it
  // as a stale row of its own and the live job as having no terminal. The
  // decoy was only ever an EMPTY job, so a job holding a conversation is
  // trusted as it stands.
  // ponytail: a window pointing at some other job that has a conversation of
  // its own would pass too; unobserved — compare the two transcripts' last
  // activity if it ever turns up.
  if (!unusedBackgroundJob(claudeDir, job)) return true;
  const path = liveTranscriptPath(claudeDir, window?.cwd, window?.sessionId);
  return !path || readContinuedIn(path) === job.sessionId;
}

/**
 * The background job a window is parked on, if its registry entry is there
 * AND the window's own transcript backs it up (`genuinelyParked`). A hook or
 * MCP call from that window names the window's own stale id; the job holds
 * the conversation now — but only when the move is real.
 */
function parkedJob(claudeDir: string, window: any, entries: readonly any[]): any {
  if (window?.kind !== "interactive" || typeof window.parkedJobId !== "string" || !window.parkedJobId) {
    return undefined;
  }
  const job = entries.find((entry) => entry?.kind === "bg" && entry.jobId === window.parkedJobId);
  return job && genuinelyParked(claudeDir, window, job) ? job : undefined;
}

/**
 * Look up a live session in Claude Code's registry (~/.claude/sessions/<pid>.json).
 * Gives us the /rename-able session name and the CLI pid for pane targeting.
 */
export async function findSession(
  claudeDir: string,
  sessionId: string,
  options: AttachProbeOptions = {},
): Promise<SessionInfo | null> {
  const wanted = parseWindowKey(sessionId);
  const all = await registryEntries(join(claudeDir, "sessions"));
  let match: any;
  for (const entry of all) {
    if (entry.sessionId !== wanted.sessionId) continue;
    // A key naming a window asks for that window, and only that one.
    if (wanted.pid !== undefined && entry.pid !== wanted.pid) continue;
    match = newer(match, entry);
  }
  // A window parked on a job answers for the job.
  match = parkedJob(claudeDir, match, all) ?? match;
  return match ? currentName(await toInfo(claudeDir, match, undefined, all, options.attachedJobPids), claudeDir) : null;
}

/**
 * The conversation a Claude Code process holds now, read from its own registry file (`sessions/<pid>.json`)
 * in whichever account's folder has one. Claude Code names the file after the process and rewrites its
 * `sessionId` when the process starts a new conversation, so this is where a send learns that the terminal
 * it typed into is running a conversation other than the one it addressed. Read now, never from the last
 * snapshot: the change happens as the words go in. `parkedJobId` says the id is the window's own from
 * before it parked on a job, not the conversation it shows.
 */
export async function processConversation(
  claudeDirs: readonly string[],
  pid: number,
): Promise<{ sessionId: string; parkedJobId?: string } | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  for (const dir of claudeDirs) {
    let entry: any;
    try {
      entry = await Bun.file(join(dir, "sessions", `${pid}.json`)).json();
    } catch {
      continue; // no file in this account, or one mid-write: the next look reads it again
    }
    if (entry?.pid !== pid || typeof entry.sessionId !== "string" || !entry.sessionId) continue;
    return {
      sessionId: entry.sessionId,
      ...(typeof entry.parkedJobId === "string" && entry.parkedJobId ? { parkedJobId: entry.parkedJobId } : {}),
    };
  }
  return undefined;
}

/**
 * The background job's row, when an address names a window parked on it.
 *
 * A process that started before conch knew about background jobs — a hook, a
 * conch MCP server, the window's own children — still names the window's
 * stale session id, or only its pid. conch hides that window, so the id is no
 * row, and a review sent to it landed nowhere (`da29d3fa`, pid 61637, while
 * the conch row was job `5e5e5e13`). An id the registry knows decides alone;
 * the pid is asked only when no entry has that id. Anything else: null.
 */
export async function parkedWindowJob(
  claudeDir: string,
  sessionId: string,
  pid?: number,
  options: AttachProbeOptions = {},
): Promise<SessionInfo | null> {
  const wanted = parseWindowKey(sessionId);
  if (!wanted.sessionId) return null;
  const all = await registryEntries(join(claudeDir, "sessions"));
  const named = all.filter((entry) => entry.sessionId === wanted.sessionId
    && (wanted.pid === undefined || entry.pid === wanted.pid));
  const windows = named.length > 0
    ? named
    : pid && pid > 0 ? all.filter((entry) => entry.pid === pid) : [];
  for (const window of windows) {
    const job = parkedJob(claudeDir, window, all);
    if (job) return currentName(await toInfo(claudeDir, job, undefined, all, options.attachedJobPids), claudeDir);
  }
  return null;
}

/**
 * Re-address a socket message whose `sessionId` names a parked window (or
 * whose pid does) to the job's row. `isRow` short-circuits the registry read
 * for an address that is already a row, which is nearly every message.
 */
export async function addressParkedWindow(
  claudeDir: string,
  value: unknown,
  isRow: (sessionId: string) => boolean,
): Promise<unknown> {
  if (typeof value !== "object" || value === null) return value;
  const { sessionId, pid } = value as { sessionId?: unknown; pid?: unknown };
  if (typeof sessionId !== "string" || !sessionId || isRow(sessionId)) return value;
  const job = await parkedWindowJob(claudeDir, sessionId, typeof pid === "number" ? pid : undefined);
  return job ? { ...value, sessionId: job.sessionId } : value;
}

/** Every readable registry entry. */
async function registryEntries(dir: string): Promise<any[]> {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const entries: any[] = [];
  for (const f of files) {
    try {
      const entry = await Bun.file(join(dir, f)).json();
      if (entry && typeof entry === "object") entries.push(entry);
    } catch {
      // stale or mid-write registry file; skip
    }
  }
  return entries;
}

/**
 * The window a hook came from, not just the session it names.
 *
 * Claude Code tells a hook its `session_id` and nothing about which window ran
 * it, so with two windows on one id conch was attributing every turn to
 * whichever entry it happened to read first — the wrong terminal half the time,
 * for speech, status and the reply that follows. The process tree knows: the
 * hook is a descendant of its own window.
 */
export async function findHookWindow(
  claudeDir: string,
  agentSessionId: string,
  options: AttachProbeOptions = {},
): Promise<SessionInfo | null> {
  if (!agentSessionId) return null;
  const all = await registryEntries(join(claudeDir, "sessions"));
  const entries = all.filter((entry) => entry.sessionId === agentSessionId);
  if (entries.length === 0) return null;
  if (entries.length === 1) {
    // A window parked on a job speaks for the job's row, not its stale id.
    const entry = parkedJob(claudeDir, entries[0], all) ?? entries[0];
    return currentName(await toInfo(claudeDir, entry, undefined, all, options.attachedJobPids), claudeDir);
  }

  const pids = new Set<number>(
    entries.map((e) => e.pid).filter((pid): pid is number => Number.isInteger(pid)),
  );
  const pid = await windowPidFromAncestry(pids);
  // Ancestry can come back empty (a `ps` that failed, a hook re-parented). The
  // newest window is then the same guess as before, and no worse.
  const chosen = entries.find((e) => e.pid === pid) ?? entries.reduce(newer, undefined);
  return {
    ...(await toInfo(claudeDir, chosen, undefined, all, options.attachedJobPids)),
    sessionId: windowKey(agentSessionId, chosen.pid, true),
    agentSessionId,
  };
}

/**
 * One id, two windows — and both of them are real.
 *
 * `claude --resume <id>` in a second terminal keeps the id, so the registry can
 * describe two live processes that share one. conch briefly collapsed them,
 * reasoning that one transcript meant one session. The user reported using both
 * in Claude Code's TUI, both open and diverged from each other with no
 * problems. He was right, and the transcript proves it — the same file carries
 * records from ~/morrow-site and ~/morrow-swap, on separate branches, minutes
 * apart. Claude Code chains messages by parentUuid, so two windows write one
 * file and neither sees the other's work.
 *
 * So both stay listed. This picks a target only where something must resolve an
 * ambiguous id to ONE process, and it picks the newest so the answer is at
 * least stable — the directory order it replaced was an APFS hash.
 */
function newer(current: any, candidate: any): any {
  if (!current) return candidate;
  return startedAt(candidate) >= startedAt(current) ? candidate : current;
}

function startedAt(entry: any): number {
  return typeof entry?.startedAt === "number" ? entry.startedAt : 0;
}

/**
 * The registry's `name` is a snapshot of the title taken when the process
 * started, and nothing refreshes it, so a session renamed today keeps
 * yesterday's name until it restarts. The transcript's own `custom-title` is
 * the current answer, and the one `/resume` shows.
 *
 * Only for a session with ONE window, though. Two windows sharing an id each
 * hold their own name, and the transcript keeps just the last one written — so
 * refreshing from it there would rename both to whatever one window is called,
 * which is exactly how `morrow site` briefly became a second `morrow-prime`.
 *
 * A generated title never displaces a registry name: the name a person typed
 * outranks the one a model wrote, whichever is more recent.
 */
export function currentName(info: SessionInfo, claudeDir: string): SessionInfo {
  // The guessed path unchecked: a transcript that isn't there leaves the name as it was, as an unfound one did.
  const guess = info.transcriptPath ? undefined : claudeTranscriptGuess(claudeDir, info.cwd, info.sessionId);
  const titles = info.transcriptPath ? readClaudeTitles(info.transcriptPath) : guess ? readClaudeTitlesIfThere(guess) : null;
  if (!titles) return info;
  // A registry name Claude Code DERIVED is a fallback, not a choice. It used to
  // outrank the generated title — correct when a registry name could only come
  // from a person, wrong once Claude Code started writing `morrow-e9` at startup
  // for every session: the slug masked real titles, and where none existed it
  // beat the plain directory name. The user reported the Mac app's session names
  // looked a little wrong. A typed name still wins over a generated title, as
  // before.
  const typed = info.nameSource === "derived" ? undefined : info.name;
  const name = titles.custom ?? typed ?? titles.generated;
  // `undefined` here is deliberate: sessionLabel then falls to the directory,
  // which says where the work is; `morrow-e9` says the same with noise attached.
  return name === info.name ? info : { ...info, name };
}

/**
 * Project a raw registry JSON entry onto SessionInfo (keeps the fields conch
 * actually uses). `entries` is the rest of the registry, where a background
 * job finds the window attached to it. `attachPids` is only ever awaited for
 * a `bg` entry with no registry-based window (see `attachedWindow`).
 */
async function toInfo(
  claudeDir: string,
  entry: any,
  backend?: SessionInfo["backend"],
  entries: readonly any[] = [],
  attachPids: () => Promise<ReadonlyMap<string, number> | null> = defaultAttachedJobPids,
): Promise<SessionInfo> {
  const background = !backend && entry.kind === "bg";
  // Only the route comes from the window. Id, status, name and startedAt stay
  // the job's: the window's entry froze the moment it parked.
  const window = background ? await attachedWindow(claudeDir, entry, entries, attachPids) : undefined;
  return {
    sessionId: entry.sessionId,
    ...(backend ? { backend } : {}),
    name: entry.name,
    ...(entry.nameSource === "user" || entry.nameSource === "derived"
      ? { nameSource: entry.nameSource }
      : {}),
    cwd: entry.cwd,
    ...(typeof entry.startedAt === "number" ? { startedAt: entry.startedAt } : {}),
    // Null while the window's job is parked elsewhere; absent before 2.1.26x.
    ...(typeof entry.bridgeSessionId === "string" && entry.bridgeSessionId
      ? { bridgeSessionId: entry.bridgeSessionId }
      : {}),
    // NEVER `entry.pid` here for a background row, even though that looks like
    // the obvious fix when this reads 0: a `bg` job's own registry pid sits on
    // a hidden daemon pty (`claude --bg-pty-host`), not a Terminal tab, so
    // typing into it types into a pty nobody can see. Measured 2026-09-23: job
    // 5e5e5e13's own pid (9939) was on ttys008 (not a Terminal tab at all);
    // the real, visible tab (ttys014) belonged to a `claude attach` process
    // instead — that's `window` above, from the registry or from
    // `attachedWindow`'s `ps` fallback, never the job's own `entry.pid`.
    pid: background ? window?.pid ?? 0 : entry.pid,
    ...(!backend && !background && typeof entry.procStart === "string" ? { procStart: entry.procStart } : {}),
    ...(background && typeof entry.jobId === "string" && entry.jobId ? { jobId: entry.jobId } : {}),
    ...(background && Number.isSafeInteger(entry.pid) ? { agentPid: entry.pid } : {}),
    // A window parked on a job stopped writing its status the moment it parked,
    // usually mid-turn, so a frozen `busy` read as working forever once the job
    // was gone and the window became its own row again. Its conversation is not
    // running there: idle at the freeze time, so a pre-park "working" latch
    // loses, and a newer latch shows until `LATCH_GRACE_MS` and then yields to
    // it, like any latch Claude's registry disagrees with.
    status: !backend && entry.kind === "interactive" && typeof entry.parkedJobId === "string" && entry.parkedJobId
      ? "idle"
      : entry.status,
    statusUpdatedAt: typeof entry.statusUpdatedAt === "number"
      ? entry.statusUpdatedAt
      : backend === "codex" && typeof entry.updatedAt === "number"
        ? entry.updatedAt
        : undefined,
    ...(backend === "codex" && entry.messageRoute === "codex-app" && typeof entry.codexHome === "string"
      ? { messageRoute: "codex-app" as const, codexHome: entry.codexHome } : {}),
    kind: entry.kind,
    entrypoint: entry.entrypoint,
    ...(typeof entry.transcriptPath === "string" && entry.transcriptPath
      ? { transcriptPath: entry.transcriptPath }
      : {}),
    ...(typeof entry.noTerminal === "string" && entry.noTerminal
      ? { noTerminal: entry.noTerminal }
      : background && !window
        ? { noTerminal: BG_NO_TERMINAL }
        : {}),
  };
}

function labelOverridePath(options: LabelOverrideOptions): string {
  return options.labelsPath ?? join(process.env.CONCH_CONFIG_DIR ?? dirname(LABELS_FILE), "labels.json");
}

/** Canonical persisted form: printable, trimmed, non-empty, and dashboard-sized. */
export function normalizeSessionLabel(label: string): string {
  const printable = label.replace(CONTROL_CHARS, "").trim();
  const capped = Array.from(printable).slice(0, MAX_SESSION_LABEL_LENGTH).join("").trim();
  if (!capped) throw new Error("Session label cannot be empty");
  return capped;
}

/** Read conch-owned labels; Claude's frequently rewritten registry remains read-only. */
export function labelOverrides(options: LabelOverrideOptions = {}): Record<string, string> {
  // Read again only when the file moved (kept-file.ts): every row's label asks, on every render.
  return { ...readKeptFile(labelOverridePath(options), parseLabelOverrides, {}) };
}

function parseLabelOverrides(text: string): Record<string, string> {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const entries: Array<[string, string]> = [];
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (!sessionId || typeof value !== "string") continue;
    try {
      entries.push([sessionId, normalizeSessionLabel(value)]);
    } catch {}
  }
  return Object.fromEntries(entries);
}

function writeLabelOverrides(
  overrides: Readonly<Record<string, string>>,
  options: LabelOverrideOptions,
): void {
  writeOverrides(labelOverridePath(options), overrides);
}

/** One session-id-keyed JSON file under ~/.config/conch, replaced atomically. */
function writeOverrides(path: string, values: Readonly<Record<string, unknown>>): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(values, null, 2) + "\n", "utf8");
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {}
  }
}

/** Persist one session-id-keyed display label without modifying Claude's registry. */
export function setLabelOverride(
  sessionId: string,
  label: string,
  options: LabelOverrideOptions = {},
): string {
  const id = sessionId.trim();
  if (!id || id.replace(CONTROL_CHARS, "") !== id) {
    throw new Error("Session id cannot be empty or contain control characters");
  }
  const canonical = normalizeSessionLabel(label);
  const map = new Map(Object.entries(labelOverrides(options)));
  map.set(id, canonical);
  writeLabelOverrides(Object.fromEntries(map), options);
  return canonical;
}

/**
 * The one rename operation for UI/CLI callers: persist the canonical label and
 * carry its label-keyed voice pin along. If the voice write fails, restore the
 * previous label map so callers never report a half-completed rename.
 */
/**
 * `~/.config/conch/working-folders.json`: session id -> the folders its agent said it
 * works in. A session's `cwd` is where it STARTED, and the user's often work somewhere
 * else (he said it sometimes differs from the folder a session starts in); the file tree
 * and the sidebar's grouping follow these instead when they are set. Kept by conch
 * rather than in the project, like labels, so it survives the project moving.
 */
function workingFoldersPath(path?: string): string {
  return path ?? join(process.env.CONCH_CONFIG_DIR ?? dirname(LABELS_FILE), "working-folders.json");
}

export function workingFolderOverrides(path?: string): Record<string, string[]> {
  // Read again only when the file moved (kept-file.ts); copied, since rows carry the arrays.
  const kept = readKeptFile(workingFoldersPath(path), parseWorkingFolders, {});
  return Object.fromEntries(Object.entries(kept).map(([sessionId, folders]) => [sessionId, [...folders]]));
}

function parseWorkingFolders(text: string): Record<string, string[]> {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const entries: Array<[string, string[]]> = [];
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (!sessionId || !Array.isArray(value)) continue;
    const folders = value.filter((folder): folder is string => typeof folder === "string" && folder.startsWith("/"));
    if (folders.length) entries.push([sessionId, folders]);
  }
  return Object.fromEntries(entries);
}

/** Absolute paths; `conch_working_folders` has checked they exist. */
export function setWorkingFolders(sessionId: string, folders: readonly string[], path?: string): void {
  const id = sessionId.trim();
  if (!id || id.replace(CONTROL_CHARS, "") !== id) {
    throw new Error("Session id cannot be empty or contain control characters");
  }
  // ponytail: never pruned, like labels.json; a gone session costs one line.
  writeOverrides(workingFoldersPath(path), { ...workingFolderOverrides(path), [id]: [...folders] });
}

export function renameSessionLabel(
  sessionId: string,
  oldLabel: string,
  newLabel: string,
  options: RenameSessionLabelOptions = {},
): { label: string; voiceMigrated: boolean } {
  const canonical = normalizeSessionLabel(newLabel);
  const originalLabels = labelOverrides(options);
  setLabelOverride(sessionId, canonical, options);
  try {
    return {
      label: canonical,
      voiceMigrated: migrateVoiceOverride(oldLabel, canonical, options),
    };
  } catch (error) {
    writeLabelOverrides(originalLabels, options);
    throw error;
  }
}

/**
 * Will Claude Code stop and ask before it starts here?
 *
 * A session launched into a folder Claude Code has not seen sits on "Is this a
 * project you trust?" and does NOT write its registry file until that is
 * answered — so conch cannot see it, and the app looks broken. The user hit
 * exactly this: a new session was made successfully but never showed up in
 * the conch app.
 *
 * `~/.claude.json` records `hasTrustDialogAccepted` per project, so this is
 * knowable BEFORE launching rather than inferred from a session that never
 * arrives. Returns null when the answer cannot be read, which must be treated
 * as "say nothing" — warning about a folder that is actually fine is its own
 * small lie.
 */
export function claudeFolderTrusted(
  cwd: string,
  configPath = join(conchHome(), ".claude.json"),
): boolean | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const projects = (parsed as { projects?: unknown }).projects;
    if (typeof projects !== "object" || projects === null) return null;
    const entry = (projects as Record<string, unknown>)[cwd];
    if (typeof entry !== "object" || entry === null) return false; // never opened here
    const accepted = (entry as { hasTrustDialogAccepted?: unknown }).hasTrustDialogAccepted;
    return accepted === true;
  } catch {
    return null;
  }
}

/** Session label precedence: conch override, registry name, then project folder. */
export function sessionLabel(
  info: SessionInfo | null,
  cwd: string | undefined,
  options: LabelOverrideOptions = {},
): string {
  if (info?.sessionId) {
    const overrides = labelOverrides(options);
    // The window's own name first, then the session's — a rename made while one
    // window owned the id keeps naming it after a second window re-keys it.
    for (const key of [info.sessionId, info.agentSessionId]) {
      const override = key && Object.hasOwn(overrides, key) ? overrides[key] : undefined;
      if (override) return override;
    }
  }
  const dir = cwd ?? info?.cwd ?? process.cwd();
  // conch's own session keeps conch's name: above the registry name, because a
  // title Claude generates from the first question would otherwise replace it
  // after one turn; below the override, so `conch rename` still works on it.
  if (dir === helpSessionDir()) return HELP_SESSION_LABEL;
  if (info?.name) return info.name;
  return dir.split("/").filter(Boolean).pop() ?? "claude";
}

/**
 * Who chose `sessionLabel`'s answer, by the same precedence: a person (a conch override, from the
 * Mac app, `conch rename` or `conch_rename`; a `/rename` Claude Code marks `nameSource: "user"`;
 * conch's own help session's name), the agent (a title generated from the first prompt, a Codex
 * thread's name, or a registry name from before `nameSource`, which conch can't tell apart), or
 * nobody (the folder's name). `review_to_front` offers a relabel only for the agent's
 * (label-drift.ts): a person's label is theirs, and a folder's name was never a topic.
 */
export function sessionLabelSource(
  info: SessionInfo | null,
  cwd: string | undefined,
  options: LabelOverrideOptions = {},
): "user" | "agent" | "folder" {
  if (info?.sessionId) {
    const overrides = labelOverrides(options);
    if ([info.sessionId, info.agentSessionId].some((key) => key && Object.hasOwn(overrides, key) && overrides[key])) return "user";
  }
  const dir = cwd ?? info?.cwd ?? process.cwd();
  if (dir === helpSessionDir()) return "user";
  if (!info?.name) return "folder";
  return info.nameSource === "user" ? "user" : "agent";
}

/**
 * A single read of the session registry.
 *  - `infos`: engageable (top-level interactive CLI) sessions, for the panel + wake.
 *  - `liveIds`: EVERY live sessionId (engageable or not, plus ids salvaged from a
 *    torn mid-write file), for liveness/"has this closed?" checks.
 *  - `complete`: false if any file was unreadable/unparseable — callers deciding
 *    "closed" or pruning latches must NOT treat an absence as authoritative.
 */
export interface RegistrySnapshot {
  infos: SessionInfo[];
  liveIds: Set<string>;
  complete: boolean;
  /** The readers that made it incomplete, as each says it: for the log once reads stay so (`IncompleteReads`). */
  incomplete?: string[];
}

/** The span over which registry reads are counted, and how often each reader making most of them incomplete is named. */
export const INCOMPLETE_REPORT_AFTER_MS = 5 * 60_000;
export const INCOMPLETE_REPORT_EVERY_MS = 60 * 60_000;

/**
 * Which readers to name for keeping registry reads incomplete. An incomplete read forgets nothing and proves no session
 * gone, so a Mac where one reader often says so (Codex's state database opening without its WAL, an `lsof` that runs
 * out of time) would stop forgetting closed sessions and gating on them without a word, and one that fails four reads in
 * five is as bad as one that always does. So by rate, not by an unbroken run: once reads have been watched for
 * `INCOMPLETE_REPORT_AFTER_MS` and more than half of those in that span were incomplete, each reader an incomplete read
 * names is named, at most once per `INCOMPLETE_REPORT_EVERY_MS`.
 */
export class IncompleteReads {
  #first: number | undefined;
  readonly #reads: Array<{ at: number; complete: boolean }> = [];
  readonly #named = new Map<string, number>();

  /** After a read at `now` (null: none could be read at all): the readers to name now, and how many of the span's reads were incomplete. */
  observe(
    snap: Pick<RegistrySnapshot, "complete" | "incomplete"> | null,
    now: number,
  ): { readers: string[]; incomplete: number; reads: number } {
    this.#first ??= now;
    const complete = snap?.complete === true;
    this.#reads.push({ at: now, complete });
    while (this.#reads.length && now - this.#reads[0]!.at > INCOMPLETE_REPORT_AFTER_MS) this.#reads.shift();
    const incomplete = this.#reads.filter((read) => !read.complete).length;
    const reads = this.#reads.length;
    if (complete || now - this.#first < INCOMPLETE_REPORT_AFTER_MS || incomplete * 2 <= reads) return { readers: [], incomplete, reads };
    const saying = snap?.incomplete?.length ? snap.incomplete : [snap ? "a reader that didn't say which" : "every session registry"];
    const readers = [...new Set(saying)].filter((reader) => {
      const at = this.#named.get(reader);
      if (at !== undefined && now - at < INCOMPLETE_REPORT_EVERY_MS) return false;
      this.#named.set(reader, now);
      return true;
    });
    return { readers, incomplete, reads };
  }
}

/**
 * How many live processes Claude Code's registry has on one conversation, of every kind: a window, a background job,
 * and a headless `claude -p --resume`, which is no row (`isEngageable`) and still writes to the conversation. For the
 * chief of staff's inbox (chief-inbox.ts): a prompt is filed only while one process holds its conversation. A file a
 * dead process left behind is not counted. Null when the registry can't be read.
 */
export function claudeProcessesOn(claudeDir: string, sessionId: string, alive: (pid: number) => boolean = processAlive): number | null {
  let files: string[];
  try { files = readdirSync(join(claudeDir, "sessions")).filter((file) => file.endsWith(".json")); } catch { return null; }
  let count = 0;
  for (const file of files) {
    let entry: any;
    try { entry = JSON.parse(readFileSync(join(claudeDir, "sessions", file), "utf8")); } catch { continue; }
    const pid = typeof entry?.pid === "number" ? entry.pid : Number(file.slice(0, -5));
    if (entry?.sessionId === sessionId && Number.isSafeInteger(pid) && pid > 0 && alive(pid)) count += 1;
  }
  return count;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * True only when a complete registry read positively lacks this session.
 * A missing/incomplete snapshot or empty id is uncertain, so it must fail open.
 */
export function sessionGoneFromSnapshot(
  snap: RegistrySnapshot | null,
  sessionId: string,
): boolean {
  if (!sessionId || !snap || !snap.complete) return false;
  return !snap.liveIds.has(sessionId);
}

/**
 * Read both live-session registries once. Returns `null` only when neither
 * source can be enumerated (total uncertainty). A torn/unparseable individual
 * file sets `complete = false`; Claude ids are salvaged from torn files so a
 * live session is never mistaken for closed.
 */
export async function registrySnapshot(
  claudeDir: string,
  options: RegistrySnapshotOptions = {},
): Promise<RegistrySnapshot | null> {
  const dir = join(claudeDir, "sessions");
  let files: string[] = [];
  let claudeAvailable = true;
  let claudeMissing = false;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch (error) {
    claudeAvailable = false;
    claudeMissing = (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  let infos: SessionInfo[] = [];
  const claudeEntries: any[] = [];
  const allEntries: any[] = [];
  const liveIds = new Set<string>();
  let complete = claudeAvailable || claudeMissing;
  const incomplete: string[] = complete ? [] : [`Claude's session registry (${dir}) couldn't be listed`];
  const unreadable = `a file in Claude's session registry (${dir}) couldn't be read`;
  // Whether a file that can't be read is what a dead process left, not one mid-write: its process is gone (someone
  // else's live process is not gone), or the process holding that pid now started after the file was last written, so
  // it can't be the writer: a pid comes round again, and a reused one would bring the old bug back.
  const debris = (name: string): boolean => {
    const pid = Number(name.slice(0, -".json".length));
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    if (!(options.isPidAlive ?? pidAlive)(pid)) return true;
    if (options.isPidAlive) return false;
    let written: number | undefined;
    try { written = statSync(join(dir, name)).mtimeMs; } catch { /* gone since it was listed */ }
    const born = readProcessIdentity(pid)?.birthTimeMs;
    return written !== undefined && born !== undefined && born > written + 1_000;
  };
  for (const f of files) {
    const raw = await Bun.file(join(dir, f)).text().catch(() => null);
    if (raw == null) {
      if (debris(f)) continue;
      complete = false;
      incomplete.push(unreadable);
      continue;
    }
    let entry: any;
    try {
      entry = JSON.parse(raw);
    } catch {
      // torn mid-write file — Claude rewrites <pid>.json on every status change,
      // and the Stop hook fires at that same moment, so this race is real. Salvage
      // the id so a live session is never dropped as "closed".
      // Only a running process rewrites its file. One whose process is gone is debris a crash left (three empty files in
      // a retired profile kept every read "incomplete" for weeks, 2026-12-01): it says nothing, and hides nothing.
      if (debris(f)) continue;
      complete = false;
      incomplete.push(unreadable);
      const m = raw.match(/"sessionId"\s*:\s*"([^"]+)"/);
      if (m) liveIds.add(m[1]);
      continue;
    }
    if (!entry.sessionId) continue;
    liveIds.add(entry.sessionId);
    allEntries.push(entry);
    if (isEngageable(entry) && !unusedBackgroundJob(claudeDir, entry)) claudeEntries.push(entry);
  }
  // A session that moved folder or process is searched for again (transcript-paths.ts).
  noteRegistryEntries(claudeDir, allEntries);
  // A process killed outright leaves its registry file behind until Claude Code next prunes it, and after the Mac
  // goes down that is every session's. When conch brings one back (`restart-recovery.ts`), the live process and
  // the dead file name one conversation, and read as two windows of it: a doubled row, half of it dead. The live
  // one is the session; the dead one, only when something live holds its id, is debris and is dropped. A lone dead
  // entry is read as before.
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const identity = options.processIdentity ?? (options.isPidAlive ? () => null : readProcessIdentity);
  // Its own process, not just its number: after a restart a dead entry's pid is often someone else's.
  const alive = (entry: { pid: number; procStart?: unknown }) =>
    registryProcessAlive(entry.pid, entry.procStart, { alive: isPidAlive, identity });
  const heldAlive = new Set(claudeEntries.filter((entry) => entry.kind !== "bg" && alive(entry)).map((entry) => entry.sessionId));
  for (let index = claudeEntries.length - 1; index >= 0; index -= 1) {
    const entry = claudeEntries[index];
    if (entry.kind !== "bg" && heldAlive.has(entry.sessionId) && !alive(entry)) {
      claudeEntries.splice(index, 1);
    }
  }
  // One conversation is one row. The window a conversation moved out of stays
  // live under the old id; the live session it moved to is the row. A window
  // parked on a job that is listed is that job's terminal, part of its row —
  // but only when `genuinelyParked` backs the field up (a plain `claude
  // attach` window has no transcript of its own to contradict it with, so it
  // still counts; a window independently resuming a different, real
  // conversation does not — see `parkedJob`).
  const engaged = new Set(claudeEntries.map((entry) => entry.sessionId));
  const moved = new Set(
    claudeEntries.filter((entry) =>
      parkedJob(claudeDir, entry, claudeEntries) !== undefined
      || movedToLiveSession(claudeDir, entry, engaged)),
  );
  // A session id is not a window. `claude --resume <id>` in a second terminal
  // keeps the id, so two windows can share one — see `newer` below.
  const windows = new Map<string, number>();
  for (const entry of claudeEntries) {
    if (moved.has(entry)) continue;
    windows.set(entry.sessionId, (windows.get(entry.sessionId) ?? 0) + 1);
  }
  // Computed once per snapshot and shared by every `bg` entry that needs it,
  // never for one that already has a live registry-parked window — the real
  // `ps` this defaults to only runs when something actually asks (see
  // `attachedWindow`).
  let attachPidsOnce: Promise<ReadonlyMap<string, number> | null> | undefined;
  const attachPids = () => (attachPidsOnce ??= (options.attachedJobPids ?? defaultAttachedJobPids)());
  for (const entry of claudeEntries) {
    if (moved.has(entry)) continue;
    const info = await toInfo(claudeDir, entry, undefined, allEntries, attachPids);
    if (windows.get(entry.sessionId) === 1) {
      infos.push(currentName(info, claudeDir));
      continue;
    }
    // Two windows on one id: address each by the window, and keep the id itself
    // live so "has this session closed?" still answers for either form.
    const keyed = {
      ...info,
      // The registry's pid, not the row's: a background row's is 0.
      sessionId: windowKey(info.sessionId, entry.pid, true),
      agentSessionId: info.sessionId,
    };
    liveIds.add(keyed.sessionId);
    infos.push(keyed);
  }

  const codex = options.skipCodex ? { entries: [], complete: true, available: false } : readCodexSessions(options);
  for (const entry of codex.entries) {
    liveIds.add(entry.sessionId);
    infos.push(await toInfo(claudeDir, entry, "codex"));
  }
  if (!codex.complete) {
    complete = false;
    incomplete.push(codex.incomplete ?? "conch's Codex hook registry couldn't be read");
  }

  // Codex sessions nobody wired a hook into.
  //
  // The registry above is written by `conch codex-hook`, which requires hooks
  // in ~/.codex — shared config that only takes effect on session start, so it
  // can never reach a session already running. Reading Codex's own databases
  // observes those sessions without them participating at all. Hook-fed
  // entries win on conflict: they carry a real pid, so they can be TALKED to,
  // where an observed row can only be seen.
  const observed = options.skipCodex ? { entries: [], complete: true } : await readCodexThreads(options);
  for (const entry of observed.entries) {
    if (liveIds.has(entry.sessionId)) {
      // The one thing a hook doesn't know is the thread's name (`codexEntriesById`).
      const fed = infos.find((info) => info.sessionId === entry.sessionId);
      if (fed && entry.name) fed.name = entry.name;
      continue;
    }
    liveIds.add(entry.sessionId);
    infos.push(await toInfo(claudeDir, entry, "codex"));
  }
  if (!observed.complete) {
    complete = false;
    incomplete.push((observed as { incomplete?: string }).incomplete ?? "Codex's thread databases couldn't be read");
  }

  // Sessions one of the others started (C15). One `ps` per snapshot, and only
  // when two known processes exist to relate — a lone session has no starter.
  // ponytail: ~30 ms per read on a 1200-process Mac; cache the table by pid
  // set if a profile ever shows it.
  if (infos.filter((info) => info.pid).length >= 2) {
    const pids = infos.flatMap((info) => [info.pid, info.agentPid]).filter((pid): pid is number => !!pid && pid > 0);
    const parents = await (options.processParents ?? (() => processParentTableWith(pids, options.isPidAlive)))();
    if (parents) infos = withStartedBy(infos, parents, (pid, procStart) => alive({ pid, procStart }));
  }

  // What each agent said about where it works, by the window's id first, then the id
  // two windows share — the same two keys a label override answers to.
  const declared = workingFolderOverrides();
  infos = infos.map((info) => {
    const workDirs = declared[info.sessionId] ?? (info.agentSessionId ? declared[info.agentSessionId] : undefined);
    return workDirs ? { ...info, workDirs } : info;
  });

  // No readable source at all retains the legacy "total uncertainty" result.
  // A readable Codex registry can still supply useful sessions when Claude's
  // directory is absent. ENOENT is known-empty; other Claude read failures
  // make the combined liveness view incomplete.
  if (!claudeAvailable && !codex.available && !(options.skipCodex && claudeMissing)) return null;
  return { infos, liveIds, complete, ...(incomplete.length ? { incomplete: [...new Set(incomplete)] } : {}) };
}

/**
 * A background job nobody has talked to yet: not a row.
 *
 * Claude Code 2.1.280's daemon keeps idle "bg-spare" jobs ready per project
 * directory and auto-names some. Ground truth (2026-09-23): three such rows
 * next to the real ones — 50b4f863 and db7b8e98 (`spare: true`, no transcript
 * at all) and 5e5e5e11 (spare flag gone, auto-named "About page wireframe for
 * the new website" after the real 5e5e5e10 conversation, transcript only the
 * `ai-title` and `agent-name` records). Each read as a session with no
 * terminal and nothing in it, and the name collision made a lookup by name
 * ambiguous. A job shows up as soon as it holds one user or assistant record.
 *
 * Dropped before the parked/moved checks, so a window pointing at one of
 * these keeps its own row instead of disappearing with it. The id stays in
 * `liveIds`: the job is live, just empty. A job whose transcript cannot be
 * found is hidden only when the registry itself says `spare`, since
 * `liveTranscriptPath` is a guess from the cwd.
 */
function unusedBackgroundJob(claudeDir: string, entry: any): boolean {
  if (entry.kind !== "bg") return false;
  const path = liveTranscriptPath(claudeDir, entry.cwd, entry.sessionId);
  return path ? !hasConversation(path) : entry.spare === true;
}

/**
 * Did this window's conversation move to a session that is live now?
 *
 * Follows `continued-in` from transcript tail to transcript tail. A successor
 * that is not live leaves the window as its own row, reading its own
 * transcript: that is what its terminal holds, and it is the only terminal
 * left to type into.
 */
function movedToLiveSession(
  claudeDir: string,
  entry: any,
  live: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>([entry.sessionId]);
  // Unchecked: `readContinuedIn` of a transcript that isn't there finds nothing, as an unfound one did.
  let path = claudeTranscriptGuess(claudeDir, entry.cwd, entry.sessionId);
  // The tail currentName reads too, kept between snapshots (claude-title.ts `keptTail`): one `stat` while the
  // transcript doesn't move. The hop bound is a guard for a bogus chain — each real hop is a backgrounding.
  for (let hop = 0; hop < 8 && path; hop += 1) {
    const next = readContinuedIn(path);
    if (!next || seen.has(next)) return false;
    if (live.has(next)) return true;
    seen.add(next);
    path = adapterFor("claude").findTranscript(next, { claudeDir });
  }
  return false;
}

/**
 * Which session started which, from the process tree alone.
 *
 * Claude Code's Bash tool runs `codex` as claude → zsh → codex, and Codex's
 * shell runs `claude` as codex → (sandbox) → zsh → claude, so the started
 * session's ancestor chain reaches the starter's pid. Both registries carry
 * pids: Claude's `<pid>.json`, Codex's hook registry, and an observed Codex
 * thread's lock holder (`codexThreadRoute`). A row without a pid — a Codex
 * thread whose lock nobody holds, or an app-server holds — can be neither
 * starter nor started, and a
 * chain that leaves the table (a `ps` mid-exit) marks nothing. Nearest known
 * ancestor wins, so a chain of three nests each under the one just above it.
 */
export function withStartedBy(
  infos: readonly SessionInfo[],
  parents: ReadonlyMap<number, number>,
  ownProcess: (pid: number, procStart: string | undefined) => boolean = () => true,
): SessionInfo[] {
  const byPid = new Map<number, SessionInfo>();
  // Only a row's own process: one whose process has ended can name a pid that is someone else's since (after a restart,
  // a Terminal tab's `login`), and what runs under that is not the row's.
  for (const info of infos) if (info.pid && info.pid > 0 && ownProcess(info.pid, info.procStart)) byPid.set(info.pid, info);
  // A background job's own process is where its Bash tool starts things, and
  // its ancestry runs through Claude Code's shared daemon up to whichever
  // window started that daemon — so it must be met before the walk reaches
  // that window, or a session one job started is filed under another's row.
  for (const info of infos) if (info.agentPid && info.agentPid > 0 && ownProcess(info.agentPid, undefined)) byPid.set(info.agentPid, info);
  return infos.map((info) => {
    if (!info.pid || !byPid.has(info.pid)) return info;
    let pid = parents.get(info.pid);
    // The bound is only a cycle guard for a bogus table; a real tree ends at 1.
    for (let hop = 0; hop < 32 && pid !== undefined && pid > 1; hop += 1) {
      const starter = byPid.get(pid);
      if (starter && starter.sessionId !== info.sessionId) {
        return { ...info, startedBySessionId: starter.sessionId };
      }
      pid = parents.get(pid);
    }
    return info;
  });
}

/**
 * A Claude session's live background subagents, as rows nested under it.
 *
 * There is no registry entry to read: a subagent runs inside the parent's
 * process and Claude Code records it only as a sidechain transcript under the
 * parent's project directory, plus the launch and completion lines in the
 * parent's own transcript. `liveBackgroundAgents` reads exactly those, so a
 * row here is one Claude Code itself still considers in flight — never a
 * guess from a label or a timestamp. The row carries the sidechain as its
 * transcript, which is the same JSONL shape as any session's, so the
 * conversation reader shows it unchanged.
 */
export async function subagentSessions(
  parent: SessionInfo,
  transcriptPath: string | undefined,
): Promise<SessionInfo[]> {
  // A parked job's process is stopped, so nothing it launched is still running, whatever its transcript last said.
  if (!transcriptPath || parent.parentSessionId || parent.parked) return [];
  return adapterFor(parent.backend).subagentSessions(parent, transcriptPath);
}

/** All engageable (top-level interactive CLI) live sessions from the registry. */
export async function listSessions(
  claudeDir: string,
  options: CodexSessionRegistryOptions = {},
): Promise<SessionInfo[]> {
  return (await registrySnapshot(claudeDir, options))?.infos ?? [];
}

/**
 * A name more than one live session answers to. Refused, never guessed: acting
 * on the wrong session is worse than asking which one was meant.
 */
export class AmbiguousSessionError extends Error {
  constructor(
    readonly query: string,
    readonly candidates: ReadonlyArray<{ sessionId: string; label: string }>,
  ) {
    super(
      `"${query}" matches ${candidates.length} live sessions, so none was chosen; name one by id: `
        + candidates.map((c) => `${c.sessionId} ("${c.label}")`).join(", "),
    );
    this.name = "AmbiguousSessionError";
  }
}

/**
 * Resolve a session by id or name, most exact first: its id, the agent id two
 * windows share, a hidden window's stale id, the label conch shows, a registry
 * or folder name, then part of a label or name. The first step with a match
 * decides, and more than one match there throws `AmbiguousSessionError` with
 * the candidates. It used to take the first partial match in registry order.
 */
export async function findSessionByName(
  claudeDir: string,
  query: string,
  options: SessionLookupOptions = {},
): Promise<SessionInfo | null> {
  const q = query.toLowerCase().trim();
  if (!q) return null;
  const sessions = await listSessions(claudeDir, options);
  const labels = new Map(sessions.map((s) => [s, sessionLabel(s, s.cwd, options)]));
  const is = (value: string | undefined) => value?.toLowerCase() === q;
  const has = (value: string | undefined) => Boolean(value?.toLowerCase().includes(q));
  const only = (matches: SessionInfo[]): SessionInfo | null => {
    if (matches.length > 1) {
      throw new AmbiguousSessionError(
        query.trim(),
        matches.map((s) => ({ sessionId: s.sessionId, label: labels.get(s)! })),
      );
    }
    return matches[0] ?? null;
  };
  return only(sessions.filter((s) => is(s.sessionId)))
    ?? only(sessions.filter((s) => is(s.agentSessionId)))
    ?? (await parkedJobRow(claudeDir, query.trim(), sessions))
    ?? only(sessions.filter((s) => is(labels.get(s))))
    ?? only(sessions.filter((s) => is(s.name) || is(s.cwd?.split("/").pop())))
    ?? only(sessions.filter((s) => has(labels.get(s)) || has(s.name)))
    ?? null;
}

/** A hidden window's stale id, answered by its job's row. After the ids: it reads the registry again. */
async function parkedJobRow(
  claudeDir: string,
  query: string,
  sessions: readonly SessionInfo[],
): Promise<SessionInfo | undefined> {
  const job = await parkedWindowJob(claudeDir, query);
  return job
    ? sessions.find((s) => s.sessionId === job.sessionId || s.agentSessionId === job.sessionId)
    : undefined;
}

/** Find by the spoken form, retrying without spaces ("low tide" -> "lowtide"). */
export async function findSessionBySpokenName(
  claudeDir: string,
  query: string,
  options: SessionLookupOptions = {},
): Promise<SessionInfo | null> {
  const direct = await findSessionByName(claudeDir, query, options);
  if (direct) return direct;
  const collapsed = query.replace(/\s+/g, "");
  return collapsed === query
    ? null
    : findSessionByName(claudeDir, collapsed, options);
}

/** Each agent's own lookup, in table order: Claude's project directory, then Codex's registry. */
export function findTranscript(
  claudeDir: string,
  sessionId: string,
  options: CodexSessionRegistryOptions = {},
): string | undefined {
  // Two windows on one session read one transcript, so a key naming a window
  // still asks for the session's file. Stripped here rather than at the ten
  // call sites, all of which mean the same thing by it.
  sessionId = parseWindowKey(sessionId).sessionId;
  for (const adapter of agentAdapters()) {
    const path = adapter.findTranscript(sessionId, { claudeDir, ...options });
    if (path) return path;
  }
  return undefined;
}

/**
 * Each Codex session once: a hook's entry, with the live pid and status, over the thread's, keeping the thread's name,
 * which a hook doesn't know. Replacing the whole entry named a session after its folder the moment its hooks ran:
 * "budget app and api" became "Projects" on its first turn in a background session (2026-10-30).
 */
export function codexEntriesById(
  observed: readonly CodexSessionEntry[],
  hooked: readonly CodexSessionEntry[],
): Map<string, CodexSessionEntry> {
  const entries = new Map(observed.map(entry => [entry.sessionId, entry]));
  for (const entry of hooked) {
    const name = entries.get(entry.sessionId)?.name;
    entries.set(entry.sessionId, name ? { ...entry, name } : entry);
  }
  return entries;
}

/** Observe one Codex profile without scanning another provider's directory. */
export async function codexRegistrySnapshot(codexHome: string, options: RegistrySnapshotOptions = {}): Promise<RegistrySnapshot> {
  const scoped = { ...options, codexHome };
  const hooked = readCodexSessions(scoped);
  const observed = await readCodexThreads(scoped);
  const entries = codexEntriesById(observed.entries, hooked.entries);
  let infos = await Promise.all([...entries.values()].map(entry => toInfo("", entry, "codex")));
  if (infos.filter(info => info.pid).length >= 2) {
    const pids = infos.flatMap(info => [info.pid, info.agentPid]).filter((pid): pid is number => !!pid && pid > 0);
    const parents = await (options.processParents ?? (() => processParentTableWith(pids, options.isPidAlive)))();
    const identity = options.processIdentity ?? (options.isPidAlive ? () => null : readProcessIdentity);
    if (parents) infos = withStartedBy(infos, parents, (pid, procStart) => registryProcessAlive(pid, procStart, { alive: options.isPidAlive ?? defaultIsPidAlive, identity }));
  }
  const declared = workingFolderOverrides();
  infos = infos.map(info => declared[info.sessionId] ? { ...info, workDirs: declared[info.sessionId] } : info);
  const incomplete = [
    ...(hooked.complete ? [] : [hooked.incomplete ?? "conch's Codex hook registry couldn't be read"]),
    ...(observed.complete ? [] : [observed.incomplete ?? "Codex's thread databases couldn't be read"]),
  ];
  return { infos, liveIds: new Set(entries.keys()), complete: hooked.complete && observed.complete, ...(incomplete.length ? { incomplete } : {}) };
}
