import type { ProblemSchema } from "@tumpel/schemas";
import type { z } from "zod";

interface Env {
  HOST: DurableObjectNamespace;
  CONTROL_PLANE: Fetcher;
  EDGE_GUARD: RateLimit;
}

const CHANNEL_PATH = /^\/v1\/hosts\/([^/]+)\/channel$/;
const CONTROL_PLANE_CALLS: ReadonlySet<string> = new Set(["POST /v1/hosts/enrol", "GET /v1/releases/current"]);
const GUARD_WINDOW_SECONDS = 60;

const problem = (status: number, body: z.infer<typeof ProblemSchema>, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const targetOf = (request: Request, path: string, env: Env): Pick<Fetcher, "fetch"> | null => {
  if (CONTROL_PLANE_CALLS.has(`${request.method} ${path}`)) return env.CONTROL_PLANE;
  const hostId = CHANNEL_PATH.exec(path)?.[1];
  if (request.method !== "GET" || hostId === undefined) return null;
  return env.HOST.get(env.HOST.idFromName(hostId));
};

export default {
  async fetch(request, env): Promise<Response> {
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
