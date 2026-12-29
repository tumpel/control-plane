import {
  AdmitInputSchema,
  AdmitResultSchema,
  ApplyConfigInputSchema,
  ApplyConfigResultSchema,
  ArbiterCreateSchema,
  ArbiterListQuerySchema,
  ArbiterPageSchema,
  ArbiterSchema,
  ArchiveBulkSessionsInputSchema,
  ArchiveBulkSessionsResultSchema,
  ArchiveSessionInputSchema,
  ArchiveSessionResultSchema,
  AttachPrebuildConfigurationSecretSetInputSchema,
  AttachPrebuildConfigurationSecretSetResultSchema,
  BaseImageReleasedInputSchema,
  BaseImageReleasedResultSchema,
  CancelTurnInputSchema,
  CancelTurnResultSchema,
  ChangeMergedEventSchema,
  ClearConnectorCredentialInputSchema,
  ClearConnectorCredentialResultSchema,
  CompleteSubscriptionInputSchema,
  CompleteSubscriptionResultSchema,
  ConfigCrewSchema,
  ConfigWriteSchema,
  ConnectorCallbackInputSchema,
  ConnectorCallbackResultSchema,
  ConnectorDeliveredInputSchema,
  ConnectorDeliveredResultSchema,
  CreateConnectorInputSchema,
  CreateConnectorResultSchema,
  CreatePersonaInputSchema,
  CreatePersonaResultSchema,
  CreatePrebuildConfigurationInputSchema,
  CreatePrebuildConfigurationResultSchema,
  CreatePushSubscriptionInputSchema,
  CreatePushSubscriptionResultSchema,
  CreateSecretSetInputSchema,
  CreateSecretSetResultSchema,
  CreateSubscriptionInputSchema,
  CreateSubscriptionResultSchema,
  CreateTriggerInputSchema,
  CreateTriggerResultSchema,
  CreateWebhookEndpointInputSchema,
  CreateWebhookEndpointResultSchema,
  CrewCreateSchema,
  CrewListQuerySchema,
  CrewPageSchema,
  CrewPathSchema,
  CrewSchema,
  DeleteConnectorInputSchema,
  DeleteConnectorResultSchema,
  DeletePersonaInputSchema,
  DeletePersonaResultSchema,
  DeletePrebuildConfigurationInputSchema,
  DeletePrebuildConfigurationResultSchema,
  DeletePushSubscriptionInputSchema,
  DeletePushSubscriptionResultSchema,
  DeleteSecretSetInputSchema,
  DeleteSessionInputSchema,
  DeleteSessionResultSchema,
  DeleteSubscriptionInputSchema,
  DeleteSubscriptionResultSchema,
  DeleteTriggerInputSchema,
  DeleteTriggerResultSchema,
  DeleteWebhookEndpointInputSchema,
  DeleteWebhookEndpointResultSchema,
  DetachPrebuildConfigurationSecretSetInputSchema,
  DetachPrebuildConfigurationSecretSetResultSchema,
  DispatchGrantSchema,
  FollowEventsInputSchema,
  FollowEventsResultSchema,
  ForgetHostUsageInputSchema,
  ForgetHostUsageResultSchema,
  GetBulkSessionsInputSchema,
  GetBulkSessionsResultSchema,
  GetClaudeSetupInputSchema,
  GetClaudeSetupResultSchema,
  GetConnectorInputSchema,
  GetConnectorResultSchema,
  GetMistralSignInInputSchema,
  GetMistralSignInResultSchema,
  GetOpenRouterAuthorizationInputSchema,
  GetOpenRouterAuthorizationResultSchema,
  GetPersonaInputSchema,
  GetPersonaResultSchema,
  GetPrebuildConfigurationInputSchema,
  GetPrebuildConfigurationResultSchema,
  GetPrebuildFailureInputSchema,
  GetPrebuildFailureResultSchema,
  GetPrebuildInputSchema,
  GetPrebuildResultSchema,
  GetPrebuildSettingsInputSchema,
  GetPrebuildSettingsResultSchema,
  GetSecretSetInputSchema,
  GetSecretSetResultSchema,
  GetSessionInputSchema,
  GetSessionResultSchema,
  GetSnapshotInputSchema,
  GetSnapshotResultSchema,
  GetSubscriptionInputSchema,
  GetSubscriptionResultSchema,
  GetTriggerInputSchema,
  GetTriggerResultSchema,
  GetTurnFailureInputSchema,
  GetTurnFailureResultSchema,
  GetTurnInputSchema,
  GetTurnResultSchema,
  GetWebhookEndpointInputSchema,
  GetWebhookEndpointResultSchema,
  GroupTurnMemoryInputSchema,
  GroupTurnMemoryResultSchema,
  HostAdmissionRaisedInputSchema,
  HostAdmissionRaisedResultSchema,
  HostGoneInputSchema,
  HostGoneResultSchema,
  HostHeartbeatInputSchema,
  HostHeartbeatResultSchema,
  HostHelloInputSchema,
  HostHelloResultSchema,
  HostMessageInputSchema,
  HostMessageResultSchema,
  ListClaudeSetupsInputSchema,
  ListClaudeSetupsResultSchema,
  ListConnectorsInputSchema,
  ListConnectorsResultSchema,
  ListCredentialHandoversInputSchema,
  ListCredentialHandoversResultSchema,
  ListEventsInputSchema,
  ListEventsResultSchema,
  ListHandedVariablesInputSchema,
  ListHandedVariablesResultSchema,
  ListHostUsageInputSchema,
  ListHostUsageResultSchema,
  ListPersonasInputSchema,
  ListPersonasResultSchema,
  ListPrebuildConfigurationsInputSchema,
  ListPrebuildConfigurationsResultSchema,
  ListPrebuildsInputSchema,
  ListPrebuildsResultSchema,
  ListPushSubscriptionsInputSchema,
  ListPushSubscriptionsResultSchema,
  ListSecretSetsResultSchema,
  ListSessionsInputSchema,
  ListSessionsResultSchema,
  ListSnapshotsInputSchema,
  ListSnapshotsResultSchema,
  ListSteersInputSchema,
  ListSteersResultSchema,
  ListStopFailuresInputSchema,
  ListStopFailuresResultSchema,
  ListSubscriptionsInputSchema,
  ListSubscriptionsResultSchema,
  ListTriggersInputSchema,
  ListTriggersResultSchema,
  ListTurnMemoryInputSchema,
  ListTurnMemoryResultSchema,
  ListTurnsInputSchema,
  ListTurnsResultSchema,
  ListWebhookEndpointsInputSchema,
  ListWebhookEndpointsResultSchema,
  OfferReadySchema,
  OfferWithdrawnSchema,
  OpenInputSchema,
  OpenResultSchema,
  OpenRouterCallbackInputSchema,
  OpenRouterCallbackResultSchema,
  OpenRouterSecretSetsInputSchema,
  OpenRouterSecretSetsResultSchema,
  OrderRefusedSchema,
  PatchPersonaFilesInputSchema,
  PatchPersonaFilesResultSchema,
  PatchPersonaInputSchema,
  PatchPersonaResultSchema,
  PatchSecretSetInputSchema,
  PatchSecretSetResultSchema,
  PatchSessionInputSchema,
  PatchSessionResultSchema,
  PatchSessionTagsInputSchema,
  PatchSessionTagsResultSchema,
  PauseSubscriptionInputSchema,
  PauseSubscriptionResultSchema,
  PersonaSecretLimit,
  PrebuildConfigurationListQuerySchema,
  PrebuildListQuerySchema,
  PrebuildPushedInputSchema,
  PrebuildPushedResultSchema,
  PrepareClaudeSetupInputSchema,
  PrepareClaudeSetupResultSchema,
  PrepareOfferInputSchema as PrepareTurnOfferInputSchema,
  ReadLimitsInputSchema,
  ReadLimitsResultSchema,
  ReadSessionLifecycleInputSchema,
  ReadSessionLifecycleResultSchema,
  ReadSubscriptionSettingsInputSchema,
  ReadSubscriptionSettingsResultSchema,
  ReadUsageInputSchema,
  ReadUsageResultSchema,
  RecordSendRefusalInputSchema,
  RecordSendRefusalResultSchema,
  RecordSoftLimitPassInputSchema,
  RecordSoftLimitPassResultSchema,
  RecordStartRefusalInputSchema,
  RecordStartRefusalResultSchema,
  RecordTurnMemoryInputSchema,
  RecordTurnMemoryResultSchema,
  RemoveSecretMemberInputSchema,
  RemoveSecretMemberResultSchema,
  RenameConnectorInputSchema,
  RenameConnectorResultSchema,
  RepositoryReadTokenInputSchema,
  RepositoryReadTokenResultSchema,
  RequestCallerSchema,
  ResumeSubscriptionInputSchema,
  ResumeSubscriptionResultSchema,
  RulingListQuerySchema,
  RulingMetadataSchema,
  RulingOutcomeWriteSchema,
  RulingPageSchema,
  RunningTurnsByHostInputSchema,
  RunningTurnsByHostResultSchema,
  SecretKeySchema,
  SecretSetDeletedSchema,
  SecretSetInUseSchema,
  SecretSetNotFoundSchema,
  SecretSetOnboardedSchema,
  SecretSetSchema,
  SecretSetUnionRefusedSchema,
  SecretSetUnreadableSchema,
  SendTurnInputSchema,
  SendTurnResultSchema,
  ServeConnectorTokenInputSchema,
  ServeConnectorTokenResultSchema,
  SessionFilterSchema,
  SessionLifecycleTimeoutsSchema,
  SessionStatusPageSchema,
  SessionStatusQuerySchema,
  SessionViewSchema,
  SetBulkSessionTagsInputSchema,
  SetBulkSessionTagsResultSchema,
  SetLimitsInputSchema,
  SetLimitsResultSchema,
  SetPrebuildConfigurationStatusInputSchema,
  SetPrebuildConfigurationStatusResultSchema,
  SetSecretMemberInputSchema,
  SetSecretMemberResultSchema,
  SetSessionLifecycleInputSchema,
  SetSessionLifecycleResultSchema,
  SetSmartSubscriptionInputSchema,
  SetSmartSubscriptionResultSchema,
  SetStaticTokenInputSchema,
  SetStaticTokenResultSchema,
  SetSubscriptionSettingsInputSchema,
  SetSubscriptionSettingsResultSchema,
  SetWebhookEndpointStatusInputSchema,
  SetWebhookEndpointStatusResultSchema,
  StartClaudeSetupInputSchema,
  StartClaudeSetupResultSchema,
  StartConnectorAuthorizationInputSchema,
  StartConnectorAuthorizationResultSchema,
  StartMistralSignInInputSchema,
  StartMistralSignInResultSchema,
  StartOpenRouterAuthorizationInputSchema,
  StartOpenRouterAuthorizationResultSchema,
  StartSessionFromIssueInputSchema,
  StartSessionFromIssueResultSchema,
  StartSessionInputSchema,
  StartSessionResultSchema,
  StartUnplacedSchema,
  SteerTurnInputSchema,
  SteerTurnResultSchema,
  StopSessionInputSchema,
  StopSessionResultSchema,
  StoredPersonaSchema,
  StoredTurnOfferSchema,
  StoredWakeTriggerSetSchema,
  SubmitClaudeSetupCodeInputSchema,
  SubmitClaudeSetupCodeResultSchema,
  SupervisorUpdateInputSchema,
  SupervisorUpdateResultSchema,
  SupervisorUpdatesInputSchema,
  SupervisorUpdatesResultSchema,
  TenantApiProtocol,
  TenantRefusalSchema,
  TranscriptCursorInputSchema,
  TranscriptCursorResultSchema,
  TriggerFiredInputSchema,
  TriggerFiredResultSchema,
  TriggerLimitReachedSchema,
  TriggerSchema,
  TurnFailureSchema,
  UnknownConnectorsInputSchema,
  UnknownConnectorsResultSchema,
  UpdatePersonaInputSchema,
  UpdatePersonaResultSchema,
  UpdatePrebuildConfigurationInputSchema,
  UpdatePrebuildConfigurationResultSchema,
  UpdatePrebuildSettingsInputSchema,
  UpdatePrebuildSettingsResultSchema,
  UpdateSecretSetInputSchema,
  UpdateSecretSetResultSchema,
  UpdateTriggerInputSchema,
  UpdateTriggerResultSchema,
  WakeTriggerSchema,
  WriteClaudeSetupTokenInputSchema,
  WriteClaudeSetupTokenResultSchema,
} from "@tumpel/schemas";
import { z } from "zod";
import { problem } from "./http.ts";
import { CURSOR_ISSUE, pagedQuery, readableCursor } from "./paging.ts";
import { ListSecretSetsInput } from "./secret-set-list.ts";

