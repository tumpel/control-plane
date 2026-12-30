import {
  StoredWakeTriggerSetSchema,
  TriggerCreateSchema,
  type TriggerFiredInputSchema,
  TriggerListQuerySchema,
  TriggerPageSchema,
  TriggerPatchSchema,
  TriggerPathSchema,
  TriggerTestResultSchema,
  TriggerTestSchema,
  WakeTriggerSetSchema,
} from "@tumpel/schemas";
import { v5 } from "uuid";
import type { z } from "zod";
import { titleFrom } from "./bounded-detail.ts";
import { issues, json, noContent, parseBody, problem, type Refused, refuse } from "./http.ts";
import type { Caller } from "./identity.ts";
import type { Env } from "./index.ts";
import { ownerRequired } from "./members.ts";
import { listQuery, pagedQuery } from "./paging.ts";
import { nameCall } from "./rate-limit.ts";
import { referencedSession, startable, startTarget } from "./sessions.ts";
import { type TenantResult, tenantApi } from "./tenant-api.ts";
import { scheduleIssue } from "./tenant-schedules.ts";
import type { Trigger } from "./tenant-triggers.ts";
import { fillPrompt, matches, verdicts } from "./trigger-match.ts";
import { dropRoute, dropRoutes, matchedTriggers, projectRoute, projectRoutes } from "./trigger-routes.ts";

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;
type TriggerCreate = z.infer<typeof TriggerCreateSchema>;
type Fired = z.infer<typeof TriggerFiredInputSchema>["fired"];

const TRIGGERS_PATH = "/v1/triggers";
const TEST_PATH = "/v1/triggers/test";
const WAKES_PATH = /^\/v1\/sessions\/(?<sessionId>[^/]+)\/wake-triggers\/(?<wakeName>[^/]+)$/d;
const WAKE_TRIGGER_NAMESPACE = v5("tumpel:wake-trigger", v5.URL);
const ROUTE_LEAD_MS = 60_000;
const TRIGGER_PATH = /^\/v1\/triggers\/(?<triggerId>[^/]+)(\/pause|\/resume)?$/d;

type GitHubSource = Extract<Trigger["source"], { kind: "GitHub" }>;

const tryOn = (trigger: TriggerCreate, payload: unknown): Response => {
  if (trigger.source.kind === "Schedule") {
    return problem(400, {
      code: "InvalidRequest",
      title: "A schedule fires without a payload",
      detail:
        "a Schedule trigger fires on its own times and its prompt goes verbatim, so there is no webhook payload to test it on",
      fix: "Test a trigger that listens to a GitHub event, or tell your person what must run on a schedule",
    });
  }
  const conditions = verdicts(trigger.source.conditions, payload);
  return json(
    TriggerTestResultSchema.parse({
      matched: conditions.every((condition) => condition.holds),
      conditions,
      ...fillPrompt(trigger.prompt, payload),
    }),
  );
};

const test = async (request: Request, env: Env, caller: Caller): Promise<Response> => {
  const body = await parseBody(request, TriggerTestSchema, "triggers.test");
  if (!body.ok) return body.response;
  const tested = body.value;
  if (tested.kind === "Draft") return tryOn(tested.trigger, tested.payload);
  const { tenantId } = caller;
  const { triggerId } = tested;
  const { trigger } = await tenantApi(env.TENANT, tenantId).call("getTrigger", { tenantId, triggerId });
  if (trigger === null) return notFound(triggerId);
  return tryOn(trigger, tested.payload);
};

export const turnRefused = (caller: Caller, operation: string): Response | null =>
  caller.origin.kind !== "Turn"
    ? null
    : problem(403, {
        code: "Forbidden",
        title: "Only a person can do this",
        detail: `${operation} refuses calls from inside a tumpel session; only an Owner creates, changes or deletes a trigger`,
        fix: "Tell your person what the trigger must do, and let an Owner set it up",
      });

const writeRefused = (caller: Caller, operation: string): Response | null =>
  turnRefused(caller, operation) ?? ownerRequired(caller, operation);

