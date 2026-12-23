import { MistralSignInStartSchema } from "@tumpel/schemas";
import { json, parseBody, problem } from "./http";
import type { Caller } from "./identity";
import type { Env } from "./index";
import { ownerRequired } from "./members";
import { nameCall } from "./rate-limit.ts";
import { tenantApi } from "./tenant-api.ts";

type Authenticate = (request: Request, env: Env) => Promise<Caller | Response>;

const SIGN_IN_PATH = "/v1/mistral-connection/sign-in";
const SIGN_IN_READ_PATH = /^\/v1\/mistral-connection\/sign-ins\/(?<mistralSignInId>[^/]+)$/d;

const signIn = async (request: Request, env: Env, caller: Caller): Promise<Response> => {
  const refused = ownerRequired(caller, "mistralConnections.signIn");
  if (refused) return refused;
  const body = await parseBody(request, MistralSignInStartSchema, "mistralConnections.signIn");
  if (!body.ok) return body.response;
  const { secretSetId } = body.value;
  const { started } = await tenantApi(env.TENANT, caller.tenantId).call("startMistralSignIn", {
    tenantId: caller.tenantId,
    principalId: caller.principalId,
    input: { secretSetId },
    now: Date.now(),
  });
  if (started.kind === "Started") return json(started.signIn);
  if (started.kind === "MistralUnavailable") {
    return problem(502, {
      code: "MistralUnavailable",
      title: "Mistral did not start a sign-in",
      detail:
        "Mistral failed, did not answer within 15 seconds, or answered without a valid sign-in, so nothing was stored",
      fix: "Try again later",
    });
  }
  if (started.kind === "NoSecretSet") {
    return problem(404, {
      code: "NotFound",
      title: "No such secret set",
      detail: `your tenant holds no secret set ${secretSetId}`,
      fix: "List your secret sets and pass the secretSetId of one",
    });
  }
  return problem(409, {
    code: "Conflict",
    title: "Secret set holds another Mistral credential",
    detail: `secret set ${secretSetId} holds the Mistral credential ${started.name}, and a set holds one credential per provider`,
    fix: `Remove member ${started.name} from the secret set, then sign in to Mistral again`,
  });
};

const readSignIn = async (env: Env, caller: Caller, mistralSignInId: string): Promise<Response> => {
  const { read } = await tenantApi(env.TENANT, caller.tenantId).call("getMistralSignIn", {
    tenantId: caller.tenantId,
    principalId: caller.principalId,
    mistralSignInId,
    now: Date.now(),
  });
  if (read.kind === "Found") return json(read.signIn);
  return problem(404, {
    code: "NotFound",
    title: "No such Mistral sign-in",
    detail: `you started no Mistral sign-in ${mistralSignInId} in this tenant`,
    fix: "Start a Mistral sign-in for a secret set and use the id it answers",
  });
};

export const handleMistralSignIns = async (
  request: Request,
  url: URL,
  env: Env,
  authenticate: Authenticate,
): Promise<Response | null> => {
  const starting = request.method === "POST" && url.pathname === SIGN_IN_PATH;
  const matched = request.method === "GET" ? SIGN_IN_READ_PATH.exec(url.pathname) : null;
  const reading = matched?.[1];
  if (!starting && reading === undefined) return null;
  nameCall(env, request, matched);
  const caller = await authenticate(request, env);
  if (caller instanceof Response) return caller;
  if (reading !== undefined) return readSignIn(env, caller, decodeURIComponent(reading));
  return signIn(request, env, caller);
};
