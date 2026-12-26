import {
  acceptPage,
  invitationExpiredPage,
  invitationNotFoundPage,
  invitationOtherEmailPage,
  signInAgainPage,
} from "@tumpel/pages";
import {
  InvitationAcceptSchema,
  InvitationCreatedSchema,
  InvitationCreateSchema,
  InvitationListQuerySchema,
  InvitationPageSchema,
  InvitationPathSchema,
  InvitationSchema,
  MemberPathSchema,
  PrincipalListQuerySchema,
  PrincipalPageSchema,
  PrincipalRoleSchema,
  PrincipalSchema,
  WhoamiSchema,
} from "@tumpel/schemas";
import { and, eq, exists, gt, ne, notExists, or } from "drizzle-orm";
import type { z } from "zod";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { invitations, memberships, principals, tenants } from "./db/central-schema.ts";
import { centralDb } from "./db/client.ts";
import { boundValue, singleRow } from "./db/values.ts";
import type { PersonCheck } from "./github-handlers.ts";
import { json, parseBody, problem } from "./http";
import { newId } from "./id.ts";
import { type Caller, membershipRole, personCaller, type Role, type Whoami, whoamiOf } from "./identity";
import type { Env } from "./index";
import { htmlPage, INVITATION_ACCEPT_PATH } from "./pages";
import { listedPage, listQuery, orderedBy, pagedQuery, textMatches } from "./paging.ts";
import { nameCall, nameOpenCall } from "./rate-limit.ts";

type Principal = z.infer<typeof PrincipalSchema>;
type Invitation = z.infer<typeof InvitationSchema>;

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;
type SignedInPerson = (request: Request, env: Env) => Promise<PersonCheck>;
type SameOrigin = (request: Request, url: URL) => Response | null;

export const INVITATION_TTL_MS = 604_800_000;
export const ACCEPT_PAGE_PATH = "/invitations/accept";
const MEMBERS_PATH = "/v1/members";
const INVITATIONS_PATH = "/v1/invitations";
const MEMBER_PATH = /^\/v1\/members\/(?<principalId>[^/]+)$/d;
const INVITATION_PATH = /^\/v1\/invitations\/(?<invitationId>[^/]+)$/d;

const noContent = (): Response => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

export const ownerRequired = (caller: Caller, operation: string): Response | null =>
  caller.role === "Owner"
    ? null
    : problem(403, {
        code: "OwnerRequired",
        title: "Owner only",
        detail: `${operation} is for an Owner of the tenant, and you are a ${caller.role} of it`,
        fix: "Ask an Owner of the tenant to do it",
      });

export const isOperator = (caller: Caller, operatorTenantId: string | undefined): boolean =>
  caller.origin.kind === "Person" && caller.role === "Owner" && caller.tenantId === operatorTenantId;

export const operatorRequired = (
  caller: Caller,
  operatorTenantId: string | undefined,
  operation: string,
): Response | null => {
  if (isOperator(caller, operatorTenantId)) return null;
  const operator =
    operatorTenantId === undefined
      ? "this deployment names no operator, because its config value OPERATOR_TENANT_ID is unset"
      : "you are not one: an operator is an Owner of the tenant that runs this deployment, signed in to that tenant";
  return problem(403, {
    code: "OperatorRequired",
    title: "Operator only",
    detail: `${operation} is for an operator of this deployment, and ${operator}`,
    fix:
      operatorTenantId === undefined
        ? "Set OPERATOR_TENANT_ID to the id of the tenant that runs this deployment, and deploy"
        : "Ask an operator of this deployment to do it",
  });
};

export const listMembers = async (db: D1Database, tenantId: string): Promise<Principal[]> => {
  const rows = await centralDb(db)
    .select({
      tenantId: memberships.tenantId,
      principalId: memberships.principalId,
      email: principals.email,
      role: memberships.role,
      createdAt: principals.createdAt,
      updatedAt: principals.updatedAt,
    })
    .from(memberships)
    .innerJoin(principals, eq(principals.principalId, memberships.principalId))
    .where(eq(memberships.tenantId, tenantId))
    .orderBy(memberships.createdAt, memberships.principalId);
  return PrincipalSchema.array().parse(rows);
};

