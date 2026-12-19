import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { TenantApiProtocol } from "@tumpel/schemas";
import { TenantApiProtocol as SecretOwnershipProtocol } from "@tumpel/secret-schemas";
import { serveTenantRequest, type TenantHandlers, TenantSkew, tenantApi, tenantSkewed } from "../src/tenant-api.ts";

const persona = {
  personaId: "p1",
  tenantId: "t1",
  name: "Reviewer",
  harness: "ClaudeCode",
  secretSetId: "s1",
  connectorIds: [],
  boxRetention: "Off",
  files: [],
  createdAt: 1,
  updatedAt: 1,
} as const;

const handlers = {
  getPersona: ({ personaId }) => ({ persona: personaId === "p1" ? persona : null }),
} as TenantHandlers;

const serve = async (request: unknown) => {
  let resets = 0;
  const response = await serveTenantRequest(request, handlers, () => {
    resets += 1;
  });
  await sleep(1);
  return { response, resets };
};

const getPersona = (tenantApiVersion: number, input: unknown = { tenantId: "t1", personaId: "p1" }) => ({
  tenantApiVersion,
  operation: "getPersona",
  input,
});

for (const version of [51, 52, TenantApiProtocol.Version]) {
  test(`the tenant durable object serves an operation on version ${version}`, async () => {
    assert.deepEqual(await serve(getPersona(version)), {
      response: { result: { persona } },
      resets: 0,
    });
  });
}

test("a newer version is refused and resets the stale instance", async () => {
  assert.deepEqual(await serve(getPersona(TenantApiProtocol.Version + 1)), {
    response: {
      refusal: "TenantApiVersionUnsupported",
      oldestTenantApiVersion: TenantApiProtocol.Oldest,
      tenantApiVersion: TenantApiProtocol.Version,
    },
    resets: 1,
  });
});

test("a version below the window is refused and keeps the instance", async () => {
  const { response, resets } = await serve(getPersona(TenantApiProtocol.Oldest - 1));
  assert.equal("refusal" in response && response.refusal, "TenantApiVersionUnsupported");
  assert.equal(resets, 0);
});

for (const operation of [
  "createPersona",
  "updatePersona",
  "patchPersona",
  "createSecretSet",
  "setSecretMember",
  "removeSecretMember",
]) {
  for (const version of [TenantApiProtocol.Version, SecretOwnershipProtocol.Version - 1]) {
    test(`the tenant durable object refuses ${operation} at Tenant API version ${version}`, async () => {
      assert.deepEqual(await serve({ tenantApiVersion: version, operation, input: {} }), {
        response: {
          refusal: "TenantApiVersionUnsupported",
          oldestTenantApiVersion: SecretOwnershipProtocol.Version,
          tenantApiVersion: SecretOwnershipProtocol.Version,
        },
        resets: 0,
      });
    });
  }
}

test("an unknown operation is refused and resets the stale instance", async () => {
  assert.deepEqual(await serve({ tenantApiVersion: TenantApiProtocol.Version, operation: "listGadgets", input: {} }), {
    response: { refusal: "TenantOperationUnknown", operation: "listGadgets" },
    resets: 1,
  });
});

test("an input that fails its schema is refused as invalid", async () => {
  const { response, resets } = await serve(getPersona(TenantApiProtocol.Version, { tenantId: "t1" }));
  assert.equal("refusal" in response && response.refusal, "TenantRequestInvalid");
  assert.equal(resets, 0);
});

test("the client turns a refusal from a stale instance into a retryable skew", async () => {
  const stale = tenantApi(
    { getByName: () => ({ handle: async () => ({ refusal: "TenantOperationUnknown", operation: "getPersona" }) }) },
    "t1",
  );
  await assert.rejects(stale.call("getPersona", { tenantId: "t1", personaId: "p1" }), TenantSkew);
  const answered = await stale
    .call("getPersona", { tenantId: "t1", personaId: "p1" })
    .then(() => assert.fail("a stale instance served the call"), tenantSkewed);
  assert.equal(answered.status, 503);
  assert.equal(answered.headers.get("retry-after"), "30");
  assert.equal((await answered.json()).code, "DeployInProgress");
});
