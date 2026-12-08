import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ChannelProtocol } from "@tumpel/schemas";
import { z } from "zod";
import { MAX_PACKS_PER_MANIFEST } from "../../src/snapshot-manifests.ts";
import {
  CHUNK_BYTES,
  type Placement,
  type SnapshotRequestSchema,
  sha256,
  snapshotAsked,
  TENANT_ID,
} from "./harness/snapshot-chunks.ts";
import { type Host, UNMETERED, World } from "./harness/world.ts";

const BUDGET_MS = 30;
const MINUTE_MS = 60_000;

const SnapshotsSchema = z.object({ snapshots: z.array(z.object({ outcome: z.object({ state: z.string() }) })) });
const OfferSchema = z.object({
  turnId: z.string(),
  sessionId: z.string(),
  boxId: z.string(),
  snapshots: z.array(z.object({ storageKey: z.string() })),
});
const RestoreDownloadsSchema = z.object({
  reply: z.object({ type: z.literal("RestoreDownloads"), packs: z.array(z.object({ packDigest: z.string() })) }),
});

type Request = z.infer<typeof SnapshotRequestSchema>;

const packKey = (packDigest: string): string => `${TENANT_ID}/packs/${packDigest}`;

let roots = 0;

const snapshotPacks = (
  request: Request,
  written: string[],
  reused: string[],
): { message: Record<string, unknown>; manifest: string; root: Placement } => {
  roots += 1;
  const manifest = `${" ".repeat(roots)}${JSON.stringify({ entries: [] })}`;
  const digest = sha256(manifest);
  const root = { digest, packDigest: digest, offset: 0, length: manifest.length };
  const chunks = written.map((packDigest) => ({
    digest: sha256(`chunk of ${packDigest}`),
    packDigest,
    offset: 0,
    length: CHUNK_BYTES,
  }));
  const message = {
    type: "SnapshotPacks",
    snapshotId: request.snapshotId,
    part: 1,
    packs: [
      ...written.map((packDigest) => ({ packDigest, sizeBytes: CHUNK_BYTES })),
      { packDigest: digest, sizeBytes: manifest.length },
    ],
    chunks: [...chunks, root],
    reusedPackDigests: reused,
  };
  return { message, manifest, root };
};

const answers = async (
  world: World,
  host: Host,
  request: Request,
  written: string[],
  reused: string[],
  uploads = true,
): Promise<void> => {
  const { message, manifest, root } = snapshotPacks(request, written, reused);
  await host.says(message as never);
  if (uploads) for (const packDigest of written) await world.store.put(packKey(packDigest), "pack");
  await world.store.put(packKey(root.packDigest), manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));
  await host.says({
    type: "SnapshotDone",
    snapshotId: request.snapshotId,
    uploadedBytes: written.length * CHUNK_BYTES,
    chunkCount: written.length + 1,
  });
};

