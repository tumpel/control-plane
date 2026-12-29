import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { newId } from "../src/id.ts";
import { MINUTE, openCrew, PERSON, promptFilesOf, removeSession, wakeSubscriptions } from "./foreman-crew.ts";
import { harness, supervisorApi } from "./hosted-tenant.ts";

after(() => harness.close());

type Store = Awaited<ReturnType<typeof openCrew>>["store"];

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

const openSigned = async (t: TestContext, id: string) => {
  const crew = await openCrew(t, id, { origin: supervisorApi, signed: true });
  const { tenant, call } = crew;
  const at = () => tenant().pass(0);
  const readTurn = async (turnId: string) =>
    ((await call("getTurn", { turnId })) as { turn: { prompt: string; goal?: string; state: string } }).turn;
  const send = async (sessionId: string, prompt: string, own: object = {}): Promise<string> => {
    const asked = { sessionId, send: { prompt, ...own }, caller: PERSON, hosts: [], now: await at() };
    const { sent } = (await call("sendTurn", asked)) as { sent: { turn: { turnId: string; prompt: string } } };
    assert.equal(sent.turn.prompt, prompt);
    return sent.turn.turnId;
  };
  return { ...crew, at, readTurn, send };
};

test("a host at the new address runs long prompts that are in no row, and each reads back by itself", async (t) => {
  const id = "writes";
  const crew = await openSigned(t, id);
  const { tenant, call, store, foreman, subscriptionId, claimOffer, complete, fail, at, readTurn, send } = crew;

  const job = await crew.startJob();
  const long = await send(job.sessionId, `${LONG}long`, { goal: "a goal" });
  assert.equal((await readTurn(long)).prompt, `${LONG}long`);
  assert.deepEqual(await promptFilesOf(id).then((files) => files.filter((key) => key.includes(long))), []);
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
  await crew.snapshot(both);
  await wakeSubscriptions(tenant);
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
  for (const sessionId of [foreman, job.sessionId]) await removeSession(crew, sessionId);
  const waitForQueue = (await promptFilesOf(id)).map((key) => key.split("/")[2]);
  assert.deepEqual([waitForQueue.length, dropped.length], [2, 2]);
  for (const owner of [created.trigger.triggerId, subscriptionId]) assert.ok(waitForQueue.includes(owner));
  assert.deepEqual(await tenant().takeListed(), []);
});

test("prompts that ran together all run again after the plan limit, and the delivery beside them follows", async (t) => {
  const crew = await openSigned(t, "again");
  const { tenant, foreman, startJob, claimOffer, complete, fail, at, readTurn, send } = crew;
  const job = await startJob();
  const busy = await send(foreman, "busy");
  assert.equal((await claimOffer()).turnId, busy);
  await fail(job);
  await wakeSubscriptions(tenant);
  const prompts = ["first prompt", "second prompt"];
  const turnIds = [await send(foreman, "first prompt", { goal: "all green" }), await send(foreman, "second prompt")];
  await complete({ sessionId: foreman, turnId: busy, prompt: "" });
  const together = await claimOffer();
  assert.match(together.prompt, /The plan[\s\S]*first prompt[\s\S]*second prompt/);
  for (const turnId of turnIds) assert.equal((await crew.channel().next("TurnStart")).turnId, turnId);

  await fail(together, new Date((await at()) + MINUTE).toISOString());
  const resend = (await tenant().takeTold()).find(({ name }) => name === `resend/${foreman}`);
  assert.ok(resend?.work && resend.dueAt);
  await tenant().due(resend.work, resend.dueAt, false);
  const again = await claimOffer();
  assert.match(again.prompt, /^Prompt from [\s\S]*first prompt\nGoal of this prompt: all green[\s\S]*second prompt/);
  assert.ok(!again.prompt.includes("The plan"));
  for (const prompt of prompts) assert.equal(again.prompt.split(prompt).length, 2);
  assert.deepEqual(await Promise.all(turnIds.map(async (turnId) => (await readTurn(turnId)).prompt)), prompts);

  await complete(again);
  await wakeSubscriptions(tenant);
  const delivered = await claimOffer();
  assert.match(delivered.prompt, /The plan[\s\S]*TurnFailed/);
  assert.ok(!delivered.prompt.includes("second prompt"));
});

