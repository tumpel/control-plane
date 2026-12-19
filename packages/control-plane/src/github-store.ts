import type { D1Database } from "@cloudflare/workers-types/index.ts";
import { GitHubInstallationSchema } from "@tumpel/schemas";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { githubApps, githubInstallations, githubInstallers } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import { generateDataKey, seal, unseal } from "./envelope.ts";
import {
  type AppKey,
  type GitHubAppConversion,
  type GitHubInstallationRecord,
  importAppKey,
  type OAuthClient,
  pkcs8FromPem,
  type RecordedInstaller,
} from "./github.ts";
import type { KeyStore } from "./key-store.ts";

export type GitHubAccountType = z.infer<typeof GitHubInstallationSchema>["accountType"];

const StoredInstallationSchema = GitHubInstallationSchema.extend({
  accountType: GitHubInstallationSchema.shape.accountType.nullable(),
});

export type StoredInstallation = z.infer<typeof StoredInstallationSchema>;

export interface StoredApp {
  appId: number;
  slug: string;
  ownerLogin: string;
  htmlUrl: string;
  botUserId: number | null;
}

type AppRow = typeof githubApps.$inferSelect;

const RESEAL_APP =
  "SECRETS_KEK no longer opens the stored GitHub App; restore the key it was sealed with, or delete the row of github_apps in D1 and create the App again at /github/app/setup";

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

const APP_SLOT = 1;

const appRow = async (db: D1Database): Promise<AppRow | null> =>
  (await centralDb(db).select().from(githubApps).where(eq(githubApps.githubAppSlot, APP_SLOT)).get()) ?? null;

export const storedApp = async (db: D1Database): Promise<StoredApp | null> => {
  const row = await appRow(db);
  return row === null
    ? null
    : { appId: row.appId, slug: row.slug, ownerLogin: row.ownerLogin, htmlUrl: row.htmlUrl, botUserId: row.botUserId };
};

const unsealed = async (
  keyStore: KeyStore,
  row: AppRow,
  sealed: "clientSecretSealed" | "webhookSecretSealed" | "privateKeySealed",
  context: string,
): Promise<string> => unseal(await keyStore.unwrap(row.wrappedDataKey), row[sealed], context, RESEAL_APP);

export const appKey = async (db: D1Database, keyStore: KeyStore): Promise<AppKey | null> => {
  const row = await appRow(db);
  if (row === null) return null;
  const pkcs8 = await unsealed(keyStore, row, "privateKeySealed", "github-app/private_key");
  return { clientId: row.clientId, privateKey: await importAppKey(fromBase64(pkcs8)) };
};

export const oauthClient = async (db: D1Database, keyStore: KeyStore): Promise<OAuthClient | null> => {
  const row = await appRow(db);
  if (row === null) return null;
  return {
    clientId: row.clientId,
    clientSecret: await unsealed(keyStore, row, "clientSecretSealed", "github-app/client_secret"),
  };
};

export const webhookSecret = async (db: D1Database, keyStore: KeyStore): Promise<string | null> => {
  const row = await appRow(db);
  return row === null ? null : unsealed(keyStore, row, "webhookSecretSealed", "github-app/webhook_secret");
};

export type AppStored = { kind: "Stored"; app: StoredApp } | { kind: "Exists"; app: StoredApp };

export const storeApp = async (
  db: D1Database,
  keyStore: KeyStore,
  conversion: GitHubAppConversion,
  botUserId: number | null,
  now: number,
): Promise<AppStored> => {
  const pkcs8 = pkcs8FromPem(conversion.pem);
  await importAppKey(pkcs8);
  const dataKey = await generateDataKey();
  const result = await centralDb(db)
    .insert(githubApps)
    .values({
      githubAppSlot: APP_SLOT,
      appId: conversion.id,
      slug: conversion.slug,
      clientId: conversion.client_id,
      ownerLogin: conversion.owner.login,
      htmlUrl: conversion.html_url,
      botUserId,
      wrappedDataKey: await keyStore.wrap(dataKey),
      clientSecretSealed: await seal(dataKey, conversion.client_secret, "github-app/client_secret"),
      webhookSecretSealed: await seal(dataKey, conversion.webhook_secret, "github-app/webhook_secret"),
      privateKeySealed: await seal(dataKey, toBase64(pkcs8), "github-app/private_key"),
      createdAt: now,
    })
    .onConflictDoNothing({ target: githubApps.githubAppSlot })
    .run();
  const app = await storedApp(db);
  if (app === null) throw new Error("github_apps holds no App right after the insert; check the D1 migrations");
  return result.meta.changes === 1 ? { kind: "Stored", app } : { kind: "Exists", app };
};

export const storeBotUserId = async (db: D1Database, botUserId: number): Promise<void> => {
  await centralDb(db).update(githubApps).set({ botUserId }).where(eq(githubApps.githubAppSlot, APP_SLOT)).run();
};

const installationFields = {
  installationId: githubInstallations.installationId,
  tenantId: githubInstallations.tenantId,
  accountLogin: githubInstallations.accountLogin,
  accountType: githubInstallations.accountType,
  status: githubInstallations.status,
  createdAt: githubInstallations.createdAt,
  updatedAt: githubInstallations.updatedAt,
};

