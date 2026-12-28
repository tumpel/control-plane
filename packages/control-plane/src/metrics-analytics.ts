import { z } from "zod";
import { refuse, withTimeout } from "./http.ts";
import type { Outcome } from "./metrics-query.ts";

export interface AnalyticsEnv {
  ANALYTICS_API_ORIGIN: string;
  METRICS_ACCOUNT_ID?: string;
  METRICS_READ_TOKEN?: string;
}

const REQUEST_TIMEOUT_MS = 10_000;

const AnswerSchema = z.object({ data: z.array(z.record(z.string(), z.unknown())) });

const CREDENTIALS = ["METRICS_ACCOUNT_ID", "METRICS_READ_TOKEN"] as const;

export const queryAnalytics = async (env: AnalyticsEnv, sql: string): Promise<Outcome<Record<string, unknown>[]>> => {
  const accountId = env.METRICS_ACCOUNT_ID;
  const token = env.METRICS_READ_TOKEN;
  if (accountId === undefined || token === undefined) {
    const missing = CREDENTIALS.filter((name) => env[name] === undefined).join(" and ");
    return refuse(500, {
      code: "UnexpectedFault",
      title: "Metrics analytics is not configured",
      detail: `this worker holds no ${missing}, so it cannot read the metrics dataset`,
      fix: "Contact your operator; this worker's analytics secrets are provisioned through tumpel/infra",
    });
  }
  return withTimeout(REQUEST_TIMEOUT_MS, async (signal) => {
    const response = await fetch(`${env.ANALYTICS_API_ORIGIN}/client/v4/accounts/${accountId}/analytics_engine/sql`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: `${sql} FORMAT JSON`,
      signal,
    });
    if (!response.ok) {
      return refuse(500, {
        code: "UnexpectedFault",
        title: "Metrics analytics refused the query",
        detail: `the Analytics Engine SQL API answered ${response.status} to a metrics query: ${(await response.text()).slice(0, 500)}`,
        fix: "Report this detail to your operator; the metrics query or this worker's analytics token needs a fix",
      });
    }
    const answer = AnswerSchema.safeParse(await response.json());
    if (!answer.success) {
      throw new Error(
        `the Analytics Engine SQL API answered a metrics query without a data array: ${answer.error.message}`,
      );
    }
    return { ok: true, value: answer.data.data };
  });
};
