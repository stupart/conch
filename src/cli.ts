#!/usr/bin/env bun
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { runHook, sendToDaemon } from "./hook.ts";
import { runCodexHook } from "./codex-hook.ts";
// The daemon, the installer and the recorder are imported where their command runs, not here: every `conch mcp`
// (one per agent session, 16 on this Mac at once) evaluated all three for nothing, 2026-11-11.
import { speak, probeTtsServer, voiceFor, setVoiceOverride } from "./speak.ts";
import { setUpVoicesNow } from "./voice-env.ts";
import { emitRecorderTraces } from "./diagnostics.ts";
import { CONCH_VERSION } from "./version.ts";
import { openDashboard } from "./dashboard-attach.ts";
import {
  isMacOnlySetting,
  macOnlyCliRefusal,
  macOnlyRequest,
  macOnlySettingRefusal,
  SETTING_DESCRIPTORS,
  configSnapshotEntry,
  getSettingDescriptor,
  loadSettingResolutions,
  loadSettingsFile,
  parseSetting,
  resolveSettingFromLoaded,
  sendControlMessage,
  settingsPathFor,
  unsetSetting,
  writeSetting,
  type ConfigAck,
  type ConfigSnapshot,
  type SettingDescriptor,
  type SettingResolution,
  type SettingValue,
} from "./settings.ts";

const HELP = `conch — a voice loop for Claude Code and Codex

Getting started:
  conch setup                    run this once — installs everything
  conch setup [--service|--no-service] [--no-plugin]  override the automatic integrations
  conch | conch dashboard        open the live dashboard, or say where it is

Everyday:
  conch wake [name] | recite [name] | pause | resume  talk again | reread | manual (hold) | auto
  conch sessions | resources | resumable [query] | start [claude|codex] [options] | team  live | what they left running (resources help) | past | open one in Terminal (start --help) | teams of agents (team --help)
  conch rename <session> <name> | model <session> <model> | message <session> "<text>" | agent help | bug <title> --happened <what> --expected <what>  save a name | type /model into it | from an agent's shell, message another session (message --help) | agents' tools, from a session's shell | file a private bug about conch

Voice and settings:
  conch voice <session> [voice] | voices [setup]  show/pin, audition, or set up voices now
  conch set <key> <value>                   save and apply a setting
  conch get <key> | unset <key> | settings inspect, revert, or list settings
  conch listen | speak <text>               microphone and speech tests

Optional / manual setup:
  conch service [install|off] | uninstall [--models]  manage or remove the install
  conch install-plugin | uninstall-plugin | config-toggle <agent> <plugin|mcp-server> <id> <on|off> [--scope user|project] [--project <dir>] [--preview] | config-rollback <file>  the conch plugin · preview a next-session switch in the agent's own file (the Mac app writes it) · how to put a backup back
  conch install [--codex] | pair | browser | logins [--refresh] [--json] | skills [discover [words]] [--json]   wire hooks · connect the iPhone app · conch's in-app browser (its profiles, a page as a tab) · which CLIs, agents, MCP servers and plugins are signed in, as whom · every skill in every account, or a search of the public indexes
  conch doctor | help-session | chief | chief notes | version | parity <session> | mcp-usage [--since 7d] | evals [--only tokens] [--compare] | failures [--all] [--json] [--from-logs]   live checks | a Claude session that knows conch | start conch's chief of staff, or say it is already running | review its notes (chief notes history|diff|revert) | version | debug: conch beside the session's terminal in one picture, PASS/FAIL on the last message sent (parity --help) | how agents use conch's MCP tools: calls, errors, p50/p90 ms (mcp-usage --help) | what conch costs: agent context, CPU and memory, latency, against the baseline (evals --help) | failure tickets: each kind of failure, how often, its status and fix PR (Settings › Failures)

Internal entrypoints: conch hook | codex-hook | daemon | mcp | browse <url> [--profile <name>] (open, in sessions conch starts)
`;

/** `conch` / `conch dashboard`. Why it no longer looks for a tmux session named `conch`: src/dashboard-attach.ts. */
async function runDashboard(): Promise<void> {
  const code = await openDashboard(cfg.socketPath);
  if (code !== 0) process.exit(code);
}

