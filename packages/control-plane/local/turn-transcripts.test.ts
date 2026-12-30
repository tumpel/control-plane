import assert from "node:assert/strict";
import { after, test } from "node:test";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { filesAfter, readEnd } from "../src/transcript.ts";
import {
  openTranscript as openRowOf,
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

type CompactPage = {
  turns: {
    lines: { lineSeq: number; parts: { kind: string; callId?: string; input?: string }[] }[];
    outcomes?: { callId: string; lineSeq: number; failed: boolean; text?: string; isCut: boolean }[];
  }[];
  cursor: number;
};

const called = (id: string, command: string): string =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
  });
const answered = (tool_use_id: string, content: string, is_error: boolean): string =>
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id, content, is_error }] } });

test("a result of 1 MB adds less than 1 kB to a compact page, reads back in full from its own file, and the turn counts its calls", async (t) => {
  const id = "outcomes";
  const { channel, start, sendLines, complete, snapshot, request } = await openTranscript(id);
  t.after(channel.close);
  await start({}, Date.now());
  const turn = await claimTurn(channel);
  const workOf = async (turnId: string) =>
    (await (await request(`/v1/turns/${turnId}`, {})).json()) as { work?: { startedAt: string; endedAt: string } };
  assert.equal((await workOf(turn.turnId)).work, undefined);
  const megabyte = "x".repeat(1_040_000);
  await sendLines(turn, 1, [...said(1, 1), called("t1", "cat log"), called("t2", "npm test")]);
  await sendLines(turn, 4, [answered("t1", megabyte, false)]);
  await sendLines(turn, 5, [answered("t2", "1 failing", true), ...said(6, 2), RESULT]);
  await complete(turn, 8);
  await snapshot();

  const read = async (query: string): Promise<string> =>
    (await request(`/v1/sessions/${turn.sessionId}/transcript?compact=true&maxBytes=1048576${query}`, {})).text();
  const [before, whole] = [await read("&after=4"), await read("&after=3")];
  assert.ok(whole.length - before.length < 1000, `the result added ${whole.length - before.length} bytes`);
  assert.deepEqual((JSON.parse(whole) as CompactPage).turns[0]?.outcomes, [
    { callId: "t1", lineSeq: 4, failed: false, isCut: true },
    { callId: "t2", lineSeq: 5, failed: true, text: "1 failing", isCut: false },
  ]);

  for (const file of [1, 3]) await env.STORE.put(`${id}/lines/${turn.turnId}/${file}.jsonl`, "never read");
  const full = JSON.parse(await read("&after=3&full=true&limit=5")) as CompactPage;
  assert.deepEqual(
    [full.turns.map(({ lines, outcomes }) => [lines, outcomes]), full.cursor],
    [[[[], [{ callId: "t1", lineSeq: 4, failed: false, text: "x".repeat(32_768), isCut: true }]]], 4],
  );
  const refused = await request(`/v1/sessions/${turn.sessionId}/transcript?full=true`, {});
  assert.deepEqual([refused.status, ((await refused.json()) as { code: string }).code], [422, "InvalidRequest"]);

  const row = await transcriptOf(stores.DB, turn.turnId);
  assert.deepEqual(row?.outcome.work, { toolCalls: 2, failedToolCalls: 1, answerLineSeq: 6 });
  const { work } = await workOf(turn.turnId);
  assert.ok(work !== undefined && Date.parse(work.startedAt) <= Date.parse(work.endedAt));
  assert.deepEqual(work, { ...work, toolCalls: 2, failedToolCalls: 1, answerLineSeq: 6 });
});

test("a session of several turns reads in one piece from any line, and by turn", async (t) => {
  const id = "several";
  const { channel, start, sendLines, complete, snapshot, request } = await openTranscript(id);
  t.after(channel.close);
  await start({}, Date.now());
  const first = await claimTurn(channel);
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
});

