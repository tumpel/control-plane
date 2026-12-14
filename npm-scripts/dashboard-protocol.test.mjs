import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { aliasMismatch, protocolBreaks } from "./dashboard-protocol.mjs";

const spec = (name) =>
  JSON.parse(readFileSync(new URL(`../node_modules/${name}/openapi.json`, import.meta.url), "utf8"));
const pinned = spec("dashboard-openapi");

test("the served protocol keeps every response the pinned dashboard reads", () => {
  assert.deepEqual(protocolBreaks(pinned, spec("@tumpel/openapi")), []);
});

test("a required field dropped from a response a pinned operation reads is a break", () => {
  const served = spec("@tumpel/openapi");
  const created = served.components.schemas.InvitationCreated;
  created.required = created.required.filter((field) => field !== "acceptUrl");
  assert.deepEqual(protocolBreaks(pinned, served), ["POST /v1/invitations 200: acceptUrl no longer required"]);
});

test("an operation that answers a new schema without a required field is a break while the old schema stays", () => {
  const served = spec("@tumpel/openapi");
  const { acceptUrl, ...properties } = served.components.schemas.InvitationCreated.properties;
  served.components.schemas.InvitationSent = {
    type: "object",
    required: ["invitation"],
    properties,
  };
  served.paths["/v1/invitations"].post.responses["200"].content["application/json"].schema = {
    $ref: "#/components/schemas/InvitationSent",
  };
  assert.deepEqual(protocolBreaks(pinned, served), ["POST /v1/invitations 200: acceptUrl no longer required"]);
});

test("a pinned operation the served protocol drops is a break", () => {
  const served = spec("@tumpel/openapi");
  delete served.paths["/v1/invitations"].post;
  assert.deepEqual(protocolBreaks(pinned, served), ["POST /v1/invitations: operation removed"]);
});

test("an alias that differs from the dashboard's manifest names both URLs", () => {
  const built = "https://github.com/tumpel/protocol/releases/download/v1.1.0-rc.1/tumpel-openapi-1.1.0-rc.1.tgz";
  const alias = "https://github.com/tumpel/protocol/releases/download/v1.0.0-rc.123/tumpel-openapi-1.0.0-rc.123.tgz";
  assert.equal(
    aliasMismatch({ version: "0.20.0", devDependencies: { "@tumpel/openapi": built } }, alias),
    `::error::Dashboard 0.20.0 was built on ${built}, but packages/dashboard-site pins dashboard-openapi to ${alias}. Set dashboard-openapi to ${built} and run npm install.`,
  );
});
