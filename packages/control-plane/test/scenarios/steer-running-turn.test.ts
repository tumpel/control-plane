import assert from "node:assert/strict";
import { test } from "node:test";
import { PrepareOfferResultSchema, StartedSessionSchema, SteerSchema } from "@tumpel/schemas";
import { TENANT_ID, World } from "./harness/world.ts";
import { mcpPersona } from "./signal-fixtures.ts";

test("a steer on a running turn is stored Pending in one row and two index entries, and the harness hook takes it as Delivered in one write", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({ personaId, repository: "https://github.com/acme/app", model: "opus", prompt: "fix the build" }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  const { turn } = StartedSessionSchema.parse(await started.json());
  const offer = host.takeOffer();
  assert.equal(offer.turnId, turn.turnId);
  const { prepared } = PrepareOfferResultSchema.parse(
    await world.call("prepareOffer", {
      tenantId: TENANT_ID,
      turnId: offer.turnId,
      hostId: host.hostId,
      now: Date.now(),
    }),
  );
  assert.equal(prepared.kind, "Ready");
  const inbox = prepared.credential.connectors.find(({ connectorId }) => connectorId === "steer");
  assert.ok(inbox);
  await host.claims(offer);
  const listSteers = async () => {
    const response = await world.fetch(world.owner, "GET", `/v1/turns/${offer.turnId}/steers`);
    assert.equal(response.status, 200);
    return SteerSchema.array().parse(await response.json());
  };

  const beforeSteer = world.tenantRowsWritten();
  const sent = await world.fetch(
    world.owner,
    "POST",
    `/v1/turns/${offer.turnId}/steers`,
    JSON.stringify({ prompt: "run the tests first" }),
  );
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal(world.tenantRowsWritten() - beforeSteer, 3);
  const steer = SteerSchema.parse(await sent.json());
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT * FROM steers")
      .toArray()
      .map((row) => ({ ...row })),
    [
      {
        steer_id: steer.steerId,
        turn_id: offer.turnId,
        prompt: "run the tests first",
        created_at: steer.createdAt,
        delivered: 0,
      },
    ],
  );
  assert.deepEqual(
    (await listSteers()).map(({ prompt, state }) => ({ prompt, state })),
    [{ prompt: "run the tests first", state: "Pending" }],
  );

  const beforeHook = world.tenantRowsWritten();
  const hook = await world.request(new URL(inbox.url).pathname, {
    method: "POST",
    headers: { authorization: `Bearer ${inbox.tokenCredential}`, "x-tumpel-steer": "PostToolUse" },
  });
  assert.equal(hook.status, 200, await hook.clone().text());
  assert.deepEqual(await hook.json(), {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: "The person steering this turn says:\n\nrun the tests first",
    },
  });
  assert.equal(world.tenantRowsWritten() - beforeHook, 1);
  assert.deepEqual(
    (await listSteers()).map(({ steerId, state }) => ({ steerId, state })),
    [{ steerId: steer.steerId, state: "Delivered" }],
  );
});
