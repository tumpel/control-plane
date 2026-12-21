import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteSessionResultSchema, PrebuildPageSchema, PrebuildSchema } from "@tumpel/schemas";
import { failsSnapshot, inWorld, snapshotAsked, TENANT_ID } from "./harness/snapshots.ts";
import { PRINCIPAL_ID } from "./harness/world.ts";

test("a prebuild keeps its starter and stays readable after its build session is deleted", async () => {
  await inWorld(async (world, host) => {
    const read = async (path: string): Promise<unknown> => {
      const response = await world.fetch(world.owner, "GET", path);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    await world.startPrebuild();
    const build = host.takeOffer();
    await host.claims(build);
    await host.completes(build);
    await failsSnapshot(host, snapshotAsked(host, build.sessionId).snapshotId);
    const [started] = PrebuildPageSchema.parse(await read("/v1/prebuilds")).items;
    assert.ok(started);

    const { deleted } = DeleteSessionResultSchema.parse(
      await world.call("deleteSession", { tenantId: TENANT_ID, sessionId: build.sessionId }),
    );
    assert.equal(deleted.kind, "Deleted");
    assert.deepEqual(world.tenantSql().exec("SELECT prebuild_id FROM prebuild_sessions").toArray(), []);

    const kept = PrebuildSchema.parse(await read(`/v1/prebuilds/${started.prebuildId}`));
    assert.deepEqual(kept.startedBy, { kind: "Person", principalId: PRINCIPAL_ID });
    assert.deepEqual(
      PrebuildPageSchema.parse(await read("/v1/prebuilds")).items.map(({ prebuildId }) => prebuildId),
      [started.prebuildId],
    );
  });
});
