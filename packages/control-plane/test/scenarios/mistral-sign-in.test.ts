import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type TestContext, test } from "node:test";
import { MistralSignInSchema, ProblemSchema, SecretSetSchema } from "@tumpel/schemas";
import { z } from "zod";
import { unseal } from "../../src/envelope.ts";
import { workersSecretKeyStore } from "../../src/key-store.ts";
import {
  EXCHANGE_TOKEN,
  MINTED_KEY,
  type MistralReply,
  MistralStub,
  mistralExpiry,
  PROCESS_ID,
} from "./harness/mistral.ts";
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

const open = async (t: TestContext): Promise<{ world: World; mistral: MistralStub }> => {
  const mistral = await MistralStub.listen();
  const world = await World.open({ vars: { MISTRAL_CONSOLE_ORIGIN: mistral.origin } });
  t.after(async () => {
    await world.close();
    await mistral.close();
  });
  return { world, mistral };
};

const createSet = async (world: World, secrets: unknown[], name = "vibe"): Promise<string> => {
  const created = await world.fetch(world.owner, "POST", "/v1/secret-sets", JSON.stringify({ name, secrets }));
  assert.equal(created.status, 200, await created.clone().text());
  return SecretSetSchema.parse(await created.json()).secretSetId;
};

const startSignIn = (world: World, secretSetId: string): Promise<Response> =>
  world.fetch(world.owner, "POST", "/v1/mistral-connection/sign-in", JSON.stringify({ secretSetId }));

const readSignIn = (world: World, mistralSignInId: string): Promise<Response> =>
  world.fetch(world.owner, "GET", `/v1/mistral-connection/sign-ins/${mistralSignInId}`);

const signIn = async (response: Response) => {
  assert.equal(response.status, 200, await response.clone().text());
  return MistralSignInSchema.parse(await response.json());
};

const completedPoll = (): MistralReply => ({
  status: 200,
  body: { status: "completed", exchange_token: EXCHANGE_TOKEN },
});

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
  const { world, mistral } = await open(t);
  const secretSetId = await createSet(world, [
    { kind: "ApiKey", name: "MISTRAL_API_KEY", provider: "Mistral", value: "pasted-mistral-key" },
    { kind: "Variable", name: "VIBE_HOME_NOTE", value: "kept" },
  ]);
  const wire: string[] = [];
  const recorded = async (response: Promise<Response>) => {
    const answered = await response;
    wire.push(await answered.clone().text());
    return signIn(answered);
  };

  const beforeStart = world.tenantRowsWritten();
  const started = await recorded(startSignIn(world, secretSetId));
  assert.equal(world.tenantRowsWritten() - beforeStart, 4);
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
  assert.equal((await recorded(readSignIn(world, started.mistralSignInId))).status.state, "AwaitingSignIn");
  assert.equal(world.tenantRowsWritten() - beforePending, 0);
  assert.equal(await storedValue(world, secretSetId, "MISTRAL_API_KEY"), "pasted-mistral-key");

  mistral.poll = completedPoll;
  assert.equal((await recorded(readSignIn(world, started.mistralSignInId))).status.state, "Completed");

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

  assert.equal((await recorded(readSignIn(world, started.mistralSignInId))).status.state, "Completed");
  assert.equal(mistral.calls("poll").length, 2);
  assert.equal(wire.length, 4);
  for (const body of wire) {
    assert.ok(!body.includes(MINTED_KEY), "a response carries the key");
    assert.ok(!body.includes(EXCHANGE_TOKEN), "a response carries the exchange token");
    assert.ok(!body.includes(code_verifier), "a response carries the verifier");
  }
});

