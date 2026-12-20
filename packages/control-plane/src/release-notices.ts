import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { hosts } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import type { Env } from "./index";
import { pruneReleases, recordRelease } from "./release-prune";
import { CURRENT_RELEASE_KEY, readPublishedRelease } from "./releases";
import { tenantApi } from "./tenant-api.ts";
import { PREBUILD_ARCHITECTURE } from "./tenant-sessions";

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

const prebuildTenants = async (db: D1Database): Promise<string[]> => {
  const rows = await centralDb(db)
    .selectDistinct({ tenantId: hosts.tenantId })
    .from(hosts)
    .where(and(ne(hosts.state, "Revoked"), eq(hosts.architecture, PREBUILD_ARCHITECTURE)));
  return rows.map((row) => row.tenantId);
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
  const hostIds = await enrolledHosts(env.DB);
  await Promise.all(
    hostIds.map((hostId) => env.HOST.get(env.HOST.idFromName(hostId)).releasePublished(releaseVersion)),
  );
  const base = release.manifest.bases.find((each) => each.architecture === PREBUILD_ARCHITECTURE);
  if (base !== undefined) {
    const tenantIds = await prebuildTenants(env.DB);
    await Promise.all(
      tenantIds.map((tenantId) =>
        tenantApi(env.TENANT, tenantId).call("baseImageReleased", {
          tenantId,
          releaseVersion,
          imageDigest: base.imageDigest,
          now,
        }),
      ),
    );
  }
  await pruneReleases(env.RELEASES, release.manifest, now);
};
