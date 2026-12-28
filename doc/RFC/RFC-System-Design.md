| Field | Value |
| --- | --- |
| Status | Draft |
| Author | Matthijs van Henten |
| Date | 2026-12-28 |
| Reviewers | Matthijs van Henten |
| Related | [Tenets](../adr/000-tenets.md), [ADR 003](../adr/003-host-channel-dials-out-provider-agnostic.md), [ADR 010](../adr/010-bulk-data-out-of-the-database.md), [ADR 012](../adr/012-conditions-judged-after-a-turn.md), [RFC Session Lifecycle](RFC-Session-Lifecycle.md), [RFC Rate Limiting](RFC-Rate-Limiting.md) |

## Status

Draft, for review by Matthijs van Henten.

## Context

Tumpel runs agent sessions on machines that its tenants own. Such a machine is a host. A session is one conversation with an agent. A turn is one prompt and the agent's work on it. On each host a program, the supervisor, runs every session in a box of its own. Everything that Tumpel itself runs is the control plane. It decides which host runs a turn, and it remembers how each turn went.

Two kinds of callers reach the control plane. People, and the agents that act for them, want an answer at once. Hosts report all day and send every line that an agent prints. Each kind has an API of its own, made for what it needs. This RFC describes the two APIs, what lies behind them, and how work travels between them.

## Business requirements

- **BR-1 An answer at once.** As a person, I want a start, a steer and a stop to succeed or fail within seconds, so I know what to do next.
- **BR-2 Nothing gets lost.** As a person, I want the output of my agent to arrive after its host lost the network for a while, so I can count on the work.
- **BR-3 Others keep moving.** As a person, I want a slow webhook or a busy host to delay only itself, so my own work goes on.
- **BR-4 On time.** As a person who sets a schedule, I want it to ring at its time, so work starts while I am away.
- **BR-5 At home in more than one place.** As an operator, I want to choose the technology behind each part, so Tumpel runs where I need it.

## Summary

The control plane API serves people. It handles each request while the caller waits. A start, a steer or a stop goes straight to the host and is answered within three seconds.

The supervisor API serves hosts. It checks each request by itself, stores what the host sent and answers "stored".

Behind both stands the tenant object. It holds the data of one tenant and makes every decision about it, one at a time.

Work that has to wait has three places. A turn waits in the line on its host. Work that follows from an event waits on the queue. Work for a later moment waits at the clock. The database holds facts.

The parts talk through contracts written in TypeSpec. The cost is more parts to deploy. In return, each part does one thing, and a fault stays where it happens.

## Functional requirements

- FR-1. The answer to a person's request tells how the request ended.
- FR-2. A host answers a start, a steer or a stop within three seconds, counted from the person's request. After three seconds the request fails with one message.
- FR-3. A turn that a host has taken runs once its session is free and the host has room. A restart of the host keeps its line.
- FR-4. Turns of one session run in the order they came. Prompts that wait for the same session run as one turn.
- FR-5. The control plane stores what a host sends before it answers "stored". The same message a second time changes nothing.
- FR-6. A turn reads Completed once all its lines and the snapshot after it are stored.
- FR-7. Every listener hears about the end of a turn by itself: a session, a webhook, a device or a judge.
- FR-8. A schedule rings at its time or shortly after. When Tumpel was down at that time, it rings once afterwards.
- FR-9. A person reads a transcript from any line, also while the turn runs.
- FR-10. A person can read and stop a turn that waits.

## Non-functional requirements

- NFR-1. Every call has a timeout.
- NFR-2. Every retry waits a growing, random delay. Work on the queue gets ten tries. A host tries until it has an answer.
- NFR-3. Each handler does one thing.
- NFR-4. Any copy of the supervisor API can answer any request. It keeps everything it must remember in storage.
- NFR-5. The database holds a fixed, small number of rows for each host, session and turn (tenet 10).
- NFR-6. The sign-in of hosts and the sign-in of people have separate code.
- NFR-7. Every contract is written in TypeSpec, in Tumpel's own words (tenet 5).
- NFR-8. The host keeps the order of its line. The control plane makes every decision about a turn (tenet 2).

