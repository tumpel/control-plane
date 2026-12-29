import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { promptKey, turnPromptKey } from "../src/prompts.ts";
import { holdArbiter, MINUTE, openCrew, openJudged, PERSON } from "./foreman-crew.ts";
import { arbiter, env, harness, openTenant, supervisorApi } from "./hosted-tenant.ts";

after(() => harness.close());

type Store = Awaited<ReturnType<typeof openJudged>>["store"];
type Stored = { owner: string; id: string; prompt: string; goal: string | null };

type Answer = { session: { lastTurn: { prompt: string } } };

const PROMPT_ID = "text";
const inDetails = (table: string) => ({
  read: `SELECT trigger_id AS owner, '${PROMPT_ID}' AS id, json_extract(details, '$.prompt') AS prompt, NULL AS goal FROM ${table}`,
  empty: `UPDATE ${table} SET details = json_set(details, '$.prompt', '', '$.promptId', '${PROMPT_ID}') WHERE json_extract(details, '$.prompt') != ''`,
});
const TEXTS = [
  {
    read: "SELECT turn_id AS owner, '' AS id, prompt, json_extract(details, '$.goal') AS goal FROM turn_records",
    empty: "UPDATE turn_records SET prompt = '', details = json_remove(details, '$.goal') WHERE prompt != ''",
  },
  {
    read: "SELECT turn_id AS owner, steer_id AS id, prompt, NULL AS goal FROM turn_steers",
    empty: "UPDATE turn_steers SET prompt = '' WHERE prompt != ''",
  },
  {
    read: `SELECT subscription_id AS owner, '${PROMPT_ID}' AS id, prompt, goal FROM subscription_records`,
    empty: `UPDATE subscription_records SET prompt = '', goal = '', prompt_id = '${PROMPT_ID}' WHERE prompt != ''`,
  },
  {
    read: `SELECT trigger_id AS owner, '${PROMPT_ID}' AS id, prompt, NULL AS goal FROM triggers`,
    empty: `UPDATE triggers SET prompt = '', prompt_id = '${PROMPT_ID}' WHERE prompt != ''`,
  },
  inDetails("wake_schedules"),
  inDetails("wake_triggers"),
  {
    read: "SELECT turn_id AS owner, '' AS id, json_extract(input, '$.input.start.prompt') AS prompt, NULL AS goal FROM queued_starts",
    empty: "UPDATE queued_starts SET input = json_set(input, '$.input.start.prompt', '')",
  },
  {
    read: "SELECT turn_id AS owner, '' AS id, json_extract(send, '$.prompt') AS prompt, NULL AS goal FROM queued_start_sends",
    empty: "UPDATE queued_start_sends SET send = json_set(send, '$.prompt', '')",
  },
];

const moveToFiles = async (tenantId: string, store: Store): Promise<void> => {
  for (const { read, empty } of TEXTS) {
    for (const { owner, id, prompt, goal } of (await store(read)) as Stored[]) {
      if (prompt === "") continue;
      const key = id === "" ? turnPromptKey(tenantId, owner) : promptKey(tenantId, owner, id);
      await env.STORE.put(key, JSON.stringify({ prompt, goal: goal ?? undefined }));
    }
    await store(empty);
  }
};

const deletionsOf = async (store: Store): Promise<string[]> => {
  const rows = await store("SELECT storage_key AS key FROM snapshot_deletions ORDER BY retry_at, rowid");
  return (rows as { key: string }[]).map(({ key }) => key);
};

const wakeSubscriptions = async (tenant: Awaited<ReturnType<typeof openJudged>>["tenant"]): Promise<void> => {
  for (const message of await tenant().takeQueued())
    if (message.work.type === "WakeSubscription") await env.WORK.send(message);
};

const filesOf = async (tenantId: string): Promise<string[]> =>
  (await env.STORE.list({ prefix: `${tenantId}/prompts/` })).objects.map(({ key }) => key);

