import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { signIn } from "@tumpel/control-plane-seed/client";

test("a persona file uploads to a presigned URL and reads back from the presigned URL its persona names", async () => {
  const device = await signIn("block storage test");
  const bytes = Buffer.from("# Notes\n".repeat(9000));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const upload = await device.POST("/v1/personas/file-uploads", { body: { digest, sizeBytes: bytes.byteLength } });
  assert.equal(upload.error, undefined);
  const put = await fetch(upload.data?.uploadUrl ?? "", { method: "PUT", body: bytes });
  assert.equal(put.status, 200);
  const secretSet = await device.POST("/v1/secret-sets", { body: { name: "block storage test", secrets: [] } });
  assert.equal(secretSet.error, undefined);
  const persona = await device.POST("/v1/personas", {
    body: {
      name: "block storage test",
      harness: "ClaudeCode",
      secretSetId: secretSet.data?.secretSetId ?? "",
      connectorIds: [],
      files: [
        {
          source: "Stored",
          path: ".claude/CLAUDE.md",
          mediaType: "text/markdown",
          digest,
          sizeBytes: bytes.byteLength,
        },
      ],
    },
  });
  assert.equal(persona.error, undefined);
  const [file] = persona.data?.files ?? [];
  if (file?.source !== "Stored") throw new Error(`the persona holds ${JSON.stringify(file)}, not a stored file`);
  const download = await fetch(file.downloadUrl);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
});
