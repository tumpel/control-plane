export type ConnectorUse = {
  connector_id: string;
  name: string;
  url: string;
  usable: number;
  failure_detail: string | null;
  disconnected_at: number | null;
};

export const RECALL_CONNECTOR_NAME = "recall";

const USE_SELECT = `SELECT n.connector_id, n.name, COALESCE(s.url, o.url) AS url,
  (d.connector_id IS NULL AND (t.connector_id IS NOT NULL OR g.connector_id IS NOT NULL)) AS usable,
  f.detail AS failure_detail, d.disconnected_at AS disconnected_at
  FROM connector_names n
  LEFT JOIN static_connectors s USING (connector_id)
  LEFT JOIN oauth_connectors o USING (connector_id)
  LEFT JOIN static_connector_tokens t USING (connector_id)
  LEFT JOIN oauth_connector_grants g USING (connector_id)
  LEFT JOIN connector_disconnections d USING (connector_id)
  LEFT JOIN connector_authorization_failures f USING (connector_id)`;

export const sessionConnectorUses = (sql: SqlStorage, sessionId: string): ConnectorUse[] =>
  sql
    .exec<ConnectorUse>(
      `${USE_SELECT} WHERE n.connector_id IN (SELECT connector_id FROM session_connectors WHERE session_id = ?) ORDER BY n.name`,
      sessionId,
    )
    .toArray();

export const copyPersonaConnectors = (sql: SqlStorage, sessionId: string, personaId: string): void => {
  sql.exec(
    "INSERT INTO session_connectors (session_id, connector_id) SELECT ?, connector_id FROM persona_connectors WHERE persona_id = ?",
    sessionId,
    personaId,
  );
};

const RELEASED = `connector_id IN (SELECT connector_id FROM connector_disconnections)
  AND connector_id NOT IN (SELECT sc.connector_id FROM session_connectors sc JOIN turns t ON t.session_id = sc.session_id WHERE t.state = 'Running')`;

export const releaseConnectorCredentials = (sql: SqlStorage): void => {
  sql.exec(`DELETE FROM static_connector_tokens WHERE ${RELEASED}`);
  sql.exec(`DELETE FROM oauth_connector_grants WHERE ${RELEASED}`);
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
