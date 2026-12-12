import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type TestContext, test } from "node:test";
import { MistralSignInSchema, ProblemSchema, SecretSetSchema } from "@tumpel/schemas";
import { z } from "zod";
import { unseal } from "../../src/envelope.ts";
import { workersSecretKeyStore } from "../../src/key-store.ts";
import { EXCHANGE_TOKEN, MINTED_KEY, MistralStub, mistralExpiry, PROCESS_ID } from "./harness/mistral.ts";
import { World } from "./harness/world.ts";

const SCENARIO_KEK = Buffer.alloc(32, 7).toString("base64");

const EXPIRED =
  "The sign-in ran out of time before it was approved. Start a new sign-in and approve it within the time shown.";
const DENIED = "The sign-in was denied on the Mistral page. Start a new sign-in and approve it.";
const KEY_NOT_STORED =
  "Mistral made a key that this set could not take, so it was discarded. Delete the new key in the Mistral console, then start a new sign-in on a set that exists.";
const WORKSPACE =
  "This Mistral workspace cannot use Vibe. Start a new sign-in and pick another workspace on the Mistral page.";
const POLL_FAILED = "Mistral stopped answering this sign-in. Start a new sign-in.";
const NO_KEY = "Mistral sent no key. If the Mistral console lists a new key, delete it, then start a new sign-in.";

const open = async (t: TestContext): Promise<{ world: World; mistral: MistralStub; bodies: string[] }> => {
  const mistral = await MistralStub.listen();
  const world = await World.open({ vars: { MISTRAL_CONSOLE_ORIGIN: mistral.origin } });
  t.after(async () => {
    await world.close();
    await mistral.close();
  });
  return { world, mistral, bodies: [] };
};

const createSet = async (world: World, secrets: unknown[]): Promise<string> => {
  const created = await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name: "vibe", secrets }));
  assert.equal(created.status, 200, await created.clone().text());
  return SecretSetSchema.parse(await created.json()).secretSetId;
};

const startSignIn = async (world: World, bodies: string[], secretSetId: string): Promise<Response> => {
  const started = await world.fetch(
    world.owner,
    "POST",
    "/v1/mistral-connection/sign-in",
    JSON.stringify({ secretSetId }),
  );
  bodies.push(await started.clone().text());
  return started;
};

const readSignIn = async (world: World, bodies: string[], mistralSignInId: string) => {
  const read = await world.fetch(world.owner, "GET", `/v1/mistral-connection/sign-ins/${mistralSignInId}`);
  const text = await read.text();
  bodies.push(text);
  assert.equal(read.status, 200, text);
  return MistralSignInSchema.parse(JSON.parse(text));
};

const signedIn = async (world: World, bodies: string[], secretSetId: string) => {
  const started = await startSignIn(world, bodies, secretSetId);
  assert.equal(started.status, 200, bodies.at(-1));
  return MistralSignInSchema.parse(await started.json());
};

const storedMembers = (world: World, secretSetId: string) =>
  world
    .tenantSql()
    .exec<{ name: string; kind: string; provider: string | null; expires: number }>(
      `SELECT secret_values.name, secret_values.kind, secret_credentials.provider,
        (SELECT COUNT(*) FROM secret_expiries
          WHERE secret_expiries.secret_set_id = secret_values.secret_set_id AND secret_expiries.name = secret_values.name) AS expires
        FROM secret_values LEFT JOIN secret_credentials USING (secret_set_id, name)
        WHERE secret_values.secret_set_id = ? ORDER BY secret_values.name`,
      secretSetId,
    )
    .toArray()
    .map((row) => ({ ...row }));

const storedValue = async (world: World, secretSetId: string, name: string): Promise<string> => {
  const sql = world.tenantSql();
  const [key] = sql.exec<{ wrapped: string }>("SELECT wrapped FROM data_keys").toArray();
  const [value] = sql
    .exec<{ sealed: string }>(
      "SELECT sealed FROM secret_values WHERE secret_set_id = ? AND name = ?",
      secretSetId,
      name,
    )
    .toArray();
  assert.ok(key && value);
  const dataKey = await workersSecretKeyStore(SCENARIO_KEK).unwrap(key.wrapped);
  return unseal(dataKey, value.sealed, `${secretSetId}/${name}`);
};

