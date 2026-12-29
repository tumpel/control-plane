import { v4, v5, v7 } from "uuid";
import { sha256Hex } from "./crypto.ts";

export const newId = (): string => crypto.randomUUID();

export const newOrderedId = (): string => v7();

export const seededId = (random: Uint8Array): string => v4({ random });

export const derivedId = async (purpose: string, commonName: string): Promise<string> => {
  const hex = await sha256Hex(`${purpose}:${commonName}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

const PREBUILD_CONFIGURATION_NAMESPACE = v5("tumpel:prebuild-configuration", v5.URL);

export const prebuildConfigurationIdOf = (repositoryUrl: string): string =>
  v5(repositoryUrl, PREBUILD_CONFIGURATION_NAMESPACE);

const TURN_SNAPSHOT_NAMESPACE = v5("tumpel:turn-snapshot", v5.URL);

export const turnSnapshotIdOf = (turnId: string): string => v5(turnId, TURN_SNAPSHOT_NAMESPACE);