## Operational requirements

- OR-1. Work that fails its last try is set aside with its reason, and the operator finds it there (BR-3).
- OR-2. A tenant's Owner enrols a host with a one-time token, and can revoke the host.
- OR-3. A developer starts every part on one machine with one command, behind the same contracts (BR-5).

## Out of scope

- How a box and its snapshots work.
- The timeouts of a session at rest. [RFC Session Lifecycle](RFC-Session-Lifecycle.md) sets them.
- Rates and budgets. [RFC Rate Limiting](RFC-Rate-Limiting.md) sets them.
- The sign-in of people.

## Design

A request is answered at once, and a fact is stored at once. Everything else waits in the line, on the queue or at the clock.

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 16, "rankSpacing": 28, "padding": 8}}}%%
flowchart TB
  P([People, agents]) --> CA[Control<br/>plane API]
  H([Hosts,<br/>each with its line]) <--> SA[Supervisor<br/>API]
  CA --> T[Tenant object]
  SA <--> T
  SA --> D[(Database<br/>and files)]
  T --> D
  T --> C[Clock]
  T --> Q[[Queue]]
  C --> Q
  Q --> W[Workers]
  W --> O([Webhooks,<br/>devices, judges])
```

### The control plane API

**What it does.** It serves the dashboard, the CLI, the MCP server and the sessions themselves. It checks who calls, has the tenant object make the change, and answers. People who watch a session get its events and lines live.

**Rule.** Every request is finished when it is answered. Start, steer and stop travel straight to the host and back.

**Why.** A person who reads "taken" or "failed" knows where they stand. A failure gives one message, and the person decides what comes next (tenet 1).

### The supervisor API

**What it does.** It is the only door for hosts. The host opens every connection, so its network needs no open port.

| A host sends | It gets back |
| --- | --- |
| its one-time token, to enrol | its identity |
| a report, every ten seconds | the boxes it is meant to hold, open orders about boxes, the current release |
| a message, such as lines or the end of a turn | "stored", and what to do next |
| a request for its orders | a connection on which each order arrives |

**Rule.** Every request stands on its own. The host signs it with a private key that stays on the host, and Tumpel holds the public key. "Stored" means that it is stored.

**Why.** Any copy of the API can take any request, so a restart in the middle of a turn costs the host one more try. Transcript lines are most of the traffic. The supervisor API writes them to files itself, which leaves the tenant object free for decisions. It passes every other message on, and the tenant object checks it.

A host keeps a message on its disk until it hears "stored". It sends the messages of one session in order, and sessions run side by side. A host is online when Tumpel heard from it in the last thirty seconds.

For each host, one small object holds the connection on which orders go down. It passes an order on, waits for the answer and stores nothing. A start, a steer or a stop that finds no connection fails for the person at once. An order about a box follows from what is stored, so the answer to the next report repeats it until the host has done it.

### The internal contracts

**What they do.** Each contract says what one part may ask of another.

| Contract | What one part asks of another |
| --- | --- |
| Orders | The tenant object gives a host one order and waits for the answer. |
| Hosts | The supervisor API has a report or a message of a host stored. |
| Lines | The supervisor API shows new lines to everybody who watches. |
| Work | The tenant object or the clock hands over one piece of work. |
| Tenant work | A worker lets the tenant object do one thing, or prepare one call to the outside. |
| Clock | The tenant object schedules a piece of work, cancels it or lists what waits. |

**Rule.** The public API, the supervisor API and the internal contracts are three separate specs. An internal contract speaks of turns, hosts and work.

**Why.** Each part can be tested and replaced on its own.

What runs behind the internal contracts depends on where Tumpel runs: on Cloudflare, the APIs and the workers run as Cloudflare Workers, the tenant object is a Durable Object, the queue is Cloudflare Queues, the database is D1 and Durable Object storage, and the files are in R2.

### The line on the host

**What it does.** The control plane picks a host once. It takes the host that has the session's box or disk, then one with room, then the one with the shortest line. The host writes the turn to its line on disk and answers "taken". When the session is free, the host asks whether the turn may run. The answer brings the secrets and links that the turn needs.

**Rule.** A turn stays on the host that took it. The oldest turn whose session is free goes first. When it doesn't fit, idle sessions make room in the order of [RFC Session Lifecycle](RFC-Session-Lifecycle.md), and the turns behind it wait.

**Why.** The host is the first to know when it has room. Secrets reach a host when a turn runs, so a waiting turn holds none. The control plane decides at the last moment, so a turn that was stopped or that lost its permission gets a no.

The database knows which turns wait on which host. The prompt is on the host, and Tumpel asks for it when somebody reads the turn. When the host doesn't answer, the turn reads Unknown and says which host holds the prompt.

### The queue and its workers

**What they do.** After an event, the tenant object puts one message on the queue for each listener. A worker takes one message and does that one thing: wake a session, call a webhook, notify a device, ask a judge or delete a file.

**Rule.** Work is received, queued and done. Each message carries the id of its work, and the same id a second time changes nothing. Work inside Tumpel, calls to the outside and deletions each have a queue of their own.

**Why.** Each listener stands by itself, so a webhook that hangs delays nobody else. Facts are stored first, because the lines and the end of a turn have an order and a queue hands out work in any order. For the same reason two webhooks can arrive in another order than their events. Each carries the number of its event, which tells the order and shows a repeat.

The tenant object builds and signs each call to the outside, so its keys stay in one place. The worker sends the call. A judge is asked once, and its failure gives the verdict unsure ([ADR 012](../adr/012-conditions-judged-after-a-turn.md)).

### The clock

**What it does.** The clock is an internal service that holds everything that happens later. A caller gives it a name, a time and a piece of work. At that time the clock puts the work on the queue.

```typespec
interface Clock {
  @doc("The same name again replaces the schedule.")
  schedule(...ScheduleInput): Schedule | ScheduleRefused;

