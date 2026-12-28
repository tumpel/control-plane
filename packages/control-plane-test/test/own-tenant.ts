import { api, apiUrl, must } from "@tumpel/control-plane-seed/client";
import { type Run, scopePrefix, startRun } from "@tumpel/control-plane-seed/run";
import type { paths } from "@tumpel/openapi/paths";
import createClient from "openapi-fetch";

export const accessCookie = async (email: string, origin = apiUrl): Promise<string> => {
  const signedIn = await fetch(new URL(`/cdn-cgi/access/sign-in?email=${encodeURIComponent(email)}`, origin));
  const [cookie] = signedIn.headers.getSetCookie().map((header) => header.split(";")[0]);
  if (cookie === undefined) {
    throw new Error(`the local Access sign-in of ${email} answered ${signedIn.status} without a cookie`);
  }
  return cookie;
};

export const startOwnTenantRun = async (file: string, origin = apiUrl): Promise<Run> => {
  const name = `${scopePrefix(file)}tenant`;
  const headers = { cookie: await accessCookie(`${name}@example.com`, origin) };
  const target = origin === apiUrl ? api : createClient<paths>({ baseUrl: origin });
  const { tenant } = must(await target.POST("/v1/tenants", { body: { name }, headers }), "POST /v1/tenants");
  return startRun(file, { tenantId: tenant.tenantId, headers }, origin);
};
