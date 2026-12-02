import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { startedByFromEnv } from "./daemon-identity.ts";
import { readProcessIdentity, type ProcessIdentityProbe } from "./process-identity.ts";

/**
 * Whether a process talking to the daemon is conch's own Mac app (2026-12-02 security review). Only the app speaks for
 * the user in a team request (team-desk.ts `origin`): "no session above it" is no proof, since an agent's shell can
 * detach a process from its session in one line (a subshell, nohup, at, launchctl, osascript). So the app is known by
 * what it is, never by what it isn't.
 *
 * The app this daemon runs for is the bundle it was handed (`CONCH_APP_BUNDLE`, which DaemonHost.swift sets), else the
 * one its own executable is inside (the bundled `Contents/Helpers/conch-daemon`). A daemon with neither (a checkout's,
 * run from a terminal or by launchd) has no app, and no process is it.
 */
export interface ConchApp {
  /** The app's main binary, canonical. */
  executable: string;
  /** The process that started this daemon, when that was the app (`CONCH_STARTED_BY=app`). */
  parent?: number;
}

/** Said when even the Mac app cannot prove itself to this daemon. */
export const APP_UNAVAILABLE = "this conch daemon wasn't started by conch's Mac app, so it can't tell the app from other programs: quit it and open conch.app";

/** A refusal for an app-only action, or none when the connection is from the app. */
export function appOnlyRefusal(
  peer: number | null,
  app: ConchApp | undefined,
  otherwise: string,
  isApp: (pid: number, app: ConchApp) => boolean = isConchApp,
): string | undefined {
  if (!app) return APP_UNAVAILABLE;
  return peer !== null && isApp(peer, app) ? undefined : otherwise;
}

/** The app this daemon runs for, or none. */
export function conchAppOf(env: Readonly<Record<string, string | undefined>> = process.env, execPath = process.execPath, parent = process.ppid): ConchApp | undefined {
  const bundle = env.CONCH_APP_BUNDLE?.trim() || /^(\/.*\.app)\/Contents\/Helpers\/[^/]+$/.exec(execPath)?.[1];
  if (!bundle) return undefined;
  // Its main binary, as its Info.plist names it (an XML plist, as the build writes it); conch-mac when it can't be read.
  let name = "conch-mac";
  try {
    const named = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(join(bundle, "Contents", "Info.plist"), "utf8"))?.[1]?.trim();
    if (named && !named.includes("/")) name = named;
  } catch { /* the default name */ }
  let executable: string;
  try { executable = realpathSync(join(bundle, "Contents", "MacOS", name)); } catch { return undefined; }
  return { executable, ...(startedByFromEnv(env) === "app" && parent > 1 ? { parent } : {}) };
}

/** Whether `pid` is the app: the daemon's own parent when the app started it, or a process running the app's main binary. */
export function isConchApp(pid: number, app: ConchApp | undefined, identify: ProcessIdentityProbe = readProcessIdentity): boolean {
  if (!app || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (app.parent !== undefined && pid === app.parent) return true;
  const executable = identify(pid)?.executable;
  if (!executable) return false;
  try { return realpathSync(executable) === app.executable; } catch { return false; }
}
