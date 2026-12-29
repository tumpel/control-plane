import {
  ArbiterCreateSchema,
  ArbiterListQuerySchema,
  ArbiterPageSchema,
  ArbiterPathSchema,
  ArbiterUpdateSchema,
  type MetricBatchSchema,
  RulingRequestSchema,
  type RulingSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { sha256Hex } from "./crypto.ts";
import type { Authenticate } from "./github-handlers.ts";
import { json, noContent, parseBody, problem } from "./http.ts";
import { newId } from "./id.ts";
import type { Caller } from "./identity.ts";
import type { Env } from "./index.ts";
import { listQuery, pagedQuery } from "./paging.ts";
import { nameCall } from "./rate-limit.ts";
import { settingsOf } from "./settings.ts";
import { askSystemOne, systemOneBaseOf } from "./system-one.ts";
import { type TenantInput, tenantApi } from "./tenant-api.ts";
import type { ArbiterKey, ArbiterWritten } from "./tenant-arbiters.ts";

type Ruling = z.infer<typeof RulingSchema>;
type SamplePoint = z.infer<typeof MetricBatchSchema>["samples"][number];

const ARBITERS_PATH = "/v1/arbiters";
const ARBITER_PATH = /^\/v1\/arbiters\/(?<arbiterId>[^/]+)$/d;
const RULINGS_PATH = /^\/v1\/arbiters\/(?<arbiterId>[^/]+)\/rulings$/d;

const RULING_INSTRUMENTS: z.infer<typeof MetricBatchSchema>["instruments"] = [
  { metric: "arbiter.ruling.latency", unit: "s", kind: "Sample", description: "How long the provider took to rule" },
  {
    metric: "arbiter.ruling.confidence",
    unit: "1",
    kind: "Sample",
    description: "The confidence of the ruling's pick",
  },
  { metric: "arbiter.ruling.cost", unit: "uUSD", kind: "Sample", description: "What the provider billed for a ruling" },
  { metric: "arbiter.ruling.tokens", unit: "{token}", kind: "Sample", description: "The tokens a ruling used" },
  { metric: "arbiter.ruling.failed", unit: "1", kind: "Sample", description: "A ruling that failed, by reason" },
  {
    metric: "arbiter.ruling.outcome",
    unit: "1",
    kind: "Sample",
    description: "An outcome recorded on a ruling, by verdict and result",
  },
];

const notFound = (arbiterId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such arbiter",
    detail: `your tenant owns no arbiter ${arbiterId}`,
    fix: "List your arbiters and use one of their ids",
  });

const refused = (
  written: Exclude<ArbiterWritten, { kind: "Written" }>,
  operation: string,
  arbiterId: string,
  { name, secretSetId }: { name: string; secretSetId: string },
): Response => {
  switch (written.kind) {
    case "NotFound":
      return notFound(arbiterId);
    case "NameTaken":
      return problem(409, {
        code: "Conflict",
        title: "Arbiter name taken",
        detail: `your tenant already has an arbiter named ${name}`,
        fix: "Give the arbiter another name, or replace the existing one",
      });
    case "SecretSetNotFound":
      return problem(422, {
        code: "NotFound",
        title: "No such secret set",
        detail: `your tenant owns no secret set with the id ${secretSetId}`,
        fix: "List your secret sets and pass the secretSetId of one; a secret set's name is not its id",
      });
    case "SecretSetNotOwned":
      return problem(403, {
        code: "Forbidden",
        title: "Secret set not yours",
        detail: `${operation} from inside a tumpel session names secret set ${secretSetId}, which the session's persona does not hold`,
        fix: "Name a secret set of your session's persona, or tell your person which arbiter you need and let them set it up",
      });
  }
};

const create = async (request: Request, env: Env, caller: Caller): Promise<Response> => {
  const body = await parseBody(request, ArbiterCreateSchema, "arbiters.create");
  if (!body.ok) return body.response;
  const { tenantId, origin } = caller;
  const { written } = await tenantApi(env.TENANT, tenantId).call("createArbiter", {
    tenantId,
    caller: origin,
    arbiter: body.value,
    now: Date.now(),
  });
  if (written.kind === "Written") return json(written.arbiter);
  return refused(written, "arbiters.create", "", body.value);
};

const update = async (request: Request, env: Env, caller: Caller, arbiterId: string): Promise<Response> => {
  const body = await parseBody(request, ArbiterUpdateSchema, "arbiters.update");
  if (!body.ok) return body.response;
  const { tenantId, origin } = caller;
  const { written } = await tenantApi(env.TENANT, tenantId).call("updateArbiter", {
    tenantId,
    arbiterId,
    caller: origin,
    arbiter: body.value,
    now: Date.now(),
  });
  if (written.kind === "Written") return json(written.arbiter);
  return refused(written, "arbiters.update", arbiterId, body.value);
};

