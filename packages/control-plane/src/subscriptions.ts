import {
  SubscriptionCreateSchema,
  SubscriptionListQuerySchema,
  SubscriptionPageSchema,
  SubscriptionPathSchema,
  SubscriptionPauseSchema,
  type SubscriptionPersonaLacksTumpelMcpSchema,
  SubscriptionSettingsSchema,
  WorkReportSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { DELIVERY_PROMPT_LIMIT, subscriptionPrompt, WIDEST_REFERENCE } from "./delivery-prompt.ts";
import { json, type Problem, type ProblemStatus, parseBody, problem } from "./http.ts";
import type { Caller } from "./identity.ts";
import type { Env } from "./index.ts";
import { ownerRequired } from "./members.ts";
import { listQuery, pagedQuery } from "./paging.ts";
import { nameCall } from "./rate-limit.ts";
import { tenantApi } from "./tenant-api.ts";
import type { Subscription } from "./tenant-subscriptions.ts";

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;

const SETTINGS_PATH = "/v1/subscription-settings";
const SUBSCRIPTION_PATH = /^\/v1\/subscriptions\/(?<subscriptionId>[^/]+)(\/pause|\/resume|\/complete|\/report)?$/d;

const refused = (status: ProblemStatus, body: Problem): Response => problem(status, body);

const notFound = (subscriptionId: string): Response =>
  refused(404, {
    code: "NotFound",
    title: "No such subscription",
    detail: `your tenant has no subscription ${subscriptionId}`,
    fix: "List your subscriptions with tumpel subscription list and use one of their ids",
  });

const sessionNotFound = (sessionId: string): Response =>
  refused(404, {
    code: "NotFound",
    title: "No such session",
    detail: `your tenant has no session ${sessionId}`,
    fix: "List your sessions and use one of their ids",
  });

const crewNotFound = (crewId: string): Response =>
  refused(404, {
    code: "NotFound",
    title: "No such crew",
    detail: `your tenant has no crew ${crewId}`,
    fix: "List your crews and use one of their ids, or create the subscription without crewId",
  });

const ended = (subscription: Subscription): Response =>
  refused(409, {
    code: "SubscriptionEnded",
    title: "Subscription ended",
    detail: `subscription ${subscription.subscriptionId} has ended and changes no more`,
    fix: "Create a new subscription for the session",
  });

const personOnly = (operation: string): Response =>
  refused(403, {
    code: "Forbidden",
    title: "Only a person can do this",
    detail: `${operation} refuses calls from inside a tumpel session; only a person creates or resumes a subscription`,
    fix: "Tell your person what the subscription must do, and let them set it up",
  });

const notOwnSession = (subscription: Subscription): Response =>
  refused(403, {
    code: "Forbidden",
    title: "Not this session's subscription",
    detail: `subscription ${subscription.subscriptionId} belongs to session ${subscription.sessionId}, and a session changes only its own subscriptions`,
    fix: "Ask your person to change it",
  });

const foremanOnly = ({ subscriptionId, sessionId }: Subscription): Response =>
  refused(403, {
    code: "Forbidden",
    title: "Only the subscribed session reports",
    detail: `the report of subscription ${subscriptionId} comes only from inside session ${sessionId}`,
    fix: "Let the subscribed session report its own work",
  });

const invalid = (title: string, detail: string, fix: string): Response =>
  refused(400, { code: "InvalidRequest", title, detail, fix });

const personaLacksTumpelMcp = (outcome: z.infer<typeof SubscriptionPersonaLacksTumpelMcpSchema>): Response =>
  invalid(
    "Persona lacks tumpelMcp",
    `persona ${outcome.personaName} has no tumpelMcp, so it cannot start the crew that crewTags names`,
    `Set tumpelMcp: true on persona ${outcome.personaName}, or create the subscription without crewTags`,
  );

const create = async (request: Request, env: Env, caller: Caller): Promise<Response> => {
  if (caller.origin.kind === "Turn") return personOnly("subscriptions.create");
  const body = await parseBody(request, SubscriptionCreateSchema, "subscriptions.create");
  if (!body.ok) return body.response;
  const subscription = body.value;
  const now = Date.now();
  if (Date.parse(subscription.expiresAt) <= now) {
    return invalid(
      "Expiry in the past",
      `expiresAt ${subscription.expiresAt} has already passed`,
      "Give an expiresAt in the future, such as seven days from now",
    );
  }
  const tenant = tenantApi(env.TENANT, caller.tenantId);
  const leanest = `${subscription.prompt}\n\n${WIDEST_REFERENCE}`;
  const length = subscriptionPrompt(leanest, subscription.goal).length;
  if (length > DELIVERY_PROMPT_LIMIT) {
    return invalid(
      "Plan and goal too long",
      `the plan and goal leave no room for an event: each turn needs ${length} characters with one event delivered by reference, and delivery prompts take at most ${DELIVERY_PROMPT_LIMIT}`,
      `Shorten the plan or the goal by ${length - DELIVERY_PROMPT_LIMIT} characters, then create it again`,
    );
  }
  const { created } = await tenant.call("createSubscription", { tenantId: caller.tenantId, subscription, now });
  if (created.kind === "Created") return json(created.subscription);
  if (created.kind === "PersonaLacksTumpelMcp") return personaLacksTumpelMcp(created);
  if (created.kind === "NotFound") return sessionNotFound(subscription.sessionId);
  if (created.kind === "CrewNotFound") return crewNotFound(created.crewId);
  if (created.kind === "Archived") {
    return refused(409, {
      code: "SessionArchived",
      title: "Session archived",
      detail: `session ${subscription.sessionId} is archived and takes no subscription`,
      fix: "Start a new session and subscribe that one",
    });
  }
  return refused(409, {
    code: "SessionFailed",
    title: "Session failed",
    detail: `session ${subscription.sessionId} failed and takes no subscription`,
    fix: "Start a new session and subscribe that one",
  });
};

const list = async (url: URL, env: Env, caller: Caller): Promise<Response> => {
  const query = listQuery(url, pagedQuery(SubscriptionListQuerySchema, "CreatedDescending"), "subscriptions.list");
  if (!query.ok) return query.response;
  const { sessionId, state, crewId, ...page } = query.value;
  const { subscriptions, nextCursor } = await tenantApi(env.TENANT, caller.tenantId).call("listSubscriptions", {
    tenantId: caller.tenantId,
    filter: { sessionId, state, crewId },
    ...page,
  });
  return json(SubscriptionPageSchema.parse({ items: subscriptions, nextCursor }));
};

const changed = (
  outcome:
    | { kind: "Changed"; subscription: Subscription }
    | { kind: "NotFound" }
    | { kind: "Ended"; subscription: Subscription },
  subscriptionId: string,
): Response => {
  if (outcome.kind === "NotFound") return notFound(subscriptionId);
  if (outcome.kind === "Ended") return ended(outcome.subscription);
  return json(outcome.subscription);
};

const one = async (
  request: Request,
  env: Env,
  caller: Caller,
  subscriptionId: string,
  action: string | undefined,
): Promise<Response> => {
  const tenantId = caller.tenantId;
  const tenant = tenantApi(env.TENANT, tenantId);
  const now = Date.now();
  if (action === "/resume" && caller.origin.kind === "Turn") return personOnly("subscriptions.resume");
  const { subscription } = await tenant.call("getSubscription", { tenantId, subscriptionId });
  if (subscription === null) return notFound(subscriptionId);
  if (request.method === "GET") return json(subscription);
  if (action === "/report" && caller.origin.kind !== "Turn") return foremanOnly(subscription);
  if (caller.origin.kind === "Turn" && caller.origin.sessionId !== subscription.sessionId) {
    return notOwnSession(subscription);
  }
  if (request.method === "DELETE") {
    const { deleted } = await tenant.call("deleteSubscription", { tenantId, subscriptionId, now });
    if (!deleted) return notFound(subscriptionId);
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }
  if (action === "/pause") {
    const body = await parseBody(request, SubscriptionPauseSchema, "subscriptions.pause");
    if (!body.ok) return body.response;
    const { paused } = await tenant.call("pauseSubscription", {
      tenantId,
      subscriptionId,
      message: body.value.message,
      now,
      caller: caller.origin,
    });
    return changed(paused, subscriptionId);
  }
  if (action === "/report") {
    const body = await parseBody(request, WorkReportSchema, "subscriptions.report");
    if (!body.ok) return body.response;
    const { reported } = await tenant.call("reportSubscription", { tenantId, subscriptionId, report: body.value, now });
    return changed(reported, subscriptionId);
  }
  if (action === "/complete") {
    const { completed } = await tenant.call("completeSubscription", { tenantId, subscriptionId, now });
    return changed(completed, subscriptionId);
  }
  const { resumed } = await tenant.call("resumeSubscription", { tenantId, subscriptionId, now });
  if (resumed.kind === "PersonaLacksTumpelMcp") return personaLacksTumpelMcp(resumed);
  if (resumed.kind !== "CursorExpired") return changed(resumed, subscriptionId);
  return refused(410, {
    code: "SubscriptionCursorExpired",
    title: "Subscription paused too long",
    detail: `subscription ${subscriptionId} last delivered event ${resumed.cursorEventId}, and the event log now starts at ${resumed.oldestEventId}, so the events in between are gone`,
    fix: "Delete the subscription and create a new one",
  });
};

const readSettings = async (env: Env, { tenantId }: Caller): Promise<Response> => {
  const { settings } = await tenantApi(env.TENANT, tenantId).call("readSubscriptionSettings", { tenantId });
  return json(settings);
};

const setSettings = async (request: Request, env: Env, caller: Caller): Promise<Response> => {
  if (caller.origin.kind === "Turn") {
    return refused(403, {
      code: "Forbidden",
      title: "Only a person can do this",
      detail: "subscriptionSettings.set refuses calls from inside a tumpel session",
      fix: "Ask an Owner of the tenant to do it",
    });
  }
  const notOwner = ownerRequired(caller, "subscriptionSettings.set");
  if (notOwner !== null) return notOwner;
  const body = await parseBody(request, SubscriptionSettingsSchema, "subscriptionSettings.set");
  if (!body.ok) return body.response;
  const { tenantId } = caller;
  const { settings } = await tenantApi(env.TENANT, tenantId).call("setSubscriptionSettings", {
    tenantId,
    settings: body.value,
  });
  return json(settings);
};

export const handleSubscriptions = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { pathname } = url;
  const { method } = request;
  const listing = pathname === "/v1/subscriptions" && (method === "GET" || method === "POST");
  const settings = pathname === SETTINGS_PATH && (method === "GET" || method === "PUT");
  const match = SUBSCRIPTION_PATH.exec(pathname);
  const action = match?.[2];
  const routed =
    listing ||
    settings ||
    (match !== null &&
      (action === undefined
        ? method === "GET" || method === "DELETE"
        : method === (action === "/report" ? "PUT" : "POST")));
  if (!routed) return null;
  nameCall(env, request, match);
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (settings) return method === "PUT" ? setSettings(request, env, caller) : readSettings(env, caller);
  if (listing) return method === "POST" ? create(request, env, caller) : list(url, env, caller);
  const raw = decodeURIComponent(match?.[1] ?? "");
  const path = SubscriptionPathSchema.safeParse({ subscriptionId: raw });
  if (!path.success) return notFound(raw);
  return one(request, env, caller, path.data.subscriptionId, action);
};
