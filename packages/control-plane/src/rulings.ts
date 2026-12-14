import { RulingListQuerySchema, RulingOutcomeWriteSchema, RulingPathSchema, RulingSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { recordPoints } from "./arbiters.ts";
import type { Authenticate } from "./github-handlers.ts";
import { issues, json, parseBody, problem } from "./http.ts";
import type { Caller } from "./identity.ts";
import type { Env } from "./index.ts";
import { tenantApi } from "./tenant-api.ts";
import type { RulingFound } from "./tenant-arbiters.ts";

const RULINGS_PATH = "/v1/rulings";
const RULING_PATH = /^\/v1\/rulings\/([^/]+)(\/outcome)?$/;
const RulingDocumentSchema = RulingSchema.pick({ state: true, choices: true, probabilities: true });
type RulingDocument = z.infer<typeof RulingDocumentSchema>;

const notFound = (rulingId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such ruling",
    detail: `your tenant holds no ruling ${rulingId}`,
    fix: "List your rulings and use one of their ids",
  });

const documentOf = async (env: Env, { ruling, documentKey }: RulingFound): Promise<RulingDocument> => {
  const document = await env.STORE.get(documentKey);
  if (document === null) throw new Error(`ruling ${ruling.rulingId} has no document at ${documentKey}`);
  return RulingDocumentSchema.parse(await document.json());
};

const list = async (env: Env, { tenantId }: Caller, url: URL): Promise<Response> => {
  const { limit, ...rest } = Object.fromEntries(url.searchParams);
  const query = RulingListQuerySchema.safeParse({
    ...rest,
    ...(limit === undefined ? {} : { limit: /^\d+$/.test(limit) ? Number(limit) : limit }),
  });
  if (!query.success) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Invalid query",
      detail: `rulings.list refused the query: ${issues(query.error)}`,
      fix: "Send query parameters that match the operation's schema in typespec",
    });
  }
  const { rulings } = await tenantApi(env.TENANT, tenantId).call("listRulings", { tenantId, filter: query.data });
  if (rulings !== null) return json(rulings);
  return problem(400, {
    code: "InvalidRequest",
    title: "No such ruling to page after",
    detail: `after names ${query.data.after}, which is no ruling of your tenant`,
    fix: "Send after as the rulingId of the last ruling of the previous page, or leave it out for the first page",
  });
};

const recordOutcome = async (request: Request, env: Env, caller: Caller, found: RulingFound): Promise<Response> => {
  const body = await parseBody(request, RulingOutcomeWriteSchema, "rulings.recordOutcome");
  if (!body.ok) return body.response;
  const { tenantId, principalId, origin } = caller;
  const { rulingId, caller: rulingCaller, provider, arbiterId } = found.ruling;
  const document = await documentOf(env, found);
  const { choices } = document;
  const { verdict, result } = body.value;
  if (verdict.verdict === "Overruled" && !choices.some(({ key }) => key === verdict.chosenKey)) {
    return problem(400, {
      code: "InvalidRequest",
      title: "No such choice",
      detail: `rulings.recordOutcome names chosenKey ${JSON.stringify(verdict.chosenKey)}, which is no choice of ruling ${rulingId}; its choices are ${choices.map(({ key }) => JSON.stringify(key)).join(", ")}`,
      fix: "Send as chosenKey the key of the choice you took instead, or record Followed if you took the pick",
    });
  }
  const now = Date.now();
  const { recorded } = await tenantApi(env.TENANT, tenantId).call("recordRulingOutcome", {
    tenantId,
    rulingId,
    principalId,
    caller: origin,
    outcome: body.value,
    now,
  });
  if (recorded === null) return notFound(rulingId);
  const { ruling, changed } = recorded;
  if (changed) {
    await recordPoints(env, tenantId, [
      {
        metric: "arbiter.ruling.outcome",
        at: new Date(now).toISOString(),
        value: 1,
        dimensions: {
          arbiterId,
          provider,
          model: found.arbiterModel,
          callerKind: rulingCaller.kind,
          verdict: verdict.verdict,
          result,
        },
      },
    ]);
  }
  return json({ ...ruling, ...document });
};

export const handleRulings = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { method } = request;
  const listing = url.pathname === RULINGS_PATH && method === "GET";
  const matched = RULING_PATH.exec(url.pathname);
  const outcome = matched?.[2] !== undefined;
  const single = matched !== null && method === (outcome ? "PUT" : "GET");
  if (!listing && !single) return null;
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (listing) return list(env, caller, url);
  const raw = decodeURIComponent(matched?.[1] ?? "");
  const path = RulingPathSchema.safeParse({ rulingId: raw });
  if (!path.success) return notFound(raw);
  const { tenantId } = caller;
  const { found } = await tenantApi(env.TENANT, tenantId).call("getRuling", { tenantId, rulingId: path.data.rulingId });
  if (found === null) return notFound(path.data.rulingId);
  if (outcome) return recordOutcome(request, env, caller, found);
  return json({ ...found.ruling, ...(await documentOf(env, found)) });
};
