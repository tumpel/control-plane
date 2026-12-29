import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CloseCode } from "@tumpel/schemas";
import type { Channel, HostMessage } from "../../control-plane-test/test/channel.ts";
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

const openTranscript = async (id: string, address = {}) => {
  const opened = await openTenant(id, [id]);
  const { start, connect, tenant } = opened;
  const request = await personRequests(id);
  const channel = await connect(id, [], 0, address);

  const claim = async (): Promise<Turn> => {
    const { sessionId, turnId, boxId } = await channel.next("TurnOffer");
    await channel.send({ type: "TurnClaim", turnId, boxId });
    await channel.next("TurnClaimed");
    return { sessionId, turnId };
  };
  const send = ({ turnId }: Turn, firstLineSeq: number, lines: string[], on: Channel = channel): Promise<void> =>
    on.send({ type: "TurnLines", turnId, firstLineSeq, lines });
  const complete = async ({ turnId }: Turn, lastLineSeq: number): Promise<void> => {
    await channel.send({ type: "TurnComplete", turnId, lastLineSeq, completedAt: new Date().toISOString() });
    const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
    await env.STORE.put(storageKey, "snapshot");
    await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });
  };
  const page = async ({ sessionId }: Pick<Turn, "sessionId">, query: string): Promise<Page> => {
    const answer = await request(`/v1/sessions/${sessionId}/transcript?${query}`, {});
    assert.equal(answer.status, 200);
    return (await answer.json()) as Page;
  };
  const readFrom = async (turn: Pick<Turn, "sessionId">, from: number, own = ""): Promise<Page["lines"]> => {
    const lines: Page["lines"] = [];
    for (let cursor = from; ; ) {
      const next = await page(turn, `after=${cursor}&limit=1000&maxBytes=1048576${own}`);
      lines.push(...next.lines);
      if (next.finished || next.cursor === cursor) return lines;
      cursor = next.cursor;
    }
  };
  return {
    ...opened,
    channel,
    claim,
    send,
    complete,
    page,
    readFrom,
    startTurn: async () => {
      await start({}, Date.now());
      return claim();
    },
    nextTurn: async ({ sessionId }: Turn) => {
      const headers = { "content-type": "application/json" };
      const body = JSON.stringify({ prompt: "go on" });
      const sent = await request(`/v1/sessions/${sessionId}/turns`, { method: "POST", headers, body });
      assert.equal(sent.status, 200, await sent.text());
      return claim();
    },
    listed: () => tenant().takeListed(),
  };
};

const texts = (lines: Page["lines"]): string[] => lines.map(({ text }) => text);
const seqs = (lines: Page["lines"]): number[] => lines.map(({ lineSeq }) => lineSeq);

test("a turn with a row keeps its lines in numbered files, reads back from any line, and is deleted, all without a listing", async (t) => {
  const id = "numbered";
  const { channel, call, startTurn, send, complete, page, readFrom, turnOf, listed } = await openTranscript(id);
  t.after(channel.close);
  const turn = await startTurn();
  await giveRow(id, turn, 1);
  await listed();
  const printed = [...said(1, 1699), RESULT];
  for (let first = 0; first < printed.length; first += FILE_LINES) {
    const batch = printed.slice(first, first + FILE_LINES);
    await send(turn, first + 1, batch);
    await send(turn, first + 1, batch);
  }
  assert.deepEqual(await rowOf(turn.turnId), { is_open: 1, first_line_seq: 1, last_line_seq: 1700, file_count: 9 });
  assert.equal((await turnOf(turn.turnId)).lineCount, 1700);
  assert.equal((await page(turn, "after=1690")).finished, false);

  await complete(turn, 1700);
  const { state, lineCount } = await turnOf(turn.turnId);
  assert.deepEqual([state, lineCount], ["Completed", 1700]);
  assert.deepEqual(texts(await readFrom(turn, 0)), printed);
  for (const from of [1, 199, 200, 201, 777, 1599, 1600, 1699])
    assert.deepEqual(texts(await readFrom(turn, from)), printed.slice(from), `from line ${from}`);
  assert.deepEqual(await readFrom(turn, 1700), []);
  const compact = (await page(turn, "after=777&limit=2&compact=true")) as unknown as {
    turns: { lines: { lineSeq: number; text: string }[] }[];
  };
  assert.deepEqual(
    compact.turns[0]?.lines.map(({ lineSeq, text }) => [lineSeq, text]),
    [
      [778, "line 778"],
      [779, "line 779"],
    ],
  );
  await env.STORE.put(`${id}/lines/${turn.turnId}/10.jsonl`, "stored before its row");
  assert.deepEqual(texts(await readFrom(turn, 1600)), printed.slice(1600));

  const { deleted } = (await call("deleteSession", { sessionId: turn.sessionId })) as { deleted: { kind: string } };
  assert.equal(deleted.kind, "Deleted");
  assert.deepEqual(await listed(), []);
  assert.deepEqual([await filesOf(`${id}/lines/`), await rowOf(turn.turnId)], [[], undefined]);
});