const sameLogin = (accountLogin: string): SQL =>
  sql`${githubInstallations.accountLogin} = ${accountLogin} COLLATE NOCASE`;

export const installationsOf = async (db: D1Database, tenantId: string): Promise<StoredInstallation[]> => {
  const rows = await centralDb(db)
    .select(installationFields)
    .from(githubInstallations)
    .where(eq(githubInstallations.tenantId, tenantId))
    .orderBy(githubInstallations.createdAt, githubInstallations.installationId);
  return rows.map((row) => StoredInstallationSchema.parse(row));
};

export const installationOn = async (
  db: D1Database,
  tenantId: string,
  accountLogin: string,
): Promise<StoredInstallation | null> => {
  const row = await centralDb(db)
    .select(installationFields)
    .from(githubInstallations)
    .where(and(eq(githubInstallations.tenantId, tenantId), sameLogin(accountLogin)))
    .get();
  return row === undefined ? null : StoredInstallationSchema.parse(row);
};

export type Linked = { kind: "Linked"; installation: StoredInstallation } | { kind: "OtherTenant" };

export const linkInstallation = async (
  db: D1Database,
  tenantId: string,
  record: GitHubInstallationRecord,
  now: number,
): Promise<Linked> => {
  const central = centralDb(db);
  await central
    .insert(githubInstallations)
    .values({
      installationId: record.id,
      tenantId,
      accountLogin: record.account.login,
      accountType: record.account.type,
      status: "Active",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: githubInstallations.installationId,
      set: {
        accountLogin: sql`excluded.account_login`,
        accountType: sql`excluded.account_type`,
        updatedAt: sql`excluded.updated_at`,
      },
      setWhere: sql`${githubInstallations.tenantId} = excluded.tenant_id`,
    })
    .run();
  const row = await central
    .select(installationFields)
    .from(githubInstallations)
    .where(eq(githubInstallations.installationId, record.id))
    .get();
  return row === undefined || row.tenantId !== tenantId
    ? { kind: "OtherTenant" }
    : { kind: "Linked", installation: StoredInstallationSchema.parse(row) };
};

export const unlinkTenantInstallation = async (
  db: D1Database,
  tenantId: string,
  installationId: number,
): Promise<boolean> => {
  const result = await centralDb(db)
    .delete(githubInstallations)
    .where(and(eq(githubInstallations.tenantId, tenantId), eq(githubInstallations.installationId, installationId)))
    .run();
  return result.meta.changes === 1;
};

export const unlinkInstallation = async (db: D1Database, installationId: number): Promise<void> => {
  const central = centralDb(db);
  await central.batch([
    central.delete(githubInstallations).where(eq(githubInstallations.installationId, installationId)),
    central.delete(githubInstallers).where(eq(githubInstallers.installationId, installationId)),
  ]);
};

export const recordInstaller = async (db: D1Database, installationId: number, githubUserId: number): Promise<void> => {
  await centralDb(db)
    .insert(githubInstallers)
    .values({ installationId, installerGithubUserId: githubUserId })
    .onConflictDoUpdate({
      target: githubInstallers.installationId,
      set: { installerGithubUserId: sql`excluded.installer_github_user_id` },
    })
    .run();
};

export const recordedInstaller = async (db: D1Database, installationId: number): Promise<RecordedInstaller> => {
  const row = await centralDb(db)
    .select({ githubUserId: githubInstallers.installerGithubUserId })
    .from(githubInstallers)
    .where(eq(githubInstallers.installationId, installationId))
    .get();
  return row === undefined ? { kind: "Unrecorded" } : { kind: "Recorded", githubUserId: row.githubUserId };
};

export const refreshInstallation = async (
  db: D1Database,
  record: GitHubInstallationRecord,
  now: number,
): Promise<void> => {
  await centralDb(db)
    .update(githubInstallations)
    .set({ accountLogin: record.account.login, accountType: record.account.type, updatedAt: now })
    .where(eq(githubInstallations.installationId, record.id))
    .run();
};

export const setInstallationStatus = async (
  db: D1Database,
  installationId: number,
  status: StoredInstallation["status"],
  now: number,
): Promise<void> => {
  await centralDb(db)
    .update(githubInstallations)
    .set({ status, updatedAt: now })
    .where(eq(githubInstallations.installationId, installationId))
    .run();
};

export const tenantOfInstallation = async (db: D1Database, installationId: number): Promise<string | null> => {
  const row = await centralDb(db)
    .select({ tenantId: githubInstallations.tenantId })
    .from(githubInstallations)
    .where(eq(githubInstallations.installationId, installationId))
    .get();
  return row?.tenantId ?? null;
};

export const tenantOfAccount = async (db: D1Database, accountLogin: string): Promise<string | null> => {
  const row = await centralDb(db)
    .select({ tenantId: githubInstallations.tenantId })
    .from(githubInstallations)
    .where(sameLogin(accountLogin))
    .get();
  return row?.tenantId ?? null;
};
