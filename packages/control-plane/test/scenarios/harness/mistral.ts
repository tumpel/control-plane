import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type MistralReply = { status: number; body: unknown; location?: string; cut?: boolean };
export type MistralRequest = { method: string; path: string; body: unknown };

export const SIGN_IN_LIFETIME_MS = 600_000;
export const PROCESS_ID = "0b8c3e7a-5d1f-4a5e-9c2b-7f6e1d3a9b40";
export const EXCHANGE_TOKEN = "exchange-token-recorded-1";
export const MINTED_KEY = "mistral-minted-key-recorded-1";

const POLL_PATH = "/api/vibe/sign-in/poll/";

export const mistralExpiry = (epochMs: number): string => new Date(epochMs).toISOString().replace("Z", "715+00:00");

const answer = (response: ServerResponse, reply: MistralReply): void => {
  const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
  response.writeHead(reply.status, {
    "content-type": "application/json; charset=utf-8",
    ...(reply.location === undefined ? {} : { location: reply.location }),
    ...(reply.cut === true ? { "content-length": String(text.length + 64) } : {}),
  });
  if (reply.cut !== true) {
    response.end(text);
    return;
  }
  response.write(text, () => response.socket?.destroy());
};

const bodyOf = async (request: IncomingMessage): Promise<unknown> => {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body === "" ? null : JSON.parse(body);
};

export class MistralStub {
  readonly requests: MistralRequest[] = [];
  origin = "";
  start = (): MistralReply => ({
    status: 200,
    body: {
      process_id: PROCESS_ID,
      sign_in_url: `${this.origin}/codestral/cli/authenticate?process_id=${PROCESS_ID}&complete_token=complete-token-scenario-1`,
      poll_url: `${this.origin}${POLL_PATH}poll-token-scenario-1`,
      expires_at: mistralExpiry(Date.now() + SIGN_IN_LIFETIME_MS),
    },
  });
  poll = (): MistralReply | Promise<MistralReply> => ({ status: 200, body: { status: "pending" } });
  exchange = (): MistralReply => ({ status: 200, body: { api_key: MINTED_KEY } });
  private readonly server: Server;

  private constructor(server: Server) {
    this.server = server;
  }

  static async listen(): Promise<MistralStub> {
    const stub = new MistralStub(createServer());
    stub.server.on("request", (request, response) => {
      stub.handle(request, response).catch((error: unknown) => answer(response, { status: 500, body: String(error) }));
    });
    await new Promise<void>((resolve) => stub.server.listen(0, "127.0.0.1", resolve));
    stub.origin = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}`;
    return stub;
  }

  calls(kind: "start" | "poll" | "exchange"): MistralRequest[] {
    return this.requests.filter(({ method, path }) => {
      if (kind === "start") return method === "POST" && path === "/api/vibe/sign-in";
      if (kind === "poll") return method === "GET" && path.startsWith(POLL_PATH);
      return method === "POST" && path.endsWith("/exchange");
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "";
    const path = request.url ?? "";
    this.requests.push({ method, path, body: await bodyOf(request) });
    if (method === "POST" && path === "/api/vibe/sign-in") return answer(response, this.start());
    if (method === "GET" && path.startsWith(POLL_PATH)) return answer(response, await this.poll());
    if (method === "POST" && path === `/api/vibe/sign-in/${PROCESS_ID}/exchange`) {
      return answer(response, this.exchange());
    }
    answer(response, { status: 404, body: { detail: "Not Found" } });
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}
