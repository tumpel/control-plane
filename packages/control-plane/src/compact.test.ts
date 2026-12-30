import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addCost,
  type Compactor,
  type CompactPart,
  compactorOf,
  compactText,
  harnessResultOf,
  reportedCost,
} from "./compact.ts";

const compactorFor = (harness: "ClaudeCode" | "Codex" | "OpenCode" | "PiDev"): Compactor => {
  const compactor = compactorOf(harness);
  assert.ok(compactor);
  return compactor;
};

const kept = (compactor: Compactor, lines: unknown[]): string[] =>
  lines
    .map((line) => compactor(line).parts)
    .filter((parts) => parts.length > 0)
    .map(compactText);

const piUsage = (input: number, cacheRead: number, output: number, total: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  reasoning: 13,
  totalTokens: input + output + cacheRead,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total, totalFromProvider: true },
});

const piToolCalls = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "Let's take a look at package.json and the repository.\n" },
    { type: "toolCall", id: "call-1", name: "read", arguments: { path: "package.json", offset: 1, limit: 50 } },
    { type: "toolCall", id: "call-2", name: "bash", arguments: { command: "ls && git status -s", timeout: 15 } },
  ],
  provider: "openrouter",
  model: "qwen/qwen3.8-27b",
  usage: piUsage(1521, 0, 120, 0.00042015),
  stopReason: "toolUse",
};

const piToolResult = {
  role: "toolResult",
  toolCallId: "call-1",
  toolName: "read",
  content: [{ type: "text", text: '{\n  "name": "recall"\n}' }],
  isError: false,
};

const piDone = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "The draft PR has been created." },
    { type: "text", text: "\n\nDone. Draft PR opened: https://github.com/mvhenten/recall/pull/169" },
  ],
  usage: piUsage(88, 5440, 194, 0.0005956),
  stopReason: "stop",
};

const PI_TURN = [
  { type: "response", command: "prompt", success: true, data: { disposition: "started" } },
  { type: "agent_start" },
  { type: "turn_start" },
  { type: "message_start", message: { role: "user", content: [{ type: "text", text: "Add a doctor script" }] } },
  { type: "message_end", message: { role: "user", content: [{ type: "text", text: "Add a doctor script" }] } },
  {
    type: "message_start",
    message: { ...piToolCalls, content: [], usage: piUsage(0, 0, 0, 0), stopReason: "pending" },
  },
  { type: "message_end", message: piToolCalls },
  { type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "package.json" } },
  {
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "read",
    result: { content: piToolResult.content },
    isError: false,
  },
  { type: "message_start", message: piToolResult },
  { type: "message_end", message: piToolResult },
  { type: "turn_end", message: piToolCalls, toolResults: [piToolResult] },
  { type: "turn_start" },
  { type: "message_end", message: piDone },
  { type: "turn_end", message: piDone, toolResults: [] },
  { type: "agent_end", messages: [piToolCalls, piToolResult, piDone], willRetry: false },
  { type: "agent_settled", aborted: false },
];

test("a Pi turn keeps each tool call once, the assistant text and one result line with tokens and cost", () => {
  assert.deepEqual(kept(compactorFor("PiDev"), PI_TURN), [
    "[read] package.json\n[bash] ls && git status -s",
    "Done. Draft PR opened: https://github.com/mvhenten/recall/pull/169",
    "[result] 1609 in, 5440 cache read, 314 out, $0.001016",
  ]);
});

test("a Pi message the provider ended with an error names the error after what it wrote", () => {
  const failed = {
    role: "assistant",
    content: [],
    usage: piUsage(0, 0, 0, 0),
    stopReason: "error",
    errorMessage: '429: {"message":"Rate limit exceeded: cohere/north-mini-code:free"}',
  };
  assert.deepEqual(kept(compactorFor("PiDev"), [{ type: "message_end", message: failed }]), [
    '[error] 429: {"message":"Rate limit exceeded: cohere/north-mini-code:free"}',
  ]);
});

const openCodeTokens = { input: 1521, output: 120, reasoning: 13, cache: { read: 2048, write: 0 } };

