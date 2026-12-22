import { setTimeout } from "node:timers/promises";
import type { paths } from "@tumpel/openapi/paths";
import createClient, { type Client } from "openapi-fetch";

export type Api = Client<paths>;

export const fromEnv = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(
      `${name} is unset; npm test starts a local control plane and sets it, and npm run test:target needs it set for the target`,
    );
  }
  return value;
};

export const apiUrl = fromEnv("TUMPEL_API_URL");

export const api: Api = createClient<paths>({ baseUrl: apiUrl });

type Answer<T> = { data?: T; error?: unknown; response: Response };

export const must = <T>(answer: Answer<T>, asked: string): T => {
  if (answer.data === undefined) {
    throw new Error(`${asked} answered ${answer.response.status}: ${JSON.stringify(answer.error)}`);
  }
  return answer.data;
};

export const done = (answer: Answer<unknown>, asked: string): void => {
  if (!answer.response.ok) {
    throw new Error(`${asked} answered ${answer.response.status}: ${JSON.stringify(answer.error)}`);
  }
};

export const signIn = async (deviceName: string): Promise<Api> => {
  const clientId = fromEnv("TUMPEL_PROOF_CLIENT_ID");
  const clientSecret = fromEnv("TUMPEL_PROOF_CLIENT_SECRET");
  const tenantId = fromEnv("TUMPEL_PROOF_TENANT_ID");
  const started = must(
    await api.POST("/v1/device/code", { body: { device_name: deviceName } }),
    "POST /v1/device/code",
  );
  done(
    await api.POST("/v1/device/approve", {
      body: { userCode: started.user_code, tenantId },
      headers: { "cf-access-client-id": clientId, "cf-access-client-secret": clientSecret },
    }),
    "POST /v1/device/approve",
  );
  await setTimeout(started.interval * 1000);
  const token = must(
    await api.POST("/v1/device/token", {
      body: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: started.device_code },
    }),
    "POST /v1/device/token",
  );
  return createClient<paths>({ baseUrl: apiUrl, headers: { authorization: `Bearer ${token.access_token}` } });
};