const UnprocessedSchema = z.object({ unprocessed: z.string() });
export type Unprocessed = z.infer<typeof UnprocessedSchema>;
const PrepareOfferInputSchema = PrepareTurnOfferInputSchema.extend({ boxId: StoredTurnOfferSchema.shape.boxId });
const HostSilentSchema = z.object({ kind: z.literal("HostSilent"), host: z.string() });
const SteerSentSchema = z.object({ sent: z.union([SteerTurnResultSchema.shape.sent, HostSilentSchema]) });
export const PrepareOfferResultSchema = z.object({
  prepared: z.union([
    OfferReadySchema.extend({
      credential: DispatchGrantSchema,
      harnessVersion: StoredTurnOfferSchema.shape.harnessVersion,
    }),
    OfferWithdrawnSchema,
  ]),
});
const SessionFilterInput = SessionFilterSchema.extend({
  startedAfter: z.int().optional(),
  startedBefore: z.int().optional(),
  title: z.string().min(1).max(128).optional(),
  withTotal: z.boolean().optional(),
});
const ListSessionsInput = ListSessionsInputSchema.extend({ filter: SessionFilterInput });
const listAfter = PrebuildListQuerySchema.shape.after
  .unwrap()
  .regex(/^\d{1,15}:[\s\S]{1,64}$/, "use the nextCursor from the previous page")
  .optional();
