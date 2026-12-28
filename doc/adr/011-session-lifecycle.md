# 011. A session lives on one path, and its own timer moves it on

Status: accepted

A session stays resumable for as long as its record exists, and what it stores shrinks as it falls out of use. Snapshots are the bulk of a session's storage, and its transcript is small. A file deleted behind the control plane leaves a record that points at nothing and a session that fails to resume.

A session follows one path: Running, Idle, Suspended, Stopped, Archived. A session is permanent, and a turn can restart it any number of times. Its transcript is its stable key. Snapshots are a cache on top of the transcript. While a session is in play, a snapshot follows every turn ([ADR-008](008-snapshot-after-every-turn.md)).

Each state is defined by what it holds. Running and Idle keep the box live on the host, so an Idle session still uses RAM. Suspended frees the RAM and keeps the hot disk on the host. Stopped frees the host entirely, and only the remote snapshot survives. Archived keeps only the session record and its transcript. Only the control plane deletes session files.

```mermaid
stateDiagram-v2
  [*] --> Running: turn sent
  Running --> Idle: turn ends
  Idle --> Suspended: grace event, then idle timer or eviction
  Suspended --> Stopped: grace event, then suspended timer
  Stopped --> Archived: grace event, then stopped timer
  Idle --> Running: turn sent
  Suspended --> Running: turn sent
  Stopped --> Running: turn sent
  Archived --> Running: turn sent
```

Each step after Idle runs on its own timer, and the tenant sets each one: Idle to Suspended, Suspended to Stopped and Stopped to Archived. The implementation spec picks the defaults. Each session has its own schedule at the clock ([RFC System Design](../RFC/RFC-System-Design.md)), which rings for its next step, so nothing sweeps. Before each step, Tumpel emits an event to the session's crew that names the step and when it happens. That event gives a foreman grace time to step in.

A host that needs the room can evict an Idle session before its idle timer runs out. Eviction moves the session on down the same path, and every step sends its grace event first.

A turn sent to a session wakes it from any point on the path. No timer counts while a turn runs. When the turn ends, the session goes Idle and every timer restarts from zero. A turn is the only way to keep a session alive.

This follows tenets 9, 10 and 11. The cost is that a session woken from Archived starts on a fresh box with its transcript and loses its working tree. The gain is that storage shrinks to transcripts on its own schedule, every session stays resumable, and no file disappears behind the record that points at it.
