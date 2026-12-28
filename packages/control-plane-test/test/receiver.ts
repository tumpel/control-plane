import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { after } from "node:test";
import { fromEnv } from "@tumpel/control-plane-seed/client";

export type Received = { path: string; headers: IncomingHttpHeaders; body: Buffer };

export const listenReceiver = async (statusFor: (received: Received) => number): Promise<string> => {
  const receiver = createServer(
    { cert: readFileSync(fromEnv("TUMPEL_RECEIVER_CERT")), key: readFileSync(fromEnv("TUMPEL_RECEIVER_KEY")) },
    async (incoming, outgoing) => {
      const body = await buffer(incoming);
      outgoing.writeHead(statusFor({ path: incoming.url ?? "", headers: incoming.headers, body })).end();
    },
  );
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  after(() => receiver.close());
  const { port } = receiver.address() as AddressInfo;
  return `https://127.0.0.1:${port}`;
};
