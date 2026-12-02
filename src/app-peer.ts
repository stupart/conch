import { realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { startedByFromEnv } from "./daemon-identity.ts";
import { INSTALLED_APP_PATH } from "./installed-app.ts";
import { probeCommand } from "./probe.ts";
import { readProcessIdentity, type ProcessIdentityProbe } from "./process-identity.ts";
import { PEER_CHANGED, peerProofText, peerProofUnavailable, processImage, sameProgram, type ConnectionPeer, type ProcessImageProbe } from "./socket-ownership.ts";

/**
 * Whether a process talking to the daemon is conch's own Mac app (2026-12-02 security reviews). Only the app speaks for
 * the user: it alone saves the sidebar's whole layout, makes a project team's lead with a template start, edits
 * templates and passes a task as the user's words. "No session above it" is no proof, since an agent's shell can detach
 * a process from its session in one line (a subshell, nohup, at, launchctl, osascript). So the app is known by what it
 * is, never by what it isn't.
 *
 * What it is, is its code signature, checked on the running process (`codesign -v -R=<requirement> <pid>`: the
 * identity the kernel validated as it ran, not a file on disk): conch's bundle identifier, signed through Apple by
 * conch's team (`appRequirement`). A path proves nothing. /Applications is writable by an admin user without sudo, so
 * an agent can put any bundle there, a symlink to one, or another program in place of the app's binary; the same goes
 * for the bundle the daemon was handed. The paths below only choose which processes are worth asking about: the main
 * binary of the bundle this daemon runs for, or the daemon's own parent when the app started it. Each must still carry
 * the signature, and one that doesn't isn't the app, whichever way it came. And the process asked about must be the
 * program that made the connection: one that connected running something else and exec'd the app since is not it
 * (socket-ownership.ts `ConnectionPeer`), which is checked again on each side of `codesign`.
 *
 * There is no development mode: an unsigned or ad-hoc build is never the app, and the daemon's log says why, once for
 * each such process. Someone who builds and signs the app with their own team names that team in settings.json
 * (`APP_TEAM_SETTING`, docs/configuration.md), read once as the daemon starts: never from the environment or a request.
 *
 * The app this daemon runs for is the bundle it was handed (`CONCH_APP_BUNDLE`, which DaemonHost.swift sets), else the
 * one its own executable is inside. A terminal or launchd daemon also asks about the installed app when that build
 * declares the checkout source and that source is this daemon's own checkout (DaemonHost.swift `checkoutDaemon`).
 */
export interface ConchApp {
  /** The app's main binary, canonical. */
  executable: string;
  /** The process that started this daemon, when that was the app (`CONCH_STARTED_BY=app`). */
  parent?: number;
}

/** conch's Mac app as it is signed: mac-app/conch-mac.xcodeproj's PRODUCT_BUNDLE_IDENTIFIER and DEVELOPMENT_TEAM. */
export const CONCH_APP_IDENTIFIER = "ai.blueprintstudio.conch";
export const CONCH_APP_TEAM = "5DRS8F56M2";
/** The settings.json key naming the team that signs an app you build yourself (docs/configuration.md). */
export const APP_TEAM_SETTING = "app-signing-team";

/**
 * The code requirement the app's running process must meet: conch's identifier, with a certificate chain Apple
 * issued (`anchor apple generic`: Developer ID or Apple Development, never ad-hoc or self-signed) to one of `teams`.
 * Team IDs are checked before they get here (`appSigningTeams`), so nothing in them is read as requirement language.
 */
export function appRequirement(teams: readonly string[]): string {
  const signedBy = teams.map((team) => `certificate leaf[subject.OU] = "${team}"`).join(" or ");
  return `anchor apple generic and identifier "${CONCH_APP_IDENTIFIER}" and (${signedBy})`;
}

/** The teams whose signature makes a process the app: conch's, and the one settings.json names, if it is a team ID. */
export function appSigningTeams(settings: Readonly<Record<string, unknown>>, log: (line: string) => void = () => {}): string[] {
  const named = settings[APP_TEAM_SETTING];
  if (named === undefined) return [CONCH_APP_TEAM];
  const team = typeof named === "string" ? named.trim() : "";
  if (/^[A-Z0-9]{10}$/.test(team)) return team === CONCH_APP_TEAM ? [CONCH_APP_TEAM] : [CONCH_APP_TEAM, team];
  log(`settings.json's ${APP_TEAM_SETTING} isn't a 10-character Apple team ID, so only conch's own signed app is taken for the app`);
  return [CONCH_APP_TEAM];
}

/** Said when this daemon has no app to check a connection against. */
export const APP_UNAVAILABLE = "this conch daemon wasn't started by conch's Mac app, so it can't tell the app from other programs, and doesn't file what you type to the chief of staff from the Mac: stop the daemon and open conch.app; for launchd, choose ‘Let the app own it’ in conch Settings";
/** Said when it has one, and the process that asked isn't it. */
export const APP_UNVERIFIED = `conch can't tell this came from conch's Mac app: the process that sent it isn't the app, signed as conch's (the daemon's log says why; an app you sign yourself is named in settings.json's ${APP_TEAM_SETTING})`;

/** Said when the app's running process no longer matches its bundle on disk: an update installed under it. */
export const APP_UPDATED = "conch's Mac app was updated on disk: reopen it";

/**
 * Whether the running process `pid` meets the app's requirement; `settled` when that is its answer for good, `updated`
 * when its bundle was replaced on disk while it runs (which a reopen mends).
 */
export type SignatureVerdict = { ok: true } | { ok: false; why: string; settled: boolean; updated?: true };
export type SignatureProbe = (pid: number) => Promise<SignatureVerdict>;

/**
 * How long `codesign` may take before the process is taken for not the app, this time (it answers in about 50 ms): well
 * inside the 3 s the Mac app waits for a layout save (sidebar-groups.ts `APP_CHECK_MS`).
 */
const SIGNATURE_TIMEOUT_MS = 2_000;

/** `codesign -v -R=<requirement> <pid>`, off the loop and on a leash: exit 0 is the app; anything else, or slow, is not. */
export function codesignProbe(requirement: string, timeoutMs = SIGNATURE_TIMEOUT_MS, codesign = "/usr/bin/codesign"): SignatureProbe {
  return async (pid) => {
    let child: Bun.Subprocess<"ignore", "ignore", "pipe">;
    try { child = Bun.spawn([codesign, "-v", `-R=${requirement}`, String(pid)], { stdin: "ignore", stdout: "ignore", stderr: "pipe" }); }
    catch (error) { return { ok: false, why: `codesign didn't run (${error instanceof Error ? error.message : String(error)})`, settled: false }; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), timeoutMs); });
    const code = await Promise.race([child.exited, late]).finally(() => clearTimeout(timer));
    if (code === "late") {
      try { child.kill("SIGKILL"); } catch { /* gone already */ }
      return { ok: false, why: `codesign took more than ${timeoutMs / 1000}s`, settled: false };
    }
    if (code === 0) return { ok: true };
    const said = (await new Response(child.stderr).text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
    // errSecCSStaticCodeChanged, as codesign words it: the bundle was replaced under the running app (measured
    // 2026-12-02 on a copied, running bun). The process is still what it was; a reopen runs what is on disk now.
    if (/code on disk does not match what is running/i.test(said)) return { ok: false, why: said, settled: false, updated: true };
    return { ok: false, why: said || `codesign exited ${code}`, settled: true };
  };
}

