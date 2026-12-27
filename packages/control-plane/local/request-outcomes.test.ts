import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TenantApiProtocol } from "@tumpel/schemas";
import { openWorker } from "./signed-in.ts";

const { answered, harness, origin, pass, request, signIn, tenant, worker } = await openWorker(1_000_000);

const SECOND = 1_000;

after(() => harness.close());

const outcome = async (response: Response) => {
  const { title } = (await response.json()) as { title?: string };
  return { status: response.status, title, retryAfter: response.headers.get("retry-after") };
};

const restarted = { status: 503, title: "Restarted during the request", retryAfter: "30" };

test("a request that a reset of the tenant ends gets 503 whatever the reset says, and a fault stays a 500", async () => {
  const { device } = await signIn("reset");
  const read = async () => outcome(await request("GET", "/v1/limits", device));
  await tenant("reset").endNext("Reset");
  harness.clearLogs();
  assert.deepEqual(await read(), restarted);
  const reason = "DurableObjectReset: Error: the platform reset the tenant";
  assert.ok(harness.getLogs().some(({ message }) => message.startsWith(reason)));
  await tenant("reset").endNext("Fault");
  assert.deepEqual(await read(), { status: 500, title: "Unexpected fault", retryAfter: null });
  assert.equal((await read()).status, 200);
});

test("a tenant still on older code answers 503 until the deploy reaches it, and restarts once every five seconds", async () => {
  const { device } = await signIn("rollout");
  const read = async () => outcome(await request("GET", "/v1/limits", device));
  const deploying = { status: 503, title: "Deploy in progress", retryAfter: "30" };
  const started = () => tenant("rollout").started();
  assert.equal((await read()).status, 200);
  await tenant("rollout").runOlderCode();
  await pass(5 * SECOND);

  assert.deepEqual([await read(), await started()], [restarted, 2]);
  assert.deepEqual([await read(), await read(), await started()], [deploying, deploying, 2]);
  const olderWorker = { tenantApiVersion: TenantApiProtocol.Version - 1, operation: "readLimits" };
  assert.ok("result" in (await tenant("rollout").handle({ ...olderWorker, input: { tenantId: "rollout" } })));
  await pass(5 * SECOND);
  assert.deepEqual([await read(), await started()], [restarted, 3]);

  await tenant("rollout").runDeployedCode();
  assert.equal((await read()).status, 200);
});

test("the request log names every operation the Worker serves by its published path", async () => {
  const document = readFileSync(fileURLToPath(import.meta.resolve("@tumpel/openapi/openapi.json")), "utf8");
  const { paths } = JSON.parse(document) as { paths: Record<string, object> };
  const issuerPaths = ["/.well-known/jwks.json", "/.well-known/openid-configuration"];
  const wrong: string[] = [];
  for (const [path, operations] of Object.entries(paths)) {
    const url = path.replace(/\{\w+\}/g, "Quiet%20River");
    for (const method of Object.keys(operations).map((name) => name.toUpperCase())) {
      harness.clearLogs();
      if (issuerPaths.includes(path)) await worker.fetch(`http://issuer.localhost${url}`);
      else await fetch(new URL(url, origin), { method, redirect: "manual" });
      const [line] = answered();
      if (line?.call !== `${method} ${path}`) wrong.push(`${method} ${path}: ${line?.call} ${line?.status}`);
    }
  }
  assert.deepEqual(wrong, [
    "POST /v1/connector-webhooks/{tenantId}/{connectorId}: Unrouted 404",
    "POST /v1/tools: Unrouted 404",
    "GET /v1/tools: Unrouted 404",
    "GET /v1/tools/{toolId}: Unrouted 404",
    "PATCH /v1/tools/{toolId}: Unrouted 404",
    "POST /v1/tools/{toolId}/versions: Unrouted 404",
    "GET /v1/tools/{toolId}/versions: Unrouted 404",
  ]);
});