const startsStored = async (
  world: World,
  host: Host,
  name: string,
  written: string[],
  reused: string[] = [],
): Promise<{ sessionId: string; storageKey: string }> => {
  const session = await world.startSession({ prompt: `build ${name}`, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const request = snapshotAsked(host, session.sessionId);
  await answers(world, host, request, written, reused);
  return { sessionId: session.sessionId, storageKey: request.storageKey };
};

const STORE_OPERATIONS = ["get", "head", "put", "delete", "list"] as const;

const tracksWork = (t: TestContext, world: World): (() => { calls: Record<string, number>; rows: number }) => {
  const store = STORE_OPERATIONS.map((operation) => [operation, t.mock.method(world.store, operation)] as const);
  const exec = t.mock.method(world.tenantSql(), "exec");
  return () => {
    const work = {
      calls: Object.fromEntries(
        store.flatMap(([operation, spy]) => (spy.mock.callCount() === 0 ? [] : [[operation, spy.mock.callCount()]])),
      ),
      rows: exec.mock.calls.reduce((rows, call) => rows + (call.result?.toArray().length ?? 0), 0),
    };
    t.mock.restoreAll();
    return work;
  };
};

const states = async (world: World, sessionId: string): Promise<string[]> =>
  SnapshotsSchema.parse(await world.call("listSnapshots", { tenantId: TENANT_ID, sessionId })).snapshots.map(
    (snapshot) => snapshot.outcome.state,
  );

const cleanupSteps = async (world: World): Promise<number> => {
  let steps = 0;
  while (await world.alarmStep()) steps += 1;
  return steps;
};

const releasesBoxes = async (host: Host): Promise<void> => {
  while (host.received("BoxTeardown").length > 0) {
    const teardown = z.object({ sessionId: z.string(), boxId: z.string() }).parse(host.take("BoxTeardown"));
    await host.says({ type: "BoxGone", sessionId: teardown.sessionId, boxId: teardown.boxId });
  }
};

test("a SnapshotPacks part and a SnapshotDone each make store calls for their own packs alone and read fewer rows than the tenant holds snapshots, on a restarted tenant of 1400 snapshots and 40000 packs", {
  timeout: 600_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const live = await startsStored(world, host, "the live tree", [sha256("live pack")]);
  const sql = world.tenantSql();
  for (let at = 0; at < 1400; at++) {
    const storageKey = `${TENANT_ID}/snapshots/seeded-${at}`;
    sql.exec(
      "INSERT INTO snapshots (snapshot_id, session_id, box_id, turn_id, snapshot_seq, storage_key, size_bytes, created_at, updated_at) SELECT ?, session_id, box_id, turn_id, ?, ?, size_bytes, created_at, updated_at FROM snapshots WHERE storage_key = ?",
      `seeded-${at}`,
      at + 100,
      storageKey,
      live.storageKey,
    );
    const packs = Array.from({ length: 29 }, (_, pack) => sha256(`seeded ${at} pack ${pack}`));
    await world.store.put(`${storageKey}.packs`, JSON.stringify(packs));
  }
  const session = await world.startSession({ prompt: "build the measured tree", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const request = snapshotAsked(host, session.sessionId);
  const written = Array.from({ length: 30 }, (_, pack) => sha256(`measured pack ${pack}`));
  const { message, manifest, root } = snapshotPacks(request, written, [sha256("seeded 0 pack 0")]);

  await world.restartTenant();
  const packsWork = tracksWork(t, world);
  const packsResult = await world.call("hostMessage", { tenantId: TENANT_ID, hostId: host.hostId, message });
  const packs = packsWork();
  const uploads = z
    .object({
      reply: z.object({
        type: z.literal("SnapshotPackUploads"),
        snapshotId: z.string(),
        part: z.number(),
        uploads: z.array(z.object({ packDigest: z.string() })),
      }),
    })
    .parse(packsResult).reply;
  assert.deepEqual(
    { snapshotId: uploads.snapshotId, part: uploads.part, packs: uploads.uploads.map(({ packDigest }) => packDigest) },
    {
      snapshotId: request.snapshotId,
      part: 1,
      packs: z
        .array(z.object({ packDigest: z.string() }))
        .parse(message.packs)
        .map(({ packDigest }) => packDigest),
    },
  );
  for (const packDigest of written) await world.store.put(packKey(packDigest), "pack");
  await world.store.put(packKey(sha256("seeded 0 pack 0")), "pack");
  await world.store.put(packKey(root.packDigest), manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));
  await world.restartTenant();
  const doneWork = tracksWork(t, world);
  const doneResult = await world.call("hostMessage", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    message: { type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: 31 },
  });
  const done = doneWork();

  assert.deepEqual(doneResult, { reply: null }, "the SnapshotDone is stored");
  assert.deepEqual(await states(world, session.sessionId), ["Stored"]);
  assert.deepEqual(
    packs.calls,
    { list: 1, put: 1, head: 1 },
    "the part lists its draft, writes it and HEADs its reused pack",
  );
  assert.deepEqual(
    done.calls,
    { get: 2, list: 2, head: 32, put: 1 },
    "the commit reads the root and its draft part, and HEADs the 30 written packs, the root and the reused pack the part did not find",
  );
  assert.ok(packs.rows < 1400, `the part read ${packs.rows} rows`);
  assert.ok(done.rows < 1400, `the commit read ${done.rows} rows`);
});

test("a SnapshotDone naming 3000 reused packs and 30 written ones HEADs only the written packs and the root, on a restarted tenant", {
  timeout: 600_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.holdsAgentCredentials();
  const reused = Array.from({ length: 3000 }, (_, pack) => sha256(`reused pack ${pack}`));
  const session = await world.startSession({ prompt: "build the wide tree", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  const first = snapshotAsked(host, session.sessionId);
  for (let part = 0; part < reused.length / 500; part++) {
    const packs = reused.slice(part * 500, (part + 1) * 500);
    await host.says({
      type: "SnapshotPacks",
      snapshotId: first.snapshotId,
      part: part + 1,
      packs: packs.map((packDigest) => ({ packDigest, sizeBytes: CHUNK_BYTES })),
      chunks: packs.map((packDigest) => ({
        digest: sha256(`chunk of ${packDigest}`),
        packDigest,
        offset: 0,
        length: CHUNK_BYTES,
      })),
      reusedPackDigests: [],
    });
    for (const packDigest of packs) await world.store.put(packKey(packDigest), "pack");
  }
  const base = snapshotPacks(first, [], []);
  await host.says({ ...base.message, part: 7 } as never);
  await world.store.put(packKey(base.root.packDigest), base.manifest);
  await world.store.put(first.storageKey, JSON.stringify({ manifest: [base.root] }));
  await host.says({ type: "SnapshotDone", snapshotId: first.snapshotId, uploadedBytes: 0, chunkCount: 3001 });
  assert.deepEqual(await states(world, session.sessionId), ["Stored"]);

  await world.sendTurn(session.sessionId, "change thirty files");
  const next = host.takeOffer();
  await host.claims(next);
  await host.completes(next);
  const request = snapshotAsked(host, session.sessionId);
  for (let part = 0; part < reused.length / 500; part++) {
    await host.says({
      type: "SnapshotPacks",
      snapshotId: request.snapshotId,
      part: part + 1,
      packs: [],
      chunks: [],
      reusedPackDigests: reused.slice(part * 500, (part + 1) * 500),
    });
  }
  const written = Array.from({ length: 30 }, (_, pack) => sha256(`written pack ${pack}`));
  const last = snapshotPacks(request, written, []);
  await host.says({ ...last.message, part: 7 } as never);
  for (const packDigest of written) await world.store.put(packKey(packDigest), "pack");
  await world.store.put(packKey(last.root.packDigest), last.manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [last.root] }));
  await world.restartTenant();
  const doneWork = tracksWork(t, world);
  const doneResult = await world.call("hostMessage", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    message: { type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: 3031 },
  });
  const done = doneWork();

  assert.deepEqual(doneResult, { reply: null }, "the SnapshotDone is stored");
  assert.deepEqual(await states(world, session.sessionId), ["Stored"]);
  assert.deepEqual(
    done.calls,
    { get: 8, list: 3, head: 31, put: 1, delete: 1 },
    "the commit reads the root and its 7 draft parts, and HEADs only the 30 written packs and the root",
  );
});

const PACKS_PER_PART = 500;
const PART_FIXED_CALLS = 3;
const COMMIT_FIXED_CALLS = 4;
const WRITTEN_AT_BOUND = 4_106;

const writtenParts = (request: Request, packs: string[]) =>
  Array.from({ length: Math.ceil(packs.length / PACKS_PER_PART) }, (_, part) => {
    const slice = packs.slice(part * PACKS_PER_PART, (part + 1) * PACKS_PER_PART);
    return {
      type: "SnapshotPacks",
      snapshotId: request.snapshotId,
      part: part + 1,
      packs: slice.map((packDigest) => ({ packDigest, sizeBytes: CHUNK_BYTES })),
      chunks: slice.map((packDigest) => ({
        digest: sha256(`chunk of ${packDigest}`),
        packDigest,
        offset: 0,
        length: CHUNK_BYTES,
      })),
      reusedPackDigests: [],
    };
  });

for (const reusing of [true, false]) {
  test(`a snapshot of ${reusing ? `${MAX_PACKS_PER_MANIFEST} reused packs` : `${WRITTEN_AT_BOUND + 1} written packs, at the bound,`} proves each in its parts and commit, each within its store calls on a restarted tenant`, {
    timeout: 900_000,
  }, async (t) => {
    const world = await World.open({ limits: UNMETERED });
    t.after(() => world.close());
    const host = await world.hostOnline("host-1");
    const packs = Array.from({ length: reusing ? MAX_PACKS_PER_MANIFEST - 1 : WRITTEN_AT_BOUND }, (_, pack) =>
      sha256(`wide pack ${pack}`),
    );
    for (const packDigest of packs) await world.store.put(packKey(packDigest), "pack");
    let storeCalls = 0;
    for (const operation of ["get", "head", "put", "delete", "list"] as const) {
      const original = world.store[operation].bind(world.store) as (...args: unknown[]) => unknown;
      Object.assign(world.store, {
        [operation]: (...args: unknown[]) => {
          storeCalls += 1;
          return original(...args);
        },
      });
    }
    const counted = (): number => storeCalls;

    const commits: number[] = [];
    for (let round = 0; round < 3; round++) {
      const session = await world.startSession({ prompt: `build the widest tree ${round}`, tags: [] });
      const offer = host.takeOffer();
      await host.claims(offer);
      await host.completes(offer);
      const request = snapshotAsked(host, session.sessionId);
      const last = snapshotPacks(request, [], []);
      await world.store.put(packKey(last.root.packDigest), last.manifest);
      await world.store.put(request.storageKey, JSON.stringify({ manifest: [last.root] }));
      const messages = reusing
        ? Array.from({ length: Math.ceil(packs.length / PACKS_PER_PART) }, (_, part) =>
            reusingPart(request, part + 1, packs.slice(part * PACKS_PER_PART, (part + 1) * PACKS_PER_PART)),
          )
        : writtenParts(request, packs);
      messages.push({ ...last.message, part: messages.length + 1 } as never);
      messages.push({
        type: "SnapshotDone",
        snapshotId: request.snapshotId,
        uploadedBytes: 0,
        chunkCount: packs.length + 1,
      } as never);

      await world.restartTenant();
      const spent: number[] = [];
      for (const [at, message] of messages.entries()) {
        const before = counted();
        if (at === messages.length - 1) await world.restartTenant();
        const { ms } = await world.computeMs("hostMessage", { tenantId: TENANT_ID, hostId: host.hostId, message });
        if (at === messages.length - 1) commits.push(ms);
        spent.push(counted() - before);
      }

      console.log(
        `${reusing ? "reused" : "written"}: store calls per step ${spent.join(", ")}, commit ${commits.at(-1)?.toFixed(2)} ms after a restart`,
      );
      assert.deepEqual(await states(world, session.sessionId), ["Stored"]);
      const allowed = messages.map((message, at) =>
        at === messages.length - 1
          ? reusing
            ? 5 + messages.length - 1
            : packs.length + 1 + COMMIT_FIXED_CALLS + messages.length - 1
          : z.object({ reusedPackDigests: z.array(z.string()) }).parse(message).reusedPackDigests.length +
            PART_FIXED_CALLS,
      );
      const over = spent.flatMap((calls, at) =>
        calls > (allowed[at] ?? 0) ? [`step ${at + 1}: ${calls} store calls, above ${allowed[at]}`] : [],
      );
      assert.deepEqual(over, [], "steps over their store calls");
    }
    const commitMs = Math.min(...commits);
    assert.ok(commitMs <= BUDGET_MS, `the SnapshotDone took ${commitMs.toFixed(2)} ms`);
  });
}

test("a snapshot of one written pack more than the bound is refused at its commit with no HEAD", {
  timeout: 600_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const request = await asked(world, host, "the tree past the bound");
  const packs = Array.from({ length: WRITTEN_AT_BOUND + 1 }, (_, pack) => sha256(`past pack ${pack}`));
  const messages = writtenParts(request, packs);
  for (const message of messages) await host.says(message as never);
  const last = snapshotPacks(request, [], []);
  await host.says({ ...last.message, part: messages.length + 1 } as never);
  await world.store.put(packKey(last.root.packDigest), last.manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [last.root] }));
  const heads = t.mock.method(world.store, "head");
  await world.call("hostMessage", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    message: { type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: packs.length + 1 },
  });

  assert.equal(heads.mock.callCount(), 0, "the commit HEADs no pack");
  const listed = z
    .object({ snapshots: z.array(z.object({ outcome: z.object({ state: z.string(), detail: z.string() }) })) })
    .parse(await world.call("listSnapshots", { tenantId: TENANT_ID, sessionId: request.sessionId }));
  assert.deepEqual(
    listed.snapshots.map(({ outcome }) => outcome),
    [
      {
        state: "Failed",
        detail: `host host-1 named 4108 unproven packs in 10 SnapshotPacks parts of snapshot ${request.snapshotId}, more than the 4107 a host can write, so the session keeps its previous snapshot`,
      },
    ],
  );
});

