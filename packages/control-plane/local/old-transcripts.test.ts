import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { rangeOf } from "../src/old-transcripts.ts";
import { env, harness, openTenant, personRequests, RESULT } from "./hosted-tenant.ts";

after(() => harness.close());

type Turn = { sessionId: string; turnId: string };
type Row = { first_line_seq: number; last_line_seq: number; file_count: number; is_copied: number; is_open: number };

const said = (from: number, count: number): string[] =>
  Array.from({ length: count }, (_, at) =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `line ${from + at}` }] } }),
  );

const filesOf = async (prefix: string): Promise<string[]> =>
  (await env.STORE.list({ prefix })).objects.map(({ key }) => key);

const rowOf = async ({ turnId }: Turn): Promise<Row | undefined> =>
  (
    await env.DB.prepare(
      `SELECT first_line_seq, last_line_seq, file_count, is_copied, is_open FROM turn_transcripts WHERE turn_id = '${turnId}'`,
    ).run()
  ).results[0] as Row | undefined;

const once = async <Found>(look: () => Promise<Found | undefined | false>): Promise<Found> => {
  for (;;) {
    const found = await look();
    if (found !== undefined && found !== false) return found;
    await setTimeout(50);
  }
};

const rowOnceCopied = (turn: Turn): Promise<Row> => once(() => rowOf(turn));

const openOld = async (id: string) => {
  const opened = await openTenant(id, [id]);
  const request = await personRequests(id);
  const channel = await opened.connect(id, []);
  let last = 0;
  const runTurn = async (stored: "Old" | "New", ...batches: string[][]): Promise<Turn> => {
    if (last === 0) await opened.start({}, Date.now());
    const turn = await claimTurn(channel);
    if (stored === "Old") await env.DB.prepare(`DELETE FROM turn_transcripts WHERE turn_id = '${turn.turnId}'`).run();
    for (const lines of [...batches, [RESULT]]) {
      await channel.send({ type: "TurnLines", turnId: turn.turnId, firstLineSeq: last + 1, lines });
      last += lines.length;
    }
    const completedAt = new Date().toISOString();
    await channel.send({ type: "TurnComplete", turnId: turn.turnId, lastLineSeq: last, completedAt });
    const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
    return turn;
  };
  const goOn = ({ sessionId }: Turn): Promise<Response> =>
    request(`/v1/sessions/${sessionId}/turns`, { method: "POST", body: JSON.stringify({ prompt: "go on" }) });
  const read = async ({ sessionId }: Turn, query: string): Promise<{ lines: { text: string }[] }> => {
    const answer = await request(`/v1/sessions/${sessionId}/transcript?limit=1000&maxBytes=1048576&${query}`, {});
    return (await answer.json()) as { lines: { text: string }[] };
  };
  const release = (): Promise<void> =>
    opened
      .tenant()
      .reset(`next-${id}`)
      .catch(() => undefined);
  return { ...opened, channel, runTurn, goOn, read, release };
};

test("a release gives every old turn its row and its numbered files, which read the same without a listing", async (t) => {
  const id = "old-turns";
  const { tenant, call, channel, runTurn, goOn, read, release, sessionOf } = await openOld(id);
  t.after(channel.close);
  const first = await runTurn("Old", said(1, 3), said(4, 1), said(5, 200), said(205, 64), said(269, 7), said(276, 64));
  await goOn(first);
  const second = await runTurn("New", said(341, 2));
  await goOn(first);
  const third = await runTurn("Old", ["x".repeat(200_000)], ["y".repeat(200_000)], said(346, 1));
  const turns = [first, second, third];
  const queries = [
    ...[0, 1, 3, 4, 203, 204, 205, 206, 340, 342, 343, 344, 345, 347].map((seq) => `after=${seq}`),
    ...turns.map(({ turnId }) => `turnId=${turnId}`),
    "compact=true&after=200",
  ];
  const readAll = () => Promise.all(queries.map((query) => read(first, query)));
  const before = await readAll();
  assert.equal(before[0]?.lines.length, 347);
  const old = await filesOf(`${id}/transcripts/`);
  assert.equal(old.length, 11);

  await release();
  await sessionOf(first.sessionId);
  await tenant().takeListed();
  const copied = { is_copied: 1, is_open: 0 };
  assert.deepEqual(await rowOnceCopied(first), { ...copied, first_line_seq: 1, last_line_seq: 340, file_count: 3 });
  assert.deepEqual(await rowOnceCopied(third), { ...copied, first_line_seq: 344, last_line_seq: 347, file_count: 2 });
  assert.equal((await rowOf(second))?.is_copied, 0);
  assert.deepEqual(await readAll(), before);
  assert.deepEqual(await tenant().takeListed(), []);
  assert.deepEqual(await filesOf(`${id}/transcripts/`), old);

  await call("deleteSession", { sessionId: first.sessionId });
  assert.deepEqual([await filesOf(`${id}/lines/`), await filesOf(`${id}/transcripts/`)], [[], []]);
});

test("a turn that misses an old file gets no row and reads as before, and the job goes on after refusals", async (t) => {
  const id = "old-gone";
  const { tenant, channel, runTurn, goOn, read, release, sessionOf } = await openOld(id);
  t.after(channel.close);
  const gone = await runTurn("Old", said(1, 2), said(3, 2));
  const [oldest = ""] = await filesOf(`${id}/transcripts/`);
  await goOn(gone);
  const kept = await runTurn("Old", said(6, 1));
  await env.STORE.delete(oldest);
  await release();
  await tenant().failNext("Archive");
  await sessionOf(gone.sessionId);
  await tenant().failNext("Table");
  await sessionOf(gone.sessionId);
  assert.equal((await rowOnceCopied(kept)).file_count, 1);
  await once(async () => (await tenant().copiesEnded()) === 2);
  assert.equal(await rowOf(gone), undefined);
  assert.deepEqual(await filesOf(`${id}/lines/${gone.turnId}/`), []);
  assert.deepEqual(
    (await read(gone, "after=0")).lines.map(({ text }) => text),
    [...said(3, 2), RESULT, ...said(6, 1), RESULT],
  );
});

