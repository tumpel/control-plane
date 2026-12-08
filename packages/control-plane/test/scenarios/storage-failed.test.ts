import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonaMetadataListSchema, ProblemSchema, StartSessionResultSchema } from "@tumpel/schemas";
import { z } from "zod";
import { CURRENT_RELEASE_KEY, RELEASE_CACHE_MS } from "../../src/releases.ts";
import { transcriptPrefix } from "../../src/transcript.ts";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { TENANT_ID, World } from "./harness/world.ts";

const DASHBOARD = "https://app.scenario.test";

const withFailingPersonaFile = async (world: World): Promise<string> => {
  const defaults = await world.fetch(world.owner, "GET", "/v2/personas");
  const [persona] = PersonaMetadataListSchema.parse(await defaults.json());
  assert.ok(persona);
  const patched = await world.fetch(
    world.owner,
    "POST",
    `/v1/personas/${persona.personaId}/file-patches`,
    JSON.stringify({
      kind: "Put",
      file: { source: "Inline", path: ".claude/CLAUDE.md", content: Buffer.from("Review.\n").toString("base64") },
    }),
  );
  assert.equal(patched.status, 200, await patched.text());
  world.store.failure = { operation: "get", prefix: `${world.owner.tenantId}/persona-files/` };
  return persona.personaId;
};

test("a persona list whose file get fails answers 503 StorageFailed with CORS", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await withFailingPersonaFile(world);

  const response = await world.request("/v1/personas", {
    headers: { authorization: `Bearer ${world.owner.token}`, origin: DASHBOARD },
  });

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("access-control-allow-origin"), DASHBOARD);
  assert.equal(response.headers.get("retry-after"), "30");
  assert.equal(ProblemSchema.parse(await response.json()).code, "StorageFailed");
});

test("tumpel_persona_get over MCP answers a tool error that starts with StorageFailed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const personaId = await withFailingPersonaFile(world);

  const response = await world.fetch(
    world.owner,
    "POST",
    "/mcp",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tumpel_persona_get", arguments: { personaId } },
    }),
  );

  assert.equal(response.status, 200);
  const reply = z.object({
    result: z.object({ isError: z.literal(true), content: z.array(z.object({ text: z.string() })) }),
  });
  assert.match(reply.parse(await response.json()).result.content[0]?.text ?? "", /^StorageFailed/);
});

test("a transcript read whose chunk list fails in the tenant answers 503 StorageFailed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.holdsAgentCredentials();
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "write an answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.says({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: 1, lines: ['{"type":"assistant"}'] });
  await host.says({
    type: "TurnLines",
    turnId: offer.turnId,
    firstLineSeq: 2,
    lines: ['{"type":"result","subtype":"success","is_error":false}'],
  });
  await host.says({
    type: "TurnComplete",
    turnId: offer.turnId,
    lastLineSeq: 2,
    completedAt: new Date().toISOString(),
  });
  world.store.failure = { operation: "list", prefix: transcriptPrefix(TENANT_ID, sessionId) };

  const response = await world.request(`/v1/sessions/${sessionId}/transcript`, {
    headers: { authorization: `Bearer ${world.owner.token}`, origin: DASHBOARD },
  });

  assert.equal(response.status, 503, await response.clone().text());
  assert.equal(response.headers.get("access-control-allow-origin"), DASHBOARD);
  const answered = ProblemSchema.parse(await response.json());
  assert.equal(answered.code, "StorageFailed");
  assert.match(answered.detail, new RegExp(`tenant ${TENANT_ID} could not serve \\w+: \\w+: .*\\(10001\\)$`));
});

test("a turn send whose release get fails in the tenant's finish answers 503 StorageFailed", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await world.settle();
  const { started } = StartSessionResultSchema.parse(await world.tryStartSession({ prompt: "queued", tags: [] }));
  assert.ok(started.kind === "Started");
  await world.passes(RELEASE_CACHE_MS + 1);
  await world.restartTenant();
  world.releases.failure = { operation: "get", prefix: CURRENT_RELEASE_KEY };

  const response = await world.request(`/v1/sessions/${started.started.session.sessionId}/turns`, {
    method: "POST",
    headers: { authorization: `Bearer ${world.owner.token}`, origin: DASHBOARD, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "and then this" }),
  });

  assert.equal(response.status, 503, await response.clone().text());
  assert.equal(response.headers.get("access-control-allow-origin"), DASHBOARD);
  const answered = ProblemSchema.parse(await response.json());
  assert.equal(answered.code, "StorageFailed");
  assert.match(answered.detail, new RegExp(`tenant ${TENANT_ID} could not serve \\w+: \\w+: .*\\(10001\\)$`));
});
