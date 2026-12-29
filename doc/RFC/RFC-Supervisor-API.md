| Field | Value |
| --- | --- |
| Status | Draft |
| Author | Matthijs van Henten |
| Date | 2026-12-29 |
| Reviewers | Matthijs van Henten |
| Related | [Tenets](../adr/000-tenets.md), [ADR 003](../adr/003-host-channel-dials-out-provider-agnostic.md), [RFC System Design](RFC-System-Design.md), [RFC Rate Limiting](RFC-Rate-Limiting.md) |

## Status

Draft, for review.

## Why hosts have an API of their own

Tumpel runs agent sessions on machines that its tenants own. Such a machine is a host. A program on it, the supervisor, runs the sessions and talks to Tumpel.

Tumpel has two main kinds of callers. People, and the agents that act for them, ask for something and wait for the answer. Hosts report every ten seconds, send everything their agents print, and wait for orders.

Behind one endpoint, both kinds share one budget, one sign-in and one release. A busy host can then use up what a person needs, and a change for one can break the other. So each kind has an endpoint of its own. People use the control plane API. Hosts use the supervisor API, which this document describes.

## Principles

- **P-1 One API does one thing.** The control plane API serves people, and the supervisor API serves hosts. Each has its own contract, its own capacity and its own releases. So neither can starve or break the other, and each changes on its own.
- **P-2 Each client has its own budget.** A client, such as a host, has a budget at each endpoint it uses. A host that passes its budget waits, while people and other hosts go on. Each tenant also has one limit, for what its people and agents send. Hosts don't count for it. The [rate limiting RFC](RFC-Rate-Limiting.md) holds the rules and the numbers.
- **P-3 The contract says who can call.** Each API has one way to sign in. Its TypeSpec declares that sign-in, and what a caller can do. The endpoint checks both, and everything behind it treats each request alike.
- **P-4 What comes in is answered, stored or queued.** Every request gets its reply, is stored durably, or goes on a durable queue as an event to handle later. When none of the three has happened, the call fails (tenet 1). Each piece of later work is retried and monitored on its own, while the host already has its answer. Work for a later moment goes through the clock.

## Business requirements

BR-1, BR-2 and BR-3 come before the others, in this order.

- **BR-1 An answer at once.** As a person, I want an answer at once when I start, steer or stop an agent, so I know what to do next.
- **BR-2 Nothing gets lost.** As a person, I want everything my agent did on a host to arrive, also after that host lost its network, so I can count on the work.
- **BR-3 One slow thing delays only itself.** As a person, I want my work to go on while another host is busy or a webhook is slow, so a problem elsewhere costs me no time.
- **BR-4 Each API changes on its own.** As a developer, I want to change and release one API by itself, so the callers of the other keep working.
- **BR-5 A host reaches its own work.** As a tenant's Owner, I want each host to reach only the sessions it runs, so I can add a machine without risk to the others.
- **BR-6 See what waits.** As an operator, I want to see what waits, what is retried and what failed for good, so I fix the cause before somebody misses the work.

## Functional requirements

- FR-1. A person who starts, steers or stops an agent gets the answer of its host within three seconds. When the host stays silent, the person hears that in the same time.
- FR-2. A steer that got no answer reaches the agent once its host is back, as long as the turn runs.
- FR-3. Each request of a host ends with its reply, with "stored", or with a failure that says what went wrong.
- FR-4. "Stored" means that the message is stored, and that the work it leads to is on the queue or at the clock.
- FR-5. After a break in its network, a host sends everything that waited.
- FR-6. A message that arrives twice counts once. The answer says what the host does next at that moment.
- FR-7. A host reads and changes its own boxes, and the turns it runs with their transcript lines and snapshots.
- FR-8. Later work that fails is tried again by itself, while all other work goes on.

## Non-functional requirements

- NFR-1. Each request counts against the budget that its sender has at that endpoint. The requests of a host don't count for the tenant's limit.
- NFR-2. Each API has its own release, and the other one keeps running meanwhile.
- NFR-3. The contract declares the sign-in, what a host can do and every refusal, in TypeSpec (tenet 5).
- NFR-4. The sign-in of hosts and the sign-in of people have separate code.
- NFR-5. Any copy of the supervisor API can answer any request. Everything it must remember is in storage.
- NFR-6. A host tries its connection until Tumpel answers, with a growing, random delay.

