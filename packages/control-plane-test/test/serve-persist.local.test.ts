import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { must } from "@tumpel/control-plane-seed/client";
import type { Channel } from "./channel.ts";
import { type LocalServer, startLocalServer } from "./local-server.ts";
import { startOwnTenantRun } from "./own-tenant.ts";
import { enrolTestHost } from "./test-host.ts";
import { finishTurn, goTurn, storeSnapshot } from "./turns.ts";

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

  const { personaId } = must(
    await run.api.POST("/v1/personas", {
      body: { name: `${run.prefix}persona`, harness: "ClaudeCode", secretSetId, connectorIds: [] },
    }),
    "POST /v1/personas",
  );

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

  const firstOffer = await goTurn(firstChannel, sessionId);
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
  await first.stop();

  const second = await startLocalServer(["--data-dir", dataDir]);
  activeServer = second;
  const baseUrl = second.vars.TUMPEL_API_URL ?? "";
  const secondSupervisorUrl = second.vars.TUMPEL_SUPERVISOR_API_URL ?? "";

  const keptSession = must(
    await run.api.GET("/v1/sessions/{sessionId}", { baseUrl, params: { path: { sessionId } } }),
    "GET /v1/sessions/{sessionId}",
  );
  assert.equal(keptSession.sessionId, sessionId);

  const keptTranscript = must(
    await run.api.GET("/v1/sessions/{sessionId}/transcript", { baseUrl, params: { path: { sessionId } } }),
    "GET /v1/sessions/{sessionId}/transcript",
  );
  if (keptTranscript.form !== "Raw") assert.fail(`transcript form was ${keptTranscript.form}`);
  assert.deepEqual(
    keptTranscript.lines.map(({ text }) => text),
    transcriptLines,
  );

  const secondChannel = host.dial(undefined, undefined, firstChannel.received(), secondSupervisorUrl);
  activeChannel = secondChannel;
  await secondChannel.welcome;

  const { session: later } = must(
    await run.api.POST("/v1/sessions", {
      baseUrl,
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

  const secondOffer = await goTurn(secondChannel, later.sessionId);
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "ANTHROPIC_API_KEY")?.value, apiKeyValue);
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "GITHUB_TOKEN")?.value, secretValue);
  await finishTurn(secondOffer, secondChannel);

  secondChannel.close();
  await second.stop();

  rmSync(join(dataDir, "secrets-kek"));
  await assert.rejects(async () => {
    activeServer = await startLocalServer(["--data-dir", dataDir]);
  }, /exited with 1/);
});