/** A bundle's Info.plist, read by macOS's own parser off the loop, once for each version of the file. */
export type PlistReader = (file: string) => Promise<Readonly<Record<string, unknown>> | undefined>;

const plists = new Map<string, { stamp: string; read: Promise<Readonly<Record<string, unknown>> | undefined> }>();

/** Read again only when the file is another one or was written since (its inode, change time and size). */
export const cachedPlist: PlistReader = async (file) => {
  let stamp: string;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return undefined;
    stamp = `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`;
  } catch { return undefined; }
  const held = plists.get(file);
  if (held?.stamp === stamp) return held.read;
  const read = probeCommand(["/usr/bin/plutil", "-convert", "json", "-o", "-", file], [0], 1_000).then((text) => {
    try {
      const value: unknown = text === null ? undefined : JSON.parse(text);
      return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch { return undefined; }
  });
  plists.set(file, { stamp, read });
  const value = await read;
  // A read that failed (or timed out) is tried again next time, not kept.
  if (value === undefined && plists.get(file)?.read === read) plists.delete(file);
  return value;
};

/** Paths are injectable for tests; production takes no path from a request or a user-writable conch file. */
export interface AppPaths { installedAppPath: string; checkoutRoot: string; sourceRoot: string }

/** The bundle this daemon runs for (see `conchAppOf`), and whether it is the installed app, found from the checkout. */
export async function conchAppBundle(
  env: Readonly<Record<string, string | undefined>> = process.env,
  execPath = process.execPath,
  paths?: AppPaths,
  readPlist: PlistReader = cachedPlist,
): Promise<{ bundle: string; installed: boolean } | undefined> {
  const handed = env.CONCH_APP_BUNDLE?.trim() || /^(\/.*\.app)\/Contents\/Helpers\/[^/]+$/.exec(execPath)?.[1];
  if (handed) return { bundle: handed, installed: false };
  const app = paths?.installedAppPath ?? INSTALLED_APP_PATH;
  try {
    const checkout = paths?.checkoutRoot ?? join(userInfo().homedir, "conch");
    const source = paths?.sourceRoot ?? join(import.meta.dir, "..");
    if (realpathSync(checkout) !== realpathSync(source) || !statSync(join(source, "src", "cli.ts")).isFile()) return undefined;
    const declared = (await readPlist(join(app, "Contents", "Info.plist")))?.ConchDaemonSource;
    if (typeof declared !== "string" || declared.toLowerCase() !== "checkout") return undefined;
    return { bundle: app, installed: true };
  } catch { return undefined; }
}