test("a start Mistral does not accept answers 502 MistralUnavailable and stores no sign-in", async (t) => {
  const { world, mistral } = await open(t);
  const secretSetId = await createSet(world, []);
  const attempt = (signInUrl: string) => ({
    process_id: PROCESS_ID,
    sign_in_url: signInUrl,
    poll_url: `${mistral.origin}/api/vibe/sign-in/poll/token`,
    expires_at: mistralExpiry(Date.now() + 600_000),
  });
  const refusals: MistralReply[] = [
    { status: 500, body: { detail: "upstream down" } },
    { status: 200, body: "not json" },
    { status: 200, body: { process_id: PROCESS_ID, sign_in_url: `${mistral.origin}/codestral/cli/authenticate` } },
    { status: 200, body: attempt("https://elsewhere.example/codestral/cli/authenticate") },
    { status: 200, body: attempt(`blob:${mistral.origin}/codestral/cli/authenticate`) },
    { status: 307, body: {}, location: `${mistral.origin}/elsewhere/sign-in` },
    { status: 200, body: attempt(`${mistral.origin}/codestral/cli/authenticate`), cut: true },
  ];
  for (const reply of refusals) {
    mistral.start = () => reply;
    const started = await startSignIn(world, secretSetId);
    assert.equal(started.status, 502, JSON.stringify(reply));
    assert.equal(ProblemSchema.parse(await started.json()).code, "MistralUnavailable");
  }
  assert.equal(signInRows(world), 0);
  assert.equal(mistral.calls("start").length, refusals.length);
  assert.ok(
    !mistral.requests.some(({ path }) => path.startsWith("/elsewhere")),
    "the control plane followed a redirect",
  );
});

test("a poll_url outside the console's /api path answers 502 and stores no sign-in", async (t) => {
  const { world, mistral } = await open(t);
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
    const started = await startSignIn(world, secretSetId);
    assert.equal(started.status, 502, pollPath);
    assert.equal(ProblemSchema.parse(await started.json()).code, "MistralUnavailable");
  }
  assert.equal(signInRows(world), 0);
});

test("each failure ends the sign-in Failed with its fixed detail and leaves the set unchanged", async (t) => {
  const { world, mistral } = await open(t);
  const secretSetId = await createSet(world, [
    { kind: "ApiKey", name: "MISTRAL_API_KEY", provider: "Mistral", value: "pasted-mistral-key" },
  ]);
  const elsewhere = `${mistral.origin}/elsewhere/exchange`;
  const cases: { poll: () => MistralReply; exchange?: () => MistralReply; reason: string; detail: string }[] = [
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
    { poll: () => ({ status: 302, body: {}, location: elsewhere }), reason: "Failed", detail: POLL_FAILED },
    { poll: () => ({ ...completedPoll(), cut: true }), reason: "Failed", detail: POLL_FAILED },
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
    {
      poll: completedPoll,
      exchange: () => ({ status: 307, body: {}, location: elsewhere }),
      reason: "Failed",
      detail: NO_KEY,
    },
    {
      poll: completedPoll,
      exchange: () => ({ status: 200, body: { api_key: MINTED_KEY }, cut: true }),
      reason: "Failed",
      detail: NO_KEY,
    },
  ];
  for (const { poll, exchange, reason, detail } of cases) {
    mistral.poll = poll;
    mistral.exchange = exchange ?? (() => ({ status: 200, body: { api_key: MINTED_KEY } }));
    const started = await signIn(await startSignIn(world, secretSetId));
    const { status } = await signIn(await readSignIn(world, started.mistralSignInId));
    assert.ok(status.state === "Failed", `${detail}: ${status.state}`);
    assert.deepEqual([status.reason, status.detail], [reason, detail]);
    assert.equal(await storedValue(world, secretSetId, "MISTRAL_API_KEY"), "pasted-mistral-key");
  }
  assert.ok(
    !mistral.requests.some(({ path }) => path.startsWith("/elsewhere")),
    "the control plane followed a redirect",
  );
});

test("a read past expiresAt fails the sign-in Expired without calling Mistral", async (t) => {
  const { world, mistral } = await open(t);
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
  const started = await signIn(await startSignIn(world, secretSetId));
  await world.passes(1_050);
  const { status } = await signIn(await readSignIn(world, started.mistralSignInId));
  assert.ok(status.state === "Failed");
  assert.deepEqual([status.reason, status.detail], ["Expired", EXPIRED]);
  assert.equal(mistral.calls("poll").length, 0);
});

