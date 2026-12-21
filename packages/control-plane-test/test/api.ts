import type { paths } from "@tumpel/openapi/paths";
import createClient from "openapi-fetch";

export const fromEnv = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is unset; npm test starts a local control plane and sets it`);
  }
  return value;
};

export const apiUrl = fromEnv("TUMPEL_API_URL");

export const api = createClient<paths>({ baseUrl: apiUrl });
