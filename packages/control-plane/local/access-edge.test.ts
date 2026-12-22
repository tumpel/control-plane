import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { listenAccessEdge } from "./access-edge.ts";

test("the Access edge rejects request targets outside the Worker and makes no upstream request", async (t) => {
  let forwardedRequests = 0;
  const listen = async (): Promise<URL> => {
    const server = createServer((_incoming, outgoing) => {
      forwardedRequests += 1;
      outgoing.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  };
  const worker = await listen();
  const attacker = await listen();
  const edge = await listenAccessEdge(Promise.resolve(worker));
  t.after(() => edge.close());
  const { port } = new URL(edge.origin);
  for (const path of [`${attacker.origin}/steal`, `//${attacker.host}/steal`, attacker.host]) {
    const sent = request({
      hostname: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers: { "cf-access-client-id": edge.clientId, "cf-access-client-secret": edge.clientSecret },
      agent: false,
    });
    sent.end();
    const [answer] = await once(sent, "response");
    await text(answer);
    assert.equal(answer.statusCode, 400, path);
  }
  assert.equal(forwardedRequests, 0);
});