test("a session reads and goes in one piece when only some of its turns have a row", async (t) => {
  const id = "mixed";
  const { channel, call, startTurn, nextTurn, send, complete, readFrom } = await openTranscript(id);
  t.after(channel.close);
  const first = await startTurn();
  await send(first, 1, said(1, 3));
  await send(first, 4, [RESULT]);
  await complete(first, 4);
  const second = await nextTurn(first);
  await giveRow(id, second, 5);
  await send(second, 5, said(5, 2));
  await send(second, 7, [RESULT]);
  await complete(second, 7);
  const third = await nextTurn(first);
  await send(third, 8, [...said(8, 2), RESULT]);
  await complete(third, 10);

  const all = await readFrom(first, 0);
  assert.deepEqual(texts(all), [...said(1, 3), RESULT, ...said(5, 2), RESULT, ...said(8, 2), RESULT]);
  assert.deepEqual(seqs(await readFrom(first, 2)), [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(seqs(await readFrom(first, 5)), [6, 7, 8, 9, 10]);
  for (const [turn, own] of [
    [first, [1, 2, 3, 4]],
    [second, [5, 6, 7]],
    [third, [8, 9, 10]],
  ] as const)
    assert.deepEqual(seqs(await readFrom(first, 0, `&turnId=${turn.turnId}`)), own);

  await call("deleteSession", { sessionId: first.sessionId });
  assert.deepEqual([await filesOf(`${id}/lines/`), await filesOf(`${id}/transcripts/`)], [[], []]);
});

test("a turn with a row fails on lines that are left out, and what comes after its end is stored nowhere", async (t) => {
  const id = "left-out";
  const { channel, startTurn, nextTurn, send, turnOf, readFrom } = await openTranscript(id);
  t.after(channel.close);
  const gap = await startTurn();
  await giveRow(id, gap, 1);
  await send(gap, 1, said(1, 2));
  await send(gap, 4, said(4, 1));
  const failed = await turnOf(gap.turnId);
  assert.deepEqual([failed.state, failed.reason, failed.lineCount], ["Failed", "TranscriptGap", 2]);
  const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
  await env.STORE.put(storageKey, "snapshot");
  await channel.send({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });

  const short = await nextTurn(gap);
  await giveRow(id, short, 3);
  await send(short, 3, [RESULT]);
  const completedAt = new Date().toISOString();
  await channel.send({ type: "TurnComplete", turnId: short.turnId, lastLineSeq: 5, completedAt });
  assert.equal((await turnOf(short.turnId)).reason, "TranscriptGap");
  await send(short, 4, said(4, 1));
  assert.deepEqual(await rowOf(short.turnId), { is_open: 0, first_line_seq: 3, last_line_seq: 3, file_count: 1 });
  assert.deepEqual(seqs(await readFrom(gap, 0)), [1, 2, 3]);
});

test("a host sends the end of a turn again when the table of transcripts gave no answer", async (t) => {
  const id = "unanswered";
  const { startTurn, send, connect, channel, turnOf } = await openTranscript(id);
  const turn = await startTurn();
  await giveRow(id, turn, 1);
  await send(turn, 1, [RESULT]);
  const completedAt = new Date().toISOString();
  const ends: HostMessage = { type: "TurnComplete", turnId: turn.turnId, lastLineSeq: 1, completedAt };
  await env.DB.prepare("ALTER TABLE turn_transcripts RENAME TO away").run();
  void channel.send(ends);
  assert.equal((await channel.closed).code, CloseCode.StoreFailed);
  await env.DB.prepare("ALTER TABLE away RENAME TO turn_transcripts").run();

  const again = await connect(id, [turn.turnId], channel.received());
  t.after(again.close);
  await Promise.all(channel.unacked().map(again.send));
  await again.next("SnapshotRequest");
  assert.equal((await turnOf(turn.turnId)).state, "Running");
});

test("a judge reads the end of turns with a row without a listing", async (t) => {
  const id = "judged-rows";
  const { tenant, goalMet, startOwn, complete, claimOffer, judgedOf } = await openJudged(t, id);
  arbiter.rule = ({ state }) => ({ choice: state.includes("all of it") ? "Yes" : "No", probability: 1 });
  const job = await startOwn([goalMet, { judge: "Regex", pattern: "PR #\\d+ is open" }]);
  await giveRow(id, job, 1);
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
