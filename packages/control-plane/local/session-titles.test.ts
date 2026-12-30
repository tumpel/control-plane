import assert from "node:assert/strict";
import { after, test } from "node:test";
import { claimTurn } from "../../control-plane-test/test/turns.ts";
import { CLAUDE_CODE_VERSION } from "../src/harness-catalog.ts";
import { PERSON } from "./foreman-crew.ts";
import { boxGone, HOUR, harness, openTenant, personRequests, turnRequests } from "./hosted-tenant.ts";

after(() => harness.close());

type Titled = { sessionId: string; state: string; title?: string; updatedAt: number };

const REPOSITORY = "https://github.com/a/b";
const [RUNNING, ARCHIVED, ITSELF] = [
  "0e1a7c52-6a53-4c1e-9d0b-3f4f5b1c2d11",
  "0e1a7c52-6a53-4c1e-9d0b-3f4f5b1c2d12",
  "0e1a7c52-6a53-4c1e-9d0b-3f4f5b1c2d13",
];
const RENAME = { method: "PUT", body: JSON.stringify({ title: "Say it better" }) };

const openTitles = async (id: string, hostIds: string[]) => {
  const opened = await openTenant(id, hostIds);
  const { call } = opened;
  const titleOf = async (sessionId: string): Promise<string | undefined> =>
    ((await call("getSession", { sessionId })) as { session: Titled }).session.title;
  const found = async (search: string): Promise<string[]> =>
    ((await call("listSessions", { filter: { limit: 20, search } })) as { sessions: Titled[] }).sessions
      .map(({ sessionId }) => sessionId)
      .sort();
  const fires = async (own: object, fired: object = {}): Promise<Titled> => {
    const trigger = { source: { kind: "GitHub", event: "push", conditions: [] }, personaId: "persona", ...own };
    const by = { principalId: "principal", now: Date.now() };
    const { created } = (await call("createTrigger", { trigger, caller: PERSON, ...by })) as {
      created: { trigger: { triggerId: string; source: { state?: { nextRunAt: string } } } };
    };
    const { triggerId, source } = created.trigger;
    const answer = (await call("triggerFired", {
      triggerId,
      deliveryId: source.state?.nextRunAt ?? "delivery",
      fired: { kind: "Matched", prompt: "Review it\nwith care", repository: REPOSITORY, ...fired },
      now: Date.now(),
    })) as { fired: { started: { session: Titled } } };
    return answer.fired.started.session;
  };
  return { ...opened, titleOf, found, fires };
};

test("a start keeps its title, or else the first line of its prompt that has text, also while it waits for a host", async (t) => {
  const { runTurn, stopSession, start, connect, sessionOf, titleOf } = await openTitles("titles", ["titles"]);
  await runTurn("full", "titles", 16_000);
  const channel = await connect("titles", ["full"]);
  t.after(channel.close);
  const own = { prompt: "Fix the login", title: "Repair sign-in" };
  const waiting = [
    await start({ prompt: `\n  \n  ${"a".repeat(200)}  \nmore` }),
    await start(own),
    await start({ prompt: " \n " }),
  ];
  const titles = ["a".repeat(120), "Repair sign-in", undefined];
  const read = (): Promise<(string | undefined)[]> => Promise.all(waiting.map(({ sessionId }) => titleOf(sessionId)));
  assert.deepEqual(
    waiting.map(({ state }) => state),
    ["Queued", "Queued", "Queued"],
  );
  assert.deepEqual(await read(), titles);

  await stopSession("full");
  await channel.send(boxGone("full"));
  for (const _ of waiting) await claimTurn(channel);
  assert.deepEqual(await read(), titles);
  for (const { sessionId } of waiting) assert.equal((await sessionOf(sessionId)).state, "Running");
});

test("a start from an issue takes the title of the issue", async () => {
  const { call } = await openTitles("issues", ["issues"]);
  const { started } = (await call("startSessionFromIssue", {
    input: {
      principalId: "principal",
      startedBy: PERSON,
      hosts: [],
      harness: "ClaudeCode",
      harnessVersion: CLAUDE_CODE_VERSION,
      endpoint: "http://api.localhost",
      start: { personaId: "persona", repository: REPOSITORY, prompt: "Work on issue 7" },
    },
    issue: { issueNumber: 7, title: "Login fails", htmlUrl: `${REPOSITORY}/issues/7`, branch: "ticket/7-login-fails" },
    now: Date.now(),
  })) as { started: { started: { session: Titled } } };
  assert.equal(started.started.session.title, "Login fails");
});

