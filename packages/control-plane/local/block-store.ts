import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";

export type Bucket = {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
};

const refuse = (outgoing: ServerResponse, status: number, reason: string): void => {
  outgoing.writeHead(status, { "content-type": "text/plain" });
  outgoing.end(reason);
};

const answer = async (
  buckets: Record<string, Bucket>,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> => {
  const url = new URL(incoming.url ?? "/", "http://block-store");
  const [bucketName = "", ...segments] = url.pathname.slice(1).split("/").map(decodeURIComponent);
  const bucket = buckets[bucketName];
  if (bucket === undefined) return refuse(outgoing, 404, `the block store holds no bucket ${bucketName}`);
  const key = segments.join("/");
  if (url.searchParams.get("X-Tumpel-Method") !== incoming.method) {
    return refuse(outgoing, 403, `the URL of ${key} is presigned for another method than ${incoming.method}`);
  }
  if (Number(url.searchParams.get("X-Tumpel-Expires")) * 1000 < Date.now()) {
    return refuse(outgoing, 403, `the presigned URL of ${key} has expired`);
  }
  if (incoming.method === "GET") {
    const held = await bucket.get(key);
    if (held === null) return refuse(outgoing, 404, `the bucket ${bucketName} holds no ${key}`);
    outgoing.writeHead(200, { "content-type": "application/octet-stream" });
    outgoing.end(Buffer.from(await held.arrayBuffer()));
    return;
  }
  const body = await buffer(incoming);
  const length = url.searchParams.get("X-Tumpel-Length");
  if (length !== null && Number(length) !== body.byteLength) {
    return refuse(outgoing, 400, `${key} is presigned for ${length} bytes, not ${body.byteLength}`);
  }
  const checksum = url.searchParams.get("X-Tumpel-Checksum");
  if (checksum !== null && checksum !== createHash("sha256").update(body).digest("base64")) {
    return refuse(outgoing, 400, `the bytes of ${key} do not match the SHA-256 checksum it is presigned for`);
  }
  await bucket.put(key, body);
  outgoing.writeHead(200);
  outgoing.end();
};

export const listenBlockStore = async (buckets: Promise<Record<string, Bucket>>): Promise<string> => {
  const server = createServer((incoming, outgoing) => {
    buckets.then((ready) => answer(ready, incoming, outgoing));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