const reusingPart = (request: Request, part: number, reused: string[]) => ({
  type: "SnapshotPacks",
  snapshotId: request.snapshotId,
  part,
  packs: [],
  chunks: [],
  reusedPackDigests: reused,
});

const asked = async (world: World, host: Host, name: string): Promise<Request> => {
  const session = await world.startSession({ prompt: `build ${name}`, tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  return snapshotAsked(host, session.sessionId);
};

test(`the last part of a ${MAX_PACKS_PER_MANIFEST - 1}-pack snapshot writes only its own key, within 2 ms of part 2's CPU on a restarted tenant`, {
  timeout: 600_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const packs = Array.from({ length: MAX_PACKS_PER_MANIFEST - 1 }, (_, pack) => sha256(`wide pack ${pack}`));
  for (const packDigest of packs) await world.store.put(packKey(packDigest), "pack");
  const first = packs.length % PACKS_PER_PART;
  const slices = [packs.slice(0, first)];
  for (let at = first; at < packs.length; at += PACKS_PER_PART) slices.push(packs.slice(at, at + PACKS_PER_PART));

  const seconds: number[] = [];
  const lasts: number[] = [];
  for (let round = 0; round < 3; round++) {
    const request = await asked(world, host, `the widest tree ${round}`);
    const part = (number: number) =>
      world.computeMs("hostMessage", {
        tenantId: TENANT_ID,
        hostId: host.hostId,
        message: reusingPart(request, number, slices[number - 1] ?? []),
      });
    await part(1);
    await world.restartTenant();
    seconds.push((await part(2)).ms);
    for (let number = 3; number < slices.length; number++) await part(number);
    await world.restartTenant();
    const puts = t.mock.method(world.store, "put");
    lasts.push((await part(slices.length)).ms);
    t.mock.restoreAll();
    assert.deepEqual(
      [...new Set(puts.mock.calls.map((call) => call.arguments[0]))],
      [`${request.storageKey}.draft/${String(slices.length).padStart(5, "0")}`],
    );
  }
  const second = Math.min(...seconds);
  const last = Math.min(...lasts);

  console.log(`part 2 ${second.toFixed(2)} ms, part ${slices.length} ${last.toFixed(2)} ms after a restart`);
  assert.ok(last <= second + 2, `part ${slices.length} took ${last.toFixed(2)} ms, part 2 ${second.toFixed(2)} ms`);
});

test("part 400 and the commit of a 400-part snapshot each stay within the budget on a restarted tenant", {
  timeout: 600_000,
}, async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const request = await asked(world, host, "the tree of many parts");
  const reused = Array.from({ length: 399 }, (_, part) =>
    Array.from({ length: 10 }, (_, pack) => sha256(`many parts pack ${part}/${pack}`)),
  );
  for (const packDigest of reused.flat()) await world.store.put(packKey(packDigest), "pack");
  for (const [at, packs] of reused.entries()) await host.says(reusingPart(request, at + 1, packs) as never);
  const { message, manifest, root } = snapshotPacks(request, [], []);
  await world.store.put(packKey(root.packDigest), manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));

  await world.restartTenant();
  const part = await world.computeMs("hostMessage", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    message: { ...message, part: 400 },
  });
  await world.restartTenant();
  const done = await world.computeMs("hostMessage", {
    tenantId: TENANT_ID,
    hostId: host.hostId,
    message: { type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: 3991 },
  });

  console.log(`part 400 ${part.ms.toFixed(2)} ms, SnapshotDone of 400 parts ${done.ms.toFixed(2)} ms after a restart`);
  assert.deepEqual(done.result, { reply: null }, "the SnapshotDone is stored");
  assert.deepEqual(await states(world, request.sessionId), ["Stored"]);
  assert.ok(part.ms <= BUDGET_MS, `part 400 took ${part.ms.toFixed(2)} ms`);
  assert.ok(done.ms <= BUDGET_MS, `the SnapshotDone took ${done.ms.toFixed(2)} ms`);
});

