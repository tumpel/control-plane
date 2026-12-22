import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { newId } from "../src/id.ts";

const APP = { id: 1, slug: "tumpel-local", clientId: "Iv1.tumpel-local", botId: 900 };
const USER = { id: 1001, login: "local-user", type: "User" };
const INSTALLATION = { id: 2001, account: USER, permissions: { metadata: "read", contents: "write" } };
const REPOSITORY = { name: "sandbox", owner: { login: USER.login }, default_branch: "main", private: false };

const reply = (outgoing: ServerResponse, status: number, body: unknown): void => {
  outgoing.writeHead(status, { "content-type": "application/json" });
  outgoing.end(JSON.stringify(body));
};

export const listenGitHubStub = async (): Promise<string> => {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const userToken = newId();
  const installationToken = newId();
  let origin = "";

  const signedByApp = (incoming: IncomingMessage): boolean => {
    const [header = "", payload = "", signature = ""] = (incoming.headers.authorization ?? "").slice(7).split(".");
    const signed = verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      keys.publicKey,
      Buffer.from(signature, "base64url"),
    );
    return signed && JSON.parse(Buffer.from(payload, "base64url").toString()).iss === APP.clientId;
  };
  const bearer = (incoming: IncomingMessage, token: string): boolean =>
    incoming.headers.authorization === `Bearer ${token}`;

  const answer = async (incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
    const route = `${incoming.method} ${new URL(incoming.url ?? "/", origin).pathname}`;
    if (/^POST \/app-manifests\/[^/]+\/conversions$/.test(route)) {
      return reply(outgoing, 201, {
        id: APP.id,
        slug: APP.slug,
        client_id: APP.clientId,
        client_secret: newId(),
        webhook_secret: newId(),
        pem,
        owner: { login: USER.login },
        html_url: `${origin}/apps/${APP.slug}`,
      });
    }
    if (route === `GET /users/${APP.slug}[bot]`) return reply(outgoing, 200, { id: APP.botId });
    if (route === "POST /login/oauth/access_token") return reply(outgoing, 200, { access_token: userToken });
    if (route === "GET /user" && incoming.headers.authorization?.startsWith("Bearer "))
      return reply(outgoing, 200, USER);
    if (route === "GET /user/installations" && bearer(incoming, userToken)) {
      return reply(outgoing, 200, { installations: [INSTALLATION] });
    }
    if (route === `GET /app/installations/${INSTALLATION.id}` && signedByApp(incoming)) {
      return reply(outgoing, 200, INSTALLATION);
    }
    if (route === `POST /app/installations/${INSTALLATION.id}/access_tokens` && signedByApp(incoming)) {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      return reply(outgoing, 201, {
        token: installationToken,
        expires_at: expiresAt,
        permissions: INSTALLATION.permissions,
      });
    }
    if (route === "GET /installation/repositories" && bearer(incoming, installationToken)) {
      const html_url = `https://github.com/${USER.login}/${REPOSITORY.name}`;
      return reply(outgoing, 200, { total_count: 1, repositories: [{ ...REPOSITORY, html_url }] });
    }
    reply(outgoing, 404, { message: `the GitHub stub does not answer ${route}` });
  };

  const server = createServer((incoming, outgoing) => {
    incoming.resume().once("end", () => answer(incoming, outgoing));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return origin;
};
