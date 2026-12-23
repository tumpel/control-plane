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

Normal work of the whole tenant peaked at 45 writes a minute in those days. The command line loops reached 430. At a limit of 120 they show. At 600 they pass unseen.

The same deployment refused normal work a wake-up trigger three times in one day. A session sets such a trigger to be woken by a review, a CI run or a merge.

A limit that changes only with a deploy is slow to correct. One new write limit took up to 22 minutes after its release to reach a running tenant.

## Business requirements

- **BR-1 Work through a burst.** As a person or an agent, I want to keep working while another client is refused, so somebody else's mistake costs me no time.
- **BR-2 Own limits.** As a tenant's Owner, I want to set the limits my clients run under, so they fit how my people and agents work.
- **BR-3 Change while it runs.** As the operator of a deployment, I want to change what tenants get without a deploy, so a limit that refuses normal work is right again within a minute.
- **BR-4 Retry at the right time.** As a client that gets refused, I want to know which limit I passed and when to try again, so I retry once, at the right moment.
- **BR-5 Bounded cost.** As the tenant's Owner, I want its total use capped per hour or per day, so all my clients together stay inside my budget.
- **BR-6 Hear it first.** As an Owner, I want to hear which client sends far more than normal, and with which calls, so I fix the cause before anybody is refused.
- **BR-7 Room to burst.** As an agent or a person who was quiet, I want to send a burst of work at once, so normal work never waits for a limit.
- **BR-8 No missed wake.** As an agent that waits for a review, I want to know when my wake-up trigger is refused, so my work never stops unnoticed.

## Proposal

Every limit has a soft and a hard value. Passing the soft one refuses nothing. It leaves one signal. Only the hard one refuses.

A rate belongs to the client that sends the requests. A client is one session, CLI device, MCP sign-in, dashboard sign-in, webhook source or host. It has a rate a minute, and a burst it can send at once after a quiet time. The signal of a rate names the client and its calls.

Usage budgets belong to the whole tenant. They cap what it costs, and their signal names the budget.

A limit can also bound what exists. Wake-up triggers have one per session and one for the whole tenant. Their signal names the sessions that hold the largest share.

Every limit, default and ceiling is a stored value. An Owner sets the tenant's limits, within the bounds of its tier. An operator sets the defaults and those bounds. Both do so in four places, without a deploy: the dashboard, the CLI, MCP and the REST API.

One fixed guard at the edge is the exception. It also bounds sign-ups and other requests that name no client.

The control plane owns this work. It touches the Worker, the Tenant Durable Object, the host channel, the limits types in the protocol, the CLI and the dashboard.

The cost: the counts live in memory, so a restart gives every client a full burst again. In return, a count writes no row.

## Functional requirements

- FR-1. A client refused for its rate stops no other client.
- FR-2. A quiet client sends its whole burst at once, then keeps to its rate.
- FR-3. One request counts once, whatever its number of records.
- FR-4. Limits set in one of the four places read back in all four.
- FR-5. Nothing of a refused request is written. A 429 names the limit, the client and when the next request fits.
- FR-6. An agent turn gets one wake for its refused writes, when the next one fits.
- FR-7. A host over its hard limit loses no output.
- FR-8. A usage budget signals at its soft value and refuses at its hard one.
- FR-9. Every endpoint has a limit, also before anyone signs in.
- FR-10. A client over a soft rate keeps working. The signal says who passed which limit, with the calls, their number and the time span.
- FR-11. The next signal comes only after the client was quiet.
- FR-12. Signals show on the dashboard and in the event log. A subscribed foreman gets those of its sessions.
- FR-13. An Owner's change counts from the next request. An operator's change, or one for a connected host, takes about a minute.
- FR-14. Only a person changes limits.
- FR-15. An Owner reads their own value beside the one that counts.
- FR-16. A raised limit never extends a client's wait. A lowered one gives no second burst.

## Non-functional requirements

