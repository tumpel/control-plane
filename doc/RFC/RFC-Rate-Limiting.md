| Field     | Value                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Status    | Draft                                                                                                                              |
| Author    | Matthijs van Henten                                                                                                                |
| Date      | 2026-12-21                                                                                                                         |
| Reviewers | Matthijs van Henten                                                                                                                |
| Related   | [Tenets](../adr/000-tenets.md), [ADR 010](../adr/010-bulk-data-out-of-the-database.md), [ADR 011](../adr/011-session-lifecycle.md) |

## Status

Draft, for review by Matthijs van Henten.

## Context

The control plane API is a Cloudflare Worker in front of one Durable Object per tenant. Every request passes rate checks before it touches tenant data. At the edge, Workers Rate Limiting bindings count requests and writes per tenant. Webhook deliveries have their own edge limit per webhook source. Behind the edge, the Tenant Durable Object keeps one write count per tenant in a one minute window. It also checks the tenant's usage budgets of requests, rows read and rows written. The supervisor API has its own edge limit, which counts the requests of hosts per IP address. The deployment config, `TUMPEL_LIMITS`, holds the defaults and a ceiling. Tenant owners set their own limits within that ceiling.

## Problem statement

One busy client stops every person and agent of a tenant from writing for up to a minute. The refusal comes back each minute for as long as the burst lasts. Every write limit counts the whole tenant, so the busy client shares one budget with everyone else.

On 2026-12-06 from 21:41 UTC, sessions archived one by one at about four a second. They used up the tenant's budget of 120 writes a minute. The dashboard host page and MCP persona edits were then refused with 429 RateLimited.

On 2026-12-21, a batch of writes on the dev tenant got this answer: "tenant 13648761-0cbe-413a-9edf-989c480ef4dd sent more than 120 writing requests in a minute; nothing of this request was written. Retry after 60 seconds, and send fewer requests a minute".

That answer always says 60 seconds, even when the minute is nearly over. The edge write limit is 120 in the binding config, whatever the tenant sets. The webhook delivery rate is a constant in code.

## Business requirements

- **BR-1 Work through a burst.** As a person or an agent at work in a tenant, I want to keep writing while another client sends a burst, so someone else's traffic never stops my work.
- **BR-2 Own limits.** As a tenant's owner, I want to set the rates my clients run under, so they fit how my people and agents work.
- **BR-3 Defaults in config.** As the operator of a deployment, I want every limit to start from a default in deployment config, so I change a limit without a code change.
- **BR-4 Retry at the right time.** As a client that gets refused, I want to know which client hit the limit and when it can write again, so I retry once, at the right moment.
- **BR-5 Bounded cost.** As a tenant owner, I want the tenant's total use capped per hour and per day, so all my clients together stay inside my budget.

## Proposal

A rate belongs to the client that sends the requests. A quota belongs to the tenant.

The client of a request is the credential it signs in with: the session of an agent turn, a CLI device, an MCP sign-in grant, or a dashboard sign-in. A person in the dashboard and an agent acting for that person through MCP are two clients. Each of them gets its own rate.

Every client gets the same write rate, and the tenant picks that number. The tenant's own storage keeps the counts. One guard at the edge counts every request per tenant and client, at a ceiling the operator sets. It stops a flood before the flood reaches the tenant.

Usage budgets stay tenant-wide. They cap what the tenant costs, whatever its number of clients.

A refusal tells the client when its own minute ends.

Every limit starts as a default in the deployment config. Tenants change their values within the ceiling.

The control plane owns this work. It touches the edge guard, the Tenant Durable Object, the limits types in the protocol and the 429 answer.

The cost: a tenant whose clients all write at once writes more in total each minute. Only the RowsWritten budget caps that total. In return, a burst stops only its sender.

## Functional requirements

- FR-1. When one client of a tenant is refused for its write rate, every other client of that tenant still writes in the same minute.
- FR-2. Each client makes up to the tenant's writes per minute in each minute.
- FR-3. A request counts as one write against its client, whatever its number of records. The rows it reads and writes count against the tenant's usage budgets.
- FR-4. A tenant owner reads and sets writes per minute through the API and MCP. The value reads back on both. A value above the deployment ceiling is refused.
- FR-5. A refused request gets 429 RateLimited. Its Retry-After is the number of seconds left in its client's minute. Its detail names the client and the tenant. Nothing of the request is written.
- FR-6. A refused agent turn gets a wake at the end of its client's minute.
- FR-7. A webhook source is its own client. Its deliveries never count against the write rate of a person or a session.
- FR-8. Usage budgets apply per tenant, in Hour and Day windows. The built-in presets carry no Minute budget.
- FR-9. Every request counts against a per-client request ceiling that the operator sets. A request over that ceiling is refused before it reaches tenant data.

## Non-functional requirements

- NFR-1. Every rate limit comes from the deployment config or the tenant's limits profile. Code holds no rate as a number.
- NFR-2. A write count lives in the Tenant Durable Object's SQLite storage. It survives an eviction of the object.
- NFR-3. The count and the write it admits commit in the same Durable Object call.
- NFR-4. Rate counting keeps rows of the current minute only (tenet 11).
- NFR-5. A read writes no row to tenant storage (tenets 9 and 10).
- NFR-6. The limits types come from the TypeSpec in the protocol, through `@tumpel/schemas` (tenet 5).

## Operational requirements

- OR-1. The operator sets the defaults and the ceiling in deployment config, and changes them with a deploy (BR-3).
- OR-2. Tenant owners change their own rates without the operator (BR-2).
- OR-3. The refused client is the only party told about a refusal, through its 429 answer (BR-4).

