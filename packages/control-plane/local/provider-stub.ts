import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { newId } from "../src/id.ts";

const SIGN_IN_SECONDS = 600;

const reply = (outgoing: ServerResponse, status: number, body: unknown): void => {
  outgoing.writeHead(status, { "content-type": "application/json" });
  outgoing.end(JSON.stringify(body));
};

const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

type SignIn = { challenge: string; exchangeToken: string | null };

export const listenProviderStub = async (): Promise<string> => {
  const codes = new Map<string, string>();
  const signIns = new Map<string, SignIn>();
  let origin = "";

  const answer = async (incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
    const url = new URL(incoming.url ?? "/", origin);
    const body = await text(incoming);
    const route = `${incoming.method} ${url.pathname}`;
    if (route === "GET /auth") {
      const code = newId();
      codes.set(code, url.searchParams.get("code_challenge") ?? "");
      const back = new URL(url.searchParams.get("callback_url") ?? "");
      back.searchParams.set("code", code);
      outgoing.writeHead(302, { location: back.href });
      outgoing.end();
      return;
    }
    if (route === "POST /api/v1/auth/keys") {
      const { code, code_verifier } = JSON.parse(body);
      if (codes.get(code) !== challengeOf(code_verifier)) return reply(outgoing, 403, { error: "unknown code" });
      codes.delete(code);
      return reply(outgoing, 200, { key: `sk-or-${newId()}` });
    }
    if (route === "POST /api/vibe/sign-in") {
      const processId = newId();
      signIns.set(processId, { challenge: JSON.parse(body).code_challenge, exchangeToken: null });
      return reply(outgoing, 200, {
        process_id: processId,
        sign_in_url: `${origin}/vibe/sign-in/${processId}`,
        poll_url: `${origin}/api/vibe/sign-in/${processId}`,
        expires_at: new Date(Date.now() + SIGN_IN_SECONDS * 1000).toISOString(),
      });
    }
    const [, page, processId = "", action] = /^\/(api\/)?vibe\/sign-in\/([^/]+)(\/exchange)?$/.exec(url.pathname) ?? [];
    const signIn = signIns.get(processId);
    if (signIn === undefined) return reply(outgoing, 404, { message: `the provider stub does not answer ${route}` });
    if (incoming.method === "GET" && page === undefined) {
      signIn.exchangeToken = newId();
      outgoing.writeHead(200, { "content-type": "text/plain" });
      outgoing.end("signed in");
      return;
    }
    if (incoming.method === "GET" && action === undefined) {
      if (signIn.exchangeToken === null) return reply(outgoing, 200, { status: "pending" });
      return reply(outgoing, 200, { status: "completed", exchange_token: signIn.exchangeToken });
    }
    const { exchange_token, code_verifier } = JSON.parse(body);
    if (exchange_token !== signIn.exchangeToken || challengeOf(code_verifier) !== signIn.challenge) {
      return reply(outgoing, 403, { error_code: 0 });
    }
    signIns.delete(processId);
    reply(outgoing, 200, { api_key: newId() });
  };

  const server = createServer((incoming, outgoing) => {
    answer(incoming, outgoing);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return origin;
};