export type Removal = "Removed" | "NotFound" | "LastOwner";

export const removeMember = async (binding: D1Database, tenantId: string, principalId: string): Promise<Removal> => {
  const db = centralDb(binding);
  const anotherOwner = db
    .select({ principalId: memberships.principalId })
    .from(memberships)
    .where(
      and(eq(memberships.tenantId, tenantId), eq(memberships.role, "Owner"), ne(memberships.principalId, principalId)),
    );
  const removed = await db
    .delete(memberships)
    .where(
      and(
        eq(memberships.tenantId, tenantId),
        eq(memberships.principalId, principalId),
        or(ne(memberships.role, "Owner"), exists(anotherOwner)),
      ),
    )
    .returning({ principalId: memberships.principalId });
  if (removed.length === 1) return "Removed";
  const kept = await membershipRole(db, tenantId, principalId);
  return kept === undefined ? "NotFound" : "LastOwner";
};

const invitationFields = {
  invitationId: invitations.invitationId,
  tenantId: invitations.tenantId,
  principalId: invitations.principalId,
  email: invitations.email,
  role: invitations.role,
  createdAt: invitations.createdAt,
  expiresAt: invitations.expiresAt,
};

type InvitationRow = Omit<typeof invitations.$inferSelect, "tokenSha256">;

const toInvitation = (row: InvitationRow): Invitation =>
  InvitationSchema.parse({ ...row, expiresAt: new Date(row.expiresAt).toISOString() });

export const listInvitations = async (db: D1Database, tenantId: string, now: number): Promise<Invitation[]> => {
  const rows = await centralDb(db)
    .select(invitationFields)
    .from(invitations)
    .where(and(eq(invitations.tenantId, tenantId), gt(invitations.expiresAt, now)))
    .orderBy(invitations.createdAt, invitations.invitationId);
  return rows.map(toInvitation);
};

export type Invited = { ok: true; invitation: Invitation; token: string } | { ok: false; member: string };

export const createInvitation = async (
  binding: D1Database,
  caller: Caller,
  email: string,
  role: Role,
  now: number,
): Promise<Invited> => {
  const db = centralDb(binding);
  const invited = email.toLowerCase();
  const token = randomToken();
  const alreadyMember = db
    .select({ principalId: memberships.principalId })
    .from(memberships)
    .innerJoin(principals, eq(principals.principalId, memberships.principalId))
    .where(and(eq(memberships.tenantId, caller.tenantId), eq(principals.email, invited)));
  const [row] = await db
    .insert(invitations)
    .select(
      db
        .select({
          invitationId: boundValue("invitationId", newId()),
          tokenSha256: boundValue("tokenSha256", await sha256Hex(token)),
          tenantId: boundValue("tenantId", caller.tenantId),
          principalId: boundValue("principalId", caller.principalId),
          email: boundValue("email", invited),
          role: boundValue("role", role),
          createdAt: boundValue("createdAt", now),
          expiresAt: boundValue("expiresAt", now + INVITATION_TTL_MS),
        })
        .from(singleRow)
        .where(notExists(alreadyMember)),
    )
    .returning(invitationFields);
  if (row === undefined) return { ok: false, member: invited };
  return { ok: true, invitation: toInvitation(row), token };
};

export const revokeInvitation = async (db: D1Database, tenantId: string, invitationId: string): Promise<boolean> => {
  const revoked = await centralDb(db)
    .delete(invitations)
    .where(and(eq(invitations.tenantId, tenantId), eq(invitations.invitationId, invitationId)))
    .returning({ invitationId: invitations.invitationId });
  return revoked.length === 1;
};

export type Acceptance =
  | { kind: "Accepted"; whoami: Whoami }
  | { kind: "Unknown" }
  | { kind: "Expired" }
  | { kind: "OtherEmail"; email: string };

export type Preview = { kind: "Open"; tenantName: string; role: Role } | Exclude<Acceptance, { kind: "Accepted" }>;

