import { createPrivateKey } from "node:crypto";
import { lookup } from "node:dns";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";

export const PROVIDER_HOST = "provider.scenario.test";

const TLS_KEY = createPrivateKey({
  key: Buffer.from(
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgsBUccnJVwjWY0cViFQ7PySH5i09e4CazmA0VAQZ59+ahRANCAARaxIFXy7Egc8zr0rB2c/hWulDSNemzvpMQfzfHJd4XYg+DsQ/Ezho4hJpFyVnaWPpenS9bV8Ucucs1X6zI/8DX",
    "base64",
  ),
  format: "der",
  type: "pkcs8",
}).export({ format: "pem", type: "pkcs8" });
export const PROVIDER_CERT = `-----BEGIN CERTIFICATE-----
MIIBhTCCASygAwIBAgIBATAKBggqhkjOPQQDAjAhMR8wHQYDVQQDDBZwcm92aWRl
ci5zY2VuYXJpby50ZXN0MB4XDTI2MDEwMTAwMDAwMFoXDTM2MDEwMTAwMDAwMFow
ITEfMB0GA1UEAwwWcHJvdmlkZXIuc2NlbmFyaW8udGVzdDBZMBMGByqGSM49AgEG
CCqGSM49AwEHA0IABFrEgVfLsSBzzOvSsHZz+Fa6UNI16bO+kxB/N8cl3hdiD4Ox
D8TOGjiEmkXJWdpY+l6dL1tXxRy5yzVfrMj/wNejVTBTMCEGA1UdEQQaMBiCFnBy
b3ZpZGVyLnNjZW5hcmlvLnRlc3QwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQU
o6KV/mhWBB+9hm+kGYZ/Xa3q8IcwCgYIKoZIzj0EAwIDRwAwRAIgRwI4jNp+rcpZ
1xTlkFzcmwARdXMl7g3QGBYTCOZ9b84CIHRq2kNGRSFiYLAoc/yKgU9YZ0aOdQXL
+RMrQQiY7jzg
-----END CERTIFICATE-----`;

export const providerLookup: LookupFunction = (hostname, options, callback) => {
  if (hostname !== PROVIDER_HOST && hostname.endsWith(".test")) {
    callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }), []);
  } else if (hostname !== PROVIDER_HOST) {
    lookup(hostname, options, callback);
  } else if (options.all === true) {
    callback(null, [{ address: "127.0.0.1", family: 4 }]);
  } else {
    callback(null, "127.0.0.1", 4);
  }
};

export type ProviderReply = { status: number; body: unknown };

export class ConnectorProvider {
  readonly tokenRequests: URLSearchParams[] = [];
  token = (): ProviderReply => ({
    status: 200,
    body: { access_token: "issued-access", refresh_token: "issued-refresh", expires_in: 3600 },
  });
  origin = "";
  private readonly server: Server;

  private constructor(server: Server) {
    this.server = server;
  }

  static async listen(): Promise<ConnectorProvider> {
    const provider = new ConnectorProvider(createServer({ key: TLS_KEY, cert: PROVIDER_CERT }));
    provider.server.on("request", (request, response) => {
      void provider.handle(request, response);
    });
    await new Promise<void>((resolve) => provider.server.listen(0, "127.0.0.1", resolve));
    provider.origin = `https://${PROVIDER_HOST}:${(provider.server.address() as AddressInfo).port}`;
    return provider;
  }

  get url(): string {
    return `${this.origin}/mcp`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  }

  private reply(request: IncomingMessage, body: string): ProviderReply {
    const route = `${request.method} ${request.url}`;
    if (route === "GET /.well-known/oauth-protected-resource/mcp") {
      return { status: 200, body: { resource: this.url, authorization_servers: [this.origin] } };
    }
    if (route === "GET /.well-known/oauth-authorization-server") {
      return {
        status: 200,
        body: {
          issuer: this.origin,
          authorization_endpoint: `${this.origin}/authorize`,
          token_endpoint: `${this.origin}/token`,
          registration_endpoint: `${this.origin}/register`,
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["read", "offline_access"],
        },
      };
    }
    if (route === "POST /register") return { status: 201, body: { client_id: "scenario-client" } };
    if (route === "POST /token") {
      this.tokenRequests.push(new URLSearchParams(body));
      return this.token();
    }
    return { status: 404, body: { error: `no route ${route}` } };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { status, body: answer } = this.reply(request, body);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(answer));
  }
}