/** The app this daemon runs for, or none. */
export async function conchAppOf(
  env: Readonly<Record<string, string | undefined>> = process.env,
  execPath = process.execPath,
  parent = process.ppid,
  paths?: AppPaths,
  readPlist: PlistReader = cachedPlist,
): Promise<ConchApp | undefined> {
  const found = await conchAppBundle(env, execPath, paths, readPlist);
  if (!found) return undefined;
  const { bundle, installed } = found;
  // Its main binary, as its Info.plist names it; conch-mac when it names none. Only which process to ask about: what
  // makes that process the app is its signature (`AppPeers.isApp`).
  const named = (await readPlist(join(bundle, "Contents", "Info.plist")))?.CFBundleExecutable;
  const name = typeof named === "string" && named && !named.includes("/") ? named : "conch-mac";
  let executable: string;
  try { executable = realpathSync(join(bundle, "Contents", "MacOS", name)); } catch { return undefined; }
  return { executable, ...(!installed && startedByFromEnv(env) === "app" && parent > 1 ? { parent } : {}) };
}

export interface AppPeerOptions {
  /** The teams that may sign the app (`appSigningTeams`), read once as the daemon starts. */
  teams?: readonly string[];
  /** Checks a running process's signature; `codesign` against `appRequirement(teams)` unless a test says otherwise. */
  signature?: SignatureProbe;
  identify?: ProcessIdentityProbe;
  /** What a process runs now (socket-ownership.ts `processImage`): whether it is still what connected. */
  image?: ProcessImageProbe;
  /** The app this daemon runs for, asked each time: its bundle's plist may change, and this daemon's parent. */
  app?: () => Promise<ConchApp | undefined>;
  log?: (line: string) => void;
}

/** A process's signature, as `AppPeers` keeps it: `keep` when that is its answer for good. */
interface Signed { ok: boolean; keep: boolean; updated?: true }

/** The most app processes whose answer is kept: the app is one process at a time, and each relaunch is a new one. */
const KEPT_VERDICTS = 32;

/** Whether the process at the other end of a connection is conch's Mac app, for the daemon (one per daemon). */
export class AppPeers {
  private readonly signature: SignatureProbe;
  private readonly identify: ProcessIdentityProbe;
  private readonly image: ProcessImageProbe;
  private readonly appOf: () => Promise<ConchApp | undefined>;
  private readonly log: (line: string) => void;
  /**
   * Each process's answer, by its pid, pid version and executable (socket-ownership.ts `ConnectionPeer`): `codesign`
   * runs once for each, not per request (a drag in the sidebar saves the layout each time); each request re-checks only
   * that the process still runs what connected (`sameProgram`, a proc_pidinfo call). An exec, or a pid that comes round
   * again, is another version and is asked afresh.
   */
  private readonly verdicts = new Map<string, Promise<Signed>>();

  constructor(options: AppPeerOptions = {}) {
    this.signature = options.signature ?? codesignProbe(appRequirement(options.teams ?? [CONCH_APP_TEAM]));
    this.identify = options.identify ?? readProcessIdentity;
    this.image = options.image ?? processImage;
    this.appOf = options.app ?? (() => conchAppOf());
    this.log = options.log ?? (() => {});
  }