- NFR-1. The edge guard's number is the only limit in the deployment config. Every rate, burst, trigger limit, budget, default and ceiling is stored (tenet 12).
- NFR-2. Counting a request against a rate writes no row (tenets 9 and 10). A restart forgets that count.
- NFR-3. A client's request is admitted once, before any of its work starts. An admitted request runs to its end. The recovery route is exempt.
- NFR-4. No timer or sweep produces a signal or cleans up a count. A count goes once its client was quiet long enough (tenet 11).
- NFR-5. The limits types come from the TypeSpec in the protocol, through `@tumpel/schemas` (tenet 5).
- NFR-6. Normal work gets no 429 over a full working day.

## Operational requirements

- OR-1. The operator raises limits in small steps, while the deployment runs (BR-3).
- OR-2. Owners change their tenant's limits without the operator, as far as its tier allows (BR-2).
- OR-3. The tenant hears of a client over its soft limit before that client is refused (BR-6).
- OR-4. The operator reads each rate refusal in a metric, by limit and type of client (BR-1).

## Out of scope

A limit close to normal use for requests without a client. Settings that limit no requests, usage or wake-up triggers, such as the size of a request body. The bulk editing endpoint.

## Design

Each client has two buckets for each of its rates, a soft one and a hard one. A bucket holds the burst and fills again at the rate a minute. Every served request takes one from both.

```mermaid
flowchart LR
  R[Request] --> E{Edge guard<br/>fixed, very high}
  E -- flood --> X[429 RateLimited]
  E -- names no client --> S[Served to its end]
  E -- names a client --> A{Tenant Durable Object<br/>admits it once}
  A -- hard bucket empty --> X
  A -- usage budget spent --> U[429 UsageLimitReached]
  A -- admitted --> S
  A -- soft bucket empty --> L[Signal in the event log]
```

### Clients

The credential of a request names its client: the session of an agent turn, the CLI device, or the grant of an MCP or dashboard sign-in. Calls from a box count against its session. A webhook delivery counts against its GitHub App installation or its connector, once its signature is verified. A sign-up or an OAuth callback names no client, so only the edge guard counts it. (FR-1, FR-9)

### Soft and hard

The first request that finds the soft bucket empty leaves the signal. One that finds the hard bucket empty is refused and takes nothing. No soft number lies above its hard one, so the signal comes before the first refusal, or with it. The next signal follows only after the soft bucket was full again. Each signal counts from the moment that bucket was last full. That tells a short peak from a loop. (FR-2, FR-10, FR-11)

### Reads and writes

Sessions, devices and sign-ins have one limit for reads and one for writes. Webhook sources have one for deliveries, and hosts have one for frames. The route decides whether a request reads or writes. A GET reads. Every other route writes, except a short list that only reads, such as the config plan and the prebuild preview. (FR-3)

### Admission

Once the caller is known, the Worker asks the Tenant Durable Object whether the request can run. The object checks the client's hard bucket, then the usage budgets, and counts the request. The recovery route skips this, because a tenant held at a restore point refuses every call. (FR-3, NFR-3)

### Usage budgets

The whole tenant shares its budgets. The object counts rows after the work and checks them before the next request, so one large request can go past a budget. A GET still runs when only the writes are spent. Reading the usage and changing the limits always work. Host frames and Tumpel's own work never stop at a budget. Their rows still count, so the signal of a budget names no client. (FR-8)

### Wake-up triggers

These limits count the triggers that wait for a GitHub or connector event to wake a session. A Schedule trigger never counts. The limit per session keeps one session from taking the room of the whole tenant. Only a call that adds triggers signals or gets refused. A lowered limit leaves existing triggers in place. The next signal waits until the count falls to half the soft value.

A refused call sets nothing. Its 409 gives the count and the limit. The session hears it in its own turn, and once more when that turn ends without the trigger. (BR-8)

### Stored limits

