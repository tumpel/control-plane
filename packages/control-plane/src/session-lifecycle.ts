import { SessionLifecycleTimersSchema, SessionLifecycleTimersUpdateSchema } from "@tumpel/schemas";
import { json, parseBody } from "./http.ts";
import type { Caller } from "./identity.ts";
import type { Env } from "./index.ts";
import { ownerRequired } from "./members.ts";
import { tenantApi } from "./tenant-api.ts";

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;

const SESSION_LIFECYCLE_PATH = "/v1/session-lifecycle";

export const handleSessionLifecycle = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  if (url.pathname !== SESSION_LIFECYCLE_PATH || (request.method !== "GET" && request.method !== "PUT")) return null;
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  const { tenantId } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  if (request.method === "GET") {
    const { timers } = await tenant.call("readSessionLifecycle", { tenantId });
    return json(SessionLifecycleTimersSchema.parse(timers));
  }
  const refused = ownerRequired(caller, "sessionLifecycle.set");
  if (refused !== null) return refused;
  const body = await parseBody(request, SessionLifecycleTimersUpdateSchema, "sessionLifecycle.set");
  if (!body.ok) return body.response;
  const { timers } = await tenant.call("setSessionLifecycle", { tenantId, timers: body.value, now: Date.now() });
  return json(SessionLifecycleTimersSchema.parse(timers));
};
