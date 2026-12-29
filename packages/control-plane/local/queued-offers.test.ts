import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { harness, line, openTenant, QUEUED } from "./hosted-tenant.ts";

const LINES = 20;

after(() => harness.close());

test("two hosts that work at once run every session of their lines and keep every transcript line", async (t) => {
  const hostIds = ["one", "two"];
  const { store, runTurn, queueSessions, connect, linesOf } = await openTenant("queued", hostIds);
  const channels = new Map<string, Channel>();
  for (const hostId of hostIds) {
    await runTurn(`talking-${hostId}`, hostId, 64);
    const channel = await connect(hostId, [`talking-${hostId}`]);
    t.after(channel.close);
    channels.set(hostId, channel);
  }
  await queueSessions(QUEUED);

  const started = Promise.withResolvers<void>();
  let claims = 0;
  const claimOffers = async (channel: Channel): Promise<void> => {
    for (;;) {
      await claimTurn(channel);
      claims += 1;
      if (claims === QUEUED) started.resolve();
    }
  };
  const talk = async (channel: Channel, turnId: string): Promise<void> => {
    for (let at = 1; at <= LINES; at += 1) await channel.send(line(turnId, at));
  };
  await Promise.all([
    started.promise,
    ...[...channels].flatMap(([hostId, channel]) => [
      Promise.race([claimOffers(channel), started.promise]),
      talk(channel, `talking-${hostId}`),
    ]),
  ]);

  assert.deepEqual(
    await store("SELECT state, count(*) AS turns FROM turn_records GROUP BY state"),
    [{ state: "Running", turns: QUEUED + hostIds.length }],
  );
  for (const hostId of hostIds) assert.equal(await linesOf(`talking-${hostId}`), LINES);
});