export const PagedPrebuildListQuerySchema = PrebuildListQuerySchema.extend({ after: listAfter });
export const PagedPrebuildConfigurationListQuerySchema = PrebuildConfigurationListQuerySchema.refine(
  readableCursor("CreatedDescending"),
  CURSOR_ISSUE,
);
const ListPrebuildsInput = ListPrebuildsInputSchema.extend({ after: listAfter });
export const PagedSessionStatusQuerySchema = SessionStatusQuerySchema.extend({ after: listAfter });
const UnplacedSchema = StartUnplacedSchema.extend({ refusal: OrderRefusedSchema.shape.detail.optional() });
const [startedSession, startDraining, , ...startRefusals] = StartSessionResultSchema.shape.started.options;
const StartSessionPlacedSchema = z.object({
  started: z.union([startedSession, startDraining, UnplacedSchema, ...startRefusals]),
});
const [startedFromIssue] = StartSessionFromIssueResultSchema.shape.started.options;
const StartSessionFromIssuePlacedSchema = z.object({
  started: z.union([startedFromIssue, startDraining, UnplacedSchema, ...startRefusals]),
});
const StartSessionInput = StartSessionInputSchema;
const StartSessionFromIssueInput = StartSessionFromIssueInputSchema;
const ReadPersonaSecretKeysInputSchema = GetPersonaInputSchema.pick({ tenantId: true, personaId: true });
const ReadSecretSetKeysInputSchema = ReadPersonaSecretKeysInputSchema.pick({ tenantId: true }).extend({
  secretSetIds: StoredPersonaSchema.shape.secretSetIds,
});
const SecretSetKeysSchema = z.object({
  kind: z.literal("Resolved"),
  members: SecretKeySchema.array().max(PersonaSecretLimit.UnionMembers),
  names: SecretSetSchema.shape.name.array().min(1).max(100),
});
const PersonaSecretKeysSchema = SecretSetKeysSchema.extend({ persona: StoredPersonaSchema });
const PersonaMissingSchema = z.object({ kind: z.literal("PersonaNotFound") });
const SecretSetIdNotFoundSchema = z.object({
  kind: z.literal("NotFound"),
  secretSetId: SecretSetSchema.shape.secretSetId,
});
const ReadPersonaSecretKeysResultSchema = z.object({
  read: z.discriminatedUnion("kind", [
    PersonaSecretKeysSchema,
    PersonaMissingSchema,
    SecretSetUnreadableSchema,
    SecretSetUnionRefusedSchema,
  ]),
});
const [
  turnSent,
  turnDraining,
  turnStranded,
  ,
  turnDisconnected,
  turnReleaseUnreadable,
  turnSessionNotFound,
  turnSessionStopping,
  turnSessionArchived,
  turnSessionFailed,
  turnCredentialRefused,
  turnSecretSetUnionRefused,
] = SendTurnResultSchema.shape.sent.options;
const SendTurnSentSchema = z.object({
  sent: z.union([
    turnSent,
    turnDraining,
    turnStranded,
    UnplacedSchema,
    turnDisconnected,
    turnReleaseUnreadable,
    turnSessionNotFound,
    turnSessionStopping,
    turnSessionArchived,
    turnSessionFailed.extend({ reason: TurnFailureSchema.shape.reason, detail: TurnFailureSchema.shape.detail }),
    turnCredentialRefused,
    turnSecretSetUnionRefused,
  ]),
});
const RevokeHostInputSchema = ForgetHostUsageInputSchema.extend({
  tenantId: z.string().min(1).max(64),
  drainUntil: z.int(),
  alreadyRevoked: z.boolean(),
});
const TenantOnlySchema = GetPersonaInputSchema.pick({ tenantId: true });
const TurnInBoxInputSchema = ServeConnectorTokenInputSchema.pick({ turnId: true }).extend({
  boxId: StoredTurnOfferSchema.shape.boxId,
});
const TurnInBoxResultSchema = z.object({ admission: z.enum(["Running", "NotRunning", "Refused"]) });
const ReadHostUsageInputSchema = TenantOnlySchema.extend({
  hostIds: z.array(z.string().min(1).max(64)).max(10000),
});
const ReadHostUsageResultSchema = ListHostUsageResultSchema.pick({ usage: true });
const CrewWrittenSchema = z.object({
  written: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("Written"), crew: CrewSchema }),
    z.object({ kind: z.literal("NotFound") }),
    z.object({ kind: z.literal("PersonaNotFound"), personaId: CrewSchema.shape.foremanPersonaId }),
    z.object({ kind: z.literal("ArbiterNotFound"), arbiterId: ArbiterSchema.shape.arbiterId }),
    z.object({ kind: z.literal("Conflict"), constraint: z.string() }),
  ]),
});
const DeletePersonaInCrewResultSchema = z.object({
  deleted: z.union([
    ...DeletePersonaResultSchema.shape.deleted.options,
    z.object({ kind: z.literal("InCrew"), crews: CrewSchema.shape.name.array().min(1) }),
  ]),
});
const ReadSecretSetKeysResultSchema = z.object({
  read: z.discriminatedUnion("kind", [
    SecretSetKeysSchema,
    SecretSetIdNotFoundSchema,
    SecretSetUnreadableSchema,
    SecretSetUnionRefusedSchema,
  ]),
});