type ScheduleDraft = Pick<TriggerCreate, "source" | "prompt" | "sessionTitle" | "sessionId" | "handover">;
type TargetDraft = { sessionId?: string | undefined } & Partial<Pick<TriggerCreate, "source" | "handover">>;

const triggerRefused = (caller: Caller, trigger: TargetDraft, operation: string): Response | null => {
  if (caller.origin.kind !== "Turn") return ownerRequired(caller, operation);
  const own = caller.origin.sessionId;
  if (trigger.sessionId === own) return null;
  if (trigger.source?.kind === "Schedule" && trigger.handover?.sessionId === own) return null;
  return problem(403, {
    code: "Forbidden",
    title: "Only your own session",
    detail: `${operation} from inside tumpel session ${own} takes only a trigger targeting that session or handing over from it`,
    fix: `Set sessionId or handover.sessionId to ${own}, or tell your person what the trigger must do and let an Owner set it up`,
  });
};

const targetNotFound = (sessionId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such session",
    detail: `your tenant has no session ${sessionId} to target`,
    fix: "List your sessions and target one of their ids",
  });

const handoverNotFound = (sessionId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such handover session",
    detail: `your tenant has no session ${sessionId} to hand over from`,
    fix: "List your sessions and hand over from one of their ids",
  });

const targetEnded = (sessionId: string, state: "Archived" | "Failed"): Response =>
  problem(409, {
    code: state === "Archived" ? "SessionArchived" : "SessionFailed",
    title: `Session ${state.toLowerCase()}`,
    detail: `an archived session cannot be targeted by a trigger (session ${sessionId} is ${state.toLowerCase()})`,
    fix: "Choose another session, or start a new one",
  });

const sessionMismatch = (sessionId: string, session: { personaId: string; model?: string | undefined }): Response =>
  problem(400, {
    code: "InvalidRequest",
    title: "Trigger differs from its session",
    detail: `session ${sessionId} runs persona ${session.personaId}${session.model === undefined ? "" : ` with model ${session.model}`}, and a trigger targeting it must match`,
    fix: `Set personaId to ${session.personaId}${session.model === undefined ? "" : ` and model to ${session.model}, or leave out model`}`,
  });

const connectorNotAttached = (sessionId: string): Refused =>
  refuse(403, {
    code: "Forbidden",
    title: "Session lacks the connector",
    detail: `session ${sessionId} does not have the trigger's connector attached, so its events cannot wake it`,
    fix: "Target a session that has the connector attached",
  });

type WakeSet = TenantResult<"setWakeTriggers">["set"];
type LimitReached = Omit<Extract<WakeSet, { kind: "LimitReached" }>, "place">;

const limitReached = (
  sessionId: string,
  { scope, held, hard }: LimitReached,
  { asked, unchanged, fix }: { asked: string; unchanged: string; fix: string },
): Response => {
  const holder = scope === "Session" ? `session ${sessionId}` : "your tenant";
  return problem(409, {
    code: "TriggerLimitReached",
    title: "Too many wake-up triggers",
    detail: `${holder} may have at most ${hard} wake-up triggers and holds ${held}${asked}. ${unchanged}`,
    fix: `${fix}. Or set a Schedule trigger, which no limit counts, and look again then`,
  });
};

const targetedImmutable = (triggerId: string): Response =>
  problem(400, {
    code: "InvalidRequest",
    title: "Targeted trigger is immutable",
    detail: `trigger ${triggerId} targets a session, and a targeted trigger never changes`,
    fix: "Delete the trigger and create a new one",
  });

const notFound = (triggerId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such trigger",
    detail: `your tenant has no trigger ${triggerId}`,
    fix: "List your triggers with tumpel trigger list and use one of their ids",
  });

const invalidRequest = (title: string, detail: string, fix: string): Refused =>
  refuse(400, { code: "InvalidRequest", title, detail, fix });

const answer = ({ status, problem: refused }: Refused): Response => problem(status, refused);

