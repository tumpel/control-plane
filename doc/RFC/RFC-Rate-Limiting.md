| Field     | Value                                                                                                                  |
| --------- | ---------------------------------------------------------------------------------------------------------------------- |
| Status    | Draft                                                                                                                  |
| Author    | Matthijs van Henten                                                                                                    |
| Date      | 2026-12-21                                                                                                             |
| Reviewers | Matthijs van Henten                                                                                                    |
| Related   | [Tenets](../adr/000-tenets.md), [RFC System Design](RFC-System-Design.md), [RFC Supervisor API](RFC-Supervisor-API.md) |

## Status

Draft, for review.

## Context

Rate limits find a client that misbehaves and stop it before it hurts others. Two rules hold:

1. Each client has its own budget at each endpoint, as large as such a client needs there.
2. A client that passes its budget never blocks another.

Tumpel counts at four endpoints. People and agents use the control plane API and the MCP server. GitHub and connectors send deliveries to the webhook URLs. Hosts have an API of their own, for the reasons in [RFC Supervisor API](RFC-Supervisor-API.md).

## Problem statement

One client that floods takes the room of everybody who shares its budget. On one deployment, all clients of a tenant shared 120 writes a minute. That budget refused 1,914 requests in two days. Clicks in one dashboard caused 1,013 of them, and loops on the command line caused 537. Running agents lost 362 calls for a token.

## Business requirements

- **BR-1 Others don't stop me.** As a person, I want to keep working while another client misbehaves, so somebody else's mistake costs me no time.
- **BR-2 Room for normal work.** As an agent, I want a budget that fits my busiest minute, so I finish my work without a refusal.
- **BR-3 Hear of a fault.** As an operator, I want a mail when requests are refused and a log that says which client sent them, so I can fix the cause without watching a screen.
- **BR-4 All output arrives.** As the person behind an agent, I want its full output, also after its host had to wait, so I can count on the work.
- **BR-5 Tenants apart.** As the operator of a shared deployment, I want a limit for each tenant, so one tenant leaves room for the others.

## Proposal

The platform in front of Tumpel counts the requests of each client at each endpoint, and refuses a client that is past its budget. On Cloudflare, the rate limiting of Workers does this. On a self-hosted setup, the Caddy proxy does it.

| Endpoint          | One client is                            | Why it has its own budget                         | Requests a minute |
| ----------------- | ---------------------------------------- | ------------------------------------------------- | ----------------- |
| Control plane API | a dashboard sign-in                      | A person sets the pace, page by page.             | 150               |
| Control plane API | a CLI device                             | Scripts use it, and a script can loop.            | 350               |
| Control plane API | an agent session                         | It works on its own and tests pages in a browser. | 750               |
| Control plane API | a turn, when a call carries only that    | Its box fetches tokens and messages by itself.    | 100               |
| MCP server        | an MCP sign-in or an agent session       | A model decides when to call.                     | 450               |
| Webhook URLs      | a GitHub App installation or a connector | Another service sets the pace.                    | 800               |
| Supervisor API    | a host                                   | It reports for all its sessions.                  | 500               |
| All endpoints     | an IP, when a request names no client    | A whole office can share one.                     | 300               |

Each tenant also has a limit of 2,000 requests a minute. It counts what its people and agents send, over both of their endpoints.

The count is rough, and a number changes with a deploy. In return, Tumpel stores no counts.

## Functional requirements

- FR-1. An agent session has a budget at the MCP server, besides the one at the control plane API.
- FR-2. When a client is refused, every other client works on.
- FR-3. When a tenant reaches its limit, every other tenant works on. So do its own hosts and webhooks.
- FR-4. Requests that are refused for a client's budget leave the tenant limit untouched.
- FR-5. Each refusal is a 429. It says which budget was passed and asks the client to try again after a minute.
- FR-6. A refused host keeps its messages and sends them again.
- FR-7. Each refused request leaves one log line with the endpoint, the tenant and the client. It never holds a token.
- FR-8. The operator gets a mail while clients are refused.
- FR-9. Every request counts, also a sign-up or one with a wrong credential.

## Non-functional requirements

- NFR-1. A refused request never reaches the tenant object.
- NFR-2. Normal work gets through a full working day without a refusal.

## Operational requirements

- OR-1. The operator sets all budgets in the deploy config (BR-2).
- OR-2. The operator finds the cause of each refusal. A budget goes up when the work turns out to be normal (BR-3).

## Out of scope

An exact count of what a tenant uses. The size of a request. The number of wake-up triggers, a constant in the code that counts what exists.

## Design

Each request first passes the budget of its client. Only then does a request of a person or an agent count for the tenant limit. (FR-4)

```mermaid
flowchart TB
  R[Request] --> C{Budget of the client<br/>at this endpoint}
  C -- used up --> X[429 RateLimited]
  C -- person or agent --> M{Limit of<br/>the tenant}
  C -- host or webhook --> T[Tumpel does the work]
  M -- used up --> X
  M -- room --> T
```

### Who the client is

The credential tells which client sends a request: a sign-in, a device, a session or a host. A GitHub delivery counts for its App installation. For a connector, the webhook URL counts. Without a valid credential, a request counts for its IP. (FR-1, FR-9)

