import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSchema } from "@tumpel/schemas";
import { z } from "zod";
import { World } from "./harness/world.ts";

test("session list filters live sessions by the host that session get reports", async (t) => {
  const world = await World.open();
  t.after(() => world.close());
  const first = await world.online(world.owner, "host-1", { boxCapacity: 1 });
  const second = await world.online(world.owner, "host-2", { boxCapacity: 1 });
  const started = await Promise.all([
    world.startSession({ prompt: "first host session", tags: [] }),
    world.startSession({ prompt: "second host session", tags: [] }),
  ]);
  const sessionByHost = new Map<string, string>();
  for (const session of started) {
    assert.ok("hostId" in session);
    sessionByHost.set(session.hostId, session.sessionId);
  }
  assert.deepEqual([...sessionByHost.keys()].toSorted(), [first.hostId, second.hostId].toSorted());
  const firstOffer = first.takeOffer();
  await first.claims(firstOffer);
  await first.finishes(firstOffer);
  await second.claims(second.takeOffer());

  let requestId = 0;
  const tool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    requestId += 1;
    const response = await world.fetch(
      world.owner,
      "POST",
      "/mcp",
      JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "tools/call", params: { name, arguments: args } }),
    );
    assert.equal(response.status, 200, await response.clone().text());
    const answer = z
      .object({
        result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.optional(z.boolean()) }),
      })
      .parse(await response.json());
    assert.ok(!answer.result.isError, answer.result.content[0]?.text);
    return JSON.parse(answer.result.content[0]?.text ?? "");
  };

  for (const host of [first, second]) {
    const sessionId = sessionByHost.get(host.hostId);
    assert.ok(sessionId);
    const read = SessionSchema.parse(await tool("tumpel_session_get", { sessionId }));
    assert.ok("hostId" in read);
    assert.equal(read.hostId, host.hostId);
    assert.equal(read.state, host === first ? "Idle" : "Running");
    const listed = SessionSchema.array().parse(await tool("tumpel_session_list", { hostId: host.hostId, limit: 50 }));
    assert.deepEqual(
      listed.map(({ sessionId: listedId }) => listedId),
      [sessionId],
    );
  }
});
