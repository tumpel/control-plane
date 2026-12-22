#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BaseImageManifestSchema, BaseLayout } from "@tumpel/schemas";
import { build } from "esbuild";
import {
  CARGO_BUILD_CONFIG,
  FNM_DIR,
  LTS_NODE_VERSION,
  NODE_ARCH,
  PYTHON_VERSION,
  RUST_VERSION,
  UV_PYTHON_DIR,
  UV_VERSION,
  uvArchive,
} from "./guest-image-settings.mjs";
import { UBUNTU_PACKAGES } from "./guest-packages.mjs";
import { installNpmNative } from "./harness-layer.mjs";
import { layerRecipe } from "./harness-recipes.mjs";
import { disabledReason, RELEASE_ARCHITECTURES } from "./release-architectures.mjs";

const OUT = resolve(process.env.TUMPEL_IMAGE_DIR ?? join(homedir(), "development", ".tmp", "tumpel-images"));
const FIRECRACKER_CI = "https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/20261111-778a26c0594c-0";
const LAUNCHPAD = "https://launchpad.net/ubuntu/+archive/primary/+files";
const UBUNTU_MIRRORS = {
  amd64: [
    "https://nl.archive.ubuntu.com/ubuntu",
    "https://archive.ubuntu.com/ubuntu",
    "https://mirrors.edge.kernel.org/ubuntu",
  ],
  arm64: ["https://ports.ubuntu.com/ubuntu-ports"],
};
const UBUNTU_SNAPSHOT = "https://snapshot.ubuntu.com/ubuntu";
const GIT_VERSION = "2.43.0-1ubuntu7.5";
const LIBCURL_VERSION = "8.5.0-2ubuntu10.16";
const GH_VERSION = "2.103.3";
const RECALL_VERSION = "0.44.0";
const RECALL_SOURCE_DIGEST = "54e8b769057938388f074b72086b009ba050fca06869281edf859d51560ef749";
const RECALL_PLUGIN_DIR = "/opt/tumpel/recall-plugin";
const SHED_VERSION = "0.1.2";
const FNM_VERSION = "1.39.0";
const RUSTUP_VERSION = "1.29.3";
const RUST_CHANNEL_DIGEST = "3051e859570f64a8c5acb9d09e87425db52c7d97287c67e8f6d57d7d34ef9258";
const PYTHON_BUILD = "20261110";
const NODE_HOME = "/opt/tumpel/node";
const RUST_COMPONENTS = ["clippy", "rustfmt"];

const PINS = {
  amd64: {
    target: "x86_64-unknown-linux-gnu",
    kernel: "0ee1eb9074bfe4d90b3a6c0d3ea9c7c7b8c7563e69796fd73e7801db83a67b9f",
    rootfs: "f84ec1241d88414f43c417319fbaa31751d1cf4298f127b004c0bee8d95885c8",
    git: "ed3a35ddf6bc131de8153dcbb66ffacb62285504d4fbb9ee8f6ef0507b71b77e",
    libcurl: "f3993897876cd03ea10941c9b364965ff95d0226459f31f6c5f5b93562c80798",
    gh: "4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d",
    recall: "63c2e089b8623b1a0e9711c658d60d9a6aa210ebc64d87f68e4a651110533212",
    shed: "76719fe0223cc2baef531477ad6a13160bcda60894da0e5a251efe5ec5505022",
    ltsNode: "5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864",
    fnm: "7807664f39d39fc518da1c35ba0181e4b3267603c4b1dedeb4b5fc6ae440a224",
    rustup: "b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55",
    python: "ad23d1b73fac26440b0306ae06911031344c49a90ec19716c8362e7fa40cae43",
  },
  arm64: {
    target: "aarch64-unknown-linux-gnu",
    kernel: "36640239c15df144c9defef7a74053413053de21469368e99472124e515ced80",
    rootfs: "fc6e9a413344b9ab7e3415598988a9a4a7fd8bd62fc49cf8ce5225ca3b7039b9",
    git: "10e1c3b8ae696529518a1b7e01b80caa1ee833d30845b684a1ef1b959bcd3a6c",
    libcurl: "057490ffc9901df7fe09913e381442fc7615bb972a1dc4198e38bcf840447e77",
    gh: "ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63",
    recall: "a6409e67ca07b8d003f2e0855bb3a5e531c51dbee0be9944c18b1bc49c2f76ca",
    shed: "7ca36d8d74a80468e630724638464857362f31e54c62e3010cfb4398d3f77972",
    ltsNode: "89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd",
    fnm: "4eaff58b2c5bf30d0934027572dd0b5bbb60d2a1af309230b53662d4b1d45599",
    rustup: "9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282",
    python: "d1367a6c3cd86a9e35712072841f1376859f3b47a2a54e224421a0f9fd169047",
  },
};
const FIRECRACKER_ARCH = { amd64: "x86_64", arm64: "aarch64" };
const FNM_ASSET = { amd64: "fnm-linux", arm64: "fnm-arm64" };
const HOST_ARCH = { x64: "amd64", arm64: "arm64" };