const OPENCODE_TURN = [
  {
    type: "step_start",
    timestamp: 1763215200000,
    sessionID: "ses_1",
    part: { id: "prt_1", sessionID: "ses_1", messageID: "msg_1", type: "step-start" },
  },
  {
    type: "text",
    timestamp: 1763215200100,
    sessionID: "ses_1",
    part: { id: "prt_2", type: "text", text: "Reading the package file.\n", time: { start: 1, end: 2 } },
  },
  {
    type: "tool_use",
    timestamp: 1763215200200,
    sessionID: "ses_1",
    part: {
      id: "prt_3",
      type: "tool",
      callID: "call_1",
      tool: "bash",
      state: {
        status: "completed",
        input: { command: "npm test", description: "Runs the tests" },
        output: "a long test log",
        title: "npm test",
        metadata: {},
        time: { start: 1, end: 2 },
      },
    },
  },
  {
    type: "step_finish",
    timestamp: 1763215200300,
    sessionID: "ses_1",
    part: { id: "prt_4", type: "step-finish", reason: "tool-calls", cost: 0.00042, tokens: openCodeTokens },
  },
  {
    type: "error",
    timestamp: 1763215200400,
    sessionID: "ses_1",
    error: { name: "APIError", data: { message: "qwen/qwen3-coderx is not a valid model ID", statusCode: 400 } },
  },
  {
    type: "error",
    timestamp: 1763215200500,
    sessionID: "ses_1",
    error: { name: "UnknownError", data: {} },
  },
];

test("an OpenCode turn keeps the text, one line per tool call, each step's tokens and cost and each error", () => {
  assert.deepEqual(kept(compactorFor("OpenCode"), OPENCODE_TURN), [
    "Reading the package file.",
    "[bash] npm test",
    "[step] 1521 in, 2048 cache read, 120 out, $0.000420",
    "[error] qwen/qwen3-coderx is not a valid model ID",
    "[error] UnknownError",
  ]);
});

const CODEX_TURN = [
  { type: "thread.started", thread_id: "01a1e3dc-9221-7c81-a845-f702e3f8b4ea" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "reasoning", text: "**Looking at the repo**" } },
  {
    type: "item.started",
    item: { id: "item_1", type: "command_execution", command: "ls", aggregated_output: "", status: "in_progress" },
  },
  {
    type: "item.completed",
    item: {
      id: "item_1",
      type: "command_execution",
      command: "ls",
      aggregated_output: "README.md\npackage.json\n",
      exit_code: 0,
      status: "completed",
    },
  },
  { type: "item.updated", item: { id: "item_2", type: "todo_list", items: [] } },
  {
    type: "item.started",
    item: {
      id: "item_3",
      type: "mcp_tool_call",
      server: "tumpel",
      tool: "whoami",
      arguments: {},
      status: "in_progress",
    },
  },
  {
    type: "item.completed",
    item: { id: "item_3", type: "mcp_tool_call", server: "tumpel", tool: "whoami", arguments: {}, status: "completed" },
  },
  {
    type: "item.completed",
    item: {
      id: "item_4",
      type: "file_change",
      changes: [
        { path: "package.json", kind: "update" },
        { path: "npm-scripts/doctor.mjs", kind: "add" },
      ],
      status: "completed",
    },
  },
  {
    type: "item.completed",
    item: { id: "item_5", type: "error", message: "Model metadata for `qwen/qwen3-coder` not found." },
  },
  { type: "item.completed", item: { id: "item_6", type: "agent_message", text: "Added the doctor script." } },
  { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } },
  { type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } },
  { type: "error", message: "stream disconnected before completion" },
];

test("a Codex turn keeps each tool call once when it starts, the agent's text, the token line and errors", () => {
  assert.deepEqual(kept(compactorFor("Codex"), CODEX_TURN), [
    "[command] ls",
    "[tumpel.whoami]",
    "[file_change] update package.json, add npm-scripts/doctor.mjs",
    "Added the doctor script.",
    "[result] 10 in, 4 cache read, 3 out",
    "[error] unexpected status 401 Unauthorized",
    "[error] stream disconnected before completion",
  ]);
});

test("a Claude Code result reports what its models used since the previous result, and no cost once one is unpriced", () => {
  const priced = {
    type: "result",
    subtype: "success",
    is_error: false,
    total_cost_usd: 1.18320415,
    model_usage_since_last_result: {
      "claude-sonnet-5-6": {
        inputTokens: 8,
        outputTokens: 723,
        cacheReadInputTokens: 382112,
        costUSD: 0.061937200000000005,
      },
      "claude-haiku-5-5": {
        inputTokens: 2,
        outputTokens: 3,
        cacheReadInputTokens: 19916,
        costUSD: 0.00023326,
      },
    },
  };
  const unpriced = {
    type: "result",
    subtype: "success",
    is_error: false,
    model_usage_since_last_result: {
      "claude-haiku-5-5": { inputTokens: 2, outputTokens: 3, cacheReadInputTokens: 19916, costUSD: 0.00023326 },
      "qwen/qwen3-coder": { inputTokens: 5, outputTokens: 7, cacheReadInputTokens: 0 },
    },
  };
  assert.deepEqual(
    [priced, unpriced].flatMap((line) => compactorFor("ClaudeCode")(line).parts),
    [
      {
        kind: "Report",
        text: "[result] 10 in, 402028 cache read, 726 out, $0.062170",
        usage: { costMicroUsd: 62170 },
      },
      { kind: "Report", text: "[result] 7 in, 19916 cache read, 10 out", usage: {} },
    ],
  );
});

