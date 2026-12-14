import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { type TestContext, test } from "node:test";
import { HostFrameSchema, SecretSetSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { TENANT_OPERATIONS } from "../../src/tenant-api.ts";
import { type Known, loadedTenant } from "./harness/loaded-tenant.ts";
import { TENANT_ID, tracksWork, type World } from "./harness/world.ts";

const ROW_BUDGET = 110;
const STORE_CALL_BUDGET = 4;
const MEASURED_ON_THEIR_OWN = new Set(["hostMessage", "listSessions"]);

type Def = { type: string } & Record<string, unknown>;

const STRINGS = [
  "x",
  "00000000-0000-4000-8000-000000000000",
  "https://scenario.test/x",
  "2026-11-21T11:00:00.000Z",
  "a".repeat(64),
  "x@scenario.test",
  "main",
  "A",
  "gh/acme/app",
  "a".repeat(87),
  ".github/workflows/ci.yml",
  "tenant_abc",
  "a".repeat(22),
];

const defOf = (schema: unknown): Def => (schema as { _zod: { def: Def } })._zod.def;

const generate = (schema: unknown, known: Known, key: string): unknown => {
  const def = defOf(schema);
  const accepts = (value: unknown) => (schema as z.ZodType).safeParse(value).success;
  const first = (candidates: unknown[]) => {
    const found = candidates.find(accepts);
    if (found === undefined) throw new Error(`no value for ${def.type} at ${key}`);
    return found;
  };
  if (key in known && accepts(known[key])) return known[key];
  switch (def.type) {
    case "string":
      return first(STRINGS);
    case "number":
    case "int": {
      const limits = ((def.checks ?? []) as { _zod: { def: { value?: unknown } } }[]).flatMap((check) => {
        const value = check._zod.def.value;
        return typeof value === "number" ? [value, value + 1, value - 1] : [];
      });
      return first([...limits, 1, 0, 2, 8, 100, 1024, 4096, 65536, Date.now()]);
    }
    case "boolean":
      return first([true, false]);
    case "enum":
      return Object.values(def.entries as Record<string, unknown>)[0];
    case "literal":
      return (def.values as unknown[])[0];
    case "null":
      return null;
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [name, field] of Object.entries(def.shape as Record<string, unknown>)) {
        if (defOf(field).type === "optional") continue;
        out[name] = generate(field, known, name);
      }
      return out;
    }
    case "array": {
      if (accepts([])) return [];
      return [generate(def.element, known, key)];
    }
    case "record":
      return {};
    case "optional":
      return generate(def.innerType, known, key);
    case "nullable":
      return generate(def.innerType, known, key);
    case "default":
    case "readonly":
    case "catch":
    case "nonoptional":
      return generate(def.innerType, known, key);
    case "pipe":
      return generate(def.in, known, key);
    case "lazy":
      return generate((def.getter as () => unknown)(), known, key);
    case "union": {
      for (const option of def.options as unknown[]) {
        const value = generate(option, known, key);
        if (accepts(value)) return value;
      }
      throw new Error(`no union member accepts a generated value at ${key}`);
    }
    case "intersection":
      return { ...(generate(def.left, known, key) as object), ...(generate(def.right, known, key) as object) };
    default:
      return first([undefined, null, {}, [], "x", 1]);
  }
};

const DESTRUCTIVE = /^(delete|archive|forget|revoke|remove|stop|cancel|clear|purge|disconnect|restore)/;

type Result = { label: string; rows: number; calls: number };

const counted = async (
  t: TestContext,
  world: World,
  name: string,
  build: () => unknown,
  results: Result[],
  broken: string[],
  label = name,
): Promise<void> => {
  try {
    const input = build();
    await world.restartTenant();
    const work = tracksWork(t, world);
    await world.call(name, input).finally(() => {
      const { rows, calls } = work();
      results.push({ label, rows, calls: Object.values(calls).reduce((sum, count) => sum + count, 0) });
    });
  } catch (error) {
    broken.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

test("every Tenant API operation and host frame reads within its budget of rows and store calls once after a restart on a loaded tenant", {
  timeout: 900_000,
}, async (t) => {
  const loaded = await loadedTenant(t);
  const { world, host } = loaded;
  const secretSet = await world.fetch(
    world.owner,
    "POST",
    "/v1/secret-sets",
    JSON.stringify({ name: "setup", secrets: [] }),
  );
  const { secretSetId } = SecretSetSchema.parse(await secretSet.json());
  const setup = await world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId }));
  assert.equal(setup.status, 200, await setup.clone().text());
  const offer = await host.next("ClaudeSetupBoxOffer");
  const p256dh = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
  const known: Known = {
    ...loaded.known,
    secretSetIds: [secretSetId],
    url: "https://scenario.test/x",
    controlPlaneOrigin: "https://scenario.test",
    p256dh: Buffer.concat([
      Buffer.from([4]),
      Buffer.from(p256dh.x ?? "", "base64url"),
      Buffer.from(p256dh.y ?? "", "base64url"),
    ]).toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
    hosts: await world.hostRecords(),
    hostId: host.hostId,
    claudeSetupId: offer.claudeSetupId,
    boxId: offer.boxId,
  };
  const results: Result[] = [];
  const broken: string[] = [];
  const operations = Object.entries(TENANT_OPERATIONS)
    .filter(([name]) => !MEASURED_ON_THEIR_OWN.has(name))
    .sort(([a], [b]) => Number(DESTRUCTIVE.test(a)) - Number(DESTRUCTIVE.test(b)));
  for (const [name, operation] of operations) {
    await counted(t, world, name, () => generate(operation.input, known, name), results, broken);
  }
  const members = (defOf(HostFrameSchema.shape.message).getter as () => unknown)();
  for (const option of defOf(members).options as unknown[]) {
    const type = String((defOf((defOf(option).shape as Record<string, unknown>).type).values as unknown[])[0]);
    if (["TelemetryBatch", "TurnLine", "SnapshotUploadsRenew"].includes(type)) continue;
    const operation =
      type === "SupervisorUpdateStep" || type === "SupervisorUpdateFailed" ? "supervisorUpdate" : "hostMessage";
    await counted(
      t,
      world,
      operation,
      () => {
        const message = generate(option, known, "message");
        if (operation === "supervisorUpdate") return { hostId: known.hostId, message };
        return { tenantId: TENANT_ID, hostId: known.hostId, message };
      },
      results,
      broken,
      `frame ${type}`,
    );
  }
  const over = results
    .filter(({ rows, calls }) => rows > ROW_BUDGET || calls > STORE_CALL_BUDGET)
    .map(({ label, rows, calls }) => `${label}: ${rows} rows, ${calls} store calls`);
  assert.deepEqual(over, [], `actions over ${ROW_BUDGET} rows or ${STORE_CALL_BUDGET} store calls`);
  assert.deepEqual(broken, [], `actions the test could not run:\n${broken.join("\n")}`);
});