const signInRows = (world: World): number =>
  world.tenantSql().exec<{ count: number }>("SELECT COUNT(*) AS count FROM mistral_sign_ins").toArray()[0]?.count ?? 0;

test("a sign-in reaches Completed and replaces a pasted MISTRAL_API_KEY with Mistral's key and no expiry", async (t) => {
  const { world, mistral, bodies } = await open(t);
  const secretSetId = await createSet(world, [
    { kind: "ApiKey", name: "MISTRAL_API_KEY", provider: "Mistral", value: "pasted-mistral-key" },
    { kind: "Variable", name: "VIBE_HOME_NOTE", value: "kept" },
  ]);

  const beforeStart = world.tenantRowsWritten();
  const started = await signedIn(world, bodies, secretSetId);
  assert.equal(world.tenantRowsWritten() - beforeStart, 2);
  assert.deepEqual(started.status, {
    state: "AwaitingSignIn",
    signInUrl: `${mistral.origin}/codestral/cli/authenticate?process_id=${PROCESS_ID}&complete_token=complete-token-scenario-1`,
    expiresAt: new Date(started.createdAt + 600_000).toISOString(),
  });
  const [start] = mistral.calls("start");
  assert.ok(start);
  const { code_challenge } = z
    .strictObject({ code_challenge: z.string(), code_challenge_method: z.literal("S256") })
    .parse(start.body);

  const beforePending = world.tenantRowsWritten();
  assert.equal((await readSignIn(world, bodies, started.mistralSignInId)).status.state, "AwaitingSignIn");
  assert.equal(world.tenantRowsWritten() - beforePending, 0);
  assert.equal(await storedValue(world, secretSetId, "MISTRAL_API_KEY"), "pasted-mistral-key");

  mistral.poll = () => ({ status: 200, body: { status: "completed", exchange_token: EXCHANGE_TOKEN } });
  const completed = await readSignIn(world, bodies, started.mistralSignInId);
  assert.equal(completed.status.state, "Completed");

  const [exchange] = mistral.calls("exchange");
  assert.ok(exchange);
  assert.equal(exchange.path, `/api/vibe/sign-in/${PROCESS_ID}/exchange`);
  const { code_verifier } = z
    .strictObject({ exchange_token: z.literal(EXCHANGE_TOKEN), code_verifier: z.string() })
    .parse(exchange.body);
  assert.equal(createHash("sha256").update(code_verifier).digest("base64url"), code_challenge);
  assert.deepEqual(storedMembers(world, secretSetId), [
    { name: "MISTRAL_API_KEY", kind: "ApiKey", provider: "Mistral", expires: 0 },
    { name: "VIBE_HOME_NOTE", kind: "Variable", provider: null, expires: 0 },
  ]);
  assert.equal(await storedValue(world, secretSetId, "MISTRAL_API_KEY"), MINTED_KEY);

  assert.equal((await readSignIn(world, bodies, started.mistralSignInId)).status.state, "Completed");
  assert.equal(mistral.calls("poll").length, 2);
  for (const body of bodies) {
    assert.ok(!body.includes(MINTED_KEY), "a response carries the key");
    assert.ok(!body.includes(EXCHANGE_TOKEN), "a response carries the exchange token");
    assert.ok(!body.includes(code_verifier), "a response carries the verifier");
  }
});

test("a start Mistral does not accept answers 502 MistralUnavailable and stores no sign-in", async (t) => {
  const { world, mistral, bodies } = await open(t);
  const secretSetId = await createSet(world, []);
  const refusals = [
    { status: 500, body: { detail: "upstream down" } },
    { status: 200, body: "not json" },
    { status: 200, body: { process_id: PROCESS_ID, sign_in_url: `${mistral.origin}/codestral/cli/authenticate` } },
    {
      status: 200,
      body: {
        process_id: PROCESS_ID,
        sign_in_url: "https://elsewhere.example/codestral/cli/authenticate",
        poll_url: `${mistral.origin}/api/vibe/sign-in/poll/token`,
        expires_at: mistralExpiry(Date.now() + 600_000),
      },
    },
  ];
  for (const reply of refusals) {
    mistral.start = () => reply;
    const started = await startSignIn(world, bodies, secretSetId);
    assert.equal(started.status, 502, JSON.stringify(reply));
    const problem = ProblemSchema.parse(await started.json());
    assert.equal(problem.code, "MistralUnavailable");
  }
  assert.equal(signInRows(world), 0);
});