for (const [ending, step, refusals] of [
  ["goes on", "Free", 0],
  ["stops after it and is delivered again", "Fail", 0],
  ["goes on and the store refuses the cleanup nine times", "Free", 9],
] as const)
  test(`a session deleted while a copy writes a file leaves nothing when the copy ${ending}`, async (t) => {
    const id = `old-deleted-${step.toLowerCase()}-${refusals}`;
    const { tenant, call, channel, runTurn, release, sessionOf } = await openOld(id);
    t.after(channel.close);
    const turn = await runTurn("Old", said(1, 2));
    await release();
    await tenant().setCopyStep("Hold");
    await sessionOf(turn.sessionId);
    await once(() => tenant().copyIsHeld());
    await call("deleteSession", { sessionId: turn.sessionId });
    assert.deepEqual(await filesOf(`${id}/`).then((keys) => keys.filter((key) => key.includes(turn.turnId))), []);
    await tenant().refuseDeletes(refusals);
    await tenant().setCopyStep(step);
    await once(async () => (await tenant().copiesEnded()) === 1);
    await once(async () => (await filesOf(`${id}/lines/`)).length === 0);
    assert.equal(await rowOf(turn), undefined);
  });

test("a turn whose second file is always refused keeps its old files, the next turn is copied, and deleting the session leaves nothing", async (t) => {
  const id = "old-refused";
  const { tenant, call, channel, runTurn, goOn, read, release, sessionOf } = await openOld(id);
  t.after(channel.close);
  const refused = await runTurn("Old", said(1, 200), said(201, 1));
  await goOn(refused);
  const next = await runTurn("Old", said(203, 1));
  const before = await read(refused, "after=0");
  const old = await filesOf(`${id}/transcripts/`);
  await release();
  await tenant().setCopyStep("RefuseSecondFile");
  t.after(() => tenant().setCopyStep("Free"));
  await sessionOf(refused.sessionId);
  await once(async () => (await tenant().copiesEnded()) === 2);
  assert.equal((await rowOf(next))?.file_count, 1);
  assert.equal(await rowOf(refused), undefined);
  assert.deepEqual([await filesOf(`${id}/transcripts/`), await read(refused, "after=0")], [old, before]);
  await call("deleteSession", { sessionId: refused.sessionId });
  await once(async () => (await filesOf(`${id}/lines/`)).length === 0);
  assert.deepEqual(await filesOf(`${id}/transcripts/`), []);
});

for (const kept of ["the one place of the release before", "the place of one range"] as const)
  test(`a release goes on from ${kept} and starts every range that has none`, async (t) => {
    const id = kept.replaceAll(" ", "-");
    const { tenant, channel, runTurn, goOn, release, sessionOf } = await openOld(id);
    t.after(channel.close);
    const saved = await runTurn("Old", said(1, 1));
    const others: Turn[] = [];
    for (const firstLineSeq of [3, 5, 7, 9, 11]) {
      await goOn(saved);
      others.push(await runTurn("Old", said(firstLineSeq, 1)));
    }
    const range = rangeOf(saved.turnId);
    const place = { ...saved, tenantId: id, hostId: id, harness: "ClaudeCode" as const, endedAt: 1 };
    await tenant().keepCopyPlace(kept === "the place of one range" ? `copyingOldTurns/${range}` : "copyingOldTurns", {
      type: "CopyTurn",
      run: "before",
      turn: { ...place, firstLineSeq: 1, lastLineSeq: 2 },
    });
    await release();
    await sessionOf(saved.sessionId);
    await rowOnceCopied(saved);
    const stored = env.DB.prepare(`SELECT updated_at FROM turn_transcripts WHERE turn_id = '${saved.turnId}'`);
    assert.deepEqual((await stored.run()).results, [{ updated_at: 1 }]);
    for (const [index, turn] of others.entries()) {
      if (rangeOf(turn.turnId) === range && turn.turnId < saved.turnId) continue;
      const { first_line_seq, last_line_seq } = await rowOnceCopied(turn);
      assert.deepEqual([first_line_seq, last_line_seq], [2 * index + 3, 2 * index + 4]);
    }
  });

for (const failure of ["Table", "Archive"] as const)
  test(`a copied turn keeps its row and files when the way to the next turn fails again and again (${failure})`, async (t) => {
    const id = `old-handoff-${failure.toLowerCase()}`;
    const { tenant, channel, runTurn, goOn, release, sessionOf } = await openOld(id);
    t.after(channel.close);
    const first = await runTurn("Old", said(1, 1));
    await goOn(first);
    const second = await runTurn("Old", said(3, 1));
    await release();
    await tenant().setCopyStep("Hold");
    await sessionOf(first.sessionId);
    await once(() => tenant().copyIsHeld());
    await tenant().failNext(failure, failure === "Table" ? 8 : 10);
    await tenant().setCopyStep("Free");
    await once(async () => (await tenant().copiesEnded()) === 2);
    for (const turn of [first, second]) {
      assert.equal((await rowOf(turn))?.file_count, 1);
      assert.equal((await filesOf(`${id}/lines/${turn.turnId}/`)).length, 1);
    }
  });