The central D1 database holds the defaults, the ceiling and the limits each Owner set. A tenant runs under its Owner's values, and under the defaults of its tier for the rest. The ceiling bounds a Configured tenant. The Free preset bounds a Free tenant, and also holds its defaults. A number above the bound counts as the bound. The Owner's own value stays stored, and a read shows both. It counts again when the bound rises. (FR-4, FR-15, NFR-1)

### A changed limit

The Tenant Durable Object reads its limits again after an Owner's change, and before a request once they are a minute old. A host channel reads its limit when the host connects, and at a heartbeat once that value is a minute old. A client keeps what is left in its buckets, up to the new burst. From then on they fill at the new rate. A client with both buckets full gets the whole new burst. (FR-13, FR-16)

### Who changes limits

An operator is a person who is signed in to the tenant that the deployment config names, and who is an Owner of it. A session is never an operator. A change past the bound is refused, and so is a soft value past its hard one. (FR-14)

### Defaults

Every default follows from normal work. The soft default is the busiest normal use. Each next value lies two thirds above the one before: the hard default, the highest soft value an Owner can set, and the highest hard value. The budgets of a Free tenant follow Cloudflare's free plan instead. (BR-6, OR-1)

### Refusals

A refusal reads, for example: "Session 4f6d5bf0 passed its hard limit of 70 writes at once and 40 a minute. Nothing of this request was written. Send it again after 2 seconds." `Retry-After` carries the same number. The first refused write of a turn sets its wake for that moment. Later refusals leave that wake alone. (FR-5, FR-6)

### Webhooks and hosts

A refused webhook delivery is not handled. GitHub does not send it again, so its trigger waits until somebody redelivers it. A refused host gets `FrameRateLimited` with the moment its next frame fits. It holds its frames until then and sends them again in order. The host channel counts the frames, and reports a passed soft limit to the tenant at once. (FR-7)

### After a restart

The Tenant Durable Object leaves memory at a deploy, at a restart of the runtime, and after about ten seconds without any request. Every client then has a full burst again. One that stayed over its soft limit can leave a second signal. The same holds for a host that connects again. (NFR-2)

### Edge guard

One Workers Rate Limiting binding is the edge guard. Cloudflare fixes its number at deploy: 30,000 requests a minute for one client in each Cloudflare location. A connector delivery counts by its webhook URL, and a request without a client by the IP it comes from. No settable rate or burst goes above 5,000, so a stored limit always refuses first. (FR-9, NFR-1)

## Costs

Each request costs one extra call to the Tenant Durable Object, about 2 million a month on the measured deployment. A replay of its traffic gives 14 signals a day, one row each. To pick up changed limits, an active tenant reads three rows a minute and each connected host reads four.

## FAQ

What does a signal ask of me?
: Read the calls it lists. Either the client does something wrong, or the soft value no longer fits normal work. For a usage budget, the operator's metrics show which calls used it.

Why no rate for the whole tenant on top?
: One client drains a shared rate for everybody. The usage budgets cap the tenant's total cost.

Can one person send more by using more clients?
: Yes. Each client has its own rate, and the usage budgets bound the total.

Can an agent raise its own limit?
: A session never can. An agent that uses a person's MCP sign-in or CLI device counts as that person.

Why keep the counts in memory?
: A stored count adds a row to every request. For reads alone, the measured deployment then writes about 57,000 more rows a day, 18 percent. The price is a full burst after a restart.

## Appendix: Worked example

One session has a soft limit of 20 writes a minute with 40 at once, and a hard limit of 40 writes a minute with 70 at once. The numbers are an example.

| Moment         | The session sends       | What happens                                                         |
| -------------- | ----------------------- | -------------------------------------------------------------------- |
| 12:00:00       | 71 writes at once       | Write 41 leaves a signal. Write 71 gets a 429 with `Retry-After: 2`. |
| 12:00:02       | The refused write again | Served.                                                              |
| 12:01 to 12:05 | 30 writes a minute      | Served. The soft bucket never fills up, so no new signal follows.    |
| 12:05 to 12:07 | Nothing                 | The soft bucket is full again at 12:07.                              |
| 12:08          | 41 writes at once       | A new signal.                                                        |

