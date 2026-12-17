import { decodeFailureTicketRequest, type FailureDesk } from "./failure-tickets.ts";
import { decodeNoticeRequest, type NoticeRequest } from "./notice-wire.ts";
import { decodeBugReportRequest, type BugReportReply, type BugReportRequest } from "./bug-report.ts";
import { decodePeerMessageRequest, type PeerMessageReply, type PeerMessageRequest } from "./peer-message-send.ts";
import { decodeResourceRequest, type ResourceReply, type ResourceRequest } from "./resource-ledger.ts";
import { decodeTeamRequest, type TeamDesk } from "./team-desk.ts";
import { decodeElsewhereRequest, type ElsewhereRequest } from "./elsewhere.ts";
import { decodeFocusGroupsRequest, decodeSidebarGroupsRequest, type FocusGroupsRequest, type SidebarGroups } from "./sidebar-groups.ts";
import { decodeAgentSessionsRequest, type AgentSessionsRequest } from "./agent-close.ts";
import { decodeChiefInboxRequest, INBOX_LIMITS, type ChiefInboxRequest, type SendOrigin } from "./chief-inbox.ts";
import { decodeUserRouteRequest, type UserRouteRequest } from "./chief-route-control.ts";
import type { AccountToolsRequest, AccountToolsReply } from "./account-tools.ts";
import { PROMPT_DIGEST } from "./delivery-evidence.ts";
import { validAccountId, type ClaudeAccountRequest, type ClaudeAccountsReply } from "./claude-accounts.ts";
import type { ClaudeSessionSignInRequest, ClaudeSessionSignInsReply } from "./claude-session-sign-ins.ts";
import { ControlFrameError, ControlFrameReader, encodeControlFrame } from "./control-framing.ts";
import type { HistoryPageRequest, HistoryItemRequest, HistoryResponse } from "./history.ts";
import { fitLoginInventoryReply, type LoginInventoryReply, type LoginInventoryRequest } from "./login-inventory.ts";
import type { AgentUpdatesReply, AgentUpdatesRequest } from "./agent-updates-wire.ts";
import type { BenchmarksReply, BenchmarksRequest } from "./benchmarks.ts";
import type { SkillsLibraryReply, SkillsLibraryRequest } from "./skills-library.ts";
import { createServer, connect } from "node:net";
import { chmodSync, existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { askingPeer, connectionPeer, lockSocketPath, peerProofUnavailable, type ConnectionPeer, type SocketOwnership } from "./socket-ownership.ts";
import { CODEX_TURN_ID, isSessionStartSource, type TurnEvent } from "./hook.ts";
import { dialogFailureSentence, type SendFailure } from "./inject.ts";
import { checkReviewScene, LINK_REFUSED_MAX, sanitizeReviewSummary } from "./snippet.ts";
import { ARTIFACT_KEY_MAX, checkFocusShape, deliverableKindRefusal, isDeliverableKind } from "./deliverables.ts";
import { checkApprovalRequest } from "./review-approval.ts";
import { agentQuestions } from "./conversation.ts";
import type { PublishedDelivery, PublishedState } from "./panel.ts";
import type { SessionInfo } from "./sessions.ts";
import type { SessionBackend } from "./agent-adapter.ts";
import { sessionFolder } from "./session-lifecycle.ts";
import type { InstantAudioCommand } from "./instant-controls.ts";
import {
  invokeSessionAction,
  type SessionDelivery,
  type SessionActionsController,
  type SessionActionsTarget,
} from "./session-actions-overlay.ts";
import type { ResumableSessionsRead } from "./resumable.ts";
import { validateScreenObservation, type ScreenObservation } from "./screen-context.ts";
import type { AgentCapabilitiesRead } from "./agent-capabilities.ts";
import type { AgentInstall } from "./agent-install.ts";
import type { TerminalFocusReply, TerminalScreenReply } from "./terminal-mirror.ts";
import type { SessionAppOpenReply } from "./session-app-open.ts";
import { applyPlan, planToggle, rollbackFile, type ConfigWriteHomes, type ConfigWriteIo } from "./config-write.ts";
import { decodeSetupRequest, type Setup, type SetupReply } from "./setup.ts";
import { breadcrumb } from "./loop-watchdog.ts";
import type { PageCaptureService } from "./page-capture.ts";
import { decodeBrowserMessage, type BrowserReply, type BrowserService } from "./browser-workbench.ts";
import { decodeBrowserOpenRequest } from "./browser-open.ts";
import { refusedVerdict, REVIEW_FILING_WAIT_MS, REVIEW_VERDICT_WAIT_MS, verdictWithin, type ReviewPending, type ReviewVerdict } from "./review-verdict.ts";
import { isMacAppPing } from "./surfaces.ts";
import {
  isMacOnlySetting,
  macOnlyRefusal,
  macOnlyRequest,
  macOnlySettingRefusal,
  isControlMessageCandidate,
  validateControlMessage,
  validateRuntimeControlMessage,
  validateSessionControlMessage,
  type ControlResponse,
  type ConfigControlMessage,
  type ConfigControlResponse,
  type SessionControlMessage,
  type SessionControlResponse,
  type RuntimeControlMessage,
  type PairingOpen,
  type SessionError,
} from "./settings.ts";

export interface ConfigController {
  handle(message: ConfigControlMessage): ConfigControlResponse;
}

export interface ConfigControlPersistence {
  settingsPath: string;
  set(path: string, key: unknown, value: unknown): unknown;
  unset(path: string, key: unknown): unknown;
}

export type SocketControlDispatch =
  | { handled: false }
  | { handled: true; response: ControlResponse };

export interface SessionCommandPauseLifecycle {
  open(): void;
  close(): void;
}

export interface SessionCommandDispatchOptions {
  controller: SessionActionsController;
  pause: SessionCommandPauseLifecycle;
  targetForSessionId(sessionId: string): SessionActionsTarget | null;
  isDismissed?(sessionId: string): boolean;
}

function sessionCommandError(error: unknown): SessionControlResponse {
  return {
    kind: "session-error",
    error: error instanceof Error ? error.message : String(error),
  };
}

function sessionCommandAck(
  message: SessionControlMessage,
  changed: boolean,
  label?: string,
): SessionControlResponse {
  return {
    kind: "session-ack",
    sessionId: message.sessionId,
    command: message.command,
    ...(label ? { label } : {}),
    changed,
  };
}

/** Closed, synchronous routing through the same controller used by the terminal overlay. */
function applySessionControlMessage(
  message: SessionControlMessage,
  options: SessionCommandDispatchOptions,
  delivered?: SessionDelivery,
): SessionControlResponse {
  const { controller } = options;
  const target = options.targetForSessionId(message.sessionId);

  if (message.command === "restore") {
    const result = invokeSessionAction(
      controller,
      target ?? { sessionId: message.sessionId, label: "" },
      { command: "restore" },
    );
    const restored = options.targetForSessionId(message.sessionId) ?? target;
    return sessionCommandAck(message, result === true, restored?.label);
  }
  if (!target) return sessionCommandAck(message, false);

  switch (message.command) {
    case "rename": {
      const stored = invokeSessionAction(
        controller,
        target,
        { command: "rename", label: message.label, delivered },
      );
      const current = options.targetForSessionId(message.sessionId);
      const label = current?.label
        ?? (typeof stored === "string" && stored.trim() ? stored : message.label);
      return sessionCommandAck(message, label !== target.label, label);
    }
    case "set-voice": {
      const result = invokeSessionAction(
        controller,
        target,
        { command: "set-voice", voice: message.voice },
      );
      const current = options.targetForSessionId(message.sessionId) ?? target;
      return sessionCommandAck(message, result !== false, current.label);
    }
    case "reset-voice": {
      const result = invokeSessionAction(
        controller,
        target,
        { command: "reset-voice" },
      );
      const current = options.targetForSessionId(message.sessionId) ?? target;
      return sessionCommandAck(message, result !== false, current.label);
    }
    case "prioritize": {
      const before = controller.isPrioritized(message.sessionId);
      const result = invokeSessionAction(
        controller,
        target,
        { command: "prioritize", value: message.value },
      );
      const after = controller.isPrioritized(message.sessionId);
      const current = options.targetForSessionId(message.sessionId) ?? target;
      return sessionCommandAck(
        message,
        typeof result === "boolean" ? result : before !== after,
        current.label,
      );
    }
    case "reveal": {
      // Fire and forget: the raise is AppleScript against Terminal.app, and
      // the reply must not wait on it. `changed` means "there is a process to
      // try" — a session conch only observes has nothing to raise.
      void invokeSessionAction(controller, target, { command: "reveal" });
      return sessionCommandAck(message, target.pid !== undefined, target.label);
    }
    case "set-model":
    case "set-settings": {
      // Same shape as reveal: the picker is driven by tmux/AppleScript against the session's
      // window and the reply must not wait on it. `changed` means "there is a window to drive";
      // how it went is published on the row (`settings.change`) and logged. The drive is handed
      // back for a sender that asked to hear it finish.
      const change = message.command === "set-model"
        ? { model: message.model }
        : { ...(message.model ? { model: message.model } : {}), ...(message.effort ? { effort: message.effort } : {}) };
      const typing = invokeSessionAction(controller, target, { command: "set-settings", change });
      delivered?.(Promise.resolve(typing));
      return sessionCommandAck(message, target.pid !== undefined, target.label);
    }
    case "attach": {
      // Fire and forget, like reveal: opening Terminal is AppleScript. `changed`
      // means "there is a background job to attach"; failures are logged.
      void invokeSessionAction(controller, target, { command: "attach" });
      return sessionCommandAck(message, target.jobId !== undefined, target.label);
    }
    case "review-viewed": {
      const marked = invokeSessionAction(
        controller,
        target,
        { command: "review-viewed", review: message.review, ...(message.path !== undefined ? { path: message.path } : {}) },
      );
      return sessionCommandAck(message, marked === true, target.label);
    }
    case "review-remove": {
      const which = message.review !== undefined ? { review: message.review } : { artifact: message.artifact! };
      const removed = invokeSessionAction(controller, target, { command: "review-remove", ...which });
      // Refused in words, so whoever asked (an agent, the Mac's menu) can say what went wrong.
      if (removed !== true) {
        return {
          kind: "session-error",
          error: `nothing removed: "${target.label}" holds no deliverable with ${
            "review" in which ? `id ${which.review}` : `artifact ${which.artifact}`}; conch agent deliverables lists what it holds`,
        };
      }
      return sessionCommandAck(message, true, target.label);
    }
    case "review-approve":
    case "review-unapprove": {
      const outcome = invokeSessionAction(controller, target, { command: message.command, review: message.review });
      // An outcome or nothing: a controller without approval support refuses in words, like one that can't remove.
      const approval = typeof outcome === "object" && outcome !== null && "ok" in outcome
        ? outcome
        : { ok: false as const, reason: "approving is unavailable" };
      if (!approval.ok) {
        return { kind: "session-error", error: `${message.command === "review-approve" ? "not approved" : "not taken back"}: ${approval.reason}` };
      }
      return sessionCommandAck(message, approval.changed, target.label);
    }
    case "dismiss": {
      if (options.isDismissed?.(message.sessionId)) {
        return sessionCommandAck(message, false, target.label);
      }
      const result = invokeSessionAction(
        controller,
        target,
        { command: "dismiss" },
      );
      const current = options.targetForSessionId(message.sessionId) ?? target;
      return sessionCommandAck(message, result !== false, current.label);
    }
  }
}

/**
 * Validate hostile input and guarantee the owner-keyed silent pause is released,
 * including when a controller mutation throws.
 */
export function dispatchSessionControlMessage(
  value: unknown,
  options: SessionCommandDispatchOptions,
): SessionControlResponse {
  const validated = validateSessionControlMessage(value);
  if (!validated.ok) return { kind: "session-error", error: validated.err };
  return applySessionCommand(validated.value, options);
}

export function applySessionCommand(
  message: SessionControlMessage,
  options: SessionCommandDispatchOptions,
  delivered?: SessionDelivery,
): SessionControlResponse {
  try {
    options.pause.open();
    try {
      return applySessionControlMessage(message, options, delivered);
    } finally {
      options.pause.close();
    }
  } catch (error) {
    return sessionCommandError(error);
  }
}

/** Distinguish config control before any value can be cast into TurnEvent. */
export function dispatchControlMessage(
  value: unknown,
  controller: ConfigController,
  sessionOptions?: SessionCommandDispatchOptions,
  configPersistence?: ConfigControlPersistence,
): SocketControlDispatch {
  if (!isControlMessageCandidate(value)) return { handled: false };
  const validated = validateControlMessage(value);
  if (!validated.ok) {
    const sessionCandidate = socketRecord(value) && value.kind === "session-command";
    return {
      handled: true,
      response: sessionCandidate
        ? { kind: "session-error", error: validated.err }
        : { kind: "config-error", error: validated.err },
    };
  }
  if (validated.value.kind === "session-command") {
    return {
      handled: true,
      response: sessionOptions
        ? dispatchSessionControlMessage(validated.value, sessionOptions)
        : { kind: "session-error", error: "session commands are unavailable" },
    };
  }
  if (
    validated.value.kind === "resumable"
    || validated.value.kind === "history-page" || validated.value.kind === "history-item"
    || validated.value.kind === "agent-capabilities"
    || validated.value.kind === "account-tools" || validated.value.kind === "claude-accounts" || validated.value.kind === "codex-accounts"
    || validated.value.kind === "claude-session-sign-ins"
    || validated.value.kind === "login-inventory"
    || validated.value.kind === "agent-updates"
    || validated.value.kind === "skills-library" || validated.value.kind === "benchmarks"
    || validated.value.kind === "session-start"
    || validated.value.kind === "session-close"
    || validated.value.kind === "session-fork"
    || validated.value.kind === "app-error"
    || validated.value.kind === "config-toggle"
    || validated.value.kind === "config-rollback"
    || validated.value.kind === "terminal-screen"
    || validated.value.kind === "terminal-focus"
    || validated.value.kind === "session-open-app"
  ) return { handled: false };

  return { handled: true, response: applyConfigControlMessage(validated.value, controller, configPersistence) };
}

/** Apply a decoded configuration request, persisting before changing live state. */
export function applyConfigControlMessage(
  message: ConfigControlMessage,
  controller: ConfigController,
  configPersistence?: ConfigControlPersistence,
): ConfigControlResponse {
  if (message.kind !== "get-config" && configPersistence) {
    try {
      if (message.kind === "set-config") {
        configPersistence.set(
          configPersistence.settingsPath,
          message.key,
          message.value,
        );
      } else {
        configPersistence.unset(
          configPersistence.settingsPath,
          message.key,
        );
      }
    } catch (error) {
      return {
        kind: "config-error",
        error: `not saved: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return controller.handle(message);
}

export interface RuntimeControlDispatchOptions {
  accountTools?(message: AccountToolsRequest): Promise<AccountToolsReply>;
  /** The logins inventory (login-inventory.ts): what is installed and signed in on this Mac, as whom. Read only. */
  loginInventory?(message: LoginInventoryRequest): Promise<LoginInventoryReply>;
  /** Agent CLI updates (agent-updates.ts): status for the app's Settings, or an "Update now". */
  agentUpdates?(message: AgentUpdatesRequest): AgentUpdatesReply | Promise<AgentUpdatesReply>;
  /** The skills library (skills-library.ts): every skill, the public indexes', and Add's and Try's writes. */
  skillsLibrary?(message: SkillsLibraryRequest): Promise<SkillsLibraryReply>;
  /** The benchmark catalog (benchmarks.ts). Read only. */
  benchmarks?(message: BenchmarksRequest): BenchmarksReply;
  claudeAccounts?(message: ClaudeAccountRequest): Promise<ClaudeAccountsReply>;
  /** Sign-ins for single sessions (claude-session-sign-ins.ts). An add's token goes to the Keychain, never back out. */
  claudeSessionSignIns?(message: ClaudeSessionSignInRequest): Promise<ClaudeSessionSignInsReply>;
  historyPage?(message: HistoryPageRequest): HistoryResponse | Promise<HistoryResponse>;
  historyItem?(message: HistoryItemRequest): HistoryResponse | Promise<HistoryResponse>;
  listResumable(
    message: Extract<RuntimeControlMessage, { kind: "resumable" }>,
  ): ResumableSessionsRead | Promise<ResumableSessionsRead>;
  readCapabilities?(
    message: Extract<RuntimeControlMessage, { kind: "agent-capabilities" }>,
  ): AgentCapabilitiesRead | Promise<AgentCapabilitiesRead>;
  /** This session's own binary and whether a newer copy of the same agent is running elsewhere on this Mac. Undefined when the process identity is unknown — never guessed. */
  readInstall?(
    message: Extract<RuntimeControlMessage, { kind: "agent-capabilities" }>,
  ): AgentInstall | undefined | Promise<AgentInstall | undefined>;
  /** With `wait` (an agent's `conch_start`): the session's id and label once conch has seen it, or where it runs. */
  start(message: Extract<RuntimeControlMessage, { kind: "session-start" }>): void | StartedSession | Promise<void | StartedSession>;
  /** Whether the agent already trusts a folder; absent or null means unknown. */
  folderTrusted?(backend: SessionBackend, cwd: string, accountId?: string): boolean | null;
  /** How a start's folder is told to be a linked git worktree (`trustedWorktreeTop`); absent, none is. */
  worktreeProbe?: WorktreeProbe;
  /** The daemon's log: one line for each start asked for (`sessionStartLine`). */
  log?(line: string): void;
  /** Resolves to the flags a restart did not carry over; nothing for a plain close. */
  close(sessionId: string, restart?: boolean): void | Promise<void | { notCarriedOver: string[]; note?: string }>;
  /** The same conversation again as a new session beside this one, holding its deliverables (daemon `forkLiveSession`). */
  fork?(sessionId: string, options?: { label?: string; wait?: boolean; startedBy?: string }): Promise<{ notCarriedOver: string[]; forkId?: string; label?: string; running?: string }>;
  report(message: Extract<RuntimeControlMessage, { kind: "app-error" }>): void | Promise<void>;
  /** Where the agents' config files live and how they are written; absent means the real homes (B3). */
  configWrite?: { homes?: ConfigWriteHomes; io?: ConfigWriteIo };
  /** The session's own terminal (terminal-mirror.ts), for the Terminal Mirror and `conch parity`. Absent: they say so. */
  terminalScreen?(message: Extract<RuntimeControlMessage, { kind: "terminal-screen" }>): Promise<TerminalScreenReply>;
  /** The strip's Terminal button: bring it forward to type in, on a press. */
  terminalFocus?(message: Extract<RuntimeControlMessage, { kind: "terminal-focus" }>): Promise<TerminalFocusReply>;
  openSessionApp?(message: Extract<RuntimeControlMessage, { kind: "session-open-app" }>): Promise<SessionAppOpenReply>;
}

/** What a start says it started: a handoff's prepared id, a background host's name, or (waited on) the session seen. */
export interface StartedSession { sessionId?: string; backgroundId?: string; label?: string; running?: string }

/** Process/UI controls stay outside the synchronous settings controller so AppleScript cannot block config reads. */
export async function dispatchRuntimeControlMessage(
  value: unknown,
  options: RuntimeControlDispatchOptions,
): Promise<SocketControlDispatch> {
  return dispatchRuntimeRequest(value, (message) => applyRuntimeControlMessage(message, options));
}

async function dispatchRuntimeRequest(
  value: unknown,
  runtime: ControlApplication["runtime"],
): Promise<SocketControlDispatch> {
  if (!isRuntimeControlCandidate(value)) return { handled: false };

  const validated = validateRuntimeControlMessage(value);
  if (!validated.ok) {
    if (socketRecord(value) && (value.kind === "history-page" || value.kind === "history-item")) {
      return { handled: true, response: { kind: "history-error", code: "invalid-request", error: validated.err } };
    }
    return { handled: true, response: { kind: "session-error", error: validated.err } };
  }
  return { handled: true, response: await runtime(validated.value) };
}

/**
 * A start request, in one line of the daemon's log: enough to tell which start sat waiting, and on what — the
 * account by id (a label is the person's own words), and of the folder only its last part.
 */
export function sessionStartLine(
  message: Extract<RuntimeControlMessage, { kind: "session-start" }>,
  folder: string,
  asking: boolean,
): string {
  const account = message.claudeAccountId ?? message.codexAccountId ?? "default";
  const kind = message.teleportSessionId ? " teleport" : message.resumeSessionId ? " resume" : "";
  // A sign-in by its id too, never its name or anything of its token.
  return `session-start: ${message.backend} ${message.host ?? "terminal"}${kind} account=${account}`
    + (message.claudeSignInId ? ` sign-in=${message.claudeSignInId}` : "")
    + ` trustFolder=${message.trustFolder === true ? message.trustedWorktree ? "yes, a worktree of a trusted checkout" : "yes" : "no"} folder=${basename(folder) || folder}`
    + (message.wait ? " for an agent, waiting to see it" : "")
    + (asking ? " — asking whether to trust it first" : "");
}

/** What `trustedWorktreeTop` reads, injectable so a test can hand in its own. */
export interface WorktreeProbe {
  /** The canonical path, symlinks and `..` resolved, or null when there is none. */
  realpath(path: string): string | null;
  /** A small file's text, or null when it can't be read. */
  readFile(path: string): string | null;
  /** Whether a path is a regular file itself: not a symlink, not a folder. */
  isFile(path: string): boolean;
  /** The lines `git -C <dir> rev-parse <args…>` prints, or null when git couldn't say. */
  revParse(dir: string, args: readonly string[]): Promise<string[] | null>;
}

/** Git as `trustedWorktreeTop` runs it: rev-parse alone (no hooks), for 2 s at most, with no GIT_* of the daemon's own. */
export const gitWorktreeProbe: WorktreeProbe = {
  realpath: (path) => {
    try { return realpathSync(path); } catch { return null; }
  },
  readFile: (path) => {
    try { return readFileSync(path, "utf8"); } catch { return null; }
  },
  isFile: (path) => {
    try { return lstatSync(path).isFile(); } catch { return false; }
  },
  revParse: async (dir, args) => {
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
      const child = Bun.spawn(["git", "-C", dir, "rev-parse", ...args], {
        stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2_000,
        env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      });
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? out.split("\n").filter(Boolean) : null;
    } catch {
      return null;
    }
  },
};

/** What Codex's per-launch override (`projects."<path>"`) is never asked to carry: a quote, a backslash, a control character. */
const UNSAFE_TRUST_PATH = /["\\\u0000-\u001f\u007f]/;

/**
 * The linked git worktree `folder` is in, when the agent already trusts that repository's main checkout (`trusted`, its
 * own answer for that checkout's top-level folder): the worktree's top-level folder, and `folder`'s own canonical path,
 * which is where to launch. Decided on the canonical path, so a symlink or `..` is judged by where it leads. The
 * repository must name the worktree too (its `.git/worktrees/<name>/gitdir`, naming this folder's own `.git` file), not
 * just the folder's `.git` name the repository. A main checkout, a separate clone or a submodule (even one inside a trusted checkout), a bare
 * repository's worktree, a folder git can't read, and a path the override can't carry safely are none.
 */
export async function trustedWorktreeTop(
  folder: string,
  trusted: (dir: string) => boolean | null,
  probe: WorktreeProbe,
): Promise<{ top: string; folder: string; repo: string } | undefined> {
  const real = probe.realpath(folder);
  if (!real || UNSAFE_TRUST_PATH.test(real)) return undefined;
  const here = await probe.revParse(real, ["--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
  if (!here || here.length !== 3) return undefined;
  const [top, gitDir, commonDir] = here.map((path) => probe.realpath(path));
  // A linked worktree's git dir is its repository's `.git/worktrees/<name>`; a checkout's own is its common dir.
  if (!top || !gitDir || !commonDir || gitDir === commonDir || dirname(gitDir) !== join(commonDir, "worktrees")) return undefined;
  if (basename(commonDir) !== ".git" || UNSAFE_TRUST_PATH.test(top)) return undefined;
  // The repository's word, not the folder's (what `git worktree list` reads): it names this folder's own `.git`, a
  // file there as a linked worktree's is, not a symlink to another worktree's.
  const named = probe.readFile(join(gitDir, "gitdir"))?.trim();
  if (!named || !probe.isFile(join(top, ".git")) || probe.realpath(dirname(resolve(gitDir, named))) !== top
    || probe.realpath(resolve(gitDir, named)) !== probe.realpath(join(top, ".git"))) return undefined;
  const main = dirname(commonDir);
  const mainSays = await probe.revParse(main, ["--path-format=absolute", "--show-toplevel", "--git-dir"]);
  if (!mainSays || mainSays.length !== 2 || probe.realpath(mainSays[0]!) !== main || probe.realpath(mainSays[1]!) !== commonDir) return undefined;
  return trusted(main) === true ? { top, folder: real, repo: main } : undefined;
}

/**
 * Whether a start in `folder` is trusted: the agent's own answer (`folderTrusted`), or, for Codex in a linked git
 * worktree of a checkout Codex already trusts, yes, for this launch only: launched in the folder's canonical path, with
 * the same per-launch override a yes to the trust question gives, for that path and the worktree's top-level folder
 * (`trustedWorktree`). Nothing is written to Codex's config. 2026-12-01: the user, told of agents refused a start in
 * their worktree, said to trust them. Every start asks this: the Start sheet's and a resume's (`session-start`), an
 * agent's, and a team's members and the team before them.
 */
export async function startFolderTrust(
  options: Pick<RuntimeControlDispatchOptions, "folderTrusted" | "worktreeProbe">,
  backend: SessionBackend,
  folder: string,
  accountId?: string,
): Promise<{ trusted: boolean | null; worktree?: string; folder?: string; repo?: string }> {
  const trusted = options.folderTrusted?.(backend, folder, accountId) ?? null;
  if (trusted === true || backend !== "codex" || !options.worktreeProbe) return { trusted };
  const worktree = await trustedWorktreeTop(folder, (dir) => options.folderTrusted?.(backend, dir, accountId) ?? null, options.worktreeProbe);
  return worktree ? { trusted: true, worktree: worktree.top, folder: worktree.folder, repo: worktree.repo } : { trusted };
}

/** Apply a decoded runtime command using the daemon's process/UI operations. */
export async function applyRuntimeControlMessage(
  message: RuntimeControlMessage,
  options: RuntimeControlDispatchOptions,
): Promise<SessionControlResponse> {
  try {
    if (message.kind === "account-tools") {
      if (!options.accountTools) throw new Error("Tools management requires an updated Conch daemon");
      return await options.accountTools(message);
    }
    if (message.kind === "skills-library") {
      if (!options.skillsLibrary) throw new Error("The skills library requires an updated conch daemon");
      return await options.skillsLibrary(message);
    }
    if (message.kind === "benchmarks") {
      if (!options.benchmarks) throw new Error("Benchmarks require an updated conch daemon");
      return options.benchmarks(message);
    }
    if (message.kind === "agent-updates") {
      if (!options.agentUpdates) throw new Error("Agent updates require an updated conch daemon");
      return await options.agentUpdates(message);
    }
    if (message.kind === "login-inventory") {
      if (!options.loginInventory) throw new Error("The logins inventory requires an updated conch daemon");
      return fitLoginInventoryReply(await options.loginInventory(message));
    }
    if (message.kind === "claude-accounts" || message.kind === "codex-accounts") {
      if (!options.claudeAccounts) throw new Error("Account management requires an updated Conch daemon");
      return await options.claudeAccounts(message);
    }
    if (message.kind === "claude-session-sign-ins") {
      if (!options.claudeSessionSignIns) throw new Error("Sign-ins for single sessions need an updated conch daemon");
      return await options.claudeSessionSignIns(message);
    }
    if (message.kind === "history-page") {
      const { kind, ...request } = message;
      return await options.historyPage?.(request) ?? { kind: "history-off", error: "history is off" };
    }
    if (message.kind === "history-item") {
      const { kind, ...request } = message;
      return await options.historyItem?.(request) ?? { kind: "history-off", error: "history is off" };
    }
    if (message.kind === "resumable") {
      const result = await options.listResumable(message);
      return {
        kind: "resumable",
        sessions: result.sessions,
        complete: result.complete,
      };
    }
    if (message.kind === "agent-capabilities") {
      if (!options.readCapabilities) {
        throw new Error("agent capability inventory is unavailable");
      }
      const inventory = await options.readCapabilities(message);
      const install = await options.readInstall?.(message);
      return {
        kind: "agent-capabilities",
        inventory,
        ...(install ? { install } : {}),
      };
    }
    if (message.kind === "session-start") {
      // Ask before launching, not after. Codex stops on a full-screen trust
      // prompt in a directory it has not been told about, and a session held
      // there never starts and never registers — indistinguishable, from
      // outside, from one that failed. Unlike Claude's equivalent, this answer
      // CAN be supplied at launch, so conch offers the choice instead of
      // starting something that will sit there.
      //
      // Claude asks the same, and takes no answer at launch — so a yes here is typed into its
      // prompt once it appears (acceptClaudeTrust). Before, conch launched it anyway and the
      // app waited on a session that couldn't register until someone found the Terminal.
      //
      // About the folder it WILL run in, named or not (`sessionFolder`), and a yes is for that folder. This asked
      // only when a start named one, and the phone names none when its field is blank: such a start ran in home
      // with nothing to answer Claude's prompt (2026-10-05: the user reported that a new background session on a
      // Claude account never started, and the start sheet didn't close).
      const folder = sessionFolder(message);
      const accountId = message.claudeAccountId ?? message.codexAccountId;
      const trust = message.trustFolder === true ? undefined : await startFolderTrust(options, message.backend, folder, accountId);
      const ask = trust !== undefined && (trust.trusted === false || (message.host === "background" && trust.trusted !== true));
      // Launched where it was decided: the canonical path, which is also the path the override names.
      const launch = trust?.worktree ? { ...message, cwd: trust.folder, trustFolder: true, trustedWorktree: trust.worktree } : message;
      options.log?.(sessionStartLine(launch, folder, ask));
      // Said each time, so what the rule did can be read back.
      if (trust?.worktree) options.log?.(`trusted ${trust.worktree} for this launch: a worktree of ${trust.repo}, which ${message.backend === "codex" ? "Codex" : "Claude Code"} trusts`);
      if (ask) return { kind: "session-needs-trust", backend: message.backend, cwd: folder };
      const launched = await options.start(launch);
      return {
        kind: "session-started",
        ...(launched?.sessionId ? { sessionId: launched.sessionId } : {}),
        ...(launched?.backgroundId ? { backgroundId: launched.backgroundId } : {}),
        backend: message.backend,
        resumed: Boolean(message.resumeSessionId),
        ...(message.teleportSessionId ? { teleported: true as const } : {}),
        ...(launched?.label ? { label: launched.label } : {}),
        ...(launched?.running ? { running: launched.running } : {}),
      };
    }
    if (message.kind === "session-fork") {
      if (!options.fork) throw new Error("this daemon can't fork sessions");
      const forked = await options.fork(message.sessionId, {
        ...(message.label ? { label: message.label } : {}),
        ...(message.wait ? { wait: true } : {}),
        ...(message.startedBy ? { startedBy: message.startedBy } : {}),
      });
      return {
        kind: "session-forked",
        sessionId: message.sessionId,
        ...(forked.notCarriedOver.length ? { notCarriedOver: forked.notCarriedOver } : {}),
        ...(forked.forkId ? { forkId: forked.forkId } : {}),
        ...(forked.label ? { label: forked.label } : {}),
        ...(forked.running ? { running: forked.running } : {}),
      };
    }
    if (message.kind === "session-close") {
      const restarted = await options.close(message.sessionId, message.restart === true);
      return {
        kind: "session-closed",
        sessionId: message.sessionId,
        ...(message.restart ? { restarted: true as const } : {}),
        ...(restarted?.notCarriedOver.length ? { notCarriedOver: restarted.notCarriedOver } : {}),
        ...(restarted?.note ? { note: restarted.note.slice(0, 600) } : {}),
      };
    }
    if (message.kind === "config-toggle") {
      // Planned fresh on every request, so the diff is against the file as it
      // is now. An apply that carries the preview's hash refuses when the file
      // moved in between — the preview is then a stale promise, not a plan.
      const plan = planToggle(message, options.configWrite?.homes);
      if (!message.preview && message.expectBeforeHash !== undefined && message.expectBeforeHash !== plan.beforeHash) {
        throw new Error(`${plan.file} changed since the preview; ask for a new preview.`);
      }
      const applied = message.preview ? null : applyPlan(plan, options.configWrite?.io);
      return {
        kind: "config-toggle",
        file: plan.file,
        diff: plan.diff,
        beforeHash: plan.beforeHash,
        applied: applied !== null,
        ...(applied?.backup ? { backup: applied.backup } : {}),
        appliesNextSession: true,
      };
    }
    if (message.kind === "config-rollback") {
      return { kind: "config-rollback", ...rollbackFile(message.file, options.configWrite?.io) };
    }
    if (message.kind === "terminal-screen") {
      return await options.terminalScreen?.(message)
        ?? { kind: "terminal-screen", sessionId: message.sessionId, host: "none", reason: "This conch can't mirror terminals." };
    }
    if (message.kind === "terminal-focus") {
      return await options.terminalFocus?.(message)
        ?? { kind: "terminal-focus", sessionId: message.sessionId, focused: false, reason: "This conch can't open terminals." };
    }
    if (message.kind === "session-open-app") {
      return await options.openSessionApp?.(message)
        ?? { kind: "session-open-app", sessionId: message.sessionId, opened: false, reason: "Update conch on your Mac to open app-hosted chats." };
    }
    await options.report(message);
    return { kind: "app-error-ack" };
  } catch (error) {
    if (message.kind === "history-page" || message.kind === "history-item") {
      return { kind: "history-error", code: "unavailable", error: "history is unavailable" };
    }
    return sessionCommandError(error);
  }
}

const TURN_EVENT_TYPES = new Set<TurnEvent["type"]>([
  "inject",
  "interrupt",
  "turn-end",
  "review-published",
  "needs-you",
  "wake",
  "recite",
  "spacebar",
  "pause",
  "resume",
  "speak",
  "working",
  "session-start",
]);

const SPARSE_TURN_EVENT_TYPES = new Set<TurnEvent["type"]>([
  // Stopping a session needs only to know WHICH session; the label and the
  // announce text every other event carries would be ceremony.
  "interrupt",
  "wake",
  "recite",
  "spacebar",
  "pause",
  "resume",
]);

export type SocketTurnEventValidation =
  | { ok: true; value: TurnEvent }
  | { ok: false; err: string };

export type PublishedInjectScope =
  | { ok: true; value: TurnEvent }
  | { ok: false; err: string };

type PublishedInjectRows = { rows: ReadonlyArray<Pick<PublishedState["rows"][number], "id" | "label">> };

/** Replace every caller-controlled routing field with daemon-owned session data. */
export function scopePublishedInjectEvent(
  event: TurnEvent,
  published: PublishedInjectRows | null,
  canonical: {
    label?: string;
    cwd?: string;
    pid?: number;
    transcriptPath?: string;
  } = {},
  now = Date.now(),
): PublishedInjectScope {
  const sessionId = event.sessionId.trim();
  const suppliedLabel = event.label.trim();
  const announce = event.announce.trim();
  if (!sessionId) return { ok: false, err: "sessionId is required for inject" };
  if (!suppliedLabel) return { ok: false, err: "label is required for inject" };
  if (!announce) return { ok: false, err: "announce is required for inject" };
  const row = published?.rows.find((candidate) => candidate.id === sessionId);
  if (!row) return { ok: false, err: "inject target is not a live published session" };

  const {
    pid: _callerPid,
    cwd: _callerCwd,
    transcriptPath: _callerTranscriptPath,
    eventAt: _callerEventAt,
    ...safe
  } = event;
  return {
    ok: true,
    value: {
      ...safe,
      sessionId,
      label: canonical.label?.trim() || row.label || suppliedLabel,
      announce,
      eventAt: now,
      ...(canonical.cwd ? { cwd: canonical.cwd } : {}),
      ...(canonical.pid !== undefined ? { pid: canonical.pid } : {}),
      ...(canonical.transcriptPath ? { transcriptPath: canonical.transcriptPath } : {}),
    },
  };
}

/**
 * An AskUserQuestion call carries at most 4 questions of at most 4 options;
 * the bounds leave room without letting a picker's digits run past 9. Typed
 * words are one line: a newline would be a Return. Choices AND words are one
 * multiSelect answer (ticked options beside words of your own); whether the
 * question takes that is the picker's keys' business (`claudeQuestionKeys`).
 */
function questionAnswersError(answers: unknown): string | undefined {
  if (!Array.isArray(answers) || answers.length < 1 || answers.length > 8) return "answers must be 1-8 answers";
  for (const answer of answers) {
    if (!socketRecord(answer)) return "each answer must be an object";
    const hasChoices = answer.choices !== undefined;
    const hasText = answer.text !== undefined;
    if (!hasChoices && !hasText) return "each answer has choices, text, or both";
    if (hasChoices) {
      const choices = answer.choices;
      if (!Array.isArray(choices) || choices.length < 1 || choices.length > 8
        || !choices.every((choice) => Number.isInteger(choice) && choice >= 0 && choice <= 7)
        || new Set(choices).size !== choices.length) {
        return "choices must be 1-8 distinct option indexes from 0 to 7";
      }
    }
    if (hasText && (typeof answer.text !== "string" || !answer.text.trim() || answer.text.length > 4000
      || /[\u0000-\u001f\u007f]/.test(answer.text))) {
      return "text must be one line of 1-4000 characters";
    }
  }
}

function socketRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate and normalize the newline-delimited TurnEvent wire shape. */
export function validateSocketTurnEvent(value: unknown): SocketTurnEventValidation {
  if (!socketRecord(value)) return { ok: false, err: "turn event must be a JSON object" };
  if (typeof value.type !== "string" || !TURN_EVENT_TYPES.has(value.type as TurnEvent["type"])) {
    return { ok: false, err: "turn event type is missing or unknown" };
  }
  const type = value.type as TurnEvent["type"];

  for (const field of ["sessionId", "label", "cwd", "announce", "transcriptPath", "ntype", "voice"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      return { ok: false, err: `${field} must be a string` };
    }
  }
  for (const field of ["pid", "mark", "eventAt"] as const) {
    if (
      value[field] !== undefined
      && (typeof value[field] !== "number" || !Number.isFinite(value[field]))
    ) {
      return { ok: false, err: `${field} must be a finite number` };
    }
  }
  if (value.backgroundWork !== undefined && value.backgroundWork !== true) {
    return { ok: false, err: "backgroundWork must be true when present" };
  }
  // The daemon's own mark on `conch message`'s delivery (peer-message-send.ts): a socket that set it would skip the
  // framing that names the sender and the limits on how often.
  if (value.peer !== undefined) return { ok: false, err: "peer is set by conch message, never by a client" };
  if (value.review !== undefined) {
    if (!socketRecord(value.review) || typeof value.review.summary !== "string") {
      return { ok: false, err: "review must contain a string summary" };
    }
    if (value.review.link !== undefined && typeof value.review.link !== "string") {
      return { ok: false, err: "review link must be a string" };
    }
    if (value.review.scene !== undefined) {
      const scene = checkReviewScene(value.review.scene, value.review.link !== undefined);
      if (!scene.ok) return { ok: false, err: `review ${scene.reason}` };
      // Only a publication files marks, and only its filing checks their images (voice-loop `publishReview`).
      if (scene.scene.marks && type !== "review-published") return { ok: false, err: "review scene marks are only for review-published" };
    }
    // The same rules `review_to_front` applies; the link itself is checked where it is filed,
    // which can reach the filesystem (voice-loop `vettedReviewLink`).
    if (value.review.kind !== undefined) {
      if (!isDeliverableKind(value.review.kind)) return { ok: false, err: "review kind is not a deliverable kind" };
      const refusal = deliverableKindRefusal(value.review.kind, value.review.link !== undefined);
      if (refusal) return { ok: false, err: `review ${refusal}` };
    }
    if (value.review.focus !== undefined) {
      // The shape alone: whether each path is inside the folder is the disk's question, asked where it is filed.
      const focus = checkFocusShape(value.review.focus);
      if (!focus.ok) return { ok: false, err: `review ${focus.reason}` };
      if (value.review.link === undefined) return { ok: false, err: "review focus needs a folder link" };
      if (type !== "review-published") return { ok: false, err: "review focus is only for review-published" };
    }
    if (value.review.key !== undefined) {
      const key = typeof value.review.key === "string" ? sanitizeReviewSummary(value.review.key, Infinity) : "";
      if (!key || key.length > ARTIFACT_KEY_MAX || key !== value.review.key) {
        return { ok: false, err: `review key must be one printable line of 1-${ARTIFACT_KEY_MAX} characters` };
      }
    }
    // Why the Stop hook dropped the marker's link, for the person: words only, never a link.
    if (value.review.linkRefused !== undefined) {
      const note = typeof value.review.linkRefused === "string" ? sanitizeReviewSummary(value.review.linkRefused, Infinity) : "";
      if (!note || note.length > LINK_REFUSED_MAX || note !== value.review.linkRefused) {
        return { ok: false, err: `review linkRefused must be one printable line of 1-${LINK_REFUSED_MAX} characters` };
      }
      if (value.review.link !== undefined) return { ok: false, err: "review linkRefused is for a link that was not published, so it comes without one" };
      if (type !== "turn-end") return { ok: false, err: "review linkRefused is only for turn-end" };
    }
    // The agent is waiting on the person's yes (review-approval.ts): the rule `review_to_front` applied, held to the
    // label as it cleaned it, and only on a publication. 2026-10-05: Approve is offered only when an agent asks.
    if (value.review.approval !== undefined) {
      const approval = checkApprovalRequest(value.review.approval, { exact: true });
      if (!approval.ok) return { ok: false, err: `review ${approval.reason}` };
      if (type !== "review-published") return { ok: false, err: "review approval is only for review-published" };
    }
    // The folders that hold a filing's files are the daemon's finding (voice-loop `filedRoots`), never an event's.
    if (value.review.roots !== undefined) return { ok: false, err: "review roots are set by the daemon, not sent" };
    // So is what a login-wall check found (page-access.ts): a snapshot named on the socket would be a file for the
    // phone's `/file` to serve that no check of the daemon's ever drew.
    for (const field of ["snapshot", "access"] as const) {
      if (value.review[field] !== undefined) return { ok: false, err: `review ${field} is set by the daemon, not sent` };
    }
  }
  if (type === "review-published" && value.review === undefined) {
    return { ok: false, err: "review is required for review-published" };
  }

  // Hook/state traffic and explicit speech retain the original complete shape.
  // Dashboard controls are intentionally sparse and normalized for the daemon.
  if (!SPARSE_TURN_EVENT_TYPES.has(type)) {
    for (const field of ["sessionId", "label", "announce"] as const) {
      if (typeof value[field] !== "string") {
        return { ok: false, err: `${field} is required for ${type}` };
      }
      if (type === "inject" && value[field].trim().length === 0) {
        return { ok: false, err: `${field} must not be empty for inject` };
      }
    }
  } else if (
    (type === "wake" || type === "recite" || type === "interrupt")
    && typeof value.sessionId !== "string"
  ) {
    return { ok: false, err: `sessionId is required for ${type}` };
  }

  // `origin` decides whether manual mode will open the mic, so it is the one
  // field where a malformed value must not be carried through as truthy junk.
  if (value.origin !== undefined && value.origin !== "user" && value.origin !== "agent") {
    return { ok: false, err: "origin must be \"user\" or \"agent\"" };
  }
  if (value.compose !== undefined && value.compose !== true) {
    return { ok: false, err: "compose must be true when present" };
  }
  if (value.askedBy !== undefined && (type !== "speak" || typeof value.askedBy !== "string" || !value.askedBy || value.askedBy.length > 200)) {
    return { ok: false, err: "askedBy is a session id, on speak" };
  }
  if (value.awaitDelivery !== undefined && value.awaitDelivery !== true) {
    return { ok: false, err: "awaitDelivery must be true when present" };
  }
  if (value.awaitVerdict !== undefined && (value.awaitVerdict !== true || type !== "review-published")) {
    return { ok: false, err: "awaitVerdict is true, on review-published only" };
  }
  if (value.awaitAccess !== undefined && (value.awaitAccess !== true || value.awaitVerdict !== true)) {
    return { ok: false, err: "awaitAccess is true, with awaitVerdict only" };
  }
  if (value.approval !== undefined) {
    // From the PermissionRequest hook: what a dialog is asking, shown and spoken, never typed.
    const approval = value.approval;
    if (type !== "needs-you" || !socketRecord(approval)
      || !["id", "name", "summary"].every((field) => typeof approval[field] === "string"
        && (approval[field] as string).length > 0 && (approval[field] as string).length <= 2000)) {
      return { ok: false, err: "approval must be { id, name, summary } on needs-you" };
    }
  }
  if (value.asking !== undefined) {
    // From the PermissionRequest hook: the questions a picker on screen is asking.
    const asking = value.asking;
    const questions = socketRecord(asking) && Array.isArray(asking.questions) ? asking.questions : null;
    if (type !== "needs-you" || !socketRecord(asking) || typeof asking.id !== "string" || !asking.id
      || asking.id.length > 200 || !questions || questions.length < 1 || questions.length > 8
      || agentQuestions({ questions }).length !== questions.length) {
      return { ok: false, err: "asking must be { id, questions } on needs-you" };
    }
  }
  if (value.approve !== undefined) {
    const approve = value.approve;
    if (type !== "inject") return { ok: false, err: "approve is only for inject" };
    if (value.answers !== undefined) return { ok: false, err: "an inject answers a question or a permission, not both" };
    // No "always": what it grants differs per tool and can't be shown before it is pressed.
    if (!socketRecord(approve) || !["once", "deny"].includes(approve.kind as string)
      || typeof approve.id !== "string" || !approve.id || approve.id.length > 200) {
      return { ok: false, err: "approve must be { kind: once | deny, id }" };
    }
  }
  if (value.answers !== undefined) {
    const err = type === "inject" ? questionAnswersError(value.answers) : "answers are only for inject";
    if (err) return { ok: false, err };
  }
  // A fingerprint, never words (`delivery-evidence.ts`): the hook says which prompt it saw submitted.
  if (value.promptDigest !== undefined && (type !== "working" || typeof value.promptDigest !== "string"
    || !PROMPT_DIGEST.test(value.promptDigest))) {
    return { ok: false, err: "promptDigest is a 16-hex fingerprint, on working" };
  }
  // The chief of staff's own words, from its hook, with their fingerprint (chief-inbox.ts `capturePrompt`). Whether the
  // sender is the chief is the daemon's to say, from its own record.
  if (value.prompt !== undefined && (type !== "working" || typeof value.prompt !== "string" || !value.prompt.trim()
    || value.prompt.length > INBOX_LIMITS.text || value.promptDigest === undefined)) {
    return { ok: false, err: `prompt is 1-${INBOX_LIMITS.text} characters, with promptDigest, on working` };
  }
  // Whose an inject's words are is the daemon's finding (`socketSendOrigin`), never a client's claim.
  if (value.sendOrigin !== undefined) return { ok: false, err: "sendOrigin is set by the daemon, never by a client" };
  if (value.chiefNotice !== undefined) return { ok: false, err: "chiefNotice is set by the daemon, never by a client" };
  if (value.heardOverSound !== undefined) return { ok: false, err: "heardOverSound is set by the daemon, never by a client" };
  if (value.composer !== undefined && (type !== "inject" || value.composer !== true)) return { ok: false, err: "composer is true when present, on inject" };
  if (value.phoneProof !== undefined && (type !== "inject" || typeof value.phoneProof !== "string")) {
    return { ok: false, err: "phoneProof is the phone bridge's, on inject" };
  }
  // Codex's turn id, from its Stop hook: an id, never words, and only on the turn it ended (`CodexTurnsSaid`).
  if (value.turnId !== undefined && (type !== "turn-end" || typeof value.turnId !== "string"
    || !CODEX_TURN_ID.test(value.turnId))) {
    return { ok: false, err: "turnId is 1-128 letters, digits, dot, dash, colon or underscore, on turn-end" };
  }
  if (value.startSource !== undefined && (type !== "session-start" || !isSessionStartSource(value.startSource))) {
    return { ok: false, err: "startSource is startup, resume, clear or compact, on session-start" };
  }
  // The sign-in a session was launched with, from its marker (claude-session-sign-ins.ts): an id, never a token.
  if (value.claudeSignIn !== undefined && ((type !== "session-start" && type !== "working") || !validAccountId(value.claudeSignIn))) {
    return { ok: false, err: "claudeSignIn is a sign-in id, on session-start or working" };
  }
  if (value.questionId !== undefined && (value.answers === undefined || typeof value.questionId !== "string"
    || !value.questionId || value.questionId.length > 300)) {
    return { ok: false, err: "questionId names the question answers are for" };
  }
  // Bounded and plain, because this id is echoed into published state, which every client
  // this Mac serves can read. A send may carry one; hooks and the CLI never do.
  if (value.opId !== undefined
    && (typeof value.opId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(value.opId))) {
    return { ok: false, err: "opId must be 1-64 characters of letters, digits, dot, dash or underscore" };
  }

  return {
    ok: true,
    value: {
      ...value,
      type,
      sessionId: typeof value.sessionId === "string" ? value.sessionId : "",
      label: typeof value.label === "string" ? value.label : "",
      announce: typeof value.announce === "string" ? value.announce : "",
    } as TurnEvent,
  };
}

/**
 * A phone's inject or route action with the daemon's secret, added by its forwarder once the bridge has authenticated
 * the phone (daemon.ts `forwardControl`). Anything else goes through as it came.
 */
export function phoneStamped(line: string, proof: string): string {
  try {
    const outer = JSON.parse(line) as unknown;
    const enveloped = socketRecord(outer) && outer.kind === "control-envelope";
    const body = enveloped ? outer.body : outer;
    if (!socketRecord(body) || (body.type !== "inject" && body.kind !== "chief-route-cancel" && body.kind !== "chief-route-take-back" && body.kind !== "chief-item-approve")) return line;
    const stamped = { ...body, phoneProof: proof };
    return JSON.stringify(enveloped ? { ...outer, body: stamped } : stamped);
  } catch {
    return line;
  }
}

/**
 * What the control server proved of the connection an inject came on (`InjectSender`): whether it is conch's signed
 * Mac app (app-peer.ts `AppPeers`, asked only of a send that says it is the app's), and whether it is this daemon's
 * own, as its phone forwarder's is (the kernel's peer pid; any connection while no peer can be proved this run).
 */
export interface InjectSender { app: boolean; daemon: boolean }

/** How long a send that says it is the app's waits for that to be proved; past it, it goes in as nobody's. */
export const APP_SEND_PROOF_MS = 1_000;

/**
 * Whose a socket's inject is (chief-inbox.ts `SendOrigin`): the user's only when it is the words of a composer, from
 * where that composer is.
 *
 * The phone's carries this daemon's secret, which only the daemon's own forwarder holds, on the daemon's own connection
 * (`sender.daemon`), and is its composer's when it carries the outbox's id for a message (`opId`) and answers no
 * question or permission: the phone's other sends (a deliverable's "start the server", an answer's summary of options
 * an agent wrote) carry none. The Mac app's composer says so itself (`composer`), on a send that waits to hear it
 * delivered (`awaitDelivery`), and is the app's only from a connection proved to be the signed app's (`sender.app`);
 * the app's other sends (prompts it words around a page, an annotation, a skill's Try, and the composer of an app from
 * before it said so) are `mac-app`: never his, and said to him when one is taken (chief-inbox.ts `captureVerdict`). A
 * send shaped as the app's from anything else is `unverified`, delivered as typed and never his; one stamped as the
 * phone's from anything but the daemon, and any other inject, is nobody's.
 */
export function socketSendOrigin(event: TurnEvent, proof: string, sender: InjectSender = { app: false, daemon: false }): TurnEvent {
  if (event.type !== "inject") return event;
  const { phoneProof, sendOrigin: _claimed, heardOverSound: _heard, ...rest } = event;
  const plain = !rest.answers && !rest.approve;
  const origin: SendOrigin = phoneProof !== undefined
    ? (phoneProof !== proof || !sender.daemon ? "unknown" : plain && rest.opId ? "phone-composer" : "conch")
    : !rest.awaitDelivery ? "unknown"
    : !sender.app ? "unverified"
    : plain && rest.composer ? "mac-composer" : plain ? "mac-app" : "conch";
  return { ...rest, sendOrigin: origin };
}

/** One boundary for hostile socket input plus daemon-owned phone inject routing. */
export function validateAndScopeSocketTurnEvent(
  value: unknown,
  published: Pick<PublishedState, "rows"> | null,
  canonicalFor: (sessionId: string) => {
    cwd?: string;
    pid?: number;
    transcriptPath?: string;
  } = () => ({}),
  now = Date.now(),
): SocketTurnEventValidation {
  const validated = validateSocketTurnEvent(value);
  if (!validated.ok || validated.value.type !== "inject") return validated;
  const sessionId = validated.value.sessionId.trim();
  const row = published?.rows.find((candidate) => candidate.id === sessionId);
  return scopePublishedInjectEvent(
    validated.value,
    published,
    row ? { label: row.label, ...canonicalFor(sessionId) } : {},
    now,
  );
}

export interface TargetedAudioCommandContext {
  session?: Pick<SessionInfo, "cwd" | "pid"> | null;
  known?: TurnEvent | null;
  label?: string;
  transcriptPath?: string;
}

/** Fill the daemon-owned routing metadata omitted by lightweight dashboard clients. */
export function enrichTargetedAudioCommand(
  event: InstantAudioCommand,
  context: TargetedAudioCommandContext,
): InstantAudioCommand {
  const known = context.known ?? undefined;
  const session = context.session ?? undefined;
  const transcriptPath = event.transcriptPath
    || known?.transcriptPath
    || context.transcriptPath;
  return {
    ...known,
    ...event,
    label: event.label || context.label || known?.label || event.sessionId.slice(0, 8),
    announce: event.announce ?? "",
    cwd: event.cwd ?? session?.cwd ?? known?.cwd,
    pid: event.pid ?? session?.pid ?? known?.pid,
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(event.type === "recite" ? { mark: undefined } : {}),
  };
}

export type SocketTurnOutcome = boolean | "staged" | SendFailure | ReviewVerdict | void;

/**
 * A failure that names its cause, as `voice.handle` returns for an inject that did not land.
 * `delivered: false` is the discriminator, so a plain `false` and a named failure stay distinct.
 */
export function isSendFailure(value: unknown): value is SendFailure {
  return typeof value === "object" && value !== null && (value as SendFailure).delivered === false;
}

/**
 * The delivery answer, from whatever `voice.handle` returned.
 *
 * One mapping, used for the reply on the socket AND for the outcome published later against
 * the sender's `opId`, so a message can never be described two ways. A failure carries its
 * cause out to the client, which turns it into a sentence (ConchSendFailure); unnamed stays
 * unnamed, since an invented cause sends someone to fix the wrong thing.
 */
export function injectDeliveryReceipt(outcome: unknown, label?: string): {
  kind: "inject-done";
  delivered: boolean;
  staged?: true;
  reason?: string;
  onClipboard?: true;
  error?: string;
} {
  if (outcome === "staged") return { kind: "inject-done", delivered: false, staged: true };
  if (typeof outcome === "boolean") return { kind: "inject-done", delivered: outcome };
  if (isSendFailure(outcome)) {
    // Both apps already accept a written reason. Add the session and draft only on the presentation
    // receipt; the delivery and its journal retain the existing codes for routing and triage.
    const reason = label === undefined ? outcome.reason : dialogFailureSentence(outcome.reason, label) ?? outcome.reason;
    return {
      kind: "inject-done",
      delivered: false,
      ...(reason ? { reason } : {}),
      ...(outcome.onClipboard ? { onClipboard: true as const } : {}),
    };
  }
  return { kind: "inject-done", delivered: false, error: "delivery outcome is unknown" };
}

export interface SocketTurnEventCallbacks {
  busy(): boolean;
  /** Is a microphone actually open? Not the same question as `busy`. */
  capturing?(): boolean;
  stopSpacebar(): void;
  /** Told when a stop arrived with nothing running, so it leaves a trace. */
  droppedStop?(): void;
  setSessionPaused(sessionId: string, paused: boolean, origin?: TurnEvent["origin"]): void;
  isDismissedSession?(sessionId: string): boolean;
  enrichAudioCommand(event: InstantAudioCommand): InstantAudioCommand;
  enqueueInstant(event: InstantAudioCommand): void;
  /** Resolves when an immediate event (inject, interrupt) has been handled; an inject with whether it landed. */
  enqueue(event: TurnEvent): void | Promise<SocketTurnOutcome>;
}

/** Sparse dashboard commands carry only identity; CLI/MCP commands pre-resolve routing. */
export function isLightweightTargetedAudioCommand(event: InstantAudioCommand): boolean {
  return event.cwd === undefined
    && event.pid === undefined
    && event.transcriptPath === undefined
    && event.mark === undefined;
}

/** Route dashboard/CLI socket commands through the same instant seams as terminal keys. */
export function dispatchSocketTurnEvent(
  incoming: TurnEvent,
  callbacks: SocketTurnEventCallbacks,
): void | Promise<SocketTurnOutcome> {
  const event = incoming;
  if (event.type === "spacebar") {
    // `busy` is the DRAIN LOOP's flag, and a microphone can be open while it is
    // false — observed, not inferred: six stops in one attempt logged as
    // ignored by the line below while the mic was audibly listening. So this
    // asked "is the queue working?" when the only question that matters is
    // "is the microphone open?". (An earlier version of this comment blamed an
    // instant path that bypasses the queue; `enqueueInstant` in fact calls
    // `enqueue`, so that was wrong — the fix stands on the log, not on that
    // story.) `capturing` is the daemon's own `normalMicOpen()`, the same
    // predicate `stopReciting` uses to decide whether it is closing a mic.
    if (callbacks.busy() || callbacks.capturing?.()) callbacks.stopSpacebar();
    else callbacks.droppedStop?.();
    return;
  }

  if (event.sessionId) {
    // Nothing a dismissed session sends gets through, except where it now lives:
    // a resume moves it to a new process, and the turn held for its restore
    // must be typed into that one. `session-start` is silent and never
    // un-dismisses (voice-loop `sessionStarted`).
    if (event.type !== "session-start" && callbacks.isDismissedSession?.(event.sessionId)) {
      // A publisher waiting on its verdict hears why nothing was filed, where it used to hear "accepted".
      return event.type === "review-published"
        ? Promise.resolve(refusedVerdict("the user dismissed this session from conch, so nothing it publishes is shown until they restore it"))
        : undefined;
    }
    if (event.type === "pause" || event.type === "resume") {
      callbacks.setSessionPaused(event.sessionId, event.type === "pause", event.origin);
      return;
    }
    if (event.type === "wake" || event.type === "recite") {
      const command = event as InstantAudioCommand;
      if (isLightweightTargetedAudioCommand(command)) {
        callbacks.enqueueInstant(callbacks.enrichAudioCommand(command));
      } else {
        callbacks.enqueue(command);
      }
      return;
    }
  }

  return callbacks.enqueue(event);
}

/**
 * Is a live daemon already listening on this socket?
 *
 * The file existing means nothing — a unix socket outlives the process that
 * created it, which is why "unlink and rebind" felt safe and was not. Connect
 * instead: only an answer proves someone is home. A refusal (ECONNREFUSED)
 * means the file is a leftover and is safe to remove.
 */
export async function anotherDaemonIsListening(
  socketPath: string,
  timeoutMs = 500,
): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = connect({ path: socketPath });
    const finish = (answer: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve(answer);
    };
    // A socket that accepts but never speaks is still an owner; treat a
    // timeout as OCCUPIED rather than stale, because deleting a live
    // daemon's socket is the failure this exists to prevent.
    const timer = setTimeout(() => finish(true), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code !== "ENOENT" && error.code !== "ECONNREFUSED" && error.code !== "ENOTSOCK");
    });
  });
}

/** Claim before starting children; the probe also respects older daemons without a lock. */
export async function acquireControlOwnership(socketPath: string): Promise<SocketOwnership | null> {
  const ownership = lockSocketPath(socketPath);
  if (!ownership) return null;
  try {
    if (await anotherDaemonIsListening(socketPath)) {
      ownership.release();
      return null;
    }
    return ownership;
  } catch (error) {
    ownership.release();
    throw error;
  }
}

/** Reserved outside the legacy body so reconstructing validators cannot lose routing. */
export interface ControlEnvelope {
  kind: "control-envelope";
  ownerDeviceId?: string;
  body: unknown;
}

export type RoutingRefusal = {
  kind: "routing-error";
  code: "foreign-owner" | "invalid-envelope";
  ownerDeviceId?: string;
  error: string;
};

/** A label is presentation only; a future report may carry a separate session reference. */
export interface ControlSessionReference {
  ownerDeviceId: string;
  localSessionKey: string;
}

/** An announcement another Mac could not make itself, carried by the holder's app (C9b Cut B). */
export interface AudioPresentItem {
  /** The yielded daemon's ownerDeviceId. */
  source: string;
  seq: number;
  text: string;
  voice: string;
  label: string;
  /** The holder's app names the host; the daemon only knows the owner id. */
  host: string;
  at: number;
  session: ControlSessionReference;
}

export type DeviceCommand =
  | { kind: "audio-sink"; sink: "phone" | "mac" }
  | { kind: "phone-spoke"; reason: string; text: string }
  | { kind: "phone-device"; summary: string }
  /** The session whose conversation the phone has open, or none: it is at its list, or in the background. */
  | { kind: "phone-showing"; sessionId?: string }
  | { kind: "system-woke" }
  /** The Mac is logging out, restarting or shutting down (the app's `willPowerOffNotification`). */
  | { kind: "system-power-off" }
  /** Bring back the sessions held after a restart, or let them go (`restart-recovery.ts`). */
  | { kind: "restore-sessions"; accept: boolean }
  /** The notice that sessions came back has been read. */
  | { kind: "restore-dismissed" }
  | { kind: "phone-speaking"; speaking: boolean; label: string; session?: ControlSessionReference }
  | { kind: "open-pairing" }
  | { kind: "audio-take" }
  | { kind: "audio-yield"; holder: string; revision: number; leaseMs: number }
  | { kind: "audio-release" }
  | { kind: "audio-present"; item: AudioPresentItem };

export type AudioControlResponse =
  | { kind: "audio-ack"; revision: number; stopped?: boolean; seq?: number }
  | { kind: "audio-error"; code: "stale-revision" | "held" | "dropped" | "invalid"; revision?: number; error?: string };

export type DeviceControlResponse =
  | { kind: "audio-sink-ack"; sink: "phone" | "mac" }
  | { kind: "ack" | "phone-device-ack" | "system-woke-ack" }
  | { kind: "phone-speaking-ack"; speaking: boolean }
  | AudioControlResponse
  | PairingOpen
  | SessionError;

const AUDIO_COMMAND_KINDS = new Set(["audio-take", "audio-yield", "audio-release", "audio-present"]);

export type AudioCommandDecode =
  | { ok: true; value: Extract<DeviceCommand, { kind: `audio-${"take" | "yield" | "release" | "present"}` }> }
  | { ok: false; err: string };

/**
 * The audio-holder commands name a DEVICE, never a session, so they are decoded
 * after the owner check and before any session resolution. Strict, unlike the
 * legacy coercions below: a malformed revision must not become a grant.
 */
export function decodeAudioCommand(value: unknown): AudioCommandDecode | null {
  if (!socketRecord(value) || typeof value.kind !== "string" || !AUDIO_COMMAND_KINDS.has(value.kind)) return null;
  if (value.kind === "audio-take" || value.kind === "audio-release") return { ok: true, value: { kind: value.kind } };
  if (value.kind === "audio-yield") {
    const holder = typeof value.holder === "string" ? value.holder.trim() : "";
    if (!holder || holder === "local" || holder.length > 120) return { ok: false, err: "holder must name a device" };
    if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 0) {
      return { ok: false, err: "revision must be a non-negative integer" };
    }
    if (typeof value.leaseMs !== "number" || !Number.isFinite(value.leaseMs) || value.leaseMs <= 0) {
      return { ok: false, err: "leaseMs must be a positive number" };
    }
    return { ok: true, value: { kind: "audio-yield", holder, revision: value.revision as number, leaseMs: value.leaseMs } };
  }
  const source = typeof value.source === "string" ? value.source.trim() : "";
  if (!source || source.length > 120) return { ok: false, err: "source must name a device" };
  if (!Number.isSafeInteger(value.seq)) return { ok: false, err: "seq must be an integer" };
  const text = typeof value.text === "string" ? value.text.trim() : "";
  if (!text || text.length > 8_000) return { ok: false, err: "text must be a non-empty string" };
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return { ok: false, err: "at must be a finite number" };
  const session = socketRecord(value.session) ? value.session : {};
  const ownerDeviceId = typeof session.ownerDeviceId === "string" ? session.ownerDeviceId : "";
  const localSessionKey = typeof session.localSessionKey === "string" ? session.localSessionKey : "";
  return {
    ok: true,
    value: {
      kind: "audio-present",
      item: {
        source,
        seq: value.seq as number,
        text,
        voice: typeof value.voice === "string" ? value.voice.slice(0, 120) : "",
        label: typeof value.label === "string" ? value.label.slice(0, 120) : "",
        host: typeof value.host === "string" ? value.host.slice(0, 120) : "",
        at: value.at,
        session: { ownerDeviceId, localSessionKey },
      },
    },
  };
}

/** Keep these legacy coercions permissive: this is decoding, not a protocol upgrade. */
function decodeDeviceCommand(value: unknown): DeviceCommand | null {
  if (!socketRecord(value)) return null;
  if (value.kind === "audio-sink") {
    return { kind: value.kind, sink: value.sink === "phone" ? "phone" : "mac" };
  }
  if (value.kind === "phone-spoke") {
    return {
      kind: value.kind,
      reason: typeof value.reason === "string" ? value.reason : "unknown",
      text: typeof value.text === "string" ? value.text.slice(0, 60) : "",
    };
  }
  if (value.kind === "phone-device") {
    const sample = value;
    const mb = Number(sample.footprintMB ?? 0).toFixed(0);
    const battery = typeof sample.battery === "number"
      ? `${Math.round(sample.battery * 100)}% ${String(sample.batteryState ?? "")}`
      : String(sample.batteryState ?? "unknown");
    const minutes = Math.round(Number(sample.uptime ?? 0) / 60);
    const free = typeof sample.freeGB === "number" ? sample.freeGB : null;
    const flags = [
      sample.thermal !== "nominal" ? `thermal ${sample.thermal}` : "",
      sample.lowPower === true ? "LOW POWER MODE" : "",
      // A nearly full phone slows everything while its other readings look healthy.
      free !== null && free < 5 ? `ONLY ${free.toFixed(1)}GB FREE` : "",
    ].filter(Boolean).join(", ");
    const disk = free !== null ? ` · ${free.toFixed(1)}GB free` : "";
    return {
      kind: value.kind,
      summary: `phone: ${mb}MB · battery ${battery}${disk} · up ${minutes}m${flags ? ` · ${flags}` : ""}`,
    };
  }
  if (value.kind === "phone-showing") {
    const { sessionId } = value;
    return typeof sessionId === "string" && sessionId && sessionId.length <= 200
      ? { kind: value.kind, sessionId }
      : { kind: value.kind };
  }
  if (value.kind === "phone-speaking") {
    const speaking = value.speaking === true;
    const rawLabel = value.label;
    const label = typeof rawLabel === "string" ? rawLabel.slice(0, 120) : "";
    return { kind: value.kind, speaking, label };
  }
  if (value.kind === "system-woke" || value.kind === "open-pairing" || value.kind === "system-power-off" || value.kind === "restore-dismissed") {
    return { kind: value.kind };
  }
  if (value.kind === "restore-sessions" && typeof value.accept === "boolean") {
    return { kind: "restore-sessions", accept: value.accept };
  }
  return null;
}

export interface LocalControlSessions {
  /**
   * Resolve an incoming local address (including an agent id that names a
   * window, or a stale id that names a window parked on a background job).
   */
  resolve(value: unknown): unknown | Promise<unknown>;
  /** Current publication eligibility and canonical metadata for this local address. */
  current(sessionId: string): {
    published: boolean;
    label?: string;
    cwd?: string;
    pid?: number;
    transcriptPath?: string;
  };
}

export interface ControlApplication {
  configuration(message: ConfigControlMessage): ConfigControlResponse;
  /** `delivered` receives the typing a command set off; only an `awaitDelivery` command passes it. */
  session(message: SessionControlMessage, delivered?: SessionDelivery): SessionControlResponse;
  runtime(message: RuntimeControlMessage): SessionControlResponse | Promise<SessionControlResponse>;
  /**
   * Accept synchronously; completion of injection/interrupt is owned by the
   * daemon. The returned work is awaited only for an `awaitDelivery` inject.
   * `sender`: what this server proved of an inject's connection (`socketSendOrigin`).
   */
  turn(event: TurnEvent, sender?: InjectSender): void | Promise<unknown>;
  device(message: DeviceCommand): DeviceControlResponse;
}

export interface ControlServerOptions {
  socketPath: string;
  ownerDeviceId: string;
  log(message: string): void;
  sessions: LocalControlSessions;
  application: ControlApplication;
  /** Only a peer proved to be the signed Mac app may change authority settings. */
  configAuthority?: {
    refusal(peer: ConnectionPeer | null): Promise<string | undefined>;
    /** Whether this daemon can prove its Mac app at all (app-peer.ts `canProve`); taken for no when absent. */
    canProve?(): Promise<boolean>;
  };
  /**
   * Why the process on a connection isn't conch's signed Mac app, or nothing when it is (app-peer.ts `AppPeers`): asked
   * of an inject that says it is the app's, within `APP_SEND_PROOF_MS`. Without it no send is the app's.
   */
  macAppProof?: { refusal(peer: ConnectionPeer | null): Promise<string | undefined> };
  /** How long an `awaitDelivery` inject is held open. Tests shorten it. */
  deliveryWaitMs?: number;
  /** How long an `awaitVerdict` publication is held open for its filing (`REVIEW_VERDICT_WAIT_MS`). Tests shorten it. */
  verdictWaitMs?: number;
  /**
   * Told when the Mac app is heard from: its health check's ping (`isMacAppPing`), or a screen report, which only the
   * app sends. The daemon's evidence that the app is running (surfaces.ts `MacAppPresence`).
   */
  onMacApp?(): void;
  /**
   * Told what became of a send that carried an `opId`, including one that settles after its
   * request was answered and closed. The daemon publishes it; nothing retries on its own.
   */
  onDelivery?(delivery: PublishedDelivery): void;
  /** Told what an observer saw on screen (`screen-observation`), once it has been validated. */
  onScreenObservation?(observation: ScreenObservation): void;
  /**
   * Failure tickets (failure-tickets.ts): Settings › Failures' list and its actions, and `conch failures`. Absent: the
   * request is answered as unavailable.
   */
  failureTickets?: Pick<FailureDesk, "list" | "act">;
  /**
   * `conch agent message` (peer-message-send.ts): one session's message to another, a list of a session's messages, or
   * one shown. `peerPid` asks the kernel which process opened this connection: the sender is the session it runs under,
   * never one the request names. Absent: refused.
   */
  peerMessages?: { handle(request: PeerMessageRequest, peerPid: () => number | null): Promise<PeerMessageReply> };
  /**
   * Notices (notify-user.ts): an agent's `conch_notify`, Settings › Phone app's push key and test, and the Mac app's
   * word that it showed one. Absent: the request is answered as unavailable.
   */
  notices?(request: NoticeRequest): Promise<unknown>;
  /**
   * A bug about conch filed with `conch bug` (bug-report.ts), filed as a failure ticket and answered with its number.
   * Absent: the request is answered as unavailable.
   */
  bugReports?(request: BugReportRequest): BugReportReply;
  /**
   * The resource ledger (resource-ledger.ts): `conch resources` and the Mac app's Still running, their list, Stop, Keep
   * and Ask later, and an agent's `conch resources add`. Absent: answered as unavailable.
   */
  resources?: { handle(request: ResourceRequest): Promise<ResourceReply> };
  /**
   * Teams (team-desk.ts): Settings › Team templates' types and running teams, and `conch team`'s starts, tasks and members. Absent:
   * the request is answered as unavailable.
   */
  teams?: Pick<TeamDesk, "handle">;
  /**
   * Not in conch's two actions on an agent discovery found (elsewhere.ts): resume its conversation in a conch terminal,
   * or read its profile folder as an account. Absent: such a request is answered as unavailable.
   */
  elsewhere?: { act(request: ElsewhereRequest): Promise<Record<string, unknown>> };
  /**
   * The Mac sidebar's project teams and order (sidebar-groups.ts): saved whole and published. `edit` is an agent's list or
   * one change (`conch agent teams`), applied to the layout the daemon holds.
   */
  sidebarGroups?: { save(layout: SidebarGroups, peer: ConnectionPeer | null, parents?: ReadonlyMap<string, string | null>, inherits?: ReadonlySet<string>, base?: number): Record<string, unknown> | Promise<Record<string, unknown>>; edit?(request: FocusGroupsRequest, peerPid: () => number | null, peer: ConnectionPeer | null): Record<string, unknown> | Promise<Record<string, unknown>> };
  /** An agent's list of the sessions it started, or its close of some (agent-close.ts): the daemon checks whose they are. */
  agentSessions?(request: AgentSessionsRequest): Promise<Record<string, unknown>>;
  /**
   * `conch agent inbox`, `route` and `roster` (chief-inbox.ts, chief-route.ts), answered from the daemon's memory.
   * `peerPid` asks the kernel which process opened this connection, held to the program that connected
   * (socket-ownership.ts `askingPeer`), for the requests that must prove they are the chief's.
   */
  chiefInbox?(request: ChiefInboxRequest, peerPid: () => number | null): Record<string, unknown> | Promise<Record<string, unknown>>;
  userRoute?(request: UserRouteRequest, peer: ConnectionPeer | null): Promise<Record<string, unknown>>;
  /**
   * A failure this server answered for itself, filed as the daemon files its own (`recordDaemonError`): an inject
   * refused before the voice loop saw it, whose refusal the Mac app's socket client drops unread.
   */
  onFailure?(operation: string, message: string, sessionId?: string, state?: Record<string, unknown>): void;
  /** The Mac app's answer to a window snapshot the daemon asked for (`review-preview`, review-preview.ts). */
  onReviewPreview?(message: { request?: unknown; path?: unknown; error?: unknown }): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * `conch_capture` (page-capture.ts): an agent's `page-capture`, held open until the Mac app has drawn the page, and the
   * app's `page-capture-answer`s. A capture the agent asked to publish is filed through this server's own turn path.
   */
  pageCapture?: PageCaptureService;
  /**
   * The Workbench, conch's in-app browser (browser-workbench.ts): its profiles, agent B's `open` redirected into a tab,
   * an agent's commands (held open until the Mac app has run them), and the app's answers and its tabs' news.
   */
  browser?: BrowserService;
  /** First-run setup's requests (setup.ts): agents found and connected, a voice sample, the microphone check. */
  setup?: Setup;
  ownership?: SocketOwnership;
}

/**
 * The longest an `awaitDelivery` inject holds its socket before answering
 * `inject-accepted` (taken, still delivering). Under the phone bridge's 25 s
 * forward budget (`injectTimeoutFor`), so a slow delivery reads as "sent, not
 * yet confirmed" on the phone rather than a false "couldn't reach the Mac".
 */
export const INJECT_DELIVERY_WAIT_MS = 20_000;

/**
 * The answer to `{"kind":"ping"}`: this daemon's pid and how long it has run.
 *
 * The Mac app's liveness probe (`DaemonHost`, `DaemonHealth` in ConchDesign). A connect alone proves nothing: the
 * kernel completes one from the listen backlog while the event loop is stuck, which is how a frozen daemon passed the
 * app's old check for eight minutes on 2026-09-28. This is answered before anything else in the request, with no I/O
 * and nothing awaited, so an answer means the loop is turning and silence means it is not.
 */
export interface Pong {
  kind: "pong";
  pid: number;
  uptimeMs: number;
}

export function pong(): Pong {
  return { kind: "pong", pid: process.pid, uptimeMs: Math.round(process.uptime() * 1000) };
}

export interface ControlServer {
  /** False means another daemon already owns the path; exiting is the caller's decision. */
  start(): Promise<boolean>;
  /** Stop accepting and release the path synchronously; resolve when connections close. */
  close(): Promise<void>;
}

function isRuntimeControlCandidate(value: unknown): boolean {
  return socketRecord(value) && (
    value.kind === "account-tools" || value.kind === "claude-accounts" || value.kind === "codex-accounts" || value.kind === "session-start" || value.kind === "session-close" || value.kind === "session-fork"
    || value.kind === "claude-session-sign-ins"
    || value.kind === "login-inventory" || value.kind === "agent-updates"
    || value.kind === "skills-library" || value.kind === "benchmarks"
    || value.kind === "history-page" || value.kind === "history-item"
    || value.kind === "app-error" || value.kind === "resumable"
    || value.kind === "agent-capabilities"
    || value.kind === "config-toggle" || value.kind === "config-rollback"
    || value.kind === "terminal-screen" || value.kind === "terminal-focus"
    || value.kind === "session-open-app"
  );
}

export function createControlServer(options: ControlServerOptions): ControlServer {
  const { socketPath, log, sessions, application } = options;
  let ownership: SocketOwnership | undefined;
  let socketIdentity: { dev: number; ino: number } | undefined;
  let starting: Promise<boolean> | undefined;
  /** Said once: the kernel couldn't say who connected (`connectionPeer`). */
  let peerUnreadable = false;
  // Bind privately then rename: Node's close must never unlink a successor's path.
  const bindPath = join(dirname(socketPath), `.conch-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`);
  const unlinkOwnedSocket = (): void => {
    try {
      const current = lstatSync(socketPath);
      if (socketIdentity && current.dev === socketIdentity.dev && current.ino === socketIdentity.ino) unlinkSync(socketPath);
    } catch {}
    socketIdentity = undefined;
  };
  const server = createServer({ allowHalfOpen: true }, (sock) => {
    // Who connected, read as the connection is accepted, before that process can exec another program
    // (socket-ownership.ts `connectionPeer`). The requests that prove who is asking go by it (`asking`).
    const connected = connectionPeer(sock);
    /** The process asking on this connection, if it still runs what it connected with; why not; or null. */
    const asking = (): ConnectionPeer | { changed: string } | null => {
      if (!connected && process.platform === "darwin" && !peerUnreadable) {
        peerUnreadable = true;
        log("control: the kernel didn't say which process connected (its audit token or executable UUID), so that connection proves nobody: not the Mac app, not the chief");
      }
      return askingPeer(sock, connected);
    };
    const askingPid = (): number | null => {
      const peer = asking();
      return peer && "pid" in peer ? peer.pid : null;
    };
    /**
     * Why the process asking on this connection may not do what only conch's Mac app does (settings.ts
     * `MAC_ONLY_SETTINGS`, `MAC_ONLY_REQUESTS`), or nothing when it is the app: proved by its signature (app-peer.ts),
     * never by what the body says. The phone's requests come from this daemon's own forwarder, which is never the app.
     * Answered within the 3 s the app waits (SettingsProtocol.swift), as a layout save is (sidebar-groups.ts
     * `APP_CHECK_MS`); a check that can't run refuses.
     */
    const appRefusal = async (): Promise<{ why: string; provable: boolean } | undefined> => {
      const peer = asking();
      const authority = options.configAuthority;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<{ why: string; provable: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ why: "conch took too long to make sure this came from conch's Mac app; try again", provable: true }), 2_000);
      });
      const checked = (async () => {
        if (!authority) return { why: "this conch can't check which program asked", provable: false };
        const why = await authority.refusal(peer && "pid" in peer ? peer : null);
        if (why === undefined) return undefined;
        // Whether any process could have been proved here: no app for this daemon is a setup, not a wrong caller.
        return { why, provable: await (authority.canProve?.() ?? Promise.resolve(false)) };
      })().catch((error: unknown) => ({
        why: `conch couldn't check which program asked (${error instanceof Error ? error.message : String(error)})`, provable: true,
      }));
      return Promise.race([checked, late]).finally(() => clearTimeout(timer));
    };
    /**
     * What this connection proves of an inject's sender (`InjectSender`). Only a send that says it is the app's waits,
     * on the app's signature (cached for each app process); any other is handed on in the same turn, as it always was.
     */
    const injectSender = (event: TurnEvent): InjectSender | Promise<InjectSender> => {
      const peer = asking();
      const proved = peer && "pid" in peer ? peer : null;
      // The phone forwarder dials this socket from inside the daemon. With no peer provable this run, its stamp alone.
      const daemon = event.phoneProof !== undefined && (proved?.pid === process.pid || peerProofUnavailable() !== undefined);
      if (event.phoneProof !== undefined && !daemon) log(`a send stamped as the phone's came from pid ${proved?.pid ?? "unknown"}, not this daemon's forwarder: it is nobody's`);
      if (event.phoneProof !== undefined || event.awaitDelivery !== true) return { app: false, daemon };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(`conch took over ${APP_SEND_PROOF_MS / 1_000} s to check its signature`), APP_SEND_PROOF_MS);
      });
      return Promise.race([
        options.macAppProof?.refusal(proved)
          .catch((error: unknown) => `conch couldn't check which program sent it (${error instanceof Error ? error.message : String(error)})`)
          ?? Promise.resolve("this conch can't check which program sent it"),
        late,
      ]).finally(() => clearTimeout(timer)).then((refusal) => {
        if (refusal !== undefined) log(`a send that says it is the Mac app's goes in as typed, but as nobody's words: ${refusal}`);
        return { app: refusal === undefined, daemon };
      });
    };
    const frame = new ControlFrameReader();
    let handled = false;
    const framingError = (error: unknown): void => {
      handled = true;
      const failure = error instanceof ControlFrameError ? error : new ControlFrameError("invalid-json", "control frame is not valid JSON");
      sock.end(JSON.stringify({ kind: "protocol-error", code: failure.code, error: failure.message }) + "\n", () => sock.destroy());
    };
    sock.on("error", () => {}); // a hook killed mid-write (ECONNRESET) must not throw
    const handleLine = async (line: string): Promise<void> => {
      if (handled) return;
      handled = true;
      let response:
        | ControlResponse | DeviceControlResponse | RoutingRefusal
        | {
          kind: "inject-done"; delivered: boolean; staged?: true; error?: string;
          /** Why it did not land, and whether the words are on the Mac's clipboard. */
          reason?: string; onClipboard?: true;
        }
        | { kind: "inject-accepted" }
        | { kind: "session-delivered" }
        | ReviewVerdict | ReviewPending | undefined;
      try {
        let body: unknown;
        try { body = JSON.parse(line); } catch (error) { framingError(error); return; }
        if (socketRecord(body) && body.kind === "ping") {
          // The Mac app's health check: how the daemon knows the app is running (surfaces.ts). A timestamp, nothing awaited.
          if (isMacAppPing(body)) options.onMacApp?.();
          sock.end(JSON.stringify(pong()) + "\n");
          return;
        }
        breadcrumb(`control: ${socketRecord(body) ? String(body.kind ?? body.type ?? "?").slice(0, 40) : "?"}`);
        // C9b seam: refuse foreign owners BEFORE consulting any local state.
        // No client sends this yet. Untargeted commands still name one daemon.
        if (socketRecord(body) && body.kind === "control-envelope") {
          if (body.ownerDeviceId !== undefined && typeof body.ownerDeviceId !== "string") {
            const refusal: RoutingRefusal = {
              kind: "routing-error", code: "invalid-envelope", error: "ownerDeviceId must be a string",
            };
            sock.end(encodeControlFrame(JSON.stringify(refusal)));
            return;
          }
          if (body.ownerDeviceId !== undefined && body.ownerDeviceId !== options.ownerDeviceId) {
            const refusal: RoutingRefusal = {
              kind: "routing-error", code: "foreign-owner", ownerDeviceId: body.ownerDeviceId,
              error: "this daemon cannot route to a foreign owner",
            };
            let frame: Buffer;
            try { frame = encodeControlFrame(JSON.stringify(refusal)); }
            catch {
              // The owner ID may fill the request. Its echo must not overflow the refusal.
              const { ownerDeviceId, ...bounded } = refusal;
              frame = encodeControlFrame(JSON.stringify(bounded));
            }
            sock.end(frame);
            return;
          }
          body = body.body;
        }
        // History uses durable record identities, including sessions no longer in live state.
        if (socketRecord(body) && (body.kind === "history-page" || body.kind === "history-item")) {
          try {
            const history = await dispatchRuntimeRequest(body, (message) => application.runtime(message));
            if (history.handled) sock.end(encodeControlFrame(JSON.stringify(history.response)));
          } catch (error) {
            sock.end(encodeControlFrame(JSON.stringify({ kind: "history-error",
              code: error instanceof ControlFrameError ? "response-too-large" : "unavailable", error: "history response unavailable" })));
          }
          return;
        }
        // The logins inventory (login-inventory.ts) names no session: what is installed and signed in on this Mac, as whom.
        // The Mac app's and the CLI's to ask, never a phone's (phone-bridge.ts `MAC_APP_ONLY_KINDS`). Validated as every
        // runtime message is (settings.ts), and answered in one frame (`fitLoginInventoryReply`).
        if (socketRecord(body) && (body.kind === "login-inventory" || body.kind === "agent-updates")) {
          const inventory = await dispatchRuntimeRequest(body, (message) => application.runtime(message));
          let frame: Buffer;
          try {
            frame = encodeControlFrame(JSON.stringify(inventory.handled ? inventory.response : { kind: "session-error", error: `invalid ${String(body.kind)} request` }));
          } catch {
            frame = encodeControlFrame(JSON.stringify({ kind: "session-error", error: "the logins inventory was too large to send" }));
          }
          sock.end(frame);
          return;
        }
        // Sign-ins for single sessions (claude-session-sign-ins.ts) name no session, and an add carries a token: the Mac
        // app's alone, never a phone's (phone-bridge.ts `MAC_APP_ONLY_KINDS`), so a token never crosses the relay. Validated
        // as every runtime message is (settings.ts); its reply and its refusals never hold the token.
        if (socketRecord(body) && body.kind === "claude-session-sign-ins") {
          const signIns = await dispatchRuntimeRequest(body, (message) => application.runtime(message));
          sock.end(encodeControlFrame(JSON.stringify(signIns.handled ? signIns.response : { kind: "session-error", error: "invalid sign-in request" })));
          return;
        }
        // Failure tickets (failure-tickets.ts) name no session: Settings › Failures and `conch failures` ask for the list
        // and act on one. The Mac app's and the CLI's alone, never a phone's (phone-bridge.ts `MAC_APP_ONLY_DECODERS`).
        const tickets = decodeFailureTicketRequest(body);
        if (tickets) {
          let reply: unknown;
          if ("error" in tickets) reply = { kind: "failure-ticket-error", error: tickets.error };
          else if (!options.failureTickets) reply = { kind: "failure-ticket-error", error: "This conch has no failure tickets." };
          else if (tickets.kind === "failure-tickets") reply = options.failureTickets.list();
          else reply = await options.failureTickets.act(tickets.id, tickets.action);
          let frame: Buffer;
          try { frame = encodeControlFrame(JSON.stringify(reply)); }
          catch { frame = encodeControlFrame(JSON.stringify({ kind: "failure-ticket-error", error: "That was too large to send." })); }
          sock.end(frame);
          return;
        }
        // Notices (notify-user.ts) name no session of their own to resolve: an agent's `conch_notify` (from its MCP
        // server, which has already said which session it is), Settings › Phone app's APNs key, which goes to the
        // Keychain and never back out, and the Mac app's answers. The Mac's alone, never a phone's (phone-bridge.ts
        // `MAC_APP_ONLY_DECODERS`): a key never crosses the relay. No reply or refusal repeats a key.
        const notice = decodeNoticeRequest(body);
        if (notice) {
          let reply: unknown;
          if (!notice.ok) reply = { kind: "notice-error", error: notice.error };
          else if (!options.notices) reply = { kind: "notice-error", error: "This conch can't send notices; update it." };
          else {
            try { reply = await options.notices(notice.value); }
            catch (error) { reply = { kind: "notice-error", error: error instanceof Error ? error.message : String(error) }; }
          }
          let frame: Buffer;
          try { frame = encodeControlFrame(JSON.stringify(reply)); }
          catch { frame = encodeControlFrame(JSON.stringify({ kind: "notice-error", error: "That was too large to send." })); }
          sock.end(frame);
          return;
        }
        // A bug about conch (bug-report.ts), from `conch bug` in an agent's shell or the owner's terminal, or an agent's
        // `conch_run`: who filed it is already said (`from`), as a notice's is. The Mac's alone, never a phone's
        // (phone-bridge.ts `MAC_APP_ONLY_DECODERS`): a ticket holds every session's words, and a phone files none.
        const bug = decodeBugReportRequest(body);
        if (bug) {
          let reply: BugReportReply;
          if (!bug.ok) reply = { kind: "bug-error", error: `refused: ${bug.error}`, refused: true };
          else if (!options.bugReports) reply = { kind: "bug-error", error: "this conch can't file bugs; update it" };
          else {
            try { reply = options.bugReports(bug.value); }
            catch (error) { reply = { kind: "bug-error", error: `failed: ${error instanceof Error ? error.message : String(error)}` }; }
          }
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        // `conch agent message` (peer-message-send.ts) names its own target, and its sender is the process on this
        // connection, so it is read before session resolution, and answered once the message is delivered, held or
        // refused (or, with a wait, answered). The CLI's alone: a phone's is refused (phone-bridge.ts
        // `MAC_APP_ONLY_DECODERS`), since it would claim a session's process it isn't.
        const peerRequest = decodePeerMessageRequest(body);
        if (peerRequest) {
          const peer = asking();
          let reply: PeerMessageReply;
          if ("error" in peerRequest) reply = { kind: "peer-message-refused", code: "invalid", error: peerRequest.error };
          else if (!options.peerMessages) reply = { kind: "peer-message-refused", code: "unsupported", error: "This conch can't deliver messages between sessions." };
          else if (peer && "changed" in peer) reply = { kind: "peer-message-refused", code: "unverified-caller", error: peer.changed };
          else {
            try { reply = await options.peerMessages.handle(peerRequest, askingPid); }
            catch (error) { reply = { kind: "peer-message-refused", code: "unsupported", error: error instanceof Error ? error.message : String(error) }; }
          }
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        // The resource ledger (resource-ledger.ts) names no session: what sessions left running, and the user's word on
        // one. A stop waits for the stop. The Mac app's and the CLI's alone, never a phone's (phone-bridge.ts
        // `MAC_APP_ONLY_DECODERS`): stopping something is for someone at the Mac to decide.
        const resourceRequest = decodeResourceRequest(body);
        if (resourceRequest) {
          let reply: ResourceReply;
          if ("error" in resourceRequest) reply = { kind: "resource-error", error: resourceRequest.error };
          else if (!options.resources) reply = { kind: "resource-error", error: "This conch has no resource ledger; update it." };
          else reply = await options.resources.handle(resourceRequest);
          let frame: Buffer;
          try { frame = encodeControlFrame(JSON.stringify(reply)); }
          catch { frame = encodeControlFrame(JSON.stringify({ kind: "resource-error", error: "That was too large to send." })); }
          sock.end(frame);
          return;
        }
        // Teams (team-desk.ts) name no session: Settings › Team templates and `conch team` ask for the types and the teams running,
        // start one, pass it a task, ask for a member. The Mac app's and the CLI's, never a phone's (phone-bridge.ts
        // `MAC_APP_ONLY_DECODERS`): a start opens sessions on this Mac. A start a member waits on is answered when it runs.
        const team = decodeTeamRequest(body);
        if (team) {
          const peer = asking();
          const reply = "error" in team
            ? { kind: "team-error", code: "invalid", error: team.error }
            : !options.teams ? { kind: "team-error", code: "failed", error: "This conch has no teams." }
            : peer && "changed" in peer ? { kind: "team-error", code: "refused", error: peer.changed }
            // Who is asking is the process that opened this connection, never what the body says (team-desk.ts `origin`).
            : await options.teams.handle(team, peer);
          let frame: Buffer;
          try { frame = encodeControlFrame(JSON.stringify(reply)); }
          catch { frame = encodeControlFrame(JSON.stringify({ kind: "team-error", code: "failed", error: "That was too large to send." })); }
          sock.end(frame);
          return;
        }
        // Not in conch (elsewhere.ts) and the sidebar's groups (sidebar-groups.ts) name no session row: a resume starts
        // one and an account add changes which folders conch reads, so both are the Mac app's alone, never a phone's
        // (phone-bridge.ts `MAC_APP_ONLY_DECODERS`).
        const elsewhere = decodeElsewhereRequest(body);
        if (elsewhere) {
          const reply = "error" in elsewhere ? { kind: "elsewhere-error", error: elsewhere.error }
            : !options.elsewhere ? { kind: "elsewhere-error", error: "This conch can't act on agents outside it." }
            : await options.elsewhere.act(elsewhere).catch((error: unknown) => ({ kind: "elsewhere-error", error: error instanceof Error ? error.message : String(error) }));
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        const groups = decodeSidebarGroupsRequest(body);
        if (groups) {
          let reply: Record<string, unknown>;
          if ("error" in groups) reply = { kind: "sidebar-groups-error", error: groups.error };
          else if (!options.sidebarGroups) reply = { kind: "sidebar-groups-error", error: "This conch keeps no sidebar groups." };
          else {
            const peer = asking();
            try { reply = peer && "changed" in peer ? { kind: "sidebar-groups-error", error: peer.changed } : await options.sidebarGroups.save(groups.layout, peer, groups.parents, groups.inherits, groups.base); }
            catch (error) { reply = { kind: "sidebar-groups-error", error: error instanceof Error ? error.message : String(error) }; }
          }
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        // An agent's `conch agent teams` (sidebar-groups.ts `editSidebarGroups`): from this Mac's shells, never a phone's
        // (phone-bridge.ts `MAC_APP_ONLY_DECODERS`), which shows the groups and arranges none.
        const focus = decodeFocusGroupsRequest(body);
        if (focus) {
          let reply: Record<string, unknown>;
          if ("error" in focus) reply = { kind: "focus-groups-error", error: focus.error };
          else if (!options.sidebarGroups?.edit) reply = { kind: "focus-groups-error", error: "This conch keeps no project teams." };
          else {
            const peer = asking();
            try { reply = peer && "changed" in peer ? { kind: "focus-groups-error", error: peer.changed } : await options.sidebarGroups.edit(focus, askingPid, peer); }
            catch (error) { reply = { kind: "focus-groups-error", error: error instanceof Error ? error.message : String(error) }; }
          }
          let frame: Buffer;
          try { frame = encodeControlFrame(JSON.stringify(reply)); }
          catch { frame = encodeControlFrame(JSON.stringify({ kind: "focus-groups-error", error: "That was too large to send." })); }
          sock.end(frame);
          return;
        }
        // An agent's `conch agent started` or `conch agent close` (agent-close.ts): from this Mac's shells, never a
        // phone's (phone-bridge.ts `MAC_APP_ONLY_DECODERS`).
        const agentSessions = decodeAgentSessionsRequest(body);
        if (agentSessions) {
          const failed = (error: unknown) => ({ kind: "agent-sessions-error", error: error instanceof Error ? error.message : String(error) });
          const reply = "error" in agentSessions ? failed(agentSessions.error)
            : !options.agentSessions ? failed("This conch doesn't close sessions for agents.")
            : await options.agentSessions(agentSessions).catch(failed);
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        const userRoute = decodeUserRouteRequest(body);
        if (userRoute) {
          const failure = (error: string) => ({ kind: "chief-route-error", code: "refused", error });
          let reply: Record<string, unknown>;
          if ("error" in userRoute) reply = failure(userRoute.error);
          else if (!options.userRoute) reply = failure("This conch cannot change routes from an app.");
          else {
            const peer = asking();
            try { reply = peer && "changed" in peer ? failure(peer.changed) : await options.userRoute(userRoute, peer); }
            catch (error) { reply = failure(error instanceof Error ? error.message : String(error)); }
          }
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        // An agent's `conch agent inbox`, `route` or `roster` (chief-inbox.ts, chief-route.ts): from this Mac's shells,
        // never a phone's (phone-bridge.ts `MAC_APP_ONLY_DECODERS`). Nothing sent here makes an item or carries his words.
        const chiefInbox = decodeChiefInboxRequest(body);
        if (chiefInbox) {
          const failed = (error: unknown) => ({ kind: "chief-inbox-error", error: error instanceof Error ? error.message : String(error) });
          let reply: Record<string, unknown>;
          if ("error" in chiefInbox) reply = failed(chiefInbox.error);
          else if (!options.chiefInbox) reply = failed("This conch keeps no inbox.");
          else {
            const peer = asking();
            try { reply = peer && "changed" in peer ? failed(peer.changed) : await options.chiefInbox(chiefInbox, askingPid); }
            catch (error) { reply = failed(error); }
          }
          let frame: Buffer;
          try { frame = encodeControlFrame(JSON.stringify(reply)); }
          catch { frame = encodeControlFrame(JSON.stringify(failed("That was too large to send: show one item, by its id."))); }
          sock.end(frame);
          return;
        }
        // C9b Cut B: the audio-holder commands are decoded here, after the
        // owner check and BEFORE any session resolution — they name a device.
        // The device entry is synchronous, so the transfer flips in one tick.
        const audio = decodeAudioCommand(body);
        if (audio) {
          response = audio.ok
            ? application.device(audio.value)
            : { kind: "audio-error", code: "invalid", error: audio.err };
          sock.end(JSON.stringify(response) + "\n");
          return;
        }
        // Evidence of what is on screen, not a command to any session: validated here, before
        // session resolution, and answered at once. An observer never waits on the resolvers.
        if (socketRecord(body) && body.kind === "screen-observation") {
          const observed = validateScreenObservation(body.observation);
          let answer: { kind: "screen-ack" } | { kind: "screen-error"; error: string };
          // Only the Mac app reports what is on screen (the phone bridge refuses to forward one), so it is running.
          if (observed.ok) options.onMacApp?.();
          if (!observed.ok) answer = { kind: "screen-error", error: observed.err };
          else if (!options.onScreenObservation) answer = { kind: "screen-error", error: "screen context is unavailable" };
          else {
            options.onScreenObservation(observed.value);
            answer = { kind: "screen-ack" };
          }
          sock.end(JSON.stringify(answer) + "\n");
          return;
        }
        // A link a session opened (browser-open.ts, agent B's `open` shim): a tab of the session that ran it, found from
        // `callerPid`, or a browser-error, on which the shim opens it in the default browser instead. Answered within
        // the shim's wait (`BROWSER_OPEN_REPLY_MS`): the Workbench bounds its own lookup (`BROWSER_OPEN_RESOLVE_MS`).
        const browserOpen = decodeBrowserOpenRequest(body);
        if (browserOpen) {
          const reply: BrowserReply = "error" in browserOpen
            ? { kind: "browser-error", error: browserOpen.error }
            : options.browser
              ? await options.browser.handle(browserOpen)
              : { kind: "browser-error", error: "this conch has no browser; update it" };
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        // The Mac app's window snapshot, answering the daemon's own request: checked by the broker.
        if (socketRecord(body) && body.kind === "review-preview") {
          const answered = options.onReviewPreview ? await options.onReviewPreview(body) : { ok: false, error: "no snapshot is waiting" };
          sock.end(JSON.stringify(answered.ok ? { kind: "preview-ack" } : { kind: "preview-error", error: answered.error }) + "\n");
          return;
        }
        // An agent's page capture (page-capture.ts): answered only once the Mac app has drawn it, or said why not. Its
        // publication, when it asks for one, is filed as a socket `review-published` is below: the session resolved, the
        // event validated, handed to the turn path. Not awaited there either; the filing says what it will be.
        if (socketRecord(body) && body.kind === "page-capture") {
          // The agent hanging up (its client never half-closes) drops a capture still waiting its turn.
          const gone = new AbortController();
          const hungUp = () => gone.abort();
          sock.once("end", hungUp);
          sock.once("close", hungUp);
          const reply = options.pageCapture
            ? await options.pageCapture.request(body, async (event) => {
              const turn = validateSocketTurnEvent(await sessions.resolve(event));
              if (!turn.ok) return { ok: false, error: turn.err };
              // The daemon's verdict, as `review_to_front` hears it (review-verdict.ts): a refusal is said, not dropped. The
              // filing's own wait, not a live page's: a capture is an image with no page to check, and it already took its
              // time inside the agent's (`CAPTURE_TIMEOUT_MS` + this < `CAPTURE_REPLY_MS`).
              const verdict = await verdictWithin(Promise.resolve(application.turn(turn.value)).catch(() => {
                log("a capture's publication failed to file");
              }), options.verdictWaitMs ?? REVIEW_FILING_WAIT_MS);
              return verdict?.kind === "review-refused" ? { ok: false, error: verdict.reason } : { ok: true };
            }, gone.signal)
            : { kind: "page-capture-error" as const, error: "this conch can't capture pages; update it" };
          sock.off("end", hungUp);
          sock.off("close", hungUp);
          sock.end(encodeControlFrame(JSON.stringify(reply)));
          return;
        }
        // The Mac app's answer to a capture the daemon asked it for: checked by the broker, as a snapshot's is.
        if (socketRecord(body) && body.kind === "page-capture-answer") {
          const answered = options.pageCapture ? await options.pageCapture.answer(body) : { ok: false, error: "no capture is waiting" };
          sock.end(JSON.stringify(answered.ok ? { kind: "capture-ack" } : { kind: "capture-error", error: answered.error }) + "\n");
          return;
        }
        // The Workbench (browser-workbench.ts): every kind it takes, decoded in one place, which the phone bridge refuses
        // with the same decoder. An agent's command is answered only once the Mac app has run it, or said why not.
        const browserMessage = decodeBrowserMessage(body);
        if (browserMessage) {
          let reply: BrowserReply;
          if ("refused" in browserMessage) reply = { kind: "browser-error", error: browserMessage.refused };
          else if (!options.browser) reply = { kind: "browser-error", error: "this conch has no browser; update it" };
          else reply = await options.browser.handle(browserMessage);
          let frame: Buffer;
          try {
            frame = encodeControlFrame(JSON.stringify(reply));
          } catch {
            frame = encodeControlFrame(JSON.stringify({ kind: "browser-error", error: "the page's answer was too large to send; read less of it" }));
          }
          sock.end(frame);
          return;
        }
        // First-run setup (setup.ts) names an agent or the microphone, never a session. Its long requests stream lines
        // before the reply (an installer's last words, the microphone's level), and a microphone check stops when the
        // app that asked goes away.
        const setupRequest = decodeSetupRequest(body);
        if (setupRequest) {
          let reply: SetupReply;
          if ("error" in setupRequest) reply = { kind: "setup-error", error: setupRequest.error };
          else if (!options.setup) reply = { kind: "setup-error", error: "setup is unavailable" };
          else {
            const closed = new Promise<void>((resolve) => {
              sock.once("end", () => resolve());
              sock.once("close", () => resolve());
            });
            reply = await options.setup.handle(setupRequest, (line) => {
              if (!sock.destroyed) sock.write(JSON.stringify(line) + "\n");
            }, closed);
          }
          sock.end(JSON.stringify(reply) + "\n");
          return;
        }
        const value = await sessions.resolve(body);
        // Putting a backed-up file back, and switching what sessions load, are the signed Mac app's alone (settings.ts
        // `MAC_ONLY_REQUESTS`, `appRefusal`); their reads are anyone's. Judged on the request as it would be dispatched.
        const macOnly = macOnlyRequest(value);
        if (macOnly !== undefined) {
          const refusal = await appRefusal();
          if (refusal !== undefined) {
            sock.end(JSON.stringify({ kind: "session-error", code: "mac-only", ...macOnlyRefusal(macOnly, refusal) }) + "\n");
            return;
          }
        }
        // Retain the legacy runtime-first async boundary even for other kinds.
        const runtime = await dispatchRuntimeRequest(value, (message) => application.runtime(message));
        if (runtime.handled) {
          response = runtime.response;
        } else {
          const device = decodeDeviceCommand(value);
          if (device) response = application.device(device);
          else if (isControlMessageCandidate(value)) {
            // A Mac-only setting (settings.ts `MAC_ONLY_SETTINGS`) is the signed Mac app's to change (`appRefusal`).
            if (socketRecord(value) && (value.kind === "set-config" || value.kind === "unset-config")
              && isMacOnlySetting(value.key)) {
              const refusal = await appRefusal();
              if (refusal !== undefined) {
                const error = macOnlySettingRefusal(String(value.key), { why: refusal.why });
                sock.end(JSON.stringify({ kind: "config-error", code: "mac-only-setting", error }) + "\n");
                return;
              }
            }
            const control = validateControlMessage(value);
            if (!control.ok) {
              response = {
                kind: socketRecord(value) && value.kind === "session-command" ? "session-error" : "config-error",
                error: control.err,
              };
            } else if (control.value.kind === "session-command") {
              const typing: Promise<unknown>[] = [];
              const awaitDelivery = "awaitDelivery" in control.value && control.value.awaitDelivery === true;
              response = application.session(
                control.value,
                awaitDelivery ? (work) => void typing.push(work) : undefined,
              );
              // A `/model` or `/rename` from the Mac app raises Terminal to type,
              // like its sends (`inject-done` below). The ack still goes out at
              // once, since the app shows it; then the socket waits for the typing
              // and says so, and the app takes the front back. Every other
              // sender (the CLI, the phone) keeps the lone immediate ack.
              if (typing.length > 0) {
                sock.write(JSON.stringify(response) + "\n");
                await Promise.allSettled(typing);
                response = { kind: "session-delivered" };
              }
            } else if (
              control.value.kind === "get-config" || control.value.kind === "set-config"
              || control.value.kind === "unset-config"
            ) {
              response = application.configuration(control.value);
            }
          } else {
            let turn = validateSocketTurnEvent(value);
            if (turn.ok && turn.value.type === "inject") {
              const sessionId = turn.value.sessionId.trim();
              const current = sessions.current(sessionId);
              turn = scopePublishedInjectEvent(
                turn.value,
                { rows: current.published ? [{ id: sessionId, label: current.label ?? "" }] : [] },
                current,
              );
            }
            if (!turn.ok) {
              log(`ignoring malformed event: ${turn.err}`);
              // A message someone sent, refused before delivery: filed, since the Mac app shows no reply but inject-done.
              if (socketRecord(value) && value.type === "inject") {
                options.onFailure?.("inject", `Refused before delivery: ${turn.err}`,
                  typeof value.sessionId === "string" ? value.sessionId : undefined,
                  { ...(typeof value.label === "string" ? { label: value.label } : {}), refused: true });
              }
              response = { kind: "session-error", error: turn.err };
            } else {
              // A hook's event is how setup hears from an agent for the first time (setup.ts).
              options.setup?.noteTurn(turn.value);
              const sender = turn.value.type === "inject" ? injectSender(turn.value) : undefined;
              const work = application.turn(turn.value, sender instanceof Promise ? await sender : sender);
              // `review_to_front` waits to hear whether its publication was filed, and where it can be seen, rather
              // than being told "accepted" about something the daemon then refused (review-verdict.ts). Bounded; past
              // it, the filing is still running and the answer says so.
              if (turn.value.type === "review-published" && turn.value.awaitVerdict) {
                response = await verdictWithin(work, options.verdictWaitMs ?? REVIEW_VERDICT_WAIT_MS);
              }
              // The Mac app and the phone ask to hear when the keystrokes are
              // DONE: the app to take the front back from the Terminal window
              // conch raised, the phone to show "delivered" or "not delivered".
              // Hooks and the CLI keep an immediate explicit ack. The wait is
              // bounded; past it the inject is still running and says so.
              if (turn.value.type === "inject" && turn.value.awaitDelivery) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const stillRunning = Symbol("still running");
                let outcome: unknown;
                try {
                  outcome = await Promise.race([
                    Promise.resolve(work),
                    new Promise<typeof stillRunning>((resolve) => {
                      timer = setTimeout(() => resolve(stillRunning), options.deliveryWaitMs ?? INJECT_DELIVERY_WAIT_MS);
                    }),
                  ]);
                } finally {
                  clearTimeout(timer);
                }
                // `inject-accepted` says the words were TAKEN. It has never meant they
                // landed, and the request closes here with the delivery still running — so
                // on 2026-09-16 three sends that failed afterwards had no way to say so, and
                // the phone showed them as sent. Whatever this settles as is now published
                // against the sender's own id (daemon.ts), which reaches a client long
                // after nothing is listening on this socket.
                const opId = turn.value.opId;
                const deliverySessionId = turn.value.sessionId;
                const deliveryLabel = turn.value.label;
                const settle = (settled: unknown): void => {
                  if (!opId) return;
                  options.onDelivery?.({
                    opId,
                    sessionId: deliverySessionId,
                    at: Date.now(),
                    ...injectDeliveryReceipt(settled, deliveryLabel),
                  });
                };
                if (outcome === stillRunning) {
                  // Not awaited: the answer goes out now and the truth follows it.
                  void Promise.resolve(work).then(settle, () => settle(undefined));
                  response = { kind: "inject-accepted", ...(opId ? { opId } : {}) };
                } else {
                  settle(outcome);
                  response = { ...injectDeliveryReceipt(outcome, deliveryLabel), ...(opId ? { opId } : {}) };
                }
              }
            }
          }
        }
      } catch {
        log("control request failed");
        response = { kind: "session-error", error: "control request failed" };
      }
      sock.end(JSON.stringify(response ?? { kind: "ack" }) + "\n");
    };
    sock.on("data", (data) => {
      if (handled) return;
      try {
        const line = frame.push(typeof data === "string" ? Buffer.from(data) : data);
        if (line !== undefined) void handleLine(line);
      } catch (error) { framingError(error); }
    });
    sock.on("end", () => {
      if (handled || sock.destroyed) return;
      try { frame.end(); } catch (error) { framingError(error); }
    });
  });
  server.on("error", (e) => log(`socket server error: ${e}`));

  const start = async (): Promise<boolean> => {
    ownership = options.ownership?.active ? options.ownership : await acquireControlOwnership(socketPath) ?? undefined;
    if (!ownership) return false;
    try {
      if (ownership.socketPath !== socketPath) throw new Error("socket ownership path mismatch");
      if (existsSync(socketPath)) unlinkSync(socketPath);
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error): void => { reject(error); };
        server.once("error", failed);
        server.listen(bindPath, () => {
          server.off("error", failed);
          resolve();
        });
      });
      chmodSync(bindPath, 0o600);
      socketIdentity = lstatSync(bindPath);
      renameSync(bindPath, socketPath);
      return true;
    } catch (error) {
      if (server.listening) server.close();
      unlinkOwnedSocket();
      ownership.release();
      ownership = undefined;
      throw error;
    }
  };
  return {
    start() {
      if (starting) return starting;
      if (server.listening) return Promise.resolve(true);
      return starting ??= start().finally(() => { starting = undefined; });
    },
    async close() {
      if (starting) await starting.catch(() => {});
      const closed = server.listening
        ? new Promise<void>((resolve) => server.close(() => resolve()))
        : Promise.resolve();
      unlinkOwnedSocket();
      ownership?.release();
      ownership = undefined;
      return closed;
    },
  };
}
