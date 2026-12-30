import type { CompactToolOutcomeSchema, CompactTranscriptPartSchema, HarnessSchema } from "@tumpel/schemas";
import { z } from "zod";

export type CompactPart = z.infer<typeof CompactTranscriptPartSchema>;
export type ToolOutcome = z.infer<typeof CompactToolOutcomeSchema>;
export interface Compact {
  parts: CompactPart[];
  outcomes: Omit<ToolOutcome, "lineSeq">[];
}
export type Compactor = (line: unknown, full?: boolean) => Compact;

export type Harness = z.infer<typeof HarnessSchema>;

const TOOL_ARGUMENT_CHARS = 400;
const SHORT_TEXT_CHARS = 256;
const FAILED_RESULT_CHARS = 200;
const FULL_CHARS = 32_768;

const oneLine = (value: string, chars = TOOL_ARGUMENT_CHARS): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > chars ? `${flat.slice(0, chars)}…` : flat;
};

export const isShort = (value: string): boolean => value.length <= SHORT_TEXT_CHARS;

const cut = (value: string, chars: number): string => value.slice(0, chars).toWellFormed();

const nothing = (): Compact => ({ parts: [], outcomes: [] });

const partsOnly = (parts: CompactPart[]): Compact => ({ parts, outcomes: [] });

const said = (text: string): CompactPart[] => (text === "" ? [] : [{ kind: "Text", text }]);

interface Call {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  argument?: string;
  description?: unknown;
}

const called = (full: boolean, { callId, tool, input, argument, description }: Call): CompactPart => {
  const [first] = Object.entries(input);
  const [argumentName, value = ""] = first ?? [];
  return {
    kind: "ToolCall",
    ...(isShort(callId) ? { callId } : {}),
    tool,
    argument: oneLine(argument ?? (typeof value === "string" ? value : JSON.stringify(value))),
    ...(argumentName === undefined ? {} : { argumentName }),
    ...(typeof description === "string" ? { description: oneLine(description, SHORT_TEXT_CHARS - 1) } : {}),
    ...(full ? { input: cut(JSON.stringify(input), FULL_CHARS) } : {}),
  };
};

const ended = (full: boolean, callId: string, failed: boolean, result: string): Compact["outcomes"][number] => {
  const chars = full ? FULL_CHARS : failed ? FAILED_RESULT_CHARS : 0;
  const text = cut(result, chars);
  return { callId, failed, ...(text === "" ? {} : { text }), isCut: result.length > chars };
};

const ResultBlocksSchema = z.array(
  z.union([z.object({ type: z.literal("text"), text: z.string() }), z.object({ type: z.string() })]),
);

const blocksText = (blocks: z.infer<typeof ResultBlocksSchema>): string =>
  blocks.map((block) => ("text" in block ? block.text : `[${block.type}]`)).join("\n");

const failure = (text: string): CompactPart => ({ kind: "Report", text: `[error] ${oneLine(text)}` });

const unparsed = (text: string): CompactPart => ({ kind: "Report", text: oneLine(text) });

type ParsedJson = { ok: true; value: unknown } | { ok: false };

export const parsedJson = (text: string): ParsedJson => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

export const compactOf = (compact: Compactor, text: string, json: ParsedJson): Compact =>
  json.ok ? compact(json.value) : partsOnly([unparsed(text)]);

const partText = (part: CompactPart): string => {
  if (part.kind !== "ToolCall") return part.text;
  return part.argument === "" ? `[${part.tool}]` : `[${part.tool}] ${part.argument}`;
};

export const compactText = (parts: CompactPart[]): string => parts.map(partText).join("\n");

interface Tokens {
  input: number;
  cacheRead: number;
  output: number;
}

const used = (label: "result" | "step", { input, cacheRead, output }: Tokens, cost?: number): CompactPart => {
  const text = `[${label}] ${input} in, ${cacheRead} cache read, ${output} out`;
  if (cost === undefined) return { kind: "Report", text, usage: {} };
  return {
    kind: "Report",
    text: `${text}, $${cost.toFixed(6)}`,
    usage: { costMicroUsd: Math.round(cost * 1_000_000) },
  };
};

const sumOf = <Item>(items: readonly Item[], pick: (item: Item) => number): number =>
  items.reduce((total, item) => total + pick(item), 0);

const ClaudeCodeAssistantSchema = z.object({
  type: z.literal("assistant"),
  message: z.object({
    content: z.array(
      z.union([
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("tool_use"),
          id: z.string(),
          name: z.string(),
          input: z.record(z.string(), z.unknown()),
        }),
        z.object({ type: z.string() }),
      ]),
    ),
  }),
});

