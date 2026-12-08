import assert from "node:assert/strict";
import { test } from "node:test";
import { EventPageSchema, ProblemSchema } from "@tumpel/schemas";
import { World } from "./harness/world.ts";

test("events.list refuses an unknown query parameter and keeps the known ones", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const { sessionId } = await world.startSession({ prompt: "write an answer", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);

  const stale = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=0&sessionId=${sessionId}&waitSeconds=50`,
  );
  assert.equal(stale.status, 400);
  const problem = ProblemSchema.parse(await stale.json());
  assert.deepEqual(
    [problem.code, problem.detail, problem.fix],
    [
      "InvalidRequest",
      "events.list does not know the query parameter waitSeconds; an older tumpel CLI sends it",
      "Update the tumpel CLI to the latest release",
    ],
  );

  const known = await world.fetch(
    world.owner,
    "GET",
    `/v1/events?afterEventId=0&event=TurnStarted&sessionId=${sessionId}&transcripts=false`,
  );
  assert.equal(known.status, 200);
  const page = EventPageSchema.parse(await known.json());
  assert.deepEqual(
    page.events.map((event) => [event.event, "sessionId" in event ? event.sessionId : null]),
    [["TurnStarted", sessionId]],
  );
});
