#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliCommands, kebab } from "./cli-commands.mjs";
import { cliSource, RELEASE_CACHE, releasePins } from "./release-download.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OPENAPI = join(ROOT, "node_modules/@tumpel/openapi/openapi.json");
const MCP = join(ROOT, "packages/control-plane/src/mcp.ts");
const CLI = await cliSource(releasePins().cli, RELEASE_CACHE);
const DOC = join(ROOT, "doc/surface.md");

const NOUNS = {
  Identity: "",
  Devices: "devices",
  Members: "member",
  Invitations: "invitation",
  EnrolmentTokens: "host",
  Hosts: "host",
  HarnessCatalog: "harness",
  Releases: "release",
  Personas: "persona",
  Crews: "crew",
  SecretSets: "secret-set",
  GitHubConnections: "github",
  Sessions: "session",
  SessionStatuses: "session",
  SessionViews: "session",
  WakeTriggers: "session",
  SmartSubscriptions: "session",
  Turns: "turn",
  Transcripts: "transcript",
  Snapshots: "snapshot",
  Prebuilds: "prebuild",
  PrebuildTemplates: "prebuild-template",
  PrebuildConfigurations: "prebuild-configuration",
  PrebuildConfigurationSecretSets: "prebuild-secret-set",
  PrebuildSettingsOperations: "prebuild-settings",
  Connections: "connection",
  GitHubActionsConnections: "github-actions",
  CircleCIConnections: "circleci",
  CircleCIProjects: "circleci project",
  NamespaceConnections: "namespace",
  TenantConfigs: "config",
  OAuthGrants: "oauth-grant",
  ClaudeSetups: "claude-setup",
  OpenRouterConnections: "openrouter",
  MistralConnections: "mistral",
  Connectors: "connector",
  Events: "events",
  StaticConnectors: "connector",
  OAuthConnectors: "connector",
  Subscriptions: "subscription",
  SubscriptionSettingsOperations: "subscription-settings",
  Triggers: "trigger",
  Arbiters: "arbiter",
  Rulings: "ruling",
};
const VERBS = {
  SessionStatuses_list: "statuses",
  SessionViews_read: "view",
  WakeTriggers_set: "set-wake-triggers",
  SmartSubscriptions_set: "set-smart-subscriptions",
  Identity_listTenants: "tenants",
  EnrolmentTokens_mint: "mint-token",
  EnrolmentTokens_list: "list-tokens",
  EnrolmentTokens_revoke: "revoke-token",
  Turns_getFailure: "failure",
  Sessions_listCredentialHandovers: "handovers",
  Sessions_listStopFailures: "stop-failures",
  Prebuilds_getFailure: "failure",
  PrebuildSettingsOperations_update: "set",
  StaticConnectors_create: "create-static",
  OAuthConnectors_create: "create-oauth",
};
const CLI_VERBS = { Events_list: "wait", Rulings_recordOutcome: "outcome" };

const namesFor = (operationId) => {
  const [group, op = ""] = operationId.split("_");
  const noun = NOUNS[group] ?? kebab(group);
  const verb = VERBS[operationId] ?? kebab(op);
  const parts = [noun, verb].filter(Boolean);
  const command = [noun, CLI_VERBS[operationId] ?? verb].filter(Boolean);
  return {
    tool: MCP_ONLY[operationId]?.tool ?? `tumpel_${parts.join("_").replaceAll(/[- ]/g, "_")}`,
    command: `tumpel ${command.join(" ")}`,
  };
};

const operations = () => {
  const spec = JSON.parse(readFileSync(OPENAPI, "utf8"));
  return Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.entries(methods)
      .filter(([, operation]) => operation.operationId)
      .map(([method, operation]) => ({
        operationId: operation.operationId,
        method: method.toUpperCase(),
        path,
        security: operation.security ?? spec.security ?? [],
      })),
  );
};