const DeleteSecretSetOrArbiterInUseResultSchema = z.object({
  deleted: z.union([
    SecretSetDeletedSchema,
    SecretSetNotFoundSchema,
    SecretSetInUseSchema,
    SecretSetOnboardedSchema,
    z.object({ kind: z.literal("ArbiterInUse"), arbiters: ArbiterSchema.shape.name.array().min(1) }),
  ]),
});
const ApplyConfigOrArbiterInUseResultSchema = z.object({
  applied: z.union([
    ...ApplyConfigResultSchema.shape.applied.options,
    z.object({ kind: z.literal("PersonaInUse"), personaId: z.string(), sessions: z.string().array().min(1) }),
    z.object({
      kind: z.literal("ArbiterInUse"),
      secretSetId: ArbiterSchema.shape.secretSetId,
      arbiters: ArbiterSchema.shape.name.array().min(1),
    }),
    z.object({
      kind: z.literal("InCrew"),
      arbiterId: ArbiterSchema.shape.arbiterId,
      crews: CrewSchema.shape.name.array().min(1),
    }),
  ]),
});
const CreateTriggerOrConnectorNotAttachedResultSchema = z.object({
  created: z.union([
    ...CreateTriggerResultSchema.shape.created.options,
    z.object({ kind: z.literal("ConnectorNotAttached") }),
  ]),
});
const SetWakeTriggersInputSchema = GetSessionInputSchema.extend({
  triggers: WakeTriggerSchema.extend({ triggerId: GetTriggerInputSchema.shape.triggerId }).array().max(10),
  wakeName: StoredWakeTriggerSetSchema.shape.wakeName,
  principalId: z.string().min(1).max(64),
  caller: RequestCallerSchema,
  now: z.int(),
});
const ReadSessionViewResultSchema = z.object({ view: SessionViewSchema.nullable() });
const RefusedPlaceSchema = z.int().min(1);
const SetWakeTriggersResultSchema = z.object({
  set: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("Set"),
      triggers: StoredWakeTriggerSetSchema.shape.triggers,
      removedTriggerIds: z.string().array(),
    }),
    z.object({ kind: z.enum(["NotFound", "Archived", "Failed"]) }),
    TriggerLimitReachedSchema.extend({ place: RefusedPlaceSchema }),
    z.object({ kind: z.enum(["ConnectorNotAttached", "NameTaken"]), place: RefusedPlaceSchema }),
  ]),
});
export const MAX_CONFIG_CHANGES = 5000;

const ApplyConfigWithConfigWritesInputSchema = ApplyConfigInputSchema.extend({
  writes: z
    .discriminatedUnion("kind", [
      ...ConfigWriteSchema.options,
      z.object({ kind: z.literal("CreateArbiter"), arbiter: ArbiterCreateSchema }),
      z.object({
        kind: z.literal("UpdateArbiter"),
        arbiterId: ArbiterSchema.shape.arbiterId,
        arbiter: ArbiterCreateSchema,
      }),
      z.object({ kind: z.literal("DeleteArbiter"), arbiterId: ArbiterSchema.shape.arbiterId }),
      z.object({ kind: z.literal("CreateCrew"), crew: ConfigCrewSchema }),
      z.object({ kind: z.literal("UpdateCrew"), crewId: CrewSchema.shape.crewId, crew: ConfigCrewSchema }),
      z.object({ kind: z.literal("DeleteCrew"), crewId: CrewSchema.shape.crewId }),
    ])
    .array()
    .max(MAX_CONFIG_CHANGES),
});
const ListArbitersInputSchema = ArbiterSchema.pick({ tenantId: true });
const GetArbiterInputSchema = ArbiterSchema.pick({ tenantId: true, arbiterId: true });
const CreateArbiterInputSchema = ListArbitersInputSchema.extend({
  caller: RequestCallerSchema,
  arbiter: ArbiterCreateSchema,
  now: z.int(),
});
const UpdateArbiterInputSchema = CreateArbiterInputSchema.extend({ arbiterId: ArbiterSchema.shape.arbiterId });
const ArbiterWrittenSchema = z.object({
  written: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("Written"), arbiter: ArbiterSchema }),
    z.object({ kind: z.enum(["NotFound", "NameTaken", "SecretSetNotFound", "SecretSetNotOwned"]) }),
  ]),
});

const ArbiterKeyResultSchema = z.object({
  found: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("Found"), arbiter: ArbiterSchema, key: z.string().min(1) }),
    z.object({ kind: z.literal("NotFound") }),
    z.object({ kind: z.literal("CredentialMissing"), arbiter: ArbiterSchema, secretSetName: z.string().min(1) }),
  ]),
});
const RecordRulingInputSchema = ListArbitersInputSchema.extend({
  ruling: RulingMetadataSchema.omit({ tenantId: true, outcome: true }).extend({
    principalId: z.string().min(1).max(64),
    arbiterModel: ArbiterSchema.shape.model,
    document: z.object({ key: z.string().min(1), digest: z.string().length(64), size: z.int().min(1) }),
    isReady: z.boolean().default(true),
  }),
});
const GetRulingInputSchema = RulingMetadataSchema.pick({ tenantId: true, rulingId: true });
const RecordRulingOutcomeInputSchema = GetRulingInputSchema.extend({
  principalId: z.string().min(1).max(64),
  caller: RequestCallerSchema,
  outcome: RulingOutcomeWriteSchema,
  now: z.int(),
});