test("a prompt that is in a file runs, folds, is judged, is sent again and goes with its session", async (t) => {
  const id = "filed";
  const crew = await openJudged(t, id);
  const { tenant, call, store, foreman, subscriptionId, goalMet, startOwn, complete, fail, claimOffer } = crew;
  const read = async (turnId: string) => ((await call("getTurn", { turnId })) as { turn: { prompt: string } }).turn;
  const send = async (sessionId: string, prompt: string): Promise<string> => {
    const now = await tenant().pass(0);
    const { sent } = (await call("sendTurn", {
      sessionId,
      send: { prompt },
      caller: PERSON,
      hosts: [],
      now,
    })) as { sent: { turn: { turnId: string } } };
    return sent.turn.turnId;
  };

  const job = await startOwn([goalMet]);
  await store("UPDATE turn_records SET takes_steers = 1 WHERE is_open = 1");
  await call("steerTurn", { turnId: job.turnId, steer: { prompt: "use pnpm" }, now: await tenant().pass(0) });
  const waiting = [await send(job.sessionId, "one"), await send(job.sessionId, "two")];
  await moveToFiles(id, store);
  const { steers } = (await call("listSteers", { turnId: job.turnId })) as { steers: { prompt: string }[] };
  assert.deepEqual(
    steers.map(({ prompt }) => prompt),
    ["use pnpm"],
  );
  await complete(job, "half");
  const both = await claimOffer();
  assert.match(both.prompt, /one[\s\S]*two/);
  assert.deepEqual(await Promise.all([job.turnId, ...waiting].map(async (turnId) => (await read(turnId)).prompt)), [
    "prompt",
    "one",
    "two",
  ]);

  await moveToFiles(id, store);
  const sessionId = job.sessionId;
  const now = await tenant().pass(0);
  const { session } = (await call("getSession", { sessionId })) as Answer;
  const { sessions } = (await call("getBulkSessions", { sessionIds: [sessionId] })) as {
    sessions: Answer["session"][];
  };
  const { tagged } = (await call("patchSessionTags", { sessionId, patch: { add: ["a"], remove: [] }, now })) as {
    tagged: Answer;
  };
  const { results } = (await call("setBulkSessionTags", { sessionIds: [sessionId], tags: ["crew:x"], now })) as {
    results: { tagged: Answer }[];
  };
  const answers = [session, ...sessions, tagged.session, ...results.map((each) => each.tagged.session)];
  assert.deepEqual(
    answers.map(({ lastTurn }) => lastTurn.prompt),
    ["one", "one", "one", "one"],
  );
  await tenant().takeQueued();
  await fail(both, new Date((await tenant().pass(0)) + MINUTE).toISOString());
  await wakeSubscriptions(tenant);
  await crew.passMinute([foreman, job.sessionId]);
  const offers = [await claimOffer(), await claimOffer()];
  const again = offers.find(({ sessionId }) => sessionId === job.sessionId) ?? assert.fail("not sent again");
  const heard = offers.find(({ sessionId }) => sessionId === foreman) ?? assert.fail("the foreman heard nothing");
  assert.match(heard.prompt, /The plan[\s\S]*TurnFailed/);
  assert.match(again.prompt, /one/);
  await complete(heard);
  const { asked, answer } = holdArbiter();
  await complete(again, "all");
  await asked;
  answer({ choice: "No", probability: 1 });
  const { state } = arbiter.asked.at(-1) ?? assert.fail("the arbiter was not asked");
  assert.match(state, /left for later:\nprompt\n[\s\S]*only its last turn was asked to do:\none/);

  const { subscription } = (await call("getSubscription", { subscriptionId })) as { subscription: object };
  assert.partialDeepStrictEqual(subscription, { prompt: "The plan", goal: "goal" });
  for (const sessionId of [foreman, job.sessionId]) await remove(crew, sessionId);
  assert.deepEqual([await filesOf(id), await tenant().takeListed()], [[], []]);
});

