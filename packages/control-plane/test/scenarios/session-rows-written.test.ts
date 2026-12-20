import assert from "node:assert/strict";
import { test } from "node:test";
import { CredentialHandoverSchema, DeleteSessionResultSchema } from "@tumpel/schemas";
import { z } from "zod";
import { TENANT_ID, World } from "./harness/world.ts";

test("session creation, credential handover, tagging and deletion preserve tenant rows written", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  host.quiet();

  let before = world.tenantRowsWritten();
  const session = await world.startSession({ prompt: "review the release", tags: ["release"] });
  const { sessionId } = session;
  const offer = host.takeOffer();
  const { handovers } = z
    .object({ handovers: CredentialHandoverSchema.array() })
    .parse(await world.call("listCredentialHandovers", { tenantId: TENANT_ID, sessionId }));
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0]?.turnId, offer.turnId);
  t.diagnostic(`create and handover wrote ${world.tenantRowsWritten() - before} rows`);

  before = world.tenantRowsWritten();
  await world.call("setSessionTags", { tenantId: TENANT_ID, sessionId, tags: ["review", "release"], now: Date.now() });
  assert.deepEqual((await world.session(sessionId)).tags, ["release", "review"]);
  t.diagnostic(`tag wrote ${world.tenantRowsWritten() - before} rows`);

  await host.claims(offer);
  await host.finishes(offer);
  await world.call("stopSession", { tenantId: TENANT_ID, sessionId, cancelledBy: null, now: Date.now() });
  const teardown = z.object({ boxId: z.string() }).parse(host.take("BoxTeardown"));
  await host.says({ type: "BoxGone", sessionId, boxId: teardown.boxId });

  before = world.tenantRowsWritten();
  const { deleted } = DeleteSessionResultSchema.parse(
    await world.call("deleteSession", { tenantId: TENANT_ID, sessionId }),
  );
  assert.equal(deleted.kind, "Deleted");
  t.diagnostic(`delete wrote ${world.tenantRowsWritten() - before} rows`);
});