const invalid = (title: string, detail: string, fix: string): Response => answer(invalidRequest(title, detail, fix));

type ConnectorDraft = Pick<TriggerCreate, "source" | "personaId" | "sessionId">;
type HeldConnector = NonNullable<TenantResult<"getConnector">["connector"]>;
type ConnectorSource = Extract<TriggerCreate["source"], { kind: "Connector" }>;

const deliveringConnector = async (
  env: Env,
  { tenantId }: Caller,
  { connectorId, event }: ConnectorSource,
): Promise<Refused | { ok: true; value: HeldConnector }> => {
  const { connector } = await tenantApi(env.TENANT, tenantId).call("getConnector", {
    tenantId,
    connectorId,
    now: Date.now(),
  });
  if (connector === null) {
    return refuse(404, {
      code: "NotFound",
      title: "No such connector",
      detail: `your tenant has no connector ${connectorId}`,
      fix: "List your connectors and name one of their ids",
    });
  }
  const events = connector.webhook?.events ?? [];
  if (events.includes(event)) return { ok: true, value: connector };
  return invalidRequest(
    "Event outside the catalog",
    `connector ${connector.name} delivers ${events.length === 0 ? "no webhook events" : events.join(", ")}, not ${event}`,
    "Read the connector's webhook catalog and name one of its events",
  );
};

const wakeSourceRefused = async (
  env: Env,
  caller: Caller,
  sessionId: string,
  source: TriggerCreate["source"],
): Promise<Refused | null> => {
  if (source.kind !== "Connector") return null;
  const connector = await deliveringConnector(env, caller, source);
  if (!connector.ok) return connector;
  if (source.repository === undefined) return null;
  return invalidRequest(
    "Targeted trigger takes no repository",
    `a connector trigger with sessionId wakes session ${sessionId} on its own repository`,
    "Drop source.repository, or drop sessionId to start a fresh session",
  );
};

const connectorRefused = async (env: Env, caller: Caller, trigger: ConnectorDraft): Promise<Response | null> => {
  const { source, sessionId } = trigger;
  if (sessionId !== undefined) {
    const refused = await wakeSourceRefused(env, caller, sessionId, source);
    return refused === null ? null : answer(refused);
  }
  if (source.kind !== "Connector") return null;
  const delivering = await deliveringConnector(env, caller, source);
  if (!delivering.ok) return answer(delivering);
  const connector = delivering.value;
  const { tenantId } = caller;
  const { connectorId, repository } = source;
  if (repository === undefined) {
    return invalid(
      "Repository missing",
      "a connector trigger without sessionId starts a fresh session, which needs source.repository",
      "Set source.repository to the repository every started session runs on",
    );
  }
  const target = startTarget(repository);
  if (!target.ok) return problem(target.status, target.problem);
  const { persona } = await tenantApi(env.TENANT, tenantId).call("getPersona", {
    tenantId,
    personaId: trigger.personaId,
  });
  if (persona === null || persona.connectorIds.includes(connectorId)) return null;
  return invalid(
    "Persona lacks the connector",
    `persona ${persona.name} does not list connector ${connector.name}, so a started session could not report back through it`,
    "Name a persona that lists the connector, or add the connector to this persona",
  );
};

const scheduleRefused = (trigger: ScheduleDraft, now: number): Response | null => {
  const { source, handover, sessionId } = trigger;
  if (handover !== undefined && source.kind !== "Schedule") {
    return invalid(
      "Handover needs a schedule",
      "a handover starts a fresh session at a scheduled time, so only a Schedule source can carry it",
      "Use a Schedule source, or drop handover",
    );
  }
  if (source.kind !== "Schedule") return null;
  if (handover !== undefined && sessionId !== undefined) {
    return invalid(
      "Handover cannot target a session",
      "handover starts a fresh session, while sessionId sends the prompt to an existing one",
      "Drop sessionId for a handover, or drop handover for a wake-up",
    );
  }
  const issue = scheduleIssue(source, trigger, sessionId, now);
  return issue === null ? null : invalid(issue.title, issue.detail, issue.fix);
};

