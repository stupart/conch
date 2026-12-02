import { lstatSync, readFileSync } from "node:fs";
import { normalizeNotes, printableNotes, validateChiefNotes } from "./chief-notes.ts";
import { chiefNotesPath, chiefNotesVersions, diffChiefNotes, readChiefNotesVersion, revertChiefNotes } from "./chief-notes-store.ts";
import { runsInsideAgent } from "./team-cli.ts";

export const CHIEF_NOTES_USAGE = `usage: conch chief notes | conch chief notes history | conch chief notes diff [<version>] | conch chief notes revert <version>
History, diff and revert are yours, not an agent's. conch won't run them in a shell that looks like an agent's, which it
tells by four environment variables that \`env -u\` removes: that keeps an agent from using them by mistake, and is not a
lock. The history is readable by any program running as you.`;

export interface ChiefNotesCliDeps {
  env: NodeJS.ProcessEnv;
  out(text: string): void;
  err(text: string): void;
  /** First lines of items the daemon's inbox verification can establish again, never raw inbox-file claims. */
  verifiedItems(): Promise<ReadonlyMap<string, string>>;
}

/**
 * These are the user's commands; an agent may only print the editable notes. That line is drawn by `runsInsideAgent`,
 * which reads four environment variables an agent's shell sets, so `env -u` gets past it: it keeps an agent from using
 * them by mistake, and is no security boundary. The history is readable by any process of the user's.
 *
 * Everything printed comes from files an agent can write, so it is printed as text (`printableNotes`): no terminal
 * escape gets through, and an invisible character shows as its code point. NOTES.md is read only as a regular file,
 * never through a link.
 */
export async function runChiefNotesCommand(argv: readonly string[], deps: ChiefNotesCliDeps): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) {
    deps.out(`${CHIEF_NOTES_USAGE}\n`);
    return 0;
  }
  if (argv.length && runsInsideAgent(deps.env)) {
    deps.err("conch chief notes history, diff and revert are the user's: this shell looks like an agent's (by its environment, which is no lock), so they don't run here.\n");
    return 3;
  }
  try {
    if (!argv.length) {
      const path = chiefNotesPath(deps.env);
      if (!lstatSync(path).isFile()) throw new Error("NOTES.md isn't a regular file, so conch doesn't print it");
      deps.out(printableNotes(readFileSync(path, "utf8")));
      return 0;
    }
    const [action, version, ...extra] = argv;
    if (extra.length || (action === "history" && version !== undefined) || (action === "revert" && version === undefined)
        || !["history", "diff", "revert"].includes(action!)) {
      deps.err(`${CHIEF_NOTES_USAGE}\n`);
      return 2;
    }
    if (action === "history") {
      const versions = chiefNotesVersions(deps.env);
      deps.out(versions.length ? versions.map((v) => `${v.version}  ${v.lines} lines${v.refused ? "  refused" : ""}`).join("\n") + "\n" : "No notes versions yet.\n");
      return 0;
    }
    if (action === "revert") {
      revertChiefNotes(version!, deps.env);
      deps.out(`Reverted notes to ${version}; the previous notes were saved.\n`);
      return 0;
    }
    const result = diffChiefNotes(version, deps.env);
    const cited = result.after.split("\n").flatMap((line) => {
      const item = /\(item (i-[A-Za-z0-9_-]+)\)$/.exec(normalizeNotes(line.trim()))?.[1];
      return item ? [{ line: line.trim(), item }] : [];
    });
    const refused = [result.version, result.next].find((one) => one?.endsWith(".refused"));
    const items = cited.length || refused ? await deps.verifiedItems() : new Map<string, string>();
    // A refused version says so first, and why, as conch's checks find it now.
    if (refused) {
      const checked = validateChiefNotes(readChiefNotesVersion(refused, deps.env), new Set(items.keys()));
      deps.out(`Refused: ${refused} ${checked.ok ? "was refused when it was written" : `was refused: ${checked.reason}`}. It was never loaded.\n\n`);
    }
    deps.out(printableNotes(result.diff));
    for (const entry of cited) {
      const words = items.get(entry.item)?.split(/\r?\n/, 1)[0]?.slice(0, 120);
      deps.out(printableNotes(`\nChief's note: ${entry.line}\n${words !== undefined ? `User's words (${entry.item}): ${words}` : `Item ${entry.item} could not be verified`}\n`));
    }
    return 0;
  } catch (error) {
    deps.err(`${printableNotes(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}