export const recordPoints = async (env: Env, tenantId: string, samples: SamplePoint[]): Promise<void> => {
  await env.TENANT_METRICS.getByName(tenantId)
    .recordBuiltIn({ instruments: RULING_INSTRUMENTS, samples, turns: [] })
    .catch((error: unknown) => {
      console.error(
        `RulingMetricsFailed: the metrics store refused ${samples.map(({ metric }) => metric).join(", ")} for tenant ${tenantId}, and the ruling's answer stands: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
};

type RulingFailure = { detail: string; fix: string };
type AskedArbiter =
  | { kind: "Ruled"; ruling: Ruling }
  | { kind: "NotFound" }
  | ({ kind: "CredentialMissing" | "Declined" | "ProviderFailed" } & RulingFailure);

type ArbiterQuestion = Pick<Caller, "tenantId" | "principalId" | "origin"> & {
  arbiterId: string;
  question: string;
  state: string;
  choices: Ruling["choices"];
  documentPrefix: string;
};

export type RulingRecords = {
  arbiterKey: () => Promise<ArbiterKey>;
  recordRuling: (ruling: TenantInput<"recordRuling">["ruling"]) => Promise<boolean> | boolean;
  publishRuling: (rulingId: string) => Promise<boolean> | boolean;
  recordPoints: (samples: SamplePoint[]) => Promise<void> | void;
};

export const judgedRulingsPrefix = (tenantId: string, sessionId: string): string =>
  `${tenantId}/judged-rulings/${sessionId}/`;

export const askArbiter = async (
  env: Env,
  records: RulingRecords,
  { tenantId, principalId, origin, arbiterId, question, state, choices, documentPrefix }: ArbiterQuestion,
): Promise<AskedArbiter> => {
  const found = await records.arbiterKey();
  if (found.kind === "NotFound") return found;
  const { arbiter } = found;
  const dimensions = { arbiterId, provider: arbiter.provider, model: arbiter.model, callerKind: origin.kind };
  const failed = async (
    kind: Exclude<AskedArbiter["kind"], "Ruled" | "NotFound">,
    { detail, fix }: RulingFailure,
  ): Promise<AskedArbiter> => {
    const at = new Date().toISOString();
    await records.recordPoints([
      { metric: "arbiter.ruling.failed", at, value: 1, dimensions: { ...dimensions, reason: kind } },
    ]);
    return { kind, detail, fix };
  };
  if (found.kind === "CredentialMissing") {
    return failed("CredentialMissing", {
      detail: `arbiter ${arbiter.name} reads secret set ${found.secretSetName} (${arbiter.secretSetId}), which holds no ApiKey for ${arbiter.provider}`,
      fix: `Write an ApiKey for ${arbiter.provider} into secret set ${found.secretSetName} from the dashboard or the CLI's --stdin${arbiter.provider === "OpenRouter" ? ", or sign in to OpenRouter with that set" : ""}, then ask again`,
    });
  }
  const started = Date.now();
  const answered = await askSystemOne(
    (url, init) => fetch(url, init),
    {
      base: systemOneBaseOf(env)[arbiter.provider],
      provider: arbiter.provider,
      model: arbiter.model,
      key: found.key,
      question,
      state,
      choices,
    },
    settingsOf(env).arbiterCallSeconds,
  );
  const now = Date.now();
  if (answered.kind !== "Ruled") return failed(answered.kind, answered);
  const { ruling: answer } = answered;
  const rulingId = newId();
  const document = JSON.stringify({ state, choices, probabilities: answer.probabilities, answer: answer.answer });
  const documentKey = `${documentPrefix}${rulingId}.json`;
  const metadata = {
    rulingId,
    arbiterId,
    provider: arbiter.provider,
    model: answer.model,
    caller: origin,
    question,
    pick: answer.pick,
    confidence: answer.confidence,
    inputTokens: answer.inputTokens,
    outputTokens: answer.outputTokens,
    cost: answer.cost,
    latencyMilliseconds: now - started,
    createdAt: now,
  };
  const recorded = await records.recordRuling({
    ...metadata,
    principalId,
    arbiterModel: arbiter.model,
    document: {
      key: documentKey,
      digest: await sha256Hex(document),
      size: new TextEncoder().encode(document).byteLength,
    },
    isReady: false,
  });
  if (recorded) await env.STORE.put(documentKey, document);
  const published = recorded && (await records.publishRuling(rulingId));
  if (recorded && !published) await env.STORE.delete(documentKey);
  const ruling: Ruling = {
    ...metadata,
    tenantId,
    state,
    choices,
    probabilities: answer.probabilities,
    outcome: { kind: "Pending" },
  };
  const at = new Date(now).toISOString();
  const picked = { ...dimensions, pick: ruling.pick };
  await records.recordPoints([
    { metric: "arbiter.ruling.latency", at, value: ruling.latencyMilliseconds / 1000, dimensions: picked },
    { metric: "arbiter.ruling.confidence", at, value: ruling.confidence, dimensions: picked },
    ...(ruling.cost.costBasis === "Billed"
      ? [{ metric: "arbiter.ruling.cost", at, value: ruling.cost.costMicroUsd, dimensions }]
      : []),
    {
      metric: "arbiter.ruling.tokens",
      at,
      value: ruling.inputTokens,
      dimensions: { ...dimensions, tokenKind: "Input" },
    },
    {
      metric: "arbiter.ruling.tokens",
      at,
      value: ruling.outputTokens,
      dimensions: { ...dimensions, tokenKind: "Output" },
    },
  ]);
  return published ? { kind: "Ruled", ruling } : { kind: "NotFound" };
};