## Out of scope

- The bulk editing endpoint. This RFC states only how a bulk write counts.
- Body size bounds. They cap the size of one request to protect Worker memory, and they are no rate.

## Design

Rates count per client. Quotas count per tenant.

```mermaid
flowchart LR
  R[Request from a client] --> E{Edge guard<br/>per tenant and client}
  E -- over the ceiling --> X[429 RateLimited]
  E -- read --> Q{Tenant usage budgets<br/>Hour and Day}
  E -- write --> D{Client's writes<br/>this minute}
  D -- over the limit --> X
  D --> Q
  Q -- over budget --> U[429 UsageLimitReached]
  Q --> S[Served]
```

### Client identity

The control plane builds a Caller from the credential of every request. The Caller carries a client id: the session id of an agent turn, the device id of a CLI device, the grant id of an MCP grant, or the dashboard sign-in. A webhook delivery takes its webhook source as its client. This meets FR-1 and FR-7.

### Writes per client

The Tenant Durable Object counts writes in the `client_write_windows` table in its SQLite storage. Each write adds one to its client's row for the current minute, in the same call that serves it. When a new minute starts, its first write deletes the rows of earlier minutes. The limit for each client is `writesPerMinute` in the tenant's limits profile. The Durable Object is the one place that checks a write. This meets FR-2, FR-3 and NFR-2 to NFR-4.

### Edge guard

The `TENANT_READ_RATE` binding counts every request, keyed by tenant and client. Its limit is `readsPerMinute` in `TUMPEL_LIMITS`, set by the operator. Reads are counted only here, because a count in the Durable Object costs a row write per read. This meets FR-9 and NFR-5.

### Quotas

The per-client rate controls bursts. So the built-in presets hold Hour and Day budgets only. The RowsWritten budget bounds what all clients of a tenant write together. This meets FR-8 and BR-5.

### Webhooks and hosts

The `WEBHOOK_RATE` binding counts deliveries per webhook source and tenant. Its limit is the webhook delivery rate in `TUMPEL_LIMITS`. The supervisor API has its own edge guard, which counts the requests of hosts per IP address. This meets FR-7 and NFR-1.

### Refusal

The Durable Object takes Retry-After from the end of the client's window. A detail reads, for example: "the MCP grant `<id>` of tenant `<id>` sent more than 120 writes in a minute". A refused turn stores its wake for that same moment, as every refused turn does. This meets FR-5 and FR-6.

## Costs

Each write adds one row write to `client_write_windows`. The table holds one row for each client that wrote this minute. A read adds no storage. The edge guard counts in Cloudflare's rate limiter.

## FAQ

Why no write limit for the whole tenant on top?
: A tenant-wide rate is one budget that a single client drains. The RowsWritten budget caps the tenant's total cost.

Can one person write more by using more clients?
: Yes. Each client has its own rate. The usage budgets bound the tenant's total.

Why not count reads per client in the Durable Object?
: Every read then costs a stored row (tenets 9 and 10). The edge guard bounds reads per client at no storage cost.

Why not keep the count in memory?
: Cloudflare evicts a Durable Object at any time, and its memory goes with it. SQLite storage keeps the count through an eviction.

Does a bulk request cost one write?
: Yes, one write against its client's rate. Its rows land in the tenant's usage budgets.

Why can a tenant not set the edge guard?
: A Workers Rate Limiting binding takes its limit from the deployment config. That guard protects the platform. The tenant's own policy is `writesPerMinute`.

Why does the 429 name the client?
: The reader learns which credential is busy. Every other client of the tenant keeps writing.

## Appendix: Data model draft

The Tenant Durable Object holds this table:

```sql
CREATE TABLE client_write_windows (
  client_id TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  writes INTEGER NOT NULL
);
```

The protocol changes the doc comment of one field and adds one field. Its name is a draft.

```typespec
model TenantLimitsProfile {
  @doc("Requests a minute each client of the tenant may send that change its state.")
  @minValue(1)
  writesPerMinute: int32;
}

model ControlPlaneLimits {
  @doc("Signed webhook deliveries a minute one webhook source may send for one tenant: binding WEBHOOK_RATE.")
  @minValue(1)
  webhookDeliveriesPerMinute: int32;
}
```

The Caller in the control plane has a `clientId` field.

## Appendix: Rollout

1. The protocol change ships first, in a release of `@tumpel/schemas`.
2. Next, the control plane bumps `@tumpel/schemas`, adds the table and counts writes per client. This change keys the edge guard by tenant and client, reads the webhook rate from `TUMPEL_LIMITS` and sets Retry-After per client. It drops the Minute budget from the built-in presets. The control plane then stops reading `TENANT_WRITE_RATE` and the in-memory write window.
3. A later deploy removes the `TENANT_WRITE_RATE` binding from the deployment config.

## Appendix: Terms used

| Term                  | Meaning                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| Client                | The credential a request signs in with: a turn's session, a device, a grant or a dashboard sign-in. |
| Caller                | Who sent a request, as the control plane records it.                                                |
| Rate                  | A cap on the writes of one client in one minute.                                                    |
| Quota                 | A usage budget of the whole tenant, per Hour or Day.                                                |
| Ceiling               | The highest value a tenant can set, chosen by the operator.                                         |
| Edge guard            | The Workers Rate Limiting binding that checks every request before the Durable Object.              |
| Tenant Durable Object | The Cloudflare Durable Object that holds one tenant's data.                                         |
| `TUMPEL_LIMITS`       | The deployment config that holds the default limits and the ceiling.                                |
