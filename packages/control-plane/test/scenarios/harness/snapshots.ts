import { createHash } from "node:crypto";
import { z } from "zod";
import { type Host, UNMETERED, World } from "./world.ts";

export const TENANT_ID = "tenant-scenario";
export const DIGESTS_PER_PART = 500;
export const CHUNK_BYTES = 65_536;

export type Placement = { digest: string; packDigest: string; offset: number; length: number };
export const SnapshotRequestSchema = z.object({
  snapshotId: z.string(),
  sessionId: z.string(),
  boxId: z.string(),
  turnId: z.string(),
  storageKey: z.string(),
  capture: z.string(),
});
export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export const tree = (count: number, name = "tree"): Placement[] =>
  Array.from({ length: count }, (_, at) => ({
    digest: sha256(`${name} chunk ${at}`),
    packDigest: sha256(`${name} pack ${Math.floor(at / DIGESTS_PER_PART)}`),
    offset: (at % DIGESTS_PER_PART) * CHUNK_BYTES,
    length: CHUNK_BYTES,
  }));

export const parts = (chunks: Placement[]): Placement[][] =>
  Array.from({ length: Math.ceil(chunks.length / DIGESTS_PER_PART) }, (_, at) =>
    chunks.slice(at * DIGESTS_PER_PART, (at + 1) * DIGESTS_PER_PART),
  );

export const snapshotAsked = (host: Host, sessionId: string): z.infer<typeof SnapshotRequestSchema> => {
  for (;;) {
    const request = SnapshotRequestSchema.parse(host.take("SnapshotRequest"));
    if (request.sessionId === sessionId) return request;
  }
};

export const failsSnapshot = async (host: Host, snapshotId: string): Promise<void> => {
  await host.says({
    type: "SnapshotFailed",
    snapshotId,
    reason: "UploadRejected",
    detail: "object storage refused the upload",
    failedAt: new Date(Date.now()).toISOString(),
  });
};

export const inWorld = async <T>(run: (world: World, host: Host) => Promise<T>): Promise<T> => {
  const world = await World.open({ limits: UNMETERED });
  try {
    return await run(world, await world.hostOnline("host-1"));
  } finally {
    await world.close();
  }
};

export const releasesBoxes = async (host: Host): Promise<void> => {
  while (host.received("BoxTeardown").length > 0) {
    const teardown = z.object({ sessionId: z.string(), boxId: z.string() }).parse(host.take("BoxTeardown"));
    await host.says({ type: "BoxGone", sessionId: teardown.sessionId, boxId: teardown.boxId });
  }
};

export const storageKeyOf = (world: World, sessionId: string): string =>
  z
    .object({ storage_key: z.string() })
    .parse(
      world
        .tenantSql()
        .exec("SELECT storage_key FROM snapshots WHERE session_id = ? ORDER BY snapshot_seq DESC LIMIT 1", sessionId)
        .one(),
    ).storage_key;

export const legacyKeyOf = (sessionId: string, name: string): string =>
  `${TENANT_ID}/${sessionId}/snapshots/00000001-${name}`;

export const storesLegacySnapshot = async (world: World, sessionId: string, chunks: Placement[]): Promise<string> => {
  const current = storageKeyOf(world, sessionId);
  const storageKey = legacyKeyOf(sessionId, sha256(current).slice(0, 12));
  await world.store.delete(current);
  await world.store.put(storageKey, JSON.stringify({ manifest: [] }));
  await world.store.put(`${storageKey}.packs`, JSON.stringify([...new Set(chunks.map((chunk) => chunk.packDigest))]));
  for (const packDigest of new Set(chunks.map((chunk) => chunk.packDigest))) {
    await world.store.put(`${TENANT_ID}/packs/${packDigest}`, "pack");
  }
  world.tenantSql().exec("UPDATE snapshots SET storage_key = ? WHERE storage_key = ?", storageKey, current);
  return storageKey;
};
