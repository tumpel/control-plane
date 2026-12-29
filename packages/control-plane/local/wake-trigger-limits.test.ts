import assert from "node:assert/strict";
import { after, test } from "node:test";
import { openWorker, refusal } from "./signed-in.ts";

const { harness, inTenant, pass, points, request, runTurn, signIn } = await openWorker(1_000_000);

const DAY = 86_400_000;
const SESSIONS = [1, 2, 3, 4, 5].map((at) => `00000000-0000-4000-8000-00000000000${at}`);

after(() => harness.close());

test("a session and a tenant at their limit on wake-up triggers renew a list, refuse a longer one and still take a schedule", async () => {
  const tenantId = "waking";
  const { device } = await signIn(tenantId);
  const tokens: Record<string, string> = {};
  for (const id of SESSIONS) tokens[id] = await runTurn(tenantId, id);
  const [mine = "", ...others] = SESSIONS;
  const secrets = [{ kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: "sk-ant-key" }];
  const { secretSetId } = (await (await request("POST", "/v1/secret-sets", device, { name: "s", secrets })).json()) as {
    secretSetId: string;
  };
  const persona = { name: "p", harness: "ClaudeCode", connectorIds: [], secretSetId };
  const { personaId } = (await (await request("POST", "/v1/personas", device, persona)).json()) as {
    personaId: string;
  };
  await inTenant(tenantId, `UPDATE session_records SET persona_id = '${personaId}'`);
  const status = { kind: "GitHub", event: "status", conditions: [] };
  const setWakes = (sessionId: string, wakeName: string, count: number, prompt = "Look") =>
    request("PUT", `/v1/sessions/${sessionId}/wake-triggers/${wakeName}`, tokens[sessionId] ?? "", {
      triggers: Array.from({ length: count }, (_, at) => ({ source: status, prompt: `${prompt} ${at}` })),
    });
  const fill = async (sessionId: string, wakeNames: string[]): Promise<void> => {
    for (const wakeName of wakeNames) assert.equal((await setWakes(sessionId, wakeName, 10)).status, 200);
  };

  await fill(mine, ["pr-1", "pr-2", "pr-3"]);
  assert.deepEqual(await refusal(await setWakes(mine, "pr-4", 2)), {
    status: 409,
    code: "TriggerLimitReached",
    detail: `session ${mine} may have at most 30 wake-up triggers and holds 30 without the ones this list replaces, so there is room for 0 and the list has 2. Trigger 1 of the list is the first that does not fit. Nothing changed for pr-4, so this list wakes nobody`,
  });
  assert.equal((await setWakes(mine, "pr-1", 10, "Renewed")).status, 200);
  assert.equal((await setWakes(mine, "pr-3", 9)).status, 200);

  for (const sessionId of others.slice(0, 3)) await fill(sessionId, ["pr-1", "pr-2", "pr-3"]);
  const create = (name: string, source: object) =>
    request("POST", "/v1/triggers", tokens[mine] ?? "", { name, source, personaId, sessionId: mine, prompt: "Look" });
  assert.equal((await create("last", status)).status, 200);
  assert.deepEqual(await refusal(await setWakes(others[3] ?? "", "pr-1", 1)), {
    status: 409,
    code: "TriggerLimitReached",
    detail:
      "your tenant may have at most 120 wake-up triggers and holds 120 without the ones this list replaces, so there is room for 0 and the list has 1. Trigger 1 of the list is the first that does not fit. Nothing changed for pr-1, so this list wakes nobody",
  });
  const at = new Date((await pass(0)) + DAY).toISOString();
  const scheduled = await create("later", { kind: "Schedule", when: { kind: "At", at } });
  assert.equal(scheduled.status, 200, await scheduled.text());
  assert.deepEqual(
    points.filter(({ metric }) => metric === "controlplane.rate.refused").map(({ dimensions }) => dimensions),
    ["WakeTriggersPerSession", "WakeTriggersPerTenant"].map((limit) => ({ clientKind: "Session", limit })),
  );
});
