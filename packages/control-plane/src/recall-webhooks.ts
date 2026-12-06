import { z } from "zod";

const RECALL_EVENTS = [
  "item.created",
  "item.assigned",
  "item.edited",
  "item.transitioned",
  "item.placed",
  "item.noted",
  "item.referenced",
  "item.unreferenced",
  "column.changed",
  "project.changed",
  "session.bound",
  "question.asked",
  "answer.posted",
  "reply.posted",
  "item.decided",
  "thread.withdrawn",
  "thread.archived",
  "thread.deleted",
];

const RecallAccountSchema = z.object({ accountId: z.string() });
const RecallRegistrationSchema = z.object({ id: z.string(), secret: z.string().regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/) });

export type RecallAccount = { origin: string; accountId: string };
type RecallRegistration = z.infer<typeof RecallRegistrationSchema>;

const recallRequest = async (url: URL, accessToken: string, method: string, body?: string): Promise<Response> => {
  const headers = new Headers({ authorization: `Bearer ${accessToken}` });
  if (body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(url, { method, headers, body, redirect: "error" });
  if (!response.ok) throw new Error(`recall ${method} ${url.href} returned HTTP ${response.status}`);
  return response;
};

export const readRecallAccount = async (origin: string, accessToken: string): Promise<RecallAccount> => {
  const response = await recallRequest(new URL("/v2/me", origin), accessToken, "GET");
  const account = RecallAccountSchema.safeParse(await response.json());
  if (!account.success) throw new Error(`recall account check at ${origin} returned no valid account id`);
  return { origin, accountId: account.data.accountId };
};

export const registerRecallWebhook = async (
  origin: string,
  accessToken: string,
  url: string,
): Promise<RecallRegistration> => {
  const response = await recallRequest(
    new URL("/v2/webhooks", origin),
    accessToken,
    "POST",
    JSON.stringify({ url, events: RECALL_EVENTS }),
  );
  const registered = RecallRegistrationSchema.safeParse(await response.json());
  if (!registered.success) throw new Error(`recall webhook registration at ${origin} returned no valid id or secret`);
  return registered.data;
};

export const deleteRecallWebhook = async (origin: string, accessToken: string, webhookId: string): Promise<void> => {
  await recallRequest(new URL(`/v2/webhooks/${encodeURIComponent(webhookId)}`, origin), accessToken, "DELETE");
};
