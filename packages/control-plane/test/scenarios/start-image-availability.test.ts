import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaSchema, ProblemSchema, StartedSessionSchema, StartRefusedEventSchema } from "@tumpel/schemas";
import { z } from "zod";
import { CLAUDE_CODE_VERSION } from "../../src/harness-catalog.ts";
import { CURRENT_RELEASE_KEY, RELEASE_CACHE_MS } from "../../src/releases.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { PRINCIPAL_ID, World } from "./harness/world.ts";
import { mcpPersona, startBox } from "./signal-fixtures.ts";

test("a pinned start distinguishes a missing image from an image for another architecture", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  await world.hostOnline("host-1");
  const personas = await world.fetch(world.owner, "GET", "/v1/personas");
  assert.equal(personas.status, 200);
  const [persona] = PersonaSchema.array().parse(await personas.json());
  assert.ok(persona);
  await world.call("pin", {
    pin: { harness: "ClaudeCode", harnessVersion: CLAUDE_CODE_VERSION },
    now: Date.now(),
  });
  const start = JSON.stringify({
    personaId: persona.personaId,
    repository: "https://github.com/acme/app",
    model: "opus",
    prompt: "start work",
  });

  const release = CLAUDE_CODE_AMD64_RELEASE;
  await world.releases.put(
    CURRENT_RELEASE_KEY,
    JSON.stringify({
      ...release,
      images: release.images.map((image) => ({ ...image, harnessVersion: "2.1.1" })),
      harnessLayers: release.harnessLayers.map((image) => ({ ...image, harnessVersion: "2.1.1" })),
    }),
  );
  await world.passes(RELEASE_CACHE_MS + 1);
  const before = world.tenantRowsWritten();
  const missing = await world.fetch(world.owner, "POST", "/v1/sessions", start);
  assert.equal(missing.status, 422);
  const problem = ProblemSchema.parse(await missing.json());
  assert.equal(problem.code, "ImageNotReleased");
  assert.equal(problem.title, "No guest image for this harness version");
  assert.equal(problem.detail, `the published release carries no ClaudeCode ${CLAUDE_CODE_VERSION} guest image`);
  assert.equal(world.tenantRowsWritten() - before, 2);
  const listed = await world.fetch(world.owner, "GET", "/v1/events?afterEventId=0&event=StartRefused");
  assert.equal(listed.status, 200);
  const { events } = z.object({ events: StartRefusedEventSchema.array() }).parse(await listed.json());
  assert.deepEqual(
    events.map(({ operation, personaId, model, caller, crewTags, refusal }) => ({
      operation,
      personaId,
      model,
      caller,
      crewTags,
      refusal,
    })),
    [
      {
        operation: "Start",
        personaId: persona.personaId,
        model: "opus",
        caller: { kind: "Person", principalId: PRINCIPAL_ID },
        crewTags: [],
        refusal: { code: problem.code, detail: problem.detail },
      },
    ],
  );

  await world.releases.put(
    CURRENT_RELEASE_KEY,
    JSON.stringify({
      ...release,
      images: release.images.map((image) => ({ ...image, architecture: "Arm64" })),
      harnessLayers: release.harnessLayers.map((image) => ({ ...image, architecture: "Arm64" })),
      bases: release.bases.map((base) => ({ ...base, architecture: "Arm64" })),
    }),
  );
  await world.passes(RELEASE_CACHE_MS + 1);
  const otherArchitecture = await world.fetch(world.owner, "POST", "/v1/sessions", start);
  assert.equal(otherArchitecture.status, 409);
  assert.equal(ProblemSchema.parse(await otherArchitecture.json()).code, "NoHostAvailable");
});

test("a wait refused for want of an image host ignores room on another architecture and wakes when an image host arrives", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const release = CLAUDE_CODE_AMD64_RELEASE;
  await world.releases.put(CURRENT_RELEASE_KEY, JSON.stringify(release));
  await world.passes(10 * RELEASE_CACHE_MS);
  const host = await world.hostOnline("host-1");
  const personaId = await mcpPersona(world);
  const foreman = await startBox(world, host, personaId, "plan the work", "Warm");
  await host.finishes(foreman.offer);
  await world.subscribe(foreman.session, {
    prompt: "Continue the work",
    goal: "Land the work",
    events: ["CapacityAvailable"],
    crewTags: ["crew:x"],
  });
  const crew = await startBox(world, host, personaId, "build the work", "Warm");
  await host.finishes(crew.offer);
  await world.releases.put(
    CURRENT_RELEASE_KEY,
    JSON.stringify({
      ...release,
      images: release.images.map((image) => ({ ...image, architecture: "Arm64" })),
      harnessLayers: release.harnessLayers.map((image) => ({ ...image, architecture: "Arm64" })),
      bases: release.bases.map((base) => ({ ...base, architecture: "Arm64" })),
    }),
  );
  await world.passes(RELEASE_CACHE_MS + 1);
  await host.beats();
  const start = (): Promise<Response> =>
    world.fetch(
      world.owner,
      "POST",
      "/v1/sessions",
      JSON.stringify({
        personaId,
        repository: "https://github.com/acme/app",
        model: "opus",
        prompt: "build more work",
        tags: ["crew:x"],
      }),
    );
  const refused = await start();
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(ProblemSchema.parse(await refused.json()).code, "NoHostAvailable");
  const signals = (): number =>
    Number(
      world
        .tenantSql()
        .exec("SELECT COUNT(*) AS count FROM events WHERE json_extract(payload, '$.event') = 'CapacityAvailable'")
        .one().count,
    );

  await host.dropsIdleBox(crew.offer);
  assert.equal(signals(), 0);
  assert.equal(host.holds("TurnOffer"), false);

  const arm = await world.online(world.owner, "host-arm", {}, "Arm64");
  await world.settle();
  assert.equal(signals(), 1);
  const retried = await start();
  assert.equal(retried.status, 200, await retried.clone().text());
  const { session } = StartedSessionSchema.parse(await retried.json());
  assert.equal(arm.takeOffer().sessionId, session.sessionId);
});