test("parts 1 to 5, then parts 1 to 3 and the commit store a snapshot naming only the second attempt's packs", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const request = await asked(world, host, "the restarted tree");
  const attempt = (name: string, count: number) =>
    Array.from({ length: count }, (_, part) => [sha256(`${name} pack ${part}`)]);
  const earlier = attempt("earlier", 5);
  const later = attempt("later", 3);
  for (const packDigest of [...earlier, ...later].flat()) await world.store.put(packKey(packDigest), "pack");
  for (const [at, reused] of earlier.entries()) await host.says(reusingPart(request, at + 1, reused) as never);
  for (const [at, reused] of later.slice(0, 2).entries()) {
    await host.says(reusingPart(request, at + 1, reused) as never);
  }
  const { message, manifest, root } = snapshotPacks(request, [], later[2] ?? []);
  await host.says({ ...message, part: 3 } as never);
  await world.store.put(packKey(root.packDigest), manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));
  await host.says({ type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: 1 });

  assert.deepEqual(await states(world, request.sessionId), ["Stored"]);
  assert.deepEqual(
    z
      .array(z.string())
      .parse(JSON.parse((await (await world.store.get(`${request.storageKey}.packs`))?.text()) ?? ""))
      .sort(),
    [...later.flat(), root.packDigest].sort(),
  );
});

