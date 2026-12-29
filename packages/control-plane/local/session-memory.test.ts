import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { RELEASE_CACHE_MS } from "../src/releases.ts";
import { env, harness, openTenant, personRequests, publish, turnRequests } from "./hosted-tenant.ts";
import { localRelease } from "./release.ts";

after(() => harness.close());

const sendAs = async (request: Awaited<ReturnType<typeof turnRequests>>, sessionId: string): Promise<string> => {
  const response = await request(`/v1/sessions/${sessionId}/turns`, { method: "POST", body: '{"prompt":"next"}' });
  assert.equal(response.status, 200);
  return ((await response.json()) as { turnId: string }).turnId;
};

const place = (hostId: string, placement: "Paused" | "Open"): Promise<unknown> =>
  env.DB.prepare(`UPDATE hosts SET placement = '${placement}' WHERE host_id = '${hostId}'`).run();

const endTurn = async (channel: Channel, { turnId }: { turnId: string }): Promise<void> => {
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt });
};

test("a start asks for its own memory or else its persona's, and keeps that number while it is Queued", async (t) => {
  const { store, start, sessionOf, reservedOn, connect } = await openTenant("sized", ["sized"]);
  await store("UPDATE personas SET box_memory_mib = 4096");
  const channel = await connect("sized", []);
  t.after(channel.close);

  const own = await start({ boxMemoryMib: 3000 });
  const persona = await start();
  await store("UPDATE personas SET box_memory_mib = 1024");
  for (const [{ sessionId }, boxMemoryMib] of [
    [own, 3000],
    [persona, 4096],
  ] as const) {
    const read = await sessionOf(sessionId);
    assert.deepEqual([read.state, read.boxMemoryMib], ["Queued", boxMemoryMib]);
    const offer = await claimTurn(channel);
    assert.deepEqual([offer.sessionId, offer.boxMemoryMib], [sessionId, boxMemoryMib]);
  }
  assert.equal(await reservedOn("sized"), 3000 + 4096);
});

test("a changed memory leaves the box that is up alone and counts for the next box", async (t) => {
  const { tenant, store, runTurn, start, patch, reservedOn, connect } = await openTenant("changed", ["changed"]);
  await runTurn("caller", "changed", 64);
  const channel = await connect("changed", ["caller"]);
  t.after(channel.close);
  const { sessionId } = await start({ boxMemoryMib: 2048 });
  const request = await turnRequests("changed", "caller", await tenant().pass(0));
  await endTurn(channel, await claimTurn(channel));

  const { session } = await patch(sessionId, 3072);
  assert.deepEqual([session.state, session.boxMemoryMib], ["Idle", 3072]);
  await sendAs(request, sessionId);
  const warm = await claimTurn(channel);
  assert.equal(warm.boxMemoryMib, 2048);
  assert.equal(await reservedOn("changed"), 64 + 2048);
  await endTurn(channel, warm);

  await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
  channel.line.boxes.delete(sessionId);
  await sendAs(request, sessionId);
  assert.equal((await claimTurn(channel)).boxMemoryMib, 3072);
  assert.equal(await reservedOn("changed"), 64 + 3072);
});

test("a turn that moves to another host shows the box of its last claim, and drops what the host before it reports", async (t) => {
  const { call, start, patch, connect, turnOf } = await openTenant("moving", ["before", "next"]);
  const before = await connect("before", []);
  t.after(before.close);
  const { sessionId } = await start({ boxMemoryMib: 2048 });
  const { turnId } = await claimTurn(before);
  assert.equal((await turnOf(turnId)).boxMemory?.reservedMib, 2048);

  await patch(sessionId, 3072);
  const next = await connect("next", []);
  t.after(next.close);
  const failedAt = new Date().toISOString();
  const updating = { type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt } as const;
  await assert.rejects(before.send(updating), /not offered to it/);
  await claimTurn(next);
  await call("recordTurnMemory", { hostId: "before", turns: [{ turnId, usedMib: 2000 }] });
  const { boxMemory } = await turnOf(turnId);
  assert.deepEqual([boxMemory?.reservedMib, boxMemory?.usedMib], [3072, undefined]);
});