test("a refused write holds up no other prompt and loses no stop, also after a restart", async (t) => {
  const { tenant, call, claimOffer, complete, startJob, at, readTurn, send, channel } = await openSigned(t, "taken");
  const job = await startJob();
  const next = await send(job.sessionId, "a".repeat(50_000));
  const other = await send(job.sessionId, "b".repeat(49_950));
  await tenant().refuseWrites(other);
  await complete(job);
  const ran = await claimOffer();
  assert.deepEqual([ran.turnId, ran.prompt], [next, "a".repeat(50_000)]);
  assert.equal((await channel().next("TurnStart")).turnId, other);

  await assert.rejects(call("cancelTurn", { turnId: other, cancelledBy: "a person", now: await at() }));
  await assert.rejects(tenant().reset());
  const waiting = [{ turnId: other, prompt: "b".repeat(49_950) }];
  await channel().send({ type: "TurnReady", sessionId: job.sessionId, waiting });
  assert.deepEqual((await channel().next("TurnNotWanted")).turnIds, [other]);
  const { state, prompt } = await readTurn(other);
  assert.deepEqual([state, prompt], ["Failed", "b".repeat(49_950)]);
});

test("a wake set whose last write is refused, after a wake went meanwhile, leaves no file behind", async (t) => {
  const id = "raced";
  const { tenant, call, store, foreman, at } = await openSigned(t, id);
  const source = { kind: "GitHub", event: "status", conditions: [] };
  const setWakes = async (triggers: { triggerId: string; prompt: string }[]) =>
    call("setWakeTriggers", {
      sessionId: foreman,
      wakeName: "pr-1",
      triggers: triggers.map((trigger) => ({ ...trigger, source })),
      principalId: "principal",
      caller: PERSON,
      now: await at(),
    });
  const [held, repeated, added] = [newId(), newId(), newId()];
  await setWakes([{ triggerId: held, prompt: "kept" }]);
  await tenant().deleteAtOnce();
  await tenant().refuseWrites(repeated);
  await tenant().hold("Write");
  const set = assert.rejects(
    setWakes([
      { triggerId: repeated, prompt: "kept" },
      { triggerId: added, prompt: "new" },
    ]),
  );
  await tenant().reached();
  await call("deleteTrigger", { triggerId: held, now: await at() });
  await tenant().release();
  await set;
  assert.deepEqual(await store("SELECT * FROM wake_triggers"), []);
  const staged = async () => {
    const owners = (await promptFilesOf(id)).map((key) => key.split("/")[2] ?? "");
    return owners.filter((owner) => [held, repeated, added].includes(owner));
  };
  assert.ok((await staged()).includes(added));
  await call("getSession", { sessionId: foreman });
  for (let tries = 0; (await staged()).length > 0 && tries < 100; tries += 1) await pause(100);
  assert.deepEqual(await staged(), []);
});

test("prompts that fit one turn only without the warning about a connector run one after the other", async (t) => {
  const { store, claimOffer, complete, startJob, readTurn, send, channel } = await openSigned(t, "warned");
  const job = await startJob();
  await store("INSERT INTO connector_names (connector_id, name, created_at, updated_at) VALUES ('down', 'down', 1, 1)");
  await store("INSERT INTO static_connectors (connector_id, url) VALUES ('down', 'https://down.example')");
  await store("UPDATE session_records SET details = json_set(details, '$.connectorIds', json_array('down'))");
  const prompts = ["a".repeat(50_000), "b".repeat(49_600)];
  const turnIds = [];
  for (const prompt of prompts) turnIds.push(await send(job.sessionId, prompt));
  await complete(job);
  const first = await claimOffer();
  assert.equal((await channel().next("TurnStart")).turnId, turnIds[1]);
  await complete(first);
  await channel().send({
    type: "TurnReady",
    sessionId: job.sessionId,
    waiting: [{ turnId: turnIds[1] ?? "", prompt: prompts[1] ?? "" }],
  });
  const { offer } = await channel().next("TurnGo");
  for (const [at, prompt] of [first.prompt, offer.prompt].entries()) {
    assert.ok(prompt.startsWith(`${prompts[at]}\n\nthe connector down is not connected`));
    assert.equal(prompt, (await readTurn(turnIds[at] ?? "")).prompt);
  }
});