test("the prompt of a trigger in a file fires and reads back, and a new text drops the file", async (t) => {
  const id = "triggers";
  const { tenant, call, store, foreman, wakeAt, passMinute, claimOffer } = await openJudged(t, id);
  const later = await wakeAt(foreman, "later");
  const by = { principalId: "principal", caller: PERSON, now: await tenant().pass(0) };
  const source = { kind: "GitHub", event: "status", conditions: [] };
  const trigger = { name: "review", source, personaId: "persona", prompt: "Look" };
  const { created } = (await call("createTrigger", { trigger, ...by })) as {
    created: { trigger: { triggerId: string } };
  };
  const { triggerId } = created.trigger;
  const wake = { triggerId: "wake", source, prompt: "Look here" };
  const setWake = async () => {
    const { set } = (await call("setWakeTriggers", {
      sessionId: foreman,
      wakeName: "pr-1",
      triggers: [wake],
      ...by,
    })) as {
      set: { triggers: { triggerId: string }[] };
    };
    return set.triggers.map((each) => each.triggerId);
  };
  await setWake();
  await moveToFiles(id, store);

  const promptOf = async (each: string) =>
    ((await call("getTrigger", { triggerId: each })) as { trigger: { prompt: string } }).trigger.prompt;
  assert.deepEqual([await promptOf(triggerId), await promptOf("wake")], ["Look", "Look here"]);
  wake.triggerId = "same";
  assert.deepEqual(await setWake(), ["wake"]);
  const listed = async (search: string) =>
    ((await call("listTriggers", { search })) as { triggers: unknown[] }).triggers.length;
  assert.deepEqual([await listed("review"), await listed("Look")], [1, 0]);

  await passMinute([foreman]);
  assert.equal((await claimOffer()).prompt, "look again");
  await call("updateTrigger", { triggerId, patch: { prompt: "Look twice" }, ...by });
  assert.equal(await promptOf(triggerId), "Look twice");
  const dropped = await deletionsOf(store);
  assert.deepEqual(
    dropped.map((key) => key.split("/")[2]),
    [later, triggerId],
  );
});

const PLACEHOLDER = "This prompt is in its file";

test("a prompt with the words of a placeholder reads back from its row and from its file", async (t) => {
  const id = "quoted";
  const { start, call, store, claimOffer, complete } = await openJudged(t, id);
  const { sessionId } = await start({ prompt: PLACEHOLDER });
  await complete(await claimOffer());
  const shown = async () => ((await call("getSession", { sessionId })) as Answer).session.lastTurn.prompt;
  assert.equal(await shown(), PLACEHOLDER);
  await moveToFiles(id, store);
  assert.equal(await shown(), PLACEHOLDER);
});

const queuedInFiles = async (t: TestContext, id: string) => {
  const { call, store, start, runTurn, connect } = await openTenant(id, [id]);
  await runTurn("full", id, 16_000);
  t.after((await connect(id, ["full"])).close);
  const { sessionId } = await start({ prompt: "first" }, 10);
  const [{ turnId } = assert.fail("nothing is queued")] = (await store(
    "SELECT turn_id AS turnId FROM queued_starts",
  )) as { turnId: string }[];
  const send = { prompt: "second" };
  const { sent } = (await call("sendTurn", { sessionId, send, caller: PERSON, hosts: [], now: 20 })) as {
    sent: { turn: { turnId: string } };
  };
  await moveToFiles(id, store);
  return { call, store, sessionId, turnId, sentId: sent.turn.turnId };
};

const ENDINGS = {
  stopSession: (answer: { stopped: Answer }) => answer.stopped.session.lastTurn,
  archiveSession: (answer: { archived: Answer }) => answer.archived.session.lastTurn,
  archiveBulkSessions: ({ results }: { results: { archived: Answer }[] }) => results[0]?.archived.session.lastTurn,
};

for (const [ending, lastTurnOf] of Object.entries(ENDINGS)) {
  test(`${ending} on a queued start whose prompts are in files answers with the prompt`, async (t) => {
    const { call, sessionId } = await queuedInFiles(t, `ends-${ending}`);
    const which = ending === "archiveBulkSessions" ? { sessionIds: [sessionId] } : { sessionId };
    const answer = await call(ending, { ...which, cancelledBy: "a person", now: 30 });
    assert.equal(lastTurnOf(answer as never)?.prompt, "second");
    assert.deepEqual(await call("getSession", { sessionId }), { session: null });
  });
}

test("a cancelled turn of a queued start answers with the prompt in its file", async (t) => {
  const { call, store, turnId, sentId } = await queuedInFiles(t, "cancels");
  const cancel = async (each: string) => {
    const answer = await call("cancelTurn", { turnId: each, cancelledBy: "a person", now: 30 });
    return (answer as { cancelled: { turn: { prompt: string } } }).cancelled.turn.prompt;
  };
  assert.deepEqual([await cancel(sentId), await cancel(turnId)], ["second", "first"]);
  assert.deepEqual(
    await deletionsOf(store),
    [sentId, turnId].map((each) => turnPromptKey("cancels", each)),
  );
});