test("after parts 1, 2 and 3, a part 2 and a part 5 are refused, and a part 3 again and a part 4 pass", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const request = await asked(world, host, "the ordered tree");
  const reply = async (part: number) =>
    z.object({ reply: z.object({ type: z.string() }) }).parse(
      await world.call("hostMessage", {
        tenantId: TENANT_ID,
        hostId: host.hostId,
        message: reusingPart(request, part, [sha256(`ordered pack ${part}`)]),
      }),
    ).reply.type;
  for (const part of [1, 2, 3]) assert.equal(await reply(part), "SnapshotPackUploads");

  assert.equal(await reply(2), "Refused");
  assert.equal(await reply(5), "Refused");
  assert.equal(await reply(3), "SnapshotPackUploads");
  assert.equal(await reply(4), "SnapshotPackUploads");
});

test("a pack shared with another session survives a reset between a store and its collection, the next store and a cleanup run", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.holdsAgentCredentials();
  const shared = sha256("shared pack");
  await startsStored(world, host, "the other tree", [shared]);
  const session = await startsStored(world, host, "the sharing tree", [], [shared]);

  await world.sendTurn(session.sessionId, "change one file");
  const second = host.takeOffer();
  await host.claims(second);
  await host.completes(second);
  const collected = snapshotAsked(host, session.sessionId);
  world.store.failure = { operation: "delete", prefix: session.storageKey, error: new Error("the tenant reset") };
  await answers(world, host, collected, [sha256("second pack")], []).catch(() => undefined);
  world.store.failure = null;
  await world.restartTenant();

  await world.sendTurn(session.sessionId, "change another file");
  const third = host.takeOffer();
  await host.claims(third);
  await host.completes(third);
  await answers(world, host, snapshotAsked(host, session.sessionId), [sha256("third pack")], []);
  await world.tick(61 * MINUTE_MS);
  await world.tick(10 * MINUTE_MS);
  assert.ok((await cleanupSteps(world)) > 0, "the collection starts a cleanup run");

  assert.equal(await world.store.head(session.storageKey), null, "the third store collects the first snapshot");
  assert.notEqual(await world.store.head(packKey(shared)), null, "the other session's pack stays");
});

