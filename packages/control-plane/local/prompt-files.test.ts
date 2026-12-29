import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PROMPT_IN_FILE, promptKey, turnPromptKey } from "../src/prompts.ts";
import { MINUTE, openJudged, PERSON } from "./foreman-crew.ts";
import { arbiter, env, harness } from "./hosted-tenant.ts";

after(() => harness.close());

type Store = Awaited<ReturnType<typeof openJudged>>["store"];
type Stored = { owner: string; id: string; prompt: string; goal: string | null };

type Answer = { session: { lastTurn: { prompt: string } } };

const PROMPT_ID = "text";
const inDetails = (table: string) => ({
  read: `SELECT trigger_id AS owner, '${PROMPT_ID}' AS id, json_extract(details, '$.prompt') AS prompt, NULL AS goal FROM ${table}`,
  empty: `UPDATE ${table} SET details = json_set(details, '$.prompt', '', '$.promptId', '${PROMPT_ID}')`,
});
const TEXTS = [
  {
    read: "SELECT turn_id AS owner, '' AS id, prompt, json_extract(details, '$.goal') AS goal FROM turn_records",
    empty: "UPDATE turn_records SET prompt = '', details = json_remove(details, '$.goal')",
  },
  {
    read: "SELECT turn_id AS owner, steer_id AS id, prompt, NULL AS goal FROM turn_steers",
    empty: "UPDATE turn_steers SET prompt = ''",
  },
  {
    read: `SELECT subscription_id AS owner, '${PROMPT_ID}' AS id, prompt, goal FROM subscription_records`,
    empty: `UPDATE subscription_records SET prompt = '', goal = '', prompt_id = '${PROMPT_ID}'`,
  },
  {
    read: `SELECT trigger_id AS owner, '${PROMPT_ID}' AS id, prompt, NULL AS goal FROM triggers`,
    empty: `UPDATE triggers SET prompt = '', prompt_id = '${PROMPT_ID}'`,
  },
  inDetails("wake_schedules"),
  inDetails("wake_triggers"),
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
  await fail(both, new Date((await tenant().pass(0)) + MINUTE).toISOString());
  await crew.passMinute([foreman, job.sessionId]);
  const offers = [await claimOffer(), await claimOffer()];
  const again = offers.find(({ sessionId }) => sessionId === job.sessionId) ?? assert.fail("not sent again");
  const heard = offers.find(({ sessionId }) => sessionId === foreman) ?? assert.fail("the foreman heard nothing");
  assert.match(heard.prompt, /The plan[\s\S]*TurnFailed/);
  assert.match(again.prompt, /one/);
  await complete(heard);
  await complete(again, "all");
  assert.equal((await claimOffer()).sessionId, foreman);
  const { state } = arbiter.asked.at(-1) ?? assert.fail("the arbiter was not asked");
  assert.match(state, /left for later:\nprompt\n[\s\S]*only its last turn was asked to do:\none/);

  const { subscription } = (await call("getSubscription", { subscriptionId })) as { subscription: object };
  assert.partialDeepStrictEqual(subscription, { prompt: "The plan", goal: "goal" });
  for (const sessionId of [foreman, job.sessionId]) {
    await call("stopSession", { sessionId, cancelledBy: null, now: await tenant().pass(0) });
    await store(`UPDATE session_records SET state = 'Stopped' WHERE session_id = '${sessionId}'`);
    await call("deleteSession", { sessionId });
  }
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
  assert.deepEqual(
    (await store("SELECT storage_key AS key FROM snapshot_deletions ORDER BY retry_at")).map(
      (row) => (row as { key: string }).key,
    ),
    [later, triggerId].map((owner) => promptKey(id, owner, PROMPT_ID)),
  );
});

test("a prompt that says it is in its file is a prompt like any other", async (t) => {
  const { start, call, claimOffer, complete } = await openJudged(t, "quoted");
  const { sessionId } = await start({ prompt: PROMPT_IN_FILE });
  await complete(await claimOffer());
  const { session } = (await call("getSession", { sessionId })) as Answer;
  assert.equal(session.lastTurn.prompt, PROMPT_IN_FILE);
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
