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
  assert.deepEqual(protocolBreaks(pinned, served), ["POST /v1/invitations 200: acceptUrl removed"]);
});

test("a response that becomes a union is a break only when one of its members drops what the pinned schema reads", () => {
  const served = spec("@tumpel/openapi");
  const created = served.components.schemas.InvitationCreated;
  const { acceptUrl, ...legacy } = created.properties;
  served.components.schemas.InvitationCreatedNext = {
    ...created,
    properties: { ...created.properties, sentAt: { type: "string" } },
  };
  served.components.schemas.InvitationCreatedLegacy = {
    type: "object",
    required: created.required.filter((field) => field !== "acceptUrl"),
    properties: legacy,
  };
  const answer = (members) => {
    served.paths["/v1/invitations"].post.responses["200"].content["application/json"].schema = {
      anyOf: members.map((name) => ({ $ref: `#/components/schemas/${name}` })),
    };
    return protocolBreaks(pinned, served);
  };
  assert.deepEqual(answer(["InvitationCreatedNext", "InvitationCreated"]), []);
  assert.deepEqual(answer(["InvitationCreatedNext", "InvitationCreatedLegacy"]), [
    "POST /v1/invitations 200: acceptUrl removed",
  ]);
});

test("a pinned operation the served protocol drops is a break", () => {
  const served = spec("@tumpel/openapi");
  delete served.paths["/v1/invitations"].post;
  assert.deepEqual(protocolBreaks(pinned, served), ["POST /v1/invitations: operation removed"]);
});

test("a session response that switches to a schema without the state discriminator is a break", () => {
  const served = spec("@tumpel/openapi");
  served.paths["/v1/sessions/{sessionId}"].get.responses["200"].content["application/json"].schema = {
    $ref: "#/components/schemas/SessionBase",
  };
  assert.deepEqual(protocolBreaks(pinned, served), [
    "GET /v1/sessions/{sessionId} 200: the body lost its discriminator state",
  ]);
});

test("a success response or its JSON body the served protocol drops is a break", () => {
  const noContent = spec("@tumpel/openapi");
  const responses = noContent.paths["/v1/invitations"].post.responses;
  responses["204"] = { description: "The invitation was sent." };
  delete responses["200"];
  assert.deepEqual(protocolBreaks(pinned, noContent), ["POST /v1/invitations 200: response removed"]);

  const noBody = spec("@tumpel/openapi");
  delete noBody.paths["/v1/invitations"].post.responses["200"].content;
  assert.deepEqual(protocolBreaks(pinned, noBody), ["POST /v1/invitations 200: application/json body removed"]);
});

test("a map whose values change type is a break", () => {
  const served = spec("@tumpel/openapi");
  served.components.schemas.PrebuildPreview.properties.containerEnv.additionalProperties = { type: "integer" };
  assert.deepEqual(protocolBreaks(pinned, served), [
    "POST /v1/prebuilds/preview 200: containerEnv.* changed type from string to integer",
  ]);
});

test("an optional field the served protocol removes is a break on every response that reads it", () => {
  const served = spec("@tumpel/openapi");
  delete served.components.schemas.Persona.properties.boxDiskMib;
  assert.deepEqual(protocolBreaks(pinned, served), [
    "POST /v1/personas 200: the body has a union member the pinned union lacks",
    "GET /v1/personas/{personaId} 200: the body has a union member the pinned union lacks",
    "PUT /v1/personas/{personaId} 200: the body has a union member the pinned union lacks",
    "PATCH /v1/personas/{personaId} 200: the body has a union member the pinned union lacks",
    "POST /v1/personas/{personaId}/file-patches 200: the body has a union member the pinned union lacks",
  ]);
});

test("a new enum value is left to the dashboard's open response decoder", () => {
  const served = spec("@tumpel/openapi");
  served.components.schemas.TurnFailureReason.enum.push("FutureReason");
  assert.deepEqual(protocolBreaks(pinned, served), []);
});

test("an alias that differs from the dashboard's manifest names both URLs", () => {
  const built = "https://github.com/tumpel/protocol/releases/download/v1.1.0-rc.1/tumpel-openapi-1.1.0-rc.1.tgz";
  const alias = "https://github.com/tumpel/protocol/releases/download/v1.0.0-rc.123/tumpel-openapi-1.0.0-rc.123.tgz";
  assert.equal(
    aliasMismatch({ version: "0.20.0", devDependencies: { "@tumpel/openapi": built } }, alias),
    `::error::Dashboard 0.20.0 was built on ${built}, but packages/dashboard-site pins dashboard-openapi to ${alias}. Set dashboard-openapi to ${built} and run npm install.`,
  );
});
