import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { openCrew, PERSON, promptFilesOf, removeSession } from "./foreman-crew.ts";
import { env, harness, until } from "./hosted-tenant.ts";

after(() => harness.close());

type Crew = Awaited<ReturnType<typeof openCrew>>;
type Row = { owner: string; id: string; prompt: string; goal: string | null };

const LONG = "x".repeat(99_900);
const SOURCE = { kind: "GitHub", event: "status", conditions: [] };
const TEXTS = `
  SELECT turn_id AS owner, '' AS id, prompt, json_extract(details, '$.goal') AS goal FROM turn_records
  UNION ALL SELECT turn_id, steer_id, prompt, NULL FROM turn_steers
  UNION ALL SELECT trigger_id, prompt_id, prompt, NULL FROM triggers
  UNION ALL SELECT subscription_id, prompt_id, prompt, goal FROM subscription_records`;
const WAKES = ["wake_triggers", "wake_schedules"]
  .map(
    (table) => `SELECT trigger_id AS owner, json_extract(details, '$.promptId') AS id,
    json_extract(details, '$.prompt') AS prompt, NULL AS goal FROM ${table}`,
  )
  .join(" UNION ALL ");

const rowsOf = async ({ store }: Crew): Promise<Row[]> => [...(await store(TEXTS)), ...(await store(WAKES))] as Row[];

const inColumns = async (crew: Crew): Promise<string[]> =>
  (await rowsOf(crew)).filter(({ prompt }) => prompt !== "").map(({ owner }) => owner);

const LONG_IN_SQL = "replace(hex(zeroblob(49950)), '0', 'x')";
const quoted = (text: string): string =>
  `('${text.replaceAll("'", "''").replaceAll(LONG, `' || ${LONG_IN_SQL} || '`)}')`;

const backToColumns = async (crew: Crew, tenantId: string): Promise<void> => {
  for (const { owner, id, prompt } of await rowsOf(crew)) {
    if (prompt !== "") continue;
    const key = `${tenantId}/prompts/${owner}${id === "" ? "" : `/${id}`}.json`;
    const file = (await env.STORE.get(key)) ?? assert.fail(`${key} is missing`);
    const text = JSON.parse(await file.text()) as { prompt: string; goal?: string };
    const [column, goal] = [quoted(text.prompt), quoted(text.goal ?? "")];
    const details = `json_remove(json_set(details, '$.prompt', ${column}), '$.promptId')`;
    for (const statement of [
      `UPDATE turn_records SET prompt = ${column} WHERE turn_id = '${owner}' AND '${id}' = ''`,
      `UPDATE turn_steers SET prompt = ${column} WHERE steer_id = '${id}'`,
      `UPDATE triggers SET prompt = ${column}, prompt_id = '' WHERE trigger_id = '${owner}'`,
      `UPDATE subscription_records SET prompt = ${column}, goal = ${goal}, prompt_id = '' WHERE subscription_id = '${owner}'`,
      `UPDATE wake_triggers SET details = ${details} WHERE trigger_id = '${owner}'`,
      `UPDATE wake_schedules SET details = ${details} WHERE trigger_id = '${owner}'`,
    ])
      await crew.store(statement);
    if (id === "" && text.goal !== undefined)
      await crew.store(
        `UPDATE turn_records SET details = json_set(details, '$.goal', ${goal}) WHERE turn_id = '${owner}'`,
      );
    await env.STORE.delete(key);
  }
};

const openOld = async (t: TestContext, id: string) => {
  const crew = await openCrew(t, id);
  const { tenant, call, foreman, startJob, complete, claimOffer } = crew;
  const now = await tenant().pass(0);
  const job = await startJob();
  await call("steerTurn", { turnId: job.turnId, steer: { prompt: `${LONG}steer` }, now });
  const send = { prompt: `${LONG}it's "long"\n`, goal: "a goal" };
  await call("sendTurn", { sessionId: job.sessionId, send, caller: PERSON, hosts: [], now });
  await complete(job);
  const long = await claimOffer();
  await complete(long);
  const by = { principalId: "principal", caller: PERSON, now };
  const trigger = { name: "review", source: SOURCE, personaId: "persona", prompt: "Look" };
  const { created } = (await call("createTrigger", { trigger, ...by })) as {
    created: { trigger: { triggerId: string } };
  };
  const wakes = [{ triggerId: `${id}-wake`, source: SOURCE, prompt: "Look here" }];
  await call("setWakeTriggers", { sessionId: foreman, wakeName: "pr-1", triggers: wakes, ...by });
  const triggerIds = [created.trigger.triggerId, `${id}-wake`, await crew.wakeAt(foreman, "later")];
  await backToColumns(crew, id);
  assert.deepEqual(await promptFilesOf(id), []);

  const readAll = () =>
    Promise.all([
      ...[job, long].map(({ turnId }) => call("getTurn", { turnId })),
      call("listSteers", { turnId: job.turnId }),
      ...triggerIds.map((triggerId) => call("getTrigger", { triggerId })),
      call("getSubscription", { subscriptionId: crew.subscriptionId }),
    ]);
  return { ...crew, job, long, triggerId: created.trigger.triggerId, readAll };
};

