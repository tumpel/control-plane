import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { Channel } from "../../control-plane-test/test/channel.ts";
import { RELEASE_CACHE_MS } from "../src/releases.ts";
import { boxGone, harness, openTenant, publish, SETTINGS_DIGEST, turnRequests } from "./hosted-tenant.ts";
import { localRelease } from "./release.ts";

after(() => harness.close());

const sendAs = async (request: Awaited<ReturnType<typeof turnRequests>>, sessionId: string): Promise<string> => {
  const response = await request(`/v1/sessions/${sessionId}/turns`, { method: "POST", body: '{"prompt":"next"}' });
  assert.equal(response.status, 200);
  return ((await response.json()) as { turnId: string }).turnId;
};

const endTurn = async (channel: Channel, { turnId, boxId }: { turnId: string; boxId: string }): Promise<void> => {
  await channel.send({ type: "TurnClaim", turnId, boxId });
  await channel.next("TurnClaimed");
  const failedAt = new Date().toISOString();
  await channel.send({ type: "TurnFailed", turnId, reason: "HarnessExited", detail: "ended", failedAt });
};

test("a start reserves and offers its own memory or else its persona's, and keeps that number while it is Queued", async (t) => {
  const { store, runTurn, stopSession, start, sessionOf, reservedOn, connect } = await openTenant("sized", ["sized"]);
  await store("UPDATE personas SET box_memory_mib = 4096");
  await runTurn("full", "sized", 13_000);
  const channel = await connect("sized", ["full"]);
  t.after(channel.close);

  const placed = await start({ boxMemoryMib: 2048 });
  const offer = await channel.next("TurnOffer");
  assert.deepEqual([offer.sessionId, offer.boxMemoryMib], [placed.sessionId, 2048]);
  assert.equal(await reservedOn("sized"), 13_000 + 2048);

  const own = await start({ boxMemoryMib: 3000 }, 20);
  const persona = await start({}, 30);
  await store("UPDATE personas SET box_memory_mib = 1024");
  for (const [{ sessionId }, boxMemoryMib] of [
    [own, 3000],
    [persona, 4096],
  ] as const) {
    const read = await sessionOf(sessionId);
    assert.deepEqual([read.state, read.boxMemoryMib], ["Queued", boxMemoryMib]);
  }
  await stopSession("full");
  await channel.send(boxGone("full"));
  const offers = [await channel.next("TurnOffer"), await channel.next("TurnOffer")];
  assert.deepEqual(
    offers.map(({ boxMemoryMib }) => boxMemoryMib),
    [3000, 4096],
  );
  assert.equal(await reservedOn("sized"), 2048 + 3000 + 4096);
});

test("a changed memory leaves the box that is up alone and counts for each next box: a send, a wait for room and a move", async (t) => {
  const opened = await openTenant("changed", ["home", "away"]);
  const { tenant, store, runTurn, stopSession, start, patch, sessionOf, reservedOn, connect } = opened;
  await runTurn("full", "away", 16_000);
  await runTurn("caller", "away", 64);
  const home = await connect("home", []);
  const away = await connect("away", ["full", "caller"]);
  t.after(home.close);
  t.after(away.close);
  const { sessionId } = await start({ boxMemoryMib: 2048 });
  const request = await turnRequests("changed", "caller", await tenant().pass(0));
  const send = () => sendAs(request, sessionId);
  const stopBox = () => store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
  await endTurn(home, await home.next("TurnOffer"));

  const { session } = await patch(sessionId, 3072);
  assert.deepEqual([session.state, session.boxMemoryMib], ["Idle", 3072]);
  await send();
  const warm = await home.next("TurnOffer");
  assert.equal(warm.boxMemoryMib, 2048);
  assert.equal(await reservedOn("home"), 2048);
  await endTurn(home, warm);

  await stopBox();
  await send();
  const sent = await home.next("TurnOffer");
  assert.equal(sent.boxMemoryMib, 3072);
  assert.equal(await reservedOn("home"), 3072);
  await endTurn(home, sent);

  await stopBox();
  await runTurn("busy", "home", 14_000);
  await patch(sessionId, 4096);
  await send();
  assert.equal(await reservedOn("home"), 14_000);
  await stopSession("busy");
  await home.send(boxGone("busy"));
  const waited = await home.next("TurnOffer");
  assert.equal(waited.boxMemoryMib, 4096);
  assert.equal(await reservedOn("home"), 4096);

  await stopSession("full");
  await away.send(boxGone("full"));
  const failedAt = new Date().toISOString();
  const { turnId } = waited;
  await tenant().hold("Fleet");
  const handedOver = home.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  await tenant().reached();
  await patch(sessionId, 5120);
  assert.equal(await reservedOn("home"), 4096);
  await tenant().release();
  await handedOver;
  assert.equal((await away.next("TurnOffer")).boxMemoryMib, 5120);
  assert.equal(await reservedOn("away"), 64 + 5120);
  assert.equal((await sessionOf(sessionId)).boxMemoryMib, 5120);
});

