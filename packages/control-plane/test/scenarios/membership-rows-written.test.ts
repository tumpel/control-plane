import assert from "node:assert/strict";
import { test } from "node:test";
import { InvitationCreatedSchema, WhoamiSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("sign-in, invitation, acceptance and removal preserve central rows written", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const ownerEmail = "membership-owner@example.test";
  const memberEmail = "membership-invitee@example.test";

  let before = world.db.sql.rowsWritten;
  const signedUp = await world.postJson("/v1/tenants", { name: "Membership" }, world.browser(ownerEmail));
  assert.equal(signedUp.status, 200, await signedUp.clone().text());
  const { tenantId } = WhoamiSchema.parse(await signedUp.json()).tenant;
  assert.equal(world.db.sql.rowsWritten - before, 8);

  const { bearer } = await world.device(tenantId, ownerEmail);
  before = world.db.sql.rowsWritten;
  const signedIn = await world.request("/v1/whoami", { headers: bearer });
  assert.equal(signedIn.status, 200, await signedIn.clone().text());
  assert.equal(WhoamiSchema.parse(await signedIn.json()).principal.email, ownerEmail);
  assert.equal(world.db.sql.rowsWritten - before, 0);

  before = world.db.sql.rowsWritten;
  const invited = await world.postJson("/v1/invitations", { email: memberEmail, role: "Member" }, bearer);
  assert.equal(invited.status, 200, await invited.clone().text());
  const { acceptUrl } = InvitationCreatedSchema.parse(await invited.json());
  const token = new URL(acceptUrl).searchParams.get("token");
  assert.ok(token);
  assert.equal(world.db.sql.rowsWritten - before, 4);

  before = world.db.sql.rowsWritten;
  const accepted = await world.postJson("/v1/invitations/accept", { token }, world.browser(memberEmail));
  assert.equal(accepted.status, 200, await accepted.clone().text());
  const { principal } = WhoamiSchema.parse(await accepted.json());
  assert.equal(principal.tenantId, tenantId);
  assert.equal(principal.role, "Member");
  assert.equal(world.db.sql.rowsWritten - before, 10);

  before = world.db.sql.rowsWritten;
  const removed = await world.request(`/v1/members/${principal.principalId}`, { method: "DELETE", headers: bearer });
  assert.equal(removed.status, 204, await removed.clone().text());
  assert.equal(world.db.sql.rowsWritten - before, 5);
});