  @doc("A name nobody scheduled is fine.")
  cancel(...ScheduleKey): void;

  list(...ScheduleListInput): SchedulePage;
}

model ScheduleInput {
  ...ScheduleKey;
  timing: ScheduleWhen; // once at a time, or by cron
  work: Work;
}
```

| What waits at the clock | What happens at its time |
| --- | --- |
| a trigger with a schedule | a session gets a turn |
| a session at rest | it takes its next step |
| a turn that reached a provider's limit | it is sent again |
| a session that reached its own write limit | it wakes |
| a subscription with an end | it ends |
| a host that empties before it is revoked | it is revoked |
| a prebuild that needs its key | it reads the key |

**Rule.** The clock rings at the time or after it. Whoever gets the ring first checks that it still applies.

**Why.** Time has one owner, so every other part does its work and rests. The check at the ring makes a change of plans cheap: a session that gets a new turn has a later time, and an earlier ring does nothing.

On Cloudflare, each waiting ring is a Workflow, which costs no computing time until it wakes.

### What the database holds

| Place | What it holds |
| --- | --- |
| The tenant's database | sessions, turns and how they ended, which turn waits on which host, events, triggers, subscriptions, due times, the last report of each host |
| The central database | what sign-in and routing need, the public key of each host, the schedules of the clock, one row for each turn's transcript |
| Files | transcript lines, snapshots, the texts that judges read |
| The disk of a host | its line, and the messages that Tumpel hasn't stored yet |

**Rule.** The database holds facts, in a fixed, small number of rows. Every file has a name that follows from a row.

**Why.** Each batch of lines is one file, numbered 1, 2, 3 within its turn. The turn's row says how many files there are and which line is the last. So reading, following and deleting a transcript each start from a row and know every file by name.

## How work travels

The control plane API passes a person's request to the tenant object at once, so these pictures start there.

### Starting a turn

```mermaid
%%{init: {"sequence": {"width": 84, "actorMargin": 12, "diagramMarginX": 4, "boxMargin": 4, "mirrorActors": false}}}%%
sequenceDiagram
  participant P as Person
  participant T as Tenant<br/>object
  participant S as Supervisor<br/>API
  participant H as Host
  P->>T: prompt
  T->>S: order: start
  S->>H: order: start
  Note over H: into the line
  H-->>T: taken
  Note over T: store it
  T-->>P: waits on this host
  Note over H: there is room
  H->>S: may it run?
  S->>T: may it run?
  Note over T: store: Running
  T-->>H: go, with secrets
