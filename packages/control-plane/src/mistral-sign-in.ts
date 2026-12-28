import type { MistralSignInFailureReasonSchema, MistralSignInSchema } from "@tumpel/schemas";
import { z } from "zod";
import { type Fetch, parseJson } from "./github.ts";
import { withTimeout } from "./http.ts";
import { EXCHANGE_TIMEOUT_MS } from "./provider-connect.ts";

export type MistralSignIn = z.infer<typeof MistralSignInSchema>;
export type MistralSignInFailureReason = z.infer<typeof MistralSignInFailureReasonSchema>;

export const MISTRAL_MEMBER = "MISTRAL_API_KEY";
export const MISTRAL_PROVIDER = "Mistral";

const WORKSPACE_NOT_ELIGIBLE = 9004;

export const EXPIRED_DETAIL =
  "The sign-in ran out of time before it was approved. Start a new sign-in and approve it within the time shown.";
export const DENIED_DETAIL = "The sign-in was denied on the Mistral page. Start a new sign-in and approve it.";
export const KEY_NOT_STORED_DETAIL =
  "Mistral made a key that this set could not take, so it was discarded. Delete the new key in the Mistral console, then start a new sign-in on a set that exists.";
export const WORKSPACE_DETAIL =
  "This Mistral workspace cannot use Vibe. Start a new sign-in and pick another workspace on the Mistral page.";
export const POLL_FAILED_DETAIL = "Mistral stopped answering this sign-in. Start a new sign-in.";
export const NO_KEY_DETAIL =
  "Mistral sent no key. If the Mistral console lists a new key, delete it, then start a new sign-in.";

const HEADERS = { accept: "application/json", "content-type": "application/json", "user-agent": "tumpel" };

const failed = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

type Reply = { status: number; ok: boolean; body: unknown };

const call = (fetcher: Fetch, url: string, init: RequestInit): Promise<Reply | null> =>
  withTimeout(EXCHANGE_TIMEOUT_MS, async (signal) => {
    const response = await fetcher(url, {
      ...init,
      redirect: "manual",
      signal,
    }).catch(failed);
    if (response instanceof Error) return null;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return null;
    }
    const text = await response.text().catch(failed);
    if (text instanceof Error) return null;
    return { status: response.status, ok: response.ok, body: parseJson(text) };
  });

const ESCAPE = /^%[0-9A-Fa-f]{2}/;

const percentDecoded = (path: string): string => {
  const bytes: number[] = [];
  for (let at = 0; at < path.length; at += 1) {
    if (ESCAPE.test(path.slice(at, at + 3))) {
      bytes.push(Number.parseInt(path.slice(at + 1, at + 3), 16));
      at += 2;
    } else bytes.push(path.charCodeAt(at));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
};

const normalPath = (path: string): string => {
  const segments: string[] = [];
  for (const segment of percentDecoded(path).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
};

export const isUnder = (value: string, base: string): boolean => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const root = new URL(base);
  if (url.protocol !== root.protocol || url.origin !== root.origin) return false;
  const path = normalPath(url.pathname);
  const rootPath = normalPath(root.pathname);
  return rootPath === "/" || path === rootPath || path.startsWith(`${rootPath}/`);
};

const FRACTION_PAST_MILLISECONDS = /(\.\d{3})\d+/;

const StartReplySchema = z.object({
  process_id: z.string().min(1),
  sign_in_url: z.string().min(1),
  poll_url: z.string().min(1),
  expires_at: z.string().datetime({ offset: true }),
});

export type SignInStarted =
  | { kind: "Started"; processId: string; signInUrl: string; pollUrl: string; expiresAt: number }
  | { kind: "Unavailable" };

export const startSignIn = async (fetcher: Fetch, consoleOrigin: string, challenge: string): Promise<SignInStarted> => {
  const response = await call(fetcher, `${consoleOrigin}/api/vibe/sign-in`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ code_challenge: challenge, code_challenge_method: "S256" }),
  });
  if (response === null || !response.ok) return { kind: "Unavailable" };
  const reply = StartReplySchema.safeParse(response.body);
  if (!reply.success) return { kind: "Unavailable" };
  const { process_id, sign_in_url, poll_url, expires_at } = reply.data;
  if (!isUnder(sign_in_url, consoleOrigin) || !isUnder(poll_url, `${consoleOrigin}/api`)) {
    return { kind: "Unavailable" };
  }
  return {
    kind: "Started",
    processId: process_id,
    signInUrl: sign_in_url,
    pollUrl: poll_url,
    expiresAt: Date.parse(expires_at.replace(FRACTION_PAST_MILLISECONDS, "$1")),
  };
};

const PollReplySchema = z.object({ status: z.string(), exchange_token: z.string().optional() });

export type SignInPolled =
  | { kind: "Pending" }
  | { kind: "Completed"; exchangeToken: string }
  | { kind: "Failed"; reason: MistralSignInFailureReason; detail: string };

const pollFailed = { kind: "Failed", reason: "Failed", detail: POLL_FAILED_DETAIL } as const;

export const pollSignIn = async (fetcher: Fetch, pollUrl: string): Promise<SignInPolled> => {
  const response = await call(fetcher, pollUrl, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": "tumpel" },
  });
  if (response === null) return pollFailed;
  if (response.status === 410) return { kind: "Failed", reason: "Expired", detail: EXPIRED_DETAIL };
  if (!response.ok) return pollFailed;
  const reply = PollReplySchema.safeParse(response.body);
  if (!reply.success) return pollFailed;
  const { status, exchange_token } = reply.data;
  if (status === "pending") return { kind: "Pending" };
  if (status === "expired") return { kind: "Failed", reason: "Expired", detail: EXPIRED_DETAIL };
  if (status === "denied") return { kind: "Failed", reason: "Denied", detail: DENIED_DETAIL };
  if (status === "completed" && exchange_token !== undefined && exchange_token !== "") {
    return { kind: "Completed", exchangeToken: exchange_token };
  }
  return pollFailed;
};

const KeyReplySchema = z.object({ api_key: z.string().min(1) });
const RefusalSchema = z.object({ error_code: z.number() });

export type KeyExchanged = { kind: "Key"; key: string } | { kind: "Failed"; detail: string };

export const exchangeSignIn = async (
  fetcher: Fetch,
  consoleOrigin: string,
  grant: { processId: string; exchangeToken: string; verifier: string },
): Promise<KeyExchanged> => {
  const response = await call(
    fetcher,
    `${consoleOrigin}/api/vibe/sign-in/${encodeURIComponent(grant.processId)}/exchange`,
    {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ exchange_token: grant.exchangeToken, code_verifier: grant.verifier }),
    },
  );
  if (response === null) return { kind: "Failed", detail: NO_KEY_DETAIL };
  const { body } = response;
  if (response.status === 403 && RefusalSchema.safeParse(body).data?.error_code === WORKSPACE_NOT_ELIGIBLE) {
    return { kind: "Failed", detail: WORKSPACE_DETAIL };
  }
  if (!response.ok) return { kind: "Failed", detail: NO_KEY_DETAIL };
  const minted = KeyReplySchema.safeParse(body);
  if (!minted.success) return { kind: "Failed", detail: NO_KEY_DETAIL };
  return { kind: "Key", key: minted.data.api_key };
};