test("a poll_url outside the console's /api path answers 502 and stores no sign-in", async (t) => {
  const { world, mistral, bodies } = await open(t);
  const secretSetId = await createSet(world, []);
  for (const pollPath of [
    "/vibe/sign-in/poll/token",
    "/apievil/poll/token",
    "/api/../evil/token",
    "/api/%2e%2e/evil",
  ]) {
    mistral.start = () => ({
      status: 200,
      body: {
        process_id: PROCESS_ID,
        sign_in_url: `${mistral.origin}/codestral/cli/authenticate?process_id=${PROCESS_ID}`,
        poll_url: `${mistral.origin}${pollPath}`,
        expires_at: mistralExpiry(Date.now() + 600_000),
      },
    });
    const started = await startSignIn(world, bodies, secretSetId);
    assert.equal(started.status, 502, pollPath);
    assert.equal(ProblemSchema.parse(await started.json()).code, "MistralUnavailable");
  }
  assert.equal(signInRows(world), 0);
});

test("each failure ends the sign-in Failed with its fixed detail and leaves the set unchanged", async (t) => {
  const { world, mistral, bodies } = await open(t);
  const secretSetId = await createSet(world, [
    { kind: "ApiKey", name: "MISTRAL_API_KEY", provider: "Mistral", value: "pasted-mistral-key" },
  ]);
  const completedPoll = () => ({ status: 200, body: { status: "completed", exchange_token: EXCHANGE_TOKEN } });
  const cases = [
    { poll: () => ({ status: 200, body: { status: "expired" } }), reason: "Expired", detail: EXPIRED },
    { poll: () => ({ status: 410, body: { detail: "gone" } }), reason: "Expired", detail: EXPIRED },
    { poll: () => ({ status: 200, body: { status: "denied" } }), reason: "Denied", detail: DENIED },
    {
      poll: () => ({ status: 200, body: { status: "error", message: "Mistral's own words" } }),
      reason: "Failed",
      detail: POLL_FAILED,
    },
    { poll: () => ({ status: 200, body: { status: "weird" } }), reason: "Failed", detail: POLL_FAILED },
    { poll: () => ({ status: 500, body: { detail: "down" } }), reason: "Failed", detail: POLL_FAILED },
    { poll: () => ({ status: 200, body: { status: "completed" } }), reason: "Failed", detail: POLL_FAILED },
    {
      poll: completedPoll,
      exchange: () => ({ status: 403, body: { error_code: 9004, detail: "forbidden upstream" } }),
      reason: "Failed",
      detail: WORKSPACE,
    },
    {
      poll: completedPoll,
      exchange: () => ({ status: 403, body: { error_code: 9015, detail: "forbidden" } }),
      reason: "Failed",
      detail: NO_KEY,
    },
    { poll: completedPoll, exchange: () => ({ status: 500, body: {} }), reason: "Failed", detail: NO_KEY },
    { poll: completedPoll, exchange: () => ({ status: 200, body: {} }), reason: "Failed", detail: NO_KEY },
    { poll: completedPoll, exchange: () => ({ status: 200, body: { api_key: "" } }), reason: "Failed", detail: NO_KEY },
  ];
  for (const { poll, exchange, reason, detail } of cases) {
    mistral.poll = poll;
    mistral.exchange = exchange ?? (() => ({ status: 200, body: { api_key: MINTED_KEY } }));
    const started = await signedIn(world, bodies, secretSetId);
    const failed = await readSignIn(world, bodies, started.mistralSignInId);
    assert.equal(failed.status.state, "Failed", detail);
    assert.ok(failed.status.state === "Failed");
    assert.deepEqual([failed.status.reason, failed.status.detail], [reason, detail]);
    assert.equal(await storedValue(world, secretSetId, "MISTRAL_API_KEY"), "pasted-mistral-key");
  }
  for (const body of bodies) assert.ok(!body.includes("Mistral's own words"), "a detail quotes Mistral's reply");
});