const judge = (row: { email: string; expiresAt: number } | undefined, email: string, now: number) => {
  if (row === undefined) return { kind: "Unknown" } as const;
  if (row.expiresAt <= now) return { kind: "Expired" } as const;
  if (row.email !== email) return { kind: "OtherEmail", email: row.email } as const;
  return null;
};

const tokenHashOf = async (token: string): Promise<string | null> =>
  TOKEN_PATTERN.test(token) ? sha256Hex(token) : null;

export const previewInvitation = async (
  db: D1Database,
  token: string,
  email: string,
  now: number,
): Promise<Preview> => {
  const tokenHash = await tokenHashOf(token);
  if (tokenHash === null) return { kind: "Unknown" };
  const row = await centralDb(db)
    .select({ email: invitations.email, expiresAt: invitations.expiresAt, role: invitations.role, name: tenants.name })
    .from(invitations)
    .innerJoin(tenants, eq(tenants.tenantId, invitations.tenantId))
    .where(eq(invitations.tokenSha256, tokenHash))
    .get();
  if (row === undefined) return { kind: "Unknown" };
  return judge(row, email, now) ?? { kind: "Open", tenantName: row.name, role: PrincipalRoleSchema.parse(row.role) };
};

export const acceptInvitation = async (
  binding: D1Database,
  token: string,
  email: string,
  now: number,
): Promise<Acceptance> => {
  const tokenHash = await tokenHashOf(token);
  if (tokenHash === null) return { kind: "Unknown" };
  const db = centralDb(binding);
  const byHash = eq(invitations.tokenSha256, tokenHash);
  const open = and(byHash, eq(invitations.email, email), gt(invitations.expiresAt, now));
  const [, , [invitation]] = await db.batch([
    db
      .insert(principals)
      .select(
        db
          .select({
            principalId: boundValue("principalId", newId()),
            email: invitations.email,
            createdAt: boundValue("createdAt", now),
            updatedAt: boundValue("updatedAt", now),
          })
          .from(invitations)
          .where(open),
      )
      .onConflictDoNothing({ target: principals.email }),
    db
      .insert(memberships)
      .select(
        db
          .select({
            tenantId: invitations.tenantId,
            principalId: principals.principalId,
            role: invitations.role,
            createdAt: boundValue("createdAt", now),
          })
          .from(invitations)
          .innerJoin(principals, eq(principals.email, invitations.email))
          .where(open),
      )
      .onConflictDoNothing(),
    db
      .delete(invitations)
      .where(open)
      .returning({ invitationId: invitations.invitationId, tenantId: invitations.tenantId }),
  ]);
  if (invitation !== undefined) {
    const { tenantId } = invitation;
    const principal = await db
      .select({ principalId: principals.principalId, role: memberships.role })
      .from(principals)
      .innerJoin(memberships, eq(memberships.principalId, principals.principalId))
      .where(and(eq(principals.email, email), eq(memberships.tenantId, tenantId)))
      .get();
    if (principal === undefined)
      throw new Error(`accepting invitation ${invitation.invitationId} left ${email} no membership`);
    return {
      kind: "Accepted",
      whoami: await whoamiOf(
        binding,
        personCaller(tenantId, principal.principalId, PrincipalRoleSchema.parse(principal.role)),
      ),
    };
  }
  const row = await db
    .select({ invitationId: invitations.invitationId, email: invitations.email, expiresAt: invitations.expiresAt })
    .from(invitations)
    .where(byHash)
    .get();
  const refused = judge(row, email, now);
  if (refused === null) throw new Error(`invitation ${row?.invitationId} is open and was not spent`);
  return refused;
};