const BROWSER_ONLY = "browser-only page behind the identity-aware proxy, signed in by its assertion";
const OAUTH_WIRE = "OAuth wire a client signs in with before it holds a token";
const DISCOVERY = "OAuth and OpenID discovery document a client reads before it signs in";
const DEVICE_WIRE = "device-code wire the CLI signs in with before it holds a token";
const RELEASE_DOWNLOAD = "release download the installer and the supervisor fetch without sign-in";
const DELIVERY_CHANNEL = "delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19";
const TOOLS_LATER = "tool management of #236: served from task 4, CLI in task 7";

const ALLOWLIST = {
  DeviceFlow_approve: BROWSER_ONLY,
  DeviceFlow_deny: BROWSER_ONLY,
  Invitations_accept: BROWSER_ONLY,
  Tenants_signUp: BROWSER_ONLY,
  WellKnown_jwks: DISCOVERY,
  WellKnown_authorizationServer: DISCOVERY,
  WellKnown_authorizationServerForMcp: DISCOVERY,
  WellKnown_protectedResource: DISCOVERY,
  WellKnown_protectedResourceForMcp: DISCOVERY,
  WellKnown_openIdConfiguration: DISCOVERY,
  OAuth_authorize: OAUTH_WIRE,
  OAuth_register: OAUTH_WIRE,
  OAuth_revoke: OAUTH_WIRE,
  OAuth_token: OAUTH_WIRE,
  DeviceFlow_start: DEVICE_WIRE,
  DeviceFlow_token: DEVICE_WIRE,
  health: "liveness probe of the control plane, no principal",
  Releases_cli: RELEASE_DOWNLOAD,
  Releases_supervisor: RELEASE_DOWNLOAD,
  Releases_install: "install script a person pipes to sh before the CLI exists",
  Releases_rollout:
    "stage-wide rollout the release workflow reads with the drainToken it wrote to the release bucket, never a principal",
  ClaudeSetupBoxes_writeToken: "setup box wire, signed by the box's single-use token, never by a principal",
  ConnectorTokens_fetch: "box wire of the guest forwarder, signed by the turn's connector token, never by a principal",
  GitHubTokens_fetch: "box wire of the guest forwarder, signed by the turn's connector token, never by a principal",
  ConnectorWebhookDeliveries_deliver:
    "webhook receiver of a connector, signed by the connector's HMAC secret, never by a principal",
  WebhookEndpoints_create: DELIVERY_CHANNEL,
  WebhookEndpoints_delete: DELIVERY_CHANNEL,
  WebhookEndpoints_get: DELIVERY_CHANNEL,
  WebhookEndpoints_list: DELIVERY_CHANNEL,
  WebhookSigningKeys_get: DELIVERY_CHANNEL,
  PushKeys_get: DELIVERY_CHANNEL,
  PushSubscriptions_create: DELIVERY_CHANNEL,
  PushSubscriptions_delete: DELIVERY_CHANNEL,
  PushSubscriptions_list: DELIVERY_CHANNEL,
  Tools_create: TOOLS_LATER,
  Tools_createVersion: TOOLS_LATER,
  Tools_get: TOOLS_LATER,
  Tools_list: TOOLS_LATER,
  Tools_listVersions: TOOLS_LATER,
  Tools_patch: TOOLS_LATER,
};

const CLI_ONLY = {
  Personas_list: "the pinned CLI lists full personas through GET /v1/personas",
  ClaudeSetups_submitCode:
    "takes the one-time Claude sign-in code, a secret value, which never passes through MCP; the dashboard and tumpel claude-setup submit-code --stdin take it",
};

const MCP_ONLY = {
  Personas_listMetadata: {
    tool: "tumpel_persona_list",
    reason: "MCP lists persona and file metadata through GET /v2/personas; the pinned CLI keeps the full v1 list",
  },
  Sessions_setTitle: {
    tool: "tumpel_session_set_title",
    reason: "the pinned CLI has no tumpel session set-title yet; it leaves this list when the CLI ships the command",
  },
  Subscriptions_report: {
    tool: "tumpel_subscription_report",
    reason: "the pinned CLI has no tumpel subscription report yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurationSecretSets_attach: {
    tool: "tumpel_prebuild_secret_set_attach",
    reason:
      "the pinned CLI has no tumpel prebuild-secret-set attach yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurationSecretSets_detach: {
    tool: "tumpel_prebuild_secret_set_detach",
    reason:
      "the pinned CLI has no tumpel prebuild-secret-set detach yet; it leaves this list when the CLI ships the command",
  },
  PrebuildTemplates_getPullRequest: {
    tool: "tumpel_prebuild_template_get_pull_request",
    reason:
      "the pinned CLI has no tumpel prebuild-template get-pull-request yet; it leaves this list when the CLI ships the command",
  },
};

