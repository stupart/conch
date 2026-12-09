// A leaf (no imports): inject.ts reads screens with it, below everything agent-adapter.ts imports.

/**
 * Claude Code's input box, as its terminal shows it (2.1.280, read from a Terminal tab): the
 * `❯` line directly under a rule (`─────…`, the session's name on its right), running on to
 * the rule beneath. A sent message stays on screen as a `❯` line too, but higher up and not
 * under a rule, so only the last `❯` under a rule is the box.
 */
export function claudeInputBoxText(screen: string): string | null {
  const lines = screen.split("\n");
  for (let index = lines.length - 1; index > 0; index -= 1) {
    const prompt = /^\s*❯ ?(.*)$/.exec(lines[index]!);
    if (!prompt || !/^\s*─{3,}/.test(lines[index - 1]!)) continue;
    const words = [prompt[1]!];
    for (const line of lines.slice(index + 1)) {
      if (/^\s*─{3,}/.test(line)) break;
      words.push(line);
    }
    return words.join(" ").replace(/\s+/g, " ").trim();
  }
  return null;
}
