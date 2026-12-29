import { type EnrolEnv, enrolHost } from "../../control-plane/src/enrol-host.ts";
import { MAX_BODY_BYTES, withinBodyBound } from "../../control-plane/src/http.ts";
import { requestFailed } from "../../control-plane/src/problems.ts";
import { currentRelease } from "../../control-plane/src/releases.ts";

export interface UnsignedEnv extends EnrolEnv {
  RELEASES: R2Bucket;
}

export const enrol = async (request: Request, env: UnsignedEnv): Promise<Response> => {
  const bounded = await withinBodyBound(request, MAX_BODY_BYTES);
  return bounded instanceof Response ? bounded : enrolHost(bounded, env).catch(requestFailed);
};

export const release = (env: UnsignedEnv): Promise<Response> => currentRelease(env.RELEASES).catch(requestFailed);
