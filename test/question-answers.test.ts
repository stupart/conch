import { describe, expect, test } from "bun:test";
import { claudeQuestionKeys, type AnswerKey } from "../src/agent-adapter.ts";
import { validateSocketTurnEvent } from "../src/control-server.ts";
import {
  agentQuestion,
  agentQuestions,
  buildConversation,
  latestAnswerableQuestions,
  pendingQuestion,
  textQuestionAnswers,
  type AgentQuestion,
} from "../src/conversation.ts";
import { ANSWER_KEY_GAP_MS, FRONT_TTY_SCRIPT, injectKeys, PASTE_OVER_CHARS, type OsaRunner } from "../src/inject.ts";
import type { Config } from "../src/config.ts";

/**
 * Every key sequence below is one measured on Claude Code 2.1.280, by driving
 * a real session's AskUserQuestion picker in a pseudo-terminal and reading the
 * answer it recorded (2026-09-23). The recorded answer is in each comment.
 */
const q = (header: string, labels: string[], multiSelect = false): AgentQuestion => ({
  header,
  question: `Pick ${header.toLowerCase()}?`,
  options: labels.map((label) => ({ label })),
  multiSelect,
});
const alpha = q("Alpha", ["A1", "A2", "A3"]);
const beta = q("Beta", ["B1", "B2"]);
const gamma = q("Gamma", ["G1", "G2", "G3"], true);
const delta = q("Delta", ["D1", "D2"]);

describe("Claude Code's picker keys", () => {
  test("two questions: each number picks and moves on, then 1 submits on the review screen", () => {
    // "Pick alpha?"="A2", "Pick beta?"="B1"
    expect(claudeQuestionKeys([alpha, beta], [{ choices: [1] }, { choices: [0] }]))
      .toEqual([{ press: "2" }, { press: "1" }, { press: "1" }]);
  });

  test("words of your own: the number after the last option, the words, Return", () => {
    // "Pick alpha?"="hello world", "Pick beta?"="B2"
    expect(claudeQuestionKeys([alpha, beta], [{ text: "hello world" }, { choices: [1] }]))
      .toEqual([{ press: "4" }, { type: "hello world" }, "Enter", { press: "2" }, { press: "1" }]);
  });

  test("a lone single-choice question submits on its number, with no review screen", () => {
    // "Pick delta?"="D2"; and typed, "Pick delta?"="my own words"
    expect(claudeQuestionKeys([delta], [{ choices: [1] }])).toEqual([{ press: "2" }]);
    expect(claudeQuestionKeys([delta], [{ text: "my own words" }]))
      .toEqual([{ press: "3" }, { type: "my own words" }, "Enter"]);
  });

  test("multi-select: numbers toggle, → moves on, and even alone it ends on the review screen", () => {
    // "Pick gammas?"="G1, G3"; and with a second question, "G1, G3" and "D2"
    expect(claudeQuestionKeys([gamma], [{ choices: [0, 2] }]))
      .toEqual([{ press: "1" }, { press: "3" }, "Right", { press: "1" }]);
    expect(claudeQuestionKeys([gamma, delta], [{ choices: [0, 2] }, { choices: [1] }]))
      .toEqual([{ press: "1" }, { press: "3" }, "Right", { press: "2" }, { press: "1" }]);
  });

  test("with previews: a number moves the highlight and Return picks; words go in as notes", () => {
    // Measured 2026-09-23 on the side-by-side picker: [2, Enter, 2, Enter, 1] recorded A2 and B2;
    // n, words, Enter on a lone question recorded "(notes only)" with the words as its notes.
    const previewed = (question: AgentQuestion): AgentQuestion => ({ ...question, previews: true });
    expect(claudeQuestionKeys([previewed(alpha), previewed(beta)], [{ choices: [1] }, { choices: [1] }]))
      .toEqual([{ press: "2" }, "Enter", { press: "2" }, "Enter", { press: "1" }]);
    expect(claudeQuestionKeys([previewed(delta)], [{ text: "neither, something else" }]))
      .toEqual([{ press: "n" }, { type: "neither, something else" }, "Enter"]);
  });

  test("multi-select words: down to Type something, the words, down to its Submit row, Return", () => {
    // Measured 2026-09-28 in a tmux lab whose picker a stand-in API drew: a number only ticks
    // (the cursor stays on option 1), words go in only with the cursor on "Type something",
    // Return there unticks them and → there only moves the text cursor.
    // "Pick gammas?"="typed words"
    expect(claudeQuestionKeys([gamma], [{ text: "typed words" }])).toEqual([
      "Down", "Down", "Down", { type: "typed words" }, "Down", "Enter", { press: "1" },
    ]);
    // "Pick gammas?"="G1, G3, plus my words"
    expect(claudeQuestionKeys([gamma], [{ choices: [0, 2], text: "plus my words" }])).toEqual([
      { press: "1" }, { press: "3" }, "Down", "Down", "Down", { type: "plus my words" }, "Down", "Enter", { press: "1" },
    ]);
  });

  test("multi-select words in a set: each question moves on, then 1 submits the review", () => {
    // "Pick gammas?"="gamma words", "Pick delta?"="D2"
    expect(claudeQuestionKeys([gamma, delta], [{ text: "gamma words" }, { choices: [1] }])).toEqual([
      "Down", "Down", "Down", { type: "gamma words" }, "Down", "Enter", { press: "2" }, { press: "1" },
    ]);
    // "Pick delta?"="delta words", "Pick gammas?"="G2, gamma words"
    expect(claudeQuestionKeys([delta, gamma], [{ text: "delta words" }, { choices: [1], text: "gamma words" }])).toEqual([
      { press: "3" }, { type: "delta words" }, "Enter",
      { press: "2" }, "Down", "Down", "Down", { type: "gamma words" }, "Down", "Enter", { press: "1" },
    ]);
  });

  test("answers that don't fit the questions are refused, not typed", () => {
    for (const answers of [
      [{ choices: [1] }],                                // one answer for two questions
      [{ choices: [3] }, { choices: [0] }],              // no fourth option
      [{ choices: [0, 1] }, { choices: [0] }],           // two picks for a single-choice question
      [{ choices: [-1] }, { choices: [0] }],
      [{ choices: [0], text: "and words" }, { choices: [0] }], // a pick AND words for a single-choice question
      [{ text: "  " }, { choices: [0] }],                // no words at all
    ]) expect(typeof claudeQuestionKeys([alpha, beta], answers)).toBe("string");
    expect(claudeQuestionKeys([alpha, beta], [{ choices: [0], text: "and words" }, { choices: [0] }]))
      .toBe('"Alpha" takes one answer: one of its options, or words of your own');
    expect(typeof claudeQuestionKeys([gamma], [{ choices: [0, 0] }])).toBe("string");
    expect(typeof claudeQuestionKeys([gamma], [{ choices: [] }])).toBe("string");
    expect(typeof claudeQuestionKeys([], [])).toBe("string");
  });
});