test("a set deleted, given another Mistral credential or holding another MISTRAL_API_KEY fails it KeyNotStored", async (t) => {
  const { world, mistral } = await open(t);
  mistral.poll = completedPoll;

  const deletedSet = await createSet(world, []);
  const onDeleted = await signIn(await startSignIn(world, deletedSet));
  assert.equal((await world.fetch(world.owner, "DELETE", `/v1/secret-sets/${deletedSet}`)).status, 204);
  const deleted = (await signIn(await readSignIn(world, onDeleted.mistralSignInId))).status;
  assert.ok(deleted.state === "Failed");
  assert.deepEqual([deleted.reason, deleted.detail], ["KeyNotStored", KEY_NOT_STORED]);

  const takenSet = await createSet(world, [], "vibe-taken");
  const onTaken = await signIn(await startSignIn(world, takenSet));
  const other = { kind: "ApiKey", name: "MISTRAL_OTHER_KEY", provider: "Mistral", value: "other-mistral-key" };
  const put = await world.fetch(world.owner, "PUT", `/v1/secret-sets/${takenSet}/members`, JSON.stringify(other));
  assert.equal(put.status, 200, await put.clone().text());
  const taken = (await signIn(await readSignIn(world, onTaken.mistralSignInId))).status;
  assert.ok(taken.state === "Failed");
  assert.deepEqual([taken.reason, taken.detail], ["KeyNotStored", KEY_NOT_STORED]);
  assert.deepEqual(storedMembers(world, takenSet), [
    { name: "MISTRAL_OTHER_KEY", kind: "ApiKey", provider: "Mistral", expires: 0 },
  ]);

  const variableSet = await createSet(
    world,
    [{ kind: "Variable", name: "MISTRAL_API_KEY", value: "a-variable" }],
    "vibe-variable",
  );
  const onVariable = await signIn(await startSignIn(world, variableSet));
  const variable = (await signIn(await readSignIn(world, onVariable.mistralSignInId))).status;
  assert.ok(variable.state === "Failed");
  assert.deepEqual([variable.reason, variable.detail], ["KeyNotStored", KEY_NOT_STORED]);
  assert.deepEqual(storedMembers(world, variableSet), [
    { name: "MISTRAL_API_KEY", kind: "Variable", provider: null, expires: 0 },
  ]);
  assert.equal(await storedValue(world, variableSet, "MISTRAL_API_KEY"), "a-variable");
  assert.equal(mistral.calls("exchange").length, 3);
});

test("two polls that overlap at Mistral spend the exchange token once", async (t) => {
  const { world, mistral } = await open(t);
  const secretSetId = await createSet(world, []);
  const started = await signIn(await startSignIn(world, secretSetId));
  let arrived = 0;
  let bothArrived = (): void => undefined;
  const overlapping = new Promise<void>((resolve) => {
    bothArrived = resolve;
  });
  mistral.poll = async () => {
    arrived += 1;
    if (arrived === 2) bothArrived();
    await overlapping;
    return completedPoll();
  };

  const reads = await Promise.all([
    readSignIn(world, started.mistralSignInId),
    readSignIn(world, started.mistralSignInId),
  ]);
  const states = await Promise.all(reads.map(async (read) => (await signIn(read)).status.state));
  assert.equal(arrived, 2);
  assert.deepEqual([...states].sort(), ["Completed", "Exchanging"]);
  assert.equal(mistral.calls("exchange").length, 1);
  assert.equal((await signIn(await readSignIn(world, started.mistralSignInId))).status.state, "Completed");
  assert.equal(mistral.calls("exchange").length, 1);
  assert.equal(await storedValue(world, secretSetId, "MISTRAL_API_KEY"), MINTED_KEY);
});

test("a set holding a Mistral credential under another name is refused Conflict before Mistral is called", async (t) => {
  const { world, mistral } = await open(t);
  const secretSetId = await createSet(world, [
    { kind: "ApiKey", name: "MISTRAL_OTHER_KEY", provider: "Mistral", value: "other-mistral-key" },
  ]);
  const refused = await startSignIn(world, secretSetId);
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