export const TENANT_OPERATIONS = {
  listArbiters: {
    input: ListArbitersInputSchema.extend(ArbiterListQuerySchema.shape),
    result: ArbiterPageSchema.omit({ items: true }).extend({ arbiters: ArbiterSchema.array() }),
  },
  getArbiter: { input: GetArbiterInputSchema, result: z.object({ arbiter: ArbiterSchema.nullable() }) },
  createArbiter: { input: CreateArbiterInputSchema, result: ArbiterWrittenSchema },
  updateArbiter: { input: UpdateArbiterInputSchema, result: ArbiterWrittenSchema },
  deleteArbiter: {
    input: GetArbiterInputSchema,
    result: z.object({
      deleted: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("Deleted") }),
        z.object({ kind: z.literal("NotFound") }),
        z.object({ kind: z.literal("InCrew"), crews: CrewSchema.shape.name.array().min(1) }),
      ]),
    }),
  },
  arbiterKey: { input: GetArbiterInputSchema, result: ArbiterKeyResultSchema },
  recordRuling: { input: RecordRulingInputSchema, result: z.object({ recorded: z.boolean() }) },
  publishRuling: { input: GetRulingInputSchema, result: z.object({ published: z.boolean() }) },
  listRulings: {
    input: ListArbitersInputSchema.extend({ filter: pagedQuery(RulingListQuerySchema, "CreatedDescending") }),
    result: z.object({ rulings: RulingMetadataSchema.array(), nextCursor: RulingPageSchema.shape.nextCursor }),
  },
  getRuling: {
    input: GetRulingInputSchema,
    result: z.object({
      found: z
        .object({
          ruling: RulingMetadataSchema,
          arbiterModel: ArbiterSchema.shape.model,
          documentKey: z.string().min(1),
        })
        .nullable(),
    }),
  },
  recordRulingOutcome: {
    input: RecordRulingOutcomeInputSchema,
    result: z.object({ recorded: z.object({ ruling: RulingMetadataSchema, changed: z.boolean() }).nullable() }),
  },
  listPersonas: { input: ListPersonasInputSchema, result: ListPersonasResultSchema },
  listConfigResources: {
    input: TenantOnlySchema,
    result: z.object({
      personas: StoredPersonaSchema.array(),
      arbiters: ArbiterSchema.array(),
      crews: CrewSchema.array(),
      triggers: TriggerSchema.array(),
      sessionLifecycle: SessionLifecycleTimeoutsSchema,
      onboardedSecretSetIds: SecretSetSchema.shape.secretSetId.array(),
      openSessions: z.object({ sessionId: z.string(), personaId: z.string() }).array(),
    }),
  },
  getPersona: { input: GetPersonaInputSchema, result: GetPersonaResultSchema },
  readPersonaSecretKeys: {
    input: ReadPersonaSecretKeysInputSchema,
    result: ReadPersonaSecretKeysResultSchema,
  },
  readSecretSetKeys: {
    input: ReadSecretSetKeysInputSchema,
    result: ReadSecretSetKeysResultSchema,
  },
  createPersona: { input: CreatePersonaInputSchema, result: CreatePersonaResultSchema },
  updatePersona: { input: UpdatePersonaInputSchema, result: UpdatePersonaResultSchema },
  patchPersona: { input: PatchPersonaInputSchema, result: PatchPersonaResultSchema },
  patchPersonaFiles: { input: PatchPersonaFilesInputSchema, result: PatchPersonaFilesResultSchema },
  deletePersona: { input: DeletePersonaInputSchema, result: DeletePersonaInCrewResultSchema },
  listCrews: {
    input: TenantOnlySchema.extend(CrewListQuerySchema.shape),
    result: z.object({ crews: CrewSchema.array(), nextCursor: CrewPageSchema.shape.nextCursor }),
  },
  getCrew: { input: TenantOnlySchema.extend(CrewPathSchema.shape), result: z.object({ crew: CrewSchema.nullable() }) },
  createCrew: {
    input: TenantOnlySchema.extend({ crew: CrewCreateSchema, now: z.int() }),
    result: CrewWrittenSchema,
  },
  updateCrew: {
    input: TenantOnlySchema.extend({ ...CrewPathSchema.shape, crew: CrewCreateSchema, now: z.int() }),
    result: CrewWrittenSchema,
  },
  deleteCrew: { input: TenantOnlySchema.extend(CrewPathSchema.shape), result: z.object({ deleted: z.boolean() }) },
  open: { input: OpenInputSchema, result: OpenResultSchema },
  supervisorUpdate: { input: SupervisorUpdateInputSchema, result: SupervisorUpdateResultSchema },
  supervisorUpdates: { input: SupervisorUpdatesInputSchema, result: SupervisorUpdatesResultSchema },
  listSecretSets: { input: ListSecretSetsInput, result: ListSecretSetsResultSchema },
  getSecretSet: { input: GetSecretSetInputSchema, result: GetSecretSetResultSchema },
  createSecretSet: { input: CreateSecretSetInputSchema, result: CreateSecretSetResultSchema },
  updateSecretSet: { input: UpdateSecretSetInputSchema, result: UpdateSecretSetResultSchema },
  patchSecretSet: { input: PatchSecretSetInputSchema, result: PatchSecretSetResultSchema },
  setSecretMember: { input: SetSecretMemberInputSchema, result: SetSecretMemberResultSchema },
  removeSecretMember: { input: RemoveSecretMemberInputSchema, result: RemoveSecretMemberResultSchema },
  deleteSecretSet: { input: DeleteSecretSetInputSchema, result: DeleteSecretSetOrArbiterInUseResultSchema },
  applyConfig: { input: ApplyConfigWithConfigWritesInputSchema, result: ApplyConfigOrArbiterInUseResultSchema },
  listConnectors: { input: ListConnectorsInputSchema, result: ListConnectorsResultSchema },
  getConnector: { input: GetConnectorInputSchema, result: GetConnectorResultSchema },
  createConnector: { input: CreateConnectorInputSchema, result: CreateConnectorResultSchema },
  renameConnector: { input: RenameConnectorInputSchema, result: RenameConnectorResultSchema },
  deleteConnector: { input: DeleteConnectorInputSchema, result: DeleteConnectorResultSchema },
  setStaticToken: { input: SetStaticTokenInputSchema, result: SetStaticTokenResultSchema },
  clearConnectorCredential: {
    input: ClearConnectorCredentialInputSchema,
    result: ClearConnectorCredentialResultSchema,
  },
  startConnectorAuthorization: {
    input: StartConnectorAuthorizationInputSchema,
    result: StartConnectorAuthorizationResultSchema,
  },
  connectorCallback: { input: ConnectorCallbackInputSchema, result: ConnectorCallbackResultSchema },
  serveConnectorToken: { input: ServeConnectorTokenInputSchema, result: ServeConnectorTokenResultSchema },
  turnInBox: { input: TurnInBoxInputSchema, result: TurnInBoxResultSchema },
  unknownConnectors: { input: UnknownConnectorsInputSchema, result: UnknownConnectorsResultSchema },
  startOpenRouterAuthorization: {
    input: StartOpenRouterAuthorizationInputSchema,
    result: StartOpenRouterAuthorizationResultSchema,
  },
  getOpenRouterAuthorization: {
    input: GetOpenRouterAuthorizationInputSchema,
    result: GetOpenRouterAuthorizationResultSchema,
  },
  openRouterCallback: { input: OpenRouterCallbackInputSchema, result: OpenRouterCallbackResultSchema },
  openRouterSecretSets: { input: OpenRouterSecretSetsInputSchema, result: OpenRouterSecretSetsResultSchema },
  startMistralSignIn: { input: StartMistralSignInInputSchema, result: StartMistralSignInResultSchema },
  getMistralSignIn: { input: GetMistralSignInInputSchema, result: GetMistralSignInResultSchema },
  startClaudeSetup: { input: StartClaudeSetupInputSchema, result: StartClaudeSetupResultSchema },
  getClaudeSetup: { input: GetClaudeSetupInputSchema, result: GetClaudeSetupResultSchema },
  listClaudeSetups: { input: ListClaudeSetupsInputSchema, result: ListClaudeSetupsResultSchema },
  submitClaudeSetupCode: { input: SubmitClaudeSetupCodeInputSchema, result: SubmitClaudeSetupCodeResultSchema },
  writeClaudeSetupToken: { input: WriteClaudeSetupTokenInputSchema, result: WriteClaudeSetupTokenResultSchema },
  prepareClaudeSetup: { input: PrepareClaudeSetupInputSchema, result: PrepareClaudeSetupResultSchema },
  listPrebuilds: { input: ListPrebuildsInput, result: ListPrebuildsResultSchema },
  getPrebuild: { input: GetPrebuildInputSchema, result: GetPrebuildResultSchema },
  getPrebuildFailure: { input: GetPrebuildFailureInputSchema, result: GetPrebuildFailureResultSchema },
  createPrebuildConfiguration: {
    input: CreatePrebuildConfigurationInputSchema,
    result: CreatePrebuildConfigurationResultSchema,
  },
  listPrebuildConfigurations: {
    input: ListPrebuildConfigurationsInputSchema,
    result: ListPrebuildConfigurationsResultSchema,
  },
  getPrebuildConfiguration: {
    input: GetPrebuildConfigurationInputSchema,
    result: GetPrebuildConfigurationResultSchema,
  },
  updatePrebuildConfiguration: {
    input: UpdatePrebuildConfigurationInputSchema,
    result: UpdatePrebuildConfigurationResultSchema,
  },
  attachPrebuildConfigurationSecretSet: {
    input: AttachPrebuildConfigurationSecretSetInputSchema,
    result: AttachPrebuildConfigurationSecretSetResultSchema,
  },
  detachPrebuildConfigurationSecretSet: {
    input: DetachPrebuildConfigurationSecretSetInputSchema,
    result: DetachPrebuildConfigurationSecretSetResultSchema,
  },
  setPrebuildConfigurationStatus: {
    input: SetPrebuildConfigurationStatusInputSchema,
    result: SetPrebuildConfigurationStatusResultSchema,
  },
  deletePrebuildConfiguration: {
    input: DeletePrebuildConfigurationInputSchema,
    result: DeletePrebuildConfigurationResultSchema,
  },
  getPrebuildSettings: { input: GetPrebuildSettingsInputSchema, result: GetPrebuildSettingsResultSchema },
  updatePrebuildSettings: { input: UpdatePrebuildSettingsInputSchema, result: UpdatePrebuildSettingsResultSchema },
  prebuildPushed: { input: PrebuildPushedInputSchema, result: PrebuildPushedResultSchema },
  baseImageReleased: { input: BaseImageReleasedInputSchema, result: BaseImageReleasedResultSchema },
  repositoryReadToken: { input: RepositoryReadTokenInputSchema, result: RepositoryReadTokenResultSchema },
  startSession: { input: StartSessionInput, result: StartSessionPlacedSchema },
  startSessionFromIssue: { input: StartSessionFromIssueInput, result: StartSessionFromIssuePlacedSchema },
  sendTurn: { input: SendTurnInputSchema, result: SendTurnSentSchema },
  stopSession: { input: StopSessionInputSchema, result: StopSessionResultSchema },
  cancelTurn: { input: CancelTurnInputSchema, result: CancelTurnResultSchema },
  steerTurn: { input: SteerTurnInputSchema, result: SteerSentSchema },
  listSteers: { input: ListSteersInputSchema, result: ListSteersResultSchema },
  archiveSession: { input: ArchiveSessionInputSchema, result: ArchiveSessionResultSchema },
  archiveBulkSessions: { input: ArchiveBulkSessionsInputSchema, result: ArchiveBulkSessionsResultSchema },
  createSubscription: { input: CreateSubscriptionInputSchema, result: CreateSubscriptionResultSchema },
  listSubscriptions: { input: ListSubscriptionsInputSchema, result: ListSubscriptionsResultSchema },
  getSubscription: { input: GetSubscriptionInputSchema, result: GetSubscriptionResultSchema },
  pauseSubscription: { input: PauseSubscriptionInputSchema, result: PauseSubscriptionResultSchema },
  resumeSubscription: { input: ResumeSubscriptionInputSchema, result: ResumeSubscriptionResultSchema },
  deleteSubscription: { input: DeleteSubscriptionInputSchema, result: DeleteSubscriptionResultSchema },
  completeSubscription: { input: CompleteSubscriptionInputSchema, result: CompleteSubscriptionResultSchema },
  readSubscriptionSettings: {
    input: ReadSubscriptionSettingsInputSchema,
    result: ReadSubscriptionSettingsResultSchema,
  },
  setSubscriptionSettings: {
    input: SetSubscriptionSettingsInputSchema,
    result: SetSubscriptionSettingsResultSchema,
  },
  setSmartSubscription: { input: SetSmartSubscriptionInputSchema, result: SetSmartSubscriptionResultSchema },
  createTrigger: {
    input: CreateTriggerInputSchema.extend({ caller: RequestCallerSchema }),
    result: CreateTriggerOrConnectorNotAttachedResultSchema,
  },
  listTriggers: { input: ListTriggersInputSchema, result: ListTriggersResultSchema },
  setWakeTriggers: { input: SetWakeTriggersInputSchema, result: SetWakeTriggersResultSchema },
  getTrigger: { input: GetTriggerInputSchema, result: GetTriggerResultSchema },
  pauseTrigger: { input: DeleteTriggerInputSchema, result: GetTriggerResultSchema },
  resumeTrigger: { input: DeleteTriggerInputSchema, result: GetTriggerResultSchema },
  updateTrigger: { input: UpdateTriggerInputSchema, result: UpdateTriggerResultSchema },
  deleteTrigger: { input: DeleteTriggerInputSchema, result: DeleteTriggerResultSchema },
  triggerFired: { input: TriggerFiredInputSchema, result: TriggerFiredResultSchema },
  connectorDelivered: { input: ConnectorDeliveredInputSchema, result: ConnectorDeliveredResultSchema },
  changeMerged: {
    input: ChangeMergedEventSchema.pick({ tenantId: true, repository: true, commitRange: true }).extend({
      pullNumber: z.int().min(1),
      branch: z.string().min(1),
      mergedAt: z.int(),
      now: z.int(),
    }),
    result: z.object({
      merged: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("Unmatched") }),
        z.object({ kind: z.literal("Recorded") }),
        z.object({
          kind: z.literal("Ambiguous"),
          sessionIds: ChangeMergedEventSchema.shape.sessionId.array().min(2),
        }),
      ]),
    }),
  },
  setBulkSessionTags: { input: SetBulkSessionTagsInputSchema, result: SetBulkSessionTagsResultSchema },
  patchSession: { input: PatchSessionInputSchema, result: PatchSessionResultSchema },
  patchSessionTags: { input: PatchSessionTagsInputSchema, result: PatchSessionTagsResultSchema },
  deleteSession: { input: DeleteSessionInputSchema, result: DeleteSessionResultSchema },
  getSession: { input: GetSessionInputSchema, result: GetSessionResultSchema },
  getBulkSessions: { input: GetBulkSessionsInputSchema, result: GetBulkSessionsResultSchema },
  listSessions: { input: ListSessionsInput, result: ListSessionsResultSchema },
  listSessionStatuses: {
    input: TenantOnlySchema.extend(PagedSessionStatusQuerySchema.shape),
    result: SessionStatusPageSchema,
  },
  readSessionView: { input: GetSessionInputSchema, result: ReadSessionViewResultSchema },
  listTurns: { input: ListTurnsInputSchema, result: ListTurnsResultSchema },
  getTurn: { input: GetTurnInputSchema, result: GetTurnResultSchema },
  listEvents: { input: ListEventsInputSchema, result: ListEventsResultSchema },
  followEvents: { input: FollowEventsInputSchema, result: FollowEventsResultSchema },
  recordStartRefusal: { input: RecordStartRefusalInputSchema, result: RecordStartRefusalResultSchema },
  recordSendRefusal: { input: RecordSendRefusalInputSchema, result: RecordSendRefusalResultSchema },
  listPushSubscriptions: { input: ListPushSubscriptionsInputSchema, result: ListPushSubscriptionsResultSchema },
  createPushSubscription: { input: CreatePushSubscriptionInputSchema, result: CreatePushSubscriptionResultSchema },
  deletePushSubscription: { input: DeletePushSubscriptionInputSchema, result: DeletePushSubscriptionResultSchema },
  listWebhookEndpoints: { input: ListWebhookEndpointsInputSchema, result: ListWebhookEndpointsResultSchema },
  createWebhookEndpoint: { input: CreateWebhookEndpointInputSchema, result: CreateWebhookEndpointResultSchema },
  getWebhookEndpoint: { input: GetWebhookEndpointInputSchema, result: GetWebhookEndpointResultSchema },
  deleteWebhookEndpoint: { input: DeleteWebhookEndpointInputSchema, result: DeleteWebhookEndpointResultSchema },
  setWebhookEndpointStatus: {
    input: SetWebhookEndpointStatusInputSchema,
    result: SetWebhookEndpointStatusResultSchema,
  },
  getTurnFailure: { input: GetTurnFailureInputSchema, result: GetTurnFailureResultSchema },
  listStopFailures: { input: ListStopFailuresInputSchema, result: ListStopFailuresResultSchema },
  listSnapshots: { input: ListSnapshotsInputSchema, result: ListSnapshotsResultSchema },
  listCredentialHandovers: { input: ListCredentialHandoversInputSchema, result: ListCredentialHandoversResultSchema },
  listHandedVariables: { input: ListHandedVariablesInputSchema, result: ListHandedVariablesResultSchema },
  recordTurnMemory: { input: RecordTurnMemoryInputSchema, result: RecordTurnMemoryResultSchema },
  groupTurnMemory: { input: GroupTurnMemoryInputSchema, result: GroupTurnMemoryResultSchema },
  listTurnMemory: { input: ListTurnMemoryInputSchema, result: ListTurnMemoryResultSchema },
  getSnapshot: { input: GetSnapshotInputSchema, result: GetSnapshotResultSchema },
  transcriptCursor: { input: TranscriptCursorInputSchema, result: TranscriptCursorResultSchema },
  hostHello: { input: HostHelloInputSchema, result: HostHelloResultSchema },
  hostHeartbeat: { input: HostHeartbeatInputSchema, result: HostHeartbeatResultSchema },
  hostGone: { input: HostGoneInputSchema, result: HostGoneResultSchema },
  hostAdmissionRaised: { input: HostAdmissionRaisedInputSchema, result: HostAdmissionRaisedResultSchema },
  revokeHost: { input: RevokeHostInputSchema, result: ForgetHostUsageResultSchema },
  runningTurnsByHost: { input: RunningTurnsByHostInputSchema, result: RunningTurnsByHostResultSchema },
  listHostUsage: { input: ListHostUsageInputSchema, result: ListHostUsageResultSchema },
  readHostUsage: { input: ReadHostUsageInputSchema, result: ReadHostUsageResultSchema },
  readUsage: { input: ReadUsageInputSchema, result: ReadUsageResultSchema },
  readLimits: { input: ReadLimitsInputSchema, result: ReadLimitsResultSchema },
  setLimits: { input: SetLimitsInputSchema, result: SetLimitsResultSchema },
  admit: { input: AdmitInputSchema, result: AdmitResultSchema },
  recordSoftLimitPass: { input: RecordSoftLimitPassInputSchema, result: RecordSoftLimitPassResultSchema },
  readSessionLifecycle: { input: ReadSessionLifecycleInputSchema, result: ReadSessionLifecycleResultSchema },
  setSessionLifecycle: { input: SetSessionLifecycleInputSchema, result: SetSessionLifecycleResultSchema },
  prepareOffer: { input: PrepareOfferInputSchema, result: PrepareOfferResultSchema },
  hostMessage: { input: HostMessageInputSchema, result: z.union([HostMessageResultSchema, UnprocessedSchema]) },
} as const;

