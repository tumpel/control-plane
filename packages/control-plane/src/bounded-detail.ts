import { TriggerStartRefusalSchema, TurnFailedEventSchema, TurnFailureSchema } from "@tumpel/schemas";

export const boundedTo = (max: number | null, detail: string): string =>
  max === null ? detail : detail.slice(0, max).toWellFormed();

export const turnFailureDetail = (detail: string): string =>
  boundedTo(TurnFailureSchema.shape.detail.maxLength, detail);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const storedEvent = (event: Record<string, unknown>): Record<string, unknown> => {
  const { model, modelNamed, ...rest } = event;
  const { detail, refusal } = rest;
  return {
    ...rest,
    ...(model === undefined || modelNamed === false ? {} : { model }),
    ...(typeof detail === "string" ? { detail: boundedTo(TurnFailedEventSchema.shape.detail.maxLength, detail) } : {}),
    ...(isRecord(refusal) && typeof refusal.detail === "string"
      ? { refusal: { ...refusal, detail: boundedTo(TriggerStartRefusalSchema.shape.detail.maxLength, refusal.detail) } }
      : {}),
  };
};