const personaNotFound = (personaId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such persona",
    detail: `your tenant owns no persona ${personaId}`,
    fix: "List your personas and name one of their ids",
  });

const nameTaken = (name: string): Response =>
  problem(409, {
    code: "Conflict",
    title: "Trigger name taken",
    detail: `your tenant already has a trigger named ${name}`,
    fix: "Give the trigger another name, or change the existing one",
  });

const unstartable = async (
  env: Env,
  caller: Caller,
  trigger: Pick<Trigger, "personaId" | "model">,
  operation: string,
): Promise<Response | null> => {
  const checked = await startable(env, caller.tenantId, trigger.personaId, trigger.model, operation, Date.now());
  return checked.ok ? null : problem(checked.status, checked.problem);
};

const create = async (request: Request, env: Env, caller: Caller): Promise<Response> => {
  const body = await parseBody(request, TriggerCreateSchema, "triggers.create");
  if (!body.ok) return body.response;
  const trigger = body.value;
  const now = Date.now();
  const targeted = triggerRefused(caller, trigger, "triggers.create");
  if (targeted !== null) return targeted;
  if (trigger.sessionId !== undefined && trigger.sessionTitle !== undefined) {
    return invalid(
      "Targeted trigger takes no title",
      `a trigger with sessionId wakes session ${trigger.sessionId}, which keeps its own title`,
      "Drop sessionTitle, or drop sessionId to start a fresh session",
    );
  }
  const invalidSchedule = scheduleRefused(trigger, now);
  if (invalidSchedule !== null) return invalidSchedule;
  const refused = await connectorRefused(env, caller, trigger);
  if (refused !== null) return refused;
  const unusable = await unstartable(env, caller, trigger, "triggers.create");
  if (unusable !== null) return unusable;
  const { tenantId, principalId } = caller;
  const { sessionId, handover } = trigger;
  const { created } = await tenantApi(env.TENANT, tenantId).call("createTrigger", {
    tenantId,
    trigger,
    principalId,
    now,
    caller: caller.origin,
  });
  if (created.kind === "NameTaken") return nameTaken(trigger.name);
  if (created.kind === "PersonaNotFound") return personaNotFound(trigger.personaId);
  if (created.kind === "Created") {
    await projectRoute(env.DB, created.trigger);
    return json(created.trigger);
  }
  if (created.kind === "NotFound" && handover !== undefined) return handoverNotFound(handover.sessionId);
  if (sessionId !== undefined) {
    if (created.kind === "NotFound") return targetNotFound(sessionId);
    if (created.kind === "SessionMismatch") return sessionMismatch(sessionId, created);
    if (created.kind === "LimitReached") {
      return limitReached(sessionId, created, {
        asked: ", so there is no room for one more",
        unchanged: `${trigger.name} was not created, so it never wakes session ${sessionId}`,
        fix: `Delete a trigger that session ${sessionId} no longer needs, then create this one again`,
      });
    }
    if (created.kind === "ConnectorNotAttached") return answer(connectorNotAttached(sessionId));
    return targetEnded(sessionId, created.kind);
  }
  throw new Error(
    `the tenant answered ${created.kind}, which only a targeted create has, to untargeted trigger ${trigger.name}`,
  );
};

type WakeRefused = Exclude<Extract<WakeSet, { place: number }>, { kind: "LimitReached" }>;

const inList = (place: number, { status, problem: refused }: Refused): Response =>
  problem(status, { ...refused, detail: `trigger ${place} of the list was refused: ${refused.detail}` });

const wakeRefused = (sessionId: string, refused: WakeRefused): Response => {
  const { kind, place } = refused;
  if (kind === "ConnectorNotAttached") return inList(place, connectorNotAttached(sessionId));
  return problem(409, {
    code: "Conflict",
    title: "Trigger name taken",
    detail: `trigger ${place} of the list takes a name that another trigger of your tenant already has`,
    fix: "Choose another wake name, or delete the other trigger",
  });
};

