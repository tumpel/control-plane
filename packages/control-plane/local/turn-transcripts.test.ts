import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { chunkKey, filesAfter, readEnd } from "../src/transcript.ts";
import {
  encodeLines,
  storeLines,
  type TranscriptStores,
  type TurnTranscript,
  transcriptOf,
} from "../src/turn-transcripts.ts";
import { openJudged } from "./foreman-crew.ts";
import { arbiter, env, harness, openTenant, personRequests, RESULT } from "./hosted-tenant.ts";

after(() => harness.close());

type Turn = { sessionId: string; turnId: string };
type Page = { lines: { lineSeq: number; text: string; turnId: string }[]; cursor: number; finished: boolean };

const FILE_LINES = 200;

const giveRow = (tenantId: string, { sessionId, turnId }: Turn, firstLineSeq: number): Promise<unknown> =>
  env.DB.prepare(
    `INSERT INTO turn_transcripts (turn_id, tenant_id, host_id, session_id, harness, is_open, first_line_seq, last_line_seq, file_count, outcome, updated_at)
     VALUES ('${turnId}', '${tenantId}', '${tenantId}', '${sessionId}', 'ClaudeCode', 1, ${firstLineSeq}, ${firstLineSeq - 1}, 0, '{"cost":"None"}', 1)`,
  ).run();

const dropRow = ({ turnId }: Turn): Promise<unknown> =>
  env.DB.prepare(`DELETE FROM turn_transcripts WHERE turn_id = '${turnId}'`).run();

const rowOf = async (turnId: string): Promise<unknown> =>
  (
    await env.DB.prepare(
      `SELECT is_open, first_line_seq, last_line_seq, file_count FROM turn_transcripts WHERE turn_id = '${turnId}'`,
    ).run()
  ).results[0];

const filesOf = async (prefix: string): Promise<string[]> => {
  const { objects } = await env.STORE.list({ prefix });
  return objects.map(({ key }) => key);
};

const said = (from: number, count: number): string[] =>
  Array.from({ length: count }, (_, at) =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `line ${from + at}` }] } }),
  );

