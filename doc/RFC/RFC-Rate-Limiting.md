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

A limit is a signal. It shows behaviour that isn't meant to happen, such as a client that floods its tenant with writes. A limit far above normal use takes that view away, so limits go up in small steps. A soft limit gives room before the hard limit refuses. Work goes on while somebody finds the cause.

The control plane is a Cloudflare Worker in front of one Durable Object per tenant. People reach it from the dashboard, the CLI and MCP. Agent sessions call it from their boxes. Webhook sources send it deliveries, and each host keeps a channel open to it.

## Problem statement

One client that goes wrong stops everybody else in its tenant when they all share one limit. Nobody hears of it before the first refusal.

One deployment, measured for two days, gave each tenant a limit of 120 writes a minute. It refused 1,914 requests with 429 RateLimited. Archive clicks from one dashboard caused 1,013 of them, and command line loops caused 537. The boxes of running sessions lost 362 calls for a token.

Normal work of the whole tenant peaked at 45 writes a minute in those days. At a limit of 120 the clicks and the loops show. At 600 they pass unseen.

A limit that changes only with a deploy is slow to correct. One new write limit took up to 22 minutes after its release to reach a running tenant.

## Business requirements

- **BR-1 Work through a burst.** As a person or an agent, I want to keep working while another client floods the tenant, so someone else's traffic never stops me.
- **BR-2 Own limits.** As a tenant's Owner, I want to set the limits my clients run under, so they fit how my people and agents work.
- **BR-3 Change while it runs.** As the operator of a deployment, I want to change what tenants get without a deploy, so a limit that refuses normal work is right again within a minute.
- **BR-4 Retry at the right time.** As a client that gets refused, I want to know which limit I passed and when to try again, so I retry once, at the right moment.
- **BR-5 Bounded cost.** As the tenant's Owner, I want its total use capped per hour and per day, so all my clients together stay inside my budget.
- **BR-6 Hear it first.** As an Owner, I want to hear which client sends far more than normal, and with which calls, so I fix the cause before anybody is refused.
- **BR-7 Room to burst.** As an agent or a person who was quiet, I want to send a burst of work at once, so normal work never waits for a limit.

## Proposal

Every limit has a soft and a hard value. Passing the soft one refuses nothing. It leaves one signal that names the client and its calls. Only the hard one refuses.

A rate belongs to the client that sends the requests. A client is one session, CLI device, MCP sign-in, dashboard sign-in, webhook source or host. It has a rate a minute, and a burst it can send at once after a quiet time.

Usage budgets belong to the whole tenant. They cap what it costs, and their signal names the budget.

Every limit, default and ceiling is a stored value. An Owner sets the tenant's limits, up to the ceiling. An operator sets the defaults and the ceiling. Both do so in four places, without a deploy: the dashboard, the CLI, MCP and the REST API.

The control plane owns this work. It touches the Worker, the Tenant Durable Object, the host channel, the limits types in the protocol, the CLI and the dashboard.

The cost: the counts live in memory, so a restart gives every client a full burst again. In return, a count writes no row.

## Functional requirements

- FR-1. When one client is refused for its rate, every other client of the tenant keeps working.
- FR-2. After a quiet time a client sends its whole burst at once, and then keeps to its rate.
- FR-3. A request counts once, whatever its number of records.
- FR-4. Every limit that a person sets through the REST API, MCP, the CLI or the dashboard reads back in all four.
- FR-5. A refused request writes nothing. Its 429 names the client, the limit and when the next request fits.
- FR-6. An agent turn whose write is refused gets a wake when the next one fits. A session never has two such wakes waiting.
- FR-7. A host over its hard limit loses no output.
- FR-8. Passing a usage budget's soft value leaves a signal. Past the hard value, requests are refused until the budget renews.
- FR-9. An edge guard refuses a flood from one client before it reaches tenant data.
- FR-10. A client over a soft limit keeps working. The signal names that client and its calls, their number and the time span.
- FR-11. The next signal comes only after that client was quiet again.
- FR-12. A signal shows on the dashboard and in the event log, and reaches the foreman of its session.
- FR-13. An Owner's change counts from the next request, an operator's within about a minute.
- FR-14. Only a person changes limits. A session is refused.

## Non-functional requirements

- NFR-1. The edge guard's number is the only limit in the deployment config. Every other rate, burst, budget, default and ceiling is stored (tenet 12).
- NFR-2. Counting a request writes no row (tenets 9 and 10). A restart forgets the count.
- NFR-3. Each request is admitted once, before any of its work starts. An admitted request runs to its end.
- NFR-4. No timer or sweep produces a signal or cleans up a count. A count goes once its client was quiet long enough (tenet 11).
- NFR-5. The limits types come from the TypeSpec in the protocol, through `@tumpel/schemas` (tenet 5).
- NFR-6. Normal work gets no 429 over a full working day.