test("a turn that moves to another host shows the box of its last claim, and drops what the host before it reports", async (t) => {
  const { call, start, patch, connect, turnOf } = await openTenant("moving", ["before", "next"]);
  const before = await connect("before", []);
  t.after(before.close);
  const { sessionId } = await start({ boxMemoryMib: 2048 });
  const { turnId, boxId } = await before.next("TurnOffer");
  await before.send({ type: "TurnClaim", turnId, boxId });
  assert.equal((await turnOf(turnId)).boxMemory?.reservedMib, 2048);

  await patch(sessionId, 3072);
  const next = await connect("next", []);
  t.after(next.close);
  const failedAt = new Date().toISOString();
  await before.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  const offer = await next.next("TurnOffer");
  assert.equal((await turnOf(turnId)).boxMemory, undefined);
  await next.send({ type: "TurnClaim", turnId, boxId: offer.boxId });
  await call("recordTurnMemory", { hostId: "before", turns: [{ turnId, usedMib: 2000 }] });
  const { boxMemory } = await turnOf(turnId);
  assert.deepEqual([boxMemory?.reservedMib, boxMemory?.usedMib], [3072, undefined]);
});

test("a smaller memory places a Queued session at once", async (t) => {
  const { runTurn, start, patch, connect } = await openTenant("smaller", ["smaller"]);
  await runTurn("full", "smaller", 13_000);
  const channel = await connect("smaller", ["full"]);
  t.after(channel.close);
  const { sessionId, state } = await start({ boxMemoryMib: 8192 });
  assert.equal(state, "Queued");
  const { session } = await patch(sessionId, 2048);
  assert.deepEqual([session.state, session.boxMemoryMib], ["Running", 2048]);
  assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 2048);
});

for (const step of ["Fleet", "Wake"] as const) {
  test(`a memory changed while a try places the Queued session with the old one wins, up to the ${step} read of that try`, async (t) => {
    const id = `races-${step}`;
    const { tenant, runTurn, stopSession, start, patch, sessionOf, reservedOn, connect } = await openTenant(id, [id]);
    await runTurn("full", id, 8000);
    await runTurn("other", id, 8000);
    const channel = await connect(id, ["full", "other"]);
    t.after(channel.close);
    const { sessionId } = await start({ boxMemoryMib: 3000 });
    await stopSession("full");
    await tenant().hold(step);
    const freed = channel.send(boxGone("full"));
    await tenant().reached();
    await patch(sessionId, 12_000);
    await tenant().release();
    await freed;
    const { state, boxMemoryMib } = await sessionOf(sessionId);
    assert.deepEqual([state, boxMemoryMib, await reservedOn(id)], ["Queued", 12_000, 8000]);

    await stopSession("other");
    await channel.send(boxGone("other"));
    assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 12_000);
  });
}

test("a memory changed while the release is unreadable is refused with what to do and not stored, and the start waits on", async (t) => {
  const opened = await openTenant("unreadable", ["unreadable"]);
  const { tenant, runTurn, stopSession, start, sessionOf, connect } = opened;
  await runTurn("full", "unreadable", 16_000);
  const channel = await connect("unreadable", ["full"]);
  t.after(channel.close);
  t.after(() => publish(localRelease()));
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  await publish("unreadable");
  const request = await turnRequests("unreadable", "full", await tenant().pass(RELEASE_CACHE_MS));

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
  await stopSession("full");
  await channel.send(boxGone("full"));
  assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 3000);
});

const UNPLACEABLE = [
  { id: "unreadable", cause: "the release is unreadable", release: "unreadable", settings: SETTINGS_DIGEST },
  {
    id: "imageless",
    cause: "the release carries no image",
    release: { ...localRelease(), images: [], harnessLayers: [] },
    settings: SETTINGS_DIGEST,
  },
  {
    id: "settingless",
    cause: "the persona's settings file cannot be read",
    release: localRelease(),
    settings: "missing",
  },
];