test("a turn with a row fails on lines that are left out, and what comes after its end is stored nowhere", async (t) => {
  const id = "left-out";
  const { channel, start, sendLines, complete, snapshot, request, turnOf } = await openTranscript(id);
  t.after(channel.close);
  await start({}, Date.now());
  const gap = await claimTurn(channel);
  await sendLines(gap, 1, said(1, 2));
  await assert.rejects(sendLines(gap, 4, said(4, 1)), /do not follow/);
  await complete(gap, 4);
  const failed = await turnOf(gap.turnId);
  assert.deepEqual([failed.state, failed.reason, failed.lineCount], ["Failed", "TranscriptGap", 2]);
  await snapshot();

  await request(`/v1/sessions/${gap.sessionId}/turns`, GO_ON);
  const short = await claimTurn(channel);
  await sendLines(short, 3, [RESULT]);
  await complete(short, 5);
  assert.equal((await turnOf(short.turnId)).reason, "TranscriptGap");
  await assert.rejects(sendLines(short, 4, said(4, 1)), /not offered to it/);
  assert.deepEqual(await rowOf(short.turnId), { is_open: 0, first_line_seq: 3, last_line_seq: 3, file_count: 1 });
  assert.deepEqual(
    seqs((await pageOf(await request(`/v1/sessions/${gap.sessionId}/transcript`, {}))).lines),
    [1, 2, 3],
  );
});