const ubuntuDeb = (arch, file, digest, component, source, snapshot) => {
  const [name, version] = file.split("_");
  const pool = `${source.startsWith("lib") ? source.slice(0, 4) : source[0]}/${source}/${file}`;
  return {
    name,
    version,
    url: `${LAUNCHPAD}/${file}`,
    digest,
    mirrors: [...UBUNTU_MIRRORS[arch], ...(snapshot ? [`${UBUNTU_SNAPSHOT}/${snapshot}`] : [])].map(
      (mirror) => `${mirror}/pool/${component}/${pool}`,
    ),
  };
};

const pinsFor = (arch) => {
  const pins = PINS[arch];
  const ci = `${FIRECRACKER_CI}/${FIRECRACKER_ARCH[arch]}`;
  return {
    arch,
    target: pins.target,
    kernel: { url: `${ci}/vmlinux-6.18.62`, digest: pins.kernel },
    rootfs: { url: `${ci}/ubuntu-24.04.squashfs`, digest: pins.rootfs },
    git: ubuntuDeb(arch, `git_${GIT_VERSION}_${arch}.deb`, pins.git, "main", "git"),
    libcurl: ubuntuDeb(arch, `libcurl3t64-gnutls_${LIBCURL_VERSION}_${arch}.deb`, pins.libcurl, "main", "curl"),
    gh: {
      name: "gh",
      version: GH_VERSION,
      url: `https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz`,
      digest: pins.gh,
    },
    recall: {
      name: "recall",
      version: RECALL_VERSION,
      url: `https://github.com/mvhenten/recall/releases/download/v${RECALL_VERSION}/recall-${FIRECRACKER_ARCH[arch]}-unknown-linux-musl.tar.xz`,
      digest: pins.recall,
    },
    recallPlugin: {
      name: "recall-plugin",
      version: RECALL_VERSION,
      url: `https://github.com/mvhenten/recall/releases/download/v${RECALL_VERSION}/source.tar.gz`,
      digest: RECALL_SOURCE_DIGEST,
    },
    shed: {
      name: "shed",
      version: SHED_VERSION,
      url: `https://github.com/mvhenten/shed/releases/download/v${SHED_VERSION}/shed-${FIRECRACKER_ARCH[arch]}-unknown-linux-musl`,
      digest: pins.shed,
    },
    ltsNode: {
      name: "node",
      version: LTS_NODE_VERSION,
      url: `https://nodejs.org/dist/v${LTS_NODE_VERSION}/node-v${LTS_NODE_VERSION}-linux-${NODE_ARCH[arch]}.tar.xz`,
      digest: pins.ltsNode,
    },
    fnm: {
      name: "fnm",
      version: FNM_VERSION,
      url: `https://github.com/Schniz/fnm/releases/download/v${FNM_VERSION}/${FNM_ASSET[arch]}.zip`,
      digest: pins.fnm,
    },
    uv: uvArchive(arch),
    rustup: {
      name: "rustup",
      version: RUSTUP_VERSION,
      url: `https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${pins.target}/rustup-init`,
      digest: pins.rustup,
    },
    rust: {
      name: "rust",
      version: RUST_VERSION,
      url: `https://static.rust-lang.org/dist/channel-rust-${RUST_VERSION}.toml`,
      digest: RUST_CHANNEL_DIGEST,
    },
    python: {
      name: "cpython",
      version: PYTHON_VERSION,
      url: `https://releases.astral.sh/github/python-build-standalone/releases/download/${PYTHON_BUILD}/cpython-${PYTHON_VERSION}%2B${PYTHON_BUILD}-${pins.target}-install_only_stripped.tar.gz`,
      digest: pins.python,
    },
    packages: UBUNTU_PACKAGES[arch].map((pin) => ubuntuDeb(arch, ...pin)),
  };
};
const STUB_INIT = `#!/bin/sh
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
fail() {
  echo "tumpel-init: $1 failed: $2" >&2
  exit 1
}
mountpoint -q /proc || mount -t proc proc /proc || fail proc "mounting /proc"
mountpoint -q /dev || mount -t devtmpfs devtmpfs /dev || fail dev "mounting /dev"
output=$(mount -t squashfs -o ro /dev/vdc /opt/tumpel/guest 2>&1) || fail guest "$output"
[ -x /opt/tumpel/guest/init ] || fail guest "the guest drive on /dev/vdc has no init"
exec /opt/tumpel/guest/init
`;

