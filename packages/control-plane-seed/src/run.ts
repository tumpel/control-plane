import { createHash } from "node:crypto";
import { basename } from "node:path";
import { type Api, type Approver, done, must, signIn } from "./client.ts";

export const RUN_PREFIX = "ct-";

export type Kind =
  | "Device"
  | "SecretSet"
  | "Persona"
  | "Host"
  | "Session"
  | "Crew"
  | "Trigger"
  | "WebhookEndpoint"
  | "PushSubscription"
  | "GitHubInstallation"
  | "PrebuildConfiguration";

type Answer = Promise<{ error?: unknown; response: Response }>;

const REMOVE: Record<Kind, { asked: string; remove: (api: Api, id: string) => Answer }> = {
  Device: {
    asked: "DELETE /v1/devices/{deviceId}",
    remove: (api, deviceId) => api.DELETE("/v1/devices/{deviceId}", { params: { path: { deviceId } } }),
  },
  SecretSet: {
    asked: "DELETE /v1/secret-sets/{secretSetId}",
    remove: (api, secretSetId) => api.DELETE("/v1/secret-sets/{secretSetId}", { params: { path: { secretSetId } } }),
  },
  Persona: {
    asked: "DELETE /v1/personas/{personaId}",
    remove: (api, personaId) => api.DELETE("/v1/personas/{personaId}", { params: { path: { personaId } } }),
  },
  Host: {
    asked: "DELETE /v1/hosts/{hostId}",
    remove: (api, hostId) => api.DELETE("/v1/hosts/{hostId}", { params: { path: { hostId } } }),
  },
  Session: {
    asked: "DELETE /v1/sessions/{sessionId}",
    remove: (api, sessionId) => api.DELETE("/v1/sessions/{sessionId}", { params: { path: { sessionId } } }),
  },
  Crew: {
    asked: "DELETE /v1/crews/{crewId}",
    remove: (api, crewId) => api.DELETE("/v1/crews/{crewId}", { params: { path: { crewId } } }),
  },
  Trigger: {
    asked: "DELETE /v1/triggers/{triggerId}",
    remove: (api, triggerId) => api.DELETE("/v1/triggers/{triggerId}", { params: { path: { triggerId } } }),
  },
  WebhookEndpoint: {
    asked: "DELETE /v1/webhook-endpoints/{webhookEndpointId}",
    remove: (api, webhookEndpointId) =>
      api.DELETE("/v1/webhook-endpoints/{webhookEndpointId}", { params: { path: { webhookEndpointId } } }),
  },
  PushSubscription: {
    asked: "DELETE /v1/push-subscriptions/{pushSubscriptionId}",
    remove: (api, pushSubscriptionId) =>
      api.DELETE("/v1/push-subscriptions/{pushSubscriptionId}", { params: { path: { pushSubscriptionId } } }),
  },
  GitHubInstallation: {
    asked: "DELETE /v1/github-connection/installations/{installationId}",
    remove: (api, installationId) =>
      api.DELETE("/v1/github-connection/installations/{installationId}", {
        params: { path: { installationId: Number(installationId) } },
      }),
  },
  PrebuildConfiguration: {
    asked: "DELETE /v1/prebuild-configurations/{prebuildConfigurationId}",
    remove: (api, prebuildConfigurationId) =>
      api.DELETE("/v1/prebuild-configurations/{prebuildConfigurationId}", {
        params: { path: { prebuildConfigurationId } },
      }),
  },
};

export const remove = async (api: Api, kind: Kind, id: string): Promise<void> => {
  const { asked, remove } = REMOVE[kind];
  done(await remove(api, id), `${asked} for ${id}`);
};

export class Ledger {
  readonly #created: { kind: Kind; id: string }[] = [];

  record(kind: Kind, id: string): void {
    this.#created.push({ kind, id });
  }

  async remove(api: Api, kind: Kind, id: string): Promise<void> {
    await remove(api, kind, id);
    this.forget(kind, id);
  }

  forget(kind: Kind, id: string): void {
    const at = this.#created.findIndex((record) => record.kind === kind && record.id === id);
    if (at !== -1) this.#created.splice(at, 1);
  }

  async clear(api: Api): Promise<void> {
    for (const { kind, id } of this.#created.toReversed()) await remove(api, kind, id);
  }
}

export const runId = (): string => {
  const id = process.env.TUMPEL_RUN_ID;
  if (id === undefined || id === "") {
    throw new Error(
      "TUMPEL_RUN_ID is unset; set it to <GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT> so every name this run creates carries it",
    );
  }
  if (!/^[a-z0-9-]{1,32}$/.test(id)) {
    throw new Error(`TUMPEL_RUN_ID ${id} must be 1 to 32 lower-case letters, digits or hyphens`);
  }
  return id;
};

export const scopePrefix = (file: string): string =>
  `${RUN_PREFIX}${runId()}-${createHash("sha256").update(basename(file)).digest("hex").slice(0, 8)}-`;

export type Run = { prefix: string; api: Api; ledger: Ledger };

export const startRun = async (file: string, approver?: Approver, baseUrl?: string): Promise<Run> => {
  const prefix = scopePrefix(file);
  const deviceName = `${prefix}device`;
  const api = await signIn(deviceName, approver, baseUrl);
  const ledger = new Ledger();
  const devices = must(await api.GET("/v1/devices", { params: { query: { search: deviceName } } }), "GET /v1/devices");
  const device = devices.items.find(({ name }) => name === deviceName);
  if (device === undefined) throw new Error(`GET /v1/devices lists no device named ${deviceName} after it signed in`);
  ledger.record("Device", device.deviceId);
  return { prefix, api, ledger };
};
