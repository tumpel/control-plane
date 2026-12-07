import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PatchPersonaResultSchema,
  PersonaSchema,
  ProblemSchema,
  SecretSetSchema,
  type SecretValueSchema,
  StartedSessionFromIssueSchema,
  StartedSessionSchema,
  TriggerFiredResultSchema,
  TriggerSchema,
  TurnSchema,
} from "@tumpel/schemas";
import { v4 as uuidV4 } from "uuid";
import type { z } from "zod";
import { CODEX_VERSION } from "../../src/harness-catalog.ts";
import { RELEASE_CACHE_MS } from "../../src/releases.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { GITHUB_TOKEN_PREFIX, GITHUB_USER, installApp } from "./harness/github.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { statusTrigger } from "./trigger-fixtures.ts";

type Secret = z.infer<typeof SecretValueSchema>;

const request = (world: World, method: string, path: string, body?: unknown): Promise<Response> =>
  world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));

const secretSet = async (world: World, name: string, secrets: Secret[]): Promise<string> => {
  const response = await request(world, "POST", "/v1/secret-sets", { name, secrets });
  assert.equal(response.status, 200, await response.clone().text());
  return SecretSetSchema.parse(await response.json()).secretSetId;
};

const defaultPersona = async (world: World) => {
  const [persona] = PersonaSchema.array().parse(await (await request(world, "GET", "/v1/personas")).json());
  assert.ok(persona);
  return persona;
};

const start = (personaId: string, model = "opus") => ({
  personaId,
  model,
  repository: "https://github.com/acme/app",
  prompt: "read the union",
});

const conflict = async (response: Response, detail: RegExp): Promise<void> => {
  assert.equal(response.status, 409, await response.clone().text());
  const problem = ProblemSchema.parse(await response.json());
  assert.equal(problem.code, "Conflict");
  assert.match(problem.detail, detail);
};

test("a legacy persona keeps one set and a multi-set persona projects its first set by name", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const defaults = await defaultPersona(world);
  assert.deepEqual(defaults.secretSetIds, [defaults.secretSetId]);

  const legacy = {
    name: "Review",
    harness: "ClaudeCode",
    secretSetId: defaults.secretSetId,
    connectorIds: [],
    files: [],
  };
  const oldCreate = await request(world, "POST", "/v1/personas", legacy);
  assert.equal(oldCreate.status, 200, await oldCreate.clone().text());
  const { personaId } = PersonaSchema.parse(await oldCreate.json());
  const path = `/v1/personas/${personaId}`;
  for (const [method, body] of [
    ["PUT", legacy],
    ["PATCH", { secretSetId: defaults.secretSetId }],
  ] as const) {
    const written = await request(world, method, path, body);
    assert.equal(written.status, 200, await written.clone().text());
    assert.deepEqual(PersonaSchema.parse(await written.json()).secretSetIds, [defaults.secretSetId]);
  }

  const extra = await secretSet(world, "A extras", [{ kind: "Variable", name: "REVIEW_MODE", value: "strict" }]);
  const ids = [defaults.secretSetId, extra];
  const changed = await request(world, "PATCH", path, { secretSetIds: ids });
  assert.equal(changed.status, 200, await changed.clone().text());
  const persona = PersonaSchema.parse(await changed.json());
  assert.deepEqual(persona.secretSetIds, [extra, defaults.secretSetId]);
  assert.equal(persona.secretSetId, extra);

  for (const [method, body] of [
    ["PUT", legacy],
    ["PATCH", { secretSetId: defaults.secretSetId }],
  ] as const) {
    const rejected = await request(world, method, path, body);
    await conflict(rejected.clone(), /A extras, Default/);
    assert.match(ProblemSchema.parse(await rejected.json()).fix, /secretSetIds/);
  }
  const { written } = PatchPersonaResultSchema.parse(
    await world.call("patchPersona", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      personaId,
      patch: { secretSetId: defaults.secretSetId },
      now: Date.now(),
    }),
  );
  assert.ok(!written.ok && "reason" in written);
  assert.equal(written.reason, "SecretSetIdsRequired");

  const file = await request(world, "POST", `${path}/file-patches`, {
    kind: "Put",
    file: { source: "Inline", path: ".claude/CLAUDE.md", content: Buffer.from("Review.").toString("base64") },
  });
  assert.equal(file.status, 200, await file.clone().text());
  assert.deepEqual(PersonaSchema.parse(await file.json()).secretSetIds, persona.secretSetIds);
  await conflict(await request(world, "DELETE", `/v1/secret-sets/${defaults.secretSetId}`), /Review/);
  const duplicate = await request(world, "PATCH", path, { secretSetIds: [extra, extra] });
  assert.equal(ProblemSchema.parse(await duplicate.json()).code, "InvalidRequest");
  const unknown = await request(world, "PATCH", path, { secretSetIds: [extra, uuidV4()] });
  assert.equal(ProblemSchema.parse(await unknown.json()).code, "NotFound");
});

