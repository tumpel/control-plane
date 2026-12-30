import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const arbiters = sqliteTable(
  "arbiters",
  {
    arbiterId: text("arbiter_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    secretSetId: text("secret_set_id")
      .notNull()
      .references((): AnySQLiteColumn => secretSets.secretSetId),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [unique().on(table.name)],
);

export const boxDiscards = sqliteTable(
  "box_discards",
  {
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    boxId: text("box_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.hostId, table.boxId] })],
);

export const cancelledStartDeliveries = sqliteTable(
  "cancelled_start_deliveries",
  {
    sessionId: text("session_id").primaryKey(),
    triggerId: text("trigger_id")
      .notNull()
      .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
    deliveryId: text("delivery_id").notNull(),
  },
  (table) => [unique().on(table.triggerId, table.deliveryId)],
);

export const changeMerges = sqliteTable(
  "change_merges",
  {
    repository: text("repository").notNull(),
    pullNumber: integer("pull_number").notNull(),
  },
  (table) => [primaryKey({ columns: [table.repository, table.pullNumber] })],
);

export const claudeSetupWaits = sqliteTable("claude_setup_waits", {
  claudeSetupId: text("claude_setup_id")
    .primaryKey()
    .references((): AnySQLiteColumn => claudeSetups.claudeSetupId),
});

export const claudeSetups = sqliteTable(
  "claude_setups",
  {
    claudeSetupId: text("claude_setup_id").primaryKey(),
    principalId: text("principal_id").notNull(),
    secretSetId: text("secret_set_id").notNull(),
    hostId: text("host_id").notNull(),
    boxId: text("box_id").notNull(),
    harnessVersion: text("harness_version").notNull(),
    endpoint: text("endpoint").notNull(),
    state: text("state").notNull(),
    phaseDueAt: integer("phase_due_at").notNull(),
    signInUrl: text("sign_in_url"),
    sealedCode: text("sealed_code"),
    reason: text("reason"),
    detail: text("detail"),
    expiresAt: text("expires_at"),
    endedAt: integer("ended_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    harness: text("harness").notNull().default(sql`'ClaudeCode'`),
    userCode: text("user_code"),
    boxMemoryMib: integer("box_memory_mib").notNull().default(sql`4096`),
    boxDiskMib: integer("box_disk_mib").notNull().default(sql`32768`),
  },
  (table) => [
    uniqueIndex("claude_setups_running")
      .on(table.secretSetId)
      .where(sql`state IN ('Starting', 'AwaitingCode', 'Minting')`),
    index("claude_setups_host").on(table.hostId, table.state),
  ],
);

export const connectorAuthorizationFailures = sqliteTable("connector_authorization_failures", {
  connectorId: text("connector_id")
    .primaryKey()
    .references((): AnySQLiteColumn => oauthConnectors.connectorId, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  detail: text("detail").notNull(),
  failedAt: integer("failed_at").notNull(),
});

export const connectorAuthorizations = sqliteTable(
  "connector_authorizations",
  {
    connectorAuthorizationId: text("connector_authorization_id").primaryKey(),
    connectorId: text("connector_id")
      .notNull()
      .references((): AnySQLiteColumn => oauthConnectors.connectorId, { onDelete: "cascade" }),
    principalId: text("principal_id").notNull(),
    stateHash: text("state_hash").notNull(),
    issuer: text("issuer").notNull(),
    tokenEndpoint: text("token_endpoint").notNull(),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    verifierSealed: text("verifier_sealed").notNull(),
    callbackDueAt: integer("callback_due_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [unique().on(table.stateHash), unique().on(table.connectorId)],
);

export const connectorDisconnections = sqliteTable("connector_disconnections", {
  connectorId: text("connector_id")
    .primaryKey()
    .references((): AnySQLiteColumn => connectorNames.connectorId, { onDelete: "cascade" }),
  disconnectedAt: integer("disconnected_at").notNull(),
});

export const connectorNames = sqliteTable(
  "connector_names",
  {
    connectorId: text("connector_id").primaryKey(),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [unique().on(table.name)],
);

export const connectorWebhookEvents = sqliteTable(
  "connector_webhook_events",
  {
    connectorId: text("connector_id")
      .notNull()
      .references((): AnySQLiteColumn => connectorWebhooks.connectorId, { onDelete: "cascade" }),
    event: text("event").notNull(),
  },
  (table) => [primaryKey({ columns: [table.connectorId, table.event] })],
);

export const connectorWebhookFailures = sqliteTable("connector_webhook_failures", {
  connectorId: text("connector_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => connectorWebhooks.connectorId, { onDelete: "cascade" }),
  detail: text("detail").notNull(),
});

export const connectorWebhookRegistrations = sqliteTable("connector_webhook_registrations", {
  connectorId: text("connector_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => connectorWebhooks.connectorId, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  deleteUrl: text("delete_url").notNull(),
  secretSealed: text("secret_sealed").notNull(),
});

export const connectorWebhooks = sqliteTable("connector_webhooks", {
  connectorId: text("connector_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => connectorNames.connectorId, { onDelete: "cascade" }),
  connectedAt: integer("connected_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const crewArbiters = sqliteTable(
  "crew_arbiters",
  {
    crewId: text("crew_id")
      .primaryKey()
      .references((): AnySQLiteColumn => crews.crewId, { onDelete: "cascade" }),
    arbiterId: text("arbiter_id")
      .notNull()
      .references((): AnySQLiteColumn => arbiters.arbiterId),
  },
  (table) => [index("crew_arbiters_by_arbiter").on(table.arbiterId, table.crewId)],
);

export const crewMembers = sqliteTable(
  "crew_members",
  {
    crewId: text("crew_id")
      .notNull()
      .references((): AnySQLiteColumn => crews.crewId, { onDelete: "cascade" }),
    personaId: text("persona_id")
      .notNull()
      .references((): AnySQLiteColumn => personas.personaId),
    model: text("model").notNull(),
    description: text("description").notNull(),
    position: integer("position").notNull(),
    modelNamed: integer("model_named").notNull().default(sql`1`),
  },
  (table) => [
    primaryKey({ columns: [table.crewId, table.personaId, table.model] }),
    index("crew_members_by_persona").on(table.personaId, table.crewId),
    unique().on(table.crewId, table.position),
  ],
);

export const crews = sqliteTable(
  "crews",
  {
    crewId: text("crew_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    foremanPersonaId: text("foreman_persona_id")
      .notNull()
      .references((): AnySQLiteColumn => personas.personaId),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [unique().on(table.name)],
);

export const dataKeys = sqliteTable("data_keys", {
  dataKeyId: integer("data_key_id").primaryKey(),
  wrapped: text("wrapped").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const eventPages = sqliteTable(
  "event_pages",
  {
    firstEventId: integer("first_event_id").primaryKey(),
    lastEventId: integer("last_event_id").notNull(),
    createdAt: integer("created_at").notNull(),
    events: text("events").notNull(),
  },
  (table) => [
    index("event_pages_signals")
      .on(table.firstEventId)
      .where(
        sql`instr(events, '"event":"SoftLimitPassed"') > 0 OR instr(events, '"event":"UsageNearLimit"') > 0 OR instr(events, '"event":"WakeTriggersNearLimit"') > 0`,
      ),
  ],
);

export const harnessPins = sqliteTable("harness_pins", {
  harness: text("harness").primaryKey(),
  harnessVersion: text("harness_version").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const hostDiskFree = sqliteTable("host_disk_free", {
  hostId: text("host_id")
    .primaryKey()
    .references((): AnySQLiteColumn => hostReports.hostId, { onDelete: "cascade" }),
  diskAvailableMib: integer("disk_available_mib").notNull(),
  diskFloorMib: integer("disk_floor_mib").notNull(),
});

export const hostDrains = sqliteTable("host_drains", {
  hostId: text("host_id").primaryKey(),
  hostName: text("host_name").notNull(),
  revokeAt: integer("revoke_at").notNull(),
  settlesAs: text("settles_as").notNull(),
});

export const hostHeldBoxes = sqliteTable(
  "host_held_boxes",
  {
    hostId: text("host_id")
      .notNull()
      .references((): AnySQLiteColumn => hostReports.hostId, { onDelete: "cascade" }),
    holderId: text("holder_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.hostId, table.holderId] })],
);

export const hostReports = sqliteTable("host_reports", {
  hostId: text("host_id").primaryKey(),
  boxCapacity: integer("box_capacity").notNull(),
  channelProtocol: integer("channel_protocol").notNull(),
  memoryBudgetMib: integer("memory_budget_mib").notNull(),
  memoryHeldMib: integer("memory_held_mib").notNull(),
  memoryAvailableMib: integer("memory_available_mib").notNull(),
  diskBudgetMib: integer("disk_budget_mib").notNull(),
  diskHeldMib: integer("disk_held_mib").notNull(),
  loadAverage: real("load_average").notNull(),
  heardAt: integer("heard_at").notNull(),
  createdAt: integer("created_at").notNull(),
  present: integer("present").notNull().default(sql`0`),
  reportedHealth: text("reported_health").notNull().default(sql`'Healthy'`),
  suspendedDiskMib: integer("suspended_disk_mib").notNull().default(sql`0`),
  details: text("details").notNull().default(sql`'{}'`),
  behindSupervisorApi: integer("behind_supervisor_api").notNull().default(sql`0`),
});

export const hostWelcomes = sqliteTable("host_welcomes", {
  hostId: text("host_id").notNull().primaryKey(),
});

export const judgementsDue = sqliteTable("judgements_due", {
  turnId: text("turn_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => turnRecords.turnId, { onDelete: "cascade" }),
  dueAt: integer("due_at").notNull(),
});

export const lineTurns = sqliteTable(
  "line_turns",
  {
    turnId: text("turn_id").notNull().primaryKey(),
    sessionId: text("session_id").notNull(),
    hostId: text("host_id").notNull(),
    sender: text("sender").notNull(),
    model: text("model").notNull(),
    createdAt: integer("created_at").notNull(),
    asked: text("asked").notNull().default(sql`'{}'`),
  },
  (table) => [
    index("line_turns_host").on(table.hostId),
    index("line_turns_session").on(table.sessionId, table.createdAt),
  ],
);

export const mistralSignInCompletions = sqliteTable("mistral_sign_in_completions", {
  mistralSignInId: text("mistral_sign_in_id")
    .primaryKey()
    .references((): AnySQLiteColumn => mistralSignIns.mistralSignInId, { onDelete: "cascade" }),
  completedAt: integer("completed_at").notNull(),
});

export const mistralSignInExchanges = sqliteTable("mistral_sign_in_exchanges", {
  mistralSignInId: text("mistral_sign_in_id")
    .primaryKey()
    .references((): AnySQLiteColumn => mistralSignIns.mistralSignInId, { onDelete: "cascade" }),
  exchangeDueAt: integer("exchange_due_at").notNull(),
});

export const mistralSignInFailures = sqliteTable("mistral_sign_in_failures", {
  mistralSignInId: text("mistral_sign_in_id")
    .primaryKey()
    .references((): AnySQLiteColumn => mistralSignIns.mistralSignInId, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  detail: text("detail").notNull(),
  failedAt: integer("failed_at").notNull(),
});

export const mistralSignInWaits = sqliteTable("mistral_sign_in_waits", {
  mistralSignInId: text("mistral_sign_in_id")
    .primaryKey()
    .references((): AnySQLiteColumn => mistralSignIns.mistralSignInId, { onDelete: "cascade" }),
  signInUrl: text("sign_in_url").notNull(),
  pollUrl: text("poll_url").notNull(),
  verifierSealed: text("verifier_sealed").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

export const mistralSignIns = sqliteTable("mistral_sign_ins", {
  mistralSignInId: text("mistral_sign_in_id").primaryKey(),
  principalId: text("principal_id").notNull(),
  secretSetId: text("secret_set_id").notNull(),
  processId: text("process_id").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const oauthConnectorGrants = sqliteTable("oauth_connector_grants", {
  connectorId: text("connector_id")
    .primaryKey()
    .references((): AnySQLiteColumn => oauthConnectors.connectorId, { onDelete: "cascade" }),
  issuer: text("issuer").notNull(),
  tokenEndpoint: text("token_endpoint").notNull(),
  clientId: text("client_id").notNull(),
  resource: text("resource").notNull(),
  bundleSealed: text("bundle_sealed").notNull(),
  connectedAt: integer("connected_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const oauthConnectors = sqliteTable("oauth_connectors", {
  connectorId: text("connector_id")
    .primaryKey()
    .references((): AnySQLiteColumn => connectorNames.connectorId, { onDelete: "cascade" }),
  url: text("url").notNull(),
});

export const offerTries = sqliteTable("offer_tries", {
  turnId: text("turn_id").primaryKey(),
  failedTries: integer("failed_tries").notNull(),
});

export const openrouterAuthorizationCompletions = sqliteTable("openrouter_authorization_completions", {
  openrouterAuthorizationId: text("openrouter_authorization_id")
    .primaryKey()
    .references((): AnySQLiteColumn => openrouterAuthorizations.openrouterAuthorizationId, { onDelete: "cascade" }),
  completedAt: integer("completed_at").notNull(),
});

export const openrouterAuthorizationExchanges = sqliteTable("openrouter_authorization_exchanges", {
  openrouterAuthorizationId: text("openrouter_authorization_id")
    .primaryKey()
    .references((): AnySQLiteColumn => openrouterAuthorizations.openrouterAuthorizationId, { onDelete: "cascade" }),
  exchangeDueAt: integer("exchange_due_at").notNull(),
});

export const openrouterAuthorizationFailures = sqliteTable("openrouter_authorization_failures", {
  openrouterAuthorizationId: text("openrouter_authorization_id")
    .primaryKey()
    .references((): AnySQLiteColumn => openrouterAuthorizations.openrouterAuthorizationId, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  detail: text("detail").notNull(),
  failedAt: integer("failed_at").notNull(),
});

export const openrouterAuthorizationWaits = sqliteTable("openrouter_authorization_waits", {
  openrouterAuthorizationId: text("openrouter_authorization_id")
    .primaryKey()
    .references((): AnySQLiteColumn => openrouterAuthorizations.openrouterAuthorizationId, { onDelete: "cascade" }),
  authorizeUrl: text("authorize_url").notNull(),
  verifierSealed: text("verifier_sealed").notNull(),
  callbackDueAt: integer("callback_due_at").notNull(),
});

export const openrouterAuthorizations = sqliteTable("openrouter_authorizations", {
  openrouterAuthorizationId: text("openrouter_authorization_id").primaryKey(),
  principalId: text("principal_id").notNull(),
  secretSetId: text("secret_set_id").notNull(),
  keyLabel: text("key_label").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const personaConnectors = sqliteTable(
  "persona_connectors",
  {
    personaId: text("persona_id")
      .notNull()
      .references((): AnySQLiteColumn => personas.personaId, { onDelete: "cascade" }),
    connectorId: text("connector_id")
      .notNull()
      .references((): AnySQLiteColumn => connectorNames.connectorId),
  },
  (table) => [
    primaryKey({ columns: [table.personaId, table.connectorId] }),
    index("persona_connectors_connector").on(table.connectorId),
  ],
);

export const personaFiles = sqliteTable(
  "persona_files",
  {
    personaId: text("persona_id")
      .notNull()
      .references((): AnySQLiteColumn => personas.personaId, { onDelete: "cascade" }),
    path: text("path").notNull(),
    digest: text("digest").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    mediaType: text("media_type").notNull().default(sql`'application/octet-stream'`),
  },
  (table) => [primaryKey({ columns: [table.personaId, table.path] })],
);

export const personaMaxIdle = sqliteTable("persona_max_idle", {
  personaId: text("persona_id")
    .primaryKey()
    .references((): AnySQLiteColumn => personas.personaId, { onDelete: "cascade" }),
  maxIdleSeconds: integer("max_idle_seconds").notNull(),
});

export const personaSecretSets = sqliteTable(
  "persona_secret_sets",
  {
    personaId: text("persona_id")
      .notNull()
      .references((): AnySQLiteColumn => personas.personaId, { onDelete: "cascade" }),
    secretSetId: text("secret_set_id")
      .notNull()
      .references((): AnySQLiteColumn => secretSets.secretSetId),
  },
  (table) => [
    primaryKey({ columns: [table.personaId, table.secretSetId] }),
    index("persona_secret_sets_by_set").on(table.secretSetId, table.personaId),
  ],
);

export const personaSessionLifecycle = sqliteTable("persona_session_lifecycle", {
  personaId: text("persona_id")
    .primaryKey()
    .references((): AnySQLiteColumn => personas.personaId, { onDelete: "cascade" }),
  idleSeconds: integer("idle_seconds"),
  suspendedSeconds: integer("suspended_seconds"),
  stoppedSeconds: integer("stopped_seconds"),
});

export const personaTools = sqliteTable(
  "persona_tools",
  {
    personaId: text("persona_id")
      .notNull()
      .references((): AnySQLiteColumn => personas.personaId, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    toolId: text("tool_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.personaId, table.position] }), unique().on(table.personaId, table.toolId)],
);

export const personas = sqliteTable(
  "personas",
  {
    personaId: text("persona_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    harness: text("harness").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    boxMemoryMib: integer("box_memory_mib").notNull().default(sql`2048`),
    boxRetention: text("box_retention").notNull().default(sql`'Auto'`),
    tumpelMcp: integer("tumpel_mcp").notNull().default(sql`0`),
    boxDiskMib: integer("box_disk_mib").notNull().default(sql`131072`),
  },
  (table) => [uniqueIndex("personas_name").on(table.name)],
);

export const prebuildBaseImages = sqliteTable("prebuild_base_images", {
  imageDigest: text("image_digest").primaryKey(),
  kernelDigest: text("kernel_digest").notNull(),
  manifestDigest: text("manifest_digest").notNull(),
  releasedAt: integer("released_at").notNull(),
});

export const prebuildConfigurationFailedKeys = sqliteTable("prebuild_configuration_failed_keys", {
  prebuildConfigurationId: text("prebuild_configuration_id")
    .primaryKey()
    .references((): AnySQLiteColumn => prebuildConfigurationFailures.prebuildConfigurationId, { onDelete: "cascade" }),
  inputDigest: text("input_digest").notNull(),
  guestImageDigest: text("guest_image_digest").notNull(),
});

export const prebuildConfigurationFailures = sqliteTable("prebuild_configuration_failures", {
  prebuildConfigurationId: text("prebuild_configuration_id")
    .primaryKey()
    .references((): AnySQLiteColumn => prebuildConfigurations.prebuildConfigurationId, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  detail: text("detail").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const prebuildConfigurationSecretSets = sqliteTable(
  "prebuild_configuration_secret_sets",
  {
    prebuildConfigurationId: text("prebuild_configuration_id")
      .notNull()
      .references((): AnySQLiteColumn => prebuildConfigurations.prebuildConfigurationId, { onDelete: "cascade" }),
    secretSetId: text("secret_set_id")
      .notNull()
      .references((): AnySQLiteColumn => secretSets.secretSetId),
    position: integer("position").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.prebuildConfigurationId, table.secretSetId] }),
    unique().on(table.prebuildConfigurationId, table.position),
  ],
);

export const prebuildConfigurations = sqliteTable(
  "prebuild_configurations",
  {
    prebuildConfigurationId: text("prebuild_configuration_id").primaryKey(),
    repository: text("repository").notNull(),
    branch: text("branch").notNull(),
    automaticBuilds: integer("automatic_builds").notNull(),
    rebuildOnBaseImageChange: integer("rebuild_on_base_image_change").notNull(),
    state: text("state").notNull(),
    failedBuilds: integer("failed_builds").notNull(),
    principalId: text("principal_id").notNull(),
    onboardedAt: text("onboarded_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    hostFaults: integer("host_faults").notNull().default(sql`0`),
  },
  (table) => [unique().on(table.repository)],
);

export const prebuildKeyReads = sqliteTable(
  "prebuild_key_reads",
  {
    prebuildConfigurationId: text("prebuild_configuration_id")
      .primaryKey()
      .references((): AnySQLiteColumn => prebuildConfigurations.prebuildConfigurationId, { onDelete: "cascade" }),
    startedBy: text("started_by").notNull(),
    dueAt: integer("due_at").notNull(),
    rebuild: integer("rebuild").notNull().default(sql`0`),
  },
  (table) => [index("prebuild_key_reads_due_at").on(table.dueAt)],
);

export const prebuildRecords = sqliteTable(
  "prebuild_records",
  {
    prebuildId: text("prebuild_id").notNull().primaryKey(),
    prebuildConfigurationId: text("prebuild_configuration_id")
      .notNull()
      .references((): AnySQLiteColumn => prebuildConfigurations.prebuildConfigurationId, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => sessionRecords.sessionId),
    branch: text("branch").notNull(),
    headSha: text("head_sha").notNull(),
    inputDigest: text("input_digest").notNull(),
    guestImageDigest: text("guest_image_digest").notNull(),
    state: text("state").notNull(),
    startedBy: text("started_by").notNull(),
    startedAt: text("started_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    details: text("details").notNull(),
  },
  (table) => [unique().on(table.sessionId)],
);

export const prebuildSettings = sqliteTable("prebuild_settings", {
  singleton: integer("singleton").primaryKey(),
  failureLimit: integer("failure_limit").notNull(),
  keptBaseImages: integer("kept_base_images").notNull(),
  maxSecretSets: integer("max_secret_sets").notNull(),
});

export const pushDeliveries = sqliteTable(
  "push_deliveries",
  {
    eventId: integer("event_id").notNull(),
    pushSubscriptionId: text("push_subscription_id")
      .notNull()
      .references((): AnySQLiteColumn => pushSubscriptions.pushSubscriptionId, { onDelete: "cascade" }),
    principalId: text("principal_id").notNull(),
    repository: text("repository").notNull(),
    payload: text("payload").notNull(),
    eventCreatedAt: integer("event_created_at").notNull(),
    attempts: integer("attempts").notNull().default(sql`0`),
    dueAt: integer("due_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.pushSubscriptionId] }),
    index("push_deliveries_due").on(table.dueAt),
  ],
);

export const pushDeliveryFailures = sqliteTable(
  "push_delivery_failures",
  {
    pushSubscriptionId: text("push_subscription_id")
      .notNull()
      .references((): AnySQLiteColumn => pushSubscriptions.pushSubscriptionId, { onDelete: "cascade" }),
    eventId: integer("event_id").notNull(),
    detail: text("detail").notNull(),
    failedAt: integer("failed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.pushSubscriptionId, table.eventId] })],
);

export const pushEventDeliveries = sqliteTable(
  "push_event_deliveries",
  {
    eventId: integer("event_id")
      .notNull()
      .references((): AnySQLiteColumn => pushEvents.eventId, { onDelete: "cascade" }),
    pushSubscriptionId: text("push_subscription_id")
      .notNull()
      .references((): AnySQLiteColumn => pushSubscriptions.pushSubscriptionId, { onDelete: "cascade" }),
    attempts: integer("attempts").notNull(),
    dueAt: integer("due_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.pushSubscriptionId] }),
    index("push_event_deliveries_due").on(table.dueAt),
  ],
);

export const pushEvents = sqliteTable("push_events", {
  eventId: integer("event_id").notNull().primaryKey(),
  principalId: text("principal_id").notNull(),
  repository: text("repository").notNull(),
  payload: text("payload").notNull(),
  eventCreatedAt: integer("event_created_at").notNull(),
});

export const pushSubscriptionEvents = sqliteTable(
  "push_subscription_events",
  {
    pushSubscriptionId: text("push_subscription_id")
      .notNull()
      .references((): AnySQLiteColumn => pushSubscriptions.pushSubscriptionId, { onDelete: "cascade" }),
    event: text("event").notNull(),
  },
  (table) => [primaryKey({ columns: [table.pushSubscriptionId, table.event] })],
);

export const pushSubscriptionRetirements = sqliteTable("push_subscription_retirements", {
  pushSubscriptionId: text("push_subscription_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => pushSubscriptions.pushSubscriptionId, { onDelete: "cascade" }),
  retiredAt: integer("retired_at").notNull(),
});

export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    pushSubscriptionId: text("push_subscription_id").primaryKey(),
    principalId: text("principal_id").notNull(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    authSealed: text("auth_sealed").notNull(),
    createdAt: integer("created_at").notNull(),
    disabledAt: integer("disabled_at"),
  },
  (table) => [
    index("push_subscriptions_principal").on(table.principalId, table.createdAt, table.pushSubscriptionId),
    unique().on(table.endpoint),
  ],
);

export const queuedStartDeliveries = sqliteTable(
  "queued_start_deliveries",
  {
    sessionId: text("session_id")
      .primaryKey()
      .references((): AnySQLiteColumn => queuedStarts.sessionId, { onDelete: "cascade" }),
    triggerId: text("trigger_id").notNull(),
    deliveryId: text("delivery_id").notNull(),
  },
  (table) => [unique().on(table.triggerId, table.deliveryId)],
);

export const queuedStartSends = sqliteTable(
  "queued_start_sends",
  {
    turnId: text("turn_id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => queuedStarts.sessionId, { onDelete: "cascade" }),
    send: text("send").notNull(),
    caller: text("caller").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("queued_start_sends_session").on(table.sessionId, table.createdAt)],
);

export const queuedStartSubscriptions = sqliteTable(
  "queued_start_subscriptions",
  {
    subscriptionId: text("subscription_id").notNull().primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => queuedStarts.sessionId, { onDelete: "cascade" }),
    crewId: text("crew_id").references((): AnySQLiteColumn => crews.crewId, { onDelete: "set null" }),
    state: text("state").notNull(),
    cursorEventId: integer("cursor_event_id").notNull(),
    expiresAt: text("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    prompt: text("prompt").notNull(),
    goal: text("goal").notNull(),
    details: text("details").notNull(),
    activeSinceEventId: integer("active_since_event_id").notNull().default(sql`0`),
    promptId: text("prompt_id").notNull().default(sql`''`),
  },
  (table) => [index("queued_start_subscriptions_session").on(table.sessionId)],
);

export const queuedStarts = sqliteTable(
  "queued_starts",
  {
    sessionId: text("session_id").primaryKey(),
    turnId: text("turn_id").notNull(),
    input: text("input").notNull(),
    boxDiskMib: integer("box_disk_mib").notNull(),
    createdAt: integer("created_at").notNull(),
    failureReason: text("failure_reason"),
    failureDetail: text("failure_detail"),
    failedAt: text("failed_at"),
    updatedAt: integer("updated_at").notNull().default(sql`0`),
  },
  (table) => [
    index("queued_starts_updated").on(table.updatedAt, table.sessionId),
    index("queued_starts_created").on(table.createdAt, table.sessionId),
    unique().on(table.turnId),
  ],
);

export const recallWebhooks = sqliteTable("recall_webhooks", {
  connectorId: text("connector_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => connectorNames.connectorId, { onDelete: "cascade" }),
  origin: text("origin").notNull(),
  accountId: text("account_id").notNull(),
  webhookId: text("webhook_id").notNull(),
  secret: text("secret").notNull(),
  cursor: integer("cursor").notNull(),
});

export const rulingArbiterModels = sqliteTable("ruling_arbiter_models", {
  rulingId: text("ruling_id")
    .primaryKey()
    .references((): AnySQLiteColumn => rulings.rulingId, { onDelete: "cascade" }),
  model: text("model").notNull(),
});

export const rulingCosts = sqliteTable("ruling_costs", {
  rulingId: text("ruling_id")
    .primaryKey()
    .references((): AnySQLiteColumn => rulings.rulingId, { onDelete: "cascade" }),
  costMicroUsd: integer("cost_micro_usd").notNull(),
});

export const rulingOutcomeTurnCallers = sqliteTable("ruling_outcome_turn_callers", {
  rulingId: text("ruling_id")
    .primaryKey()
    .references((): AnySQLiteColumn => rulingOutcomes.rulingId, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  turnId: text("turn_id").notNull(),
});

export const rulingOutcomes = sqliteTable("ruling_outcomes", {
  rulingId: text("ruling_id")
    .primaryKey()
    .references((): AnySQLiteColumn => rulings.rulingId, { onDelete: "cascade" }),
  verdict: text("verdict").notNull(),
  result: text("result").notNull(),
  note: text("note").notNull(),
  recordedByPrincipalId: text("recorded_by_principal_id").notNull(),
  recordedAt: integer("recorded_at").notNull(),
});

export const rulingOverrules = sqliteTable("ruling_overrules", {
  rulingId: text("ruling_id")
    .primaryKey()
    .references((): AnySQLiteColumn => rulingOutcomes.rulingId, { onDelete: "cascade" }),
  chosenKey: text("chosen_key").notNull(),
});

export const rulingTurnCallers = sqliteTable("ruling_turn_callers", {
  rulingId: text("ruling_id")
    .primaryKey()
    .references((): AnySQLiteColumn => rulings.rulingId, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  turnId: text("turn_id").notNull(),
});

export const rulings = sqliteTable(
  "rulings",
  {
    rulingId: text("ruling_id").primaryKey(),
    arbiterId: text("arbiter_id")
      .notNull()
      .references((): AnySQLiteColumn => arbiters.arbiterId, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    principalId: text("principal_id").notNull(),
    question: text("question").notNull(),
    pick: text("pick").notNull(),
    confidence: real("confidence").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    latencyMilliseconds: integer("latency_milliseconds").notNull(),
    documentKey: text("document_key").notNull(),
    documentDigest: text("document_digest").notNull(),
    documentSize: integer("document_size").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("rulings_by_arbiter").on(table.arbiterId, table.createdAt)],
);

export const secretCredentials = sqliteTable(
  "secret_credentials",
  {
    secretSetId: text("secret_set_id").notNull(),
    name: text("name").notNull(),
    provider: text("provider").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.secretSetId, table.name] }),
    foreignKey({
      columns: [table.secretSetId, table.name],
      foreignColumns: [secretValues.secretSetId, secretValues.name],
    }).onDelete("cascade"),
    uniqueIndex("secret_credentials_provider").on(table.secretSetId, table.provider),
  ],
);

export const secretExpiries = sqliteTable(
  "secret_expiries",
  {
    secretSetId: text("secret_set_id").notNull(),
    name: text("name").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.secretSetId, table.name] }),
    foreignKey({
      columns: [table.secretSetId, table.name],
      foreignColumns: [secretCredentials.secretSetId, secretCredentials.name],
    }).onDelete("cascade"),
  ],
);

export const secretSetGithubUsers = sqliteTable("secret_set_github_users", {
  secretSetId: text("secret_set_id")
    .primaryKey()
    .references((): AnySQLiteColumn => secretSets.secretSetId, { onDelete: "cascade" }),
  githubUserId: integer("github_user_id").notNull(),
  login: text("login").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const secretSetOrigins = sqliteTable("secret_set_origins", {
  secretSetId: text("secret_set_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => secretSets.secretSetId, { onDelete: "cascade" }),
  originSessionId: text("origin_session_id").notNull(),
  originTurnId: text("origin_turn_id").notNull(),
});

export const secretSets = sqliteTable(
  "secret_sets",
  {
    secretSetId: text("secret_set_id").primaryKey(),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    revision: integer("revision").notNull().default(sql`0`),
  },
  (table) => [unique().on(table.name)],
);

export const secretValues = sqliteTable(
  "secret_values",
  {
    secretSetId: text("secret_set_id")
      .notNull()
      .references((): AnySQLiteColumn => secretSets.secretSetId, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    sealed: text("sealed").notNull(),
    updatedAt: integer("updated_at").notNull(),
    revision: integer("revision").notNull().default(sql`0`),
  },
  (table) => [primaryKey({ columns: [table.secretSetId, table.name] })],
);

export const secretValuesPlaintext = sqliteTable("secret_values_plaintext", {
  secretSetId: text("secret_set_id"),
  name: text("name"),
  provider: text("provider"),
  value: text("value"),
  updatedAt: integer("updated_at"),
});

export const sessionDiskImages = sqliteTable("session_disk_images", {
  sessionId: text("session_id")
    .primaryKey()
    .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
  image: text("image").notNull(),
});

export const sessionLifecycleTimeouts = sqliteTable("session_lifecycle_timeouts", {
  singleton: integer("singleton").primaryKey(),
  idleSeconds: integer("idle_seconds"),
  suspendedSeconds: integer("suspended_seconds"),
  stoppedSeconds: integer("stopped_seconds"),
});

export const sessionRecordNames = sqliteTable("session_record_names", {
  name: text("name").notNull().primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
});

export const sessionRecordTags = sqliteTable(
  "session_record_tags",
  {
    tag: text("tag").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.tag, table.sessionId] })],
);

export const sessionRecords = sqliteTable(
  "session_records",
  {
    sessionId: text("session_id").notNull().primaryKey(),
    isOpen: integer("is_open").notNull(),
    state: text("state").notNull(),
    enteredAt: integer("entered_at").notNull(),
    principalId: text("principal_id").notNull(),
    personaId: text("persona_id").notNull(),
    repository: text("repository").notNull(),
    harness: text("harness").notNull(),
    harnessVersion: text("harness_version").notNull(),
    model: text("model").notNull(),
    hostId: text("host_id").notNull(),
    boxId: text("box_id").notNull(),
    boxMemoryMib: integer("box_memory_mib").notNull(),
    boxDiskMib: integer("box_disk_mib").notNull(),
    retainedDiskBytes: integer("retained_disk_bytes").notNull().default(sql`0`),
    lastLineSeq: integer("last_line_seq").notNull().default(sql`0`),
    lastTurnId: text("last_turn_id").notNull(),
    lastTurnState: text("last_turn_state").notNull(),
    lastTurnAt: integer("last_turn_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    details: text("details").notNull(),
    boot: text("boot").notNull().default(sql`'{}'`),
    nextBox: text("next_box").notNull().default(sql`'{}'`),
    refusedWakes: text("refused_wakes").notNull().default(sql`'{}'`),
    title: text("title").notNull().default(sql`''`),
  },
  (table) => [
    index("session_records_closed_persona").on(table.personaId, table.lastTurnAt).where(sql`is_open = 0`),
    index("session_records_closed_created").on(table.createdAt, table.sessionId).where(sql`is_open = 0`),
    index("session_records_closed").on(table.updatedAt, table.sessionId).where(sql`is_open = 0`),
    index("session_records_open").on(table.hostId, table.sessionId).where(sql`is_open = 1`),
  ],
);

export const smartSubscriptions = sqliteTable("smart_subscriptions", {
  sessionId: text("session_id").notNull().primaryKey(),
  foremanSessionId: text("foreman_session_id")
    .notNull()
    .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
  conditions: text("conditions").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const snapshotDeletions = sqliteTable("snapshot_deletions", {
  storageKey: text("storage_key").primaryKey(),
  attempts: integer("attempts").notNull(),
  retryAt: integer("retry_at").notNull(),
});

export const staticConnectorTokens = sqliteTable("static_connector_tokens", {
  connectorId: text("connector_id")
    .primaryKey()
    .references((): AnySQLiteColumn => staticConnectors.connectorId, { onDelete: "cascade" }),
  tokenSealed: text("token_sealed").notNull(),
  connectedAt: integer("connected_at").notNull(),
});

export const staticConnectors = sqliteTable("static_connectors", {
  connectorId: text("connector_id")
    .primaryKey()
    .references((): AnySQLiteColumn => connectorNames.connectorId, { onDelete: "cascade" }),
  url: text("url").notNull(),
});

export const subscriptionRecordTags = sqliteTable(
  "subscription_record_tags",
  {
    tag: text("tag").notNull(),
    subscriptionId: text("subscription_id")
      .notNull()
      .references((): AnySQLiteColumn => subscriptionRecords.subscriptionId, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.tag, table.subscriptionId] })],
);

export const subscriptionRecords = sqliteTable(
  "subscription_records",
  {
    subscriptionId: text("subscription_id").notNull().primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
    crewId: text("crew_id").references((): AnySQLiteColumn => crews.crewId, { onDelete: "set null" }),
    state: text("state").notNull(),
    cursorEventId: integer("cursor_event_id").notNull(),
    expiresAt: text("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    prompt: text("prompt").notNull(),
    goal: text("goal").notNull(),
    details: text("details").notNull(),
    activeSinceEventId: integer("active_since_event_id").notNull().default(sql`0`),
    promptId: text("prompt_id").notNull().default(sql`''`),
  },
  (table) => [index("subscription_records_open").on(table.sessionId).where(sql`state != 'Ended'`)],
);

export const subscriptionReports = sqliteTable("subscription_reports", {
  subscriptionId: text("subscription_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => subscriptionRecords.subscriptionId, { onDelete: "cascade" }),
  title: text("title").notNull(),
  tasks: text("tasks").notNull(),
  reportedAt: integer("reported_at").notNull(),
});

export const subscriptionSettings = sqliteTable("subscription_settings", {
  singleton: integer("singleton").primaryKey(),
  events: text("events").notNull(),
});

export const supervisorUpdateLatestFailures = sqliteTable("supervisor_update_latest_failures", {
  hostId: text("host_id").primaryKey(),
  fromSha256: text("from_sha256").notNull(),
  toSha256: text("to_sha256").notNull(),
  reason: text("reason").notNull(),
  detail: text("detail").notNull(),
  outputTail: text("output_tail").notNull(),
  failedAt: text("failed_at").notNull(),
});

export const supervisorUpdateLatestSteps = sqliteTable("supervisor_update_latest_steps", {
  hostId: text("host_id").primaryKey(),
  fromSha256: text("from_sha256").notNull(),
  toSha256: text("to_sha256").notNull(),
  releaseVersion: text("release_version").notNull(),
  boxesRunning: integer("boxes_running").notNull(),
  phase: text("phase").notNull(),
  at: text("at").notNull(),
});

export const triggerAtSchedules = sqliteTable("trigger_at_schedules", {
  triggerId: text("trigger_id")
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  at: text("at").notNull(),
});

export const triggerConditions = sqliteTable(
  "trigger_conditions",
  {
    triggerId: text("trigger_id")
      .notNull()
      .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    field: text("field").notNull(),
    value: text("value").notNull(),
  },
  (table) => [primaryKey({ columns: [table.triggerId, table.position, table.value] })],
);

export const triggerConnectorEvents = sqliteTable(
  "trigger_connector_events",
  {
    triggerId: text("trigger_id")
      .notNull()
      .primaryKey()
      .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
    connectorId: text("connector_id")
      .notNull()
      .references((): AnySQLiteColumn => connectorNames.connectorId),
    event: text("event").notNull(),
  },
  (table) => [index("trigger_connector_events_connector").on(table.connectorId, table.event)],
);

export const triggerCronSchedules = sqliteTable("trigger_cron_schedules", {
  triggerId: text("trigger_id")
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  expression: text("expression").notNull(),
  timeZone: text("time_zone").notNull(),
});

export const triggerEventLastRuns = sqliteTable("trigger_event_last_runs", {
  triggerId: text("trigger_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  firedAt: integer("fired_at").notNull(),
});

export const triggerFirings = sqliteTable(
  "trigger_firings",
  {
    triggerId: text("trigger_id").notNull(),
    deliveryId: text("delivery_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.triggerId, table.deliveryId] })],
);

export const triggerGithubEvents = sqliteTable("trigger_github_events", {
  triggerId: text("trigger_id")
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  event: text("event").notNull(),
});

export const triggerScheduleDues = sqliteTable(
  "trigger_schedule_dues",
  {
    triggerId: text("trigger_id")
      .primaryKey()
      .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
    dueAt: text("due_at").notNull(),
  },
  (table) => [index("trigger_schedule_dues_due").on(table.dueAt)],
);

export const triggerScheduleFailures = sqliteTable("trigger_schedule_failures", {
  triggerId: text("trigger_id")
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  failureCount: integer("failure_count").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const triggerScheduleLastRuns = sqliteTable("trigger_schedule_last_runs", {
  triggerId: text("trigger_id")
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  dueAt: text("due_at").notNull(),
  firedAt: integer("fired_at").notNull(),
});

export const triggerSchedulePauses = sqliteTable("trigger_schedule_pauses", {
  triggerId: text("trigger_id")
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  pausedAt: integer("paused_at").notNull(),
});

export const triggerStartRepositories = sqliteTable("trigger_start_repositories", {
  triggerId: text("trigger_id")
    .primaryKey()
    .references((): AnySQLiteColumn => triggers.triggerId, { onDelete: "cascade" }),
  repository: text("repository").notNull(),
});

export const triggers = sqliteTable(
  "triggers",
  {
    triggerId: text("trigger_id").primaryKey(),
    name: text("name").notNull(),
    source: text("source").notNull(),
    personaId: text("persona_id").notNull(),
    model: text("model").notNull(),
    prompt: text("prompt").notNull(),
    principalId: text("principal_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    modelNamed: integer("model_named").notNull().default(sql`1`),
    promptId: text("prompt_id").notNull().default(sql`''`),
    sessionTitle: text("session_title").notNull().default(sql`''`),
  },
  (table) => [unique().on(table.name)],
);

export const turnMemory = sqliteTable(
  "turn_memory",
  {
    createdAt: integer("created_at").notNull(),
    turnId: text("turn_id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
    personaId: text("persona_id").notNull(),
    repository: text("repository").notNull(),
    usedMib: integer("used_mib").notNull(),
  },
  (table) => [primaryKey({ columns: [table.createdAt, table.turnId] })],
);

export const turnRecords = sqliteTable("turn_records", {
  turnId: text("turn_id").notNull().primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
  isOpen: integer("is_open").notNull(),
  state: text("state").notNull(),
  phase: text("phase").notNull(),
  phaseAt: integer("phase_at").notNull(),
  unheldHeartbeats: integer("unheld_heartbeats").notNull().default(sql`0`),
  hostId: text("host_id").notNull(),
  boxId: text("box_id").notNull(),
  lineCount: integer("line_count").notNull().default(sql`0`),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  prompt: text("prompt").notNull(),
  details: text("details").notNull(),
  costBasis: text("cost_basis").notNull().default(sql`'NotReported'`),
  costMicroUsd: integer("cost_micro_usd").notNull().default(sql`0`),
  boot: text("boot").notNull().default(sql`'{}'`),
  takesSteers: integer("takes_steers").notNull().default(sql`0`),
  boxMemory: text("box_memory").notNull().default(sql`'{}'`),
  readyAt: integer("ready_at").notNull().default(sql`0`),
  deliveredEvents: text("delivered_events").notNull().default(sql`'[]'`),
  work: text("work").notNull().default(sql`'{}'`),
  cancelledBy: text("cancelled_by").notNull().default(sql`'{}'`),
});

export const turnSteers = sqliteTable(
  "turn_steers",
  {
    turnId: text("turn_id")
      .notNull()
      .references((): AnySQLiteColumn => turnRecords.turnId, { onDelete: "cascade" }),
    steerId: text("steer_id").notNull(),
    prompt: text("prompt").notNull(),
    delivered: integer("delivered").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.turnId, table.steerId] })],
);

export const wakeSchedules = sqliteTable(
  "wake_schedules",
  {
    triggerId: text("trigger_id").notNull().primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
    name: text("name").notNull(),
    state: text("state").notNull(),
    dueAt: text("due_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    details: text("details").notNull(),
    sessionTitle: text("session_title").notNull().default(sql`''`),
  },
  (table) => [
    index("wake_schedules_session").on(table.sessionId, table.createdAt, table.triggerId),
    unique().on(table.name),
  ],
);

export const wakeTriggerLastRuns = sqliteTable("wake_trigger_last_runs", {
  triggerId: text("trigger_id")
    .notNull()
    .primaryKey()
    .references((): AnySQLiteColumn => wakeTriggers.triggerId, { onDelete: "cascade" }),
  firedAt: integer("fired_at").notNull(),
});

export const wakeTriggers = sqliteTable(
  "wake_triggers",
  {
    triggerId: text("trigger_id").notNull().primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references((): AnySQLiteColumn => sessionRecords.sessionId, { onDelete: "cascade" }),
    wakeName: text("wake_name").notNull(),
    name: text("name").notNull(),
    source: text("source").notNull(),
    event: text("event").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    details: text("details").notNull(),
  },
  (table) => [unique().on(table.name)],
);

export const webhookEndpointEvents = sqliteTable(
  "webhook_endpoint_events",
  {
    webhookEndpointId: text("webhook_endpoint_id")
      .notNull()
      .references((): AnySQLiteColumn => webhookEndpoints.webhookEndpointId, { onDelete: "cascade" }),
    event: text("event").notNull(),
  },
  (table) => [primaryKey({ columns: [table.webhookEndpointId, table.event] })],
);

export const webhookEndpoints = sqliteTable("webhook_endpoints", {
  webhookEndpointId: text("webhook_endpoint_id").primaryKey(),
  url: text("url").notNull(),
  startEventId: integer("start_event_id").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const webhookFailings = sqliteTable("webhook_failings", {
  webhookEndpointId: text("webhook_endpoint_id")
    .primaryKey()
    .references((): AnySQLiteColumn => webhookEndpoints.webhookEndpointId, { onDelete: "cascade" }),
  detail: text("detail").notNull(),
  failingSince: text("failing_since").notNull(),
});
