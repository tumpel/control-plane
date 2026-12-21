import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { EventPageSchema, TriggerSchema, TriggerSummarySchema } from "@tumpel/schemas";
import { newId } from "../../src/id.ts";
import { listItems } from "../listed.ts";
import { INSTALLATION_ID, installApp } from "./harness/github.ts";
import { TENANT_ID } from "./harness/world.ts";
import { foremanIdle, statusTrigger, tool } from "./trigger-fixtures.ts";

const WEBHOOK_SECRET = "sessions-webhook-secret";

test("a trigger that is created, changed, fired and deleted, and its events read back, write main's tenant rows", async (t) => {
  const { world, host, personaId, foreman, token } = await foremanIdle(t);
  await installApp(world.db, TENANT_ID, "acme");
  const written: Record<string, number> = {};
  const measure = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
    const before = world.tenantRowsWritten();
    const result = await run();
    await world.settle();
    written[step] = world.tenantRowsWritten() - before;
    return result;
  };
  const answered = async (response: Promise<Response>, status = 200): Promise<Response> => {
    const settled = await response;
    assert.equal(settled.status, status, await settled.clone().text());
    return settled;
  };
  const events = async (query: string) =>
    EventPageSchema.parse(await (await answered(world.fetch(world.owner, "GET", `/v1/events?${query}`))).json());

  const owned = await measure("create an owner trigger", async () =>
    TriggerSchema.parse(
      await (
        await answered(
          world.fetch(world.owner, "POST", "/v1/triggers", JSON.stringify(statusTrigger("owner-review", personaId))),
        )
      ).json(),
    ),
  );
  await measure("change the owner trigger", () =>
    answered(
      world.fetch(
        world.owner,
        "PATCH",
        `/v1/triggers/${owned.triggerId}`,
        JSON.stringify({
          name: "owner-check",
          source: {
            kind: "GitHub",
            event: "status",
            conditions: [
              { field: "repository.full_name", values: ["acme/app"] },
              { field: "context", values: ["owner-check"] },
            ],
          },
        }),
      ),
    ),
  );
  const targeted = await measure("arm a targeted trigger", async () => {
    const created = await tool(
      world,
      token,
      "tumpel_trigger_create",
      statusTrigger("wake-foreman", personaId, foreman.session.sessionId),
    );
    assert.ok(created.ok, created.text);
    return TriggerSchema.parse(JSON.parse(created.text));
  });
  const beforeIdle = (await events("")).lastEventId;
  await host.finishes(foreman.offer);
  await world.settle();

  await measure("fire the targeted trigger", () => {
    const body = JSON.stringify({
      installation: { id: INSTALLATION_ID },
      repository: { full_name: "acme/app", html_url: "https://github.com/acme/app" },
      context: "agent-review",
      state: "success",
      sha: "4f1c9e2",
    });
    return answered(
      world.request("/github/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "status",
          "x-github-delivery": newId(),
          "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`,
        },
        body,
      }),
      204,
    );
  });
  const woken = host.takeOffer();
  assert.equal(woken.sessionId, foreman.session.sessionId);
  assert.notEqual(woken.turnId, foreman.offer.turnId);
  assert.equal(woken.prompt, "agent-review on 4f1c9e2 reads success");

  await measure("read the triggers and events", async () => {
    const listed = listItems(TriggerSummarySchema).parse(
      await (await answered(world.fetch(world.owner, "GET", "/v1/triggers"))).json(),
    );
    assert.deepEqual(
      listed.map(({ name }) => name),
      ["owner-check"],
    );
    const tail = await events("");
    assert.deepEqual(tail.events, []);
    const all = await events("afterEventId=0");
    assert.ok(all.events.length > 0);
    assert.equal(all.lastEventId, tail.lastEventId);
    const idled = await events(`afterEventId=${beforeIdle}&sessionId=${foreman.session.sessionId}&event=SessionIdle`);
    assert.deepEqual(
      idled.events.map((event) => (event.event === "SessionIdle" ? event.turnId : event.event)),
      [foreman.offer.turnId],
    );
    assert.deepEqual(
      (await events(`afterEventId=0&triggerId=${targeted.triggerId}`)).events.map(({ event }) => event),
      [],
    );
  });

  await measure("delete the owner trigger", () =>
    answered(world.fetch(world.owner, "DELETE", `/v1/triggers/${owned.triggerId}`), 204),
  );

  assert.deepEqual(written, {
    "create an owner trigger": 13,
    "change the owner trigger": 13,
    "arm a targeted trigger": 18,
    "fire the targeted trigger": 27,
    "read the triggers and events": 0,
    "delete the owner trigger": 6,
  });
});