test("a memory changed while the release is unreadable is refused with what to do and not stored, and the start waits on", async (t) => {
  const opened = await openTenant("unreadable", ["unreadable"]);
  const { tenant, start, sessionOf, connect } = opened;
  const channel = await connect("unreadable", []);
  t.after(channel.close);
  await place("unreadable", "Paused");
  t.after(() => publish(localRelease()));
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  await publish("unreadable");
  await tenant().pass(RELEASE_CACHE_MS);
  const request = await personRequests("unreadable");

  const response = await request(`/v1/sessions/${sessionId}`, { method: "PATCH", body: '{"boxMemoryMib":2048}' });
  const { code, title, fix } = (await response.json()) as { code: string; title: string; fix: string };
  assert.deepEqual([response.status, code, title], [422, "ImageNotReleased", "The published release is unreadable"]);
  assert.equal(
    fix,
    "Ask the operator to publish a release with the release workflow, then change the memory again; until then the session waits with the memory it had",
  );
  const { state, boxMemoryMib } = await sessionOf(sessionId);
  assert.deepEqual([state, boxMemoryMib], ["Queued", 3000]);

  await publish(localRelease());
  await place("unreadable", "Open");
  await tenant().pass(RELEASE_CACHE_MS);
  await channel.beat({ sessionIds: [], turnIds: [] });
  assert.equal((await claimTurn(channel)).boxMemoryMib, 3000);
});

test("a turn is told what to do when no host can hold the memory it asks for a Queued session, and when the session Failed", async (t) => {
  const { tenant, store, runTurn, start, sessionOf, connect } = await openTenant("refused", ["refused"]);
  await runTurn("caller", "refused", 64);
  const broken = "00000000-0000-4000-8000-000000000000";
  await runTurn(broken, "refused", 64);
  await store(`UPDATE turn_records SET is_open = 0, state = 'Completed' WHERE turn_id = '${broken}'`);
  await store(`UPDATE session_records SET state = 'Failed' WHERE session_id = '${broken}'`);
  const channel = await connect("refused", ["caller"]);
  t.after(channel.close);
  await place("refused", "Paused");
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  const patchAsTurn = await turnRequests("refused", "caller", await tenant().pass(0));
  const refusal = async (id: string, boxMemoryMib: number) => {
    const response = await patchAsTurn(`/v1/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ boxMemoryMib }),
    });
    const { code, detail, fix } = (await response.json()) as { code: string; detail: string; fix: string };
    return { status: response.status, code, detail, fix };
  };

  assert.deepEqual(await refusal(sessionId, 60_000), {
    status: 409,
    code: "NoHostAvailable",
    detail:
      "the session's box needs 60000 MiB of memory and 1024 MiB of disk, and the largest admission budget of any host is 16384 MiB of memory and 400000 MiB of disk",
    fix: "Lower the session's boxMemoryMib or the persona's boxDiskMib, raise a host's oversubscription percent, or enrol a larger host, then change the memory again; until then the session waits with the memory it had",
  });
  const { state, boxMemoryMib } = await sessionOf(sessionId);
  assert.deepEqual([state, boxMemoryMib], ["Queued", 3000]);
  assert.deepEqual(await refusal(broken, 2048), {
    status: 409,
    code: "SessionFailed",
    detail: `session ${broken} failed, so it boots no box again and its memory cannot change`,
    fix: "Start a new session with this boxMemoryMib",
  });

  await place("refused", "Open");
  await channel.beat({ sessionIds: ["caller"], turnIds: ["caller"] });
  assert.equal((await claimTurn(channel)).boxMemoryMib, 3000);
});
