import {
  BoxDiskLimit,
  BoxMemoryLimit,
  type NeverPlaceableCauseSchema,
  type ReportedHostUsageSchema,
  type UnplaceableSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { DISK_FREE_CHANNEL_PROTOCOL } from "./channel/protocol.ts";
import type { HostRecord as Host } from "./host-record.ts";
import type { HostArchitecture } from "./releases.ts";

type HostUsage = z.infer<typeof ReportedHostUsageSchema>;

export type ReportedHostUsage = HostUsage &
  Required<Pick<HostUsage, "memoryBudgetMib" | "memoryHeldMib" | "diskBudgetMib" | "diskHeldMib">> & {
    boxesWarm: number;
    diskAllowanceHeldMib: number;
  };

export type AdmissionPolicy = Pick<Host, "memoryOversubscriptionPercent" | "diskOversubscriptionPercent">;

export const DISK_ALLOWANCE_MIB = 8192;

type TenantUnplaceable = z.infer<typeof UnplaceableSchema>;

export interface ImageAvailability {
  harness: string;
  harnessVersion: string;
  architectures: HostArchitecture[];
}

export type Unplaceable =
  | { kind: "Unplaceable"; host: Host; reason: "Paused" }
  | { kind: "Unplaceable"; host: Host; reason: "NotOnline" }
  | { kind: "Unplaceable"; host: Host; reason: "NotHealthy" }
  | { kind: "Unplaceable"; host: Host; reason: "NoImage"; image: ImageAvailability }
  | { kind: "Unplaceable"; host: Host; reason: "Full"; usage: ReportedHostUsage }
  | { kind: "Unplaceable"; host: Host; reason: "MemoryFull"; usage: ReportedHostUsage; boxMemoryMib: number }
  | { kind: "Unplaceable"; host: Host; reason: "NoDisk"; usage: ReportedHostUsage; boxDiskMib: number }
  | { kind: "Unplaceable"; host: Host; reason: "UnderPressure"; usage: ReportedHostUsage }
  | { kind: "Unplaceable"; host: Host; reason: "NoConnectors"; usage: ReportedHostUsage };

export interface BoxSize {
  boxMemoryMib: number;
  boxDiskMib: number;
}

export type SizeOn = (channelProtocol: number) => BoxSize;

export interface HeldBox extends BoxSize {
  sessionId: string;
  hostId: string;
  evictable: boolean;
  stopping: boolean;
  retained: boolean;
  lastTurnEndedAt: number;
}

type Candidate = { kind: "Candidate"; host: Host; usage: ReportedHostUsage };

export type Placement =
  | { kind: "Placed"; host: Host; evict: HeldBox[]; box: BoxSize }
  | { kind: "Refused"; hosts: Unplaceable[] };

const MIB = 1024 ** 2;

export const HOST_PRESSURE_FLOOR_MIB = 4096;

export type ReportedPressure = Pick<ReportedHostUsage, "memoryAvailableMib" | "diskFree">;

export const pressureKind = ({ memoryAvailableMib, diskFree }: ReportedPressure): "Memory" | "Disk" | null => {
  if (memoryAvailableMib < HOST_PRESSURE_FLOOR_MIB) return "Memory";
  if (diskFree.state === "Reported" && diskFree.diskAvailableMib < diskFree.diskFloorMib) return "Disk";
  return null;
};

export const pressureOn = (pressure: ReportedPressure): string | null => {
  const kind = pressureKind(pressure);
  if (kind === "Memory")
    return `${pressure.memoryAvailableMib} MiB of free memory, under the ${HOST_PRESSURE_FLOOR_MIB} MiB floor`;
  if (kind === "Disk" && pressure.diskFree.state === "Reported")
    return `${pressure.diskFree.diskAvailableMib} MiB of free disk, under its ${pressure.diskFree.diskFloorMib} MiB floor`;
  return null;
};

const boxSlots = (usage: ReportedHostUsage): number => usage.boxCapacity - usage.boxesRunning - usage.boxesWarm;

export const slotsHeldDetail = ({ boxCapacity }: ReportedHostUsage): string =>
  `has ${boxCapacity} box slots, and boxes hold all of them`;

export const oversubscribes = (channelProtocol: number): boolean => channelProtocol >= 43;

export const admissionBudgetMib = ({ memoryBudgetMib, channelProtocol }: ReportedHostUsage, percent: number): number =>
  oversubscribes(channelProtocol) ? Math.floor((memoryBudgetMib * (100 + percent)) / 100) : memoryBudgetMib;

export const memoryAction = (usages: readonly ReportedHostUsage[], box: "Session" | "Setup", retry: string): string =>
  `wait for a box to end, ${usages.some(({ channelProtocol }) => oversubscribes(channelProtocol)) ? "raise the host's memoryOversubscriptionPercent, " : ""}${box === "Session" ? "lower the persona's boxMemoryMib, " : ""}or enrol another host, then ${retry}`;

export const fullUsages = (hosts: readonly Unplaceable[]): ReportedHostUsage[] =>
  hosts.flatMap((each) => (each.reason === "MemoryFull" ? [each.usage] : []));

export const refusedAction = (hosts: readonly Unplaceable[], retry: string): string => {
  const full = fullUsages(hosts);
  return full.length > 0 ? memoryAction(full, "Session", retry) : retry;
};

export const reservationLimit = (usage: ReportedHostUsage, percent: number): string => {
  const limit = admissionBudgetMib(usage, percent);
  return limit === usage.memoryBudgetMib
    ? `a box memory reservation limit of ${limit} MiB, its reported memory budget`
    : `a box memory reservation limit of ${limit} MiB, its reported memory budget of ${usage.memoryBudgetMib} MiB plus ${percent}%`;
};

const freeMemoryMib = (usage: ReportedHostUsage, percent: number): number =>
  admissionBudgetMib(usage, percent) - usage.memoryHeldMib;

const diskAdmissionBudgetMib = ({ diskBudgetMib, channelProtocol }: ReportedHostUsage, percent: number): number =>
  channelProtocol >= DISK_FREE_CHANNEL_PROTOCOL ? Math.floor((diskBudgetMib * (100 + percent)) / 100) : diskBudgetMib;

const diskBoxesThatFit = (usage: ReportedHostUsage, percent: number, boxDiskMib: number): number =>
  Math.max(
    usage.diskHeldMib === 0 && usage.channelProtocol < DISK_FREE_CHANNEL_PROTOCOL ? 1 : 0,
    Math.floor((diskAdmissionBudgetMib(usage, percent) - usage.diskHeldMib) / boxDiskMib),
  );

export const freeSlots = (usage: ReportedHostUsage, policy: AdmissionPolicy): number =>
  Math.max(
    0,
    Math.min(
      boxSlots(usage),
      Math.floor(freeMemoryMib(usage, policy.memoryOversubscriptionPercent) / BoxMemoryLimit.DefaultMib),
      diskBoxesThatFit(usage, policy.diskOversubscriptionPercent, BoxDiskLimit.DefaultMib),
    ),
  );

const diskAllowanceMib = (boxDiskMib: number): number => Math.min(boxDiskMib, DISK_ALLOWANCE_MIB);

const overDiskBudget = (usage: ReportedHostUsage, percent: number, boxDiskMib: number): boolean =>
  diskBoxesThatFit(usage, percent, boxDiskMib) === 0;

export const diskHeadroomMib = ({
  channelProtocol,
  diskFree,
  diskAllowanceHeldMib,
}: ReportedHostUsage): number | undefined =>
  channelProtocol >= DISK_FREE_CHANNEL_PROTOCOL && diskFree.state === "Reported"
    ? diskFree.diskAvailableMib - diskAllowanceHeldMib - diskFree.diskFloorMib
    : undefined;

const underDiskFloor = (usage: ReportedHostUsage, boxDiskMib: number): boolean => {
  const headroom = diskHeadroomMib(usage);
  return headroom !== undefined && diskAllowanceMib(boxDiskMib) > headroom;
};

export const diskWakeMib = (usage: ReportedHostUsage, boxDiskMib: number): number | undefined =>
  usage.diskFree.state === "Reported" && underDiskFloor(usage, boxDiskMib)
    ? usage.diskFree.diskFloorMib + usage.diskAllowanceHeldMib + diskAllowanceMib(boxDiskMib)
    : undefined;

export const diskShortDetail = (usage: ReportedHostUsage, percent: number, boxDiskMib: number): string => {
  const { diskFree } = usage;
  if (overDiskBudget(usage, percent, boxDiskMib) || diskFree.state !== "Reported") {
    const limit = diskAdmissionBudgetMib(usage, percent);
    const budget =
      limit === usage.diskBudgetMib
        ? `a box disk limit of ${limit} MiB`
        : `a box disk limit of ${limit} MiB, its disk budget of ${usage.diskBudgetMib} MiB plus ${percent}%`;
    return `has ${budget}, and its boxes hold ${usage.diskHeldMib} MiB of it, so a box disk of ${boxDiskMib} MiB does not fit`;
  }
  return `has ${diskFree.diskAvailableMib} MiB of free disk and keeps ${diskFree.diskFloorMib} MiB of it free, so it has no room for the growth of its boxes plus ${diskAllowanceMib(boxDiskMib)} MiB of growth for a new box`;
};

const freeShare = (usage: ReportedHostUsage, percent: number): number =>
  freeMemoryMib(usage, percent) / Math.max(admissionBudgetMib(usage, percent), 1);

const withHeld = (usage: ReportedHostUsage, held: readonly HeldBox[]): ReportedHostUsage => ({
  ...usage,
  boxesWarm: held.filter((each) => each.hostId === usage.hostId && !each.retained).length,
});

const freeing = (usage: ReportedHostUsage, victims: readonly HeldBox[]): ReportedHostUsage => {
  const suspended = victims.filter((each) => !each.retained);
  const deleted = victims.filter((each) => each.retained).reduce((sum, each) => sum + each.boxDiskMib, 0);
  return {
    ...usage,
    boxesWarm: usage.boxesWarm - suspended.length,
    memoryHeldMib: usage.memoryHeldMib - suspended.reduce((sum, each) => sum + each.boxMemoryMib, 0),
    diskHeldMib: usage.diskHeldMib - deleted,
    diskAllowanceHeldMib:
      usage.diskAllowanceHeldMib - suspended.reduce((sum, each) => sum + diskAllowanceMib(each.boxDiskMib), 0),
    diskFree:
      usage.diskFree.state === "Reported"
        ? { ...usage.diskFree, diskAvailableMib: usage.diskFree.diskAvailableMib + deleted }
        : usage.diskFree,
  };
};

const diskHeld = ({ diskBudgetMib, diskHeldMib }: ReportedHostUsage): number =>
  diskHeldMib === 0 ? 0 : Math.min(diskHeldMib / Math.max(diskBudgetMib, 1), 1);

const busyness = ({ host, usage }: Candidate): number =>
  usage.loadAverage / host.cpuCount -
  freeShare(usage, host.memoryOversubscriptionPercent) -
  (usage.memoryAvailableMib * MIB) / host.memoryBytes +
  diskHeld(usage);

const weighted = (candidate: Candidate): number => busyness(candidate) - (candidate.host.weight ?? 0) * 0.4;

type Shortage = "Memory" | "Disk" | "Slots";

const SHORT_REASON = { Memory: "MemoryFull", Disk: "NoDisk", Slots: "Full" } as const;

export const shortOf = (
  usage: ReportedHostUsage,
  policy: AdmissionPolicy,
  { boxMemoryMib, boxDiskMib }: BoxSize,
): Shortage | null => {
  if (boxMemoryMib > freeMemoryMib(usage, policy.memoryOversubscriptionPercent)) return "Memory";
  if (overDiskBudget(usage, policy.diskOversubscriptionPercent, boxDiskMib)) return "Disk";
  if (underDiskFloor(usage, boxDiskMib)) return "Disk";
  if (boxSlots(usage) < 1) return "Slots";
  return null;
};

export const shortDetail = (
  host: Pick<Host, "name"> & AdmissionPolicy,
  usage: ReportedHostUsage,
  box: BoxSize,
  short: Shortage,
  subject: string,
): string => {
  const held = {
    Memory: `it has ${reservationLimit(usage, host.memoryOversubscriptionPercent)}, and its other boxes reserve ${usage.memoryHeldMib} MiB of it, so ${subject}'s box of ${box.boxMemoryMib} MiB does not fit`,
    Disk: `it ${diskShortDetail(usage, host.diskOversubscriptionPercent, box.boxDiskMib)}`,
    Slots: `it ${slotsHeldDetail(usage)}`,
  }[short];
  return `the idle boxes were asked to make room for ${subject}, and host ${host.name} is still short of ${short.toLowerCase()}: ${held}`;
};

export const placeOn = (
  usage: ReportedHostUsage | undefined,
  policy: AdmissionPolicy,
  box: BoxSize,
  victims: readonly HeldBox[],
):
  | { evict: HeldBox[] }
  | { reason: "NotOnline" | "NotHealthy" | "UnderPressure" | (typeof SHORT_REASON)[Shortage] } => {
  if (usage === undefined || !usage.present) return { reason: "NotOnline" };
  if (usage.reportedHealth !== "Healthy") return { reason: "NotHealthy" };
  if (pressureOn(usage) !== null) return { reason: "UnderPressure" };
  const evict: HeldBox[] = [];
  for (;;) {
    const short = shortOf(freeing(usage, evict), policy, box);
    if (short === null) return { evict };
    const left = victims.filter((each) => !evict.includes(each));
    const next =
      short === "Disk"
        ? (left.find((each) => each.retained) ?? left.find((each) => !each.retained))
        : left.find((each) => !each.retained);
    if (next === undefined) return { reason: SHORT_REASON[shortOf(usage, policy, box) ?? short] };
    evict.push(next);
  }
};

const byTurnEnd = (a: HeldBox, b: HeldBox): number =>
  a.lastTurnEndedAt - b.lastTurnEndedAt || a.sessionId.localeCompare(b.sessionId);

const victimsOn = (hostId: string, held: readonly HeldBox[], retained: readonly HeldBox[]): HeldBox[] => [
  ...held.filter((each) => each.hostId === hostId && each.stopping),
  ...held.filter((each) => each.hostId === hostId && each.evictable).sort(byTurnEnd),
  ...retained.filter((each) => each.hostId === hostId).sort(byTurnEnd),
];

const evictionFor = (evict: readonly HeldBox[], victims: readonly HeldBox[]): HeldBox[] => {
  const [first] = evict;
  if (first === undefined) return [];
  return [victims.find((each) => each.stopping) ?? first];
};

const assess = (
  host: Host,
  usages: ReadonlyMap<string, ReportedHostUsage>,
  image: ImageAvailability,
  sizeOn: SizeOn,
): Candidate | Unplaceable => {
  if (host.placement === "Paused") return { kind: "Unplaceable", host, reason: "Paused" };
  const usage = usages.get(host.hostId);
  if (host.state === "Revoked" || usage === undefined) return { kind: "Unplaceable", host, reason: "NotOnline" };
  const box = sizeOn(usage.channelProtocol);
  const { boxMemoryMib, boxDiskMib } = box;
  const placed = placeOn(usage, host, box, []);
  if ("reason" in placed && placed.reason === "NotOnline") return { kind: "Unplaceable", host, reason: "NotOnline" };
  if ("reason" in placed && placed.reason === "NotHealthy")
    return {
      kind: "Unplaceable",
      host: { ...host, reportedHealth: usage.reportedHealth, reportedHealthDetail: usage.reportedHealthDetail },
      reason: "NotHealthy",
    };
  if (!image.architectures.includes(host.architecture)) return { kind: "Unplaceable", host, reason: "NoImage", image };
  if ("reason" in placed && (placed.reason === "UnderPressure" || placed.reason === "Full"))
    return { kind: "Unplaceable", host, reason: placed.reason, usage };
  if ("reason" in placed && placed.reason === "MemoryFull")
    return { kind: "Unplaceable", host, reason: "MemoryFull", usage, boxMemoryMib };
  if ("reason" in placed) return { kind: "Unplaceable", host, reason: "NoDisk", usage, boxDiskMib };
  return { kind: "Candidate", host, usage };
};

const isPlacementRefusal = (refused: TenantUnplaceable): refused is Unplaceable =>
  refused.reason !== "NoMemory" &&
  (!("usage" in refused) ||
    (refused.usage.memoryBudgetMib !== undefined &&
      refused.usage.memoryHeldMib !== undefined &&
      refused.usage.diskBudgetMib !== undefined &&
      refused.usage.diskHeldMib !== undefined));

export const placementRefusals = (hosts: readonly TenantUnplaceable[]): Unplaceable[] =>
  hosts.map((refused) => {
    if (!isPlacementRefusal(refused))
      throw new Error(
        `the tenant refused host ${refused.host.hostId} as ${refused.reason}, which placement never answers`,
      );
    return refused;
  });

export type HostHeadroom = ReportedPressure & {
  reported_health: Host["reportedHealth"];
  memory_held_mib: number | null;
  memory_budget_mib: number | null;
  disk_held_mib: number | null;
  disk_budget_mib: number | null;
};

const rose = (before: number | null, after: number | null): boolean =>
  before !== null && after !== null && after > before;

export const sessionFreesRoom = (
  state: "Idle" | "Suspended" | "Stopped" | "Failed" | "Archived",
  box: HeldBox | undefined,
): "PoolExhausted" | null => (state !== "Idle" || box?.evictable ? "PoolExhausted" : null);

export const roomFreed = (before: HostHeadroom, after: HostHeadroom): "PoolExhausted" | "HostDegraded" | null => {
  if (before.reported_health !== "Healthy" && after.reported_health === "Healthy") return "HostDegraded";
  return (pressureOn(before) !== null && pressureOn(after) === null) ||
    rose(after.memory_held_mib, before.memory_held_mib) ||
    rose(after.disk_held_mib, before.disk_held_mib) ||
    rose(before.memory_budget_mib, after.memory_budget_mib) ||
    rose(before.disk_budget_mib, after.disk_budget_mib)
    ? "PoolExhausted"
    : null;
};

export const carries = (host: Host, image: Pick<ImageAvailability, "architectures">): boolean =>
  host.state !== "Revoked" && image.architectures.includes(host.architecture);

export type NeverPlaceableCause = z.infer<typeof NeverPlaceableCauseSchema>;

export const fitsHost = (usage: ReportedHostUsage, policy: AdmissionPolicy, box: BoxSize): boolean =>
  box.boxMemoryMib <= admissionBudgetMib(usage, policy.memoryOversubscriptionPercent) &&
  box.boxDiskMib <= diskAdmissionBudgetMib(usage, policy.diskOversubscriptionPercent);

export const keepsPausedWait = (
  host: Pick<Host, "placement"> & AdmissionPolicy,
  usage: ReportedHostUsage,
  box: BoxSize,
): boolean => host.placement === "Paused" && fitsHost(usage, host, box);

export const neverPlaceable = (
  hosts: readonly Host[],
  usages: readonly ReportedHostUsage[],
  image: ImageAvailability,
  box: BoxSize,
): NeverPlaceableCause | null => {
  if (hosts.every(({ state }) => state === "Revoked")) return { reason: "NoHost" };
  if (image.architectures.length === 0) return { reason: "NotReleased", image };
  const carrying = hosts.filter((host) => carries(host, image));
  if (carrying.length === 0) return { reason: "NoArchitecture", image };
  const budgets = [];
  for (const host of carrying) {
    const usage = usages.find(({ hostId }) => hostId === host.hostId);
    if (usage === undefined || fitsHost(usage, host, box)) return null;
    budgets.push({
      memory: admissionBudgetMib(usage, host.memoryOversubscriptionPercent),
      disk: diskAdmissionBudgetMib(usage, host.diskOversubscriptionPercent),
    });
  }
  return {
    reason: "OverBudget",
    ...box,
    memoryBudgetMib: Math.max(...budgets.map(({ memory }) => memory)),
    diskBudgetMib: Math.max(...budgets.map(({ disk }) => disk)),
  };
};

export const degradedOnly = (hosts: readonly Unplaceable[]): boolean =>
  hosts.some(({ reason, host }) => reason === "NotOnline" && host.state === "Offline") &&
  hosts.every(({ reason }) => reason === "NotOnline" || reason === "NotHealthy");

export const placeSession = (
  hosts: readonly Host[],
  usages: readonly ReportedHostUsage[],
  image: ImageAvailability,
  sizeOn: SizeOn,
  held: readonly HeldBox[],
  retained: readonly HeldBox[] = [],
): Placement => {
  const byHost = new Map(usages.map((usage) => [usage.hostId, withHeld(usage, held)]));
  const assessed = hosts.map((host) => assess(host, byHost, image, sizeOn));
  const [best] = assessed
    .filter((each): each is Candidate => each.kind === "Candidate")
    .sort((a, b) => weighted(a) - weighted(b) || boxSlots(b.usage) - boxSlots(a.usage));
  if (best !== undefined)
    return { kind: "Placed", host: best.host, evict: [], box: sizeOn(best.usage.channelProtocol) };
  const order = [
    ...held.filter((each) => each.stopping),
    ...held.filter((each) => each.evictable).sort(byTurnEnd),
    ...[...retained].sort(byTurnEnd),
  ];
  for (const hostId of new Set(order.map((each) => each.hostId))) {
    const short = assessed.find((each) => each.host.hostId === hostId);
    if (short?.kind !== "Unplaceable") continue;
    if (short.reason !== "MemoryFull" && short.reason !== "NoDisk" && short.reason !== "Full") continue;
    const box = sizeOn(short.usage.channelProtocol);
    const victims = victimsOn(hostId, held, retained);
    const placed = placeOn(short.usage, short.host, box, victims);
    if ("evict" in placed) return { kind: "Placed", host: short.host, evict: evictionFor(placed.evict, victims), box };
  }
  return { kind: "Refused", hosts: assessed.filter((each): each is Unplaceable => each.kind === "Unplaceable") };
};
