import assert from "node:assert/strict";
import { after, test } from "node:test";
import { emptySessionDetails, emptyTurnDetails } from "../src/tenant-records.ts";
import { promptFilesOf } from "./foreman-crew.ts";
import { env, harness, openTenant, until } from "./hosted-tenant.ts";

after(() => harness.close());

const LONG = "x".repeat(99_900);
const ON_HOST = "The host of this turn holds its prompt and has not sent it yet";
const SESSION = JSON.stringify({
  ...emptySessionDetails,
  endpoint: "http://api.localhost",
  modelSource: "Call",
  boxRetention: "Off",
  newestTurnId: "turn-2",
});
const TURN = JSON.stringify({ ...emptyTurnDetails, model: "model", modelSource: "Call" });
const OWNER = '"principalId":"principal","personaId":"persona"';
const PLAN = JSON.stringify({
  events: ["TurnCompleted"],
  crewTags: [],
  pause: { reason: { kind: "ByRequest", message: "paused" }, pausedAt: "2026-01-01T00:00:00Z" },
  crewFailuresInARow: 0,
  deliveryFailuresInARow: 0,
  startRefusalsInARow: 0,
});

const OLD_ROWS = [
  `INSERT INTO session_records (session_id, is_open, state, entered_at, principal_id, persona_id, repository, harness, harness_version,
     model, host_id, box_id, box_memory_mib, box_disk_mib, last_turn_id, last_turn_state, last_turn_at, created_at, updated_at, details)
   VALUES ('session', 1, 'Stopped', 1, 'principal', 'persona', 'https://github.com/a/b', 'ClaudeCode', '1',
     'model', 'host', 'box', 4096, 20480, 'turn-2', 'Completed', 1, 1, 1, '${SESSION}')`,
  `INSERT INTO turn_records (turn_id, session_id, is_open, state, phase, phase_at, host_id, box_id, created_at, updated_at, prompt, details) VALUES
     ('turn-1', 'session', 0, 'Completed', 'Ended', 1, 'host', 'box', 1, 1, 'Say "it''s done"' || char(10), json_set('${TURN}', '$.goal', 'Ship it')),
     ('turn-2', 'session', 0, 'Completed', 'Ended', 1, 'host', 'box', 2, 2, replace(hex(zeroblob(49950)), '0', 'x'), json_set('${TURN}', '$.previousTurnId', 'turn-1'))`,
  "INSERT INTO turn_steers (turn_id, steer_id, prompt, delivered, created_at) VALUES ('turn-1', 'steer', 'Not so fast', 1, 1)",
  `INSERT INTO triggers (trigger_id, name, source, persona_id, model, prompt, principal_id, created_at, updated_at)
   VALUES ('trigger', 'review', 'GitHub', 'persona', 'model', 'Look at {{number}}', 'principal', 1, 1)`,
  "INSERT INTO trigger_github_events (trigger_id, event) VALUES ('trigger', 'push')",
  `INSERT INTO wake_triggers (trigger_id, session_id, wake_name, name, source, event, created_at, updated_at, details)
   VALUES ('wake', 'session', 'pr-1', 'wake-pr-1', 'GitHub', 'status', 1, 1, '{"prompt":"Look here",${OWNER},"conditions":[]}')`,
  `INSERT INTO wake_schedules (trigger_id, session_id, name, state, due_at, created_at, updated_at, details)
   VALUES ('schedule', 'session', 'later', 'Armed', '2100-01-01T00:00:00.000Z', 1, 1,
     '{"prompt":"Look again",${OWNER},"wakes":"Session","when":{"kind":"At","at":"2100-01-01T00:00:00.000Z"}}')`,
  `INSERT INTO subscription_records (subscription_id, session_id, state, cursor_event_id, expires_at, created_at, updated_at, prompt, goal, details)
   VALUES ('subscription', 'session', 'Paused', 0, '2100-01-01T00:00:00Z', 1, 1, 'The plan', 'The goal', '${PLAN}')`,
];
const OLD_TEXTS = {
  turns: [
    { prompt: 'Say "it\'s done"\n', goal: "Ship it" },
    { prompt: LONG, goal: undefined },
  ],
  steers: ["Not so fast"],
  triggers: ["Look at {{number}}", "Look here", "Look again"],
  plan: { prompt: "The plan", goal: "The goal" },
};
const FILES = [
  "schedule/schedule",
  "subscription/subscription",
  "trigger/trigger",
  "turn-1",
  "turn-1/steer",
  "turn-2",
  "wake/wake",
];
const IN_COLUMNS = [
  "SELECT turn_id AS id FROM turn_records WHERE prompt != '' OR json_extract(details, '$.goal') IS NOT NULL",
  "SELECT steer_id AS id FROM turn_steers WHERE prompt != ''",
  "SELECT trigger_id AS id FROM triggers WHERE prompt != ''",
  "SELECT trigger_id AS id FROM wake_triggers WHERE json_extract(details, '$.prompt') != ''",
  "SELECT trigger_id AS id FROM wake_schedules WHERE json_extract(details, '$.prompt') != ''",
  "SELECT subscription_id AS id FROM subscription_records WHERE prompt != '' OR goal != ''",
];

