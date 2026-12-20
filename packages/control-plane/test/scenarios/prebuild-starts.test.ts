import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { CLAUDE_CODE_AMD64_RELEASE } from "../release-fixture.ts";
import { failsSnapshot, releasesBoxes, snapshotAsked } from "./harness/snapshots.ts";
import { type Host, type TurnOffer, UNMETERED, World } from "./harness/world.ts";

const REPOSITORY = "https://github.com/acme/app";

const PrebuildRowSchema = z.object({ prebuild_id: z.string(), repository: z.string(), state: z.string() });

const prebuildRows = (world: World) =>
  z
    .array(PrebuildRowSchema)
    .parse(
      world.tenantSql().exec("SELECT prebuild_id, repository, state FROM prebuilds ORDER BY created_at").toArray(),
    );

const prebuildSessionOf = (world: World, prebuildId: string): string =>
  z
    .object({ session_id: z.string() })
    .parse(world.tenantSql().exec("SELECT session_id FROM prebuild_sessions WHERE prebuild_id = ?", prebuildId).one())
    .session_id;

const offerFor = (host: Host, sessionId: string): TurnOffer => {
  for (;;) {
    const offer = host.takeOffer();
    if (offer.sessionId === sessionId) return offer;
  }
};

const claimsFirstBox = async (world: World, host: Host, prompt: string): Promise<TurnOffer> => {
  const { sessionId } = await world.startSession({ prompt, tags: [] });
  const offer = offerFor(host, sessionId);
  await host.claims(offer);
  return offer;
};

const HeldSchema = z.object({
  started: z.object({
    kind: z.literal("Held"),
    prebuild: z.object({ prebuildId: z.string(), startedBy: z.object({ kind: z.string(), sessionId: z.string() }) }),
  }),
});

test("a session that misses a prebuild starts one, and a second session of the same key starts none", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.readsRepository();

  const first = await claimsFirstBox(world, host, "first");
  const [started, ...others] = prebuildRows(world);
  assert.ok(started);
  assert.deepEqual(others, []);
  assert.deepEqual(
    { repository: started.repository, state: started.state },
    { repository: REPOSITORY, state: "Dispatched" },
  );

  await claimsFirstBox(world, host, "second");
  assert.equal(prebuildRows(world).length, 1);

  const held = HeldSchema.parse(await world.startPrebuild());
  assert.equal(held.started.prebuild.prebuildId, started.prebuild_id);
  assert.deepEqual(held.started.prebuild.startedBy, { kind: "SessionMiss", sessionId: first.sessionId });
});

test("a miss does not start a key whose prebuild failed again", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.readsRepository();

  await claimsFirstBox(world, host, "first");
  const [started] = prebuildRows(world);
  assert.ok(started);
  const buildSession = prebuildSessionOf(world, started.prebuild_id);
  const build = offerFor(host, buildSession);
  await host.claims(build);
  await host.completes(build);
  await failsSnapshot(host, snapshotAsked(host, buildSession).snapshotId);
  assert.equal(prebuildRows(world)[0]?.state, "Failed");

  await claimsFirstBox(world, host, "second");
  assert.deepEqual(
    prebuildRows(world).map(({ state }) => state),
    ["Failed"],
  );
});

test("a miss on a repository the token cannot read rewrites the session's absence and lets its turn run", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  const offer = await claimsFirstBox(world, host, "read the code");
  assert.deepEqual(prebuildRows(world), []);
  const absence = z
    .object({ reason: z.string(), detail: z.string() })
    .parse(
      world
        .tenantSql()
        .exec("SELECT reason, detail FROM session_layer_absences WHERE session_id = ?", offer.sessionId)
        .one(),
    );
  assert.equal(absence.reason, "NoPrebuild");
  assert.match(absence.detail, /Give the GitHub App installation or the persona's GITHUB_TOKEN read access/);
  assert.equal(
    world
      .tenantSql()
      .exec("SELECT 1 FROM events WHERE json_extract(payload, '$.event') = 'PrebuildStartRefused'")
      .toArray().length,
    0,
  );

  await host.completes(offer);
  assert.equal((await world.turn(offer.turnId)).state, "Completed");
});

const buildsLayer = async (world: World, host: Host, prebuildId: string): Promise<void> => {
  const buildSession = prebuildSessionOf(world, prebuildId);
  const build = offerFor(host, buildSession);
  await host.claims(build);
  await host.completes(build);
  await host.uploadsSnapshot(snapshotAsked(host, buildSession), `the layer of ${prebuildId}`);
  await releasesBoxes(host);
};

const releaseStarts = (world: World) =>
  world
    .tenantSql()
    .exec(
      "SELECT prebuilds.repository, release_version, superseded_prebuild_id FROM prebuild_release_starts JOIN prebuilds USING (prebuild_id)",
    )
    .toArray();

test("a base-image release rebuilds the used repository's prebuild once, and a release on the same base rebuilds none", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");

  await world.startPrebuild();
  const [used] = prebuildRows(world);
  assert.ok(used);
  await buildsLayer(world, host, used.prebuild_id);
  const session = await claimsFirstBox(world, host, "start from the prebuild");
  assert.deepEqual(
    world
      .tenantSql()
      .exec("SELECT prebuild_id FROM session_prebuild_layers WHERE session_id = ?", session.sessionId)
      .toArray(),
    [{ prebuild_id: used.prebuild_id }],
  );

  await world.startPrebuild("Stored", { owner: "prebuilt", name: "app" });
  const unused = prebuildRows(world).find(({ prebuild_id }) => prebuild_id !== used.prebuild_id);
  assert.ok(unused);
  await buildsLayer(world, host, unused.prebuild_id);

  const [base] = CLAUDE_CODE_AMD64_RELEASE.bases;
  assert.ok(base);
  const release = {
    ...CLAUDE_CODE_AMD64_RELEASE,
    releaseVersion: "0.3.0",
    bases: [{ ...base, imageDigest: "5".repeat(64) }],
  };
  await world.publishRelease(release);
  const rebuilt = [{ repository: REPOSITORY, release_version: "0.3.0", superseded_prebuild_id: used.prebuild_id }];
  assert.deepEqual(releaseStarts(world), rebuilt);
  assert.equal(prebuildRows(world).length, 3);

  await world.publishRelease(release);
  assert.deepEqual(releaseStarts(world), rebuilt);

  await world.publishRelease({ ...release, releaseVersion: "0.3.1" });
  assert.deepEqual(releaseStarts(world), rebuilt);
  assert.equal(prebuildRows(world).length, 3);
});
