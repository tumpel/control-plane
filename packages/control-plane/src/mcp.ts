import {
  ApiKeyMemberSchema,
  ApiKeyUpdateSchema,
  ArbiterCreateSchema,
  ArbiterListQuerySchema,
  ArbiterPathSchema,
  ArbiterUpdateSchema,
  BulkSessionEditSchema,
  ClaudeSetupListQuerySchema,
  ClaudeSetupPathSchema,
  ClaudeSetupStartSchema,
  ConfigApiKeySchema,
  ConfigSecretSetSchema,
  ConfigSecretValueSchema,
  ConfigSecretVariableSchema,
  ConfigSubscriptionTokenSchema,
  ConnectionListQuerySchema,
  ConnectorListQuerySchema,
  ConnectorPathSchema,
  ConnectorUpdateSchema,
  ConnectorWritePathSchema,
  CredentialFileUpdateSchema,
  CredentialHandoverListQuerySchema,
  CrewCreateSchema,
  CrewListQuerySchema,
  CrewPathSchema,
  CrewUpdateSchema,
  DeploymentLimitsPatchSchema,
  DeviceListQuerySchema,
  DevicePathSchema,
  DraftTriggerTestSchema,
  EditPersonaFilePatchSchema,
  EnrolmentTokenListQuerySchema,
  EnrolmentTokenMintSchema,
  EnrolmentTokenPathSchema,
  EventQuerySchema,
  GitHubInstallationListQuerySchema,
  GitHubInstallationPathSchema,
  GitHubIssueListQuerySchema,
  GitHubRepositoryListQuerySchema,
  GitHubRepositoryPathSchema,
  HarnessListQuerySchema,
  HostLabelsPatchSchema,
  HostLabelsSchema,
  HostListQuerySchema,
  HostPatchSchema,
  HostPathSchema,
  HostUsageListQuerySchema,
  InvitationCreateSchema,
  InvitationListQuerySchema,
  InvitationPathSchema,
  MemberPathSchema,
  MetricPathSchema,
  MetricSeriesQuerySchema,
  MetricTurnQuerySchema,
  MetricWindowSchema,
  MistralSignInPathSchema,
  MistralSignInStartSchema,
  OAuthConnectorCreateSchema,
  OAuthGrantListQuerySchema,
  OAuthGrantPathSchema,
  OpenRouterAuthorizationPathSchema,
  OpenRouterAuthorizationStartSchema,
  PersonaCreateSchema,
  PersonaFilePatchKindSchema,
  PersonaFileUploadRequestSchema,
  PersonaListQuerySchema,
  PersonaPatchSchema,
  PersonaPathSchema,
  PersonaUpdateSchema,
  PrebuildConfigurationCreateSchema,
  PrebuildConfigurationPatchSchema,
  PrebuildConfigurationPathSchema,
  PrebuildConfigurationStatusSetSchema,
  PrebuildPathSchema,
  PrebuildPreviewOfSuppliedSchema,
  PrebuildPreviewSourceSchema,
  PrebuildSettingsPatchSchema,
  PrebuildTemplateListQuerySchema,
  PrebuildTemplatePullRequestOpenSchema,
  PrebuildTemplatePullRequestQuerySchema,
  PrebuildTemplateVersionPathSchema,
  PrincipalListQuerySchema,
  ProblemSchema,
  PutPersonaFilePatchSchema,
  RemovePersonaFilePatchSchema,
  RulingListQuerySchema,
  RulingOutcomeWriteSchema,
  RulingPathSchema,
  RulingRequestSchema,
  SecretMemberPathSchema,
  SecretSetListQuerySchema,
  SecretSetPatchSchema,
  SecretSetPathSchema,
  SecretVariableMemberSchema,
  SecretVariableUpdateSchema,
  SessionLifecycleTimeoutsSchema,
  SessionPatchSchema,
  SessionPathSchema,
  SessionStartFromIssueSchema,
  SessionStartSchema,
  SessionStopQuerySchema,
  SessionTagsPatchSchema,
  SessionTagsSchema,
  SmartSubscriptionSetSchema,
  SnapshotListQuerySchema,
  SnapshotPathSchema,
  StaticConnectorCreateSchema,
  SteerCreateSchema,
  SteerListQuerySchema,
  StopFailureListQuerySchema,
  StoredTriggerTestSchema,
  StoredWakeTriggerSetSchema,
  SubscriptionCreateSchema,
  SubscriptionListQuerySchema,
  SubscriptionPathSchema,
  SubscriptionPauseSchema,
  SubscriptionSettingsSchema,
  SubscriptionTokenMemberSchema,
  SubscriptionTokenUpdateSchema,
  TenantConfigApplySchema,
  TenantConfigPlanRequestSchema,
  TenantLimitsSetSchema,
  TranscriptQuerySchema,
  TriggerCreateSchema,
  TriggerListQuerySchema,
  TriggerPatchSchema,
  TriggerPathSchema,
  TurnListQuerySchema,
  TurnPathSchema,
  TurnSendSchema,
  WakeTriggerSetSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import manifest from "../package.json";
import { issues, type Problem, readBoundedJson } from "./http";
import { SessionListQueryWithLegacyFilters } from "./sessions";
import {
  PagedPrebuildConfigurationListQuerySchema,
  PagedPrebuildListQuerySchema,
  PagedSessionStatusQuerySchema,
} from "./tenant-api.ts";

const MODERN_VERSION = "2026-07-28";
const LATEST_LEGACY = "2025-11-25";
const LEGACY_VERSIONS = [LATEST_LEGACY, "2025-06-18", "2025-03-26", "2024-11-05"];
const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const BASE64_SENTINEL = /^=\?base64\?(.*)\?=$/;

const SERVER_INFO = { name: "tumpel", version: manifest.version };

const INSTRUCTIONS =
  "tumpel runs coding harness sessions on machines your tenant owns. Start here:\n1. tumpel_whoami: check the endpoint, tenant and caller you act as.\n2. tumpel_persona_list: pick the persona a session runs, its harness and secret sets. tumpel_persona_create takes a secretSetId from tumpel_secret_set_list. Send secretSetIds to attach several sets.\n3. tumpel_session_start: start a session with a persona, a first prompt and the repository as https://github.com/owner/name. Leave model out: the session then runs the model the persona's harness settings file sets, or the harness's own default. Name a model only to override that.\n4. tumpel_transcript_read with compact true follows the turn, and tumpel_turn_get reads its state; tumpel_turn_send sends the next prompt, tumpel_session_stop frees the box. Never wait for a turn inside your own turn: end your turn and let a subscription event wake you when it ends.\n5. For a long job, such as working through a list of issues, start a session, then give it a subscription with tumpel_subscription_create: the plan, the goal, the crew tags and an expiry, optionally the events to react to, plus the crew it belongs to as crewId and the issue, pull request or tracker item it delivers as spineItem when there is one. Each listed event of its crew, the sessions that carry those tags, then becomes a new turn of that session. Without events it gets the tenant's default list, which tumpel_subscription_settings_get reads. Whatever the list says, the session always hears when a turn or session of its crew fails (TurnFailed, SessionFailed), when a crew session stops and nothing in Tumpel starts it again (SessionAtRest), and when a trigger could not wake one (TriggerStartRefused). A crew session that goes on by itself, for example because a trigger or schedule wakes it, gives no SessionAtRest. A crew session with an active subscription of its own is heard only in those cases, and only by the session whose turn started it. To wake when something in particular holds, a session sets conditions on a crew session that one of its own turns started, with tumpel_session_set_smart_subscriptions, right after it starts it. An arbiter or a regex judges them after every finished turn. A yes or an unsure wakes it with TurnJudged. When every verdict is no it sleeps on until the crew session stops, as long as its list leaves out TurnCompleted. An arbiter condition such as 'the goal is met' sends the crew session's prompt, goal and transcript to the arbiter's model.\n6. To start a session whenever something happens on GitHub, such as a pull request leaving draft, a push, a commit status or a label on an issue, create a trigger with tumpel_trigger_create: the event type, conditions on the webhook payload, a persona and a prompt with {{field}} placeholders. Check it first on a sample payload with tumpel_trigger_test. Tumpel only listens, so the prompt tells the session how to report back. Only an Owner creates a GitHub trigger that starts sessions. A session may create a trigger targeting itself with sessionId, which sends it one turn and then deletes itself.\nA session with a subscription gives heavy work to crew sessions it starts with tumpel_session_start, which inherit its crew tags, then ends its turn: crew events wake it, so it never sleeps or polls inside a turn. It keeps each crew task small enough to finish well inside the turn limit, and when a crew turn ends TurnTimedOut it splits the work and resends it. It arms auto-merge on a crew pull request only after the review has passed, unless the repository ruleset requires the review check. It pauses with tumpel_subscription_pause and a short message when it needs a decision, which is recorded as QuestionAsked, and calls tumpel_subscription_complete once the goal holds. An agent inside a tumpel box never creates or resumes a subscription; it tells its person, who sets it up.\nA Foreman waiting on a crew pull request sets its wake triggers after the pull request is pushed, all in one tumpel_session_set_wake_triggers call on its own session with one wake name per pull request, such as pr-<n>: one trigger per thing it waits on, such as a status with context agent-review and state success, failure or error on the head sha, a check_suite completed by github-actions on the head sha or a pull_request_review submitted on the pull request, plus a pull_request trigger for synchronize and closed, so pushes, merge and close wake it too. Each trigger's prompt names the pull request and the {{field}} values the Foreman needs. It then reads the current state once with gh. It ends its turn and never polls. When it wakes, it reads the pull request before acting. A trigger that fired is gone. On a push, or while it still waits, it sends the whole list again under the same wake name, which replaces the old triggers. Once it is done, it sends an empty list. When a session arms a trigger from a turn, its active subscription receives a refused send. A refused send to a crew session reaches it too. Read other trigger refusals with tumpel_events_list. Archiving the target ends its subscriptions and deletes its triggers. Stopping it keeps its open subscriptions and its triggers, and deletes the triggers once no subscription is open.\nA turn that must run again later never waits inside its turn: it schedules a wake-up with tumpel_trigger_create, a Schedule trigger that sends its own session the prompt at the time, and ends its turn. A turn whose work outlives its box hands the work over instead: a handover starts a fresh session that reads the old transcript with tumpel_transcript_read. Leave what the next run must know in the prompt: it goes as written, and nothing reads the old transcript for you.\nAn Owner can give a wake-up call persona a Cron trigger to check which sessions can resume after a usage limit resets.\nIf a turn fails, tumpel_turn_failure says why and what to do. Secret values and sign-in codes never pass through MCP; a person enters them in the dashboard or on the CLI, and a turn in a box with tumpel on PATH creates its own secret set and writes or removes its members with tumpel secret-set set-member --stdin using TUMPEL_ENDPOINT and TUMPEL_TOKEN_URL. A turn attaches only secret sets its own session owns.\nThe turn token cannot create gists: publish reports as committed repository files or as issue or pull request comments.\n\nIf a start or send is refused, use the problem code. For ImageNotReleased, tell the person. For CredentialExpired, ask the person to renew the credential. If no host can take the box now, the start returns a Queued session that runs once one can. While every host that fits the box is paused, the start stays Queued until a person resumes one. If no host can ever take the box, the start is refused NoHostAvailable. Tell the person. For a send refused PoolExhausted, NoHostAvailable, HostDegraded or HostOffline, end the turn. A CapacityAvailable event wakes the session only if its active subscription lists CapacityAvailable. If the session has no such subscription, tell the person why the send was refused before ending the turn. Never retry the start or send in a loop.";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;
const UNAUTHORIZED = -32001;

export type ToolResult = { ok: true; text: string } | { ok: false; error: string };

export type Dispatch = (request: Request) => Promise<Response>;

export type Authorize = () => Promise<Dispatch | Response>;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface ToolDefinition {
  name: string;
  description: string;
  input: z.ZodType<Record<string, unknown>>;
  request: { method: Method; path: string; query?: string[] } | null;
  answer: "rest" | "configSecretSet" | "memberCommand" | "connectorTokenCommand";
}

const DONE: Record<string, string> = {
  tumpel_devices_revoke: "Device signed out",
  tumpel_member_remove: "Member removed",
  tumpel_invitation_revoke: "Invitation revoked",
  tumpel_host_revoke_token: "Enrolment token revoked",
  tumpel_host_remove: "Host removed",
  tumpel_persona_delete: "Persona deleted",
  tumpel_crew_delete: "Crew deleted",
  tumpel_arbiter_delete: "Arbiter deleted",
  tumpel_subscription_delete: "Subscription deleted",
  tumpel_trigger_delete: "Trigger deleted",
  tumpel_github_delete: "GitHub installation removed",
  tumpel_oauth_grant_revoke: "OAuth grant revoked",
  tumpel_secret_set_delete: "Secret set deleted",
  tumpel_connector_delete: "Connector deleted",
};

const connectorTokenCommand = (args: z.infer<typeof ConnectorPathSchema>): string =>
  `Connector tokens never pass through MCP and this tool writes nothing. Pipe the token into this command on your machine: tumpel connector set-token ${args.connectorId} --stdin`;

const REPOSITORY_FORMAT =
  "The GitHub repository, as https://github.com/owner/name; owner/name and github.com/owner/name are accepted too.";

const NO_ARGUMENTS = z.object({});

const TRIGGER_TEST = z
  .object({
    kind: z.enum(["Stored", "Draft"]),
    triggerId: StoredTriggerTestSchema.shape.triggerId.optional(),
    trigger: DraftTriggerTestSchema.shape.trigger.optional(),
    payload: StoredTriggerTestSchema.shape.payload,
  })
  .strict();

const KEY_NAMES_ONLY = ConfigSecretSetSchema.extend({
  secrets: z.array(
    z.discriminatedUnion("kind", [
      ConfigSecretVariableSchema.strict(),
      ConfigApiKeySchema.strict(),
      ConfigSubscriptionTokenSchema.strict(),
    ]),
  ),
}).strict();

const KEY_NAMES_RULE =
  "Secret values never pass through MCP; they arrive through the dashboard, the OAuth connections, tumpel config apply or tumpel secret-set set-member --stdin on the CLI. This tool writes nothing: each member names its kind (Variable, ApiKey, or SubscriptionToken with its expiresAt), a provider for a credential, and only the environment variable (valueFrom.env) its value is read from, which the server cannot resolve. Returns the entry to put in secretSets of the tenant config file; export each named variable on your machine and run tumpel config apply <file>, which writes the values.";

const MEMBER_WITHOUT_VALUE = SecretSetPathSchema.extend({
  member: z.discriminatedUnion("kind", [
    SecretVariableMemberSchema.strict(),
    ApiKeyMemberSchema.strict(),
    SubscriptionTokenMemberSchema.strict(),
  ]),
}).strict();

const PATCH_WITHOUT_VALUES = SecretSetPathSchema.extend({
  name: SecretSetPatchSchema.shape.name,
  secrets: z
    .array(
      z.discriminatedUnion("kind", [
        SecretVariableUpdateSchema.omit({ value: true }).strict(),
        ApiKeyUpdateSchema.omit({ value: true }).strict(),
        SubscriptionTokenUpdateSchema.omit({ value: true }).strict(),
        CredentialFileUpdateSchema.omit({ value: true }).strict(),
      ]),
    )
    .optional(),
}).strict();

const memberCommand = (args: z.infer<typeof MEMBER_WITHOUT_VALUE>): string => {
  const { member } = args;
  const kind = member.kind.replace(/\B([A-Z])/g, "-$1").toLowerCase();
  const flags = [`--name ${member.name}`];
  if (member.kind !== "Variable") flags.push(`--provider ${member.provider}`);
  if (member.kind === "SubscriptionToken") flags.push(`--expires-at ${member.expiresAt}`);
  return `Secret values never pass through MCP and this tool writes nothing. Pipe the value of ${member.name} into this command from your machine, or from a turn of the session that owns the set: tumpel secret-set set-member ${kind} ${args.secretSetId} ${flags.join(" ")} --stdin`;
};

const NO_SECRET_VALUES = TenantConfigApplySchema.extend({
  secretValues: z
    .array(ConfigSecretValueSchema.pick({ env: true }).strict())
    .max(
      0,
      "secret values never pass through MCP; they arrive through the dashboard, the OAuth connections, tumpel config apply or tumpel secret-set set-member --stdin on the CLI",
    ),
});

const rest = (
  name: string,
  method: Method,
  path: string,
  input: z.ZodType<Record<string, unknown>>,
  description: string,
): ToolDefinition => ({
  name,
  description,
  input,
  request: { method, path },
  answer: "rest",
});

export const TOOLS: ToolDefinition[] = [
  {
    name: "tumpel_whoami",
    description:
      "Name the endpoint you signed in to, the tenant and principal this connector acts as, the caller (Person or Turn), and whether you are an operator, who may change the limits of the deployment. Returns {endpoint, tenant, principal, caller, operator}.",
    input: NO_ARGUMENTS,
    request: { method: "GET", path: "/v1/whoami" },
    answer: "rest",
  },
  rest("tumpel_devices_list", "GET", "/v1/devices", DeviceListQuerySchema, "List the devices signed in as you."),
  rest(
    "tumpel_devices_revoke",
    "DELETE",
    "/v1/devices/{deviceId}",
    DevicePathSchema,
    "Sign a device out; its token stops working at once.",
  ),
  rest(
    "tumpel_tenants",
    "GET",
    "/v1/whoami/tenants",
    NO_ARGUMENTS,
    "List every tenant you belong to, with your role there. Returns {tenant, role, createdAt}. This connector acts in one of them; to act in another, connect again and choose it on the consent page.",
  ),
  rest(
    "tumpel_member_list",
    "GET",
    "/v1/members",
    PrincipalListQuerySchema,
    "List the people of the tenant. Returns principalId, tenantId, email and role (Owner or Member).",
  ),
  rest(
    "tumpel_member_remove",
    "DELETE",
    "/v1/members/{principalId}",
    MemberPathSchema,
    "Remove a person from the tenant and sign out their devices and tokens there. Owner only; refused LastOwner for the tenant's last Owner.",
  ),
  rest(
    "tumpel_invitation_create",
    "POST",
    "/v1/invitations",
    InvitationCreateSchema,
    "Invite an email to the tenant as Owner or Member for seven days. Owner only. Returns {invitation, acceptUrl}. No email is sent: give acceptUrl to the invitee, who opens it signed in to Cloudflare Access as that email. acceptUrl is shown only now.",
  ),
  rest(
    "tumpel_invitation_list",
    "GET",
    "/v1/invitations",
    InvitationListQuerySchema,
    "List the tenant's open invitations.",
  ),
  rest(
    "tumpel_invitation_revoke",
    "DELETE",
    "/v1/invitations/{invitationId}",
    InvitationPathSchema,
    "Revoke an open invitation; its link stops working. Owner only.",
  ),
  rest(
    "tumpel_host_mint_token",
    "POST",
    "/v1/enrolment-tokens",
    EnrolmentTokenMintSchema,
    "Mint a one-time enrolment token for a new host; expiresInSeconds is how long the token enrols a host. Returns {enrolmentToken, token, installCommand}. The token is shown once. installCommand holds no token and reads it from stdin: run installCommand on the new x86_64 host with the token on stdin; it downloads the supervisor, installs it and enrols the host.",
  ),
  rest(
    "tumpel_host_list_tokens",
    "GET",
    "/v1/enrolment-tokens",
    EnrolmentTokenListQuerySchema,
    "List the tenant's unused, unexpired enrolment tokens, without their token values. Returns enrolmentTokenId, principalId, expiresAt and createdAt.",
  ),
  rest(
    "tumpel_host_revoke_token",
    "DELETE",
    "/v1/enrolment-tokens/{enrolmentTokenId}",
    EnrolmentTokenPathSchema,
    "Revoke an unused enrolment token; no host can enrol with it.",
  ),
  rest(
    "tumpel_host_list",
    "GET",
    "/v1/hosts",
    HostListQuerySchema,
    "List the tenant's hosts with their presence and configured runtime overrides. State is Enrolled, Online, Offline or Revoked.",
  ),
  rest(
    "tumpel_host_list_usage",
    "GET",
    "/v1/hosts/usage",
    HostUsageListQuerySchema,
    "List the box slots and last reported usage of each host of the tenant that has connected since it enrolled and is not revoked. Returns hostId, boxCapacity, boxesRunning (its boxes that run a turn or a Claude setup, and any other box the host still holds), boxesWarm (its Idle and Stopping boxes), freeSlots (the smaller of its unused box slots and the default-size boxes that still fit its memory and disk reservation limits), loadAverage, memoryAvailableMib, the disk and memory budgets and what boxes hold of them, with the memory of boxes offered since its last report counted as held, and updatedAt, when the last Hello or Heartbeat arrived.",
  ),
  rest(
    "tumpel_host_get",
    "GET",
    "/v1/hosts/{hostId}",
    HostPathSchema,
    "Read one host with its presence, labels, configured runtime overrides and the latest supervisor update it reported.",
  ),
  rest(
    "tumpel_host_patch",
    "PATCH",
    "/v1/hosts/{hostId}",
    HostPathSchema.extend(HostPatchSchema.shape).strict(),
    "Change a host's name, its memoryOversubscriptionPercent (0 to 100: how far past its memory budget later admissions may reserve), its diskOversubscriptionPercent (0 to 300: the same for its disk budget), its placement (Paused: the host takes no new boxes while its running boxes finish; Open: it takes new boxes again and waiting work wakes), its weight (-10 to 10, 0 when never set: new sessions go to the host with the lowest busyness, and each point lowers it by 0.4), or the fields you name in its runtime overrides.",
  ),
  rest(
    "tumpel_host_revoke",
    "POST",
    "/v1/hosts/{hostId}/revoke",
    HostPathSchema,
    "Revoke a host: it takes no new work, its idle sessions move off it, and its running turns get up to four hours to finish and snapshot while it stays connected. Then its channel closes and it cannot connect again, and a session still running on it fails.",
  ),
  rest(
    "tumpel_host_remove",
    "DELETE",
    "/v1/hosts/{hostId}",
    HostPathSchema,
    "Remove a host: revoke it, closing its channel, then delete it with its labels and usage so it leaves the host list. A host already revoked, also by an interrupted revoke, is revoked again first.",
  ),
  rest(
    "tumpel_host_set_labels",
    "PUT",
    "/v1/hosts/{hostId}/labels",
    HostPathSchema.extend(HostLabelsSchema.shape),
    "Replace every label of a host.",
  ),
  rest(
    "tumpel_host_patch_labels",
    "PATCH",
    "/v1/hosts/{hostId}/labels",
    HostPathSchema.extend(HostLabelsPatchSchema.shape),
    "Add the labels in add and remove the labels in remove; every other label of the host stays.",
  ),
  rest(
    "tumpel_harness_list",
    "GET",
    "/v1/harnesses",
    HarnessListQuerySchema,
    "List the harnesses, the version of each that the current release carries, and the credentials they accept. Listed gives suggested models for a credential. ProviderChecked leaves model selection to the provider.",
  ),
  rest(
    "tumpel_limits_get",
    "GET",
    "/v1/limits",
    NO_ARGUMENTS,
    "Read the limits the tenant runs under. Returns {source, limits, own, profile, signals}. limits holds what counts: writes and reads for each session, device or sign-in, webhookDeliveries for each source, hostFrames for each host, usage, the budgets the whole tenant shares, and wakeTriggersPerSession and wakeTriggersPerTenant, how many GitHub and connector triggers may wait to wake one session and all sessions together. Every one has a soft and a hard value; a rate is {perMinute, burst}, and a wake-up trigger limit is one number. Past the hard value it refuses. Past the soft value it leaves a warning. own holds what an Owner set, which a lower ceiling may cap. source is Free or Configured for the preset of the tenant's tier, or Custom once an Owner set a limit. profile holds the hard values in the older shape. signals are the latest 20 warnings, newest first; SoftLimitPassed names the client that passed a limit and its calls, and WakeTriggersNearLimit the session whose new triggers passed a wake-up trigger limit and the sessions that hold most.",
  ),
  rest(
    "tumpel_limits_set",
    "PUT",
    "/v1/limits",
    TenantLimitsSetSchema,
    "Set limits of the tenant, Owner only. Name the limits to change, each complete with its soft and hard value, such as {writes: {soft: {perMinute, burst}, hard: {perMinute, burst}}} or {wakeTriggersPerTenant: {soft, hard}}; every limit left out stays. A lower wake-up trigger limit removes no trigger. usage replaces the whole list of budgets. Pass {reset: true} to drop the tenant's own limits. A complete profile in the older shape (writesPerMinute, hostFramesPerMinute, usage) sets hard values. Refused InvalidRequest past the deployment's ceiling or with a soft value over its hard one, and AboveFreeTier for a Free tenant past the Free preset. It counts from the next request, and on a connected host within about a minute.",
  ),
  rest(
    "tumpel_deployment_limits_get",
    "GET",
    "/v1/deployment-limits",
    NO_ARGUMENTS,
    "Read the default limits of this deployment. Returns {defaultTier, free, configured, ceiling}: free and configured are the presets a tenant of that tier starts from, and ceiling is the most an Owner may set. Any signed-in caller may read them.",
  ),
  rest(
    "tumpel_deployment_limits_set",
    "PATCH",
    "/v1/deployment-limits",
    DeploymentLimitsPatchSchema,
    "Change the default limits or the ceiling of this deployment, operator only: name the limits to change under free, configured or ceiling, each complete with its soft and hard value, and every other value stays. A lower ceiling also lowers what counts for every tenant past it. Refused OperatorRequired for everyone who is not an Owner signed in to the tenant that runs this deployment, and for every session. It counts for every tenant within about a minute.",
  ),
  rest(
    "tumpel_session_lifecycle_get",
    "GET",
    "/v1/session-lifecycle",
    NO_ARGUMENTS,
    "Read the tenant's session lifecycle timeouts. Returns {timeouts, resolved}: timeouts holds the seconds the tenant sets, idleSeconds from Idle to Suspended, suspendedSeconds from Suspended to Stopped and stoppedSeconds from Stopped to Archived, and resolved holds what a persona that sets none gets, with the defaults filled in. A persona's own timeouts override the tenant's.",
  ),
  rest(
    "tumpel_session_lifecycle_set",
    "PUT",
    "/v1/session-lifecycle",
    SessionLifecycleTimeoutsSchema,
    "Replace the tenant's session lifecycle timeouts, Owner only: idleSeconds, suspendedSeconds and stoppedSeconds, each at least 1. A field left out falls back to the default. A session takes the new value from the next state it enters. Returns {timeouts, resolved} as tumpel_session_lifecycle_get does. A Member is refused OwnerRequired.",
  ),
  rest(
    "tumpel_release_current",
    "GET",
    "/v1/releases/current",
    NO_ARGUMENTS,
    "Read the current release: releaseVersion, commit, channelProtocolVersion, the supervisor binary of each architecture and the guest image of each harness version and architecture. A session is placed only on a host whose architecture has an image of its harness version here.",
  ),
  rest(
    "tumpel_persona_create",
    "POST",
    "/v1/personas",
    PersonaCreateSchema,
    "Create a persona: the harness its sessions run, secretSetId from the sets its sessions use, and secretSetIds when attaching several sets, connectorIds, the connectors its sessions get ([] for none), the harness's own config files at paths the harness catalog accepts, each Inline (base64 content, up to 65536 bytes) or Stored (digest and sizeBytes of an uploaded file), optionally boxMemoryMib, the memory of each box its sessions boot when their start sets none, from 512 up to 65536, 2048 by default, optionally boxDiskMib, the disk of each box, from 1024 up to 262144, 131072 by default, and optionally sessionLifecycle, the seconds its sessions wait in each state before the next step: idleSeconds from Idle to Suspended, suspendedSeconds from Suspended to Stopped and stoppedSeconds from Stopped to Archived; a field left out takes the tenant's value, then the default. boxRetention and maxIdleSeconds are kept as stored settings and have no effect. Returns the persona with resolvedSessionLifecycle, the timeouts its sessions get. A turn attaches only secret sets its own session created.",
  ),
  rest(
    "tumpel_persona_upload_file",
    "POST",
    "/v1/personas/file-uploads",
    PersonaFileUploadRequestSchema,
    "Presign the upload of one persona file larger than 65536 bytes, named by the sha256 digest and size of its bytes. Returns uploadUrl and uploadExpiresAt: PUT the bytes to uploadUrl before uploadExpiresAt, then name the file as Stored by digest in a persona write.",
  ),
  rest(
    "tumpel_persona_list",
    "GET",
    "/v2/personas",
    PersonaListQuerySchema,
    "List the tenant's personas with file paths, digests, sizes and timestamps. Use tumpel_persona_get to read file content.",
  ),
  rest(
    "tumpel_persona_get",
    "GET",
    "/v1/personas/{personaId}",
    PersonaPathSchema,
    "Read one persona. secretSetIds lists every set. secretSetId gives the first set by name.",
  ),
  rest(
    "tumpel_persona_update",
    "PUT",
    "/v1/personas/{personaId}",
    PersonaPathSchema.extend(PersonaUpdateSchema.shape),
    "Replace a persona's name, connectors, box size and files. Send secretSetIds to replace its whole list of secret sets. Leave both secret set fields out to keep the list. A turn attaches or removes only secret sets its own session created. Existing sessions keep their connectors. The harness stays fixed. Omitted files are deleted. boxDiskMib takes from 1024 up to 262144. Omitted boxMemoryMib and boxDiskMib default to 2048 and 131072 MiB. SessionLifecycle, the seconds its sessions wait in each state before the next step: idleSeconds from Idle to Suspended, suspendedSeconds from Suspended to Stopped and stoppedSeconds from Stopped to Archived; a field left out takes the tenant's value, then the default; send it to replace all three, {} to clear them, or leave it out to keep them. boxRetention and maxIdleSeconds are kept as stored settings and have no effect. Name an unchanged file as Stored by its digest and sizeBytes.",
  ),
  rest(
    "tumpel_persona_patch",
    "PATCH",
    "/v1/personas/{personaId}",
    PersonaPathSchema.extend(PersonaPatchSchema.shape),
    "Change only the persona fields you send: name, secretSetIds (the whole list), connectorIds (the whole list; [] for none), boxMemoryMib, boxDiskMib (from 1024 up to 262144), or sessionLifecycle, which replaces all three timeouts (idleSeconds, suspendedSeconds, stoppedSeconds), and {} clears them. boxRetention and maxIdleSeconds are kept as stored settings and have no effect. Every field you leave out and every file stay as they are. For a persona with several sets, send secretSetIds when changing the list. A turn attaches or removes only secret sets its own session created. Its harness is fixed at create. tumpel_persona_patch_file changes one file.",
  ),
  rest(
    "tumpel_persona_patch_file",
    "POST",
    "/v1/personas/{personaId}/file-patches",
    PersonaPathSchema.extend({
      kind: PersonaFilePatchKindSchema,
      file: PutPersonaFilePatchSchema.shape.file.optional(),
      path: RemovePersonaFilePatchSchema.shape.path.optional(),
      oldText: EditPersonaFilePatchSchema.shape.oldText.optional(),
      newText: EditPersonaFilePatchSchema.shape.newText.optional(),
    }),
    "Change one file of a persona and leave every other file as it is. kind Put adds or replaces file, given inline or as Stored by digest and sizeBytes; kind Remove deletes the file at path; kind Edit replaces the one occurrence of oldText in the UTF-8 file at path with newText. Returns the persona. Refused NotFound when Remove or Edit names no file of the persona, and InvalidRequest when oldText occurs other than once or the result breaks the limits and paths a create checks.",
  ),
  rest(
    "tumpel_persona_delete",
    "DELETE",
    "/v1/personas/{personaId}",
    PersonaPathSchema,
    "Delete a persona and its files; a file another persona holds stays. Refused while any session of the persona is neither Failed nor Archived, and while a crew names it as foreman or member. Archived sessions stay readable.",
  ),
  rest(
    "tumpel_crew_create",
    "POST",
    "/v1/crews",
    CrewCreateSchema,
    "Create a crew: a name unique in the tenant, foremanPersonaId, the persona its foreman sessions run, members, each a personaId and a one-line description of the work it is for, in the order a ruling offers them, and picker, {kind: Foreman} when the foreman picks the member or {kind: Arbiter, arbiterId} when that arbiter rules. Leave a member's model out to run the persona's own; name one only to override it, as when the same persona appears on different models. Refused NotFound naming a persona or arbiter the tenant lacks, InvalidRequest when a persona and model pair repeats, and Conflict when the name is taken. A crew never starts a session; start the picked member with tumpel_session_start.",
  ),
  rest(
    "tumpel_crew_list",
    "GET",
    "/v1/crews",
    CrewListQuerySchema,
    "List the tenant's crews with their members and picker.",
  ),
  rest(
    "tumpel_crew_get",
    "GET",
    "/v1/crews/{crewId}",
    CrewPathSchema,
    "Read one crew: its foreman persona, its members in order with description, and model when one is named, and its picker. To have an arbiter pick, offer each member as a choice keyed `<persona name>`, or `<persona name> on <model>` when it names a model, with its description.",
  ),
  rest(
    "tumpel_crew_update",
    "PUT",
    "/v1/crews/{crewId}",
    CrewPathSchema.extend(CrewUpdateSchema.shape),
    "Replace a crew's name, foreman, whole member list and picker, with the same refusals as tumpel_crew_create.",
  ),
  rest(
    "tumpel_crew_delete",
    "DELETE",
    "/v1/crews/{crewId}",
    CrewPathSchema,
    "Delete a crew. Its personas and their sessions stay.",
  ),
  rest(
    "tumpel_arbiter_create",
    "POST",
    "/v1/arbiters",
    ArbiterCreateSchema,
    "Create an arbiter, a decision model that answers one question with a ruling: a name unique in the tenant, its provider TypeSafe or OpenRouter, the model as the provider names it, such as jev-latest at TypeSafe or typesafe/jev-1.14 at OpenRouter, and secretSetId, the set whose ApiKey for the provider authenticates its calls. A turn may name only a secret set of its session's persona; any other is refused Forbidden. Refused Conflict when the name is taken.",
  ),
  rest("tumpel_arbiter_list", "GET", "/v1/arbiters", ArbiterListQuerySchema, "List the tenant's arbiters."),
  rest("tumpel_arbiter_get", "GET", "/v1/arbiters/{arbiterId}", ArbiterPathSchema, "Read one arbiter."),
  rest(
    "tumpel_arbiter_update",
    "PUT",
    "/v1/arbiters/{arbiterId}",
    ArbiterPathSchema.extend(ArbiterUpdateSchema.shape),
    "Replace an arbiter's name, provider, model and secretSetId. A turn may name only a secret set of its session's persona; any other is refused Forbidden.",
  ),
  rest(
    "tumpel_arbiter_delete",
    "DELETE",
    "/v1/arbiters/{arbiterId}",
    ArbiterPathSchema,
    "Delete an arbiter; refused while a crew names it.",
  ),
  rest(
    "tumpel_arbiter_rule",
    "POST",
    "/v1/arbiters/{arbiterId}/rulings",
    ArbiterPathSchema.extend(RulingRequestSchema.shape),
    "Ask an arbiter one question and get a ruling: the question, the state it is about as you write it, and at least two choices, each a key unique among them and a description of when it applies. Answers the picked key, its confidence and the probability of every choice. One call to the provider, never retried; asking again makes a new ruling the provider bills again. Refused ArbiterCredentialMissing when the arbiter's secret set holds no ApiKey for its provider, ArbiterDeclined when the model refuses the question, and ArbiterProviderFailed on a provider error, timeout or invalid answer, naming the provider's answer.",
  ),
  rest(
    "tumpel_ruling_list",
    "GET",
    "/v1/rulings",
    RulingListQuerySchema,
    "List rulings newest first, without their state, choices and probabilities: filter by arbiterId, or by sessionId to keep the rulings a turn of that session asked for and those that judged its finished turns. Reads up to limit (1 to 100, default 100); send after as the last rulingId of a page to read the next, older page.",
  ),
  rest(
    "tumpel_ruling_get",
    "GET",
    "/v1/rulings/{rulingId}",
    RulingPathSchema,
    "Read one ruling in full: the question, state, which for a judged turn holds the session's prompts and the end of its transcript, choices, pick, confidence, probabilities, cost, latency and the outcome, Pending until someone records one.",
  ),
  rest(
    "tumpel_ruling_record_outcome",
    "PUT",
    "/v1/rulings/{rulingId}/outcome",
    RulingPathSchema.extend(RulingOutcomeWriteSchema.shape),
    "Record, or replace, what you did with a ruling and how the work turned out; sending the same outcome again changes nothing: verdict {verdict: Followed} or {verdict: Overruled, chosenKey} naming the choice you took instead, result Succeeded, Failed or Abandoned, and a one-line note. Refused InvalidRequest when chosenKey names no choice of the ruling. Answers the ruling with its outcome.",
  ),
  {
    name: "tumpel_secret_set_create",
    description: `Draft a new secret set of variables and provider credentials, by member name. ${KEY_NAMES_RULE}`,
    input: KEY_NAMES_ONLY,
    request: null,
    answer: "configSecretSet",
  },
  rest(
    "tumpel_github_get",
    "GET",
    "/v1/github-connection",
    NO_ARGUMENTS,
    "Read the stage's GitHub App as the tenant sees it. app.state is Ready with the appSlug, or AppMissing with the setupUrl where a person creates the stage's GitHub App once. tumpel_github_list lists the tenant's installations.",
  ),
  rest(
    "tumpel_github_list",
    "GET",
    "/v1/github-connection/installations",
    GitHubInstallationListQuerySchema,
    "List every GitHub account or organization the tenant connected, one installation of the stage's GitHub App each. Returns installationId, accountLogin, status (Active or Suspended), createdAt and updatedAt.",
  ),
  rest(
    "tumpel_github_start",
    "POST",
    "/v1/github-connection/start",
    NO_ARGUMENTS,
    "Get the URL where a person installs the stage's GitHub App on one more account or organization for the tenant; installations already connected stay. Returns {installUrl, expiresAt}. Hand installUrl to the user to open in a browser before expiresAt; afterwards every turn on a repository of that account gets a short-lived installation token as GITHUB_TOKEN and GH_TOKEN.",
  ),
  rest(
    "tumpel_github_delete",
    "DELETE",
    "/v1/github-connection/installations/{installationId}",
    GitHubInstallationPathSchema,
    "Remove one GitHub installation from the tenant, by the installationId tumpel_github_list prints; turns on repositories of its account then use the secret set's GITHUB_TOKEN. The installation stays on GitHub until a person uninstalls the App there.",
  ),
  rest(
    "tumpel_github_list_repositories",
    "GET",
    "/v1/github-connection/repositories",
    GitHubRepositoryListQuerySchema,
    "List the repositories every GitHub installation of the tenant covers. Returns owner, name, defaultBranch, private and htmlUrl; refused GitHubNotConnected until the App is installed with tumpel_github_start.",
  ),
  rest(
    "tumpel_github_list_issues",
    "GET",
    "/v1/github-connection/repositories/{owner}/{name}/issues",
    GitHubRepositoryPathSchema.extend(GitHubIssueListQuerySchema.shape),
    "List the open issues of a repository an installation of the tenant covers, most recently updated first, without pull requests. Returns issueNumber, title, htmlUrl, labels and updatedAt.",
  ),
  rest(
    "tumpel_oauth_grant_list",
    "GET",
    "/v1/oauth-grants",
    OAuthGrantListQuerySchema,
    "List the OAuth clients, such as this connector or the dashboard, that hold a live token for you in this tenant. Returns grantId, clientId, clientName, redirectOrigin and lastIssuedAt.",
  ),
  rest(
    "tumpel_oauth_grant_revoke",
    "DELETE",
    "/v1/oauth-grants/{grantId}",
    OAuthGrantPathSchema,
    "Revoke one of your OAuth grants: every access and refresh token of the grant stops working at once, so revoking this connector's own grant signs it out.",
  ),
  rest(
    "tumpel_config_plan",
    "POST",
    "/v1/tenant-config/plan",
    TenantConfigPlanRequestSchema,
    "Plan the changes that make the tenant match a tenant config, and change nothing. Send the config, the sha256 digest and sizeBytes of each persona file by its from path, the expiresAt of each expiry variable, and in secretValues the names of the variables apply will send, never their values; an empty list keeps every kept secret set as it is, and any other list must name every variable the config names. A persona or secret set the config leaves out is deleted. Returns each change with its action, resource, name and description.",
  ),
  rest(
    "tumpel_config_apply",
    "POST",
    "/v1/tenant-config/apply",
    NO_SECRET_VALUES,
    "Replace the tenant config with this one, all of it or nothing: every change of tumpel_config_plan is checked first, then written in one transaction, so a refused change leaves the tenant as it was; whatever its lists leave out is deleted, and host labels are written after that commit. Secret values never pass through MCP, so secretValues must be empty: a secret set the config keeps keeps its values, and a config that creates or updates a secret set is refused for the missing values, which arrive through the dashboard, the OAuth connections or tumpel config apply on the CLI. Send each persona file Inline (base64 content) or Stored by digest.",
  ),
  rest(
    "tumpel_prebuild_configuration_create",
    "POST",
    "/v1/prebuild-configurations",
    PrebuildConfigurationCreateSchema.extend({
      repository: PrebuildConfigurationCreateSchema.shape.repository.describe(REPOSITORY_FORMAT),
    }),
    "Onboard a repository for prebuilds, Owner only, and start its first build. branch defaults to the default branch. The branch's devcontainer.json must set customizations.tumpel.prebuild.cacheKey.files. Returns the configuration Pending. Refused PrebuildConfigurationExists with the stored configuration, BranchNotFound, DevcontainerMissing, CacheKeyMissing, PrebuildConfigInvalid naming each blocker, RepositoryTreeTruncated or RepositoryUnreadable, and nothing is stored.",
  ),
  rest(
    "tumpel_prebuild_configuration_list",
    "GET",
    "/v1/prebuild-configurations",
    PagedPrebuildConfigurationListQuerySchema,
    "List the tenant's prebuild configurations, newest first, each with its status. Pass repository to find one repository's configuration: the page holds it or nothing. Pass nextCursor as after with the same filters and order. A null cursor marks the final page.",
  ),
  rest(
    "tumpel_prebuild_configuration_get",
    "GET",
    "/v1/prebuild-configurations/{prebuildConfigurationId}",
    PrebuildConfigurationPathSchema,
    "Read one prebuild configuration; status.state is Pending, Active, Inactive, Failing with its reason and failed key, or Failed.",
  ),
  rest(
    "tumpel_prebuild_configuration_update",
    "PATCH",
    "/v1/prebuild-configurations/{prebuildConfigurationId}",
    PrebuildConfigurationPathSchema.extend(PrebuildConfigurationPatchSchema.shape),
    "Change a prebuild configuration's branch, secret sets, automaticBuilds or rebuildOnBaseImageChange, Owner only. A field left out keeps its value. Refused BranchNotFound, NotFound for an unknown secret set and InvalidRequest above the tenant's maxSecretSets.",
  ),
  rest(
    "tumpel_prebuild_secret_set_attach",
    "PUT",
    "/v1/prebuild-configurations/{prebuildConfigurationId}/secret-sets/{secretSetId}",
    PrebuildConfigurationPathSchema.extend(SecretSetPathSchema.shape),
    "Attach one secret set to a prebuild configuration and keep every other set, Owner only. An attached set changes nothing. Refused NotFound for an unknown configuration or secret set and InvalidRequest above the tenant's maxSecretSets.",
  ),
  rest(
    "tumpel_prebuild_secret_set_detach",
    "DELETE",
    "/v1/prebuild-configurations/{prebuildConfigurationId}/secret-sets/{secretSetId}",
    PrebuildConfigurationPathSchema.extend(SecretSetPathSchema.shape),
    "Detach one secret set from a prebuild configuration and keep every other set, Owner only. A set that is not attached changes nothing. Refused NotFound for an unknown configuration.",
  ),
  rest(
    "tumpel_prebuild_configuration_set_status",
    "PUT",
    "/v1/prebuild-configurations/{prebuildConfigurationId}/status",
    PrebuildConfigurationPathSchema.extend(PrebuildConfigurationStatusSetSchema.shape),
    "Set a prebuild configuration Active, which resets its failure run and builds the branch head now, or Inactive, which stops any running build and keeps the newest prebuild. Owner only.",
  ),
  rest(
    "tumpel_prebuild_configuration_delete",
    "DELETE",
    "/v1/prebuild-configurations/{prebuildConfigurationId}",
    PrebuildConfigurationPathSchema,
    "Offboard a repository, Owner only: stop any running build and delete its configuration, its prebuilds and their layers.",
  ),
  rest(
    "tumpel_prebuild_settings_get",
    "GET",
    "/v1/prebuild-settings",
    NO_ARGUMENTS,
    "Read the tenant's prebuild limits: failureLimit, keptBaseImages and maxSecretSets.",
  ),
  rest(
    "tumpel_prebuild_settings_set",
    "PATCH",
    "/v1/prebuild-settings",
    PrebuildSettingsPatchSchema,
    "Change the tenant's prebuild limits, Owner only. A field left out keeps its value. A lower keptBaseImages takes effect at the next release. Returns all three limits.",
  ),
  rest(
    "tumpel_prebuild_list",
    "GET",
    "/v1/prebuilds",
    PagedPrebuildListQuerySchema,
    "List prebuilds newest first: each configuration's running build, its newest successful one and the Failed builds since. Filter by repository or state. Pass nextCursor as after with the same filters and order. A null cursor marks the final page.",
  ),
  rest(
    "tumpel_prebuild_get",
    "GET",
    "/v1/prebuilds/{prebuildId}",
    PrebuildPathSchema,
    "Read one prebuild; status.state is Dispatched, Building, Converting, Done with the layer, or Failed with the phase. logUrl is its build log.",
  ),
  rest(
    "tumpel_prebuild_failure",
    "GET",
    "/v1/prebuilds/{prebuildId}/failure",
    PrebuildPathSchema,
    "Read why a Failed prebuild failed. Returns {phase, detail, fix}.",
  ),
  rest(
    "tumpel_prebuild_preview",
    "POST",
    "/v1/prebuilds/preview",
    PrebuildPreviewOfSuppliedSchema.extend({
      source: PrebuildPreviewSourceSchema,
      repository: PrebuildPreviewOfSuppliedSchema.shape.repository.describe(REPOSITORY_FORMAT),
      devcontainer: PrebuildPreviewOfSuppliedSchema.shape.devcontainer.optional(),
    }),
    "Show what a prebuild of a repository's branch would run, without starting one: the commands in run order, containerEnv, the key files, the input digest and findings, each a problem a build would refuse or fail on with its fix. branch defaults to the default branch. source RepositoryFile reads the branch's devcontainer.json; source Supplied reads devcontainer, the text of a devcontainer.json such as a template's, as if the branch held it.",
  ),
  rest(
    "tumpel_prebuild_template_list",
    "GET",
    "/v1/prebuild-templates",
    PrebuildTemplateListQuerySchema,
    "List the devcontainer.json templates a prebuild can start from, such as npm, rust and python, each with its versions newest first, what each version installs and the toolchain versions it pins.",
  ),
  rest(
    "tumpel_prebuild_template_get",
    "GET",
    "/v1/prebuild-templates/{prebuildTemplateId}/versions/{prebuildTemplateVersion}",
    PrebuildTemplateVersionPathSchema,
    "Read one template version with its devcontainer.json text and the sha256 of that text. Refused PrebuildTemplateNotFound, listing the valid ids or versions.",
  ),
  rest(
    "tumpel_prebuild_template_open_pull_request",
    "POST",
    "/v1/prebuild-templates/pull-request",
    PrebuildTemplatePullRequestOpenSchema.extend({
      repository: PrebuildTemplatePullRequestOpenSchema.shape.repository.describe(REPOSITORY_FORMAT),
    }),
    "Open a pull request, through the tenant's GitHub App installation, that adds a template version as .devcontainer/devcontainer.json to a branch, the default branch when branch is left out; an open pull request for that branch is updated and returned. Refused DevcontainerExists, naming the file, when the branch already holds a devcontainer.json and replace is false. Returns the pull request's url, number and state.",
  ),
  rest(
    "tumpel_prebuild_template_get_pull_request",
    "GET",
    "/v1/prebuild-templates/pull-request",
    PrebuildTemplatePullRequestQuerySchema.extend({
      repository: PrebuildTemplatePullRequestQuerySchema.shape.repository.describe(REPOSITORY_FORMAT),
    }),
    "Read the newest template pull request to a branch, the default branch when branch is left out: its url, number and state Open, Merged or Closed. Once it reads Merged, onboard the repository. Refused NotFound when there is none.",
  ),
  rest(
    "tumpel_connection_list",
    "GET",
    "/v1/connections",
    ConnectionListQuerySchema,
    "List one row per connection kind: GitHub and OpenRouter, each NotConfigured, NotConnected or Connected with what it is connected as: GitHub logins or the secret sets that hold an OpenRouter key.",
  ),
  rest(
    "tumpel_claude_setup_start",
    "POST",
    "/v1/claude-setups",
    ClaudeSetupStartSchema,
    "Mint a Claude subscription token for a secret set without installing Claude Code: starts a short-lived box on an Online host that runs claude setup-token from the current release's Claude Code, with no secret set member and no GitHub token. Returns the setup in state Starting; poll tumpel_claude_setup_get until it is AwaitingCode, give the person its signInUrl, and have them paste the code the sign-in page shows into the dashboard or tumpel claude-setup submit-code --stdin, since the code never passes through MCP. With harness Codex the box runs codex login --device-auth instead: give the person the signInUrl and userCode of AwaitingCode, and the box stores its auth.json as the CredentialFile CODEX_AUTH_JSON once they sign in, with no code to submit. With harness Antigravity the box runs agy acp --login: give the person the signInUrl of AwaitingCode and have them submit the code Google shows. The box saves the CLI credential file as ANTIGRAVITY_OAUTH_TOKEN. Refused NoHostOnline when no Online host can run the box. A start fails the set's running setup Superseded.",
  ),
  rest(
    "tumpel_claude_setup_list",
    "GET",
    "/v1/claude-setups",
    ClaudeSetupListQuerySchema,
    "List the running Claude setup of one secret set, as tumpel_claude_setup_get reads it, to resume it. Returns an empty list, or the one setup still Starting, AwaitingCode or Minting, since a set runs one setup at a time.",
  ),
  rest(
    "tumpel_claude_setup_get",
    "GET",
    "/v1/claude-setups/{claudeSetupId}",
    ClaudeSetupPathSchema,
    "Read one Claude setup; a setup read past the end of its phase reads Failed. Returns the setup; status.state is Starting with urlDueAt, AwaitingCode with signInUrl and codeDueAt, Minting with tokenDueAt, Completed with the member CLAUDE_CODE_OAUTH_TOKEN and its expiresAt, or Failed with reason SetupUrlMissing, CodeRejected, SetupTimedOut, TokenNotStored or NoHostOnline and a detail naming the fix. It never carries the token.",
  ),
  rest(
    "tumpel_openrouter_authorize",
    "POST",
    "/v1/openrouter-connection/authorize",
    OpenRouterAuthorizationStartSchema,
    "Start minting an OpenRouter API key into a secret set through OpenRouter's PKCE flow, so the person copies no key. Takes {secretSetId}; the browser lands on the secret set's page afterwards. Returns the authorization, AwaitingCallback with authorizeUrl and callbackDueAt, 10 minutes out. Give the person authorizeUrl; OpenRouter sends their browser back to the control plane, which spends the code and stores the key as OPENROUTER_API_KEY for OpenRouter. The code and the key never pass through MCP. Read the outcome with tumpel_openrouter_get_authorization.",
  ),
  rest(
    "tumpel_connector_list",
    "GET",
    "/v1/connectors",
    ConnectorListQuerySchema,
    "List the tenant's connectors, the remote MCP servers its personas can give sessions: each Static (one token) or OAuth, with its url and status, NotConnected, Connected, Disconnected or AuthorizationFailed with the reason and the fix. Credentials are never returned.",
  ),
  rest(
    "tumpel_connector_get",
    "GET",
    "/v1/connectors/{connectorId}",
    ConnectorPathSchema,
    "Read one connector with its status; after tumpel_connector_authorize, read it to learn whether the person finished consent.",
  ),
  rest(
    "tumpel_connector_create_static",
    "POST",
    "/v1/static-connectors",
    StaticConnectorCreateSchema,
    "Create a connector for a remote MCP server that takes one bearer token, such as a GitHub personal access token: {name, url}, url the server's public https address. Owner only. It reads NotConnected until its token is set with tumpel_connector_set_token.",
  ),
  rest(
    "tumpel_connector_create_oauth",
    "POST",
    "/v1/oauth-connectors",
    OAuthConnectorCreateSchema,
    "Create a connector for a remote MCP server that signs in with OAuth: {name, url}, url the server's public https address. Owner only. It reads NotConnected until tumpel_connector_authorize and the person's consent connect it.",
  ),
  {
    name: "tumpel_connector_set_token",
    description:
      "Draft the write of a static connector's token. Tokens never pass through MCP and this tool writes nothing. Returns the tumpel connector set-token command that reads the token on stdin and stores it.",
    input: ConnectorPathSchema,
    request: { method: "GET", path: "/v1/connectors/{connectorId}" },
    answer: "connectorTokenCommand",
  },
  {
    name: "tumpel_connector_authorize",
    description:
      "Start connecting an OAuth connector. Owner only. Returns authorizeUrl and callbackDueAt, 10 minutes out: give the person authorizeUrl to open in a browser and approve; the provider sends the browser back to the control plane, which stores the grant. Read the outcome with tumpel_connector_get. Refused ConnectorDiscoveryFailed or ConnectorRegistrationUnsupported, each with the fix. Pass the updatedAt of your last read of the connector; refused ConnectorChanged when it changed since, so read it again.",
    input: ConnectorWritePathSchema,
    request: { method: "POST", path: "/v1/oauth-connectors/{connectorId}/authorize", query: ["updatedAt"] },
    answer: "rest",
  },
  {
    name: "tumpel_connector_update",
    description:
      "Rename a connector. Owner only. Its url and credential kind are fixed; a new address needs a new connector. Pass the updatedAt of your last read of the connector; refused ConnectorChanged when it changed since, so read it again.",
    input: ConnectorWritePathSchema.extend(ConnectorUpdateSchema.shape),
    request: { method: "PUT", path: "/v1/connectors/{connectorId}", query: ["updatedAt"] },
    answer: "rest",
  },
  {
    name: "tumpel_connector_clear_credential",
    description:
      "Disconnect a connector. Owner only. New turns that need it are refused; running turns keep it until they end, and stopping them cuts it off sooner. The control plane deletes its credential once no running turn uses it; revoke the grant on the provider's site too. Pass the updatedAt of your last read of the connector; refused ConnectorChanged when it changed since, so read it again.",
    input: ConnectorWritePathSchema,
    request: { method: "DELETE", path: "/v1/connectors/{connectorId}/credential", query: ["updatedAt"] },
    answer: "rest",
  },
  {
    name: "tumpel_connector_delete",
    description:
      "Delete a connector and its credential. Owner only. Refused ConnectorInUse while a persona lists it or a running turn uses it. Pass the updatedAt of your last read of the connector; refused ConnectorChanged when it changed since, so read it again.",
    input: ConnectorWritePathSchema,
    request: { method: "DELETE", path: "/v1/connectors/{connectorId}", query: ["updatedAt"] },
    answer: "rest",
  },
  rest(
    "tumpel_openrouter_get_authorization",
    "GET",
    "/v1/openrouter-connection/authorizations/{openRouterAuthorizationId}",
    OpenRouterAuthorizationPathSchema,
    "Read one OpenRouter authorization you started. Returns the authorization; status.state is AwaitingCallback with authorizeUrl, Exchanging while the control plane spends the code, Completed with the keyLabel the key OPENROUTER_API_KEY carries on OpenRouter, or Failed with reason AuthorizationTimedOut, NotConnected, CodeRefused, ExchangeFailed or KeyNotStored and a detail naming the fix. It never carries the key.",
  ),
  rest(
    "tumpel_mistral_sign_in",
    "POST",
    "/v1/mistral-connection/sign-in",
    MistralSignInStartSchema,
    "Start a Mistral sign-in that mints a Mistral API key into a secret set, so the person copies no key. Owner only. Takes {secretSetId}. Returns the sign-in, AwaitingSignIn with signInUrl and expiresAt. Give the person signInUrl to open and approve on Mistral's page, and never ask them for a key. Follow it with tumpel_mistral_get_sign_in; on Completed the set holds the key as MISTRAL_API_KEY for Mistral, replacing a pasted one. Refused MistralUnavailable when Mistral starts no sign-in, and Conflict when the set holds a Mistral credential under another name. The key never passes through MCP.",
  ),
  rest(
    "tumpel_mistral_get_sign_in",
    "GET",
    "/v1/mistral-connection/sign-ins/{mistralSignInId}",
    MistralSignInPathSchema,
    "Read one Mistral sign-in you started; each read moves it forward. Returns the sign-in; status.state is AwaitingSignIn with signInUrl and expiresAt while the person has not approved, Exchanging while the control plane fetches the key, Completed once the set holds MISTRAL_API_KEY, or Failed with reason Expired, Denied, KeyNotStored or Failed and a detail naming the fix. Read it again every few seconds until it is Completed or Failed. It never carries the key.",
  ),
  rest(
    "tumpel_secret_set_list",
    "GET",
    "/v1/secret-sets",
    SecretSetListQuerySchema.strict(),
    "List secret sets with member names and kinds. Search by set or member name, ignoring case. The default order is CreatedDescending. Pass nextCursor as after to read the next page, keeping the same search and order. The page returns items and nextCursor. A null cursor marks the last page.",
  ),
  rest(
    "tumpel_secret_set_get",
    "GET",
    "/v1/secret-sets/{secretSetId}",
    SecretSetPathSchema,
    "Read one secret set with its member names and kinds; values are write-only and never returned.",
  ),
  {
    name: "tumpel_secret_set_update",
    description: `Draft the replacement of an existing secret set's name and members, by member name; the set must exist. ${KEY_NAMES_RULE}`,
    input: SecretSetPathSchema.extend(KEY_NAMES_ONLY.shape).strict(),
    request: { method: "GET", path: "/v1/secret-sets/{secretSetId}" },
    answer: "configSecretSet",
  },
  rest(
    "tumpel_secret_set_patch",
    "PATCH",
    "/v1/secret-sets/{secretSetId}",
    PATCH_WITHOUT_VALUES,
    "Rename a secret set, or rename members and change their provider or expiresAt, without values: each member you list keeps the value stored under its previousName, or under its name when you do not rename it. Every member you leave out keeps its value. Secret values never pass through MCP; tumpel_secret_set_set_member drafts the command that writes a new value.",
  ),
  {
    name: "tumpel_secret_set_set_member",
    description:
      "Draft the write of one member of an existing secret set, by its kind, name, provider and expiresAt; the set must exist. Secret values never pass through MCP and this tool writes nothing. Returns the tumpel secret-set set-member command that reads the value on stdin and writes it, keeping every other member. A turn writes members only on a secret set its own session created.",
    input: MEMBER_WITHOUT_VALUE,
    request: { method: "GET", path: "/v1/secret-sets/{secretSetId}" },
    answer: "memberCommand",
  },
  rest(
    "tumpel_secret_set_remove_member",
    "DELETE",
    "/v1/secret-sets/{secretSetId}/members/{name}",
    SecretMemberPathSchema,
    "Delete one member of a secret set and its stored value; every other member keeps its value. A turn removes members only from a secret set its own session created.",
  ),
  rest(
    "tumpel_secret_set_delete",
    "DELETE",
    "/v1/secret-sets/{secretSetId}",
    SecretSetPathSchema,
    "Delete a secret set and its stored values; refused while a persona or an arbiter names it.",
  ),
  rest(
    "tumpel_session_start",
    "POST",
    "/v1/sessions",
    SessionStartSchema.extend({ repository: SessionStartSchema.shape.repository.describe(REPOSITORY_FORMAT) }),
    "Start a session with its first prompt. noPrebuild boots the plain base image on every box the session boots; without it a start is refused PrebuildFailing or PrebuildFailed while the repository's prebuild configuration is Failing or Failed. If no host can take the box now, the start returns a Queued session that runs once one can. If no host can ever take the box, the start is refused NoHostAvailable. The session runs its persona's harness at the version the current release carries, with the persona's files and secret set. Leave model out to run the model the persona's harness settings file sets, or the harness's own default when it sets none; name one only to override that for this session. The harness list suggests models. The harness resolves the model and authenticates with the environment it receives. boxRetention, Off, Warm or Auto, decides what happens to the session's box after each turn and defaults to the persona's. boxMemoryMib, from 512 up to 65536, is the memory of the session's boxes; leave it out to take the persona's. tumpel_session_patch changes it later. tags, up to 16, group the session for tumpel_session_list. Returns {session, turn}. The turn is Offered: accepted, not started or confirmed. Check back later with tumpel_turn_get for Running, Completed or Failed. For a long job that needs many sessions, give a session a goal and a subscription with tumpel_subscription_create.",
  ),
  rest(
    "tumpel_session_start_from_issue",
    "POST",
    "/v1/sessions/from-issue",
    SessionStartFromIssueSchema,
    "Start a session from an open issue of a GitHub repository, as tumpel_session_start does, with a first prompt the control plane writes from the issue: work the issue on the branch ticket/<issueNumber>-<slug>, push it and open a draft pull request that closes the issue. Pass the owner and name tumpel_github_list_repositories prints. boxMemoryMib works as on tumpel_session_start. Returns the session and its first turn; issue names the issue and the branch. The turn is Offered: accepted, not started or confirmed. Check back later with tumpel_turn_get for Running, Completed or Failed. Refused IssueNotFound for a missing issue and IssueNotOpen for a closed one or a pull request. For a long job that needs many sessions, give a session a goal and a subscription with tumpel_subscription_create.",
  ),
  rest(
    "tumpel_session_list",
    "GET",
    "/v1/sessions",
    SessionListQueryWithLegacyFilters,
    "List session summaries, most recently updated first by default. Filter by state, hostId, personaId, harness, triggerId, or every tag in tag. Search matches the session name or issue title. startedAfter and startedBefore include their boundary times. lastTurnBefore includes turns that last changed state at or before that time. Set limit (1 to 50). The page returns items, nextCursor, and the total matching sessions across all pages; withTotal false leaves the total out and answers faster. Pass nextCursor as after with the same filters and order to continue. A null cursor marks the final page. Read the last turn's prompt and goal with tumpel_turn_get.",
  ),
  rest(
    "tumpel_session_statuses",
    "GET",
    "/v1/session-statuses",
    PagedSessionStatusQuerySchema,
    "Read where each open session stands, newest created first: its state and since when, its last turn's state, and how many turns wait behind the running one. Use it to follow a crew: filter by every tag in tag. Archived sessions are left out. Set limit (1 to 50), and pass nextCursor as after to continue. A null cursor marks the final page.",
  ),
  rest(
    "tumpel_session_get",
    "GET",
    "/v1/sessions/{sessionId}",
    SessionPathSchema,
    "Read one session; state is Starting, Idle, Running, Stopping, Stopped, Failed or Archived. A Failed session takes no more turns, for example because its host was revoked before its work was stored.",
  ),
  rest(
    "tumpel_session_view",
    "GET",
    "/v1/sessions/{sessionId}/view",
    SessionPathSchema,
    "Read a session with its newest turns, snapshots, credential handovers, stop failures and wake triggers in one call, without prompts. smartSubscription holds the conditions set on it, if any. Each list is its first page of 20, newest first, and its nextCursor continues on that list's own tool. Read a turn's prompt with tumpel_turn_get.",
  ),
  rest(
    "tumpel_session_set_wake_triggers",
    "PUT",
    "/v1/sessions/{sessionId}/wake-triggers/{wakeName}",
    SessionPathSchema.extend({
      wakeName: StoredWakeTriggerSetSchema.shape.wakeName,
      ...WakeTriggerSetSchema.shape,
    }),
    "Replace every trigger the session holds under one wake name, all or none: triggers is the whole list, up to 10, and an empty list removes them. Each has a source, a GitHub or connector event with its conditions, and a prompt with {{field}} placeholders, and sends the session one turn when it fires, then deletes itself. Use one wake name per thing the session waits on, such as pr-123, and send the list again after a push. A repeat of the same list keeps the triggers as they are. A turn sets them on its own session only. A refused list changes nothing and names the refused trigger by its place. A list that leaves the session or the tenant with more triggers than its hard limit, in wakeTriggersPerSession and wakeTriggersPerTenant of tumpel_limits_get, is refused TriggerLimitReached; one no longer than the list it replaces never is. A turn that ends after such a refusal, without an accepted list under that wake name, is followed by one more turn that says so. A refusal in that extra turn is followed by none. Returns the wake name and its triggers without prompts.",
  ),
  rest(
    "tumpel_session_set_smart_subscriptions",
    "PUT",
    "/v1/sessions/{sessionId}/smart-subscriptions",
    SessionPathSchema.extend(SmartSubscriptionSetSchema.shape),
    "Set conditions on a session one of your own turns started, so you wake when one holds instead of after every finished turn. conditions is the whole list, up to 10; it replaces the conditions you set before, all or none, and an empty list removes them. judge Arbiter takes an arbiterId from tumpel_arbiter_list and a condition, one sentence it can answer with yes or no, such as 'the goal is met' or 'the job waits for an answer to a question'. The arbiter takes the first prompt of the session as its whole job, so put the whole goal there, also the parts you hand out later. It reads what the session was asked to do and the end of its transcript, and both go to the arbiter's model, so choosing an arbiter is choosing to send them there. Tumpel keeps both in the ruling, which tumpel_ruling_get reads, until the session is deleted. judge Regex takes a pattern in RE2 syntax and matches it against the last answer of the finished turn, at most its last 20,000 characters. After every finished turn each condition gets a verdict: Yes, No or Unsure. A Yes or an Unsure wakes you with a TurnJudged event that holds the verdicts. When every verdict is No you sleep on while the session goes on by itself, and you wake once it is at rest. A judge that fails answers Unsure with the cause. It saves turns only while your subscription does not list TurnCompleted. Conditions set while a turn runs count for the end of that turn. Only a turn may call it, and its session needs an active subscription whose crew tags the session carries. Refused Forbidden otherwise, NotFound for an unknown session or arbiter, SessionArchived, SessionFailed, and InvalidRequest for a pattern RE2 can't read or patterns that are too large together, which large repeat counts cause. tumpel_session_view shows the conditions, and tumpel_events_list with the sessionId and event TurnJudged shows the verdicts.",
  ),
  {
    name: "tumpel_session_stop",
    description:
      "Stop a session: its host snapshots it and frees its box, and the next tumpel_turn_send boots a fresh box from the snapshots. Returns the session, Stopping until the box is gone and then Stopped. Refused TurnInFlight while a turn runs or waits, unless cancelTurn is true: the running turn then ends at once, it and every waiting turn fail Cancelled, and the box is snapshotted and freed. Its open subscriptions and the triggers that target it stay, so either can wake it, and the triggers are deleted once no subscription is open. Refused while the host is offline.",
    input: SessionPathSchema.extend(SessionStopQuerySchema.shape),
    request: { method: "POST", path: "/v1/sessions/{sessionId}/stop", query: ["cancelTurn"] },
    answer: "rest",
  },
  rest(
    "tumpel_session_archive",
    "POST",
    "/v1/sessions/{sessionId}/archive",
    SessionPathSchema,
    "Archive an Idle, Suspended, Stopped or Failed session: discard an Idle or Suspended session's box without a snapshot, delete its snapshots and the triggers that target it, end its open subscriptions, and keep its transcript readable and its tags; a later send wakes it on a fresh box. Archiving an Archived session returns it as it is. Refused while a turn runs or the session stops, and while an Idle session's host is offline. Returns the archived session.",
  ),
  rest(
    "tumpel_session_bulk_edit",
    "POST",
    "/v1/sessions/bulk-edit",
    BulkSessionEditSchema,
    "Archive or replace tags on up to 50 sessions in one write request. Each distinct session ID gets one edited session or refusal in request order.",
  ),
  rest(
    "tumpel_subscription_create",
    "POST",
    "/v1/subscriptions",
    SubscriptionCreateSchema,
    "Give a session a subscription for a long job: prompt is the plan, goal the condition that ends the work, events the event types to react to, or left out to take the tenant's default list, crewTags the tags a session must carry to count as its crew, where an empty list makes every session of the tenant its crew, and expiresAt (an ISO 8601 time with offset) the time it ends at the latest. Pass crewId, from tumpel_crew_list, to name the crew the work belongs to, and spineItem, an HTTPS URL, to name the tracker item, issue or pull request it delivers. Each matching event of a crew session becomes a new turn of the session, with the plan, the events and the goal. TurnFailed, SessionFailed, SessionAtRest and TriggerStartRefused of a crew session always do, also when events leaves them out. Sessions that this session starts inherit the crew tags. Only a person creates one: a call from inside a tumpel session is refused, so an agent in a box tells its person instead. Refused NotFound when the tenant has no such crew. Returns the Active subscription.",
  ),
  rest(
    "tumpel_subscription_settings_get",
    "GET",
    "/v1/subscription-settings",
    NO_ARGUMENTS,
    "Read the event types a new subscription gets when its create leaves out events. TurnFailed, SessionFailed, SessionAtRest and TriggerStartRefused of a crew session reach every active subscription, whatever this list says.",
  ),
  rest(
    "tumpel_subscription_settings_set",
    "PUT",
    "/v1/subscription-settings",
    SubscriptionSettingsSchema,
    "Replace the event types a new subscription gets when its create leaves out events, Owner only. Subscriptions that exist keep their own list. Returns the stored list. A Member is refused OwnerRequired, and a call from inside a tumpel session is refused Forbidden.",
  ),
  rest(
    "tumpel_subscription_list",
    "GET",
    "/v1/subscriptions",
    SubscriptionListQuerySchema,
    "List the tenant's subscriptions with their goals, optionally only those of one session, of one crew with crewId, or in one state: Active, Paused or Ended. Read the plan with tumpel_subscription_get.",
  ),
  rest(
    "tumpel_subscription_get",
    "GET",
    "/v1/subscriptions/{subscriptionId}",
    SubscriptionPathSchema,
    "Read one subscription with its state, the reason it paused or ended, its cursor and its failure counts in a row.",
  ),
  rest(
    "tumpel_subscription_pause",
    "POST",
    "/v1/subscriptions/{subscriptionId}/pause",
    SubscriptionPathSchema.extend(SubscriptionPauseSchema.shape),
    "Pause a subscription with a short message of up to 500 characters that reaches the person, for example when the session needs a decision. A pause by the subscribed session itself also records QuestionAsked with the message. Events keep collecting and arrive after a resume. A person, or the subscribed session itself from inside its box, can pause it. Returns the Paused subscription.",
  ),
  rest(
    "tumpel_subscription_resume",
    "POST",
    "/v1/subscriptions/{subscriptionId}/resume",
    SubscriptionPathSchema,
    "Resume a Paused subscription: it becomes Active, its failure counts start over and the events after its cursor arrive in the next turn. Send a reply with tumpel_turn_send first when it paused with a question. Only a person resumes one. Refused when it paused so long that its events left the event log; delete it and create a new one then.",
  ),
  rest(
    "tumpel_subscription_delete",
    "DELETE",
    "/v1/subscriptions/{subscriptionId}",
    SubscriptionPathSchema,
    "Delete a subscription and cancel its waiting turn. A person, or the subscribed session itself from inside its box, can delete it.",
  ),
  rest(
    "tumpel_subscription_complete",
    "POST",
    "/v1/subscriptions/{subscriptionId}/complete",
    SubscriptionPathSchema,
    "End a subscription because its goal holds: it ends with reason GoalMet, its waiting turn is cancelled and the person is told. The subscribed session calls it from inside its box once the goal holds; a person can call it too. Returns the Ended subscription.",
  ),
  rest(
    "tumpel_trigger_create",
    "POST",
    "/v1/triggers",
    TriggerCreateSchema,
    "Create a trigger that starts a fresh session whenever a GitHub event of one type arrives through the stage's GitHub App and every condition holds on its payload. source is {kind: GitHub, event, conditions}: event is pull_request, pull_request_review, push, status, check_suite or issues; each condition names a dotted field path into the webhook payload, such as pull_request.base.ref, label.name or sender.login, and the values it may equal, compared as JSON text, so true matches a boolean; a path through an array matches any element. The session runs on personaId, on the event's repository, with prompt as its first prompt, where each {{field}} placeholder is filled from the payload. Leave model out to run the persona's own at each start; name one only to override it. Every session runs as you. Tumpel only listens: tell the session in the prompt how to report back, such as with a review or a commit status. Test it first with tumpel_trigger_test. Only an Owner creates a trigger that starts sessions. With sessionId set, the trigger instead sends that existing session one turn with the filled prompt and then deletes itself; personaId must be the session's, and model is best left out. A session may create such a trigger targeting itself. A trigger with sessionId that waits for an event counts toward the wakeTriggersPerSession and wakeTriggersPerTenant limits, which tumpel_limits_get returns, and one past a hard value is refused TriggerLimitReached. A turn that ends after such a refusal, without an accepted trigger or list under that name, is followed by one more turn that says so. A refusal in that extra turn is followed by none. A Connector trigger fires on a connector's webhook event instead: source is {kind: Connector, connectorId, event, conditions, repository}, where event is one of the names in the connector's webhook catalog, which tumpel_connector_get shows. Conditions and {{field}} placeholders address the whole delivery from its root, so an event field is data.runId and type and timestamp are fields too. With sessionId, the session must have the connector attached and source.repository is refused; arm one on your own session to wake when the event arrives. Without sessionId, only an Owner creates one: it starts a fresh session on source.repository on every matching delivery, and personaId must list the connector, so the session can report back through that connector's tools. A Schedule trigger fires at a time instead of on an event: source is {kind: Schedule, when, repository}, where when is {kind: Cron, expression, timeZone}, a five-field cron expression read in an IANA time zone such as Europe/Amsterdam, or {kind: At, at}, one ISO 8601 time that fires once and then deletes the trigger. Its prompt is sent as written and takes no placeholders. Set source.repository to start a fresh session or hand over, and omit it when setting sessionId for a wake-up. With sessionId it sends that session, its own included, one turn at each time, and a Cron one stays armed for its next match. handover names the session the new one takes over from: the fresh session runs with the prompt followed by a line naming the old session, which it reads with tumpel_transcript_read, and carries the old session's tags. handover with sessionId is refused, and so is handover on a GitHub or Connector source. A turn may create a Schedule trigger only as a wake-up that targets its own session with sessionId, or as a handover whose handover.sessionId is its own session; every other Schedule trigger is its person's, and a Member is refused.",
  ),
  rest(
    "tumpel_trigger_list",
    "GET",
    "/v1/triggers",
    TriggerListQuerySchema,
    "List the tenant's triggers; a targeted one carries the sessionId it wakes.",
  ),
  rest("tumpel_trigger_get", "GET", "/v1/triggers/{triggerId}", TriggerPathSchema, "Read one trigger."),
  rest(
    "tumpel_trigger_update",
    "PATCH",
    "/v1/triggers/{triggerId}",
    TriggerPathSchema.extend(TriggerPatchSchema.shape),
    "Change the fields of a trigger you name and keep the rest; a named source replaces the whole source, its event and conditions included. Its sessions then run as you. Only an Owner, outside a tumpel box, changes one.",
  ),
  rest(
    "tumpel_trigger_delete",
    "DELETE",
    "/v1/triggers/{triggerId}",
    TriggerPathSchema,
    "Delete a trigger; the sessions it started stay. Only an Owner, outside a tumpel box, deletes one, except that a session may delete a trigger targeting itself or handing over from it.",
  ),
  rest(
    "tumpel_trigger_pause",
    "POST",
    "/v1/triggers/{triggerId}/pause",
    TriggerPathSchema,
    "Pause a Schedule trigger: its due time is dropped, so it never fires while paused and holds no next run. Pausing a paused schedule answers it unchanged. A turn may pause a schedule only when it targets the turn's own session or hands over from it; every other schedule is its person's. Returns the trigger in its Paused state. Refused InvalidRequest when the trigger's source is not a schedule, NotFound for an unknown trigger, OwnerRequired for a Member, and Forbidden for a turn whose session is neither the target nor the handover source.",
  ),
  rest(
    "tumpel_trigger_resume",
    "POST",
    "/v1/triggers/{triggerId}/resume",
    TriggerPathSchema,
    "Resume a paused schedule from now: a Cron schedule fires at its next matching minute, an At schedule at its time, or at once when that time is already past. Resuming an armed schedule answers it unchanged, keeping its next run. A turn may resume a schedule only when it targets the turn's own session or hands over from it; every other schedule is its person's. Returns the trigger in its Armed state with its next run. Refusals are those of pause.",
  ),
  rest(
    "tumpel_trigger_test",
    "POST",
    "/v1/triggers/test",
    TRIGGER_TEST,
    "Match a trigger against a sample webhook payload, such as one from the recent deliveries in the GitHub App's settings, without starting anything. kind Stored tests the trigger triggerId; kind Draft tests trigger, the fields tumpel_trigger_create takes, before it exists. Returns matched, each condition with the values the payload holds at its field and whether it holds, the prompt the session would get, and missingFields, the placeholders the payload lacks, which would refuse a start.",
  ),
  rest(
    "tumpel_session_patch",
    "PATCH",
    "/v1/sessions/{sessionId}",
    SessionPathSchema.extend(SessionPatchSchema.shape),
    "Change boxMemoryMib, the memory of the boxes a session boots from now on, from 512 up to 65536, for example after a turn ran out of memory. A box that is already up keeps its memory, so the change starts with the session's next box. To use it at once, stop the session with tumpel_session_stop and then send the next turn. On a Queued session it sets the memory of the first box and tries to place the session at once; the session keeps its place in the queue, its prompts, its tags and its subscription. A turn that waits in a session without a box is tried at once too, and a change never ends it. Returns the session, whose boxMemoryMib is the memory of its next box. While a turn waits for a box, in a Queued session or in one that already had a box, the change is refused NoHostAvailable when no host can ever hold a box of that memory, and ImageNotReleased when the published release is unreadable or carries no guest image of the session's harness version; the turn then waits on with the memory it had. A session whose box is up, or that has no waiting turn, takes a memory no host can hold; a turn that then has to leave that box waits until you set a smaller one or a larger host joins. Refused SessionFailed for a Failed session.",
  ),
  rest(
    "tumpel_session_set_tags",
    "PUT",
    "/v1/sessions/{sessionId}/tags",
    SessionPathSchema.extend(SessionTagsSchema.shape),
    "Replace every tag of a session with tags, up to 16, each lower-case letters, digits and :._- of at most 63 characters. Returns the session. Refused for an archived session.",
  ),
  rest(
    "tumpel_session_patch_tags",
    "PATCH",
    "/v1/sessions/{sessionId}/tags",
    SessionPathSchema.extend(SessionTagsPatchSchema.shape),
    "Remove the tags in remove and add the tags in add; every other tag of the session stays. Returns the session. Refused when the session would carry more than 16 tags, and for an archived session.",
  ),
  rest(
    "tumpel_session_delete",
    "DELETE",
    "/v1/sessions/{sessionId}",
    SessionPathSchema,
    "Delete an Idle, Stopped, Failed or Archived session for good: its turns, transcript, snapshots and the rulings on conditions set on it, with the prompts and transcript text they hold. A ruling the session asked for itself stays, with its outcome. A snapshot chunk another session still holds stays. Refused while a turn runs or the session stops, and while an Idle session's host is offline.",
  ),
  rest(
    "tumpel_session_stop_failures",
    "GET",
    "/v1/sessions/{sessionId}/stop-failures",
    SessionPathSchema.extend(StopFailureListQuerySchema.shape),
    "List the stops of a session that failed, newest first by default; each returned the session to Idle with its box kept. Returns {reason, detail, failedAt}.",
  ),
  rest(
    "tumpel_turn_send",
    "POST",
    "/v1/sessions/{sessionId}/turns",
    SessionPathSchema.extend(TurnSendSchema.shape),
    "Send a session its next prompt. A send adds only its own prompt and goal, never a subscription's plan and goal, so put what the session needs to know in the prompt; a subscription delivery that waits behind the send and folds into its turn still brings its own plan and goal. Pass goal to name when the work is done: the harness keeps working toward it until it holds. Only a harness that tumpel_harness_list shows with goals true takes a goal. Leave model out to keep the session's model: the one it was given, or else the persona's own as its harness settings file sets it now. Pass model only to override that with another model its persona's harness runs: this turn and the later turns run it, and turns already sent keep theirs. Returns the turn, with its goal; the turn is Offered: accepted, not started or confirmed. Check back later with tumpel_turn_get for Running, Completed or Failed. A turn sent while another turn of the session is in flight waits Offered. A turn sent while the session is Stopping also waits Offered. It becomes eligible to start when the stop finishes, whether the session then reads Stopped, Suspended or Idle, and it can still wait for a host with room. When the next waiting turn goes to a host, it carries the prompts waiting behind it, in send order and as many of the same model as fit in one turn's prompt, each under a header that names its source and turn id; the rest wait for the turn after. A folded turn ends Failed Cancelled at once, sends no event of its own and names the turn that runs its prompt: read that turn for the outcome. A turn's time budget starts when it starts. A turn sent to a session whose box was freed while no host has room for a new box also waits Offered, and starts when room frees.",
  ),
  rest(
    "tumpel_turn_list",
    "GET",
    "/v1/sessions/{sessionId}/turns",
    SessionPathSchema.extend(TurnListQuerySchema.shape),
    "List a session's turns, newest first by default, without their prompts and goals; read one with tumpel_turn_get for those.",
  ),
  rest(
    "tumpel_turn_get",
    "GET",
    "/v1/turns/{turnId}",
    TurnPathSchema,
    "Read one turn; state is Offered, Running, Completed or Failed.",
  ),
  rest(
    "tumpel_events_list",
    "GET",
    "/v1/events",
    EventQuerySchema,
    "Read the tenant's events after afterEventId, such as TurnCompleted, TurnFailed or SessionIdle, or follow GET /v1/events over a WebSocket. Reads from the end of the log when afterEventId is left out. Filter with event (repeatable) and sessionId. Returns {events, lastEventId}; pass lastEventId as afterEventId on the next call so no event is missed. Refused EventCursorExpired when afterEventId is older than the 7 days the log keeps.",
  ),
  rest(
    "tumpel_turn_cancel",
    "POST",
    "/v1/turns/{turnId}/cancel",
    TurnPathSchema,
    "Cancel a turn that waits Offered behind another turn of its session and has not started: it fails Cancelled, naming you in its failure detail, and the turns behind it keep their order. Returns the turn. Refused TurnNotWaiting once the turn started or ended, which includes a turn whose prompt was folded into the turn that runs next; tumpel_session_stop with cancelTurn true ends a running turn.",
  ),
  rest(
    "tumpel_turn_steer",
    "POST",
    "/v1/turns/{turnId}/steers",
    TurnPathSchema.extend(SteerCreateSchema.shape),
    "Send a prompt to a Running turn: the harness reads it once the tool calls that are running end, also when they fail, or after the answer it is writing, and keeps working inside the same turn. Returns the steer, Pending. A steer misses its turn when the turn ends first: tumpel_turn_list_steers says whether it was Delivered, and the TurnCompleted or TurnFailed event counts the missed ones in missedSteers. Refused TurnNotRunning when the turn is not Running or its harness is done, and SteerUnsupported when the turn's box takes no steer: only Claude Code takes one. Send a follow-up turn instead then. Refused HostOffline when the turn's host gives no answer within 3 seconds: the steer can still arrive, so look for its id in tumpel_turn_list_steers before you send it again.",
  ),
  rest(
    "tumpel_turn_list_steers",
    "GET",
    "/v1/turns/{turnId}/steers",
    TurnPathSchema.extend(SteerListQuerySchema.shape),
    "List a turn's steers, newest first by default, each Pending, Delivered when it joined the harness's conversation, or TurnEnded when the turn ended before that was confirmed.",
  ),
  rest(
    "tumpel_turn_failure",
    "GET",
    "/v1/turns/{turnId}/failure",
    TurnPathSchema,
    "Read why a Failed turn failed. For PlanLimitReached with resendAt, Tumpel sends the turn again at that time. End your turn when a resend is pending.",
  ),
  {
    name: "tumpel_transcript_read",
    description:
      "Read a page of a session's harness-native JSONL transcript; turnId keeps one turn's lines, limit and maxBytes cap the page (by default the transcript chunk size, no line cap with compact, and 32768 bytes). Pass compact true to poll a live turn of a harness that tumpel_harness_list shows with compactTranscript true: it keeps the text the assistant wrote, shows each tool call as one line naming the tool and its first argument, keeps one line per token, cost or error report, shows a line that is not JSON as its text cut to one line, drops tool results, and names the session once and each turn once above its lines. Pass the cursor of the previous page as after to read on; finished is true when no turn is in flight and no line follows. Returns {form: Raw, sessionState, lines, cursor, finished}, or with compact {form: Compact, sessionId, sessionState, turns, cursor, finished}.",
    input: SessionPathSchema.extend(TranscriptQuerySchema.shape),
    request: { method: "GET", path: "/v1/sessions/{sessionId}/transcript" },
    answer: "rest",
  },
  rest(
    "tumpel_session_handovers",
    "GET",
    "/v1/sessions/{sessionId}/credential-handovers",
    SessionPathSchema.extend(CredentialHandoverListQuerySchema.shape),
    "List the credential handovers of a session, newest first by default: the variable names each turn offer carried, never their values.",
  ),
  rest(
    "tumpel_snapshot_list",
    "GET",
    "/v1/sessions/{sessionId}/snapshots",
    SessionPathSchema.extend(SnapshotListQuerySchema.shape),
    "List a session's snapshots, newest first by default, each stored or failed with its reason.",
  ),
  rest(
    "tumpel_snapshot_get",
    "GET",
    "/v1/snapshots/{snapshotId}",
    SnapshotPathSchema,
    "Read one snapshot: its stored size, or why it was not stored.",
  ),
  rest(
    "tumpel_metrics_catalog",
    "GET",
    "/v1/metrics",
    MetricWindowSchema,
    "List every metric with series seen between from and to (ISO 8601 with an offset), each with its unit, kind and its dimensions with their values and series counts. filter takes dimension:value entries; one dimension repeated is OR, different dimensions AND. turn.memory.used is the most memory a turn's box had in use; read its max and p90 by personaName and repository to choose a boxMemoryMib. It counts the turns of the last 90 days alone, also in a longer window. Returns {metrics: [{metric, unit, kind, description, facets}], usage: {tier, counters: [{measure, window, used, limit, resetsAt}]}}, where usage is the tenant's use of each of its limits in the current windows.",
  ),
  rest(
    "tumpel_metrics_query",
    "GET",
    "/v1/metrics/{metric}/series",
    MetricPathSchema.extend(MetricSeriesQuerySchema.shape),
    "Read a metric's buckets between from and to: bucket is Minute, Hour or Day (Day starts at midnight in the offset of from). groupBy takes up to two dimensions; past 20 groups the rest fold into one group whose values read Other. filter takes dimension:value entries as in tumpel_metrics_catalog. Each point has bucketStart, count, sum, min, max, p50, p90 and p99. The store keeps a sample of the points, so a count is an estimate and a max can miss the highest point. turn.memory.used counts every turn that reported it, in the bucket the turn was created in, and shows every group; it filters and groups by personaId, personaName and repository alone. A turn whose box was killed or lost reports no memory. Refused MetricRangeTooLarge past 500 buckets, for a window that starts more than 90 days ago or for too many groups; the fix says how to ask for less.",
  ),
  rest(
    "tumpel_metrics_turns",
    "GET",
    "/v1/metrics/{metric}/turns",
    MetricPathSchema.extend(MetricTurnQuerySchema.shape),
    "List the turn points behind a Turn metric between from and to, each with its turnId, sessionId, value and dimensions; sessionId keeps one session's points. order is CreatedAscending (oldest first, the default), CreatedDescending or ValueDescending, which puts the highest value first. turn.memory.used lists the turns of the last 90 days alone, also in a longer window, and filters by personaId, personaName and repository alone. Pass the cursor of the previous page with the same order to read on; finished is true when no point follows.",
  ),
];

const PATH_KEY = /\{(\w+)\}/g;

const pathKeys = (path: string): string[] => [...path.matchAll(PATH_KEY)].map((match) => match[1] ?? "");

const toolRequest = (
  tool: ToolDefinition,
  request: { method: Method; path: string; query?: string[] },
  args: Record<string, unknown>,
  origin: string,
): Request => {
  const keys = pathKeys(request.path);
  const path = request.path.replace(PATH_KEY, (_, key: string) => encodeURIComponent(String(args[key])));
  const carriesBody = tool.answer === "rest" && ["POST", "PUT", "PATCH"].includes(request.method);
  const rest = Object.entries(args).filter(([key]) => !keys.includes(key));
  const queried = (key: string): boolean => request.method === "GET" || (request.query ?? []).includes(key);
  const body = Object.fromEntries(rest.filter(([key]) => !queried(key)));
  const params = rest.filter(([key]) => queried(key));
  const query =
    params.length > 0
      ? `?${new URLSearchParams(
          params.flatMap(([key, value]) =>
            Array.isArray(value) ? value.map((entry) => [key, String(entry)]) : [[key, String(value)]],
          ),
        )}`
      : "";
  return new Request(`${origin}${path}${query}`, {
    method: request.method,
    headers: { "content-type": "application/json" },
    ...(carriesBody ? { body: JSON.stringify(body) } : {}),
  });
};

const refusalText = async (answer: Response): Promise<string> => {
  const problem = ProblemSchema.safeParse(await answer.json().catch(() => null));
  if (!problem.success) return `the control plane answered ${answer.status} without a problem document`;
  return `${problem.data.code}: ${problem.data.title}: ${problem.data.detail}. ${problem.data.fix}`;
};

const runTool = async (
  tool: ToolDefinition,
  args: Record<string, unknown>,
  dispatch: Dispatch,
  origin: string,
): Promise<ToolResult> => {
  if (tool.request !== null) {
    const answer = await dispatch(toolRequest(tool, tool.request, args, origin));
    if (!answer.ok) return { ok: false, error: await refusalText(answer) };
    if (tool.answer === "rest") {
      const text = answer.status === 204 ? "" : await answer.text();
      return { ok: true, text: text || (DONE[tool.name] ?? "Done") };
    }
  }
  if (tool.answer === "connectorTokenCommand") {
    return { ok: true, text: connectorTokenCommand(ConnectorPathSchema.parse(args)) };
  }
  if (tool.answer === "memberCommand") return { ok: true, text: memberCommand(MEMBER_WITHOUT_VALUE.parse(args)) };
  const entry = Object.fromEntries(Object.entries(args).filter(([key]) => key !== "secretSetId"));
  return { ok: true, text: JSON.stringify(ConfigSecretSetSchema.parse(entry)) };
};

interface Bound {
  dispatch: Dispatch;
  origin: string;
}

type Id = string | number | null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const reply = (id: Id, result: unknown, status = 200): Response =>
  Response.json({ jsonrpc: "2.0", id, result }, { status, headers: { "cache-control": "no-store" } });

const refuse = (id: Id, code: number, message: string, status: number, data?: unknown): Response =>
  Response.json(
    { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } },
    { status, headers: { "cache-control": "no-store" } },
  );