test("a waiting delivery holds the plan that its subscription has in a file, also after it is cancelled", async (t) => {
  const id = "planned";
  const { tenant, call, store, foreman, startJob, fail, wakeAt, passMinute, claimOffer } = await openJudged(t, id);
  await wakeAt(foreman, "busy");
  await passMinute([foreman]);
  assert.equal((await claimOffer()).sessionId, foreman);
  const job = await startJob();
  await moveToFiles(id, store);
  await tenant().takeQueued();
  await fail(job, new Date(await tenant().pass(0)).toISOString());
  await wakeSubscriptions(tenant);
  const waiting = "SELECT turn_id AS turnId, prompt FROM turn_records WHERE prompt = 'The plan'";
  const [{ turnId } = assert.fail("no delivery waits")] = (await store(waiting)) as { turnId: string }[];
  const { cancelled } = (await call("cancelTurn", {
    turnId,
    cancelledBy: "a person",
    now: await tenant().pass(0),
  })) as { cancelled: { turn: { prompt: string } } };
  assert.equal(cancelled.turn.prompt, "The plan");
});

test("a session that is stopped while its wake is queued stays stopped until the next event", async (t) => {
  const id = "halts";
  const crew = await openJudged(t, id);
  const { tenant, call, store, foreman, startJob, fail, turnsOf, sessionOf, channel, claimOffer } = crew;
  const [first, second] = [await startJob(), await startJob()];
  await moveToFiles(id, store);
  await tenant().takeQueued();
  await fail(first, new Date(await tenant().pass(0)).toISOString());
  const turns = await turnsOf(foreman);
  await call("stopSession", { sessionId: foreman, cancelledBy: "a person", now: await tenant().pass(0) });
  await wakeSubscriptions(tenant);
  assert.deepEqual([await turnsOf(foreman), (await sessionOf(foreman)).state], [turns, "Stopping"]);

  const { boxId } = await channel().next("BoxTeardown");
  await channel().send({ type: "BoxGone", boxId, sessionId: foreman });
  await fail(second, new Date(await tenant().pass(0)).toISOString());
  await wakeSubscriptions(tenant);
  const heard = await claimOffer();
  assert.equal(heard.sessionId, foreman);
  for (const { turnId } of [first, second]) assert.ok(heard.prompt.includes(turnId));
});

test("a stop whose answer cannot be read has told the host", async (t) => {
  const id = "unread";
  const { tenant, call, store, startJob, complete, channel, sessionOf } = await openJudged(t, id);
  const job = await startJob();
  await complete(job);
  await moveToFiles(id, store);
  await tenant().failNext("Read", 1);
  await assert.rejects(
    call("stopSession", { sessionId: job.sessionId, cancelledBy: null, now: await tenant().pass(0) }),
  );
  assert.equal((await channel().next("BoxTeardown")).sessionId, job.sessionId);
  assert.equal((await sessionOf(job.sessionId)).state, "Stopping");
});

const LONG = "x".repeat(99_990);

const rowsWith = async (store: Store, text: string): Promise<string[]> => {
  const tables = (await store("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_cf_%'")) as {
    name: string;
  }[];
  const held = [];
  for (const { name } of tables)
    if (JSON.stringify(await store(`SELECT * FROM "${name}"`)).includes(text)) held.push(name);
  return held;
};

const remove = async ({ tenant, call, store }: Awaited<ReturnType<typeof openCrew>>, sessionId: string) => {
  await call("stopSession", { sessionId, cancelledBy: null, now: await tenant().pass(0) });
  await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
  await call("deleteSession", { sessionId });
};

