import assert from "node:assert/strict";
import { test } from "node:test";
import { BoxDiskLimit, BoxMemoryLimit } from "@tumpel/schemas";
import type { HostRecord as Host } from "./host-record.ts";
import {
  freeSlots,
  type ImageAvailability,
  neverPlaceable,
  type Placement,
  placeSession,
  type ReportedHostUsage,
} from "./placement.ts";

const HOST: Host = {
  hostId: "host-base",
  tenantId: "tenant-placement",
  name: "base",
  state: "Online",
  health: "Healthy",
  reportedHealth: "Healthy",
  architecture: "Amd64",
  cpuCount: 4,
  memoryBytes: 8 * 1024 ** 3,
  publicKey: "key",
  supervisorVersion: "0.1.0",
  labels: [],
  memoryOversubscriptionPercent: 25,
  diskOversubscriptionPercent: 100,
  createdAt: 0,
  updatedAt: 0,
};

const AMD64_IMAGES: ImageAvailability = { harness: "ClaudeCode", harnessVersion: "2.0.0", architectures: ["Amd64"] };

const BOX = { boxMemoryMib: BoxMemoryLimit.DefaultMib, boxDiskMib: 32_768 };

const EMPTY = {
  tenantId: "tenant-placement",
  boxCapacity: 8,
  boxesRunning: 0,
  boxesWarm: 0,
  loadAverage: 0,
  memoryAvailableMib: 6144,
  memoryBudgetMib: 10_240,
  memoryHeldMib: 0,
  diskBudgetMib: 200_000,
  diskHeldMib: 0,
  diskAllowanceHeldMib: 0,
  diskFree: { state: "NotReported" } as const,
  reportedHealth: "Healthy" as const,
  channelProtocol: 28,
  present: true,
  createdAt: 0,
  updatedAt: 0,
};

const usageOf = (hostId: string, reported: Partial<ReportedHostUsage> = {}): ReportedHostUsage => ({
  ...EMPTY,
  hostId,
  ...reported,
});

const placed = (placement: Placement): string => {
  assert.equal(placement.kind, "Placed", JSON.stringify(placement));
  return placement.kind === "Placed" ? placement.host.name : "";
};

const reasons = (placement: Placement): string[][] =>
  placement.kind === "Refused" ? placement.hosts.map(({ host, reason }) => [host.name, reason]) : [];

test("a session goes to the online host least busy across load, memory and disk, ignoring offline hosts and hosts whose box memory is held", () => {
  const hosts: Host[] = [
    { ...HOST, hostId: "offline", name: "offline", state: "Offline" },
    { ...HOST, hostId: "full", name: "full" },
    { ...HOST, hostId: "free", name: "free" },
    { ...HOST, hostId: "freer", name: "freer" },
  ];
  const usages = [
    usageOf("offline", { memoryAvailableMib: 8192, present: false }),
    usageOf("full", { memoryHeldMib: 10_240, loadAverage: 0.5, memoryAvailableMib: 8192 }),
    usageOf("free", { memoryHeldMib: 4096, loadAverage: 0.5, memoryAvailableMib: 8192 }),
    usageOf("freer", { memoryHeldMib: 2048, loadAverage: 3.5, memoryAvailableMib: 4096 }),
  ];
  assert.equal(placed(placeSession(hosts, usages, AMD64_IMAGES, () => BOX, [])), "free");
});

test("a host whose record says Offline takes the session once the tenant marks its report present", () => {
  const hosts: Host[] = [{ ...HOST, hostId: "hello", name: "hello", state: "Offline" }];
  assert.equal(
    placed(placeSession(hosts, [usageOf("hello", { present: true })], AMD64_IMAGES, () => BOX, [])),
    "hello",
  );
  assert.deepEqual(reasons(placeSession(hosts, [usageOf("hello", { present: false })], AMD64_IMAGES, () => BOX, [])), [
    ["hello", "NotOnline"],
  ]);
});