describe("every question in a call", () => {
  const input = { questions: [alpha, beta].map(({ header, question, options, multiSelect }) => ({ header, question, options, multiSelect })) };

  test("is read, in order; the first is still the one a voice reads", () => {
    expect(agentQuestions(input).map(({ header }) => header)).toEqual(["Alpha", "Beta"]);
    expect(agentQuestion(input)?.header).toBe("Alpha");
  });

  test("one malformed question voids the call rather than shifting every later answer", () => {
    expect(agentQuestions({ questions: [input.questions[0], { header: "Broken", options: [] }] })).toEqual([]);
  });

  test("the transcript row carries them all, and the pending lookup returns them all", () => {
    const conversation = buildConversation("s1", [
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "ask me" }] } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input }] } }),
    ], "claude");
    const row = Object.values(conversation.items).find((item) => item.question)!;
    expect(row.questions?.map(({ header }) => header)).toEqual(["Alpha", "Beta"]);
    expect(latestAnswerableQuestions(conversation).map(({ header }) => header)).toEqual(["Alpha", "Beta"]);
  });

  test("the pending question carries its row's id, and stops being pending once the user says anything after it", () => {
    const ask = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_ask", name: "AskUserQuestion", input }] } });
    expect(pendingQuestion(buildConversation("s1", [ask], "claude"))?.id).toBe("tool:tu_ask");
    // No tool_result: dismissed in the terminal, or its turn aborted. Still "running" on disk.
    const later = JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "text", text: "never mind, do X" }] } });
    expect(pendingQuestion(buildConversation("s1", [ask, later], "claude"))).toBeNull();
    expect(latestAnswerableQuestions(buildConversation("s1", [ask, later], "claude"))).toEqual([]);
  });

  test("a single-select question whose options carry previews says so; a multi-select one cannot", () => {
    const options = [{ label: "A1", preview: "[a]" }, { label: "A2", preview: "[b]" }];
    expect(agentQuestions({ questions: [{ header: "Alpha", question: "Pick?", options }] })[0]?.previews).toBe(true);
    expect(agentQuestions({ questions: [{ header: "Alpha", question: "Pick?", options, multiSelect: true }] })[0]).not.toHaveProperty("previews");
    expect(agentQuestions({ questions: [{ header: "Alpha", question: "Pick?", options: [{ label: "A1", preview: " " }] }] })[0]).not.toHaveProperty("previews");
  });

  test("a single question keeps the old shape: no `questions` field", () => {
    const conversation = buildConversation("s1", [
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "AskUserQuestion", input: { questions: [input.questions[0]] } }] } }),
    ], "claude");
    expect(Object.values(conversation.items).find((item) => item.question)?.questions).toBeUndefined();
  });
});

