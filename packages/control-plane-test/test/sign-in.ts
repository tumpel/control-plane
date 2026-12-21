import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { paths } from "@tumpel/openapi/paths";
import createClient, { type Client } from "openapi-fetch";
import { api, apiUrl, fromEnv } from "./api.ts";

const proofTenantId = (clientId: string): string => {
  const hex = createHash("sha256").update(`tenant:${clientId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

export const signIn = async (deviceName: string): Promise<Client<paths>> => {
  const clientId = fromEnv("TUMPEL_PROOF_CLIENT_ID");
  const clientSecret = fromEnv("TUMPEL_PROOF_CLIENT_SECRET");
  const started = await api.POST("/v1/device/code", { body: { device_name: deviceName } });
  if (started.data === undefined) throw new Error(`POST /v1/device/code answered ${started.response.status}`);
  const approved = await api.POST("/v1/device/approve", {
    body: { userCode: started.data.user_code, tenantId: proofTenantId(clientId) },
    headers: { "cf-access-client-id": clientId, "cf-access-client-secret": clientSecret },
  });
  if (approved.error !== undefined) {
    throw new Error(`POST /v1/device/approve answered ${approved.response.status}: ${JSON.stringify(approved.error)}`);
  }
  await setTimeout(started.data.interval * 1000);
  const token = await api.POST("/v1/device/token", {
    body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: started.data.device_code },
  });
  if (token.data === undefined) {
    throw new Error(`POST /v1/device/token answered ${token.response.status}: ${JSON.stringify(token.error)}`);
  }
  return createClient<paths>({ baseUrl: apiUrl, headers: { authorization: `Bearer ${token.data.access_token}` } });
};
