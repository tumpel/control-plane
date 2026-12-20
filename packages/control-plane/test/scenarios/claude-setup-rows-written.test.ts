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
  const start = async (name: string) => {
    const created = await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name, secrets: [] }));
    assert.equal(created.status, 200, await created.clone().text());
    const { secretSetId } = SecretSetSchema.parse(await created.json());
    return measure(`start ${name}`, () =>
      setup(world.fetch(world.owner, "POST", "/v1/claude-setups", JSON.stringify({ secretSetId }))),
    );
  };
  const read = (step: string, claudeSetupId: string) =>
    measure(step, () => setup(world.fetch(world.owner, "GET", `/v1/claude-setups/${claudeSetupId}`)));

  const completing = await start("completing");
  const offer = await measure("offer", () => host.next("ClaudeSetupBoxOffer"));
  assert.equal(offer.claudeSetupId, completing.claudeSetupId);
  await measure("url", () =>
    host.says({
      type: "ClaudeSetupBoxUrl",
      claudeSetupId: completing.claudeSetupId,
      signInUrl: "https://claude.example.test/sign-in",
    }),
  );
  assert.equal((await read("read awaiting code", completing.claudeSetupId)).status.state, "AwaitingCode");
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
  assert.equal((await read("read completed", completing.claudeSetupId)).status.state, "Completed");

  const expiring = await start("expiring");
  const expiringOffer = await host.next("ClaudeSetupBoxOffer");
  await world.tick(expiringOffer.urlSeconds * 1000);
  const timedOut = await read("read past deadline", expiring.claudeSetupId);
  assert.equal(timedOut.status.state === "Failed" && timedOut.status.reason, "SetupUrlMissing");
  assert.equal((await read("read failed", expiring.claudeSetupId)).status.state, "Failed");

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

  assert.deepEqual(writes, {});
});