test("a part stored as packs and reused keeps its packs through a cleanup run, and its commit HEADs every one of them", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const archivedPack = sha256("archived pack");
  const archived = await startsStored(world, host, "the archived tree", [archivedPack]);
  const request = await asked(world, host, "the tree drafted before unproven");
  const reused = [sha256("drafted pack 0"), sha256("drafted pack 1")];
  for (const packDigest of reused) await world.store.put(packKey(packDigest), "pack");
  const { manifest, root } = snapshotPacks(request, [], []);
  await world.store.put(packKey(root.packDigest), manifest);
  await world.store.put(request.storageKey, JSON.stringify({ manifest: [root] }));
  await world.store.put(
    `${request.storageKey}.draft/00001`,
    JSON.stringify({ packs: [...reused, root.packDigest], reused }),
  );
  await world.tick(61 * MINUTE_MS);
  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: archived.sessionId, now: Date.now() });
  await world.tick(10 * MINUTE_MS);
  assert.ok((await cleanupSteps(world)) > 0, "the archive starts a cleanup run");

  assert.equal(await world.store.head(packKey(archivedPack)), null, "the archived session's pack goes");
  for (const packDigest of [...reused, root.packDigest]) {
    assert.notEqual(await world.store.head(packKey(packDigest)), null, `drafted pack ${packDigest} stays`);
  }
  const heads = t.mock.method(world.store, "head");
  await host.says({ type: "SnapshotDone", snapshotId: request.snapshotId, uploadedBytes: 0, chunkCount: 1 });

  assert.deepEqual(await states(world, request.sessionId), ["Stored"]);
  assert.deepEqual(
    heads.mock.calls.map((call) => call.arguments[0]).sort(),
    [...reused, root.packDigest].map(packKey).sort(),
  );
});

