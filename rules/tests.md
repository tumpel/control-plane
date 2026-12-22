# Tests

1. TypeScript tests use `node:test`. A control-plane unit test sits next to its source as `src/<module>.test.ts`; other packages keep theirs in `test/*.test.ts`. `npm test` runs the TypeScript and script tests.
2. Before pushing, run the test files your change touches. CI runs the full suite on the self-hosted runner `tumpel-build`.
3. A test proves behaviour that is hard to get right without it: a parser, a limit, an ordering, a state machine.
4. Every bug fix ships with a regression test that fails before the fix and passes after it.
5. Never mock a library. Spy on one operation of the real client. End-to-end tests use no mocks.
6. Never test what the typecheck or the linter catches: a shape, a type, an export, a required field.
7. Never test a code path that no real input reaches.
8. A unit test feeds its own small inputs. It never reads live config.
9. Keep the input and the expected output visible in the test body. Repeat setup instead of hiding it in a helper. When fixture code is more than half the test, simplify the code under test.
10. Never skip a test. Fix it or delete it. Delete a low-value test when it breaks.
11. `packages/control-plane-test` tests the control plane over HTTP with the generated client from `@tumpel/openapi` and `openapi-fetch`, against the origin in `TUMPEL_API_URL`. It imports nothing from the control plane, and lint rejects such an import. Its `npm test` starts the Worker locally with `packages/control-plane/local/serve.ts`, which runs real Durable Objects, D1 and R2 in memory, runs the suite against the origin the server prints and stops the server. A `*.contract.test.ts` file runs against any target: `TUMPEL_API_URL=<origin> npm run test:target -w @tumpel/control-plane-test` runs only those files against that origin, and refuses to run when `TUMPEL_STAGE` is `prod`. A `*.local.test.ts` file needs a local stub or a receiver in the test runner, so it runs only against the local server.
12. A suite test creates its records through `packages/control-plane-seed`, which writes only through the generated client. Every name it creates starts with `ct-<runId>-<scope>-`: `TUMPEL_RUN_ID` is `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>` and the scope is 8 hex characters per test file. A test records each created ID in its run ledger before it asserts anything, and its `after` hook clears the ledger through the API. `npm run purge -w @tumpel/control-plane-seed -- --prefix ct-` removes what a crashed run left.
13. A contract test never calls a tenant-wide write, such as applying tenant config or setting limits, the session lifecycle or harness pins. It filters every list by its prefix, never waits on a lifecycle timer and leaves room under the tenant write limit. A local file with many writes starts its run in a tenant of its own, and gives a write-heavy scenario another one inside its test, so no tenant nears that limit.
