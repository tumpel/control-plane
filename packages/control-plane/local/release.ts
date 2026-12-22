import { createHash } from "node:crypto";
import { BaseLayout, ChannelProtocol, GuestProtocol } from "@tumpel/schemas";
import { GUEST_TOOLCHAINS } from "../src/guest-toolchains.ts";
import { HARNESS_CATALOG } from "../src/harness-catalog.ts";
import type { ReleaseManifest } from "../src/releases.ts";

const digest = (of: string): string => createHash("sha256").update(of).digest("hex");
const DOWNLOADS = "https://github.com/tumpel/supervisor/releases/download/local";

export const localRelease = (): ReleaseManifest => ({
  releaseVersion: "0.0.0-local",
  commit: "0".repeat(40),
  channelProtocolVersion: ChannelProtocol.Version,
  supervisors: [
    {
      architecture: "Amd64",
      sha256: digest("supervisor"),
      sizeBytes: 1,
      supervisorVersion: "ct-test-host",
      downloadUrl: `${DOWNLOADS}/tumpel-supervisor`,
      guestProtocolVersion: GuestProtocol.Version,
    },
  ],
  clis: [
    {
      architecture: "Amd64",
      sha256: digest("cli"),
      sizeBytes: 1,
      cliVersion: "0.0.0-local",
      downloadUrl: `${DOWNLOADS}/tumpel`,
    },
  ],
  images: HARNESS_CATALOG.map(({ harness, harnessVersion }) => ({
    harness,
    harnessVersion,
    architecture: "Amd64",
    imageDigest: digest(`${harness} image`),
    kernelDigest: digest("kernel"),
    manifestDigest: digest(`${harness} manifest`),
    ociDigest: digest(`${harness} oci`),
    rootfsDigest: digest(`${harness} rootfs`),
  })),
  harnessLayers: HARNESS_CATALOG.map(({ harness, harnessVersion }) => ({
    harness,
    harnessVersion,
    architecture: "Amd64",
    layerDigest: digest(`${harness} layer`),
    manifestDigest: digest(`${harness} layer manifest`),
    sizeBytes: 1,
  })),
  bases: [
    {
      architecture: "Amd64",
      imageDigest: digest("base image"),
      kernelDigest: digest("kernel"),
      manifestDigest: digest("base manifest"),
    },
  ],
});

export const localBaseManifest = () => ({
  imageDigest: digest("base image"),
  kernelUrl: `${DOWNLOADS}/kernel`,
  kernelDigest: digest("kernel"),
  baseRootfsUrl: `${DOWNLOADS}/rootfs`,
  baseRootfsDigest: digest("rootfs"),
  baseLayoutVersion: BaseLayout.Version,
  components: [
    { name: "node", version: GUEST_TOOLCHAINS.Node },
    { name: "rust", version: GUEST_TOOLCHAINS.Rust },
    { name: "cpython", version: GUEST_TOOLCHAINS.Python },
  ].map(({ name, version }) => ({ name, version, url: `${DOWNLOADS}/${name}`, digest: digest(name) })),
});