test("a loaded host with much free box memory loses to an idle host with little", () => {
  const hosts: Host[] = [
    { ...HOST, hostId: "box", name: "box", cpuCount: 16, memoryBytes: 58 * 1024 ** 3 },
    { ...HOST, hostId: "homelab", name: "homelab", cpuCount: 2, memoryBytes: 8 * 1024 ** 3 },
  ];
  const box = usageOf("box", {
    loadAverage: 14,
    memoryAvailableMib: 4096,
    memoryBudgetMib: 40_960,
    memoryHeldMib: 20_480,
  });
  const homelab = usageOf("homelab", { loadAverage: 0.05, memoryBudgetMib: 6144 });
  assert.equal(placed(placeSession(hosts, [box, homelab], AMD64_IMAGES, () => BOX, [])), "homelab");
  assert.equal(
    placed(
      placeSession(hosts, [box, { ...homelab, loadAverage: 3.9, memoryHeldMib: 4096 }], AMD64_IMAGES, () => BOX, []),
    ),
    "box",
  );
});

test("a busy host loses to an idle one, and goes first once its weight is 10 or the idle one's is -10", () => {
  const busy: Host = { ...HOST, hostId: "busy", name: "busy" };
  const idle: Host = { ...HOST, hostId: "idle", name: "idle" };
  const usages = [
    usageOf("busy", { loadAverage: 3.5, memoryHeldMib: 6144, memoryAvailableMib: 4096, diskHeldMib: 150_000 }),
    usageOf("idle", { memoryAvailableMib: 8192 }),
  ];
  assert.equal(placed(placeSession([busy, idle], usages, AMD64_IMAGES, () => BOX, [])), "idle");
  assert.equal(placed(placeSession([{ ...busy, weight: 10 }, idle], usages, AMD64_IMAGES, () => BOX, [])), "busy");
  assert.equal(placed(placeSession([busy, { ...idle, weight: -10 }], usages, AMD64_IMAGES, () => BOX, [])), "busy");
});

test("a tenant whose hosts' box memory is all held is refused with each host's reason", () => {
  const hosts: Host[] = [
    { ...HOST, hostId: "full", name: "full" },
    { ...HOST, hostId: "arm", name: "arm", architecture: "Arm64" },
    { ...HOST, hostId: "gone", name: "gone", state: "Offline" },
  ];
  const full = usageOf("full", { memoryBudgetMib: 4096, memoryHeldMib: 4096 });
  const placement = placeSession(hosts, [full, { ...full, hostId: "arm" }], AMD64_IMAGES, () => BOX, []);
  assert.deepEqual(reasons(placement), [
    ["full", "MemoryFull"],
    ["arm", "NoImage"],
    ["gone", "NotOnline"],
  ]);
});

test("a host whose architecture has no image of the session's harness version in the current release is refused NoImage", () => {
  const usage = usageOf(HOST.hostId);
  const arm: ImageAvailability = { harness: "ClaudeCode", harnessVersion: "2.0.0", architectures: ["Arm64"] };
  const cases: [ImageAvailability, string[]][] = [
    [arm, ["Arm64"]],
    [{ harness: "ClaudeCode", harnessVersion: "2.0.0", architectures: [] }, []],
  ];
  for (const [image, architectures] of cases) {
    const placement = placeSession([HOST], [usage], image, () => BOX, []);
    assert.deepEqual(
      placement.kind === "Refused"
        ? placement.hosts.map((each) => [each.reason, each.reason === "NoImage" ? [...each.image.architectures] : []])
        : placement,
      [["NoImage", architectures]],
    );
  }
  assert.equal(placed(placeSession([{ ...HOST, architecture: "Arm64" }], [usage], arm, () => BOX, [])), "base");
});