test("a read past expiresAt fails the sign-in Expired without calling Mistral", async (t) => {
  const { world, mistral, bodies } = await open(t);
  const secretSetId = await createSet(world, []);
  mistral.start = () => ({
    status: 200,
    body: {
      process_id: PROCESS_ID,
      sign_in_url: `${mistral.origin}/codestral/cli/authenticate?process_id=${PROCESS_ID}`,
      poll_url: `${mistral.origin}/api/vibe/sign-in/poll/token`,
      expires_at: mistralExpiry(Date.now() + 1_000),
    },
  });
  const started = await signedIn(world, bodies, secretSetId);
  await world.passes(1_050);
  const expired = await readSignIn(world, bodies, started.mistralSignInId);
  assert.ok(expired.status.state === "Failed");
  assert.deepEqual([expired.status.reason, expired.status.detail], ["Expired", EXPIRED]);
  assert.equal(mistral.calls("poll").length, 0);
});

test("a set deleted or given another Mistral credential during the sign-in fails it KeyNotStored", async (t) => {
  const { world, mistral, bodies } = await open(t);
  mistral.poll = () => ({ status: 200, body: { status: "completed", exchange_token: EXCHANGE_TOKEN } });

  const deletedSet = await createSet(world, []);
  const onDeleted = await signedIn(world, bodies, deletedSet);
  assert.equal((await world.fetch(world.owner, "DELETE", `/v1/secret-sets/${deletedSet}`)).status, 204);
  const deleted = await readSignIn(world, bodies, onDeleted.mistralSignInId);
  assert.ok(deleted.status.state === "Failed");
  assert.deepEqual([deleted.status.reason, deleted.status.detail], ["KeyNotStored", KEY_NOT_STORED]);

  const takenSet = await createSet(world, []);
  const onTaken = await signedIn(world, bodies, takenSet);
  const other = { kind: "ApiKey", name: "MISTRAL_OTHER_KEY", provider: "Mistral", value: "other-mistral-key" };
  const put = await world.fetch(world.owner, "PUT", `/v1/secret-sets/${takenSet}/members`, JSON.stringify(other));
  assert.equal(put.status, 200, await put.clone().text());
  const taken = await readSignIn(world, bodies, onTaken.mistralSignInId);
  assert.ok(taken.status.state === "Failed");
  assert.deepEqual([taken.status.reason, taken.status.detail], ["KeyNotStored", KEY_NOT_STORED]);
  assert.deepEqual(storedMembers(world, takenSet), [
    { name: "MISTRAL_OTHER_KEY", kind: "ApiKey", provider: "Mistral", expires: 0 },
  ]);
  assert.equal(mistral.calls("exchange").length, 2);
});

test("two reads at once spend the exchange token once", async (t) => {
  const { world, mistral, bodies } = await open(t);
  const secretSetId = await createSet(world, []);
  const started = await signedIn(world, bodies, secretSetId);
  mistral.poll = () => ({ status: 200, body: { status: "completed", exchange_token: EXCHANGE_TOKEN } });

  const reads = await Promise.all([
    readSignIn(world, bodies, started.mistralSignInId),
    readSignIn(world, bodies, started.mistralSignInId),
  ]);
  assert.ok(reads.every((read) => read.status.state === "Exchanging" || read.status.state === "Completed"));
  assert.equal(mistral.calls("exchange").length, 1);
  assert.equal((await readSignIn(world, bodies, started.mistralSignInId)).status.state, "Completed");
  assert.equal(mistral.calls("exchange").length, 1);
  assert.equal(await storedValue(world, secretSetId, "MISTRAL_API_KEY"), MINTED_KEY);
});

test("a set holding a Mistral credential under another name is refused Conflict before Mistral is called", async (t) => {
  const { world, mistral, bodies } = await open(t);
  const secretSetId = await createSet(world, [
    { kind: "ApiKey", name: "MISTRAL_OTHER_KEY", provider: "Mistral", value: "other-mistral-key" },
  ]);
  const refused = await startSignIn(world, bodies, secretSetId);
  assert.equal(refused.status, 409);
  const problem = ProblemSchema.parse(await refused.json());
  assert.equal(problem.code, "Conflict");
  assert.equal(
    problem.detail,
    `secret set ${secretSetId} holds the Mistral credential MISTRAL_OTHER_KEY, and a set holds one credential per provider`,
  );
  assert.equal(mistral.calls("start").length, 0);
  assert.equal(signInRows(world), 0);
});
