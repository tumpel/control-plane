import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeSetupSchema, HostSchema, SecretSetSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("a setup run, a setup deadline and supervisor update reports preserve tenant rows written", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.online(world.owner, "setup-host");
  const writes: Record<string, number> = {};
  const measure = async <Result>(step: string, run: () => Promise<Result>): Promise<Result> => {
    const before = world.tenantRowsWritten();
    const result = await run();
    writes[step] = world.tenantRowsWritten() - before;
    return result;
  };
  const setup = async (response: Promise<Response>) => {
    const answered = await response;
    assert.equal(answered.status, 200, await answered.clone().text());
    return ClaudeSetupSchema.parse(await answered.json());
  };
  const secretSet = async (name: string) => {
    const created = await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name, secrets: [] }));
    assert.equal(created.status, 200, await created.clone().text());
    return SecretSetSchema.parse(await created.json()).secretSetId;
  };

  const completingSet = await secretSet("completing");
  const completing = await measure("start completing", () =>
    setup(world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId: completingSet }))),
  );
  assert.equal(completing.status.state, "Starting");
  const offer = await measure("offer", () => host.next("ClaudeSetupBoxOffer"));
  assert.equal(offer.claudeSetupId, completing.claudeSetupId);
  await measure("url", () =>
    host.says({
      type: "ClaudeSetupBoxUrl",
      claudeSetupId: completing.claudeSetupId,
      signInUrl: "https://claude.example.test/sign-in",
    }),
  );
  const awaitingCode = await measure("read awaiting code", () =>
    setup(world.fetch(world.owner, "GET", `/v1/claude-setups/${completing.claudeSetupId}`)),
  );
  assert.equal(awaitingCode.status.state, "AwaitingCode");
  const coded = await measure("code", () =>
    setup(
      world.fetch(
        world.owner,
        "POST",
        `/v1/claude-setups/${completing.claudeSetupId}/code`,
        JSON.stringify({ code: "sign-in-code" }),
      ),
    ),
  );
  assert.equal(coded.status.state, "Minting");
  assert.equal((await measure("code offer", () => host.next("ClaudeSetupBoxCode"))).code, "sign-in-code");
  const stored = await measure("token", () =>
    world.request(`/v1/claude-setups/${completing.claudeSetupId}/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${offer.tokenCredential}`, "content-type": "application/json" },
      body: JSON.stringify({ tenantId: world.owner.tenantId, value: "sk-ant-oat01-minted" }),
    }),
  );
  assert.equal(stored.status, 204, await stored.clone().text());
  const completed = await measure("read completed", () =>
    setup(world.fetch(world.owner, "GET", `/v1/claude-setups/${completing.claudeSetupId}`)),
  );
  assert.equal(completed.status.state, "Completed");

  const expiringSet = await secretSet("expiring");
  const expiring = await measure("start expiring", () =>
    setup(world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId: expiringSet }))),
  );
  assert.equal(expiring.status.state, "Starting");
  const expiringOffer = await host.next("ClaudeSetupBoxOffer");
  await world.tick(expiringOffer.urlSeconds * 1000);
  const timedOut = await measure("read past deadline", () =>
    setup(world.fetch(world.owner, "GET", `/v1/claude-setups/${expiring.claudeSetupId}`)),
  );
  assert.equal(timedOut.status.state === "Failed" && timedOut.status.reason, "SetupUrlMissing");
  const failed = await measure("read failed", () =>
    setup(world.fetch(world.owner, "GET", `/v1/claude-setups/${expiring.claudeSetupId}`)),
  );
  assert.equal(failed.status.state, "Failed");

  const readHost = async () => {
    const answered = await world.fetch(world.owner, "GET", `/v1/hosts/${host.hostId}`);
    assert.equal(answered.status, 200, await answered.clone().text());
    return HostSchema.parse(await answered.json());
  };
  const update = { fromSha256: "a".repeat(64), toSha256: "b".repeat(64) };
  await measure("update failed", () =>
    host.says({
      type: "SupervisorUpdateFailed",
      ...update,
      reason: "SupervisorUpdateDryRunFailed",
      detail: "the candidate died with SIGFPE",
      outputTail: ["SIGFPE"],
      failedAt: "2026-12-20T10:00:00Z",
    }),
  );
  for (const [phase, at] of [
    ["Staged", "2026-12-20T10:01:00Z"],
    ["Restarting", "2026-12-20T10:02:00Z"],
  ] as const) {
    await measure(`update ${phase}`, () =>
      host.says({ type: "SupervisorUpdateStep", ...update, releaseVersion: "v0.4.3", boxesRunning: 0, phase, at }),
    );
  }
  const reported = await measure("read host", readHost);
  assert.equal(reported.supervisorUpdateStep.state, "Reported");
  assert.equal(reported.supervisorUpdateFailure.state, "Reported");
  await measure("hello", () => world.reconnect(host));
  assert.equal((await measure("read host again", readHost)).supervisorUpdateFailure.state, "NotReported");

  assert.deepEqual(writes, {
    "start completing": 4,
    offer: 0,
    url: 3,
    "read awaiting code": 0,
    code: 3,
    "code offer": 0,
    token: 11,
    "read completed": 0,
    "start expiring": 4,
    "read past deadline": 3,
    "read failed": 0,
    "update failed": 2,
    "update Staged": 2,
    "update Restarting": 2,
    "read host": 0,
    hello: 0,
    "read host again": 4,
  });
});
