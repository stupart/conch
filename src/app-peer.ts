import { readFileSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { startedByFromEnv } from "./daemon-identity.ts";
import { INSTALLED_APP_PATH } from "./installed-app.ts";
import { readProcessIdentity, type ProcessIdentityProbe } from "./process-identity.ts";

/**
 * Whether a process talking to the daemon is conch's own Mac app (2026-12-02 security review). Only the app speaks for
 * the user in a team request (team-desk.ts `origin`): "no session above it" is no proof, since an agent's shell can
 * detach a process from its session in one line (a subshell, nohup, at, launchctl, osascript). So the app is known by
 * what it is, never by what it isn't.
 *
 * The app this daemon runs for is the bundle it was handed (`CONCH_APP_BUNDLE`, which DaemonHost.swift sets), else the
 * one its own executable is inside. A terminal or launchd daemon may also recognize the installed app when its build
 * declares the checkout source and that source is this daemon's own checkout (DaemonHost.swift `checkoutDaemon`).
 */
export interface ConchApp {
  /** The app's main binary, canonical. */
  executable: string;
  /** The process that started this daemon, when that was the app (`CONCH_STARTED_BY=app`). */
  parent?: number;
}

/** Said when even the Mac app cannot prove itself to this daemon. */
export const APP_UNAVAILABLE = "this conch daemon wasn't started by conch's Mac app, so it can't tell the app from other programs: stop the daemon and open conch.app; for launchd, choose ‘Let the app own it’ in conch Settings";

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

/** Read the source with macOS's plist parser, and the executable as before (using the parser for binary plists). */
function plistString(bundle: string, key: "ConchDaemonSource" | "CFBundleExecutable"): string | undefined {
  try {
    const file = join(bundle, "Contents", "Info.plist");
    if (key === "ConchDaemonSource" || readFileSync(file).subarray(0, 8).toString() === "bplist00") {
      const result = Bun.spawnSync({ cmd: ["/usr/bin/plutil", "-extract", key, "raw", "-o", "-", file], stdout: "pipe", stderr: "ignore" });
      return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
    }
    return new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(readFileSync(file, "utf8"))?.[1]?.trim();
  } catch { return undefined; }
}

/** Paths are injectable for tests; production takes no path from a request or a user-writable conch file. */
export interface AppPaths { installedAppPath: string; checkoutRoot: string; sourceRoot: string }

/** The app this daemon runs for, or none. */
export function conchAppOf(
  env: Readonly<Record<string, string | undefined>> = process.env,
  execPath = process.execPath,
  parent = process.ppid,
  paths?: AppPaths,
): ConchApp | undefined {
  let bundle = env.CONCH_APP_BUNDLE?.trim() || /^(\/.*\.app)\/Contents\/Helpers\/[^/]+$/.exec(execPath)?.[1];
  let installed = false;
  if (!bundle) {
    const app = paths?.installedAppPath ?? INSTALLED_APP_PATH;
    try {
      const checkout = paths?.checkoutRoot ?? join(userInfo().homedir, "conch");
      const source = paths?.sourceRoot ?? join(import.meta.dir, "..");
      if (plistString(app, "ConchDaemonSource")?.toLowerCase() !== "checkout"
        || realpathSync(checkout) !== realpathSync(source) || !statSync(join(source, "src", "cli.ts")).isFile()) return undefined;
      bundle = app;
      installed = true;
    } catch { return undefined; }
  }
  // Its main binary, as its Info.plist names it; conch-mac when it can't be read or this is the installed fallback.
  let name = "conch-mac";
  const named = installed ? undefined : plistString(bundle, "CFBundleExecutable");
  if (named && !named.includes("/")) name = named;
  let executable: string;
  try {
    executable = realpathSync(join(bundle, "Contents", "MacOS", name));
    // The installed fallback never lets a plist or a symlink name some other program as the app.
    if (installed && (executable !== join(realpathSync(bundle), "Contents", "MacOS", "conch-mac") || !statSync(executable).isFile())) return undefined;
  } catch { return undefined; }
  return { executable, ...(!installed && startedByFromEnv(env) === "app" && parent > 1 ? { parent } : {}) };
}

/** Whether `pid` is the app: the daemon's own parent when the app started it, or a process running the app's main binary. */
export function isConchApp(pid: number, app: ConchApp | undefined, identify: ProcessIdentityProbe = readProcessIdentity): boolean {
  if (!app || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (app.parent !== undefined && pid === app.parent) return true;
  const executable = identify(pid)?.executable;
  if (!executable) return false;
  try { return realpathSync(executable) === app.executable; } catch { return false; }
}