const acceptRefusal = (refused: Exclude<Acceptance, { kind: "Accepted" }>): Response => {
  if (refused.kind === "Expired") {
    return problem(410, {
      code: "InvitationExpired",
      title: "Invitation expired",
      detail: "this invitation passed its expiry before it was accepted",
      fix: "Ask an Owner of the tenant for a new invitation",
    });
  }
  if (refused.kind === "OtherEmail") {
    return problem(403, {
      code: "Forbidden",
      title: "Invitation for another email",
      detail: `this invitation is for ${refused.email}, and you are signed in as someone else`,
      fix: `Sign in to Cloudflare Access as ${refused.email}, or ask an Owner to invite the email you sign in with`,
    });
  }
  return problem(404, {
    code: "NotFound",
    title: "No such invitation",
    detail: "this invitation is unknown, revoked or already accepted",
    fix: "Ask an Owner of the tenant for a new invitation",
  });
};

const memberNotFound = (principalId: string): Response =>
  problem(404, {
    code: "NotFound",
    title: "No such member",
    detail: `principal ${principalId} is no member of your tenant`,
    fix: "List the members and remove one of their principalIds",
  });

const handleRemove = async (env: Env, caller: Caller, raw: string): Promise<Response> => {
  const refused = ownerRequired(caller, "members.remove");
  if (refused) return refused;
  const path = MemberPathSchema.safeParse({ principalId: raw });
  if (!path.success) return memberNotFound(raw);
  const removal = await removeMember(env.DB, caller.tenantId, path.data.principalId);
  if (removal === "Removed") return noContent();
  if (removal === "NotFound") return memberNotFound(raw);
  return problem(409, {
    code: "LastOwner",
    title: "Last Owner",
    detail: `principal ${raw} is the last Owner of the tenant`,
    fix: "Invite another Owner and let them accept first, then remove this one",
  });
};

const handleCreate = async (request: Request, url: URL, env: Env, caller: Caller): Promise<Response> => {
  const refused = ownerRequired(caller, "invitations.create");
  if (refused) return refused;
  const body = await parseBody(request, InvitationCreateSchema, "invitations.create");
  if (!body.ok) return body.response;
  const created = await createInvitation(env.DB, caller, body.value.email, body.value.role, Date.now());
  if (!created.ok) {
    return problem(409, {
      code: "Conflict",
      title: "Already a member",
      detail: `${created.member} is already a member of your tenant`,
      fix: "List the members; invite an email that is not one of them",
    });
  }
  return json(
    InvitationCreatedSchema.parse({
      invitation: created.invitation,
      acceptUrl: `${url.origin}${ACCEPT_PAGE_PATH}?token=${encodeURIComponent(created.token)}`,
    }),
  );
};

const handleRevoke = async (env: Env, caller: Caller, raw: string): Promise<Response> => {
  const refused = ownerRequired(caller, "invitations.revoke");
  if (refused) return refused;
  const path = InvitationPathSchema.safeParse({ invitationId: raw });
  if (path.success && (await revokeInvitation(env.DB, caller.tenantId, path.data.invitationId))) return noContent();
  return problem(404, {
    code: "NotFound",
    title: "No such invitation",
    detail: `your tenant has no open invitation ${raw}`,
    fix: "List the open invitations and revoke one of their ids",
  });
};

const handleAccept = async (
  request: Request,
  url: URL,
  env: Env,
  signedIn: SignedInPerson,
  sameOrigin: SameOrigin,
  signedOutAnswer: (reason: string) => Response,
): Promise<Response> => {
  const person = await signedIn(request, env);
  if (!person.ok) return signedOutAnswer(person.reason);
  const crossOrigin = sameOrigin(request, url);
  if (crossOrigin) return crossOrigin;
  const body = await parseBody(request, InvitationAcceptSchema, "invitations.accept");
  if (!body.ok) return body.response;
  const accepted = await acceptInvitation(env.DB, body.value.token, person.email, Date.now());
  return accepted.kind === "Accepted" ? json(WhoamiSchema.parse(accepted.whoami)) : acceptRefusal(accepted);
};

