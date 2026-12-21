import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteSessionResultSchema, PrebuildPageSchema, PrebuildSchema } from "@tumpel/schemas";
import { failsSnapshot, inWorld, snapshotAsked, TENANT_ID } from "./harness/snapshots.ts";
import { PRINCIPAL_ID } from "./harness/world.ts";

test("a prebuild started before or after the starter migration stays readable once its build session is deleted", async () => {
  await inWorld(async (world, host) => {
    const read = async (path: string): Promise<unknown> => {
      const response = await world.fetch(world.owner, "GET", path);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const build = async (): Promise<string> => {
      await world.startPrebuild();
      const offer = host.takeOffer();
      await host.claims(offer);
      await host.completes(offer);
      await failsSnapshot(host, snapshotAsked(host, offer.sessionId).snapshotId);
      return offer.sessionId;
    };
    const deleted = async (sessionId: string): Promise<void> => {
      const { deleted } = DeleteSessionResultSchema.parse(
        await world.call("deleteSession", { tenantId: TENANT_ID, sessionId }),
      );
      assert.equal(deleted.kind, "Deleted");
    };

    const before = await build();
    const sql = world.tenantSql();
    sql.exec("DROP TRIGGER prebuild_sessions_record_starter");
    sql.exec("DROP TABLE prebuild_starters");
    sql.exec("DELETE FROM __migrations WHERE name = '0153_prebuild_starters'");
    await world.restartTenant();
    await deleted(before);
    await deleted(await build());

    assert.deepEqual(world.tenantSql().exec("SELECT prebuild_id FROM prebuild_sessions").toArray(), []);
    const { items } = PrebuildPageSchema.parse(await read("/v1/prebuilds"));
    assert.equal(items.length, 2);
    for (const { prebuildId } of items) {
      const kept = PrebuildSchema.parse(await read(`/v1/prebuilds/${prebuildId}`));
      assert.deepEqual(kept.startedBy, { kind: "Person", principalId: PRINCIPAL_ID });
    }
  });
});
