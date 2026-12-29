import { z } from "zod";
import { readStreamWithin } from "../../control-plane/src/read-stream.ts";
import { within } from "../../control-plane/src/within.ts";
import { type LinesEnv, storeTurnLines } from "./lines.ts";
import { problem } from "./problem.ts";
import { type SignedHost, type SignInEnv, signIn } from "./sign-in.ts";

export interface RequestsEnv extends SignInEnv, LinesEnv {
  RELEASES: R2Bucket;
}

type Answered = Promise<object | string>;

const BODY_BYTES = 4_000_000;
const TENANT_MS = 25_000;
const RELEASE_MS = 10_000;

const invalid = (detail: string): Response =>
  problem(422, {
    code: "InvalidRequest",
    title: "The control plane does not take this",
    detail,
    fix: "Update the supervisor when this comes back",
  });

const CurrentReleaseSchema = z.object({ releaseVersion: z.string().min(1) });

const releaseVersion = async (env: RequestsEnv): Promise<string> => {
  const reading = env.RELEASES.get("current.json").then((stored) => stored?.text());
  const stored = await within(RELEASE_MS, "the release bucket", reading);
  if (stored === undefined) throw new Error("the release bucket holds no current.json");
  return CurrentReleaseSchema.parse(JSON.parse(stored)).releaseVersion;
};

const report = async (env: RequestsEnv, { hostId, tenantId }: SignedHost, body: unknown): Answered => {
  const [taken, version] = await Promise.all([
    within(TENANT_MS, "the tenant", env.TENANT.getByName(tenantId).hostReported(hostId, body)),
    releaseVersion(env),
  ]);
  return taken.kind === "Refused" ? taken.detail : { ...(taken.standing as object), releaseVersion: version };
};

const store = async (env: RequestsEnv, host: SignedHost, body: unknown): Answered => {
  const lines = await storeTurnLines(env, host, body);
  if (lines !== null) return lines;
  const { hostId, tenantId, signedAt } = host;
  const sent = env.TENANT.getByName(tenantId).hostSent(hostId, signedAt, body);
  const taken = await within(TENANT_MS, "the tenant", sent);
  if (taken.kind === "Refused") return taken.detail;
  return taken.kind === "Taken" ? { type: "MessageStored" } : { type: "MessageStoredWithReply", reply: taken.reply };
};

const parsed = (text: string): { body: unknown } | null => {
  try {
    return { body: JSON.parse(text) };
  } catch {
    return null;
  }
};

export const REQUESTS = { heartbeat: report, messages: store };

export const answerHost = async (
  request: Request,
  env: RequestsEnv,
  hostId: string,
  answer: (typeof REQUESTS)[keyof typeof REQUESTS],
): Promise<Response> => {
  const declared = Number(request.headers.get("content-length"));
  const bytes = declared > BODY_BYTES ? null : await readStreamWithin(request.body ?? new Blob().stream(), BODY_BYTES);
  if (bytes === null) return invalid(`The body is over ${BODY_BYTES} bytes`);
  const text = new TextDecoder().decode(bytes);
  const signed = await signIn(env, request, hostId, text);
  if (!signed.ok) return signed.refusal;
  const read = parsed(text);
  if (read === null) return invalid("The body is not JSON");
  const answered = await answer(env, signed.host, read.body);
  return typeof answered === "string"
    ? invalid(answered)
    : Response.json(answered, { headers: { "cache-control": "no-store" } });
};
