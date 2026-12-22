import { v4, v5 } from "uuid";

export const newId = (): string => crypto.randomUUID();

export const seededId = (random: Uint8Array): string => v4({ random });

const PREBUILD_CONFIGURATION_NAMESPACE = v5("tumpel:prebuild-configuration", v5.URL);

export const prebuildConfigurationIdOf = (repositoryUrl: string): string =>
  v5(repositoryUrl, PREBUILD_CONFIGURATION_NAMESPACE);
