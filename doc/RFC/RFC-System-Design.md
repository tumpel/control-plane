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

Tumpel runs agent sessions on machines that its tenants own. Such a machine is a host. A session is one conversation with an agent. A turn is one prompt and the agent's work on it. A steer is a message to the agent while its turn runs.

On each host a program, the supervisor, runs every session in a box of its own. Everything that Tumpel itself runs is the control plane. It decides which host runs a turn, and it stores how each turn went.

The control plane has two main kinds of callers. People, and the agents that act for them, want an answer at once. Hosts report all day and send everything that an agent prints. Each kind has an API of its own.

Two words look alike. The line is the turns that wait on a host. Lines are what an agent prints, and together they are the transcript.

## Business requirements

- **BR-1 An answer at once.** As a person, I want to hear within seconds whether a start, a steer or a stop worked, so I know what to do next.
- **BR-2 Nothing gets lost.** As a person, I want all output of my agent to arrive, also after its host lost the network for a while, so I can count on the work.
- **BR-3 Others keep moving.** As a person, I want a slow webhook or a busy host to delay only itself, so my own work goes on.
- **BR-4 On time.** As a person who sets a schedule, I want its work to start on time, so it gets done while I am away.
- **BR-5 Runs in more than one place.** As an operator, I want to choose the technology behind each part, so Tumpel runs where I need it.

## Summary

People use the control plane API. It handles each request while the caller waits. A start, a steer and a stop of a running turn go straight to the host. A waiting turn can be stopped without its host. Each time the person has an answer within three seconds.

Hosts use the supervisor API. It checks each request by itself, stores what the host sent and answers "stored".

Behind both APIs, each tenant has one tenant object. It holds the tenant's database and makes every decision about the tenant, one at a time.

Work that waits has three places:

- A turn waits in the line on its host.
- Work that follows from an event waits on the queue.
- Work for a later moment waits at the clock.

The parts talk through contracts written in TypeSpec. Each part does one thing, and a fault stays where it happens.

## Functional requirements

- FR-1. The answer to a person's request says how the request ended.
- FR-2. A start, a steer or a stop has its answer within three seconds, counted from the person's request. After three seconds the request fails with one message.
- FR-3. A turn that a host has taken runs once its session is free and the host has room. A restart of the host keeps its line.
- FR-4. The turns of one session run in the order they came. Prompts that wait for the same session run as one turn.
- FR-5. The control plane stores what a host sends before it answers "stored". A message that arrives twice gets the same answer and counts once.
- FR-6. A turn reads Completed once all its transcript lines and the snapshot after it are stored.
- FR-7. Every listener hears about the end of a turn separately. A listener is a session, a webhook, a device or a judge. A session that set conditions on the turn hears after the judge, as [ADR 012](../adr/012-conditions-judged-after-a-turn.md) describes.
- FR-8. Scheduled work starts at its time or shortly after. When Tumpel was down at that time, the work starts once afterwards.
- FR-9. A person can read a transcript from any point, also while the turn runs.
- FR-10. A person can read and stop a turn that waits.

## Non-functional requirements

- NFR-1. Every call has a timeout.
- NFR-2. Every retry waits a growing, random delay and stops after ten tries. A host never gives up on its connection.
- NFR-3. Each handler does one thing.
- NFR-4. Any copy of the supervisor API can answer any request. Everything it must remember is in storage.
- NFR-5. The database holds a fixed, small number of rows for each host, session and turn (tenet 10).
- NFR-6. The sign-in of hosts and the sign-in of people have separate code.
- NFR-7. Every contract is written in TypeSpec, in Tumpel's own words (tenet 5).
- NFR-8. The host keeps the order of its line. The control plane makes every decision about a turn (tenet 2).
- NFR-9. A host can change only what is its own: its boxes, and the turns it runs with their transcript lines and snapshots.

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
  W --> T
  W --> O([Webhooks,<br/>devices, judges])