const ClaudeCodeUserSchema = z.object({
  type: z.literal("user"),
  message: z.object({
    content: z.array(
      z.union([
        z.object({
          type: z.literal("tool_result"),
          tool_use_id: z.string(),
          is_error: z.boolean().default(false),
          content: z.union([z.string(), ResultBlocksSchema]).default(""),
        }),
        z.object({ type: z.string() }),
      ]),
    ),
  }),
});

const ClaudeCodeResultSchema = z.object({
  type: z.literal("result"),
  model_usage_since_last_result: z.record(
    z.string(),
    z.object({
      inputTokens: z.number(),
      outputTokens: z.number(),
      cacheReadInputTokens: z.number(),
      costUSD: z.number().optional(),
    }),
  ),
});

const ClaudeCodeLineSchema = z.discriminatedUnion("type", [
  ClaudeCodeAssistantSchema,
  ClaudeCodeUserSchema,
  ClaudeCodeResultSchema,
]);

const compactClaudeCode: Compactor = (line, full = false) => {
  const parsed = ClaudeCodeLineSchema.safeParse(line);
  if (!parsed.success) return nothing();
  if (parsed.data.type === "user") {
    const outcomes = parsed.data.message.content.flatMap((block) => {
      if (!("tool_use_id" in block)) return [];
      const { tool_use_id, is_error, content } = block;
      return [ended(full, tool_use_id, is_error, typeof content === "string" ? content : blocksText(content))];
    });
    return { parts: [], outcomes };
  }
  if (parsed.data.type === "result") {
    const models = Object.values(parsed.data.model_usage_since_last_result);
    const total = {
      input: sumOf(models, (model) => model.inputTokens),
      cacheRead: sumOf(models, (model) => model.cacheReadInputTokens),
      output: sumOf(models, (model) => model.outputTokens),
    };
    const costs = models.flatMap(({ costUSD }) => (costUSD === undefined ? [] : [costUSD]));
    const priced = models.length > 0 && costs.length === models.length;
    return partsOnly([used("result", total, priced ? sumOf(costs, (cost) => cost) : undefined)]);
  }
  const parts = parsed.data.message.content.flatMap((block): CompactPart[] => {
    if ("text" in block) return said(block.text);
    if (!("name" in block)) return [];
    const { id: callId, name: tool, input } = block;
    return [called(full, { callId, tool, input, description: tool === "Bash" ? input.description : undefined })];
  });
  return partsOnly(parts);
};

const PiUsageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cost: z.object({ total: z.number() }),
});

const PiAssistantSchema = z.object({
  role: z.literal("assistant"),
  content: z.array(
    z.union([
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({
        type: z.literal("toolCall"),
        id: z.string(),
        name: z.string(),
        arguments: z.record(z.string(), z.unknown()),
      }),
      z.object({ type: z.string() }),
    ]),
  ),
  usage: PiUsageSchema,
});

const PiToolResultSchema = z.object({
  role: z.literal("toolResult"),
  toolCallId: z.string(),
  content: ResultBlocksSchema,
  isError: z.boolean(),
});

const PiLineSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message_end"),
    message: z.union([
      PiAssistantSchema.extend({ errorMessage: z.string() }),
      PiAssistantSchema,
      PiToolResultSchema,
      z.object({ role: z.string() }),
    ]),
  }),
  z.object({
    type: z.literal("agent_end"),
    messages: z.array(z.union([PiAssistantSchema, z.object({ role: z.string() })])),
  }),
]);

const compactPi: Compactor = (line, full = false) => {
  const parsed = PiLineSchema.safeParse(line);
  if (!parsed.success) return nothing();
  if (parsed.data.type === "agent_end") {
    const usages = parsed.data.messages.flatMap((message) => ("usage" in message ? [message.usage] : []));
    const total = {
      input: sumOf(usages, (usage) => usage.input),
      cacheRead: sumOf(usages, (usage) => usage.cacheRead),
      output: sumOf(usages, (usage) => usage.output),
    };
    return partsOnly([
      used(
        "result",
        total,
        sumOf(usages, (usage) => usage.cost.total),
      ),
    ]);
  }
  const { message } = parsed.data;
  if ("toolCallId" in message) {
    const { toolCallId, isError, content } = message;
    return { parts: [], outcomes: [ended(full, toolCallId, isError, blocksText(content))] };
  }
  if (!("content" in message)) return nothing();
  const parts = message.content.flatMap((block): CompactPart[] => {
    if ("text" in block) return said(block.text.trim());
    if (!("arguments" in block)) return [];
    return [called(full, { callId: block.id, tool: block.name, input: block.arguments })];
  });
  return partsOnly("errorMessage" in message ? [...parts, failure(message.errorMessage)] : parts);
};

const OpenCodeLineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), part: z.object({ text: z.string() }) }),
  z.object({
    type: z.literal("tool_use"),
    part: z.object({
      callID: z.string(),
      tool: z.string(),
      state: z.object({
        status: z.string(),
        input: z.record(z.string(), z.unknown()),
        output: z.string().default(""),
        error: z.string().default(""),
      }),
    }),
  }),
  z.object({
    type: z.literal("step_finish"),
    part: z.object({
      cost: z.number(),
      tokens: z.object({ input: z.number(), output: z.number(), cache: z.object({ read: z.number() }) }),
    }),
  }),
  z.object({
    type: z.literal("error"),
    error: z.union([z.object({ data: z.object({ message: z.string() }) }), z.object({ name: z.string() })]),
  }),
]);

const compactOpenCode: Compactor = (line, full = false) => {
  const parsed = OpenCodeLineSchema.safeParse(line);
  if (!parsed.success) return nothing();
  const event = parsed.data;
  switch (event.type) {
    case "text":
      return partsOnly(said(event.part.text.trim()));
    case "tool_use": {
      const { callID: callId, tool, state } = event.part;
      const { status, input, output, error } = state;
      const failed = status === "error";
      return {
        parts: [called(full, { callId, tool, input, description: tool === "bash" ? input.description : undefined })],
        outcomes: failed || status === "completed" ? [ended(full, callId, failed, failed ? error : output)] : [],
      };
    }
    case "step_finish": {
      const { input, output, cache } = event.part.tokens;
      return partsOnly([used("step", { input, cacheRead: cache.read, output }, event.part.cost)]);
    }
    case "error":
      return partsOnly([failure("data" in event.error ? event.error.data.message : event.error.name)]);
  }
};

const CodexStartedItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command_execution"), id: z.string(), command: z.string() }),
  z.object({
    type: z.literal("mcp_tool_call"),
    id: z.string(),
    server: z.string(),
    tool: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  }),
]);

const CodexCompletedItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agent_message"), text: z.string() }),
  z.object({
    type: z.literal("command_execution"),
    id: z.string(),
    status: z.string(),
    exit_code: z.number().nullish(),
    aggregated_output: z.string(),
  }),
  z.object({
    type: z.literal("mcp_tool_call"),
    id: z.string(),
    status: z.string(),
    result: z.object({ content: ResultBlocksSchema }).nullish(),
    error: z.object({ message: z.string() }).nullish(),
  }),
  z.object({
    type: z.literal("file_change"),
    id: z.string(),
    status: z.string(),
    changes: z.array(z.object({ path: z.string(), kind: z.string() })),
  }),
  z.object({ type: z.literal("web_search"), id: z.string(), query: z.string() }),
]);

const CodexLineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("item.started"), item: CodexStartedItemSchema }),
  z.object({ type: z.literal("item.completed"), item: CodexCompletedItemSchema }),
  z.object({
    type: z.literal("turn.completed"),
    usage: z.object({ input_tokens: z.number(), cached_input_tokens: z.number(), output_tokens: z.number() }),
  }),
  z.object({ type: z.literal("turn.failed"), error: z.object({ message: z.string() }) }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

const startedCodexItem = (item: z.infer<typeof CodexStartedItemSchema>, full: boolean): CompactPart => {
  switch (item.type) {
    case "command_execution":
      return called(full, { callId: item.id, tool: "command", input: { command: item.command } });
    case "mcp_tool_call":
      return called(full, { callId: item.id, tool: `${item.server}.${item.tool}`, input: item.arguments });
  }
};

const completedCodexItem = (item: z.infer<typeof CodexCompletedItemSchema>, full: boolean): Compact => {
  switch (item.type) {
    case "agent_message":
      return partsOnly(said(item.text.trim()));
    case "command_execution": {
      const failed = item.status !== "completed" || (item.exit_code ?? 0) !== 0;
      return { parts: [], outcomes: [ended(full, item.id, failed, item.aggregated_output)] };
    }
    case "mcp_tool_call": {
      const text = item.error?.message ?? blocksText(item.result?.content ?? []);
      return { parts: [], outcomes: [ended(full, item.id, item.status !== "completed", text)] };
    }
    case "file_change": {
      const { id: callId, changes, status } = item;
      const argument = changes.map(({ kind, path }) => `${kind} ${path}`).join(", ");
      return {
        parts: [called(full, { callId, tool: "file_change", input: { changes }, argument })],
        outcomes: [ended(full, callId, status !== "completed", "")],
      };
    }
    case "web_search":
      return partsOnly([called(full, { callId: item.id, tool: "web_search", input: { query: item.query } })]);
  }
};

const compactCodex: Compactor = (line, full = false) => {
  const parsed = CodexLineSchema.safeParse(line);
  if (!parsed.success) return nothing();
  const event = parsed.data;
  switch (event.type) {
    case "item.started":
      return partsOnly([startedCodexItem(event.item, full)]);
    case "item.completed":
      return completedCodexItem(event.item, full);
    case "turn.completed": {
      const { input_tokens, cached_input_tokens, output_tokens } = event.usage;
      return partsOnly([
        used("result", { input: input_tokens, cacheRead: cached_input_tokens, output: output_tokens }),
      ]);
    }
    case "turn.failed":
      return partsOnly([failure(event.error.message)]);
    case "error":
      return partsOnly([failure(event.message)]);
  }
};

const COMPACTORS: Record<Harness, Compactor | null> = {
  ClaudeCode: compactClaudeCode,
  Codex: compactCodex,
  OpenCode: compactOpenCode,
  PiDev: compactPi,
  MistralAgent: null,
  Gemini: null,
  Antigravity: null,
};

export const compactorOf = (harness: Harness): Compactor | null => COMPACTORS[harness];

export const ReportedCostSchema = z.union([z.enum(["None", "Unknown"]), z.coerce.number()]);
export type ReportedCost = z.infer<typeof ReportedCostSchema>;

const knownCost = (costMicroUsd: number): ReportedCost =>
  Number.isSafeInteger(costMicroUsd) && costMicroUsd >= 0 ? costMicroUsd : "Unknown";

export const addCost = (sum: ReportedCost, cost: ReportedCost): ReportedCost => {
  if (sum === "None") return cost;
  if (cost === "None") return sum;
  if (sum === "Unknown" || cost === "Unknown") return "Unknown";
  return knownCost(sum + cost);
};

export const reportedCost = (parts: readonly CompactPart[]): ReportedCost =>
  parts
    .flatMap((part) => (part.kind === "Report" ? (part.usage?.costMicroUsd ?? []) : []))
    .map(knownCost)
    .reduce<ReportedCost>(addCost, "None");

export const HarnessResultSchema = z.enum(["Success", "StoppedAtToolCall"]);
export type HarnessResult = z.infer<typeof HarnessResultSchema>;
export type ReadHarnessResult = (line: unknown) => HarnessResult | null;

const ClaudeCodeSuccessSchema = z.object({
  type: z.literal("result"),
  subtype: z.literal("success"),
  is_error: z.literal(false),
  stop_reason: z.string().nullish(),
});

const claudeCodeResult: ReadHarnessResult = (line) => {
  const parsed = ClaudeCodeSuccessSchema.safeParse(line);
  if (!parsed.success) return null;
  return parsed.data.stop_reason === "tool_use" ? "StoppedAtToolCall" : "Success";
};

const CodexSuccessSchema = z.object({ type: z.literal("turn.completed") });

const OpenCodeSuccessSchema = z.object({
  type: z.literal("step_finish"),
  part: z.object({ reason: z.literal("stop") }),
});

const PiAgentEndSchema = z.object({
  type: z.literal("agent_end"),
  messages: z.array(z.object({ stopReason: z.string().optional() })),
});

const piResult: ReadHarnessResult = (line) => {
  const parsed = PiAgentEndSchema.safeParse(line);
  return parsed.success && parsed.data.messages.at(-1)?.stopReason === "stop" ? "Success" : null;
};

const HARNESS_RESULTS: Record<Harness, ReadHarnessResult | null> = {
  ClaudeCode: claudeCodeResult,
  Codex: (line) => (CodexSuccessSchema.safeParse(line).success ? "Success" : null),
  OpenCode: (line) => (OpenCodeSuccessSchema.safeParse(line).success ? "Success" : null),
  PiDev: piResult,
  MistralAgent: null,
  Gemini: null,
  Antigravity: null,
};

export const harnessResultOf = (harness: Harness): ReadHarnessResult | null => HARNESS_RESULTS[harness];
