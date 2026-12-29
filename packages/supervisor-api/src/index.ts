import { within } from "../../control-plane/src/within.ts";
import type { HostOrders } from "./host-orders.ts";
import { problem } from "./problem.ts";
import { answerHost, REQUESTS, type RequestsEnv } from "./requests.ts";
import { signIn } from "./sign-in.ts";

export { HostOrders } from "./host-orders.ts";

interface Env extends RequestsEnv {
  HOST: DurableObjectNamespace;
  HOST_ORDERS: DurableObjectNamespace<HostOrders>;
  EDGE_GUARD: RateLimit;
}

const CHANNEL_PATH = /^\/v1\/hosts\/([^/]+)\/channel$/;
const ORDERS_PATH = /^\/v1\/hosts\/([^/]+)\/orders$/;
const REQUEST_PATH = /^\/v1\/hosts\/([^/]+)\/(heartbeat|messages)$/;
const CONTROL_PLANE_CALLS: ReadonlySet<string> = new Set(["POST /v1/hosts/enrol", "GET /v1/releases/current"]);
const GUARD_WINDOW_SECONDS = 60;
const TENANT_MS = 10_000;

const targetOf = (request: Request, path: string, env: Env): Pick<Fetcher, "fetch"> | null => {
  if (CONTROL_PLANE_CALLS.has(`${request.method} ${path}`)) return env.CONTROL_PLANE;
  const hostId = CHANNEL_PATH.exec(path)?.[1];
  if (request.method !== "GET" || hostId === undefined) return null;
  return env.HOST.get(env.HOST.idFromName(hostId));
};

const openOrders = async (request: Request, env: Env, ctx: ExecutionContext, hostId: string): Promise<Response> => {
  const signed = await signIn(env, request, hostId, "");
  if (!signed.ok) return signed.refusal;
  const opened = await env.HOST_ORDERS.getByName(hostId).fetch(request);
  ctx.waitUntil(within(TENANT_MS, "the tenant", env.TENANT.getByName(signed.host.tenantId).hostListens(hostId)));
  return opened;
};

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { success } = await env.EDGE_GUARD.limit({ key: `address ${request.headers.get("cf-connecting-ip")}` });
    if (!success) {
      return problem(
        429,
        {
          code: "RateLimited",
          title: "Too many requests",
          detail: "This address passed the fixed limit that protects the platform. Nothing of this request was written",
          fix: `Send the same request again after ${GUARD_WINDOW_SECONDS} seconds`,
        },
        { "retry-after": String(GUARD_WINDOW_SECONDS) },
      );
    }
    const path = new URL(request.url).pathname;
    const ordersOf = request.method === "GET" ? ORDERS_PATH.exec(path)?.[1] : undefined;
    if (ordersOf !== undefined) return openOrders(request, env, ctx, ordersOf);
    const [, hostId, asked] = (request.method === "POST" && REQUEST_PATH.exec(path)) || [];
    if (hostId !== undefined) return answerHost(request, env, hostId, REQUESTS[asked as keyof typeof REQUESTS]);
    const target = targetOf(request, path, env);
    if (target === null) {
      return problem(404, {
        code: "NotFound",
        title: "No such route",
        detail: `No route for ${request.method} ${path}`,
        fix: "Send only the requests of a host to this address, and every other request to the tumpel API",
      });
    }
    const passed = new Request(request);
    passed.headers.set("x-tumpel-door", "SupervisorApi");
    return target.fetch(passed);
  },
} satisfies ExportedHandler<Env>;
