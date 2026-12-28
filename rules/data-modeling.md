# Data modeling

Storage is SQLite: one central D1 database (`packages/control-plane/migrations`) and one Durable Object database per tenant, host and metrics store (`migrations/tenant`, `migrations/host`, `migrations/metrics`).

1. Each tenant has its own database. The central database holds what sign-in and routing need to find the tenant, the schedules of the clock, and one row for each turn's transcript. A schedule and a transcript row carry the tenant's id.
2. A schema change is a new numbered migration file. Never edit a migration that has shipped.
3. Every new field is mandatory: `NOT NULL` in SQL and no `?` in TypeSpec, and no nullable foreign keys. A quantity that is added up starts at zero. Anywhere else a sentinel value is not allowed: when a field needs a null, make it mandatory or drop it.
4. Data that is always read together stays in one table. The parts that nobody filters, sorts, joins or adds up go into an object or an array in a JSON column of that table. A part gets its own table or index only when a query reads it by itself.
5. Give each record type its own table. Never one table with a `kind` column.
6. The schema enforces integrity: `PRIMARY KEY`, `UNIQUE`, `CHECK` and `REFERENCES`. Never write an app-side check the schema can hold.
7. A reference holds a stable id. The human-readable name lives in its own column.
8. Two records with their own queries link through a junction table that holds only ids.
9. An external reference gets a deterministic id (UUID v5 from the system and the external value).
10. Guard a concurrent write with a conditional update on `updated_at`.
11. Filter in the query. A handler never fetches more rows than it uses.
12. A column is the snake_case form of its TypeSpec name: `tenantId` is `tenant_id`.
13. New tenant migrations may only create tables and add columns, and rebuild an index under the same name when the previous release's queries can still use it. They must preserve existing tables, columns and rows so the previous Worker can run after a rollback. Never rewrite a table or backfill rows in a tenant migration.
