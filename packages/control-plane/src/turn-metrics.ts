import type { CostBasisSchema, TurnPointSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { defaultEntry } from "./harness-catalog.ts";

type CostBasis = z.infer<typeof CostBasisSchema>;
type TurnPoint = z.infer<typeof TurnPointSchema>;

const COST_METRIC = "turn.cost";

export const costTurnIds = (turns: readonly TurnPoint[]): string[] => [
  ...new Set(turns.filter(({ metric }) => metric === COST_METRIC).map(({ turnId }) => turnId)),
];

export const costBasisOf = (harness: string, handedVariables: readonly string[]): CostBasis | undefined =>
  defaultEntry(harness)?.credentials.find(({ variable }) => handedVariables.includes(variable))?.costBasis;

export const stampTurnPoints = (
  turns: readonly TurnPoint[],
  hostId: string,
  handedVariables: ReadonlyMap<string, readonly string[]>,
): TurnPoint[] =>
  turns.flatMap((point) => {
    const dimensions: Record<string, string> = { ...point.dimensions, hostId };
    if (point.metric !== COST_METRIC) return [{ ...point, dimensions }];
    const handed = handedVariables.get(point.turnId) ?? [];
    const costBasis = costBasisOf(dimensions.harness ?? "", handed) ?? dimensions.costBasis;
    if (costBasis === "NotReported") return [];
    return [{ ...point, dimensions: costBasis === undefined ? dimensions : { ...dimensions, costBasis } }];
  });
