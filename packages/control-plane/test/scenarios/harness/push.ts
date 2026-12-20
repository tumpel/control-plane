import { createPrivateKey } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { PushNotificationSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { decryptPush } from "../../push.ts";

export const PUSH_KEY = createPrivateKey({
  key: Buffer.from(
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgdynz+5rG3bU73ruz1aaUJ6vq/n1jHnb/F3d9QVAsRgShRANCAARkSovDgMmdATixB8GZXnwenNV027ar2Q8AIj6KGhltjm5RIJCjRD/7UHY+63wGm9XwjtokTEGcOArKIbbwOyfG",
    "base64",
  ),
  format: "der",
  type: "pkcs8",
}).export({ format: "pem", type: "pkcs8" });
export const PUSH_CERT = `-----BEGIN CERTIFICATE-----
MIIBjzCCATSgAwIBAgIUfyIB1U7QagRkV1SL5Pxxb5ODdScwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTEyMDIyMTU0OVoXDTM2MTExNzIy
MTU0OVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEZEqLw4DJnQE4sQfBmV58HpzVdNu2q9kPACI+ihoZbY5uUSCQo0Q/+1B2
Put8BpvV8I7aJExBnDgKyiG28DsnxqNkMGIwHQYDVR0OBBYEFOJU6bpwvvS3BKmW
IteX+/LaS3rJMB8GA1UdIwQYMBaAFOJU6bpwvvS3BKmWIteX+/LaS3rJMA8GA1Ud
EwEB/wQFMAMBAf8wDwYDVR0RBAgwBocEfwAAATAKBggqhkjOPQQDAgNJADBGAiEA
icmobc7N6CfhV5Zoy5g7X1GcKv/IABtcO7f9330MS94CIQCmwmmPGX5nxtw6e7Yc
ZskS6IATrUKTfTeyDuTha9kNZQ==
-----END CERTIFICATE-----`;

type Browser = { pair: CryptoKeyPair; auth: string };
export type ReceivedPush = { name: string; notification: z.infer<typeof PushNotificationSchema> };
type Answer = (received: ReceivedPush) => number | Promise<number>;

export class PushService {
  readonly received: ReceivedPush[] = [];
  private readonly browsers = new Map<string, Browser>();
  private readonly faults: unknown[] = [];
  private readonly first = Promise.withResolvers<void>();
  private readonly server: Server;
  private readonly answer: Answer;

  private constructor(server: Server, answer: Answer) {
    this.server = server;
    this.answer = answer;
  }

  static async listen(answer: Answer = () => 201): Promise<PushService> {
    const server = createServer({ key: PUSH_KEY, cert: PUSH_CERT });
    const service = new PushService(server, answer);
    server.on("request", (request, response) => {
      void service.accept(
        request.method ?? "",
        request.url ?? "",
        request.headers["content-encoding"],
        request,
        response,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return service;
  }

  async device(name: string): Promise<{
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }> {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const auth = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
    this.browsers.set(name, { pair, auth });
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("the push service did not listen on TCP");
    return {
      endpoint: `https://127.0.0.1:${address.port}/${name}`,
      keys: {
        p256dh: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url"),
        auth,
      },
    };
  }

  firstPush(): Promise<void> {
    return this.first.promise;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
    if (this.faults.length > 0) throw this.faults[0];
  }

  private async accept(
    method: string,
    path: string,
    contentEncoding: string | string[] | undefined,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const name = decodeURIComponent(path.slice(1));
      const browser = this.browsers.get(name);
      if (method !== "POST" || browser === undefined || contentEncoding !== "aes128gcm") {
        response.writeHead(400);
        response.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const received = { name, notification: await decryptPush(Buffer.concat(chunks), browser.pair, browser.auth) };
      this.received.push(received);
      this.first.resolve();
      response.writeHead(await this.answer(received));
      response.end();
    } catch (error: unknown) {
      this.faults.push(error);
      response.destroy();
    }
  }
}
