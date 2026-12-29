import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type ArbiterEnv, askArbiter } from "./ask-arbiter.ts";

const ARBITER = {
  arbiterId: "arbiter",
  tenantId: "tenant",
  name: "judge",
  provider: "TypeSafe",
  model: "model",
  secretSetId: "set",
  createdAt: 1,
  updatedAt: 1,
};

const stepsOf = async (t: TestContext, recorded: boolean, published = recorded): Promise<string[]> => {
  const steps: string[] = [];
  const answers = { ruling: { type: "choice", choice: "Yes", confidence: 1, probabilities: { Yes: 1, No: 0 } } };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ model: "model", answers, usage: { input_tokens: 1, output_tokens: 1 } }),
  );
  const handle: ReturnType<ArbiterEnv["TENANT"]["getByName"]>["handle"] = async ({ operation, input }) => {
    if (operation === "arbiterKey") return { result: { found: { kind: "Found", arbiter: ARBITER, key: "key" } } };
    if (operation === "publishRuling") {
      steps.push("published");
      return { result: { published } };
    }
    steps.push(`recorded ${(input as { ruling: { document: { key: string } } }).ruling.document.key}`);
    return { result: { recorded } };
  };
  const env: ArbiterEnv = {
    TENANT: { getByName: () => ({ handle }) },
    TENANT_METRICS: { getByName: () => ({ recordBuiltIn: async () => undefined }) },
    STORE: {
      put: (async (key: string) => steps.push(`stored ${key}`)) as never,
      delete: (async (key: string) => steps.push(`deleted ${key}`)) as never,
    },
    SYSTEM_ONE_BASE: { TypeSafe: "https://arbiter.test", OpenRouter: "https://arbiter.test" },
    ARBITER_CALL_SECONDS: 1,
  };
  const { kind } = await askArbiter(env, {
    tenantId: "tenant",
    principalId: "principal",
    origin: { kind: "Person", principalId: "principal" },
    arbiterId: "arbiter",
    question: "Next?",
    state: "state",
    choices: ["Yes", "No"].map((key) => ({ key, description: key })),
    documentPrefix: "tenant/rulings/",
  });
  return [...steps, kind].map((step) => step.replace(/\/[^/]+\.json$/, ""));
};

const WRITTEN = ["recorded tenant/rulings", "stored tenant/rulings", "published"];

test("a ruling is recorded before its document is written, and published after", async (t) => {
  assert.deepEqual(await stepsOf(t, true), [...WRITTEN, "Ruled"]);
});

test("a ruling that is deleted while its document is written takes the document with it", async (t) => {
  assert.deepEqual(await stepsOf(t, true, false), [...WRITTEN, "deleted tenant/rulings", "NotFound"]);
});

test("a ruling that is not recorded leaves no document", async (t) => {
  assert.deepEqual(await stepsOf(t, false), ["recorded tenant/rulings", "NotFound"]);
});