## Appendix: A limit that changes while a client works

The new rate also counts for the time since the last request that was served.

| The client                                | What it has after the change                                     |
| ----------------------------------------- | ---------------------------------------------------------------- |
| Has both buckets full                     | The whole new burst.                                             |
| Has one full bucket and one that is not   | What each bucket holds, within the new burst.                    |
| Waits after a refusal, and the rate rises | The same bucket, which fills faster. Its request fits sooner.    |
| Works on, and the burst drops             | No more than the new burst. A lower limit gives no second burst. |

A change leaves no signal by itself, and no refusal comes without one. One gap is accepted. When somebody lowers a burst and raises it again within seconds, a client whose buckets were full in the meantime has a second burst.

## Appendix: How a default is worked out

Rates and bursts round up to the next ten. The example is a client that sends 114 writes in its busiest ten minutes and 42 in its busiest minute.

| Value              | How it follows                                                                       | Rate a minute | Burst |
| ------------------ | ------------------------------------------------------------------------------------ | ------------- | ----- |
| Soft default       | The rate is the average of the busiest ten minutes. The burst is the busiest minute. | 20            | 50    |
| Hard default       | Two thirds above the soft default.                                                   | 40            | 90    |
| Highest soft value | Two thirds above the hard default.                                                   | 70            | 150   |
| Highest hard value | Two thirds above the highest soft value.                                             | 120           | 250   |

A row budget starts from the busiest hour of the tenant and takes the same steps. So does a limit on wake-up triggers, from the highest number that normal work needs at once. A Free tenant gets the same rates and trigger limits. Its budgets are what Cloudflare's free plan includes, with the soft value at 80 percent.

## Appendix: What a spent budget stops

| Request                                                                       | Writes or rows written are spent | Requests or rows read are spent |
| ----------------------------------------------------------------------------- | -------------------------------- | ------------------------------- |
| A GET                                                                         | Runs.                            | Refused.                        |
| Any other route, the calls of a box and webhook deliveries included           | Refused.                         | Refused.                        |
| Reading the usage, and reading or changing the limits                         | Runs.                            | Runs.                           |
| Host frames, live events, outgoing webhooks and the work Tumpel starts itself | Never stops. Its rows count.     | Never stops. Its rows count.    |

The refusal says when the budget starts again, which can take hours. An Owner raises a spent budget up to the bound of the tier, and an operator raises it past that. The control plane stores the count once a minute, so a restart loses the last minute at worst. One large request that passes both values leaves both events, `UsageNearLimit` and `UsageLimitReached`.

## Appendix: What the edge guard counts by

| Request                                                                                           | Counts by                                                  |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| From a signed-in client                                                                           | The client.                                                |
| From a box                                                                                        | The turn.                                                  |
| A GitHub delivery                                                                                 | The GitHub App installation.                               |
| A connector delivery                                                                              | The webhook URL, which names the tenant and the connector. |
| Any other, such as a sign-up, a sign-in page, an OAuth call, a host connect or a release download | The IP it comes from.                                      |

The number lies far above normal use, because it takes a deploy to change. The binding never says when it has room again, so its 429 asks for a full minute.

Clients can share one IP, so a signed-in client counts on its own. A request with a wrong credential or a wrong GitHub signature is refused by that check, and nothing counts it. A delivery that belongs to no tenant counts here and against no rate.

## Appendix: Where limits change

| Who and what                              | REST API                                | MCP                                                            | CLI                                          | Dashboard     |
| ----------------------------------------- | --------------------------------------- | -------------------------------------------------------------- | -------------------------------------------- | ------------- |
| An Owner, the tenant's limits             | `GET` and `PUT /v1/limits`              | `tumpel_limits_get`, `tumpel_limits_set`                       | `tumpel limits get`, `set --file`            | Settings page |
| An operator, the defaults and the ceiling | `GET` and `PATCH /v1/deployment-limits` | `tumpel_deployment_limits_get`, `tumpel_deployment_limits_set` | `tumpel deployment-limits get`, `set --file` | Settings page |