```

The host writes the turn to disk before it says "taken". When that answer takes longer than three seconds, the person reads that the start failed. The turn then never runs, because the control plane says no to a turn it doesn't know.

The host asks again when it hears nothing, and the same question gets the same answer. A turn starts once. When no host is online, the start fails at once and says so.

### Steering

```mermaid
%%{init: {"sequence": {"width": 84, "actorMargin": 12, "diagramMarginX": 4, "boxMargin": 4, "mirrorActors": false}}}%%
sequenceDiagram
  participant P as Person
  participant T as Tenant<br/>object
  participant S as Supervisor<br/>API
  participant H as Host
  P->>T: steer
  T->>S: order: steer
  S->>H: order: steer
  Note over H: hand to the agent
  H-->>T: taken
  T-->>P: taken
  Note over H: the agent reads it
  H->>S: steer delivered
  S->>T: store: Delivered
```

The person hears within three seconds whether the host took the steer. A turn that has ended, or an agent that takes no steers, gives a refusal with that reason. A host that doesn't answer gives one message that says so. Stopping a turn goes the same way.

### The end of a turn

```mermaid
%%{init: {"sequence": {"width": 84, "actorMargin": 12, "diagramMarginX": 4, "boxMargin": 4, "mirrorActors": false}}}%%
sequenceDiagram
  participant H as Host
  participant S as Supervisor<br/>API
  participant T as Tenant<br/>object
  participant W as Workers
  H->>S: the last lines
  Note over S: file, then row
  S-->>H: stored
  H->>S: done at line 812
  S->>T: done at line 812
  Note over T: check the row
  T-->>H: make a snapshot
  H->>S: snapshot is ready
  S->>T: snapshot is ready
  Note over T: store: Completed
  T-)W: work, by queue
  T-->>H: stored
```

The host gives the number of the last line. When the row knows fewer lines, some are missing, and the turn fails with that reason. When the snapshot can't be stored, the turn fails with that reason too.

The work for the listeners is on the queue before the host hears "stored". When the queue refuses it, the host sends its message again, and the work goes on the queue then.

Everybody who watches the turn gets each batch live. A batch says after which line it comes. A viewer who missed one reads the transcript from their own last line.

### A schedule

```mermaid
%%{init: {"sequence": {"width": 84, "actorMargin": 12, "diagramMarginX": 4, "boxMargin": 4, "mirrorActors": false}}}%%
sequenceDiagram
  participant P as Person
  participant T as Tenant<br/>object
  participant C as Clock
  participant W as Workers
  P->>T: workdays at nine
  T->>C: schedule
  C-->>T: next time
  T-->>P: stored, next time
  Note over C: nine o'clock
  C-)W: due, by queue
  W->>T: trigger is due
  Note over T: does it still apply?
  Note over T: start a turn