## Operational requirements

- OR-1. The operator changes limits in small steps, while the deployment runs (BR-3).
- OR-2. Owners change their tenant's limits without the operator, up to the ceiling (BR-2).
- OR-3. The tenant hears of a client over its soft limit before that client is refused (BR-6).
- OR-4. The operator reads each rate refusal in a metric, by limit and type of client (BR-1).

## Out of scope

The bulk editing endpoint, and the size of a request body.

## Design

Each client has two buckets for each of its rates, a soft one and a hard one. A bucket holds the burst and fills again at the rate a minute. Every served request takes one from both.

```mermaid
flowchart LR
  R[Request from a client] --> E{Edge guard<br/>fixed, per client}
  E -- flood --> X[429 RateLimited]
  E --> A{Tenant Durable Object<br/>admits it once}
  A -- hard bucket empty --> X
  A -- usage budget spent --> U[429 UsageLimitReached]
  A -- admitted --> S[Served to its end]
  A -- soft bucket empty --> L[Signal in the event log]
```

### Clients

The credential of a request names its client: the session of an agent turn, the CLI device, or the grant of an MCP or dashboard sign-in. Calls from a box count against its session. A webhook delivery counts against its GitHub App installation or its connector, once its signature is verified. No rate counts a sign-up or an OAuth callback, because neither has a client yet. (FR-1)

### Soft and hard

A request that finds the soft bucket empty is served and leaves the signal. One that finds the hard bucket empty is refused and takes nothing. No soft number lies above its hard one, so every refusal has a signal. The next signal follows only after the soft bucket was full again. Each signal counts from the moment that bucket was last full. That tells a short peak from a loop. (FR-2, FR-10, FR-11)

### Reads and writes

Each client has one limit for reads and one for writes. The route decides which one a request counts against. A GET reads. Every other route writes, except a short list that only reads, such as the config plan and the prebuild preview. (FR-3)

### Admission

Once the caller is known, the Worker asks the Tenant Durable Object whether the request can run. The object checks the client's hard bucket, then the usage budgets, and counts the request. (FR-3, NFR-3)

### Usage budgets

The object counts rows after the work and checks them before the next request, so one large request can go past a budget. When the rows read are spent, every request stops. When the rows written are spent, every route that is no GET stops. Reading the usage and changing the limits always work. The signal of a budget names no client, because Tumpel's own work also counts against it. (FR-8)

### Stored limits

The central D1 database holds the defaults, the ceiling and the limits each Owner set. A tenant runs under its Owner's values, and under the defaults of its tier for the rest. A number above the ceiling counts as the ceiling. The Tenant Durable Object reads its limits again after an Owner's change, and before a request once they are a minute old. A host channel does the same at a heartbeat. (FR-4, FR-13, NFR-1)

### Who changes limits

An operator is a person who is signed in to the tenant that the deployment config names, and who is an Owner of it. A session is never an operator. A change past the ceiling is refused, and so is a soft value past its hard one. (FR-14)

### Defaults

A soft default follows normal work, measured per client. Its rate is the busiest ten minutes, as an average a minute. Its burst is the busiest minute. Both round up to the next ten. A row budget takes the busiest hour, rounded up. The hard default for writes lies two thirds above the soft one. The other hard defaults leave more room, because GitHub never resends a refused delivery and a spent budget stops the whole tenant. (BR-6, OR-1)

### Refusals

A refusal reads, for example: "Session 4f6d5bf0 passed its hard limit of 70 writes at once and 40 a minute. Nothing of this request was written. Send it again after 2 seconds." `Retry-After` carries the same number. (FR-5, FR-6)

### Webhooks and hosts

A refused webhook delivery is not handled. GitHub does not send it again, so its trigger waits until somebody redelivers it. A refused host gets `FrameRateLimited` with the moment its next frame fits. It holds its frames until then and sends them again in order. The host channel counts the frames, and reports a passed soft limit to the tenant at once. (FR-7)

### After a restart

The Tenant Durable Object leaves memory at a deploy, at a restart of the runtime, and after about ten seconds without any request. Every client then has a full burst again. One that stayed over its soft limit can leave a second signal. (NFR-2)

### Edge guard

One Workers Rate Limiting binding is the edge guard. Cloudflare fixes its number at deploy. The guard lets one client send 30,000 requests a minute in each Cloudflare location. No settable rate goes above 5,000. The binding never says when it has room again, so its 429 asks for a full minute. (FR-9, NFR-1)

## Costs

Each request costs one extra call to the Tenant Durable Object, about 2 million a month on the measured deployment. A replay of its traffic gives 14 signals a day, one row each. An active tenant reads three rows a minute to pick up changed limits.

