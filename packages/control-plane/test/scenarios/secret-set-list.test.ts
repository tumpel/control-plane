import assert from "node:assert/strict";
import { test } from "node:test";
import { SecretSetPageSchema, SecretSetSchema } from "@tumpel/list-schemas";
import { ProblemSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("secret sets filter by set or member name and walk each order with tied timestamps", async (t) => {
  const world = await World.open();
  t.after(() => world.close());

  const create = async (name: string, secrets: unknown[] = []) => {
    const response = await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name, secrets }));
    assert.equal(response.status, 200, await response.clone().text());
    return SecretSetSchema.parse(await response.json());
  };
  const list = async (params: Record<string, string>) => {
    const response = await world.fetch(world.owner, "GET", `/v1/secret-sets?${new URLSearchParams(params)}`);
    assert.equal(response.status, 200, await response.clone().text());
    return SecretSetPageSchema.parse(await response.json());
  };

  const first = await create("Zebra RELEASE");
  await world.tick(1);
  const second = await create("amber:release%");
  const third = await create("Mint", [{ kind: "Variable", name: "RELEASE_TOKEN", value: "private" }]);
  assert.equal(second.createdAt, third.createdAt);
  await world.tick(1);
  const updated = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/secret-sets/${first.secretSetId}`,
    JSON.stringify({ name: first.name }),
  );
  assert.equal(updated.status, 200, await updated.clone().text());

  const tied = [second.secretSetId, third.secretSetId].sort();
  const created = [first.secretSetId, ...tied];
  const byUpdate = [...tied, first.secretSetId];
  const byName = [second.secretSetId, third.secretSetId, first.secretSetId];
  for (const [order, ids] of Object.entries({
    CreatedAscending: created,
    CreatedDescending: created.toReversed(),
    UpdatedAscending: byUpdate,
    UpdatedDescending: byUpdate.toReversed(),
    NameAscending: byName,
    NameDescending: byName.toReversed(),
  })) {
    const params = { search: "rElEaSe", limit: "1", order };
    const one = await list(params);
    assert.ok(one.nextCursor);
    const two = await list({ ...params, after: one.nextCursor });
    assert.ok(two.nextCursor);
    const three = await list({ ...params, after: two.nextCursor });
    assert.equal(three.nextCursor, null);
    assert.deepEqual(
      [...one.items, ...two.items, ...three.items].map(({ secretSetId }) => secretSetId),
      ids,
    );
  }

  const page = await list({ search: "RELEASE" });
  assert.deepEqual(
    page.items.map(({ secretSetId }) => secretSetId),
    created.toReversed(),
  );
  assert.deepEqual(await list({ search: "%" }), { items: [second], nextCursor: null });
  assert.deepEqual(await list({ search: "missing" }), { items: [], nextCursor: null });

  const boundary = await list({ search: "release", limit: "1" });
  assert.ok(boundary.nextCursor);
  const removed = await world.fetch(world.owner, "DELETE", `/v1/secret-sets/${boundary.items[0]?.secretSetId}`);
  assert.equal(removed.status, 204);
  const next = await list({ search: "release", after: boundary.nextCursor });
  assert.deepEqual(
    next.items.map(({ secretSetId }) => secretSetId),
    created.toReversed().slice(1),
  );

  const invalid = await world.fetch(world.owner, "GET", "/v1/secret-sets?after=invalid");
  assert.equal(invalid.status, 400);
  assert.match(ProblemSchema.parse(await invalid.json()).detail, /^after:/);
});
