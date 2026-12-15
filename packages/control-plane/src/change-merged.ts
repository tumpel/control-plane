import { CHANGE_MERGED_METRIC, type MetricBatch } from "./metrics-store.ts";

export type MergedChange = { personaId: string; personaName: string; sessionId: string; repository: string };

export const changeMergedBatch = (merged: MergedChange, now: number): MetricBatch => ({
  instruments: [
    {
      metric: CHANGE_MERGED_METRIC,
      unit: "{change}",
      kind: "Sample",
      description: "A change merged into a session's repository, recorded when a ChangeMerged event arrives",
    },
  ],
  samples: [{ metric: CHANGE_MERGED_METRIC, at: new Date(now).toISOString(), value: 1, dimensions: { ...merged } }],
  turns: [],
});
