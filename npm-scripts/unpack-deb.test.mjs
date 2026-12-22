import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { unpackDeb } from "./unpack-deb.mjs";

const PIN = { name: "liblzo2-2", version: "2.10-2build4" };

const setup = (t, writePayload) => {
  const work = mkdtempSync(join(tmpdir(), "unpack-deb-"));
  t.after(() => rmSync(work, { recursive: true }));
  const payload = join(work, "payload");
  mkdirSync(join(payload, "DEBIAN"), { recursive: true });
  writeFileSync(
    join(payload, "DEBIAN/control"),
    "Package: fixture\nVersion: 1\nArchitecture: all\nMaintainer: none\nDescription: fixture\n",
  );
  writePayload(payload);
  const deb = join(work, "e859aca2");
  assert.equal(spawnSync("dpkg-deb", ["--root-owner-group", "--build", payload, deb]).status, 0);
  const tree = join(work, "tree");
  mkdirSync(join(tree, "usr/lib"), { recursive: true });
  symlinkSync("usr/lib", join(tree, "lib"));
  return { deb, tree };
};

test("a package that ships files under /lib lands in /usr/lib and keeps the symlink", (t) => {
  const { deb, tree } = setup(t, (payload) => {
    mkdirSync(join(payload, "lib"));
    writeFileSync(join(payload, "lib/liblzo2.so.2"), "");
  });
  unpackDeb(PIN, deb, tree);
  assert.equal(readlinkSync(join(tree, "lib")), "usr/lib");
  assert.deepEqual(readdirSync(join(tree, "usr/lib")), ["liblzo2.so.2"]);
});

test("a package that replaces a root symlink fails the build", (t) => {
  const { deb, tree } = setup(t, (payload) => symlinkSync("opt/lib", join(payload, "lib")));
  assert.throws(() => unpackDeb(PIN, deb, tree), /liblzo2-2 2\.10-2build4 replaced \/lib -> usr\/lib/);
});
