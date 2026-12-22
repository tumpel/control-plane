import { TurnSendSchema } from "@tumpel/schemas";
import { parse as parseToml } from "smol-toml";
import { isObject, parseJsonc } from "./devcontainer.ts";
import type { ModelSettings } from "./harness-catalog.ts";

export type ModelSource = "Call" | "Persona" | "Harness";

export type RunModel = { model: string; model_source: ModelSource };

export const UNNAMED_MODEL = "default";

export const HARNESS_DEFAULT: RunModel = { model: UNNAMED_MODEL, model_source: "Harness" };

export const namedModel = ({ model, model_source }: RunModel): string | null =>
  model_source === "Harness" ? null : model;

export const runsAlike = (left: RunModel, right: RunModel): boolean =>
  left.model_source === "Call"
    ? right.model_source === "Call" && left.model === right.model
    : right.model_source !== "Call";

const parsed = (path: string, text: string): unknown => {
  if (!path.endsWith(".toml")) {
    const read = parseJsonc(text);
    return read.ok ? read.value : null;
  }
  try {
    return parseToml(text);
  } catch {
    return null;
  }
};

const valueAt = (settings: unknown, key: string): unknown =>
  key.split(".").reduce<unknown>((held, part) => (isObject(held) ? held[part] : undefined), settings);

export const modelIn = ({ path, keys }: ModelSettings, text: string): string | null => {
  const settings = parsed(path, text);
  const parts = keys.map((key) => valueAt(settings, key));
  if (!parts.every((part) => typeof part === "string" && part !== "")) return null;
  return TurnSendSchema.shape.model.safeParse(parts.join("/")).data ?? null;
};

export class SettingsUnreadError extends Error {}
