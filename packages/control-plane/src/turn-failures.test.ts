import assert from "node:assert/strict";
import { test } from "node:test";
import { cloneFailureOf, layerFault, setupTurnFault } from "./turn-failures.ts";

const URL = "https://github.com/acme/app/";
const CLONE = "cloning https://github.com/acme/app with GITHUB_TOKEN failed (exit status: 128); git reported:";
const PULL = "git pull --quiet --ff-only in /root/workspace failed (exit status: 1); git reported:";
const START = "/opt/tumpel/prebuild.mjs start in /root/workspace";

const UNREACHABLE = "RepositoryUnreachable";
const OTHER = "RepositoryCloneFailed";

const FAILURES = [
  ["Other", `${PULL} fatal: unable to access '${URL}': Could not resolve host: github.com`, UNREACHABLE],
  ["Refused", `${CLONE} fatal: unable to access '${URL}': Empty reply from server`, UNREACHABLE],
  ["Other", `${CLONE} fatal: unable to access '${URL}': The requested URL returned error: 503`, UNREACHABLE],
  ["Other", `${CLONE} error: RPC failed; curl 18 transfer closed\nfatal: protocol error`, UNREACHABLE],
  ["Refused", `${CLONE} tumpel: no GitHub token\nfatal: credential helper '!f() {}' told us to quit`, UNREACHABLE],
  [
    "Other",
    `git reset --quiet --hard 1a2b3c in /root/workspace failed (exit status: 128); git reported: fatal: unable to access '${URL}': Could not resolve host: github.com`,
    UNREACHABLE,
  ],
  ["TimedOut", "cloning https://github.com/acme/app did not finish within 120 s", UNREACHABLE],
  ["Refused", `${CLONE} remote: Repository not found.\nfatal: repository '${URL}' not found`, OTHER],
  ["Other", `${PULL} fatal: repository '${URL}' not found`, OTHER],
  ["Refused", `${CLONE} fatal: Authentication failed for '${URL}'`, OTHER],
  ["Refused", `${CLONE} fatal: could not read Username for 'https://github.com': terminal prompts disabled`, OTHER],
  ["Other", `${CLONE} fatal: unable to access '${URL}': The requested URL returned error: 403`, OTHER],
  ["Other", `${CLONE} error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`, OTHER],
  ["Other", `${PULL} fatal: Not possible to fast-forward, aborting.`, OTHER],
  ["Other", `${CLONE} smudge filter: The requested URL returned error: 403`, OTHER],
  ["DirectoryNotEmpty", "the harness working directory /root/workspace holds files but no repository", OTHER],
  [
    "Other",
    `PostStartFailed: ${START} failed (exit status: 1); /opt/tumpel/prebuild.mjs reported: curl: (22) The requested URL returned error: 403`,
    OTHER,
  ],
  [
    "Other",
    `PostStartFailed: ${START} failed (exit status: 1); /opt/tumpel/prebuild.mjs reported: cloning\nfatal: repository '${URL}' not found`,
    OTHER,
  ],
  ["TimedOut", `${START} did not finish within 90 s (cloneSeconds of the harness)`, OTHER],
] as const;

for (const [cause, detail, reason] of FAILURES) {
  test(`${cause} with "${detail}" fails the turn ${reason}`, () => {
    assert.equal(cloneFailureOf(cause, detail), reason);
  });
}

test("a setup turn whose guest connection dropped is no fault of the build", () => {
  assert.equal(setupTurnFault("HarnessExited", "the guest connection dropped mid-turn: early eof."), "Host");
});

test("a layer that is too large or that the box cannot pack is the build's fault, and one the host cannot store is not", () => {
  const full = "mksquashfs /upper /layer -quiet in /state failed (exit status: 1): No space left on device";
  const late =
    "mksquashfs /upper /layer -quiet in /state did not finish before the capture's deadline (turnSeconds of the prebuild's turn)";
  assert.equal(layerFault("UpperDirectoryUnreadable", full), "Build");
  assert.equal(layerFault("UpperDirectoryUnreadable", late), "Build");
  assert.equal(layerFault("LayerTooLarge", "the layer is larger than 5 GiB"), "Build");
  assert.equal(layerFault("UpperDirectoryUnreadable", "staging the snapshot's 9 bytes: the disk is full"), "Host");
  assert.equal(layerFault("UploadExpired", "the upload URLs expired"), "Host");
});