type Operations = typeof TENANT_OPERATIONS;
export type TenantOperation = keyof Operations;
export type TenantInput<O extends TenantOperation> = z.infer<Operations[O]["input"]>;
export type TenantResult<O extends TenantOperation> = z.infer<Operations[O]["result"]>;
export type TenantRefusal = z.infer<typeof TenantRefusalSchema>;
export type TenantRequest = { tenantApiVersion: number; operation: string; input: unknown };
export type TenantResponse = { result: unknown } | TenantRefusal;
type AdmittingOperation = "admit" | "connectorDelivered";
type Answer<O extends TenantOperation> = O extends AdmittingOperation
  ? TenantResult<O> | TenantLimitRefusal
  : TenantResult<O>;
type Handlers<Operation extends TenantOperation> = {
  [O in Operation]: (input: TenantInput<O>, tenantApiVersion: number) => Answer<O> | Promise<Answer<O>>;
};
export type TenantHandlers = Handlers<Exclude<TenantOperation, "listSecretSets">> & {
  listSecretSets: (input: TenantInput<"listSecretSets">) => TenantResult<"listSecretSets">;
};

const EnvelopeSchema = z.object({ tenantApiVersion: z.int(), operation: z.string(), input: z.unknown() });

const known = (operation: string): operation is TenantOperation => Object.hasOwn(TENANT_OPERATIONS, operation);