const cfg = loadConfig();
const [command, ...rest] = process.argv.slice(2);
/** A lookup refused (a name several live sessions match) is a message for a person, not a stack trace. */
const exitOnLookupError = (error: unknown): never => {
  console.error(`[conch] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
};
const settingsPath = settingsPathFor(process.env);

function settingValue(value: SettingValue): string {
  return String(value);
}

function hookCaveat(descriptor: SettingDescriptor): string {
  return `next hook — hook env (${descriptor.env}) may override`;
}

function freshResolution(descriptor: SettingDescriptor): SettingResolution {
  const loaded = loadSettingsFile(settingsPath);
  const resolution = resolveSettingFromLoaded(
    descriptor,
    process.env,
    loaded,
    descriptor.apply === "live",
    true,
  );
  if (descriptor.apply === "live") return resolution;
  const caveat = hookCaveat(descriptor);
  return {
    ...resolution,
    diagnostic: resolution.diagnostic ? `${resolution.diagnostic}; ${caveat}` : caveat,
  };
}

function localSnapshot(): ConfigSnapshot {
  const resolutions = loadSettingResolutions({ env: process.env, settingsPath });
  const snapshot = Object.create(null) as ConfigSnapshot;
  const loaded = loadSettingsFile(settingsPath);
  for (const descriptor of SETTING_DESCRIPTORS) {
    let resolution = resolutions[descriptor.key];
    if (descriptor.apply === "hook") {
      resolution = resolveSettingFromLoaded(descriptor, process.env, loaded, false, true);
      const caveat = hookCaveat(descriptor);
      resolution = {
        ...resolution,
        diagnostic: resolution.diagnostic ? `${resolution.diagnostic}; ${caveat}` : caveat,
      };
    }
    snapshot[descriptor.key] = configSnapshotEntry(descriptor, resolution);
  }
  return snapshot;
}

function printSetting(descriptor: SettingDescriptor, resolution: SettingResolution): void {
  const source = resolution.source === "env" ? `env ${descriptor.env}` : resolution.source;
  const diagnostic = resolution.diagnostic ? ` — ${resolution.diagnostic}` : "";
  console.log(`${descriptor.key.padEnd(22)} ${settingValue(resolution.value).padEnd(8)} ${source}${diagnostic}`);
}

function dim(text: string): string {
  return process.env.NO_COLOR !== undefined || !process.stdout.isTTY
    ? text
    : `\x1b[2m${text}\x1b[22m`;
}

function holdSubmitTimingAdvisory(snapshot: ConfigSnapshot): string | undefined {
  const hold = snapshot["hold-submit-delay"].value;
  const end = snapshot["end-silence"].value;
  if (typeof hold !== "number" || typeof end !== "number" || hold > end) return undefined;
  return dim(
    `  advisory: hold-submit-delay (${hold}s) <= end-silence (${end}s); `
      + "the submit timer can fire before the utterance is considered ended",
  );
}

async function printMutation(
  descriptor: SettingDescriptor,
  action: "set" | "unset",
  fresh: SettingResolution,
  result: Awaited<ReturnType<typeof sendControlMessage>>,
  savedValue?: SettingValue,
): Promise<void> {
  const lead = action === "set"
    ? `[conch] ${descriptor.key} = ${settingValue(savedValue ?? fresh.value)} — saved`
    : `[conch] ${descriptor.key} unset — saved; effective ${settingValue(fresh.value)} (${fresh.source})`;
  const parts = [lead];

  if (!result.ok) {
    if (result.reason === "ack-unknown") {
      if (descriptor.apply === "hook") parts.push(`hook-next (${hookCaveat(descriptor)})`);
      parts.push("ack-unknown (saved; daemon reply could not be verified)");
    } else if (descriptor.apply === "hook") {
      parts.push(`hook-next (${hookCaveat(descriptor)})`, "daemon-down");
    } else {
      if (action === "set" && fresh.source === "env") parts.push(`masked-by-env ${descriptor.env}`);
      parts.push("daemon-down (saved, next start)");
    }
  } else if (result.response.kind !== "config-ack"
    || result.response.key !== descriptor.key
    || result.response.action !== action) {
    if (descriptor.apply === "hook") parts.push(`hook-next (${hookCaveat(descriptor)})`);
    parts.push("ack-unknown (saved; daemon reply did not match the request)");
  } else {
    const ack: ConfigAck = result.response;
    if (ack.status === "applied") {
      parts.push(`applied-live ${settingValue(ack.effective)} (${ack.source})`);
    } else if (ack.status === "masked") {
      parts.push(`masked-by-env ${ack.env ?? descriptor.env} (effective ${settingValue(ack.effective)})`);
    } else {
      parts.push(`hook-next (${ack.diagnostic ?? hookCaveat(descriptor)})`);
    }
    if (ack.diagnostic && ack.status !== "hook-next") parts.push(ack.diagnostic);
  }

  if (fresh.diagnostic && !parts.some((part) => part.includes(fresh.diagnostic!))) parts.push(fresh.diagnostic);
  if (descriptor.key === "barge-threshold") {
    // An old launchd plist forced its env. The app's daemon never had that plist, and the service won't replace it.
    const { serviceInstallRefusal } = await import("./install.ts");
    if (!serviceInstallRefusal()) parts.push("existing supervised daemons need `conch service install` once to shed the old inherited env and restart");
  }
  console.log(parts.join("; "));
}

async function readDaemonSnapshot(): Promise<ConfigSnapshot | "daemon-down" | "ack-unknown"> {
  const result = await sendControlMessage(cfg.socketPath, { kind: "get-config" });
  if (!result.ok) return result.reason;
  return result.response.kind === "config-snapshot" ? result.response.snapshot : "ack-unknown";
}

/**
 * A session started from here, not through the daemon, goes through the daemon's shim folder all the same while
 * `browser-open-in-conch` is on (browser-open.ts). Only once the daemon has written it: `conch browse` needs the daemon.
 */
async function routeDirectStartBrowsers(): Promise<void> {
  const { browserShimDir, browserShimsReady, routeSessionBrowsers } = await import("./browser-open.ts");
  const dir = browserShimDir();
  routeSessionBrowsers(cfg.browserOpenInConch && browserShimsReady(dir) ? dir : undefined);
}

switch (command) {
  case "version":
  case "--version":
    console.log(`conch ${CONCH_VERSION}`);
    break;
  case "mcp": {
    const { runMcpServer } = await import("./mcp.ts");
    await runMcpServer({ config: cfg });
    break;
  }
  // 2026-11-11: conch's tools for agents, from their shell (agent-cli.ts); `conch bug` is the one a person types too.
  case "agent":
  case "bug": {
    const { runAgentCli } = await import("./agent-cli.ts");
    process.exitCode = await runAgentCli({ argv: command === "bug" ? ["bug", ...rest] : rest, config: cfg });
    break;
  }
  case "install-plugin": {
    const { runInstallPlugin } = await import("./plugin-install.ts");
    const absBun = process.execPath;
    const absCli = fileURLToPath(import.meta.url);
    try {
      const ok = await runInstallPlugin(absBun, absCli);
      if (!ok) process.exitCode = 1;
    } catch (error) {
      console.error(
        `[conch] install-plugin failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    }
    break;
  }
  case "uninstall-plugin": {
    const { runUninstallPlugin } = await import("./plugin-install.ts");
    try {
      const ok = await runUninstallPlugin();
      if (!ok) process.exitCode = 1;
    } catch (error) {
      console.error(
        `[conch] uninstall-plugin failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    }
    break;
  }
  case "uninstall": {
    const { parseUninstallArgs, runUninstall } = await import("./uninstall.ts");
    let selection;
    try {
      selection = parseUninstallArgs(rest);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      break;
    }
    const result = await runUninstall(cfg, selection);
    if (!result.ok) process.exitCode = 1;
    break;
  }
  case "usage-statusline": {
    const { runAccountStatusline } = await import("./claude-account-usage.ts");
    await runAccountStatusline(rest[0], rest[1]);
    break;
  }
  case "hook":
    await runHook(cfg);
    break;
  case "codex-hook":
    await runCodexHook(cfg);
    break;
  case "daemon":
    await (await import("./daemon.ts")).runDaemon(cfg);
    break;
  case "wake": {
    const { findSessionByName, findTranscript, listSessions, sessionLabel } = await import("./sessions.ts");
    // Typed at a terminal by a person, so it opens the mic even in manual mode. Run from inside an agent's session
    // (its Bash tool), it is the agent's wake, as `conch agent wake` is: held in manual mode, and never the chief's mic.
    const { runsInsideAgent } = await import("./team-cli.ts");
    let event = {
      type: "wake" as const,
      sessionId: "",
      label: "",
      announce: "",
      origin: runsInsideAgent(process.env) ? "agent" as const : "user" as const,
    };
    const query = rest.join(" ").trim();
    if (query) {
      const s = await findSessionByName(cfg.claudeDir, query).catch(exitOnLookupError);
      if (!s) {
        const names = (await listSessions(cfg.claudeDir)).map((x) => x.name ?? x.cwd?.split("/").pop() ?? x.sessionId.slice(0, 8));
        console.error(`[conch] no live session matching "${query}". Live: ${names.join(", ") || "none"}`);
        process.exit(1);
      }
      event = {
        ...event,
        sessionId: s.sessionId,
        label: sessionLabel(s, s.cwd),
        pid: s.pid,
        cwd: s.cwd,
        transcriptPath: findTranscript(cfg.claudeDir, s.sessionId),
      } as typeof event & { pid?: number; cwd?: string; transcriptPath?: string };
    }
    const ok = await sendToDaemon(cfg.socketPath, event);
    console.log(ok ? `[conch] wake sent${event.label ? ` -> ${event.label}` : ""}` : "[conch] daemon not running");
    if (!ok) process.exit(1);
    break;
  }
  case "recite": {
    const {
      findSessionByName,
      findTranscript,
      listSessions,
      sessionLabel,
    } = await import("./sessions.ts");
    const { transcriptMark } = await import("./snippet.ts");
    let event = { type: "recite" as const, sessionId: "", label: "", announce: "" };
    const query = rest.join(" ").trim();
    if (query) {
      const s = await findSessionByName(cfg.claudeDir, query).catch(exitOnLookupError);
      if (!s) {
        const names = (await listSessions(cfg.claudeDir)).map((session) =>
          sessionLabel(session, session.cwd)
        );
        console.error(`[conch] no live session matching "${query}". Live: ${names.join(", ") || "none"}`);
        process.exit(1);
      }
      const transcriptPath = findTranscript(cfg.claudeDir, s.sessionId);
      if (!transcriptPath) {
        console.error(`[conch] nothing to recite for "${sessionLabel(s, s.cwd)}" — transcript not found`);
        process.exit(1);
      }
      event = {
        ...event,
        sessionId: s.sessionId,
        label: sessionLabel(s, s.cwd),
        pid: s.pid,
        cwd: s.cwd,
        transcriptPath,
        mark: await transcriptMark(transcriptPath),
      } as typeof event & {
        pid?: number;
        cwd?: string;
        transcriptPath?: string;
        mark?: number;
      };
    }
    const ok = await sendToDaemon(cfg.socketPath, event);
    console.log(ok
      ? `[conch] recite sent${event.label ? ` -> ${event.label}` : ""}`
      : "[conch] daemon not running");
    if (!ok) process.exit(1);
    break;
  }
  case "rename": {
    const [query, ...labelParts] = rest;
    const label = labelParts.join(" ").trim();
    if (!query || !label) {
      console.error("usage: conch rename <session> <label>");
      process.exit(1);
    }
    const {
      findSessionByName,
      renameSessionLabel,
      sessionLabel,
    } = await import("./sessions.ts");
    const session = await findSessionByName(cfg.claudeDir, query).catch(exitOnLookupError);
    if (!session) {
      console.error(`[conch] no live session matching "${query}"`);
      process.exit(1);
    }
    const oldLabel = sessionLabel(session, session.cwd);
    const result = await sendControlMessage(cfg.socketPath, {
      kind: "session-command",
      sessionId: session.sessionId,
      command: "rename",
      label,
    });
    let renamedLabel: string;
    let voiceMigrated = false;
    let providerWarning = "";
    if (!result.ok) {
      if (result.reason !== "daemon-down") {
        const diagnostic = result.diagnostic ? `: ${result.diagnostic}` : "";
        console.error(`[conch] ${result.reason}${diagnostic}`);
        process.exit(1);
      }
      const renamed = renameSessionLabel(session.sessionId, oldLabel, label);
      renamedLabel = renamed.label;
      voiceMigrated = renamed.voiceMigrated;
      const { renameProviderSession } = await import("./provider-rename.ts");
      const provider = await renameProviderSession(cfg, session, renamed.label);
      if (provider.kind === "unroutable") {
        providerWarning = `; Claude Code label not synced (${provider.reason})`;
      }
    } else if (result.response.kind === "session-error") {
      console.error(`[conch] ${result.response.error}`);
      process.exit(1);
    } else if (
      result.response.kind !== "session-ack"
      || result.response.sessionId !== session.sessionId
      || result.response.command !== "rename"
      || result.response.label === undefined
    ) {
      console.error("[conch] ack-unknown: daemon reply did not match the rename request");
      process.exit(1);
    } else {
      renamedLabel = result.response.label;
    }
    console.log(`[conch] ${oldLabel} -> ${renamedLabel} (persisted to ~/.config/conch/labels.json)${
      voiceMigrated ? "; voice pin migrated" : ""
    }${providerWarning}`);
    break;
  }
  case "message": {
    // One session's message into another's prompt (peer-message-send.ts), run from the sending agent's shell.
    // Belongs under `conch agent` once that lands (PR #610); `message` stays as the name both spell.
    const { runMessageCommand } = await import("./peer-message-cli.ts");
    const { forwardToDaemonSocket } = await import("./phone-bridge.ts");
    const { readConversationTail } = await import("./conversation.ts");
    const { assistantTail } = await import("./transcript-tail.ts");
    const { transcriptFormatFor } = await import("./agent-adapter.ts");
    process.exitCode = await runMessageCommand(rest, {
      request: (line, timeoutMs) => forwardToDaemonSocket(cfg.socketPath, line, timeoutMs),
      stdin: () => new Response(Bun.stdin.stream()).text(),
      stdinIsTTY: process.stdin.isTTY === true,
      callerPid: process.ppid,
      readTail: async (path, sessionId) => assistantTail(await readConversationTail(path, sessionId, transcriptFormatFor(path))),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
    break;
  }
  case "model": {
    // B2: the daemon drives the session's own /model picker to this model, for
    // this session only (session-settings.ts); the outcome lands on the session's
    // row. No daemon-down fallback — there is nothing to persist.
    const [query, model, ...extra] = rest;
    if (!query || !model || extra.length > 0) {
      console.error("usage: conch model <session> <model>");
      process.exit(1);
    }
    const { findSessionByName, sessionLabel } = await import("./sessions.ts");
    const session = await findSessionByName(cfg.claudeDir, query).catch(exitOnLookupError);
    if (!session) {
      console.error(`[conch] no live session matching "${query}"`);
      process.exit(1);
    }
    const label = sessionLabel(session, session.cwd);
    const result = await sendControlMessage(cfg.socketPath, {
      kind: "session-command",
      sessionId: session.sessionId,
      command: "set-model",
      model,
    });
    if (!result.ok) {
      const diagnostic = result.diagnostic ? `: ${result.diagnostic}` : "";
      console.error(`[conch] ${result.reason}${diagnostic}`);
      process.exit(1);
    }
    if (result.response.kind === "session-error") {
      console.error(`[conch] ${result.response.error}`);
      process.exit(1);
    }
    if (
      result.response.kind !== "session-ack"
      || result.response.sessionId !== session.sessionId
      || result.response.command !== "set-model"
    ) {
      console.error("[conch] ack-unknown: daemon reply did not match the model request");
      process.exit(1);
    }
    if (!result.response.changed) {
      console.error(`[conch] ${label} has no terminal window conch can drive`);
      process.exit(1);
    }
    console.log(`[conch] switching ${label} to ${model} for this session only (its row shows how it went)`);
    break;
  }
  case "config-toggle": {
    // B3: the daemon edits the agent's own config file for the next session.
    // Mirrors the control message exactly; `--preview` shows the diff and
    // writes nothing.
    const flags = new Set<string>();
    const values: Record<string, string> = {};
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === "--preview") flags.add(arg);
      else if (arg === "--scope" || arg === "--project") values[arg] = rest[++i] ?? "";
      else positional.push(arg);
    }
    const [agent, capability, id, state] = positional;
    const scope = values["--scope"] ?? "user";
    if (
      positional.length !== 4
      || (agent !== "claude" && agent !== "codex")
      || (capability !== "plugin" && capability !== "mcp-server")
      || (state !== "on" && state !== "off")
      || (scope !== "user" && scope !== "project")
    ) {
      console.error(
        "usage: conch config-toggle <claude|codex> <plugin|mcp-server> <id> <on|off> [--scope user|project] [--project <dir>] [--preview]",
      );
      process.exit(1);
    }
    // A preview reads; writing the switch is the Mac app's (settings.ts `MAC_ONLY_REQUESTS`), which the daemon enforces.
    const refused = macOnlyRequest({ kind: "config-toggle", preview: flags.has("--preview") });
    if (refused) {
      console.error(`[conch] ${macOnlyCliRefusal(refused)} --preview still shows the change here.`);
      process.exit(1);
    }
    const result = await sendControlMessage(cfg.socketPath, {
      kind: "config-toggle",
      agent,
      scope,
      ...(scope === "project" ? { projectDir: values["--project"] || process.cwd() } : {}),
      capability,
      id: id!,
      enabled: state === "on",
      ...(flags.has("--preview") ? { preview: true } : {}),
    }, 5_000);
    if (!result.ok) {
      const diagnostic = result.diagnostic ? `: ${result.diagnostic}` : "";
      console.error(`[conch] ${result.reason}${diagnostic}`);
      process.exit(1);
    }
    if (result.response.kind !== "config-toggle") {
      console.error(`[conch] ${result.response.kind === "session-error" ? result.response.error : "ack-unknown"}`);
      process.exit(1);
    }
    const { file, diff, applied, backup } = result.response;
    console.log(diff || `${file} already says so; nothing to change.`);
    console.log(applied
      ? `[conch] written to ${file}${backup ? ` (backup ${backup})` : ""} — applies to the next session`
      : `[conch] preview only; nothing written`);
    break;
  }
  case "config-rollback": {
    const [file, ...extra] = rest;
    if (!file || extra.length > 0) {
      console.error("usage: conch config-rollback <file>");
      process.exit(1);
    }
    // Putting a backup back is the Mac app's (settings.ts `MAC_ONLY_REQUESTS`): an older file can turn an authority
    // setting back on, and the daemon refuses anyone else. What can be done is said first: the exact copy, by hand.
    const { backupsFor } = await import("./config-write.ts");
    const { resolve } = await import("node:path");
    const target = resolve(file);
    const newest = backupsFor(target).at(-1);
    const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
    const app = "Through conch, only its Mac app puts one back: Put back the previous version, shown after it switches a plugin or MCP server.";
    console.error(newest
      ? `[conch] To put back ${target}'s previous version, copy its newest conch backup over it: cp ${quoted(newest)} ${quoted(target)}. ${app}`
      : `[conch] There is no conch backup beside ${target}. ${app}`);
    process.exit(1);
  }
  case "pause":
  case "resume": {
    const ok = await sendToDaemon(cfg.socketPath, { type: command, sessionId: "", label: "", announce: "" });
    const said = command === "pause" ? "manual mode" : "auto mode";
    console.log(ok ? `[conch] ${said}` : "[conch] daemon not running");
    if (!ok) process.exit(1);
    break;
  }
  case "profile": {
    // Where the daemon's CPU goes (daemon-profile.ts): it profiles itself for this long on SIGUSR2 and writes a report.
    const seconds = rest[0] === undefined ? 30 : Number(rest[0]);
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 300) {
      console.error("usage: conch profile [seconds, 1–300; default 30]");
      process.exitCode = 2;
      break;
    }
    const { existsSync, readdirSync, readFileSync, statSync, writeFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const dir = join(dirname(settingsPathFor()), "profiles");
    const pid = existsSync(join(dir, "daemon.pid")) ? Number(readFileSync(join(dir, "daemon.pid"), "utf8").trim()) : Number.NaN;
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      console.error("[conch] no running daemon has said where it is; restart it once with this version");
      process.exitCode = 1;
      break;
    }
    writeFileSync(join(dir, "request"), `${seconds}\n`, { mode: 0o600 });
    const asked = Date.now();
    try { process.kill(pid, "SIGUSR2"); } catch {
      console.error(`[conch] the daemon (pid ${pid}) isn't running`);
      process.exitCode = 1;
      break;
    }
    console.log(`[conch] profiling the daemon (pid ${pid}) for ${seconds} s…`);
    const deadline = asked + (seconds + 30) * 1000;
    let report: string | undefined;
    while (!report && Date.now() < deadline) {
      await Bun.sleep(1000);
      report = readdirSync(dir).filter((name) => name.startsWith("daemon-") && name.endsWith(".md"))
        .map((name) => join(dir, name)).find((path) => statSync(path).mtimeMs >= asked + seconds * 1000 - 2000);
    }
    if (!report) {
      console.error("[conch] no report came back; check the daemon's log");
      process.exitCode = 1;
      break;
    }
    console.log(report);
    break;
  }
  case "logins": {
    // The logins inventory (login-inventory.ts), from the daemon, which reads it and keeps it a few minutes.
    const unknown = rest.filter((arg) => arg !== "--refresh" && arg !== "--json");
    if (unknown.length) {
      console.error("usage: conch logins [--refresh] [--json]");
      process.exitCode = 2;
      break;
    }
    const result = await sendControlMessage(cfg.socketPath, { kind: "login-inventory", action: rest.includes("--refresh") ? "refresh" : "list" }, 60_000);
    if (!result.ok) {
      console.error(result.reason === "daemon-down" ? "[conch] daemon not running" : `[conch] the daemon didn't answer${result.diagnostic ? ` (${result.diagnostic})` : ""}`);
      process.exitCode = 1;
      break;
    }
    if (result.response.kind !== "login-inventory") {
      const said = "error" in result.response && typeof result.response.error === "string" ? result.response.error : result.response.kind;
      console.error(`[conch] ${said} — the daemon may need updating`);
      process.exitCode = 1;
      break;
    }
    if (rest.includes("--json")) console.log(JSON.stringify(result.response, null, 2));
    else {
      const { formatLoginTable } = await import("./login-inventory.ts");
      for (const line of formatLoginTable(result.response)) console.log(line);
    }
    break;
  }
  case "skills": {
    // The skills library (skills-library.ts), from the daemon: every account's skills, or a search of the public indexes.
    const discover = rest[0] === "discover";
    const words = (discover ? rest.slice(1) : rest).filter((arg) => arg !== "--json");
    if (!discover && words.length) {
      console.error("usage: conch skills [--json] | conch skills discover [words…] [--json]");
      process.exitCode = 2;
      break;
    }
    const { collectSkillsPages, formatDiscoverTable, formatInstalledTable } = await import("./skills-library.ts");
    const pages = await collectSkillsPages((offset) => sendControlMessage(cfg.socketPath, {
      kind: "skills-library", action: discover ? "discover" : "installed",
      ...(discover && words.length ? { query: words.join(" ") } : {}), ...(offset ? { offset } : {}),
    }, 60_000), discover ? 1 : 20);
    if ("error" in pages) {
      console.error(`[conch] ${pages.error}`);
      process.exitCode = 1;
      break;
    }
    if (rest.includes("--json")) console.log(JSON.stringify(pages.replies, null, 2));
    else for (const line of discover ? formatDiscoverTable(pages.replies) : formatInstalledTable(pages.replies)) console.log(line);
    break;
  }
  case "browser": {
    const { runBrowserCli } = await import("./browser-workbench.ts");
    const { code, lines } = await runBrowserCli(rest, cfg.socketPath);
    for (const line of lines) (code === 0 ? console.log : console.error)(line);
    if (code) process.exitCode = code;
    break;
  }
  case "sessions": {
    const { listSessions, sessionLabel } = await import("./sessions.ts");
    const { staleToolsByRow } = await import("./mcp-sessions.ts");
    const { MCP_SESSIONS_FILE } = await import("./mcp.ts");
    // The daemon marks a session whose conch MCP server can't get its current tools (mcp-servers.ts), or never started
    // (mcp-repair.ts: then it has none, and every name would say nothing).
    const stale = staleToolsByRow(await Bun.file(MCP_SESSIONS_FILE).text().catch(() => null));
    for (const s of await listSessions(cfg.claudeDir)) {
      const tools = stale.get(s.sessionId);
      const note = !tools ? ""
        : tools.basis === "failed" ? `  conch's tools didn't load: ${typeof tools.why === "string" ? tools.why : "its conch MCP server failed to start"}; type /reload-plugins in it, or restart it`
        : `  tools out of date (missing ${tools.missing.join(", ")}): restart it`;
      console.log(`${sessionLabel(s, s.cwd).padEnd(30)} ${s.cwd ?? ""}  pid=${s.pid}${note}`);
    }
    break;
  }
  case "resumable": {
    const { readResumableSessions } = await import("./resumable.ts");
    const query = rest.join(" ").trim();
    const sessions = readResumableSessions({
      ...(query ? { query } : {}),
      ...(process.env.CONCH_CONFIG_DIR === undefined
        ? {}
        : { configDir: process.env.CONCH_CONFIG_DIR }),
      ...(process.env.CLAUDE_CONFIG_DIR === undefined
        ? {}
        : { claudeHome: cfg.claudeDir }),
    });
    for (const session of sessions) {
      console.log(
        `${session.backend.padEnd(6)}  ${new Date(session.updatedAt).toISOString()}`
        + `  ${session.label.padEnd(40)}  ${session.cwd}  ${session.sessionId}`,
      );
    }
    break;
  }
  case "setup": {
    const { parseSetupArgs, runSetup } = await import("./install.ts");
    let selection;
    try {
      selection = parseSetupArgs(rest);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      break;
    }
    await runSetup(cfg, {
      ...selection,
      absBun: process.execPath,
      absCli: fileURLToPath(import.meta.url),
    });
    break;
  }
  case "install": {
    const { runCodexInstall, runInstall } = await import("./install.ts");
    if (rest.includes("--codex")) {
      await runCodexInstall();
    } else {
      await runInstall(cfg);
    }
    break;
  }
  case "service": {
    const { runService } = await import("./install.ts");
    await runService(cfg, rest[0] === "off" ? "off" : "install");
    break;
  }
  case "mcp-usage": {
    // Every MCP tool call, one line each, as `conch mcp` logged it (mcp-usage.ts): which tools agents use, how they fail.
    const { runMcpUsageCli } = await import("./mcp-usage.ts");
    const { code, lines } = runMcpUsageCli(rest);
    for (const line of lines) (code === 0 ? console.log : console.error)(line);
    if (code) process.exitCode = code;
    break;
  }
  case "evals": {
    // conch's own efficiency evals (evals.ts): agent context, compute, latency, against the checked-in baseline.
    const { runEvalsCli } = await import("./evals.ts");
    process.exitCode = await runEvalsCli(rest);
    break;
  }
  case "resources": {
    // The resource ledger (resource-ledger.ts): what sessions started that is still running, and Tyler's word on it.
    const { runResourcesCli } = await import("./resources-cli.ts");
    process.exitCode = await runResourcesCli(rest, cfg.socketPath);
    break;
  }
  case "team":
  case "teams": {
    // Teams (teams.ts, team-desk.ts): start one on a task, pass it another, ask conch for a member. From Tyler's Terminal
    // or from an agent's shell, which the daemon walks up to its session.
    const { runTeamCommand, runsInsideAgent } = await import("./team-cli.ts");
    const { forwardToDaemonSocket } = await import("./phone-bridge.ts");
    const { teamsConfigDir } = await import("./team-desk.ts");
    process.exitCode = await runTeamCommand(rest, {
      request: (line, timeoutMs) => forwardToDaemonSocket(cfg.socketPath, line, timeoutMs),
      callerPid: process.ppid,
      fromAgent: runsInsideAgent(process.env),
      cwd: process.cwd(),
      configDir: teamsConfigDir(),
      stdin: () => Bun.stdin.text(),
      stdinIsTTY: process.stdin.isTTY === true,
      readFile: (path) => Bun.file(path).text(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
    break;
  }
  case "failures": {
    // Failure tickets (failure-tickets.ts): the daemon's store, read only. `--from-logs` groups the records themselves.
    const { runFailuresCli } = await import("./failure-tickets.ts");
    process.exitCode = runFailuresCli(rest);
    break;
  }
  case "dictations": {
    // The dictations handed back to the apps lately, newest first, in full: a recording whose words never reached a
    // draft can be read back here (`recent-dictations.jsonl`, status.ts).
    const { recentDictations, DICTATIONS_FILE } = await import("./status.ts");
    const recent = recentDictations().reverse().slice(0, Math.max(1, Number(rest[0]) || 5));
    if (!recent.length) {
      console.log(`no recent dictations (${DICTATIONS_FILE})`);
      break;
    }
    for (const entry of recent) {
      console.log(`— ${new Date(entry.at).toLocaleString()} · session ${entry.sessionId} · ${entry.text.length} chars\n${entry.text}\n`);
    }
    break;
  }
  case "shot": {
    // Photograph conch. Two modes, and which one you want depends on the question:
    //
    //   conch shot <path>                     the app draws one of its own windows
    //   conch shot <path> --window pill       ... a named one: the floating pill, or the dashboard
    //   conch shot <path> --screen            the whole display, as an eye would see it
    //
    // `--screen` is the honest mode for anything TRANSLUCENT. Glass is mostly
    // blur, and blur only exists where the window server
    // composites it over what is behind; an offscreen draw of that same window
    // comes back part-transparent (measured: mean alpha 217 of 255), so its
    // colours are premultiplied over black rather than over the desktop. It also
    // carries the context that makes a bad crop obvious — which window is on top,
    // whether a field has focus, whether the thing being measured is even conch.
    // Most of one session's wrong measurements came from cropping blind instead.
    //
    // `--window` is for when the window is occluded or offscreen, where a screen
    // grab cannot reach it, or when the question did not need a picture of the
    // rest of Tyler's desk pulled into an agent's context.
    //
    // Both write <path>.json beside the picture: every conch window's LIVE frame,
    // which window is which, where each one lands inside a full-screen shot
    // (pixels, y from the top), which window holds the keyboard, and which
    // appearance each one is painting. Read a crop out of that, never out of a
    // rect remembered from earlier in a run — three measurements in one session
    // were invalidated by aiming at where a window used to be.
    const targets = ["key", "pill", "dashboard", "geometry"];
    const usage = `usage: conch shot [/tmp/<name>.png] [--window ${targets.join("|")}] [--screen]`;
    const at = rest.indexOf("--window");
    const wanted = at === -1 ? "" : rest[at + 1] ?? "";
    const screen = rest.includes("--screen");
    const positional = rest.filter((arg, index) => !arg.startsWith("--") && !(at !== -1 && index === at + 1));
    const target = positional[0] ?? `/tmp/conch-shot-${Date.now()}.png`;
    if (at !== -1 && !targets.includes(wanted)) {
      console.error(`${usage}\n  --window takes one of: ${targets.join(", ")}`);
      process.exitCode = 1;
      break;
    }
    // The APP's allowlist is /tmp and .png and stays exactly that: its request file
    // is world-writable, so it must never become "write a PNG anywhere". `--screen`
    // is this process, running as the person who asked, writing where they said —
    // a different trust boundary, not a loosened one.
    if (!target.endsWith(".png") || (!screen && !target.startsWith("/tmp/"))) {
      console.error(usage);
      process.exitCode = 1;
      break;
    }
    const { unlinkSync: removeFile, existsSync: fileExists, copyFileSync: copyFile } = await import("node:fs");
    // A sidecar left behind by an earlier run is worse than none at all: it reads
    // as live geometry and is not.
    for (const stale of [target, `${target}.json`, `${target}.error`]) {
      try { removeFile(stale); } catch {}
    }
    // One line is what every caller wrote before named windows existed, and still
    // means what it meant then: the key window, panels excluded.
    const selector = screen ? "geometry" : wanted;
    // The APP writes the sidecar, and the app may only write into /tmp. A screen shot
    // may be saved wherever the caller asked, so the geometry is fetched under /tmp and
    // copied next to the picture afterwards. Without this the sidecar silently never
    // appeared for any output folder outside /tmp — which is every folder a shoot
    // script would use.
    const ask = screen ? `/tmp/conch-shot-geometry-${Date.now()}.png` : target;
    // `CONCH_SHOT_REQUEST`: a second copy of the app, run against a sandboxed daemon, answers its own (DebugSnapshot.swift).
    const requestFile = process.env.CONCH_SHOT_REQUEST?.startsWith("/tmp/") ? process.env.CONCH_SHOT_REQUEST : "/tmp/conch-shot.request";
    await Bun.write(requestFile, selector ? `${ask}\n${selector}` : ask);
    if (screen) {
      // -D 1 is the main display: one file, always, rather than one per screen. The
      // sidecar's isOnMainDisplay says when the window you care about is elsewhere.
      await Bun.spawn(["screencapture", "-x", "-D", "1", target]).exited;
    }
    // Geometry alone means no picture from the app — wait for the sidecar instead.
    const expected = selector === "geometry" ? `${ask}.json` : ask;
    // The app services the request on its state poll, which runs every 250ms.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (fileExists(expected)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!fileExists(expected)) {
      try { removeFile(requestFile); } catch {}
      // The app reports which step failed rather than leaving the caller to
      // guess after a five-second wait.
      const reason = fileExists(`${ask}.error`)
        ? await Bun.file(`${ask}.error`).text()
        : "is the conch Mac app running?";
      // The screen shot itself is real even when the app never answered; only the
      // geometry is missing, and saying so beats throwing the picture away.
      if (screen && fileExists(target)) {
        console.error(`warning: no geometry sidecar — ${reason.trim()}`);
        console.log(target);
        break;
      }
      console.error(`no snapshot — ${reason.trim()}`);
      process.exitCode = 1;
      break;
    }
    // Fetched under /tmp because that is all the app may write; it belongs beside the
    // picture, which is where anyone reading a shot looks for it.
    if (screen) copyFile(`${ask}.json`, `${target}.json`);
    console.log(target);
    break;
  }
  case "parity": {
    // A debugging command (src/parity.ts): run only when asked, and it only reads — the daemon's terminal read, the
    // published state, and the Mac app's own picture of its window unless --no-app.
    const { defaultParityDeps, PARITY_HELP, parseParityArgs, runParity, sessionsFilePath } = await import("./parity.ts");
    if (rest.includes("--help") || rest.includes("-h")) {
      console.log(PARITY_HELP);
      break;
    }
    const options = parseParityArgs(rest);
    if ("error" in options) {
      console.error(options.error);
      process.exitCode = 2;
      break;
    }
    const result = await runParity(options, defaultParityDeps({ socketPath: cfg.socketPath, sessionsPath: sessionsFilePath() }));
    for (const note of result.notes) console.error(note);
    for (const line of result.out) console.log(line);
    process.exitCode = result.exitCode;
    break;
  }
  case "start": {
    // Launched directly, like help-session: the person is at this Terminal,
    // so an agent's own trust prompt is theirs to answer.
    const { placeHeldResume, sessionFolder, startRequestFromArgv, startTerminalSession, startBackgroundSession, startUsage } = await import("./session-lifecycle.ts");
    await routeDirectStartBrowsers();
    const { adapterFor, agentAdapters } = await import("./agent-adapter.ts");
    if (rest.includes("--help") || rest.includes("-h")) {
      console.log(agentAdapters().map(startUsage).join("\n\n"));
      break;
    }
    let request;
    try {
      request = startRequestFromArgv(rest);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    // The chief of staff's folder and conversation are its own (chief-inbox.ts): what is typed there is filed as the
    // user's words, so nothing else is started there, from here or from an agent's start. `conch chief` starts it.
    {
      const { chiefStartRefusal } = await import("./chief-inbox.ts");
      const { chiefSessionDir, readChiefHint } = await import("./chief-session.ts");
      const chiefId = readChiefHint();
      const refused = chiefStartRefusal({ cwd: sessionFolder(request), ...(request.resumeSessionId ? { resumeSessionId: request.resumeSessionId } : {}) },
        chiefId ? { sessionId: chiefId, since: 0 } : undefined, chiefSessionDir());
      if (refused) {
        console.error(`[conch] not started: ${refused}. conch chief starts the chief of staff.`);
        process.exit(1);
      }
    }
    const adapter = adapterFor(request.backend);
    if (request.backend === "claude") {
      // The new tab's login shell never had this process's CLAUDE_CONFIG_DIR (an agent's own profile, when an agent runs
      // this), so a start names its profile instead: the account holding a resumed conversation (resume-account.ts), and
      // conch's accounts read as a fresh shell would, with Default the real ~/.claude, as the daemon reads them.
      const callerConfigDir = process.env.CLAUDE_CONFIG_DIR;
      delete process.env.CLAUDE_CONFIG_DIR;
      const { defaultResumeLookup, resumeAccountFor } = await import("./resume-account.ts");
      const lookup = defaultResumeLookup(callerConfigDir);
      const resolved = resumeAccountFor(request, lookup);
      if (!resolved.ok) {
        console.error(`[conch] not started: ${resolved.error}`);
        process.exit(1);
      }
      request = resolved.request;
      if (resolved.said) console.log(`[conch] ${resolved.said}`);
      // As the daemon launches: never in a retired profile, and a conversation it holds brought across first.
      const { launchOffRetiredProfiles } = await import("./retired-profile.ts");
      const moved = await launchOffRetiredProfiles(request, lookup.accounts);
      request = moved.request;
      for (const line of moved.said) console.log(`[conch] ${line}`);
    }
    let started: { tty?: string } | { backgroundId: string };
    try {
      // A conversation a server already holds is joined there in Terminal and refused in the background, as the daemon
      // does when it starts one.
      const placed = await placeHeldResume(request);
      if (placed.joined) console.log(`[conch] ${adapter.displayName}'s app-server (pid ${placed.joined}) already holds this conversation; the window joins it there`);
      request = placed.request;
      // The persisted default; the request's own toggle, when given, wins.
      started = await (request.host === "background" ? startBackgroundSession : startTerminalSession)({ bypassPermissions: cfg.bypassPermissions, ...request });
    } catch (error) {
      // A refused flag pair, a missing binary, a folder that is not there: one
      // line, the way the parse errors above print, rather than a stack trace.
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    // The sign-in by its name, as the Mac's rows say it (`--sign-in`): never anything of its token.
    const { readSessionSignInsQuietly } = await import("./claude-session-sign-ins.ts");
    const signIn = request.claudeSignInId ? readSessionSignInsQuietly()?.find((one) => one.id === request.claudeSignInId)?.label : undefined;
    const where = `${request.cwd ?? "~"}${signIn ? `, signed in as "${signIn}"` : ""}`;
    if ("backgroundId" in started) {
      console.log(`[conch] started ${adapter.displayName} in the background (${started.backgroundId}), in ${where}`);
      break;
    }
    if (!started.tty) {
      console.log(`[conch] asked Terminal to open ${adapter.displayName}, in ${where}; conch couldn't read which tab, so check that it started`);
      break;
    }
    // "Opened" only once the agent is up: Terminal taking the command is not the agent starting (agent-alive.ts).
    const { confirmAgentStarted, terminalTabWatch } = await import("./agent-alive.ts");
    const up = await confirmAgentStarted(terminalTabWatch(started.tty, adapter.executable));
    if (!up.ok) {
      console.error(`[conch] ${adapter.displayName} ${up.why}, in Terminal (${started.tty}), in ${where}${up.lastWords ? `. Its tab shows:\n${up.lastWords}` : ""}`);
      process.exit(1);
    }
    console.log(`[conch] opened ${adapter.displayName} in Terminal (${started.tty}), running, in ${where}`);
    break;
  }
  case "browse": {
    // What `open` and $BROWSER call in the sessions conch starts (browser-open.ts). Its parent is the shim, under the
    // agent the daemon finds the session by. A successful open says only a tab it reclaimed; a failure exits nonzero,
    // and the shim opens the link in the default browser.
    const { browseRequest, requestBrowserOpen } = await import("./browser-open.ts");
    const request = browseRequest(rest, process.ppid);
    if ("error" in request) {
      console.error(request.error);
      process.exit(2);
    }
    const opened = await requestBrowserOpen(cfg.socketPath, request);
    if (!opened.ok) {
      console.error(`[conch] ${opened.error}`);
      process.exit(1);
    }
    if (opened.reclaimed) console.log(`[conch] closed idle tab ${opened.reclaimed}`);
    break;
  }
  case "help-session": {
    if (rest.length > 0) {
      console.error("usage: conch help-session");
      process.exit(1);
    }
    const { startHelpSession } = await import("./session-lifecycle.ts");
    await routeDirectStartBrowsers();
    const { HELP_SESSION_LABEL } = await import("./help-session.ts");
    const cwd = await startHelpSession({ bypassPermissions: cfg.bypassPermissions });
    console.log(`[conch] opened "${HELP_SESSION_LABEL}" in Terminal, in ${cwd}`);
    break;
  }
  case "chief": {
    if (rest[0] === "notes") {
      const { runChiefNotesCommand } = await import("./chief-notes-cli.ts");
      const code = await runChiefNotesCommand(rest.slice(1), {
        env: process.env, out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text),
        verifiedItems: async () => {
          const { existsSync, readFileSync, realpathSync } = await import("node:fs");
          const { ChiefCapture, InboxFile, chiefInboxPath } = await import("./chief-inbox.ts");
          const { chiefSessionDir } = await import("./chief-session.ts");
          const { claudeTranscriptGuess, readContinuedIn } = await import("./claude-title.ts");
          const dir = chiefSessionDir();
          let canonical = dir;
          try { canonical = realpathSync(dir); } catch {}
          const file = new InboxFile(chiefInboxPath(), {
            read: (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } },
            write: () => {}, log: () => {},
          });
          const capture = new ChiefCapture({ file, live: () => null, chiefDir: dir,
            chiefTranscript: (id) => [dir, canonical].map((folder) => claudeTranscriptGuess(cfg.claudeDir, folder, id))
              .find((path) => path !== undefined && existsSync(path)),
            continuedIn: readContinuedIn, hint: () => {}, log: () => {},
          });
          await capture.verify();
          return new Map(capture.readable().items.filter((item) => !item.unconfirmed).map((item) => [item.id, item.text]));
        },
      });
      if (code !== 0) process.exit(code);
      break;
    }
    if (rest.length > 0) {
      console.error("usage: conch chief");
      process.exit(1);
    }
    // Through the daemon, unlike help-session: the chief of staff is the session the daemon saw start (chief-session.ts).
    // Its folder is conch's own, so the trust question is answered here.
    const result = await sendControlMessage(cfg.socketPath, { kind: "session-start", backend: "claude", chief: true, trustFolder: true }, 45_000);
    if (!result.ok) {
      console.error(result.reason === "daemon-down"
        ? "[conch] conch's daemon isn't running, and it is what starts the chief of staff"
        : `[conch] the daemon didn't answer in time${result.diagnostic ? ` (${result.diagnostic})` : ""}; conch sessions shows whether it started`);
      process.exit(1);
    }
    if (result.response.kind !== "session-started" || !result.response.sessionId) {
      console.error(`[conch] ${"error" in result.response && result.response.error ? result.response.error : "the chief of staff didn't start"}`);
      process.exit(1);
    }
    console.log(`[conch] the chief of staff is running: ${result.response.sessionId}`);
    break;
  }
  case "doctor":
    await (await import("./install.ts")).runDoctor(cfg);
    break;
  case "listen": {
    const { probeServer } = await import("./transcribe.ts");
    const { listenOnce } = await import("./listen.ts");
    await probeServer(cfg, 1500); // a running daemon's warm server enables live partials
    console.error("[conch] listening... (speak, then pause)");
    const { text, error, diagnosticId, diagnosticIds } = await listenOnce(cfg, {
      onPartial: (t) => process.stderr.write(`\r\x1b[K[conch] ▸ ${t}`),
    });
    process.stderr.write("\r\x1b[K");
    if (error) {
      emitRecorderTraces(diagnosticIds ?? [diagnosticId], { intent: "cli-error", bufferCountAfterReduction: 0 });
      console.error(`[conch] ${error}`);
      process.exit(1);
    }
    emitRecorderTraces(diagnosticIds ?? [diagnosticId], { intent: "cli-output", bufferCountAfterReduction: 0 });
    console.log(text);
    break;
  }
  case "speak":
    if (!(await sendToDaemon(cfg.socketPath, { type: "speak", sessionId: "", label: "", announce: rest.join(" ") }))) {
      await probeTtsServer(cfg, 1500);
      await speak(cfg, rest.join(" "));
    }
    break;
  case "voice": {
    const [session, voice] = rest;
    if (!session) {
      console.error("usage: conch voice <session> [kokoro-voice]   (no voice = show current)");
      process.exit(1);
    }
    if (!voice) {
      console.log(`${session} -> ${voiceFor(cfg, session)}`);
      break;
    }
    setVoiceOverride(session, voice);
    console.log(`[conch] ${session} -> ${voice} (persisted to ~/.config/conch/voices.json)`);
    if (!(await sendToDaemon(cfg.socketPath, {
      type: "speak",
      sessionId: "",
      label: session,
      announce: `${session} now sounds like this.`,
    })) && (await probeTtsServer(cfg, 1500))) {
      await speak(cfg, `${session} now sounds like this.`, session);
    }
    break;
  }
  case "set": {
    const [key, raw, ...extra] = rest;
    if (key === undefined || raw === undefined || extra.length) {
      console.error("usage: conch set <key> <value>");
      process.exit(1);
    }
    if (isMacOnlySetting(key)) {
      console.error(`[conch] ${macOnlySettingRefusal(key, { settingsPath })}`);
      process.exit(1);
    }
    const parsed = parseSetting(key, raw);
    if (!parsed.ok) {
      console.error(`[conch] ${parsed.err}`);
      process.exit(1);
    }
    try {
      writeSetting(settingsPath, parsed.value.descriptor.key, parsed.value.value);
    } catch (error) {
      console.error(`[conch] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    const fresh = freshResolution(parsed.value.descriptor); // re-read the just-renamed file; never report a stale merge
    const result = await sendControlMessage(cfg.socketPath, {
      kind: "set-config",
      key: parsed.value.descriptor.key,
      value: parsed.value.value,
    });
    await printMutation(parsed.value.descriptor, "set", fresh, result, parsed.value.value);
    break;
  }
  case "pair": {
    // One command: turn the bridge on, open a two-minute window, print a code
    // a person can actually type on a phone. The 32-char token is never typed.
    const { PHONE_BRIDGE_DEFAULT_PORT } = await import("./phone-bridge.ts");
    const { networkInterfaces } = await import("node:os");
    const parsed = parseSetting("phone", "true");
    if (!parsed.ok) {
      console.error(`[conch] ${parsed.err}`);
      process.exit(1);
    }
    writeSetting(settingsPath, parsed.value.descriptor.key, parsed.value.value);
    await sendControlMessage(cfg.socketPath, {
      kind: "set-config",
      key: parsed.value.descriptor.key,
      value: parsed.value.value,
    });
    const opened = await sendControlMessage(
      cfg.socketPath,
      { kind: "open-pairing" } as never,
    );
    const window = opened.ok
      ? (opened.response as unknown as {
        code?: string;
        port?: number;
        lan?: boolean;
        relay?: import("./phone-relay.ts").RelayPairing;
      })
      : null;
    if (!window?.code) {
      console.error("[conch] couldn't open a pairing window — is the daemon running?");
      console.error("        start it with `conch service install`, then try again.");
      process.exit(1);
    }
    const port = window.port ?? cfg.phonePort ?? PHONE_BRIDGE_DEFAULT_PORT;
    const lan = Object.values(networkInterfaces())
      .flat()
      .filter((iface) => iface && iface.family === "IPv4" && !iface.internal)
      .map((iface) => iface!.address);
    // The typed host and code only mean something while the plaintext LAN
    // bridge is listening. Printing them next to a closed port is how you
    // spend ten minutes retyping a code at a Mac that was never going to
    // answer, so say what is actually open instead.
    const lanClosed = window.lan === false;
    console.log("");
    if (lanClosed) {
      console.log("  Wi-Fi pairing is closed: `phone-lan` is keeping the plaintext");
      console.log("  LAN bridge shut. To pair over Wi-Fi, run:");
      console.log("");
      console.log("    conch set phone-lan on");
      console.log("");
      console.log("  Then run `conch pair` again.");
    } else {
      console.log("  Open conch on your iPhone and enter:");
      console.log("");
      for (const address of lan) console.log(`    Host   ${address}:${port}`);
      if (!lan.length) console.log("    Host   (no Wi-Fi address found — is Wi-Fi on?)");
      console.log(`    Code   ${window.code}`);
      console.log("");
      console.log("  The code works once, for two minutes. Run `conch pair` again");
      console.log("  for a fresh one.");
    }
    if (window.relay) {
      const { relayPairingCode } = await import("./phone-relay.ts");
      const qrcode = await import("qrcode-terminal");
      const relayCode = relayPairingCode(window.relay);
      console.log("");
      console.log("  From anywhere (cellular or any Wi-Fi), scan this in conch:");
      console.log("");
      qrcode.generate(relayCode, { small: true }, (qr) => console.log(qr));
      console.log(`    Relay code   ${relayCode}`);
      console.log("");
      console.log("  The relay pairing is long-lived and selects relay only; the app");
      console.log("  will not silently fall back to the LAN transport.");
    } else {
      console.log("");
      if (lanClosed) {
        console.log("  No phone transport is live: the LAN bridge is closed and no");
        console.log("  relay is configured, so nothing can reach this Mac.");
        console.log("");
      }
      console.log("  Internet relay is not configured. After deploying relay/, run:");
      console.log("    conch set phone-relay-url https://<worker>.workers.dev");
      console.log("    conch pair");
    }
    console.log("");
    console.log("  Turn every phone transport off: conch set phone false");
    console.log("");
    break;
  }
  case "get": {
    const [key, ...extra] = rest;
    if (key === undefined || extra.length) {
      console.error("usage: conch get <key>");
      process.exit(1);
    }
    const found = getSettingDescriptor(key);
    if (!found.ok) {
      console.error(`[conch] ${found.err}`);
      process.exit(1);
    }
    const remote = await readDaemonSnapshot();
    if (remote === "ack-unknown") {
      console.error("[conch] ack-unknown — daemon reply could not be verified");
      process.exit(1);
    }
    if (remote === "daemon-down") console.log("[conch] daemon-down — showing local settings resolution");
    const snapshot = remote === "daemon-down" ? localSnapshot() : remote;
    printSetting(found.value, snapshot[found.value.key]);
    break;
  }
  case "unset": {
    const [key, ...extra] = rest;
    if (key === undefined || extra.length) {
      console.error("usage: conch unset <key>");
      process.exit(1);
    }
    if (isMacOnlySetting(key)) {
      console.error(`[conch] ${macOnlySettingRefusal(key, { settingsPath })}`);
      process.exit(1);
    }
    const found = getSettingDescriptor(key);
    if (!found.ok) {
      console.error(`[conch] ${found.err}`);
      process.exit(1);
    }
    try {
      unsetSetting(settingsPath, found.value.key);
    } catch (error) {
      console.error(`[conch] ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    const fresh = freshResolution(found.value); // file layer is gone; resolve env -> default now
    const result = await sendControlMessage(cfg.socketPath, { kind: "unset-config", key: found.value.key });
    await printMutation(found.value, "unset", fresh, result);
    break;
  }
  case "settings": {
    if (rest.length) {
      console.error("usage: conch settings");
      process.exit(1);
    }
    const remote = await readDaemonSnapshot();
    if (remote === "ack-unknown") {
      console.error("[conch] ack-unknown — daemon reply could not be verified");
      process.exit(1);
    }
    if (remote === "daemon-down") console.log("[conch] daemon-down — showing local settings resolution");
    const snapshot = remote === "daemon-down" ? localSnapshot() : remote;
    for (const descriptor of SETTING_DESCRIPTORS) {
      printSetting(descriptor, snapshot[descriptor.key]);
      if (descriptor.key === "hold-submit-delay") {
        const advisory = holdSubmitTimingAdvisory(snapshot);
        if (advisory) console.log(advisory);
      }
    }
    break;
  }
  case "voices": {
    if (rest[0] === "setup") {
      const ready = await setUpVoicesNow({
        engine: cfg.ttsEngine,
        explicitPython: cfg.ttsWorkerPython,
        model: cfg.ttsModel,
        voices: cfg.ttsVoices,
        speed: cfg.ttsSpeed,
        print: (line) => console.log(line),
      });
      if (!ready) process.exitCode = 1;
      break;
    }
    let localUp: boolean | undefined;
    for (const v of cfg.ttsVoices) {
      console.log(v);
      const text = `Hi, I'm ${v.replace(/^[a-z]+_/, "")}. A session could sound like this.`;
      const handedOff = await sendToDaemon(cfg.socketPath, {
        type: "speak",
        sessionId: "",
        label: "",
        announce: text,
        voice: v,
      });
      if (!handedOff) {
        localUp ??= await probeTtsServer(cfg, 1500);
        if (!localUp) {
          console.error("[conch] TTS backend not up (start the daemon; server mode also checks CONCH_TTS_PORT) — nothing to audition");
          process.exit(1);
        }
        await speak({ ...cfg, ttsVoices: [v] }, text);
      }
    }
    break;
  }
  case "dashboard":
  case "dash":
    await runDashboard();
    break;
  case "help":
  case "--help":
  case "-h":
    console.log(HELP);
    break;
  default:
    if (command === undefined) {
      await runDashboard();
      break;
    }
    console.log(HELP);
    process.exit(1);
}