test("a held turn goes to a host with disk room, the fullest disk loses ties, and a host holding no box takes any disk", () => {
  const usage = (hostId: string, diskBudgetMib: number, diskHeldMib: number) =>
    usageOf(hostId, { diskBudgetMib, diskHeldMib });
  const full = { ...HOST, hostId: "full", name: "full" };
  const roomy = { ...HOST, hostId: "roomy", name: "roomy" };
  const busier = { ...HOST, hostId: "busier", name: "busier" };
  const refused = placeSession([full], [usage("full", 70_000, 65_536)], AMD64_IMAGES, () => BOX, []);
  assert.deepEqual(
    refused.kind === "Refused"
      ? refused.hosts.map((each) => [each.reason, each.reason === "NoDisk" ? each.boxDiskMib : 0])
      : refused,
    [["NoDisk", 32_768]],
  );
  assert.equal(
    placed(
      placeSession(
        [full, roomy],
        [usage("full", 70_000, 65_536), usage("roomy", 200_000, 32_768)],
        AMD64_IMAGES,
        () => BOX,
        [],
      ),
    ),
    "roomy",
  );
  assert.equal(
    placed(
      placeSession(
        [busier, roomy],
        [usage("busier", 200_000, 131_072), usage("roomy", 200_000, 32_768)],
        AMD64_IMAGES,
        () => BOX,
        [],
      ),
    ),
    "roomy",
  );
  assert.equal(placed(placeSession([full], [usage("full", 10_000, 0)], AMD64_IMAGES, () => BOX, [])), "full");
});

test("a placement refusal captures each host's name and reason: MemoryFull, NoDisk, NoImage, NotOnline", () => {
  const hosts: Host[] = [
    { ...HOST, hostId: "big", name: "example-host" },
    { ...HOST, hostId: "small", name: "tumpel" },
    { ...HOST, hostId: "arm", name: "arm-box", architecture: "Arm64" },
    { ...HOST, hostId: "gone", name: "offline-box", state: "Offline" },
  ];
  const usages = [
    usageOf("big", { memoryBudgetMib: 14_336, memoryHeldMib: 14_336, diskBudgetMib: 330_000, diskHeldMib: 65_536 }),
    usageOf("small", { diskBudgetMib: 21_000, diskHeldMib: 19_000 }),
    usageOf("arm", { diskBudgetMib: 21_000 }),
  ];
  assert.deepEqual(reasons(placeSession(hosts, usages, AMD64_IMAGES, () => BOX, [])), [
    ["example-host", "MemoryFull"],
    ["tumpel", "NoDisk"],
    ["arm-box", "NoImage"],
    ["offline-box", "NotOnline"],
  ]);
});

test("free slots use the smaller of box capacity and default box reservation headroom", () => {
  const memoryFull = usageOf("memory-full", {
    boxCapacity: 8,
    boxesRunning: 2,
    boxesWarm: 1,
    memoryBudgetMib: BoxMemoryLimit.DefaultMib,
    memoryHeldMib: BoxMemoryLimit.DefaultMib,
  });
  assert.equal(freeSlots(memoryFull, HOST), 0);

  const diskFull = usageOf("disk-full", {
    diskBudgetMib: BoxDiskLimit.DefaultMib,
    diskHeldMib: BoxDiskLimit.DefaultMib,
  });
  assert.equal(freeSlots(diskFull, HOST), 0);

  const twoByMemory = usageOf("two-by-memory", {
    memoryBudgetMib: 2 * BoxMemoryLimit.DefaultMib,
    diskBudgetMib: 8 * BoxDiskLimit.DefaultMib,
  });
  assert.equal(freeSlots(twoByMemory, HOST), 2);

  const firstBox = usageOf("first-box", { diskBudgetMib: BoxDiskLimit.DefaultMib - 1 });
  assert.equal(freeSlots(firstBox, HOST), 1);
});

test("a host whose slots are all held takes a box only once an idle one goes", () => {
  const full = usageOf(HOST.hostId, { boxCapacity: 2, boxesRunning: 1, boxesWarm: 1 });
  const place = (evictable: boolean) =>
    placeSession([HOST], [full], AMD64_IMAGES, () => BOX, [heldBox("idle", HOST.hostId, evictable, 1)]);
  assert.deepEqual(reasons(place(false)), [[HOST.name, "Full"]]);
  const making = place(true);
  assert.deepEqual(making.kind === "Placed" && making.evict.map(({ sessionId }) => sessionId), ["idle"]);
});

