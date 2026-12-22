import { BaseImageManifestSchema } from "@tumpel/schemas";
import type { Toolchain } from "./guest-toolchains.ts";
import type { Outcome } from "./hosts.ts";
import { issues, type Refused } from "./http.ts";
import { PREBUILD_ARCHITECTURE } from "./prebuild-rules.ts";
import {
  baseManifestKey,
  type ReleaseBaseImage,
  type ReleaseBucket,
  readPublishedRelease,
  releaseUnreadable,
} from "./releases.ts";

export type Toolchains = Readonly<Record<Toolchain, string>>;

export type PrebuildBase = { image: ReleaseBaseImage; toolchains: Toolchains };

type ToolchainsRead = { ok: true; toolchains: Toolchains } | { ok: false; detail: string };

const refuse = (status: Refused["status"], refused: Refused["problem"]): Refused => ({
  ok: false,
  status,
  problem: refused,
});

const parseToolchains = (key: string, text: string): ToolchainsRead => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, detail: `the base image manifest ${key} is not JSON (${String(error)})` };
  }
  const parsed = BaseImageManifestSchema.safeParse(raw);
  if (!parsed.success)
    return { ok: false, detail: `the base image manifest ${key} is invalid: ${issues(parsed.error)}` };
  const versions = new Map(parsed.data.components.map(({ name, version }) => [name, version]));
  const Node = versions.get("node");
  const Rust = versions.get("rust");
  const Python = versions.get("cpython");
  if (Node === undefined || Rust === undefined || Python === undefined)
    return { ok: false, detail: `the base image manifest ${key} lacks node, rust or cpython` };
  return { ok: true, toolchains: { Node, Rust, Python } };
};

export const readPrebuildBase = async (bucket: ReleaseBucket): Promise<Outcome<PrebuildBase>> => {
  const release = await readPublishedRelease(bucket);
  if (release.kind === "Unreadable") return refuse(422, releaseUnreadable(release.detail, "try again"));
  if (release.kind === "Unpublished") {
    return refuse(409, {
      code: "NoRelease",
      title: "No release published",
      detail: "the release bucket of this stage holds no current.json, so no base image exists to build a prebuild on",
      fix: "Ask the operator to publish a release with the release workflow, then try again",
    });
  }
  const image = release.manifest.bases.find((each) => each.architecture === PREBUILD_ARCHITECTURE);
  if (image === undefined) {
    return refuse(422, {
      code: "ImageNotReleased",
      title: "No base image in the current release",
      detail: `release ${release.manifest.releaseVersion} carries no base image for ${PREBUILD_ARCHITECTURE}, the architecture prebuilds build on`,
      fix: `Ask the operator to publish a release with a ${PREBUILD_ARCHITECTURE} base image, then try again`,
    });
  }
  const key = baseManifestKey(image);
  const object = await bucket.get(key);
  if (object === null)
    return refuse(422, releaseUnreadable(`the release bucket holds no base image manifest ${key}`, "try again"));
  const read = parseToolchains(key, await object.text());
  if (!read.ok) return refuse(422, releaseUnreadable(read.detail, "try again"));
  return { ok: true, value: { image, toolchains: read.toolchains } };
};
