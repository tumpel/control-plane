import { SmartSubscriptionSetSchema } from "@tumpel/schemas";
import type { Authenticate } from "./github-handlers.ts";
import { json, parseBody, problem } from "./http.ts";
import type { Env } from "./index.ts";
import { MOST_PATTERN_STEPS, patternSteps, type SmartCondition } from "./judges.ts";
import { nameCall } from "./rate-limit.ts";
import { referencedSession } from "./sessions.ts";
import { type TenantResult, tenantApi } from "./tenant-api.ts";

const SMART_SUBSCRIPTIONS_PATH = /^\/v1\/sessions\/(?<sessionId>[^/]+)\/smart-subscriptions$/d;
const OPERATION = "smartSubscriptions.set";

type SetRefusal = Exclude<TenantResult<"setSmartSubscription">["set"], { kind: "Set" }>;

const refused = (set: SetRefusal, sessionId: string): Response => {
  switch (set.kind) {
    case "NotFound":
      return problem(404, {
        code: "NotFound",
        title: "No such session",
        detail: `your tenant has no session ${sessionId}`,
        fix: "List your sessions and set conditions on one of their ids",
      });
    case "NotStartedByCaller":
      return problem(403, {
        code: "Forbidden",
        title: "Not a session you started",
        detail: `no turn of your session started session ${sessionId}, and only the session that started it sets its conditions`,
        fix: "Set conditions on a session that one of your own turns started",
      });
    case "OutsideCrew":
      return problem(403, {
        code: "Forbidden",
        title: "Session outside your crew",
        detail: `your session has no active subscription whose crew tags session ${sessionId} carries, so no verdict could wake you`,
        fix: "Ask your person for a subscription whose crew tags the session carries, then set the conditions again",
      });
    case "Archived":
    case "Failed":
      return problem(409, {
        code: `Session${set.kind}`,
        title: `Session ${set.kind.toLowerCase()}`,
        detail: `session ${sessionId} is ${set.kind.toLowerCase()}, so no turn of it is judged`,
        fix: "Set the conditions on another session, or start a new one",
      });
    case "ArbiterNotFound":
      return problem(404, {
        code: "NotFound",
        title: "No such arbiter",
        detail: `your tenant owns no arbiter ${set.arbiterId}, so no condition changed`,
        fix: "List your arbiters and use one of their ids",
      });
  }
};

const refusedPatterns = (conditions: readonly SmartCondition[]): Response | null => {
  let steps = 0;
  for (const [index, condition] of conditions.entries()) {
    if (condition.judge !== "Regex") continue;
    const read = patternSteps(condition.pattern);
    if ("fault" in read)
      return problem(400, {
        code: "InvalidRequest",
        title: "Pattern unreadable",
        detail: `the pattern of condition ${index + 1} is not RE2 syntax, so no condition changed: ${read.fault}`,
        fix: "Correct the pattern. RE2 has no lookahead, lookbehind or backreferences",
      });
    steps += read.steps;
  }
  if (steps <= MOST_PATTERN_STEPS) return null;
  return problem(400, {
    code: "InvalidRequest",
    title: "Patterns too large",
    detail: `the patterns together compile to ${steps} steps and the most is ${MOST_PATTERN_STEPS}, so no condition changed`,
    fix: "Use smaller repeat counts, such as .* in place of .{0,1000}, or fewer patterns",
  });
};

export const handleSmartSubscriptions = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const match = request.method === "PUT" ? SMART_SUBSCRIPTIONS_PATH.exec(url.pathname) : null;
  if (match === null) return null;
  nameCall(env, request, match);
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  const { tenantId, origin } = caller;
  if (origin.kind !== "Turn") {
    return problem(403, {
      code: "Forbidden",
      title: "Only a session can do this",
      detail: `${OPERATION} takes only calls from inside a tumpel session, because a verdict wakes the session that set the condition`,
      fix: "Ask the session that started this one to set its conditions",
    });
  }
  const reference = await referencedSession(env, caller, match[1] ?? "");
  if (!reference.ok) return problem(reference.status, reference.problem);
  const { sessionId } = reference.value;
  const body = await parseBody(request, SmartSubscriptionSetSchema, OPERATION);
  if (!body.ok) return body.response;
  const { conditions } = body.value;
  const refusedList = refusedPatterns(conditions);
  if (refusedList !== null) return refusedList;
  const { set } = await tenantApi(env.TENANT, tenantId).call("setSmartSubscription", {
    tenantId,
    sessionId,
    foremanSessionId: origin.sessionId,
    conditions,
    now: Date.now(),
  });
  return set.kind === "Set" ? json(set.smartSubscription) : refused(set, sessionId);
};