for (const { id, cause, release, settings } of UNPLACEABLE) {
  test(`a change of memory never ends a waiting start, also when ${cause} after its check`, async (t) => {
    const tenantId = `start-${id}`;
    const opened = await openTenant(tenantId, [tenantId]);
    const { tenant, store, runTurn, stopSession, start, patch, sessionOf, connect } = opened;
    await runTurn("full", tenantId, 16_000);
    const channel = await connect(tenantId, ["full"]);
    t.after(channel.close);
    t.after(() => publish(localRelease()));
    const { sessionId } = await start({ boxMemoryMib: 3000 });

    await tenant().hold("Fleet");
    const changed = patch(sessionId, 2048);
    await tenant().reached();
    await publish(release);
    await store(`UPDATE persona_files SET digest = '${settings}'`);
    await tenant().pass(RELEASE_CACHE_MS);
    await tenant().release();
    assert.equal((await changed).kind, "Patched");
    const { state, boxMemoryMib } = await sessionOf(sessionId);
    assert.deepEqual([state, boxMemoryMib], ["Queued", 2048]);

    await publish(localRelease());
    await store(`UPDATE persona_files SET digest = '${SETTINGS_DIGEST}'`);
    await tenant().pass(RELEASE_CACHE_MS);
    await stopSession("full");
    await channel.send(boxGone("full"));
    assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 2048);
  });

  test(`a change of memory never ends a turn that waits in a session that had a box, also when ${cause} after its check`, async (t) => {
    const tenantId = `turn-${id}`;
    const opened = await openTenant(tenantId, [tenantId]);
    const { tenant, store, runTurn, stopSession, start, patch, sessionOf, turnOf, connect } = opened;
    const channel = await connect(tenantId, []);
    t.after(channel.close);
    t.after(() => publish(localRelease()));
    const { sessionId } = await start({ boxMemoryMib: 3000 });
    await endTurn(channel, await channel.next("TurnOffer"));
    await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
    await runTurn("full", tenantId, 16_000);
    const turnId = await sendAs(await turnRequests(tenantId, "full", await tenant().pass(0)), sessionId);

    await tenant().hold("Fleet");
    const changed = patch(sessionId, 2048);
    await tenant().reached();
    await publish(release);
    await store(`UPDATE persona_files SET digest = '${settings}'`);
    await tenant().pass(RELEASE_CACHE_MS);
    await tenant().release();
    assert.equal((await changed).kind, "Patched");
    assert.equal((await turnOf(turnId)).state, "Offered");
    assert.equal((await sessionOf(sessionId)).boxMemoryMib, 2048);

    await publish(localRelease());
    await store(`UPDATE persona_files SET digest = '${SETTINGS_DIGEST}'`);
    await tenant().pass(RELEASE_CACHE_MS);
    await stopSession("full");
    await channel.send(boxGone("full"));
    const offer = await channel.next("TurnOffer");
    assert.deepEqual([offer.turnId, offer.boxMemoryMib], [turnId, 2048]);
  });
}

test("a change of memory never ends a turn that waits in an Idle session whose host can no longer run its harness", async (t) => {
  const { store, runTurn, patch, turnOf, connect } = await openTenant("downgraded", ["downgraded"]);
  await runTurn("waiting", "downgraded", 3000);
  const channel = await connect("downgraded", ["waiting"]);
  t.after(channel.close);
  await store("UPDATE session_records SET state = 'Idle', harness = 'Antigravity'");
  await store("UPDATE turn_records SET state = 'Offered', phase = 'Waiting'");

  const { kind, session } = await patch("waiting", 2048);
  assert.deepEqual([kind, session.state, session.boxMemoryMib], ["Patched", "Idle", 2048]);
  assert.equal((await turnOf("waiting")).state, "Offered");
});

