import { ArbiterCreateSchema, ArbiterPathSchema, ArbiterUpdateSchema } from "@tumpel/schemas";
import type { Authenticate } from "./github-handlers.ts";
import { json, noContent, parseBody, problem } from "./http.ts";
import type { Caller } from "./identity.ts";
import type { Env } from "./index.ts";
import { tenantApi } from "./tenant-api.ts";
import type { ArbiterWritten } from "./tenant-arbiters.ts";

const ARBITERS_PATH = "/v1/arbiters";
const ARBITER_PATH = /^\/v1\/arbiters\/([^/]+)$/;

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

export const handleArbiters = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const { method } = request;
  const listing = url.pathname === ARBITERS_PATH && (method === "GET" || method === "POST");
  const matched = ARBITER_PATH.exec(url.pathname)?.[1];
  const single = matched !== undefined && ["GET", "PUT", "DELETE"].includes(method);
  if (!listing && !single) return null;
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  const { tenantId } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  if (listing && method === "POST") return create(request, env, caller);
  if (listing) return json((await tenant.call("listArbiters", { tenantId })).arbiters);
  const raw = decodeURIComponent(matched ?? "");
  const path = ArbiterPathSchema.safeParse({ arbiterId: raw });
  if (!path.success) return notFound(raw);
  const { arbiterId } = path.data;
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