test("a person and a session change a title in every state, and a search finds the new one only", async () => {
  const { store, runTurn, start, titleOf, found } = await openTitles("renames", ["renames"]);
  const { sessionId: queued } = await start({ prompt: "Old words" });
  for (const id of [RUNNING, ARCHIVED]) {
    await runTurn(id, "renames", 1024);
    await store(`UPDATE session_records SET title = 'Old words' WHERE session_id = '${id}'`);
  }
  await store(`UPDATE session_records SET is_open = 0, state = 'Archived' WHERE session_id = '${ARCHIVED}'`);
  const every = [ARCHIVED, queued, RUNNING].sort();
  assert.deepEqual(await found("OLD WORDS"), every);

  const byPerson = await personRequests("renames");
  for (const sessionId of every) {
    const answer = await byPerson(`/v1/sessions/${sessionId}/title`, RENAME);
    const session = (await answer.json()) as Titled;
    assert.deepEqual([answer.status, session.title], [200, "Say it better"]);
    if (sessionId !== queued) assert.equal(session.updatedAt, 1);
  }
  assert.deepEqual([await found("old words"), await found("better")], [[], every]);
  assert.equal((await byPerson("/v1/sessions/00000000-0000-4000-8000-000000000000/title", RENAME)).status, 404);

  const { runTurn: runOther, titleOf: otherTitle } = await openTitles("renames-itself", []);
  await runOther(ITSELF, "renames-itself", 1024);
  const bySession = await turnRequests("renames-itself", ITSELF, Date.now());
  assert.equal((await bySession(`/v1/sessions/${ITSELF}/title`, RENAME)).status, 200);
  assert.deepEqual([await otherTitle(ITSELF), await titleOf(RUNNING)], ["Say it better", "Say it better"]);
});

test("a trigger gives its sessions a title, from its event, its schedule or its handover", async () => {
  const { store, runTurn, fires } = await openTitles("triggers", ["triggers"]);
  await runTurn("tired", "triggers", 1024);
  const daily = { kind: "Schedule", when: { kind: "Cron", expression: "0 7 * * *", timeZone: "UTC" } };
  const source = { ...daily, repository: REPOSITORY };
  const review = { name: "review", prompt: "Review {{number}}", sessionTitle: "Review {{number}}" };
  assert.equal((await fires(review, { sessionTitle: "Review 7" })).title, "Review 7");
  assert.equal((await fires({ ...review, name: "lacks a field" })).title, "Review it");
  assert.equal(
    (await fires({ name: "daily", source, prompt: "Look", sessionTitle: "Morning round" })).title,
    "Morning round",
  );
  const handover = { name: "handover", source, handover: { sessionId: "tired" }, prompt: "Go on" };
  assert.equal((await fires({ ...handover, sessionTitle: "Second shift" })).title, "Second shift");
  assert.deepEqual(await store("SELECT session_title FROM triggers WHERE name = 'daily'"), [
    { session_title: "Morning round" },
  ]);
});

test("a trigger that wakes a session takes no title, and a schedule's title takes no placeholder", async () => {
  const { runTurn } = await openTitles("refused-titles", []);
  await runTurn("woken", "refused-titles", 1024);
  const request = await turnRequests("refused-titles", "woken", Date.now());
  const at = new Date(Date.now() + HOUR).toISOString();
  const schedule = { kind: "Schedule", when: { kind: "At", at } };
  const refusalOf = async (own: object): Promise<[number, string]> => {
    const trigger = { name: "later", personaId: "persona", prompt: "Go on", source: schedule, ...own };
    const answer = await request("/v1/triggers", { method: "POST", body: JSON.stringify(trigger) });
    return [answer.status, ((await answer.json()) as { title: string }).title];
  };
  assert.deepEqual(await refusalOf({ sessionId: "woken", sessionTitle: "Later" }), [
    400,
    "Targeted trigger takes no title",
  ]);
  const handover = { handover: { sessionId: "woken" }, source: { ...schedule, repository: REPOSITORY } };
  assert.deepEqual(await refusalOf({ ...handover, sessionTitle: "Shift of {{day}}" }), [
    400,
    "Schedule prompt has placeholders",
  ]);
});