const openTranscript = async (id: string) => {
  const opened = await openTenant(id, [id]);
  const request = await personRequests(id);
  const channel = await opened.connect(id, []);
  const sendLines = ({ turnId }: Turn, firstLineSeq: number, lines: string[]): Promise<void> =>
    channel.send({ type: "TurnLines", turnId, firstLineSeq, lines });
  const complete = ({ turnId }: Turn, lastLineSeq: number): Promise<void> =>
    channel.send({ type: "TurnComplete", turnId, lastLineSeq, completedAt: new Date().toISOString() });
  const snapshot = async (): Promise<void> => {
    const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  return { ...opened, request, channel, sendLines, complete, snapshot };
};

const GO_ON = { method: "POST", body: JSON.stringify({ prompt: "go on" }) };
const pageOf = async (answer: Response): Promise<Page> => (await answer.json()) as Page;
const texts = (lines: Page["lines"]): string[] => lines.map(({ text }) => text);
const seqs = (lines: Page["lines"]): number[] => lines.map(({ lineSeq }) => lineSeq);

test("a turn with a row keeps its lines in numbered files, reads back from any line, and is deleted, all without a listing", async (t) => {
  const id = "numbered";
  const { tenant, channel, call, start, sendLines, complete, snapshot, request, turnOf } = await openTranscript(id);
  t.after(channel.close);
  await start({}, Date.now());
  const turn = await claimTurn(channel);
  await tenant().takeListed();
  const printed = [...said(1, 699), RESULT];
  for (let first = 0; first < 700; first += FILE_LINES) {
    await sendLines(turn, first + 1, printed.slice(first, first + FILE_LINES));
    await sendLines(turn, first + 1, printed.slice(first, first + FILE_LINES));
  }
  assert.deepEqual(await rowOf(turn.turnId), { is_open: 1, first_line_seq: 1, last_line_seq: 700, file_count: 4 });
  const path = `/v1/sessions/${turn.sessionId}/transcript?limit=1000&maxBytes=1048576`;
  assert.equal((await pageOf(await request(`${path}&after=690`, {}))).finished, false);

  await complete(turn, 700);
  await snapshot();
  const { state, lineCount } = await turnOf(turn.turnId);
  assert.deepEqual([state, lineCount], ["Completed", 700]);
  for (const after of [0, 1, 199, 200, 201, 577, 599, 600, 699, 700])
    assert.deepEqual(
      texts((await pageOf(await request(`${path}&after=${after}`, {}))).lines),
      printed.slice(after),
      `after line ${after}`,
    );
  const compact = (await pageOf(
    await request(`/v1/sessions/${turn.sessionId}/transcript?after=577&limit=2&compact=true`, {}),
  )) as unknown as { turns: { lines: { lineSeq: number; text: string }[] }[] };
  assert.deepEqual(
    compact.turns[0]?.lines.map(({ lineSeq, text }) => [lineSeq, text]),
    [
      [578, "line 578"],
      [579, "line 579"],
    ],
  );

  await env.STORE.put(`${id}/lines/${turn.turnId}/5.jsonl`, "stored before its row");
  const { deleted } = (await call("deleteSession", { sessionId: turn.sessionId })) as { deleted: { kind: string } };
  assert.equal(deleted.kind, "Deleted");
  assert.deepEqual(await tenant().takeListed(), []);
  assert.deepEqual([await filesOf(`${id}/lines/`), await rowOf(turn.turnId)], [[], undefined]);
});

test("a session reads and goes in one piece when only some of its turns have a row", async (t) => {
  const id = "mixed";
  const { channel, call, start, sendLines, complete, snapshot, request } = await openTranscript(id);
  t.after(channel.close);
  await start({}, Date.now());
  const first = await claimTurn(channel);
  await dropRow(first);
  await sendLines(first, 1, said(1, 3));
  await sendLines(first, 4, [RESULT]);
  await complete(first, 4);
  await snapshot();
  await request(`/v1/sessions/${first.sessionId}/turns`, GO_ON);
  const second = await claimTurn(channel);
  await sendLines(second, 5, said(5, 2));
  await sendLines(second, 7, [RESULT]);
  await complete(second, 7);
  await snapshot();
  await request(`/v1/sessions/${first.sessionId}/turns`, GO_ON);
  const third = await claimTurn(channel);
  await dropRow(third);
  await sendLines(third, 8, [...said(8, 2), RESULT]);
  await complete(third, 10);
  await snapshot();

  const path = `/v1/sessions/${first.sessionId}/transcript`;
  const all = [...said(1, 3), RESULT, ...said(5, 2), RESULT, ...said(8, 2), RESULT];
  assert.deepEqual(texts((await pageOf(await request(path, {}))).lines), all);
  assert.deepEqual(seqs((await pageOf(await request(`${path}?after=2`, {}))).lines), [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(seqs((await pageOf(await request(`${path}?after=5`, {}))).lines), [6, 7, 8, 9, 10]);
  assert.deepEqual(seqs((await pageOf(await request(`${path}?turnId=${first.turnId}`, {}))).lines), [1, 2, 3, 4]);
  assert.deepEqual(seqs((await pageOf(await request(`${path}?turnId=${second.turnId}`, {}))).lines), [5, 6, 7]);
  assert.deepEqual(seqs((await pageOf(await request(`${path}?turnId=${third.turnId}`, {}))).lines), [8, 9, 10]);

  await call("deleteSession", { sessionId: first.sessionId });
  assert.deepEqual([await filesOf(`${id}/lines/`), await filesOf(`${id}/transcripts/`)], [[], []]);
});

test("a turn with a row fails on lines that are left out, and what comes after its end is stored nowhere", async (t) => {
  const id = "left-out";
  const { channel, start, sendLines, complete, snapshot, request, turnOf } = await openTranscript(id);
  t.after(channel.close);
  await start({}, Date.now());
  const gap = await claimTurn(channel);
  await sendLines(gap, 1, said(1, 2));
  await sendLines(gap, 4, said(4, 1));
  const failed = await turnOf(gap.turnId);
  assert.deepEqual([failed.state, failed.reason, failed.lineCount], ["Failed", "TranscriptGap", 2]);
  await snapshot();

  await request(`/v1/sessions/${gap.sessionId}/turns`, GO_ON);
  const short = await claimTurn(channel);
  await sendLines(short, 3, [RESULT]);
  await complete(short, 5);
  assert.equal((await turnOf(short.turnId)).reason, "TranscriptGap");
  await sendLines(short, 4, said(4, 1));
  assert.deepEqual(await rowOf(short.turnId), { is_open: 0, first_line_seq: 3, last_line_seq: 3, file_count: 1 });
  assert.deepEqual(
    seqs((await pageOf(await request(`/v1/sessions/${gap.sessionId}/transcript`, {}))).lines),
    [1, 2, 3],
  );
});

test("a host sends the end of a turn again when the table of transcripts gave no answer", async (t) => {
  const id = "unanswered";
  const { tenant, start, sendLines, connect, channel, turnOf } = await openTranscript(id);
  await start({}, Date.now());
  const turn = await claimTurn(channel);
  await sendLines(turn, 1, [RESULT]);
  await tenant().failNext("Table");
  void channel.send({
    type: "TurnComplete",
    turnId: turn.turnId,
    lastLineSeq: 1,
    completedAt: new Date().toISOString(),
  });
  assert.equal((await channel.closed).code, CloseCode.StoreFailed);

  const again = await connect(id, [turn.turnId], channel.received());
  t.after(again.close);
  await Promise.all(channel.unacked().map(again.send));
  await again.next("SnapshotRequest");
  assert.equal((await turnOf(turn.turnId)).state, "Running");
});

test("the end of a turn that comes twice starts the next turn when the first one stopped before that", async (t) => {
  const { tenant, start, request, channel, turnOf } = await openTranscript("unfinished");
  t.after(channel.close);
  await start({}, Date.now());
  const { turnId, sessionId } = await claimTurn(channel);
  await request(`/v1/sessions/${sessionId}/turns`, GO_ON);
  const end = () =>
    channel.send({
      type: "TurnFailed",
      turnId,
      reason: "HarnessExited",
      detail: "ended",
      failedAt: new Date().toISOString(),
    });
  await tenant().failNext("Next");
  await assert.rejects(end());
  assert.equal((await turnOf(turnId)).state, "Failed");
  await end();
  assert.match((await channel.next("TurnOffer")).prompt, /go on/);
});

const stores = env as unknown as TranscriptStores;
const textsOf = async (files: AsyncIterable<{ lines: { text: string }[] }>): Promise<string[]> => {
  const read: string[] = [];
  for await (const { lines } of files) read.push(...lines.map(({ text }) => text));
  return read;
};
const openRow = async (turn: Turn, firstLineSeq: number): Promise<TurnTranscript> => {
  await giveRow(turn.sessionId, turn, firstLineSeq);
  return (await transcriptOf(stores.DB, turn.turnId)) ?? assert.fail("no row");
};
const storeTurn = async (turn: Turn, firstLineSeq: number, ...batches: string[][]): Promise<void> => {
  let row = await openRow(turn, firstLineSeq);
  for (const batch of batches) {
    const sent = { firstLineSeq: row.lastLineSeq + 1, texts: batch, now: 1 };
    assert.equal((await storeLines(stores, row, sent)).kind, "Stored");
    row = (await transcriptOf(stores.DB, turn.turnId)) ?? assert.fail("no row");
  }
};
const storeListed = async ({ sessionId, turnId }: Turn, firstLineSeq: number, batch: string[]): Promise<void> => {
  const lines = batch.map((text, at) => ({
    ...{ tenantId: sessionId, sessionId, turnId, text },
    ...{ lineSeq: firstLineSeq + at, createdAt: 1 },
  }));
  const last = firstLineSeq + batch.length - 1;
  await stores.STORE.put(chunkKey(sessionId, sessionId, turnId, firstLineSeq, last), encodeLines(lines));
};

test("a numbered file never changes, and a batch sent again counts only when it is the same", async () => {
  const turn = { sessionId: "once", turnId: "once" };
  const row = await openRow(turn, 1);
  const sendBatch = (now: number, lines: string[]) => storeLines(stores, row, { firstLineSeq: 1, texts: lines, now });
  const answers = await Promise.allSettled([sendBatch(1, said(1, 3)), sendBatch(2, said(1, 5))]);
  const counted = answers.filter((answer) => answer.status === "fulfilled" && answer.value.kind === "Stored");
  assert.equal(counted.length, 1);
  const { last_line_seq: last } = (await rowOf("once")) as { last_line_seq: number };
  const owner = { tenantId: "once", sessionId: "once" };
  assert.deepEqual(await textsOf(filesAfter(stores, owner, null, 0, 9)), said(1, last));

  await env.DB.prepare("UPDATE turn_transcripts SET file_count = 0, last_line_seq = 0 WHERE turn_id = 'once'").run();
  assert.equal((await sendBatch(3, said(6, last))).kind, "Differs");
  assert.deepEqual(await rowOf("once"), { is_open: 1, first_line_seq: 1, last_line_seq: 0, file_count: 0 });
  const again = await sendBatch(3, said(1, last));
  assert.notEqual(again.kind === "Stored" && again.read[0]?.line.createdAt, 3);
  assert.deepEqual(await rowOf("once"), { is_open: 1, first_line_seq: 1, last_line_seq: last, file_count: 1 });
});

test("a page ends at its last line while the turn goes on", async () => {
  const turn = { sessionId: "grows", turnId: "grows" };
  await storeTurn(turn, 1, said(1, 2), said(3, 2), said(5, 2));
  const owner = { tenantId: "grows", sessionId: "grows" };
  assert.deepEqual(await textsOf(filesAfter(stores, owner, null, 1, 3)), said(2, 2));
});

test("the end of a session reads through turns with and without a row, within its bytes", async () => {
  const id = "ends";
  const owner = { tenantId: id, sessionId: id };
  const turn = (turnId: string): Turn => ({ sessionId: id, turnId });
  await storeTurn(turn("ends-a"), 1, ["too long ago ".repeat(70_000)], ["a"]);
  await storeListed(turn("ends-b"), 3, ["b"]);
  await storeTurn(turn("ends-c"), 4, ["c"], ["d"]);
  await storeListed(turn("ends-later"), 6, ["later"]);
  const read: string[] = [];
  const STORE = new Proxy(stores.STORE, {
    get: (store, name) => {
      if (name === "get") return (key: string) => store.get(key).finally(() => read.push(key));
      return Reflect.get(store, name).bind(store);
    },
  });
  const { transcript } = await readEnd({ ...stores, STORE }, owner, null, { turnId: "ends-c", lastLineSeq: 5 });
  assert.equal(transcript, "a\nb\nc\nd");
  assert.equal(read.length, 4);
});

test("a judge reads the end of turns with a row without a listing", async (t) => {
  const id = "judged-rows";
  const { tenant, goalMet, startOwn, complete, claimOffer, judgedOf } = await openJudged(t, id);
  arbiter.rule = ({ state }) => ({ choice: state.includes("all of it") ? "Yes" : "No", probability: 1 });
  const job = await startOwn([goalMet, { judge: "Regex", pattern: "PR #\\d+ is open" }]);
  await tenant().takeListed();
  await complete(job, "all of it: PR #12 is open");
  await claimOffer();
  assert.deepEqual(
    (await judgedOf(job))[0]?.verdicts.map(({ verdict }) => verdict),
    ["Yes", "Yes"],
  );
  assert.deepEqual(
    (await tenant().takeListed()).filter((prefix) => prefix.includes(job.sessionId)),
    [],
  );
});
