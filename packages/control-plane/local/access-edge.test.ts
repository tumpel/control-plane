import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { listenAccessEdge } from "./access-edge.ts";

test("the Access edge rejects request targets outside the Worker and makes no upstream request", async () => {
  let upstreamRequests = 0;
  const worker = createServer((_incoming, outgoing) => {
    upstreamRequests += 1;
    outgoing.end();
  });
  await new Promise<void>((resolve) => worker.listen(0, "127.0.0.1", resolve));
  const edge = await listenAccessEdge(
    Promise.resolve(new URL(`http://127.0.0.1:${(worker.address() as AddressInfo).port}`)),
  );
  const { port } = new URL(edge.origin);
  const statuses: Record<string, number | undefined> = {};
  for (const path of ["http://attacker.example/steal", "//attacker.example/steal", "attacker.example:80"]) {
    const sent = request({ hostname: "127.0.0.1", port, path, method: "GET", agent: false });
    sent.end();
    const [answer] = await once(sent, "response");
    await text(answer);
    statuses[path] = answer.statusCode;
  }
  edge.close();
  worker.close();
  assert.deepEqual(statuses, {
    "http://attacker.example/steal": 400,
    "//attacker.example/steal": 400,
    "attacker.example:80": 400,
  });
  assert.equal(upstreamRequests, 0);
});
