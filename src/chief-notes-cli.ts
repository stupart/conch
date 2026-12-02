import { readFileSync } from "node:fs";
import { chiefNotesPath, chiefNotesVersions, diffChiefNotes, revertChiefNotes } from "./chief-notes-store.ts";
import { runsInsideAgent } from "./team-cli.ts";

export const CHIEF_NOTES_USAGE = `usage: conch chief notes | conch chief notes history | conch chief notes diff [<version>] | conch chief notes revert <version>`;

export interface ChiefNotesCliDeps {
  env: NodeJS.ProcessEnv;
  out(text: string): void;
  err(text: string): void;
  /** First lines of items the daemon's inbox verification can establish again, never raw inbox-file claims. */
  verifiedItems(): Promise<ReadonlyMap<string, string>>;
}

/** These are user commands; agents may only print the editable notes. */
export async function runChiefNotesCommand(argv: readonly string[], deps: ChiefNotesCliDeps): Promise<number> {
  if (argv.length && runsInsideAgent(deps.env)) {
    deps.err("Only the user can inspect notes history or revert notes.\n");
    return 3;
  }
  try {
    if (!argv.length) {
      deps.out(readFileSync(chiefNotesPath(deps.env), "utf8"));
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
    deps.out(result.diff);
    const cited = result.after.split("\n").flatMap((line) => {
      const item = /\(item (i-[A-Za-z0-9_-]+)\)$/.exec(line.trim())?.[1];
      return item ? [{ line: line.trim(), item }] : [];
    });
    if (cited.length) {
      const items = await deps.verifiedItems();
      for (const entry of cited) {
        const words = items.get(entry.item)?.split(/\r?\n/, 1)[0]?.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 120);
        deps.out(`\nChief's note: ${entry.line}\n${words !== undefined ? `User's words (${entry.item}): ${words}` : `Item ${entry.item} could not be verified` }\n`);
      }
    }
    return 0;
  } catch (error) {
    deps.err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
