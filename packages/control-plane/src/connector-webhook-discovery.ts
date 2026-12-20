import { ConnectorWebhookRegisteredSchema } from "@tumpel/schemas";
import { z } from "zod";
import { outbound } from "./connector-oauth.ts";
import type { Fetch } from "./github.ts";

const MAX_DOCUMENT_BYTES = 256 * 1024;
const RecordSchema = z.record(z.string(), z.unknown());
const ServersSchema = z.array(
  z.object({ url: z.string(), variables: z.record(z.string(), z.object({ default: z.string() })).optional() }),
);
const DocumentSchema = z.object({
  openapi: z.string().regex(/^3\.1\.\d+$/),
  webhooks: RecordSchema,
  paths: z.record(z.string(), RecordSchema),
  servers: z.unknown().optional(),
  "x-webhook-subscription": z.object({ create: z.string().min(1), delete: z.string().min(1) }),
});

type Discovery =
  | { kind: "Discovered"; events: string[]; create: URL; remove: URL }
  | { kind: "Failed"; detail: string };

const operationUrl = (
  document: z.infer<typeof DocumentSchema>,
  documentUrl: URL,
  method: "post" | "delete",
  operationId: string,
): URL | null => {
  const found = Object.entries(document.paths).flatMap(([path, item]) => {
    const operation = RecordSchema.safeParse(item[method]);
    return operation.success && operation.data.operationId === operationId
      ? [{ path, item, operation: operation.data }]
      : [];
  });
  const [sole] = found;
  if (found.length !== 1 || sole === undefined) return null;
  const { path, item, operation } = sole;
  if (!path.startsWith("/") || path.startsWith("//") || /[\\?#]/.test(path)) return null;
  const parameters = path.match(/\{[^}]*\}/g) ?? [];
  if (method === "post" ? parameters.length > 0 : parameters.length !== 1 || parameters[0] !== "{id}") return null;
  const servers = ServersSchema.safeParse(operation.servers ?? item.servers ?? document.servers ?? []);
  if (!servers.success) return null;
  const [server] = servers.data;
  const base = (server?.url ?? "/").replace(/\{([^}]+)\}/g, (variable, name: string) => {
    return server?.variables?.[name]?.default ?? variable;
  });
  if (/[{}]/.test(base)) return null;
  const resolved = URL.parse(base, documentUrl);
  if (
    resolved === null ||
    resolved.origin !== documentUrl.origin ||
    resolved.username !== "" ||
    resolved.password !== "" ||
    resolved.search !== "" ||
    resolved.hash !== ""
  )
    return null;
  resolved.pathname = `${resolved.pathname.replace(/\/$/, "")}${path}`;
  return resolved;
};

export const discoverConnectorWebhook = async (
  fetcher: Fetch,
  resource: string,
  advertised: unknown,
): Promise<Discovery> => {
  const origin = new URL(resource).origin;
  const url = typeof advertised === "string" && advertised !== "" ? URL.parse(advertised, origin) : null;
  if (url === null || url.origin !== origin || url.hash !== "") {
    return { kind: "Failed", detail: "The webhook document address must be on the connector's resource origin" };
  }
  const answer = await outbound(fetcher, url.href, { method: "GET" }, MAX_DOCUMENT_BYTES);
  if (!answer.ok) return { kind: "Failed", detail: answer.detail };
  if (answer.status !== 200) {
    return { kind: "Failed", detail: `The webhook document request returned HTTP ${answer.status}` };
  }
  const document = DocumentSchema.safeParse(answer.body);
  if (!document.success)
    return {
      kind: "Failed",
      detail: "The webhook document must use OpenAPI 3.1 and name both subscription operations",
    };
  const events = ConnectorWebhookRegisteredSchema.shape.events.safeParse(Object.keys(document.data.webhooks));
  if (!events.success) return { kind: "Failed", detail: "The webhook document has an invalid event catalog" };
  const subscription = document.data["x-webhook-subscription"];
  const create = operationUrl(document.data, url, "post", subscription.create);
  const remove = operationUrl(document.data, url, "delete", subscription.delete);
  if (create === null || remove === null) {
    return {
      kind: "Failed",
      detail: "Both subscription operations must resolve inside the document to the connector's resource origin",
    };
  }
  return { kind: "Discovered", events: events.data, create, remove };
};

export const registrationDeleteUrl = (remove: URL, id: string): string => {
  const target = new URL(remove);
  target.pathname = remove.pathname.replace("%7Bid%7D", encodeURIComponent(id));
  return target.href;
};

export const deleteWebhookRegistration = async (
  fetcher: Fetch,
  deleteUrl: string,
  accessToken: string,
): Promise<void> => {
  const answer = await outbound(
    fetcher,
    deleteUrl,
    { method: "DELETE", headers: { authorization: `Bearer ${accessToken}` } },
    MAX_DOCUMENT_BYTES,
  );
  if (!answer.ok) throw new Error(`the webhook registration delete at ${deleteUrl} failed: ${answer.detail}`);
  if (answer.status < 200 || answer.status >= 300) {
    throw new Error(`the webhook registration delete at ${deleteUrl} returned HTTP ${answer.status}`);
  }
};