test("an issue turn uses variables from both sets and the credential and GitHub identities from their holders", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  const repositorySet = await secretSet(world, "A repository", [
    { kind: "Variable", name: "GITHUB_TOKEN", value: `${GITHUB_TOKEN_PREFIX}union` },
    { kind: "Variable", name: "REVIEW_MODE", value: "strict" },
  ]);
  const harnessSet = await secretSet(world, "Z harness", [
    { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-union-test" },
    { kind: "Variable", name: "REVIEW_QUEUE", value: "team" },
  ]);
  const response = await request(world, "POST", "/v1/personas", {
    name: "Review",
    harness: "ClaudeCode",
    connectorIds: [],
    secretSetId: repositorySet,
    secretSetIds: [harnessSet, repositorySet],
  });
  assert.equal(response.status, 200, await response.clone().text());
  const { personaId } = PersonaSchema.parse(await response.json());

  const started = await request(world, "POST", "/v1/sessions/from-issue", {
    personaId,
    owner: "acme",
    name: "app",
    issueNumber: 12,
    model: "opus",
  });
  assert.equal(started.status, 200, await started.clone().text());
  const { session } = StartedSessionFromIssueSchema.parse(await started.json());
  const offer = await host.next("TurnOffer");
  assert.equal(offer.sessionId, session.sessionId);
  assert.equal(offer.credential.secretSetId, harnessSet);
  assert.equal(offer.gitAuthorName, GITHUB_USER.login);
  const variables = new Map(offer.credential.variables.map(({ name, value }) => [name, value]));
  assert.equal(variables.get("REVIEW_MODE"), "strict");
  assert.equal(variables.get("REVIEW_QUEUE"), "team");
  assert.equal(variables.get("GITHUB_TOKEN"), `${GITHUB_TOKEN_PREFIX}union`);
  assert.equal(variables.get("ANTHROPIC_API_KEY"), "sk-ant-union-test");
  const rows = world.tenantSql().exec("SELECT secret_set_id, member_name FROM credential_handover_holders").toArray();
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [{ secret_set_id: harnessSet, member_name: "ANTHROPIC_API_KEY" }],
  );
});