const GITCONFIG = `[core]
	bigFileThreshold = 64m
	deltaBaseCacheLimit = 32m
	packedGitLimit = 128m
	packedGitWindowSize = 32m
[pack]
	threads = 1
	windowMemory = 64m
	deltaCacheSize = 32m
[gc]
	auto = 0
[maintenance]
	auto = false
`;

const die = (message) => {
  console.error(`guest:image: ${message}`);
  process.exit(1);
};

const tool = (name) => {
  const found = [...(process.env.PATH ?? "").split(":"), "/usr/sbin", "/sbin"]
    .map((dir) => join(dir, name))
    .find((path) => existsSync(path));
  if (!found) die(`${name} is not installed. Install squashfs-tools, dpkg and unzip on the build machine.`);
  return found;
};

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"], ...options });
  if (result.status !== 0) die(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  return result;
};

const sha256 = (path) =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });

const fetchFirst = async (sources) => {
  for (const [index, url] of sources.entries()) {
    const next = sources[index + 1];
    const { status, body, failure } = await fetch(url)
      .then(async (response) => ({
        status: response.status,
        body: response.ok ? Buffer.from(await response.arrayBuffer()) : undefined,
      }))
      .catch((error) => ({ failure: error.cause?.message || error.message || String(error) }));
    if (body) return { url, body };
    const reason = failure ? `failed: ${failure}` : `answered ${status}`;
    const unavailable = status === undefined || status >= 500;
    if (!next && unavailable) die(`downloading ${url} ${reason}; run the build again later`);
    if (!next || (!unavailable && status !== 404))
      die(`downloading ${url} ${reason}; check the pinned URL in this script`);
    console.error(`guest:image: ${url} ${reason}, trying ${next}`);
  }
};

const download = async ({ url, digest, mirrors = [] }) => {
  const dir = join(OUT, "downloads");
  const path = join(dir, digest);
  if (existsSync(path) && (await sha256(path)) === digest) return path;
  mkdirSync(dir, { recursive: true });
  const fetched = await fetchFirst([...mirrors, url]);
  const staged = `${path}.part`;
  writeFileSync(staged, fetched.body);
  const actual = await sha256(staged);
  if (actual !== digest)
    die(`${fetched.url} has digest ${actual}, the script pins ${digest}; refusing a changed artifact`);
  renameSync(staged, path);
  return path;
};