An agent sends a signed token that holds its tenant and its session. Tumpel counts from that token, before it reads the tenant object. The box of an agent also fetches connector tokens, GitHub tokens and new messages. Those calls carry only the turn, so they count for that turn. (NFR-1)

### How the tenant limit fits the second rule

The budgets keep the clients of one tenant apart. The tenant limit bounds them together. An agent that floods both endpoints, with its turn, gets 1,300 requests a minute. That leaves 700 for the others. It takes more than one client that floods to reach the limit. The people and agents of that tenant then wait for the next minute. (FR-2, FR-3)

Hosts and webhooks stay outside the tenant limit. A host reports work that already runs, and a refused delivery is lost until somebody sends it again.

### How the operator hears of it

The control plane and the supervisor API write a `RequestRefused` line for each refused request, with `endpoint`, `tenantId`, `clientKind` and `clientId`. (FR-7)

A Cloudflare Monitor counts the new lines every 15 minutes and mails the operator when it finds one. Every budget lies above the busiest normal minute, so one refusal is reason enough. The mail gives the number of refusals, and the log line gives the client. While refusals go on, the mail comes back once a day. A flood that stops and returns can bring one sooner. A request without a client has `NoClient` as its `endpoint` and stays out of the mail, because scanners on the internet cause those. (FR-8)

### How Caddy counts the requests

Caddy's own download page includes the rate limit module, which the official Docker image lacks. Caddy sees a credential and not its kind, so the dashboard, the CLI and agents share one number for the whole API: 750, the highest of the three.

Caddy sees no tenant either, so one limit of 2,000 covers all people and agents together. It goes in a second `rate_limit` handler, after the one for the client. In a single handler, refused requests still use up the shared limit.

A webhook counts by its URL. A host counts by the id in its path, because each of its requests has a new signature. Everybody else counts by the credential itself, which must stay out of Caddy's log and its metrics. The setting `log_key` stays off, and so do the metrics of the module.

## Costs

- Cloudflare counts in each of its locations separately, so a client that works from two of them gets its budget twice.
- A new number takes 8 to 10 minutes from merge to the development deployment.
- Nothing caps the number of database rows that a client causes.
- A refusal can't give the exact moment to try again, so it asks for a full minute.
- Monitors are in beta. When Cloudflare ends them, the limits and the log lines stay and the mail stops.
- Caddy logs only the endpoint and the IP of a refused request. The operator sets up the mail in a tool of their own.
- Caddy can't tell a made-up credential from a real one. A flood of made-up ones meets only the shared limit, and then everybody waits.

## FAQ

I got a 429. What do I do?
: Wait a minute and send the request again. When it comes back, search your script or agent for a loop.

Can one person send more by using more clients?
: Yes, up to the limit of the tenant.

Why is a rough count enough?
: A loop sends far more than normal work. A rough count shows it too.

Why do reads and writes share one budget?
: A flood shows in the number of requests, whatever they do.

## Appendix: How the budgets are sized

Each budget lies two thirds above the busiest minute of normal work, rounded up to the next fifty. The numbers were measured on one deployment.

| Client                          | Busiest minute | What it did                                 | Budget |
| ------------------------------- | -------------- | ------------------------------------------- | ------ |
| Dashboard sign-in               | 84             | A person opened pages.                      | 150    |
| CLI device                      | 194            | A script tested a release.                  | 350    |
| Agent session at the API        | 423            | It tested the dashboard in a browser.       | 750    |
| Turn                            | 53             | Its box asked for new messages.             | 100    |
| Agent session at the MCP server | 251            | It asked a judge for rulings.               | 450    |
| All GitHub App installations    | 476            | GitHub sent the events of all repositories. | 800    |
| Host                            | 291            | It sent what its agents printed.            | 500    |

One script listed the sessions 402 times in 60 seconds, which is a loop. By the clock, that was 250 in one minute and 198 in the next. A loop that short can pass the budget of 350 without a refusal.

The tenant limit holds the 1,300 of one agent that floods and the 461 of the tenant's own busiest minute, rounded up to 2,000. The 300 for an IP is a choice, because a shared IP was not measured.

## Appendix: Alternatives considered

| Alternative                     | Why not                                                            |
| ------------------------------- | ------------------------------------------------------------------ |
| Cloudflare WAF rules            | They count by IP, except on the top Enterprise plan.               |
| Cloudflare's worldwide counting | Cloudflare has it in early access, and plans it for Workers later. |
| Cloudflare KV                   | It takes one write a second for each key.                          |
| A Durable Object or Redis       | They count exactly, and Tumpel then has to own and run them.       |

## Appendix: Terms used

| Term           | Meaning                                                         |
| -------------- | --------------------------------------------------------------- |
| Endpoint       | One part of Tumpel that takes requests, such as the MCP server. |
| Client         | One sign-in, device, session, turn, webhook source or host.     |
| Budget         | The requests a minute that one client can send to one endpoint. |
| Webhook source | A GitHub App installation or a connector.                       |
| Turn           | One prompt and the agent's work on it.                          |
| Box            | The virtual machine in which one session runs.                  |
| Host           | A machine of a tenant that runs agent sessions.                 |
| Tenant object  | The place that holds one tenant's data and decides about it.    |
