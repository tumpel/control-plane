import { z } from "zod";
import { type Refused, refuse } from "./http.ts";
import type { Outcome } from "./metrics-query.ts";

export interface AnalyticsEnv {
  METRICS_ACCOUNT_ID?: string;
  METRICS_READ_TOKEN?: string;
}

const AnswerSchema = z.object({ data: z.array(z.record(z.string(), z.unknown())) });

const analyticsUnconfigured = (): Refused =>
  refuse(503, {
    code: "StorageFailed",
    title: "Metrics storage is not configured",
    detail:
      "the control plane holds no METRICS_ACCOUNT_ID and METRICS_READ_TOKEN, so it cannot read the metrics dataset",
    fix: "the operator sets both with wrangler secret put, the token with Account Analytics Read",
  });

export const queryAnalytics = async (
  env: AnalyticsEnv,
  sql: string,
): Promise<Outcome<Record<string, unknown>[]>> => {
  const accountId = env.METRICS_ACCOUNT_ID;
  const token = env.METRICS_READ_TOKEN;
  if (accountId === undefined || token === undefined) return analyticsUnconfigured();
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: `${sql} FORMAT JSON`,
  });
  if (!response.ok) {
    throw new Error(
      `the Analytics Engine SQL API answered ${response.status} to a metrics query: ${(await response.text()).slice(0, 500)}`,
    );
  }
  const answer = AnswerSchema.safeParse(await response.json());
  if (!answer.success) {
    throw new Error(
      `the Analytics Engine SQL API answered a metrics query without a data array: ${answer.error.message}`,
    );
  }
  return { ok: true, value: answer.data.data };
};
