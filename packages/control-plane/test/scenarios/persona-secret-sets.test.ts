import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PatchPersonaResultSchema,
  PersonaSchema,
  PersonaSummarySchema,
  ProblemSchema,
  SecretSetSchema,
  type SecretValueSchema,
  StartedSessionFromIssueSchema,
  StartedSessionSchema,
  TriggerFiredResultSchema,
  TriggerSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { CODEX_VERSION } from "../../src/harness-catalog.ts";
import { newId } from "../../src/id.ts";
import { RELEASE_CACHE_MS } from "../../src/releases.ts";
import { listItems } from "../listed.ts";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { GITHUB_TOKEN_PREFIX, GITHUB_USER } from "./harness/github.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";
import { statusTrigger } from "./trigger-fixtures.ts";

type Secret = z.infer<typeof SecretValueSchema>;

const request = (world: World, method: string, path: string, body?: unknown): Promise<Response> =>
  world.fetch(world.owner, method, path, body === undefined ? undefined : JSON.stringify(body));

const accepted = async (response: Response): Promise<unknown> => {
  const body: unknown = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
};

const secretSet = async (world: World, name: string, secrets: Secret[]): Promise<string> => {
  return SecretSetSchema.parse(await accepted(await request(world, "POST", "/v1/secret-sets", { name, secrets })))
    .secretSetId;
};

const defaultPersona = async (world: World) => {
  const [persona] = listItems(PersonaSummarySchema).parse(await (await request(world, "GET", "/v1/personas")).json());
  assert.ok(persona);
  return persona;
};

const start = (personaId: string, model = "opus") => ({
  personaId,
  model,
  repository: "https://github.com/acme/app",
  prompt: "read the union",
});

const conflict = async (response: Response, detail: RegExp): Promise<z.infer<typeof ProblemSchema>> => {
  assert.equal(response.status, 409, await response.clone().text());
  const problem = ProblemSchema.parse(await response.json());
  assert.equal(problem.code, "Conflict");
  assert.match(problem.detail, detail);
  return problem;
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
  const { personaId } = PersonaSchema.parse(await accepted(await request(world, "POST", "/v1/personas", legacy)));
  const path = `/v1/personas/${personaId}`;
  const legacyWrites = [
    ["PUT", legacy],
    ["PATCH", { secretSetId: defaults.secretSetId }],
  ] as const;
  for (const [method, body] of legacyWrites) {
    const written = PersonaSchema.parse(await accepted(await request(world, method, path, body)));
    assert.deepEqual(written.secretSetIds, [defaults.secretSetId]);
  }

  const extra = await secretSet(world, "A extras", [{ kind: "Variable", name: "REVIEW_MODE", value: "strict" }]);
  const ids = [defaults.secretSetId, extra];
  const persona = PersonaSchema.parse(await accepted(await request(world, "PATCH", path, { secretSetIds: ids })));
  assert.deepEqual(persona.secretSetIds, [extra, defaults.secretSetId]);
  assert.equal(persona.secretSetId, extra);

  for (const [method, body] of legacyWrites) {
    const problem = await conflict(await request(world, method, path, body), /A extras, Default/);
    assert.match(problem.fix, /secretSetIds/);
  }
  const { written } = PatchPersonaResultSchema.parse(
    await world.call("patchPersona", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      personaId,
      patch: { secretSetId: defaults.secretSetId },
      role: "Owner",
      now: Date.now(),
    }),
  );
  assert.ok("reason" in written);
  assert.equal(written.reason, "SecretSetIdsRequired");

  const file = await request(world, "POST", `${path}/file-patches`, {
    kind: "Put",
    file: {
      source: "Inline",
      mediaType: "text/plain",
      path: ".claude/CLAUDE.md",
      content: Buffer.from("Review.").toString("base64"),
    },
  });
  assert.deepEqual(PersonaSchema.parse(await accepted(file)).secretSetIds, persona.secretSetIds);
  await conflict(await request(world, "DELETE", `/v1/secret-sets/${defaults.secretSetId}`), /Review/);
  const duplicate = await request(world, "PATCH", path, { secretSetIds: [extra, extra] });
  assert.equal(ProblemSchema.parse(await duplicate.json()).code, "InvalidRequest");
  const unknown = await request(world, "PATCH", path, { secretSetIds: [extra, newId()] });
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
  const { personaId } = PersonaSchema.parse(await accepted(response));

  const started = await request(world, "POST", "/v1/sessions/from-issue", {
    personaId,
    owner: "acme",
    name: "app",
    issueNumber: 12,
    model: "opus",
  });
  const { session } = StartedSessionFromIssueSchema.parse(await accepted(started));
  const offer = await host.next("TurnOffer");
  assert.equal(offer.sessionId, session.sessionId);
  assert.equal(offer.credential.secretSetId, harnessSet);
  assert.equal(offer.gitAuthorName, GITHUB_USER.login);
  const variables = new Map(offer.credential.variables.map(({ name, value }) => [name, value]));
  assert.equal(variables.get("REVIEW_MODE"), "strict");
  assert.equal(variables.get("REVIEW_QUEUE"), "team");
  assert.equal(variables.get("GITHUB_TOKEN"), `${GITHUB_TOKEN_PREFIX}union`);
  assert.equal(variables.get("ANTHROPIC_API_KEY"), "sk-ant-union-test");
  const row = world.tenantSql().exec("SELECT secret_set_id, member_name FROM credential_handover_holders").one();
  assert.deepEqual({ ...row }, { secret_set_id: harnessSet, member_name: "ANTHROPIC_API_KEY" });
});

