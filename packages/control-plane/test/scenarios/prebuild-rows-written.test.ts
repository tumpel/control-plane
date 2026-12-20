import assert from "node:assert/strict";
import { test } from "node:test";
import { PrebuildPageSchema } from "@tumpel/list-schemas";
import { PrebuildFailureSchema, PrebuildSchema } from "@tumpel/schemas";
import { z } from "zod";
import { failsSnapshot, inWorld, snapshotAsked, TENANT_ID } from "./harness/snapshot-chunks.ts";

const HeldSchema = z.object({ prebuild: PrebuildSchema.nullable() });

test("a prebuild that stores its layer and one whose upload fails write main's tenant rows", async () => {
  await inWorld(async (world, host) => {
    const written: Record<string, number> = {};
    const measure = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
      const before = world.tenantRowsWritten();
      const result = await run();
      written[step] = world.tenantRowsWritten() - before;
      return result;
    };
    const read = async (path: string): Promise<unknown> => {
      const response = await world.fetch(world.owner, "GET", path);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };

    await measure("dispatch the first prebuild", () => world.startPrebuild());
    const build = host.takeOffer();
    await measure("claim the first build turn", () => host.claims(build));
    await measure("complete the first build turn", () => host.completes(build));
    await measure("store the first layer", () => host.answersSnapshot(build.sessionId));

    const done = await measure("read the stored prebuild", async () => {
      const [listed] = PrebuildPageSchema.parse(await read("/v1/prebuilds")).items;
      assert.ok(listed);
      const prebuild = PrebuildSchema.parse(await read(`/v1/prebuilds/${listed.prebuildId}`));
      assert.deepEqual(
        PrebuildPageSchema.parse(await read("/v1/prebuilds/latest")).items.map(({ prebuildId }) => prebuildId),
        [prebuild.prebuildId],
      );
      const { repository, inputDigest, guestImageDigest } = prebuild;
      const held = HeldSchema.parse(
        await world.call("heldPrebuild", { tenantId: TENANT_ID, key: { repository, inputDigest, guestImageDigest } }),
      );
      assert.equal(held.prebuild?.prebuildId, prebuild.prebuildId);
      return prebuild;
    });
    assert.equal(done.status.state, "Done");

    await measure("dispatch the second prebuild", () => world.startPrebuild());
    const failing = host.takeOffer();
    await measure("claim the second build turn", () => host.claims(failing));
    await measure("complete the second build turn", () => host.completes(failing));
    const request = snapshotAsked(host, failing.sessionId);
    await measure("fail the second layer upload", () => failsSnapshot(host, request.snapshotId));

    const failure = await measure("read the failed prebuild", async () => {
      const page = PrebuildPageSchema.parse(await read("/v1/prebuilds?state=Failed"));
      const [failed] = page.items;
      assert.ok(failed);
      assert.equal(page.items.length, 1);
      return PrebuildFailureSchema.parse(await read(`/v1/prebuilds/${failed.prebuildId}/failure`));
    });
    assert.equal(failure.phase, "Upload");

    assert.deepEqual(written, {
      "dispatch the first prebuild": 32,
      "claim the first build turn": 12,
      "complete the first build turn": 4,
      "store the first layer": 22,
      "read the stored prebuild": 0,
      "dispatch the second prebuild": 32,
      "claim the second build turn": 12,
      "complete the second build turn": 4,
      "fail the second layer upload": 31,
      "read the failed prebuild": 0,
    });
  });
});
