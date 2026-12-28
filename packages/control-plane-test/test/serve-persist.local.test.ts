import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { must, signIn } from "@tumpel/control-plane-seed/client";
import type { paths } from "@tumpel/openapi/paths";
import createClient from "openapi-fetch";
import { dial } from "./channel.ts";
import { LOCAL_SERVER_SCRIPT, startLocalServer } from "./local-server.ts";
import { accessCookie } from "./own-tenant.ts";

test("localhost Tumpel keeps a session, its transcript and a saved secret across a restart with --data-dir", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "tumpel-serve-persist-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const secretValue = "kept-secret-across-restart";
  const apiKeyValue = `sk-ant-${"EXAMPLE"}-persist`;
  const transcriptLines = [
    JSON.stringify({ type: "user", text: "Remember this" }),
    JSON.stringify({ type: "assistant", text: "Remembered" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
  ];
  const hostKeys = generateKeyPairSync("ed25519");
  const publicKey = Buffer.from(hostKeys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");

  const first = await startLocalServer(["--data-dir", dataDir]);
  t.after(() => first.stop());
  const firstApiUrl = first.vars.TUMPEL_API_URL ?? "";
  const firstSupervisorUrl = first.vars.TUMPEL_SUPERVISOR_API_URL ?? "";

  const cookie = await accessCookie("persist@example.com", firstApiUrl);
  const anon = createClient<paths>({ baseUrl: firstApiUrl });
  const { tenant } = must(
    await anon.POST("/v1/tenants", { body: { name: "Persist Tenant" }, headers: { cookie } }),
    "POST /v1/tenants",
  );
  const client = await signIn("persist-device", { tenantId: tenant.tenantId, headers: { cookie } }, firstApiUrl);

  const { secretSetId } = must(
    await client.POST("/v1/secret-sets", {
      body: {
        name: "persist-secrets",
        secrets: [
          { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: apiKeyValue },
          { kind: "Variable", name: "GITHUB_TOKEN", value: secretValue },
        ],
      },
    }),
    "POST /v1/secret-sets",
  );
  const { personaId } = must(
    await client.POST("/v1/personas", {
      body: { name: "persist-persona", harness: "ClaudeCode", secretSetId, connectorIds: [] },
    }),
    "POST /v1/personas",
  );
  const { token: enrolmentToken } = must(
    await client.POST("/v1/enrolment-tokens", { body: { expiresInSeconds: 600 } }),
    "POST /v1/enrolment-tokens",
  );
  const { hostId } = must(
    await client.POST("/v1/hosts/enrol", {
      baseUrl: firstSupervisorUrl,
      body: {
        name: "persist-host",
        architecture: "Amd64",
        cpuCount: 4,
        memoryBytes: 17_179_869_184,
        publicKey,
        supervisorVersion: "persist-test",
        enrolmentToken,
      },
    }),
    "POST /v1/hosts/enrol",
  );

  const firstChannel = dial({ origin: firstSupervisorUrl, hostId, key: hostKeys.privateKey });
  t.after(() => firstChannel.close());
  await firstChannel.welcome;

  const { session } = must(
    await client.POST("/v1/sessions", {
      body: { personaId, repository: "local-owner/sandbox", model: "haiku", prompt: "Remember this" },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = session;

  const firstOffer = await firstChannel.next("TurnOffer");
  await firstChannel.send({ type: "TurnClaim", turnId: firstOffer.turnId, boxId: firstOffer.boxId });
  await firstChannel.next("TurnClaimed");
  await firstChannel.send({
    type: "TurnLines",
    turnId: firstOffer.turnId,
    firstLineSeq: firstOffer.lastLineSeq + 1,
    lines: transcriptLines,
  });
  await firstChannel.send({
    type: "TurnComplete",
    turnId: firstOffer.turnId,
    lastLineSeq: firstOffer.lastLineSeq + transcriptLines.length,
    completedAt: new Date().toISOString(),
  });
  firstChannel.close();
  await first.stop();

  const second = await startLocalServer(["--data-dir", dataDir]);
  t.after(() => second.stop());
  const secondApiUrl = second.vars.TUMPEL_API_URL ?? "";
  const secondSupervisorUrl = second.vars.TUMPEL_SUPERVISOR_API_URL ?? "";

  const keptSession = must(
    await client.GET("/v1/sessions/{sessionId}", { baseUrl: secondApiUrl, params: { path: { sessionId } } }),
    "GET /v1/sessions/{sessionId}",
  );
  assert.equal(keptSession.sessionId, sessionId);

  const keptTranscript = must(
    await client.GET("/v1/sessions/{sessionId}/transcript", {
      baseUrl: secondApiUrl,
      params: { path: { sessionId } },
    }),
    "GET /v1/sessions/{sessionId}/transcript",
  );
  if (keptTranscript.form !== "Raw") assert.fail(`transcript form was ${keptTranscript.form}`);
  assert.deepEqual(
    keptTranscript.lines.map(({ text }) => text),
    transcriptLines,
  );

  const keptSecretSet = must(
    await client.GET("/v1/secret-sets/{secretSetId}", {
      baseUrl: secondApiUrl,
      params: { path: { secretSetId } },
    }),
    "GET /v1/secret-sets/{secretSetId}",
  );
  assert.deepEqual(keptSecretSet.keys.map(({ name }) => name).sort(), ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"]);

  const secondChannel = dial({
    origin: secondSupervisorUrl,
    hostId,
    key: hostKeys.privateKey,
    received: firstChannel.received(),
  });
  t.after(() => secondChannel.close());
  await secondChannel.welcome;

  must(
    await client.POST("/v1/sessions", {
      baseUrl: secondApiUrl,
      body: { personaId, repository: "local-owner/sandbox", model: "haiku", prompt: "Check secret after restart" },
    }),
    "POST /v1/sessions after restart",
  );
  const secondOffer = await secondChannel.next("TurnOffer");
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "ANTHROPIC_API_KEY")?.value, apiKeyValue);
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "GITHUB_TOKEN")?.value, secretValue);

  secondChannel.close();
  await second.stop();

  rmSync(join(dataDir, "secrets-kek"));
  const missingKey = spawnSync(process.execPath, [LOCAL_SERVER_SCRIPT, "--data-dir", dataDir], { encoding: "utf8" });
  assert.notEqual(missingKey.status, 0);
  assert.match(missingKey.stderr, /secrets-kek/);

  writeFileSync(join(dataDir, "secrets-kek"), "not-a-valid-key\n");
  const badKey = spawnSync(process.execPath, [LOCAL_SERVER_SCRIPT, "--data-dir", dataDir], { encoding: "utf8" });
  assert.notEqual(badKey.status, 0);
  assert.match(badKey.stderr, /SECRETS_KEK|InvalidCharacterError|base64/i);
});

test("localhost Tumpel help describes --data-dir and its in-memory local queue", () => {
  const help = spawnSync(process.execPath, [LOCAL_SERVER_SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--data-dir/);
  assert.match(help.stdout, /queue/i);
});
