import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, ProblemCodeSchema } from "@tumpel/schemas";
import { protocolBreaks } from "./dashboard-protocol.mjs";

const spec = (schemaMap) => ({
  paths: {
    "/v1/prebuilds/{id}": {
      get: {
        responses: { 200: { content: { "application/json": { schema: { $ref: "#/components/schemas/Prebuild" } } } } },
      },
    },
  },
  components: { schemas: schemaMap },
});

const closedClient = (_key, value) => ProblemCodeSchema.safeParse(value);

test("a required response field the served protocol drops is a break", () => {
  const pinned = spec({
    Prebuild: { type: "object", required: ["id", "provider"], properties: { id: {}, provider: {} } },
  });
  const served = spec({ Prebuild: { type: "object", required: ["id"], properties: { id: {} } } });
  assert.deepEqual(protocolBreaks(pinned, served, decode), ["removed required Prebuild.provider"]);
});

test("a new enum value breaks a client that parses closed and passes one that decodes it as unrecognised", () => {
  const prebuild = {
    type: "object",
    required: ["code"],
    properties: { code: { $ref: "#/components/schemas/ProblemCode" } },
  };
  const pinned = spec({ Prebuild: prebuild, ProblemCode: { type: "string", enum: ["NotFound"] } });
  const served = spec({ Prebuild: prebuild, ProblemCode: { type: "string", enum: ["NotFound", "Teapot"] } });
  assert.deepEqual(protocolBreaks(pinned, served, closedClient), ["new ProblemCode.Teapot"]);
  assert.deepEqual(protocolBreaks(pinned, served, decode), []);
});

test("a change to a schema no response reaches is not a break", () => {
  const pinned = spec({
    Prebuild: { type: "object", required: ["id"], properties: { id: {} } },
    PrebuildStart: { type: "object", required: ["template"], properties: { template: {} } },
  });
  const served = spec({ Prebuild: { type: "object", required: ["id"], properties: { id: {} } } });
  assert.deepEqual(protocolBreaks(pinned, served, decode), []);
});
