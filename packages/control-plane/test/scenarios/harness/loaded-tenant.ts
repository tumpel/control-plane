import assert from "node:assert/strict";
import { ChannelProtocol } from "@tumpel/schemas";
import { z } from "zod";
import { type Placement, releasesBoxes, storesTree, tree } from "./snapshot-chunks.ts";
import { BUDGETS, PRINCIPAL_ID, TENANT_ID, UNMETERED, World } from "./world.ts";

export type Known = Record<string, unknown>;

const SESSIONS = 10;
const TURNS_PER_SESSION = 50;
const LINES_PER_TURN = 10;
const LONG_TRANSCRIPT_LINES = 2000;
const SUBSCRIPTIONS_PER_SESSION = 2;
const TREE_CHUNKS = 5000;
const RESULT = '{"type":"result","subtype":"success","is_error":false}';

const camel = (column: string): string => column.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

const loadedIds = (world: World): Known => {
  const found: Known = {};
  for (const sql of [world.tenantSql(), world.db.sql]) {
    const tables = z
      .array(z.object({ name: z.string() }))
      .parse(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").toArray());
    for (const { name: table } of tables) {
      const columns = z.array(z.object({ name: z.string() })).parse(sql.exec(`PRAGMA table_info(${table})`).toArray());
      for (const { name: column } of columns) {
        const key = camel(column);
        if (key in found || !/(Id|Digest|Seq|Hash)$/.test(key)) continue;
        const [row] = sql.exec(`SELECT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL LIMIT 1`).toArray();
        if (row !== undefined) found[key] = row.value;
      }
    }
  }
  return found;
};

export const loadedTenant = async (t: { after(fn: () => void): void }) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.call("hostHello", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    heldTurnIds: [],
    boxCapacity: 64,
    usage: { boxesWarm: 0, loadAverage: 0, memoryAvailableMib: 30000, ...BUDGETS },
    diskFree: { state: "NotReported" },
    now: Date.now(),
    channelProtocol: ChannelProtocol.Oldest,
  });
  const lineSeqs = new Map<string, number>();
  const runTurn = async (sessionId: string, lines: number, chunks: Placement[] | null): Promise<void> => {
    const offer = host.takeOffer();
    await host.claims(offer);
    const first = lineSeqs.get(sessionId) ?? 0;
    for (let at = 1; at <= lines; at++) {
      await host.says({
        type: "TurnLines",
        turnId: offer.turnId,
        firstLineSeq: first + at,
        lines: [`{"type":"assistant","n":${first + at}}`],
      });
    }
    const last = first + lines + 1;
    lineSeqs.set(sessionId, last);
    await host.says({ type: "TurnLines", turnId: offer.turnId, firstLineSeq: last, lines: [RESULT] });
    await host.says({
      type: "TurnComplete",
      turnId: offer.turnId,
      lastLineSeq: last,
      completedAt: new Date(Date.now()).toISOString(),
    });
    if (chunks === null) await host.answersSnapshot(sessionId);
    else await storesTree(world, host, sessionId, chunks);
    await releasesBoxes(host);
  };
  await world.holdsAgentCredentials();
  const sessions: string[] = [];
  for (let at = 0; at < SESSIONS; at++) {
    const session = await world.startSession({
      prompt: `budget session ${at}`,
      tags: at === 0 ? ["role:foreman"] : [],
    });
    sessions.push(session.sessionId);
    await runTurn(session.sessionId, at === 0 ? LONG_TRANSCRIPT_LINES : LINES_PER_TURN, null);
    for (let turn = 1; turn < TURNS_PER_SESSION; turn++) {
      await world.sendTurn(session.sessionId, `turn ${turn}`);
      const last = at === 0 && turn === TURNS_PER_SESSION - 1;
      await runTurn(session.sessionId, LINES_PER_TURN, last ? tree(TREE_CHUNKS) : null);
    }
  }
  for (const [at, sessionId] of sessions.entries()) {
    const session = await world.session(sessionId);
    const enabled = await world.fetch(
      world.owner,
      "PATCH",
      `/v1/personas/${session.personaId}`,
      JSON.stringify({ tumpelMcp: true }),
    );
    assert.equal(enabled.status, 200);
    for (let each = 0; each < SUBSCRIPTIONS_PER_SESSION; each++) {
      await world.subscribe(session, {
        prompt: `hand out step ${each}`,
        goal: "the epic is merged",
        events: ["TurnFailed"],
        crewTags: [`crew:${at}-${each}`],
      });
    }
  }
  const known: Known = { ...loadedIds(world), tenantId: TENANT_ID, principalId: PRINCIPAL_ID, now: Date.now() };
  const events = z
    .array(z.object({ total: z.number() }))
    .parse(world.tenantSql().exec("SELECT count(*) AS total FROM events").toArray());
  console.log(`seeded ${sessions.length} sessions, ${events[0]?.total ?? 0} events`);
  return { world, known, host, sessions };
};