test("a compact line splits into what the assistant wrote, each tool call and each report, in order", () => {
  const text = (value: string): CompactPart => ({ kind: "Text", text: value });
  const call = (callId: string, tool: string, argumentName: string, argument: string): CompactPart => ({
    kind: "ToolCall",
    callId,
    tool,
    argument,
    argumentName,
  });
  const partsOf = (harness: "Codex" | "OpenCode" | "PiDev", lines: unknown[]): CompactPart[] =>
    lines.flatMap((line) => compactorFor(harness)(line).parts);
  const report = (value: string): CompactPart => ({ kind: "Report", text: value });
  assert.deepEqual(partsOf("PiDev", PI_TURN), [
    call("call-1", "read", "path", "package.json"),
    call("call-2", "bash", "command", "ls && git status -s"),
    text("Done. Draft PR opened: https://github.com/mvhenten/recall/pull/169"),
    {
      kind: "Report",
      text: "[result] 1609 in, 5440 cache read, 314 out, $0.001016",
      usage: { costMicroUsd: 1016 },
    },
  ]);
  assert.deepEqual(partsOf("OpenCode", OPENCODE_TURN), [
    text("Reading the package file."),
    { ...call("call_1", "bash", "command", "npm test"), description: "Runs the tests" },
    { kind: "Report", text: "[step] 1521 in, 2048 cache read, 120 out, $0.000420", usage: { costMicroUsd: 420 } },
    report("[error] qwen/qwen3-coderx is not a valid model ID"),
    report("[error] UnknownError"),
  ]);
  assert.deepEqual(partsOf("Codex", CODEX_TURN), [
    call("item_1", "command", "command", "ls"),
    { kind: "ToolCall", callId: "item_3", tool: "tumpel.whoami", argument: "" },
    call("item_4", "file_change", "changes", "update package.json, add npm-scripts/doctor.mjs"),
    text("Added the doctor script."),
    { kind: "Report", text: "[result] 10 in, 4 cache read, 3 out", usage: {} },
    report("[error] unexpected status 401 Unauthorized"),
    report("[error] stream disconnected before completion"),
  ]);
});

const claudeResult = (tool_use_id: string, content: unknown, is_error?: boolean) => ({
  type: "user",
  message: { role: "user", content: [{ tool_use_id, type: "tool_result", content, is_error }] },
  parent_tool_use_id: null,
});
const codexEnd = (item: object) => ({ type: "item.completed", item });
const openCodeEnd = (callID: string, state: object) => ({
  type: "tool_use",
  part: { type: "tool", callID, tool: "bash", state: { input: { command: "npm test" }, ...state } },
});
const piEnd = (toolCallId: string, text: string, isError: boolean) => ({
  type: "message_end",
  message: { role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError },
});

test("each harness's own report of a result says whether the call failed, and only a failed one brings its start", () => {
  const long = "x".repeat(300);
  const outcomes = (harness: "ClaudeCode" | "Codex" | "OpenCode" | "PiDev", lines: unknown[]) =>
    lines.flatMap((line) => compactorFor(harness)(line).outcomes);
  const passed = (callId: string) => ({ callId, failed: false, isCut: true });
  const failed = (callId: string, text: string, isCut = false) => ({ callId, failed: true, text, isCut });

  assert.deepEqual(
    outcomes("ClaudeCode", [
      claudeResult("toolu_1", "3 tests pass", false),
      claudeResult("toolu_2", [{ type: "text", text: "a file" }]),
      claudeResult("toolu_3", long, true),
      claudeResult("toolu_4", [{ type: "text", text: "no such page" }, { type: "image" }], true),
      claudeResult("toolu_5", "", false),
    ]),
    [
      passed("toolu_1"),
      passed("toolu_2"),
      failed("toolu_3", "x".repeat(200), true),
      failed("toolu_4", "no such page\n[image]"),
      { callId: "toolu_5", failed: false, isCut: false },
    ],
  );
  const command = { type: "command_execution", command: "npm test" };
  const mcp = { type: "mcp_tool_call", server: "tumpel", tool: "whoami", arguments: {} };
  assert.deepEqual(
    outcomes("Codex", [
      codexEnd({ ...command, id: "item_1", aggregated_output: "ok", exit_code: 0, status: "completed" }),
      codexEnd({ ...command, id: "item_2", aggregated_output: "1 failing", exit_code: 8, status: "failed" }),
      codexEnd({ ...mcp, id: "item_3", result: { content: [{ type: "text", text: "me" }] }, status: "completed" }),
      codexEnd({ ...mcp, id: "item_4", result: null, error: { message: "not signed in" }, status: "failed" }),
      codexEnd({ type: "file_change", id: "item_5", changes: [], status: "failed" }),
      codexEnd({ type: "web_search", id: "item_6", query: "zod" }),
    ]),
    [
      passed("item_1"),
      failed("item_2", "1 failing"),
      passed("item_3"),
      failed("item_4", "not signed in"),
      { callId: "item_5", failed: true, isCut: false },
    ],
  );
  assert.deepEqual(
    outcomes("OpenCode", [
      openCodeEnd("call_1", { status: "completed", output: "ok" }),
      openCodeEnd("call_2", { status: "error", error: "aborted" }),
      openCodeEnd("call_3", { status: "running" }),
    ]),
    [passed("call_1"), failed("call_2", "aborted")],
  );
  assert.deepEqual(outcomes("PiDev", [piEnd("call-1", "ok", false), piEnd("call-2", "exit 1", true)]), [
    passed("call-1"),
    failed("call-2", "exit 1"),
  ]);
});

