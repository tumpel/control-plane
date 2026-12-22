import type { TurnPointSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { defaultEntry, type HarnessCatalogEntry } from "./harness-catalog.ts";

type TurnPoint = z.infer<typeof TurnPointSchema>;
type CostBasis = HarnessCatalogEntry["credentials"][number]["costBasis"];

const COST_METRIC = "turn.cost";

export const costPoints = (turns: readonly TurnPoint[]): TurnPoint[] =>
  turns.filter(({ metric }) => metric === COST_METRIC);

export const costBasisOf = (harness: string, variableNames: readonly string[]): CostBasis | undefined =>
  defaultEntry(harness)?.credentials.find(({ variable }) => variableNames.includes(variable))?.costBasis;

export const stampTurnPoints = (
  turns: readonly TurnPoint[],
  hostId: string,
  bases: ReadonlyMap<string, CostBasis>,
): TurnPoint[] =>
  turns.flatMap((point) => {
    const dimensions: Record<string, string> = { ...point.dimensions, hostId };
    if (point.metric !== COST_METRIC) return [{ ...point, dimensions }];
    const costBasis = bases.get(point.turnId);
    if (costBasis === undefined) return [{ ...point, dimensions }];
    return costBasis === "NotReported" ? [] : [{ ...point, dimensions: { ...dimensions, costBasis } }];
  });