test("a SnapshotDone whose presigned pack object storage lacks is refused, never stored", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const session = await world.startSession({ prompt: "build the unsent tree", tags: [] });
  const offer = host.takeOffer();
  await host.claims(offer);
  await host.completes(offer);
  await answers(world, host, snapshotAsked(host, session.sessionId), [sha256("unsent pack")], [], false);

  assert.deepEqual(await states(world, session.sessionId), ["Failed"]);
});

test("a snapshot reusing its previous snapshot's pack that object storage lost is not stored, and the next turn restores the previous snapshot", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.online(world.owner, "host-1", { protocolVersion: ChannelProtocol.Version });
  await world.holdsAgentCredentials();
  const lost = sha256("lost pack");
  const first = await startsStored(world, host, "the first tree", [lost]);
  await world.store.delete(packKey(lost));

  await world.sendTurn(first.sessionId, "change one file");
  const next = host.takeOffer();
  await host.claims(next);
  await host.completes(next);
  const second = snapshotAsked(host, first.sessionId);
  await answers(world, host, second, [], [lost]);
  await world.settle();

  assert.deepEqual(host.received("SnapshotNotStored"), [
    { type: "SnapshotNotStored", snapshotId: second.snapshotId, reason: "PackMissing" },
  ]);
  await releasesBoxes(host);
  await world.sendTurn(first.sessionId, "restore me");
  const restoring = OfferSchema.parse(host.take("TurnOffer"));
  assert.deepEqual(
    restoring.snapshots.map((snapshot) => snapshot.storageKey),
    [first.storageKey],
  );
  const root = z
    .object({
      manifest: z.array(
        z.object({ digest: z.string(), packDigest: z.string(), offset: z.number(), length: z.number() }),
      ),
    })
    .parse(await (await world.store.get(first.storageKey))?.json()).manifest;
  const downloads = RestoreDownloadsSchema.parse(
    await host.says({ type: "RestoreChunks", turnId: restoring.turnId, part: 1, chunks: root }),
  );
  assert.deepEqual(
    downloads.reply.packs.map((pack) => pack.packDigest),
    root.map((placement) => placement.packDigest),
  );
});

test("with two open requests, the first store keeps the previous snapshot until the second reuses its pack, stores and restores", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  await world.holdsAgentCredentials();
  const kept = sha256("kept pack");
  const other = await startsStored(world, host, "the other tree", [sha256("other pack")]);
  const session = await startsStored(world, host, "the previous tree", [kept]);
  await world.tick(61 * MINUTE_MS);

  await world.sendTurn(session.sessionId, "fail once");
  const failing = host.takeOffer();
  await host.claims(failing);
  await host.says({
    type: "TurnFailed",
    turnId: failing.turnId,
    reason: "HarnessReportedError",
    detail: "the harness reported an error",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const first = snapshotAsked(host, session.sessionId);
  await world.sendTurn(session.sessionId, "change one file");
  const next = host.takeOffer();
  await host.claims(next);
  await host.completes(next);
  const second = snapshotAsked(host, session.sessionId);

  await answers(world, host, first, [sha256("first pack")], []);
  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: other.sessionId, now: Date.now() });
  await world.tick(10 * MINUTE_MS);
  assert.ok((await cleanupSteps(world)) > 0, "the archive starts a cleanup run");
  assert.notEqual(await world.store.head(packKey(kept)), null, "the previous snapshot's pack stays");
  await answers(world, host, second, [], [kept]);

  assert.notEqual(await world.store.head(packKey(kept)), null, "the reused pack is in object storage");
  await releasesBoxes(host);
  await world.sendTurn(session.sessionId, "restore me");
  const restoring = OfferSchema.parse(host.take("TurnOffer"));
  assert.deepEqual(
    restoring.snapshots.map((snapshot) => snapshot.storageKey),
    [second.storageKey],
  );
  const downloads = RestoreDownloadsSchema.parse(
    await host.says({
      type: "RestoreChunks",
      turnId: restoring.turnId,
      part: 1,
      chunks: [{ digest: sha256(`chunk of ${kept}`), packDigest: kept, offset: 0, length: CHUNK_BYTES }],
    }),
  );
  assert.deepEqual(
    downloads.reply.packs.map((pack) => pack.packDigest),
    [kept],
  );
});