export const mcpRefusal = (status: number, body: Problem, headers: Record<string, string> = {}): Response => {
  const problem = ProblemSchema.parse(body);
  const answer = refuse(null, UNAUTHORIZED, `${problem.detail}; ${problem.fix}`, status, problem);
  for (const [name, value] of Object.entries(headers)) answer.headers.set(name, value);
  return answer;
};

const takesEventStream = (request: Request): boolean => {
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/event-stream") && !accept.includes("application/json") && !accept.includes("*/*");
};

const CARRIED_HEADERS = ["www-authenticate", "access-control-allow-origin", "vary"];

const asEventStream = async (answer: Response): Promise<Response> => {
  if (answer.body === null) return answer;
  const headers = new Headers({
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  });
  for (const name of CARRIED_HEADERS) {
    const value = answer.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(`event: message\ndata: ${await answer.text()}\n\n`, { status: answer.status, headers });
};

const decodeHeader = (value: string): string => {
  const sentinel = BASE64_SENTINEL.exec(value);
  if (!sentinel?.[1]) return value;
  return new TextDecoder().decode(Uint8Array.from(atob(sentinel[1]), (char) => char.charCodeAt(0)));
};

const unsupportedVersion = (id: Id, requested: string): Response =>
  refuse(id, UNSUPPORTED_VERSION, "Unsupported protocol version", 400, { supported: SUPPORTED_VERSIONS, requested });

const toolNamed = (name: unknown): ToolDefinition | undefined =>
  typeof name === "string" ? TOOLS.find((tool) => tool.name === name) : undefined;

const listResult = (): unknown => ({
  tools: TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: { type: "object", ...z.toJSONSchema(tool.input) },
  })),
});

const toolReply = (id: Id, outcome: ToolResult): Response => {
  const text = outcome.ok ? outcome.text : outcome.error;
  return reply(id, { content: [{ type: "text", text }], ...(outcome.ok ? {} : { isError: true }) });
};

const toolFailed = (id: Id, tool: ToolDefinition, error: unknown): Response => {
  console.error(`MCP tool ${tool.name} failed inside the control plane`, error);
  const reason = error instanceof Error ? error.message : String(error);
  return refuse(
    id,
    INTERNAL_ERROR,
    `${tool.name} failed inside the control plane: ${reason}; report the tool name and this message to the operator`,
    200,
  );
};

const callResult = async (id: Id, params: unknown, run: Bound): Promise<Response> => {
  if (!isRecord(params)) return refuse(id, INVALID_PARAMS, "tools/call takes {name, arguments}", 200);
  const tool = toolNamed(params.name);
  if (tool === undefined) return refuse(id, INVALID_PARAMS, `Unknown tool: ${String(params.name)}`, 200);
  const args = params.arguments;
  if (args !== undefined && !isRecord(args)) {
    return refuse(id, INVALID_PARAMS, `${tool.name} takes its arguments as a JSON object`, 200);
  }
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) {
    return toolReply(id, { ok: false, error: `${tool.name} refused its arguments: ${issues(parsed.error)}` });
  }
  return runTool(tool, parsed.data, run.dispatch, run.origin).then(
    (outcome) => toolReply(id, outcome),
    (error: unknown) => toolFailed(id, tool, error),
  );
};

const initializeResult = (params: unknown): unknown => {
  const wanted = isRecord(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
  return {
    protocolVersion: LEGACY_VERSIONS.includes(wanted) ? wanted : LATEST_LEGACY,
    capabilities: { tools: {} },
    serverInfo: SERVER_INFO,
    instructions: INSTRUCTIONS,
  };
};

const discoverResult = (): unknown => ({
  resultType: "complete",
  supportedVersions: SUPPORTED_VERSIONS,
  capabilities: { tools: {} },
  _meta: { [META_SERVER_INFO]: SERVER_INFO },
  instructions: INSTRUCTIONS,
});

const declaredVersion = (params: unknown): string | null => {
  if (!isRecord(params) || !isRecord(params._meta)) return null;
  const version = params._meta[META_VERSION];
  return typeof version === "string" ? version : null;
};

const headerMismatch = (request: Request, method: string, params: unknown, declared: string): string | null => {
  const header = (name: string): string | null => request.headers.get(name);
  const version = header("mcp-protocol-version");
  if (version === null) return "MCP-Protocol-Version is missing";
  if (version !== declared) {
    return `MCP-Protocol-Version header value '${version}' does not match the _meta value '${declared}'`;
  }
  const named = header("mcp-method");
  if (named === null) return "Mcp-Method is missing";
  if (named !== method) return `Mcp-Method header value '${named}' does not match body value '${method}'`;
  if (method !== "tools/call") return null;
  const name = isRecord(params) && typeof params.name === "string" ? params.name : "";
  const carried = header("mcp-name");
  if (carried === null) return "Mcp-Name is missing";
  if (decodeHeader(carried) !== name) return `Mcp-Name header value '${carried}' does not match body value '${name}'`;
  return null;
};

const modern = async (
  request: Request,
  id: Id,
  method: string,
  params: unknown,
  declared: string,
  run: Bound,
): Promise<Response> => {
  if (declared !== MODERN_VERSION) return unsupportedVersion(id, declared);
  const mismatch = headerMismatch(request, method, params, declared);
  if (mismatch !== null) return refuse(id, HEADER_MISMATCH, `Header mismatch: ${mismatch}`, 400);
  if (method === "server/discover") return reply(id, discoverResult());
  if (method === "tools/list") return reply(id, listResult());
  if (method === "tools/call") return callResult(id, params, run);
  return refuse(id, METHOD_NOT_FOUND, `Method not found: ${method}`, 404);
};

const legacy = async (request: Request, id: Id, method: string, params: unknown, run: Bound): Promise<Response> => {
  const version = request.headers.get("mcp-protocol-version");
  if (method !== "initialize" && version !== null && !LEGACY_VERSIONS.includes(version)) {
    return unsupportedVersion(id, version);
  }
  if (method === "initialize") return reply(id, initializeResult(params));
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, listResult());
  if (method === "tools/call") return callResult(id, params, run);
  return refuse(id, METHOD_NOT_FOUND, `Method not found: ${method}`, 404);
};

const answer = async (request: Request, authorize: Authorize): Promise<Response> => {
  const dispatch = await authorize();
  if (dispatch instanceof Response) return dispatch;
  const run: Bound = { dispatch, origin: new URL(request.url).origin };
  const bounded = await readBoundedJson(request);
  if (!bounded.ok) return refuse(null, INVALID_REQUEST, bounded.detail, 400);
  const body = bounded.value;
  if (body === null) return refuse(null, PARSE_ERROR, "the request body is not JSON", 400);
  if (Array.isArray(body)) {
    return refuse(null, INVALID_REQUEST, "this endpoint takes one JSON-RPC message per request", 400);
  }
  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return refuse(null, INVALID_REQUEST, 'a message must be {"jsonrpc": "2.0", "method": ...}', 400);
  }
  const { method, params, id } = body;
  if (id === undefined || id === null) return new Response(null, { status: 202 });
  if (typeof id !== "string" && typeof id !== "number") {
    return refuse(null, INVALID_REQUEST, "a message id is a string or a number", 400);
  }
  const declared = declaredVersion(params);
  return declared === null
    ? legacy(request, id, method, params, run)
    : modern(request, id, method, params, declared, run);
};

export const mcpEndpoint = async (request: Request, authorize: Authorize): Promise<Response> => {
  if (request.method !== "POST") {
    return refuse(
      null,
      INVALID_REQUEST,
      `/mcp answers a POST; it opens no stream of its own and keeps no session`,
      405,
    );
  }
  const answered = await answer(request, authorize);
  return takesEventStream(request) ? asEventStream(answered) : answered;
};
