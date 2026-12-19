import assert from "node:assert/strict";
import { test } from "node:test";
import { PrebuildPageSchema } from "@tumpel/prebuild-schemas";
import { ProblemSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("prebuilds page by timestamp and ID after applying repository and persona filters", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const app = "https://github.com/acme/app";
  const docs = "https://github.com/acme/docs";
  const tools = "https://github.com/acme/tools";
  for (const [id, personaId, repository, createdAt, updatedAt] of [
    ["a", "writer", app, 1, 6],
    ["b", "writer", app, 2, 4],
    ["c", "writer", app, 2, 3],
    ["d", "reader", app, 3, 5],
    ["e", "reader", docs, 4, 4],
    ["f", "reader", tools, 1, 1],
    ["g", "writer", tools, 2, 2],
  ] as const) {
    world.tenantSql().exec(
      `INSERT INTO prebuilds (prebuild_id, persona_id, repository, default_branch, input_digest, guest_image_digest,
        config_source, head_sha, rootfs_key, state, started_at, log_url, created_at, updated_at)
        VALUES (?, ?, ?, 'main', ?, ?, 'RepositoryFile', 'head', 'rootfs',
          'Dispatched', '2026-01-01T00:00:00Z', 'https://tumpel.test/log', ?, ?)`,
      id,
      personaId,
      repository,
      "a".repeat(64),
      "b".repeat(64),
      createdAt,
      updatedAt,
    );
  }

  const list = async (query: Record<string, string>, path = "/v1/prebuilds") => {
    const response = await world.fetch(world.owner, "GET", `${path}?${new URLSearchParams(query)}`);
    assert.equal(response.status, 200, await response.clone().text());
    const { items, nextCursor } = PrebuildPageSchema.parse(await response.json());
    return { ids: items.map((item) => item.prebuildId), nextCursor };
  };
  const filter = { repository: "Acme/App", personaId: "writer", search: "ME/APP" };
  const first = await list({ ...filter, limit: "1" });
  assert.deepEqual(first.ids, ["c"]);
  assert.ok(first.nextCursor);
  assert.deepEqual(await list({ ...filter, limit: "2", after: first.nextCursor }), {
    ids: ["b", "a"],
    nextCursor: null,
  });
  assert.deepEqual((await list({ search: "APP", order: "CreatedAscending" })).ids, ["a", "b", "c", "d"]);
  assert.deepEqual((await list({ search: "app%" })).ids, []);
  assert.deepEqual((await list({ ...filter, order: "UpdatedAscending" })).ids, ["c", "b", "a"]);

  const order = "UpdatedDescending";
  const updated = await list({ ...filter, order, limit: "2" });
  assert.deepEqual(updated.ids, ["a", "b"]);
  assert.ok(updated.nextCursor);
  world.tenantSql().exec("UPDATE prebuilds SET updated_at = 9 WHERE prebuild_id = 'b'");
  assert.deepEqual(await list({ ...filter, order, after: updated.nextCursor }), { ids: ["c"], nextCursor: null });

  const invalid = await world.fetch(world.owner, "GET", "/v1/prebuilds?after=invalid");
  assert.equal(invalid.status, 400);
  assert.match(ProblemSchema.parse(await invalid.json()).detail, /after/);

  const latestPath = "/v1/prebuilds/latest";
  const latestQuery = { personaId: "reader", order: "UpdatedAscending", limit: "1" };
  const latest = await list(latestQuery, latestPath);
  assert.deepEqual(latest.ids, ["e"]);
  assert.ok(latest.nextCursor);
  assert.deepEqual(await list({ ...latestQuery, after: latest.nextCursor }, latestPath), {
    ids: ["d"],
    nextCursor: null,
  });
});
