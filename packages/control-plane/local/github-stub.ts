import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { newId } from "../src/id.ts";
import { LOCAL_NODE_VERSION } from "./release.ts";

const APP = { id: 1, slug: "tumpel-local", clientId: "Iv1.tumpel-local", botId: 900 };
const USER = { id: 1001, login: "local-user", type: "User" };
const INSTALLATION = { id: 2001, account: USER, permissions: { metadata: "read", contents: "write" } };
const REFUSING_INSTALLATION = 2003;
const INSTALLATIONS = [
  INSTALLATION,
  { ...INSTALLATION, id: 2002, account: { id: 1002, login: "Second-Org", type: "Organization" } },
  { ...INSTALLATION, id: REFUSING_INSTALLATION, account: { id: 1003, login: "Refusing-Org", type: "Organization" } },
];
const REPOSITORY = { name: "sandbox", owner: { login: USER.login }, default_branch: "main", private: false };
const REPOSITORY_ROUTE = `GET /repos/${USER.login}/${REPOSITORY.name}`;
const SAME_FILES_ROUTE = `GET /repos/${USER.login}/workshop`;
const DEVCONTAINER = JSON.stringify({
  onCreateCommand: "npm ci",
  customizations: { tumpel: { prebuild: { cacheKey: { files: ["package-lock.json"] } } } },
});
const sha = (of: string): string => createHash("sha1").update(of).digest("hex");
const BLOBS: Record<string, string> = {
  [sha(DEVCONTAINER)]: DEVCONTAINER,
  [sha(LOCAL_NODE_VERSION)]: LOCAL_NODE_VERSION,
};
const treeOf = (lockfile: string) => [
  { path: ".devcontainer/devcontainer.json", type: "blob", sha: sha(DEVCONTAINER) },
  { path: ".nvmrc", type: "blob", sha: sha(LOCAL_NODE_VERSION) },
  { path: "package-lock.json", type: "blob", sha: sha(lockfile) },
];

const reply = (outgoing: ServerResponse, status: number, body: unknown): void => {
  outgoing.writeHead(status, { "content-type": "application/json" });
  outgoing.end(JSON.stringify(body));
};

type GitHubStub = {
  origin: string;
  webhookSecret: string;
  push(lockfile: string): string;
  holdNextCommit(): { asked: Promise<void>; answer: () => void };
};

export const listenGitHubStub = async (): Promise<GitHubStub> => {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const userToken = newId();
  const installationTokens = new Set<string>();
  const webhookSecret = newId();
  let origin = "";
  let head = { commit: "commit", lockfile: "package-lock.json" };
  let onCommit = (): Promise<void> => Promise.resolve();

  const push = (lockfile: string): string => {
    head = { commit: `commit of ${lockfile}`, lockfile };
    return sha(head.commit);
  };
  const holdNextCommit = () => {
    const asked = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    onCommit = () => {
      onCommit = () => Promise.resolve();
      asked.resolve();
      return answered.promise;
    };
    return { asked: asked.promise, answer: () => answered.resolve() };
  };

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
  const byInstallation = (incoming: IncomingMessage): boolean =>
    [...installationTokens].some((token) => bearer(incoming, token));

  const answer = async (incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
    const asked = `${incoming.method} ${new URL(incoming.url ?? "/", origin).pathname}`;
    const route = asked.replace(SAME_FILES_ROUTE, REPOSITORY_ROUTE);
    if (/^POST \/app-manifests\/[^/]+\/conversions$/.test(route)) {
      return reply(outgoing, 201, {
        id: APP.id,
        slug: APP.slug,
        client_id: APP.clientId,
        client_secret: newId(),
        webhook_secret: webhookSecret,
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
      return reply(outgoing, 200, { installations: INSTALLATIONS });
    }
    const installation = INSTALLATIONS.find(({ id }) => route.includes(` /app/installations/${id}`));
    if (installation !== undefined && signedByApp(incoming)) {
      if (route === `GET /app/installations/${installation.id}`) return reply(outgoing, 200, installation);
      if (route === `POST /app/installations/${installation.id}/access_tokens`) {
        if (installation.id === REFUSING_INSTALLATION) return reply(outgoing, 503, { message: "GitHub mints nothing" });
        const token = `installation-${installation.id}-token-${installationTokens.size + 1}`;
        installationTokens.add(token);
        const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
        return reply(outgoing, 201, { token, expires_at: expiresAt, permissions: installation.permissions });
      }
    }
    if (route === "GET /installation/repositories" && byInstallation(incoming)) {
      const html_url = `https://github.com/${USER.login}/${REPOSITORY.name}`;
      return reply(outgoing, 200, { total_count: 1, repositories: [{ ...REPOSITORY, html_url }] });
    }
    if (route === `${REPOSITORY_ROUTE}/commits/${REPOSITORY.default_branch}` && byInstallation(incoming)) {
      const commit = { sha: sha(head.commit), commit: { tree: { sha: sha("tree") } } };
      await onCommit();
      return reply(outgoing, 200, commit);
    }
    if (route === `${REPOSITORY_ROUTE}/git/trees/${sha("tree")}` && byInstallation(incoming)) {
      return reply(outgoing, 200, { tree: treeOf(head.lockfile), truncated: false });
    }
    const blob = BLOBS[route.replace(`${REPOSITORY_ROUTE}/git/blobs/`, "")];
    if (blob !== undefined && byInstallation(incoming)) {
      return reply(outgoing, 200, { content: Buffer.from(blob).toString("base64"), encoding: "base64" });
    }
    reply(outgoing, 404, { message: `the GitHub stub does not answer ${route}` });
  };

  const server = createServer((incoming, outgoing) => {
    incoming.resume().once("end", () => answer(incoming, outgoing));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  server.on("connection", (socket) => socket.unref());
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, webhookSecret, push, holdNextCommit };
};
