import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { ChannelProtocol, CloseCode } from "@tumpel/schemas";
import { enrolTestHost } from "./test-host.ts";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));

test("the channel closes on a Hello signed with another key than the one the host enrolled", async () => {
  const host = await enrolTestHost(run, "Paused");
  const channel = host.dial(generateKeyPairSync("ed25519").privateKey);
  assert.equal((await channel.closed).code, CloseCode.BadSignature);
});

test("a host whose Hello verifies comes online, and revoking it closes its channel", async () => {
  const host = await enrolTestHost(run, "Paused");
  const path = { params: { path: { hostId: host.hostId } } };
  const channel = host.dial();
  assert.equal((await channel.welcome).protocolVersion, ChannelProtocol.Version);
  channel.beat({ sessionIds: [], turnIds: [] });

  const online = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(online.state, "Online");
  assert.equal(online.placement, "Paused");

  must(await run.api.POST("/v1/hosts/{hostId}/revoke", path), "POST /v1/hosts/{hostId}/revoke");
  assert.equal((await channel.closed).code, CloseCode.Revoked);
  const revoked = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(revoked.state, "Revoked");
});

test("a host read names why the host is not healthy until a heartbeat without the reason", async () => {
  const host = await enrolTestHost(run, "Paused");
  const channel = host.dial();
  await channel.welcome;
  const read = async () => {
    const path = { params: { path: { hostId: host.hostId } } };
    const { reportedHealth, reportedHealthDetail } = must(
      await run.api.GET("/v1/hosts/{hostId}", path),
      "GET /v1/hosts/{hostId}",
    );
    return { reportedHealth, reportedHealthDetail };
  };
  const held = { sessionIds: [], turnIds: [] };

  for (const healthDetail of ["cannot open /dev/kvm (Permission denied)", "cannot open /dev/kvm (No such device)"]) {
    await channel.beat(held, undefined, { health: "Deteriorated", healthDetail });
    assert.deepEqual(await read(), { reportedHealth: "Deteriorated", reportedHealthDetail: healthDetail });
  }

  await channel.beat(held, undefined, { health: "Healthy" });
  assert.deepEqual(await read(), { reportedHealth: "Healthy", reportedHealthDetail: undefined });
  channel.close();
});
