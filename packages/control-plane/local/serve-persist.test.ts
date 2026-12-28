import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ChannelProtocol, ControlEnvelopeSchema, SecretSetSchema } from "@tumpel/schemas";
import { z } from "zod";

const SERVE = fileURLToPath(new URL("./serve.ts", import.meta.url));
const HELLO_CONTEXT = "tumpel-channel-hello-v1";
const STARTUP_MS = 60_000;
const USAGE = {
  loadAverage: 0.1,
  memoryAvailableMib: 16_384,
  memoryBudgetMib: 16_384,
  memoryHeldMib: 0,
  diskBudgetMib: 200_000,
  diskHeldMib: 0,
};
const DISK = { diskAvailableMib: 200_000, diskFloorMib: 16_384 };

type ControlEnvelope = z.infer<typeof ControlEnvelopeSchema>;
type ControlMessage = Extract<ControlEnvelope, { type: "Frame" }>["message"];

const DeviceCodeSchema = z.object({ user_code: z.string(), device_code: z.string(), interval: z.number() });
const DeviceTokenResponseSchema = z.object({ access_token: z.string() });
const TenantCreateResponseSchema = z.object({ tenant: z.object({ tenantId: z.string() }) });
const PersonaResponseSchema = z.object({ personaId: z.string() });
const EnrolmentResponseSchema = z.object({ token: z.string() });
const HostEnrolResponseSchema = z.object({ hostId: z.string() });
const SessionStartResponseSchema = z.object({ session: z.object({ sessionId: z.string() }) });
const SessionGetResponseSchema = z.object({ sessionId: z.string() });
const TranscriptResponseSchema = z.object({
  form: z.literal("Raw"),
  lines: z.array(z.object({ text: z.string() })),
});

type StartedServer = {
  process: ChildProcess;
  apiUrl: string;
  supervisorApiUrl: string;
  stop: () => Promise<void>;
};

const startServer = async (args: string[]): Promise<StartedServer> => {
  const child = spawn(process.execPath, [SERVE, ...args], { stdio: ["ignore", "pipe", "inherit"] });
  const vars = await new Promise<Record<string, string>>((resolve, reject) => {
    const collected: Record<string, string> = {};
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("local serve.ts did not print TUMPEL_API_URL in time"));
    }, STARTUP_MS);
    createInterface({ input: child.stdout }).on("line", (line) => {
      const match = /^(TUMPEL_[A-Z_]+)=(.*)$/.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) return;
      collected[match[1]] = match[2];
      if (match[1] !== "TUMPEL_API_URL") return;
      clearTimeout(deadline);
      resolve(collected);
    });
    child.once("exit", (code) => {
      clearTimeout(deadline);
      reject(new Error(`local serve.ts exited with ${code} before printing TUMPEL_API_URL`));
    });
  });
  const apiUrl = vars.TUMPEL_API_URL;
  const supervisorApiUrl = vars.TUMPEL_SUPERVISOR_API_URL;
  if (apiUrl === undefined || supervisorApiUrl === undefined) {
    child.kill("SIGKILL");
    throw new Error("local serve.ts did not print expected URLs");
  }
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await once(child, "exit");
  };
  return { process: child, apiUrl, supervisorApiUrl, stop };
};

const signInCookie = async (apiUrl: string, email: string): Promise<string> => {
  const response = await fetch(new URL(`/cdn-cgi/access/sign-in?email=${encodeURIComponent(email)}`, apiUrl));
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  if (cookie === undefined) throw new Error(`sign-in failed with ${response.status}`);
  return cookie;
};

const apiJson = async <T>(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  schema: z.ZodType<T>,
  body?: unknown,
): Promise<T> => {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: {
      ...headers,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  return schema.parse(JSON.parse(text));
};

const signInDeviceToken = async (apiUrl: string, cookie: string, tenantId: string): Promise<string> => {
  const code = await apiJson(apiUrl, "POST", "/v1/device/code", {}, DeviceCodeSchema, {
    device_name: "persist-test-device",
  });
  const approved = await fetch(new URL("/v1/device/approve", apiUrl), {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ userCode: code.user_code, tenantId }),
  });
  if (!approved.ok) throw new Error(`POST /v1/device/approve answered ${approved.status}: ${await approved.text()}`);
  await delay(code.interval * 1000);
  const token = await apiJson(apiUrl, "POST", "/v1/device/token", {}, DeviceTokenResponseSchema, {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: code.device_code,
  });
  return token.access_token;
};