A change names the limits it sets, and every other limit keeps its value. Each limit in a change is complete, with its soft and its hard value. The usage budgets are one limit, so a change to them names the whole list. An Owner can also reset the tenant to its defaults.

A change that names no limit is refused. An operator can always lower the ceiling, also below a default or a value that an Owner set. Everybody who is signed in can read the defaults and the ceiling.

A read of the tenant's limits returns `limits`, the values that count, and `own`, the values an Owner set. It also returns the 20 latest signals.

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

@doc("One usage budget of a tenant in each `window`. Once `hard` is used up, new requests are refused. `soft` never passes `hard`.")
model UsageBudget {
  measure: TenantUsageMeasure;
  window: TenantUsageWindow;
  @minValue(1) soft: int64;
  @minValue(1) hard: int64;
}

@minValue(1)
@maxValue(1000)
scalar WakeTriggerCount extends int32;

@doc("The number of wake-up triggers that can exist at once. `soft` never passes `hard`.")
model WakeTriggerLimit {
  soft: WakeTriggerCount;
  hard: WakeTriggerCount;
}

@doc("Every limit one tenant runs under. Each client has its own buckets. A usage budget counts the whole tenant.")
model LimitsProfile {
  writes: RateLimit;
  reads: RateLimit;
  webhookDeliveries: RateLimit;
  hostFrames: RateLimit;
  @maxItems(32) usage: UsageBudget[];
  wakeTriggersPerSession?: WakeTriggerLimit;
  wakeTriggersPerTenant?: WakeTriggerLimit;
}

@doc("The limits a deployment gives its tenants. An operator changes them while it runs.")
model DeploymentLimits {
  @doc("The tier a new tenant gets. An existing tenant keeps its tier.")
  defaultTier: TenantTier;

  @doc("What a Free tenant runs under, and the most its Owner may set, soft and hard alike.")
  free: LimitsProfile;

  @doc("What a Configured tenant runs under until its Owner sets a limit.")
  configured: LimitsProfile;

  @doc("The most a Configured tenant runs under and the most its Owner may set, soft and hard alike. It does not bound a Free tenant.")
  ceiling: LimitsProfile;
}
```

## Appendix: Terms used

| Term                  | Meaning                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| Client                | One session, CLI device, MCP sign-in, dashboard sign-in, webhook source or host.               |
| Soft limit            | The value that leaves a signal and refuses nothing.                                            |
| Hard limit            | The value that refuses what goes past it.                                                      |
| Signal                | One event that says which client, usage budget or sessions passed a soft limit.                |
| Rate                  | The number of requests a minute a client can keep sending.                                     |
| Burst                 | The number of requests a client can send at once after a quiet time.                           |
| Bucket                | The token bucket behind a rate. It holds the burst and fills again at the rate.                |
| Usage budget          | A cap on what the whole tenant uses per hour or per day.                                       |
| Wake-up trigger       | Wakes a session when a GitHub or connector event arrives, such as a review.                    |
| Default               | The value a tenant runs under until its Owner sets one.                                        |
| Tier                  | Free or Configured. It decides the defaults of a tenant and its bounds.                        |
| Free preset           | The defaults of a Free tenant, and the highest values its Owner can set.                       |
| Ceiling               | The highest soft and hard values of a Configured tenant, chosen by the operator.               |
| Operator              | A person signed in as an Owner of the tenant that the deployment config names.                 |
| Edge guard            | The Workers Rate Limiting binding that counts a request before the Tenant Durable Object does. |
| Tenant Durable Object | The Cloudflare Durable Object that holds one tenant's data.                                    |
