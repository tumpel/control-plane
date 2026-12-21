import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { TenantApiProtocol } from "@tumpel/schemas";
import { newId } from "../src/id.ts";
import {
  serveTenantRequest,
  type TenantHandlers,
  type TenantInput,
  type TenantRequest,
  type TenantResponse,
  REPLACED_WORKER_TENANT_API_VERSION,
  tenantApi,
  tenantSkewed,
} from "../src/tenant-api.ts";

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
  "hostMessage",
  "prepareOffer",
]) {
  for (const version of [TenantApiProtocol.Oldest, REPLACED_WORKER_TENANT_API_VERSION - 1]) {
    test(`the tenant durable object refuses ${operation} at Tenant API version ${version}`, async () => {
      assert.deepEqual(await serve({ tenantApiVersion: version, operation, input: {} }), {
        response: {
          refusal: "TenantApiVersionUnsupported",
          oldestTenantApiVersion: REPLACED_WORKER_TENANT_API_VERSION,
          tenantApiVersion: TenantApiProtocol.Version,
        },
        resets: 0,
      });
    });
  }

  test(`the tenant durable object still takes ${operation} from the replaced Worker during a deploy`, async () => {
    const { response, resets } = await serve({
      tenantApiVersion: REPLACED_WORKER_TENANT_API_VERSION,
      operation,
      input: {},
    });
    assert.equal("refusal" in response && response.refusal, "TenantRequestInvalid");
    assert.equal(resets, 0);
  });
}

test("the tenant durable object serves a real host frame from the replaced Worker", async () => {
  const frames: TenantInput<"hostMessage">[] = [];
  const message = { type: "BoxGone", sessionId: "s1", boxId: "b1" } as const;
  const response = await serveTenantRequest(
    {
      tenantApiVersion: REPLACED_WORKER_TENANT_API_VERSION,
      operation: "hostMessage",
      input: { tenantId: "t1", hostId: "h1", message },
    },
    {
      hostMessage: (input) => {
        frames.push(input);
        return { reply: null };
      },
    } as TenantHandlers,
    () => assert.fail("a frame from the replaced Worker must not reset the instance"),
  );
  assert.deepEqual(frames, [{ tenantId: "t1", hostId: "h1", message }]);
  assert.equal("refusal" in response, false);
});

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

test("the Worker sends the ownership version and translates a stale receiver's refusal", async (t) => {
  const tenantId = newId();
  const input: TenantInput<"createSecretSet"> = {
    tenantId,
    caller: { kind: "Turn", sessionId: newId(), turnId: newId() },
    secretSet: { name: "must-not-write", secrets: [] },
    githubUser: null,
    now: 1,
  };
  const handle = t.mock.fn(
    async (_request: TenantRequest): Promise<TenantResponse> => ({
      refusal: "TenantApiVersionUnsupported",
      oldestTenantApiVersion: TenantApiProtocol.Oldest,
      tenantApiVersion: TenantApiProtocol.Version,
    }),
  );
  const answered = await tenantApi({ getByName: () => ({ handle }) }, tenantId)
    .call("createSecretSet", input)
    .then(() => assert.fail("a stale instance served the call"), tenantSkewed);
  assert.equal(handle.mock.callCount(), 1);
  assert.deepEqual(handle.mock.calls[0]?.arguments, [
    { tenantApiVersion: TenantApiProtocol.Version, operation: "createSecretSet", input },
  ]);
  assert.equal(answered.status, 503);
  assert.equal(answered.headers.get("retry-after"), "30");
  assert.equal((await answered.json()).code, "DeployInProgress");
});
