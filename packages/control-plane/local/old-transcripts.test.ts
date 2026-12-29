import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { copyOldTurn, type OldTurn } from "../src/old-transcripts.ts";
import type { TranscriptStores } from "../src/turn-transcripts.ts";
import { env, HOUR, harness, openTenant, personRequests, RESULT } from "./hosted-tenant.ts";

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

for (const [ending, step] of [
  ["goes on", "Free"],
  ["stops after it and is delivered again", "Fail"],
] as const)
  test(`a session deleted while a copy writes a file leaves nothing when the copy ${ending}`, async (t) => {
    const id = `old-deleted-${step.toLowerCase()}`;
    const { tenant, call, channel, runTurn, release, sessionOf } = await openOld(id);
    t.after(channel.close);
    const turn = await runTurn("Old", said(1, 2));
    await release();
    await tenant().setCopyStep("Hold");
    await sessionOf(turn.sessionId);
    await once(() => tenant().copyIsHeld());
    await call("deleteSession", { sessionId: turn.sessionId });
    assert.deepEqual(await filesOf(`${id}/`).then((keys) => keys.filter((key) => key.includes(turn.turnId))), []);
    await tenant().setCopyStep(step);
    await once(async () => (await tenant().copiesEnded()) === 1);
    assert.deepEqual([await filesOf(`${id}/lines/`), await rowOf(turn)], [[], undefined]);
  });

test("a job whose message is lost goes on at a later start of the tenant's object, without a release", async (t) => {
  const id = "old-lost";
  const { tenant, channel, runTurn, goOn, release, sessionOf } = await openOld(id);
  t.after(channel.close);
  const first = await runTurn("Old", said(1, 1));
  await goOn(first);
  const second = await runTurn("Old", said(3, 1));
  await release();
  await tenant().failNext("Copy", 2);
  await sessionOf(first.sessionId);
  await setTimeout(500);
  assert.equal(await rowOf(first), undefined);
  await tenant().pass(7 * HOUR);
  await tenant()
    .reset()
    .catch(() => undefined);
  await sessionOf(first.sessionId);
  await rowOnceCopied(first);
  await rowOnceCopied(second);
});

test("a turn that failed ten times loses its half copy, keeps its old files and lets the job go on", async (t) => {
  const id = "old-failed";
  const { channel, runTurn } = await openOld(id);
  t.after(channel.close);
  const ids = await runTurn("Old", said(1, 2));
  const old = await filesOf(`${id}/transcripts/`);
  const lines = { firstLineSeq: 1, lastLineSeq: 3 };
  const turn: OldTurn = { tenantId: id, ...ids, hostId: id, harness: "ClaudeCode", ...lines, endedAt: 1 };
  let told = 0;
  const oldTurnCopied = async (): Promise<void> => {
    told += 1;
  };
  const stores = { DB: env.DB, STORE: env.STORE } as unknown as TranscriptStores;
  const deliver = (attempt: number): Promise<void> =>
    copyOldTurn(
      { ...stores, TENANT: { getByName: () => ({ oldTurnCopied }) } },
      { tenantId: id, workId: "copy", work: { type: "CopyTurn", run: "run", turn } },
      attempt,
    );
  await deliver(10);
  assert.equal((await rowOf(ids))?.file_count, 1);
  await deliver(11);
  assert.deepEqual([await rowOf(ids), await filesOf(`${id}/lines/`)], [undefined, []]);
  assert.deepEqual([await filesOf(`${id}/transcripts/`), told], [old, 2]);
});