const openOld = async (id: string) => {
  const { tenant, call, store } = await openTenant(id, [id]);
  for (const statement of OLD_ROWS) await store(statement);
  await env.DB.prepare(
    `INSERT OR REPLACE INTO turn_transcripts (turn_id, tenant_id, host_id, session_id, harness, is_open, first_line_seq, last_line_seq, file_count, outcome, updated_at)
     SELECT value, '${id}', 'host', 'session', 'ClaudeCode', 0, 1, 0, 0, '{"cost":"None"}', 1 FROM json_each('["turn-1","turn-2"]')`,
  ).run();
  type Text = { prompt: string; goal?: string };
  const read = async (operation: string, input: object, name: string): Promise<Text> =>
    ((await call(operation, input)) as Record<string, Text>)[name] ?? assert.fail(`${operation} found no ${name}`);
  const turnTexts = async () => {
    const turns = [];
    for (const turnId of ["turn-1", "turn-2"]) {
      const { prompt, goal } = await read("getTurn", { turnId }, "turn");
      turns.push({ prompt, goal });
    }
    const { steers } = (await call("listSteers", { turnId: "turn-1" })) as { steers: Text[] };
    return { turns, steers: steers.map((steer) => steer.prompt) };
  };
  const texts = async () => {
    const triggers = [];
    for (const triggerId of ["trigger", "wake", "schedule"])
      triggers.push((await read("getTrigger", { triggerId }, "trigger")).prompt);
    const { prompt, goal } = await read("getSubscription", { subscriptionId: "subscription" }, "subscription");
    return { ...(await turnTexts()), triggers, plan: { prompt, goal } };
  };
  const inColumns = async (): Promise<string[]> =>
    ((await Promise.all(IN_COLUMNS.map(store))).flat() as { id: string }[]).map(({ id }) => id);
  const files = async (): Promise<string[]> =>
    (await promptFilesOf(id)).map((key) => key.slice(`${id}/prompts/`.length, -".json".length)).sort();
  const move = () => tenant().movePrompts({ afterTurnId: "" });
  const moveAll = async (): Promise<void> => {
    while ((await inColumns()).length > 0) await move();
  };
  const holdMove = async () => {
    await tenant().hold("File");
    const moving = move();
    await tenant().reached();
    return async (): Promise<void> => {
      await tenant().release();
      await moving;
    };
  };
  return { tenant, call, store, turnTexts, texts, inColumns, files, move, moveAll, holdMove };
};

test("a release moves every old prompt to its file, and each reads back the same", async () => {
  const { tenant, texts, inColumns, files } = await openOld("moved");
  assert.deepEqual(await texts(), OLD_TEXTS);
  assert.equal((await inColumns()).length, FILES.length);
  await tenant().takeListed();

  await tenant().moveForReal();
  await assert.rejects(tenant().reset("next"));
  await tenant().failNext("Archive");
  assert.deepEqual(await texts(), OLD_TEXTS);
  await until("the move", async () => (await inColumns()).length === 0);
  assert.deepEqual([await files(), await texts()], [FILES, OLD_TEXTS]);
  assert.deepEqual(await tenant().takeListed(), []);
});

test("a prompt whose file is refused stays in its row, and two moves at once lose nothing", async () => {
  const { tenant, texts, inColumns, files, move, moveAll } = await openOld("refused");
  await tenant().refuseFiles("turn-2");
  await assert.rejects(move());
  assert.ok((await inColumns()).includes("turn-2"));

  await tenant().refuseFiles("none");
  assert.deepEqual(await texts(), OLD_TEXTS);
  await Promise.all([moveAll(), moveAll()]);
  assert.deepEqual([await files(), await texts()], [FILES, OLD_TEXTS]);
  assert.deepEqual(await tenant().takeDeletionDelays(), []);
});

test("a turn that runs or whose host still has its prompt keeps its row", async () => {
  const { store, move } = await openOld("unmoved");
  await store("UPDATE turn_records SET is_open = 1, state = 'Running', phase = 'Working' WHERE turn_id = 'turn-1'");
  await store(`UPDATE turn_records SET prompt = '${ON_HOST}' WHERE turn_id = 'turn-2'`);
  for (let pass = 0; pass < 6; pass += 1) await move();
  assert.deepEqual(await store("SELECT prompt FROM turn_records ORDER BY turn_id"), [
    { prompt: 'Say "it\'s done"\n' },
    { prompt: ON_HOST },
  ]);
});

test("a session whose deletion fails during a move keeps its prompts, and leaves no file once it is deleted", async () => {
  const { tenant, call, turnTexts, files, holdMove } = await openOld("failed");
  await tenant().deleteAtOnce();
  const endMove = await holdMove();
  await tenant().failNext("Forget");
  await assert.rejects(call("deleteSession", { sessionId: "session" }));
  await endMove();
  assert.deepEqual(await turnTexts(), { turns: OLD_TEXTS.turns, steers: OLD_TEXTS.steers });

  await call("deleteSession", { sessionId: "session" });
  await until("the deletion of the files", async () => (await files()).length === 0);
});

test("a session or trigger that is deleted while its file is written leaves none", async () => {
  const session = await openOld("gone-session");
  const trigger = await openOld("gone-trigger");
  await trigger.store("DELETE FROM turn_records");
  const now = await trigger.tenant().pass(0);
  for (const [{ tenant, call, files, holdMove }, operation, input] of [
    [session, "deleteSession", { sessionId: "session" }],
    [trigger, "deleteTrigger", { triggerId: "trigger", now }],
  ] as const) {
    await tenant().deleteAtOnce();
    const endMove = await holdMove();
    await call(operation, input);
    await endMove();
    await until("the deletion of the files", async () => (await files()).length === 0);
  }
});