```

### The control plane API

This API serves the dashboard, the CLI, the MCP server and the sessions themselves. It checks who calls, has the tenant object make the change, and answers. People who watch a session get its events and transcript lines live. The API also takes the webhooks that GitHub and connectors send. Each one that matches a trigger gives a session a turn.

Every request is finished when its answer goes out. A failure gives one message, and the person decides what comes next (tenet 1).

### The supervisor API

Only hosts use this API, and it is the only one they use. It is stateless. For each request it checks which host calls and what that host may do. It has the fact stored at once, and the work that follows goes on the queue. The host opens every connection itself, and needs only a way out to the internet.

| A host sends | It gets back |
| --- | --- |
| its one-time token, to enrol | its identity |
| a report, every ten seconds | the boxes it must hold, open orders about boxes, the current release |
| a message, such as transcript lines or the end of a turn | "stored", and what to do next |
| a request for its orders | a connection on which each order arrives |

Once enrolled, the host signs every request with a private key that stays on the host, and Tumpel holds the public key. When a copy of the API restarts in the middle of a turn, the host sends its request again.

### What a host sends

The supervisor API writes transcript lines to files itself. Before it does, it checks in the database that the turn runs on the host that signed the request, for the tenant of that host. It refuses the lines of any other turn and stores nothing of them. It passes every other message to the tenant object, which makes the same check. Every message says which turn, transcript line, snapshot or box it is about.

A host keeps a message on its disk until it hears "stored". After ten tries without an answer it treats its connection as lost, opens a new one and starts again. So no transcript line, end of a turn or snapshot gets lost. A host is connected while its reports are answered and its connection for orders is open. It sends the messages of one session one after another, and sessions run side by side. A host is online when Tumpel heard from it in the last thirty seconds.

### Orders to a host

An order tells a host what to do, such as start a turn or remove a box. For each host, one small object holds the connection for its orders. It passes an order on, waits for the answer and stores nothing.

When that connection is missing, a start or a steer fails for the person at once, and so does a stop of a turn that runs. A turn that waits can be stopped without its host. An order about a box follows from what is stored, so the answer to each report repeats it until the host has done it.

### The internal contracts

Each contract says what one part can ask of another.

| Contract | What one part asks of another |
| --- | --- |
| Orders | The tenant object gives a host one order and waits for the answer. |
| Hosts | The supervisor API has a report or a message of a host stored. |
| Lines | The supervisor API shows new transcript lines to everybody who watches. |
| Work | The tenant object or the clock puts one piece of work on the queue. |
| Tenant work | A worker lets the tenant object do one thing, or prepare one call to the outside. |
| Clock | The tenant object schedules a piece of work, cancels it or lists what waits. |

The control plane API, the supervisor API and the internal contracts are three separate specs. An internal contract speaks of turns, hosts and work. Each part can be tested and replaced on its own.

What runs behind the internal contracts depends on where Tumpel runs. On Cloudflare, a Workflow keeps the time for the clock. On a self-hosted setup, a container with cron can do the same.

### The line on the host

The control plane picks a host for a turn once. It takes the host that has the session's box or disk, then one with room, then the one with the shortest line. The host writes the turn to disk before it says "taken". From then on the turn stays on that host.

The oldest turn whose session is free goes first. When it doesn't fit, the host makes room itself, with the oldest sessions first. It suspends idle ones, and when its disk is short it deletes the disks of suspended ones. It only clears a session whose last snapshot is stored. A waiting turn never ends a running one. With nothing left to clear it waits, and the turns behind it wait too.

Before a turn runs, the host asks the control plane for a yes. A turn that was stopped or that lost its permission gets a no. A yes brings the secrets and links that the turn needs, so a waiting turn holds no secrets.

The database knows which turns wait on which host. The prompt is on the host, and Tumpel asks for it when somebody reads the turn. When the host doesn't answer, the turn reads Unknown and says which host holds the prompt.

### The queue and its workers

After an event, the tenant object stores the fact. Then it puts one message on the queue for each listener. A worker takes one message and does that one thing: wake a session, call a webhook, notify a device, ask a judge or delete a file. A webhook that hangs delays only itself.

Each message carries the id of its work. Inside Tumpel, a second message with the same id does nothing. A webhook or a notification can go out twice, because a call without an answer may have arrived. Work inside Tumpel, calls to the outside and deletions each have a queue of their own.

A queue hands out work in any order, so two webhooks can arrive in another order than their events. Each webhook carries the number of its event. The number tells the order and shows a repeat.

The tenant object builds and signs each call to the outside, so its keys stay in one place. The worker sends the call.

A judge is asked once. When it fails, the verdict is unsure ([ADR 012](../adr/012-conditions-judged-after-a-turn.md)).

### The clock

The clock is an internal service that holds everything that happens later. A caller gives it a name, a time and a piece of work. At that time the clock puts the work on the queue.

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
| a session at rest | it moves to its next state |
| a turn that reached a provider's limit | it is sent again |
| a session that reached its own write limit | it wakes |
| a subscription with an end | it ends |
| a host that empties before it is revoked | it is revoked |
| a prebuild that needs its cache key | the key is read |

Work comes due at its time or after it. The part that gets the work checks first that it still applies. A new turn gives a session a later time, so work for the earlier time does nothing.

### What is stored where

| Place | What it holds |
| --- | --- |
| The tenant's database | sessions, turns and how they ended, which turn waits on which host, events, triggers, subscriptions, due times, the last report of each host |
| The central database | what sign-in and routing need, the public key of each host, the schedules of the clock, one row for each turn's transcript |
| Files | prompts, transcript lines, snapshots, the texts that judges read |
| The disk of a host | its line, and the messages that Tumpel hasn't stored yet |

The database holds metadata only: ids, states, times, sizes and counts. Longer text is a file, such as a prompt or a transcript. Tumpel finds every file through the database: a row gives its name, or the name of the manifest that lists it.

Each batch of transcript lines is one file, numbered 1, 2, 3 within its turn. The turn's row says how many files there are and how far the transcript goes. The tenant object makes that row when the turn starts, with the host that runs it, and closes it when the turn ends. A closed row takes no more lines. Reading, following and deleting a transcript each start from that row.

## How work travels

The pictures show the tenant object right after the person, because the control plane API passes each request on at once.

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

When three seconds pass without an answer, the person reads that the start failed. That turn never runs, because the control plane says no to a turn it doesn't know.

When the host hears nothing after "may it run?", it asks again, ten times at most. Then it also treats its connection as lost, opens a new one and starts again. The turn stays in the line until the host has an answer. The same question gets the same answer, so a turn starts once. When every host is offline, the start fails at once and says so.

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

"Taken" means that the host has the steer. The steer reads Delivered once the agent has read it. The host refuses a steer when the turn has ended or when the agent takes no steers, and the person reads that reason. Stopping a turn that runs goes the same way.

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
  H->>S: done, lines to 812
  S->>T: done, lines to 812
  Note over T: check the row
  T-->>H: make a snapshot
  H->>S: snapshot is ready
  S->>T: snapshot is ready
  Note over T: store: Completed
  T-)W: work, by queue
  T-->>H: stored
```