```

The tenant object answers the person once the clock has the schedule. The clock works out each next time by itself. When the turn can't start, the queue tries again. After the last try the failure is an event with its reason.

## Costs

An idle host costs one small request every ten seconds and one silent connection. A turn costs a fixed number of rows, one file for each batch of lines, and one message for each listener. A schedule costs one row until it rings. Everything that waits is stored, so waiting takes no computing time (tenet 9).

## FAQ

What happens when a host goes down?
: Its line stays on its disk and goes on when the host is back. A turn that ran reads Unknown until the host reports. It fails when two reports in a row leave it out.

What happens to the line of a host that is being emptied?
: Each waiting turn gets a no and reads Failed. Its prompt is stored with it.

Can a waiting turn go to another host?
: It stays on the host that took it. A person can stop it at any time and send the prompt again.

What happens when a message arrives twice?
: The second one gets the same answer and changes nothing. Every message carries the id of its turn, line, snapshot or box.

What happens when the clock on a host is off?
: Its requests are refused with that reason, because a signature is valid for five minutes. The host goes on once its clock is right.

Where do I see what waits?
: A waiting turn is in the list of turns, with its host. The clock lists its schedules by tenant.

## Appendix: Contracts in TypeSpec

What a host can ask of the supervisor API:

```typespec
@route("/v1/hosts/{hostId}")
interface HostRequests {
  @route("/heartbeat")
  @post heartbeat(
    ...HostPath,
    ...SignedByHost,
    @bodyRoot body: HostReport,
  ): HostStanding | ProblemResponse;

  @route("/messages")
  @post message(
    ...HostPath,
    ...SignedByHost,
    @body body: HostMessage,
  ): MessageStored | ProblemResponse;

  @route("/orders")
  @get orders(
    ...HostPath,
    ...SignedByHost,
  ): ChannelUpgrade | ProblemResponse;
}

model SignedByHost {
  @header("Tumpel-Signed-At")
  signedAt: offsetDateTime;

  @doc("Ed25519, over the method, path, time and body.")
  @header("Tumpel-Signature")
  signature: Token;
}

@doc("reply is what the host does next.")
model MessageStored {
  reply?: ControlMessage;
}
```

How the control plane gives an order. The caller passes a `HostOrder`, and the parts in between hand it on unread:

```typespec
interface HostOrders {
  @doc("Waits three seconds at most, and tries once.")
  order(hostId: EntityId, order: unknown):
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

One message on the queue:

```typespec
@doc("The same workId is the same work.")
model WorkMessage {
  @minLength(1) workId: ShortText;
  tenantId: EntityId;
  work: Work;
}

@discriminated(#{
  envelope: "none",
  discriminatorPropertyName: "type",
})
union Work {
  TriggerDue: TriggerDue,
  WakeSubscription: WakeSubscription,
  CallWebhook: CallWebhook,
  // one model for each kind of work
}

model CallWebhook {
  type: "CallWebhook";
  webhookEndpointId: EntityId;
  eventId: Sequence;
}
```

## Appendix: The row of a transcript

```sql
CREATE TABLE turn_transcripts (
  turn_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  first_line_seq INTEGER NOT NULL,
  last_line_seq INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

`outcome` is JSON with the result and the cost so far. The files of a turn are `{tenantId}/lines/{turnId}/1.jsonl`, `2.jsonl` and on. The row goes when its session is deleted, after its files.

## Appendix: Terms used

| Term | Meaning |
| --- | --- |
| Control plane | Everything that Tumpel itself runs: the two APIs and all that lies behind them. |
| Host | A machine of a tenant that runs sessions. |
| Supervisor | The program on a host that runs its boxes and talks to Tumpel. |
| Box | The virtual machine in which one session runs. |
| Session | One conversation with an agent. |
| Turn | One prompt and the agent's work on it. |
| Steer | A message to an agent while its turn runs. |
| Line | The turns that wait on one host, in order. |
| Lines | What an agent prints. Together they are the transcript. |
| Snapshot | A stored copy of the work in a box, made after every turn. |
| Tenant object | The one place that holds the data of one tenant and decides about it. |
| Listener | A session, webhook, device or judge that hears about an event. |
| Judge | A model or a pattern that answers a question about a finished turn. |
| Trigger | A rule that gives a session a turn, by a schedule or an event. |
| Worker | A program that takes one message from the queue and does it. |