for (const example of ["name", "expired credential overlap", "limit"] as const) {
  test(`a union refused for ${example} cannot write, start or send`, async (t) => {
    const world = await World.open();
    t.after(() => world.close());
    const host = await world.online(world.owner, "host-1");
    const persona = await defaultPersona(world);
    const { personaId, secretSetId } = persona;
    const personaPath = `/v1/personas/${personaId}`;
    const extras = [];
    const detail =
      example === "name"
        ? /Default.*Final set.*SHARED/
        : example === "expired credential overlap"
          ? /Default.*Final set.*Anthropic.*CLAUDE_TOKEN.*OTHER_KEY/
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
    await accepted(await request(world, "PATCH", personaPath, { secretSetIds: ids }));

    const created = await request(world, "POST", "/v1/triggers", statusTrigger("next", personaId));
    const { triggerId } = TriggerSchema.parse(await accepted(created));
    const { session } = StartedSessionSchema.parse(
      await accepted(await request(world, "POST", "/v1/sessions", start(personaId))),
    );
    const first = await host.next("TurnOffer");
    await host.claims(first);
    const queued = await world.sendTurn(session.sessionId, "accepted before the union changes");

    if (example === "name")
      await accepted(
        await request(world, "PUT", `/v1/secret-sets/${secretSetId}/members`, {
          kind: "Variable",
          name: "SHARED",
          value: "first",
        }),
      );
    const token = (name: string, delta: number): Secret => ({
      kind: "SubscriptionToken",
      name,
      provider: "Anthropic",
      value: "test-subscription-token",
      expiresAt: new Date(Date.now() + delta).toISOString(),
    });
    if (example === "expired credential overlap") {
      const expired = await request(world, "PATCH", `/v1/secret-sets/${secretSetId}`, {
        secrets: [{ ...token("CLAUDE_TOKEN", -1000), previousName: "ANTHROPIC_API_KEY" }],
      });
      await accepted(expired);
    }
    const member =
      example === "expired credential overlap"
        ? token("OTHER_KEY", 60_000)
        : { kind: "Variable", name: example === "name" ? "SHARED" : "OVER_LIMIT", value: "extra" };
    await accepted(await request(world, "PUT", `/v1/secret-sets/${last}/members`, member));

    await conflict(
      await request(world, "PUT", personaPath, {
        name: persona.name,
        secretSetIds: ids,
        connectorIds: [],
        files: [],
      }),
      detail,
    );
    for (const [path, body] of [
      ["/v1/sessions", start(personaId)],
      ["/v1/sessions/from-issue", { personaId, owner: "acme", name: "app", issueNumber: 12, model: "opus" }],
      [`/v1/sessions/${session.sessionId}/turns`, { prompt: "refused" }],
    ] as const)
      await conflict(await request(world, "POST", path, body), detail);
    const { fired } = TriggerFiredResultSchema.parse(
      await world.call("triggerFired", {
        tenantId: TENANT_ID,
        triggerId,
        deliveryId: newId(),
        fired: { kind: "Matched", repository: "https://github.com/acme/app", prompt: "refused" },
        now: Date.now(),
      }),
    );
    assert.equal(fired.kind, "Refused");
    assert.equal(fired.refusal.code, "Conflict");
    assert.match(fired.refusal.detail, detail);
    if (example !== "limit") {
      await host.finishes(first);
      const turn = await world.until(
        "the accepted turn's failed offer",
        () => world.turn(queued.turnId),
        (value) => value.state === "Failed",
      );
      assert.equal(turn.state, "Failed");
      assert.equal(turn.reason, "CredentialRefused");
      assert.match(turn.detail ?? "", detail);
    }
  });
}

