import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, test } from "node:test";
import { apiUrl, must } from "@tumpel/control-plane-seed/client";
import { startRun } from "@tumpel/control-plane-seed/run";
import { enrolTestHost } from "./test-host.ts";

const run = await startRun(import.meta.filename);
after(() => run.ledger.clear(run.api));
const NONE_HELD = { sessionIds: [], turnIds: [] };

test("a host that signs with another key than the one it enrolled is refused", async () => {
  const host = await enrolTestHost(run, "Paused");
  await assert.rejects(host.dial({ key: generateKeyPairSync("ed25519").privateKey }).welcome, /got 401.*BadSignature/);
});

test("a host that signs its reports comes online, and is refused once it is revoked", async () => {
  const host = await enrolTestHost(run, "Paused");
  const { origin } = new URL(apiUrl);
  assert.ok(host.installCommand.startsWith(`curl -fL ${origin}/v1/releases/supervisor/Amd64 `));
  const path = { params: { path: { hostId: host.hostId } } };
  const channel = host.dial();
  await channel.welcome;
  after(channel.close);

  const online = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(online.state, "Online");
  assert.equal(online.placement, "Paused");

  must(await run.api.POST("/v1/hosts/{hostId}/revoke", path), "POST /v1/hosts/{hostId}/revoke");
  await assert.rejects(channel.beat(NONE_HELD), /got 403.*HostRevoked/);
  const revoked = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(revoked.state, "Revoked");
});

test("the old address sends a host to the new one", async () => {
  const host = await enrolTestHost(run, "Paused");
  for (const [method, path] of [
    ["POST", "/v1/hosts/enrol"],
    ["GET", `/v1/hosts/${host.hostId}/channel`],
    ["GET", "/v1/releases/current"],
  ] as const) {
    const answer = await fetch(new URL(path, apiUrl), { method });
    assert.equal(answer.status, 410, path);
    assert.ok((await answer.text()).includes(host.origin), path);
  }
});

test("a host read names why the host is not healthy until a heartbeat leaves the reason out", async () => {
  const host = await enrolTestHost(run, "Paused");
  const path = { params: { path: { hostId: host.hostId } } };
  const channel = host.dial();
  await channel.welcome;
  const healthDetail = "cannot open /dev/kvm; run tumpel-supervisor install on the host";

  await channel.beat(NONE_HELD, undefined, undefined, { health: "Deteriorated", healthDetail });
  const refused = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(refused.reportedHealth, "Deteriorated");
  assert.equal(refused.reportedHealthDetail, healthDetail);

  await channel.beat(NONE_HELD, undefined, undefined, { health: "Deteriorated" });
  const unexplained = must(await run.api.GET("/v1/hosts/{hostId}", path), "GET /v1/hosts/{hostId}");
  assert.equal(unexplained.reportedHealth, "Deteriorated");
  assert.equal(unexplained.reportedHealthDetail, undefined);
  channel.close();
});