const installGit = async (tree, pins) => {
  const dpkgDeb = tool("dpkg-deb");
  for (const deb of [pins.git, pins.libcurl]) run(dpkgDeb, ["-x", await download(deb), tree]);
  writeFileSync(join(tree, "etc/gitconfig"), GITCONFIG);
  const local = join(tree, "usr", "local");
  for (const { pin, compression, destination, member } of [
    { pin: pins.gh, compression: "-xzf", destination: local, member: "*/bin/gh" },
    { pin: pins.recall, compression: "-xJf", destination: join(local, "bin"), member: "*/recall" },
  ])
    run("tar", [
      compression,
      await download(pin),
      "-C",
      destination,
      "--strip-components=1",
      "--no-same-owner",
      "--wildcards",
      member,
    ]);
  if (pins.arch === HOST_ARCH[process.arch]) {
    const recall = join(local, "bin/recall");
    const version = run(recall, ["--version"], { stdio: ["ignore", "pipe", "inherit"] })
      .stdout.toString()
      .trim();
    if (version !== `recall ${RECALL_VERSION}`)
      die(`${version} does not match the pinned recall ${RECALL_VERSION}; check the release archive`);
    const listen = run(recall, ["listen", "--help"], { stdio: ["ignore", "pipe", "inherit"] }).stdout.toString();
    if (!listen.includes("Usage: recall listen"))
      die("the pinned recall binary has no listen daemon; check the release archive");
  }
  return [pins.git, pins.libcurl, pins.gh, pins.recall];
};

const unpackRootfs = async (tree, pins) => {
  run(tool("unsquashfs"), ["-no-xattrs", "-ignore-errors", "-q", "-n", "-d", tree, await download(pins.rootfs)], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (const dir of ["mnt", "rom", "overlay", "opt", "etc/tumpel", "usr/local/bin", "usr/local/sbin"]) {
    mkdirSync(join(tree, dir), { recursive: true });
  }
};

const hostPins = () => {
  const arch = HOST_ARCH[process.arch];
  if (!PINS[arch]) die(`no pins for the build machine architecture ${process.arch}; build images on amd64 or arm64`);
  return pinsFor(arch);
};

const installPackages = async (tree, pins) => {
  const dpkgDeb = tool("dpkg-deb");
  for (const deb of pins.packages) run(dpkgDeb, ["-x", await download(deb), tree]);
  for (const [link, target] of [
    ["cc", "gcc"],
    ["c++", "g++"],
    ["fd", "fdfind"],
  ])
    symlinkSync(target, join(tree, "usr/bin", link));
  return pins.packages;
};

const installNodeManager = async (tree, pins) => {
  const installation = `${FNM_DIR}/node-versions/v${LTS_NODE_VERSION}/installation`;
  mkdirSync(join(tree, installation), { recursive: true });
  run("tar", [
    "-xJf",
    await download(pins.ltsNode),
    "-C",
    join(tree, installation),
    "--strip-components=1",
    "--no-same-owner",
  ]);
  mkdirSync(join(tree, FNM_DIR, "aliases"), { recursive: true });
  symlinkSync(installation, join(tree, FNM_DIR, "aliases", "default"));
  run("cp", ["-al", join(tree, installation), join(tree, NODE_HOME)]);
  const bin = join(tree, "root/.local/bin");
  mkdirSync(bin, { recursive: true });
  run(tool("unzip"), ["-q", "-o", await download(pins.fnm), "fnm", "-d", bin]);
  chmodSync(join(bin, "fnm"), 0o755);
  return [pins.ltsNode, pins.fnm];
};

const installPython = async (tree, pins, host, work) => {
  const bin = join(tree, "root/.local/bin");
  mkdirSync(bin, { recursive: true });
  run("tar", ["-xzf", await download(pins.uv), "-C", bin, "--strip-components=1", "--no-same-owner"]);
  const runner = join(work, "uv");
  mkdirSync(runner, { recursive: true });
  run("tar", ["-xzf", await download(host.uv), "-C", runner, "--strip-components=1", "--no-same-owner"]);
  const key = `cpython-${PYTHON_VERSION}-linux-${FIRECRACKER_ARCH[pins.arch]}-gnu`;
  run(join(runner, "uv"), ["python", "install", "--no-bin", "--install-dir", join(tree, UV_PYTHON_DIR), key], {
    env: { ...process.env, UV_NO_CONFIG: "1", UV_CACHE_DIR: join(work, "uv-cache") },
  });
  const minor = PYTHON_VERSION.split(".").slice(0, 2).join(".");
  const python = `${UV_PYTHON_DIR}/${key}/bin/python${minor}`;
  if (!existsSync(join(tree, python))) die(`uv installed no ${python}; check PYTHON_VERSION against uv ${UV_VERSION}`);
  for (const name of [`python${minor}`, "python3", "python"]) symlinkSync(python, join(bin, name));
  return [pins.uv, pins.python];
};

const installRust = async (tree, pins, host, work) => {
  const cargoHome = join(tree, "root/.cargo");
  const rustupHome = join(tree, "root/.rustup");
  const runner = join(work, "rustup-init");
  copyFileSync(await download(host.rustup), runner);
  chmodSync(runner, 0o755);
  const { RUSTUP_TOOLCHAIN, ...environment } = process.env;
  run(
    runner,
    [
      "-y",
      "--no-modify-path",
      "--profile",
      "minimal",
      "--default-toolchain",
      RUST_VERSION,
      "--component",
      RUST_COMPONENTS.join(","),
      "--default-host",
      pins.target,
    ],
    { env: { ...environment, CARGO_HOME: cargoHome, RUSTUP_HOME: rustupHome } },
  );
  const bin = join(cargoHome, "bin");
  const proxies = readdirSync(bin);
  for (const name of proxies) rmSync(join(bin, name));
  copyFileSync(await download(pins.rustup), join(bin, "rustup"));
  chmodSync(join(bin, "rustup"), 0o755);
  for (const name of proxies.filter((name) => name !== "rustup")) linkSync(join(bin, "rustup"), join(bin, name));
  for (const name of readdirSync(cargoHome).filter((name) => name.startsWith("env"))) {
    const path = join(cargoHome, name);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(tree, ""));
  }
  for (const dir of ["downloads", "tmp"]) rmSync(join(rustupHome, dir), { recursive: true, force: true });
  return [pins.rustup, pins.rust];
};