describe("words sent to a session that is waiting on a question", () => {
  test("name an option, case aside, or are words of your own on one line", () => {
    expect(textQuestionAnswers([delta], "  d2 ")).toEqual([{ choices: [1] }]);
    expect(textQuestionAnswers([delta], "neither,\nsomething else")).toEqual([{ text: "neither, something else" }]);
  });

  test("a multi-select question takes its options, comma-separated, or words of your own", () => {
    // Claude Code's picker offers "Type something" here too. Refusing words is how the user's typed
    // answer to "Ship tonight" failed twice from the phone (2026-09-28).
    expect(textQuestionAnswers([gamma], "G3, g1")).toEqual([{ choices: [2, 0] }]);
    expect(textQuestionAnswers([gamma], "G3 and my own idea")).toEqual([{ text: "G3 and my own idea" }]);
    expect(textQuestionAnswers([gamma], "Lets test everything,\nthen deploy")).toEqual([{ text: "Lets test everything, then deploy" }]);
    expect(textQuestionAnswers([gamma], "G1, and more")).toEqual([{ text: "G1, and more" }]);
  });

  test("no words is no answer", () => {
    expect(textQuestionAnswers([gamma], " \n ")).toBe("there is no answer to send");
    expect(textQuestionAnswers([delta], "")).toBe("there is no answer to send");
  });

  test("several questions at once cannot be answered by words: which one would they be for?", () => {
    expect(textQuestionAnswers([alpha, beta], "A2")).toBe(
      "the session is asking 2 questions at once, so words alone can't say which one they answer: fill in its question card and press Submit answers",
    );
  });
});

describe("the answers field on the socket", () => {
  const event = (answers: unknown, type = "inject") => validateSocketTurnEvent({
    type, sessionId: "s1", label: "alpha", announce: "A2", answers,
  });

  test("an inject may carry choices or words per question, or both for a multi-select one", () => {
    expect(event([{ choices: [1] }, { text: "my own words" }]).ok).toBe(true);
    expect(event([{ choices: [0, 2], text: "plus my words" }]).ok).toBe(true);
  });

  test("anything else is refused before it can reach a keyboard", () => {
    for (const bad of [
      [], "A2", [{}], [{ choices: [], text: "words" }], [{ choices: [1], text: "" }], [{ choices: [1], text: "two\nlines" }],
      [{ choices: [] }], [{ choices: [8] }],
      [{ choices: [1, 1] }], [{ choices: [1.5] }], [{ text: "" }], [{ text: "two\nlines" }],
      [{ text: "x".repeat(4001) }], Array.from({ length: 9 }, () => ({ choices: [0] })),
    ]) expect(event(bad).ok).toBe(false);
    expect(event([{ choices: [0] }], "wake").ok).toBe(false);
  });

  test("questionId names the question the answers are for, and comes only with answers", () => {
    const withId = (questionId: unknown, answers: unknown = [{ choices: [0] }]) => validateSocketTurnEvent({
      type: "inject", sessionId: "s1", label: "alpha", announce: "A1", answers, questionId,
    });
    expect(withId("tool:tu_ask").ok).toBe(true);
    for (const bad of ["", 7, "x".repeat(301)]) expect(withId(bad).ok).toBe(false);
    expect(validateSocketTurnEvent({ type: "inject", sessionId: "s1", label: "alpha", announce: "A1", questionId: "tool:tu_ask" }).ok).toBe(false);
  });
});

