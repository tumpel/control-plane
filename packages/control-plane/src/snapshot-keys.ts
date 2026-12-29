import type { R2Bucket, R2Object } from "@cloudflare/workers-types/index.ts";

export const STORE_DELETE_BATCH = 1000;

export const LEGACY_SNAPSHOT_PATH = "/snapshots/";

export const LAYER_SNAPSHOT_PATH = "/layer/";

export const legacySnapshot = (storageKey: string): boolean => storageKey.includes(LEGACY_SNAPSHOT_PATH);

const PACKS_PATH = "/packs/";

export const packsPrefix = (tenantId: string): string => `${tenantId}${PACKS_PATH}`;

export const packsPrefixKey = (storageKey: string): boolean => storageKey.endsWith(PACKS_PATH);

export const packKey = (tenantId: string, packDigest: string): string => `${packsPrefix(tenantId)}${packDigest}`;

export const packListKey = (storageKey: string): string => `${storageKey}.packs`;

export const draftKey = (storageKey: string): string => `${storageKey}.draft`;

export const indexKey = (storageKey: string): string => `${storageKey}.idx`;

export const draftPartObjects = async (store: R2Bucket, storageKey: string): Promise<R2Object[]> => {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const listed = await store.list({ prefix: `${draftKey(storageKey)}/`, cursor });
    objects.push(...listed.objects);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  return objects;
};

export const deletePrefix = async (store: R2Bucket, prefix: string): Promise<void> => {
  for (;;) {
    const listed = await store.list({ prefix });
    if (listed.objects.length > 0) await store.delete(listed.objects.map((object) => object.key));
    if (!listed.truncated) return;
  }
};