const helloBytes = (nonce: string, hostId: string): Buffer =>
  Buffer.concat([Buffer.from(HELLO_CONTEXT), Buffer.of(0), Buffer.from(nonce), Buffer.of(0), Buffer.from(hostId)]);

type HostChannel = {
  welcome: Promise<void>;
  received: () => number;
  nextFrame: <T extends ControlMessage["type"]>(type: T) => Promise<Extract<ControlMessage, { type: T }>>;
  sendFrame: (message: Record<string, unknown>) => Promise<void>;
  close: () => void;
};

const dialHost = (origin: string, hostId: string, privateKey: KeyObject, received = 0): HostChannel => {
  const url = new URL(`/v1/hosts/${hostId}/channel`, origin);
  url.protocol = "ws:";
  const socket = new WebSocket(url);
  const welcome = Promise.withResolvers<void>();
  const inbox: ControlMessage[] = [];
  const waiters: { type: ControlMessage["type"]; resolve: (message: ControlMessage) => void }[] = [];
  const unacked = new Map<number, PromiseWithResolvers<void>>();
  let cursor = received;
  let sent = 0;

  socket.addEventListener("close", ({ code, reason }) => {
    welcome.reject(new Error(`host channel closed (${code}): ${reason}`));
  });
  socket.addEventListener("message", (event) => {
    const envelope = ControlEnvelopeSchema.parse(JSON.parse(String(event.data)));
    if (envelope.type === "Challenge") {
      socket.send(
        JSON.stringify({
          type: "Hello",
          hostId,
          protocolVersion: ChannelProtocol.Version,
          supervisorVersion: "persist-test",
          signature: sign(null, helloBytes(envelope.nonce, hostId), privateKey).toString("base64"),
          boxCapacity: 2,
          usage: USAGE,
          heldTurnIds: [],
          resendFrom: 1,
          received,
          ...DISK,
        }),
      );
      return;
    }
    if (envelope.type === "Welcome") {
      welcome.resolve();
      return;
    }
    if (envelope.type === "Ack") {
      for (const [seq, deferred] of unacked) {
        if (seq > envelope.seq) continue;
        deferred.resolve();
        unacked.delete(seq);
      }
      return;
    }
    if (envelope.type !== "Frame") return;
    cursor = envelope.seq;
    const index = waiters.findIndex((waiter) => waiter.type === envelope.message.type);
    if (index === -1) inbox.push(envelope.message);
    else waiters.splice(index, 1)[0]?.resolve(envelope.message);
  });

  return {
    welcome: welcome.promise,
    received: () => cursor,
    nextFrame: <T extends ControlMessage["type"]>(type: T) =>
      new Promise<Extract<ControlMessage, { type: T }>>((resolve) => {
        const matches = (message: ControlMessage): message is Extract<ControlMessage, { type: T }> =>
          message.type === type;
        const index = inbox.findIndex(matches);
        if (index !== -1) {
          const found = inbox.splice(index, 1)[0];
          if (found !== undefined && matches(found)) return resolve(found);
        }
        waiters.push({ type, resolve: (message) => matches(message) && resolve(message) });
      }),
    sendFrame: (message) => {
      sent += 1;
      const deferred = Promise.withResolvers<void>();
      unacked.set(sent, deferred);
      socket.send(JSON.stringify({ type: "Frame", seq: sent, ack: cursor, message }));
      return deferred.promise;
    },
    close: () => socket.close(),
  };
};

