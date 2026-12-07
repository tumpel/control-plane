import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSchema, StartedSessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { DEFAULT_USAGE } from "./harness/supervisor.ts";
import { World } from "./harness/world.ts";

test("a start on a full host waits Queued in queued_starts alone and runs under its ids once a box ends", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.startSession({ prompt: "fill the host", tags: [] });
  const running = host.takeOffer();
  await host.claims(running);
  host.report({ memoryHeldMib: DEFAULT_USAGE.memoryBudgetMib });
  await host.beats();

  const sql = world.tenantSql();
  const before = world.tenantRowsWritten();
  const answered = z
    .object({ started: z.object({ kind: z.literal("Started"), started: StartedSessionSchema }) })
    .parse(await world.tryStartSession({ prompt: "queued work", tags: [] }));
  const { session, turn } = answered.started.started;
  assert.equal(session.state, "Queued");
  assert.equal(turn.state, "Offered");
  assert.equal(session.lastTurnId, turn.turnId);
  assert.equal(world.tenantRowsWritten() - before, 3, "one queued_starts row and its two unique keys");
  assert.deepEqual(
    sql
      .exec<{ session_id: string; turn_id: string }>("SELECT session_id, turn_id FROM queued_starts")
      .toArray()
      .map((row) => ({ ...row })),
    [{ session_id: session.sessionId, turn_id: turn.turnId }],
  );
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM subscription_room_waits").one().n, 0);
  const read = await world.fetch(world.owner, "GET", `/v1/sessions/${session.sessionId}`);
  assert.equal(SessionSchema.parse(await read.json()).state, "Queued");
  assert.equal(host.holds("TurnOffer"), false);

  await host.finishes(running);
  await host.dropsIdleBox(running);
  host.report({ memoryHeldMib: 0 });
  await world.settle();
  const offer = host.takeOffer();
  assert.equal(offer.sessionId, session.sessionId);
  assert.equal(offer.turnId, turn.turnId);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM queued_starts").one().n, 0);
  await host.claims(offer);
  assert.equal((await world.session(session.sessionId)).state, "Running");
});
