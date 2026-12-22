import { spawnSync } from "node:child_process";
import { readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const rootLinks = (tree) =>
  readdirSync(tree, { withFileTypes: true })
    .filter((entry) => entry.isSymbolicLink())
    .map(({ name }) => `/${name} -> ${readlinkSync(join(tree, name))}`);

export const unpackDeb = ({ name, version }, deb, tree) => {
  const before = rootLinks(tree);
  const script = 'dpkg-deb --fsys-tarfile "$1" | tar -x --keep-directory-symlink -C "$2"';
  const { status, signal } = spawnSync("bash", ["-o", "pipefail", "-c", script, "bash", deb, tree], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (status !== 0) throw new Error(`unpacking ${name} ${version} from ${deb} exited with ${status ?? signal}`);
  const after = new Set(rootLinks(tree));
  const replaced = before.filter((link) => !after.has(link));
  if (replaced.length > 0)
    throw new Error(`${name} ${version} replaced ${replaced.join(", ")}; pin a package that keeps the root symlinks`);
};
