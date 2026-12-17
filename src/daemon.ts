import { backgroundStartupPid, backgroundTrustReport, managedBackgroundSession } from "./background-sessions.ts";
import { BackgroundGuard, backgroundServersLook } from "./background-recovery.ts";
import { processLook } from "./process-look.ts";
import { RestartGuard, bootTime } from "./restart-recovery.ts";
import { dismissedWriter, loadClosedByAgents, loadDismissed } from "./dismissed-store.ts";
import { ResourceLedger, withStillRunning, type LedgerSession } from "./resource-ledger.ts";
import { controlResource, controlSession, handleResourceRequest, loadResourceMemory, psProcessTable, RESOURCE_SAMPLE_MS, ResourceSampler, stopResource } from "./resource-sampler.ts";
import { readClaudeTitle } from "./claude-title.ts";
import { handleAccountTools } from "./account-tools.ts";
import { readBenchmarks } from "./benchmarks.ts";
import { createSkillIndexes } from "./skill-indexes.ts";
import { createSkillsLibrary, libraryHomes } from "./skills-library.ts";
import { createLoginInventory, loginProjects, loginSources } from "./login-inventory.ts";
import { accountModelCatalog, modelCatalogForSession } from "./provider-models.ts";
import { prepareClaudeHandoff, settleClaudeHandoff, claudeHandoffReceipt, requireClaudeHandoffSupport } from "./claude-account-handoff.ts";
import { launchOffRetiredProfiles } from "./retired-profile.ts";
import {
  addSessionSignIn,
  readSessionSignIns,
  readSessionSignInsQuietly,
  removeSessionSignIn,
  SIGN_IN_KEYCHAIN_SERVICE,
  SessionSignInLedger,
  setupTokenFolder,
  withSessionSignIn,
} from "./claude-session-sign-ins.ts";
import { SessionReconciler } from "./session-reconciler.ts";
import { RecordsRuntime } from "./records-runtime.ts";
import { createRecordOperation, createRecordReceiptObserver, type RecordObserver } from "./records-receipts.ts";
import { historySessionFor, recordSessionFor } from "./records-routing.ts";
import type { RecordsPriorityHints } from "./records-indexer.ts";
import { bindSessionProcess, readProcessIdentity, registryProcessAlive } from "./process-identity.ts";
import {
  createControlServer,
  acquireControlOwnership,
  type DeviceCommand,
  type DeviceControlResponse,
  type ConfigController,
  type SessionCommandDispatchOptions,
  type RuntimeControlDispatchOptions,
  type SocketTurnEventCallbacks,
  type SocketTurnOutcome,
  enrichTargetedAudioCommand,
  dispatchSocketTurnEvent,
  applySessionCommand,
  applyRuntimeControlMessage,
  applyConfigControlMessage,
  gitWorktreeProbe,
  startFolderTrust,
  scopePublishedInjectEvent,
  phoneStamped,
  socketSendOrigin,
} from "./control-server.ts";
export {
  type ConfigController,
  type SessionCommandDispatchOptions,
  dispatchSessionControlMessage,
  dispatchControlMessage,
  dispatchRuntimeControlMessage,
  validateSocketTurnEvent,
  validateAndScopeSocketTurnEvent,
  enrichTargetedAudioCommand,
  type SocketTurnEventCallbacks,
  isLightweightTargetedAudioCommand,
  dispatchSocketTurnEvent,
  anotherDaemonIsListening,
} from "./control-server.ts";
import {
  createVoiceLoop,
  idleSeconds,
  lastReplyFor,
  shouldHandleTurnAudibly,
  type AudioSink,
} from "./voice-loop.ts";
export {
  type AudioSink,
  type NameAddressRouteOptions,
  choiceReplyForConversation,
  downgradeTurnWithLiveBackgroundWork,
  listenHooks,
  reserveNormalMicForSink,
  resolveNameAddressRoute,
  resolveWakeTarget,
  shouldHandleTurnAudibly,
  startsConversationByListening,
} from "./voice-loop.ts";
import { currentTurnText } from "./transcript-turn.ts";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hostname, tmpdir, totalmem } from "node:os";
import { deviceExecutionCatalog } from "./execution-model.ts";
import { installAccountUsage, uninstallAccountUsage, clearAccountUsage, readAccountUsage, repairAccountUsage } from "./claude-account-usage.ts";
import { loadDeviceId } from "./device-identity.ts";
import { clearIdentity, startedByFromEnv, writeIdentity } from "./daemon-identity.ts";
import {
  AudioHolder,
  AudioOutbox,
  PresentedItems,
  speechAllowedHere,
  type AudioControl,
  type AudioOutboxItem,
} from "./audio-holder.ts";
import { conchHome } from "./home.ts";
import { createScreenContext, portListenerLookup, ScreenLog, screenContextFromPublished, type PublishedShowing } from "./screen-context.ts";
import type { Config } from "./config.ts";
import { CODEX_TURN_ID, type TurnEvent } from "./hook.ts";
import {
  speakCancellable as backendSpeakCancellable,
  stopSpeaking as backendStopSpeaking,
  probeTtsServer,
  probeTtsServerPresence,
  resetTtsReadiness,
  availableVoiceRing,
  clearVoiceOverride,
  setVoiceOverride,
  voiceFor,
} from "./speak.ts";
import { SpeechManager } from "./speech-manager.ts";
import { ServerSupervisor } from "./server-supervisor.ts";
import { reapOrphanedWhisper, recordSpawnedWhisper } from "./whisper-orphan.ts";
import { reapOrphanedSox } from "./sox-orphan.ts";
import { microphoneAttribution, microphoneRecorders } from "./microphone-helper.ts";
import { seashellActivity } from "./seashell-activity.ts";
import { PauseOriginLedger } from "./pause-origin.ts";
import { TtsSupervisor } from "./tts-supervisor.ts";
import { ManagedTtsWorker, TTS_WORKER_HEALTH_CHECK_MS } from "./tts-worker.ts";
import { VoiceEnvManager, voiceTestFigure, type NaturalVoicesStatus } from "./voice-env.ts";
import { hubCacheDir, modelCacheBytes, verifyModelCache } from "./voice-model-cache.ts";
import { SpeechEngineManager, speechEngineStatusPath, type SpeechEngineStatus } from "./speech-engine.ts";
import { conchTmux, resolveTmux } from "./tmux-binary.ts";
import {
  hasActiveRecorders,
  killActiveRecorders,
  spawnNarrationRecorder,
  stopSoxProcess,
} from "./listen.ts";
import {
  findTmuxPane, injectKeys, INJECT_DEBUG_LOG, INJECT_DEBUG_LOG_MAX_BYTES, onAccountQuestion, readSessionScreen, readTerminalTab, revealSessionWindow,
  withUIHold,
} from "./inject.ts";
import { createTerminalMirror } from "./terminal-mirror.ts";
import { openSessionApp } from "./session-app-open.ts";
import { adapterFor, transcriptFormatFor } from "./agent-adapter.ts";
import { providerRenameCommand, renameProviderSession } from "./provider-rename.ts";
import {
  describeNotice,
  fetchLatestVersion,
  isCheckDue,
  readVersionCheck,
  runningFromSource,
  updateNotice,
  versionCheckPath,
  writeVersionCheck,
} from "./version-check.ts";
import { CONCH_VERSION } from "./version.ts";
import { lastAssistantText, stripMarkdown, firstSentences, userRespondedSince, transcriptMark, setPromptCursorSink } from "./snippet.ts";
import { promptCursorPublisher } from "./prompt-cursor.ts";
import { PhoneUploads } from "./phone-uploads.ts";
import { createPreviewRequester, previewFolder, PreviewLimiter, WindowPreviews, type PreviewRequest } from "./review-preview.ts";
import { captureFolder, createPageCaptureService, PageCaptures, pruneCaptures, withCaptureRequests } from "./page-capture.ts";
import { accessCheckedLink, checkAnonymously, checkPageAccess, discardCapture, type AccessCheck } from "./page-access.ts";
import { captureFolderPath } from "./capture-folder.ts";
import { addBrowserProfile, cachedBrowserSignIns, readBrowserProfiles } from "./browser-profiles.ts";
import { BROWSER_ASK_CHECK_MS, BrowserWorkbench, createBrowserService, fileTabStore, withBrowserState } from "./browser-workbench.ts";
import { MCP_TOOLSET } from "./mcp-toolset.ts";
import { CODEX_THREAD_ENV, sessionForCallerPid, sessionForShell } from "./caller-session.ts";
import { CONCH_DATA } from "./config.ts";
import {
  keepConversationTails,
  publishedConversation,
  readConversationTail,
  withHeldQuestion,
  withPeerSessions,
} from "./conversation.ts";
import { peerDirectory } from "./peer-messages.ts";
import { createPeerMessenger, fileJournal, placePeerCaller, replyTailOf } from "./peer-message-send.ts";
import { SUBAGENT_ROW_PREFIX } from "./agent-activity.ts";
import type { PendingApproval } from "./approval.ts";
import { awaitForkStart, FORK_ADOPT_WITHIN_MS, forkRequest, inheritedState, pendingForkFor, type PendingFork } from "./session-fork.ts";
import { startedSessionFor } from "./session-start-wait.ts";
import { TeamDesk, teamDeskPaths, teamFolderExists } from "./team-desk.ts";
import { agentMayFill, planProjectTeam, placeProjectMember, projectTeam, UNPLACED_STARTER } from "./project-teams.ts";
import { PausedTeams, type PausedMember } from "./paused-teams.ts";
import { authorizeTeamPause, chiefClosable, placeStarted, recordedMember, starterRecords, TeamLiveness, TeamPause, type TeamPauseMember } from "./team-pause.ts";
import { checkMemberStart, type MemberStartRecords } from "./team-member-start.ts";
import { forkTeamWorktree, hasGitFile, memberWorktree, removeTeamWorktree, teamWorktree, type ForkedWorktree } from "./team-worktree.ts";
import { teamAgentChoices } from "./teams.ts";
import { APP_UNAVAILABLE, AppPeers, appSigningTeams } from "./app-peer.ts";
import { tellOfUnreviewedBuild } from "./build-provenance.ts";
import { peerProofText, peerProofUnavailable, verifyPeerProof } from "./socket-ownership.ts";
import { authorizeProjectEdit, FreshLeads, NotLaunched, type LeadStart } from "./chief-leads.ts";
import { lastTabLines, tabAgentState, terminalTabCommands } from "./agent-alive.ts";
import { MCP_TOOL_NAMES } from "./mcp-toolset.ts";
import { listMcpServerProcesses, pidAlive, readMcpServerReports, toolsStaleFor, withToolsStale, type ToolsStale } from "./mcp-servers.ts";
import {
  conchMcpFailureFor, failedServerStale, hasConchMcpServer, mcpFailureWords, RELOAD_PLUGINS, RELOAD_VERIFY_MS, repairBlocker,
  routeBlocker, submitSlashCommand, waitForServer, type McpConnectionFailure, type McpRepairAttempt,
} from "./mcp-repair.ts";
import { liveRunSessionSlots, readSwapDashboard } from "./claude-swap.ts";
import { LIMIT_LOOK_MS, LimitRecovery, type LimitSession } from "./limit-recovery.ts";
import {
  addSignedInAccountToRotation, cancelAddingAccount, defaultLoginEmail, finishAddingAccount, installClaudeSwap, listedEmails,
  removeFromRotation, RotationSupervisor, startAddingAccount, swapExecutable, switchRotation, type CommandOutcome,
} from "./claude-rotation.ts";
import { cancelClaudeWebLogin, startClaudeWebLogin } from "./claude-web-login.ts";
import { isWindowKey, parseWindowKey } from "./window-key.ts";
import { contextUsageFromLines, readTranscriptTailLines, type SessionContextUsage } from "./context-meter.ts";
import { FileMemo } from "./file-version.ts";
import { LiveActivity, withLiveActivity, type ActivitySource } from "./live-activity.ts";
import { sessionUsageLimitStopFromLines } from "./session-usage-limit.ts";
import {
  AGENT_SESSION_SETTINGS,
  driveSessionSettings,
  publishedSessionSettings,
  sessionSettingsFromLines,
  withCarriedEffort,
  type PublishedSessionSettings,
  type SessionSettingsCatalog,
  type SessionSettingsChangeState,
  type SessionSettingsSample,
} from "./session-settings.ts";
import { appendConchError, APP_ERRORS_PATH } from "./app-errors.ts";
import { conchCheckout, FailureDesk, FIX_CHECK_INTERVAL_MS, ghBranchPr, ghTicketPrs, tmuxSessionAlive } from "./failure-tickets.ts";
import { BugReportDesk } from "./bug-report.ts";
import { mcpUsagePath } from "./mcp-usage.ts";
import {
  attachTerminalSession,
  closeSession,
  readProcessArgs,
  refreshSessionForClose,
  restartRequest,
  resumeRequest,
  acceptClaudeTrust,
  sessionFolder,
  defaultTtyForPid,
  startClaudeAccountLogin,
  startClaudeSetupToken,
  startCodexAccountTerminal,
  startTerminalSession,
  placeHeldResume,
  startBackgroundSession,
  terminalSessionCommand,
  launchOnRotatingLogin,
  type StartSessionRequest,
} from "./session-lifecycle.ts";
import { backgroundHookReviewError, codexHookReview, readCodexHooks } from "./codex-hook-trust.ts";
import { SessionStartOverlay } from "./session-start-overlay.ts";
import { claudeTranscriptSince, PromptSubmissions } from "./delivery-evidence.ts";
import { TerminalComposer } from "./terminal-composer.ts";
import {
  answerableTerminalQuestion,
  TerminalQuestionController,
} from "./terminal-question.ts";
import {
  codexHomeDir,
  CodexTurnsSaid,
  detectCodexApprovals,
  detectCodexTurnEnds,
  isInterAgentEnvelope,
  readCodexTurnSnapshots,
  type CodexTurnMemory,
  hostedBySharedServer,
  CODEX_THREAD_CLOSED,
} from "./codex-threads.ts";
import { appServerHost, closeHostedCodexThread, CodexTurnRunning } from "./codex-thread-close.ts";
import { watchChangingPaths, watchSessionSources } from "./session-watch.ts";
import { settleKeptFiles } from "./kept-file.ts";
import { readState, updateState } from "./daemon-state.ts";
export { daemonStateFromUnknown } from "./daemon-state.ts";
import {
  createPhoneBridgeApplication,
  createPhoneBridgeServer,
  ensurePhoneToken,
  forwardToDaemonSocket,
  mintPairingCode,
  type PhoneBridgeApplication,
  type PhoneBridgeHandle,
} from "./phone-bridge.ts";
import {
  createPhoneRelay,
  ensureRelayPairing,
  type PhoneRelayHandle,
  type RelayPairing,
} from "./phone-relay.ts";
import { computerName, PhoneSetup, resolveComputerName } from "./phone-setup.ts";
import { refusedVerdict, type ReviewVerdict } from "./review-verdict.ts";
import { MacAppPresence, phoneSurface, type ReviewSurfaces } from "./surfaces.ts";
import { breadcrumb, loopWatchdogEnabled, startLoopWatchdog } from "./loop-watchdog.ts";
import {
  transcribeWavSegments,
  whisperServerClient,
  type WhisperRecoveryReason,
} from "./transcribe.ts";
import { setSessionVocabulary } from "./vocabulary.ts";
import { whisperComputeArgs, whisperCrashed, whisperVadArgs } from "./whisper-args.ts";
import {
  LOG_FILE,
  prepareLogFile,
  clearTheaterSelection,
  configureRenderer,
  getLiveState,
  installRendererLifecycle,
  logAbove,
  logsShown,
  onLiveChange,
  onLiveDataChange,
  openTheaterReview,
  LEGACY_REVIEWS_FILE,
  SessionsFilePublisher,
  noticeableState,
  REVIEWS_FILE,
  renderPanel,
  resizeRenderer,
  scrollTheaterPane,
  setKeybar,
  setLogsVisible,
  setState,
  shouldDispatchTerminalInput,
  theaterPointerEvent,
  type ConchState,
} from "./status.ts";
import { assertCodexAccountIdle, assertClaudeAccountIdle, accountRegistrySnapshot, accountResumableSessions, findAccountTranscript as findTranscript, sessionTranscript } from "./claude-account-sessions.ts";
import { jobHasBackgroundTasks, ParkedJobAttacher } from "./parked-jobs.ts";
import { claudeSwapRuns } from "./claude-swap-runs.ts";
import { canonicalDir, elsewhereAccountLabel, elsewhereResumeRequest, ElsewhereWatch, registeredAccount, type ElsewhereRequest } from "./elsewhere.ts";
import {
  editSidebarGroups, familyHead, FOCUS_RANK, focusPriority, hasSidebarGroups, publishedSidebarGroups, joinStartersTeam as startersTeamLayout, layoutForSave, listFocusGroups, readSidebarGroups, appLayoutSave, LayoutHistory,
  writeSidebarGroups, type FocusGroupsRequest, type SidebarGroups,
} from "./sidebar-groups.ts";
import { transcriptFolder } from "./review-roots.ts";
import { helpSessionDir } from "./help-session.ts";
import { CHIEF_SESSION_LABEL, chiefConfigDir, chiefSessionDir, isChiefFolder, syncChiefHint, teamFolderRefusal, writeChiefInstructions } from "./chief-session.ts";
import { answerChiefDigest, answerChiefInbox, ChiefCapture, chiefInboxPath, chiefRunning, chiefStartRefusal, InboxFile } from "./chief-inbox.ts";
import { publishedChiefInbox } from "./chief-inbox-summary.ts";
import { readPullRequest, reviewVersions } from "./chief-review-versions.ts";
import { userRouteControl } from "./chief-route-control.ts";
import { ChiefNotesStore, chiefNotesHistoryDir } from "./chief-notes-store.ts";
import { chiefInstructions } from "./chief-notes.ts";
import { CHIEF_OF_STAFF } from "./agent-instructions.ts";
import { ChiefWake, closedOwnerEvents, OwnersLive } from "./chief-notify.ts";
import { buildRoster, ChiefRouter, liveRouteSessions, provenCaller, routeJournal, type RouteSession, onSlowCallerWalk } from "./chief-route.ts";
import { peerDeliveryReason } from "./peer-message-send.ts";
import {
  acceptStarter, checkAgentClose, closeStarted, dropStarted, heardSinceClose, readStartedSessions, reconcileStarters, recordStarted, resumedSinceClose,
  rowAfterClose, startedUnder, writeStartedSessions,
  type AgentClose, type AgentSessionsRequest, type LiveSession, type StartedSessions,
} from "./agent-close.ts";
import { defaultCodexDir, readCodexAccounts, addCodexAccount, removeCodexAccount, requireCodexAccount, cachedCodexAccount, invalidateCodexAccount, codexAccountForLaunch } from "./codex-accounts.ts";
import { installProfileSignal } from "./daemon-profile.ts";
import { claudeAccountForLaunch, offeredClaudeAccounts, readClaudeAccounts, addClaudeAccount, removeClaudeAccount, requireClaudeAccount, cachedClaudeAccountStatus, readClaudeAccountStatus, invalidateClaudeAccountStatus, type ClaudeAccountRequest } from "./claude-accounts.ts";
import { codexHookCommand, conchInvocation, runInstall as installAccountHooks, repairConchHooks } from "./install.ts";
import { setUpSessionBrowsers } from "./browser-open.ts";
import {
  addressParkedWindow,
  labelOverrides,
  processConversation,
  sessionGoneFromSnapshot,
  sessionLabel,
  renameSessionLabel,
  subagentSessions,
  type SessionInfo,
  claudeProcessesOn,
  IncompleteReads,
} from "./sessions.ts";
import { claudeTranscriptGuess, readContinuedIn } from "./claude-title.ts";
import {
  FORGOTTEN_KEEP_MS,
  SessionLedger,
} from "./session-ledger.ts";
export { TurnEventOrder } from "./session-ledger.ts";
import { EventQueue } from "./event-queue.ts";
import { approvedInjectEvent, HeldApprovalMessages, heldDeliverable, reviewApprovalActions } from "./review-approval.ts";
export { insertQueuedEvent, takeNextQueuedEvent } from "./event-queue.ts";
import {
  activeSessionIdForRows,
  buildPanelModel,
  buildPanelRows,
  buildPublishedState,
  markReviewViewed,
  attachReviewAccess,
  UNAPPROVE_WINDOW_MS,
  attachReviewPreview,
  panelReplyText,
  numberPanelSessionRows,
  previewForPanelSelection,
  refreshPublishedConversationState,
  type NumberedPanelSessionRow,
  type PanelModel,
  type PublishedDelivery,
  type PublishedState,
} from "./panel.ts";
import { TheaterNavigation } from "./theater-navigation.ts";
import { SgrMouseParser } from "./theater-mouse.ts";
import {
  FOOTER_KEYBAR,
  THEATER_KEYBAR,
  dashboardHelpText,
  dispatchTheaterControlKey,
  type TheaterControlCallbacks,
} from "./theater-controls.ts";
import {
  InstantControls,
  markQueuedWakesForControl,
  type InstantAudioCommand,
} from "./instant-controls.ts";
import {
  flushPendingRecorderTraces,
  recorderDiagnosticsEnabled,
} from "./diagnostics.ts";
import { withNormalMicClosed } from "./audio-gate.ts";
import {
  PauseController,
  SilentPauseCoordinator,
  SettingsPauseLifecycle,
  type PauseResumeResult,
} from "./pause-controller.ts";
import {
  MicClaimPoller,
  MicClaimWatcher,
  readMicInUse,
  readOtherOutputRunning,
} from "./mic-claim.ts";
import {
  MAC_ONLY_REQUESTS,
  MAC_ONLY_SETTINGS,
  SETTING_DESCRIPTORS,
  SETTING_REGISTRY,
  configSnapshotEntry,
  loadSettingResolutions,
  loadSettingsFile,
  resolveSettingFromLoaded,
  settingsPathFor,
  unsetSetting,
  validateRuntimeControlMessage,
  writeSetting,
  type ConfigAck,
  type ConfigControlMessage,
  type ConfigControlResponse,
  type ConfigSnapshot,
  type PhoneLanMode,
  type SettingKey,
  type SettingResolution,
  type SettingValue,
} from "./settings.ts";
import { SettingsOverlay } from "./settings-overlay.ts";
import {
  RestoreSessionsOverlay,
  SessionActionsOverlay,
  type SessionActionsController,
  type SessionActionsTarget,
} from "./session-actions-overlay.ts";
import { createPublishThrottle } from "./publish-throttle.ts";
import {
  readAgentCapabilities,
  type AgentCapabilityObservation,
} from "./agent-capabilities.ts";
import { resolveAgentInstall } from "./agent-install.ts";
import { AgentUpdater, agentUpdaterDeps } from "./agent-updates.ts";
import { accessibilityTrusted } from "./accessibility.ts";
// First-run setup's requests (setup.ts), over what `conch doctor`, `conch install` and `install-plugin` already do.
import { createSetup, loginShellHas, MIC_CHECK_QUIET_WITHIN_MS, runInstallerInLoginShell } from "./setup.ts";
import { resolveAgentBinaries } from "./doctor-checks.ts";
import { codexHooksAreWiredAt, isConchHookCommand, runCodexInstall, runInstall } from "./install.ts";
import { appendCapped, childCeilingFrom, installChildCeiling, RESTART_POLICY, runawayGuards } from "./runaway.ts";
import { conchPluginServerRunnable, pluginInstalledFor, repairPluginPrograms, runInstallPlugin } from "./plugin-install.ts";
import { MacNotices, Notifier, withNotices, type NoticeRequest } from "./notify-user.ts";
import { PushDevices, tokenTail } from "./push-devices.ts";
import { loadPushKey, readPushKeyRecord, removePushKey, setPushKey } from "./push-key.ts";
import { fileSignInFailure, RotationSignInWatch, signInNotice } from "./rotation-sign-in-watch.ts";

/**
 * The turn-based voice loop.
 *
 *   IDLE -> (hook: turn ended) -> SPEAK announcement -> LISTEN (VAD window)
 *        -> INJECT transcript into that session -> IDLE
 *
 * Routing is "the mic follows the voice": whichever session most recently
 * announced owns the next utterance. The mic never opens while speaking, so
 * the loop can't hear itself. Events queue while an exchange is in flight —
 * multiple sessions finishing at once take turns, one pending event per
 * session, ordered by the live handoff policy (newest first by default). A
 * "wake" event (conch wake, or spacebar when the daemon runs in a terminal)
 * reopens the mic for the last announced session.
 */
// Manual mode survives launchd/supervisor restarts. Old state files used a
export interface ConfigControllerOptions {
  env?: Readonly<Record<string, string | undefined>>;
  settingsPath?: string;
  onLiveChange?(key: SettingKey, value: SettingValue): void;
}

function withHookDiagnostic(resolution: SettingResolution, env: string): SettingResolution {
  const caveat = `next hook — hook env (${env}) may override`;
  return {
    ...resolution,
    diagnostic: resolution.diagnostic ? `${resolution.diagnostic}; ${caveat}` : caveat,
  };
}

/**
 * Owns the daemon's authoritative live provenance. Values are assigned into the
 * existing Config object so every already-closed-over call site sees updates.
 */
export function createConfigController(cfg: Config, options: ConfigControllerOptions = {}): ConfigController {
  const env = options.env ?? process.env;
  const settingsPath = options.settingsPath ?? settingsPathFor(env);
  const initial = loadSettingResolutions({ env, settingsPath });
  const live = new Map<SettingKey, SettingResolution>();

  for (const descriptor of SETTING_DESCRIPTORS) {
    if (descriptor.apply === "hook") continue;
    live.set(descriptor.key, {
      ...initial[descriptor.key],
      value: cfg[descriptor.field] as SettingValue,
    });
  }

  const hookResolution = (key: SettingKey): SettingResolution => {
    const descriptor = SETTING_REGISTRY.get(key)!;
    const loaded = loadSettingsFile(settingsPath);
    return withHookDiagnostic(resolveSettingFromLoaded(descriptor, env, loaded, false, true), descriptor.env);
  };

  const ack = (
    message: Extract<ConfigControlMessage, { kind: "set-config" | "unset-config" }>,
    resolution: SettingResolution,
    status: ConfigAck["status"],
  ): ConfigAck => {
    const descriptor = SETTING_REGISTRY.get(message.key)!;
    return {
      kind: "config-ack",
      key: message.key,
      action: message.kind === "set-config" ? "set" : "unset",
      status,
      effective: resolution.value,
      source: resolution.source,
      ...(status === "masked" ? { env: descriptor.env } : {}),
      ...(resolution.diagnostic ? { diagnostic: resolution.diagnostic } : {}),
    };
  };

  return {
    handle(message): ConfigControlResponse {
      if (message.kind === "get-config") {
        const snapshot = Object.create(null) as ConfigSnapshot;
        for (const descriptor of SETTING_DESCRIPTORS) {
          const resolution = descriptor.apply === "hook"
            ? hookResolution(descriptor.key)
            : live.get(descriptor.key)!;
          snapshot[descriptor.key] = configSnapshotEntry(descriptor, resolution);
        }
        return { kind: "config-snapshot", snapshot, macOnlySettings: [...MAC_ONLY_SETTINGS], macOnlyRequests: [...MAC_ONLY_REQUESTS] };
      }

      const descriptor = SETTING_REGISTRY.get(message.key);
      if (!descriptor) return { kind: "config-error", error: `unknown setting "${message.key}"` };

      if (descriptor.apply === "hook") {
        const resolution = message.kind === "set-config"
          ? withHookDiagnostic(
            resolveSettingFromLoaded(
              descriptor,
              env,
              { path: settingsPath, exists: true, values: { [descriptor.key]: message.value } },
              false,
              true,
            ),
            descriptor.env,
          )
          : withHookDiagnostic(
            resolveSettingFromLoaded(
              descriptor,
              env,
              { path: settingsPath, exists: false, values: Object.create(null) as Record<string, unknown> },
              false,
              true,
            ),
            descriptor.env,
          );
        return ack(message, resolution, "hook-next");
      }

      const loaded = message.kind === "set-config"
        ? { path: settingsPath, exists: true, values: { [descriptor.key]: message.value } }
        : { path: settingsPath, exists: false, values: Object.create(null) as Record<string, unknown> };
      const resolution = resolveSettingFromLoaded(descriptor, env, loaded, true, true);
      if (descriptor.apply === "restart") {
        // Saved, and shown as saved, but the running daemon keeps what it read at start: said wherever it is read back.
        const pending = "saved; conch uses it once it restarts";
        live.set(descriptor.key, { ...resolution, diagnostic: resolution.diagnostic ? `${resolution.diagnostic}; ${pending}` : pending });
        return ack(message, resolution, "restart-next");
      }
      Object.assign(cfg, { [descriptor.field]: resolution.value });
      live.set(descriptor.key, resolution);
      options.onLiveChange?.(descriptor.key, resolution.value);
      return ack(message, resolution, message.kind === "set-config" && resolution.source === "env" ? "masked" : "applied");
    },
  };
}

/** Small state machine for the phone's client-backed audio lease. */
export class AudioSinkLease {
  #sink: AudioSink = "mac";

  get sink(): AudioSink {
    return this.#sink;
  }

  isPhone(): boolean {
    return this.#sink === "phone";
  }

  request(requested: unknown, connectedClients: number): AudioSink {
    this.#sink = requested === "phone" && connectedClients > 0 ? "phone" : "mac";
    return this.#sink;
  }

  clientsChanged(connectedClients: number): boolean {
    if (connectedClients > 0 || this.#sink === "mac") return false;
    this.#sink = "mac";
    return true;
  }
}

/**
 * Should the plaintext LAN bridge be listening?
 *
 * Turning on the encrypted relay used to leave the `0.0.0.0` HTTP server
 * listening beside it (daemon review finding 20): two ways in, one of them
 * plaintext on every network the Mac joins, when the phone only ever uses one.
 * `auto` keeps the LAN bridge for the setup that has no alternative — no relay
 * configured — and closes it the moment the relay can carry the phone instead.
 * `on` is the old always-listen behaviour, and it is what pairing a phone over
 * Wi-Fi needs. `off` never listens.
 */
export function phoneLanWanted(
  phoneEnabled: boolean,
  mode: PhoneLanMode,
  relayURL: string,
): boolean {
  if (!phoneEnabled || mode === "off") return false;
  if (mode === "on") return true;
  return relayURL.trim() === "";
}

/** Stop a disabled or wrong-port bridge before any replacement is created. */
export function retainMatchingPhoneBridge(
  bridge: PhoneBridgeHandle | null,
  enabled: boolean,
  port: number,
): PhoneBridgeHandle | null {
  if (bridge && (!enabled || bridge.port !== port)) {
    bridge.stop();
    return null;
  }
  return bridge;
}

/** Keep dismissed sessions live in the registry while omitting their dashboard rows. */
export function withoutDismissedSessions<T extends Pick<SessionInfo, "sessionId">>(
  sessions: readonly T[],
  dismissedSessionIds: ReadonlySet<string>,
): T[] {
  return sessions.filter((session) => !dismissedSessionIds.has(session.sessionId));
}

/**
 * Which sessions get a published conversation: working ones, then the most recently active.
 *
 * The budget used to be the first `limit` in REGISTRY order — Claude's pid files in directory
 * order, every Codex thread after them — which is no order a person would recognise: with six
 * Claude windows open, only two Codex sessions ever had a conversation, and a seventh window
 * took one of those away. A session outside the budget reached the Mac with no live window, and
 * the Mac drew "Nothing from … yet" over an entire conversation. Its newest activity is the
 * registry's status time or conch's own latch for it, whichever is later. Ties keep the
 * registry's order, so a quiet dashboard does not reshuffle.
 *
 * And the sessions in `shown`, what conch's own window shows, on top of those: the one being read
 * must never be the one without a window. On 2026-12-08 the user watched the newest part of a
 * session's conversation vanish from the Mac's pane, which then ended several messages back, and
 * come back the moment he sent it a message. The session had gone quiet among a dozen others
 * still working, so it fell outside the eight; with no live window the Mac draws only what its
 * record reader holds, which stops at the newest page it read when the pane opened. Sending made
 * it the latest active session, back inside. On top, not instead: no other session gives its
 * window up for it.
 */
export function sessionsToPublish<T extends Pick<SessionInfo, "sessionId" | "status" | "statusUpdatedAt">>(
  sessions: readonly T[],
  limit: number,
  latchedAt: (sessionId: string) => number | undefined = () => undefined,
  shown: ReadonlySet<string> = new Set(),
): T[] {
  const busy = (session: T) => Number(session.status === "busy");
  const lastActive = (session: T) => Math.max(session.statusUpdatedAt ?? 0, latchedAt(session.sessionId) ?? 0);
  const ranked = sessions
    .map((session, index) => ({ session, index, busy: busy(session), at: lastActive(session) }))
    .sort((a, b) => b.busy - a.busy || b.at - a.at || a.index - b.index)
    .map(({ session }) => session);
  const budget = Math.max(0, limit);
  return [...ranked.slice(0, budget), ...ranked.slice(budget).filter((session) => shown.has(session.sessionId))];
}

/**
 * The sessions someone is reading right now, which `sessionsToPublish` keeps a live conversation for whatever their
 * activity: the one conch's Mac window shows while the app runs, and the one the phone has open while it is connected.
 * The phone's was missing: on 2026-12-16 the user saw the end of a conversation there disappear and come back, the Mac's
 * fault of 2026-12-08 over again, because the daemon was never told what the phone shows.
 */
export function sessionsOnScreen(
  mac: { session?: string; running: boolean },
  phone: { session?: string; connected: boolean },
): Set<string> {
  return new Set([mac.running ? mac.session : undefined, phone.connected ? phone.session : undefined]
    .filter((session): session is string => !!session));
}

/**
 * Whether a listed session's process has ended while its row still shows (agent-close.ts `LiveSession.ended`): a Codex
 * thread no process has open, or a Claude window whose own process is gone. A background job or a parked one is not.
 */
export function sessionProcessEnded(session: Pick<SessionInfo, "backend" | "pid" | "procStart" | "jobId" | "noTerminal">): boolean {
  if (session.backend === "codex") return !session.pid && session.noTerminal === CODEX_THREAD_CLOSED;
  return !session.jobId && Boolean(session.pid) && !registryProcessAlive(session.pid, session.procStart);
}

/** Restoration only changes visibility; quiet mode is an independent choice. */
export function restoreDismissedSessionState(
  sessionId: string,
  dismissedSessionIds: Set<string>,
): boolean {
  return dismissedSessionIds.delete(sessionId);
}

/**
 * What a complete registry read says still runs, so the ledger forgets the rest: every row's id and every id the
 * registries name. Gone means the registries positively lack it: an id they still name without a row of its own (the
 * plain id two windows of one conversation share, a session conch doesn't show) is not forgotten because a listing left
 * it out.
 */
export function stillLiveSessionIds(
  rows: ReadonlyArray<Pick<SessionInfo, "sessionId">>,
  registryIds: ReadonlySet<string>,
): Set<string> {
  return new Set([...rows.map((row) => row.sessionId), ...registryIds]);
}

/**
 * One record per unresolved interval preserves the signal without adding the same row every 20 seconds.
 * A row that says why it has no pid (`noTerminal`: closed, or an app-server holds it) is not a miss.
 */
export function isMissingCodexPid(
  session: Pick<SessionInfo, "backend" | "pid" | "noTerminal">,
): boolean {
  return adapterFor(session.backend).rowsMayLackPid && !session.pid && !session.noTerminal;
}

export function shouldReportMissingCodexPid(
  session: Pick<SessionInfo, "sessionId" | "backend" | "pid" | "noTerminal">,
  reported: Set<string>,
): boolean {
  if (isMissingCodexPid(session)) {
    if (reported.has(session.sessionId)) return false;
    reported.add(session.sessionId);
    return true;
  }
  reported.delete(session.sessionId);
  return false;
}

/**
 * Every account's conch hooks and status line, pointed at a bun that still exists (`repairConchHooks`,
 * `repairAccountUsage`). A Homebrew upgrade deletes the bun they named, and every prompt in that account then failed
 * with "UserPromptSubmit hook error" while conch heard nothing from it (2026-10-03). The plugin's MCP server too, in
 * every agent's copy (`repairPluginPrograms`): the same upgrade left new sessions without conch's tools (2026-10-23).
 * Repair only, never add.
 */
async function repairHookPrograms(): Promise<void> {
  let accounts: ReturnType<typeof readClaudeAccounts>;
  try {
    accounts = readClaudeAccounts();
  } catch {
    return;
  }
  for (const account of accounts) {
    try {
      const hooks = await repairConchHooks(account.configDir);
      const status = repairAccountUsage(account);
      if (hooks || status) log(`repaired conch's ${hooks ? `${hooks} hook${hooks === 1 ? "" : "s"}` : ""}${hooks && status ? " and " : ""}${status ? "status line" : ""} in ${account.label}: their bun had moved`);
    } catch (error) {
      log(`could not repair conch's hooks in ${account.label}: ${(error as Error).message}`);
      fileDaemonFailure("hook-repair", `Could not repair conch's hooks: ${(error as Error).message}`, undefined, { account: account.id });
    }
  }
  try {
    const plugin = await repairPluginPrograms({ claudeDirs: accounts.map((account) => account.configDir), codexDir: join(conchHome(), ".codex") });
    if (plugin) log(`repaired conch's MCP server in ${plugin} plugin file${plugin === 1 ? "" : "s"}: its bun had moved`);
  } catch (error) {
    log(`could not repair conch's plugin: ${(error as Error).message}`);
  }
}

/**
 * Where a launch files what went wrong after it had already replied: `recordDaemonError` as "session-start", once
 * the daemon has one. A yes the app gave that was never typed into Claude's prompt is only known then.
 */
let reportLaunchError: (message: string, state: Record<string, unknown>) => void = () => {};

/**
 * A launch in the chief of staff's folder as the daemon makes it: its files checked and its instructions written
 * (chief-session.ts `chiefLaunchArgs`), and conch's bypass setting as it is now, unless the launch chose its own;
 * throwing when the files can't be checked. Set once the daemon holds the chief's notes; until then nothing is
 * launched in the chief's folder.
 */
let prepareChiefLaunch: (request: StartSessionRequest) => StartSessionRequest = () => {
  throw new Error("conch hasn't checked the chief of staff's files yet. Try again in a moment.");
};

/**
 * `recordDaemonError`, for code that runs before the daemon has one or outside it (a hook repair at start, the event
 * queue's catch). Until 2026-10-28 an event that threw was one log line, `error handling inject "…": Error: …`, and an
 * Allow that never reached its session said so nowhere the user could see (docs/failure-tickets.md).
 */
let fileDaemonFailure: (operation: string, message: string, sessionId?: string, state?: Record<string, unknown>) => void = () => {};

/** An event that threw, filed under its own type with the top of its stack (home shortened). */
function fileThrownEvent(event: Pick<TurnEvent, "type" | "sessionId" | "label">, error: unknown, operation: string = event.type): void {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error && error.stack
    ? error.stack.split("\n").slice(1, 6).map((line) => line.trim().split(conchHome()).join("~")).join("\n")
    : undefined;
  fileDaemonFailure(operation, message, event.sessionId || undefined, { label: event.label, threw: true, ...(stack ? { stack } : {}) });
}

/**
 * Open a session in Terminal and, for Claude in a folder you just trusted in the app, answer
 * its trust prompt there: Claude takes no such answer at launch (Codex does, as a flag).
 *
 * How that answer went is logged either way, and filed when the session is still there and still on the prompt.
 * It was fired and forgotten, so a background session left on Claude's prompt said nothing anywhere while the app
 * waited on it (2026-10-05: the user reported a background session on a Claude account that never started, and the
 * start sheet that never closed).
 */
async function launchSession(given: StartSessionRequest): Promise<void | { backgroundId?: string; tty?: string }> {
  // Any launch in the chief of staff's folder (its start, a restart, a resume, a fork) first has its files checked and
  // its instructions written from what the daemon holds; one that can't be is refused (`prepareChiefLaunch`).
  const asked = given.backend === "claude" && isChiefFolder(sessionFolder(given)) ? prepareChiefLaunch(given) : given;
  // Nothing launches in a retired profile: a restart, fork or resume that names one runs in Default, with its
  // conversation brought across first (retired-profile.ts).
  let profiles: ReturnType<typeof readClaudeAccounts> = [];
  try {
    profiles = readClaudeAccounts();
  } catch {
    // An unreadable list: a launch that names a profile says so below (`claudeAccountForLaunch`), the rest go ahead.
  }
  const { request, said } = await launchOffRetiredProfiles(asked, profiles);
  for (const line of said) log(line);
  // A background start runs in its account's home, the default one when it names none, as `startBackgroundSession`
  // launches it; a Codex one gets conch's hooks put right there too, before Codex is asked about them below.
  const background = request.host === "background";
  const codexAccount = codexAccountForLaunch(background
    ? { ...request, [`${request.backend}AccountId`]: request.claudeAccountId ?? request.codexAccountId ?? "default" }
    : request);
  if (codexAccount) await runCodexInstall(codexAccount.configDir);
  const account = claudeAccountForLaunch(request);
  if (account) {
    await installAccountHooks({ claudeDir: account.configDir });
    installAccountUsage(account);
  }
  if (background) {
    // Codex stops on its hook review until someone trusts the hooks it would run, and in the background nobody
    // can (codex-hook-trust.ts): conch's own are trusted for this launch, and any other is said before starting.
    let launch = request;
    if (codexAccount) {
      // Its private server couldn't take the lock an app-server holds, and the pane would sit on Codex's error where
      // nobody looks: refused (`placeHeldResume`).
      await placeHeldResume(request, { home: codexAccount.configDir });
      const hooks = await readCodexHooks(codexAccount, sessionFolder(request));
      if (!hooks) log(`session-start: Codex couldn't say which hooks it would run; if it asks to review them, open the startup terminal`);
      const review = codexHookReview(hooks ?? [], codexAccount.configDir, codexHookCommand());
      if (review.others.length) throw new Error(backgroundHookReviewError(review.others));
      if (review.trust) launch = { ...request, hookTrust: review.trust };
    }
    const { backgroundId, trust } = await startBackgroundSession(launch);
    void trust?.then((outcome) => {
      const report = backgroundTrustReport(backgroundId, outcome);
      log(report.line);
      if (report.error) reportLaunchError(report.error, { backgroundId, backend: request.backend, outcome });
    }, (error) => log(`trust prompt in ${backgroundId}: could not be watched (${(error as Error).message})`));
    return { backgroundId };
  }
  // A resume of a conversation an app-server holds joins it there (`placeHeldResume`), said in the log since the window
  // shares the conversation rather than owning it.
  const placed = await placeHeldResume(request, { ...(codexAccount ? { home: codexAccount.configDir } : {}) });
  if (placed.joined) log(`session-start: ${adapterFor(request.backend).displayName} app-server (pid ${placed.joined}) already holds this conversation; the window joins it there`);
  const { tty } = await startTerminalSession(placed.request);
  // The tab it opened, for a fork an agent waits on (`forkLiveSession`); every other caller reads only a background id.
  const opened = tty ? { tty } : undefined;
  if (request.trustFolder === true && adapterFor(request.backend).trustTypedAtLaunch && tty) {
    void acceptClaudeTrust(tty).then((outcome) => {
      log(`trust prompt in ${tty}: ${outcome}`);
      if (outcome === "failed") {
        reportLaunchError(`Claude's trust prompt in Terminal (${tty}) was not answered, so the session may be waiting on it there.`, { tty, backend: request.backend, outcome });
      }
    }, (error) => log(`trust prompt in ${tty}: could not be watched (${(error as Error).message})`));
  }
  return opened;
}

/** Build the external document with daemon-owned voice and priority resolution. */
/** How many sessions get a published conversation, newest-active first. */
const MAX_PUBLISHED_CONVERSATIONS = 8;
/** Agents under a session, on top of the sessions' eight: running ones first. */
const MAX_PUBLISHED_AGENT_CONVERSATIONS = 4;
/** Per-session window. Smaller than the focused one: this is every row at once. */
const PUBLISHED_CONVERSATION_WINDOW = 30;

/** What a session's transcript tail says: how full its context is, a usage limit it stopped at, its model and effort. */
interface TranscriptTailFacts {
  context: SessionContextUsage | null;
  usageLimit: { text: string; at?: number } | undefined;
  settings: SessionSettingsSample | null;
}

/**
 * How long to wait for the daemon to answer one control line.
 *
 * Injection does UI automation with confirm-and-retry; a status query does not.
 * Giving them the same budget meant the slow one reported failure while
 * succeeding.
 */
/** Queue tracing, always on: a stuck event is invisible without it. */
function traceQueue(message: string): void {
  appendCapped(INJECT_DEBUG_LOG, `[${new Date().toISOString().slice(11, 23)}] queue: ${message}\n`, INJECT_DEBUG_LOG_MAX_BYTES);
}

export function injectTimeoutFor(line: string): number {
  try {
    const kind = JSON.parse(line)?.type ?? JSON.parse(line)?.kind;
    if (kind === "account-tools") return 20_000;
    // Opening, adding or trying a skill from an index can download its repository first.
    if (kind === "skills-library") return 60_000;
    if (kind === "inject") return 25_000;
    // A take-back answers once it hears whether the session that had the item was told (`TAKE_BACK_TOLD_MS`, 6 s).
    if (kind === "chief-route-take-back") return 12_000;
    // A truthful close waits for the agent pid to disappear after Ctrl-D; the
    // bridge must not invent a failure while that clean shutdown is in flight.
    // Its timed steps take up to 39.3 s on a slow Terminal (`CLOSE_TIMED_STEPS_MS`),
    // plus the lookups before them; the Mac app waits as long (`sessionCloseTimeout`).
    // A restart then opens a Terminal window, which a start alone gets 8s for.
    if (kind === "session-close") return JSON.parse(line)?.restart === true ? 55_000 : 45_000;
    if (kind === "session-start") return JSON.parse(line)?.claudeSourceAccountId !== undefined ? 20_000 : 8_000;
    // A fork reads the session's command line and opens a Terminal window, as a start does, with the same room.
    if (kind === "session-fork") return 20_000;
  } catch {}
  return 4_000;
}

/** How many recent delivery outcomes stay published, and for how long. */
const DELIVERY_MEMORY_COUNT = 32;
const DELIVERY_MEMORY_MS = 10 * 60_000;

export function buildDaemonPublishedState(
  ownerDeviceId: string,
  cfg: Config,
  model: PanelModel,
  snippets: ReadonlyMap<string, string>,
  dismissedSessionIds: ReadonlySet<string>,
  prioritizedSessionIds: ReadonlySet<string>,
  now: number,
  labelForSessionId?: (sessionId: string) => string | undefined,
  /** Codex rollouts live at paths only its database knows; Claude's are found by id. */
  sessionTranscriptPaths?: ReadonlyMap<string, string>,
  sessionContexts?: ReadonlyMap<string, SessionContextUsage>,
  /** C9b Cut B: the holder record and the outbox, published on every complete document. */
  audio?: { control: AudioControl; outbox: AudioOutboxItem[] },
  /** Recent terminal delivery outcomes, so a client still holding words can resolve them. */
  deliveries?: readonly PublishedDelivery[],
  /** The permission prompt a session is showing (the voice loop's `pendingApprovalFor`). */
  approvalForSessionId?: (sessionId: string, transcriptPath: string | undefined) => PendingApproval | null,
  /** What is on screen and whose it is (`screen-context.ts`). */
  showing?: PublishedShowing,
  /** Window snapshots the Mac app is asked to take (`WindowPreviews`). */
  previewRequests?: readonly PreviewRequest[],
  /** Where the natural voices stand (`voice-env.ts`), for the app's Settings. */
  naturalVoices?: NaturalVoicesStatus,
  /** Where the speech engine stands (`speech-engine.ts`): Settings, and onboarding's setup status. */
  speechEngine?: SpeechEngineStatus,
  /** Each agent's model and effort choices and defaults, and what each row runs (session-settings.ts). */
  sessionSettings?: {
    catalog: SessionSettingsCatalog;
    forSessionId(sessionId: string, backend: "claude" | "codex"): PublishedSessionSettings | undefined;
  },
): PublishedState {
  return buildPublishedState(
    ownerDeviceId,
    model,
    snippets,
    dismissedSessionIds,
    now,
    {
      runtimeLabel: hostname(),
      transcriptPathForSessionId: (sessionId) =>
        sessionTranscriptPaths?.get(sessionId) ?? findTranscript(cfg.claudeDir, sessionId),
      voiceForLabel: (label) => voiceFor(cfg, label),
      labelForSessionId,
      prioritizedSessionIds,
      contextForSessionId: (sessionId) => sessionContexts?.get(sessionId),
      ...(audio ? { audio } : {}),
      ...(deliveries?.length ? { deliveries } : {}),
      ...(approvalForSessionId ? { approvalForSessionId } : {}),
      ...(showing ? { showing } : {}),
      ...(previewRequests?.length ? { previewRequests } : {}),
      ...(naturalVoices ? { naturalVoices } : {}),
      ...(speechEngine ? { speechEngine } : {}),
      ...(sessionSettings
        ? { sessionSettings: sessionSettings.catalog, settingsForSessionId: sessionSettings.forSessionId }
        : {}),
    },
  );
}

/**
 * Reconstruct dashboard-only turn summaries without ever entering the live
 * queue. The second map check is the startup race boundary: a hook that arrives
 * during transcript I/O always wins over reconstructed history.
 */
export async function rehydrateLatestTurns(options: {
  sessions: readonly SessionInfo[];
  latest: Map<string, TurnEvent>;
  transcriptFor(sessionId: string): string | undefined;
  readAssistant(path: string): Promise<string>;
  labelFor(session: SessionInfo): string;
  maxChars: number;
  stopping(): boolean;
  now?(): number;
}): Promise<number> {
  let restored = 0;
  for (const session of options.sessions) {
    if (options.stopping()) break;
    if (options.latest.has(session.sessionId)) continue;
    const transcriptPath = options.transcriptFor(session.sessionId);
    if (!transcriptPath) continue;
    const raw = await options.readAssistant(transcriptPath).catch(() => "");
    if (!raw || options.stopping()) continue;
    // A live hook may have arrived while readAssistant yielded.
    if (options.latest.has(session.sessionId)) continue;
    const announce = stripMarkdown(raw).slice(0, options.maxChars).trim();
    if (!announce) continue;
    options.latest.set(session.sessionId, {
      type: "turn-end",
      sessionId: session.sessionId,
      label: options.labelFor(session),
      cwd: session.cwd,
      announce,
      transcriptPath,
      eventAt: session.statusUpdatedAt ?? (options.now ?? Date.now)(),
    });
    restored += 1;
  }
  return restored;
}

export async function runDaemon(cfg: Config, runOwned = runOwnedDaemon): Promise<void> {
  const ownership = await acquireControlOwnership(cfg.socketPath);
  if (!ownership) {
    log(`another conch daemon already owns ${cfg.socketPath} — this one is exiting`);
    return;
  }
  try {
    await runOwned(cfg, ownership);
  } catch (error) {
    ownership.release();
    throw error;
  }
}

async function runOwnedDaemon(cfg: Config, ownership: import("./socket-ownership.ts").SocketOwnership): Promise<void> {
  prepareLogFile();
  // Whether a connection is conch's Mac app (app-peer.ts): its signature, by conch's team or the one settings.json names,
  // read now and not again.
  const appPeers = new AppPeers({ teams: appSigningTeams(loadSettingsFile().values, log), log });
  void appPeers.app().then((app) => { if (!app) log(APP_UNAVAILABLE); });
  // A thread that notices when this one stops, and says in the log what it was running (loop-watchdog.ts). Left
  // running through shutdown, so a shutdown that hangs is named too; process.exit ends it.
  if (loopWatchdogEnabled()) startLoopWatchdog({ logPath: LOG_FILE });
  breadcrumb("daemon: starting");
  // Runaway guards (runaway.ts, docs/runaway-guards.md): a trip is said once here and published for the Mac app
  // (wired to the panel below, once it exists). The ceiling holds this process's live children to a number a steady
  // daemon never comes near, over every spawn site at once; past it a spawn throws, as it does for a missing binary.
  runawayGuards.wire({ log });
  installChildCeiling({
    limit: childCeilingFrom(),
    onRefused: (live, program, byProgram) => runawayGuards.note({
      name: "processes",
      what: "starting more processes",
      why: `had ${live} running at once${byProgram.length ? ` (${byProgram.slice(0, 3).map(([name, count]) => `${count} ${name}`).join(", ")})` : ""}`,
      detail: `refused ${program}`,
      forMs: 10 * 60_000,
    }),
  });
  const daemonSettingsPath = settingsPathFor();
  const ownerDeviceId = await loadDeviceId(dirname(daemonSettingsPath), log);
  const rendererSelection = configureRenderer();
  const rendererLifecycle = installRendererLifecycle(rendererSelection.renderer);
  const theaterMode = rendererSelection.kind === "theater";
  const diagnosticsEnabled = recorderDiagnosticsEnabled();
  const persisted = readState(); // survives restarts — see STATE_FILE
  let pause!: PauseController; // "away" mode: quiet, but HOLD finished sessions to replay on resume
  const audioLease = new AudioSinkLease();
  // C9b Cut B: WHICH MAC makes this daemon's sound. The lease above stays the
  // phone's local sink selector (phone wins on its daemon, F2); the holder is
  // the identified, revisioned, expiring answer between Macs. Every
  // sound-making site consults both.
  const audioHolder = new AudioHolder();
  const audioOutbox = new AudioOutbox(Date.now());
  const presented = new PresentedItems(Date.now());
  let holderExpiry: ReturnType<typeof setTimeout> | null = null;
  let shuttingDown = false;
  const ledger = new SessionLedger(REVIEWS_FILE, LEGACY_REVIEWS_FILE);
  ledger.log = (line) => log(line);
  // Forks conch has started and not yet seen appear (`forkLiveSession`, `adoptForks`). Up here because every render
  // reads it, and the first renders run before the code that forks is reached.
  const pendingForks: PendingFork[] = [];
  // Dismissals survive a restart (`dismissed-store.ts`).
  const dismissedFile = join(dirname(daemonSettingsPath), "dismissed.json");
  for (const id of loadDismissed(dismissedFile)) ledger.dismissedSessionIds.add(id);
  /**
   * The dismissals a close made (an agent's, or the person's Close of a Codex thread), and whether each session has been
   * seen ended since: one that runs again shows again (`resumedSinceClose`).
   */
  let closedByAgents = loadClosedByAgents(dismissedFile, ledger.dismissedSessionIds);
  /**
   * The person's closed Codex threads whose rows stay until the user hears a reply
   * they hadn't, by whether each has been seen ended (`heardSinceClose`).
   */
  let waitingToBeHeard = new Map<string, boolean>();
  const writeDismissed = dismissedWriter(dismissedFile, ledger.dismissedSessionIds, closedByAgents);
  const saveDismissed = (ids: ReadonlySet<string>): void => writeDismissed(ids, closedByAgents);
  ledger.restoreReviews(); // each session's deliverable, as it was before the restart
  // Copies of deliverables nothing holds now (a crash between a copy and its save): deliverable-store.ts.
  for (const dir of ledger.sweepStoredCopies()) log(`removed a copy no deliverable holds: ${dir}`);
  /** When the Mac app was last heard from (its health check's pings, its screen reports): `surfaces.mac`. */
  const macApp = new MacAppPresence();
  /**
   * The session conch's own window last said it shows (a `conch` screen observation, sent as the user picks a session
   * and as the app comes forward), kept when another app comes in front: the window still shows it beside that app.
   * Its conversation is published whatever its activity while the app is running (`sessionsToPublish`).
   */
  let conchWindowSession: string | undefined;
  /** The session the phone last said it has open (`phone-showing`), which counts while a phone is connected. */
  let phoneShownSession: string | undefined;
  // The ledger owns the per-session/window runtime facts, but exposes the raw
  // collections so render and controller paths keep their existing shape.
  const {
    pending,
    sessionStates,
    eventOrder,
    pausedSessionIds,
    resumedSessionIds,
    prioritizedSessionIds,
    dismissedSessionIds,
    sessionHeldTurns,
    dismissedHeldTurns,
    latestTurnBySession,
    reportedMissingCodexPid,
  } = ledger;
  /** Codex threads on the shared daemon already logged as out of conch's reach (the registry pass below). */
  const reportedSharedCodexThreads = new Set<string>();
  /**
   * The user's project teams and order (sidebar-groups.ts): read once, replaced whole when the Mac app saves a change
   * or an agent's `conch agent teams` makes one. Read here, before the queue, since a group's priority orders its
   * hand-off.
   */
  let sidebarLayout: SidebarGroups = readSidebarGroups(undefined, log);
  /** Its recent revisions, what the Mac's save is merged against (sidebar-groups.ts `LayoutHistory`). */
  const layoutHistory = new LayoutHistory(sidebarLayout);
  const pausedTeams = new PausedTeams();
  if (pausedTeams.error) log(`paused teams: ${pausedTeams.error}`);
  for (const why of pausedTeams.skipped) log(`paused teams: skipped ${why}; the other paused teams are kept`);
  const projectStarts = new Set<string>();
  /**
   * Every write of the layout the daemon makes, fitted and checked first (sidebar-groups.ts `layoutForSave`), so the file
   * always reads back: one refused leaves the layout held, and the file, as they were, and is logged.
   */
  function saveLayout(next: SidebarGroups, what: string, byApp = false): { ok: true; value: SidebarGroups } | { ok: false; error: string } {
    const running = new Set([...panelSessions.keys()].map((id) => parseWindowKey(id).sessionId));
    const fitted = layoutForSave(next, {
      running: (session) => running.has(parseWindowKey(session).sessionId),
      // When the session last wrote its transcript; none found is gone longest.
      lastActive: (session) => {
        const transcript = findTranscript(cfg.claudeDir, session);
        try { return transcript ? statSync(transcript).mtimeMs : undefined; } catch { return undefined; }
      },
      now: Date.now(),
    });
    if (!fitted.ok) {
      log(`project teams: kept the layout as it was, since ${what} would have saved one that doesn't read back: ${fitted.error}`);
      return fitted;
    }
    // Every change kept is the next revision, the Mac's save merged against the one it was built from (`appLayoutSave`).
    const stamped = layoutHistory.stamp(sidebarLayout, fitted.value);
    try { writeSidebarGroups(stamped); }
    catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      log(`project teams: couldn't save ${what}: ${why}`);
      return { ok: false, error: `conch couldn't save the project teams: ${why}` };
    }
    if (fitted.pruned.length) log(`project teams: let go of the places of ${fitted.pruned.length} sessions gone a month or more, to make room for ${what}`);
    layoutHistory.kept(stamped, { byApp, now: Date.now() });
    sidebarLayout = stamped;
    void renderSessionPanel();
    return { ...fitted, value: stamped };
  }
  /**
   * The layout as the apps get it: a sub-team with its "Parent › Child" (`displayName`), for a sidebar that draws teams
   * flat, and a paused team with its count. Published with the sessions, and the Mac's save is answered with it.
   */
  function publishedLayout(): SidebarGroups {
    return { ...sidebarLayout, groups: publishedSidebarGroups(sidebarLayout).groups.map((group) => {
      const snapshot = pausedTeams.get(group.id);
      if (!snapshot) return group;
      // Partly paused: how many of its recorded members still run, for the sidebar to say so (SidebarLayout.pauseState).
      const running = snapshot.members.filter((member) => teamLiveness.state(member.sessionId).state === "live").length;
      return { ...group, pausedCount: snapshot.members.length + (snapshot.invalidMembers ?? 0), ...(!group.paused ? { pausePending: true as const, pausedRunning: running } : {}) };
    }) };
  }
  /** Who started which session through conch (agent-close.ts): what an agent may close. */
  let startedSessions: StartedSessions = readStartedSessions();
  /**
   * A relaunch conch makes of a conversation (a restart, a recovery after the Mac or a background host went down): still
   * whoever started it, as a fresh run. Stamped a minute on, before the old process ends: the new one registers its own
   * start a moment after, a record older than that is read as an earlier run's (`startedUnder`), and nothing is read
   * into a record stamped ahead (`reconcileStarters`).
   */
  function refreshStarter(sessionId: string | undefined): void {
    const by = sessionId ? startedSessions.started.find((one) => one.sessionId === sessionId)?.by : undefined;
    if (!sessionId || !by) return;
    startedSessions = recordStarted(startedSessions, { sessionId, by, at: Date.now() + 60_000 });
    try { writeStartedSessions(startedSessions); } catch (error) { log(`couldn't save who started "${sessionId}": ${(error as Error).message}`); }
  }
  /** The live session above this one (a subagent's, or the one that started it), whose project team it is drawn in. */
  const sessionAbove = (sessionId: string): string | undefined => {
    const session = panelSessions.get(sessionId);
    const above = session?.parentSessionId ?? session?.startedBySessionId;
    return above !== undefined && panelSessions.has(above) ? above : undefined;
  };
  // A lead is still its starter's to close, but its own project team is the root of the sidebar and hand-off family.
  const projectAbove = (sessionId: string): string | undefined =>
    sidebarLayout.groups.some((group) => group.lead === parseWindowKey(sessionId).sessionId) ? undefined : sessionAbove(sessionId);
  /** A session and those above it (its parent's, its starter's, and theirs), nearest first: whose team an agent may fill. */
  const sessionChain = (sessionId: string): string[] => {
    const chain = [sessionId];
    for (let above = sessionAbove(sessionId); above !== undefined && !chain.includes(above); above = sessionAbove(above)) chain.push(above);
    return chain;
  };
  /** The project team a session is in: the one its family's head leads, else the one that head is placed in. */
  const projectOf = (sessionId: string): string | undefined => {
    const head = familyHead(sessionId, projectAbove);
    const group = sidebarLayout.groups.find((one) => one.lead === parseWindowKey(head).sessionId)?.id ?? sidebarLayout.placements[head];
    return sidebarLayout.groups.some((one) => one.id === group) ? group : undefined;
  };
  const eventQueue = new EventQueue({
    handle,
    handoffOrder: () => cfg.handoffOrder,
    prioritized: prioritizedSessionIds,
    // A top project team's sessions are taken first, then working (and every session in no group), then shelf.
    tier: (sessionId) => FOCUS_RANK[focusPriority(sidebarLayout, sessionId, projectAbove)],
    shuttingDown: () => shuttingDown,
    consumeStopKey: () => voice.consumeStop(),
    onError: (event, error) => {
      log(`error handling ${event.type} "${event.label}": ${error}`);
      fileThrownEvent(event, error);
      speech.cancelCurrent();
    },
    onIdle: () => setState(restState()),
    log,
    trace: traceQueue,
  });
  const cancelQueuedWakes = (sessionId?: string): void => {
    markQueuedWakesForControl(eventQueue.pending, (event) => eventQueue.cancel(event), sessionId);
  };
  const resumeTransitions = new WeakMap<TurnEvent, Promise<PauseResumeResult>>();
  // Footer mode keeps its established persistent picker untouched. Theater uses
  // a separate active anchor + explicitly released parked cursor below.
  let panelOrder: string[] = [];
  let panelLabels = new Map<string, string>();
  let panelSessions = new Map<string, SessionInfo>();
  // What runs, for a team pause (team-pause.ts `TeamLiveness`). After a restart in the middle of a pause, a saved member
  // may still be working: until complete reads see it, or the ledger's grace has passed, it is unknown, not stopped.
  const teamLiveness = new TeamLiveness(sidebarLayout.groups.filter((group) => !group.paused)
    .flatMap((group) => pausedTeams.get(group.id)?.members.map((member) => member.sessionId) ?? []));
  /** How long session reads have been incomplete, and which readers have been named for it (sessions.ts). */
  const incompleteReads = new IncompleteReads();
  /** What runs, as the chief's "owner closed" reads it: a session one read misses counted in for the grace. */
  const ownersLive = new OwnersLive();
  /** The live sessions as the resource ledger reads them, from the last registry read (`reconcileSessionSnapshot`). */
  let resourceSessions: { sessions: LedgerSession[]; complete: boolean } | null = null;
  /**
   * The resource ledger (resource-ledger.ts, resource-sampler.ts): what each session started that is still running,
   * and, once its lifetime is over, the question to the user. 2026-11-11: the user proposed a resource ledger in conch,
   * linking what runs to the sessions that made or use it, so fewer things meant to run for a while are left behind as
   * loose ends. One look every 30 s; conch never stops anything on its own.
   * Made here, before anything that builds or publishes the panel could reach for it; its sampler is below.
   */
  const resourceLedger = new ResourceLedger({
    memory: loadResourceMemory(),
    // The load budget, read at each look: `conch set agent-budget-cpu 14` holds from the next one.
    budget: () => ({ cpu: cfg.agentBudgetCpu, memory: cfg.agentBudgetMemory, autoBackground: cfg.agentAutoBackground }),
    // A session conch never saw live (an orphan's environment names one from before this daemon): conch's own label for
    // it, else the title Claude Code gave its transcript. Asked once per session; the ledger keeps the answer.
    labelFor: (agentSessionId) => {
      const own = labelOverrides()[agentSessionId];
      if (own) return own;
      const transcript = findTranscript(cfg.claudeDir, agentSessionId);
      return transcript ? readClaudeTitle(transcript) : undefined;
    },
  });
  /** The sessions whose transcript last ended at a usage limit, as the last render read them (limit-recovery.ts). */
  let latestUsageLimits: ReadonlyMap<string, string> = new Map();
  /** When each of those was said, by its transcript (limit-recovery.ts tells a stop with no menu from an old one by it). */
  let latestUsageLimitAts: ReadonlyMap<string, number> = new Map();
  /**
   * Which sign-in each session runs on, as its hook said (claude-session-sign-ins.ts): its row reads as that account,
   * and a restart, fork or recovery relaunches on it.
   */
  const sessionSignIns = new SessionSignInLedger(join(dirname(daemonSettingsPath), "claude-sign-in-by-session.json"));
  /**
   * Every session conch starts on its own, not because someone asked: the two guards below. Each caps a conversation
   * at three a day, but that cap is by conversation id, and a relaunch whose id came back different would never
   * reach it; this caps them all together, well above the biggest restart wave conch has seen (fourteen sessions
   * after the 2026-10-26 restart), so only a loop reaches it (`runaway.ts`).
   */
  const relaunches = runawayGuards.breaker("session-relaunch", "bringing sessions back on its own", {
    limit: 40,
    windowMs: 10 * 60_000,
    cooldownsMs: [60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000],
    calmMs: 24 * 60 * 60_000,
  });
  const onItsOwn = <T>(request: StartSessionRequest, launch: () => Promise<T>): Promise<T> => {
    if (!relaunches.allows()) {
      return Promise.reject(new Error("conch has brought back too many sessions on its own in the last few minutes"));
    }
    relaunches.record(`${request.backend} in ${request.cwd ?? "?"}`);
    return launch();
  };
  /** Background sessions whose tmux server dies under them come back (`background-recovery.ts`). */
  const backgroundGuard = new BackgroundGuard({
    file: join(dirname(daemonSettingsPath), "background-sessions.json"),
    relaunchFor: async (observed) => {
      const session = panelSessions.get(observed.sessionId);
      const args = session?.pid ? await readProcessArgs(session.pid) : null;
      return session && args ? restartRequest(session, args).request : null;
    },
    // A session that couldn't be brought back is filed (`session-restore`): the guard only logs it.
    launch: (request) => {
      refreshStarter(request.resumeSessionId);
      return onItsOwn(request, () => launchSession(request)).catch((error: unknown) => {
        fileDaemonFailure("session-restore", `Could not bring a background session back: ${error instanceof Error ? error.message : String(error)}`,
          request.resumeSessionId, { backend: request.backend });
        throw error;
      });
    },
    log,
  });
  /**
   * Every other session conch could start again, and what was running when the Mac went down: brought back after
   * a restart (`restart-recovery.ts`). `CONCH_BOOT_TIME` stands in for the boot in the end-to-end test.
   */
  const restartGuard = new RestartGuard({
    file: join(dirname(daemonSettingsPath), "running-sessions.json"),
    relaunchFor: async (observed) => {
      const session = panelSessions.get(observed.sessionId);
      const args = session?.pid ? await readProcessArgs(session.pid) : null;
      return session && args ? restartRequest(session, args).request : null;
    },
    launch: (request) => {
      refreshStarter(request.resumeSessionId);
      return onItsOwn(request, () => launchSession(request));
    },
    log,
    changed: () => void renderSessionPanel(),
    ...(process.env.CONCH_BOOT_TIME && /^\d+$/.test(process.env.CONCH_BOOT_TIME)
      ? { boot: () => Number(process.env.CONCH_BOOT_TIME) } : { boot: () => bootTime() }),
  });
  // A guard tripping, or a trip ending, is something to show (`PublishedState.guards`).
  runawayGuards.wire({ changed: () => void renderSessionPanel() });
  /**
   * What each session's own record says it runs (session-settings.ts), newest kept: a tail
   * with no turn in it must not blank a value an earlier read found.
   */
  const sessionSettingsSamples = new Map<string, SessionSettingsSample>();
  /** Sessions whose agent was already asked outside the transcript, so one it knows nothing about is asked once. */
  const sessionSettingsAsked = new Set<string>();
  /** The change conch is driving through a session's picker, or the last one's outcome. */
  const sessionSettingsChanges = new Map<string, SessionSettingsChangeState>();
  let sessionSettingsCatalog: SessionSettingsCatalog | undefined;
  const noteSessionSettings = (session: SessionInfo, sample: SessionSettingsSample | null): void => {
    const known = sessionSettingsSamples.get(session.sessionId);
    if (sample && (known?.at === undefined || sample.at === undefined || sample.at >= known.at)) {
      sessionSettingsSamples.set(session.sessionId, sample);
      return;
    }
    if (sample || known || sessionSettingsAsked.has(session.sessionId)) return;
    sessionSettingsAsked.add(session.sessionId);
    const recorded = AGENT_SESSION_SETTINGS[session.backend ?? "claude"].readRecorded?.(session.agentSessionId ?? session.sessionId,
      session.codexAccountId ? requireCodexAccount(session.codexAccountId).configDir : undefined);
    if (recorded) sessionSettingsSamples.set(session.sessionId, recorded);
  };
  /** Both agents' lists and defaults, read from their own files (cached by mtime), and what each row runs. */
  const publishedSessionSettingsFor = () => {
    sessionSettingsCatalog = accountModelCatalog({ claudeDir: cfg.claudeDir, codexHome: codexHomeDir() }, () => { void renderSessionPanel(); });
    const catalog = sessionSettingsCatalog;
    return {
      catalog,
      forSessionId: (sessionId: string, backend: "claude" | "codex") => publishedSessionSettings(
        backend,
        sessionSettingsSamples.get(sessionId),
        sessionSettingsChanges.get(sessionId),
        accountSessionCatalog(sessionId, backend, catalog),
      ),
    };
  };
  const accountSessionCatalog = (sessionId: string, backend: "claude" | "codex", catalog = sessionSettingsCatalog): SessionSettingsCatalog | undefined => {
    return modelCatalogForSession(backend, catalog, panelSessions.get(sessionId));
  };
  /** The live agents listed under those sessions (C4), by row id: what an agent row's history read resolves against. */
  let panelAgents = new Map<string, SessionInfo>();
  // Keyed by executable path, which is itself version-specific for a Homebrew
  // cask or a desktop app bundle (each version lives at its own path) — so a
  // cache hit never goes stale for those. npm global installs mutate in place
  // at the same path, so an upgrade there is not picked up until the daemon
  // restarts.
  // ponytail: no invalidation beyond daemon restart; add a TTL if a stale npm
  // version reading turns out to matter in practice.
  const installVersionCache = new Map<string, string | null>();
  const registrySnapshot = async (claudeDir: string): Promise<Awaited<ReturnType<typeof accountRegistrySnapshot>>> => {
    const snapshot = await accountRegistrySnapshot(claudeDir, readClaudeAccounts(claudeDir), readCodexAccounts(), undefined, claudeSwapRuns());
    // The sign-ins' names only while some session runs on one: one small file, read with the registry.
    const signIns = sessionSignIns.size ? readSessionSignInsQuietly() : [];
    return snapshot ? { ...snapshot, infos: snapshot.infos.map((session) =>
      withSessionSignIn(bindSessionProcess(session, panelSessions.get(session.sessionId), readProcessIdentity),
        sessionSignIns.for(session), signIns)) } : null;
  };
  let numberedSessionRows: NumberedPanelSessionRow[] = [];
  let selectedId: string | null = null;
  let cursorAuto = true;
  let panelOpen = true;
  const theaterNavigation = new TheaterNavigation(() => void renderSessionPanel());
  const mouseParser = new SgrMouseParser();
  let settingsOverlay: SettingsOverlay | null = null;
  let sessionActionsOverlay: SessionActionsOverlay | null = null;
  let restoreSessionsOverlay: RestoreSessionsOverlay | null = null;
  let sessionStartOverlay: SessionStartOverlay | null = null;
  /** Prompts the agents' UserPromptSubmit hooks reported, by fingerprint: a typed send's confirmation. */
  const promptSubmissions = new PromptSubmissions();
  // The chief of staff's inbox (chief-inbox.ts): the daemon's memory is the inbox, the file its copy. `chief` decides
  // what becomes an item: a hook's report is a claim, checked against the chief's own transcript and against what conch
  // itself typed there.
  let sessionsRead = false;
  const canonicalFolder = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
  const inboxFile = new InboxFile(chiefInboxPath(), log);
  let chiefWakeReady: ChiefWake | undefined;
  let chiefNotes: ChiefNotesStore | undefined;
  let expectedChiefHint: string | null = null;
  let hintInitialized = false;
  let reportHintRepair: (() => void) | undefined;
  // Sessions whose SessionStart hook reached conch, newest last: a chief conch just started must be one (`checkChiefHooks`).
  const hookStarted = new Map<string, number>();
  const guardChiefHint = (sessionId: string | null, normalChange: boolean): void => {
    if (!syncChiefHint(sessionId)) return;
    if (!normalChange) {
      log("chief: conch restored the altered chief hint");
      reportHintRepair?.();
    }
  };
  const chief = new ChiefCapture({
    file: inboxFile,
    // Top-level sessions as the registry last read them, once it has read them all (`reconcileSessionSnapshot`).
    live: () => sessionsRead
      ? [...panelSessions.values()].filter((session) => !session.parentSessionId)
        .map((session) => ({ sessionId: session.sessionId, ...(session.pid ? { pid: session.pid } : {}), ...(session.cwd ? { cwd: session.cwd } : {}) }))
      : null,
    chiefDir: chiefSessionDir(),
    // Only ever a file in the chief's folder's own transcripts, by the folder's name as given and as the disk has it.
    chiefTranscript: (sessionId) => [chiefSessionDir(), canonicalFolder(chiefSessionDir())]
      .map((dir) => claudeTranscriptGuess(cfg.claudeDir, dir, sessionId)).find((path) => path !== undefined && existsSync(path)),
    holders: (sessionId) => claudeProcessesOn(cfg.claudeDir, sessionId),
    continuedIn: (path) => readContinuedIn(path),
    // By the process tree, or by conch's own record of who started what (agent-close.ts).
    startedByAnother: (sessionId) => Boolean(panelSessions.get(sessionId)?.startedBySessionId)
      || startedSessions.started.some((one) => one.sessionId === parseWindowKey(sessionId).sessionId),
    // The hook's hint (chief-session.ts), kept to what the record says: written only when it differs.
    hint: (sessionId) => {
      try {
        const normal = !hintInitialized || expectedChiefHint !== sessionId;
        expectedChiefHint = sessionId;
        hintInitialized = true;
        guardChiefHint(sessionId, normal);
      } catch (error) { log(`couldn't write which session the chief of staff is, so its prompts won't be filed: ${(error as Error).message}`); }
    },
    log,
  });
  // Known to this process alone: what marks an inject or route action the phone bridge forwarded (`phoneStamped`).
  const phoneProof = crypto.randomUUID();
  /** Each Codex session's last turn said, from its hook or the rollout watch, so the other doesn't say it again. */
  const codexTurnsSaid = new CodexTurnsSaid();
  let terminalComposer: TerminalComposer | null = null;
  let terminalQuestionController: TerminalQuestionController | null = null;
  let meetingMic: MicClaimPoller | null = null;
  let recordsMayStart = false;
  const records = new RecordsRuntime({
    configDir: dirname(daemonSettingsPath), ownerDeviceId,
    claudeHome: cfg.claudeDir, codexHome: codexHomeDir() ?? undefined,
    onError: (message) => log(`records: ${message}`),
  });
  // Hooks are fresh processes with an empty cache, so each one used to rescan a
  // whole transcript for its prompt count while THIS daemon already knew the
  // answer (the warm-up note on warmTranscript below). Publish every count it
  // reaches, and the next hook resumes from it instead of from byte zero.
  const publishPromptCursor = promptCursorPublisher((cursor) => records.putPromptCursor(cursor));
  setPromptCursorSink((transcriptPath, cursor) => {
    if (cfg.recordsEnabled && !shuttingDown) publishPromptCursor(transcriptPath, cursor);
  });
  const receiptObserver = createRecordReceiptObserver({
    ownerDeviceId,
    resolveSession: (sessionId, observation) => recordSessionFor(ownerDeviceId, panelSessions.get(sessionId),
      observation ?? { sessionId }),
    appendReceipt: (receipt) => records.appendReceipt(receipt),
    onError: () => log("records: receipt could not be journaled"),
  });
  const observeRecords: RecordObserver = (event) => {
    // Late settlements release their captured session even if indexing was disabled meanwhile.
    const settlement = event.kind !== "review" && event.state !== "accepted" && event.state !== "queued";
    if (recordsMayStart && (cfg.recordsEnabled || settlement)) receiptObserver(event);
  };
  function prioritizeRecords(sessions: readonly SessionInfo[], selected: string | null, event?: TurnEvent): void {
    if (!cfg.recordsEnabled || shuttingDown) return;
    const live: RecordsPriorityHints["live"] = [];
    let selectedRef: RecordsPriorityHints["selected"];
    for (const session of sessions) {
      const record = recordSessionFor(ownerDeviceId, session, { sessionId: session.sessionId });
      if (!record) continue;
      const hint = { provider: record.provider, nativeId: record.nativeId, path: session.transcriptPath,
        cwd: record.cwd, parentNativeId: record.parentNativeId };
      if (session.sessionId === selected) { selectedRef = hint; live.unshift(hint); }
      else live.push(hint);
    }
    if (event?.transcriptPath) {
      const record = recordSessionFor(ownerDeviceId, panelSessions.get(event.sessionId), event);
      if (record) {
        const hint = { provider: record.provider, nativeId: record.nativeId, path: event.transcriptPath, cwd: record.cwd };
        live.unshift(hint);
        if (event.sessionId === selected) selectedRef = hint;
      }
    }
    records.prioritize({ selected: selectedRef, live, codexHomes: readCodexAccounts().map(account => account.configDir), claudeHomes: readClaudeAccounts(cfg.claudeDir).map((account) => account.configDir) });
  }
  function labelForSessionId(id: string): string {
    const session = panelSessions.get(id);
    const known = latestTurnBySession.get(id)
      ?? (voice.current().reciting?.sessionId === id ? voice.current().reciting : null)
      ?? (voice.current().handling?.sessionId === id ? voice.current().handling : null)
      ?? (ledger.lastTurn?.sessionId === id ? ledger.lastTurn : null);
    return panelLabels.get(id)
      ?? sessionStates.get(id)?.label
      ?? known?.label
      ?? (session ? sessionLabel(session, session.cwd) : id.slice(0, 8));
  }
  /**
   * Translate a session id at the door, when it names a session that conch is
   * addressing per window.
   *
   * Window keys are conch's own invention (see `window-key.ts`), so anything
   * from outside — an agent that knows its own `session_id`, a hand-typed
   * `conch wake <id>` — legitimately asks by the session. Nothing else in here
   * has to know: by the time a message is dispatched it names a window.
   *
   * A window parked on a background job is hidden, but processes older than
   * that fix still name its stale id (or its pid): those become the job's row
   * first, before the known-id check, since the ledger may still know the
   * stale id from before the conversation moved.
   */
  async function addressWindow(incoming: unknown): Promise<unknown> {
    let value = incoming;
    for (const account of readClaudeAccounts(cfg.claudeDir)) {
      value = await addressParkedWindow(account.configDir, incoming, (id) => panelSessions.has(id));
      if (value !== incoming) break;
    }
    if (typeof value !== "object" || value === null) return value;
    const id = (value as { sessionId?: unknown }).sessionId;
    if (typeof id !== "string" || !id || isKnownSessionId(id)) return value;
    const windows = [...panelSessions.values()]
      .filter((s) => s.agentSessionId === id)
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    // Two windows and no way to tell which was meant: the newest, the same
    // answer `findSession` gives an ambiguous id.
    return windows[0] ? { ...value, sessionId: windows[0].sessionId } : value;
  }
  function isKnownSessionId(id: string): boolean {
    return panelSessions.has(id)
      || ledger.isKnown(id)
      || voice.current().reciting?.sessionId === id
      || voice.current().handling?.sessionId === id;
  }
  function sessionActionTarget(sessionId: string): SessionActionsTarget | null {
    if (!isKnownSessionId(sessionId)) return null;
    const session = panelSessions.get(sessionId);
    const known = latestTurnBySession.get(sessionId)
      ?? (voice.current().reciting?.sessionId === sessionId ? voice.current().reciting : null)
      ?? (voice.current().handling?.sessionId === sessionId ? voice.current().handling : null)
      ?? (ledger.lastTurn?.sessionId === sessionId ? ledger.lastTurn : null);
    const pid = session?.pid ?? known?.pid;
    return {
      sessionId,
      label: labelForSessionId(sessionId),
      backend: session?.backend ?? "claude",
      ...(pid ? { pid } : {}),
      ...(session?.jobId ? { jobId: session.jobId } : {}),
    };
  }
  const sessionModalOpen = (): boolean =>
    Boolean(
      settingsOverlay?.isOpen()
      || sessionActionsOverlay?.isOpen()
      || restoreSessionsOverlay?.isOpen()
      || sessionStartOverlay?.isOpen()
    );
  const explicitQuietOverrideBlocked = (): boolean =>
    sessionModalOpen() || Boolean(meetingMic?.claimed);

  let whisperSupervisor: ServerSupervisor<WhisperRecoveryReason> | null = null;
  let ttsSupervisor: TtsSupervisor | null = null;
  // The worker starts with no interpreter: voiceEnv hands one over once it has
  // checked it — CONCH_TTS_WORKER_PYTHON, conch's own environment (built in the
  // background with the uv the app carries when missing or wrong), or a legacy
  // mlx-audio tool that can import Kokoro. Until then `say` speaks. The worker
  // reports every start that fails and every one that comes up warm, and asks
  // itself for a tiny line when idle in auto mode, so voiceEnv heals whatever
  // breaks later (voice-heal.ts), not only what was broken at start.
  let voiceEnv: VoiceEnvManager | null = null;
  let naturalVoices: NaturalVoicesStatus | undefined;
  const ttsWorker = new ManagedTtsWorker({
    enabled: cfg.ttsEngine === "worker",
    model: cfg.ttsModel,
    voices: cfg.ttsVoices,
    speed: cfg.ttsSpeed,
    python: null,
    onStartFailed: (error) => voiceEnv?.workerStartFailed(error),
    onReady: () => voiceEnv?.workerReady(),
    healthCheckMs: TTS_WORKER_HEALTH_CHECK_MS,
    // Null (the default, 30 s) unless scripts/voice-heal-e2e.ts set CONCH_TEST_HOOKS.
    periodicRetryMs: voiceTestFigure("worker-retry-ms") ?? undefined,
    // Twelve, not the usual five: voice-heal's own repairs (a retry, a rebuild, a fetch) each restart it once or
    // twice in quick succession, and they must not wait out a cool-down. The e2e breaks it many ways in one run.
    restarts: runawayGuards.breaker("kokoro", "restarting the natural voices (Kokoro)", {
      ...RESTART_POLICY, limit: voiceTestFigure("worker-restart-limit") ?? 12,
    }),
    log,
  });
  if (cfg.ttsEngine !== "server") {
    voiceEnv = new VoiceEnvManager({
      engine: cfg.ttsEngine,
      explicitPython: cfg.ttsWorkerPython,
      serverBin: cfg.ttsServerBin,
      model: cfg.ttsModel,
      voices: cfg.ttsVoices,
      speed: cfg.ttsSpeed,
      usePython: (python) => ttsWorker.setPython(python),
      onStatus: (status) => {
        naturalVoices = status;
        void renderSessionPanel();
      },
      // Kokoro's files in the Hugging Face cache, proved against their own hashes; only what's broken is fetched again.
      verifyModel: (repair, signal, force) => verifyModelCache({ hub: hubCacheDir(), model: cfg.ttsModel, repair, force, signal }),
      modelBytes: () => modelCacheBytes(hubCacheDir(), cfg.ttsModel),
      conchVersion: CONCH_VERSION,
      watchMs: voiceTestFigure("watch-ms") ?? undefined,
      log,
    });
  }
  // The speech engine: where whisper, the models and sox come from (the app's
  // own copies first), and the first-run model download — bounded, resumable,
  // pinned by sha256 — that whisper-server waits for. Off the critical path:
  // the socket, hooks and speech are live while it runs.
  let speechEngineStatus: SpeechEngineStatus | undefined;
  const speechEngine = new SpeechEngineManager({
    engine: cfg.speechEngine,
    daemon: { version: CONCH_VERSION, path: process.execPath },
    // The tmux conch's own sessions run in: the app's (Contents/Helpers/tmux) before Homebrew's.
    tmux: () => resolveTmux(),
    statusPath: speechEngineStatusPath(),
    onStatus: (status) => {
      speechEngineStatus = status;
      void renderSessionPanel();
    },
    log,
  });
  speechEngineStatus = speechEngine.snapshot();
  whisperServerClient.setRecoveryHandler((reason) => whisperSupervisor?.requestRecovery(reason));
  whisperServerClient.setNoteHandler((detail) => log(`whisper request failed — ${detail}`));
  // D2: every warm transcription (partials included) restarts the idle-unload clock.
  whisperServerClient.setServedHandler(() => whisperSupervisor?.armIdleUnload());
  // D1: Kokoro by mode. Manual mode volunteers nothing, so the owned Kokoro
  // (~650MB) is unloaded after a grace long enough that a quick p/p does not
  // thrash the model; auto mode warms it again. Explicit speech while it is
  // unloaded goes through `say`, exactly as while it is loading. Whichever
  // engine is live acts; the other is a no-op.
  const KOKORO_MANUAL_GRACE_MS = 60_000;
  // 2026-10-08: the user asked why conch spoke in the default Mac voice rather than its own. Manual mode on his Mac is
  // where he lives, and the only speech there is what he asks for, so every recite found Kokoro unloaded and spoke
  // through `say`. Reloading on request costs ~17 s (load 4 s + warmup 13 s, 2026-09-27) before a word. So: with Read
  // replies aloud on and memory to spare, manual mode keeps the voice; it is unloaded only when nothing will speak (the
  // switch off) or on a Mac small enough that ~650MB matters.
  const KOKORO_KEEP_IN_MANUAL_MIN_BYTES = 16 * 1024 ** 3;
  const keepVoiceLoaded = (paused: boolean): boolean =>
    cfg.speak && (!paused || totalmem() >= KOKORO_KEEP_IN_MANUAL_MIN_BYTES);
  // 2026-10-23: the user asked why Kokoro was busy with the voice off, and whether it synthesised anyway. It did: the
  // voice kept for him in manual mode synthesised "Ready." every ten minutes all night, for nobody. The health check is
  // there so a turn's announcement never finds a wedged worker. In manual mode nothing is announced; a recite that
  // found one would lose one line's timeout (SYNTH_ATTEMPT_TIMEOUT_MS, 4 s) before `say` read it, and a worker that
  // dies is restarted either way. So it checks only while something will be spoken unasked.
  const kokoroHealthByMode = (paused: boolean): void => ttsWorker.setHealthChecks(cfg.speak && !paused);
  const kokoroByMode = (paused: boolean, graceMs = KOKORO_MANUAL_GRACE_MS): void => {
    const keep = keepVoiceLoaded(paused);
    kokoroHealthByMode(paused);
    for (const engine of [ttsWorker, ttsSupervisor]) {
      if (!keep) engine?.unloadAfter(graceMs, cfg.speak ? "unloaded — manual mode; reloads in auto mode" : "unloaded — Read replies aloud is off");
      else engine?.prewarm(paused ? "manual mode, kept for what you ask to hear" : "auto mode");
    }
  };
  /**
   * A person asked to hear something while the voice is unloaded (a small Mac in manual mode): this one is read in
   * `say`, but the voice loads now and stays ten minutes, so the next thing they ask for is in it. Never waited on
   * here: events are handled one at a time, and a send queued behind a ~17 s load is the trap `handle` describes.
   */
  const voiceForRequest = (): void => {
    if (!cfg.speak || ttsWorker.isReady() || keepVoiceLoaded(pause.paused)) return;
    for (const engine of [ttsWorker, ttsSupervisor]) engine?.prewarm("you asked to hear something");
    kokoroByMode(pause.paused, 10 * 60_000);
  };
  const speech = new SpeechManager(
    { speakCancellable: backendSpeakCancellable, stopSpeaking: backendStopSpeaking },
    (operation, output) => withNormalMicClosed(
      () => voice.capturing(),
      operation,
      // The speech gate: local holder AND no phone, or the lane stays silent.
      () => speechAllowedHere(audioHolder.holder, audioLease.sink)
        ? output()
        : Promise.resolve(undefined as Awaited<ReturnType<typeof output>>),
    ),
    {
      warn: log,
      observeRecords,
      worker: cfg.ttsEngine === "worker" ? ttsWorker : null,
      onKokoroFailure: (reason) => {
        if (cfg.ttsEngine === "server") ttsSupervisor?.requestRecovery(reason);
        else if (cfg.ttsEngine === "worker") ttsWorker.requestRecovery(reason);
      },
    },
  );
  pause = new PauseController({
    initialPaused: persisted.paused,
    pending,
    currentTurn: () => voice.current().reciting ?? voice.current().handling,
    holdableTurn: (current) => current.type === "wake"
      ? latestTurnBySession.get(current.sessionId) ?? null
      : current,
    currentTurnGeneration: () => voice.current().handlingPauseGeneration,
    activeSession: () => voice.current().dictation,
    cancelCurrentSpeech: () => speech.cancelCurrent(),
    cancelPendingAudio: () => speech.cancelPendingAudio(),
    persist: (paused) => updateState({ paused }),
    render: () => void renderSessionPanel(),
    setModeState: (paused) => {
      setState(paused ? "paused" : "idle");
      kokoroByMode(paused);
    },
    log,
    speak: (text) => voice.speak(cfg, text),
    liveSessionIds: async () => (await registrySnapshot(cfg.claudeDir))?.liveIds ?? null,
    // A window of a shared transcript counts only its own branch's prompts (A8).
    userRespondedSince: (event) => userRespondedSince(
      event.transcriptPath,
      event.mark,
      isWindowKey(event.sessionId) ? panelSessions.get(event.sessionId) ?? {} : undefined,
    ),
    enqueue,
    onHold: (event) => {
      ledger.lastTurn = event;
    },
    onInterruptError: (error) => log(`control interrupt cleanup failed: ${error}`),
  });
  const instantControls = new InstantControls({
    pause,
    globalHeldTurns: pending,
    pausedSessionIds,
    resumedSessionIds,
    sessionHeldTurns,
    enqueue,
    markInstantQueued: (event) => eventQueue.markInstantQueued(event),
    cancelQueuedWakes,
    labelFor: labelForSessionId,
    log,
    render: () => void renderSessionPanel(),
  });
  const pauseOrigin = new PauseOriginLedger();
  /** Every scoped pause/resume, from the socket or the TUI, records who asked. */
  const setSessionPausedFrom = (sessionId: string, paused: boolean, origin?: TurnEvent["origin"]): void => {
    if (paused) {
      pauseOrigin.paused(sessionId, origin, pausedSessionIds.has(sessionId));
    } else {
      const refusal = pauseOrigin.refusal(sessionId, origin, {
        globalPaused: pause.paused,
        sessionPaused: pausedSessionIds.has(sessionId),
      });
      if (refusal) return log(`manual — refused resume for "${labelForSessionId(sessionId)}" (${refusal}: an agent asked, not you)`);
      pauseOrigin.resumed(sessionId);
    }
    instantControls.setSessionPaused(sessionId, paused);
  };
  // Meeting-mode's silent auto-pause and settings-pause share one coordinator.
  const silentPause = new SilentPauseCoordinator(
    pause,
    (error) => log(`settings pause transition failed: ${error}`),
  );
  const settingsPause = new SettingsPauseLifecycle(silentPause);
  const meetingPause = new SettingsPauseLifecycle(silentPause);
  const sessionCommandPause = new SettingsPauseLifecycle(silentPause);
  // Legacy server mode still gates its first event on a full-body canary.
  // Worker startup is deliberately asynchronous: speech uses say until ready.
  let ttsStartup: Promise<void> = Promise.resolve();

  /** Hand a line to the holder's Mac (C9b Cut B). The holder's app carries it over; this Mac stays silent. */
  const presentElsewhere = (holder: string, text: string, voice: string, label: string, localSessionKey: string): void => {
    const item = audioOutbox.push({ text, voice, label, session: { ownerDeviceId, localSessionKey } });
    log(`handed "${label || "announcement"}" to ${holder.slice(0, 8)} (#${item.seq})`);
    void renderSessionPanel();
  };

  /** Republish when a lease lapses so the window sees audio return (named simplification #1). */
  const armHolderExpiry = (expiresAt: number | null): void => {
    if (holderExpiry) clearTimeout(holderExpiry);
    holderExpiry = null;
    if (expiresAt === null) return;
    holderExpiry = setTimeout(() => {
      breadcrumb("timer: audio holder expiry");
      holderExpiry = null;
      if (!audioHolder.isLocal()) return; // renewed since
      log("audio lease expired — this Mac speaks again");
      void renderSessionPanel();
    }, Math.max(0, expiresAt - Date.now()) + 5);
    holderExpiry.unref?.();
  };

  /**
   * Bound how long conch will claim the phone is reading.
   *
   * When the phone owns the audio this Mac stays quiet and cannot hear when the
   * reading ends, so the phone reports it. That report is the honest signal and
   * stays the primary one — but it arrives over a relay that drops
   * ("heartbeat expired", "disconnected (4002)" repeatedly in one afternoon),
   * and a dropped stop-report latched the dashboard at "speaking" forever.
   * The user saw it as the app insisting it was reading aloud when nothing was.
   *
   * So: an upper bound, generous enough never to cut a real reading short, and
   * cancelled the moment the phone says it finished. A safety net, not a timer.
   */
  let phoneSpeechLatch: ReturnType<typeof setTimeout> | null = null;

  function clearPhoneSpeechLatch(): void {
    if (!phoneSpeechLatch) return;
    clearTimeout(phoneSpeechLatch);
    phoneSpeechLatch = null;
  }

  function armPhoneSpeechLatch(text?: string): void {
    clearPhoneSpeechLatch();
    // ~8 characters per second is roughly half real speaking pace, so this only
    // fires when a report genuinely went missing. When the phone announces
    // speech it started itself we never saw the text, so fall back to the cap.
    const estimateMs = text === undefined
      ? 120_000
      : Math.min(120_000, 5_000 + (text.length / 8) * 1_000);
    phoneSpeechLatch = setTimeout(() => {
      breadcrumb("timer: phone speech latch");
      phoneSpeechLatch = null;
      if (getLiveState().state !== "speaking") return;
      log("phone never reported finishing — clearing the speaking state");
      setState("idle");
      void renderSessionPanel();
    }, estimateMs);
    phoneSpeechLatch.unref?.();
  }

  /**
   * The one door every window raise goes through, so each one leaves a line
   * in the log — the audit could not tell whether a reveal had run (3e).
   */
  const raiseWindow = async (pid: number, why: string): Promise<boolean> => {
    const raised = await revealSessionWindow(pid);
    if (raised) log(`raised Terminal window of pid ${pid} (${why})`);
    return raised;
  };

  function restoreDismissedSession(sessionId: string): boolean {
    const label = labelForSessionId(sessionId);
    closedByAgents.delete(sessionId);
    if (!restoreDismissedSessionState(sessionId, dismissedSessionIds)) return false;
    ledger.agentClosedSessionIds.delete(sessionId);
    saveDismissed(dismissedSessionIds);
    const held = dismissedHeldTurns.get(sessionId);
    dismissedHeldTurns.delete(sessionId);
    log(`▶ restored "${label}" after dismiss`);
    void renderSessionPanel();
    if (held) enqueue(held);
    return true;
  }

  /** An unscoped audio command must never reopen the conversation the user hid. */
  /**
   * Pay a transcript's one expensive read in the background, before anything
   * needs it.
   *
   * `countUserPrompts` is the only reader that must see the WHOLE file: with no
   * cached prompt count it scans from byte zero (`snippet.ts`, the
   * `requirement === "prompts"` branch), which measured 3.77s on a 189MB
   * session. Every other read takes the cheap tail path — and that is exactly
   * what hid this, because reading replies aloud kept the cache warm for
   * `assistant` while leaving `userPrompts` undefined, so the first prompt
   * count still paid full price.
   *
   * Once it has been counted once, the reader resumes from the cached state and
   * parses only what was appended, so this is a one-off per session and every
   * later call is effectively free. The user suggested preloading, among other
   * options — this is that, and it is a smaller change than making the count
   * unnecessary.
   *
   * Serialized deliberately. Restoring turns at startup can hand us several
   * sessions at once, and three simultaneous full scans of 200MB files is a
   * thundering herd on the exact machine that is already busy.
   */
  function warmTranscript(path: string | undefined): void {
    if (!path || warmedTranscripts.has(path)) return;
    warmedTranscripts.add(path);
    warmQueue = warmQueue
      .then(() => transcriptMark(path))
      .then(
        () => {},
        // Never fatal, and never sticky: a transcript that was not readable yet
        // must be retried the next time its session speaks.
        () => void warmedTranscripts.delete(path),
      );
  }

  function enqueue(incoming: TurnEvent): void | Promise<SocketTurnOutcome> {
    if (shuttingDown) {
      return incoming.type === "review-published" ? Promise.resolve(refusedVerdict("conch's daemon is shutting down; publish again in a moment")) : undefined;
    }
    // The chief of staff's own words go to its inbox and no further: nothing below logs, queues or publishes them.
    const event = incoming;
    // The agent's own word that it took a prompt, before anything can turn the event away: a delivery
    // watching for its words reads it (`delivery-evidence.ts`).
    // With the process it came from: a send typed at that process counts it whatever id it names (`PromptSubmissions`).
    if (event.type === "working" && event.promptDigest) {
      promptSubmissions.note(parseWindowKey(event.sessionId).sessionId, event.promptDigest, Date.now(), event.pid);
    }
    // Which sign-in the session runs on, from its hook (claude-session-sign-ins.ts). A start says so either way, as a
    // resume outside a sign-in does by saying nothing; a prompt only when it carries one, since the daemon's own
    // `working` events (the Codex watch) carry none.
    if (event.type === "session-start") {
      hookStarted.delete(parseWindowKey(event.sessionId).sessionId);
      hookStarted.set(parseWindowKey(event.sessionId).sessionId, Date.now());
      for (const old of hookStarted.keys()) { if (hookStarted.size <= 64) break; hookStarted.delete(old); }
    }
    if ((event.type === "session-start" || (event.type === "working" && event.claudeSignIn)) && sessionSignIns.note(event.sessionId, event.claudeSignIn)) {
      void renderSessionPanel();
    }
    // A Codex turn its Stop hook and the rollout watch both report is said by whichever came first. One that carries
    // a review still goes through: the filing is only on the hook's.
    if (event.type === "turn-end" && event.turnId && !codexTurnsSaid.first(event.sessionId, event.turnId, event) && !event.review) {
      return log(`"${event.label}": ${event.pid === undefined ? "its Stop hook" : "the rollout watch"} said this Codex turn already`);
    }
    breadcrumb(`hook: ${event.type} for "${event.label}"`);
    // Turned away rather than queued: a dictation while setup's microphone check has the mic (`VoiceLoop.refusal`).
    const refused = voice.refusal(event);
    if (refused) return log(`refused a dictation for "${event.label || "the last session"}" — ${refused}`);
    warmTranscript(event.transcriptPath);
    if (!panelRefresh.accept(eventOrder, event)) return;
    prioritizeRecords([...panelSessions.values()],
      ["wake", "recite", "inject", "speak"].includes(event.type) ? event.sessionId : theaterNavigation.manualSelectedId ?? selectedId,
      event);

    // Answering a session must not wait for a DIFFERENT session to finish
    // being read aloud.
    //
    // The queue drains one event at a time, which is right for anything that
    // speaks — two turns talking over each other is unusable. But an inject
    // and an interrupt make no sound, and both are someone waiting with a
    // finger still on the key. Behind the barrier they inherited the whole
    // length of another session's spoken announcement: the user watched a
    // message sit unsent until an unrelated session stopped talking, and
    // reasonably suspected the sessions were blocking each other. They were.
    //
    // Running them off the queue is safe precisely because they are silent: the
    // barrier exists to serialise AUDIO, and neither of these produces any. An
    // inject cancels whatever is being read first, so it cannot race the very
    // speech it is meant to cut off.
    //
    // A session start is silent too, and it says where a session now lives:
    // behind another session's announcement it would leave the held turns
    // pointed at a terminal the session left.
    if (event.type === "inject" || event.type === "interrupt" || event.type === "session-start") {
      traceQueue(`immediate ${event.type}:${event.label}`);
      // Returned, not voided: the Mac app's `awaitDelivery` inject is answered
      // only once this settles (control-server.ts).
      return handle(event).catch((error) => {
        log(`error handling ${event.type} "${event.label}": ${error}`);
        fileThrownEvent(event, error);
        return false;
      });
    }
    // A publication is filed the moment it arrives, so `review_to_front` hears whether it was and where it can be
    // seen (review-verdict.ts). It used to wait in the queue behind whatever was being said, and its sender was told
    // "accepted" either way. Only its announcement takes a turn in the queue, since that makes a sound.
    if (event.type === "review-published") {
      traceQueue(`immediate file:${event.label}`);
      // A live page's login-wall check (page-access.ts), from now, beside the filing: never under its lock, so a page
      // that takes seconds to draw holds up no other session's filing, and the filing doesn't wait on the page.
      const checking = accessCheckFor(event);
      return voice.filePublication(event).then(
        async (verdict): Promise<ReviewVerdict> => {
          if (verdict.kind !== "review-filed") {
            // Nothing to put its picture on.
            void checking?.then((found) => discardCapture(found.snapshot?.path, captureFolderPath()));
            return verdict;
          }
          // Its announcement, in its turn: the voice loop knows this one is filed already (`filePublication`).
          void eventQueue.submit(incoming);
          const { audio, ...filed } = verdict;
          const answered = { ...filed, surfaces: publicationSurfaces(audio ?? "mac") };
          if (!checking) return answered;
          const attached = checking.then((found) => {
            try {
              return { found, onIt: attachAccess(event.sessionId, filed.filing.id, found) };
            } catch (error) {
              log(`couldn't put the login-wall check on "${event.label}"'s deliverable: ${error}`);
              return { found, onIt: false };
            }
          });
          // An MCP server from before the check waits 10 s: it hears at once, and the deliverable gets the check's
          // findings when they come.
          if (!event.awaitAccess) return answered;
          const { found, onIt } = await attached;
          return {
            ...answered,
            access: found.access,
            ...(found.warning ? { warning: found.warning } : {}),
            ...(found.snapshot && onIt ? { snapshot: found.snapshot.path } : {}),
          };
        },
        (error) => {
          log(`error filing a publication from "${event.label}": ${error}`);
          fileThrownEvent(event, error, "review-filing");
          void checking?.then((found) => discardCapture(found.snapshot?.path, captureFolderPath()));
          return refusedVerdict(`conch's daemon failed while filing it: ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    }

    if (shouldHandleTurnAudibly(event, cfg.workingMic)) {
      latestTurnBySession.set(event.sessionId, event);
    }
    if (event.type === "resume") {
      // Settings owns its silent pause lifetime; an external resume cannot cut
      // through an open modal.
      if (sessionModalOpen()) return;
      // A person's manual mode is theirs to leave. An agent's `conch_mode
      // resume` used to flip the whole Mac back to auto (audit 5d).
      const refusal = pauseOrigin.refusal("", event.origin, { globalPaused: pause.paused, sessionPaused: false });
      if (refusal) return log(`manual — refused resume (${refusal}: an agent asked, not you)`);
    }
    if (
      event.type === "pause"
      || event.type === "resume"
    ) {
      // Apply every mode edge synchronously. The queued event owns only its
      // spoken acknowledgement after the aborted exchange closes its barrier.
      // Any GLOBAL pause/resume clears per-session exemptions: a fresh pause
      // pauses everything, and a global resume makes an exemption meaningless.
      if (!event.sessionId) resumedSessionIds.clear();
      if (event.type === "resume") {
        silentPause.recordManualState(false);
        pauseOrigin.resumed("");
      } else {
        silentPause.recordManualState(true);
        pauseOrigin.paused("", event.origin, pause.paused);
      }
      const transition = instantControls.applyGlobal(event.type as "pause" | "resume");
      if (transition) resumeTransitions.set(event, transition);
    }
    void eventQueue.submit(event);
  }

  /**
   * A `url` deliverable's login-wall check (page-access.ts), or nothing for any other publication: the Mac app draws it
   * with the review pane's sign-ins while it is running (`surfaces.mac`), and the daemon looks without any, side by side.
   */
  function accessCheckFor(event: TurnEvent): Promise<AccessCheck> | undefined {
    const link = accessCheckedLink(event.review);
    if (!link) return undefined;
    const macRunning = macApp.surface(Date.now(), undefined) !== "not-running";
    if (macRunning) pruneHeldCaptures();
    return checkPageAccess(link, {
      macRunning,
      capture: (spec, bounds) => pageCaptures.ask(spec, bounds),
      anonymous: (url) => checkAnonymously(url),
      discard: (path) => discardCapture(path, captureFolderPath()),
      now: Date.now,
    }).catch((error): AccessCheck => {
      log(`login-wall check of ${link} failed: ${error}`);
      return { access: { mac: "unchecked", anonymous: "unchecked", why: "conch's check failed" } };
    });
  }

  /**
   * Put what a check found on the deliverable it was of, and republish, so the phone shows the Mac's picture and both
   * apps can say who was shown a sign-in page. False, and the picture deleted, when the session no longer holds it.
   */
  function attachAccess(sessionId: string, reviewId: string, found: AccessCheck): boolean {
    const state = ledger.sessionStates.get(sessionId);
    const next = attachReviewAccess(state?.reviews ?? (state?.review ? [state.review] : undefined), reviewId, found);
    if (!state || !next) {
      discardCapture(found.snapshot?.path, captureFolderPath());
      return false;
    }
    ledger.sessionStates.set(sessionId, { ...state, reviews: next, review: next.at(-1)! });
    ledger.saveReviews();
    void renderSessionPanel();
    return true;
  }

  /**
   * Who can see a publication now, as this daemon knows it (surfaces.ts): the Mac app by its last word to the socket and
   * whether conch's own window was last in front, the phone by the bridge's live clients and whether one ever paired.
   */
  function publicationSurfaces(audio: ReviewSurfaces["audio"]): ReviewSurfaces {
    const now = Date.now();
    return {
      mac: macApp.surface(now, screen.showing()?.surface.kind),
      phone: phoneSurface({
        enabled: cfg.phoneEnabled,
        clients: phoneApplication?.clientCount() ?? 0,
        paired: phoneSetup.published(cfg.phoneEnabled).paired,
      }),
      audio,
    };
  }

  // The at-rest status reflects the one lossless quiet mode.
  const restState = (): ConchState => (pause.paused ? "paused" : "idle");

  /** A session opened or closed: the next render looks at the process table and the tmux servers again. */
  function sessionsMoved(): void {
    processLook.invalidate();
    backgroundServersLook.invalidate();
  }

  /**
   * `conch agent teams` (sidebar-groups.ts `editSidebarGroups`): an agent lists the user's project teams or changes
   * one, applied to the layout held here and checked as the Mac's save is, then saved and published, so the Mac and the
   * phone redraw it at once. The list names the running sessions at the top of their families, as the sidebar does.
   */
  function editFocusGroups(request: FocusGroupsRequest, unproved?: string): Record<string, unknown> {
    const listed = () => listFocusGroups(sidebarLayout, [...panelSessions.keys()]
      .filter((id) => projectAbove(id) === undefined)
      .map((id) => ({ id, label: labelForSessionId(id) })));
    if (request.action === "list") return { kind: "focus-groups", ...listed() };
    if (request.action === "lead-new") return { kind: "focus-groups-error", error: "a fresh lead must be started through the chief's verified connection" };
    if (request.action === "pause" || request.action === "resume" || request.action === "fork") return { kind: "focus-groups-error", error: "team pause operations require a verified connection" };
    if (request.action === "add") {
      const target = projectTeam(sidebarLayout, request.group);
      if (target && pausedTeams.get(target.id)) return { kind: "focus-groups-error", error: "resume this team before adding members" };
    }
    if (request.action === "remove" && request.sessions.some((id) => {
      const group = projectOf(id);
      return group !== undefined && pausedTeams.get(group) !== undefined;
    })) return { kind: "focus-groups-error", error: "resume this team before removing members" };
    if ((request.action === "lead" || request.action === "rename" || request.action === "folder") && projectStarts.has(projectTeam(sidebarLayout, request.group)?.id ?? "")) {
      return { kind: "focus-groups-error", error: "a lead is starting for that project team; wait for it to finish" };
    }
    if (request.action === "lead") {
      const group = projectTeam(sidebarLayout, request.group);
      const old = group?.lead ?? group?.previousLead;
      if (old && old !== request.session && [...panelSessions.keys()].some((id) => parseWindowKey(id).sessionId === old)) {
        return { kind: "focus-groups-error", error: "close the existing lead before clearing or replacing it" };
      }
      // A start with --lead puts its session in the team first, which a paused team refuses.
      if (request.check && group && pausedTeams.get(group.id)) return { kind: "focus-groups-error", error: "resume this team before adding members" };
    }
    const edited = editSidebarGroups(sidebarLayout, request, {
      newId: () => `group:${crypto.randomUUID()}`,
      headOf: (sessionId) => familyHead(sessionId, projectAbove),
      isChief: (sessionId) => chief.isChief(sessionId),
      ...(unproved ? { unproved } : {}),
      // Whom a lead may name as a sub-team's lead: one of the sessions `conch agent close` would let it close.
      startedUnder: (caller, session) => {
        const id = parseWindowKey(session).sessionId;
        const row = panelSessions.get(session) ?? [...panelSessions.values()].find((one) => parseWindowKey(one.sessionId).sessionId === id);
        if (chief.isChief(id) || (row && isHelpSession({ id: row.sessionId, label: "", ...(row.cwd ? { cwd: row.cwd } : {}) }))) return false;
        return startedUnder(caller, liveForAgents(), startedSessions).some((one) => parseWindowKey(one.sessionId).sessionId === id);
      },
      // Only where one of the team's running sessions works, in a git work tree, never a private place (chief-session.ts).
      folderRefusal: (groupId, folder) => {
        const team = sidebarLayout.groups.find((one) => one.id === groupId);
        const members = [...panelSessions.values()].filter((session) => {
          const id = parseWindowKey(session.sessionId).sessionId;
          return sidebarLayout.placements[session.sessionId] === groupId || sidebarLayout.placements[id] === groupId || team?.lead === id;
        }).flatMap((session) => session.cwd ? [session.cwd] : []);
        return teamFolderRefusal(folder, { home: conchHome(), configDir: chiefConfigDir(), members });
      },
    });
    if (!edited.ok) return { kind: "focus-groups-error", error: edited.error };
    if (request.action === "lead" && request.check) return { kind: "focus-groups", done: edited.said, ...(edited.team ? { team: edited.team } : {}) };
    const saved = saveLayout(edited.value, "an agent's change");
    if (!saved.ok) return { kind: "focus-groups-error", error: saved.error };
    log(`project teams, by an agent: ${edited.said}`);
    return { kind: "focus-groups", done: edited.said, ...listed() };
  }
  /** The agents running outside conch (elsewhere.ts), looked for after a registry read, at most every ten seconds. */
  const elsewhere = new ElsewhereWatch({ onChange: () => void renderSessionPanel() });
  function observeElsewhere(infos: readonly SessionInfo[]): void {
    let accounts: ReturnType<typeof readClaudeAccounts> = [];
    try { accounts = readClaudeAccounts(cfg.claudeDir); } catch { return; }
    const roots = [...accounts.map((account) => account.configDir), ...claudeSwapRuns().map((run) => run.configDir)];
    elsewhere.observe(infos, roots, new Map(accounts.map((account) => [canonicalDir(account.configDir), account.label])));
  }
  /**
   * Not in conch's two actions (elsewhere.ts). Resume opens the agent's conversation in a conch terminal, in the profile
   * discovery found it in, and leaves the original running: the app has said so and asked first. Add reads the folder
   * an unread Claude profile is in as an account, so the session becomes a row where it runs.
   */
  async function actOnElsewhere(request: ElsewhereRequest): Promise<Record<string, unknown>> {
    const found = elsewhere.find(request.id);
    if (!found) throw new Error("That agent isn't running any more, or conch has since found it.");
    const context = { accounts: readClaudeAccounts(cfg.claudeDir), runs: claudeSwapRuns(), defaultDir: cfg.claudeDir };
    if (request.action === "add-account") {
      const registered = registeredAccount(found, context);
      if (registered) return { kind: "elsewhere-done", id: found.agent.id, accountId: registered.id };
      const label = elsewhereAccountLabel(found, context);
      if (!label || !found.configDir) throw new Error("Only a Claude profile conch doesn't read can be added as an account.");
      const account = addClaudeAccount(label, found.configDir);
      await installAccountHooks({ claudeDir: account.configDir });
      log(`not in conch: read ${found.agent.id}'s profile as the account "${label}"`);
      void renderSessionPanel();
      return { kind: "elsewhere-done", id: found.agent.id, accountId: account.id };
    }
    const start = elsewhereResumeRequest(found, context, { host: request.host, bypassPermissions: cfg.bypassPermissions });
    if (!start) throw new Error("conch can't tell which conversation that agent is in.");
    await launchSession(start);
    log(`not in conch: resumed ${found.agent.id} in a conch terminal; the original keeps running`);
    void renderSessionPanel();
    return { kind: "elsewhere-done", id: found.agent.id, resumed: true };
  }

  const panelRefresh = new SessionReconciler({
    read: () => {
      breadcrumb("panel: reading the session registry");
      return registrySnapshot(cfg.claudeDir).catch(() => null);
    },
    reconcile: reconcileSessionSnapshot,
    render: buildSessionPanel,
    onError: (error) => log(`session refresh failed: ${error}`),
  });
  // See what an agent says as its turn UNFOLDS, not when it ends.
  //
  // Both agents append whole messages to their transcript mid-turn — each
  // intermediate tool call and each block of prose lands the moment it
  // completes. Conch already re-reads those files on every render; it simply
  // was not being told to render until a turn ENDED (a Claude `Stop` hook, the
  // 5s Codex poll). Watching the live transcripts makes each append a render.
  //
  // Throttled rather than debounced: a resetting debounce never fires while a
  // file keeps being appended to, which is exactly the busy turn this is for.
  // The leading edge renders at once and a sustained burst still renders every
  // 250ms. The 20s panel timer stays as the backstop for dropped FSEvents.
  //
  // A render reads every published transcript, not only the one that moved, so
  // what it costs is the sum over all of them. Re-reading each bounded tail was a
  // few milliseconds apiece (2.4-6.0ms on a 234 MB Claude transcript), but with 15
  // sessions renders ran nearly back to back and those re-reads, with the
  // collector behind them, were most of a 68% core (profile, 2026-11-02). The
  // published tails are now kept parsed between renders (`keepConversationTails`):
  // on the user's thirteen, a render's conversations went from 24 ms to 0.4 ms
  // with nothing new and with one transcript grown, for about 50 MB of kept lines.
  const transcriptRender = createPublishThrottle(() => void renderSessionPanel(), { intervalMs: 250 });
  const accountSourcesWatch = watchChangingPaths(() => {
    sessionsMoved();
    void renderSessionPanel();
  });
  const transcriptWatch = watchChangingPaths(() => {
    breadcrumb("watch: a live transcript changed");
    // An agent at work may start a process: the shared `ps` and tmux looks stop backing off (process-look.ts).
    processLook.nudge();
    backgroundServersLook.nudge();
    transcriptRender.request();
  }, { debounceMs: 50 });
  let lastPublishedPanelState: PublishedState | null = null;
  const sessionsFile = new SessionsFilePublisher();
  let lastPanelModel: PanelModel | null = null;
  /**
   * What each live session's transcript tail said at the last render, and the version of the file it was read from:
   * the context meter, a usage limit and the model and effort, all pure reads of the last megabyte. Every render read
   * and parsed that megabyte for every live session, moved or not (about 7% of the daemon's JavaScript time in the
   * 2026-11-02 profile); now a session whose transcript has not moved costs one `stat`.
   */
  const transcriptTailFacts = new FileMemo<TranscriptTailFacts>();
  /**
   * What each working row's agent is doing now, the sidebar's second line (live-activity.ts). Read during a full
   * render, cached per transcript version, and put on the published rows at most once a second per row. When a held
   * line is due with nothing else moving, the timer patches the last snapshot from the cache
   * alone: no registry scan and no read, and no write at all when no row's line moved.
   */
  const liveActivity = new LiveActivity();
  let liveActivityTimer: ReturnType<typeof setTimeout> | null = null;
  /** Put the rows' lines on the last snapshot; true when one moved. Arms the timer for the next due change. */
  function applyLiveActivity(): boolean {
    if (liveActivityTimer) clearTimeout(liveActivityTimer);
    liveActivityTimer = null;
    if (!lastPublishedPanelState || shuttingDown) return false;
    const now = Date.now();
    const applied = withLiveActivity(lastPublishedPanelState, liveActivity, now);
    if (applied.changed) lastPublishedPanelState = { ...applied.state, ts: now };
    if (applied.dueAt !== null) {
      liveActivityTimer = setTimeout(() => {
        liveActivityTimer = null;
        breadcrumb("published state: a live activity line is due");
        if (applyLiveActivity()) publishedStateWriter.request();
      }, Math.max(50, applied.dueAt - now));
      (liveActivityTimer as { unref?: () => void }).unref?.();
    }
    return applied.changed;
  }
  /**
   * What is on screen and which session owns it (docs/screen-context.md). Resolved against the
   * last published rows — their folders and held deliverables — so it names only sessions the
   * apps can see. Patched onto the published state like a delivery: nothing else moved.
   */
  /**
   * An app window's snapshot for the phone, taken by the Mac app: named on the published state,
   * patched onto the last snapshot like a delivery, and answered over the socket (`review-preview`).
   */
  const windowPreviews = new WindowPreviews({
    publish: () => {
      if (!lastPublishedPanelState) return;
      const previewRequests = windowPreviews.requests();
      const { previewRequests: _gone, ...rest } = lastPublishedPanelState;
      lastPublishedPanelState = { ...rest, ts: Date.now(), ...(previewRequests.length ? { previewRequests } : {}) };
      publishedStateWriter.request();
    },
    folder: () => previewFolder(),
    now: Date.now,
  });
  /**
   * `conch_capture`'s pages, drawn by the Mac app (page-capture.ts). The requests go on the sessions file alone, which
   * only this Mac's app reads (`writeSessionsFile` below), never on `lastPublishedPanelState`: that is what the phone
   * and a second Mac are sent, and a request names an address to draw with the review pane's cookies.
   */
  const pageCaptures = new PageCaptures({
    // The sessions file alone, at once: nothing the phone is sent has changed.
    publish: () => writeSessionsFile(),
    folder: () => captureFolder(),
    now: Date.now,
    // An app known to be gone refuses at once, and every capture waiting its turn with it, rather than in waves.
    appRunning: () => macApp.surface(Date.now(), undefined) !== "not-running",
  });
  const pageCapture = createPageCaptureService({
    captures: pageCaptures,
    held: (sessionId) => {
      const state = ledger.sessionStates.get(sessionId);
      return state ? { reviews: state.reviews ?? (state.review ? [state.review] : []), versions: state.versions } : undefined;
    },
    prune: () => pruneHeldCaptures(),
    now: Date.now,
  });
  /**
   * The Workbench, conch's in-app browser (browser-workbench.ts): the tabs agents drive and the user watches in the Mac
   * app's deliverables pane, and the profiles they are signed in with. Like `pageCaptures`, on the sessions file alone:
   * a tab's address and a command's target are this Mac's business, never the phone's.
   */
  let browserProfiles = readBrowserProfiles();
  const macAppRunning = () => macApp.surface(Date.now(), undefined) !== "not-running";
  const browserWorkbench = new BrowserWorkbench({
    publish: () => writeSessionsFile(),
    folder: () => captureFolder(),
    now: Date.now,
    profiles: () => browserProfiles,
    appRunning: macAppRunning,
    store: fileTabStore(),
  });
  const browser = createBrowserService({
    workbench: browserWorkbench,
    profiles: () => browserProfiles,
    addProfile: (name) => {
      const added = addBrowserProfile(name);
      browserProfiles = added.profiles;
      return added;
    },
    // agent B's `open`: the process that ran it, walked up to its agent, as the MCP server finds its own caller.
    resolveCaller: (pid) => sessionForCallerPid(pid, { infos: [...panelSessions.values()], claudeDir: cfg.claudeDir }),
    publish: () => writeSessionsFile(),
    appRunning: macAppRunning,
    // A tab the user opens with the Workdesk's + is for a session on screen now: a row the app was sent.
    liveSession: (sessionId) => (lastPublishedPanelState?.rows ?? []).some((row) => row.id === sessionId),
    // Which sites each profile is signed in to, as the Mac app reports them: agents are told with each tab.
    signIns: cachedBrowserSignIns(),
    // An agent's browser_ask answered (the user's Done, or a sign-in seen): said to it as Approve's message is, the
    // composer's own send, so an agent that ended its turn to wait hears it as his word.
    tell: (sessionId, text) => {
      const session = panelSessions.get(sessionId);
      const label = labelForSessionId(sessionId);
      if (!session || dismissedSessionIds.has(sessionId)) {
        log(`browser: "${label}" was answered in its tab, but its session ${session ? "is dismissed" : "has ended"}, so its agent wasn't told`);
        return;
      }
      const sent = enqueue({
        ...approvedInjectEvent({
          sessionId: session.sessionId,
          cwd: session.cwd,
          pid: session.pid,
          transcriptPath: session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId),
        }, label, text),
        // conch's words for what he did in the tab, not something he said (chief-inbox.ts).
        sendOrigin: "conch",
      });
      void Promise.resolve(sent).then((outcome) => {
        const how = outcome === true ? "delivered" : outcome === "staged" ? "left in its input box"
          : typeof outcome === "object" && outcome && "reason" in outcome && outcome.reason ? `not delivered (${outcome.reason})` : "not delivered";
        log(`browser: told "${label}" its ask was answered: ${how}`);
      });
    },
    log,
  });
  /**
   * Telling the user something wherever he is (notify-user.ts): an agent's `conch_notify`, and conch's own alerts. To the
   * phone through Apple once a push key is set up (push-key.ts) and a phone has turned notifications on
   * (push-devices.ts); to the Mac through its app, on the sessions file alone, like `pageCaptures`.
   */
  const pushDevices = new PushDevices();
  const macNotices = new MacNotices({ publish: () => writeSessionsFile(), appRunning: macAppRunning, now: Date.now });
  const notifier = new Notifier({
    keyRecord: () => readPushKeyRecord(),
    loadKey: () => loadPushKey(),
    devices: pushDevices,
    mac: macNotices,
    log,
    now: Date.now,
  });
  // Whether this Mac's kernel says who is asking on the socket (socket-ownership.ts `verifyPeerProof`): when it doesn't,
  // every proof is refused, saying so, and the user is told once.
  onSlowCallerWalk((ms, pid) => log(`finding which session pid ${pid} runs under took ${(ms / 1000).toFixed(1)} s`));
  void verifyPeerProof({
    log,
    notify: (body) => { void notifier.notify({ title: "conch can't verify who is asking", body, source: "conch" }).catch((error: unknown) => log(`peer proof notice: ${error}`)); },
  });
  /** The socket's notice requests (control-server.ts `notices`): the Mac app's push setup and answers, and `conch_notify`. */
  async function handleNoticeRequest(request: NoticeRequest): Promise<unknown> {
    if (request.kind === "notice-answer") {
      macNotices.answer(request);
      return { kind: "ack" };
    }
    if (request.kind === "notify-user") {
      return notifier.notify({
        title: request.title, body: request.body, source: "agent", limitKey: request.from,
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
        ...(request.link ? { link: request.link } : {}),
      });
    }
    if (request.action === "set") {
      // The key itself is never logged: only its id.
      const record = await setPushKey({ keyId: request.keyId, teamId: request.teamId, key: request.key });
      notifier.keyChanged();
      log(`push: APNs key ${record.keyId} (team ${record.teamId}) set up`);
    }
    if (request.action === "remove") {
      const removed = await removePushKey();
      notifier.keyChanged();
      if (removed) log(`push: APNs key ${removed.keyId} removed`);
    }
    if (request.action === "test") {
      const test = await notifier.notify({
        title: "conch", body: "A test from conch on your Mac. When a session needs you, it reaches you here.", source: "conch", mac: false,
      });
      return { ...notifier.status(), test };
    }
    return notifier.status();
  }
  // An ask waiting on a sign-in is answered when the Mac app's report says the tab's profile signed in to its site.
  const browserAsks = setInterval(() => browser.checkAsks(), BROWSER_ASK_CHECK_MS);
  browserAsks.unref?.();
  // A session that ended a day ago and more takes its tabs with it; checked now and then, never on the publish path.
  const browserPrune = setInterval(() => {
    breadcrumb("timer: browser tabs");
    const rows = lastPublishedPanelState?.rows ?? [];
    if (rows.length) browserWorkbench.pruneEnded(new Set(rows.map((row) => row.id)));
  }, 15 * 60_000);
  browserPrune.unref?.();
  /**
   * Delete the captures nothing holds (`pruneCaptures`): whatever a held deliverable links, draws its marks on, or keeps
   * as a page's snapshot (`SessionLedger.heldFiles`) is kept, however old. Before each new capture; tidying is never a
   * reason not to draw one.
   */
  function pruneHeldCaptures(): void {
    try {
      pruneCaptures(captureFolder(), Date.now(), ledger.heldFiles());
    } catch (error) {
      log(`couldn't tidy the capture folder: ${error}`);
    }
  }
  // One lookup, and one cache, for the screen context and the phone's dev pages.
  const portListeners = portListenerLookup();
  const screen = createScreenContext({
    context: () => screenContextFromPublished(
      lastPublishedPanelState?.rows ?? [],
      (sessionId) => panelSessions.get(sessionId)?.pid,
      conchHome(),
    ),
    listeners: portListeners,
    log: new ScreenLog({
      dir: join(dirname(daemonSettingsPath), "screen"),
      enabled: () => cfg.screenLog,
      onError: (message) => log(`screen log: ${message}`),
    }),
    onShowing: (showing) => {
      if (!lastPublishedPanelState) return; // the first render publishes it
      lastPublishedPanelState = { ...lastPublishedPanelState, ts: Date.now(), showing };
      publishedStateWriter.request();
    },
  });
  /**
   * Say once a day when the conch running is not the newest one published.
   *
   * Homebrew never upgrades an installed package by itself — `brew update` only
   * refreshes metadata — so without this a person stays on whatever they first
   * installed, forever. That is not hypothetical: the release that shipped a
   * microphone which could not hear would have sat on someone's machine with
   * the fix already published and nothing to tell them.
   *
   * Deliberately a notice and not an upgrade. conch holds a microphone and
   * drives other people's terminals; replacing the binary underneath a running
   * voice loop is not something it should do to someone mid-sentence.
   *
   * Never awaited, never fatal, and once a day even across restarts — the
   * record is written whether the check succeeded or not, so an outage cannot
   * turn into a request on every daemon start.
   */
  function checkForUpdate(): void {
    if (runningFromSource()) return; // a checkout upgrades with git pull
    const path = versionCheckPath();
    const state = readVersionCheck(path);
    const now = Date.now();
    if (!isCheckDue(state, now, 24 * 60 * 60 * 1000)) {
      const known = updateNotice(CONCH_VERSION, state?.latest, false);
      if (known) log(describeNotice(known));
      return;
    }
    void fetchLatestVersion().then((latest) => {
      writeVersionCheck(path, { checkedAt: Date.now(), ...(latest ? { latest } : {}) });
      const notice = updateNotice(CONCH_VERSION, latest ?? undefined, false);
      if (notice) log(describeNotice(notice));
    }).catch(() => {});
  }

  const warmedTranscripts = new Set<string>();
  let warmQueue: Promise<unknown> = Promise.resolve();
  const recordDaemonError = (
    operation: string,
    message: string,
    sessionId?: string,
    state?: Record<string, unknown>,
  ): void => {
    try {
      appendConchError(
        { source: "daemon", operation, message, ...(sessionId ? { sessionId } : {}), ...(state ? { state } : {}) },
        lastPublishedPanelState,
      );
      fileRecordedFailures();
    } catch (error) {
      log(`could not record daemon error: ${error}`);
    }
  };
  reportLaunchError = (message, state) => recordDaemonError("session-start", message, undefined, state);
  fileDaemonFailure = recordDaemonError;
  /**
   * Failure tickets (failure-tickets.ts, docs/failure-tickets.md): every record written here, by the apps and by the
   * agents' MCP servers, filed by kind. Fix starts a background Claude session on one, in the checkout this daemon runs
   * from, on the Default account, through `launchSession` like any other start: the brief is its first message.
   */
  /** The teams' desk, once it is built below (it needs the runtime's start); a render before then publishes no teams. */
  let teamDeskReady: TeamDesk | undefined;
  /** The chief of staff's routes (chief-route.ts), once built below (they type through `enqueue`). */
  let chiefRouterReady: ChiefRouter | undefined;
  const failureDesk = new FailureDesk({
    errorsPath: APP_ERRORS_PATH,
    mcpUsagePath: mcpUsagePath(),
    daemonLogPath: LOG_FILE,
    // This process's start: a fix merged before it is running here; one merged after isn't yet (`fileOccurrence`).
    codeSince: Math.round(performance.timeOrigin),
    log,
    autoFix: () => cfg.failureAutofix,
    fixFolder: () => conchCheckout(),
    startFix: async ({ cwd, prompt }) => {
      const launched = await launchSession({
        backend: "claude", host: "background", cwd, claudeAccountId: "default", initialPrompt: prompt,
        bypassPermissions: cfg.bypassPermissions,
      });
      return launched?.backgroundId ? { backgroundId: launched.backgroundId } : {};
    },
    fixSessionAlive: (name) => tmuxSessionAlive(conchTmux(), name),
    findPr: (folder, branch) => ghBranchPr(folder, branch),
    // A PR that says "Fixes ticket #n" closes the ticket when it merges, whoever wrote it (2026-11-11).
    findTicketPrs: (folder) => ghTicketPrs(folder),
    recordFailure: (operation, message, state) => recordDaemonError(operation, message, undefined, state),
    changed: () => void renderSessionPanel(),
    // A conch bug worth more than the gear's dot (failure-triage.ts `alertWorthy`): the Mac window's banner comes from the
    // published digest's `alert`, and the line here is in the log. 2026-11-11: the user asked an agent whether it saw
    // the issues in the app's settings; he hadn't seen them himself: a dot on a gear was all they ever made.
    // Through `notifier` too, as conch's own alert, so it reaches his phone and the Mac's notifications as well as the
    // banner. At most `ALERTS_DAILY_CAP` a day (failure-tickets.ts `sendAlerts`).
    alert: (ticket) => {
      log(`failure alert: #${ticket.number} ${ticket.operation} · ${ticket.title} (${ticket.count}×)`);
      void notifier.notify({ title: `conch bug #${ticket.number}`, body: ticket.title, source: "conch" })
        .catch((error: unknown) => log(`failure alert notice: ${error}`));
    },
  });
  /**
   * The Terminal button's refusals filed this run, by session and reason: once each. 2026-11-11: one session filed the
   * same "isn't running in a terminal conch can see" eight times in 35 s, one for each press, while its row said why.
   */
  const filedTerminalFocus = new Set<string>();
  let failurePoke: ReturnType<typeof setTimeout> | undefined;
  /** A record was just written: filed now rather than at the next poll, so Settings › Failures has it at once. */
  function fileRecordedFailures(): void {
    if (failurePoke) return;
    failurePoke = setTimeout(() => {
      failurePoke = undefined;
      try { failureDesk.poll(); } catch (error) { log(`failure tickets: ${error}`); }
    }, 250);
  }
  // Every 5 s for new records; a fixing ticket's PR and session every 5 minutes (`CONCH_FAILURE_CHECK_MS` for the e2e).
  failureDesk.start(5_000, Number(process.env.CONCH_FAILURE_CHECK_MS) || FIX_CHECK_INTERVAL_MS);
  /**
   * `conch bug` (bug-report.ts): a report is a record like any failure's, written and filed at once so its answer can
   * say the ticket's number. 2026-11-11: the user asked for a tool for agents to file bugs, if possible.
   */
  const bugReports = new BugReportDesk({
    record: (input) => void appendConchError(input, lastPublishedPanelState),
    poll: () => void failureDesk.poll(),
    ticket: (key) => failureDesk.tickets().find((ticket) => ticket.id === key),
    label: (sessionId) => labelForSessionId(sessionId),
  });
  // Cut four: the voice loop owns wake → speak → listen → deliver. Built after
  // every daemon helper it is handed; the closures above reach it lazily.
  /** Background agents parked waiting on you, brought back for a reply (parked-jobs.ts). */
  const parkedJobs = new ParkedJobAttacher({
    row: (sessionId) => panelSessions.get(sessionId),
    refresh: () => renderSessionPanel(),
    label: labelForSessionId,
    log,
  });
  const voice = createVoiceLoop({
    cfg,
    log,
    reviewFiled: (filing) => chiefRouterReady?.deliverablePublished(filing),
    bringBackParked: (event, options) => parkedJobs.forDelivery(event, options),
    // A window key names its session's hook reports: the hook knows the session, not the window.
    promptSubmitted: (sessionId, since, words, pid) => promptSubmissions.submitted(parseWindowKey(sessionId).sessionId, since, words, pid),
    // What conch types into the chief of staff, and whose it was (chief-inbox.ts).
    typed: (sessionId, words, origin, unconfirmed) => chief.typed(sessionId, words, origin, unconfirmed),
    // A chief notice is typed only while the chief is free and, right before its first key, its input box is empty (chief-notify.ts).
    chiefNoticeReady: (sessionId, box) => (!chiefWakeReady ? false : box ? chiefWakeReady.clear(sessionId) : chiefWakeReady.ready(sessionId)),
    // What is said to the chief is filed as the user's exact words, so none of them is swapped for an option's label.
    verbatim: (sessionId) => chief.isChief(sessionId),
    otherOutput: readOtherOutputRunning,
    promptSubmittedBy: (since, words) => promptSubmissions.reportedBy(since, words),
    // Every row the panel shows, by the agent's own id too: a send to a viewer counts a report only from a
    // session that was none of these when it began (`newSessionTook`).
    liveSessionIds: () => [...panelSessions.values()]
      .flatMap((session) => [session.sessionId, ...(session.agentSessionId ? [session.agentSessionId] : [])]),
    // Looked up again on each read: a new session's transcript appears only with its first prompt, under its own
    // account, and is looked for in that account's folder alone (`sessionTranscript`).
    transcriptFor: (sessionId) => sessionTranscript(cfg.claudeDir, sessionId, panelSessions.get(sessionId)),
    // Every account's folder: a pid is one process, so at most one of them has its file, and the row that
    // named the process may already be gone from the panel once it changed conversations.
    processConversation: (pid) => processConversation(readClaudeAccounts(cfg.claudeDir).map((account) => account.configDir), pid),
    ledger,
    pause,
    queue: eventQueue,
    speech,
    audio: { lease: audioLease, holder: audioHolder },
    quietOverrideBlocked: explicitQuietOverrideBlocked,
    window: (sessionId) => panelSessions.get(sessionId),
    // The registry file itself, not the last snapshot: a permission key is pressed only while
    // Claude Code says its dialog is up.
    // Every account's registry, read by the default folder as `sessionGone` reads it. Handing it the session's own
    // account's folder as the default (2026-10-11) read the account list with that folder listed twice, and threw
    // "Account profiles must have separate directories" for every Allow and Deny on a second account: the user's Allow
    // for a Bash prompt in a Blueprint session went nowhere (2026-10-28).
    freshStatus: async (sessionId) => (await registrySnapshot(cfg.claudeDir))?.infos
      .find((session) => session.sessionId === sessionId)?.status,
    sessionGone: async (sessionId) => sessionGoneFromSnapshot(await registrySnapshot(cfg.claudeDir), sessionId),
    // Where a session is now, for its deliverable's link: from its own transcript, found here, never an event's word.
    sessionFolder: (sessionId) => transcriptFolder(sessionTranscript(cfg.claudeDir, sessionId, panelSessions.get(sessionId))),
    render: () => void renderSessionPanel(),
    presentElsewhere,
    phoneLatch: { arm: armPhoneSpeechLatch, clear: clearPhoneSpeechLatch },
    raiseWindow,
    reportError: recordDaemonError,
    observeRecords,
    prewarmEar: () => whisperSupervisor?.prewarm(),
    // Asked of macOS for this process, which answers to whoever started the daemon: conch.app, from the app.
    accessibilityTrusted,
    control: handleControl,
  });
  // Publication is always on, independent of the selected terminal renderer.
  // Full ledger rebuilds and cheap conversation refreshes share this writer so
  // neither path can bypass the 10 Hz leading/trailing throttle.
  // The phone bridge shares the publish cadence: whatever the file gets, a
  // connected phone gets, from the same object at the same moment.
  /**
   * Where conch's voice comes out.
   *
   * Synthesis on the Mac is right when you are at the Mac. When a phone is
   * carrying the loop, the Mac speaking too is worse than useless: you hear it
   * from the next room, or not at all, and the phone's own voice collides with
   * it. The user put it bluntly: needing headphones close enough to the laptop
   * to work would defeat the point of the mobile app.
   *
   * So the phone claims the audio and the Mac goes quiet — announcements and
   * the Mac's mic both. Everything else runs unchanged: turns still queue, the
   * dashboard still updates, and the phone speaks and listens instead.
   *
   * It ALWAYS returns to the Mac when the phone disconnects. A phone that walks
   * out of the room must not leave the Mac permanently silent.
   */
  const phoneUploads = new PhoneUploads(join(CONCH_DATA, "uploads"));
  let phoneApplication: PhoneBridgeApplication | null = null;
  let phoneBridge: PhoneBridgeHandle | null = null;
  let phoneRelay: PhoneRelayHandle | null = null;
  let activeRelayEndpoint = "";
  let activeRelayPairing: RelayPairing | null = null;
  let lastPhoneSummary = "";
  /** The phone's first-run setup, as the Mac's setup window follows it: published as `phone` (`phone-setup.ts`). */
  const phoneSetup = new PhoneSetup({ onChange: () => publishPhoneSetup(), log });
  // The Mac's name for the phone's setup screens, asked once now and never on a phone's request (`ComputerName`).
  void resolveComputerName();
  function publishPhoneSetup(): void {
    breadcrumb("phone setup: publishing");
    if (!lastPublishedPanelState) return;
    lastPublishedPanelState = { ...lastPublishedPanelState, ts: Date.now(), phone: phoneSetup.published(cfg.phoneEnabled) };
    publishedStateWriter.request();
  }
  /**
   * Which phone transports are actually live, in one line.
   *
   * The LAN server announces its own "listening" line when it starts, so
   * before `phone-lan` the only way to know the relay was carrying the phone
   * ALONE was a log line that never appeared. Logged on change, which covers
   * startup and every live setting change.
   */
  function logPhoneTransports(): void {
    const lan = phoneBridge ? `phone bridge listening on 0.0.0.0:${phoneBridge.port}` : "";
    const summary = !cfg.phoneEnabled
      ? "off"
      : lan && phoneRelay
        ? `${lan} + relay (encrypted)`
        : phoneRelay
          ? `relay only (encrypted) — LAN closed by phone-lan=${cfg.phoneLan}`
          : lan
            ? `${lan} only (plaintext)`
            : `nothing listening — phone-lan=${cfg.phoneLan} and no relay URL`;
    if (summary === lastPhoneSummary) return;
    lastPhoneSummary = summary;
    log(`phone: ${summary}`);
  }

  function syncPhoneBridge(): void {
    applyPhoneTransports();
    logPhoneTransports();
    publishPhoneSetup();
  }

  function applyPhoneTransports(): void {
    const wanted = cfg.phoneEnabled;
    // `auto` decides the LAN bridge from the relay URL, so the relay endpoint
    // has to be resolved before the bridge, not after it as it used to be.
    const relayEndpoint = wanted ? cfg.phoneRelayURL.trim() : "";
    const lanWanted = phoneLanWanted(wanted, cfg.phoneLan, relayEndpoint);
    const previousBridge = phoneBridge;
    phoneBridge = retainMatchingPhoneBridge(phoneBridge, lanWanted, cfg.phonePort);
    if (!wanted) {
      phoneRelay?.stop();
      phoneRelay = null;
      activeRelayEndpoint = "";
      activeRelayPairing = null;
      phoneApplication = null;
      if (previousBridge) log("phone bridge stopped");
      return;
    }
    if (!phoneApplication) {
      phoneApplication = createPhoneBridgeApplication(
        {
          getState: () => lastPublishedPanelState,
          forwardControl: (line, options) => forwardToDaemonSocket(
            cfg.socketPath,
            // A send from here is the phone's: only this forwarder can say so (`socketSendOrigin`).
            phoneStamped(line, phoneProof),
            // An inject is not a query. It focuses a pane, types, CONFIRMS the
            // text landed and re-sends if it did not — UI automation that
            // routinely outlives a four-second budget. Measured: "confirmed
            // sent (after 1 re-send)" at 22:16:29 and the phone giving up two
            // seconds later, so a message that arrived perfectly reported
            // "couldn't reach your Mac".
            //
            // A false failure is the expensive kind here: it teaches you not to
            // trust a send that worked, and invites sending twice. Everything
            // else stays on the short budget, where a quick answer is the point.
            injectTimeoutFor(line),
            options?.maxReplyBytes,
          ),
          onClientsChanged: (count) => {
            if (audioLease.clientsChanged(count)) {
              log("phone disconnected — audio back on this Mac");
              // The phone that was reading is gone, so its finish report is
              // never coming. Leaving the latch armed would keep the dashboard
              // claiming something is being read aloud by a device that is no
              // longer here.
              clearPhoneSpeechLatch();
              if (getLiveState().state === "speaking") setState("idle");
              void renderSessionPanel();
            }
          },
          // Images land beside conch's own cache, not in /tmp: an agent may
          // read one long after it arrived, and /tmp is swept by the OS.
          acceptUpload: (chunk) => phoneUploads.accept(chunk),
          uploadsDirectory: phoneUploads.directory,
          portListeners,
          sessionPid: (sessionId) => panelSessions.get(sessionId)?.pid,
          setup: {
            report: (report) => phoneSetup.report(report),
            exchange: (event) => phoneSetup.exchange(event),
            macName: computerName,
          },
          // The phone's device token, once its notifications are on (notify-user.ts). Logged by its tail only.
          push: {
            status: (install) => ({
              ready: notifier.ready(),
              registered: install !== null && pushDevices.list().some((one) => one.install === install),
            }),
            register: (registration) => {
              if (pushDevices.register(registration)) {
                log(`push: ${registration.device} registered (${registration.environment}, ${tokenTail(registration.token)}${registration.alerts ? "" : ", notifications off"})`);
              }
              return { ready: notifier.ready() };
            },
          },
          // A snapshot of a deliverable the phone can't draw, put on the held review like `viewedAt`.
          requestPreview: createPreviewRequester({
            held: (sessionId) => {
              const state = ledger.sessionStates.get(sessionId);
              if (!state) return undefined;
              const row = lastPublishedPanelState?.rows.find((one) => one.id === sessionId);
              const reviews = state.reviews ?? (state.review ? [state.review] : []);
              return {
                reviews,
                // The row's folders, and those its deliverables were filed under (`SessionReview.roots`).
                roots: [row?.cwd, ...(row?.workDirs ?? []), ...reviews.flatMap((one) => one.roots ?? [])]
                  .filter((root): root is string => Boolean(root)),
              };
            },
            attach: (sessionId, reviewId, preview) => {
              const state = ledger.sessionStates.get(sessionId);
              const next = attachReviewPreview(state?.reviews ?? (state?.review ? [state.review] : undefined), reviewId, preview);
              if (!state || !next) return false;
              ledger.sessionStates.set(sessionId, { ...state, reviews: next, review: next.at(-1)! });
              ledger.saveReviews();
              void renderSessionPanel();
              return true;
            },
            limiter: new PreviewLimiter(),
            folder: () => previewFolder(),
            now: Date.now,
            window: (sessionId, reviewId) => windowPreviews.ask(sessionId, reviewId),
          }),
          replyFor: async (sessionId) => {
            const path = findTranscript(cfg.claudeDir, sessionId);
            // The WHOLE turn in progress, the way the Mac dashboard shows it —
            // every assistant block back to the last genuine human turn. The
            // phone is showing, not speaking, so the rule that protects speech
            // (never announce half a turn) makes it show the wrong thing: it
            // fell through to an earlier turn's short spoken announce, which is
            // the stray sentence from nowhere the user reported seeing.
            // A window of a shared session reads its own branch (A8); the
            // whole-turn reader sees only the file, so it is skipped there.
            const turn = path && !isWindowKey(sessionId) ? await currentTurnText(path) : "";
            if (turn) return turn;
            // RAW, not stripMarkdown: the phone renders it, it doesn't speak it.
            const finalMessage = path ? (await lastReplyFor(path, sessionId, panelSessions.get(sessionId))).text : "";
            if (finalMessage) return finalMessage;
            // Empty means the session is MID-TURN — lastAssistantText returns
            // the final message of a turn, and deliberately nothing while a
            // tool call is outstanding, so speech never announces half a turn.
            // The phone still deserves the last thing it actually told you.
            return latestTurnBySession.get(sessionId)?.announce ?? "";
          },
          log,
        },
        { token: ensurePhoneToken() },
      );
    }
    if (!phoneBridge && lanWanted) {
      try {
        phoneBridge = createPhoneBridgeServer(
          phoneApplication,
          { log },
          { port: cfg.phonePort },
        );
      } catch (error) {
        log(`phone bridge failed to start: ${String(error)}`);
      }
    }

    if (phoneRelay && relayEndpoint !== activeRelayEndpoint) {
      phoneRelay.stop();
      phoneRelay = null;
      activeRelayPairing = null;
    }
    if (!relayEndpoint) {
      phoneRelay?.stop();
      phoneRelay = null;
      activeRelayEndpoint = "";
      activeRelayPairing = null;
      return;
    }
    if (!phoneRelay) {
      try {
        activeRelayPairing = ensureRelayPairing(relayEndpoint);
        activeRelayEndpoint = relayEndpoint;
        phoneRelay = createPhoneRelay(phoneApplication, activeRelayPairing, { log });
      } catch (error) {
        activeRelayEndpoint = "";
        activeRelayPairing = null;
        log(`phone relay failed to start: ${String(error)}`);
      }
    }
  }

  /**
   * Notice that this Mac was asleep, and re-dial rather than wait out a backoff.
   *
   * The daemon is a Bun process, so it gets no `NSWorkspace.didWakeNotification`
   * — only the app does, and only for its own UI. Meanwhile the relay socket
   * dies during sleep without a close frame ever arriving, so on wake the
   * daemon is sitting inside an exponential backoff that can be thirty seconds
   * long, having noticed nothing. The user reported that after his computer
   * slept and woke, the app struggled to connect.
   *
   * A timer is the honest detector available here. One that should fire every
   * ten seconds and fires after a much longer gap means wall-clock moved
   * without us — which is sleep, a suspended process, or a machine so wedged
   * that reconnecting is the right response anyway.
   */
  // A BACKSTOP, not the mechanism. The Mac app sends `system-woke` the moment
  // it wakes, which is instant and costs nothing; this only covers a daemon
  // running with no app to tell it — launchd, or a terminal. So it ticks
  // rarely: the worst case it protects against is the relay's own backoff,
  // which caps at thirty seconds, and paying a wakeup every ten seconds
  // forever to shave that is the trade conch refuses everywhere else.
  const WAKE_TICK_MS = 60_000;
  const WAKE_GAP_MS = 240_000;
  let lastWakeTick = Date.now();
  const wakeWatch = setInterval(() => {
    breadcrumb("timer: wake watch");
    const now = Date.now();
    const gap = now - lastWakeTick;
    lastWakeTick = now;
    if (gap < WAKE_GAP_MS) return;
    log(`woke after ${Math.round(gap / 1000)}s asleep — re-dialling (no app told us)`);
    // The phone's own socket is equally stale; it reconnects itself when its
    // app comes forward. This end is the one nobody was going to fix.
    try {
      phoneRelay?.reconnectNow();
    } catch (error) {
      log(`relay re-dial failed: ${error}`);
    }
    // Sessions may have come and gone while the lid was shut, and the panel is
    // the only thing that would notice.
    void renderSessionPanel();
  }, WAKE_TICK_MS);
  wakeWatch.unref?.();

  /**
   * The sessions file: the published state, the pages the Mac app is to draw for agents (`pageCaptures`), and the
   * Workbench's profiles, tabs and commands (`browserWorkbench`). Only this
   * Mac's app reads the file; the phone, and a second Mac through it, read `lastPublishedPanelState`, which never has them.
   * And this build's MCP toolset (`mcpToolset`), which an MCP server of an older one reads to hand over (mcp-handoff.ts),
   * and on each row whose session's MCP server can't get it, `toolsStale` (`refreshToolsStale`). And `resources`, what
   * sessions left running (resource-ledger.ts).
   */
  function writeSessionsFile(): void {
    if (lastPublishedPanelState) {
      const published = { ...withNotices(withBrowserState(withCaptureRequests(lastPublishedPanelState, pageCaptures.requests()), browserWorkbench), macNotices.list()), mcpToolset: MCP_TOOLSET };
      // What sessions left running, in full (resource-ledger.ts): this Mac's alone, like `toolsStale`. The phone has
      // each row's count, which `lastPublishedPanelState` carries.
      const state = { ...published, resources: resourceLedger.published() };
      // Not written when it would say what the file already says (`SessionsFilePublisher`).
      sessionsFile.publish(withToolsStale(state, toolsStale));
    }
  }

  /**
   * Which live sessions' conch MCP servers can't get this build's tools (mcp-servers.ts), from the servers' own reports
   * and the `conch mcp` processes: once a minute, a `ps` and a small folder read. Only the sessions file carries it.
   *
   * The same look finds a session with no conch server at all whose server failed to start (mcp-repair.ts): its row
   * gets a `failed` verdict, and conch types `/reload-plugins` into it when that is safe (`repairFailedMcpServers`).
   */
  let toolsStale = new Map<string, ToolsStale>();
  const toolsWatchedSince = Date.now();
  /** The sessions whose conch server failed to start, by session id, as the last look found them. */
  let mcpFailures = new Map<string, McpConnectionFailure>();
  /**
   * What conch did about each failure, by its log file (one per session process): a reload is typed once per failure,
   * never once a minute. Memory only: a daemon restart may type it once more, no more often than that.
   */
  const mcpRepairAttempts = new Map<string, McpRepairAttempt>();
  let mcpRepairing = false;
  async function refreshToolsStale(): Promise<void> {
    const reports = readMcpServerReports();
    const processes = await listMcpServerProcesses();
    const now = Date.now();
    const next = new Map<string, ToolsStale>();
    const failures = new Map<string, McpConnectionFailure>();
    for (const session of panelSessions.values()) {
      const stale = toolsStaleFor({
        sessionPid: session.pid, reports, processes, currentTools: MCP_TOOL_NAMES, currentToolset: MCP_TOOLSET, now, since: toolsWatchedSince,
      });
      if (stale) {
        next.set(session.sessionId, stale);
        continue;
      }
      const failure = conchMcpFailureFor(session, reports, processes);
      if (!failure) continue;
      failures.set(session.sessionId, failure);
      next.set(session.sessionId, failedServerStale(failure, MCP_TOOL_NAMES, mcpRepairAttempts.get(failure.file)));
    }
    for (const [id, failure] of failures) {
      if (mcpFailures.get(id)?.file !== failure.file) log(`conch's MCP server failed to start in "${labelForSessionId(id)}" (${mcpFailureWords(failure.error)})`);
    }
    mcpFailures = failures;
    if (failures.size) void repairFailedMcpServers();
    if (JSON.stringify([...next]) === JSON.stringify([...toolsStale])) return;
    const newly = [...next.keys()].filter((id) => !toolsStale.has(id) && !failures.has(id));
    toolsStale = next;
    if (newly.length) log(`conch tools out of date in ${newly.length} session${newly.length === 1 ? "" : "s"}: ${newly.map((id) => labelForSessionId(id)).join(", ")}`);
    publishedStateWriter.request();
  }

  /** Each failed server the last look found, one at a time; a look that comes while they run leaves them to it. */
  async function repairFailedMcpServers(): Promise<void> {
    if (mcpRepairing) return;
    mcpRepairing = true;
    try {
      for (const [sessionId, failure] of mcpFailures) {
        await repairFailedMcpServer(sessionId, failure).catch((error) => log(`could not reload conch's tools in "${labelForSessionId(sessionId)}": ${error}`));
      }
    } finally {
      mcpRepairing = false;
    }
  }

  /**
   * Type `/reload-plugins` into a session whose conch MCP server failed to start, and check a server came of it
   * (mcp-repair.ts). Only once per failure; only once the plugin's program is there, or the reload would fail the same
   * way; only into a session at rest whose prompt is empty, never mid-turn or over words someone typed; and into a
   * Terminal window, which has to come to the front for it, only while nobody is using the Mac. Anything that stops it
   * short of typing leaves it for the next look, and the row goes on saying what's missing and how to fix it.
   */
  async function repairFailedMcpServer(sessionId: string, failure: McpConnectionFailure): Promise<void> {
    const session = panelSessions.get(sessionId);
    if (!session) return;
    const blocked = repairBlocker({
      attempted: mcpRepairAttempts.has(failure.file),
      dismissed: dismissedSessionIds.has(sessionId),
      runnable: conchPluginServerRunnable(session.claudeConfigDir ?? cfg.claudeDir),
      status: lastPanelModel?.rows.find((row) => row.sessionId === sessionId)?.status,
    });
    if (blocked) return;
    const pid = session.pid;
    const route = !pid ? null : (await findTmuxPane(pid)) ? "tmux" : "terminal";
    if (routeBlocker({ route, keystrokeFallback: cfg.keystrokeFallback, idleSeconds: route === "terminal" ? await idleSeconds() : null })) return;
    // Out of the voice loop's way: a reply being heard goes in first.
    if (!pid || voice.capturing()) return;
    // A minute is long enough for someone to have typed the reload themselves.
    const pids = [session.pid, session.agentPid].filter((one): one is number => typeof one === "number" && one > 0);
    const serving = async () => hasConchMcpServer(pids, readMcpServerReports(), await listMcpServerProcesses());
    if (await serving() !== false) return;
    const label = labelForSessionId(sessionId);
    const words = mcpFailureWords(failure.error);
    const delivered = (result: { via: string }) => result.via === "tmux" || result.via === "osascript-focused";
    const typed = await withUIHold((ui) => submitSlashCommand(RELOAD_PLUGINS, {
      read: () => readSessionScreen(pid),
      press: async (keys) => delivered(await ui.keys(cfg, pid, keys)),
      // Typed and NOT submitted: the prompt must hold exactly this before Enter.
      type: async (text) => {
        chief.typed(sessionId, text, "conch");
        return delivered(await ui.text({ ...cfg, autoSubmit: false }, pid, text, { clipboardFallback: false }));
      },
      sleep: (ms) => Bun.sleep(ms),
    })).catch((error) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error), typed: true }));
    if (!typed.ok && !typed.typed) return;
    const settle = (attempt: McpRepairAttempt): void => {
      mcpRepairAttempts.set(failure.file, attempt);
      if (attempt.ok) {
        toolsStale.delete(sessionId);
        mcpFailures.delete(sessionId);
      } else {
        toolsStale.set(sessionId, failedServerStale(failure, MCP_TOOL_NAMES, attempt));
        recordDaemonError("mcp-repair", `Could not start conch's MCP server again in "${label}": ${attempt.reason}`, sessionId, { log: failure.file, error: failure.error });
      }
      publishedStateWriter.request();
    };
    if (!typed.ok) {
      log(`could not reload conch's tools in "${label}": ${typed.reason}`);
      return settle({ at: Date.now(), ok: false, reason: typed.reason });
    }
    if (await waitForServer(async () => await serving() === true)) {
      log(`reloaded conch's tools in "${label}": its MCP server had failed to start (${words})`);
      return settle({ at: Date.now(), ok: true });
    }
    const reason = `no conch MCP server appeared within ${Math.round(RELOAD_VERIFY_MS / 1000)}s of ${RELOAD_PLUGINS}`;
    log(`typed ${RELOAD_PLUGINS} in "${label}", but ${reason}; it stays without conch's tools`);
    settle({ at: Date.now(), ok: false, reason });
  }
  /** One look at a time: a `ps` that hung added another every minute (`listMcpServerProcesses` now has a leash too). */
  let toolsStaleLook: Promise<void> | null = null;
  const lookForStaleTools = (): void => {
    if (toolsStaleLook) return;
    toolsStaleLook = refreshToolsStale().catch(() => {}).finally(() => { toolsStaleLook = null; });
  };
  const toolsStaleTimer = setInterval(lookForStaleTools, 60_000);
  toolsStaleTimer.unref?.();
  setTimeout(lookForStaleTools, 15_000).unref?.();

  /**
   * The published state goes out at most twice a second, and at once when something a person would see moves
   * (`noticeableState`: a row's status or name, a row opening or closing, manual mode, the voice starting or stopping, a
   * send's outcome). It went out up to ten times a second, as fast as renders came: four a second while a session
   * worked, 243 sessions-file writes a minute in `conch evals`' scripted load (2026-11-11), for a Mac app that reads
   * the file four times a second and a phone that redraws on every frame. What a burst coalesces is a conversation
   * growing and a working row's activity line; the latest of them is what goes out.
   */
  let lastNoticeable = "";
  const publishedStateWriter = createPublishThrottle(() => {
    breadcrumb("published state: writing the sessions file");
    lastNoticeable = noticeableState(lastPublishedPanelState);
    writeSessionsFile();
    breadcrumb("published state: sending it to the phone");
    phoneApplication?.publish();
  }, {
    intervalMs: 500,
    urgent: () => noticeableState(lastPublishedPanelState) !== lastNoticeable,
  });

  // conch's own processes: this daemon and, when the app hosts it, the app. Nothing under them is a session's.
  const conchPids = new Set([process.pid, ...(process.env.CONCH_APP_BUNDLE && process.ppid > 1 ? [process.ppid] : [])]);
  const resourceSampler = new ResourceSampler({
    ledger: resourceLedger,
    sessions: () => resourceSessions,
    // ponytail: its own `ps` each look, until the daemon's shared process look lands (perf/daemon-efficiency); then
    // pass that look here as `table`.
    table: psProcessTable(),
    ownPids: conchPids,
    uid: process.getuid?.(),
    intervalMs: RESOURCE_SAMPLE_MS,
    onChange: publishResources,
    log,
  });
  /** The rows' "3 still running", into the published state the phone shares, and the full list into the sessions file. */
  function publishResources(): void {
    if (lastPublishedPanelState) {
      lastPublishedPanelState = withStillRunning(lastPublishedPanelState, resourceLedger.rowCounts(), resourceLedger.rowLevels());
    }
    publishedStateWriter.request();
  }
  const resourceTimer = setInterval(() => {
    breadcrumb("timer: resource ledger look (30 s)");
    void resourceSampler.sample();
  }, RESOURCE_SAMPLE_MS);
  resourceTimer.unref?.();
  setTimeout(() => void resourceSampler.sample(), 20_000).unref?.();
  const resources = {
    handle: (request: import("./resource-ledger.ts").ResourceRequest) => handleResourceRequest(request, {
      ledger: resourceLedger,
      sampler: resourceSampler,
      // The Mac app sends no pid: it is the user. A CLI sends its own: walked up to its session, or a terminal no
      // session started.
      caller: async (callerPid) => {
        if (callerPid === undefined) return { person: true };
        const bound = await sessionForCallerPid(callerPid, { infos: [...panelSessions.values()], claudeDir: cfg.claudeDir });
        if (bound.status === "verified") {
          const session = resourceSessions?.sessions.find((each) => each.sessionId === bound.session.sessionId);
          return { session: session ?? { sessionId: bound.session.sessionId, agentSessionId: bound.session.agentSessionId, pids: bound.session.pid ? [bound.session.pid] : [], label: labelForSessionId(bound.session.sessionId) } };
        }
        return /^no live session conch knows started/.test(bound.reason) ? { person: true } : { reason: bound.reason };
      },
      stop: (entry) => stopResource(entry, { table: psProcessTable() }),
      control: (entry, action) => controlResource(entry, action, { table: psProcessTable() }),
      controlSession: (session, action) => controlSession(session, action, { table: psProcessTable() }),
      listenerPid: async (port) => (await portListeners(port))[0]?.pid,
      onChange: publishResources,
      log,
    }),
  };

  /**
   * What recently became of sends that named themselves, published so a client can resolve
   * one it is still holding — the phone's outbox after a reconnect or a relaunch, and the
   * Mac's row message for a failure that arrived too late for its own socket.
   *
   * ponytail: memory only, bounded by count and age. A daemon restart forgets outcomes still
   * in flight, and a client left waiting goes on showing that send as unresolved — which is
   * the honest answer, since nothing survived that could prove otherwise. Persist it here if
   * restarts ever have to answer for deliveries made before them.
   */
  const recentDeliveries: PublishedDelivery[] = [];
  function rememberDelivery(delivery: PublishedDelivery): void {
    const cutoff = delivery.at - DELIVERY_MEMORY_MS;
    const kept = recentDeliveries.filter((seen) => seen.opId !== delivery.opId && seen.at > cutoff);
    kept.push(delivery);
    recentDeliveries.splice(0, recentDeliveries.length, ...kept.slice(-DELIVERY_MEMORY_COUNT));
    // Patched onto the last complete snapshot rather than waiting for a full re-render:
    // someone is looking at a message that says "Sent" and nothing else is due to move.
    if (lastPublishedPanelState) {
      lastPublishedPanelState = { ...lastPublishedPanelState, ts: Date.now(), deliveries: [...recentDeliveries] };
      publishedStateWriter.request();
    }
  }

  /** Publish progress against the last reconciled ledger without another registry scan. */
  function publishLiveConversationState(): void {
    if (!lastPublishedPanelState) return;
    lastPublishedPanelState = refreshPublishedConversationState(
      lastPublishedPanelState,
      getLiveState(),
      (voice.current().reciting ?? ledger.lastTurn)?.sessionId ?? null,
      Date.now(),
    );
    publishedStateWriter.request();
  }

  async function renderSessionPanel(): Promise<void> {
    if (shuttingDown) return;
    return panelRefresh.request();
  }

  function reconcileSessionSnapshot(snap: Awaited<ReturnType<typeof registrySnapshot>>): void {
    const registryLive = snap?.infos ?? [];
    if (snap) teamLiveness.observe(snap, sessionProcessEnded, Date.now());
    // Reads mostly incomplete stop forgetting and every check of what has gone: said, naming the reader (`IncompleteReads`).
    const starved = incompleteReads.observe(snap, Date.now());
    for (const reader of starved.readers) {
      log(`${starved.incomplete} of the last ${starved.reads} session reads (five minutes) were incomplete, which forget no closed session: ${reader}`);
    }
    // A forgotten session seen again gets back what it held (session-ledger.ts `restoreForgotten`). First, so nothing below
    // finds it holding nothing.
    // What an incomplete read names isn't missing (session-ledger.ts `MissingClock`), and it was a read: the clocks of
    // what it lacks run on. A complete one is `forgetGone`'s, below.
    if (!snap?.complete) ledger.seen(snap ? stillLiveSessionIds(registryLive, snap.liveIds) : []);
    if (snap) {
      const named = stillLiveSessionIds(registryLive, snap.liveIds);
      // Only a complete read brings back what a forgotten session held: an incomplete one names stale locks it can't rule out.
      for (const back of snap.complete ? ledger.restoreForgotten(named) : []) {
        log(`brought back ${back.deliverables} deliverable${back.deliverables === 1 ? "" : "s"} of "${labelForSessionId(back.sessionId)}" (${back.sessionId}), forgotten ${new Date(back.forgottenAt).toLocaleString()}: it runs again`);
      }
    }
    // Open projects' names are words dictation should spell as written.
    if (snap?.complete) setSessionVocabulary(registryLive);
    // The resource ledger's sessions: each with its processes, so what runs under one is that one's.
    if (snap) {
      resourceSessions = {
        complete: snap.complete,
        sessions: registryLive.filter((s) => s.pid || s.agentPid).map((s) => ({
          sessionId: s.sessionId,
          ...(s.agentSessionId ? { agentSessionId: s.agentSessionId } : {}),
          pids: [s.pid, s.agentPid].filter((pid): pid is number => Boolean(pid && pid > 1)),
          label: labelForSessionId(s.sessionId),
          ...(s.status ? { status: s.status } : {}),
          ...(s.statusUpdatedAt ? { statusUpdatedAt: s.statusUpdatedAt } : {}),
          ...(s.startedBySessionId ? { startedBySessionId: s.startedBySessionId } : {}),
        })),
      };
    }
    if (snap) observeElsewhere(registryLive);
    for (const session of registryLive) {
      // A thread on Codex's shared daemon that no window can be proven to show: the row says so, and so does the log,
      // once per thread, since it is why nothing conch sends reaches it (codex-threads.ts `appServerNoTerminal`).
      if (session.noTerminal?.includes("Codex's shared server") && !reportedSharedCodexThreads.has(session.sessionId)) {
        reportedSharedCodexThreads.add(session.sessionId);
        log(`codex: "${labelForSessionId(session.sessionId)}" is on Codex's shared app-server with no window conch can prove shows it, so conch can't type into it; resume it from conch to get one`);
      }
      if (shouldReportMissingCodexPid(session, reportedMissingCodexPid)) {
        recordDaemonError(
          "session-routing",
          `${adapterFor(session.backend).displayName} row has no pid`,
          session.sessionId,
          { cwd: session.cwd ?? "", status: session.status ?? "unknown" },
        );
      }
    }
    if (snap?.complete) {
      const rows = registryLive.filter((s) => !s.parentSessionId).map((s) => ({
        sessionId: s.sessionId, label: s.sessionId, ended: sessionProcessEnded(s),
        ...(s.startedBySessionId ? { startedBy: s.startedBySessionId } : {}), ...(s.startedAt ? { startedAt: s.startedAt } : {}),
        ...(s.pid ? { pid: s.pid } : {}),
      }));
      // A closed session's row that waited for its last reply to be heard goes once it has (agent-close.ts `heardSinceClose`).
      if (waitingToBeHeard.size) {
        const heard = heardSinceClose(waitingToBeHeard, rows.map((row) => ({ ...row, unheard: unheardReply(row.sessionId) })));
        waitingToBeHeard = heard.waiting;
        for (const { sessionId, ended } of heard.dismiss) dismissClosed({ sessionId, label: labelForSessionId(sessionId) }, ended);
      }
      // A session a close took off the list shows again once it runs again (agent-close.ts `resumedSinceClose`).
      if (closedByAgents.size) {
        const seen = resumedSinceClose(closedByAgents, rows);
        closedByAgents = seen.watch;
        for (const sessionId of seen.resumed) {
          if (restoreDismissedSession(sessionId)) log(`"${labelForSessionId(sessionId)}" runs again since it was closed, so it shows again`);
        }
      }
      // Who started what, against what runs now: kept for one started from an agent's shell once it has ended, dropped for
      // one someone else ran again since it ended (agent-close.ts `reconcileStarters`).
      const kept = reconcileStarters(startedSessions, rows.map(({ ended, ...row }) => (ended ? { ...row, ended: true as const } : row)), Date.now(),
        (record) => log(`"${labelForSessionId(record.sessionId)}" (${record.sessionId}) read ended ${Math.round((Date.now() - (record.endedAt ?? Date.now())) / 60_000)} min ago and runs again as another process, not under "${labelForSessionId(record.by)}": no longer that session's to close`));
      if (kept !== startedSessions) {
        startedSessions = kept;
        try { writeStartedSessions(kept); } catch (error) { log(`couldn't save who started a session: ${(error as Error).message}`); }
      }
    }
    // Prune a latch only on a COMPLETE snapshot — a torn/unreadable file must not
    // delete a live session's latch (e.g. a pending "needs"), which never re-fires. The dismissed and prioritized sets
    // go the same way, after the same grace (`MISSING_GRACE_MS`): a session missing from one read is not gone yet.
    if (snap?.complete) {
      // Said, since it is where a closed session's deliverables go: after a long spell of incomplete reads it is many at once.
      const forgotten = ledger.forgetGone(stillLiveSessionIds(registryLive, snap.liveIds));
      const one = forgotten.length === 1;
      if (forgotten.length) log(`forgot ${forgotten.length} closed session${one ? "" : "s"}; ${one ? "its" : "their"} deliverables are kept for ${FORGOTTEN_KEEP_MS / 86_400_000} days, and come back if ${one ? "it" : "one"} runs again: ${forgotten.map((gone) => `"${labelForSessionId(gone.sessionId)}" (${gone.sessionId}, ${gone.deliverables})`).join(", ")}`);
      // A closed session is watched for a resume while it is dismissed (agent-close.ts `resumedSinceClose`); once forgetting
      // has let its dismissal go, there is nothing to put back.
      for (const sessionId of [...closedByAgents.keys()]) if (!dismissedSessionIds.has(sessionId)) closedByAgents.delete(sessionId);
    }
    voice.releaseClosedWorkers(dismissedSessionIds);
    saveDismissed(dismissedSessionIds);
    if (snap?.complete) {
      // Every conversation running anywhere, so nothing is brought back while it still runs somewhere else. By
      // its process, not its registry file: an agent killed outright leaves its file behind, and that conversation
      // is not running. A row with no pid to check (an app-hosted Codex thread) counts as running. Its own process, by
      // the start time the registry gives: after a restart the dead file's pid is often someone else's now.
      const alive = (pid?: number, procStart?: string): boolean => Boolean(pid && registryProcessAlive(pid, procStart));
      const running = new Set(registryLive
        .filter((s) => (!s.pid && !s.agentPid) || alive(s.pid, s.procStart) || alive(s.agentPid))
        .flatMap((s) => [s.sessionId, s.agentSessionId ?? s.sessionId]));
      // By the name the list shows, so "brought back" names what the person knows it as, never a conversation id.
      const named = registryLive.map((s) => ({ ...s, label: labelForSessionId(s.sessionId) }));
      // The background guard first: it reads conch's tmux servers, and what runs on them is its to bring back.
      void backgroundGuard.observe(named, running).then(() => {
        const background = backgroundGuard.backgroundPids();
        if (!background) return; // a server that couldn't be read decides nothing
        const restartable = named.filter((s) => !s.parentSessionId && !s.jobId && s.messageRoute !== "codex-app"
          && s.pid !== undefined && alive(s.pid, s.procStart) && !background.has(s.pid));
        return restartGuard.observe(restartable, running);
      }).catch((error) => log(`session recovery: ${error}`));
    }
  }

  async function buildSessionPanel(
    snap: Awaited<ReturnType<typeof registrySnapshot>>,
    current: () => boolean,
  ): Promise<void> {
    breadcrumb("panel: building rows");
    const registryLive = snap?.infos ?? [];
    const live = withoutDismissedSessions(registryLive, dismissedSessionIds);
    // Live background subagents, nested under their parents (C4). Rows and
    // conversations only: `live` stays the set of sessions conch can address,
    // so nothing below can wake, inject into, announce for or latch one.
    // Awaited one session at a time, deliberately: a Codex parent's helpers come
    // from a lock probe, and this keeps the requested preview id captured after
    // every await in this function (panel.test.ts pins that ordering) while
    // bounding how many probes are outstanding at once.
    const nested: SessionInfo[] = [];
    for (const session of live) {
      // Synchronous for Claude (`liveBackgroundAgents` scans the transcript's tail): the 2026-09-28 freeze was here.
      breadcrumb(`panel: live sub-agents of "${session.name ?? session.sessionId.slice(0, 8)}"`);
      nested.push(...await subagentSessions(session, session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId)));
    }
    breadcrumb("panel: rows and the reply");
    const visible = [...live, ...nested];
    const liveState = getLiveState(); // what conch is doing right now, if anything
    // Every row's label and voice, each file looked at once (kept-file.ts).
    settleKeptFiles();
    const orderedRows = buildPanelRows({
      sessions: visible,
      sessionStates,
      pausedSessionIds,
      resumedSessionIds,
      live: liveState,
      mode: { muted: false, paused: pause.paused, holding: pending.size, ...(cfg.speak ? {} : { speechOff: true as const }) },
      activeSessionId: null,
      navSelectedId: null,
      now: Date.now(),
    });
    const nextActiveSessionId = activeSessionIdForRows(orderedRows, liveState, {
      preferredSessionId: voice.current().reciting?.sessionId,
      liveSessionIds: snap?.liveIds,
    });

    // Whose conversation to show, in the order a person would expect: the one
    // they parked the cursor on, else the one conch is about to speak for, else
    // the busiest row. Anything is better than nothing, which is what a fresh
    // daemon had before a first turn landed.
    // Deliberately NOT the terminal cursor, which drives `preview` instead.
    //
    // Two front-ends have independent cursors and only one conversation is
    // published, so if this followed the TUI's parked row the Mac app would ask
    // for one session and receive another — measured exactly that: the daemon
    // published one session while the app focused another, and the stack
    // silently fell back to the old pane every time. This chain mirrors
    // the app's own fallback (active row, else the first), so they agree.
    const conversationSessionId = nextActiveSessionId
      ?? orderedRows[0]?.sessionId
      ?? null;

    // Capture either renderer's manual cursor before reading its transcript.
    // Preview production is part of the published model, not theater drawing.
    const previewId = theaterNavigation.manualSelectedId
      ?? (cursorAuto ? null : selectedId);
    const previewPath = previewId
      ? findTranscript(cfg.claudeDir, previewId)
      : undefined;
    const contentEvent = voice.current().reciting ?? ledger.lastTurn;
    // Not tied to `contentEvent` like the reply beside it. That is the last
    // turn conch SPOKE, which is null for a whole daemon lifetime until
    // something finishes — so on a fresh start the app would show an empty
    // stack even with sessions full of history sitting right there. The
    // conversation belongs to whichever session is showing.
    const shownSessionId = contentEvent?.sessionId ?? conversationSessionId;
    const shownSession = live.find((candidate) => candidate.sessionId === shownSessionId);
    // Prefer the session's OWN path. `findTranscript` searches Claude's
    // projects directory by id, which can never locate a Codex rollout —
    // so every Codex row resolved to nothing and showed no conversation at
    // all, even while its rows updated live.
    const shownPath = shownSessionId
      ? (contentEvent?.sessionId === shownSessionId && contentEvent.transcriptPath)
        || shownSession?.transcriptPath
        || findTranscript(cfg.claudeDir, shownSessionId)
      : undefined;
    // One per published row, beside the one showing. Each budget is chosen by activity, and the sessions conch's own
    // window and the phone show are published whatever their activity, while each is there to show it (`sessionsOnScreen`).
    const appRunning = macApp.surface(Date.now(), undefined) !== "not-running";
    const onScreen = sessionsOnScreen(
      { session: conchWindowSession, running: appRunning },
      { session: phoneShownSession, connected: (phoneApplication?.clientCount() ?? 0) > 0 },
    );
    const publishedReads = [
      ...sessionsToPublish(live, MAX_PUBLISHED_CONVERSATIONS, (id) => sessionStates.get(id)?.at, onScreen),
      // Its own budget, or seven sessions left an agent's row nothing to open (C4).
      ...sessionsToPublish(nested, MAX_PUBLISHED_AGENT_CONVERSATIONS, (id) => sessionStates.get(id)?.at, onScreen),
    ].map((session) => ({ session, path: session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId) }));
    // Exactly these transcripts stay parsed until the next render, so one that has not moved is not read again
    // and one that grew is read from where it ended (conversation.ts); a session no longer shown is let go.
    keepConversationTails([shownPath, ...publishedReads.map((read) => read.path)].filter((path): path is string => !!path));
    // The RAW reply is fetched alongside the spoken one. stripMarkdown exists to
    // make text speakable; handing that same string to a GUI is what made every
    // list render as a literal "- " with no blocks at all.
    // The conversation is read from the same transcript, at the same moment, as
    // the flattened reply beside it — so a viewer can never show a stack that
    // disagrees with the line being spoken.
    const [transcriptReply, previewReply, conversation] = await Promise.all([
      contentEvent?.transcriptPath
        ? lastReplyFor(contentEvent.transcriptPath, contentEvent.sessionId, panelSessions.get(contentEvent.sessionId))
        : null,
      previewPath && previewId ? lastReplyFor(previewPath, previewId, panelSessions.get(previewId)) : null,
      (() => {
        const sessionId = shownSessionId;
        const path = shownPath;
        if (!sessionId || !path) return Promise.resolve(null);
        // The row's registry entry rides along: a window of a shared session
        // reads its own branch of the transcript, not the other's (A8).
        const session = shownSession;
        return readConversationTail(path, sessionId, transcriptFormatFor(path), { window: session }).catch(() => null);
      })(),
    ]);
    // Every row working on its own turn, sub-agents included, not only the eight with a conversation: one `stat`
    // each, and a bounded tail read for a transcript that moved (live-activity.ts). Started here so it runs beside
    // the conversation reads below.
    breadcrumb("panel: live activity");
    const visibleById = new Map(visible.map((session) => [session.sessionId, session]));
    const liveActivityObserved = liveActivity.observe(orderedRows.flatMap((row): ActivitySource[] => {
      const session = visibleById.get(row.sessionId);
      if (row.status !== "working" || row.waitingOnAgents || !session) return [];
      const path = session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId);
      if (!path) return [];
      return [{
        id: session.sessionId,
        transcriptPath: path,
        format: transcriptFormatFor(path),
        places: [...(session.workDirs ?? []), ...(session.cwd ? [session.cwd] : [])],
        window: session,
        ...(session.waitingOnOwnWorkSince !== undefined ? { waitingOnOwnWorkSince: session.waitingOnOwnWorkSince } : {}),
      }];
    })).catch((error) => log(`live activity: ${error}`));
    // One per visible row. The reads are tail-only and bounded, and doing them
    // together means a viewer can show whichever session it is focused on
    // without the daemon having to guess which that is.
    breadcrumb("panel: conversations");
    // Who is at the other end of each message between sessions, as the rows name them now (peer-messages.ts).
    const peerSessions = peerDirectory(visible, new Map(orderedRows.map((row) => [row.sessionId, row.label])), SUBAGENT_ROW_PREFIX);
    const conversationsBySession = Object.fromEntries(
      (await Promise.all(
        publishedReads.map(async ({ session, path }) => {
          if (!path) return null;
          const read = await readConversationTail(path, session.sessionId, transcriptFormatFor(path), { window: session })
            .catch(() => null);
          if (!read || read.order.length === 0) return null;
          return [
            session.sessionId,
            publishedConversation(
              withPeerSessions(withHeldQuestion(read, voice.heldQuestionFor(session.sessionId)), peerSessions),
              { windowSize: PUBLISHED_CONVERSATION_WINDOW },
            ),
          ] as const;
        }),
      )).filter((entry): entry is NonNullable<typeof entry> => entry !== null),
    );
    await liveActivityObserved;
    breadcrumb("panel: context usage, model and effort");
    // One tail read per session for all three: how full its context is, whether it stopped at a usage limit, and what
    // model and effort it runs. Read again only when the transcript moved (`TranscriptTailFacts`).
    const sessionContexts = new Map<string, SessionContextUsage>();
    const sessionUsageLimits = new Map<string, string>();
    const sessionUsageLimitAts = new Map<string, number>();
    await Promise.all(live.map(async (session) => {
      const path = session.transcriptPath
        ?? findTranscript(cfg.claudeDir, session.sessionId);
      const format = path ? transcriptFormatFor(path) : null;
      // What the usage limit reads besides the lines: a window of a shared session reads its own branch.
      const key = `${path}\u0000${format}\u0000${session.bridgeSessionId ?? ""}\u0000${session.startedAt ?? ""}`;
      const facts = await transcriptTailFacts.get(session.sessionId, path, key, async () => {
        const tail = path ? await readTranscriptTailLines(path).catch(() => null) : null;
        return tail && format
          ? {
            context: contextUsageFromLines(tail, format),
            usageLimit: sessionUsageLimitStopFromLines(tail, format, session),
            settings: sessionSettingsFromLines(tail, format),
          }
          : null;
      });
      // Copies: what a render publishes is never the object the next one is handed.
      if (facts?.context) sessionContexts.set(session.sessionId, { ...facts.context });
      if (facts?.usageLimit) sessionUsageLimits.set(session.sessionId, facts.usageLimit.text);
      if (facts?.usageLimit?.at !== undefined) sessionUsageLimitAts.set(session.sessionId, facts.usageLimit.at);
      noteSessionSettings(session, facts?.settings ? { ...facts.settings } : null);
    }));
    transcriptTailFacts.retain(new Set(live.map((session) => session.sessionId)));
    latestUsageLimits = sessionUsageLimits;
    latestUsageLimitAts = sessionUsageLimitAts;
    if (snap?.complete) {
      const liveIds = new Set(registryLive.map((session) => session.sessionId));
      for (const ids of [sessionSettingsSamples, sessionSettingsChanges, sessionSettingsAsked]) {
        for (const sessionId of ids.keys()) if (!liveIds.has(sessionId)) ids.delete(sessionId);
      }
    }
    const transcriptReplyRaw = transcriptReply?.text ?? "";
    const previewRaw = previewReply?.text ?? "";
    const transcriptReplyText = stripMarkdown(transcriptReplyRaw);
    const previewText = stripMarkdown(previewRaw);
    if (shuttingDown) return;
    // Registry and transcript reads can overlap; only the newest complete model
    // may reach the renderer.
    if (current()) {
      // The model and the published state name every row and its voice: each file looked at once (kept-file.ts).
      settleKeptFiles();
      // Partial transcription and reading progress can change while the registry
      // or transcript is being read. Sample at commit so an older full render
      // cannot overwrite the lightweight publisher with stale conversation data.
      const committedLiveState = getLiveState();
      terminalComposer?.applyDictation(committedLiveState.dictated);
      const shownReply = panelReplyText(committedLiveState, transcriptReplyText);
      // Absence is authoritative only for a complete registry read. A torn
      // per-session file must not release a cursor that was meant to stay put.
      if (snap?.complete) {
        theaterNavigation.reconcile(new Set(live.map((session) => session.sessionId)));
      }
      // Footer auto-follow state is maintained even when it is not the selected
      // renderer; it is harmless there and keeps model production ungated.
      if (cursorAuto) {
        selectedId = nextActiveSessionId;
      } else if (selectedId && !live.some((session) => session.sessionId === selectedId)) {
        selectedId = null;
      }
      const navSelectedId = theaterNavigation.manualSelectedId
        ?? (cursorAuto ? null : selectedId);

      breadcrumb("panel: model");
      const model = buildPanelModel({
        // With their live agents: `live` alone published none of them, so the rows C4 nests
        // under a session never reached either app (5 agents detected, 0 rows, 2026-09-23).
        sessions: visible,
        sessionStates,
        pausedSessionIds,
        resumedSessionIds,
        live: committedLiveState,
        mode: { muted: false, paused: pause.paused, holding: pending.size, ...(cfg.speak ? {} : { speechOff: true as const }) },
        activeSessionId: nextActiveSessionId,
        navSelectedId,
        reply: contentEvent && shownReply.text
          ? {
            sessionId: contentEvent.sessionId,
            text: shownReply.text,
            spokenChars: shownReply.spokenChars,
            ...(transcriptReplyRaw ? { markdown: transcriptReplyRaw } : {}),
          }
          : null,
        panelOpen,
        contextBySessionId: sessionContexts,
        usageLimitBySessionId: sessionUsageLimits,
        now: Date.now(),
      });
      model.preview = previewForPanelSelection(
        navSelectedId,
        previewId,
        previewText,
        previewRaw,
        previewReply?.shared,
      );
      model.conversation = conversation ? publishedConversation(withPeerSessions(conversation, peerSessions)) : null;
      model.conversations = conversationsBySession;
      model.settingsOverlay = settingsOverlay?.model() ?? null;
      model.sessionActionsOverlay = sessionActionsOverlay?.model() ?? null;
      model.restoreSessionsOverlay = restoreSessionsOverlay?.model() ?? null;
      model.sessionStartOverlay = sessionStartOverlay?.model() ?? null;
      model.terminalComposer = terminalComposer?.model() ?? null;
      model.terminalQuestion = terminalQuestionController?.model(
        answerableTerminalQuestion(model),
      ) ?? null;
      panelOrder = model.rows.map((row) => row.sessionId);
      panelLabels = new Map(model.rows.map((row) => [row.sessionId, row.label]));
      // Keep dismissed metadata available for restore clients; visible rows and
      // numbered terminal actions remain derived from the filtered `live` list.
      // An incomplete registry is uncertainty, so merge what it proved instead
      // of discarding labels that only a later complete snapshot may prune.
      const ownerIds = registryLive.map((session) => parseWindowKey(session.sessionId).sessionId);
      if (snap?.complete) {
        // An owner one read misses hasn't closed until it has been missing for the grace (chief-notify.ts `OwnersLive`).
        const owners = ownersLive.read(new Set(ownerIds), Date.now());
        if (sessionsRead && chiefWakeReady) {
          for (const event of closedOwnerEvents(owners.before, owners.after, chief.readable())) chiefWakeReady.event(event);
        }
        panelSessions = new Map(registryLive.map((session) => [session.sessionId, session]));
        // Who the chief of staff is follows what is running, from the first complete read on (chief-inbox.ts `tend`).
        sessionsRead = true;
        chief.tend();
        sessionSignIns.prune(snap.liveIds);
      } else {
        ownersLive.named(ownerIds, Date.now());
        for (const session of registryLive) panelSessions.set(session.sessionId, session);
      }
      panelAgents = new Map(nested.map((agent) => [agent.sessionId, agent]));
      // This snapshot passed the reconciler's current() check; indexing never uses the eight-row preview cap.
      prioritizeRecords([...panelSessions.values(), ...nested], navSelectedId ?? nextActiveSessionId);
      // Its own breadcrumb: without one, five days of freezes in the watchers below were logged as the indexer's
      // ("records: handing the indexer its priorities", 10-19 to 10-23; session-watch.ts).
      breadcrumb("panel: watching the live transcripts");
      // Changes only the paths that came or went, a watcher per turn; see session-watch.ts.
      accountSourcesWatch.update([
        ...readClaudeAccounts(cfg.claudeDir).flatMap(account => [account.configDir, join(account.configDir, "sessions")]),
        ...readCodexAccounts().flatMap(account => [account.configDir, join(account.configDir, "thread-writer-locks")]),
      ]);
      // A fork conch started, once Claude Code has given it its id (`adoptForks`).
      if (pendingForks.length) void adoptForks(visible);
      transcriptWatch.update(visible.flatMap((session) => {
        const path = session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId);
        return path ? [path] : [];
      }));
      numberedSessionRows = numberPanelSessionRows(model.rows, live);
      // Read mode state after the async registry snapshot so a slow older redraw
      // cannot repaint a stale manual banner over a newer toggle.
      model.mode = {
        muted: false,
        paused: pause.paused,
        holding: pending.size,
        // Published so `conch_speak` can say an agent's speech was held (A17).
        ...(pause.paused && pauseOrigin.agentOwns("") ? { pausedByAgent: true } : {}),
        // Read replies aloud is off: the phone and the menu bar read it here. This is the mode that is published; the
        // two built earlier in a render are replaced by it, which is why #523 alone never reached the file (2026-10-09).
        ...(cfg.speak ? {} : { speechOff: true as const }),
      };
      lastPanelModel = model;
      breadcrumb("panel: drawing the terminal panel");
      renderPanel(model);
      breadcrumb("published state: building");
      lastPublishedPanelState = buildDaemonPublishedState(
        ownerDeviceId,
        cfg,
        model,
        new Map(
          [...latestTurnBySession].map(([sessionId, event]) => [sessionId, event.announce]),
        ),
        dismissedSessionIds,
        prioritizedSessionIds,
        Date.now(),
        labelForSessionId,
        new Map(
          visible.flatMap((session) =>
            session.transcriptPath ? [[session.sessionId, session.transcriptPath] as const] : []
          ),
        ),
        sessionContexts,
        { control: audioHolder.record, outbox: audioOutbox.items },
        recentDeliveries,
        (sessionId, path) => voice.pendingApprovalFor(sessionId, path),
        screen.showing(),
        windowPreviews.requests(),
        naturalVoices,
        speechEngineStatus,
        publishedSessionSettingsFor(),
      );
      lastPublishedPanelState.phone = phoneSetup.published(cfg.phoneEnabled);
      // The sea glass approving has earned, ever (`SessionLedger.seaGlass`, 2026-10-05): the lagoon's jar.
      lastPublishedPanelState.seaGlass = ledger.seaGlass;
      // What came back after a restart, and what is held for the person (`restart-recovery.ts`).
      const restore = restartGuard.summary();
      if (restore.restored.length || restore.offered.length) lastPublishedPanelState.restore = restore;
      // What a runaway guard stopped, until it is over (`runaway.ts`).
      const guards = runawayGuards.published();
      if (guards.length) lastPublishedPanelState.guards = guards;
      // Failure tickets: how many are open and unseen, for the gear's dot and Settings › Failures (failure-tickets.ts).
      lastPublishedPanelState.failures = failureDesk.digest();
      // Each live row's "3 still running" (resource-ledger.ts): a fresh build carries none until this puts them back.
      lastPublishedPanelState = withStillRunning(lastPublishedPanelState, resourceLedger.rowCounts(), resourceLedger.rowLevels());
      // The teams at work (team-desk.ts): the sidebar draws their members under them. Absent with none, and before the
      // desk is built (the first renders run earlier in startup).
      const teams = teamDeskReady?.published();
      if (teams?.length) lastPublishedPanelState.teams = teams;
      // The agents running outside conch, for the sidebar's Not in conch (elsewhere.ts), and the user's own groups and
      // order (sidebar-groups.ts): each only when it says something.
      const outside = elsewhere.published();
      if (outside.length) lastPublishedPanelState.elsewhere = outside;
      if (hasSidebarGroups(sidebarLayout)) lastPublishedPanelState.sidebarGroups = publishedLayout();
      // The chief of staff's journal (chief-route.ts): which items each session has, and the routes waiting, as ids from
      // the daemon's record, for the apps to draw without reading anyone's words.
      const routed = routeJournal(chief.readable());
      if (routed.size) {
        lastPublishedPanelState = { ...lastPublishedPanelState, rows: lastPublishedPanelState.rows.map((row) => {
          const items = routed.get(parseWindowKey(row.id).sessionId);
          return items ? { ...row, inboxItems: items } : row;
        }) };
      }
      const chiefId = chief.inbox.chief?.sessionId;
      if (chiefId) {
        const live = chiefRunning(chiefId, sessionsRead ? [...panelSessions.values()] : null);
        lastPublishedPanelState.chief = { sessionId: chiefId, ...(live === undefined ? {} : { live }), ...(chiefRouterReady?.journal(chief.readable()) ?? { pending: [], waiting: [], held: [] }),
          needsYou: chief.readable().items.filter((item) => item.status === "needs-you" || item.status === "ready").map((item) => item.id) };
        lastPublishedPanelState.chiefInbox = {
          ...publishedChiefInbox(chief.readable(), sidebarLayout, (id) => chiefRouterReady?.pendingForApps(id)),
          ...(chiefNotes?.events.length ? { notesChanges: [...chiefNotes.events] } : {}),
        };
      }
      if (snap?.complete && chiefRouterReady && inboxFile.inbox.routes?.length) {
        void chief.verify().then(() => chiefRouterReady?.resume());
      }
      // The chief's row may be free now: its status here is what a notice waits on (chief-notify.ts).
      chiefWakeReady?.poke();
      // Each working row's line, through its throttle: a fresh build carries none until this puts them back.
      applyLiveActivity();
      publishedStateWriter.request();
      if (theaterMode) theaterNavigation.commitFrame(nextActiveSessionId, navSelectedId);
    }
  }
  /**
   * Rebuild what each session last said, from disk, at startup.
   *
   * Turn history lived only in memory, so every daemon restart blanked the row
   * summaries and the reply pane until each session happened to finish another
   * turn — and a launchd-supervised daemon restarts for all sorts of reasons.
   * Twenty-eight restarts in one day of development made the dashboard look
   * like it was losing data, because it was.
   *
   * The transcripts are the durable record; this reads them once and seeds the
   * same state a turn-end would have. Best effort throughout: a session whose
   * transcript is unreadable simply stays blank, exactly as before.
   */
  async function rehydrateFromTranscripts(): Promise<void> {
    try {
      const snapshot = await registrySnapshot(cfg.claudeDir);
      const sessions = snapshot?.infos ?? [];
      const restored = await rehydrateLatestTurns({
        sessions,
        latest: latestTurnBySession,
        transcriptFor: (sessionId) => {
          const path = findTranscript(cfg.claudeDir, sessionId);
          // Startup is the case that actually hurt: reconstructed turns never
          // enter enqueue, so without this the FIRST wake after a daemon
          // restart still paid the whole scan — which is exactly what happened
          // on 08-30, twelve seconds between the click and the mic.
          warmTranscript(path ?? undefined);
          return path;
        },
        readAssistant: lastAssistantText,
        labelFor: (session) => sessionLabel(session, session.cwd),
        maxChars: cfg.speakMaxChars,
        stopping: () => shuttingDown,
      });
      // Reconstructed turns never enter enqueue/handle, so this can only repaint
      // row summaries — it cannot announce, ring, or open a recorder.
      if (!shuttingDown && restored) void renderSessionPanel();
    } catch {
      // Never let a cold-start convenience break the daemon coming up.
    }
  }

  function relabelRuntimeSession(
    sessionId: string,
    oldLabel: string,
    newLabel: string,
  ): void {
    const { reciting, handling } = voice.current();
    const events = new Set<TurnEvent>([
      ...eventQueue.pending,
      ...pending.values(),
      ...sessionHeldTurns.values(),
      ...latestTurnBySession.values(),
      ...(ledger.lastTurn ? [ledger.lastTurn] : []),
      ...(reciting ? [reciting] : []),
      ...(handling ? [handling] : []),
    ]);
    const oldPrefix = `${oldLabel}:`;
    for (const event of events) {
      if (event.sessionId !== sessionId) continue;
      event.label = newLabel;
      if (event.announce.startsWith(oldPrefix)) {
        event.announce = `${newLabel}:${event.announce.slice(oldPrefix.length)}`;
      } else if (event.announce.startsWith(`${oldLabel} `)) {
        event.announce = `${newLabel} ${event.announce.slice(oldLabel.length + 1)}`;
      }
    }
    const latched = sessionStates.get(sessionId);
    if (latched) sessionStates.set(sessionId, { ...latched, label: newLabel });
    if (panelLabels.has(sessionId)) panelLabels.set(sessionId, newLabel);
    numberedSessionRows = numberedSessionRows.map((row) =>
      row.s.sessionId === sessionId ? { ...row, label: newLabel } : row
    );
  }

  async function handle(event: TurnEvent): Promise<SocketTurnOutcome> {
    // Wait for the voice engine only when this event will SPEAK.
    //
    // `drain` used to await it before touching the queue, which meant nothing
    // moved until Kokoro had warmed up — measured at 67 SECONDS on a cold start
    // ("warmup 66968ms"), and every daemon restart pays it again. An inject
    // does not speak, so it was queued behind a text-to-speech model for over a
    // minute, the socket never replied, and the phone reported "Couldn't reach
    // the Mac". Restarting the daemon to pick up a fix re-armed the same trap,
    // which is why this looked intermittent and session-specific for hours.
    // Neither an inject nor an interrupt speaks, and both are things a person
    // is waiting on right now — an interrupt most of all, since its whole value
    // is arriving before the agent does more of what you are stopping.
    if (event.type !== "inject" && event.type !== "interrupt" && event.type !== "session-start") await ttsStartup;
    // A recite is someone asking to hear it: in their voice, even if that takes a moment to load.
    if (event.type === "recite") voiceForRequest();
    breadcrumb(`event: ${event.type} for "${event.label}"`);
    return voice.handle(event);
  }

  /** Pause, resume and an explicit speak, handed back by `voice.handle` after its per-event reset. */
  async function handleControl(event: TurnEvent): Promise<void> {
    if (event.type === "pause") return pause.paused ? pause.announcePaused() : undefined;
    if (event.type === "resume") {
      if (sessionModalOpen() || pause.paused) return;
      const transition = resumeTransitions.get(event);
      const result = transition
        ? await transition
        : { replayed: 0, dropped: 0, cancelled: false };
      return pause.announceResumed(result);
    }
    if (event.type === "speak") {
      const speechCfg = event.voice ? { ...cfg, ttsVoices: [event.voice] } : cfg;
      // Explicit previews bypass both modal pause gating and a label-keyed
      // persisted pin; an empty selection label makes the one-item ring win.
      // Asked for out loud, so manual does not silence it — unless an AGENT
      // asked (`conch_speak`) while conch is paused by anyone but an agent
      // (you, a meeting, a manual mode restored at boot): then it is held at
      // the funnel like every other volunteered line (audit 5d).
      const volunteered = !(event.origin === "agent" && pause.paused && !pauseOrigin.agentOwns(""));
      return voice.speak(speechCfg, event.announce, event.voice ? "" : event.label, volunteered, event.sessionId, event.askedBy);
    }
  }

  // One Claude login rotating across Max accounts (claude-rotation.ts): claude-swap's auto-switcher while it's on.
  /**
   * An account in the rotation whose sign-in has died is said once, out loud enough to reach the user
   * (rotation-sign-in-watch.ts): one sat unusable for about six days with nothing pointing at Settings › Providers.
   * Through `notifier`, so it reaches the Mac with no push key; logged, and filed as the daemon files an error.
   */
  const rotationSignIns = new RotationSignInWatch({
    read: () => readSwapDashboard(),
    tell: async (accounts) => {
      const { title, body } = signInNotice(accounts);
      fileSignInFailure(accounts, (operation, message, sessionId, state) => {
        log(`claude rotation: ${message}`);
        recordDaemonError(operation, message, sessionId, state);
      });
      await notifier.notify({ title, body, source: "conch", target: "providers" });
    },
  });
  const rotation = new RotationSupervisor((line) => {
    log(line);
    // Whatever the switcher says (a switch, a failover, a quarantine): read the list again soon.
    rotationSignIns.soon();
  }, undefined, (to, from) => limitRecovery.noteSwitch(to, from), () => cfg.claudeRotationThreshold);
  rotation.set(cfg.claudeRotation);
  // The sessions conch starts on Default's login, without Claude Code's account question (session-lifecycle.ts).
  launchOnRotatingLogin(cfg.claudeRotation);
  rotationSignIns.set(cfg.claudeRotation);
  // Claude Code's "This session belongs to another account" in a session conch went to send into (inject.ts `guardSend`):
  // nothing goes in, and the user is told once a session, until a later send finds it answered. Its first row, highlighted,
  // exits Claude Code, so it is theirs to answer.
  const accountQuestionTold = new Set<string>();
  onAccountQuestion((pid, asking) => {
    const session = [...panelSessions.values()].find((one) => one.pid === pid);
    if (!session) return;
    if (!asking) {
      accountQuestionTold.delete(session.sessionId);
      return;
    }
    if (accountQuestionTold.has(session.sessionId)) return;
    accountQuestionTold.add(session.sessionId);
    const label = labelForSessionId(session.sessionId);
    log(`account question: "${label}" is asking which account to use; conch sends nothing into it until it's answered`);
    void notifier.notify({
      title: "Claude is asking which account to use",
      body: `"${label}" is waiting on Claude Code's "This session belongs to another account" since the login changed. `
        + "conch won't type into it until it's answered: choose Continue in its window.",
      source: "conch",
    }).catch((error: unknown) => log(`account question notice: ${error}`));
  });
  // Default's sessions stopped on Claude Code's usage-limit menu, put back to work on an account with room
  // (limit-recovery.ts, 2026-11-12). Only while rotation and `limit-auto-resume` are on; a look costs nothing until a
  // session's transcript ends at a limit.
  const limitRecovery = new LimitRecovery({
    enabled: () => cfg.claudeRotation && cfg.limitAutoResume,
    nearLimitPct: () => cfg.claudeRotationThreshold,
    sessions: () => [...panelSessions.values()].flatMap((session): LimitSession[] => {
      if (dismissedSessionIds.has(session.sessionId) || session.parentSessionId) return [];
      const backend = session.backend ?? "claude";
      const usageLimit = latestUsageLimits.get(session.sessionId);
      return [{
        sessionId: session.sessionId,
        label: labelForSessionId(session.sessionId),
        backend,
        ...(session.pid ? { pid: session.pid } : {}),
        ...(session.status ? { status: session.status } : {}),
        // Default's own login, the one claude-swap moves; a profile or a single-session sign-in keeps its account. Read
        // only for a Claude session (limit-recovery.ts looks for Claude Code's menu alone).
        rotation: (session.claudeAccountId ?? "default") === "default" && !session.claudeSignInId,
        ...(usageLimit ? { usageLimit } : {}),
        ...(usageLimit && latestUsageLimitAts.has(session.sessionId) ? { usageLimitAt: latestUsageLimitAts.get(session.sessionId)! } : {}),
      }];
    }),
    readScreen: (session) => readSessionScreen(session.pid),
    stops: { load: () => readState().limitStops ?? [], save: (stops) => updateState({ limitStops: stops }) },
    inPane: async (session) => session.pid !== undefined && await findTmuxPane(session.pid) !== null,
    idleSeconds,
    pressKey: async (session, key) => {
      const pressed = await injectKeys(cfg, session.pid, [key]);
      return !pressed.failed && !pressed.interrupted && (pressed.via === "tmux" || pressed.via === "osascript-focused");
    },
    alive: (session) => session.pid !== undefined && pidAlive(session.pid),
    dashboard: () => readSwapDashboard(),
    liveRunSlots: () => liveRunSessionSlots(),
    switchTo: (slot) => switchRotation(slot),
    // Manual mode for that session, as its row shows it: conch-wide manual mode is about speech and the mic, and this
    // setting is the ask. The mic and speech pass; a message typed now would land in a dictation or cut a reading off.
    typeBlocker: (session) => {
      if (pausedSessionIds.has(session.sessionId)) return "manual mode";
      const state = getLiveState().state;
      if (state === "listening" || state === "recording" || state === "transcribing") return "the mic is open";
      return state === "speaking" ? "conch is speaking" : null;
    },
    // Through the door every send takes (the voice loop's inject): confirmed by the session, refused at a dialog.
    type: async (session, text) => {
      const info = panelSessions.get(session.sessionId);
      if (!info) return "the session has gone";
      const outcome = await enqueue({
        type: "inject",
        sessionId: info.sessionId,
        label: session.label,
        ...(info.cwd ? { cwd: info.cwd } : {}),
        ...(info.pid ? { pid: info.pid } : {}),
        announce: text,
        transcriptPath: info.transcriptPath ?? findTranscript(cfg.claudeDir, info.sessionId),
        // conch's own "carry on" (limit-recovery.ts), never the user's words.
        sendOrigin: "conch",
      });
      if (outcome === true) return true;
      if (outcome === "staged") return "it was typed but not sent: auto-submit is off";
      return typeof outcome === "object" && outcome && "reason" in outcome && typeof outcome.reason === "string" ? outcome.reason : "not delivered";
    },
    notify: (notice) => {
      log(`usage limit: ${notice.text}`);
      for (const failure of notice.failures) recordDaemonError("claude-limit", failure);
      // To the phone and the Mac too, once an episode (limit-recovery.ts `#flush`): a switch and resume he never hears
      // about looks the same as one that never happened.
      void notifier.notify({
        title: notice.needsYou ? "Usage limit: something needs you" : "Usage limit",
        body: notice.text, source: "conch",
      }).catch((error: unknown) => log(`usage limit notice: ${error}`));
    },
    log,
  });
  const limitTimer = setInterval(() => void limitRecovery.look(), LIMIT_LOOK_MS);
  limitTimer.unref?.();
  // `open` and $BROWSER in the sessions conch starts, into the Workbench while `browser-open-in-conch` is on
  // (browser-open.ts): the shim folder written for the setting, and the sessions started from now on routed through it.
  const setUpBrowsers = (on: boolean): void => {
    const error = setUpSessionBrowsers(on, conchInvocation());
    if (error) log(error);
  };
  setUpBrowsers(cfg.browserOpenInConch);
  const configController = createConfigController(cfg, {
    settingsPath: daemonSettingsPath,
    onLiveChange: (key, value) => {
      if (key === "claude-rotation-threshold") rotation.rethreshold();
      if (key === "claude-rotation") {
        rotation.set(value === true);
        launchOnRotatingLogin(value === true);
        rotationSignIns.set(value === true);
      }
      if (key === "browser-open-in-conch") setUpBrowsers(value === true);
      // Off means quiet now, not after the sentence: the reading in progress stops, and every later one is
      // refused at `speak` (cfg.speak is already false here).
      if (key === "speak" && value === false) speech.cancelCurrent();
      // Off unloads the voice (nothing will speak); on brings it back, in manual mode too where memory allows.
      if (key === "speak") {
        kokoroByMode(pause.paused);
        // The phone reads replies itself and learns the switch from the published mode.
        void renderSessionPanel();
      }
      if (key === "meeting-autopause") meetingMic?.setEnabled(value === true);
      if (key === "chief-notify") chiefWakeReady?.poke();
      if (key === "phone" || key === "phone-port" || key === "phone-relay-url" || key === "phone-lan") syncPhoneBridge();
      if (key === "whisper-idle-unload") whisperSupervisor?.armIdleUnload(); // re-arm with the new window (cfg is already updated)
      if (key === "records" && recordsMayStart && !shuttingDown) {
        void records.setEnabled(value === true);
        if (value === true) prioritizeRecords([...panelSessions.values()], theaterNavigation.manualSelectedId ?? selectedId);
      }
    },
  });
  // These controllers own settings/session-action data and side effects for
  // every external viewer. Theater mode only decides whether terminal keys can
  // open and draw their overlays.
  settingsOverlay = new SettingsOverlay({
    controller: configController,
    settingsPath: daemonSettingsPath,
    persist: writeSetting,
    onOpen: () => settingsPause.open(),
    onClose: () => settingsPause.close(),
    onChange: () => void renderSessionPanel(),
  });
  const injectTerminalPrompt = (
    target: Readonly<{ sessionId: string; label: string }>,
    text: string,
  ): boolean => {
    const session = panelSessions.get(target.sessionId);
    if (!session || dismissedSessionIds.has(target.sessionId)) return false;
    enqueue({
      type: "inject",
      sessionId: session.sessionId,
      label: labelForSessionId(session.sessionId),
      cwd: session.cwd,
      pid: session.pid,
      announce: text,
      transcriptPath: session.transcriptPath
        ?? findTranscript(cfg.claudeDir, session.sessionId),
      origin: "user",
      // Keys read from the terminal this daemon runs in: the dashboard's own composer.
      sendOrigin: "dashboard",
    });
    log(`terminal prompt → "${labelForSessionId(session.sessionId)}"`);
    return true;
  };
  /** An agent's close of a session it started: nothing more of it is said, and what it published is still filed. */
  const discardAgentTurns = (target: Readonly<{ sessionId: string; label: string }>): void => {
    waitingToBeHeard.delete(target.sessionId);
    voice.closeWorker(target);
  };
  /**
   * Stop listing and announcing a session: the panel's dismiss, a close of a thread conch can't end, and a confirmed
   * close (`closed`). The person's holds its latest turn for when it shows again; an agent's (`discardTurns`) drops it.
   */
  const dismissSession = (target: Readonly<{ sessionId: string; label: string }>, closed = false, discardTurns = false): void => {
    dismissedSessionIds.add(target.sessionId);
    // The person's dismissal, or one a close of a thread Codex still holds made: neither comes undone when it runs.
    closedByAgents.delete(target.sessionId);
    saveDismissed(dismissedSessionIds);
    if (ledger.lastTurn?.sessionId === target.sessionId) ledger.lastTurn = null;
    panelOrder = panelOrder.filter((sessionId) => sessionId !== target.sessionId);
    panelLabels.delete(target.sessionId);
    if (discardTurns) discardAgentTurns(target);
    else {
      pause.interrupt({ sessionId: target.sessionId, hold: dismissedHeldTurns, preserveHeld: true });
      eventQueue.removePending((event) => event.type === "speak" && event.sessionId === target.sessionId);
    }
    cancelQueuedWakes(target.sessionId);
    theaterNavigation.release();
    log(closed ? `took "${target.label}" off the list until it runs again` : `dismissed "${target.label}" — announcements stopped; session keeps running`);
    void renderSessionPanel();
  };
  /**
   * When the person's Close of a hosted Codex thread was refused because it was mid-turn, by session. Their next Close
   * of it within two minutes is the yes (short, so it answers for the turn that was asked about), as a second close answers Claude Code's stop-tasks question.
   */
  const hostedCloseAsked = new Map<string, number>();
  const closeLiveSession = async (sessionId: string, restart = false, keepTasks = false, byAgent = false): Promise<void | { notCarriedOver: string[]; note?: string; dismissed?: true }> => {
    const session = await refreshSessionForClose(sessionId, panelSessions.get(sessionId), async () =>
      (await registrySnapshot(cfg.claudeDir))?.infos ?? null);
    /**
     * The person's Close, once it has closed the session: its row leaves now, once its last reply is heard
     * (`heardSinceClose`), or stays (agent-close.ts `rowAfterClose`). An agent's close takes its row away itself
     * (`agentSessions`).
     */
    const rowAfterPersonClose = (confirmed: boolean): void => {
      if (byAgent) return;
      const row = rowAfterClose({ backend: session.backend, restart, confirmed, unheard: unheardReply(sessionId) });
      if (row === "now") dismissClosed({ sessionId, label: labelForSessionId(sessionId) }, false);
      else if (row === "once-heard" && !dismissedSessionIds.has(sessionId)) waitingToBeHeard.set(sessionId, false);
    };
    // A thread a Codex app-server hosts has no process of its own to end: the server is asked to unload it, and where
    // conch can't ask, the row is dismissed and the answer says Codex still holds it (codex-thread-close.ts).
    if (!session.pid && !session.jobId && session.backend === "codex" && appServerHost(session.noTerminal)) {
      if (restart) throw new Error("a conversation a Codex app-server hosts can't be restarted from conch; close it, then resume it from Start");
      // An agent's close stops a turn only when forced. The person's is asked first: a Close of a thread mid-turn is
      // refused once, saying so.
      const asked = hostedCloseAsked.get(sessionId);
      const closed = await closeHostedCodexThread(sessionId, {
        // Only Codex's shared daemon listens where conch can connect; the ChatGPT app's own server is on a private stdio.
        codexHomes: hostedBySharedServer(session.noTerminal) ? readCodexAccounts().map((account) => account.configDir) : [],
        stopTurn: byAgent ? !keepTasks : asked !== undefined && Date.now() - asked < 2 * 60_000,
        // Still running in Codex, so dismissed as the person's Dismiss does, what it has to say held: an agent's close too.
        dismiss: () => dismissSession({ sessionId, label: labelForSessionId(sessionId) }),
      }).catch((error) => {
        if (!(error instanceof CodexTurnRunning) || byAgent) throw error;
        hostedCloseAsked.set(sessionId, Date.now());
        throw new Error(`${error.message}. Close it again to stop the turn and close it`);
      });
      hostedCloseAsked.delete(sessionId);
      // Confirmed only when the server unloaded it with nothing to say: an archive it never confirmed may have left the
      // thread open, and one only dismissed is still Codex's.
      rowAfterPersonClose(closed.via === "server" && !closed.note);
      // The apps show a close's note nowhere, so the person's close says it as a notice.
      if (closed.note && !byAgent) {
        void notifier.notify({ title: `"${labelForSessionId(sessionId)}" ${closed.via === "dismissed" ? "is still open in Codex" : "may be archived in Codex"}`, body: closed.note, source: "conch" })
          .catch((error: unknown) => log(`hosted close notice: ${error}`));
      }
      log(`closed "${labelForSessionId(sessionId)}" (${closed.via === "server" ? "unloaded by Codex's app-server" : "dismissed"})${closed.note ? `: ${closed.note}` : ""}`);
      void renderSessionPanel();
      return closed.note ? { notCarriedOver: [], note: closed.note, ...(closed.via === "dismissed" ? { dismissed: true as const } : {}) } : undefined;
    }
    if (!session.pid && !session.jobId) {
      if (isMissingCodexPid(session)) {
        reportedMissingCodexPid.add(session.sessionId);
        recordDaemonError(
          "session-close",
          `${adapterFor(session.backend).displayName} row has no pid`,
          session.sessionId,
          { cwd: session.cwd ?? "", status: session.status ?? "unknown" },
        );
      }
      throw new Error(session.noTerminal ?? "session has no routable pid");
    }
    // Its process is gone: exited, or its pid someone else's since a restart. A restart has nothing to close and no
    // command line to carry over, so it is the resume a start from the sheet makes. A close still goes on to be refused
    // by its identity check, as before.
    if (restart && !session.jobId && session.pid && !registryProcessAlive(session.pid, session.procStart)) {
      const request = resumeRequest(session);
      if (session.cwd && adapterFor(session.backend).folderTrusted(session.cwd) === false) request.trustFolder = true;
      terminalSessionCommand(request); // throws on anything invalid
      refreshStarter(sessionId);
      try {
        await launchSession(request);
      } catch (error) {
        throw new Error(`its process had already ended, and it could not be resumed (${(error as Error).message}); resume it from Start`);
      }
      if (toolsStale.delete(sessionId)) publishedStateWriter.request();
      void renderSessionPanel();
      log(`restarted "${labelForSessionId(sessionId)}": its process (pid ${session.pid}) had already ended, so it was resumed`);
      return { notCarriedOver: [] };
    }
    // Everything a restart needs is read and validated while the session is
    // still running: a relaunch that can't be built must never cost the close.
    let relaunch: ReturnType<typeof restartRequest> | undefined;
    if (restart) {
      if (session.jobId) {
        // Its process is Claude Code's own daemon's, not a Terminal tab's, and
        // what it was started with isn't on any command line conch can read.
        throw new Error("a background session can't be restarted from conch yet; close it, then resume it from Start");
      }
      const args = session.pid ? await readProcessArgs(session.pid) : null;
      if (!args) throw new Error("could not read the session's command line, so it was not closed");
      relaunch = restartRequest(session, args);
      if (session.pid && await managedBackgroundSession(session.pid)) relaunch.request.host = "background";
      // The session already ran in this folder. If its trust came from a
      // launch override (Codex's `-c projects…`), the relaunch needs the same
      // answer; an agent that can't take one at launch ignores the flag.
      if (session.cwd && adapterFor(session.backend).folderTrusted(session.cwd) === false) {
        relaunch.request.trustFolder = true;
      }
      terminalSessionCommand(relaunch.request); // throws on anything invalid, before the close
      refreshStarter(sessionId);
    }
    // A background job is stopped by id (claude stop), window or not. `restart` only words what a second press would do.
    await closeSession(session, { restart, keepTasks });
    // Its process has ended (`closeSession` waits for it), so the close is confirmed.
    rowAfterPersonClose(true);
    // Its out-of-date tools were its old process's: the app's Restart must not come back offering itself before the next
    // look (`refreshToolsStale`, once a minute) judges the new one.
    if (toolsStale.delete(sessionId)) publishedStateWriter.request();
    void renderSessionPanel();
    if (!relaunch) return;
    try {
      await launchSession(relaunch.request);
    } catch (error) {
      throw new Error(`closed, but could not open it again (${(error as Error).message}); resume it from Start`);
    }
    log(`restarted "${labelForSessionId(sessionId)}"${relaunch.notCarriedOver.length ? ` without ${relaunch.notCarriedOver.join(", ")}` : ""}`);
    return { notCarriedOver: relaunch.notCarriedOver };
  };

  /**
   * Fork a session from conch: the same conversation again as a new session beside it, holding the deliverables the
   * original holds. 2026-10-09: the user asked for forking in the app to be easier, with a fork bringing over the
   * deliverables the original session had in conch's review; he had just made several forks, all through the
   * terminal.
   *
   * Claude Code's own fork (`--resume <id> --fork-session`), built the way a restart relaunches (`restartRequest`: the
   * same folder, account and flags, on the same host), and the original keeps running. The fork's id is Claude Code's to
   * choose, so it is adopted when it appears (`adoptForks`).
   */
  /**
   * `conch agent started` and `conch agent close` (agent-close.ts): the sessions under the caller, and a close of some
   * of them, each closed as the Mac's Close closes one. All are checked before any is closed; a close that then fails
   * (the session's own exit, a question it put) is said beside the ones that worked.
   */
  /** The sessions as an agent's close reads them, with the status the apps show (the published rows'), not the registry's. */
  const liveForAgents = (): LiveSession[] => {
    const rows = new Map((lastPublishedPanelState?.rows ?? []).map((row) => [row.id, row]));
    return [...panelSessions.values()].filter((session) => !session.parentSessionId).flatMap((session): LiveSession[] => {
      const row = rows.get(session.sessionId);
      const ended = sessionProcessEnded(session);
      // Ended and dismissed, it is on no surface: nothing of it is left to close.
      if (ended && dismissedSessionIds.has(session.sessionId)) return [];
      return [{
        sessionId: session.sessionId,
        label: labelForSessionId(session.sessionId),
        ...(row?.status === "working" || row?.status === "waiting" || row?.status === "needs" ? { status: row.status } : {}),
        ...(session.startedBySessionId ? { startedBy: session.startedBySessionId } : {}),
        ...(session.startedAt ? { startedAt: session.startedAt } : {}),
        // A background job's own tasks are in its record: `claude stop` ends them without asking (`jobHasBackgroundTasks`).
        ...(row?.waitingOnAgents || (session.jobId && jobHasBackgroundTasks(session.claudeConfigDir ?? cfg.claudeDir, session.jobId))
          ? { backgroundWork: true as const } : {}),
        ...(session.cwd === helpSessionDir() || session.sessionId === chief.inbox.chief?.sessionId ? { kept: true as const } : {}),
        ...(ended ? { ended: true as const } : {}),
        ...(unheardReply(session.sessionId) ? { unheard: true as const } : {}),
      }];
    });
  };
  /** A reply queued, being read aloud, or held (conch paused, or this session in manual mode): one the user hasn't heard. */
  function unheardReply(sessionId: string): boolean {
    const speaking = voice.current().reciting ?? voice.current().handling;
    return speaking?.sessionId === sessionId || ledger.pending.has(sessionId) || ledger.sessionHeldTurns.has(sessionId)
      // A finished turn waits in the queue as `turn-end` until it is read: closed in that moment, it was never heard.
      || eventQueue.pending.some((event) => (event.type === "speak" || event.type === "turn-end") && event.sessionId === sessionId);
  }
  /**
   * A closed session's row off the sidebar and the phone, as the Mac's Dismiss does, until it runs again
   * (`resumedSinceClose`): an agent's close, or the person's Close of a Codex thread (`rowAfterClose`). One the
   * person had dismissed already stays theirs. `ended`: its process is known to have ended already.
   */
  function dismissClosed(session: { sessionId: string; label: string }, ended: boolean, discardTurns = false): void {
    if (dismissedSessionIds.has(session.sessionId)) {
      if (discardTurns) discardAgentTurns(session);
      return;
    }
    dismissSession(session, true, discardTurns);
    closedByAgents.set(session.sessionId, ended);
    saveDismissed(dismissedSessionIds);
  }
  const saveStartedSessions = (next: StartedSessions, what: string): void => {
    if (next === startedSessions) return;
    startedSessions = next;
    try { writeStartedSessions(startedSessions); }
    catch (error) { log(`couldn't save ${what}: ${(error as Error).message}`); }
  };
  /** A session conch saw start, and the session that says it started it: kept when the claim holds (`acceptStarter`). */
  const keepStarter = (sessionId: string, startedBy: string): void => {
    const accepted = acceptStarter(sessionId, startedBy, liveForAgents());
    if (!accepted.ok) log(`not keeping ${startedBy} as the starter of "${labelForSessionId(sessionId)}": ${accepted.why}`);
    else {
      saveStartedSessions(recordStarted(startedSessions, { sessionId, by: startedBy, at: Date.now() }), "who started it");
      joinStartersTeam(sessionId, startedBy);
    }
  };
  /**
   * A session an agent starts joins that agent's project team, unless it is put in another (`conch agent start --team`):
   * a lead's workers are its team's. Not the chief of staff's: what it starts is for whichever team it names.
   */
  const joinStartersTeam = (sessionId: string, startedBy: string): void => {
    const id = parseWindowKey(sessionId).sessionId;
    const team = projectOf(startedBy);
    const next = startersTeamLayout(sidebarLayout, id, team, { chief: chief.isChief(startedBy), paused: team !== undefined && pausedTeams.get(team) !== undefined });
    if (!next) return;
    if (saveLayout(next, "a started session joining its starter's team").ok) {
      log(`"${labelForSessionId(sessionId)}" joins "${sidebarLayout.groups.find((group) => group.id === team)?.name ?? team}", its starter's project team`);
    }
  };
  const agentSessions = async (request: AgentSessionsRequest): Promise<Record<string, unknown>> => {
    const gone = new Set<string>();
    const listed = () => startedUnder(request.caller, liveForAgents(), startedSessions).filter((one) => !gone.has(one.sessionId))
      .map(({ sessionId, label, status, by, backgroundWork, ended, kept }) => ({
        id: sessionId, label, ...(status ? { status } : {}), ...(backgroundWork ? { backgroundWork: true } : {}), ...(ended ? { ended: true } : {}), ...(kept ? { kept: true } : {}), startedBy: by,
      }));
    if (request.action === "list") return { kind: "agent-sessions", sessions: listed() };
    // Whose each session is, and whether it is busy, is read here and now: the request names sessions, and proves nothing.
    const live = liveForAgents();
    const checked = checkAgentClose(request.caller, request.sessions, live, startedSessions, request.force === true, request.restart === true);
    if (!checked.ok) return { kind: "agent-sessions-error", error: checked.error };
    const closed: Array<{ id: string; label: string; forced?: string; notCarriedOver?: string[]; note?: string; dismissed?: true; unconfirmed?: true; ended?: true; rowGone?: true }> = [];
    const notClosed: Array<{ id: string; label: string; error: string }> = [];
    /**
     * Its row and what it had still to say go now, once the close is confirmed (agent-close.ts `rowAfterClose`); one
     * Codex never confirmed keeps both, as the person's Close does.
     */
    const takeRowAway = (session: AgentClose, ended: boolean, confirmed: boolean): { rowGone?: true } => {
      if (rowAfterClose({ restart: request.restart === true, confirmed, unheard: session.unheard === true, byAgent: true }) !== "now") return {};
      dismissClosed(session, ended, true);
      return { rowGone: true };
    };
    for (const session of checked.close) {
      // Its replies still queued are filed while it is listed: once its process has ended, the queue would find it gone.
      if (session.dismiss) await voice.fileQueuedReplies(session.sessionId);
      if (!session.end) {
        // Its process had already ended: only its row is left to take away.
        const row = takeRowAway(session, true, true);
        // What it started, still running, stays under the chain that started it.
        saveStartedSessions(closeStarted(startedSessions, session, live.filter((one) => !gone.has(one.sessionId)), Date.now()), "the close");
        gone.add(session.sessionId);
        closed.push({ id: session.sessionId, label: session.label, ended: true, ...row });
        log(`dismissed "${session.label}" (${session.sessionId}), which had already ended, for "${labelForSessionId(request.caller)}" (${request.caller}), which started it`);
        continue;
      }
      // Unforced, a session that turns out to have background tasks is left running, and nothing is left on its screen.
      const close = () => closeLiveSession(session.sessionId, request.restart === true, request.force !== true, true);
      const asks = (error: unknown) => error instanceof Error && error.message.startsWith("Claude Code is asking before it stops");
      try {
        // Claude Code asks before it stops a session's tasks, and a second close is the yes: an agent's is `--force`.
        const done = await close().catch((error) => {
          if (request.force && asks(error)) return close();
          throw error;
        });
        const busy = request.force && (session.status !== "waiting" || session.backgroundWork)
          ? session.backgroundWork ? "it had background work" : session.status === "needs" ? "it was asking the user" : session.status === "working" ? "it was mid-turn" : "its state was unknown"
          : undefined;
        // A close that came back with a note is unconfirmed: Codex's server never confirmed the unload, or conch could
        // only dismiss the thread (`closeHostedCodexThread`), which is still open in Codex.
        const dismissed = !!(done && done.dismissed);
        const unconfirmed = !!(done && done.note) && !dismissed;
        const row = session.dismiss ? takeRowAway(session, false, !(done && done.note)) : {};
        closed.push({ id: session.sessionId, label: session.label, ...(busy ? { forced: busy } : {}), ...(done && done.notCarriedOver.length ? { notCarriedOver: done.notCarriedOver } : {}), ...(done && done.note ? { note: done.note } : {}), ...(dismissed ? { dismissed: true as const } : {}), ...(unconfirmed ? { unconfirmed: true as const } : {}), ...row });
        log(`${request.restart ? "restarted" : unconfirmed ? "asked Codex to close" : "closed"} "${session.label}" (${session.sessionId}) for "${labelForSessionId(request.caller)}" (${request.caller}), which started it${busy ? `: FORCED while ${busy}` : ""}`);
        // A restart is still its starter's: `closeLiveSession` stamps its record afresh (`refreshStarter`). One only
        // dismissed, still open in Codex, is still its starter's should it come back; one unconfirmed is still listed.
        if (row.rowGone) saveStartedSessions(closeStarted(startedSessions, session, live.filter((one) => !gone.has(one.sessionId)), Date.now()), "the close");
        if (row.rowGone || dismissed) gone.add(session.sessionId);
      } catch (error) {
        // A forced close asked a second time (the highlight was off Exit): in an agent's words, not the Close button's.
        const said = error instanceof CodexTurnRunning ? `${error.message}; let the turn finish, or pass --force to stop it and close`
          : asks(error) ? "Claude Code asked again before stopping its background tasks, so it is still running; run the close with --force once more"
          : (error as Error).message.split("\n")[0]!;
        notClosed.push({ id: session.sessionId, label: session.label, error: said });
      }
    }
    return { kind: "agent-sessions", ...(request.restart ? { restarted: closed } : { closed }), ...(notClosed.length ? { notClosed } : {}), sessions: listed() };
  };
  const forkLiveSession = async (
    sessionId: string,
    options: { label?: string; wait?: boolean } = {},
  ): Promise<{ notCarriedOver: string[]; forkId?: string; label?: string; running?: string }> => {
    const session = panelSessions.get(sessionId);
    if (!session) throw new Error("session is not live");
    if (!session.pid && !session.jobId) throw new Error(session.noTerminal ?? "session has no routable pid");
    // A background job's pid, when it has one, is the window attached to it (`claude attach`), not its command line.
    const args = session.jobId ? [] : session.pid ? await readProcessArgs(session.pid) : null;
    if (!args) throw new Error("could not read the session's command line, so it was not forked");
    const fork = forkRequest(session, args);
    // A background job's own flags can't be read: it gets the default a new session gets, permissions included.
    if (session.jobId && cfg.bypassPermissions) fork.request.bypassPermissions = true;
    if (!session.jobId && session.pid && await managedBackgroundSession(session.pid)) fork.request.host = "background";
    if (session.cwd && adapterFor(session.backend).folderTrusted(session.cwd) === false) fork.request.trustFolder = true;
    terminalSessionCommand(fork.request); // throws on anything invalid, before anything starts
    const label = labelForSessionId(sessionId);
    const pending: PendingFork = {
      parentId: sessionId, conversationId: fork.request.resumeSessionId!, label, at: Date.now(),
      ...(options.label ? { forkLabel: options.label } : {}),
    };
    // An agent's fork (`conch_fork`) is answered once it is seen running, or with why it isn't: `adoptForks` settles this.
    const adopted = options.wait
      ? new Promise<{ forkId: string; label: string }>((resolve) => forkWaiters.set(pending, resolve))
      : undefined;
    pendingForks.push(pending);
    let launched: Awaited<ReturnType<typeof launchSession>>;
    try {
      launched = await launchSession(fork.request);
    } catch (error) {
      pendingForks.splice(pendingForks.indexOf(pending), 1);
      forkWaiters.delete(pending);
      throw error;
    }
    log(`forked "${label}"${fork.notCarriedOver.length ? ` without ${fork.notCarriedOver.join(", ")}` : ""}`);
    void renderSessionPanel();
    if (!adopted) return { notCarriedOver: fork.notCarriedOver };
    const tty = launched?.tty;
    const executable = adapterFor(fork.request.backend).executable;
    let lastLook = Date.now();
    try {
      const seen = await awaitForkStart({
        adopted,
        state: async () => tty ? tabAgentState(await terminalTabCommands(tty), executable) : "unknown",
        lastWords: async () => tty ? lastTabLines(await readTerminalTab(tty)) : undefined,
        // A registry read every few seconds besides the sessions folder's own watch, so adoption isn't left to the 20 s timer.
        look: () => {
          if (Date.now() - lastLook < 3_000) return;
          lastLook = Date.now();
          void renderSessionPanel();
        },
        where: tty ? `Terminal (${tty})` : launched?.backgroundId ? `conch's background host (${launched.backgroundId})` : "a new window",
        sleep: (ms) => Bun.sleep(ms),
        now: Date.now,
      });
      return { notCarriedOver: fork.notCarriedOver, ...seen };
    } catch (error) {
      pendingForks.splice(pendingForks.indexOf(pending), 1);
      log(`the fork of "${label}" didn't start: ${(error as Error).message.split("\n")[0]}`);
      throw error;
    } finally {
      forkWaiters.delete(pending);
    }
  };
  /** The forks an agent is waiting on (`forkLiveSession`'s `wait`), told by `adoptForks` when theirs appears. */
  const forkWaiters = new Map<PendingFork, (seen: { forkId: string; label: string }) => void>();
  /**
   * A fork that has appeared (`pendingForkFor`): it gets its parent's deliverables as they were (`inheritedState`) and,
   * while it still reads as its parent, a label that tells the two apart.
   */
  let adoptingForks = false;
  const adoptForks = async (sessions: readonly SessionInfo[]): Promise<void> => {
    if (adoptingForks) return;
    adoptingForks = true;
    try {
      const now = Date.now();
      pendingForks.splice(0, pendingForks.length, ...pendingForks.filter((fork) => now - fork.at < FORK_ADOPT_WITHIN_MS));
      for (const session of sessions) {
        if (!pendingForks.length) break;
        if (!session.pid || !pendingForks.some((fork) => (session.startedAt ?? 0) >= fork.at - 10_000)) continue;
        const match = pendingForkFor(session, await readProcessArgs(session.pid), pendingForks);
        if (!match) continue;
        pendingForks.splice(pendingForks.indexOf(match), 1);
        const state = inheritedState(ledger.sessionStates.get(match.parentId), ledger.sessionStates.get(session.sessionId), match.label, now);
        if (state) {
          ledger.sessionStates.set(session.sessionId, state);
          ledger.saveReviews();
        }
        const current = labelForSessionId(session.sessionId);
        let forkLabel = current;
        if (current === match.label || match.forkLabel) {
          const renamed = renameSessionLabel(session.sessionId, current, match.forkLabel ?? `${match.label} · fork`);
          relabelRuntimeSession(session.sessionId, current, renamed.label);
          forkLabel = renamed.label;
        }
        forkWaiters.get(match)?.({ forkId: session.sessionId, label: forkLabel });
        const held = state?.reviews?.length ?? 0;
        log(`adopted the fork of "${match.label}"${held ? `, holding its ${held} deliverable${held === 1 ? "" : "s"}` : ""}`);
        void renderSessionPanel();
      }
    } finally {
      adoptingForks = false;
    }
  };
  /**
   * Start a session for an agent (`conch_start`) and answer once conch sees it running: its id and label; that it runs,
   * and where, when conch can't see it as a session yet; or why it stopped, with what its tab said. 2026-11-10: the
   * user, on choosing which account a session runs on, wanted one session to start an agent for him through conch on
   * another account when its own was out of credits. The asking agent then reads its reply with
   * `conch_transcript_tail`.
   *
   * A new conversation's id is the agent's own to choose, so the session is known by where it runs, the tab or the
   * background host this start opened (session-start-wait.ts), and waited on as an agent's fork is (`awaitForkStart`).
   */
  /**
   * Settings › Providers' Codex side: list, add, sign in, remove, check, usage and cloud, each answered with every
   * account's status. A read that comes back unavailable says why (`statusDetail`): logged, and filed once per account
   * and reason until it reads again. Until 2026-11-12 a failed read was a bare "Status unavailable" in the app and
   * nothing anywhere else, so when the user said his Codex accounts were broken nothing said what had gone wrong.
   */
  const reportedCodexReads = new Map<string, string>();
  const codexAccounts = async (message: Extract<ClaudeAccountRequest, { kind: "codex-accounts" }>) => {
    const created = message.action === "add" ? addCodexAccount(message.label!, message.configDir) : undefined;
    if (message.action === "remove" || message.action === "login") {
      const account = requireCodexAccount(message.id!);
      await assertCodexAccountIdle(account);
      invalidateCodexAccount(account);
      if (message.action === "remove") removeCodexAccount(account.id);
      else {
        await runCodexInstall(account.configDir);
        await startCodexAccountTerminal(account, "login");
      }
    }
    if (message.action === "cloud") {
      const account = requireCodexAccount(message.id!);
      if ((await cachedCodexAccount(account, true)).account.authType !== "chatgpt") throw new Error("Connect a ChatGPT account to use Codex cloud.");
      await startCodexAccountTerminal(account, "cloud");
    }
    const reads = await Promise.all(readCodexAccounts().map(account => cachedCodexAccount(account,
      message.action === "usage" || (message.action === "refresh" && message.id === account.id))));
    for (const { account } of reads) {
      const why = account.status === "unavailable" ? account.statusDetail ?? "Codex gave no reason." : undefined;
      if (!why) {
        reportedCodexReads.delete(account.id);
        continue;
      }
      if (reportedCodexReads.get(account.id) === why) continue;
      reportedCodexReads.set(account.id, why);
      log(`codex accounts: couldn't check "${account.label}": ${why}`);
      recordDaemonError("codex-account-read", `Couldn't check the Codex account "${account.label}": ${why}`, undefined, { account: account.id });
    }
    for (const { account } of reads) {
      if (account.usageDetail && message.action === "usage") log(`codex accounts: no usage for "${account.label}": ${account.usageDetail}`);
    }
    const accounts = reads.map(read => read.account);
    void renderSessionPanel();
    return { kind: "codex-accounts" as const, accounts,
      execution: deviceExecutionCatalog(ownerDeviceId, hostname(), readClaudeAccounts(cfg.claudeDir), accounts),
      usage: { state: "ready" as const, source: "codex-app-server" as const, accounts: reads.map(read => read.usage) },
      ...(created ? { createdAccountId: created.id } : {}),
      ...(message.action === "login" ? { loginOpened: true as const } : {}),
      ...(message.action === "cloud" ? { cloudOpened: true as const } : {}) };
  };

  const startLiveSession = async (request: StartSessionRequest, label?: string): Promise<{ sessionId?: string; label?: string; running?: string; backgroundId?: string }> => {
    const asked = { backend: request.backend, at: Date.now(), before: new Set(panelSessions.keys()),
      ...(request.resumeSessionId ? { resuming: request.resumeSessionId } : {}) };
    const launched = await launchSession(request);
    const tty = launched?.tty;
    const backgroundId = launched?.backgroundId;
    const where = tty ? `Terminal (${tty})` : backgroundId ? `conch's background host (${backgroundId})` : "a new Terminal window";
    log(`started ${request.backend} for an agent in ${where}, in ${request.cwd ?? conchHome()}`);
    void renderSessionPanel();
    // Terminal took the command but couldn't say which tab: nothing to know the session by.
    if (!tty && !backgroundId) return { running: where };
    let looking = true;
    const adopted = (async () => {
      while (looking) {
        const found = await startedSessionFor([...panelSessions.values()], { ...asked, ...(tty ? { tty } : { backgroundId }) }, {
          ttyOf: defaultTtyForPid,
          backgroundPid: (name) => backgroundStartupPid(name),
        });
        if (found) return { forkId: found.sessionId, label: labelForSessionId(found.sessionId) };
        await Bun.sleep(1_000);
      }
      throw new Error("stopped looking");
    })();
    adopted.catch(() => {});
    const executable = adapterFor(request.backend).executable;
    let lastLook = Date.now();
    try {
      const seen = await awaitForkStart({
        adopted,
        noun: "the new session",
        // A background host's session ends with its agent: gone is gone, and anything else is not known from here.
        state: async () => tty
          ? tabAgentState(await terminalTabCommands(tty), executable)
          : await tmuxSessionAlive(conchTmux(), backgroundId!) === false ? "gone" : "unknown",
        lastWords: async () => tty ? lastTabLines(await readTerminalTab(tty)) : undefined,
        look: () => {
          if (Date.now() - lastLook < 3_000) return;
          lastLook = Date.now();
          void renderSessionPanel();
        },
        where,
        sleep: (ms) => Bun.sleep(ms),
        now: Date.now,
      });
      if (!("forkId" in seen)) return { running: seen.running, ...(backgroundId ? { backgroundId } : {}) };
      let named = seen.label;
      if (label && label !== named) {
        const renamed = renameSessionLabel(seen.forkId, named, label);
        relabelRuntimeSession(seen.forkId, named, renamed.label);
        named = renamed.label;
        void renderSessionPanel();
      }
      log(`the ${request.backend} session an agent started is "${named}"`);
      return { sessionId: seen.forkId, label: named, ...(backgroundId ? { backgroundId } : {}) };
    } catch (error) {
      log(`the ${request.backend} session an agent started didn't start: ${(error as Error).message.split("\n")[0]}`);
      throw error;
    } finally {
      looking = false;
    }
  };

  /**
   * The chief of staff (chief-session.ts): started here and nowhere else, waited on until conch sees it running, and
   * known from then on by that id and process. One at a time: while the recorded one is live, a second start is
   * refused, and so is any start before conch has read which sessions are running (a daemon just restarted would
   * otherwise see no chief and replace a running one). A session that started where conch couldn't tell which it is,
   * is not the chief.
   */
  let chiefStarting = false;
  /**
   * Are conch's hooks firing in the chief conch just started? What the user says there is filed from its
   * UserPromptSubmit hook, so its SessionStart hook must reach conch within three minutes. One whose doesn't is no longer the
   * chief (`dropChief`). Which session is the chief is conch's own record of what it started (`startChief`, chief-inbox.ts
   * `tend`), never anything the process says; how it runs is the user's settings', as any session's.
   */
  async function checkChiefHooks(sessionId: string): Promise<void> {
    const id = parseWindowKey(sessionId).sessionId;
    const started = Date.now();
    let warned = false;
    for (;;) {
      if (hookStarted.has(id) || chief.inbox.chief?.sessionId !== id) return;
      if (Date.now() - started >= 180_000) return dropChief(sessionId);
      if (!warned && Date.now() - started >= 60_000) {
        warned = true;
        void notifier.notify({ title: "The chief of staff started slowly", source: "conch",
          body: "The chief started slowly, and conch is still waiting for its hooks. It will wait another two minutes; if they never arrive, run conch install." })
          .catch((error: unknown) => log(`chief hooks notice: ${error}`));
      }
      await Bun.sleep(2_000);
    }
  }
  /**
   * A chief whose hooks never reached conch is no longer the chief: nothing said there could be filed. It is left
   * running, and the user told once, so he can close it and start the chief again once conch's hooks are wired.
   */
  function dropChief(sessionId: string): void {
    if (!chief.forget(sessionId, "conch's hooks never reached it")) return;
    void renderSessionPanel();
    const label = labelForSessionId(sessionId);
    void notifier.notify({ title: "The chief of staff isn't running conch's hooks", source: "conch", macAction: "start-chief",
      body: `"${label}" started without conch's hooks reaching conch, so nothing you say there can be filed, and it isn't the chief. Run conch install to wire them, close it, then start the chief again.` })
      .catch((error: unknown) => log(`chief hooks notice: ${error}`));
  }
  const startChief = async (request: StartSessionRequest): ReturnType<typeof startLiveSession> => {
    if (!sessionsRead) throw new Error("conch has only just started and hasn't yet read which sessions are running. Try again in a moment.");
    const recorded = chief.inbox.chief?.sessionId;
    const live = chiefRunning(recorded, [...panelSessions.values()]);
    if (live || chiefStarting) throw new Error(live ? "conch's chief of staff is already running." : "conch's chief of staff is already starting.");
    chiefStarting = true;
    try {
      const started = await startLiveSession({ ...request, options: { model: cfg.chiefModel } }, CHIEF_SESSION_LABEL);
      if (!started.sessionId) {
        throw new Error(`It opened in ${started.running ?? "a new window"}, but conch couldn't tell which session it is, so it isn't the chief of staff. Close it and start the chief again.`);
      }
      chief.record(started.sessionId, panelSessions.get(started.sessionId)?.pid);
      log(`the chief of staff is "${started.label ?? CHIEF_SESSION_LABEL}" (${chief.inbox.chief?.sessionId})`);
      void checkChiefHooks(started.sessionId);
      return started;
    } finally {
      chiefStarting = false;
    }
  };
  // 2026-10-05: the user, after using #502, didn't see the point of the Approve button and suggested showing it only
  // when the agent flags in the review that it is asking him to approve the work. So Approve is offered
  // only on a result whose agent asked (`asksApproval`), and approving it tells that agent: once the 10 s undo window
  // has closed, `Approved: <label>.` goes to its session as the composer's own send does (`inject`, so voice-loop
  // `deliverToSession`, confirmed by the agent's own evidence, and back to the draft if it can't land). The DAEMON holds
  // it, so closing the app inside the window still sends it; a daemon restart inside the window drops it
  // (review-approval.ts), and the approval itself stays.
  const sendApprovalMessage = (sessionId: string, text: string): void => {
    const session = panelSessions.get(sessionId);
    const label = labelForSessionId(sessionId);
    if (!session || dismissedSessionIds.has(sessionId)) {
      log(`approved a deliverable of "${label}", but its session ${session ? "is dismissed" : "has ended"}, so its agent wasn't told`);
      recordDaemonError("approval-message", "Approved, but conch couldn't tell the agent: its session is no longer here.", sessionId);
      return;
    }
    const sent = enqueue({
      ...approvedInjectEvent({
        sessionId: session.sessionId,
        cwd: session.cwd,
        pid: session.pid,
        transcriptPath: session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId),
      }, label, text),
      // His click, in conch's words: not something he said, so never filed as his (chief-inbox.ts).
      sendOrigin: "conch",
    });
    void Promise.resolve(sent).then((outcome) => {
      const how = outcome === true ? "delivered" : outcome === "staged" ? "left in its input box"
        : typeof outcome === "object" && outcome && "reason" in outcome && outcome.reason ? `not delivered (${outcome.reason})` : "not delivered";
      log(`told "${label}" its result was approved: ${how}`);
    });
  };
  const heldApprovals = new HeldApprovalMessages({
    holdMs: UNAPPROVE_WINDOW_MS,
    deliver: sendApprovalMessage,
    // An undo that somehow missed the cancel: still approved, at the time it was held for. One no longer held (removed,
    // or its session gone) is sent on, and the send finds out whether there is anyone to tell.
    stillApproved: (sessionId, review, approvedAt) => {
      const filed = heldDeliverable(ledger.sessionStates.get(sessionId), review);
      return filed === undefined || filed.approvedAt === approvedAt;
    },
    log,
  });
  const reviewApprovals = reviewApprovalActions({
    ledger,
    held: heldApprovals,
    now: () => Date.now(),
    log,
    changed: () => void renderSessionPanel(),
  });
  const sessionActions: SessionActionsController = {
    voiceCandidates: () => availableVoiceRing(cfg),
    effectiveVoice: (target) => voiceFor(cfg, target.label),
    previewVoice: (target, voice) => {
      speech.cancelCurrent();
      enqueue({
        type: "speak",
        sessionId: target.sessionId,
        label: "",
        announce: `${target.label} sounds like this.`,
        voice,
      });
    },
    setVoice: (target, voice) => {
      setVoiceOverride(target.label, voice);
      log(`voice pinned for "${target.label}" -> ${voice}`);
    },
    resetVoice: (target) => {
      const changed = clearVoiceOverride(target.label);
      log(`voice reset to auto for "${target.label}"`);
      return changed;
    },
    isPrioritized: (sessionId) => prioritizedSessionIds.has(sessionId),
    setPrioritized: (sessionId, prioritized) => {
      if (prioritized) prioritizedSessionIds.add(sessionId);
      else prioritizedSessionIds.delete(sessionId);
      log(`${prioritized ? "★ prioritized" : "normal hand-off for"} "${
        labelForSessionId(sessionId)
      }"`);
      void renderSessionPanel();
    },
    rename: (target, label, delivered) => {
      const renamed = renameSessionLabel(
        target.sessionId,
        target.label,
        label,
      );
      relabelRuntimeSession(target.sessionId, target.label, renamed.label);
      log(`renamed "${target.label}" -> "${renamed.label}"${
        renamed.voiceMigrated ? " (voice pin migrated)" : ""
      }`);
      const agent = adapterFor(target.backend).displayName;
      const receipt = createRecordOperation(observeRecords, { sessionId: target.sessionId }, "delivery");
      receipt.emit("accepted", "provider-command-accepted");
      // The agent's own rename command, typed by conch: never the user's words, whatever is in the box beside it.
      const command = providerRenameCommand(target, renamed.label);
      if (command) chief.typed(target.sessionId, command, "conch");
      const synced = renameProviderSession(cfg, target, renamed.label).then((provider) => {
        receipt.emit(provider.kind === "delivered" ? "delivered" : "failed",
          provider.kind === "delivered" ? "transport-submitted" : provider.kind === "unsupported" ? "provider-command-unsupported" : provider.reason);
        if (provider.kind === "delivered") {
          log(`synced ${agent} label via ${provider.via}`);
        } else if (provider.kind === "unroutable") {
          recordDaemonError(
            "session-rename",
            `Conch renamed the session, but ${agent} did not: ${provider.reason}`,
            target.sessionId,
            { label: renamed.label, backend: target.backend ?? "claude" },
          );
        }
      }).catch((error) => {
        receipt.emit("unknown", "delivery-outcome-unknown");
        recordDaemonError(
          "session-rename",
          `Conch renamed the session, but ${agent} did not: ${
            error instanceof Error ? error.message : String(error)
          }`,
          target.sessionId,
          { label: renamed.label, backend: target.backend ?? "claude" },
        );
      });
      // Only an `awaitDelivery` rename (the Mac app) passes this: it takes the front back once typed.
      delivered?.(synced);
      void renderSessionPanel();
      return renamed.label;
    },
    markReviewViewed: (target, review, path) => {
      const state = ledger.sessionStates.get(target.sessionId);
      const held = state?.reviews;
      if (!state || !held?.length) return false;
      const next = markReviewViewed(held, review, Date.now(), path);
      if (!next) return false;
      ledger.sessionStates.set(target.sessionId, {
        ...state,
        reviews: next,
        ...(state.review?.id === review ? { review: next.find((one) => one.id === review)! } : {}),
      });
      ledger.saveReviews();
      void renderSessionPanel();
      return true;
    },
    removeReview: (target, which) => {
      if (!ledger.removeDeliverables(target.sessionId, which)) return false;
      log(`removed ${"review" in which ? "a deliverable" : "an artifact"} from "${target.label}"`);
      void renderSessionPanel();
      return true;
    },
    // Approving marks a result done and earns a piece of sea glass (#502), only for one its agent asked about, and holds
    // `Approved: …` for its agent for the undo window (`reviewApprovals`, above). Undo inside it cancels that message.
    approveReview: (target, review) => reviewApprovals.approve(target, review),
    unapproveReview: (target, review) => reviewApprovals.unapprove(target, review),
    dismiss: (target) => dismissSession(target),
    close: async (target) => {
      await closeLiveSession(target.sessionId);
      log(`closed "${target.label}" cleanly`);
    },
    restore: restoreDismissedSession,
    // Same raise `revealOnTurn` uses: Terminal.app by tty, no focus steal.
    reveal: (target) => target.pid ? raiseWindow(target.pid, "app") : Promise.resolve(false),
    // A background job no window is attached to: a new Terminal window running
    // `claude attach <jobId>`. Once it attaches, the row routes to it.
    attach: (target) => {
      const session = panelSessions.get(target.sessionId);
      if (!session?.jobId) return Promise.resolve(false);
      return attachTerminalSession(session.jobId, session.cwd, {}, session.claudeAccountId).then(() => {
        // A parked one (parked-jobs.ts) comes back with it: Claude Code respawns a job something attaches to.
        log(`opened ${session.parked ? "parked " : ""}"${target.label}" in Terminal (claude attach ${session.jobId})${session.parked ? ", bringing it back" : ""}`);
        return true;
      }, (error) => {
        recordDaemonError(
          "session-attach",
          `Could not open the session in Terminal: ${error instanceof Error ? error.message : String(error)}`,
          target.sessionId,
          { jobId: session.jobId ?? "", cwd: session.cwd ?? "" },
        );
        return false;
      });
    },
    // B2: the model and effort for THIS session, through the agent's own picker and its
    // session-only key (session-settings.ts). `/model <name>` saved Claude's default for every
    // new session and reached Codex as a message to the model.
    setSettings: async (target, requested) => {
      const backend = target.backend ?? "claude";
      const change = withCarriedEffort(backend, requested, sessionSettingsSamples.get(target.sessionId), accountSessionCatalog(target.sessionId, backend));
      const settle = (state: SessionSettingsChangeState): void => {
        sessionSettingsChanges.set(target.sessionId, state);
        void renderSessionPanel();
      };
      const wanted = [change.model, change.effort].filter(Boolean).join(" · ");
      const startedAt = Date.now();
      // `file: false` for a no the session's state gave (busy, waiting on you, a dialog or unsent words in the way): its
      // row says so and a retry later works, so it is no failure of conch's to file (2026-11-11, docs/failure-tickets.md).
      const refuse = (message: string, file = true): false => {
        settle({ state: "failed", ...change, at: Date.now(), startedAt, message });
        log(`"${target.label}" stays as it is (${wanted}): ${message}`);
        if (file) recordDaemonError("session-settings", `Could not change "${target.label}" to ${wanted}: ${message}`, target.sessionId, { ...change, backend });
        return false;
      };
      if (sessionSettingsChanges.get(target.sessionId)?.state === "applying") {
        log(`"${target.label}": a model change is already under way; ${wanted} not sent`);
        return false;
      }
      if (!target.pid) return refuse("the session has no terminal conch can type into");
      const status = lastPanelModel?.rows.find((row) => row.sessionId === target.sessionId)?.status;
      if (status === "working" && !AGENT_SESSION_SETTINGS[backend].changesMidTurn) {
        return refuse("the session is working; change it when its turn is over", false);
      }
      if (status === "needs") return refuse("the session is waiting on you; answer it first", false);
      settle({ state: "applying", ...change, at: startedAt, startedAt });
      const receipt = createRecordOperation(observeRecords, { sessionId: target.sessionId }, "delivery");
      receipt.emit("accepted", "provider-command-accepted");
      const delivered = (result: { via: string }) => result.via === "tmux" || result.via === "osascript-focused";
      const outcome = await withUIHold((ui) => driveSessionSettings(backend, change, {
        read: () => readSessionScreen(target.pid),
        press: async (keys) => delivered(await ui.keys(cfg, target.pid, keys)),
        // Typed and NOT submitted: the driver checks the prompt holds exactly this before Enter.
        type: async (words) => {
          chief.typed(target.sessionId, words, "conch");
          return delivered(await ui.text({ ...cfg, autoSubmit: false }, target.pid, words, { clipboardFallback: false }));
        },
        sleep: (ms) => Bun.sleep(ms),
      })).catch((error): { ok: false; reason: string } => ({
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      }));
      receipt.emit(outcome.ok ? "delivered" : "failed", outcome.ok ? "transport-submitted" : "delivery-unconfirmed");
      if (!outcome.ok) return refuse(outcome.reason, !("declined" in outcome && outcome.declined));
      settle({ state: "applied", ...change, at: Date.now(), startedAt, message: outcome.message });
      log(`"${target.label}" now runs ${wanted} for this session only: ${outcome.message}`);
      return true;
    },
  };
  sessionActionsOverlay = new SessionActionsOverlay({
    controller: sessionActions,
    onOpen: () => settingsPause.open(),
    onClose: () => settingsPause.close(),
    onChange: () => void renderSessionPanel(),
  });
  restoreSessionsOverlay = new RestoreSessionsOverlay({
    controller: sessionActions,
    onOpen: () => settingsPause.open(),
    onClose: () => settingsPause.close(),
    onChange: () => void renderSessionPanel(),
  });
  sessionStartOverlay = new SessionStartOverlay({
    controller: {
      start: async (request) => {
        await launchSession(request);
        log(`started fresh ${request.backend} session in ${request.cwd ?? conchHome()}`);
        void renderSessionPanel();
      },
    },
    defaultCwd: conchHome(),
    // Read at open, so the toggle starts from the setting as it is now.
    bypassDefault: () => cfg.bypassPermissions,
    onOpen: () => settingsPause.open(),
    onClose: () => settingsPause.close(),
    onChange: () => void renderSessionPanel(),
  });
  terminalComposer = new TerminalComposer({
    controller: { submit: injectTerminalPrompt },
    onChange: () => void renderSessionPanel(),
  });
  terminalQuestionController = new TerminalQuestionController(
    () => void renderSessionPanel(),
  );
  const enrichSocketAudioCommand = (event: InstantAudioCommand): InstantAudioCommand => {
    const session = panelSessions.get(event.sessionId);
    const known = latestTurnBySession.get(event.sessionId)
      ?? (voice.current().reciting?.sessionId === event.sessionId ? voice.current().reciting : null)
      ?? (ledger.lastTurn?.sessionId === event.sessionId ? ledger.lastTurn : null);
    return enrichTargetedAudioCommand(event, {
      session,
      known,
      label: labelForSessionId(event.sessionId),
      transcriptPath: findTranscript(cfg.claudeDir, event.sessionId),
    });
  };
  const socketTurnCallbacks: SocketTurnEventCallbacks = {
    busy: () => eventQueue.busy(),
    capturing: () => voice.capturing(),
    stopSpacebar: () => stopReciting("spacebar"),
    droppedStop: () => log("stop arrived with nothing running — ignored"),
    setSessionPaused: setSessionPausedFrom,
    isDismissedSession: (sessionId) => dismissedSessionIds.has(sessionId),
    enrichAudioCommand: enrichSocketAudioCommand,
    enqueueInstant: (event) => instantControls.enqueueInstant(event),
    enqueue,
  };
  const sessionCommandDispatchOptions: SessionCommandDispatchOptions = {
    controller: sessionActions,
    pause: sessionCommandPause,
    targetForSessionId: sessionActionTarget,
    isDismissed: (sessionId) => dismissedSessionIds.has(sessionId),
  };
  const terminalMirror = createTerminalMirror();
  /**
   * Keeping the agent CLIs up to date (agent-updates.ts, `agent-auto-update`): Settings › Providers shows it and starts an
   * "Update now". A session is only ever read here, for "still on an older version"; conch never restarts one over this.
   */
  const agentUpdater = new AgentUpdater(agentUpdaterDeps({
    configDir: dirname(daemonSettingsPath),
    enabled: () => cfg.agentAutoUpdate,
    log,
    sessions: () => [...panelSessions.values()].flatMap((session) => {
      const executable = session.processIdentity?.executable;
      return executable ? [{ backend: session.backend, executable }] : [];
    }),
  }));
  /**
   * The logins inventory (login-inventory.ts): read when the Mac app's Settings › Logins or `conch logins` asks, then kept
   * for a few minutes. Project-scoped MCP servers are read for the folders conch's live sessions work in, for the account
   * each runs as.
   */
  const loginInventory = createLoginInventory({
    sources: () => loginSources({
      claudeDir: cfg.claudeDir,
      browserProfiles: () => browserProfiles,
      projects: () => loginProjects(panelSessions.values()),
    }),
    log,
  });
  /**
   * Settings › Skills (skills-library.ts): every account's skills, read when asked; the public indexes, read from the
   * cache and refreshed in the background once a day (skill-indexes.ts); Add's and Try's writes.
   */
  const skillsLibrary = createSkillsLibrary({
    homes: () => libraryHomes(cfg.claudeDir),
    discover: createSkillIndexes({ log }),
    // Settings › Workflows' runs (workflows.ts): each live session's, by its transcript's folder, where Claude Code
    // keeps them (another agent's has none there).
    sessions: () => [...panelSessions.values()]
      .map((session) => ({ id: session.sessionId, label: labelForSessionId(session.sessionId),
        ...(session.transcriptPath ? { transcriptPath: session.transcriptPath } : {}) })),
  });
  const runtimeControlDispatchOptions: RuntimeControlDispatchOptions = {
    historyPage: (message) => records.historyPage({ ...message,
      session: historySessionFor(ownerDeviceId, message.session, { sessions: panelSessions, agents: panelAgents }) }),
    historyItem: (message) => records.historyItem({ ...message,
      session: historySessionFor(ownerDeviceId, message.session, { sessions: panelSessions, agents: panelAgents }) }),
    listResumable: (message) => accountResumableSessions({
      ...(message.query === undefined ? {} : { query: message.query }),
      ...(message.limit === undefined ? {} : { limit: message.limit }),
      ...(process.env.CONCH_CONFIG_DIR === undefined
        ? {}
        : { configDir: process.env.CONCH_CONFIG_DIR }),
      ...(process.env.CLAUDE_CONFIG_DIR === undefined
        ? {}
        : { claudeHome: cfg.claudeDir }),
    }, readClaudeAccounts(cfg.claudeDir), readCodexAccounts()),
    accountTools: message => handleAccountTools(message, cfg.claudeDir),
    loginInventory: message => loginInventory.handle(message),
    agentUpdates: message => agentUpdater.handle(message),
    skillsLibrary: message => skillsLibrary.handle(message),
    benchmarks: (message) => readBenchmarks(undefined, undefined, message.offset ?? 0),
    claudeAccounts: async (message) => {
      if (message.kind === "codex-accounts") {
        try {
          return await codexAccounts(message);
        } catch (error) {
          // The app shows it in Settings; until 2026-11-12 nothing else did. A refusal to sign in over open sessions is
          // an answer, not a failure, so it is logged and not filed.
          const said = (error as Error).message;
          log(`codex accounts: ${message.action}${message.id ? ` ${message.id}` : ""} failed: ${said}`);
          if (!/^Close this account’s live sessions/.test(said)) {
            recordDaemonError("codex-accounts", said, undefined, { action: message.action, ...(message.id ? { account: message.id } : {}) });
          }
          throw error;
        }
      }
      const created = message.action === "add" ? addClaudeAccount(message.label!, message.configDir) : undefined;
      if (message.action === "remove") {
        const account = requireClaudeAccount(message.id!, cfg.claudeDir);
        await assertClaudeAccountIdle(account);
        uninstallAccountUsage(account);
        invalidateClaudeAccountStatus(account);
        removeClaudeAccount(message.id!);
      }
      if (message.action === "cancel-login" && !cancelAddingAccount(message.id!)) cancelClaudeWebLogin(message.id!);
      // Claude accounts are claude-swap's list (claude-rotation.ts): add one by signing in in the app, use one now,
      // remove one, and switch between them as one nears its limit.
      if (message.action.startsWith("rotation-")) {
        const said = (what: string, done: CommandOutcome) => log(`${what}${done.ok ? "" : ` — failed: ${done.output.slice(-200)}`}`);
        let done: (CommandOutcome & { email?: string }) | undefined;
        let adding: { id: string; url: string } | undefined;
        const install = async () => {
          done = await installClaudeSwap();
          said("installed claude-swap", done);
          if (done.ok) rotation.set(cfg.claudeRotation);
          return done.ok;
        };
        if (message.action === "rotation-install") await install();
        if (message.action === "rotation-add") said("added Default's Claude account to the list", done = await addSignedInAccountToRotation());
        if (message.action === "rotation-switch") {
          said(`switched Claude to account ${message.slot}`, done = await switchRotation(message.slot!));
          // Sessions stopped at the limit are resumed onto it once they've had time to follow (limit-recovery.ts).
          if (done.ok) limitRecovery.noteSwitch(message.slot);
        }
        if (message.action === "rotation-remove") said(`removed account ${message.slot} from the Claude accounts`, done = await removeFromRotation(message.slot!));
        if (message.action === "rotation-finish-add") done = await finishAddingAccount(message.id!);
        if (message.action === "rotation-add-account" && (swapExecutable() || await install())) {
          // The first time: the account this Mac is signed in as goes in the list first, as claude-swap's README starts.
          const cswap = swapExecutable()!;
          if ((await listedEmails(cswap))?.length === 0 && defaultLoginEmail()) {
            said("added Default's Claude account to the list", await addSignedInAccountToRotation(cswap));
          }
          adding = await startAddingAccount({ ...(message.email ? { email: message.email } : {}), report: log }) ?? undefined;
          done = adding ? undefined : { ok: false, output: "Claude's sign-in didn't start. Check that Claude Code is installed, then try again." };
        }
        // An account signed in again, added or removed: the sign-in watch sees it soon, so a later break is told afresh.
        rotationSignIns.soon();
        const installed = swapExecutable() !== undefined;
        const accounts = await Promise.all(offeredClaudeAccounts(readClaudeAccounts(cfg.claudeDir)).map(account => cachedClaudeAccountStatus(account, false)));
        return { kind: "claude-accounts", accounts, ...(adding ? { adding } : {}),
          rotation: { installed, on: cfg.claudeRotation, running: rotation.running,
            ...(installed ? { dashboard: await readSwapDashboard() } : {}),
            ...(done ? { ok: done.ok, output: done.output, ...(done.ok && done.email ? { added: done.email } : {}) } : {}) } };
      }
      let loginUrl: string | undefined;
      if (message.action === "login") {
        const account = requireClaudeAccount(message.id!, cfg.claudeDir);
        await assertClaudeAccountIdle(account);
        await installAccountHooks({ claudeDir: account.configDir });
        installAccountUsage(account);
        clearAccountUsage(account);
        invalidateClaudeAccountStatus(account);
        // In the app, when the Mac asks: Anthropic's page in a web view with no cookies, so it can't sign in as
        // whoever the browser already is (claude-web-login.ts). Terminal when it can't be started that way.
        const web = message.inApp ? await startClaudeWebLogin(account, { executable: Bun.which("claude") ?? "claude" }) : null;
        if (web) {
          loginUrl = web.url;
          void web.done.then(async (code) => {
            invalidateClaudeAccountStatus(account);
            if (code !== 0) return;
            const statuses = await Promise.all(readClaudeAccounts(cfg.claudeDir).map((one) => cachedClaudeAccountStatus(one, one.id === account.id)));
            const signedIn = statuses.find((one) => one.id === account.id);
            const twin = statuses.find((one) => one.id !== account.id && one.email && one.email === signedIn?.email);
            log(`signed "${account.label}" in to Claude in the app${signedIn?.email ? ` as ${signedIn.email}` : ""}${twin ? ` (the same account as "${twin.label}")` : ""}`);
            void renderSessionPanel();
          });
        } else {
          await startClaudeAccountLogin(account);
        }
      }
      // A retired profile isn't offered, though its sessions that haven't moved yet still run on its connection.
      const profiles = readClaudeAccounts(cfg.claudeDir);
      const accounts = await Promise.all(offeredClaudeAccounts(profiles).map(account =>
        cachedClaudeAccountStatus(account, message.action === "refresh" && message.id === account.id)));
      void renderSessionPanel();
      return { kind: "claude-accounts", accounts,
        ...(loginUrl ? { loginUrl } : {}),
        execution: deviceExecutionCatalog(ownerDeviceId, hostname(), profiles, readCodexAccounts()),
        usage: readAccountUsage(accounts),
        ...(created ? { createdAccountId: created.id } : {}),
        ...(message.action === "login" ? { loginOpened: true as const } : {}) };
    },
    /**
     * Sign-ins for single sessions (claude-session-sign-ins.ts). An add's token goes straight to the Keychain: it is not
     * logged, filed, published or sent back, and a failure's words never hold it. Only the name and id are logged.
     */
    claudeSessionSignIns: async (message) => {
      let added: string | undefined;
      if (message.action === "add") {
        const signIn = await addSessionSignIn(message.label!, message.token!);
        added = signIn.id;
        log(`added the Claude sign-in "${signIn.label}" (${signIn.id}) for single sessions`);
      }
      if (message.action === "remove") {
        const removed = await removeSessionSignIn(message.id!);
        log(`removed the Claude sign-in ${removed ? `"${removed.label}" ` : ""}(${message.id})`);
        void renderSessionPanel();
      }
      if (message.action === "setup") {
        await startClaudeSetupToken(setupTokenFolder());
        log("opened claude setup-token in Terminal, in a folder of its own, for a new sign-in");
      }
      return { kind: "claude-session-sign-ins", signIns: readSessionSignIns(),
        ...(added ? { added } : {}), ...(message.action === "setup" ? { setupOpened: true as const } : {}) };
    },
    readCapabilities: (message) => {
      const observations: AgentCapabilityObservation[] = [];
      const conversation = message.sessionId
        ? lastPublishedPanelState?.conversations?.[message.sessionId]
        : undefined;
      for (const item of conversation?.items ?? []) {
        if (item.tool?.kind !== "mcp_tool_call") continue;
        const match = /^mcp__(.+?)__(.+)$/.exec(item.tool.wireName ?? "");
        if (!match) continue;
        observations.push({
          kind: "mcp-tool",
          serverName: match[1]!,
          toolName: match[2]!,
          sessionId: message.sessionId!,
          ...(item.at === undefined ? {} : { at: item.at }),
        });
      }
      // An empty cwd means "the session's own directory". A client that can
      // already name a session should not also have to know its filesystem
      // path — the daemon holds that, and making the app carry it would mean
      // publishing a path on every row for one deliberate lookup.
      //
      // But it FAILS rather than guessing. Falling back to the home directory
      // produced a coherent inventory of somewhere else, attributed to this
      // session and undetectable from the UI — the session may have no
      // recorded cwd, or may have exited between the app rendering its row and
      // this request arriving. A missing inventory is honest; another
      // directory's inventory wearing this session's name is not.
      const resolved = message.cwd.trim()
        || panelSessions.get(message.sessionId ?? "")?.cwd
        || "";
      if (!resolved) {
        throw new Error(
          "that session has no known working directory — conch will not "
          + "inventory a different one in its name",
        );
      }
      const cwd = resolved;
      return readAgentCapabilities({
        backend: message.backend,
        cwd,
        ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
        observations,
        ...(process.env.CONCH_CONFIG_DIR === undefined
          ? {}
          : { configDir: process.env.CONCH_CONFIG_DIR }),
        claudeHome: panelSessions.get(message.sessionId ?? "")?.claudeConfigDir ?? cfg.claudeDir,
        codexHome: panelSessions.get(message.sessionId ?? "")?.codexHome ?? defaultCodexDir(),
      });
    },
    // This session's own binary + whether a newer copy of the same agent is
    // running elsewhere on this Mac right now. Never a guess: with no
    // sessionId, or no process identity captured for it, there is nothing to
    // report and the inspector shows nothing rather than something invented.
    readInstall: async (message) => {
      const executable = message.sessionId
        ? panelSessions.get(message.sessionId)?.processIdentity?.executable
        : undefined;
      if (!executable) return undefined;
      const peers = [...panelSessions.values()].flatMap((candidate) => {
        const peerExecutable = candidate.processIdentity?.executable;
        return peerExecutable && candidate.backend
          ? [{ backend: candidate.backend, executable: peerExecutable }]
          : [];
      });
      return resolveAgentInstall({ backend: message.backend, executable }, peers, installVersionCache);
    },
    // The session's own terminal, read without touching focus (terminal-mirror.ts): for the Mac app's Terminal Mirror, a
    // debug view read only while it is on screen, and `conch parity`, which alone asks for the scrollback. Keyed by the
    // daemon's own record of the session, never a pid the asker supplies.
    terminalScreen: (message) => terminalMirror.screen(message.sessionId, panelSessions.get(message.sessionId), {
      ...(message.text ? { text: true } : {}),
      ...(message.history ? { history: message.history } : {}),
    }),
    terminalFocus: async (message) => {
      const startupPid = panelSessions.has(message.sessionId) ? undefined : await backgroundStartupPid(message.sessionId);
      const focused = await terminalMirror.focus(message.sessionId, panelSessions.get(message.sessionId) ?? (startupPid ? { pid: startupPid } : undefined));
      log(focused.focused
        ? `brought ${labelForSessionId(message.sessionId)}'s terminal forward (Terminal button)`
        : `couldn't bring ${labelForSessionId(message.sessionId)}'s terminal forward: ${focused.reason ?? "no reason given"}`);
      // The Mac app shows the reason on the row and reports nothing; the phone files its own `terminal-focus` too.
      const focusFailure = focused.focused ? undefined : `${message.sessionId}\0${focused.reason ?? ""}`;
      if (focusFailure && !filedTerminalFocus.has(focusFailure)) {
        filedTerminalFocus.add(focusFailure);
        recordDaemonError("terminal-focus", `Couldn't bring the session's terminal forward: ${focused.reason ?? "no reason given"}`, message.sessionId, { label: labelForSessionId(message.sessionId) });
      }
      return focused;
    },
    openSessionApp: async (message) => {
      const reply = await openSessionApp(message.sessionId, panelSessions.get(message.sessionId));
      log(reply.opened
        ? `opened ${labelForSessionId(message.sessionId)} in Codex (session header)`
        : `couldn't open ${labelForSessionId(message.sessionId)} in its app: ${reply.reason}`);
      if (!reply.opened) recordDaemonError("session-open-app", `Couldn't open the session in its app: ${reply.reason}`, message.sessionId, { label: labelForSessionId(message.sessionId) });
      return reply;
    },
    start: async (message) => {
      if (message.chief) {
        const { chief: _chief, wait: _wait, label: _label, ...launch } = message;
        return startChief({ ...launch, bypassPermissions: cfg.bypassPermissions });
      }
      // `wait` and `label` are the answer's (an agent's `conch_start`), not the launch's.
      const { wait, label, startedBy, ...asked } = message;
      // An agent's start (the one conch waits on) puts no session where the chief of staff is (chief-inbox.ts).
      const refused = wait || startedBy ? chiefStartRefusal({ ...(message.cwd ? { cwd: message.cwd } : {}), ...(message.resumeSessionId ? { resumeSessionId: message.resumeSessionId } : {}) }, chief.inbox.chief, chiefSessionDir()) : undefined;
      if (refused) throw new Error(`refused: ${refused}`);
      // A conversation resumed by the user (the Start sheet, waited on or not) is theirs from here, whoever started it first.
      const forking = message.options?.["fork-session"] === true || ("fork" in message && message.fork === true);
      if (message.resumeSessionId && !startedBy && !forking) saveStartedSessions(dropStarted(startedSessions, message.resumeSessionId), "the resume");
      const request = { ...asked, bypassPermissions: cfg.bypassPermissions };
      if (message.host === "background" && message.resumeSessionId && !message.claudeSourceAccountId && message.options?.["fork-session"] !== true) {
        // A retired profile's conversation is listed, and resumed, as Default's: one still running there is running.
        const retired = new Set(readClaudeAccounts(cfg.claudeDir).filter((one) => one.retired).map((one) => one.id));
        const runsIn = (id: string) => retired.has(id) ? "default" : id;
        const account = runsIn(message.claudeAccountId ?? message.codexAccountId ?? "default");
        const alreadyRunning = [...panelSessions.values()].some(session =>
          (session.agentSessionId ?? session.sessionId) === message.resumeSessionId
          && (session.backend ?? "claude") === message.backend
          && runsIn(session.claudeAccountId ?? session.codexAccountId ?? "default") === account
          && (session.pid || session.agentPid || session.messageRoute));
        if (alreadyRunning) throw new Error("This conversation is already running. Close it before resuming in Background, or continue in its current session.");
      }
      if (message.claudeSourceAccountId === undefined) {
        if (!wait) return launchSession(request);
        const started = await startLiveSession(request, label);
        // Whose it is, for `conch agent close` (agent-close.ts): only a session conch saw running has an id to keep.
        if (startedBy && started.sessionId) keepStarter(started.sessionId, startedBy);
        else if (started.sessionId) {
          // Started again by the user, or by an agent conch couldn't verify: no longer its first starter's.
          saveStartedSessions(dropStarted(startedSessions, started.sessionId), "the new start");
        }
        return started;
      }
      await requireClaudeHandoffSupport();
      const target = requireClaudeAccount(message.claudeAccountId!);
      const status = await readClaudeAccountStatus(target, true);
      if (status.status !== "signed-in") throw new Error("Sign in to the destination account in Settings → Providers first.");
      const prepared = await prepareClaudeHandoff(request, {
        accounts: readClaudeAccounts(cfg.claudeDir), configDir: dirname(daemonSettingsPath), ownerDeviceId,
      });
      const record = (state: "accepted" | "started" | "failed") => {
        void records.appendReceipt(claudeHandoffReceipt(prepared.manifest, state)).catch(() => log("Could not record account handoff receipt"));
      };
      record("accepted");
      let launch: Awaited<ReturnType<typeof launchSession>>;
      try { launch = await launchSession(prepared.request); }
      catch (error) {
        await settleClaudeHandoff(prepared.directory, prepared.manifest, "launch-failed").catch(() => {});
        record("failed");
        throw error;
      }
      // An opened Terminal is not proof of a successful authenticated model response.
      await settleClaudeHandoff(prepared.directory, prepared.manifest, launch?.backgroundId ? "background-started" : "terminal-opened")
        .catch(() => log("Session launched; could not update the account handoff manifest"));
      record("started");
      return { sessionId: prepared.manifest.destination.nativeId, ...launch };
    },
    folderTrusted: (backend, cwd, accountId) => accountId && accountId !== "default" ? null : adapterFor(backend).folderTrusted(cwd),
    worktreeProbe: gitWorktreeProbe,
    log,
    close: closeLiveSession,
    fork: async (sessionId, options = {}) => {
      const { startedBy, ...asked } = options;
      // An agent's fork (the one conch waits on) makes no copy of the chief of staff, nor a second session in its folder.
      const refused = options.wait || startedBy ? chiefStartRefusal({ forkOf: sessionId, ...(panelSessions.get(sessionId)?.cwd ? { cwd: panelSessions.get(sessionId)!.cwd } : {}) }, chief.inbox.chief, chiefSessionDir()) : undefined;
      if (refused) throw new Error(`refused: ${refused}`);
      const forked = await forkLiveSession(sessionId, asked);
      if (startedBy && forked.forkId) keepStarter(forked.forkId, startedBy);
      return forked;
    },
    report: (message) => {
      appendConchError(
        {
          source: message.source,
          operation: message.operation,
          message: message.message,
          ...(message.sessionId ? { sessionId: message.sessionId } : {}),
          state: message.state,
        },
        lastPublishedPanelState,
      );
      fileRecordedFailures();
    },
  };
  /**
   * Teams (teams.ts, team-desk.ts). 2026-11-12: the user asked for teams in conch's settings: team structures of
   * specialised agents, with rules for how they work together and a hierarchy, so he can start a team type or pass it
   * a task. A member starts as `conch_start` starts a session (#601): this daemon's own
   * `session-start` with `wait`, checked as any socket's is, its folder's trust asked as the sheet asks it, and answered
   * once conch sees it running. The user's task for a running team reaches its lead as the composer sends the user's
   * words; an agent's is a message from that agent (`conch agent message`, peer-message-send.ts).
   */
  const teamDesk = new TeamDesk({
    ...teamDeskPaths(),
    now: Date.now,
    log,
    start: async (request) => {
      const checked = validateRuntimeControlMessage({ kind: "session-start", ...request, wait: true });
      if (!checked.ok) throw new Error(checked.err);
      const reply = await applyRuntimeControlMessage(checked.value, runtimeControlDispatchOptions);
      if (reply.kind === "session-needs-trust") return { needsTrust: reply.cwd };
      if (reply.kind !== "session-started") throw new Error("the start answered something other than a session");
      return reply.sessionId ? { sessionId: reply.sessionId, ...(reply.label ? { label: reply.label } : {}) } : { running: reply.running ?? "a new Terminal window" };
    },
    // A team's folder is asked as its members' starts ask it, a worktree of a trusted checkout included.
    folderTrusted: async (backend, cwd) => (await startFolderTrust(runtimeControlDispatchOptions, backend, cwd)).trusted,
    isFolder: teamFolderExists,
    // The user is conch's Mac app, known by its signature (app-peer.ts); asked each time, as its pid or this daemon's parent may change.
    appRefusal: (peer) => appPeers.refusal(peer),
    projectTeams: {
      // Anyone but the app is told the folder only of a team it may fill (project-teams.ts `agentMayFill`).
      folder: (ref, by) => {
        const group = projectTeam(sidebarLayout, ref);
        return by === undefined || (group && by !== null && agentMayFill(group, sessionChain(by))) ? group?.folder : undefined;
      },
      // `by` undefined is conch's Mac app; a session id, an agent; null, a process in no session, which has no chain.
      reserve: ({ by, ...input }) => {
        const existing = input.team ? projectTeam(sidebarLayout, input.team) : undefined;
        if (existing && projectStarts.has(existing.id)) return { error: "a lead is already starting for that project team" };
        // Only the app's start names a lead (project-teams.ts), so only it waits on one that may still be running.
        const app = by === undefined;
        if (app && existing && inboxFile.inbox.leadPending?.some((one) => one.group === existing.id)) return { error: "a previous lead start may have succeeded; check sessions, then clear or set the lead first" };
        if (app && existing && (teamDeskReady?.hasLiveLead(existing.id) || (existing.previousLead && [...panelSessions.keys()].some((id) => parseWindowKey(id).sessionId === existing.previousLead)))) return { error: "the previous lead is still running; close it first" };
        const agent = by === undefined ? undefined : by === null ? { session: UNPLACED_STARTER, chain: [] } : { session: by, chain: sessionChain(by) };
        const planned = planProjectTeam(sidebarLayout, { ...input, id: `group:${crypto.randomUUID()}`, ...(agent ? { agent } : {}) });
        if (!planned.ok) return { error: planned.error };
        if (planned.value !== sidebarLayout) {
          const saved = saveLayout(planned.value, "a team start");
          if (!saved.ok) return { error: saved.error };
        }
        projectStarts.add(planned.id);
        return { id: planned.id, folder: planned.folder, name: planned.name };
      },
      member: (group, session, lead) => {
        const next = placeProjectMember(sidebarLayout, group, session, lead);
        if (!next) throw new Error("the project team was deleted or acquired another lead while the member started");
        const saved = saveLayout(next, "a team member's place");
        if (!saved.ok) throw new Error(saved.error);
      },
      release: (group) => { projectStarts.delete(group); },
    },
    // A member conch no longer has is gone (after `MEMBER_GONE_MS`); one with no status yet is waiting.
    sessionStatus: (sessionId) => panelSessions.has(sessionId)
      ? lastPublishedPanelState?.rows.find((row) => row.id === sessionId)?.status ?? "waiting"
      : undefined,
    callerOf: async (pid) => {
      const binding = await sessionForCallerPid(pid, { infos: [...panelSessions.values()], claudeDir: cfg.claudeDir });
      if (binding.status === "verified") {
        return { sessionId: binding.session.sessionId, label: labelForSessionId(binding.session.sessionId), ...(binding.session.cwd ? { cwd: binding.session.cwd } : {}) };
      }
      // No session at all up the tree is the user's own Terminal; any other reason is a session conch can't place.
      return binding.reason === `no live session conch knows started pid ${pid}` ? null : { unverified: binding.reason };
    },
    deliverFromUser: async (sessionId, text) => {
      const session = panelSessions.get(sessionId);
      if (!session || dismissedSessionIds.has(sessionId)) return { delivered: false, error: "its session is no longer here" };
      const outcome = await enqueue({
        ...approvedInjectEvent({
          sessionId: session.sessionId,
          cwd: session.cwd,
          pid: session.pid,
          transcriptPath: session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId),
        }, labelForSessionId(sessionId), text),
        // A task passed to a team's lead (team-desk.ts): conch's wording around what a caller gave, not the user typing.
        sendOrigin: "team",
      });
      if (outcome === true || outcome === "staged") return { delivered: true };
      const reason = typeof outcome === "object" && outcome && "reason" in outcome ? String(outcome.reason ?? "") : "";
      return { delivered: false, ...(reason ? { error: reason } : {}) };
    },
    // An agent's task for a running team: a message from that agent to the lead (peer-message-send.ts), framed as one.
    deliverFromSession: (from, sessionId, text) => peerMessenger.sendFrom(from.sessionId, sessionId, text),
    signIns: () => readSessionSignInsQuietly() ?? [],
    changed: () => void renderSessionPanel(),
  });
  teamDeskReady = teamDesk;
  const leadStartMessage = ({ cwd, prompt, label, model, startedBy }: LeadStart) =>
    ({ kind: "session-start", backend: "claude", cwd, prompt, label, options: { model }, wait: true, startedBy });
  const freshLeads = new FreshLeads({
    file: inboxFile,
    readable: () => chief.readable(),
    isChief: (caller) => chief.met(caller),
    enabled: () => cfg.chiefLeads,
    model: () => cfg.leadModel,
    layout: () => sidebarLayout,
    previousLeadRunning: (group) => {
      const previous = sidebarLayout.groups.find((one) => one.id === group)?.previousLead;
      return teamDesk.hasLiveLead(group) || Boolean(previous && [...panelSessions.keys()].some((id) => parseWindowKey(id).sessionId === previous));
    },
    reserve: (group) => { if (projectStarts.has(group)) return false; projectStarts.add(group); return true; },
    release: (group) => { projectStarts.delete(group); },
    check: (request) => {
      const checked = validateRuntimeControlMessage(leadStartMessage(request));
      return checked.ok ? undefined : checked.err;
    },
    start: async (request) => {
      const checked = validateRuntimeControlMessage(leadStartMessage(request));
      if (!checked.ok) throw new NotLaunched(checked.err);
      // Only a throw once the launch itself was asked for leaves a lead that may be running (chief-leads.ts).
      let launching = false;
      try {
        const response = await applyRuntimeControlMessage(checked.value, {
          ...runtimeControlDispatchOptions,
          start: (message) => { launching = true; return runtimeControlDispatchOptions.start(message); },
        });
        if (response.kind === "session-needs-trust") return { needsTrust: response.cwd };
        if (response.kind !== "session-started") throw new Error("the start answered something other than a session");
        return response.sessionId ? { sessionId: response.sessionId } : { running: response.running ?? "a new Terminal window" };
      } catch (error) {
        if (!launching && !(error instanceof NotLaunched)) throw new NotLaunched(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    place: (group, session) => {
      const next = placeProjectMember(sidebarLayout, group, session, true);
      if (!next) return false;
      const saved = saveLayout(next, "a fresh lead's place");
      if (!saved.ok) throw new Error(saved.error);
      return true;
    },
    record: (group, session, folder, name, goal, model) => teamDesk.recordFreshLead(group, session, folder, name, goal, model),
    notify: async (body) => { await notifier.notify({ title: "conch", body, source: "conch" }); },
    log,
    now: Date.now,
  });
  const resumingLeads = new Map<string, { old: string; next: string }>();
  /** Membership is based on placements, leads and the daemon's own starter records, never a saved label. */
  const pauseMemberOf = (group: string, sessionId: string, seen = new Set<string>()): boolean => {
    if (seen.has(sessionId)) return false;
    seen.add(sessionId);
    const target = sidebarLayout.groups.find((one) => one.id === group);
    if (!target) return false;
    if (target.lead === parseWindowKey(sessionId).sessionId) return true;
    const replacing = resumingLeads.get(group);
    if (replacing && target.lead === replacing.next && replacing.old === sessionId) return true;
    // A lead is its own team's, wherever it was placed: a team's pause, and its parent's, take it once.
    if (sidebarLayout.groups.some((one) => one.id !== group && one.lead === parseWindowKey(sessionId).sessionId)) return false;
    const placed = sidebarLayout.placements[sessionId];
    if (placed) return placed === group;
    const now = teamLiveness.state(sessionId);
    const by = (now.state === "live" ? now.session.startedBySessionId : undefined) ?? startedSessions.started.find((one) => one.sessionId === sessionId)?.by;
    return by ? pauseMemberOf(group, by, seen) : false;
  };
  const pauseMember = async (group: string, session: SessionInfo): Promise<TeamPauseMember> => {
    const row = lastPublishedPanelState?.rows.find((one) => one.id === session.sessionId);
    const present = panelSessions.has(session.sessionId) && !sessionProcessEnded(session);
    const role = teamDesk.published().find((team) => team.group === group)?.members.find((member) => member.sessionId === session.sessionId)?.roleName;
    const settings = sessionSettingsSamples.get(session.sessionId);
    const { worktree, note } = await memberWorktree(session.cwd, session.workDirs);
    const starter = session.startedBySessionId ?? startedSessions.started.find((one) => one.sessionId === session.sessionId)?.by;
    const lead = sidebarLayout.groups.find((one) => one.id === group)?.lead === parseWindowKey(session.sessionId).sessionId;
    const saved: PausedMember = {
      sessionId: session.sessionId, conversationId: session.agentSessionId ?? parseWindowKey(session.sessionId).sessionId,
      backend: session.backend ?? "claude", label: labelForSessionId(session.sessionId),
      ...(session.cwd ? { cwd: session.cwd } : {}), ...(worktree ? { worktree } : {}),
      ...(role ? { role } : {}), ...(settings?.model ? { model: settings.model } : {}), ...(settings?.effort ? { effort: settings.effort } : {}),
      ...((session.claudeAccountId ?? session.codexAccountId) ? { accountId: session.claudeAccountId ?? session.codexAccountId } : {}),
      ...(session.claudeSignInId ? { signInId: session.claudeSignInId } : {}), ...(starter ? { startedBy: starter } : {}),
      ...(lead ? { lead: true as const } : {}),
    };
    return { saved, status: present && (row?.status === "waiting" || row?.status === "working" || row?.status === "needs") ? row.status : "unknown",
      ...(row?.waitingOnAgents || (session.jobId && jobHasBackgroundTasks(session.claudeConfigDir ?? cfg.claudeDir, session.jobId)) ? { backgroundWork: true } : {}),
      ...(session.cwd === helpSessionDir() || chief.isChief(session.sessionId) ? { protected: true } : {}),
      ...(note ? { note } : {}), belongs: pauseMemberOf(group, session.sessionId) };
  };
  /** A paused member's recorded account, if it can still start there: not retired, and signed in (or its sign-in kept). */
  const pausedMemberAccount = async (member: PausedMember): Promise<{ configDir: string } | { error: string }> => {
    const accountId = member.accountId ?? "default";
    if (member.backend === "codex") {
      const account = requireCodexAccount(accountId);
      if (account.retired || (await cachedCodexAccount(account, true)).account.status !== "signed-in") return { error: "the recorded account is not signed in" };
      return { configDir: account.configDir };
    }
    const account = requireClaudeAccount(accountId, cfg.claudeDir);
    if (account.retired) return { error: "the recorded account is retired" };
    if (member.signInId) {
      if (!readSessionSignIns().some((one) => one.id === member.signInId)) return { error: "the recorded sign-in is no longer available" };
      const check = Bun.spawn(["/usr/bin/security", "find-generic-password", "-s", SIGN_IN_KEYCHAIN_SERVICE, "-a", member.signInId],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5_000 });
      if (await check.exited !== 0) return { error: "the recorded sign-in is not available in the Keychain" };
    } else if ((await readClaudeAccountStatus(account, true)).status !== "signed-in") return { error: "the recorded account is not signed in" };
    return { configDir: account.configDir };
  };
  const memberRecords: MemberStartRecords = { account: pausedMemberAccount, catalog: (backend, accountId) =>
    modelCatalogForSession(backend, sessionSettingsCatalog, backend === "claude" ? { claudeAccountId: accountId } : { codexAccountId: accountId })?.[backend] };
  // A normal resume drops the old starter as it launches. Keep the verified record long enough to map the family.
  const resumingStarters = new Map<string, string>();
  const teamPause = new TeamPause({
    store: pausedTeams,
    layout: () => sidebarLayout,
    members: async (group) => {
      if (!sessionsRead) throw new Error("conch hasn't completed a session read yet; try again");
      if (teamLiveness.uncertain().some((id) => pauseMemberOf(group, id))) throw new Error("a live team member's details are temporarily unavailable; try again when conch can read it");
      return Promise.all(teamLiveness.sessions().filter((session) => pauseMemberOf(group, session.sessionId)).map((session) => pauseMember(group, session)));
    },
    member: async (group, id) => {
      const saved = pausedTeams.get(group)?.members.find((one) => one.sessionId === id);
      const here = teamLiveness.state(id);
      const session = here.state === "live" ? here.session : saved?.conversationId ? teamLiveness.sessions().find((one) =>
        (one.agentSessionId ?? parseWindowKey(one.sessionId).sessionId) === saved.conversationId
        && (one.backend ?? "claude") === saved.backend && (one.claudeAccountId ?? one.codexAccountId ?? "default") === (saved.accountId ?? "default")) : undefined;
      if (session) return pauseMember(group, session);
      if (saved && (here.state === "unknown" || (saved.conversationId && teamLiveness.state(saved.conversationId).state === "unknown"))) {
        return { saved, status: "unknown", belongs: pauseMemberOf(group, id) };
      }
      return undefined;
    },
    // A paused team's members are those its pause recorded in the layout, not whatever the snapshot file now lists.
    eligible: (group, member) => pausedTeams.get(group) ? recordedMember(sidebarLayout, group, member.sessionId) : pauseMemberOf(group, member.sessionId),
    rememberStarters: (members) => {
      for (const member of members) if (member.startedBy && teamLiveness.state(member.sessionId).state === "live" && teamLiveness.state(member.startedBy).state === "live") keepStarter(member.sessionId, member.startedBy);
    },
    close: async (group, id) => {
      // Recheck both membership and activity after any earlier member's close has awaited I/O.
      const here = teamLiveness.state(id);
      const session = here.state === "live" ? here.session : undefined;
      if (!session || !pauseMemberOf(group, id)) return { closed: false as const, why: "the session is no longer in the team" };
      const now = await pauseMember(group, session);
      if (now.protected || now.status !== "waiting" || now.backgroundWork) return { closed: false as const, why: "the session is no longer idle" };
      try {
        const result = await closeLiveSession(id, false, true);
        if (result?.note) return { closed: false as const, why: result.note };
        teamLiveness.closed(id);
        return { closed: true as const };
      } catch (error) { return { closed: false as const, why: error instanceof Error ? error.message : String(error) }; }
    },
    // What `conch agent close` would let the chief, or a lead above the team, close, plus what a lead it started started (team-pause.ts).
    chiefClosable: (chiefSession, group) => chiefClosable(chiefSession, sidebarLayout.groups.find((one) => one.id === group)?.lead, liveForAgents(), startedSessions),
    mark: (group, state) => {
      const next = { ...sidebarLayout, groups: sidebarLayout.groups.map((one) => {
        if (one.id !== group) return one;
        const { paused: _paused, pausedMembers: _members, pausedClosed: _closed, ...rest } = one;
        return { ...rest, ...(state.paused ? { paused: true as const } : {}), ...(state.members?.length ? { pausedMembers: state.members } : {}),
          ...(state.closed?.length ? { pausedClosed: state.closed } : {}) };
      }) };
      const saved = saveLayout(next, "a team pause");
      if (!saved.ok) throw new Error(saved.error);
    },
    start: async (member, fork, newWorktrees, host) => {
      // A worktree this fork created is taken away again whenever nothing started in it.
      let created: ForkedWorktree | undefined;
      let launched = false;
      const failed = async (error: string): Promise<{ error: string }> => {
        if (!created || launched) return { error: created ? `${error} (its new worktree is kept at ${created.top})` : error };
        try { await removeTeamWorktree(created); return { error }; }
        catch (cleanup) { return { error: `${error}; its new worktree at ${created.top} couldn't be removed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}` }; }
      };
      try {
        const priorStarter = startedSessions.started.find((one) => one.sessionId === member.sessionId)?.by;
        if (priorStarter && priorStarter === member.startedBy) resumingStarters.set(member.sessionId, priorStarter);
        // The conversation, folder and model come from conch's own records for the session id (team-member-start.ts).
        const checkedMember = await checkMemberStart(member, memberRecords, fork);
        if (!checkedMember.ok) return { error: checkedMember.error };
        const { launch: start } = checkedMember;
        let folder = start.cwd;
        const worktree = await teamWorktree(folder);
        if (fork && !worktree && hasGitFile(folder)) return { error: "the member's git worktree could not be verified" };
        if (fork && worktree) {
          if (!newWorktrees) return { error: "the member uses a git worktree; pass --new-worktrees" };
          created = await forkTeamWorktree(worktree);
          folder = created.folder;
          if (!existsSync(folder)) return await failed(`the folder is missing in the new worktree (${folder})`);
        }
        const choices = teamAgentChoices(start.backend);
        const options: Record<string, string | boolean> = {};
        if (start.model) options.model = start.model;
        if (start.effort && choices.effortOption) options[choices.effortOption] = start.effort;
        if (fork && start.backend === "claude") options["fork-session"] = true;
        const checked = validateRuntimeControlMessage({ kind: "session-start", backend: start.backend, cwd: folder, ...(host ? { host } : {}),
          resumeSessionId: start.conversationId, label: start.label, wait: true, options,
          ...(start.backend === "claude" ? { claudeAccountId: start.accountId, ...(start.signInId ? { claudeSignInId: start.signInId } : {}) } : { codexAccountId: start.accountId }) });
        if (!checked.ok || checked.value.kind !== "session-start") return await failed(checked.ok ? "invalid start" : checked.err);
        const pending: PendingFork | undefined = fork ? { parentId: member.sessionId, conversationId: start.conversationId, label: member.label, at: Date.now(), forkLabel: start.label } : undefined;
        if (pending) pendingForks.push(pending);
        const launch = fork && start.backend === "codex" ? { ...checked.value, fork: true as const } : checked.value;
        launched = true;
        const reply = await applyRuntimeControlMessage(launch, runtimeControlDispatchOptions);
        if (reply.kind !== "session-started" || !reply.sessionId) {
          if (pending) pendingForks.splice(pendingForks.indexOf(pending), 1);
          // An error or a folder needing trust started nothing; one started without an id may be running in the worktree.
          launched = reply.kind === "session-started";
          return await failed(reply.kind === "session-needs-trust" ? "the folder needs the user's trust" : reply.kind === "session-error" ? reply.error : "the session may have started but conch hasn't seen its id");
        }
        return { sessionId: reply.sessionId };
      } catch (error) { return await failed(error instanceof Error ? error.message : String(error)); }
    },
    check: async (member) => {
      try { const checked = await checkMemberStart(member, memberRecords); return checked.ok ? undefined : checked.error; }
      catch (error) { return error instanceof Error ? error.message : String(error); }
    },
    place: (group, original, id, lead, fork) => {
      const saved = saveLayout(placeStarted(sidebarLayout, group, original, id, lead), "a resumed team member's place");
      if (!saved.ok) throw new Error(saved.error);
      if (lead) resumingLeads.set(group, { old: original.sessionId, next: id });
      if (!fork && original.conversationId === parseWindowKey(original.sessionId).sessionId
        && original.conversationId === parseWindowKey(id).sessionId) ledger.restoreResumedWindow(original.sessionId, id);
      if (fork) {
        const forgotten = ledger.forgottenForFork(original.sessionId);
        const copied = inheritedState(forgotten, ledger.sessionStates.get(id), original.label, Date.now());
        if (copied) { ledger.sessionStates.set(id, copied); ledger.saveReviews(); }
      }
      if (!fork) teamDesk.rebindResumedMember(group, original.sessionId, id);
    },
    restoreStarters: (group, mapping, members, fork) => {
      const known = (id: string) => resumingStarters.get(id) ?? startedSessions.started.find((one) => one.sessionId === id)?.by;
      const records = starterRecords(members, mapping, fork, known, (id) => teamLiveness.state(id).state === "live");
      for (const member of members) resumingStarters.delete(member.sessionId);
      for (const record of records) {
        saveStartedSessions(recordStarted(startedSessions, { ...record, at: Date.now() + 60_000 }), fork ? "a forked team's ownership" : "resumed team ownership");
      }
      resumingLeads.delete(group);
    },
    // A fork is the Mac app's alone (team-pause.ts `authorizeTeamPause`): its copies of a team's sub-teams go under the copy.
    newTeam: (name, parent) => {
      const made = editSidebarGroups(sidebarLayout, { kind: "focus-groups", action: "new", name, ...(parent ? { parent } : {}) },
        { newId: () => `group:${crypto.randomUUID()}`, headOf: (id) => id, app: true });
      if (!made.ok) return { error: made.error };
      const saved = saveLayout(made.value, "a forked team");
      if (!saved.ok) return { error: saved.error };
      return { id: made.value.groups.at(-1)!.id };
    },
    changed: () => void renderSessionPanel(), now: Date.now,
    // The agents' load against their budget, as the resource ledger's last look saw it (each 30 s).
    load: () => {
      const looked = resourceLedger.published();
      return looked.sampledAt ? { at: looked.sampledAt, level: looked.budget.level } : undefined;
    },
  });
  /** The rows a route may name: every live one conch publishes, with its label and status. */
  const routeSessions = (): RouteSession[] => liveRouteSessions((lastPublishedPanelState?.rows ?? []).flatMap((row): RouteSession[] => {
    const session = panelSessions.get(row.id);
    if (!session || dismissedSessionIds.has(row.id)) return [];
    return [{
      id: row.id, label: row.label, ...(row.status ? { status: row.status } : {}), ...(session.cwd ? { cwd: session.cwd } : {}),
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      ...(sessionProcessEnded(session) ? { ended: true as const } : {}),
    }];
  }));
  const isHelpSession = (session: RouteSession) => session.cwd !== undefined && canonicalFolder(session.cwd) === canonicalFolder(helpSessionDir());
  const deliverChiefMessage = async (target: RouteSession, text: string, origin: "route" | "conch", toChief = true) => {
    const session = panelSessions.get(target.id);
    if (!session || dismissedSessionIds.has(target.id)) return { delivered: false as const, why: "its session is no longer here", reason: "target-gone" };
    if (!cfg.autoSubmit) return { delivered: false as const, why: "auto-submit is off, so conch types nothing into a session on its own", reason: "auto-submit-off" };
    const outcome = await enqueue({
      ...approvedInjectEvent({
        sessionId: session.sessionId, cwd: session.cwd, pid: session.pid,
        transcriptPath: session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId),
      }, target.label, text),
      sendOrigin: origin, ...(origin === "conch" ? (toChief ? { chiefNotice: true as const } : { peer: true as const }) : {}),
    });
    if (outcome === true) return { delivered: true as const };
    if (outcome === "staged") return { delivered: false as const, why: `it was typed into "${target.label}" but conch never saw it submitted`, reason: "staged-not-submitted", uncertain: true as const };
    const failure = typeof outcome === "object" && outcome && "reason" in outcome ? outcome as { reason?: string; uncertain?: true } : undefined;
    const reason = failure?.reason || "delivery-failed";
    return { delivered: false as const, why: peerDeliveryReason(reason, target.label), reason, ...(failure?.uncertain ? { uncertain: true as const } : {}) };
  };
  // Made before the router, which may hold the routes it reads back, and say so, as it is made.
  chiefWakeReady = new ChiefWake({
    enabled: () => cfg.chiefNotify,
    chief: () => {
      const id = chief.inbox.chief?.sessionId;
      return id && chief.met(id) ? routeSessions().find((row) => parseWindowKey(row.id).sessionId === id) : undefined;
    },
    // The chief's screen as close and limit recovery read it (inject.ts `readSessionScreen`), and its agent's input box on it.
    inputBox: async (target) => {
      const session = panelSessions.get(target.id);
      const boxOf = session ? adapterFor(session.backend).inputBoxText : null;
      if (!session?.pid || !boxOf) return null;
      const screen = await readSessionScreen(session.pid);
      return screen === null ? null : boxOf(screen);
    },
    deliver: (session, notice) => deliverChiefMessage(session, notice.line, "conch"),
    landed: (events) => { for (const event of events) if (event.kind === "route-resumed") chiefRouterReady?.noticeLanded(event.id); },
    notifyUser: (notice) => { void notifier.notify(notice).catch((error: unknown) => log(`chief notice: ${error}`)); },
    lastSent: () => inboxFile.inbox.chiefNoticeAt,
    recordAttempt: (at) => {
      const { chiefNoticeAt: _old, ...inbox } = inboxFile.inbox;
      return inboxFile.save({ ...inbox, ...(at !== undefined ? { chiefNoticeAt: at } : {}) });
    },
    log,
  });
  // Only verified inbox items can support a note. The daemon's own files and their snapshots are held separately from
  // the editable notes, and the existing directory watcher catches atomic editor saves as well as ordinary writes.
  await chief.verify();
  chiefNotes = new ChiefNotesStore({
    verified: () => new Set(chief.readable().items.filter((item) => !item.unconfirmed).map((item) => item.id)),
    pending: () => chief.unverified(),
    log,
    notify: (title, body) => { void notifier.notify({ title, body, source: "conch" }).catch((error: unknown) => log(`chief notes notice: ${error}`)); },
    changed: () => void renderSessionPanel(),
  });
  reportHintRepair = () => chiefNotes?.reportTampering("chief hint");
  // The chief's instructions as they stand now: the core, and the notes conch accepted (chief-notes.ts).
  const chiefInstructionsNow = () => chiefInstructions(CHIEF_OF_STAFF.claudeMd, chiefNotes?.loaded ?? "");
  const checkChiefFiles = () => {
    try {
      chiefNotes?.check();
      guardChiefHint(expectedChiefHint, !hintInitialized);
      writeChiefInstructions(chiefInstructionsNow());
    } catch (error) { log(`chief notes: couldn't check the managed files: ${error instanceof Error ? error.message : String(error)}`); }
  };
  checkChiefFiles();
  prepareChiefLaunch = (request) => {
    checkChiefFiles();
    // Files conch couldn't check: no launch (chief-notes-store.ts).
    const blocked = chiefNotes ? chiefNotes.launchBlocker() : "conch hasn't checked the chief of staff's files yet.";
    if (blocked) throw new Error(blocked);
    writeChiefInstructions(chiefInstructionsNow());
    return { ...request, bypassPermissions: cfg.bypassPermissions, options: { ...request.options, model: cfg.chiefModel } };
  };
  // The chief's folder (its NOTES.md) and the notes' history whole; in conch's config folder only the hint and those two.
  const chiefWatched = new Set(["chief-session.json", basename(chiefSessionDir()), basename(chiefNotesHistoryDir())]);
  const stopChiefFilesWatch = watchSessionSources([chiefSessionDir(), dirname(chiefSessionDir()), chiefNotesHistoryDir()], checkChiefFiles, {
    debounceMs: 100, maxWaitMs: 2_000, only: (dir, filename) => dir !== dirname(chiefSessionDir()) || filename === null || chiefWatched.has(filename),
  });
  const chiefRouter = new ChiefRouter({
    file: inboxFile,
    readable: () => chief.readable(),
    isChief: (sessionId) => chief.isChief(sessionId),
    metChief: (sessionId) => chief.met(sessionId),
    sessions: routeSessions,
    isHelp: isHelpSession,
    groupOf: projectOf,
    // A lead hands an item down only to the lead of a team under its own, as the teams are when it asks and when it goes.
    layout: () => sidebarLayout,
    delaySeconds: () => cfg.chiefRouteDelaySecs,
    // A route read back after a restart is sent only once the chief has been told it resumed (chief-notify.ts).
    notifying: () => cfg.chiefNotify,
    resumed: (ids) => chiefWakeReady?.resumed(ids),
    // Through the inject `deliverFromUser` takes, as a route's (voice-loop: delivered quietly, exactly as framed).
    deliver: (target, text) => deliverChiefMessage(target, text, "route"),
    notifyOwner: (target, text) => deliverChiefMessage(target, text, "conch", false),
    // A hop that may have gone in, seen in its target's Claude transcript (a Codex one is ended only by a take-back).
    landed: async (target, since, text) => {
      const written = await claudeTranscriptSince(findTranscript(cfg.claudeDir, parseWindowKey(target.id).sessionId), since, text);
      return written.submitted || written.queued;
    },
    event: (event) => chiefWakeReady?.event(event),
    versions: (item, fresh) => reviewVersions(item, ledger.sessionStates, (ref) => readPullRequest(ref, fresh)),
    log,
    changed: () => void renderSessionPanel(),
  });
  chiefRouterReady = chiefRouter;
  void chief.verify().then(() => chiefRouter.resume());
  // Device operations remain whole: the server decodes, the daemon owns effects.
  function deviceCommand(message: DeviceCommand): DeviceControlResponse {
    if (message.kind === "audio-sink") {
      const previous = audioLease.sink;
      const requested = message.sink;
      const connectedClients = phoneApplication?.clientCount() ?? 0;
      const claimingPhone = requested === "phone"
        && connectedClients > 0
        && previous !== "phone";
      if (claimingPhone) {
        // Tear down physical Mac audio before publishing phone ownership.
        // The callback is synchronous, so no new daemon work can enter the
        // old lease between this stop and request() below.
        speech.cancelCurrent();
        speech.cancelPendingAudio();
        voice.closeMic("phone-audio-claim");
        void Promise.resolve(killActiveRecorders()).catch(() => {});
      }
      const wanted = audioLease.request(requested, connectedClients);
      if (wanted !== previous) {
        log(audioLease.sink === "phone"
          ? "phone has the audio — this Mac is quiet"
          : "audio back on this Mac");
        void renderSessionPanel();
      }
      return { kind: "audio-sink-ack", sink: audioLease.sink };
    }
    // C9b Cut B: one voice across two Macs. `audio-take` is this Mac's own
    // app taking its audio back; `audio-release` is the holder's app handing it
    // back; both bump the revision so a stale claim loses.
    if (message.kind === "audio-take" || message.kind === "audio-release") {
      const wasLocal = audioHolder.isLocal();
      const record = message.kind === "audio-take" ? audioHolder.take() : audioHolder.release();
      armHolderExpiry(null);
      if (!wasLocal) {
        log(`audio ${message.kind === "audio-take" ? "taken back" : "released"} — this Mac speaks again (rev ${record.revision})`);
      }
      void renderSessionPanel();
      return { kind: "audio-ack", revision: record.revision };
    }
    if (message.kind === "audio-yield") {
      const { holder, revision, leaseMs } = message;
      const verdict = audioHolder.assess(holder, revision);
      if (verdict === "stale") {
        return { kind: "audio-error", code: "stale-revision", revision: audioHolder.record.revision };
      }
      if (verdict === "grant") {
        // The transfer is SYNCHRONOUS, mirroring the phone claim exactly (F5):
        // kill what is sounding, drop what is queued, close the mic, and only
        // THEN flip the record — in the same tick, so no drained turn can enter
        // `speak` with the holder still local. The recorder drain finishing
        // later does not conflict with the other Mac speaking.
        speech.cancelCurrent();
        speech.cancelPendingAudio();
        voice.closeMic("audio-yield");
        void Promise.resolve(killActiveRecorders()).catch(() => {});
      }
      const outcome = audioHolder.yield(holder, revision, leaseMs);
      if (outcome.kind === "stale") {
        return { kind: "audio-error", code: "stale-revision", revision: outcome.revision };
      }
      armHolderExpiry(outcome.record.expiresAt);
      if (verdict === "grant") {
        log(`audio yielded to ${holder.slice(0, 8)} — this Mac is silent (rev ${outcome.record.revision})`);
        void renderSessionPanel();
      }
      return { kind: "audio-ack", revision: outcome.record.revision, stopped: verdict === "grant" };
    }
    if (message.kind === "audio-present") {
      const { source, seq, text, voice: itemVoice, label, host, at } = message.item;
      const admission = presented.check(source, seq, at);
      if (admission !== "admit") return { kind: "audio-error", code: "dropped" };
      // Only what `speak` would actually enqueue is admitted (F4): a held item
      // is answered without being recorded, and the holder's app retries it.
      if (voice.speakBlocker(false) || !speechAllowedHere(audioHolder.holder, audioLease.sink)) {
        return { kind: "audio-error", code: "held" };
      }
      presented.record(source, seq);
      // Labelled for the other Mac so this window never matches it to a local row.
      const heading = `${host || source.slice(0, 8)} · ${label}`;
      log(`presenting "${heading}" (#${seq})`);
      // Through `speak`, never `speech.speak`: the mic-open guard and the
      // manager gate live there. A `say`-engine daemon ignores the voice.
      void voice.speak(itemVoice ? { ...cfg, ttsVoices: [itemVoice] } : cfg, text, heading)
        .catch((error) => log(`presenting "${heading}" failed: ${error}`));
      return { kind: "audio-ack", revision: audioHolder.record.revision, seq };
    }
    if (message.kind === "phone-spoke") {
      const { reason, text } = message;
      log(`phone spoke (${reason}): ${JSON.stringify(text)}`);
      return { kind: "ack" };
    }
    if (message.kind === "phone-showing") {
      const changed = message.sessionId !== phoneShownSession;
      phoneShownSession = message.sessionId;
      // A session outside the published budget gets its live window now, as the Mac window's does. Said again by a
      // phone that came back, it is rendered again: nothing else renders for a phone reconnecting.
      if (changed || message.sessionId) void renderSessionPanel();
      return { kind: "ack" };
    }
    if (message.kind === "phone-device") {
      // Telemetry is logged, never acted on.
      log(message.summary);
      return { kind: "phone-device-ack" };
    }
    if (message.kind === "system-power-off") {
      // The app heard the Mac is logging out, restarting or shutting down: what ends now comes back.
      restartGuard.poweringOff();
      return { kind: "ack" };
    }
    if (message.kind === "restore-sessions") {
      void restartGuard.settleOffer(message.accept).then((count) =>
        log(message.accept ? `bringing back ${count} session(s) from before the restart` : "left the sessions from before the restart"));
      return { kind: "ack" };
    }
    if (message.kind === "restore-dismissed") {
      restartGuard.dismissRestored();
      return { kind: "ack" };
    }
    if (message.kind === "system-woke") {
      log("the Mac woke — re-dialling the relay");
      try {
        phoneRelay?.reconnectNow();
      } catch (error) {
        log(`relay re-dial failed: ${error}`);
      }
      // Sessions may have come and gone while the lid was shut, and the
      // panel is the only thing that would notice.
      void renderSessionPanel();
      return { kind: "system-woke-ack" };
    }
    if (message.kind === "phone-speaking") {
      const { speaking, label } = message;
      // Only while the phone actually owns the audio: a stale report from
      // a backgrounded phone must not silence or mislabel this Mac.
      if (audioLease.isPhone()) {
        if (speaking && label) {
          setState("speaking", label);
          // Bound it here too. This is the path that actually latched on
          // the user's phone: it reported that it had STARTED reading and the
          // matching stop never arrived, so the dashboard sat at "Reading
          // aloud" with nothing playing. Every route into the speaking
          // state needs a way back out that does not depend on a message
          // crossing a relay that drops.
          armPhoneSpeechLatch();
        } else if (!speaking) {
          clearPhoneSpeechLatch();
          setState("idle");
        }
        void renderSessionPanel();
      }
      return { kind: "phone-speaking-ack", speaking };
    }
    if (message.kind === "open-pairing") {
      let response: DeviceControlResponse;
      syncPhoneBridge();
      if (!phoneApplication) {
        response = {
          kind: "session-error",
          // Shown verbatim in the app's pairing tab and by `conch pair`, so
          // it has to carry the remedy: a fresh install has `phone` off.
          error: "Phone access is off. Turn on \"phone\" in Settings, or run: conch set phone true",
        };
      } else {
        const code = mintPairingCode();
        // The pairing window belongs to the application both transports share,
        // so a relay-only daemon still opens one — and the code stays good if
        // `phone-lan` opens the LAN bridge while the window is still running.
        phoneApplication.offerPairingCode(code);
        log("pairing window open (2 min)");
        response = {
          kind: "pairing-open",
          code: code.code,
          expiresAt: code.expiresAt,
          port: phoneBridge?.port ?? cfg.phonePort,
          // A typed host and code only reach a Mac whose LAN bridge listens.
          lan: phoneBridge !== null,
          ...(activeRelayPairing ? { relay: activeRelayPairing } : {}),
        };
      }
      return response;
    }
    const exhaustive: never = message;
    return exhaustive;
  }
  const codexDir = join(conchHome(), ".codex");
  const setup = createSetup({
    claudeDir: cfg.claudeDir,
    codexDir,
    configDir: dirname(daemonSettingsPath),
    home: conchHome(),
    tmpDir: tmpdir(),
    now: Date.now,
    log,
    resolveAgents: () => resolveAgentBinaries(),
    isConchHook: isConchHookCommand,
    codexHooksWired: codexHooksAreWiredAt,
    pluginInstalled: (agent) => pluginInstalledFor(agent, { claudeDir: cfg.claudeDir, codexDir }),
    backendOf: (sessionId) => {
      const session = panelSessions.get(sessionId);
      return session ? session.backend ?? "claude" : undefined;
    },
    liveSessions: () => [...panelSessions.values()],
    connectHooks: (agent) => (agent === "claude" ? runInstall(cfg) : runCodexInstall(codexDir)),
    installPlugin: (agent) => runInstallPlugin(process.execPath, join(import.meta.dir, "cli.ts"), process.env, { agents: [agent], smoke: false }),
    shellHas: loginShellHas,
    runInstaller: runInstallerInLoginShell,
    voices: () => cfg.ttsVoices,
    // A sample waits its turn like an audition does, and goes through `speak`'s own gate: never over an open mic. The
    // audio moving to the phone or another Mac meanwhile: nothing is sent there (setup then says where it is).
    speak: (voiceId, text) => eventQueue.exclusive(() => (audioLease.isPhone() || !audioHolder.isLocal()
      ? Promise.resolve()
      : voice.speak({ ...cfg, ttsVoices: [voiceId] }, text, "", true))),
    audioElsewhere: () => (audioLease.isPhone() ? "phone" : audioHolder.isLocal() ? null : "another-mac"),
    mic: {
      hold: (stop) => voice.holdMic(MIC_CHECK_QUIET_WITHIN_MS, stop, "Microphone check"),
      record: (wav, seconds) => {
        const proc = spawnNarrationRecorder(cfg, wav, seconds);
        return { exited: proc.exited, stop: () => stopSoxProcess(proc) };
      },
      transcribe: (wav) => transcribeWavSegments(cfg, wav)
        .then(({ segments }) => segments.map((segment) => segment.text).join(" ").trim() || null),
      recognitionReady: () => speechEngineStatus?.state === "ready",
    },
    retry: (what) => (what === "speech" ? speechEngine.retry() : voiceEnv?.retry() ?? false),
  });
  const controlServer = createControlServer({
    ownership,
    configAuthority: appPeers,
    // A send that says it is the Mac app's composer is his only from the app, proved by its signature.
    macAppProof: appPeers,
    socketPath: cfg.socketPath,
    ownerDeviceId,
    log,
    sessions: {
      resolve: addressWindow,
      current: (sessionId) => {
        const row = lastPublishedPanelState?.rows.find((candidate) => candidate.id === sessionId);
        if (!row) return { published: false };
        const session = panelSessions.get(sessionId);
        return {
          published: true,
          label: row.label,
          cwd: session?.cwd,
          pid: session?.pid,
          transcriptPath: findTranscript(cfg.claudeDir, sessionId),
        };
      },
    },
    application: {
      configuration: (message) => applyConfigControlMessage(message, configController, {
        settingsPath: daemonSettingsPath,
        set: writeSetting,
        unset: unsetSetting,
      }),
      session: (message, delivered) => applySessionCommand(message, sessionCommandDispatchOptions, delivered),
      runtime: (message) => applyRuntimeControlMessage(message, runtimeControlDispatchOptions),
      turn: (incoming, sender) => {
        // The chief of staff's own words go to its inbox and no further: nothing past here logs, queues or publishes
        // them. Before the dispatch, which turns a dismissed session's events away: what he says to a chief he
        // dismissed from conch's sidebar is still said to it.
        const { prompt: said, ...event } = socketSendOrigin(incoming, phoneProof, sender);
        if (event.type === "working" && (said !== undefined || event.promptDigest)) {
          void chief.claim({ sessionId: event.sessionId, ...(event.pid ? { pid: event.pid } : {}), ...(said !== undefined ? { prompt: said } : {}), ...(event.promptDigest ? { promptDigest: event.promptDigest } : {}) });
        }
        // Only the user opens the chief's mic (chief-inbox.ts): what it hears is filed as his. The agent's command
        // refuses this itself (mcp.ts `conch_wake`); one that reaches here anyway opens nothing.
        if (event.type === "wake" && event.origin === "agent" && chief.isChief(event.sessionId)) {
          return log(`refused an agent's wake of the chief of staff: only the user opens its mic`);
        }
        return dispatchSocketTurnEvent(event, socketTurnCallbacks);
      },
      device: deviceCommand,
    },
    // `conch message`: the messenger is made below the server, and delivers through the same turn dispatch as `turn`
    // above.
    peerMessages: { handle: (request, peerPid) => peerMessenger.handle(request, peerPid()) },
    onDelivery: rememberDelivery,
    // The Mac app heard from (its health check every 5 s, a screen report): `surfaces.mac` for a publication.
    onMacApp: () => macApp.seen(Date.now()),
    // Resolving can wait on a port lookup now; whatever goes wrong there is logged, never thrown at the daemon.
    onScreenObservation: (observation) => {
      const { surface } = observation;
      if (surface.kind === "conch" && surface.sessionId !== conchWindowSession) {
        conchWindowSession = surface.sessionId;
        // A session outside the published budget gets its live window now, not at the next render something else starts.
        void renderSessionPanel();
      }
      void screen.observe(observation).catch((error) => log(`screen: ${error}`));
    },
    onReviewPreview: (message) => windowPreviews.answer(message),
    failureTickets: failureDesk,
    notices: handleNoticeRequest,
    bugReports: (request) => {
      const reply = bugReports.file(request);
      log(`bug report from ${request.from}: ${reply.kind === "bug-filed" ? `${reply.outcome} #${reply.ticket}` : reply.error}`);
      if (reply.kind === "bug-filed") void renderSessionPanel();
      return reply;
    },
    resources,
    teams: teamDesk,
    elsewhere: { act: actOnElsewhere },
    sidebarGroups: {
      // Answered with the merged layout as the apps get it, at its new revision: the Mac builds its next change from it.
      save: appLayoutSave({ peers: appPeers, held: () => sidebarLayout, history: layoutHistory, published: publishedLayout, save: (layout) => {
        const held = sidebarLayout.groups.filter((group) => pausedTeams.get(group.id));
        if (held.some((group) => !layout.groups.some((one) => one.id === group.id))) return { ok: false, error: "resume a paused team before deleting it" };
        const frozen = new Set(held.map((group) => group.id));
        if (Object.entries(layout.placements).some(([id, group]) => frozen.has(group) && sidebarLayout.placements[id] !== group)) {
          return { ok: false, error: "resume a paused team before adding a member" };
        }
        const placements = { ...layout.placements };
        for (const [id, group] of Object.entries(sidebarLayout.placements)) if (frozen.has(group)) placements[id] = group;
        const saved = saveLayout({ ...layout, placements }, "the Mac's change", true);
        return saved.ok ? { ok: true, value: publishedLayout() } : saved;
      } }),
      edit: (request, peerPid, peer) => {
        if (request.action === "pause" || request.action === "resume" || request.action === "fork") {
          return authorizeTeamPause(request, peer, peerPid, {
            appRefusal: (connection) => appPeers.refusal(connection),
            walk: (pid) => sessionForCallerPid(pid, { infos: [...panelSessions.values()], claudeDir: cfg.claudeDir }),
            isChief: (id) => chief.met(id), enabled: () => cfg.chiefLeads, readable: () => chief.readable(), layout: () => sidebarLayout,
            handle: (checked, caller) => teamPause.handle(checked, caller),
          });
        }
        return authorizeProjectEdit(request, peerPid(), {
        isChief: (id) => chief.met(id),
        walk: (pid) => sessionForCallerPid(pid, { infos: [...panelSessions.values()], claudeDir: cfg.claudeDir }),
        edit: (checked, unproved) => {
          const group = checked.action === "lead" && !checked.check ? projectTeam(sidebarLayout, checked.group)?.id : undefined;
          const result = editFocusGroups(checked, unproved);
          if (group && result.kind === "focus-groups" && inboxFile.inbox.leadPending?.some((one) => one.group === group)) {
            if (!inboxFile.save({ ...inboxFile.inbox, leadPending: inboxFile.inbox.leadPending.filter((one) => one.group !== group) })) {
              return { kind: "focus-groups-error", error: "the lead was changed, but conch couldn't save that the earlier start was checked" };
            }
          }
          return result;
        },
        fresh: (checked) => freshLeads.start(checked),
        });
      },
    },
    agentSessions,
    userRoute: userRouteControl({ peers: appPeers, phoneProof, router: chiefRouter }),
    // The chief of staff's inbox, its routes and the roster it routes from (chief-inbox.ts, chief-route.ts).
    chiefInbox: async (request, peerPid) => {
      if (request.action === "list" || request.action === "show") {
        let check: "current" | "changed" | "unavailable" = "current";
        // The chief's next look at a reviewed item checks its pinned versions again (chief-route.ts `checkReviewed`).
        const pinned = request.action === "show" && chief.readable().items.some((item) => item.id === request.id
          && (item.status === "ready" || item.status === "done") && item.reviewedVersions?.length);
        if (pinned && chief.met(request.caller)) {
          const proven = await provenCaller(request.caller, peerPid(), { chiefOnly: true, isChief: (id) => chief.met(id),
            walk: (pid) => sessionForCallerPid(pid, { infos: [...panelSessions.values()], claudeDir: cfg.claudeDir }) });
          check = "error" in proven ? "unavailable" : await chiefRouter.checkReviewed(request.id);
        }
        return { ...answerChiefInbox(chief.readable(), request, (sessionId) => panelSessions.has(sessionId) ? labelForSessionId(sessionId) : undefined, (id) => chiefRouter.pendingFor(id), (id) => chiefRouter.tellingFor(id)),
          ...(check === "unavailable" ? { versionCheck: "conch couldn't re-check every pinned version just now." } : {}) };
      }
      if (request.action === "roster") {
        return { kind: "chief-inbox", ...buildRoster({
          layout: sidebarLayout, sessions: routeSessions(), inbox: chief.readable(),
          teams: teamDesk.published(),
          // Dismissed, still running: no route reaches them, but they haven't ended (`deliverChiefMessage`).
          hidden: [...panelSessions.values()].filter((session) => dismissedSessionIds.has(session.sessionId) && !sessionProcessEnded(session))
            .map((session) => session.sessionId),
          signIns: (readSessionSignInsQuietly() ?? []).map((one) => one.label),
          isChief: (sessionId) => chief.isChief(sessionId), isHelp: isHelpSession,
        }) };
      }
      // A route, a cancel, a take-back or an update moves his items: the caller is the process on the other end of this
      // connection, walked up to its session, not the id the request names (chief-route.ts `provenCaller`). A route may
      // also be a lead's hop down to a team under its own, which the router decides for the session proved here.
      const ownProcess = request.action !== "update";
      const chiefOnly = ownProcess && request.action !== "route";
      const infos = [...panelSessions.values()];
      const proven = await provenCaller(request.caller, peerPid(), {
        chiefOnly,
        isChief: (sessionId) => request.action === "digest" ? chief.met(sessionId) : chief.isChief(sessionId),
        // An update from a Codex app-server's thread is placed as `conch agent` places it in that thread's shell: among
        // the threads that app-server hosts (caller-session.ts `sessionForShell`). A route, the chief's or a lead's,
        // has to come from its own process.
        walk: (pid) => ownProcess
          ? sessionForCallerPid(pid, { infos, claudeDir: cfg.claudeDir })
          : sessionForShell({ pid, env: { [CODEX_THREAD_ENV]: request.caller }, infos, claudeDir: cfg.claudeDir }).then((found) => found.binding),
      });
      if ("error" in proven) {
        log(`inbox: refused a ${request.action}${"id" in request ? ` of ${request.id}` : ""}: ${proven.error}`);
        return { kind: "chief-inbox-error", error: proven.error };
      }
      if (request.action === "digest") return answerChiefDigest(chief.readable(), { ...request, caller: proven.caller }, Date.now(),
        (id) => panelSessions.has(id) ? labelForSessionId(id) : undefined, (id) => chiefRouter.pendingFor(id));
      return chiefRouter.handle({ ...request, caller: proven.caller });
    },
    // A send the socket refused before it reached the voice loop: the Mac app drops that reply, so it is filed here.
    onFailure: recordDaemonError,
    pageCapture,
    browser,
    setup,
  });
  // `conch agent message` (peer-message-send.ts): from the session the process on the connection runs under, to one it
  // names among the rows conch publishes, through the inject a send from the apps takes, scoped to that row as the socket
  // scopes it; held and tried again (`tick`, below) while the receiver can't be typed into.
  const peerMessenger = createPeerMessenger({
    caller: (peerPid, claimed) => placePeerCaller(peerPid, claimed, {
      infos: [...panelSessions.values()], claudeDir: cfg.claudeDir,
      ...(peerProofUnavailable() !== undefined ? { proofUnavailable: peerProofText() } : {}),
    }),
    sessions: () => (lastPublishedPanelState?.rows ?? []).flatMap((row) => {
      const session = panelSessions.get(row.id);
      if (!session) return [];
      return [{
        sessionId: session.sessionId,
        label: row.label,
        status: row.status,
        // A Codex thread nothing holds open, or one on Codex's shared server with no window conch can tell: never typeable.
        ...(!session.pid && !session.jobId && session.messageRoute !== "codex-app" && session.noTerminal ? { unreachable: session.noTerminal } : {}),
        ...(session.agentSessionId ? { agentSessionId: session.agentSessionId } : {}),
        ...(session.name ? { name: session.name } : {}),
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.pid ? { pid: session.pid } : {}),
        ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
        ...(session.transcriptPath ? { transcriptPath: session.transcriptPath } : {}),
      }];
    }),
    deliver: async (event) => {
      const row = lastPublishedPanelState?.rows.find((candidate) => candidate.id === event.sessionId);
      const session = panelSessions.get(event.sessionId);
      const scoped = scopePublishedInjectEvent(event, { rows: row ? [{ id: row.id, label: row.label }] : [] }, {
        label: row?.label, cwd: session?.cwd, pid: session?.pid, transcriptPath: findTranscript(cfg.claudeDir, event.sessionId),
      });
      return scoped.ok
        ? dispatchSocketTurnEvent(scoped.value, socketTurnCallbacks)
        : { delivered: false, reason: "session-not-routable" };
    },
    replyTail: async (session) => {
      const path = session.transcriptPath ?? findTranscript(cfg.claudeDir, session.sessionId);
      return path ? replyTailOf(path, session.sessionId, panelSessions.get(session.sessionId)) : undefined;
    },
    autoSubmit: () => cfg.autoSubmit,
    journal: fileJournal(),
    log,
  });
  // What is held is tried again on its own schedule (15 s, 30 s, then every minute), and expires after 30 minutes.
  const peerMessageTimer = setInterval(() => peerMessenger.tick(), 5_000);
  peerMessageTimer.unref?.();

  let shutdownStarted = false;
  const shutdown = async (): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    breadcrumb("daemon: shutting down");
    // Synchronous and first: no cancellation/cleanup failure may strand the
    // alternate screen or hidden cursor before either process.exit below.
    rendererLifecycle.restore();
    theaterNavigation.dispose();
    shuttingDown = true;
    // A clean stop: what closes after this, conch doesn't see, so a restart after it offers rather than starts.
    restartGuard.stopped();
    rotation.stop();
    rotationSignIns.stop();
    failureDesk.stop();
    clearInterval(browserPrune);
    clearInterval(browserAsks);
    // An approval inside its undo window reaches nobody now: said in the log (review-approval.ts).
    heldApprovals.dropAll("conch is closing");
    // An agent's installer still running goes too, its whole process group: nothing is left installing unwatched.
    setup.close();
    panelRefresh.close();
    if (liveActivityTimer) clearTimeout(liveActivityTimer);
    transcriptWatch.stop();
    accountSourcesWatch.stop();
    stopChiefFilesWatch();
    chiefNotes?.stop();
    onLiveDataChange(null);
    publishedStateWriter.flush();
    screen.close(); // the log's open state ends now, not with the process
    meetingMic?.close();
    phoneRelay?.stop();
    phoneBridge?.stop();
    eventQueue.clear();
    speech.close(); // cancel and seal speech, cues, and in-flight/future canaries
    // Close the controller's rearm gate synchronously before taking the
    // recorder snapshot. No await is allowed before this request.
    const dictationAtShutdown = voice.close();
    // A live sox capture would keep the mic hot after we die. Without
    // diagnostics we `process.exit(0)` a few lines down, so there is no later
    // moment in which a grace timer could fire — the kill has to land now.
    const recorderDrain = killActiveRecorders({ immediate: !diagnosticsEnabled });
    void controlServer.close();
    clearIdentity(); // the socket and the claim to it go together
    whisperServerClient.cancelWarmRequests();
    whisperSupervisor?.close();
    ttsSupervisor?.close();
    voiceEnv?.close(); // kills a setup step in flight; the next start resumes it
    speechEngine.close(); // a model download in flight keeps its `.part`; the next start resumes it
    microphoneRecorders.close(); // a permission question still on screen goes with the daemon
    ttsWorker.close();
    // Preserve the synchronous audio cancellation above, then drain accepted journal writes before exit.
    await records.close();
    // KEEP_RAW diagnostics are exact opt-in. The default path stays lean and
    // exits after synchronous cancellation instead of waiting on transcription.
    if (!diagnosticsEnabled) process.exit(0);
    await speech.quiescent().catch(() => {});
    await Promise.allSettled([
      Promise.resolve(recorderDrain),
      dictationAtShutdown ?? Promise.resolve(),
    ]);
    flushPendingRecorderTraces();
    process.exit(0);
  };
  // G8: the daemon owns its signal path before exposing the socket.
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGHUP", () => void shutdown());
  process.on("SIGQUIT", () => void shutdown());
  // `kill -USR2` (or `conch profile`): where the daemon's own CPU goes, written to profiles/ (daemon-profile.ts).
  installProfileSignal(join(dirname(daemonSettingsPath), "profiles"), log);

  meetingMic = new MicClaimPoller({
    enabled: cfg.meetingAutopause,
    createWatcher: () => new MicClaimWatcher({
      inUse: readMicInUse,
      // CoreAudio exposes one running bit per device, and the read covers
      // every input device. Skip it whenever Conch could own one of those
      // bits, including the pre-adoption SoX barge recorder.
      selfOwned: () => voice.capturing() || hasActiveRecorders(),
      onClaim: () => {
        log("another app is using the microphone — auto-pausing");
        meetingPause.open();
      },
      onRelease: () => {
        log("microphone released — restoring pre-meeting pause state");
        meetingPause.close();
      },
      onError: (error) => log(`meeting microphone poll failed: ${error}`),
    }),
    onError: (error) => log(`meeting microphone watcher failed: ${error}`),
  });

  const ttsBinaryAvailable = Boolean(Bun.which(cfg.ttsServerBin));
  if (!ttsBinaryAvailable && cfg.ttsEngine === "server") {
    log(`CONCH_TTS=server but ${cfg.ttsServerBin} not found (uv tool install "mlx-audio[server]") — voices via say`);
  }
  if (cfg.ttsEngine === "server") {
    ttsSupervisor = new TtsSupervisor({
      enabled: Boolean(cfg.ttsPort) && ttsBinaryAvailable,
      probePresence: (signal) => probeTtsServerPresence(cfg, 1_500, signal),
      probeReady: (signal) => probeTtsServer(cfg, 30_000, signal, log),
      spawn: () => Bun.spawn([cfg.ttsServerBin, "--port", String(cfg.ttsPort)], {
        // Separate handles avoid independent offsets clobbering one log file.
        stdout: Bun.file("/tmp/conch-kokoro.log"),
        stderr: Bun.file("/tmp/conch-kokoro.err.log"),
      }),
      resetReadiness: resetTtsReadiness,
      exclusive: (task, outerSignal) => speech.runProbe((laneSignal) => {
        return task(AbortSignal.any([outerSignal, laneSignal]));
      }),
      restarts: runawayGuards.breaker("kokoro-server", "restarting the natural voices (mlx_audio.server)"),
      log,
    });
  }
  // D1: a daemon booting in manual mode loads Kokoro only if it keeps it there (keepVoiceLoaded); auto mode will.
  if (pause.paused && !keepVoiceLoaded(true)) kokoroByMode(true, 0);
  kokoroHealthByMode(pause.paused);
  if (cfg.ttsEngine === "worker") {
    // Checking the environment, building it on a first run, loading and the
    // first Metal/G2P warmup all take time. None of it holds the turn queue:
    // say is live throughout, and the worker starts when voiceEnv hands it an
    // interpreter (setPython), unless manual mode unloaded it above (D1).
    void voiceEnv?.start().catch((error) => {
      if (!shuttingDown) log(`natural voices: startup check failed — voices via say: ${error}`);
    });
  } else if (voiceEnv) {
    // CONCH_TTS=say: publishes "off (CONCH_TTS=say)" and sets nothing up.
    void voiceEnv.start();
  } else if (ttsSupervisor) {
    // Assign synchronously before listen: early hook events queue behind this
    // one full-body compatibility canary. Later repair is fire-and-forget.
    ttsStartup = ttsSupervisor.start().then(() => {}).catch((error) => {
      if (!shuttingDown) log(`tts server startup gate failed — voices via say: ${error}`);
    });
  }

  const whisperBinaryAvailable = existsSync(cfg.whisperServerBin);
  let whisperServerOnCpu = false;
  whisperServerClient.resetHealth();
  whisperSupervisor = new ServerSupervisor<WhisperRecoveryReason>({
    enabled: Boolean(cfg.whisperPort),
    // D2: read live — the config controller assigns into this same cfg object.
    idleUnloadMs: () => cfg.whisperIdleUnloadMins * 60_000,
    language: {
      service: "whisper-server",
      readiness: "transcription-ready",
      fallback: "using the cold cli",
    },
    probePresence: (signal) => whisperServerClient.probePresenceUnlocked(cfg, 1_500, signal),
    probeReady: (signal) => whisperServerClient.probeReadyUnlocked(cfg, 60_000, signal),
    spawn: () => {
      if (!existsSync(cfg.whisperServerBin)) {
        throw new Error(`binary not found at ${cfg.whisperServerBin}`);
      }
      const child = Bun.spawn(
        [
          cfg.whisperServerBin,
          "-m", cfg.whisperModel,
          // The same VAD, threads and device as the cold CLI (whisper-args.ts).
          ...whisperVadArgs(cfg.vadModel),
          "--host", "127.0.0.1",
          "--port", String(cfg.whisperPort),
          "-l", "en",
          ...whisperComputeArgs({ cpu: whisperServerOnCpu }),
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      // So the next daemon can tell this server from a stranger on the port (D3).
      recordSpawnedWhisper(child.pid, cfg.whisperPort);
      // A warm server that crashes on Metal comes back on the CPU (seashell
      // 3ad4765), rather than crashing the same way until the breaker trips.
      void child.exited.then(() => {
        if (whisperServerOnCpu || !whisperCrashed(child)) return;
        whisperServerOnCpu = true;
        log(`whisper-server crashed (${child.signalCode ?? `exit ${child.exitCode}`}) — running it on the CPU until conch restarts`);
      });
      return child;
    },
    resetReadiness: () => whisperServerClient.resetHealth(),
    exclusive: (task, signal) => whisperServerClient.runExclusive(task, signal),
    restarts: runawayGuards.breaker("whisper-server", "restarting the speech engine (whisper-server)"),
    log,
  });

  if (!await controlServer.start()) {
    log(`another conch daemon already owns ${cfg.socketPath} — this one is exiting`);
    // Losing the ownership race is not a crash for the supervisor to retry.
    process.exit(0);
  }
  // Only the socket's owner may claim to be the daemon (A2): the Mac app reads
  // this to say who started what it adopted, and to tell its own child apart.
  writeIdentity(undefined, { socketPath: cfg.socketPath });
  // Only the socket's owner fetches models: a daemon that lost the race exited above.
  void speechEngine.start();
  // conch Microphone (microphone-helper.ts): under the app's (or the terminal's) Microphone permission, as sox was; under
  // launchd, from its installed copy under its own, asked for now. Only the socket's owner does, so two never both ask.
  microphoneRecorders.setLog(log);
  // While seashell records a meeting, conch's whisper work stays small and behind it (seashell-activity.ts).
  seashellActivity.setLog(log);
  void microphoneRecorders.start(cfg.microphoneHelper || null, microphoneAttribution(startedByFromEnv()))
    .catch((error) => log(`conch Microphone check failed: ${error}`));
  recordsMayStart = true;
  if (!shuttingDown) void records.setEnabled(cfg.recordsEnabled);
  syncPhoneBridge();
  void rehydrateFromTranscripts();
  void repairHookPrograms();
  log(`listening on ${cfg.socketPath} — wire hooks with \`conch install\``);
  if (pause.paused) log("starting in manual mode (persisted) — p or `conch resume` turns auto on");
  checkForUpdate(); // fire and forget; never blocks the daemon coming up
  // An unreviewed conch.app (scripts/build-app.sh's provenance stamp, build-provenance.ts) is told once for each commit:
  // a little after start, once the app that started this daemon is heard from to show it, and the session a build ran
  // under can be named.
  const buildNotice = setTimeout(() => {
    void tellOfUnreviewedBuild({
      told: () => readState().unreviewedBuildsTold ?? [],
      remember: (told) => updateState({ unreviewedBuildsTold: told }),
      notify: async (notice) => (await notifier.notify({ ...notice, source: "conch" })).outcome === "sent",
      place: (session) => `"${labelForSessionId(session)}"`,
    }).catch((error: unknown) => log(`unreviewed build notice: ${error}`));
  }, 15_000);
  buildNotice.unref?.();
  agentUpdater.start(); // the same: its first look is minutes from now
  rendererLifecycle.enter();
  setState(restState());
  void renderSessionPanel(); // show the dashboard immediately
  setKeybar(theaterMode ? THEATER_KEYBAR : FOOTER_KEYBAR);
  onLiveChange(() => void renderSessionPanel()); // repaint when speaking/recording/… flips
  onLiveDataChange(publishLiveConversationState); // partials/progress reuse the reconciled ledger
  process.stdout.on("resize", () => {
    resizeRenderer();
    void renderSessionPanel(); // refresh the model and re-fit to the new width
  });
  // Refresh periodically so killed sessions drop off even with no new events.
  const panelTimer = setInterval(() => {
    breadcrumb("timer: panel refresh (20 s)");
    void chief.verify().then(checkChiefFiles);
    void renderSessionPanel();
  }, 20_000);
  panelTimer.unref?.();
  // ...but the timer is only the backstop. Both agents publish liveness in a
  // directory, so a session opening or closing is an event conch can be told
  // about rather than one it has to wait up to 20s to notice.
  const codexHome = codexHomeDir();
  watchSessionSources(
    [
      join(cfg.claudeDir, "sessions"),
      ...(codexHome ? [join(codexHome, "thread-writer-locks")] : []),
    ],
    () => {
      sessionsMoved();
      void renderSessionPanel();
    },
  );

  // Announce Codex turns, which have no hook to announce themselves.
  //
  // Claude Code tells conch a turn ended; Codex cannot, and wiring its hooks
  // would mean editing shared config that only takes effect on session start —
  // so it could never reach a session already running, which is exactly what
  // the user asked to leave alone. Polling the rollout files observes the same
  // event from outside, and a session never learns conch is watching.
  //
  // The announce text comes from `lastAssistantText`, not from the detector's
  // own tail read: that already knows how to walk a rollout back to the FINAL
  // message of a turn rather than the last text it happens to see, and routes
  // on the filename, so Codex and Claude produce the same shape of summary.
  const codexTurnMemory: CodexTurnMemory = new Map();
  /** The ask already announced per Codex session, so a five-second poll says it once. */
  const codexApprovalMemory = new Map<string, string>();
  /** When each way the watch failed was last filed (`codex-watch`): it fails every five seconds while it fails at all. */
  const codexWatchFiled = new Map<string, number>();
  async function watchCodexTurns(): Promise<void> {
    breadcrumb("timer: codex turn watch");
    let ended: ReturnType<typeof detectCodexTurnEnds>;
    let approvals: ReturnType<typeof detectCodexApprovals>;
    try {
      const all = (await Promise.all(readCodexAccounts().map(account => readCodexTurnSnapshots({ codexHome: account.configDir })))).flat();
      const counts = new Map<string, number>();
      for (const snapshot of all) counts.set(snapshot.sessionId, (counts.get(snapshot.sessionId) ?? 0) + 1);
      // Copied conversation IDs cannot unambiguously address a live window.
      const snapshots = all.filter(snapshot => counts.get(snapshot.sessionId) === 1);
      ended = detectCodexTurnEnds(codexTurnMemory, snapshots);
      approvals = detectCodexApprovals(codexApprovalMemory, snapshots);
    } catch (error) {
      // Codex's turn ends and approvals go unseen while this fails, and it runs every poll: filed once an hour a message.
      const said = error instanceof Error ? error.message : String(error);
      if (Date.now() - (codexWatchFiled.get(said) ?? 0) > 60 * 60_000) {
        codexWatchFiled.set(said, Date.now());
        recordDaemonError("codex-watch", `Codex's watch failed: ${said}`);
      }
      return log(`codex watch failed: ${error}`);
    }
    // A Codex permission ask, through the same needs-you path Claude's
    // Notification hook uses: the row latches "needs" and the daemon announces.
    for (const { snapshot, approval } of approvals) {
      if (!approval) {
        log(`codex permission answered — "${snapshot.label}"`);
        enqueue({
          type: "working",
          sessionId: snapshot.sessionId,
          label: snapshot.label,
          cwd: snapshot.cwd,
          announce: "",
          eventAt: Date.now(),
        });
        continue;
      }
      log(`codex needs permission — "${snapshot.label}": ${approval.name}`);
      enqueue({
        type: "needs-you",
        ntype: "permission_prompt",
        sessionId: snapshot.sessionId,
        label: snapshot.label,
        cwd: snapshot.cwd,
        announce: `${snapshot.label} needs you: ${approval.summary}`,
        transcriptPath: snapshot.transcriptPath,
        approval,
        eventAt: Date.now(),
      });
    }
    for (const snapshot of ended) {
      void (async () => {
        let text = snapshot.text;
        // A failed turn wrote no reply: the transcript's last one is the turn before's.
        if (!snapshot.error) try {
          const full = await lastAssistantText(snapshot.transcriptPath);
          if (full && !isInterAgentEnvelope(full)) text = full;
        } catch {}
        // One sentence: the second is usually a URL.
        const snippet = snapshot.error
          ? `stopped. ${firstSentences(snapshot.error, 1, 160)}`
          : firstSentences(stripMarkdown(text), 2, 220);
        log(`codex turn ended — "${snapshot.label}"`);
        enqueue({
          type: "turn-end",
          sessionId: snapshot.sessionId,
          label: snapshot.label,
          cwd: snapshot.cwd,
          announce: `${snapshot.label}: ${snippet || "finished, ready for your next prompt"}`,
          transcriptPath: snapshot.transcriptPath,
          eventAt: Date.now(),
          // Its Stop hook may have said this one already (`CodexTurnsSaid`).
          ...(CODEX_TURN_ID.test(snapshot.turnId) ? { turnId: snapshot.turnId } : {}),
        });
      })();
    }
  }
  /**
   * One look at a time. A look can outlast the five seconds (its process probes may take six), and ticks that
   * overlapped each started their own probes, and could each announce the same turn.
   */
  let codexWatching = false;
  const codexTimer = setInterval(() => {
    if (codexWatching) return;
    codexWatching = true;
    void watchCodexTurns().finally(() => { codexWatching = false; });
  }, 5_000);
  codexTimer.unref?.();

  // Warm Whisper independently after the socket and signal path are live.
  // Startup/recovery never blocks dictation: finals use the cold CLI until the
  // full inference canary marks this client healthy.
  if (cfg.whisperPort && !whisperBinaryAvailable) {
    log(`whisper-server binary not found at ${cfg.whisperServerBin} — using the cold cli path`);
  }
  // A hard-killed daemon also leaves its sox holding the mic, with a `silence`
  // gate waiting for speech that never comes (audit 1a). Same rule as below:
  // only pids a dead conch recorded as its own, and only while `ps` still
  // shows conch's own sox argv on them.
  void reapOrphanedSox().then(
    (pids) => { if (pids.length) log(`killed sox ${pids.join(", ")} — orphans of a dead conch daemon`); },
    (error) => log(`sox orphan check failed: ${error}`),
  );
  if (cfg.whisperPort) {
    const supervisor = whisperSupervisor;
    // A hard-killed daemon leaves its whisper-server listening, and the
    // supervisor would adopt it: never stopped, never replaced, never
    // reloaded after a model change (D3). Reap it first — only by the pid a
    // conch daemon recorded as its own spawn, and only if that daemon is dead.
    void reapOrphanedWhisper(cfg.whisperPort)
      .then(
        (pid) => { if (pid) log(`killed whisper-server ${pid}, orphan of a dead conch daemon — starting our own`); },
        (error) => log(`whisper-server orphan check failed — adopting whatever listens: ${error}`),
      )
      // whisper-server cannot load a model that is still downloading (first
      // run): it starts once the engine says the model is in place.
      .then(() => speechEngine.modelReady())
      .then((ready) => (ready ? supervisor.start() : false))
      .catch((error) => {
        if (!shuttingDown) log(`whisper-server startup failed — using the cold cli: ${error}`);
      });
  }

  /** Make log-backed controls visible even after the content pane was collapsed. */
  function revealLogPane(): void {
    panelOpen = true;
    setLogsVisible(true);
    void renderSessionPanel();
  }

  /** Refresh, then reuse the exact numbered order committed to the visible panel. */
  async function numberedSessions(): Promise<NumberedPanelSessionRow[]> {
    await renderSessionPanel();
    return numberedSessionRows;
  }

  async function printSessions(): Promise<void> {
    revealLogPane();
    const rows = await numberedSessions();
    if (!rows.length) return log("no live sessions");
    logAbove(rows.map((r) => `  \x1b[36m${r.n}\x1b[0m ${r.label}${ledger.lastTurn?.sessionId === r.s.sessionId ? " \x1b[2m(space wakes this one)\x1b[0m" : ""}`).join("\n"));
  }

  /** Audition every live session in its assigned voice — `conch voice <session> <voice>` reassigns. */
  async function auditionVoices(): Promise<void> {
    if (eventQueue.busy()) return log("busy — audition after the current exchange");
    if (pause.paused) return log("manual mode — resume before auditioning voices");
    await eventQueue.exclusive(async () => {
      const controlGeneration = pause.capture();
      const rows = await numberedSessions();
      if (pause.interrupted(controlGeneration) || pause.paused) return;
      if (!rows.length) return log("no live sessions");
      for (const r of rows) {
        if (pause.interrupted(controlGeneration) || pause.paused) break;
        logAbove(`  \x1b[36m${r.n}\x1b[0m ${r.label} — \x1b[35m${voiceFor(cfg, r.label)}\x1b[0m`);
        await voice.speak(cfg, `${r.label} sounds like this.`, r.label);
        if (pause.interrupted(controlGeneration) || pause.paused) break;
      }
      if (!pause.interrupted(controlGeneration) && !pause.paused) {
        logAbove('  \x1b[2mreassign: conch voice <session> <kokoro-voice>\x1b[0m');
      }
    });
  }

  function wakeByNumber(n: number): void {
    const row = numberedSessionRows.find(
      (candidate) => candidate.n === n && !dismissedSessionIds.has(candidate.s.sessionId),
    );
    if (!row) return log(`no session #${n} — press s to list`);
    instantControls.enqueueInstant({
      type: "wake",
      sessionId: row.s.sessionId,
      label: row.label,
      cwd: row.s.cwd,
      pid: row.s.pid,
      announce: "",
      transcriptPath: findTranscript(cfg.claudeDir, row.s.sessionId),
      origin: "user",
    });
  }

  /** Open the mic for a specific session by id (space on the parked cursor). */
  function wakeBySessionId(id: string): void {
    const s = panelSessions.get(id);
    if (!s) return log("that session is gone — press s to list");
    const label = labelForSessionId(id);
    log(`▸ talking to ${label}`);
    enqueue({
      type: "wake",
      sessionId: s.sessionId,
      label,
      cwd: s.cwd,
      pid: s.pid,
      announce: "",
      transcriptPath: findTranscript(cfg.claudeDir, s.sessionId),
      origin: "user",
    });
  }

  /** The TUI mic has the same contract as both apps: return words to the draft. */
  function dictateToTerminalComposer(id: string): void {
    const s = panelSessions.get(id);
    if (!s) return log("that session is gone — press s to list");
    terminalComposer?.open({
      sessionId: id,
      label: labelForSessionId(id),
    }, lastPanelModel?.live.dictated?.id ?? 0);
    enqueue({
      type: "wake",
      sessionId: s.sessionId,
      label: labelForSessionId(id),
      cwd: s.cwd,
      pid: s.pid,
      announce: "",
      transcriptPath: s.transcriptPath ?? findTranscript(cfg.claudeDir, id),
      origin: "user",
      compose: true,
    });
  }

  /** Read a target session's latest assistant output from sentence zero. */
  function reciteBySessionId(id: string | null): void {
    if (!id) return log("nothing to recite — no session is parked or active");
    const known = latestTurnBySession.get(id)
      ?? (voice.current().reciting?.sessionId === id ? voice.current().reciting : null)
      ?? (ledger.lastTurn?.sessionId === id ? ledger.lastTurn : null);
    const session = panelSessions.get(id);
    const label = labelForSessionId(id);
    const transcriptPath = known?.transcriptPath ?? findTranscript(cfg.claudeDir, id);
    if (!transcriptPath) return log(`nothing to recite for "${label}" — transcript not found`);
    instantControls.enqueueInstant({
      ...known,
      type: "recite",
      sessionId: id,
      label,
      cwd: session?.cwd ?? known?.cwd,
      pid: session?.pid ?? known?.pid,
      announce: "",
      transcriptPath,
      mark: undefined,
    });
  }

  /** Move the panel selection by delta; off either end releases the cursor to auto. */
  function moveSelection(delta: number): void {
    if (!panelOrder.length) return;
    if (theaterMode) {
      theaterNavigation.move(
        panelOrder,
        delta < 0 ? -1 : 1,
        ledger.lastTurn?.sessionId ?? null,
      );
      return;
    }
    // From no cursor: ↓ enters at the top, ↑ enters at the bottom.
    const cur = selectedId ? panelOrder.indexOf(selectedId) : (delta > 0 ? -1 : panelOrder.length);
    const next = cur + delta;
    if (next < 0 || next >= panelOrder.length) {
      cursorAuto = true; // off the end → back to auto-follow (no manual selection)
      selectedId = null;
    } else {
      cursorAuto = false; // took manual control
      selectedId = panelOrder[next]!;
    }
    void renderSessionPanel();
  }

  function theaterActionTarget(): string | null {
    const target = theaterNavigation.actionTarget(ledger.lastTurn?.sessionId ?? null);
    return target && !dismissedSessionIds.has(target) ? target : null;
  }

  // Space remains the guaranteed stop while reciting or mid-exchange. Unlike
  // mode controls, it intentionally drains/submits every already-captured tail.
  function stopReciting(src: string): void {
    // Space remains the guaranteed stop even when an instant takeover is
    // queued behind the old exchange's deliberately un-killed Whisper job.
    cancelQueuedWakes();
    voice.stop(src);
  }

  const theaterControls: TheaterControlCallbacks = {
    manualSessionId: () => theaterMode
      ? theaterNavigation.manualControlTarget()
      : cursorAuto ? null : selectedId,
    globalPaused: () => pause.paused,
    sessionPaused: (id) => pausedSessionIds.has(id),
    setGlobalPaused: (next) => enqueue({
      type: next ? "pause" : "resume",
      sessionId: "",
      label: "",
      announce: "",
    }),
    setSessionPaused: setSessionPausedFrom,
  };

  // Interactive keys when running in a terminal.
  const dispatchTerminalInput = shouldDispatchTerminalInput(rendererSelection.kind);
  // Raw input keeps Ctrl-C in the same explicit shutdown path as q. Both
  // rendered dashboards dispatch their advertised controls; headless does not.
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (d) => {
      if (!dispatchTerminalInput) return;
      const { events, rest } = mouseParser.feed(d.toString());
      if (
        theaterMode
        && !settingsOverlay?.isOpen()
        && !sessionActionsOverlay?.isOpen()
        && !restoreSessionsOverlay?.isOpen()
        && !sessionStartOverlay?.isOpen()
        && !terminalComposer?.isOpen()
      ) {
        let wheel = 0;
        for (const event of events) {
          if (event.kind === "wheel") wheel += event.delta;
          else theaterPointerEvent(event);
        }
        if (wheel) scrollTheaterPane(wheel * 3);
      }
      if (!rest) return;
      // Ctrl-C is terminal-safety critical. Even malformed mouse-looking
      // residue must not make an adjacent interrupt miss the equality router.
      const c = rest.includes("\u0003") ? "\u0003" : rest;
      // Modal routing owns every key first. Raw Ctrl-C is the one intentional
      // fallthrough so terminal-safe daemon shutdown can always run.
      if (settingsOverlay?.handleKey(c)) return;
      if (sessionActionsOverlay?.handleKey(c)) return;
      if (restoreSessionsOverlay?.handleKey(c)) return;
      if (sessionStartOverlay?.handleKey(c)) return;
      if (terminalComposer?.isOpen() && c === " " && eventQueue.busy()) {
        stopReciting("spacebar");
        return;
      }
      if (terminalComposer?.isOpen() && c === "\x14") {
        const sessionId = terminalComposer.model()?.target.sessionId;
        if (sessionId) dictateToTerminalComposer(sessionId);
        return;
      }
      if (terminalComposer?.handleKey(c)) return;
      const terminalQuestion = answerableTerminalQuestion(lastPanelModel);
      if (terminalQuestionController?.handleKey(
        c,
        terminalQuestion,
        (text) => terminalQuestion
          ? injectTerminalPrompt(terminalQuestion, text)
          : false,
      )) return;
      if (theaterMode && c === ",") {
        settingsOverlay?.open();
        return;
      }
      if (theaterMode && c === "n") {
        sessionStartOverlay?.open();
        return;
      }
      if (theaterMode && c === "i") {
        const sessionId = theaterActionTarget();
        if (sessionId) {
          terminalComposer?.open({
            sessionId,
            label: labelForSessionId(sessionId),
          }, lastPanelModel?.live.dictated?.id ?? 0);
        } else {
          log("park a session before opening the prompt line");
        }
        return;
      }
      if (theaterMode && c === "\r") {
        const sessionId = theaterActionTarget();
        if (sessionId) {
          sessionActionsOverlay?.open({
            sessionId,
            label: labelForSessionId(sessionId),
          });
          return;
        }
      }
      if (theaterMode && c === "u") {
        restoreSessionsOverlay?.open(
          [...dismissedSessionIds].map((sessionId) => ({
            sessionId,
            label: labelForSessionId(sessionId),
          })),
        );
        return;
      }
      if (c === " ") {
        // Same question as the socket path: an open mic is what space closes,
        // and a mic opened by the instant path leaves `busy` false. Without
        // `voice.capturing()` this fell through and opened a SECOND wake while
        // the first was still listening.
        if (eventQueue.busy() || voice.capturing()) stopReciting("spacebar");
        else if (theaterMode && theaterActionTarget()) dictateToTerminalComposer(theaterActionTarget()!);
        else if (selectedId) wakeBySessionId(selectedId); // talk to the selected session
        else enqueue({ type: "wake", sessionId: "", label: "", announce: "", origin: "user" }); // else the last-announced
      }
      // ↑/↓ move the panel cursor (normal `[` and application `O` escape forms).
      else if (c === "\x1b[A" || c === "\x1bOA") moveSelection(-1);
      else if (c === "\x1b[B" || c === "\x1bOB") moveSelection(1);
      else if (c === "\x1b") {
        if (theaterMode) {
          if (!clearTheaterSelection()) theaterNavigation.release();
        } else {
          cursorAuto = true;
          selectedId = null;
          void renderSessionPanel();
        }
      }
      else if (theaterMode && c === "\\") {
        panelOpen = !panelOpen;
        void renderSessionPanel();
      }
      else if (c >= "1" && c <= "9") wakeByNumber(Number(c));
      else if (c === "s") void printSessions();
      else if (c === "l") { const on = setLogsVisible(!logsShown()); log(on ? "logs on — press l to hide" : "logs off"); }
      else if (c === "v") void auditionVoices();
      else if (theaterMode && c === "r") reciteBySessionId(theaterActionTarget());
      else if (theaterMode && c === "x") {
        const sessionId = theaterActionTarget();
        if (!sessionId) log("nothing to interrupt — park a session first");
        else enqueue({
          type: "interrupt",
          sessionId,
          label: labelForSessionId(sessionId),
          announce: "",
          origin: "user",
        });
      }
      // The deliverable's link is the row's to consume: `o` hands it to macOS.
      else if (theaterMode && c === "o") log(openTheaterReview(theaterActionTarget()));
      else if (dispatchTheaterControlKey(c, theaterControls)) {}
      else if (c === "?" || c === "h") {
        revealLogPane();
        printHelp();
      }
      else if (c === "q" || c === "\u0003") void shutdown();
    });
  }
}

function printHelp(): void {
  logAbove(dashboardHelpText());
}

function log(msg: string): void {
  // Date first, because this file is not a session — it is five days long.
  //
  // It carried the time only, and the log is never rotated, so entries from
  // different days sat next to each other looking simultaneous. That is not
  // theoretical: investigating why conch spoke aloud, I read "manual — holding
  // acme-web" as current evidence twice, and both lines were from the previous
  // day. A timestamp that can mislead the person reading it is worse than no
  // timestamp, because it is trusted.
  const now = new Date();
  const day = `${now.getMonth() + 1}/${now.getDate()}`;
  const t = now.toTimeString().slice(0, 8);
  logAbove(`[conch ${day} ${t}] ${msg}`);
}