const failedAt = new Date().toISOString();
const ENDS = [
  { type: "TurnComplete", lastLineSeq: 1, completedAt: failedAt, leaves: "Running" },
  { type: "TurnFailed", reason: "HarnessExited", detail: "ended", failedAt, leaves: "Failed" },
] as const;
for (const { leaves, ...end } of ENDS)
  test(`a host sends ${end.type} again when the table of transcripts is overloaded`, async (t) => {
    const id = `overloaded-${end.type}`;
    const { tenant, start, sendLines, channel, turnOf } = await openTranscript(id);
    t.after(channel.close);
    await start({}, Date.now());
    const turn = await claimTurn(channel);
    await sendLines(turn, 1, [RESULT]);
    await tenant().failNext("Table");
    await assert.rejects(channel.send({ ...end, turnId: turn.turnId }));
    assert.equal((await turnOf(turn.turnId)).state, "Running");

    await channel.send({ ...end, turnId: turn.turnId });
    await channel.next("SnapshotRequest");
    assert.equal((await turnOf(turn.turnId)).state, leaves);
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
test("a batch that is stored again after its row was lost is there once", async () => {
  const turn = { sessionId: "once", turnId: "once" };
  await storeTurn(turn, 1, said(1, 3));
  await env.DB.prepare("DELETE FROM turn_transcripts WHERE turn_id = 'once'").run();
  await storeTurn(turn, 1, said(1, 3), said(4, 2));
  const owner = { tenantId: "once", sessionId: "once" };
  assert.deepEqual(await textsOf(filesAfter(stores, owner, null, 0, 5)), said(1, 5));
});

test("a turn counts its calls over its batches, and keeps no count when the previous release opened its row", async () => {
  const turn = { sessionId: "counts", turnId: "counts" };
  const workAfter = async (...batches: string[][]) => {
    await env.DB.prepare("DELETE FROM turn_transcripts WHERE turn_id = 'counts'").run();
    await openRowOf(
      stores.DB,
      { ...turn, tenantId: "counts", hostId: "counts", harness: "ClaudeCode", lastLineSeq: 0 },
      1,
    );
    for (const batch of batches) {
      const row = (await transcriptOf(stores.DB, turn.turnId)) ?? assert.fail("no row");
      await storeLines(stores, row, { firstLineSeq: row.lastLineSeq + 1, texts: batch, now: 1 });
    }
    for (let file = 1; file <= batches.length; file += 1) await env.STORE.delete(`counts/lines/counts/${file}.jsonl`);
    return (await transcriptOf(stores.DB, turn.turnId))?.outcome.work;
  };
  assert.deepEqual(await workAfter(), { toolCalls: 0, failedToolCalls: 0 });
  assert.deepEqual(await workAfter(said(1, 1), said(2, 1)), { toolCalls: 0, failedToolCalls: 0, answerLineSeq: 1 });
  assert.deepEqual(await workAfter(said(1, 1), [called("t1", "ls")], [answered("t1", "gone", true)]), {
    toolCalls: 1,
    failedToolCalls: 1,
  });
  assert.deepEqual(await workAfter([called("t1", "ls")], [answered("t1", "ok", false), ...said(3, 1)], said(4, 1)), {
    toolCalls: 1,
    failedToolCalls: 0,
    answerLineSeq: 3,
  });
  await storeTurn({ sessionId: "older", turnId: "older" }, 1, [called("t1", "ls")]);
  assert.equal((await transcriptOf(stores.DB, "older"))?.outcome.work, undefined);
});

test("a page ends at its last line while the turn goes on", async () => {
  const turn = { sessionId: "grows", turnId: "grows" };
  await storeTurn(turn, 1, said(1, 2), said(3, 2), said(5, 2));
  const owner = { tenantId: "grows", sessionId: "grows" };
  assert.deepEqual(await textsOf(filesAfter(stores, owner, null, 1, 3)), said(2, 2));
});

test("a turn in many small files reads back from every line, six files at a time", async () => {
  const id = "small-files";
  const owner = { tenantId: id, sessionId: id };
  const sizes = [1, 1, 3, 1, 2, 1, 1, 5, 1, 1, 2, 1, 1, 1, 4, 1];
  const batches = sizes.map((size, at) => said(1 + sizes.slice(0, at).reduce((sum, each) => sum + each, 0), size));
  await storeTurn({ sessionId: id, turnId: "small-a" }, 1, ...batches);
  await storeTurn({ sessionId: id, turnId: "small-b" }, 28, said(28, 1), said(29, 2));
  let reading = 0;
  let most = 0;
  const STORE = new Proxy(stores.STORE, {
    get: (store, name) => {
      if (name !== "get") return Reflect.get(store, name).bind(store);
      return (key: string) => {
        reading += 1;
        most = Math.max(most, reading);
        return store.get(key).finally(() => {
          reading -= 1;
        });
      };
    },
  });
  for (let after = 0; after < 30; after += 1)
    assert.deepEqual(
      await textsOf(filesAfter({ ...stores, STORE }, owner, null, after, 30)),
      said(after + 1, 30 - after),
    );
  assert.equal(most, 6);
  const { transcript } = await readEnd(stores, owner, null, { turnId: "small-b", lastLineSeq: 30 });
  assert.equal(transcript, said(1, 30).join("\n"));
});

test("a missing file fails the read that reaches it, and no read that ends before it", async () => {
  const id = "missing-file";
  const owner = { tenantId: id, sessionId: id };
  await storeTurn({ sessionId: id, turnId: id }, 1, said(1, 1), said(2, 1), said(3, 1), said(4, 1));
  await env.STORE.delete(`${id}/lines/${id}/3.jsonl`);
  for await (const { lines } of filesAfter(stores, owner, null, 0, 4)) {
    assert.deepEqual(texts(lines), said(1, 1));
    break;
  }
  await assert.rejects(textsOf(filesAfter(stores, owner, null, 0, 4)), /3\.jsonl is missing from the store/);
});

test("the end of a session reads through its turns, within its bytes", async () => {
  const id = "ends";
  const owner = { tenantId: id, sessionId: id };
  const turn = (turnId: string): Turn => ({ sessionId: id, turnId });
  await storeTurn(turn("ends-a"), 1, ["too long ago ".repeat(70_000)], ["a"]);
  await storeTurn(turn("ends-b"), 3, ["b"]);
  await storeTurn(turn("ends-c"), 4, ["c"], ["d"]);
  await storeTurn(turn("ends-later"), 6, ["later"]);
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