test("a host at the new address runs long prompts that are in no row, and each reads back by itself", async (t) => {
  const id = "writes";
  const crew = await openCrew(t, id, { origin: supervisorApi, signed: true });
  const { tenant, call, store, foreman, subscriptionId, claimOffer, complete, fail } = crew;
  const at = () => tenant().pass(0);
  const readTurn = async (turnId: string) =>
    ((await call("getTurn", { turnId })) as { turn: { prompt: string; goal?: string; state: string } }).turn;
  const send = async (sessionId: string, prompt: string, goal?: string): Promise<string> => {
    const asked = { sessionId, send: { prompt, goal }, caller: PERSON, hosts: [], now: await at() };
    const { sent } = (await call("sendTurn", asked)) as { sent: { turn: { turnId: string; prompt: string } } };
    assert.equal(sent.turn.prompt, prompt);
    return sent.turn.turnId;
  };

  const job = await crew.startJob();
  const long = await send(job.sessionId, `${LONG}long`, "a goal");
  assert.equal((await readTurn(long)).prompt, `${LONG}long`);
  assert.deepEqual(await filesOf(id).then((files) => files.filter((key) => key.includes(long))), []);
  const { sent } = (await call("steerTurn", {
    turnId: job.turnId,
    steer: { prompt: `${LONG}steer` },
    now: await at(),
  })) as {
    sent: { kind: string; steer: { prompt: string } };
  };
  assert.deepEqual([sent.kind, sent.steer.prompt], ["Sent", `${LONG}steer`]);
  const { steers } = (await call("listSteers", { turnId: job.turnId })) as { steers: { prompt: string }[] };
  assert.equal(steers[0]?.prompt, `${LONG}steer`);
  await complete(job);
  const ran = await claimOffer();
  assert.ok(ran.prompt.includes(`${LONG}long`));
  const { prompt, goal } = await readTurn(long);
  assert.deepEqual([ran.turnId, prompt, goal], [long, `${LONG}long`, "a goal"]);

  const pair = [await send(job.sessionId, "one"), await send(job.sessionId, "two")];
  await complete(ran);
  const both = await claimOffer();
  assert.match(both.prompt, /one[\s\S]*two/);
  assert.deepEqual(await Promise.all(pair.map(async (turnId) => (await readTurn(turnId)).prompt)), ["one", "two"]);
  const stopped = await send(job.sessionId, "never ran");
  for (const turnId of [pair[1], stopped]) assert.equal((await crew.channel().next("TurnStart")).turnId, turnId);
  await call("cancelTurn", { turnId: stopped, cancelledBy: "a person", now: await at() });
  const { state, prompt: kept } = await readTurn(stopped);
  assert.deepEqual([state, kept], ["Failed", "never ran"]);

  await fail(both);
  for (const message of await tenant().takeQueued())
    if (message.work.type === "WakeSubscription") await env.WORK.send(message);
  const heard = await claimOffer();
  assert.match(heard.prompt, /The plan[\s\S]*TurnFailed/);
  assert.equal((await readTurn(heard.turnId)).prompt, heard.prompt);
  const source = { kind: "GitHub", event: "status", conditions: [] };
  const trigger = { name: "review", source, personaId: "persona", prompt: `${LONG}trigger` };
  const by = { principalId: "principal", caller: PERSON, now: await at() };
  const { created } = (await call("createTrigger", { trigger, ...by })) as {
    created: { trigger: { triggerId: string; prompt: string } };
  };
  assert.equal(created.trigger.prompt, `${LONG}trigger`);
  const { created: refused } = (await call("createTrigger", { trigger, ...by })) as { created: { kind: string } };
  assert.equal(refused.kind, "NameTaken");

  assert.deepEqual(await rowsWith(store, "xxxxxxxx"), []);
  for (const text of ["The plan", "never ran"]) assert.deepEqual(await rowsWith(store, text), []);
  await complete(heard);
  await call("deleteTrigger", { triggerId: created.trigger.triggerId, now: await at() });
  await call("deleteSubscription", { subscriptionId, now: await at() });
  const dropped = await tenant().takeDeletionDelays();
  for (const sessionId of [foreman, job.sessionId]) await remove(crew, sessionId);
  const waitForQueue = (await filesOf(id)).map((key) => key.split("/")[2]);
  assert.deepEqual([waitForQueue.length, dropped.length], [2, 2]);
  for (const owner of [created.trigger.triggerId, subscriptionId]) assert.ok(waitForQueue.includes(owner));
  assert.deepEqual(await tenant().takeListed(), []);
});
