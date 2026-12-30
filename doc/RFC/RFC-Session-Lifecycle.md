| Field     | Value                                                                                         |
| --------- | --------------------------------------------------------------------------------------------- |
| Status    | Draft                                                                                         |
| Author    | Matthijs van Henten                                                                           |
| Date      | 2026-12-21                                                                                    |
| Reviewers |                                                                                               |
| Related   | [ADR 011](https://github.com/tumpel/control-plane/blob/main/doc/adr/011-session-lifecycle.md) |

## Status

Draft, open for review.

## Context

Tumpel runs agent sessions on hosts. A session is permanent, and a new turn can restart it from its transcript. Between turns, a session holds memory on its host, disk on its host and snapshots in remote storage. Each of these costs money. ADR 011 puts every session on one path, where each state holds less than the state before it. Tenet 9 treats a rising bill as a design problem. Tenet 11 gives every stored thing a rule that removes it, so cleanup never depends on a person or an agent. This RFC sets the timeouts that move a session along that path. It also sets the order in which a host frees memory when it runs short.

## Problem statement

Agent sessions keep costing money after their work is done. After a turn ends, a session keeps its host memory, host disk and remote snapshots until a person or a foreman remembers to stop or archive it.

On 2026-11-26 the dev tenant held 1,448 Stopped sessions, and each one kept a live snapshot. No rule moves a Stopped session on. An idle box leaves its host after a fixed 15 minutes, set in code, and a tenant cannot change that.

## Business requirements

- BR-1. As a tenant owner, I want a session that does no work to free its resources after a reasonable cut-off, so my bill stays low without anyone remembering to clean up. A session in active use keeps its box.
- BR-2. As a persona author, I want to tune how long each step waits for my persona, so I can set the balance between cost and wake-up speed for its harness and model.
- BR-3. As a developer, I want to resume any session with a new turn, whatever its state, so a stopped or archived session still carries its line of work.

## Proposal

Every session follows one path from Running to Archived, and each step frees more of what the session holds. A session that finishes a turn keeps its box for a while, in case more work follows. After that, it gives up its memory, then its place on the host, then its snapshots. Only the record and the transcript stay, and a new turn brings the session back from them.

Each step waits for its own timeout. Tumpel ships defaults for every timeout. A tenant overrides them, and a persona overrides the tenant.

When a host runs out of memory, it gives up sessions that wait for work before sessions that do work.

The cost: a session that waits past its timeouts wakes slower, and an Archived session loses its working tree. In return, an unused session stops costing money after a set time, and no person or foreman has to act.

## Functional requirements

- FR-1. When a turn ends, the session goes Idle and every lifecycle timeout restarts from zero.
- FR-2. No lifecycle timeout counts while a turn runs.
- FR-3. A session moves on when its current state's timeout runs out: Idle to Suspended, Suspended to Stopped, Stopped to Archived.
- FR-4. A snapshot follows every turn, so the remote copy exists from Idle on (ADR 008). Idle also keeps the box in memory. Suspended keeps the hot disk on the host, so waking is fast. Stopped frees the host disk. Archived keeps only the record and transcript.
- FR-5. A new turn wakes a session from any state. A session woken from Archived starts on a fresh box from its transcript.
- FR-6. Each timeout takes the persona's value when it sets one. Without a persona value it takes the tenant's value, and without either it takes the built-in default.
- FR-7. A tenant owner reads and sets the tenant timeouts and the persona timeouts through the config file, the API, MCP and the dashboard. Every value reads back on every surface.
- FR-8. Under memory pressure, a host evicts Idle sessions before Running sessions. Eviction takes an Idle session to Suspended.
- FR-9. When a host evicts a Running session, its turn fails with a reason that names the eviction. The session keeps its transcript for the next turn.
- FR-10. A new turn makes room with sessions that do no work: Idle ones, and Suspended ones when the disk is short. Otherwise it waits on its host.

## Non-functional requirements

- NFR-1. Each session's own timer moves it to its next step. Nothing scans or sweeps sessions.
- NFR-2. Each step writes a fixed, small number of rows per session (tenet 10).
- NFR-3. Only the control plane deletes session files (ADR 011).
- NFR-4. Every timeout comes from the built-in defaults, the tenant or the persona. No timeout lives as a constant in code.
- NFR-5. The control plane owns every lifecycle decision, also the order of evictions under memory pressure. The supervisor carries out the step it receives (tenet 2). Only to make room for a waiting turn does a host move sessions on itself, the oldest first: Idle ones to Suspended, and Suspended ones to Stopped when its disk is short.

## Out of scope

- A warning before a lifecycle step, and lifecycle events to foremen.
- Moving the turn of an evicted Running session to another box.

## Design

```mermaid
stateDiagram-v2
  [*] --> Running: turn sent
  Running --> Idle: turn ends
  Idle --> Suspended: idle timeout or eviction
  Suspended --> Stopped: suspended timeout or eviction
  Stopped --> Archived: stopped timeout
  Idle --> Running: turn sent
  Suspended --> Running: turn sent
  Stopped --> Running: turn sent
  Archived --> Running: turn sent
```

The built-in defaults come in steps of five minutes.

A host under memory pressure evicts in this order:

1. Idle sessions, the oldest first.
2. Running sessions, the youngest first, because they have the least context to lose. Tumpel least wants to evict a Running session, so this is the last resort.

Only a host that runs short of memory evicts a Running session. A waiting turn makes room with Idle and Suspended sessions only, and otherwise waits in the host's line ([RFC System Design](RFC-System-Design.md)).

## FAQ

Why no warning before a session is stopped or archived?
: Archiving is cheap, and a new turn reverses it. A foreman already receives every ended and failed turn, and it decides on those.

Why keep Stopped between Suspended and Archived?
: Host disk is scarcer than remote storage. A tenant can set a short Suspended timeout and a longer Stopped one, so sessions stay resumable without holding host disk.

Why do personas override the tenant?
: A persona fixes the harness and the model. Those two decide how a session behaves, so its timing belongs with them.

How do I keep a session alive?
: Send it a turn. A turn is the only way to keep a session alive (ADR 011).

What does an Archived session lose?
: Its snapshots, and with them its working tree. Its transcript stays, and a new turn resumes the session from it.

Does Tumpel move an evicted turn to another box?
: The foreman decides. It receives the failed turn, and Tumpel cannot count on another box with room.

## Appendix A: Data model draft

```typespec
@doc("A lifecycle timeout in seconds.")
@minValue(1)
scalar LifecycleSeconds extends int32;

@doc("How long a session waits in each state before its next step. A field left out takes the value of the layer below.")
model SessionLifecycleTimeouts {
  @doc("Idle to Suspended.") idleSeconds?: LifecycleSeconds;
  @doc("Suspended to Stopped.") suspendedSeconds?: LifecycleSeconds;
  @doc("Stopped to Archived.") stoppedSeconds?: LifecycleSeconds;
}

@doc("The timeouts that apply to a session after the defaults, the tenant and the persona resolve.")
model ResolvedSessionLifecycleTimeouts {
  idleSeconds: LifecycleSeconds;
  suspendedSeconds: LifecycleSeconds;
  stoppedSeconds: LifecycleSeconds;
}
```

The tenant config and the persona both take an optional `sessionLifecycle` of type `SessionLifecycleTimeouts`. The turn failure reasons add `Evicted`.

## Appendix B: Terms and meanings

| Term       | Meaning                                                            |
| ---------- | ------------------------------------------------------------------ |
| Session    | A permanent agent conversation, keyed by its transcript.           |
| Turn       | One prompt to a session and the agent's work on it.                |
| Box        | The machine on a host that runs one session.                       |
| Hot disk   | The box's disk, kept on the host after the box leaves memory.      |
| Snapshot   | A remote copy of the box's disk, taken after every turn (ADR 008). |
| Transcript | The session's conversation record in remote storage.               |
| Eviction   | A host freeing a session's memory or disk before its timeout ends. |
| Persona    | A named setup that fixes a session's harness and model.            |
| Foreman    | An agent that directs a crew's sessions.                           |

## Appendix: Rollout

Sessions that are Idle or Suspended when the lifecycle ships never received a transition, so no timer runs for them. At rollout, an operator moves each of them to its next state once, by hand. That move fires the normal transition and starts the session's timer. The design carries no special case for these sessions.
