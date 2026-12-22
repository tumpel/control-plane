import { ne } from "drizzle-orm";
import { z } from "zod";
import { hosts, tenants } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import type { Env } from "./index";
import { PREBUILD_ARCHITECTURE } from "./prebuild-rules.ts";
import { pruneReleases, recordRelease } from "./release-prune";
import { CURRENT_RELEASE_KEY, type ReleaseManifest, readPublishedRelease } from "./releases";
import { tenantApi } from "./tenant-api.ts";

const ObjectEventSchema = z.object({ object: z.object({ key: z.string() }) });

const keyOf = (body: unknown): string => {
  const parsed = ObjectEventSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `a release bucket event carries no object key: ${JSON.stringify(body)}; check the event notification of the release bucket in the tumpel/infra repository`,
    );
  }
  return parsed.data.object.key;
};

const enrolledHosts = async (db: D1Database): Promise<string[]> => {
  const rows = await centralDb(db).select({ hostId: hosts.hostId }).from(hosts).where(ne(hosts.state, "Revoked"));
  return rows.map((row) => row.hostId);
};

const tellTenants = async (env: Env, manifest: ReleaseManifest, now: number): Promise<void> => {
  const baseImage = manifest.bases.find((base) => base.architecture === PREBUILD_ARCHITECTURE);
  if (baseImage === undefined) return;
  const rows = await centralDb(env.DB).select({ tenantId: tenants.tenantId }).from(tenants);
  for (const { tenantId } of rows) {
    await tenantApi(env.TENANT, tenantId).call("baseImageReleased", {
      tenantId,
      releaseVersion: manifest.releaseVersion,
      baseImage,
      now,
    });
  }
};

export const noticeRelease = async (env: Env, bodies: unknown[], now: number): Promise<void> => {
  if (!bodies.map(keyOf).includes(CURRENT_RELEASE_KEY)) return;
  const release = await readPublishedRelease(env.RELEASES);
  if (release.kind === "Unpublished") {
    throw new Error(`the release bucket announced ${CURRENT_RELEASE_KEY} and holds none; publish the release again`);
  }
  if (release.kind === "Unreadable") throw new Error(`${release.detail}; publish the release again`);
  const { releaseVersion } = release.manifest;
  await recordRelease(env.RELEASES, releaseVersion, release.stored);
  const hosts = await enrolledHosts(env.DB);
  await Promise.all(hosts.map((hostId) => env.HOST.get(env.HOST.idFromName(hostId)).releasePublished(releaseVersion)));
  await tellTenants(env, release.manifest, now);
  await pruneReleases(env.RELEASES, release.manifest, now);
};
