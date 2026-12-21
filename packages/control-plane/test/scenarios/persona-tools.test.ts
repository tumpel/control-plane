import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, ProblemSchema } from "@tumpel/schemas";
import { TENANT_ID, World } from "./harness/world.ts";

test("an existing persona reads back no tools, an Owner naming a tool is refused NotFound, and a Member changing the list by PATCH, PUT or create is refused OwnerRequired", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const [listed] = (await (await world.fetch(world.owner, "GET", "/v1/personas")).json()).items;
  const read = await world.fetch(world.owner, "GET", `/v1/personas/${listed.personaId}`);
  const persona = PersonaSchema.parse(await read.json());
  assert.deepEqual(persona.toolIds, []);
  const path = `/v1/personas/${persona.personaId}`;

  const named = await world.fetch(world.owner, "PATCH", path, JSON.stringify({ toolIds: ["tool-1"] }));
  assert.equal(named.status, 404);
  assert.equal(ProblemSchema.parse(await named.json()).code, "NotFound");

  const invited = await world.fetch(
    world.owner,
    "POST",
    "/v1/invitations",
    JSON.stringify({ email: "member@example.com", role: "Member" }),
  );
  const token = new URL((await invited.json()).acceptUrl).searchParams.get("token");
  const accepted = await world.postJson("/v1/invitations/accept", { token }, world.browser("member@example.com"));
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const member = { tenantId: TENANT_ID, token: (await world.device(TENANT_ID, "member@example.com")).token };

  const changed = await world.fetch(member, "PATCH", path, JSON.stringify({ toolIds: ["tool-1"] }));
  assert.equal(changed.status, 403);
  assert.equal(ProblemSchema.parse(await changed.json()).code, "OwnerRequired");
  const put = await world.fetch(
    member,
    "PUT",
    path,
    JSON.stringify({ name: persona.name, connectorIds: [], files: [], toolIds: ["tool-1"] }),
  );
  assert.equal(put.status, 403);
  assert.equal(ProblemSchema.parse(await put.json()).code, "OwnerRequired");
  const created = await world.fetch(
    member,
    "POST",
    "/v1/personas",
    JSON.stringify({
      name: "member-tools",
      harness: "ClaudeCode",
      secretSetId: persona.secretSetId,
      connectorIds: [],
      toolIds: ["tool-1"],
    }),
  );
  assert.equal(created.status, 403);
  assert.equal(ProblemSchema.parse(await created.json()).code, "OwnerRequired");
  const echoed = await world.fetch(member, "PATCH", path, JSON.stringify({ toolIds: [] }));
  assert.equal(echoed.status, 200, await echoed.clone().text());
  assert.deepEqual(PersonaSchema.parse(await echoed.json()).toolIds, []);
});
