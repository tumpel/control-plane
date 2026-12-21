import assert from "node:assert/strict";
import { test } from "node:test";
import { DeleteSessionResultSchema, PrebuildPageSchema, PrebuildSchema } from "@tumpel/schemas";
import { z } from "zod";
import { failsSnapshot, inWorld, snapshotAsked, TENANT_ID } from "./harness/snapshots.ts";

const HeldSchema = z.object({ prebuild: PrebuildSchema.nullable() });

test("deleting a build session retires its prebuild and the next start builds a new one", async () => {
  await inWorld(async (world, host) => {
    const read = async (path: string): Promise<z.infer<typeof PrebuildPageSchema>> => {
      const response = await world.fetch(world.owner, "GET", path);
      assert.equal(response.status, 200, await response.clone().text());
      return PrebuildPageSchema.parse(await response.json());
    };

    await world.startPrebuild();
    const build = host.takeOffer();
    await host.claims(build);
    await host.completes(build);
    await failsSnapshot(host, snapshotAsked(host, build.sessionId).snapshotId);
    const [retired] = (await read("/v1/prebuilds")).items;
    assert.ok(retired);
    const { repository, inputDigest, guestImageDigest, prebuildId } = retired;
    const held = async (): Promise<string | undefined> =>
      HeldSchema.parse(
        await world.call("heldPrebuild", { tenantId: TENANT_ID, key: { repository, inputDigest, guestImageDigest } }),
      ).prebuild?.prebuildId;

    const { deleted } = DeleteSessionResultSchema.parse(
      await world.call("deleteSession", { tenantId: TENANT_ID, sessionId: build.sessionId }),
    );
    assert.equal(deleted.kind, "Deleted");

    assert.equal((await world.fetch(world.owner, "GET", `/v1/prebuilds/${prebuildId}`)).status, 404);
    assert.deepEqual((await read("/v1/prebuilds")).items, []);
    assert.deepEqual((await read("/v1/prebuilds/latest")).items, []);
    assert.equal(await held(), undefined);

    await world.startPrebuild();
    host.takeOffer();
    const [rebuilt] = (await read("/v1/prebuilds")).items;
    assert.ok(rebuilt);
    assert.notEqual(rebuilt.prebuildId, prebuildId);
    assert.equal(await held(), rebuilt.prebuildId);
  });
});