const tools = () => {
  const source = readFileSync(MCP, "utf8");
  return {
    names: new Set([...source.matchAll(/"(tumpel_[a-z_]+)"/g)].map((match) => match[1])),
    routes: new Map(
      [...source.matchAll(/rest\(\s*"(tumpel_[a-z_]+)",\s*"([A-Z]+)",\s*"([^"]+)"/g)].map(([, name, method, path]) => [
        name,
        `${method} ${path}`,
      ]),
    ),
  };
};

const table = ([header, ...body]) => {
  const widths = header.map((_, column) => Math.max(...[header, ...body].map((row) => row[column].length)));
  const line = (cells) => `| ${cells.map((cell, column) => cell.padEnd(widths[column])).join(" | ")} |`;
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...body.map(line)];
};

const render = (rows) =>
  [
    "# Public surface",
    "",
    "Tenant operations have an MCP tool and a CLI command backed by the same REST handler, except for the CLI-only and MCP-only operations listed below. `npm run surface` writes this file; `npm run surface:check` checks client names and declared MCP REST routes against the contract and rejects stale output.",
    "",
    "Naming: an operation `Group_op` is the tool `tumpel_<noun>_<verb>` and the command",
    "`tumpel <noun> <verb>`, where the verb is `op` in kebab-case and the noun comes from the group:",
    `${Object.entries(NOUNS)
      .map(([group, noun]) => `${group} \`${noun || "(none)"}\``)
      .join(", ")}.`,
    "`EnrolmentTokens_mint`, `_list` and `_revoke` take the verbs `mint-token`, `list-tokens` and `revoke-token`,",
    "`Turns_getFailure` and `Prebuilds_getFailure` the verb `failure`, `PrebuildSettingsOperations_update` the verb `set`,",
    "`StaticConnectors_create` and `OAuthConnectors_create`",
    "the verbs `create-static` and `create-oauth`,",
    "`Sessions_listCredentialHandovers` the verb `handovers` and `Sessions_listStopFailures` the verb",
    "`stop-failures`. The commands of `Events_list` and `Rulings_recordOutcome` take the verbs `wait` and `outcome`.",
    "`Releases_current` needs no sign-in over REST and is listed because a signed-in",
    "principal reads it too. The CLI's `transcript read` takes a turnId and reads that turn's lines of its",
    "session; `session get` also prints the session's stop failures.",
    "",
    "`Sessions_start` and `tumpel_session_start` accept an optional `spineItem`. It must be an HTTPS URI with no user info and at most 2,048 bytes. The harness receives it as `RECALL_SPINE_ITEM` on every turn in the session.",
    "",
    "Persona reads list every bound set in `secretSetIds`. The legacy `secretSetId` gives the first set by name. A persona with several sets requires `secretSetIds` when changing the list. Tenant config accepts `secretSetNames` and accepts the legacy `secretSetName` for one-set personas.",
    "",
    "`tumpel_secret_set_create` and `_update` take key names and `valueFrom.env` names only and write",
    "nothing: the server cannot read your environment, so they return the config entry for",
    "`tumpel config apply`, which writes the values.",
    "",
    "`tumpel_secret_set_set_member` returns the `tumpel secret-set set-member` command that writes one member; see [Set one value at a time](config.md#set-one-value-at-a-time).",
    "",
    ...table([
      ["Operation", "MCP tool", "CLI command"],
      ...rows.map((row) =>
        [
          row.operationId,
          row.operationId in CLI_ONLY ? "(none)" : row.tool,
          row.operationId in MCP_ONLY ? "(none)" : row.command,
        ].map((cell) => `\`${cell}\``),
      ),
    ]),
    "",
    "CLI only: tenant operations with a CLI command and no MCP tool:",
    "",
    ...Object.entries(CLI_ONLY).map(([operationId, reason]) => `- \`${operationId}\`: ${reason}.`),
    "",
    "MCP only: tenant operations with an MCP tool and no CLI command:",
    "",
    ...Object.entries(MCP_ONLY).map(([operationId, { reason }]) => `- \`${operationId}\`: ${reason}.`),
    "",
    "Allowlist: operations that are not tenant operations, with no tool or command:",
    "",
    ...Object.entries(ALLOWLIST).map(([operationId, reason]) => `- \`${operationId}\`: ${reason}.`),
    "",
  ].join("\n");

