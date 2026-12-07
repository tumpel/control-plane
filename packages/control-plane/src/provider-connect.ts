import { base64Url } from "./crypto.ts";

export const EXCHANGE_TIMEOUT_MS = 15_000;
export const EXCHANGE_BUDGET_SECONDS = 60;

export const pkcePair = async (): Promise<{ verifier: string; challenge: string }> => {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64Url(digest) };
};
