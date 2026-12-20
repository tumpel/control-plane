import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionSchema } from "@tumpel/schemas";
import { SessionPageSchema, SessionSummarySchema } from "@tumpel/session-list-schemas";
import { z } from "zod";
import { newId } from "../../src/id.ts";
import { tracksWork, UNMETERED, World } from "./harness/world.ts";

test("a cold session list page of 50 on a tenant of 1400 sessions returns 50 rows and each session's last turn image and prebuild layer", {
  timeout: 900_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const claimed = await world.startSession({ prompt: "boot the copied session", tags: ["crew:copied"] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const sql = world.tenantSql();
  const copy = (table: string, key: string, from: string, replace: Record<string, string>) => {
    const columns = z
      .array(z.object({ name: z.string() }))
      .parse(sql.exec(`SELECT name FROM pragma_table_info('${table}')`).toArray())
      .map(({ name }) => name);
    sql.exec(
      `INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map((name) => (replace[name] === undefined ? name : "?")).join(", ")} FROM ${table} WHERE ${key} = ?`,
      ...columns.flatMap((name) => replace[name] ?? []),
      from,
    );
  };
  const fullDigest = "f".repeat(64);
  const copies: { sessionId: string; image: "Full" | "Layered" | "None"; layered: boolean }[] = [];
  for (let at = 0; at < 1399; at++) {
    const sessionId = newId();
    const turnId = newId();
    const name = `fixture ${[...sessionId.replaceAll("-", "")].map((digit) => "abcdefghijklmnop"[Number.parseInt(digit, 16)]).join("")}`;
    copy("sessions", "session_id", claimed.sessionId, { session_id: sessionId, name });
    sql.exec("UPDATE sessions SET created_at = created_at + ? WHERE session_id = ?", at + 1, sessionId);
    copy("session_tags", "session_id", claimed.sessionId, { session_id: sessionId });
    copy("session_layer_absences", "session_id", claimed.sessionId, { session_id: sessionId });
    copy("turns", "turn_id", offer.turnId, { turn_id: turnId, session_id: sessionId });
    copy("turn_layered_images", "turn_id", offer.turnId, { turn_id: turnId });
    const image = at % 5 === 4 ? "None" : at % 2 === 1 ? "Full" : "Layered";
    if (image !== "Layered") sql.exec("DELETE FROM turn_layered_images WHERE turn_id = ?", turnId);
    if (image === "Full") {
      sql.exec(
        "INSERT INTO turn_full_images (turn_id, guest_image_digest, created_at) VALUES (?, ?, ?)",
        turnId,
        fullDigest,
        Date.now(),
      );
    }
    const layered = at % 3 !== 2;
    if (!layered) sql.exec("DELETE FROM session_layer_absences WHERE session_id = ?", sessionId);
    copies.push({ sessionId, image, layered });
  }
  const read = async (path: string) => {
    const answer = await world.fetch(world.owner, "GET", path);
    assert.equal(answer.status, 200, path);
    return answer.json();
  };
  const original = SessionSchema.parse(await read(`/v1/sessions/${claimed.sessionId}`));
  assert.equal(original.lastTurnImage?.kind, "Layered");
  assert.equal(original.prebuildLayer?.layer === "None" && original.prebuildLayer.reason, "NoPrebuild");
  const expected = new Map([
    [claimed.sessionId, { lastTurnImage: original.lastTurnImage, prebuildLayer: original.prebuildLayer }],
    ...copies.map(
      ({ sessionId, image, layered }) =>
        [
          sessionId,
          {
            lastTurnImage: {
              Full: { kind: "Full", guestImageDigest: fullDigest },
              Layered: original.lastTurnImage,
              None: undefined,
            }[image],
            prebuildLayer: layered ? original.prebuildLayer : undefined,
          },
        ] as const,
    ),
  ]);
  const ordered = [...expected.keys()];

  await world.restartTenant();
  const work = tracksWork(t, world);
  const listed = await world.fetch(world.owner, "GET", "/v1/sessions?limit=50&order=CreatedAscending");
  const { rowsReturned, calls } = work();
  assert.equal(listed.status, 200);
  const { items: page, total } = SessionPageSchema.parse(await listed.json());
  assert.equal(total, ordered.length);
  assert.deepEqual(
    { rowsReturned, calls },
    { rowsReturned: 52, calls: {} },
    "the page returns one row per candidate and one count row without reading stored objects",
  );
  assert.deepEqual(
    page.map(({ sessionId }) => sessionId),
    ordered.slice(0, 50),
  );
  assert.deepEqual(
    page.map(({ sessionId, lastTurnImage, prebuildLayer, tags }) => ({
      sessionId,
      lastTurnImage,
      prebuildLayer,
      tags,
    })),
    ordered.slice(0, 50).map((sessionId) => ({ sessionId, ...expected.get(sessionId), tags: ["crew:copied"] })),
  );
  for (const session of page)
    assert.deepEqual(session, SessionSummarySchema.parse(await read(`/v1/sessions/${session.sessionId}`)));
});