const rule = async (request: Request, env: Env, caller: Caller, arbiterId: string): Promise<Response> => {
  const body = await parseBody(request, RulingRequestSchema, "arbiters.rule");
  if (!body.ok) return body.response;
  const { question, state, choices } = body.value;
  const keys = choices.map(({ key }) => key);
  const repeated = keys.find((key, index) => keys.indexOf(key) !== index);
  if (repeated !== undefined) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Choice key repeated",
      detail: `arbiters.rule offers the choice key ${JSON.stringify(repeated)} more than once`,
      fix: "Give each choice its own key",
    });
  }
  const { tenantId, principalId, origin } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  const asked = await askArbiter(
    env,
    {
      arbiterKey: async () => (await tenant.call("arbiterKey", { tenantId, arbiterId })).found,
      recordRuling: async (ruling) => (await tenant.call("recordRuling", { tenantId, ruling })).recorded,
      publishRuling: async (rulingId) => (await tenant.call("publishRuling", { tenantId, rulingId })).published,
      recordPoints: (samples) => recordPoints(env, tenantId, samples),
    },
    { tenantId, principalId, origin, arbiterId, question, state, choices, documentPrefix: `${tenantId}/rulings/` },
  );
  switch (asked.kind) {
    case "Ruled":
      return json(asked.ruling);
    case "NotFound":
      return notFound(arbiterId);
    case "CredentialMissing":
      return problem(409, {
        code: "ArbiterCredentialMissing",
        title: "Arbiter has no key",
        detail: asked.detail,
        fix: asked.fix,
      });
    case "Declined":
      return problem(422, {
        code: "ArbiterDeclined",
        title: "Arbiter declined",
        detail: asked.detail,
        fix: asked.fix,
      });
    case "ProviderFailed":
      return problem(502, {
        code: "ArbiterProviderFailed",
        title: "Arbiter's provider failed",
        detail: asked.detail,
        fix: asked.fix,
      });
  }
};

export const handleArbiters = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { method } = request;
  const listing = url.pathname === ARBITERS_PATH && (method === "GET" || method === "POST");
  const arbiterMatch = ARBITER_PATH.exec(url.pathname);
  const matched = arbiterMatch?.[1];
  const single = matched !== undefined && ["GET", "PUT", "DELETE"].includes(method);
  const rulingsMatch = method === "POST" ? RULINGS_PATH.exec(url.pathname) : null;
  const ruled = rulingsMatch?.[1];
  if (!listing && !single && ruled === undefined) return null;
  nameCall(env, request, arbiterMatch ?? rulingsMatch);
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  const { tenantId } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  if (listing && method === "POST") return create(request, env, caller);
  if (listing) {
    const query = listQuery(url, pagedQuery(ArbiterListQuerySchema, "CreatedDescending"), "arbiters.list");
    if (!query.ok) return query.response;
    const { arbiters, ...page } = await tenant.call("listArbiters", { tenantId, ...query.value });
    return json(ArbiterPageSchema.parse({ items: arbiters, ...page }));
  }
  const raw = decodeURIComponent(matched ?? ruled ?? "");
  const path = ArbiterPathSchema.safeParse({ arbiterId: raw });
  if (!path.success) return notFound(raw);
  const { arbiterId } = path.data;
  if (ruled !== undefined) return rule(request, env, caller, arbiterId);
  if (method === "PUT") return update(request, env, caller, arbiterId);
  if (method === "DELETE") {
    const { deleted } = await tenant.call("deleteArbiter", { tenantId, arbiterId });
    if (deleted.kind === "Deleted") return noContent();
    if (deleted.kind === "NotFound") return notFound(arbiterId);
    return problem(409, {
      code: "Conflict",
      title: "Arbiter in use",
      detail: `arbiter ${arbiterId} is still named by crew ${deleted.crews.join(", ")}`,
      fix: "Give those crews another picker or delete them, then delete the arbiter again",
    });
  }
  const { arbiter } = await tenant.call("getArbiter", { tenantId, arbiterId });
  return arbiter === null ? notFound(arbiterId) : json(arbiter);
};
