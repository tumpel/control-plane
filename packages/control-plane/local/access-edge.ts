import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type IncomingHttpHeaders, request } from "node:http";
import type { AddressInfo } from "node:net";
import { newId } from "../src/id.ts";

const AUDIENCE = "tumpel-local";
const KID = "local-edge";
const CERTS_PATH = "/cdn-cgi/access/certs";
const SIGN_IN_PATH = "/cdn-cgi/access/sign-in";
const COOKIE = "CF_Authorization";
const TOKEN_SECONDS = 600;

export type AccessEdge = {
  origin: string;
  audience: string;
  clientId: string;
  clientSecret: string;
  close: () => void;
};

export const listenAccessEdge = async (upstream: Promise<URL>): Promise<AccessEdge> => {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...keys.publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" };
  const clientId = newId();
  const clientSecret = newId();
  let origin = "";

  const assertion = (subject: { common_name: string } | { email: string }): string => {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "RS256", kid: KID, typ: "JWT" });
    const payload = encode({
      type: "app",
      iss: origin,
      aud: [AUDIENCE],
      sub: "",
      ...subject,
      iat: now,
      nbf: now,
      exp: now + TOKEN_SECONDS,
    });
    const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), keys.privateKey);
    return `${header}.${payload}.${signature.toString("base64url")}`;
  };

  const edgeHeaders = (incoming: IncomingHttpHeaders): IncomingHttpHeaders | null => {
    const {
      host: _host,
      "cf-access-client-id": id,
      "cf-access-client-secret": secret,
      "cf-access-jwt-assertion": _forged,
      ...forwarded
    } = incoming;
    const pinned = { ...forwarded, host: new URL(origin).host };
    const person = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(incoming.cookie ?? "")?.[1];
    if (id === undefined && secret === undefined && person !== undefined) {
      return { ...pinned, "cf-access-jwt-assertion": person };
    }
    if (id === undefined && secret === undefined) return pinned;
    if (id !== clientId || secret !== clientSecret) return null;
    return { ...pinned, "cf-access-jwt-assertion": assertion({ common_name: clientId }) };
  };

  const server = createServer((incoming, outgoing) => {
    if (incoming.method === "GET" && incoming.url === CERTS_PATH) {
      outgoing.writeHead(200, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    const path = incoming.url ?? "";
    if (incoming.method === "GET" && path.startsWith(`${SIGN_IN_PATH}?`)) {
      const email = new URLSearchParams(path.slice(SIGN_IN_PATH.length + 1)).get("email") ?? "";
      outgoing.writeHead(204, { "set-cookie": `${COOKIE}=${assertion({ email })}; Path=/; HttpOnly` });
      outgoing.end();
      return;
    }
    if (!path.startsWith("/") || path.startsWith("//")) {
      outgoing.writeHead(400, { "content-type": "text/plain" });
      outgoing.end(`the Access edge forwards only paths to the Worker, not ${path}`);
      return;
    }
    const headers = edgeHeaders(incoming.headers);
    if (headers === null) {
      outgoing.writeHead(403, { "content-type": "text/plain" });
      outgoing.end("the Access edge knows no service token with this client id and secret");
      return;
    }
    upstream.then((target) => {
      const forwarded = request(
        { hostname: target.hostname, port: target.port, path, method: incoming.method, headers },
        (answer) => {
          outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(outgoing);
        },
      );
      incoming.pipe(forwarded);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${address.port}`;
  return { origin, audience: AUDIENCE, clientId, clientSecret, close: () => server.close() };
};