describe("typing the keys", () => {
  const cfg = { keystrokeFallback: true } as Config;
  const keys: AnswerKey[] = [{ press: "4" }, { type: "hello world" }, "Enter", { press: "2" }, "Right", { press: "1" }];

  test("tmux: each key in order, literal except the named ones, with a gap between", async () => {
    const sent: Array<[string, boolean]> = [];
    const slept: number[] = [];
    const result = await injectKeys(cfg, 4242, keys, undefined, {
      findTmuxPane: async () => "%1",
      sendTmuxKeys: async (_pane, text, literal) => { sent.push([text, literal]); return { exitCode: 0 }; },
      sleep: async (ms) => void slept.push(ms),
    });
    expect(result).toEqual({ via: "tmux" });
    expect(sent).toEqual([["4", true], ["hello world", true], ["Enter", false], ["2", true], ["Right", false], ["1", true]]);
    expect(slept).toEqual(Array(keys.length - 1).fill(ANSWER_KEY_GAP_MS));
  });

  test("Terminal: one script, the focus guard before every key after the first", async () => {
    const scripts: Array<{ lines: string[]; argv: string[] }> = [];
    const osa: OsaRunner = async (lines, argv = []) => {
      if (lines.join("\n") === FRONT_TTY_SCRIPT) return { text: "/dev/ttys007", timedOut: false, exitCode: 0 };
      scripts.push({ lines, argv });
      return { text: "ok", timedOut: false, exitCode: 0 };
    };
    const result = await injectKeys(cfg, 4242, keys, undefined, {
      osa, findTmuxPane: async () => null, ttyForPid: async () => "ttys007", sleep: async () => {},
    });
    expect(result).toEqual({ via: "osascript-focused" });
    const typing = scripts.at(-1)!;
    expect(typing.argv).toEqual(["4", "hello world", "2", "1", "/dev/ttys007"]);
    const script = typing.lines.join("\n");
    expect(script.match(/-- conch-focus-guard/g)?.length).toBe(keys.length);
    expect(script).toContain('keystroke (item 2 of argv)');
    expect(script).toContain("key code 36");
    expect(script).toContain("key code 124");
  });

  test("words too long to type are pasted in a step of their own, and the clipboard put back", async () => {
    const long = "x".repeat(PASTE_OVER_CHARS + 1);
    const scripts: string[][] = [];
    const leases: string[] = [];
    let restored = 0;
    const result = await injectKeys(cfg, 4242, [{ press: "3" }, { type: long }, "Enter"], undefined, {
      osa: async (lines) => {
        if (lines.join("\n") === FRONT_TTY_SCRIPT) return { text: "/dev/ttys007", timedOut: false, exitCode: 0 };
        scripts.push(lines); return { text: "ok", timedOut: false, exitCode: 0 };
      },
      findTmuxPane: async () => null, ttyForPid: async () => "ttys007", sleep: async () => {},
      pasteboard: {
        prepare: async (text) => { leases.push(text); return { changeCount: 7, items: [] }; },
        restore: async () => { restored += 1; return true; },
      },
    });
    expect(result).toEqual({ via: "osascript-focused" });
    expect(leases).toEqual([long]);
    expect(restored).toBe(1);
    // focus, then: the number, the paste, Return — three guarded steps.
    expect(scripts.length).toBe(4);
    expect(scripts[2]!.join("\n")).toContain('keystroke "v" using command down');
  });

  test("a window that comes to the front partway stops the rest", async () => {
    let calls = 0;
    const result = await injectKeys(cfg, 4242, keys, undefined, {
      osa: async (lines) => lines.join("\n") === FRONT_TTY_SCRIPT
        ? { text: "/dev/ttys007", timedOut: false, exitCode: 0 }
        : (++calls === 1 ? { text: "ok", timedOut: false, exitCode: 0 } : { text: "front-window-changed", timedOut: false, exitCode: 0 }),
      findTmuxPane: async () => null, ttyForPid: async () => "ttys007", sleep: async () => {},
    });
    expect(result).toMatchObject({ failed: true, reason: "front-window-changed" });
  });
});