const setWakes = async (
  request: Request,
  env: Env,
  caller: Caller,
  segment: string,
  raw: string,
): Promise<Response> => {
  const operation = "wakeTriggers.set";
  const wakeName = StoredWakeTriggerSetSchema.shape.wakeName.safeParse(raw);
  if (!wakeName.success) {
    return invalid(
      "Not a wake name",
      `${operation} refused the wake name in the path: ${issues(wakeName.error)}`,
      "Use 1 to 40 lower-case letters, digits and hyphens, such as pr-123",
    );
  }
  const reference = await referencedSession(env, caller, segment);
  if (!reference.ok) return problem(reference.status, reference.problem);
  const { sessionId } = reference.value;
  const refused = triggerRefused(caller, { sessionId }, operation);
  if (refused !== null) return refused;
  const body = await parseBody(request, WakeTriggerSetSchema, operation);
  if (!body.ok) return body.response;
  const { triggers } = body.value;
  for (const [index, { source }] of triggers.entries()) {
    const undeliverable = await wakeSourceRefused(env, caller, sessionId, source);
    if (undeliverable !== null) return inList(index + 1, undeliverable);
  }
  const { tenantId, principalId, origin } = caller;
  const now = Date.now();
  const wanted = triggers.map((wake, index) => {
    const content = JSON.stringify([now, sessionId, wakeName.data, index, wake]);
    return { ...wake, triggerId: v5(content, WAKE_TRIGGER_NAMESPACE) };
  });
  await projectRoutes(
    env.DB,
    wanted.map(({ triggerId, source }) => ({ triggerId, tenantId, source, updatedAt: now })),
  );
  const { set } = await tenantApi(env.TENANT, tenantId).call("setWakeTriggers", {
    tenantId,
    sessionId,
    wakeName: wakeName.data,
    triggers: wanted,
    principalId,
    caller: origin,
    now,
  });
  const armed = new Set(set.kind === "Set" ? set.triggers.map(({ triggerId }) => triggerId) : []);
  const unused = wanted.map(({ triggerId }) => triggerId).filter((triggerId) => !armed.has(triggerId));
  await dropRoutes(env.DB, tenantId, [...(set.kind === "Set" ? set.removedTriggerIds : []), ...unused]);
  if (set.kind === "LimitReached") {
    const { place } = set;
    return limitReached(sessionId, set, {
      asked: ` without the ones this list replaces, so there is room for ${place - 1} and the list has ${wanted.length}`,
      unchanged: `Trigger ${place} of the list is the first that does not fit. Nothing changed for ${wakeName.data}, so this list wakes nobody`,
      fix: "Send a list that fits, or one no longer than the list it replaces. Send an empty list for a wake name you no longer need",
    });
  }
  if ("place" in set) return wakeRefused(sessionId, set);
  if (set.kind === "NotFound") return targetNotFound(sessionId);
  if (set.kind !== "Set") return targetEnded(sessionId, set.kind);
  return json(StoredWakeTriggerSetSchema.parse({ wakeName: wakeName.data, triggers: set.triggers }));
};

const update = async (request: Request, env: Env, caller: Caller, current: Trigger): Promise<Response> => {
  const refused = writeRefused(caller, "triggers.update");
  if (refused !== null) return refused;
  const body = await parseBody(request, TriggerPatchSchema, "triggers.update");
  if (!body.ok) return body.response;
  const patch = body.value;
  const now = Date.now();
  const changed = current.sessionId === undefined && (patch.source !== undefined || patch.personaId !== undefined);
  const unsupported = changed ? await connectorRefused(env, caller, { ...current, ...patch }) : null;
  if (unsupported !== null) return unsupported;
  const invalidSchedule = scheduleRefused({ ...current, ...patch }, now);
  if (invalidSchedule !== null) return invalidSchedule;
  const unusable = await unstartable(env, caller, { ...current, ...patch }, "triggers.update");
  if (unusable !== null) return unusable;
  const { tenantId, principalId } = caller;
  const { triggerId } = current;
  const { updated } = await tenantApi(env.TENANT, tenantId).call("updateTrigger", {
    tenantId,
    triggerId,
    patch,
    principalId,
    now,
  });
  if (updated.kind === "NotFound") return notFound(triggerId);
  if (updated.kind === "NameTaken") return nameTaken(patch.name ?? current.name);
  if (updated.kind === "PersonaNotFound") return personaNotFound(patch.personaId ?? current.personaId);
  if (updated.kind === "Targeted") return targetedImmutable(triggerId);
  if (updated.trigger.source.kind !== "GitHub") {
    if (current.source.kind === "GitHub") await dropRoute(env.DB, tenantId, triggerId, updated.trigger.updatedAt);
    return json(updated.trigger);
  }
  await projectRoute(env.DB, updated.trigger);
  return json(updated.trigger);
};

