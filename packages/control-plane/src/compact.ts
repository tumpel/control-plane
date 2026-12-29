import type { CompactTranscriptPartSchema, HarnessSchema } from "@tumpel/schemas";
import { z } from "zod";

export type CompactPart = z.infer<typeof CompactTranscriptPartSchema>;
export type Compactor = (line: unknown) => CompactPart[];

export type Harness = z.infer<typeof HarnessSchema>;

const TOOL_ARGUMENT_CHARS = 400;

const oneLine = (value: string): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > TOOL_ARGUMENT_CHARS ? `${flat.slice(0, TOOL_ARGUMENT_CHARS)}…` : flat;
};

const said = (text: string): CompactPart[] => (text === "" ? [] : [{ kind: "Text", text }]);

const called = (tool: string, argument: string): CompactPart => ({
  kind: "ToolCall",
  tool,
  argument: oneLine(argument),
});

const toolCall = (name: string, input: Record<string, unknown>): CompactPart => {
  const [first = ""] = Object.values(input);
  return called(name, typeof first === "string" ? first : JSON.stringify(first));
};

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

export const partsOf = (compact: Compactor, text: string, json: ParsedJson): CompactPart[] =>
  json.ok ? compact(json.value) : [unparsed(text)];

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
        z.object({ type: z.literal("tool_use"), name: z.string(), input: z.record(z.string(), z.unknown()) }),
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

const ClaudeCodeLineSchema = z.discriminatedUnion("type", [ClaudeCodeAssistantSchema, ClaudeCodeResultSchema]);

const compactClaudeCode = (line: unknown): CompactPart[] => {
  const parsed = ClaudeCodeLineSchema.safeParse(line);
  if (!parsed.success) return [];
  if (parsed.data.type === "result") {
    const models = Object.values(parsed.data.model_usage_since_last_result);
    const total = {
      input: sumOf(models, (model) => model.inputTokens),
      cacheRead: sumOf(models, (model) => model.cacheReadInputTokens),
      output: sumOf(models, (model) => model.outputTokens),
    };
    const costs = models.flatMap(({ costUSD }) => (costUSD === undefined ? [] : [costUSD]));
    const priced = models.length > 0 && costs.length === models.length;
    return [used("result", total, priced ? sumOf(costs, (cost) => cost) : undefined)];
  }
  return parsed.data.message.content.flatMap((block): CompactPart[] => {
    if ("text" in block) return said(block.text);
    if ("name" in block) return [toolCall(block.name, block.input)];
    return [];
  });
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
      z.object({ type: z.literal("toolCall"), name: z.string(), arguments: z.record(z.string(), z.unknown()) }),
      z.object({ type: z.string() }),
    ]),
  ),
  usage: PiUsageSchema,
});

const PiLineSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message_end"),
    message: z.union([
      PiAssistantSchema.extend({ errorMessage: z.string() }),
      PiAssistantSchema,
      z.object({ role: z.string() }),
    ]),
  }),
  z.object({
    type: z.literal("agent_end"),
    messages: z.array(z.union([PiAssistantSchema, z.object({ role: z.string() })])),
  }),
]);

const compactPi = (line: unknown): CompactPart[] => {
  const parsed = PiLineSchema.safeParse(line);
  if (!parsed.success) return [];
  if (parsed.data.type === "agent_end") {
    const usages = parsed.data.messages.flatMap((message) => ("usage" in message ? [message.usage] : []));
    const total = {
      input: sumOf(usages, (usage) => usage.input),
      cacheRead: sumOf(usages, (usage) => usage.cacheRead),
      output: sumOf(usages, (usage) => usage.output),
    };
    return [
      used(
        "result",
        total,
        sumOf(usages, (usage) => usage.cost.total),
      ),
    ];
  }
  const { message } = parsed.data;
  if (!("content" in message)) return [];
  const parts = message.content.flatMap((block): CompactPart[] => {
    if ("text" in block) return said(block.text.trim());
    if ("arguments" in block) return [toolCall(block.name, block.arguments)];
    return [];
  });
  return "errorMessage" in message ? [...parts, failure(message.errorMessage)] : parts;
};

const OpenCodeLineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), part: z.object({ text: z.string() }) }),
  z.object({
    type: z.literal("tool_use"),
    part: z.object({ tool: z.string(), state: z.object({ input: z.record(z.string(), z.unknown()) }) }),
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

const compactOpenCode = (line: unknown): CompactPart[] => {
  const parsed = OpenCodeLineSchema.safeParse(line);
  if (!parsed.success) return [];
  const event = parsed.data;
  switch (event.type) {
    case "text":
      return said(event.part.text.trim());
    case "tool_use":
      return [toolCall(event.part.tool, event.part.state.input)];
    case "step_finish": {
      const { input, output, cache } = event.part.tokens;
      return [used("step", { input, cacheRead: cache.read, output }, event.part.cost)];
    }
    case "error":
      return [failure("data" in event.error ? event.error.data.message : event.error.name)];
  }
};

const CodexStartedItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command_execution"), command: z.string() }),
  z.object({
    type: z.literal("mcp_tool_call"),
    server: z.string(),
    tool: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  }),
]);

const CodexCompletedItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agent_message"), text: z.string() }),
  z.object({ type: z.literal("file_change"), changes: z.array(z.object({ path: z.string(), kind: z.string() })) }),
  z.object({ type: z.literal("web_search"), query: z.string() }),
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

const compactCodexItem = (
  item: z.infer<typeof CodexStartedItemSchema> | z.infer<typeof CodexCompletedItemSchema>,
): CompactPart[] => {
  switch (item.type) {
    case "command_execution":
      return [called("command", item.command)];
    case "mcp_tool_call":
      return [toolCall(`${item.server}.${item.tool}`, item.arguments)];
    case "agent_message":
      return said(item.text.trim());
    case "file_change":
      return [called("file_change", item.changes.map(({ kind, path }) => `${kind} ${path}`).join(", "))];
    case "web_search":
      return [called("web_search", item.query)];
  }
};

const compactCodex = (line: unknown): CompactPart[] => {
  const parsed = CodexLineSchema.safeParse(line);
  if (!parsed.success) return [];
  const event = parsed.data;
  switch (event.type) {
    case "item.started":
    case "item.completed":
      return compactCodexItem(event.item);
    case "turn.completed": {
      const { input_tokens, cached_input_tokens, output_tokens } = event.usage;
      return [used("result", { input: input_tokens, cacheRead: cached_input_tokens, output: output_tokens })];
    }
    case "turn.failed":
      return [failure(event.error.message)];
    case "error":
      return [failure(event.message)];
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
