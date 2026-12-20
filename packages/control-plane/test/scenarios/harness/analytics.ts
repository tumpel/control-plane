import type { TestContext } from "node:test";

const ACCOUNT_ID = "scenario";
const READ_TOKEN = "scenario";
const ANALYTICS_SQL = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/analytics_engine/sql`;

export const ANALYTICS_VARS = { METRICS_ACCOUNT_ID: ACCOUNT_ID, METRICS_READ_TOKEN: READ_TOKEN };

type Rows = Record<string, unknown>[];
export type AnalyticsAnswer = (sql: string) => Rows;

const FUNCTIONS = new Set([
  "argMax",
  "count",
  "floor",
  "format",
  "if",
  "length",
  "lengthUTF8",
  "max",
  "min",
  "startsWith",
  "sum",
  "toDateTime",
]);
const KEYWORDS = new Set(["AND", "AS", "FROM", "IN", "NOT", "OR", "WHERE"]);
const CLAUSE_END = /^\s+(ORDER BY|LIMIT|HAVING|FORMAT)\b/;

const outsideStrings = (sql: string): string =>
  sql.replace(/'(?:[^'\\]|\\.)*'/g, (literal) => `'${"_".repeat(literal.length - 2)}'`);

const groupKeys = (sql: string, plain: string, start: number): string[] => {
  const keys: string[] = [];
  let depth = 0;
  let key = "";
  for (let at = start; at < plain.length; at++) {
    const char = plain[at] ?? "";
    if (depth === 0 && (char === ")" || CLAUSE_END.test(plain.slice(at)))) break;
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      keys.push(key.trim());
      key = "";
      continue;
    }
    key += sql[at] ?? "";
  }
  return [...keys, key.trim()];
};

export const analyticsRefusal = (sql: string): string | null => {
  const plain = outsideStrings(sql);
  const [first = ""] = plain.trim().split(/\s+/);
  if (first.toUpperCase() !== "SELECT") return `sql parser error: Expected an SQL statement, found: ${first}`;
  for (const [, name = ""] of plain.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    if (!FUNCTIONS.has(name) && !KEYWORDS.has(name.toUpperCase()))
      return `unknown function call: ${name.toUpperCase()}`;
  }
  for (const group of plain.matchAll(/\bGROUP BY\s+/g)) {
    const named = groupKeys(sql, plain, group.index + group[0].length).find((key) => !/^\w+$/.test(key));
    if (named !== undefined) return `in the GROUP BY clause you may only provide column names: ${named}`;
  }
  return null;
};

const typeOf = (value: unknown): string => (typeof value === "number" ? "Float64" : "String");

const answered = (rows: Rows): Response =>
  Response.json({
    meta: Object.entries(rows[0] ?? {}).map(([name, value]) => ({ name, type: typeOf(value) })),
    data: rows,
    rows: rows.length,
    rows_before_limit_at_least: rows.length,
  });

const authenticationFailed = (): Response =>
  Response.json(
    {
      success: false,
      errors: [{ code: 9106, message: "Authentication failed (status: 400)" }],
      messages: [],
      result: null,
    },
    { status: 400 },
  );

export const answersAnalytics = (t: TestContext, answer: AnalyticsAnswer): string[] => {
  const requests: string[] = [];
  const outbound = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).endsWith("/analytics_engine/sql")) return outbound(input, init);
    const headers = new Headers(init?.headers);
    if (String(input) !== ANALYTICS_SQL || headers.get("authorization") !== `Bearer ${READ_TOKEN}`) {
      return Promise.resolve(authenticationFailed());
    }
    const sql = String(init?.body);
    requests.push(sql);
    const refusal = analyticsRefusal(sql);
    if (refusal !== null) {
      return Promise.resolve(
        new Response(`Input was invalid: ${refusal}`, { status: 422, headers: { "content-type": "text/plain" } }),
      );
    }
    return Promise.resolve(answered(answer(sql)));
  });
  return requests;
};

export const inTurn = (answers: Rows[]): AnalyticsAnswer => {
  const left = [...answers];
  return (sql) => {
    const rows = left.shift();
    if (rows === undefined) throw new Error(`the scenario holds no Analytics Engine answer for ${sql}`);
    return rows;
  };
};