const installRecallPlugin = async (tree, pins, work) => {
  const marketplace = join(tree, RECALL_PLUGIN_DIR);
  mkdirSync(marketplace, { recursive: true });
  run("tar", ["-xzf", await download(pins.recallPlugin), "-C", marketplace, "--strip-components=1", "--no-same-owner"]);
  const claude = installNpmNative(layerRecipe("ClaudeCode", HOST_ARCH[process.arch]).install, work);
  chmodSync(claude, 0o755);
  const home = join(work, "claude-home");
  mkdirSync(home, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  run(claude, ["plugin", "marketplace", "add", marketplace], { env });
  run(claude, ["plugin", "install", "recall@recall"], { env });
  const plugins = join(tree, "root/.claude/plugins");
  mkdirSync(dirname(plugins), { recursive: true });
  renameSync(join(home, ".claude/plugins"), plugins);
  for (const name of ["known_marketplaces.json", "installed_plugins.json"]) {
    const path = join(plugins, name);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(home, "/root").replaceAll(tree, ""));
  }
  return [pins.recallPlugin];
};

const relinkIntoGuest = (tree, dir) => {
  const links = run("find", [join(tree, dir), "-type", "l", "-lname", `${tree}/*`], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  for (const link of links.stdout.toString().split("\n").filter(Boolean)) {
    const target = readlinkSync(link).slice(tree.length);
    rmSync(link);
    symlinkSync(target, link);
  }
};

const installDevTools = async (tree, pins, work) => {
  mkdirSync(join(tree, "opt/tumpel"), { recursive: true });
  writeFileSync(join(tree, "usr/local/sbin/tumpel-cargo-build-config"), CARGO_BUILD_CONFIG, { mode: 0o755 });
  const prebuild = join(tree, "opt/tumpel/prebuild.mjs");
  const entry = join(dirname(fileURLToPath(import.meta.url)), "prebuild.mjs");
  await build({
    entryPoints: [entry],
    outfile: prebuild,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  });
  chmodSync(prebuild, 0o755);
  rmSync(join(tree, "etc/resolv.conf"), { force: true });
  writeFileSync(join(tree, "etc/resolv.conf"), "nameserver 1.1.1.1\nnameserver 9.9.9.9\n");
  const shed = join(tree, "usr/local/bin/shed");
  copyFileSync(await download(pins.shed), shed);
  chmodSync(shed, 0o755);
  const host = hostPins();
  const components = [
    pins.shed,
    ...(await installGit(tree, pins)),
    ...(await installPackages(tree, pins)),
    ...(await installNodeManager(tree, pins)),
    ...(await installPython(tree, pins, host, work)),
    ...(await installRust(tree, pins, host, work)),
    ...(await installRecallPlugin(tree, pins, work)),
  ];
  relinkIntoGuest(tree, "root");
  return components;
};

const stampUpdated = (tree) => {
  const { mtimeNs } = statSync(join(tree, "usr"), { bigint: true });
  for (const dir of ["etc", "var"]) writeFileSync(join(tree, dir, ".updated"), `TIMESTAMP_NSEC=${mtimeNs}\n`);
};

const packImage = async (work, tree, pins, out) => {
  run("chmod", ["-R", "u+rwX", tree]);
  const image = join(work, "image.squashfs");
  run(tool("mksquashfs"), [tree, image, "-comp", "zstd", "-all-root", "-mkfs-time", "0", "-noappend"]);
  const imageDigest = await sha256(image);
  const kernel = await download(pins.kernel);
  copyFileSync(kernel, join(out, `${pins.kernel.digest}.vmlinux`));
  renameSync(image, join(out, `${imageDigest}.squashfs`));
  return imageDigest;
};

const buildBase = async (pins) => {
  const out = join(OUT, "base");
  const work = join(OUT, `.build-${process.pid}`);
  const tree = join(work, "tree");
  mkdirSync(work, { recursive: true });
  mkdirSync(out, { recursive: true });
  try {
    await unpackRootfs(tree, pins);
    for (const dir of ["opt/harness", "opt/tumpel/guest"]) mkdirSync(join(tree, dir), { recursive: true });
    writeFileSync(join(tree, "usr/local/sbin/tumpel-init"), STUB_INIT, { mode: 0o755 });
    writeFileSync(join(tree, "etc/tumpel/base-layout"), `${BaseLayout.Version}\n`);
    const components = await installDevTools(tree, pins, work);
    stampUpdated(tree);
    const imageDigest = await packImage(work, tree, pins, out);
    const manifest = BaseImageManifestSchema.parse({
      imageDigest,
      kernelUrl: pins.kernel.url,
      kernelDigest: pins.kernel.digest,
      baseRootfsUrl: pins.rootfs.url,
      baseRootfsDigest: pins.rootfs.digest,
      baseLayoutVersion: BaseLayout.Version,
      components,
    });
    const manifestPath = join(out, `${imageDigest}.json`);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(manifestPath);
  } finally {
    run("chmod", ["-R", "u+w", work]);
    rmSync(work, { recursive: true, force: true });
  }
};

const checkSources = async (pins) => {
  const debs = [pins.git, pins.libcurl, ...pins.packages];
  const missing = [];
  for (const deb of debs) {
    let served = false;
    for (const mirror of deb.mirrors) if (!served) served = (await fetch(mirror, { method: "HEAD" })).ok;
    if (!served) missing.push(deb.url.split("/").at(-1));
  }
  if (missing.length > 0)
    die(
      `only Launchpad serves ${missing.join(", ")} for ${pins.arch}; refresh the Ubuntu package pins with the resolver`,
    );
  console.log(`a mirror or the snapshot service serves all ${debs.length} Ubuntu packages for ${pins.arch}`);
};

const main = async () => {
  const [name, arch = HOST_ARCH[process.arch]] = process.argv.slice(2);
  if (name !== "base" && name !== "sources") die("run npm run guest:image -- <base|sources> [amd64|arm64]");
  if (!PINS[arch]) die(`no pins for architecture ${arch}; pass amd64 or arm64`);
  const pins = pinsFor(arch);
  if (name === "sources") {
    await checkSources(pins);
    return;
  }
  if (!RELEASE_ARCHITECTURES.includes(arch)) die(disabledReason(arch));
  await buildBase(pins);
};

await main();
