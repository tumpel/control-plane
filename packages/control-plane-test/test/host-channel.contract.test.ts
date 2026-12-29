import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, test } from "node:test";
import { apiUrl, must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { CloseCode } from "@tumpel/schemas";
import { CHANNEL_VERSION } from "./channel.ts";
import { enrolTestHost } from "./test-host.ts";

const { TUMPEL_SUPERVISOR_API_URL: supervisorApiUrl } = process.env;
const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

if (supervisorApiUrl !== undefined) {
  test("the install command enrols at the supervisor API", async () => {
    const body = { expiresInSeconds: 60 };
    const { installCommand } = must(await run.api.POST("/v1/enrolment-tokens", { body }), "POST /v1/enrolment-tokens");
    assert.ok(installCommand.endsWith(` install --endpoint ${supervisorApiUrl} --token-file -`), installCommand);
  });
}

test("the channel closes on a Hello signed with another key than the one the host enrolled", async () => {
  const host = await enrolTestHost(run, "Paused");
  const channel = host.dial(generateKeyPairSync("ed25519").privateKey);
  assert.equal((await channel.closed).code, CloseCode.BadSignature);
});

for (const origin of supervisorApiUrl === undefined ? [apiUrl] : [apiUrl, supervisorApiUrl]) {
  test(`a host whose Hello verifies at ${origin} comes online, and revoking it closes its channel`, async () => {
    const host = await enrolTestHost(run, "Paused", "host", origin);
    const path = { params: { path: { hostId: host.hostId } } };
    const channel = host.dial();
    assert.equal((await channel.welcome).protocolVersion, CHANNEL_VERSION);
    channel.beat({ sessionIds: [], turnIds: [] });

    const online = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
    assert.equal(online.state, "Online");
    assert.equal(online.placement, "Paused");

    must(await run.api.POST("/v1/hosts/{hostId}/revoke", path), "POST /v1/hosts/{hostId}/revoke");
    assert.equal((await channel.closed).code, CloseCode.Revoked);
    const revoked = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
    assert.equal(revoked.state, "Revoked");
  });
}

test("a host read names why the host is not healthy until a heartbeat leaves the reason out", async () => {
  const host = await enrolTestHost(run, "Paused");
  const path = { params: { path: { hostId: host.hostId } } };
  const channel = host.dial();
  await channel.welcome;
  const held = { sessionIds: [], turnIds: [] };
  const healthDetail = "cannot open /dev/kvm; run tumpel-supervisor install on the host";

  await channel.beat(held, undefined, undefined, { health: "Deteriorated", healthDetail });
  const refused = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(refused.reportedHealth, "Deteriorated");
  assert.equal(refused.reportedHealthDetail, healthDetail);

  await channel.beat(held, undefined, undefined, { health: "Deteriorated" });
  const unexplained = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(unexplained.reportedHealth, "Deteriorated");
  assert.equal(unexplained.reportedHealthDetail, undefined);
  channel.close();
});