test("a full read holds all arguments of a call and its result, both up to 32,768 characters", () => {
  const compact = compactorFor("ClaudeCode");
  const input = { command: "npm test\nnpm run lint", description: "Test and lint", timeout: 5 };
  const call = (own: object) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: own }] },
  });
  assert.deepEqual(compact(call(input), true).parts, [
    {
      kind: "ToolCall",
      callId: "toolu_1",
      tool: "Bash",
      argument: "npm test npm run lint",
      argumentName: "command",
      description: "Test and lint",
      input: JSON.stringify(input),
    },
  ]);
  const [long] = compact(call({ command: "x".repeat(40_000) }), true).parts;
  assert.equal(long?.kind === "ToolCall" && long.input?.length, 32_768);
  assert.deepEqual(
    ["all of it", "x".repeat(40_000)].flatMap((text) => compact(claudeResult("toolu_1", text), true).outcomes),
    [
      { callId: "toolu_1", failed: false, text: "all of it", isCut: false },
      { callId: "toolu_1", failed: false, text: "x".repeat(32_768), isCut: true },
    ],
  );
});

test("a harness's successful result is the line that ends its run well, never an error or a mid-run step", () => {
  const succeeded = (harness: "ClaudeCode" | "Codex" | "OpenCode" | "PiDev", lines: unknown[]): unknown[] => {
    const result = harnessResultOf(harness);
    assert.ok(result);
    return lines.filter((line) => result(line) === "Success");
  };
  const claudeSuccess = { type: "result", subtype: "success", is_error: false, result: "done" };
  const claudeEndTurn = { ...claudeSuccess, stop_reason: "end_turn" };
  assert.deepEqual(
    succeeded("ClaudeCode", [
      { type: "result", subtype: "error_during_execution", is_error: false },
      { type: "result", subtype: "success", is_error: true },
      claudeSuccess,
      claudeEndTurn,
    ]),
    [claudeSuccess, claudeEndTurn],
  );
  assert.deepEqual(succeeded("Codex", CODEX_TURN), [
    { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } },
  ]);
  assert.deepEqual(succeeded("PiDev", PI_TURN), [
    { type: "agent_end", messages: [piToolCalls, piToolResult, piDone], willRetry: false },
  ]);
  assert.deepEqual(
    succeeded("PiDev", [{ type: "agent_end", messages: [{ ...piDone, stopReason: "error" }], willRetry: false }]),
    [],
  );
  const openCodeStop = { type: "step_finish", part: { reason: "stop", cost: 0, tokens: openCodeTokens } };
  assert.deepEqual(succeeded("OpenCode", [...OPENCODE_TURN, openCodeStop]), [openCodeStop]);
  assert.equal(harnessResultOf("MistralAgent"), null);
});

test("the costs a turn's lines report add up, and an unread or impossible cost leaves the whole sum unknown", () => {
  const report = (costMicroUsd: number): CompactPart => ({ kind: "Report", text: "", usage: { costMicroUsd } });
  assert.equal(
    reportedCost([
      { kind: "Text", text: "" },
      { kind: "Report", text: "", usage: {} },
    ]),
    "None",
  );
  assert.equal(reportedCost([report(1), report(2)]), 3);
  for (const cost of [Number.MAX_VALUE, 1e10, -1]) {
    const step = { type: "step_finish", part: { cost, tokens: openCodeTokens } };
    assert.equal(reportedCost([report(1), ...compactorFor("OpenCode")(step).parts]), "Unknown");
  }
  assert.equal(addCost(Number.MAX_SAFE_INTEGER, 1), "Unknown");
  assert.deepEqual(
    [addCost("Unknown", 1), addCost(1, "Unknown"), addCost("Unknown", "None"), addCost("None", 1)],
    ["Unknown", "Unknown", "Unknown", 1],
  );
});
