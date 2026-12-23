import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { callOf } from "./calls.ts";

test("every path of the published API is named without its ids", () => {
  const document = readFileSync(fileURLToPath(import.meta.resolve("@tumpel/openapi/openapi.json")), "utf8");
  const { paths } = JSON.parse(document) as { paths: Record<string, object> };
  const named = Object.keys(paths).map((path) => callOf("POST", path.replace(/\{\w+\}/g, "Quiet%20River")));
  assert.deepEqual(
    named,
    Object.keys(paths).map((path) => `POST ${path}`),
  );
});
