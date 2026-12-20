import { and, eq, inArray, notInArray } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { type DurableStorage, durableDb } from "./db/client.ts";
import * as tenantSchema from "./db/tenant-schema.ts";
import { boundValue } from "./db/values.ts";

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
  sessionConnectors,
  staticConnectorTokens,
  staticConnectors,
  turns,
} = tenantSchema;

export const sessionConnectorUses = (storage: DurableStorage, sessionId: string): ConnectorUse[] => {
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
    .where(
      inArray(
        connectorNames.connectorId,
        db
          .select({ connectorId: sessionConnectors.connectorId })
          .from(sessionConnectors)
          .where(eq(sessionConnectors.sessionId, sessionId)),
      ),
    )
    .orderBy(connectorNames.name)
    .all()
    .map(({ staticUrl, oauthUrl, disconnectedId, staticTokenId, grantId, ...use }) => {
      const url = staticUrl ?? oauthUrl;
      if (url === null) throw new Error(`connector ${use.connector_id} has neither a static nor an OAuth url`);
      const usable = disconnectedId === null && (staticTokenId !== null || grantId !== null) ? 1 : 0;
      return { ...use, url, usable };
    });
};

export const copyPersonaConnectors = (storage: DurableStorage, sessionId: string, personaId: string): void => {
  const db = durableDb(storage, tenantSchema);
  db.insert(sessionConnectors)
    .select(
      db
        .select({ sessionId: boundValue("session_id", sessionId), connectorId: personaConnectors.connectorId })
        .from(personaConnectors)
        .where(eq(personaConnectors.personaId, personaId)),
    )
    .run();
};

export const releaseConnectorCredentials = (storage: DurableStorage): void => {
  const db = durableDb(storage, tenantSchema);
  const released = (connectorId: SQLiteColumn) =>
    and(
      inArray(
        connectorId,
        db.select({ connectorId: connectorDisconnections.connectorId }).from(connectorDisconnections),
      ),
      notInArray(
        connectorId,
        db
          .select({ connectorId: sessionConnectors.connectorId })
          .from(sessionConnectors)
          .innerJoin(turns, eq(turns.sessionId, sessionConnectors.sessionId))
          .where(eq(turns.state, "Running")),
      ),
    );
  db.delete(staticConnectorTokens).where(released(staticConnectorTokens.connectorId)).run();
  db.delete(oauthConnectorGrants).where(released(oauthConnectorGrants.connectorId)).run();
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
