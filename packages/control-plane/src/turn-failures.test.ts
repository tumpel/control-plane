import assert from "node:assert/strict";
import { test } from "node:test";
import { cloneFailureOf } from "./turn-failures.ts";

const URL = "https://github.com/acme/app/";

const FAILURES = [
  ["Other", `fatal: unable to access '${URL}': Could not resolve host: github.com`, "RepositoryUnreachable", "Stopped"],
  ["Refused", `fatal: unable to access '${URL}': Empty reply from server`, "RepositoryUnreachable", "Stopped"],
  [
    "Other",
    `fatal: unable to access '${URL}': The requested URL returned error: 503`,
    "RepositoryUnreachable",
    "Stopped",
  ],
  ["Other", "error: RPC failed; curl 18 transfer closed\nfatal: protocol error", "RepositoryUnreachable", "Stopped"],
  ["Refused", "fatal: credential helper '!f() {}' told us to quit", "RepositoryUnreachable", "Stopped"],
  ["TimedOut", "git was stopped after 120 s", "RepositoryUnreachable", "Stopped"],
  ["Refused", `fatal: repository '${URL}' not found`, "RepositoryCloneFailed", "Failed"],
  ["Refused", `fatal: Authentication failed for '${URL}'`, "RepositoryCloneFailed", "Failed"],
  [
    "Refused",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "RepositoryCloneFailed",
    "Failed",
  ],
  [
    "Other",
    `fatal: unable to access '${URL}': The requested URL returned error: 403`,
    "RepositoryCloneFailed",
    "Failed",
  ],
  [
    "Other",
    "error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403",
    "RepositoryCloneFailed",
    "Failed",
  ],
  ["Other", "fatal: Not possible to fast-forward, aborting.", "RepositoryCloneFailed", "Stopped"],
  ["DirectoryNotEmpty", "the directory holds files but no repository", "RepositoryCloneFailed", "Stopped"],
] as const;

for (const [cause, detail, reason, sessionState] of FAILURES) {
  test(`a clone that reports "${detail}" fails the turn ${reason} and leaves the session ${sessionState}`, () => {
    assert.deepEqual(cloneFailureOf(cause, detail), { reason, sessionState });
  });
}
