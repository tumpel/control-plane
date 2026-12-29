import assert from "node:assert/strict";
import { test } from "node:test";
import { textWithin } from "../src/text-within.ts";

test("a body over the limit is refused unread, and one without a length as soon as it passes the limit", async () => {
  const euro = new TextEncoder().encode("€");
  const readOf = async (chunks: number, headers: Record<string, string> = {}) => {
    let read = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          if (read === chunks) return controller.close();
          controller.enqueue(euro.slice(read % 3, (read % 3) + 1));
          read += 1;
        },
      },
      { highWaterMark: 0 },
    );
    const sent: RequestInit & { duplex: "half" } = { method: "POST", headers, body, duplex: "half" };
    return { text: await textWithin(6, new Request("http://localhost", sent)), read };
  };
  assert.deepEqual(await readOf(9, { "content-length": "9" }), { text: null, read: 0 });
  assert.deepEqual(await readOf(9), { text: null, read: 7 });
  assert.deepEqual(await readOf(6), { text: "€€", read: 6 });
});
