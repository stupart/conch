// Stands in for Claude Code asking "This session belongs to another account" (claude-limit-menu.ts): draws the question
// started as account1@example.test and logged in as account3@example.test, its unnumbered rows with row `start`
// highlighted, and takes Up/Down/Enter as its picker does. "Continue, and don't ask again" asks "Continue this session
// as …?" next, "Go Back" highlighted; "Go Back" returns to the question, "Continue" ends it at an empty prompt. Every
// Enter writes "chose: <row>" to `out`.
import { appendFileSync } from "node:fs";
const [, , out, start = "0"] = process.argv;
const ROWS = [
  "Exit Claude Code",
  "Change login",
  "Copy to account3@example.test and continue",
  "Continue, and don't ask again for account1@example.test → account3@example.test",
];
const CONFIRM = ["Continue", "Go Back"];
let mode: "question" | "confirm" | "prompt" | "ended" = "question";
let at = Number(start);
const rule = "─".repeat(72);
const rows = () => mode === "confirm" ? CONFIRM : ROWS;
const draw = () => process.stdout.write("\x1b[2J\x1b[H" + [
  "› Message from @reviewer: the build is green.",
  ...(mode === "question"
    ? [rule, "", "  This session belongs to another account", "", "  Started as    account1@example.test", "  Logged in as  account3@example.test", "",
      ...ROWS.map((label, index) => `  ${index === at ? "❯" : " "} ${label}`), "", "", "  Enter to confirm · Esc to exit"]
    : mode === "confirm"
    ? [rule, "", "  Continue this session as account3@example.test?", "",
      "  Continuing this conversation in a new account shares its history, including the files that Claude read, with that",
      "  account. You won't be asked again about sessions started as account1@example.test while you're logged in as",
      "  account3@example.test.", "", ...CONFIRM.map((label, index) => `  ${index === at ? "❯" : " "} ${label}`), "", "",
      "  Enter to confirm · Esc to cancel"]
    : mode === "prompt" ? [rule, "❯ ", rule, "  ? for shortcuts"] : ["  Goodbye."]),
].join("\r\n"));
process.stdin.setRawMode(true); process.stdin.resume();
draw();
process.stdin.on("data", (chunk: Buffer) => {
  const s = chunk.toString("utf8");
  for (let i = 0; i < s.length; i++) {
    if (mode !== "question" && mode !== "confirm") continue;
    if (s.startsWith("\x1b[A", i)) { at = Math.max(0, at - 1); i += 2; draw(); continue; }
    if (s.startsWith("\x1b[B", i)) { at = Math.min(rows().length - 1, at + 1); i += 2; draw(); continue; }
    if (s[i] !== "\r") continue;
    const chose = rows()[at]!;
    appendFileSync(out!, `chose: ${chose}\n`);
    if (mode === "question") {
      if (chose.startsWith("Continue, and don't ask again")) { mode = "confirm"; at = 1; } else mode = "ended";
    } else if (chose === "Go Back") { mode = "question"; at = 3; } else mode = "prompt";
    draw();
  }
});