## Operational requirements

- OR-1. An operator sees what waits on each queue, and how old the oldest work is (BR-6).
- OR-2. Work that is being retried shows per queue, with its number of tries and the last reason (BR-6).
- OR-3. Work that was set aside after its last try shows per queue, with the reason (BR-6).
- OR-4. A tenant's Owner enrols a host with a one-time token, and can revoke the host (BR-5).

## Out of scope

- The queue's workers, the clock and the line of waiting turns on a host. [RFC System Design](RFC-System-Design.md) describes them.
- Budgets, with their numbers and rules.
- How people sign in.

## Design

A host sends facts and gets orders. The supervisor API checks which host sent a fact and whether that host's budget has room. It has the fact stored and answers. The work that follows runs from the queue. (NFR-1)

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 16, "rankSpacing": 28, "padding": 8}}}%%
flowchart TB
  H([Host]) -- "report, message" --> S[Supervisor API]
  S -- "answer, order" --> H
  S -- "transcript lines" --> F[(Files)]
  S -- "all other facts" --> T[Tenant object]
  T --> D[(Database)]
  T -- "work that follows" --> Q[[Queue]]
  T -- "work for later" --> C[Clock]
  C --> Q
```

### What a host sends and gets back

| A host sends | It gets back |
| --- | --- |
| a question for the current release | its version, and where to download it |
| its one-time token, to enrol | its identity |
| a report, every ten seconds | the boxes it must hold, open orders about boxes, the current release |
| a message, such as transcript lines or the end of a turn | "stored", and what to do next |
| a request for its orders | a connection on which each order arrives |

The host opens every connection itself, so it needs only a way out to the internet. A host is online when Tumpel had a report from it within the last thirty seconds. (FR-3)

### Signing

A machine makes a key pair when it enrols. The private key stays on the host, and Tumpel holds the public key. Two requests come before the key, and the contract marks both. Reading the current release is open, and enrolling takes a one-time token.

The host signs every other request: the method, the path, the time and the body. A signature is valid for five minutes, and works the same on every platform ([ADR 003](../adr/003-host-channel-dials-out-provider-agnostic.md)). The key shows which host sent the request. The tenant is the one that owns that host. A revoked host gets time to finish its turns, and is refused after that. (P-3, FR-7, OR-4)

### Storing before answering

The supervisor API writes transcript lines to files itself. It first checks that the turn runs on the host that signed. The tenant object makes the same check for every other message, and stores it. Each message carries the id of its turn, line, snapshot or box, so a second copy counts once. (FR-4, FR-6)

A host keeps a message on its disk until it hears "stored". It drops one only when the answer says that the message itself is wrong. After any other failure it sends the message again. After ten tries it opens a new connection and starts over. The messages of one session go in order, and sessions go side by side. (FR-5)

### What the queue takes over

A stored fact can lead to more work: wake a session, call a webhook, alert a device or ask a judge. Each piece goes on the queue as a message of its own, and then the host hears "stored". When the queue refuses it, the call fails and the host sends its message again.

A worker takes one piece at a time and retries that piece alone. So a webhook that hangs delays only itself. A piece that fails its last try is set aside with its reason. (FR-8, OR-3)

The queue and the clock come from the platform (tenet 0). The queue holds each piece, delivers it again after a failure, and shows what waits. Tumpel adds the reason of each failed try. (OR-1, OR-2)

A fact can also set a time, such as when a resting session is suspended. The tenant object gives that time to the clock before it answers the host. When the time comes, the clock puts the work on the queue. (P-4, FR-4)

### Orders to a host

An order tells a host what to do, such as start a turn or remove a box. For each host, one small object holds the connection for its orders. It passes an order on and brings back the answer.

A start, a steer or a stop of a running turn has three seconds, counted from the person's request. When a start gets no answer, it has failed, and the host gets a no when it asks to run that turn. A steer is stored before it goes out, so it goes out again when the host is back. An order about a box follows from what is stored. The answer to each report repeats it until the host has done it. (FR-1, FR-2)

## FAQ

### Why do agents use the API for people?

An agent that starts a session or sends a steer works for a person. It asks for something and waits for the answer, as a person does.

### What happens when the supervisor API restarts during a turn?

The agent goes on working in its box. The host sends its request again, and any copy of the API can answer it.

### What happens when a host loses its network?

Its messages wait on its disk while it tries to connect. After that it sends them all, each session in its own order.

### What happens when the time on a host is wrong?

Its requests are refused with that reason, because a signature holds for five minutes. The host goes on once its time is right.

### What happens when a webhook keeps failing?

The queue tries it ten times, with a growing delay. After that an operator finds it set aside, with the reason.

## Appendix: The contract in TypeSpec

The sign-in counts for the whole API. The two requests that come before the key say so:

```typespec
@service(#{ title: "Tumpel supervisor API" })
@useAuth(SignedByHost)
namespace SupervisorApi;

@doc("Ed25519 by the host's key, over the method, path, time and body.")
model SignedByHost is ApiKeyAuth<ApiKeyLocation.header, "Tumpel-Signature">;

model HostRequest {
  @path hostId: EntityId;

  @doc("Valid for five minutes.")
  @header("Tumpel-Signed-At")
  signedAt: offsetDateTime;
}

@route("/v1/hosts")
interface Hosts {
  @doc("Comes before the key, and takes a one-time token.")
  @route("/enrol")
  @useAuth(NoAuth)
  @post enrol(@body body: HostEnrol): EnrolledHost | ProblemResponse;

  @doc("A host reports about itself.")
  @route("/{hostId}/heartbeat")
  @post heartbeat(...HostRequest, @body body: HostReport):
    | HostStanding
    | ProblemResponse;

  @doc("The turn, snapshot or box belongs to this host. Any other is refused.")
  @route("/{hostId}/messages")
  @post message(...HostRequest, @body body: HostMessage):
    | MessageStored
    | MessageStoredWithReply
    | ProblemResponse;

  @doc("Opens the connection on which the host gets its orders.")
  @route("/{hostId}/orders")
  @get orders(...HostRequest): ChannelUpgrade | ProblemResponse;
}

@route("/v1/releases")
interface Releases {
  @doc("Comes before the key, and is open.")
  @route("/current")
  @useAuth(NoAuth)
  @get current(): ReleaseManifest | ProblemResponse;
}

@doc("The host has nothing to do next.")
model MessageStored {
  type: "MessageStored";
}

@doc("reply is what the host does next.")
model MessageStoredWithReply {
  type: "MessageStoredWithReply";
  reply: ControlMessage;
}
```

The tenant object gives an order through this internal contract. The caller passes a `HostOrder`, and the parts on the way hand it on unread:

```typespec
interface HostOrders {
  @doc("Waits until answerBy, three seconds after the person's request, and tries once.")
  order(hostId: EntityId, order: unknown, answerBy: utcDateTime):
    | OrderTaken
    | LineTurns
    | OrderRefused
    | OrderUnanswered;
}

model OrderTaken {
  type: "OrderTaken";
  orderId: EntityId;
}

@doc("The prompts that were asked for and still wait.")
model LineTurns {
  type: "LineTurns";
  orderId: EntityId;
  @maxItems(100) waiting: WaitingTurn[];
}
```

## Appendix: Terms used

The [system design RFC](RFC-System-Design.md) explains the words for the whole system, such as turn, box and tenant object.

| Term | Meaning |
| --- | --- |
| Endpoint | Where callers reach one API, with its own contract, sign-in and budget. |
| Contract | The TypeSpec that says what an API takes, from whom, and what it answers. |
| Platform | The cloud service that Tumpel runs on. |
| Report | What a host tells about itself every ten seconds. |
| Message | One fact from a host, such as transcript lines or the end of a turn. |
| Stored | The fact is in storage, and the work that follows is on the queue or at the clock. |
| Set aside | Kept apart after the last try, with the reason it failed. |
