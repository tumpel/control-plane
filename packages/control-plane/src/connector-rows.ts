import { eq } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { inJsonList } from "./db/values.ts";

export type ConnectorUse = {
  connector_id: string;
  name: string;
  url: string;
  usable: number;
  failure_detail: string | null;
  disconnected_at: number | null;
};

export const RECALL_CONNECTOR_NAME = "recall";

const {
  connectorAuthorizationFailures,
  connectorDisconnections,
  connectorNames,
  oauthConnectorGrants,
  oauthConnectors,
  personaConnectors,
  staticConnectorTokens,
  staticConnectors,
} = tenantSchema;

export const connectorUses = (storage: DurableStorage, connectorIds: readonly string[]): ConnectorUse[] => {
  const db = durableDb(storage, tenantSchema);
  const byId = (column: SQLiteColumn) => eq(column, connectorNames.connectorId);
  return db
    .select({
      connector_id: connectorNames.connectorId,
      name: connectorNames.name,
      staticUrl: staticConnectors.url,
      oauthUrl: oauthConnectors.url,
      disconnectedId: connectorDisconnections.connectorId,
      staticTokenId: staticConnectorTokens.connectorId,
      grantId: oauthConnectorGrants.connectorId,
      failure_detail: connectorAuthorizationFailures.detail,
      disconnected_at: connectorDisconnections.disconnectedAt,
    })
    .from(connectorNames)
    .leftJoin(staticConnectors, byId(staticConnectors.connectorId))
    .leftJoin(oauthConnectors, byId(oauthConnectors.connectorId))
    .leftJoin(staticConnectorTokens, byId(staticConnectorTokens.connectorId))
    .leftJoin(oauthConnectorGrants, byId(oauthConnectorGrants.connectorId))
    .leftJoin(connectorDisconnections, byId(connectorDisconnections.connectorId))
    .leftJoin(connectorAuthorizationFailures, byId(connectorAuthorizationFailures.connectorId))
    .where(inJsonList(connectorNames.connectorId, connectorIds))
    .orderBy(connectorNames.name)
    .all()
    .map(({ staticUrl, oauthUrl, disconnectedId, staticTokenId, grantId, ...use }) => {
      const url = staticUrl ?? oauthUrl;
      if (url === null) throw new Error(`connector ${use.connector_id} has neither a static nor an OAuth url`);
      const usable = disconnectedId === null && (staticTokenId !== null || grantId !== null) ? 1 : 0;
      return { ...use, url, usable };
    });
};

export const personaConnectorIds = (storage: DurableStorage, personaId: string): string[] =>
  durableDb(storage, tenantSchema)
    .select({ connectorId: personaConnectors.connectorId })
    .from(personaConnectors)
    .where(eq(personaConnectors.personaId, personaId))
    .orderBy(personaConnectors.connectorId)
    .all()
    .map(({ connectorId }) => connectorId);

export const releaseConnectorCredentials = (storage: DurableStorage, inUse: () => string[]): void => {
  const db = durableDb(storage, tenantSchema);
  const disconnected = db
    .select({ connectorId: connectorDisconnections.connectorId })
    .from(connectorDisconnections)
    .all()
    .map(({ connectorId }) => connectorId);
  if (disconnected.length === 0) return;
  const used = new Set(inUse());
  const released = disconnected.filter((connectorId) => !used.has(connectorId));
  db.delete(staticConnectorTokens).where(inJsonList(staticConnectorTokens.connectorId, released)).run();
  db.delete(oauthConnectorGrants).where(inJsonList(oauthConnectorGrants.connectorId, released)).run();
};

export const disconnectedDetail = (names: readonly string[]): string =>
  `the session uses the connector ${names.join(", ")}, which is not connected`;

export const DISCONNECTED_FIX =
  "An Owner connects it again, or the session's persona drops it; start a new session once the persona lists only connected connectors";

const iso = (epochMs: number): string => new Date(epochMs).toISOString();

const downConnectorWhy = (use: ConnectorUse): string => {
  if (use.failure_detail !== null) return use.failure_detail;
  if (use.disconnected_at !== null) return `its credential was cleared at ${iso(use.disconnected_at)}`;
  return "it holds no credential";
};

export const downConnectorNotice = (uses: readonly ConnectorUse[]): string | null => {
  const down = uses.filter((use) => !use.usable);
  if (down.length === 0) return null;
  const why = down.map((use) => `the connector ${use.name} is not connected (${downConnectorWhy(use)})`);
  return `${why.join("; ")}, so this turn runs without its tools. An Owner connects it again with tumpel connector authorize`;
};
