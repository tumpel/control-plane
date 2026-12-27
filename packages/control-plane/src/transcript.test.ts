import assert from "node:assert/strict";
import { test } from "node:test";
import { type Compactor, compactorOf, compactText } from "./compact.ts";
import {
  emptyPage,
  endOf,
  pageOf,
  parsedJson,
  partsOf,
  type TranscriptLine,
  transcriptBatchFrame,
} from "./transcript.ts";

const line = (lineSeq: number, text: string): TranscriptLine => ({
  sessionId: "ses_1",
  lineSeq,
  tenantId: "ten_1",
  turnId: "trn_1",
  text,
  createdAt: 0,
});

const claudeCode = (): Compactor => {
  const compactor = compactorOf("ClaudeCode");
  assert.ok(compactor);
  return compactor;
};

const assistant = (...content: unknown[]): string => JSON.stringify({ type: "assistant", message: { content } });

const SAMPLE = [
  JSON.stringify({ type: "system", subtype: "init" }),
  assistant({ type: "text", text: "Reading the config." }),
  assistant({ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/app/tumpel.json", limit: 10 } }),
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a very long file body" }] },
  }),
  assistant(
    { type: "text", text: "Now the build." },
    { type: "tool_use", id: "t2", name: "Bash", input: { command: `npm run build\n${"x".repeat(600)}` } },
  ),
  JSON.stringify({ type: "result", result: "done" }),
];

test("compact keeps assistant text, shortens a tool call to its name and first argument, and drops tool results", () => {
  assert.deepEqual(
    SAMPLE.map((text) => compactText(claudeCode()(JSON.parse(text)))),
    [
      "",
      "Reading the config.",
      "[Read] /work/app/tumpel.json",
      "",
      `Now the build.\n[Bash] npm run build ${"x".repeat(400 - "npm run build ".length)}…`,
      "",
    ],
  );
});

test("a compact page drops lines without ending early, and its cursor passes the dropped tail", () => {
  const page = pageOf(
    emptyPage(0),
    SAMPLE.map((text, index) => line(index + 1, text)),
    claudeCode(),
    64,
    32768,
  );
  assert.deepEqual(
    page.lines.map((kept) => kept.lineSeq),
    [2, 3, 5],
  );
  assert.deepEqual(page.lines[2]?.parts, [
    { kind: "Text", text: "Now the build." },
    { kind: "ToolCall", tool: "Bash", argument: `npm run build ${"x".repeat(400 - "npm run build ".length)}…` },
  ]);
  assert.equal(page.cursor, 6);
});

test("a page with no line to read keeps the cursor it was given", () => {
  assert.deepEqual(pageOf(emptyPage(7), [], claudeCode(), 64, 100), emptyPage(7));
  assert.deepEqual(pageOf(emptyPage(7), [], null, 64, 100), emptyPage(7));
});

test("a compact cut leaves the dropped lines before the cut line behind the cursor", () => {
  const lines = [
    line(1, assistant({ type: "text", text: "aaaa" })),
    line(2, JSON.stringify({ type: "user", message: { content: [{ type: "tool_result" }] } })),
    line(3, assistant({ type: "text", text: "bbbb" })),
  ];
  const page = pageOf(emptyPage(0), lines, claudeCode(), 64, 6);
  assert.deepEqual(
    page.lines.map((kept) => kept.lineSeq),
    [1],
  );
  assert.equal(page.cursor, 2);
});

test("a page carries parts only when asked, and a line over 1,000 parts returns its text alone", () => {
  const lines = [1, 2].map((lineSeq) => line(lineSeq, assistant({ type: "tool_use", name: "Read", input: {} })));
  assert.deepEqual(
    pageOf(emptyPage(0), lines, claudeCode(), null, 100, false).lines.map(({ text, parts }) => ({ text, parts })),
    [
      { text: "[Read]", parts: undefined },
      { text: "[Read]", parts: undefined },
    ],
  );
  const blocks = Array.from({ length: 1001 }, () => ({ type: "text", text: "x" }));
  const [long] = pageOf(emptyPage(0), [line(1, assistant(...blocks))], claudeCode(), null, 32768).lines;
  assert.deepEqual([long?.text.length, long?.parts], [2001, undefined]);
});

test("a line that is not JSON is a short report in a compact page and in a live batch, and both read on", () => {
  const leftOut = "tumpel: harness line 2 was left out: LongText: longer than 1048576 characters";
  const lines = [
    line(1, assistant({ type: "text", text: "aaaa" })),
    line(2, leftOut),
    line(3, `npm ERR!\n${"x".repeat(600)}`),
    line(4, assistant({ type: "text", text: "bbbb" })),
  ];
  const parts = [
    [{ kind: "Text", text: "aaaa" }],
    [{ kind: "Report", text: leftOut }],
    [{ kind: "Report", text: `npm ERR! ${"x".repeat(391)}…` }],
    [{ kind: "Text", text: "bbbb" }],
  ];
  const page = pageOf(emptyPage(0), lines, claudeCode(), null, 32768);
  assert.deepEqual(
    page.lines.map((kept) => kept.parts),
    parts,
  );
  assert.equal(page.cursor, 4);

  const frame = transcriptBatchFrame(
    lines.map((sent) => ({ line: sent, parts: partsOf(claudeCode(), sent.text, parsedJson(sent.text)) })),
    true,
    { sessionId: "ses_1", turnId: "trn_1", after: 0, sessionState: "Running", lastLineSeq: 4 },
  );
  assert.ok(frame.page.form === "Compact");
  assert.deepEqual(
    frame.page.turns.flatMap((turn) => turn.lines.map((kept) => kept.parts)),
    parts,
  );
  assert.equal(frame.page.cursor, 4);
});

test("a compact page without a limit keeps every line up to the byte cap", () => {
  const lines = Array.from({ length: 1500 }, (_, index) => line(index + 1, assistant({ type: "text", text: "x" })));
  const page = pageOf(emptyPage(0), lines, claudeCode(), null, 1048576);
  assert.equal(page.lines.length, 1500);
  assert.equal(page.full, false);
});

test("the end of a transcript holds the text after the last tool call of the turn as its last answer", () => {
  const said = (turnId: string, lineSeq: number, text: string) => ({ ...line(lineSeq, text), turnId });
  const call = assistant({ type: "tool_use", name: "Bash", input: { command: "npm test" } });
  const lines = [
    said("trn_1", 1, assistant({ type: "text", text: "PR #1 is open" })),
    said("trn_2", 2, assistant({ type: "text", text: "Running the tests" })),
    said("trn_2", 3, call),
    said("trn_2", 4, "not JSON"),
    said("trn_2", 5, assistant({ type: "text", text: "All tests pass" })),
    said("trn_2", 6, assistant({ type: "text", text: "PR #2 is open" })),
  ];
  assert.deepEqual(endOf(lines, claudeCode(), "trn_2"), {
    transcript: "PR #1 is open\nRunning the tests\n[Bash] npm test\nAll tests pass\nPR #2 is open",
    lastAnswer: "All tests pass\nPR #2 is open",
  });
  assert.equal(endOf(lines.slice(0, 3), claudeCode(), "trn_2").lastAnswer, "Running the tests");
  assert.equal(endOf([said("trn_2", 1, call)], claudeCode(), "trn_2").lastAnswer, "");
  assert.deepEqual(endOf([said("trn_1", 1, "{}"), said("trn_2", 2, "[]")], null, "trn_2"), {
    transcript: "{}\n[]",
    lastAnswer: "[]",
  });
});
