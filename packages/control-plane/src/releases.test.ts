import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelProtocol } from "@tumpel/schemas";
import { baseToolchains, bootArchitectures, bootFor, parseRelease, type ReleaseManifest } from "./releases.ts";

const SUPERVISOR_SHA = "a".repeat(64);
const CLI_SHA = "f".repeat(64);
const IMAGE = "b".repeat(64);
const KERNEL = "c".repeat(64);
const MANIFEST = "d".repeat(64);

const RELEASE: ReleaseManifest = {
  releaseVersion: "0.2.0",
  commit: "e".repeat(40),
  channelProtocolVersion: ChannelProtocol.Version,
  supervisors: [
    {
      architecture: "Amd64",
      sha256: SUPERVISOR_SHA,
      sizeBytes: 4096,
      supervisorVersion: "0.1.0",
      downloadUrl: "https://github.com/tumpel/supervisor/releases/download/v0.1.0/tumpel-supervisor-x86_64-linux",
      guestProtocolVersion: 11,
    },
  ],
  clis: [
    {
      architecture: "Amd64",
      sha256: CLI_SHA,
      sizeBytes: 2048,
      cliVersion: "0.2.1",
      downloadUrl: "https://github.com/tumpel/cli/releases/download/v0.2.1/tumpel-x86_64-linux",
    },
  ],
  images: [
    {
      harness: "ClaudeCode",
      harnessVersion: "2.0.0",
      architecture: "Amd64",
      imageDigest: IMAGE,
      kernelDigest: KERNEL,
      manifestDigest: MANIFEST,
      ociDigest: "e".repeat(64),
      rootfsDigest: "9".repeat(64),
    },
  ],
  harnessLayers: [
    {
      harness: "ClaudeCode",
      harnessVersion: "2.0.0",
      architecture: "Amd64",
      layerDigest: "1".repeat(64),
      manifestDigest: "2".repeat(64),
      sizeBytes: 65536,
    },
  ],
  bases: [
    {
      architecture: "Amd64",
      imageDigest: "3".repeat(64),
      kernelDigest: KERNEL,
      manifestDigest: "4".repeat(64),
    },
  ],
};

const refused = (text: string): string => {
  const parsed = parseRelease(text);
  assert.equal(parsed.ok, false);
  return parsed.ok ? "" : parsed.detail;
};

test("current.json parses against ReleaseManifest, keeps its channel protocol version and names a repeated image", () => {
  assert.deepEqual(parseRelease(JSON.stringify(RELEASE)), { ok: true, manifest: RELEASE });
  const older = { ...RELEASE, channelProtocolVersion: ChannelProtocol.Version - 1 };
  assert.deepEqual(parseRelease(JSON.stringify(older)), { ok: true, manifest: older });
  assert.match(refused("{"), /current\.json in the release bucket is not JSON/);
  assert.match(
    refused(JSON.stringify({ ...RELEASE, commit: "main" })),
    /does not match ReleaseManifest in typespec\/lib\/release\.tsp: commit/,
  );
  assert.match(refused(JSON.stringify({ ...RELEASE, supervisors: [] })), /supervisors/);
  assert.match(refused(JSON.stringify({ ...RELEASE, clis: [] })), /clis/);
  const { clis: _clis, ...withoutClis } = RELEASE;
  assert.match(refused(JSON.stringify(withoutClis)), /clis/);
  const [cli] = RELEASE.clis;
  assert.ok(cli);
  assert.match(refused(JSON.stringify({ ...RELEASE, clis: [cli, cli] })), /two CLIs for Amd64/);
  const [image] = RELEASE.images;
  assert.ok(image);
  assert.match(
    refused(JSON.stringify({ ...RELEASE, images: [image, image] })),
    /two images for ClaudeCode 2\.0\.0 Amd64/,
  );
});

test("a turn boots layered where the release carries a base and the harness layer, else from the full image", () => {
  const published = { kind: "Published" as const, manifest: RELEASE };
  const [base] = RELEASE.bases;
  const [layer] = RELEASE.harnessLayers;
  const [image] = RELEASE.images;
  assert.ok(base && layer && image);
  assert.deepEqual(bootFor(published, "ClaudeCode", "2.0.0", "Amd64"), { kind: "Layered", base, layer });
  const withoutLayer = {
    kind: "Published" as const,
    manifest: { ...RELEASE, harnessLayers: [{ ...layer, harness: "Shell" as const }] },
  };
  assert.deepEqual(bootFor(withoutLayer, "ClaudeCode", "2.0.0", "Amd64"), { kind: "Full", image });
  const armBase = {
    kind: "Published" as const,
    manifest: { ...RELEASE, bases: [{ ...base, architecture: "Arm64" as const }] },
  };
  assert.deepEqual(bootFor(armBase, "ClaudeCode", "2.0.0", "Amd64"), { kind: "Full", image });
  assert.deepEqual(bootArchitectures(published, "ClaudeCode", "2.0.0"), ["Amd64"]);
  const layerOnly = { kind: "Published" as const, manifest: { ...RELEASE, images: [] } };
  assert.deepEqual(bootArchitectures(layerOnly, "ClaudeCode", "2.0.0"), ["Amd64"]);
  assert.deepEqual(bootArchitectures(layerOnly, "OpenCode", "1.0.0"), []);
});

test("the toolchain versions come from the released base image's manifest", async () => {
  const component = (name: string, version: string) => ({
    name,
    version,
    url: `https://example.com/${name}`,
    digest: IMAGE,
  });
  const manifest = {
    imageDigest: IMAGE,
    kernelUrl: "https://example.com/kernel",
    kernelDigest: KERNEL,
    baseRootfsUrl: "https://example.com/rootfs",
    baseRootfsDigest: IMAGE,
    baseLayoutVersion: 1,
    components: [
      component("git", "2.43.0"),
      component("node", "26.1.0"),
      component("rust", "1.90.0"),
      component("cpython", "3.14.0"),
    ],
  };
  const stored: Record<string, string> = { [`images/base/amd64/${MANIFEST}`]: JSON.stringify(manifest) };
  const bucket = { get: async (key: string) => (key in stored ? { text: async () => stored[key] ?? "" } : null) };
  const base = { architecture: "Amd64" as const, imageDigest: IMAGE, kernelDigest: KERNEL, manifestDigest: MANIFEST };
  assert.deepEqual(await baseToolchains(bucket, base), { Node: "26.1.0", Rust: "1.90.0", Python: "3.14.0" });
});
