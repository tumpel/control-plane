import type { Env } from "./index.ts";
import { tenantApi } from "./tenant-api.ts";

const CHANGE_MERGED = {
  metric: "change.merged",
  unit: "{change}",
  kind: "Sample",
  description: "A change merged into a session's repository, recorded when a ChangeMerged event arrives",
} as const;

export type MergedChange = { repository: string; branch: string; baseSha: string; headSha: string };

export const recordChangeMerged = async (env: Env, tenantId: string, change: MergedChange): Promise<void> => {
  const now = Date.now();
  const repository = change.repository.toLowerCase();
  const { merged } = await tenantApi(env.TENANT, tenantId).call("changeMerged", {
    repository,
    branch: change.branch,
    commitRange: `${change.baseSha}..${change.headSha}`,
    now,
  });
  if (merged === null) return;
  await env.TENANT_METRICS.getByName(tenantId).record({
    instruments: [CHANGE_MERGED],
    samples: [
      {
        metric: CHANGE_MERGED.metric,
        at: new Date(now).toISOString(),
        value: 1,
        dimensions: {
          personaId: merged.personaId,
          personaName: merged.personaName,
          sessionId: merged.sessionId,
          repository,
        },
      },
    ],
    turns: [],
  });
};