const prebuildLayer = async (world: World, host: Host): Promise<{ storageKey: string; pack: string }> => {
  await world.startPrebuild();
  const build = host.takeOffer();
  await host.claims(build);
  await host.completes(build);
  const request = snapshotAsked(host, build.sessionId);
  const pack = sha256("layer pack");
  await answers(world, host, request, [pack], []);
  await releasesBoxes(host);
  await world.holdsAgentCredentials();
  return { storageKey: request.storageKey, pack };
};

const prebuildSessionId = (world: World): string =>
  z
    .object({ session_id: z.string() })
    .parse(world.tenantSql().exec("SELECT session_id FROM prebuild_sessions").toArray()[0]).session_id;

const consumerFailsSnapshot = async (world: World, host: Host): Promise<{ sessionId: string; boxId: string }> => {
  const session = await world.startSession({ prompt: "start from the prebuild", tags: [] });
  const offer = OfferSchema.parse(host.take("TurnOffer"));
  await host.claims(offer as never);
  await host.says({
    type: "TurnFailed",
    turnId: offer.turnId,
    reason: "HarnessReportedError",
    detail: "the harness reported an error",
    failedAt: new Date(Date.now()).toISOString(),
  });
  const request = snapshotAsked(host, session.sessionId);
  await host.says({
    type: "SnapshotFailed",
    snapshotId: request.snapshotId,
    reason: "UploadRejected",
    detail: "object storage refused the upload",
    failedAt: new Date(Date.now()).toISOString(),
  });
  return { sessionId: session.sessionId, boxId: offer.boxId };
};

test("a prebuild stays while a consumer has an open snapshot request and no snapshot", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const layer = await prebuildLayer(world, host);
  const session = await world.startSession({ prompt: "start from the prebuild", tags: [] });
  const offer = OfferSchema.parse(host.take("TurnOffer"));
  await host.claims(offer as never);
  await host.completes(offer as never);
  snapshotAsked(host, session.sessionId);
  await world.restartTenant();

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: prebuildSessionId(world), now: Date.now() });
  assert.notEqual(await world.store.head(layer.storageKey), null, "the layer stays for the open request");
  assert.notEqual(await world.store.head(packKey(layer.pack)), null);
});

test("a prebuild stays while a consumer is idle, holding its box, with no snapshot", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const layer = await prebuildLayer(world, host);
  const consumer = await consumerFailsSnapshot(world, host);
  assert.equal((await world.session(consumer.sessionId)).state, "Idle");
  await world.restartTenant();

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: prebuildSessionId(world), now: Date.now() });
  assert.notEqual(await world.store.head(layer.storageKey), null, "the layer stays for the idle box");
});

test("a prebuild goes once its only consumer without a snapshot has lost its box", async (t) => {
  const world = await World.open({ limits: UNMETERED });
  t.after(() => world.close());
  const host = await world.hostOnline("host-1");
  const layer = await prebuildLayer(world, host);
  const consumer = await consumerFailsSnapshot(world, host);
  await host.says({ type: "BoxGone", sessionId: consumer.sessionId, boxId: consumer.boxId });
  assert.equal((await world.session(consumer.sessionId)).state, "Stopped");
  await world.restartTenant();

  await world.call("archiveSession", { tenantId: TENANT_ID, sessionId: prebuildSessionId(world), now: Date.now() });
  assert.equal(await world.store.head(layer.storageKey), null, "the layer goes with no box left to restore into");
});