The host sends the number of the last transcript line, here 812. When the row knows fewer lines, some are missing, and the turn fails with that reason. When the snapshot can't be stored, the turn fails with that reason too. The work stays in the box until a later snapshot holds it.

The work for the listeners is on the queue before the host hears "stored". When the queue refuses it, the host sends its message again, and the work goes on the queue then.

Everybody who watches the turn gets each batch of transcript lines live. A batch says where in the transcript it belongs. A viewer who missed one reads the transcript from where they stopped.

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

An idle host costs one small request every ten seconds and one silent connection. A turn costs a fixed number of rows, one file for its prompt, one for each steer, one for each batch of transcript lines, and one message for each listener. A schedule costs one row until its time comes. Everything that waits is stored, so waiting takes no computing time (tenet 9).

## FAQ

### What happens when a host goes down?

Its line stays on its disk and goes on when the host is back. A turn that ran reads Unknown until the host reports. It fails when two reports in a row leave it out.

### What happens to the line of a host that is being emptied?

Each waiting turn gets a no and reads Failed. Its prompt is stored as a file.

### Can a waiting turn go to another host?

It stays on the host that took it. A person can stop it at any time and send the prompt again.

### What happens when the time on a host is wrong?

Its requests are refused with that reason, because a signature is valid for five minutes. The host goes on once its time is right.

### Where do I see what waits?

A waiting turn is in the list of turns, with its host. The clock lists its schedules by tenant.

## Appendix: What runs on Cloudflare

| Part | What runs it |
| --- | --- |
| The two APIs and the workers | Cloudflare Workers |
| The tenant object and its database | a Durable Object and its storage |
| The object that holds a host's connection | a Durable Object |
| The queue | Cloudflare Queues |
| Work that waits at the clock | a Workflow, which costs no computing time until it wakes |
| The central database | D1 |
| Files | R2 |

## Appendix: Contracts in TypeSpec

What an enrolled host can ask of the supervisor API:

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
  ): MessageStored | MessageStoredWithReply | ProblemResponse;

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

How the control plane gives an order. The caller passes a `HostOrder`, and the parts in between hand it on unread:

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
  host_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  is_open INTEGER NOT NULL CHECK (is_open IN (0, 1)),
  first_line_seq INTEGER NOT NULL,
  last_line_seq INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

`outcome` is JSON with the result and the cost so far. The files of a turn are `{tenantId}/lines/{turnId}/1.jsonl`, `2.jsonl` and on. Deleting a session deletes its files first and then its rows.

## Appendix: Terms used

| Term | Meaning |
| --- | --- |
| Tenant | One account on Tumpel, with its own members, hosts and sessions. |
| Control plane | Everything that Tumpel itself runs: the two APIs and all that lies behind them. |
| Host | A machine of a tenant that runs sessions. |
| Supervisor | The program on a host that runs its boxes and talks to Tumpel. |
| Box | The virtual machine in which one session runs. |
| Session | One conversation with an agent. |
| Turn | One prompt and the agent's work on it. |
| Steer | A message to an agent while its turn runs. |
| Order | What the control plane tells a host to do, such as start a turn. |
| Line | The turns that wait on one host, in order. |
| Lines | What an agent prints. Together they are the transcript. |
| Snapshot | A stored copy of the work in a box, made after every turn. |
| Tenant object | The one place that decides about a tenant. It holds the tenant's database. |
| Event | Something that happened, such as the end of a turn. |
| Listener | A session, webhook, device or judge that hears about an event. |
| Subscription | A session's request to hear about events. They reach it in a turn. |
| Judge | A model or a pattern that answers a question about a finished turn. |
| Trigger | A rule that gives a session a turn, by a schedule or an event. |
| Prebuild | A stored start for sessions, with a repository's dependencies installed. |
| Cache key | A digest of the files that list the dependencies, and of the base image. |
| Worker | A program that takes one message from the queue and does it. |