const CALLER_CHECKED: ReadonlySet<string> = new Set([
  "createPersona",
  "updatePersona",
  "patchPersona",
  "createSecretSet",
  "setSecretMember",
  "removeSecretMember",
]);

export const REPLACED_WORKER_TENANT_API_VERSION = 90;
export const ADMISSION_TENANT_API_VERSION = 110;

const protocolOf = (operation: string): { Oldest: number; Version: number } =>
  operation === "hostMessage" || operation === "prepareOffer" || CALLER_CHECKED.has(operation)
    ? { Oldest: REPLACED_WORKER_TENANT_API_VERSION, Version: TenantApiProtocol.Version }
    : TenantApiProtocol;

const invalid = (operation: string, error: z.ZodError): TenantRefusal => ({
  refusal: "TenantRequestInvalid",
  operation,
  issues: error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`),
});

const isRefusal = (answer: object): answer is TenantLimitRefusal => "refusal" in answer;

const run = <O extends Exclude<TenantOperation, "listSecretSets">>(
  handlers: Handlers<O>,
  operation: O,
  input: unknown,
  tenantApiVersion: number,
) => {
  const parsed = TENANT_OPERATIONS[operation].input.safeParse(input);
  if (!parsed.success) return invalid(operation, parsed.error);
  return Promise.resolve(handlers[operation](parsed.data as TenantInput<O>, tenantApiVersion)).then((answer) =>
    isRefusal(answer) ? answer : { result: answer },
  );
};

export const serveTenantRequest = async (
  request: unknown,
  handlers: TenantHandlers,
  reset: () => void,
): Promise<TenantResponse> => {
  const envelope = EnvelopeSchema.safeParse(request);
  if (!envelope.success) return invalid("unknown", envelope.error);
  const { tenantApiVersion, operation, input } = envelope.data;
  const protocol = protocolOf(operation);
  const stale = tenantApiVersion > protocol.Version || !known(operation);
  if (stale) setTimeout(reset, 0);
  if (tenantApiVersion < protocol.Oldest || tenantApiVersion > protocol.Version) {
    return {
      refusal: "TenantApiVersionUnsupported",
      oldestTenantApiVersion: protocol.Oldest,
      tenantApiVersion: protocol.Version,
    };
  }
  if (!known(operation)) return { refusal: "TenantOperationUnknown", operation };
  if (operation === "listSecretSets") {
    const parsed = ListSecretSetsInput.safeParse(input);
    if (!parsed.success) return invalid(operation, parsed.error);
    return { result: handlers.listSecretSets(parsed.data) };
  }
  return run(handlers, operation, input, tenantApiVersion);
};

export type TenantStub = { handle(request: TenantRequest): Promise<TenantResponse> };
export type TenantNamespace = { getByName(name: string): TenantStub };

const refused = (tenantId: string, operation: string, refusal: TenantRefusal): Error => {
  if (refusal.refusal === "TenantLimitReached") return new TenantLimited(tenantId, refusal);
  if (refusal.refusal === "TenantRequestInvalid")
    return new TenantSkew(`tenant ${tenantId} refused ${operation} as invalid: ${refusal.issues.join("; ")}`);
  if (refusal.refusal === "TenantOperationUnknown")
    return new TenantSkew(`tenant ${tenantId} runs older code that does not know ${operation}`);
  return new TenantSkew(
    `tenant ${tenantId} serves Tenant API ${refusal.oldestTenantApiVersion} to ${refusal.tenantApiVersion} and this Worker sends ${protocolOf(operation).Version}`,
  );
};

export const tenantApi = (namespace: TenantNamespace, tenantId: string) => ({
  call: async <O extends TenantOperation>(operation: O, input: TenantInput<O>): Promise<TenantResult<O>> => {
    const response = await namespace
      .getByName(tenantId)
      .handle({ tenantApiVersion: protocolOf(operation).Version, operation, input });
    if ("refusal" in response) throw refused(tenantId, operation, TenantRefusalSchema.parse(response));
    const result = TENANT_OPERATIONS[operation].result.safeParse(response.result);
    if (!result.success) {
      throw new TenantSkew(
        `tenant ${tenantId} answered ${operation} with a result this Worker cannot read: ${result.error.message}`,
      );
    }
    return result.data as TenantResult<O>;
  },
});

export class TenantSkew extends Error {}

export type TenantLimitRefusal = Extract<TenantRefusal, { refusal: "TenantLimitReached" }>;

export class TenantLimited extends Error {
  readonly refusal: TenantLimitRefusal;

  constructor(tenantId: string, refusal: TenantLimitRefusal) {
    super(
      `tenant ${tenantId} on the ${refusal.tier} tier spent its limit of ${refusal.limit} ${refusal.measure} per ${refusal.window.toLowerCase()} (${refusal.used} used); it resets at ${refusal.resetsAt}`,
    );
    this.refusal = refusal;
  }
}

export const tenantSkewed = (error: TenantSkew): Response =>
  problem(
    503,
    {
      code: "DeployInProgress",
      title: "Deploy in progress",
      detail: `a deploy of the control plane is rolling out: ${error.message}`,
      fix: "Retry in a minute, once the deploy has rolled out",
    },
    { "retry-after": "30" },
  );