test("a memory no host can hold is refused while a turn waits in a session without a box, and the turn waits on with the memory it had", async (t) => {
  const opened = await openTenant("outgrown", ["outgrown"]);
  const { tenant, store, runTurn, stopSession, start, patch, sessionOf, turnOf, connect } = opened;
  const channel = await connect("outgrown", []);
  t.after(channel.close);
  t.after(() => publish(localRelease()));
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  await endTurn(channel, await channel.next("TurnOffer"));
  await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
  const { kind, session } = await patch(sessionId, 60_000);
  assert.deepEqual([kind, session.boxMemoryMib], ["Patched", 60_000]);
  await patch(sessionId, 3000);
  await runTurn("full", "outgrown", 16_000);
  const request = await turnRequests("outgrown", "full", await tenant().pass(0));
  const turnId = await sendAs(request, sessionId);

  const response = await request(`/v1/sessions/${sessionId}`, { method: "PATCH", body: '{"boxMemoryMib":60000}' });
  const { code, fix } = (await response.json()) as { code: string; fix: string };
  assert.deepEqual([response.status, code], [409, "NoHostAvailable"]);
  assert.match(fix, /then change the memory again; until then the session waits with the memory it had$/);
  await publish("unreadable");
  await tenant().pass(RELEASE_CACHE_MS);
  assert.equal((await patch(sessionId, 60_000)).kind, "ReleaseUnreadable");
  assert.equal((await sessionOf(sessionId)).boxMemoryMib, 3000);
  assert.equal((await turnOf(turnId)).state, "Offered");

  await publish(localRelease());
  await tenant().pass(RELEASE_CACHE_MS);
  await stopSession("full");
  await channel.send(boxGone("full"));
  const offer = await channel.next("TurnOffer");
  assert.deepEqual([offer.turnId, offer.boxMemoryMib], [turnId, 3000]);
});

test("a memory no host can hold counts for the next box when the waiting turn gets its box during the check", async (t) => {
  const opened = await openTenant("overtaken", ["overtaken"]);
  const { tenant, store, runTurn, stopSession, start, patch, connect } = opened;
  const channel = await connect("overtaken", []);
  t.after(channel.close);
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  await endTurn(channel, await channel.next("TurnOffer"));
  await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
  await runTurn("full", "overtaken", 16_000);
  await sendAs(await turnRequests("overtaken", "full", await tenant().pass(0)), sessionId);

  await tenant().hold("Fleet");
  const changed = patch(sessionId, 60_000);
  await tenant().reached();
  await stopSession("full");
  await channel.send(boxGone("full"));
  assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 3000);
  await tenant().release();
  const { kind, session } = await changed;
  assert.deepEqual([kind, session.boxMemoryMib], ["Patched", 60_000]);
});

test("a session whose box is up takes a memory no host can hold, and its turn outlasts the move to another host and room there", async (t) => {
  const { runTurn, stopSession, start, patch, turnOf, connect } = await openTenant("outgrows", ["updating", "small"]);
  const updating = await connect("updating", []);
  t.after(updating.close);
  const { sessionId } = await start({ boxMemoryMib: 3000 });
  const { turnId } = await updating.next("TurnOffer");
  await runTurn("full", "small", 1000);
  const small = await connect("small", ["full"]);
  t.after(small.close);

  const { kind, session } = await patch(sessionId, 60_000);
  assert.deepEqual([kind, session.boxMemoryMib], ["Patched", 60_000]);
  const failedAt = new Date().toISOString();
  await updating.send({ type: "TurnFailed", turnId, reason: "HostUpdating", detail: "updating", failedAt });
  assert.equal((await turnOf(turnId)).state, "Offered");
  await stopSession("full");
  await small.send(boxGone("full"));
  assert.equal((await turnOf(turnId)).state, "Offered");

  await patch(sessionId, 2048);
  const offer = await updating.next("TurnOffer");
  assert.deepEqual([offer.turnId, offer.boxMemoryMib], [turnId, 2048]);
});

test("a turn is told what to do when no host can hold the memory it asks for a Queued session, and when the session Failed", async (t) => {
  const { tenant, store, runTurn, stopSession, start, sessionOf, connect } = await openTenant("refused", ["refused"]);
  await runTurn("full", "refused", 16_000);
  await runTurn("caller", "refused", 64);
  const broken = "00000000-0000-4000-8000-000000000000";
  await runTurn(broken, "refused", 64);
  await store(`UPDATE turn_records SET is_open = 0, state = 'Completed' WHERE turn_id = '${broken}'`);
  await store(`UPDATE session_records SET state = 'Failed' WHERE session_id = '${broken}'`);
  const channel = await connect("refused", ["full", "caller"]);
  t.after(channel.close);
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

  await stopSession("full");
  await channel.send(boxGone("full"));
  assert.equal((await channel.next("TurnOffer")).boxMemoryMib, 3000);
});