test("a host is refused when the box's memory does not fit its budget", () => {
  const usage = (hostId: string, memoryHeldMib: number) => usageOf(hostId, { memoryBudgetMib: 10_240, memoryHeldMib });
  const fits = { ...HOST, hostId: "fits", name: "fits" };
  const tight = { ...HOST, hostId: "tight", name: "tight" };
  const box = { boxMemoryMib: 2048, boxDiskMib: BoxDiskLimit.DefaultMib };
  assert.equal(
    placed(placeSession([tight, fits], [usage("tight", 8193), usage("fits", 8192)], AMD64_IMAGES, () => box, [])),
    "fits",
  );
  assert.deepEqual(reasons(placeSession([tight], [usage("tight", 8193)], AMD64_IMAGES, () => box, [])), [
    ["tight", "MemoryFull"],
  ]);
});

const heldBox = (sessionId: string, hostId: string, evictable: boolean, lastTurnEndedAt: number) => ({
  sessionId,
  hostId,
  evictable,
  stopping: false,
  retained: false,
  lastTurnEndedAt,
  ...BOX,
});

const ONE_BOX = BoxMemoryLimit.DefaultMib;

test("free box memory on any host wins over evicting an Auto box", () => {
  const hosts = [
    { ...HOST, hostId: "held", name: "held" },
    { ...HOST, hostId: "spare", name: "spare" },
  ];
  const usages = [
    usageOf("held", { memoryBudgetMib: ONE_BOX, memoryHeldMib: ONE_BOX }),
    usageOf("spare", { memoryBudgetMib: ONE_BOX, loadAverage: 3.9 }),
  ];
  const placement = placeSession(hosts, usages, AMD64_IMAGES, () => BOX, [heldBox("old", "held", true, 1)]);
  assert.deepEqual(placement.kind === "Placed" && [placement.host.name, placement.evict], ["spare", []]);
});

test("a paused host is never a candidate, not even to evict its own Auto box, yet it still counts as a host the box fits", () => {
  const paused: Host = { ...HOST, hostId: "paused", name: "paused", placement: "Paused" };
  const busy: Host = { ...HOST, hostId: "busy", name: "busy", placement: "Open" };
  const idle = usageOf("paused");
  const loaded = usageOf("busy", { loadAverage: 3.9, memoryHeldMib: 8192 });
  assert.equal(placed(placeSession([paused, busy], [idle, loaded], AMD64_IMAGES, () => BOX, [])), "busy");

  assert.deepEqual(reasons(placeSession([paused], [idle], AMD64_IMAGES, () => BOX, [])), [["paused", "Paused"]]);
  const full = usageOf("paused", { memoryBudgetMib: ONE_BOX, memoryHeldMib: ONE_BOX });
  const evictable = [heldBox("old", "paused", true, 1)];
  assert.deepEqual(reasons(placeSession([paused], [full], AMD64_IMAGES, () => BOX, evictable)), [["paused", "Paused"]]);
  assert.deepEqual(
    reasons(
      placeSession([{ ...paused, state: "Offline" }], [{ ...idle, present: false }], AMD64_IMAGES, () => BOX, []),
    ),
    [["paused", "Paused"]],
  );

  assert.equal(neverPlaceable([paused], [idle], AMD64_IMAGES, BOX), null);
});

test("with no free box memory the least recently used Auto box across hosts goes first", () => {
  const hosts = [
    { ...HOST, hostId: "a", name: "a" },
    { ...HOST, hostId: "b", name: "b" },
  ];
  const usages = [
    usageOf("a", { memoryBudgetMib: 2 * ONE_BOX, memoryHeldMib: 2 * ONE_BOX }),
    usageOf("b", { memoryBudgetMib: ONE_BOX, memoryHeldMib: ONE_BOX }),
  ];
  const held = [heldBox("a-new", "a", true, 30), heldBox("a-old", "a", true, 20), heldBox("b-oldest", "b", true, 10)];
  const placement = placeSession(hosts, usages, AMD64_IMAGES, () => BOX, held);
  assert.deepEqual(
    placement.kind === "Placed" && [placement.host.name, placement.evict.map((each) => each.sessionId)],
    ["b", ["b-oldest"]],
  );
});