const moveAll = async ({ tenant }: Crew): Promise<void> => {
  for (let after: string | null = ""; after !== null; ) after = await tenant().movePrompts(after);
};

test("a release moves every old prompt to its file, and each reads back the same", async (t) => {
  const id = "moved";
  const crew = await openOld(t, id);
  const { tenant, foreman, job, long, readAll } = crew;
  const before = await readAll();
  assert.equal((await inColumns(crew)).length, 8);
  await tenant().takeListed();

  await tenant().moveForReal();
  await assert.rejects(tenant().reset("next"));
  await tenant().failNext("Archive");
  assert.deepEqual(await readAll(), before);
  await until("the move", async () => {
    await crew.sessionOf(foreman);
    return (await inColumns(crew)).length === 0;
  });
  assert.equal((await promptFilesOf(id)).length, 8);
  assert.deepEqual(await readAll(), before);

  await removeSession(crew, job.sessionId);
  const ofJob = (await promptFilesOf(id)).filter((key) => key.includes(job.turnId) || key.includes(long.turnId));
  assert.deepEqual(ofJob, []);
  assert.deepEqual(await tenant().takeListed(), []);
});

test("a prompt whose file is refused stays in its row, and two moves at once lose nothing", async (t) => {
  const crew = await openOld(t, "refused");
  const { tenant, long, readAll } = crew;
  const before = await readAll();
  await tenant().refuseFiles(long.turnId);
  await assert.rejects(moveAll(crew));
  assert.ok((await inColumns(crew)).includes(long.turnId));

  await tenant().refuseFiles("none");
  assert.deepEqual(await readAll(), before);
  await Promise.all([moveAll(crew), moveAll(crew)]);
  assert.deepEqual([await inColumns(crew), await tenant().takeDeletionDelays()], [[], []]);
  assert.deepEqual(await readAll(), before);
});

test("a turn that runs or whose host still has its prompt keeps its row", async (t) => {
  const id = "unmoved";
  const crew = await openCrew(t, id);
  const { store, startJob } = crew;
  const { turnId } = await startJob();
  const ON_HOST = "The host of this turn holds its prompt and has not sent it yet";
  await store(`UPDATE turn_records SET prompt = CASE turn_id WHEN '${turnId}' THEN 'runs' ELSE '${ON_HOST}' END`);
  await moveAll(crew);
  const kept = (await store("SELECT prompt FROM turn_records ORDER BY prompt")) as { prompt: string }[];
  assert.deepEqual(
    kept.map(({ prompt }) => prompt),
    [ON_HOST, "runs"],
  );
});

test("a session or a trigger that goes during a move leaves no file", async (t) => {
  const id = "gone";
  const crew = await openOld(t, id);
  const { tenant, call, job, triggerId } = crew;
  await call("stopSession", { sessionId: job.sessionId, cancelledBy: null, now: await tenant().pass(0) });
  const { boxId } = await crew.channel().next("BoxTeardown");
  await crew.channel().send({ type: "BoxGone", sessionId: job.sessionId, boxId });
  await tenant().deleteAtOnce();
  await tenant().hold("File");
  const moving = tenant().movePrompts("");
  await tenant().reached();
  await call("deleteSession", { sessionId: job.sessionId });
  await tenant().release();
  await moving;
  await moveAll(crew);
  await call("deleteTrigger", { triggerId, now: await tenant().pass(0) });
  await call("getSession", { sessionId: crew.foreman });
  const gone = [job.turnId, crew.long.turnId, triggerId];
  await until("the deletion of the files", async () =>
    (await promptFilesOf(id)).every((key) => !gone.some((owner) => key.includes(owner))),
  );
});
