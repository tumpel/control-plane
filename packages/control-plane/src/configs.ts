import type { SessionSummarySchema } from "@tumpel/schemas";
import {
  type ArbiterSchema,
  BoxDiskLimit,
  BoxMemoryLimit,
  type ConfigChangeSchema,
  type ConfigSecretSetSchema,
  type CrewSchema,
  type EffectiveHarnessVersionSchema,
  PersonaFileLimit,
  type SecretSetSchema,
  type SecretValueSchema,
  type TenantConfigPlanRequestSchema,
  type TriggerSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import type { HostRecord } from "./host-record.ts";
import { problem } from "./http.ts";
import type { StoredPersona } from "./persona-files.ts";
import { legacySetsDetail } from "./secret-members.ts";
import { type LifecycleTimeouts, sameTimeouts } from "./session-lifecycle.ts";
import { MAX_CONFIG_CHANGES, type TenantInput } from "./tenant-api.ts";
import { scheduleIssue } from "./tenant-schedules.ts";
import { conditionRows } from "./trigger-match.ts";

export type PlanRequest = z.infer<typeof TenantConfigPlanRequestSchema>;
export type TenantConfig = PlanRequest["config"];
export type ConfigPersona = TenantConfig["personas"][number];
type ConfigSecretSet = z.infer<typeof ConfigSecretSetSchema>;
type ConfigSecret = ConfigSecretSet["secrets"][number];
type ConfigHost = TenantConfig["hosts"][number];
export type ConfigTrigger = NonNullable<TenantConfig["triggers"]>[number];
type Trigger = z.infer<typeof TriggerSchema>;
type ConfigArbiter = NonNullable<TenantConfig["arbiters"]>[number];
export type ConfigCrew = NonNullable<TenantConfig["crews"]>[number];
type Crew = z.infer<typeof CrewSchema>;
type Arbiter = z.infer<typeof ArbiterSchema>;
export type HarnessPinCreate = NonNullable<TenantConfig["harnessPins"]>[number];
type ConfigChange = z.infer<typeof ConfigChangeSchema>;
type SecretSet = z.infer<typeof SecretSetSchema>;
type SecretKey = SecretSet["keys"][number];
export type SecretMember = z.infer<typeof SecretValueSchema>;
export type Member = SecretKey | SecretMember;
type Pin = z.infer<typeof EffectiveHarnessVersionSchema>;
type SessionSummary = z.infer<typeof SessionSummarySchema>;
export type ConfigWrite = TenantInput<"applyConfig">["writes"][number];

export const configSetNames = (persona: ConfigPersona): string[] =>
  "secretSetNames" in persona ? persona.secretSetNames : [persona.secretSetName];

export interface Live {
  personas: StoredPersona[];
  connectors: { connectorId: string; name: string }[];
  secretSets: SecretSet[];
  pins: Pin[];
  hosts: HostRecord[];
  sessions: SessionSummary[];
  triggers: Trigger[];
  arbiters: Arbiter[];
  crews: Crew[];
  sessionLifecycle: LifecycleTimeouts;
  onboardedSecretSetIds: string[];
}

export interface LocalFile {
  path: string;
  mediaType: string;
  digest: string;
  sizeBytes: number;
  content: string | null;
}

export interface SentFile {
  mediaType: string;
  digest: string;
  sizeBytes: number;
  content: string | null;
}

export interface PlannedFile {
  file: LocalFile;
  held: boolean;
}

type ResolvedSecret = { secret: ConfigSecret; expiresAt: string | null };

export interface ResolvedSet {
  name: string;
  secrets: ResolvedSecret[];
}

export type Step =
  | { kind: "CreatePersona"; persona: ConfigPersona; files: PlannedFile[] }
  | {
      kind: "UpdatePersona";
      personaId: string;
      persona: ConfigPersona;
      files: PlannedFile[];
      removed: string[];
    }
  | { kind: "DeletePersona"; personaId: string; name: string }
  | { kind: "CreateSecretSet"; secretSet: ResolvedSet }
  | { kind: "UpdateSecretSet"; secretSetId: string; secretSet: ResolvedSet }
  | { kind: "RewriteSecretSet"; secretSetId: string; secretSet: ResolvedSet }
  | { kind: "DeleteSecretSet"; secretSetId: string; name: string }
  | { kind: "CreatePin"; pin: HarnessPinCreate }
  | { kind: "UpdatePin"; pin: HarnessPinCreate; from: string }
  | { kind: "DeletePin"; harness: string }
  | { kind: "LabelHost"; host: ConfigHost }
  | { kind: "CreateTrigger"; trigger: ConfigTrigger }
  | { kind: "UpdateTrigger"; triggerId: string; trigger: ConfigTrigger }
  | { kind: "DeleteTrigger"; triggerId: string; name: string }
  | { kind: "CreateArbiter"; arbiter: ConfigArbiter }
  | { kind: "UpdateArbiter"; arbiterId: string; arbiter: ConfigArbiter }
  | { kind: "DeleteArbiter"; arbiterId: string; name: string }
  | { kind: "CreateCrew"; crew: ConfigCrew }
  | { kind: "UpdateCrew"; crewId: string; crew: ConfigCrew }
  | { kind: "DeleteCrew"; crewId: string; name: string }
  | { kind: "SetSessionLifecycle"; timeouts: LifecycleTimeouts };

export const TRIGGER_STEPS: readonly Step["kind"][] = ["CreateTrigger", "UpdateTrigger", "DeleteTrigger"];

export const stopped = (problems: string[]): Response =>
  problem(422, {
    code: "InvalidRequest",
    title: "Config plan stopped",
    detail: problems.join("; "),
    fix: "Fix each problem named in the config or in the values and files sent with it, then apply again; nothing was changed",
  });

const memberName = (secret: ConfigSecret): string => secret.name;

const describeSecret = ({ secret, expiresAt }: ResolvedSecret): string => {
  if (secret.kind === "Variable") return `${secret.name} (Variable)`;
  if (secret.kind === "ApiKey") return `${secret.name} (ApiKey for ${secret.provider})`;
  return `${secret.name} (SubscriptionToken for ${secret.provider}, expires ${expiresAt})`;
};

const secretIdentity = ({ secret, expiresAt }: ResolvedSecret): string => {
  if (secret.kind === "Variable") return `Variable ${secret.name}`;
  if (secret.kind === "ApiKey") return `ApiKey ${secret.name} ${secret.provider}`;
  return `SubscriptionToken ${secret.name} ${secret.provider} ${Date.parse(expiresAt ?? "")}`;
};

const keyIdentity = (key: SecretKey): string => {
  if (key.kind === "Variable") return `Variable ${key.name}`;
  if (key.kind === "ApiKey") return `ApiKey ${key.name} ${key.provider}`;
  return `SubscriptionToken ${key.name} ${key.provider} ${Date.parse(key.expiresAt)}`;
};

const keyList = (secretSet: ResolvedSet): string =>
  secretSet.secrets.map((each) => `${describeSecret(each)} from $${each.secret.valueFrom.env}`).join(", ");

const fileList = (files: PlannedFile[], removed: string[]): string => {
  const changed = [
    ...files
      .filter((planned) => !planned.held)
      .map((planned) => `write ${planned.file.path} (${planned.file.sizeBytes} bytes, sha256 ${planned.file.digest})`),
    ...removed.map((path) => `delete ${path}`),
  ];
  return changed.length === 0 ? "" : `; files: ${changed.join(", ")}`;
};

const describeArbiter = (arbiter: ConfigArbiter): string =>
  `on ${arbiter.provider} ${arbiter.model} with secret set ${arbiter.secretSetName}`;

const describeTriggerSource = (source: ConfigTrigger["source"]): string => {
  if (source.kind === "GitHub") return `${source.kind} ${source.event}`;
  if (source.when.kind === "Cron") return `Schedule cron ${source.when.expression} (${source.when.timeZone})`;
  return `Schedule at ${source.when.at}`;
};

const describeMember = ({ personaName, model }: ConfigCrew["members"][number]): string =>
  model === undefined ? personaName : `${personaName} on ${model}`;

const describeCrew = (crew: ConfigCrew): string => {
  const members = crew.members.map(describeMember).join(", ");
  const picker = crew.picker.kind === "Arbiter" ? `arbiter ${crew.picker.arbiterName}` : "the foreman";
  return `with foreman ${crew.foremanPersonaName} and members ${members}, picked by ${picker}`;
};

const describeTimeouts = (timeouts: LifecycleTimeouts): string => {
  const set = [
    timeouts.idleSeconds === undefined ? [] : [`idleSeconds ${timeouts.idleSeconds}`],
    timeouts.suspendedSeconds === undefined ? [] : [`suspendedSeconds ${timeouts.suspendedSeconds}`],
    timeouts.stoppedSeconds === undefined ? [] : [`stoppedSeconds ${timeouts.stoppedSeconds}`],
  ].flat();
  return set.length === 0 ? "the defaults" : set.join(", ");
};

export const changeOf = (step: Step): ConfigChange => {
  switch (step.kind) {
    case "CreatePersona":
      return {
        action: "Create",
        resource: "Persona",
        name: step.persona.name,
        description: `create persona ${step.persona.name} running ${step.persona.harness} on secret set ${configSetNames(step.persona).join(", ")}${fileList(step.files, [])}`,
      };
    case "UpdatePersona":
      return {
        action: "Update",
        resource: "Persona",
        name: step.persona.name,
        description: `update persona ${step.persona.name} (${step.personaId}) running ${step.persona.harness} on secret set ${configSetNames(step.persona).join(", ")}${fileList(step.files, step.removed)}`,
      };
    case "DeletePersona":
      return {
        action: "Delete",
        resource: "Persona",
        name: step.name,
        description: `delete persona ${step.name} (${step.personaId})`,
      };
    case "CreateSecretSet":
      return {
        action: "Create",
        resource: "SecretSet",
        name: step.secretSet.name,
        description: `create secret set ${step.secretSet.name}: ${keyList(step.secretSet)}`,
      };
    case "UpdateSecretSet":
      return {
        action: "Update",
        resource: "SecretSet",
        name: step.secretSet.name,
        description: `update secret set ${step.secretSet.name} (${step.secretSetId}): ${keyList(step.secretSet)}`,
      };
    case "RewriteSecretSet":
      return {
        action: "Rewrite",
        resource: "SecretSet",
        name: step.secretSet.name,
        description: `rewrite secret set ${step.secretSet.name} (${step.secretSetId}): ${keyList(step.secretSet)}`,
      };
    case "DeleteSecretSet":
      return {
        action: "Delete",
        resource: "SecretSet",
        name: step.name,
        description: `delete secret set ${step.name} (${step.secretSetId})`,
      };
    case "CreatePin":
      return {
        action: "Create",
        resource: "HarnessPin",
        name: step.pin.harness,
        description: `create pin ${step.pin.harness} ${step.pin.harnessVersion}`,
      };
    case "UpdatePin":
      return {
        action: "Update",
        resource: "HarnessPin",
        name: step.pin.harness,
        description: `update pin ${step.pin.harness} ${step.from} -> ${step.pin.harnessVersion}`,
      };
    case "DeletePin":
      return {
        action: "Delete",
        resource: "HarnessPin",
        name: step.harness,
        description: `delete pin ${step.harness}`,
      };
    case "LabelHost":
      return {
        action: "Update",
        resource: "Host",
        name: step.host.hostId,
        description: `update host ${step.host.hostId} labels: [${step.host.labels.join(", ")}]`,
      };
    case "CreateTrigger":
      return {
        action: "Create",
        resource: "Trigger",
        name: step.trigger.name,
        description: `create trigger ${step.trigger.name} on ${describeTriggerSource(step.trigger.source)} starting persona ${step.trigger.personaName}`,
      };
    case "UpdateTrigger":
      return {
        action: "Update",
        resource: "Trigger",
        name: step.trigger.name,
        description: `update trigger ${step.trigger.name} (${step.triggerId}) on ${describeTriggerSource(step.trigger.source)} starting persona ${step.trigger.personaName}`,
      };
    case "DeleteTrigger":
      return {
        action: "Delete",
        resource: "Trigger",
        name: step.name,
        description: `delete trigger ${step.name} (${step.triggerId})`,
      };
    case "CreateArbiter":
      return {
        action: "Create",
        resource: "Arbiter",
        name: step.arbiter.name,
        description: `create arbiter ${step.arbiter.name} ${describeArbiter(step.arbiter)}`,
      };
    case "UpdateArbiter":
      return {
        action: "Update",
        resource: "Arbiter",
        name: step.arbiter.name,
        description: `update arbiter ${step.arbiter.name} (${step.arbiterId}) ${describeArbiter(step.arbiter)}`,
      };
    case "DeleteArbiter":
      return {
        action: "Delete",
        resource: "Arbiter",
        name: step.name,
        description: `delete arbiter ${step.name} (${step.arbiterId})`,
      };
    case "CreateCrew":
      return {
        action: "Create",
        resource: "Crew",
        name: step.crew.name,
        description: `create crew ${step.crew.name} ${describeCrew(step.crew)}`,
      };
    case "UpdateCrew":
      return {
        action: "Update",
        resource: "Crew",
        name: step.crew.name,
        description: `update crew ${step.crew.name} (${step.crewId}) ${describeCrew(step.crew)}`,
      };
    case "DeleteCrew":
      return {
        action: "Delete",
        resource: "Crew",
        name: step.name,
        description: `delete crew ${step.name} (${step.crewId})`,
      };
    case "SetSessionLifecycle":
      return {
        action: "Update",
        resource: "SessionLifecycle",
        name: "SessionLifecycle",
        description: `update the session lifecycle timeouts to ${describeTimeouts(step.timeouts)}`,
      };
  }
};

const duplicates = (names: string[]): string[] => [
  ...new Set(names.filter((name, index) => names.indexOf(name) !== index)),
];

const checkUnique = (problems: string[], what: string, names: string[], fix: string): void => {
  for (const name of duplicates(names)) problems.push(`${what} ${JSON.stringify(name)} appears more than once; ${fix}`);
};

const resolveSets = (config: TenantConfig, expiries: Map<string, string>, problems: string[]): ResolvedSet[] =>
  config.secretSets.map((secretSet) => ({
    name: secretSet.name,
    secrets: secretSet.secrets.map((secret) => {
      if (secret.kind !== "SubscriptionToken") return { secret, expiresAt: null };
      if (typeof secret.expiresAt === "string") return { secret, expiresAt: secret.expiresAt };
      const env = secret.expiresAt.env;
      const expiresAt = expiries.get(env);
      if (expiresAt === undefined) {
        problems.push(
          `expiryValues holds no ${env}; member ${secret.name} of secret set ${secretSet.name} reads its expiresAt from it, so send the token's expiry as an ISO 8601 date-time with an offset`,
        );
        return { secret, expiresAt: null };
      }
      return { secret, expiresAt };
    }),
  }));

const readBundles = (
  config: TenantConfig,
  sent: Map<string, SentFile>,
  problems: string[],
): Map<string, LocalFile[]> => {
  const bundles = new Map<string, LocalFile[]>();
  for (const persona of config.personas) {
    const files: LocalFile[] = [];
    for (const file of persona.files) {
      const found = sent.get(file.from);
      if (found === undefined) {
        problems.push(`files holds no ${file.from}; persona ${persona.name} puts it at ${file.path}, so send it`);
        continue;
      }
      files.push({ path: file.path, ...found });
    }
    const total = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    if (total > PersonaFileLimit.PersonaBytes) {
      problems.push(
        `persona ${JSON.stringify(persona.name)} holds ${total} bytes of files, over the ${PersonaFileLimit.PersonaBytes}-byte cap on a persona; trim the files or split them across personas`,
      );
    }
    bundles.set(persona.name, files);
  }
  return bundles;
};

const planSecretSets = (desired: ResolvedSet[], live: SecretSet[], rewrite: boolean, steps: Step[]): void => {
  const byName = new Map(live.map((set) => [set.name, set]));
  for (const secretSet of desired) {
    const current = byName.get(secretSet.name);
    if (current === undefined) {
      steps.push({ kind: "CreateSecretSet", secretSet });
      continue;
    }
    const wanted = new Set(secretSet.secrets.map(secretIdentity));
    const held = new Set(current.keys.map(keyIdentity));
    const same = wanted.size === held.size && [...wanted].every((key) => held.has(key));
    if (!same) steps.push({ kind: "UpdateSecretSet", secretSetId: current.secretSetId, secretSet });
    else if (rewrite) steps.push({ kind: "RewriteSecretSet", secretSetId: current.secretSetId, secretSet });
  }
};

const planPersonas = (
  desired: ConfigPersona[],
  bundles: Map<string, LocalFile[]>,
  live: Live,
  steps: Step[],
  problems: string[],
): void => {
  const byName = new Map(live.personas.map((persona) => [persona.name, persona]));
  const setIds = new Map(live.secretSets.map((set) => [set.name, set.secretSetId]));
  const connectorIds = new Map(live.connectors.map((connector) => [connector.name, connector.connectorId]));
  for (const persona of desired) {
    const unknown = persona.connectorNames.filter((name) => !connectorIds.has(name));
    if (unknown.length > 0) {
      problems.push(
        `persona ${JSON.stringify(persona.name)} names the connector ${unknown.map((name) => JSON.stringify(name)).join(", ")}, which your tenant does not have; create and connect it first, or drop it from connectorNames`,
      );
      continue;
    }
    const local = bundles.get(persona.name) ?? [];
    const current = byName.get(persona.name);
    if (current === undefined) {
      steps.push({ kind: "CreatePersona", persona, files: local.map((file) => ({ file, held: false })) });
      continue;
    }
    if (current.harness !== persona.harness) {
      problems.push(
        `persona ${JSON.stringify(persona.name)} runs ${current.harness}, and a persona's harness is fixed when it is created; give the ${persona.harness} persona a new name, or delete ${JSON.stringify(persona.name)} first`,
      );
      continue;
    }
    const held = new Map(current.files.map((file) => [file.path, file]));
    const files = local.map((file) => {
      const stored = held.get(file.path);
      return { file, held: stored?.digest === file.digest && stored.mediaType === file.mediaType };
    });
    const wanted = new Set(local.map((file) => file.path));
    const removed = [...held.keys()].filter((path) => !wanted.has(path)).sort();
    const tumpelMcp = persona.tumpelMcp ?? false;
    const unchanged =
      configSetNames(persona)
        .map((name) => setIds.get(name))
        .sort()
        .join() === [...current.secretSetIds].sort().join() &&
      persona.connectorNames.map((name) => connectorIds.get(name)).join() === current.connectorIds.join() &&
      (persona.boxMemoryMib ?? BoxMemoryLimit.DefaultMib) === current.boxMemoryMib &&
      (persona.boxDiskMib ?? BoxDiskLimit.DefaultMib) === current.boxDiskMib &&
      (persona.boxRetention ?? "Auto") === current.boxRetention &&
      tumpelMcp === current.tumpelMcp &&
      (persona.maxIdleSeconds ?? 0) === (current.maxIdleSeconds ?? 0) &&
      (persona.sessionLifecycle === undefined || sameTimeouts(persona.sessionLifecycle, current.sessionLifecycle)) &&
      removed.length === 0 &&
      files.every((file) => file.held);
    if (!unchanged) {
      steps.push({
        kind: "UpdatePersona",
        personaId: current.personaId,
        persona,
        files,
        removed,
      });
    }
  }
};

const planPersonaDeletes = (desired: ConfigPersona[], live: Live, steps: Step[], problems: string[]): void => {
  const wanted = new Set(desired.map((persona) => persona.name));
  for (const persona of live.personas.filter((each) => !wanted.has(each.name))) {
    const held = live.sessions
      .filter((session) => session.personaId === persona.personaId && !["Failed", "Archived"].includes(session.state))
      .map((session) => session.sessionId);
    if (held.length > 0) {
      problems.push(
        `delete persona ${persona.name} (${persona.personaId}) will be refused: it is still used by session ${held.join(", ")}, which is neither Failed nor Archived; archive those sessions, or keep the persona in the config`,
      );
      continue;
    }
    steps.push({ kind: "DeletePersona", personaId: persona.personaId, name: persona.name });
  }
};

const planSecretSetDeletes = (
  desired: ResolvedSet[],
  live: SecretSet[],
  onboarded: readonly string[],
  steps: Step[],
  problems: string[],
): void => {
  const wanted = new Set(desired.map((set) => set.name));
  for (const secretSet of live.filter((set) => !wanted.has(set.name))) {
    if (onboarded.includes(secretSet.secretSetId)) {
      problems.push(
        `delete secret set ${secretSet.name} (${secretSet.secretSetId}) will be refused: a prebuild configuration lists it; remove it from the configuration, or keep the secret set in the config`,
      );
      continue;
    }
    steps.push({ kind: "DeleteSecretSet", secretSetId: secretSet.secretSetId, name: secretSet.name });
  }
};

const planPins = (desired: TenantConfig["harnessPins"], live: Pin[], steps: Step[]): void => {
  if (desired === undefined) return;
  const pinned = new Map(live.filter((pin) => pin.pinned).map((pin) => [pin.harness, pin]));
  for (const pin of desired) {
    const current = pinned.get(pin.harness);
    if (current === undefined) steps.push({ kind: "CreatePin", pin });
    else if (current.harnessVersion !== pin.harnessVersion) {
      steps.push({ kind: "UpdatePin", pin, from: current.harnessVersion });
    }
  }
  const wanted = new Set(desired.map((pin) => pin.harness));
  for (const pin of live.filter((each) => each.pinned && !wanted.has(each.harness))) {
    steps.push({ kind: "DeletePin", harness: pin.harness });
  }
};

const sameLabels = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((label, index) => label === right[index]);

const planHosts = (desired: ConfigHost[], live: HostRecord[], steps: Step[], problems: string[]): void => {
  const enrolled = live.filter((host) => host.state !== "Revoked");
  const byId = new Map(enrolled.map((host) => [host.hostId, host]));
  for (const host of desired) {
    const current = byId.get(host.hostId);
    if (current === undefined) {
      problems.push(
        `host ${host.hostId} is not enrolled to this tenant; list the hosts and use one of the hostIds it shows`,
      );
      continue;
    }
    if (!sameLabels(current.labels, host.labels)) steps.push({ kind: "LabelHost", host });
  }
  const wanted = new Set(desired.map((host) => host.hostId));
  for (const host of enrolled.filter((each) => !wanted.has(each.hostId) && each.labels.length > 0)) {
    steps.push({ kind: "LabelHost", host: { hostId: host.hostId, labels: [] } });
  }
};

type ShapeTrigger = {
  source: Trigger["source"] | ConfigTrigger["source"];
  personaName: string;
  model?: string | undefined;
  prompt: string;
};

const triggerShape = (trigger: ShapeTrigger): string => {
  if (trigger.source.kind === "GitHub") {
    return JSON.stringify([
      trigger.source.kind,
      trigger.source.event,
      trigger.personaName,
      trigger.model,
      trigger.prompt,
      conditionRows(trigger.source.conditions).sort(
        (left, right) => left.position - right.position || left.value.localeCompare(right.value),
      ),
    ]);
  }
  if (trigger.source.kind === "Schedule") {
    const { when, repository } = trigger.source;
    return JSON.stringify([
      trigger.source.kind,
      when.kind === "Cron" ? [when.kind, when.expression, when.timeZone] : [when.kind, Date.parse(when.at)],
      repository ?? null,
      trigger.personaName,
      trigger.model,
      trigger.prompt,
    ]);
  }
  return trigger.source.kind;
};

const planTriggers = (config: TenantConfig, live: Live, steps: Step[], problems: string[], now: number): void => {
  if (config.triggers === undefined) return;
  const personas = new Set(config.personas.map((persona) => persona.name));
  const personaNames = new Map(live.personas.map((persona) => [persona.personaId, persona.name]));
  const managed = (trigger: Trigger): boolean =>
    trigger.sessionId === undefined && trigger.handover === undefined && trigger.source.kind !== "Connector";
  const untargeted = live.triggers.filter(managed);
  const unmanaged = new Map(live.triggers.flatMap((each) => (managed(each) ? [] : [[each.name, each]])));
  const byName = new Map(untargeted.map((trigger) => [trigger.name, trigger]));
  for (const trigger of config.triggers) {
    const armed = unmanaged.get(trigger.name);
    if (armed?.source.kind === "Connector" && armed.sessionId === undefined) {
      problems.push(
        `trigger ${JSON.stringify(trigger.name)} has the name of connector trigger ${armed.triggerId}, which a config file does not manage; give the config trigger another name`,
      );
      continue;
    }
    if (armed !== undefined) {
      problems.push(
        `trigger ${JSON.stringify(trigger.name)} has the name of targeted trigger ${armed.triggerId}, which waits for session ${armed.sessionId ?? armed.handover?.sessionId}; give the config trigger another name`,
      );
      continue;
    }
    if (!personas.has(trigger.personaName)) {
      problems.push(
        `trigger ${JSON.stringify(trigger.name)} names persona ${JSON.stringify(trigger.personaName)}, which the config does not hold; add it to personas or name one that is there`,
      );
      continue;
    }
    if (trigger.source.kind === "Schedule") {
      const issue = scheduleIssue(trigger.source, trigger.prompt, undefined, now);
      if (issue !== null) {
        problems.push(`trigger ${JSON.stringify(trigger.name)}: ${issue.detail}; ${issue.fix}`);
        continue;
      }
    }
    const current = byName.get(trigger.name);
    if (current === undefined) {
      steps.push({ kind: "CreateTrigger", trigger });
      continue;
    }
    const held = { ...current, personaName: personaNames.get(current.personaId) ?? "" };
    if (triggerShape(held) !== triggerShape(trigger)) {
      steps.push({ kind: "UpdateTrigger", triggerId: current.triggerId, trigger });
    }
  }
  const wanted = new Set(config.triggers.map((trigger) => trigger.name));
  for (const trigger of untargeted.filter((each) => !wanted.has(each.name))) {
    steps.push({ kind: "DeleteTrigger", triggerId: trigger.triggerId, name: trigger.name });
  }
};

const planSessionLifecycle = (config: TenantConfig, live: Live, steps: Step[]): void => {
  if (config.sessionLifecycle === undefined || sameTimeouts(config.sessionLifecycle, live.sessionLifecycle)) return;
  steps.push({ kind: "SetSessionLifecycle", timeouts: config.sessionLifecycle });
};

const planArbiters = (config: TenantConfig, live: Live, steps: Step[], problems: string[]): void => {
  if (config.arbiters === undefined) return;
  const fileSets = new Set(config.secretSets.map((set) => set.name));
  const setIds = new Map(live.secretSets.map((set) => [set.name, set.secretSetId]));
  const byName = new Map(live.arbiters.map((arbiter) => [arbiter.name, arbiter]));
  for (const arbiter of config.arbiters) {
    if (!fileSets.has(arbiter.secretSetName)) {
      problems.push(
        `arbiter ${JSON.stringify(arbiter.name)} names secret set ${JSON.stringify(arbiter.secretSetName)}, which the config does not hold; add it to secretSets or name one that is there`,
      );
      continue;
    }
    const current = byName.get(arbiter.name);
    if (current === undefined) {
      steps.push({ kind: "CreateArbiter", arbiter });
      continue;
    }
    const unchanged =
      current.provider === arbiter.provider &&
      current.model === arbiter.model &&
      current.secretSetId === setIds.get(arbiter.secretSetName);
    if (!unchanged) steps.push({ kind: "UpdateArbiter", arbiterId: current.arbiterId, arbiter });
  }
};

const arbitersAfter = (config: TenantConfig, live: Live): Set<string> =>
  new Set((config.arbiters ?? live.arbiters).map((arbiter) => arbiter.name));

const planArbiterDeletes = (config: TenantConfig, live: Live, steps: Step[]): void => {
  if (config.arbiters === undefined) return;
  const wanted = arbitersAfter(config, live);
  for (const arbiter of live.arbiters.filter((each) => !wanted.has(each.name))) {
    steps.push({ kind: "DeleteArbiter", arbiterId: arbiter.arbiterId, name: arbiter.name });
  }
};

const crewPersonaNames = (crew: ConfigCrew): string[] => [
  ...new Set([crew.foremanPersonaName, ...crew.members.map((member) => member.personaName)]),
];

const crewShape = (crew: ConfigCrew): string =>
  JSON.stringify([
    crew.foremanPersonaName,
    crew.members.map((member) => [member.personaName, member.model, member.description]),
    crew.picker.kind === "Arbiter" ? [crew.picker.kind, crew.picker.arbiterName] : [crew.picker.kind],
  ]);

const named = <T>(names: Map<string, T>, id: string, what: string): T => {
  const name = names.get(id);
  if (name === undefined) throw new Error(`a stored crew names ${what} ${id}, which the tenant does not hold`);
  return name;
};

const configCrewOf = (crew: Crew, personaNames: Map<string, string>, arbiterNames: Map<string, string>): ConfigCrew => {
  return {
    name: crew.name,
    foremanPersonaName: named(personaNames, crew.foremanPersonaId, "persona"),
    members: crew.members.map(({ personaId, model, description }) => ({
      personaName: named(personaNames, personaId, "persona"),
      model,
      description,
    })),
    picker:
      crew.picker.kind === "Arbiter"
        ? { kind: "Arbiter", arbiterName: named(arbiterNames, crew.picker.arbiterId, "arbiter") }
        : { kind: "Foreman" },
  };
};

const planCrews = (config: TenantConfig, live: Live, steps: Step[], problems: string[]): void => {
  const personas = new Set(config.personas.map((persona) => persona.name));
  const arbiters = arbitersAfter(config, live);
  const personaNames = new Map(live.personas.map((persona) => [persona.personaId, persona.name]));
  const arbiterNames = new Map(live.arbiters.map((arbiter) => [arbiter.arbiterId, arbiter.name]));
  const held = live.crews.map((crew) => ({
    crewId: crew.crewId,
    crew: configCrewOf(crew, personaNames, arbiterNames),
  }));
  if (config.crews === undefined) {
    for (const { crew } of held) {
      for (const name of crewPersonaNames(crew).filter((name) => !personas.has(name))) {
        problems.push(
          `crew ${JSON.stringify(crew.name)} names persona ${JSON.stringify(name)}, which the config drops; keep the persona in the config, or list crews in the config without it`,
        );
      }
      const { picker } = crew;
      if (picker.kind === "Arbiter" && !arbiters.has(picker.arbiterName)) {
        problems.push(
          `crew ${JSON.stringify(crew.name)} names arbiter ${JSON.stringify(picker.arbiterName)}, which the config drops; keep the arbiter in the config, or list crews in the config without it`,
        );
      }
    }
    return;
  }
  const byName = new Map(held.map((each) => [each.crew.name, each]));
  for (const crew of config.crews) {
    const missing = crewPersonaNames(crew).filter((name) => !personas.has(name));
    for (const name of missing) {
      problems.push(
        `crew ${JSON.stringify(crew.name)} names persona ${JSON.stringify(name)}, which the config does not hold; add it to personas or name one that is there`,
      );
    }
    const { picker } = crew;
    const unknownArbiter = picker.kind === "Arbiter" && !arbiters.has(picker.arbiterName);
    if (unknownArbiter) {
      problems.push(
        `crew ${JSON.stringify(crew.name)} names arbiter ${JSON.stringify(picker.arbiterName)}, which your tenant will not hold after this apply; add it to arbiters, or pick with the Foreman`,
      );
    }
    checkUnique(
      problems,
      `in crew ${JSON.stringify(crew.name)} the member`,
      crew.members.map(describeMember),
      "list each persona and model pair once",
    );
    if (missing.length > 0 || unknownArbiter) continue;
    const current = byName.get(crew.name);
    if (current === undefined) steps.push({ kind: "CreateCrew", crew });
    else if (crewShape(current.crew) !== crewShape(crew)) {
      steps.push({ kind: "UpdateCrew", crewId: current.crewId, crew });
    }
  }
  const wanted = new Set(config.crews.map((crew) => crew.name));
  for (const { crewId, crew } of held.filter((each) => !wanted.has(each.crew.name))) {
    steps.push({ kind: "DeleteCrew", crewId, name: crew.name });
  }
};

export interface Desired {
  config: TenantConfig;
  files: Map<string, SentFile>;
  expiryValues: PlanRequest["expiryValues"];
  secretEnvs: Set<string>;
}

export type Planned = { ok: true; steps: Step[] } | { ok: false; problems: string[] } | { ok: false; detail: string };

export const planOf = (desired: Desired, live: Live, now: number = Date.now()): Planned => {
  const { config } = desired;
  for (const persona of config.personas) {
    if ("secretSetNames" in persona) continue;
    const current = live.personas.find(({ name }) => name === persona.name);
    if (current !== undefined && current.secretSetIds.length > 1) {
      const names = live.secretSets.filter(({ secretSetId }) => current.secretSetIds.includes(secretSetId));
      return {
        ok: false,
        detail: legacySetsDetail(
          current.name,
          names.map(({ name }) => name),
        ),
      };
    }
  }
  const problems: string[] = [];
  const rename = "give each one its own name";
  checkUnique(
    problems,
    "the persona",
    config.personas.map((persona) => persona.name),
    rename,
  );
  checkUnique(
    problems,
    "the secret set",
    config.secretSets.map((set) => set.name),
    rename,
  );
  for (const secretSet of config.secretSets) {
    checkUnique(
      problems,
      `in secret set ${JSON.stringify(secretSet.name)} the member`,
      secretSet.secrets.map(memberName),
      "list each member once",
    );
    checkUnique(
      problems,
      `in secret set ${JSON.stringify(secretSet.name)} the credential for provider`,
      secretSet.secrets.flatMap((secret) => (secret.kind === "Variable" ? [] : [secret.provider])),
      "keep one API key or subscription token per provider",
    );
  }
  for (const persona of config.personas) {
    checkUnique(
      problems,
      `in persona ${JSON.stringify(persona.name)} the file`,
      persona.files.map((file) => file.path),
      "list each path once",
    );
  }
  checkUnique(
    problems,
    "the pin of harness",
    (config.harnessPins ?? []).map((pin) => pin.harness),
    "pin each harness once",
  );
  checkUnique(
    problems,
    "the trigger",
    (config.triggers ?? []).map((trigger) => trigger.name),
    rename,
  );
  checkUnique(
    problems,
    "the arbiter",
    (config.arbiters ?? []).map((arbiter) => arbiter.name),
    rename,
  );
  checkUnique(
    problems,
    "the crew",
    (config.crews ?? []).map((crew) => crew.name),
    rename,
  );
  checkUnique(
    problems,
    "the host",
    config.hosts.map((host) => host.hostId),
    "list each host once",
  );
  const fileSets = new Set(config.secretSets.map((set) => set.name));
  for (const persona of config.personas) {
    const names = configSetNames(persona);
    checkUnique(
      problems,
      `in persona ${JSON.stringify(persona.name)} the secret set`,
      names,
      "list each secret set once",
    );
    for (const name of names.filter((name) => !fileSets.has(name))) {
      problems.push(
        `persona ${JSON.stringify(persona.name)} names secret set ${JSON.stringify(name)}, which the config does not hold; add it to secretSets or name one that is there`,
      );
    }
  }
  const envs = [...new Set(config.secretSets.flatMap((set) => set.secrets.map((secret) => secret.valueFrom.env)))];
  const rewrite = desired.secretEnvs.size > 0;
  const uncovered = rewrite ? envs.filter((env) => !desired.secretEnvs.has(env)) : [];
  if (uncovered.length > 0) {
    problems.push(
      `secretValues holds no ${uncovered.join(", ")}; send a value for every variable the secret sets in the file name, or none to keep the stored values of every secret set the file keeps`,
    );
  }
  const expiries = new Map(desired.expiryValues.map((each) => [each.env, each.expiresAt]));
  const sets = resolveSets(config, expiries, problems);
  const bundles = readBundles(config, desired.files, problems);
  const steps: Step[] = [];
  planSecretSets(sets, live.secretSets, rewrite, steps);
  planPersonas(config.personas, bundles, live, steps, problems);
  planArbiters(config, live, steps, problems);
  planCrews(config, live, steps, problems);
  planPersonaDeletes(config.personas, live, steps, problems);
  planArbiterDeletes(config, live, steps);
  planSecretSetDeletes(sets, live.secretSets, live.onboardedSecretSetIds, steps, problems);
  planPins(config.harnessPins, live.pins, steps);
  planHosts(config.hosts, live.hosts, steps, problems);
  planTriggers(config, live, steps, problems, now);
  planSessionLifecycle(config, live, steps);
  if (steps.length > MAX_CONFIG_CHANGES) {
    problems.push(
      `the config makes ${steps.length} changes, over the ${MAX_CONFIG_CHANGES} one apply can make; split it into several applies of at most ${MAX_CONFIG_CHANGES} changes each, such as one that leaves the arbiters list out and a later one that adds it back`,
    );
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, steps };
};