test("a Warm box is never evicted, so a start beside only Warm and running boxes is refused MemoryFull", () => {
  const hosts = [
    { ...HOST, hostId: "warm", name: "warm" },
    { ...HOST, hostId: "busy", name: "busy" },
  ];
  const usages = [
    usageOf("warm", { memoryBudgetMib: ONE_BOX, memoryHeldMib: ONE_BOX }),
    usageOf("busy", { boxesRunning: 1, memoryBudgetMib: ONE_BOX, memoryHeldMib: ONE_BOX }),
  ];
  const placement = placeSession(hosts, usages, AMD64_IMAGES, () => BOX, [heldBox("kept", "warm", false, 1)]);
  assert.deepEqual(reasons(placement), [
    ["warm", "MemoryFull"],
    ["busy", "MemoryFull"],
  ]);
});

test("a host out of reserved memory evicts its oldest Auto box, never a Warm one, whatever its free slots", () => {
  const host = { ...HOST, hostId: "budget", name: "budget" };
  const usage = usageOf("budget", { memoryBudgetMib: 6144, memoryHeldMib: 6144 });
  const box = { ...BOX, boxMemoryMib: 2048 };
  const held = [
    { ...heldBox("warm", "budget", false, 1), boxMemoryMib: 2048 },
    { ...heldBox("auto-old", "budget", true, 2), boxMemoryMib: 2048 },
    { ...heldBox("auto-new", "budget", true, 3), boxMemoryMib: 2048 },
  ];
  const placement = placeSession([host], [usage], AMD64_IMAGES, () => box, held);
  assert.deepEqual(placement.kind === "Placed" && placement.evict.map((each) => each.sessionId), ["auto-old"]);
});

test("a v44 host refuses a box disk above its disk reservation limit while it holds no disk, as first box and after evicting its only box", () => {
  const host = { ...HOST, hostId: "small", name: "small" };
  const empty = usageOf("small", {
    channelProtocol: 44,
    diskBudgetMib: 10_000,
    diskFree: { state: "Reported", diskAvailableMib: 500_000, diskFloorMib: 16_384 },
  });
  assert.deepEqual(reasons(placeSession([host], [empty], AMD64_IMAGES, () => BOX, [])), [["small", "NoDisk"]]);
  const holding = { ...empty, diskHeldMib: BOX.boxDiskMib, diskAllowanceHeldMib: 8192 };
  const evicting = placeSession([host], [holding], AMD64_IMAGES, () => BOX, [heldBox("idle", "small", true, 1)]);
  assert.deepEqual(reasons(evicting), [["small", "NoDisk"]]);
});

const retainedDisk = (sessionId: string, hostId: string, retainedAt: number, boxDiskMib: number) => ({
  ...heldBox(sessionId, hostId, true, retainedAt),
  boxMemoryMib: 0,
  boxDiskMib,
  retained: true,
});

test("a host short of disk stops its earliest Suspended disk first, and refuses NoDisk when every disk it can stop leaves it short", () => {
  const host = { ...HOST, hostId: "disk", name: "disk" };
  const usage = usageOf("disk", { diskBudgetMib: 100_000, diskHeldMib: 100_000 });
  const disks = [retainedDisk("new", "disk", 2, 40_000), retainedDisk("old", "disk", 1, 40_000)];
  const placement = placeSession([host], [usage], AMD64_IMAGES, () => BOX, [], disks);
  assert.deepEqual(placement.kind === "Placed" && placement.evict.map((each) => each.sessionId), ["old"]);
  const short = placeSession([host], [usage], AMD64_IMAGES, () => BOX, [], [retainedDisk("small", "disk", 1, 10_000)]);
  assert.deepEqual(reasons(short), [["disk", "NoDisk"]]);
});

test("a host still short of memory after evicting every Idle box refuses MemoryFull, since a Suspended disk frees no memory", () => {
  const host = { ...HOST, hostId: "memory", name: "memory" };
  const usage = usageOf("memory", { memoryBudgetMib: 6144, memoryHeldMib: 6144 });
  const box = { ...BOX, boxMemoryMib: 2048 };
  const placement = placeSession(
    [host],
    [usage],
    AMD64_IMAGES,
    () => box,
    [{ ...heldBox("idle", "memory", true, 1), boxMemoryMib: 1024 }],
    [retainedDisk("suspended", "memory", 1, 40_000)],
  );
  assert.deepEqual(reasons(placement), [["memory", "MemoryFull"]]);
});