const remove = async (env: Env, caller: Caller, triggerId: string): Promise<Response> => {
  const { tenantId } = caller;
  if (caller.origin.kind !== "Turn") {
    const refused = ownerRequired(caller, "triggers.delete");
    if (refused !== null) return refused;
  }
  const { trigger } = await tenantApi(env.TENANT, tenantId).call("getTrigger", { tenantId, triggerId });
  if (trigger === null) return notFound(triggerId);
  if (caller.origin.kind === "Turn") {
    const refused = triggerRefused(caller, trigger, "triggers.delete");
    if (refused !== null) return refused;
  }
  const { deleted } = await tenantApi(env.TENANT, tenantId).call("deleteTrigger", {
    tenantId,
    triggerId,
    now: Date.now(),
  });
  if (!deleted) return notFound(triggerId);
  if (trigger.source.kind === "GitHub") await dropRoute(env.DB, tenantId, triggerId);
  return noContent();
};

const scheduleChange = async (env: Env, caller: Caller, trigger: Trigger, action: string): Promise<Response> => {
  const operation = action === "/pause" ? "triggers.pause" : "triggers.resume";
  const refused = triggerRefused(caller, trigger, operation);
  if (refused !== null) return refused;
  if (trigger.source.kind !== "Schedule") {
    return invalid(
      "Trigger is not a schedule",
      `${operation} changes only a Schedule trigger, and trigger ${trigger.triggerId} has source ${trigger.source.kind}`,
      "Choose a Schedule trigger",
    );
  }
  const { tenantId } = caller;
  const { triggerId } = trigger;
  const { trigger: changed } = await tenantApi(env.TENANT, tenantId).call(
    action === "/pause" ? "pauseTrigger" : "resumeTrigger",
    { tenantId, triggerId, now: Date.now() },
  );
  if (changed === null) return notFound(triggerId);
  if (changed.source.kind !== "Schedule") {
    return invalid(
      "Trigger is not a schedule",
      `${operation} changed nothing because trigger ${triggerId} now has source ${changed.source.kind}`,
      "Choose a Schedule trigger",
    );
  }
  return json(changed);
};

const one = async (
  request: Request,
  env: Env,
  caller: Caller,
  triggerId: string,
  action: string | undefined,
): Promise<Response> => {
  if (request.method === "DELETE") return remove(env, caller, triggerId);
  const { tenantId } = caller;
  const { trigger } = await tenantApi(env.TENANT, tenantId).call("getTrigger", { tenantId, triggerId });
  if (trigger === null) return notFound(triggerId);
  if (action !== undefined) return scheduleChange(env, caller, trigger, action);
  if (request.method === "PATCH") return update(request, env, caller, trigger);
  return json(trigger);
};

