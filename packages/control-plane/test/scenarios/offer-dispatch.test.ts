import assert from "node:assert/strict";
import { test } from "node:test";
import { CreateSecretSetResultSchema, ListPersonasResultSchema, PatchPersonaResultSchema } from "@tumpel/schemas";
import { TOOLS_CHANNEL_PROTOCOL } from "../../src/channel/protocol.ts";
import { installApp } from "./harness/github.ts";
import { PRINCIPAL_ID, TENANT_ID, World } from "./harness/world.ts";

test("an unacked offer is resent with the secret set used to build each grant", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const host = await world.online(world.owner, "host-1");
  host.quiet();
  const [persona] = ListPersonasResultSchema.parse(await world.call("listPersonas", { tenantId: TENANT_ID })).personas;
  assert.ok(persona);

  await world.startSession({ prompt: "run on the current secret set", tags: [] });
  const original = await host.next("TurnOffer");
  const carried = host.carried();
  await host.closesSocket();
  assert.equal(original.credential.secretSetId, persona.secretSetId);
  const keyName = "ANTHROPIC_API_KEY";
  assert.ok(
    original.credential.variables.some(({ name, value }) => name === keyName && value === "sk-ant-scenario"),
    "the original grant carries the default set's key",
  );
  const sessionVariable = { name: "TUMPEL_SESSION_ID", value: original.sessionId };
  assert.deepEqual(
    original.credential.variables.find(({ name }) => name === sessionVariable.name),
    sessionVariable,
  );

  const replacementKey = "sk-ant-second";
  const { written } = CreateSecretSetResultSchema.parse(
    await world.call("createSecretSet", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      secretSet: {
        name: "replacement",
        secrets: [{ kind: "ApiKey", name: keyName, provider: "Anthropic", value: replacementKey }],
      },
      githubUser: null,
      now: Date.now(),
    }),
  );
  assert.ok(written.ok);
  const { secretSetId } = written.value;
  const patched = PatchPersonaResultSchema.parse(
    await world.call("patchPersona", {
      tenantId: TENANT_ID,
      caller: { kind: "Person", principalId: PRINCIPAL_ID },
      personaId: persona.personaId,
      patch: { secretSetId },
      role: "Owner",
      now: Date.now(),
    }),
  );
  assert.ok("ok" in patched.written && patched.written.ok);

  const back = await world.reconnect(host, { carried: { ...carried, received: carried.received - 1 } });
  back.quiet();
  const resent = await back.next("TurnOffer");
  assert.equal(back.carried().received, carried.received);
  assert.equal(resent.turnId, original.turnId);
  assert.equal(resent.credential.secretSetId, secretSetId);
  assert.ok(
    resent.credential.variables.some(({ name, value }) => name === keyName && value === replacementKey),
    "the resent grant carries the replacement set's key",
  );
  const githubTokenNames = new Set(["GITHUB_TOKEN", "GH_TOKEN", "TUMPEL_GITHUB_TOKENS"]);
  const githubTokens = [
    { name: "GITHUB_TOKEN", value: "installation-token" },
    { name: "GH_TOKEN", value: "installation-token" },
    { name: "TUMPEL_GITHUB_TOKENS", value: "acme=installation-token" },
  ];
  for (const offer of [original, resent]) {
    assert.deepEqual(
      offer.credential.variables.filter(({ name }) => githubTokenNames.has(name)),
      githubTokens,
    );
  }
  assert.deepEqual(
    resent.credential.variables.find(({ name }) => name === sessionVariable.name),
    sessionVariable,
  );
});

test("a prebuild offer omits the secret set from its grant", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1");
  host.quiet();

  await world.startPrebuild();
  const offer = await host.next("TurnOffer");
  assert.equal(Object.hasOwn(offer.credential, "secretSetId"), false);
});

test("an offered turn survives heartbeats while dispatch waits for a GitHub token", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const host = await world.online(world.owner, "host-1");
  host.quiet();

  let releaseToken = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    releaseToken = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    world.github.beforeInstallationToken = () => {
      resolve();
      return held;
    };
  });
  const starting = world.startSession({ prompt: "wait for the GitHub token", tags: [] });
  assert.equal(await Promise.race([requested, starting]), undefined);
  const { turn_id: turnId } = world.tenantSql().exec("SELECT turn_id FROM turns").one();
  assert.ok(typeof turnId === "string");

  try {
    for (let beat = 0; beat < 3; beat++) {
      await world.tick(world.settings.heartbeatIntervalSeconds * 1000);
      await host.beats({ heldTurnIds: [] });
      const turn = await world.turn(turnId);
      assert.equal(turn.state === "Failed" ? turn.reason : turn.state, "Offered");
    }
  } finally {
    releaseToken();
    await starting;
  }

  const offer = host.takeOffer();
  assert.equal(offer.turnId, turnId);
  await host.claims(offer);
  assert.equal((await world.turn(turnId)).state, "Running");
});

test("a handed-over turn survives heartbeats while dispatch waits for a GitHub token", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const updating = await world.online(world.owner, "updating");
  updating.quiet();
  await world.startSession({ prompt: "resume on another host", tags: [] });
  const original = updating.takeOffer();
  await updating.claims(original);
  const other = await world.online(world.owner, "other");
  other.quiet();

  let releaseToken = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    releaseToken = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    world.github.beforeInstallationToken = () => {
      resolve();
      return held;
    };
  });
  const handover = world.call("hostMessage", {
    tenantId: TENANT_ID,
    hostId: updating.hostId,
    message: {
      type: "TurnFailed",
      turnId: original.turnId,
      reason: "HostUpdating",
      detail: "the supervisor is updating",
      failedAt: new Date().toISOString(),
    },
  });
  assert.equal(await Promise.race([requested, handover]), undefined);

  try {
    for (let beat = 0; beat < 3; beat++) {
      await world.tick(world.settings.heartbeatIntervalSeconds * 1000);
      await other.beats({ heldTurnIds: [] });
      const turn = await world.turn(original.turnId);
      assert.equal(turn.state === "Failed" ? turn.reason : turn.state, "Offered");
    }
  } finally {
    releaseToken();
    await handover;
  }

  const offer = other.takeOffer();
  assert.equal(offer.turnId, original.turnId);
  await other.claims(offer);
  assert.equal((await world.turn(original.turnId)).state, "Running");
});

test("an offer on the tools channel carries an empty tools list, and its resend on 48 carries no tools field", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  await installApp(world.db, TENANT_ID, "acme");
  const tools = await world.online(world.owner, "tools", { protocolVersion: TOOLS_CHANNEL_PROTOCOL });
  tools.quiet();

  await world.startSession({ prompt: "run with no tools", tags: [] });
  const offer = await tools.next("TurnOffer");
  assert.deepEqual(offer.tools, []);
  const carried = tools.carried();
  await tools.closesSocket();

  const older = await world.reconnect(tools, {
    protocolVersion: TOOLS_CHANNEL_PROTOCOL - 1,
    carried: { ...carried, received: carried.received - 1 },
  });
  older.quiet();
  const resent = await older.next("TurnOffer");
  assert.equal(resent.turnId, offer.turnId, "the supervisor on 48 fails on an offer that carries tools");
});