  app(): Promise<ConchApp | undefined> { return this.appOf(); }

  /**
   * Whether the process on a connection is the app: still the program that connected (socket-ownership.ts
   * `sameProgram`), the main binary of the bundle this daemon runs for or this daemon's parent when the app started it,
   * and in either case signed as the app.
   */
  async isApp(peer: ConnectionPeer, app?: ConchApp): Promise<boolean> {
    return await this.why(peer, app) === undefined;
  }

  /**
   * Whether this daemon can tell its Mac app from other programs at all: this Mac's kernel says who is asking, and the
   * daemon knows which app it runs for. Where it can't (no Mac app, a launchd daemon the app doesn't own), nobody does
   * what only the app does, the app included.
   */
  async canProve(): Promise<boolean> {
    return peerProofUnavailable() === undefined && await this.appOf() !== undefined;
  }

  /** Why the process on a connection may not do what only the app does, or nothing when it is the app. */
  async refusal(peer: ConnectionPeer | null): Promise<string | undefined> {
    if (peerProofUnavailable() !== undefined) return peerProofText();
    const app = await this.appOf();
    if (!app) return APP_UNAVAILABLE;
    return peer ? this.why(peer, app) : APP_UNVERIFIED;
  }

  private async why(peer: ConnectionPeer, app?: ConchApp): Promise<string | undefined> {
    // This Mac's kernel didn't answer the daemon's start-up check: no peer is proven, whatever it seems to be.
    if (peerProofUnavailable() !== undefined) return peerProofText();
    app ??= await this.appOf();
    if (!app || !Number.isSafeInteger(peer.pid) || peer.pid <= 1) return app ? APP_UNVERIFIED : APP_UNAVAILABLE;
    if (!sameProgram(peer, this.image)) return PEER_CHANGED;
    const now = this.identify(peer.pid);
    if (!now) return APP_UNVERIFIED;
    if (!(app.parent !== undefined && peer.pid === app.parent)) {
      try { if (realpathSync(now.executable) !== app.executable) return APP_UNVERIFIED; } catch { return APP_UNVERIFIED; }
    }
    const signed = await this.signed(peer, now.executable);
    return signed.ok ? undefined : signed.updated ? APP_UPDATED : APP_UNVERIFIED;
  }

  /** Asked once for each process image; an answer that may change (codesign slow or not run) is asked again next time. */
  private async signed(peer: ConnectionPeer, executable: string): Promise<Signed> {
    const key = `${peer.pid}@${peer.version}:${peer.image}`;
    let verdict = this.verdicts.get(key);
    if (!verdict) {
      verdict = this.check(peer, executable);
      this.verdicts.set(key, verdict);
      while (this.verdicts.size > KEPT_VERDICTS) this.verdicts.delete(this.verdicts.keys().next().value!);
    }
    const signed = await verdict;
    if (!signed.keep && this.verdicts.get(key) === verdict) this.verdicts.delete(key);
    return signed;
  }

  private async check(peer: ConnectionPeer, executable: string): Promise<Signed> {
    // `codesign` can only name a pid: the pid ran the program that connected just before it asked and just after, so
    // what it checked was that program.
    if (!sameProgram(peer, this.image)) return { ok: false, keep: false };
    const verdict = await this.signature(peer.pid);
    if (!sameProgram(peer, this.image)) return { ok: false, keep: false };
    if (verdict.ok) {
      // Said once for each launch of the app: the way to see, in the log, that the app's proof works on this Mac.
      this.log(`conch's Mac app is proved by its signature (pid ${peer.pid})`);
      return { ok: true, keep: true };
    }
    if (verdict.updated) {
      this.log(`conch's Mac app (pid ${peer.pid}, ${executable}) was replaced on disk while it runs, so it isn't taken for the app until it is reopened: ${verdict.why}`);
      return { ok: false, keep: false, updated: true };
    }
    this.log(`pid ${peer.pid} (${executable}) would be conch's Mac app, but it isn't signed as the app, so it isn't taken for it: ${verdict.why}`
      + `${verdict.settled ? "" : "; asked again next time"}. An app you build yourself must be signed by your team, named in settings.json's ${APP_TEAM_SETTING}`);
    return { ok: false, keep: verdict.settled };
  }
}
