import assert from "node:assert/strict";
import type { TestContext } from "node:test";

const ANALYTICS_SQL = "https://api.cloudflare.com/client/v4/accounts/scenario/analytics_engine/sql";

export const ANALYTICS_VARS = { METRICS_ACCOUNT_ID: "scenario", METRICS_READ_TOKEN: "scenario" };

export const answersAnalytics = (t: TestContext, answers: Record<string, unknown>[][]): string[] => {
  const requests: string[] = [];
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    if (input !== ANALYTICS_SQL) return outbound(input, init);
    const data = answers.shift();
    assert.ok(data, `the scenario holds no Analytics Engine answer for ${String(init?.body)}`);
    requests.push(String(init?.body));
    return Promise.resolve(Response.json({ data }));
  });
  return requests;
};
