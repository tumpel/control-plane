#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  DeploymentLimitsOperations: "deployment-limits",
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
  DeploymentLimitsOperations_update: "set",
  StaticConnectors_create: "create-static",
  OAuthConnectors_create: "create-oauth",
};
const CLI_VERBS = { Events_list: "wait" };
const kebab = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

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
  Hosts_enrol: "host channel: the supervisor trades its one-time enrolment token for the host's identity",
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
  DeploymentLimitsOperations_get: {
    tool: "tumpel_deployment_limits_get",
    reason:
      "the pinned CLI has no tumpel deployment-limits get yet; it leaves this list when the CLI ships the command",
  },
  DeploymentLimitsOperations_update: {
    tool: "tumpel_deployment_limits_set",
    reason:
      "the pinned CLI has no tumpel deployment-limits set yet; it leaves this list when the CLI ships the command",
  },
  Crews_create: {
    tool: "tumpel_crew_create",
    reason: "the pinned CLI has no tumpel crew create yet; it leaves this list when the CLI ships the command",
  },
  Crews_list: {
    tool: "tumpel_crew_list",
    reason: "the pinned CLI has no tumpel crew list yet; it leaves this list when the CLI ships the command",
  },
  Crews_get: {
    tool: "tumpel_crew_get",
    reason: "the pinned CLI has no tumpel crew get yet; it leaves this list when the CLI ships the command",
  },
  Crews_update: {
    tool: "tumpel_crew_update",
    reason: "the pinned CLI has no tumpel crew update yet; it leaves this list when the CLI ships the command",
  },
  Crews_delete: {
    tool: "tumpel_crew_delete",
    reason: "the pinned CLI has no tumpel crew delete yet; it leaves this list when the CLI ships the command",
  },
  Hosts_remove: {
    tool: "tumpel_host_remove",
    reason: "the pinned CLI has no tumpel host remove yet; it leaves this list when the CLI ships the command",
  },
  Hosts_patch: {
    tool: "tumpel_host_patch",
    reason: "the pinned CLI has no tumpel host patch yet; it leaves this list when the CLI ships the command",
  },
  Personas_listMetadata: {
    tool: "tumpel_persona_list",
    reason: "MCP lists persona and file metadata through GET /v2/personas; the pinned CLI keeps the full v1 list",
  },
  SessionStatuses_list: {
    tool: "tumpel_session_statuses",
    reason: "the pinned CLI has no tumpel session statuses yet; it leaves this list when the CLI ships the command",
  },
  SessionViews_read: {
    tool: "tumpel_session_view",
    reason: "the pinned CLI has no tumpel session view yet; it leaves this list when the CLI ships the command",
  },
  WakeTriggers_set: {
    tool: "tumpel_session_set_wake_triggers",
    reason:
      "the pinned CLI has no tumpel session set-wake-triggers yet; it leaves this list when the CLI ships the command",
  },
  SmartSubscriptions_set: {
    tool: "tumpel_session_set_smart_subscriptions",
    reason:
      "the pinned CLI has no tumpel session set-smart-subscriptions yet; it leaves this list when the CLI ships the command",
  },
  Triggers_pause: {
    tool: "tumpel_trigger_pause",
    reason: "the pinned CLI has no tumpel trigger pause yet; it leaves this list when the CLI ships the command",
  },
  Triggers_resume: {
    tool: "tumpel_trigger_resume",
    reason: "the pinned CLI has no tumpel trigger resume yet; it leaves this list when the CLI ships the command",
  },
  MistralConnections_signIn: {
    tool: "tumpel_mistral_sign_in",
    reason: "the pinned CLI has no tumpel mistral sign-in yet; it leaves this list when the CLI ships the command",
  },
  Arbiters_create: {
    tool: "tumpel_arbiter_create",
    reason: "the pinned CLI has no tumpel arbiter create yet; it leaves this list when the CLI ships the command",
  },
  Arbiters_list: {
    tool: "tumpel_arbiter_list",
    reason: "the pinned CLI has no tumpel arbiter list yet; it leaves this list when the CLI ships the command",
  },
  Arbiters_get: {
    tool: "tumpel_arbiter_get",
    reason: "the pinned CLI has no tumpel arbiter get yet; it leaves this list when the CLI ships the command",
  },
  Arbiters_update: {
    tool: "tumpel_arbiter_update",
    reason: "the pinned CLI has no tumpel arbiter update yet; it leaves this list when the CLI ships the command",
  },
  Arbiters_delete: {
    tool: "tumpel_arbiter_delete",
    reason: "the pinned CLI has no tumpel arbiter delete yet; it leaves this list when the CLI ships the command",
  },
  Arbiters_rule: {
    tool: "tumpel_arbiter_rule",
    reason: "the pinned CLI has no tumpel arbiter rule yet; it leaves this list when the CLI ships the command",
  },
  Rulings_list: {
    tool: "tumpel_ruling_list",
    reason: "the pinned CLI has no tumpel ruling list yet; it leaves this list when the CLI ships the command",
  },
  Rulings_get: {
    tool: "tumpel_ruling_get",
    reason: "the pinned CLI has no tumpel ruling get yet; it leaves this list when the CLI ships the command",
  },
  Rulings_recordOutcome: {
    tool: "tumpel_ruling_record_outcome",
    reason:
      "the pinned CLI has no tumpel ruling record-outcome yet; it leaves this list when the CLI ships the command",
  },
  SessionLifecycle_get: {
    tool: "tumpel_session_lifecycle_get",
    reason:
      "the pinned CLI has no tumpel session-lifecycle get yet; it leaves this list when the CLI ships the command",
  },
  SessionLifecycle_set: {
    tool: "tumpel_session_lifecycle_set",
    reason:
      "the pinned CLI has no tumpel session-lifecycle set yet; it leaves this list when the CLI ships the command",
  },
  SubscriptionSettingsOperations_get: {
    tool: "tumpel_subscription_settings_get",
    reason:
      "the pinned CLI has no tumpel subscription-settings get yet; it leaves this list when the CLI ships the command",
  },
  SubscriptionSettingsOperations_set: {
    tool: "tumpel_subscription_settings_set",
    reason:
      "the pinned CLI has no tumpel subscription-settings set yet; it leaves this list when the CLI ships the command",
  },
  Sessions_patch: {
    tool: "tumpel_session_patch",
    reason: "the pinned CLI has no tumpel session patch yet; it leaves this list when the CLI ships the command",
  },
  Sessions_bulkEdit: {
    tool: "tumpel_session_bulk_edit",
    reason: "the pinned CLI has no tumpel session bulk-edit yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurations_create: {
    tool: "tumpel_prebuild_configuration_create",
    reason:
      "the pinned CLI has no tumpel prebuild-configuration create yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurations_list: {
    tool: "tumpel_prebuild_configuration_list",
    reason:
      "the pinned CLI has no tumpel prebuild-configuration list yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurations_get: {
    tool: "tumpel_prebuild_configuration_get",
    reason:
      "the pinned CLI has no tumpel prebuild-configuration get yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurations_update: {
    tool: "tumpel_prebuild_configuration_update",
    reason:
      "the pinned CLI has no tumpel prebuild-configuration update yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurations_setStatus: {
    tool: "tumpel_prebuild_configuration_set_status",
    reason:
      "the pinned CLI has no tumpel prebuild-configuration set-status yet; it leaves this list when the CLI ships the command",
  },
  PrebuildConfigurations_delete: {
    tool: "tumpel_prebuild_configuration_delete",
    reason:
      "the pinned CLI has no tumpel prebuild-configuration delete yet; it leaves this list when the CLI ships the command",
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
  PrebuildSettingsOperations_get: {
    tool: "tumpel_prebuild_settings_get",
    reason:
      "the pinned CLI has no tumpel prebuild-settings get yet; it leaves this list when the CLI ships the command",
  },
  PrebuildSettingsOperations_update: {
    tool: "tumpel_prebuild_settings_set",
    reason:
      "the pinned CLI has no tumpel prebuild-settings set yet; it leaves this list when the CLI ships the command",
  },
  MistralConnections_getSignIn: {
    tool: "tumpel_mistral_get_sign_in",
    reason: "the pinned CLI has no tumpel mistral get-sign-in yet; it leaves this list when the CLI ships the command",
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

const commands = () => {
  const source = readFileSync(CLI, "utf8");
  const enums = new Map();
  for (const [, name, body] of source.matchAll(/#\[derive\(Subcommand\)\]\s*enum (\w+) \{([\s\S]*?)\n\}/g)) {
    enums.set(
      name,
      [...body.matchAll(/^ {4}([A-Z]\w*)\s*(?:\{([\s\S]*?)^ {4}\}|,)/gm)].map(([, variant, fields]) => ({
        name: kebab(variant),
        nested: fields?.match(/command: (\w+)/)?.[1],
      })),
    );
  }
  const expand = (prefix, enumName) =>
    (enums.get(enumName) ?? []).flatMap(({ name, nested }) =>
      nested ? [`${prefix} ${name}`, ...expand(`${prefix} ${name}`, nested)] : [`${prefix} ${name}`],
    );
  return new Set(expand("tumpel", "Command"));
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
    "`stop-failures`. `Releases_current` needs no sign-in over REST and is listed because a signed-in",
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
const commandNames = commands();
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