## FAQ

What does a signal ask of me?
: Read the calls it lists. Either the client does something wrong, or the soft value no longer fits normal work.

Why no rate for the whole tenant on top?
: One client drains a shared rate for everybody. The usage budgets cap the tenant's total cost.

Can one person send more by using more clients?
: Yes. Each client has its own rate, and the usage budgets bound the total.

Can an agent raise its own limit?
: A session never can. An agent that uses a person's MCP sign-in or CLI device counts as that person.

Why keep the counts in memory?
: A stored count adds a row to every request. For reads alone, the measured deployment then writes about 57,000 more rows a day, 18 percent.

## Appendix: Worked example

One session has a soft limit of 20 writes a minute with 40 at once, and a hard limit of 40 writes a minute with 70 at once. The numbers are an example.

| Moment         | The session sends       | What happens                                                         |
| -------------- | ----------------------- | -------------------------------------------------------------------- |
| 12:00:00       | 71 writes at once       | Write 41 leaves a signal. Write 71 gets a 429 with `Retry-After: 2`. |
| 12:00:02       | The refused write again | Served.                                                              |
| 12:01 to 12:05 | 30 writes a minute      | Served. The soft bucket never fills up, so no new signal follows.    |
| 12:05 to 12:07 | Nothing                 | The soft bucket is full again at 12:07.                              |
| 12:08          | 41 writes at once       | A new signal.                                                        |

## Appendix: Where limits change

| Who and what                              | REST API                                | MCP                                                            | CLI                                          | Dashboard     |
| ----------------------------------------- | --------------------------------------- | -------------------------------------------------------------- | -------------------------------------------- | ------------- |
| An Owner, the tenant's limits             | `GET` and `PUT /v1/limits`              | `tumpel_limits_get`, `tumpel_limits_set`                       | `tumpel limits get`, `set --file`            | Settings page |
| An operator, the defaults and the ceiling | `GET` and `PATCH /v1/deployment-limits` | `tumpel_deployment_limits_get`, `tumpel_deployment_limits_set` | `tumpel deployment-limits get`, `set --file` | Settings page |

A change names the limits it sets, and every other limit keeps its value. Each limit in a change is complete, with its soft and its hard value.

## Appendix: Data model draft

```typespec
@minValue(1)
@maxValue(5000)
scalar RateCount extends int32;

@doc("A bucket: it holds `burst` and fills again at `perMinute`.")
model Rate {
  perMinute: RateCount;
  burst: RateCount;
}

@doc("Neither number of `soft` passes the same number of `hard`.")
model RateLimit {
  soft: Rate;
  hard: Rate;
}

@doc("One usage budget of a tenant in each `window`. `soft` never passes `hard`.")
model UsageBudget {
  measure: TenantUsageMeasure;
  window: TenantUsageWindow;
  @minValue(1) soft: int64;
  @minValue(1) hard: int64;
}

@doc("Every limit one tenant runs under. Each client has its own buckets.")
model LimitsProfile {
  writes: RateLimit;
  reads: RateLimit;
  webhookDeliveries: RateLimit;
  hostFrames: RateLimit;
  @maxItems(32) usage: UsageBudget[];
}

@doc("The limits a deployment gives its tenants. An operator changes them while it runs.")
model DeploymentLimits {
  defaultTier: TenantTier;

  @doc("What a Free tenant runs under, and the most it may set.")
  free: LimitsProfile;

  @doc("What a Configured tenant runs under until its Owner sets a limit.")
  configured: LimitsProfile;

  @doc("The most an Owner of a Configured tenant may set, soft and hard alike.")
  ceiling: LimitsProfile;
}
```

## Appendix: Terms used

| Term                  | Meaning                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------- |
| Client                | One session, CLI device, MCP sign-in, dashboard sign-in, webhook source or host.          |
| Soft limit            | The value that leaves a signal when a client passes it.                                   |
| Hard limit            | The value that refuses what goes past it.                                                 |
| Signal                | One event that says who passed a soft limit, and with which calls.                        |
| Rate                  | The number of requests a minute a client can keep sending.                                |
| Burst                 | The number of requests a client can send at once after a quiet time.                      |
| Bucket                | The token bucket behind a rate. It holds the burst and fills again at the rate.           |
| Usage budget          | A cap on what the whole tenant uses per hour or per day.                                  |
| Default               | The value a tenant runs under until its Owner sets one.                                   |
| Ceiling               | The highest soft and hard values an Owner can set, chosen by the operator.                |
| Operator              | A person who is an Owner of the tenant that the deployment config names.                  |
| Edge guard            | The Workers Rate Limiting binding that checks a request before the Tenant Durable Object. |
| Tenant Durable Object | The Cloudflare Durable Object that holds one tenant's data.                               |
