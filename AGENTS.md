# Agent rules

Read `doc/adr/000-tenets.md` first. Its tenets bind every change. Tenet 0, build only what Tumpel has to own, goes before all others. Tenet 1, fail fast, follows it.

Always follow `rules/errors.md`, `rules/coding-standards.md` and `rules/architecture.md`.

- When changing a client or release workflow, follow `rules/client-compatibility.md`.
- When writing TypeScript, follow `rules/typescript.md`.
- When a change needs a new or changed type, follow `rules/typespec.md`.
- When changing a table, a migration or a stored record, follow `rules/data-modeling.md`.
- When storing data, adding a retry or adding an endpoint, follow `rules/storage.md`.
- When adding or changing an operation, an MCP tool, a CLI command or the host channel, follow `rules/api.md`.
- When writing or changing a test, follow `rules/tests.md`.
- When committing or opening a pull request, follow `rules/commits-and-prs.md`.
- When writing text a user reads, docs, an issue or a PR body, follow `rules/writing.md`.

## Connectors

The control plane is generic. Code never branches on a connector, a provider or a third-party product by name or id, and no file or module is named after one. Behaviour that one provider needs becomes a generic capability that any connector declares in its configuration or in the protocol, the TypeSpec in tumpel/protocol. A reviewer rejects a pull request that adds a product name to `packages/control-plane/src`.

## Commands

- `npm install` installs dependencies.
- `npm run check` runs every check. `npm run fix` formats.
- `npm test` runs the TypeScript tests.
- When you upgrade the protocol or any internal dependency, upgrade the single existing dependency and fix all the code and tests it breaks in the same pull request.

## Releases

Dashboard publishers must dispatch only after the checks workflow for the exact released main SHA completes successfully. The control plane queries that run once as provenance and refuses a missing, pending or unsuccessful run.

Dashboard dependency updates must use one bot pull request. Required checks, review and branch protection govern squash auto-merge; dependency updates must never commit directly to main.