export const handleTriggers = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { pathname } = url;
  const { method } = request;
  const listing = pathname === TRIGGERS_PATH && (method === "GET" || method === "POST");
  const testing = pathname === TEST_PATH && method === "POST";
  const match = testing ? null : TRIGGER_PATH.exec(pathname);
  const action = match?.[2];
  const single =
    match !== null && (action === undefined ? ["GET", "PATCH", "DELETE"].includes(method) : method === "POST");
  const wakes = method === "PUT" ? WAKES_PATH.exec(pathname) : null;
  const [, session, wakeName] = wakes ?? [];
  const setting = session !== undefined && wakeName !== undefined;
  if (!listing && !testing && !single && !setting) return null;
  nameCall(env, request, match ?? wakes);
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (setting) return setWakes(request, env, caller, session, wakeName);
  if (testing) return test(request, env, caller);
  if (listing && method === "POST") return create(request, env, caller);
  if (listing) {
    const { tenantId } = caller;
    const query = listQuery(url, pagedQuery(TriggerListQuerySchema, "CreatedDescending"), "triggers.list");
    if (!query.ok) return query.response;
    const { triggers, ...page } = await tenantApi(env.TENANT, tenantId).call("listTriggers", {
      tenantId,
      ...query.value,
    });
    return json(TriggerPageSchema.parse({ items: triggers, ...page }));
  }
  const raw = decodeURIComponent(match?.[1] ?? "");
  const path = TriggerPathSchema.safeParse({ triggerId: raw });
  if (!path.success) return notFound(raw);
  return one(request, env, caller, path.data.triggerId, action);
};

const refusal = (refused: Refused): Fired => ({
  kind: "Refused",
  refusal: { code: refused.problem.code, detail: `${refused.problem.detail}. ${refused.problem.fix}` },
});

const matchedOf = (trigger: Trigger, source: GitHubSource, payload: unknown, repository: string): Fired => {
  const { prompt, missingFields } = fillPrompt(trigger.prompt, payload);
  if (missingFields.length > 0) {
    return {
      kind: "Refused",
      refusal: {
        code: "TriggerFieldMissing",
        detail: `the ${source.event} event lacks ${missingFields.join(", ")}, which the prompt of trigger ${trigger.name} names. Test the trigger on a payload of the event and fix the placeholder`,
      },
    };
  }
  const target = startTarget(repository);
  if (!target.ok) return refusal(target);
  const title = fillPrompt(trigger.sessionTitle ?? "", payload);
  const sessionTitle = title.missingFields.length > 0 ? undefined : titleFrom(title.prompt);
  return { kind: "Matched", repository: target.value, prompt, sessionTitle };
};

export interface Delivery {
  tenantId: string;
  event: string;
  deliveryId: string;
  repository: string;
  payload: unknown;
}

const fireTrigger = async (env: Env, delivery: Delivery, triggerId: string): Promise<{ isGone: boolean }> => {
  const { tenantId, deliveryId } = delivery;
  const tenant = tenantApi(env.TENANT, tenantId);
  const { trigger } = await tenant.call("getTrigger", { tenantId, triggerId });
  if (trigger === null) {
    await dropRoute(env.DB, tenantId, triggerId, Date.now() - ROUTE_LEAD_MS);
    return { isGone: true };
  }
  const { source } = trigger;
  if (source.kind !== "GitHub" || source.event !== delivery.event || !matches(source.conditions, delivery.payload)) {
    await projectRoute(env.DB, trigger);
    return { isGone: false };
  }
  const fired = matchedOf(trigger, source, delivery.payload, delivery.repository);
  const answered = await tenant.call("triggerFired", { tenantId, triggerId, deliveryId, fired, now: Date.now() });
  const { kind } = answered.fired;
  if (kind === "Sent" || kind === "Gone" || kind === "NotFound") await dropRoute(env.DB, tenantId, triggerId);
  return { isGone: kind === "NotFound" };
};

export const fireTriggers = async (env: Env, delivery: Delivery): Promise<void> => {
  const { tenantId, event, payload } = delivery;
  const tried = new Set<string>();
  for (let isStale = true; isStale; ) {
    const matched = await matchedTriggers(env.DB, tenantId, "GitHub", event, payload);
    isStale = false;
    for (const triggerId of matched.filter((each) => !tried.has(each))) {
      tried.add(triggerId);
      const { isGone } = await fireTrigger(env, delivery, triggerId);
      isStale ||= isGone;
    }
  }
};
