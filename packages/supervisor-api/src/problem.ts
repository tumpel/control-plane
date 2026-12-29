import type { components } from "@tumpel/supervisor-api/paths";

type HostProblem = components["schemas"]["HostProblem"];

export const problem = (status: number, body: HostProblem, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
