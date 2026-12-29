import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";
import { askArbiter, type RulingRecords } from "./arbiters.ts";
import type { Env } from "./index.ts";

const config = unstable_readConfig({ config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)) });

const question: Parameters<typeof askArbiter>[2] = {
  tenantId: "tenant",
  principalId: "principal",
  origin: { kind: "Person", principalId: "principal" },
  arbiterId: "arbiter",
  question: "Next?",
  state: "state",
  choices: ["Yes", "No"].map((key) => ({ key, description: key })),
  documentPrefix: "tenant/rulings/",
};

const asked = async (t: TestContext, recorded: boolean): Promise<string[]> => {
  const steps: string[] = [];
  const answers = { ruling: { type: "choice", choice: "Yes", confidence: 1, probabilities: { Yes: 1, No: 0 } } };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ model: "model", answers, usage: { input_tokens: 1, output_tokens: 1 } }),
  );
  const env = {
    STORE: { put: async (key: string) => steps.push(`stored ${key}`) },
    SYSTEM_ONE_BASE: { TypeSafe: "https://arbiter.test", OpenRouter: "https://arbiter.test" },
    TUMPEL_SETTINGS: config.vars.TUMPEL_SETTINGS,
  } as unknown as Env;
  const arbiter = { arbiterId: "arbiter", provider: "TypeSafe", model: "model" };
  const records = {
    arbiterKey: async () => ({ kind: "Found", arbiter, key: "key" }),
    recordRuling: ({ document }: { document: { key: string } }) => {
      steps.push(`recorded ${document.key}`);
      return recorded;
    },
    recordPoints: () => undefined,
  } as unknown as RulingRecords;
  const { kind } = await askArbiter(env, records, question);
  return [...steps, kind].map((step) => step.replace(/\/[^/]+\.json$/, ""));
};

test("the key of a ruling's document is recorded before the document is written", async (t) => {
  assert.deepEqual(await asked(t, true), ["recorded tenant/rulings", "stored tenant/rulings", "Ruled"]);
});

test("a ruling that is not recorded leaves no document", async (t) => {
  assert.deepEqual(await asked(t, false), ["recorded tenant/rulings", "NotFound"]);
});
