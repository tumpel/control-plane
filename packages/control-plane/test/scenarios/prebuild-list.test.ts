import assert from "node:assert/strict";
import { test } from "node:test";
import { PrebuildPageSchema, ProblemSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";
import { tool } from "./trigger-fixtures.ts";

test("prebuilds page by timestamp and ID after applying filters", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const app = "https://github.com/acme/app";
  const docs = "https://github.com/acme/docs";
  const tools = "https://github.com/acme/tools";
  for (const [id, personaId, repository, state, createdAt, updatedAt] of [
    ["a", "writer", app, "Dispatched", 1, 6],
    ["b", "writer", app, "Building", 2, 4],
    ["c", "writer", app, "Dispatched", 2, 3],
    ["d", "reader", app, "Building", 3, 5],
    ["e", "reader", docs, "Dispatched", 4, 4],
    ["f", "reader", tools, "Building", 1, 1],
    ["g", "writer", tools, "Dispatched", 2, 2],
  ] as const) {
    world.tenantSql().exec(
      `INSERT INTO prebuilds (prebuild_id, persona_id, repository, default_branch, input_digest, guest_image_digest,
        config_source, head_sha, rootfs_key, state, started_at, log_url, created_at, updated_at)
        VALUES (?, ?, ?, 'main', ?, ?, 'RepositoryFile', 'head', 'rootfs',
          ?, '2026-01-01T00:00:00Z', 'https://tumpel.test/log', ?, ?)`,
      id,
      personaId,
      repository,
      "a".repeat(64),
      "b".repeat(64),
      state,
      createdAt,
      updatedAt,
    );
    world.tenantSql().exec(
      `INSERT INTO sessions (session_id, principal_id, host_id, box_id, persona_id, repository, harness, harness_version,
        model, state, last_line_seq, endpoint, created_at, updated_at)
        VALUES (?, 'principal-builder', 'host', ?, ?, ?, 'ClaudeCode', '2.1.4', 'model', 'Archived', 0, '', ?, ?)`,
      `session-${id}`,
      `box-${id}`,
      personaId,
      repository,
      createdAt,
      updatedAt,
    );
    world
      .tenantSql()
      .exec(
        "INSERT INTO prebuild_sessions (prebuild_id, session_id, created_at) VALUES (?, ?, ?)",
        id,
        `session-${id}`,
        createdAt,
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

  const state = "Dispatched";
  assert.deepEqual((await list({ state })).ids, ["e", "g", "c", "a"]);
  const filtered = await list({ ...filter, state, limit: "1" });
  assert.deepEqual(filtered.ids, ["c"]);
  assert.ok(filtered.nextCursor);
  assert.deepEqual(await list({ ...filter, state, limit: "1", after: filtered.nextCursor }), {
    ids: ["a"],
    nextCursor: null,
  });
  const mcp = await tool(world, world.owner, "tumpel_prebuild_list", { ...filter, state, limit: 1 });
  assert.ok(mcp.ok, mcp.text);
  const page = PrebuildPageSchema.parse(JSON.parse(mcp.text));
  assert.deepEqual(
    page.items.map(({ prebuildId }) => prebuildId),
    filtered.ids,
  );
  assert.equal(page.nextCursor, filtered.nextCursor);

  const order = "UpdatedDescending";
  const updated = await list({ ...filter, order, limit: "2" });
  assert.deepEqual(updated.ids, ["a", "b"]);
  assert.ok(updated.nextCursor);
  world.tenantSql().exec("UPDATE prebuilds SET updated_at = 9 WHERE prebuild_id = 'b'");
  assert.deepEqual(await list({ ...filter, order, after: updated.nextCursor }), { ids: ["c"], nextCursor: null });

  const invalid = await world.fetch(world.owner, "GET", "/v1/prebuilds?after=invalid");
  assert.equal(invalid.status, 400);
  assert.match(ProblemSchema.parse(await invalid.json()).detail, /after/);
  const invalidState = await world.fetch(world.owner, "GET", "/v1/prebuilds?state=Unknown");
  assert.equal(invalidState.status, 400);
  assert.match(ProblemSchema.parse(await invalidState.json()).detail, /state/);

  const latestPath = "/v1/prebuilds/latest";
  const latestQuery = { personaId: "reader", order: "UpdatedAscending", limit: "1" };
  const latest = await list(latestQuery, latestPath);
  assert.deepEqual(latest.ids, ["e"]);
  assert.ok(latest.nextCursor);
  assert.deepEqual(await list({ ...latestQuery, after: latest.nextCursor }, latestPath), {
    ids: ["d"],
    nextCursor: null,
  });
  const latestFiltered = await list({ state, limit: "1" }, latestPath);
  assert.deepEqual(latestFiltered.ids, ["e"]);
  assert.ok(latestFiltered.nextCursor);
  assert.deepEqual(await list({ state, limit: "1", after: latestFiltered.nextCursor }, latestPath), {
    ids: ["g"],
    nextCursor: null,
  });

  world.tenantSql().exec("DELETE FROM prebuild_sessions WHERE prebuild_id = 'c'");
  world.tenantSql().exec("DELETE FROM prebuilds WHERE prebuild_id = 'c'");
  assert.deepEqual(await list({ ...filter, after: first.nextCursor }), {
    ids: ["b", "a"],
    nextCursor: null,
  });
});
