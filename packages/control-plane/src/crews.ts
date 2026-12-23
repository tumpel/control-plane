import {
  CrewCreateSchema,
  CrewListQuerySchema,
  CrewPageSchema,
  CrewPathSchema,
  CrewUpdateSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { json, noContent, parseBody, problem } from "./http.ts";
import type { Caller } from "./identity.ts";
import type { Env } from "./index.ts";
import { listQuery, pagedQuery } from "./paging.ts";
import { nameCall } from "./rate-limit.ts";
import { type TenantResult, tenantApi } from "./tenant-api.ts";

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;
type CrewBody = z.infer<typeof CrewCreateSchema>;

const CREWS_PATH = "/v1/crews";
const CREW_PATH = /^\/v1\/crews\/(?<crewId>[^/]+)$/d;

const notFound = (crewId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such crew",
    detail: `your tenant owns no crew ${crewId}`,
    fix: "List your crews and use one of their ids",
  });

const repeatedMember = ({ members }: CrewBody): string => {
  const repeated = members.find(
    (member, at) =>
      members.findIndex((other) => other.personaId === member.personaId && other.model === member.model) !== at,
  );
  if (repeated === undefined)
    throw new Error("crew members were refused as repeated, and no persona and model pair repeats");
  return repeated.model === undefined
    ? `persona ${repeated.personaId} without a model`
    : `persona ${repeated.personaId} on model ${repeated.model}`;
};

const answer = (
  written: TenantResult<"createCrew">["written"],
  body: CrewBody,
  operation: string,
  crewId: string,
): Response => {
  if (written.kind === "Written") return json(written.crew);
  if (written.kind === "NotFound") return notFound(crewId);
  if (written.kind === "PersonaNotFound") {
    return problem(404, {
      code: "NotFound",
      title: "No such persona",
      detail: `${operation} names persona ${written.personaId}, and your tenant owns no persona by that id`,
      fix: "List your personas and use one of their ids",
    });
  }
  if (written.kind === "ArbiterNotFound") {
    return problem(404, {
      code: "NotFound",
      title: "No such arbiter",
      detail: `${operation} names arbiter ${written.arbiterId}, and your tenant owns no arbiter by that id`,
      fix: "List your arbiters and use one of their ids, or send the picker as Foreman",
    });
  }
  if (written.constraint.startsWith("crew_members.")) {
    return problem(400, {
      code: "InvalidRequest",
      title: "Repeated crew member",
      detail: `${operation} lists ${repeatedMember(body)} more than once`,
      fix: "List each persona and model pair once",
    });
  }
  return problem(409, {
    code: "Conflict",
    title: "Name taken",
    detail: `the name ${body.name} is taken: your tenant already has a crew by that name`,
    fix: "Pick another name, or update the existing crew",
  });
};

export const handleCrews = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const crewMatch = CREW_PATH.exec(url.pathname);
  const routed =
    (url.pathname === CREWS_PATH && (request.method === "GET" || request.method === "POST")) ||
    (crewMatch !== null && ["GET", "PUT", "DELETE"].includes(request.method));
  if (!routed) return null;
  nameCall(env, request, crewMatch);
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  const { tenantId } = caller;
  const tenant = tenantApi(env.TENANT, tenantId);
  if (url.pathname === CREWS_PATH && request.method === "GET") {
    const query = listQuery(url, pagedQuery(CrewListQuerySchema, "CreatedDescending"), "crews.list");
    if (!query.ok) return query.response;
    const { crews, nextCursor } = await tenant.call("listCrews", { tenantId, ...query.value });
    return json(CrewPageSchema.parse({ items: crews, nextCursor }));
  }
  if (url.pathname === CREWS_PATH) {
    const body = await parseBody(request, CrewCreateSchema, "crews.create");
    if (!body.ok) return body.response;
    const { written } = await tenant.call("createCrew", { tenantId, crew: body.value, now: Date.now() });
    return answer(written, body.value, "crews.create", "");
  }
  const raw = decodeURIComponent(crewMatch?.[1] ?? "");
  const path = CrewPathSchema.safeParse({ crewId: raw });
  if (!path.success) return notFound(raw);
  const { crewId } = path.data;
  if (request.method === "GET") {
    const { crew } = await tenant.call("getCrew", { tenantId, crewId });
    return crew === null ? notFound(crewId) : json(crew);
  }
  if (request.method === "DELETE") {
    const { deleted } = await tenant.call("deleteCrew", { tenantId, crewId });
    return deleted ? noContent() : notFound(crewId);
  }
  const body = await parseBody(request, CrewUpdateSchema, "crews.update");
  if (!body.ok) return body.response;
  const { written } = await tenant.call("updateCrew", { tenantId, crewId, crew: body.value, now: Date.now() });
  return answer(written, body.value, "crews.update", crewId);
};