for (const example of ["name", "provider", "limit"] as const) {
  test(`a union refused for ${example} cannot write, start or send`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    await installApp(world.db, TENANT_ID, "acme");
    const host = await world.online(world.owner, "host-1");
    const persona = await defaultPersona(world);
    const { personaId, secretSetId } = persona;
    const personaPath = `/v1/personas/${personaId}`;
    const extras = [];
    const detail =
      example === "name"
        ? /Default.*Final set.*SHARED/
        : example === "provider"
          ? /Default.*Final set.*Anthropic.*ANTHROPIC_API_KEY.*OTHER_KEY/
          : /901 members.*900.*Default.*Final set/;
    const fill = (batch: number, count: number): Secret[] =>
      Array.from({ length: count }, (_, n) => ({ kind: "Variable", name: `UNION_${batch}_${n}`, value: "x" }));
    if (example === "limit") {
      for (let batch = 0; batch < 4; batch++) extras.push(await secretSet(world, `Extras ${batch}`, fill(batch, 200)));
      extras.push(await secretSet(world, "Final set", fill(4, 98)));
    } else {
      extras.push(await secretSet(world, "Final set", []));
    }
    const last = extras.at(-1);
    assert.ok(last);
    const ids = [secretSetId, ...extras];
    const linked = await request(world, "PATCH", personaPath, { secretSetIds: ids });
    assert.equal(linked.status, 200, await linked.clone().text());

    const created = await request(world, "POST", "/v1/triggers", statusTrigger("next", personaId));
    assert.equal(created.status, 200, await created.clone().text());
    const { triggerId } = TriggerSchema.parse(await created.json());
    const started = await request(world, "POST", "/v1/sessions", start(personaId));
    assert.equal(started.status, 200, await started.clone().text());
    const { session } = StartedSessionSchema.parse(await started.json());
    const first = await host.next("TurnOffer");
    await host.claims(first);
    const accepted = await world.sendTurn(session.sessionId, "accepted before the union changes");

    if (example === "name") {
      const firstSet = await request(world, "PUT", `/v1/secret-sets/${secretSetId}/members`, {
        kind: "Variable",
        name: "SHARED",
        value: "first",
      });
      assert.equal(firstSet.status, 200, await firstSet.clone().text());
    }
    const member =
      example === "provider"
        ? { kind: "ApiKey", name: "OTHER_KEY", provider: "Anthropic", value: "sk-ant-other-test" }
        : { kind: "Variable", name: example === "name" ? "SHARED" : "OVER_LIMIT", value: "extra" };
    const modified = await request(world, "PUT", `/v1/secret-sets/${last}/members`, member);
    assert.equal(modified.status, 200, await modified.clone().text());

    await conflict(await request(world, "PATCH", personaPath, { secretSetIds: ids }), detail);
    await conflict(await request(world, "POST", "/v1/sessions", start(personaId)), detail);
    await conflict(
      await request(world, "POST", "/v1/sessions/from-issue", {
        personaId,
        owner: "acme",
        name: "app",
        issueNumber: 12,
        model: "opus",
      }),
      detail,
    );
    await conflict(
      await request(world, "POST", `/v1/sessions/${session.sessionId}/turns`, { prompt: "refused" }),
      detail,
    );
    const { fired } = TriggerFiredResultSchema.parse(
      await world.call("triggerFired", {
        tenantId: TENANT_ID,
        triggerId,
        deliveryId: uuidV4(),
        fired: { kind: "Matched", repository: "https://github.com/acme/app", prompt: "refused" },
        now: Date.now(),
      }),
    );
    assert.equal(fired.kind, "Refused");
    assert.equal(fired.refusal.code, "Conflict");
    assert.match(fired.refusal.detail, detail);
    if (example !== "limit") {
      await host.finishes(first);
      const turn = TurnSchema.parse(
        await world.until(
          "the accepted turn's failed offer",
          () => world.turn(accepted.turnId),
          (value) => value.state === "Failed",
        ),
      );
      assert.equal(turn.state, "Failed");
      assert.equal(turn.reason, "CredentialRefused");
      assert.match(turn.detail ?? "", detail);
    }
  });
}

test("a replacement credential file survives a completion carrying the earlier refresh", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await world.releases.put(
    "current.json",
    JSON.stringify({
      ...CLAUDE_CODE_AMD64_RELEASE,
      harnessLayers: [
        ...CLAUDE_CODE_AMD64_RELEASE.harnessLayers,
        {
          harness: "Codex",
          harnessVersion: CODEX_VERSION,
          architecture: "Amd64",
          layerDigest: "7".repeat(64),
          manifestDigest: "8".repeat(64),
          sizeBytes: 65536,
        },
      ],
    }),
  );
  await world.tick(RELEASE_CACHE_MS + 1);
  const host = await world.online(world.owner, "host-1");
  const defaults = await defaultPersona(world);
  const credential = (value: string): Secret => ({
    kind: "CredentialFile",
    name: "CODEX_AUTH_JSON",
    provider: "OpenAi",
    expiresAt: "2027-01-01T00:00:00.000Z",
    value,
  });
  const held = await secretSet(world, "Codex", [credential('{"revision":"before"}')]);
  const created = await request(world, "POST", "/v1/personas", {
    name: "Codex",
    harness: "Codex",
    secretSetId: held,
    secretSetIds: [held, defaults.secretSetId],
    connectorIds: [],
  });
  assert.equal(created.status, 200, await created.clone().text());
  const { personaId } = PersonaSchema.parse(await created.json());
  const started = await request(world, "POST", "/v1/sessions", start(personaId, "gpt-5.6-sol"));
  assert.equal(started.status, 200, await started.clone().text());
  const { session } = StartedSessionSchema.parse(await started.json());
  const first = await host.next("TurnOffer");
  await host.claims(first);
  assert.equal(first.credential.credentialFile?.value, '{"revision":"before"}');

  const path = `/v1/secret-sets/${held}/members`;
  const changed = await request(world, "PUT", path, credential('{"revision":"replacement"}'));
  assert.equal(changed.status, 200, await changed.clone().text());
  await host.says({
    type: "TurnComplete",
    turnId: first.turnId,
    lastLineSeq: 0,
    completedAt: new Date().toISOString(),
    credentialFile: '{"revision":"stale refresh"}',
  });

  await world.sendTurn(session.sessionId, "read the held credential again");
  const second = await host.next("TurnOffer");
  assert.equal(second.credential.secretSetId, held);
  assert.equal(second.credential.credentialFile?.value, '{"revision":"replacement"}');
});