const all = operations();
const rows = all
  .filter((op) => !(op.operationId in ALLOWLIST))
  .map((op) => ({ ...op, ...namesFor(op.operationId) }))
  .sort((a, b) => a.operationId.localeCompare(b.operationId));

const { names: toolNames, routes: toolRoutes } = tools();
const commandNames = cliCommands(readFileSync(CLI, "utf8"), CLI);
const failures = [
  ...Object.keys(ALLOWLIST)
    .filter((operationId) => !all.some((op) => op.operationId === operationId))
    .map((operationId) => `the allowlist names ${operationId}, which is no operation`),
  ...Object.keys(ALLOWLIST)
    .filter((operationId) => toolNames.has(namesFor(operationId).tool))
    .map((operationId) => `${operationId} has the MCP tool ${namesFor(operationId).tool} and must leave the allowlist`),
  ...Object.keys(CLI_ONLY)
    .filter((operationId) => !all.some((op) => op.operationId === operationId))
    .map((operationId) => `the CLI-only list names ${operationId}, which is no operation`),
  ...all
    .filter((op) => op.operationId in CLI_ONLY)
    .filter((op) => {
      const { tool } = namesFor(op.operationId);
      return toolNames.has(tool) && (!toolRoutes.has(tool) || toolRoutes.get(tool) === `${op.method} ${op.path}`);
    })
    .map(
      ({ operationId }) =>
        `${operationId} has the MCP tool ${namesFor(operationId).tool} and must leave the CLI-only list`,
    ),
  ...Object.keys(MCP_ONLY)
    .filter((operationId) => !all.some((op) => op.operationId === operationId))
    .map((operationId) => `the MCP-only list names ${operationId}, which is no operation`),
  ...Object.keys(MCP_ONLY)
    .filter((operationId) => commandNames.has(namesFor(operationId).command))
    .map((operationId) => `${operationId} has a CLI command and must leave the MCP-only list`),
  ...rows
    .filter((row) => !(row.operationId in CLI_ONLY) && !toolNames.has(row.tool))
    .map((row) => `${row.operationId} has no MCP tool ${row.tool}`),
  ...rows
    .filter((row) => !(row.operationId in CLI_ONLY) && toolRoutes.has(row.tool))
    .filter((row) => toolRoutes.get(row.tool) !== `${row.method} ${row.path}`)
    .map(
      (row) =>
        `${row.operationId} expects ${row.method} ${row.path}, but ${row.tool} calls ${toolRoutes.get(row.tool)}`,
    ),
  ...rows
    .filter((row) => !(row.operationId in MCP_ONLY) && !commandNames.has(row.command))
    .map((row) => `${row.operationId} has no CLI command ${row.command}`),
  ...[...toolNames]
    .filter((tool) => !rows.some((row) => !(row.operationId in CLI_ONLY) && row.tool === tool))
    .map((tool) => `the MCP tool ${tool} names no operation`),
];

const document = render(rows);
if (process.argv.includes("--write")) writeFileSync(DOC, document);
const current = existsSync(DOC) ? readFileSync(DOC, "utf8") : "";
if (current !== document) failures.push("doc/surface.md is stale; run npm run surface and commit it");

if (failures.length > 0) {
  console.error(`surface check failed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(
  `surface: ${rows.length} operations; ${Object.keys(CLI_ONLY).length} CLI-only; ${Object.keys(MCP_ONLY).length} MCP-only; ${Object.keys(ALLOWLIST).length} allowlisted`,
);
