import type {
  PrebuildConfigurationStateSchema,
  PrebuildKeySchema,
  PrebuildLayerAbsenceSchema,
  PrebuildStartedBySchema,
  SessionPrebuildHitSchema,
  SessionPrebuildMissSchema,
} from "@tumpel/schemas";
import type { z } from "zod";

export type ConfigurationState = z.infer<typeof PrebuildConfigurationStateSchema>;
export type PrebuildKey = z.infer<typeof PrebuildKeySchema>;
export type PrebuildStartedBy = z.infer<typeof PrebuildStartedBySchema>;
export type LayerAbsence = z.infer<typeof PrebuildLayerAbsenceSchema>;
type CheckoutLayer = z.infer<typeof SessionPrebuildHitSchema> | z.infer<typeof SessionPrebuildMissSchema>;

export const PREBUILD_ARCHITECTURE = "Amd64";
export const SETUP_MODEL = "prebuild";
export const RUNNING_BUILD_STATES = ["Dispatched", "Building", "Converting"];

export const sameKey = (left: PrebuildKey | null, right: PrebuildKey): boolean =>
  left !== null && left.inputDigest === right.inputDigest && left.guestImageDigest === right.guestImageDigest;

export const keyReadBuilds = (
  startedBy: PrebuildStartedBy,
  key: PrebuildKey,
  newest: PrebuildKey | null,
  failed: PrebuildKey | null,
): boolean => {
  if (startedBy.kind === "Merge") return !(sameKey(newest, key) || sameKey(failed, key));
  if (startedBy.kind === "BaseImageRelease") return !sameKey(newest, key);
  return true;
};

export const restoresActive = (state: ConfigurationState, key: PrebuildKey, newest: PrebuildKey | null): boolean =>
  state === "Failing" && sameKey(newest, key);

export type ReadTrigger = { automaticBuilds: boolean; rebuildOnBaseImageChange: boolean; state: ConfigurationState };

export const pushWritesRead = ({ automaticBuilds, state }: ReadTrigger): boolean =>
  automaticBuilds && state !== "Inactive" && state !== "Failed";

export const REBUILT_STATES: readonly ConfigurationState[] = ["Active", "Pending", "Failing"];

export const releaseWritesRead = ({ rebuildOnBaseImageChange, state }: ReadTrigger): boolean =>
  rebuildOnBaseImageChange && REBUILT_STATES.includes(state);

export const failedRun = (failedBuilds: number, failureLimit: number): { state: "Failing" | "Failed"; run: number } => {
  const run = failedBuilds + 1;
  return { state: run >= failureLimit ? "Failed" : "Failing", run };
};

export type BuildFault = "Host" | "Build";

const HOST_FAULT_REBUILDS = 10;
const REBUILD_BASE_MS = 60_000;

export const rebuildDelayMs = (hostFaults: number): number | null =>
  hostFaults > HOST_FAULT_REBUILDS ? null : REBUILD_BASE_MS * 2 ** (hostFaults - 1);

export const rebuildFix = (dueAt: string | null, refusal: string | null): string => {
  if (dueAt === null) {
    const next =
      refusal === null
        ? "Repair the host or add one, then set the configuration Active"
        : `Solve why the last one did not start, then set the configuration Active: ${refusal}`;
    return `The host failed, not the build. Tumpel used up its ${HOST_FAULT_REBUILDS} tries to build it again, so it stopped. ${next}`;
  }
  return refusal === null
    ? `Nothing to fix in the repository: the host failed, not the build. Tumpel builds it again after ${dueAt}, once a host has room`
    : `The host failed, not the build. Tumpel tries to build it again after ${dueAt}. The last try did not start: ${refusal}`;
};

export const droppedBases = <T extends { imageDigest: string; releasedAt: number }>(
  bases: readonly T[],
  kept: number,
): T[] =>
  [...bases]
    .sort((left, right) => right.releasedAt - left.releasedAt || left.imageDigest.localeCompare(right.imageDigest))
    .slice(kept);

export type StartRefusal = { kind: "PrebuildFailing" } | { kind: "PrebuildFailed" } | null;

export const startRefusal = (state: ConfigurationState | null, noPrebuild: boolean): StartRefusal => {
  if (noPrebuild) return null;
  if (state === "Failing") return { kind: "PrebuildFailing" };
  if (state === "Failed") return { kind: "PrebuildFailed" };
  return null;
};

export type BootInputs = {
  optedOut: boolean;
  buildsPrebuild: boolean;
  state: ConfigurationState | null;
  newest: { baseKept: boolean } | null;
  hostArchitecture: string;
  hostTakesLayers: boolean;
};

export type BootChoice = { kind: "Layer" } | { kind: "Plain"; reason: LayerAbsence } | { kind: "BaseImageGone" };

const plain = (reason: LayerAbsence): BootChoice => ({ kind: "Plain", reason });

const STATE_ABSENCE: Readonly<Record<Exclude<ConfigurationState, "Active">, LayerAbsence>> = {
  Pending: "Pending",
  Inactive: "Inactive",
  Failing: "Failing",
  Failed: "Failed",
};

export const bootChoice = ({
  optedOut,
  buildsPrebuild,
  state,
  newest,
  hostArchitecture,
  hostTakesLayers,
}: BootInputs): BootChoice => {
  if (buildsPrebuild) return plain("BuildsPrebuild");
  if (optedOut) return plain("NoPrebuildRequested");
  if (state === null) return plain("NotOnboarded");
  if (state !== "Active") return plain(STATE_ABSENCE[state]);
  if (newest === null) return plain("NoPrebuildYet");
  if (hostArchitecture !== PREBUILD_ARCHITECTURE) return plain("HostNotAmd64");
  if (!hostTakesLayers) return plain("HostOutdated");
  if (!newest.baseKept) return { kind: "BaseImageGone" };
  return { kind: "Layer" };
};

type BootedLayer = { prebuildId: string; layerDigest: string; keyInputDigest: string };

export const checkoutLayer = (
  { prebuildId, layerDigest, keyInputDigest }: BootedLayer,
  checkoutDigest: string,
): CheckoutLayer =>
  checkoutDigest === keyInputDigest
    ? { layer: "Hit", prebuildId, layerDigest }
    : { layer: "Miss", prebuildId, layerDigest, inputDigest: checkoutDigest };