test("serve.ts with --data-dir keeps sessions, transcripts, and saved secrets across a restart", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "tumpel-serve-persist-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const email = "persist@example.com";
  const secretValue = "kept-secret-across-restart";
  const apiKeyValue = `sk-ant-${"EXAMPLE"}-persist`;
  const transcriptLines = [
    JSON.stringify({ type: "user", text: "Remember this" }),
    JSON.stringify({ type: "assistant", text: "Remembered" }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Done" }),
  ];
  const hostKeys = generateKeyPairSync("ed25519");
  const publicKey = Buffer.from(hostKeys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");

  const first = await startServer(["--data-dir", dataDir]);
  t.after(() => first.stop());

  const firstCookie = await signInCookie(first.apiUrl, email);
  const { tenant } = await apiJson(
    first.apiUrl,
    "POST",
    "/v1/tenants",
    { cookie: firstCookie },
    TenantCreateResponseSchema,
    { name: "Persist Tenant" },
  );
  const bearer = { authorization: `Bearer ${await signInDeviceToken(first.apiUrl, firstCookie, tenant.tenantId)}` };

  const { secretSetId } = await apiJson(first.apiUrl, "POST", "/v1/secret-sets", bearer, SecretSetSchema, {
    name: "persist-secrets",
    secrets: [
      { kind: "ApiKey", name: "ANTHROPIC_API_KEY", provider: "Anthropic", value: apiKeyValue },
      { kind: "Variable", name: "GITHUB_TOKEN", value: secretValue },
    ],
  });

  const { personaId } = await apiJson(first.apiUrl, "POST", "/v1/personas", bearer, PersonaResponseSchema, {
    name: "persist-persona",
    harness: "ClaudeCode",
    secretSetId,
    connectorIds: [],
  });

  const enrolment = await apiJson(first.apiUrl, "POST", "/v1/enrolment-tokens", bearer, EnrolmentResponseSchema, {
    expiresInSeconds: 600,
  });
  const { hostId } = await apiJson(first.supervisorApiUrl, "POST", "/v1/hosts/enrol", bearer, HostEnrolResponseSchema, {
    name: "persist-host",
    architecture: "Amd64",
    cpuCount: 4,
    memoryBytes: 17_179_869_184,
    publicKey,
    supervisorVersion: "persist-test",
    enrolmentToken: enrolment.token,
  });

  const firstChannel = dialHost(first.supervisorApiUrl, hostId, hostKeys.privateKey);
  t.after(() => firstChannel.close());
  await firstChannel.welcome;

  const { session } = await apiJson(first.apiUrl, "POST", "/v1/sessions", bearer, SessionStartResponseSchema, {
    personaId,
    repository: "local-owner/sandbox",
    model: "haiku",
    prompt: "Remember this",
  });
  const { sessionId } = session;

  const firstOffer = await firstChannel.nextFrame("TurnOffer");
  await firstChannel.sendFrame({ type: "TurnClaim", turnId: firstOffer.turnId, boxId: firstOffer.boxId });
  await firstChannel.nextFrame("TurnClaimed");
  await firstChannel.sendFrame({
    type: "TurnLines",
    turnId: firstOffer.turnId,
    firstLineSeq: firstOffer.lastLineSeq + 1,
    lines: transcriptLines,
  });
  await firstChannel.sendFrame({
    type: "TurnComplete",
    turnId: firstOffer.turnId,
    lastLineSeq: firstOffer.lastLineSeq + transcriptLines.length,
    completedAt: new Date().toISOString(),
  });
  firstChannel.close();
  await first.stop();

  const second = await startServer(["--data-dir", dataDir]);
  t.after(() => second.stop());

  const keptSession = await apiJson(
    second.apiUrl,
    "GET",
    `/v1/sessions/${sessionId}`,
    bearer,
    SessionGetResponseSchema,
  );
  assert.equal(keptSession.sessionId, sessionId);

  const keptTranscript = await apiJson(
    second.apiUrl,
    "GET",
    `/v1/sessions/${sessionId}/transcript`,
    bearer,
    TranscriptResponseSchema,
  );
  assert.deepEqual(
    keptTranscript.lines.map(({ text }) => text),
    transcriptLines,
  );

  const keptSecretSet = await apiJson(second.apiUrl, "GET", `/v1/secret-sets/${secretSetId}`, bearer, SecretSetSchema);
  assert.deepEqual(keptSecretSet.keys.map(({ name }) => name).sort(), ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"]);

  const releaseResponse = await fetch(new URL("/v1/releases/current", second.supervisorApiUrl));
  assert.equal(releaseResponse.status, 200);

  const secondChannel = dialHost(second.supervisorApiUrl, hostId, hostKeys.privateKey, firstChannel.received());
  t.after(() => secondChannel.close());
  await secondChannel.welcome;

  await apiJson(second.apiUrl, "POST", "/v1/sessions", bearer, SessionStartResponseSchema, {
    personaId,
    repository: "local-owner/sandbox",
    model: "haiku",
    prompt: "Check secret after restart",
  });
  const secondOffer = await secondChannel.nextFrame("TurnOffer");
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "ANTHROPIC_API_KEY")?.value, apiKeyValue);
  assert.equal(secondOffer.credential.variables.find(({ name }) => name === "GITHUB_TOKEN")?.value, secretValue);

  secondChannel.close();
  await second.stop();
});
