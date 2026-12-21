import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EnrolledHostSchema,
  EnrolmentTokenSchema,
  MintedEnrolmentTokenSchema,
  ProblemSchema,
  ReleaseRolloutSchema,
} from "@tumpel/schemas";
import { listItems } from "../listed.ts";
import { hostKey } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

test("enrolment, token expiry, labels, revoke and the deploy drain preserve central rows written", async (t) => {
  const world = await World.open({ vars: { DEPLOYED_COMMIT: "0".repeat(40) } });
  t.after(() => world.close());
  const mint = async (expiresInSeconds: number) => {
    const before = world.db.sql.rowsWritten;
    const minted = await world.fetch(world.owner, "POST", "/v1/enrolment-tokens", JSON.stringify({ expiresInSeconds }));
    assert.equal(minted.status, 200, await minted.clone().text());
    assert.equal(world.db.sql.rowsWritten - before, 5);
    return MintedEnrolmentTokenSchema.parse(await minted.json());
  };
  const openTokens = async () =>
    listItems(EnrolmentTokenSchema).parse(await (await world.fetch(world.owner, "GET", "/v1/enrolment-tokens")).json());
  const enrol = (enrolmentToken: string) =>
    world.postJson("/v1/hosts/enrol", {
      enrolmentToken,
      name: "rows",
      architecture: "Amd64",
      cpuCount: 8,
      memoryBytes: 32 * 1024 ** 3,
      publicKey: hostKey().publicKey,
      supervisorVersion: "0.1.0",
    });

  const { token } = await mint(600);
  let before = world.db.sql.rowsWritten;
  const enrolled = await enrol(token);
  assert.equal(enrolled.status, 200, await enrolled.clone().text());
  const { hostId } = EnrolledHostSchema.parse(await enrolled.json());
  assert.equal(world.db.sql.rowsWritten - before, 4);
  const spent = await enrol(token);
  assert.equal(ProblemSchema.parse(await spent.json()).code, "EnrolmentTokenSpent");

  const { enrolmentToken } = await mint(600);
  before = world.db.sql.rowsWritten;
  const revokedToken = await world.fetch(
    world.owner,
    "DELETE",
    `/v1/enrolment-tokens/${enrolmentToken.enrolmentTokenId}`,
  );
  assert.equal(revokedToken.status, 204, await revokedToken.clone().text());
  assert.equal(world.db.sql.rowsWritten - before, 5);

  const expiring = await mint(60);
  assert.deepEqual(
    (await openTokens()).map((open) => open.enrolmentTokenId),
    [expiring.enrolmentToken.enrolmentTokenId],
  );
  await world.tick(60_000);
  before = world.db.sql.rowsWritten;
  const expired = await enrol(expiring.token);
  assert.equal(expired.status, 410, await expired.clone().text());
  assert.equal(ProblemSchema.parse(await expired.json()).code, "EnrolmentTokenExpired");
  assert.equal(world.db.sql.rowsWritten - before, 0);
  assert.deepEqual(await openTokens(), []);

  before = world.db.sql.rowsWritten;
  const labelled = await world.fetch(
    world.owner,
    "PUT",
    `/v1/hosts/${hostId}/labels`,
    JSON.stringify({ labels: ["gpu"] }),
  );
  assert.equal(labelled.status, 200, await labelled.clone().text());
  assert.equal(world.db.sql.rowsWritten - before, 1);

  before = world.db.sql.rowsWritten;
  const revoked = await world.fetch(world.owner, "POST", `/v1/hosts/${hostId}/revoke`, "{}");
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal(world.db.sql.rowsWritten - before, 1);

  const drainToken = "d".repeat(43);
  await world.releases.put("deploy-drain.json", JSON.stringify({ drainToken }));
  before = world.db.sql.rowsWritten;
  const rollout = await world.request("/v1/releases/rollout", { headers: { authorization: `Bearer ${drainToken}` } });
  assert.equal(rollout.status, 200, await rollout.clone().text());
  assert.equal(ReleaseRolloutSchema.parse(await rollout.json()).drained, true);
  assert.equal(world.db.sql.rowsWritten - before, 0);
});