const handleAcceptPage = async (url: URL, env: Env, person: PersonCheck): Promise<Response> => {
  if (!person.ok) return htmlPage(env, url, 401, (links) => signInAgainPage(links, person.reason, url.href));
  const { email } = person;
  const token = url.searchParams.get("token") ?? "";
  const preview = await previewInvitation(env.DB, token, email, Date.now());
  if (preview.kind === "Open") {
    return htmlPage(env, url, 200, (links) =>
      acceptPage(links, {
        email,
        tenantName: preview.tenantName,
        role: preview.role,
        token,
        next: links.dashboard,
      }),
    );
  }
  if (preview.kind === "Expired") return htmlPage(env, url, 410, (links) => invitationExpiredPage(links, email));
  if (preview.kind === "OtherEmail") {
    return htmlPage(env, url, 403, (links) => invitationOtherEmailPage(links, email, preview.email));
  }
  return htmlPage(env, url, 404, (links) => invitationNotFoundPage(links, email));
};

export interface MemberRouting {
  authenticate: Authenticate;
  signedIn: SignedInPerson;
  sameOrigin: SameOrigin;
  signedOut: (url: URL, reason: string) => Response;
}

export const handleMembers = async (
  request: Request,
  url: URL,
  env: Env,
  routing: MemberRouting,
): Promise<Response | null> => {
  const { pathname } = url;
  const method = request.method;
  if (method === "GET" && pathname === ACCEPT_PAGE_PATH) {
    await nameOpenCall(env, request);
    return handleAcceptPage(url, env, await routing.signedIn(request, env));
  }
  if (method === "POST" && pathname === INVITATION_ACCEPT_PATH) {
    await nameOpenCall(env, request);
    return handleAccept(request, url, env, routing.signedIn, routing.sameOrigin, (reason) =>
      routing.signedOut(url, reason),
    );
  }
  const member = MEMBER_PATH.exec(pathname);
  const memberId = member?.[1];
  const invitation = INVITATION_PATH.exec(pathname);
  const invitationId = invitation?.[1];
  const known =
    (pathname === MEMBERS_PATH && method === "GET") ||
    (pathname === INVITATIONS_PATH && (method === "GET" || method === "POST")) ||
    (memberId !== undefined && method === "DELETE") ||
    (invitationId !== undefined && method === "DELETE");
  if (!known) return null;
  nameCall(env, request, member ?? invitation);
  const caller = await routing.authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (pathname === MEMBERS_PATH) return handleListMembers(url, env, caller);
  if (memberId !== undefined) return handleRemove(env, caller, decodeURIComponent(memberId));
  if (invitationId !== undefined) return handleRevoke(env, caller, decodeURIComponent(invitationId));
  if (method === "POST") return handleCreate(request, url, env, caller);
  return handleListInvitations(url, env, caller);
};

const handleListMembers = async (url: URL, env: Env, caller: Caller): Promise<Response> => {
  const query = listQuery(url, pagedQuery(PrincipalListQuerySchema, "CreatedDescending"), "members.list");
  if (!query.ok) return query.response;
  const { search, role } = query.value;
  const members = (await listMembers(env.DB, caller.tenantId)).filter(
    (member) => (role === undefined || member.role === role) && textMatches(search, member.email),
  );
  const page = listedPage(members, query.value, "CreatedDescending", (member, order) => ({
    id: member.principalId,
    key: member[orderedBy(order, { Created: "createdAt", Updated: "updatedAt", Email: "email", Role: "role" })],
  }));
  return json(PrincipalPageSchema.parse(page));
};

const handleListInvitations = async (url: URL, env: Env, caller: Caller): Promise<Response> => {
  const query = listQuery(url, pagedQuery(InvitationListQuerySchema, "CreatedDescending"), "invitations.list");
  if (!query.ok) return query.response;
  const { search, role } = query.value;
  const invitations = (await listInvitations(env.DB, caller.tenantId, Date.now())).filter(
    (invitation) => (role === undefined || invitation.role === role) && textMatches(search, invitation.email),
  );
  const page = listedPage(invitations, query.value, "CreatedDescending", (invitation, order) => ({
    id: invitation.invitationId,
    key: order.startsWith("Expires")
      ? Date.parse(invitation.expiresAt)
      : invitation[orderedBy(order, { Created: "createdAt", Email: "email", Role: "role" })],
  }));
  return json(InvitationPageSchema.parse(page));
};