test("a replacement credential file survives a completion carrying the earlier refresh, before and across the revision upgrade", async (t) => {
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
  const { personaId } = PersonaSchema.parse(await accepted(created));
  const started = await request(world, "POST", "/v1/sessions", start(personaId, "gpt-5.6-sol"));
  const { session } = StartedSessionSchema.parse(await accepted(started));
  const first = await host.next("TurnOffer");
  await host.claims(first);
  assert.equal(first.credential.credentialFile?.value, '{"revision":"before"}');

  const path = `/v1/secret-sets/${held}/members`;
  const changed = await request(world, "PUT", path, credential('{"revision":"replacement"}'));
  await accepted(changed);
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

  let offer = second;
  for (const upgrade of ["replaced", "unchanged"] as const) {
    await host.claims(offer);
    const refresh = `{"revision":"${upgrade} refresh"}`;
    if (upgrade === "replaced") {
      await world.tick(1);
      await accepted(await request(world, "PUT", path, credential('{"revision":"replaced before the upgrade"}')));
    }
    const sql = world.tenantSql();
    sql.exec("ALTER TABLE secret_sets DROP COLUMN revision");
    sql.exec("ALTER TABLE secret_values DROP COLUMN revision");
    sql.exec("ALTER TABLE credential_handover_holders DROP COLUMN member_revision");
    sql.exec("DROP TABLE change_merges");
    sql.exec("ALTER TABLE push_subscriptions DROP COLUMN disabled_at");
    sql.exec("DROP TABLE rate_limit_wake_retries");
    sql.exec("ALTER TABLE turn_resends DROP COLUMN attempts");
    sql.exec("ALTER TABLE rate_limit_wakes DROP COLUMN attempts");
    sql.exec("DROP TABLE subscription_idle_signals");
    sql.exec("DROP TABLE subscription_idle_wake_turns");
    sql.exec("DROP TABLE push_delivery_failures");
    sql.exec("DROP TABLE push_deliveries");
    sql.exec("DROP INDEX sessions_updated");
    sql.exec("DROP INDEX queued_starts_updated");
    sql.exec("ALTER TABLE queued_starts DROP COLUMN updated_at");
    sql.exec("ALTER TABLE turns DROP COLUMN stopped_at_tool_call");
    sql.exec("DROP TABLE trigger_armers");
    sql.exec("DROP TABLE session_failures");
    sql.exec("DROP TABLE host_drains");
    sql.exec("DROP TABLE secret_set_origins");
    sql.exec("DROP TABLE push_event_deliveries");
    sql.exec("DROP TABLE push_events");
    sql.exec("DROP TABLE push_subscription_retirements");
    sql.exec("DROP TABLE trigger_connector_events");
    sql.exec("DROP TABLE connector_webhook_events");
    sql.exec("DROP TABLE connector_webhook_failures");
    sql.exec("DROP TABLE connector_webhook_registrations");
    sql.exec("DROP TABLE connector_webhooks");
    sql.exec("DROP TABLE turn_prebuild_layers");
    sql.exec("ALTER TABLE persona_files DROP COLUMN media_type");
    sql.exec("DROP TABLE session_lifecycle_timeouts");
    sql.exec("DROP TABLE persona_session_lifecycle");
    sql.exec("DROP TABLE session_lifecycle_dues");
    sql.exec("DROP TABLE box_suspends");
    sql.exec("DROP TABLE person_stops");
    sql.exec(
      "DELETE FROM __migrations WHERE name IN ('0138_secret_set_revisions', '0139_due_send_attempts', '0140_idle_signals', '0141_change_merges', '0142_push_delivery_retries', '0143_sessions_updated', '0144_queued_starts_updated', '0145_turn_tool_call_stops', '0146_trigger_armers', '0147_host_drains', '0148_secret_set_origins', '0149_push_fan_out', '0150_connector_webhooks', '0151_turn_prebuild_layers', '0152_persona_file_media_type', '0153_session_lifecycle')",
    );
    await world.restartTenant();
    await host.says({
      type: "TurnComplete",
      turnId: offer.turnId,
      lastLineSeq: 0,
      completedAt: new Date().toISOString(),
      credentialFile: refresh,
    });

    await world.sendTurn(session.sessionId, `read the credential after the ${upgrade} upgrade`);
    offer = await host.next("TurnOffer");
    assert.equal(
      offer.credential.credentialFile?.value,
      upgrade === "replaced" ? '{"revision":"replaced before the upgrade"}' : refresh,
      upgrade,
    );
  }
});

test("two member writes in the same millisecond leave the set and its members updated at that time", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const held = await secretSet(world, "Same millisecond", [{ kind: "Variable", name: "FIRST", value: "one" }]);
  const path = `/v1/secret-sets/${held}/members`;

  await accepted(await request(world, "PUT", path, { kind: "Variable", name: "FIRST", value: "two" }));
  const written = SecretSetSchema.parse(
    await accepted(await request(world, "PUT", path, { kind: "Variable", name: "SECOND", value: "three" })),
  );

  assert.equal(written.updatedAt, Date.now());
  assert.deepEqual(
    written.keys.map(({ name, updatedAt }) => ({ name, updatedAt })),
    [
      { name: "FIRST", updatedAt: Date.now() },
      { name: "SECOND", updatedAt: Date.now() },
    ],
  );
});
