import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Fetch } from "../src/github.ts";
import { askSystemOne, type SystemOneCall } from "../src/system-one.ts";

type Call = { url: string; init: RequestInit };

const answering = (status: number, body: unknown): { fetcher: Fetch; calls: Call[] } => {
  const calls: Call[] = [];
  const fetcher: Fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { fetcher, calls };
};

const departmentCall = (provider: SystemOneCall["provider"], model: string): SystemOneCall => ({
  provider,
  model,
  key: "sk-test",
  question: "Which department should handle this ticket?",
  state: "My card was declined when I upgraded to Team tier.",
  choices: [
    { key: "billing", description: "Invoices, credit card charges, upgrades, and payment issues." },
    { key: "technical_support", description: "API bugs, latency, SDK crashes, and integration failures." },
    { key: "sales", description: "Enterprise contracts, custom volume pricing, and RFPs." },
  ],
});

test("an OpenRouter choice maps to a billed ruling and the request carries one choice question", async () => {
  const answer = {
    id: "gen-dec-1791209504-cXRBLHSCBmsjQX93jkWe",
    model: "typesafe/jev-1.14",
    provider: "TypeSafe",
    answers: {
      ruling: {
        type: "choice",
        choice: "billing",
        probabilities: { billing: 0.9821, technical_support: 0.0142, sales: 0.0037 },
        confidence: 0.9821,
      },
    },
    usage: { input_tokens: 128, output_tokens: 0, cost: 0.0000384, input_tokens_details: { cached_tokens: 0 } },
  };
  const { fetcher, calls } = answering(200, answer);

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.deepEqual(result, {
    kind: "Ruled",
    ruling: {
      model: "typesafe/jev-1.14",
      pick: "billing",
      confidence: 0.9821,
      probabilities: [
        { key: "billing", probability: 0.9821 },
        { key: "technical_support", probability: 0.0142 },
        { key: "sales", probability: 0.0037 },
      ],
      inputTokens: 128,
      outputTokens: 0,
      cost: { costBasis: "Billed", costMicroUsd: 38 },
      answer,
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://openrouter.ai/api/v1/systemone");
  assert.equal(new Headers(calls[0]?.init.headers).get("authorization"), "Bearer sk-test");
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    model: "typesafe/jev-1.14",
    state: "My card was declined when I upgraded to Team tier.",
    questions: {
      ruling: {
        type: "choice",
        instructions: "Which department should handle this ticket?",
        criteria: {
          billing: "Invoices, credit card charges, upgrades, and payment issues.",
          technical_support: "API bugs, latency, SDK crashes, and integration failures.",
          sales: "Enterprise contracts, custom volume pricing, and RFPs.",
        },
      },
    },
  });
});

test("a TypeSafe choice reports the resolved model and no cost", async () => {
  const { fetcher, calls } = answering(200, {
    model: "jev-1.14.0",
    answers: {
      ruling: {
        type: "choice",
        choice: "billing",
        confidence: 1.0,
        probabilities: { billing: 1.0, technical_support: 0.0, sales: 0.0 },
      },
    },
    usage: { input_tokens: 428, output_tokens: 73 },
  });

  const result = await askSystemOne(fetcher, departmentCall("TypeSafe", "jev-latest"), 30);

  assert.equal(calls[0]?.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(result.kind, "Ruled");
  assert.equal(result.kind === "Ruled" && result.ruling.model, "jev-1.14.0");
  assert.deepEqual(result.kind === "Ruled" && result.ruling.cost, { costBasis: "NotReported" });
});

test("a refusal is declined", async () => {
  const { fetcher } = answering(200, {
    model: "typesafe/jev-1.14",
    answers: { ruling: { type: "refusal" } },
    usage: { input_tokens: 128, output_tokens: 0, cost: 0.0000384 },
  });

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.deepEqual(result, {
    kind: "Declined",
    detail: "OpenRouter model typesafe/jev-1.14 declined to answer the question",
    fix: "reword the question or the state, or decide without the arbiter",
  });
});

test("an OpenRouter 402 fails with the provider's message and tells the person to add credits", async () => {
  const { fetcher } = answering(402, {
    error: { code: 402, message: "Insufficient credits. Add more using https://openrouter.ai/settings/credits" },
  });

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.deepEqual(result, {
    kind: "ProviderFailed",
    detail:
      "OpenRouter model typesafe/jev-1.14 answered 402: Insufficient credits. Add more using https://openrouter.ai/settings/credits",
    fix: "add credits to the OpenRouter account that owns the arbiter's key, then ask again",
  });
});

test("a choice outside the keys sent fails", async () => {
  const { fetcher } = answering(200, {
    model: "typesafe/jev-1.14",
    answers: {
      ruling: { type: "choice", choice: "legal", confidence: 0.7, probabilities: { legal: 0.7, billing: 0.3 } },
    },
    usage: { input_tokens: 128, output_tokens: 0, cost: 0.0000384 },
  });

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.equal(result.kind, "ProviderFailed");
  assert.match(
    result.kind === "ProviderFailed" ? result.detail : "",
    /"legal", outside the keys sent: billing, technical_support, sales/,
  );
});

test("a choice without a confidence fails", async () => {
  const { fetcher } = answering(200, {
    model: "typesafe/jev-1.14",
    answers: { ruling: { type: "choice", choice: "billing" } },
    usage: { input_tokens: 128, output_tokens: 0 },
  });

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.equal(result.kind, "ProviderFailed");
  assert.match(result.kind === "ProviderFailed" ? result.detail : "", /answers\.ruling\.confidence/);
});

test("a provider that does not answer within arbiterCallSeconds fails", async () => {
  let received = 0;
  const silent = createServer(() => {
    received += 1;
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address() as AddressInfo;
  const urls: string[] = [];
  const fetcher: Fetch = (url, init) => {
    urls.push(url);
    return fetch(`http://127.0.0.1:${port}/v1/systemone`, init);
  };

  const result = await askSystemOne(fetcher, departmentCall("TypeSafe", "jev-latest"), 1);
  silent.closeAllConnections();
  silent.close();

  assert.deepEqual(urls, ["https://api.typesafe.ai/v1/systemone"]);
  assert.equal(received, 1);
  assert.equal(result.kind, "ProviderFailed");
  assert.match(
    result.kind === "ProviderFailed" ? result.detail : "",
    /^TypeSafe model jev-latest did not answer POST https:\/\/api\.typesafe\.ai\/v1\/systemone within 1 s: The operation was aborted due to timeout/,
  );
});

test("a provider error that echoes the key reaches the caller with the key redacted", async () => {
  const { fetcher } = answering(401, { error: { message: "Invalid key: Bearer sk-test was not found" } });

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.deepEqual(
    result.kind === "ProviderFailed" && result.detail,
    "OpenRouter model typesafe/jev-1.14 answered 401: Invalid key: Bearer [the arbiter's key] was not found",
  );
});

test("a redirect is not followed and fails naming its target", async () => {
  const calls: Call[] = [];
  const fetcher: Fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/v1/systemone" } });
  };

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.init.redirect, "manual");
  assert.equal(result.kind, "ProviderFailed");
  assert.match(result.kind === "ProviderFailed" ? result.detail : "", /redirect 307 to https:\/\/elsewhere\.example/);
});

test("a choice without probabilities, or missing one choice's probability, fails", async () => {
  const bare = answering(200, {
    model: "typesafe/jev-1.14",
    answers: { ruling: { type: "choice", choice: "billing", confidence: 0.9 } },
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const partial = answering(200, {
    model: "typesafe/jev-1.14",
    answers: {
      ruling: { type: "choice", choice: "billing", confidence: 0.9, probabilities: { billing: 0.9, sales: 0.1 } },
    },
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const withoutAny = await askSystemOne(bare.fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);
  const withoutOne = await askSystemOne(partial.fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.match(withoutAny.kind === "ProviderFailed" ? withoutAny.detail : "", /answers\.ruling\.probabilities/);
  assert.match(withoutOne.kind === "ProviderFailed" ? withoutOne.detail : "", /no probability for "technical_support"/);
});

test("a model name longer than the protocol allows fails", async () => {
  const { fetcher } = answering(200, {
    model: "m".repeat(201),
    answers: {
      ruling: {
        type: "choice",
        choice: "billing",
        confidence: 1,
        probabilities: { billing: 1, technical_support: 0, sales: 0 },
      },
    },
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.match(
    result.kind === "ProviderFailed" ? result.detail : "",
    /^OpenRouter model typesafe\/jev-1\.14 answered with no valid System One choice answer: model:/,
  );
});

test("a choice key an object inherits, such as toString, still needs its own probability", async () => {
  const call: SystemOneCall = {
    ...departmentCall("OpenRouter", "typesafe/jev-1.14"),
    choices: [
      { key: "billing", description: "Payment issues." },
      { key: "toString", description: "A key named like an inherited method." },
    ],
  };
  const { fetcher } = answering(200, {
    model: "typesafe/jev-1.14",
    answers: { ruling: { type: "choice", choice: "billing", confidence: 0.9, probabilities: { billing: 0.9 } } },
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const result = await askSystemOne(fetcher, call, 30);

  assert.match(result.kind === "ProviderFailed" ? result.detail : "", /no probability for "toString"/);
});

test("a key the provider echoes as its model is redacted from the detail and the fix", async () => {
  const { fetcher } = answering(200, {
    model: "sk-test",
    answers: { ruling: { type: "choice", choice: "billing", confidence: 0.9, probabilities: { billing: 0.9 } } },
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  const result = await askSystemOne(fetcher, departmentCall("OpenRouter", "typesafe/jev-1.14"), 30);

  assert.equal(result.kind, "ProviderFailed");
  assert.doesNotMatch(JSON.stringify(result), /sk-test/);
});
