import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, ProblemSchema, StartRefusedEventSchema } from "@tumpel/schemas";
import { z } from "zod";
import { CURRENT_RELEASE_KEY, RELEASE_CACHE_MS } from "../../src/releases.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { World } from "./harness/world.ts";

test("a start whose box exceeds every host's admission budget is refused NoHostAvailable without a row or an event", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.releases.put(CURRENT_RELEASE_KEY, JSON.stringify(CLAUDE_CODE_AMD64_RELEASE));
  await world.passes(10 * RELEASE_CACHE_MS);
  await world.holdsAgentCredentials();
  await world.hostOnline("host-1");
  const personas = await world.fetch(world.owner, "GET", "/v1/personas");
  const [persona] = PersonaSchema.array().parse(await personas.json());
  assert.ok(persona);
  const patched = await world.fetch(
    world.owner,
    "PATCH",
    `/v1/personas/${persona.personaId}`,
    JSON.stringify({ boxMemoryMib: 65536 }),
  );
  assert.equal(patched.status, 200, await patched.clone().text());

  const before = world.tenantRowsWritten();
  const refused = await world.fetch(
    world.owner,
    "POST",
    "/v1/sessions",
    JSON.stringify({
      personaId: persona.personaId,
      repository: "https://github.com/acme/app",
      model: "opus",
      prompt: "start work",
    }),
  );
  assert.equal(refused.status, 409, await refused.clone().text());
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "NoHostAvailable");
  assert.equal(
    problem.detail,
    "the persona's boxes need 65536 MiB of memory and 32768 MiB of disk, and the largest admission budget of any host is 30000 MiB of memory and 1000000 MiB of disk",
  );
  assert.equal(world.tenantRowsWritten() - before, 0);
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=StartRefused");
  const { events } = z.object({ events: StartRefusedEventSchema.array() }).parse(await listed.json());
  assert.deepEqual(events, []);
});