test("a host that needs two Idle boxes for room evicts only the oldest, and evicts none while a box on it is stopping", () => {
  const host = { ...HOST, hostId: "budget", name: "budget" };
  const usage = usageOf("budget", { memoryBudgetMib: 6144, memoryHeldMib: 6144 });
  const box = { ...BOX, boxMemoryMib: 4096 };
  const held = [
    { ...heldBox("auto-new", "budget", true, 3), boxMemoryMib: 2048 },
    { ...heldBox("auto-old", "budget", true, 2), boxMemoryMib: 2048 },
  ];
  const placement = placeSession([host], [usage], AMD64_IMAGES, () => box, held);
  assert.deepEqual(placement.kind === "Placed" && placement.evict.map((each) => each.sessionId), ["auto-old"]);

  const stopping = { ...heldBox("stopping", "budget", false, 1), boxMemoryMib: 2048, stopping: true };
  const waiting = placeSession([host], [usage], AMD64_IMAGES, () => box, [stopping, ...held]);
  assert.deepEqual(waiting.kind === "Placed" && waiting.evict.map((each) => each.sessionId), ["stopping"]);
});

test("suspending an Idle box frees its memory but not its disk, so a host short of disk refuses NoDisk", () => {
  const host = { ...HOST, hostId: "disk", name: "disk" };
  const usage = usageOf("disk", { diskBudgetMib: 65_536, diskHeldMib: 65_536 });
  const placement = placeSession([host], [usage], AMD64_IMAGES, () => BOX, [heldBox("idle", "disk", true, 1)]);
  assert.deepEqual(reasons(placement), [["disk", "NoDisk"]]);
});

test("stopping a Suspended disk adds its size to the reported free disk, so a host just under its floor makes room", () => {
  const host = { ...HOST, hostId: "floor", name: "floor" };
  const usage = usageOf("floor", {
    channelProtocol: 58,
    diskHeldMib: 10_000,
    diskFree: { state: "Reported", diskAvailableMib: 16_384 + 8191, diskFloorMib: 16_384 },
  });
  assert.deepEqual(reasons(placeSession([host], [usage], AMD64_IMAGES, () => BOX, [])), [["floor", "NoDisk"]]);
  const disks = [retainedDisk("suspended", "floor", 1, 10_000)];
  const placement = placeSession([host], [usage], AMD64_IMAGES, () => BOX, [], disks);
  assert.deepEqual(placement.kind === "Placed" && placement.evict.map((each) => each.sessionId), ["suspended"]);
});

test("a stopping box makes room, so the placement waits on it and orders no new eviction", () => {
  const hosts = [{ ...HOST, hostId: "full", name: "full" }];
  const usages = [usageOf("full", { memoryBudgetMib: ONE_BOX, memoryHeldMib: ONE_BOX })];
  const stopping = { ...heldBox("stopping", "full", false, 1), stopping: true };
  const idle = heldBox("idle", "full", true, 2);
  const placement = placeSession(hosts, usages, AMD64_IMAGES, () => BOX, [stopping, idle]);
  assert.deepEqual(
    placement.kind === "Placed" && [placement.host.name, placement.evict.map((each) => each.sessionId)],
    ["full", ["stopping"]],
  );
});

test("a host with free memory and a full disk budget stops its Suspended disk, not an Idle box that frees no budget", () => {
  const host = { ...HOST, hostId: "disk", name: "disk" };
  const usage = usageOf("disk", { diskBudgetMib: 100_000, diskHeldMib: 100_000 });
  const placement = placeSession(
    [host],
    [usage],
    AMD64_IMAGES,
    () => BOX,
    [heldBox("idle", "disk", true, 1)],
    [retainedDisk("suspended", "disk", 2, 40_000)],
  );
  assert.deepEqual(placement.kind === "Placed" && placement.evict.map((each) => each.sessionId), ["suspended"]);
});
