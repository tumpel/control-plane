import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import type { Channel } from "./channel.ts";
import { LOCAL_SERVER_SCRIPT, type LocalServer, startLocalServer } from "./local-server.ts";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { claimTurn, finishTurn, storeSnapshot } from "./turns.ts";

test("localhost Tumpel keeps a session, its transcript and a saved secret across a restart with --data-dir", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "tumpel-serve-persist-"));
  let activeServer: LocalServer | undefined;
  let activeChannel: Channel | undefined;
  t.after(async () => {
    activeChannel?.close();
    await activeServer?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const secretValue = "kept-secret-across-restart";
  const apiKeyValue = `sk-ant-${"EXAMPLE"}-persist`;
  const transcriptLines = [
    JSON.stringify({ type: "user", text: "Remember this" }),
    JSON.stringify({ type: "assistant", text: "Remembered" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
  ];

  const first = await startLocalServer(["--data-dir", dataDir]);
  activeServer = first;
  const firstApiUrl = first.vars.TUMPEL_API_URL ?? "";
  const firstSupervisorUrl = first.vars.TUMPEL_SUPERVISOR_API_URL ?? "";

  const run = await startOwnTenantRun(import.meta.filename, firstApiUrl);
  const tag = run.prefix.slice(0, -1);

  const { secretSetId } = must(
    await run.api.POST("/v1/secret-sets", {
      body: {
        name: `${run.prefix}secrets`,
        secrets: [
          { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: apiKeyValue },
          { kind: "Variable", name: "GITHUB_TOKEN", value: secretValue },
        ],
      },
    }),
    "POST /v1/secret-sets",
  );
  run.ledger.record("SecretSet", secretSetId);

  const { personaId } = must(
    await run.api.POST("/v1/personas", {
      body: { name: `${run.prefix}persona`, harness: "ClaudeCode", secretSetId, connectorIds: [] },
    }),
    "POST /v1/personas",
  );
  run.ledger.record("Persona", personaId);

  const host = await enrolTestHost(run, "Open", "host", firstSupervisorUrl);
  const firstChannel = host.dial();
  activeChannel = firstChannel;
  await firstChannel.welcome;

  const { session } = must(
    await run.api.POST("/v1/sessions", {
      body: { personaId, repository: "local-owner/sandbox", model: "haiku", prompt: "Remember this", tags: [tag] },
    }),
    "POST /v1/sessions",
  );
  const { sessionId } = session;
  run.ledger.record("Session", sessionId);

  const firstOffer = await claimTurn(firstChannel);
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
  await storeSnapshot(firstChannel);
  firstChannel.close();
  activeChannel = undefined;
  await first.stop();
  activeServer = undefined;

  const second = await startLocalServer(["--data-dir", dataDir]);
  activeServer = second;
  const secondApiUrl = second.vars.TUMPEL_API_URL ?? "";
  const secondSupervisorUrl = second.vars.TUMPEL_SUPERVISOR_API_URL ?? "";

  run.api.use({
    onRequest({ request }) {
      const target = new URL(secondApiUrl);
      const url = new URL(request.url);
      url.protocol = target.protocol;
      url.host = target.host;
      return new Request(url, request);
    },
  });

  const keptSession = must(
    await run.api.GET("/v1/sessions/{sessionId}", { params: { path: { sessionId } } }),
    "GET /v1/sessions/{sessionId}",
  );
  assert.equal(keptSession.sessionId, sessionId);

  const keptTranscript = must(
    await run.api.GET("/v1/sessions/{sessionId}/transcript", { params: { path: { sessionId } } }),
    "GET /v1/sessions/{sessionId}/transcript",
  );
  if (keptTranscript.form !== "Raw") assert.fail(`transcript form was ${keptTranscript.form}`);
  assert.deepEqual(
    keptTranscript.lines.map(({ text }) => text),
    transcriptLines,
  );

  const keptSecretSet = must(
    await run.api.GET("/v1/secret-sets/{secretSetId}", { params: { path: { secretSetId } } }),
    "GET /v1/secret-sets/{secretSetId}",
  );
  assert.deepEqual(keptSecretSet.keys.map(({ name }) => name).sort(), ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"]);

  const secondChannel = host.dial(undefined, undefined, firstChannel.received(), secondSupervisorUrl);
  activeChannel = secondChannel;
  await secondChannel.welcome;

  const { session: secondSession } = must(
    await run.api.POST("/v1/sessions", {
      body: {
        personaId,
        repository: "local-owner/sandbox",
        model: "haiku",
        prompt: "Check secret after restart",
        tags: [tag],
      },
    }),
    "POST /v1/sessions after restart",
  );
  run.ledger.record("Session", secondSession.sessionId);

  const secondOffer = await claimTurn(secondChannel);
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "ANTHROPIC_API_KEY")?.value, apiKeyValue);
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "GITHUB_TOKEN")?.value, secretValue);
  await finishTurn(secondOffer, secondChannel);

  secondChannel.close();
  activeChannel = undefined;
  await run.ledger.clear(run.api);
  await second.stop();
  activeServer = undefined;

  rmSync(join(dataDir, "secrets-kek"));
  await assert.rejects(async () => {
    activeServer = await startLocalServer(["--data-dir", dataDir]);
    await activeServer.stop();
    activeServer = undefined;
  }, /secrets-kek/);

  writeFileSync(join(dataDir, "secrets-kek"), "not-a-valid-key\n");
  await assert.rejects(async () => {
    activeServer = await startLocalServer(["--data-dir", dataDir]);
    await activeServer.stop();
    activeServer = undefined;
  }, /SECRETS_KEK|InvalidCharacterError|base64/i);
});

test("localhost Tumpel help describes --data-dir and its in-memory local queue", () => {
  const help = spawnSync(process.execPath, [LOCAL_SERVER_SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--data-dir/);
  assert.match(help.stdout, /queue/i);
});
