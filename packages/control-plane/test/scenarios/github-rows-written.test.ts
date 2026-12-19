import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { PersonaMetadataListSchema, TriggerSchema } from "@tumpel/schemas";
import { linkInstallation } from "../../src/github-store.ts";
import { newId } from "../../src/id.ts";
import { GITHUB_USER, INSTALLATION_ID, storeApp } from "./harness/github.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const WEBHOOK_SECRET = "sessions-webhook-secret";
const FIRST_LINK = 0;
const RECORD = { id: INSTALLATION_ID, account: { id: 900, login: "acme", type: "Organization" as const } };

const installationEvent = async (world: World, action: string): Promise<void> => {
  const body = JSON.stringify({ action, installation: RECORD, sender: { id: GITHUB_USER.id } });
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  const delivered = await world.request("/github/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "installation",
      "x-github-delivery": newId(),
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  });
  assert.equal(delivered.status, 204, await delivered.clone().text());
};

const written = async (world: World, step: () => Promise<unknown>): Promise<number> => {
  const before = world.db.sql.rowsWritten;
  await step();
  return world.db.sql.rowsWritten - before;
};

test("GitHub install, uninstall and trigger route upserts preserve central rows written", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await storeApp(world.db, "acme");
  const central = world.db as unknown as Parameters<typeof linkInstallation>[0];

  assert.equal(await written(world, () => installationEvent(world, "created")), 1, "installer recorded");
  assert.equal(
    await written(world, async () =>
      assert.equal((await linkInstallation(central, TENANT_ID, RECORD, Date.now())).kind, "Linked"),
    ),
    FIRST_LINK,
    "link inserts the row",
  );
  await world.tick(1_000);
  assert.equal(
    await written(world, () => linkInstallation(central, TENANT_ID, RECORD, Date.now())),
    3,
    "link again refreshes the row",
  );
  assert.equal(
    await written(world, async () =>
      assert.deepEqual(await linkInstallation(central, "tenant-other", RECORD, Date.now()), { kind: "OtherTenant" }),
    ),
    0,
    "another tenant links nothing",
  );
  assert.equal(await written(world, () => installationEvent(world, "suspend")), 3, "suspend");
  assert.equal(await written(world, () => installationEvent(world, "deleted")), 4, "uninstall");

  await installationEvent(world, "created");
  await linkInstallation(central, TENANT_ID, RECORD, Date.now());
  assert.equal(
    await written(world, async () => {
      const removed = await world.fetch(
        world.owner,
        "DELETE",
        `/v1/github-connection/installations/${INSTALLATION_ID}`,
      );
      assert.equal(removed.status, 204, await removed.clone().text());
    }),
    3,
    "disconnect",
  );

  const [persona] = PersonaMetadataListSchema.parse(
    await (await world.fetch(world.owner, "GET", "/v2/personas")).json(),
  );
  assert.ok(persona);
  const created = await world.fetch(
    world.owner,
    "POST",
    "/v1/triggers",
    JSON.stringify({
      name: "agent-review",
      source: { kind: "GitHub", event: "status", conditions: [{ field: "state", values: ["success", "failure"] }] },
      personaId: persona.personaId,
      model: "opus",
      prompt: "Review {{sha}}",
    }),
  );
  assert.equal(created.status, 200, await created.clone().text());
  const trigger = TriggerSchema.parse(await created.json());
  await world.tick(1_000);
  assert.equal(
    await written(world, async () => {
      const updated = await world.fetch(
        world.owner,
        "PATCH",
        `/v1/triggers/${trigger.triggerId}`,
        JSON.stringify({ source: { kind: "GitHub", event: "push", conditions: [{ field: "ref", values: ["main"] }] } }),
      );
      assert.equal(updated.status, 200, await updated.clone().text());
    }),
    8,
    "route upsert",
  );
  assert.equal(
    await written(world, async () => {
      const deleted = await world.fetch(world.owner, "DELETE", `/v1/triggers/${trigger.triggerId}`);
      assert.equal(deleted.status, 204, await deleted.clone().text());
    }),
    4,
    "route drop",
  );
});
