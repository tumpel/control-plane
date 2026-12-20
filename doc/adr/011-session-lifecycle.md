# 011. A session lives on one path, and its own alarm moves it on

Status: accepted

Nothing moves a stopped session on. On dev, more than 150 sessions sat Stopped, each one holding its snapshots. On 2026-12-07 a hand-run cleanup deleted stopped sessions' files from R2 behind the control plane. It left 212 dead snapshot records and broke a foreman that then failed to resume. Snapshots are the bulk of what a session stores: dev holds 151 GB of snapshot packs against 1.8 GB of transcripts.

A session follows one path: Running, Idle, Suspended, Stopped, Archived. A session is permanent, and a turn can restart it any number of times. Its transcript is its stable key. Snapshots are a cache on top of the transcript. While a session is in play, a snapshot still follows every turn ([ADR-008](008-snapshot-after-every-turn.md)).

Each state is defined by what it holds. Running and Idle keep the box live on the host, so an Idle session still uses RAM. Suspended frees the RAM and keeps the hot disk on the host. Stopped frees the host entirely, and only the remote snapshot survives. Archived keeps only the session record and its transcript. Only the control plane deletes session files.

Each step after Idle runs on its own timer, and the tenant sets each one: Idle to Suspended, Suspended to Stopped and Stopped to Archived. The implementation spec picks the defaults. Each session's own alarm fires its next step, so nothing sweeps. Before each step, Tumpel emits an event to the session's crew that names the step and when it happens. That event gives a foreman grace time to step in.

A host that needs the room can evict an Idle session before its idle timer runs out. Eviction moves the session on down the same path, and every step still sends its grace event first.

A turn sent to a session wakes it from any point on the path. No timer counts while a turn runs. When the turn ends, the session goes Idle and every timer restarts from zero. A turn is the only way to keep a session alive.

This follows tenets 9, 10 and 11. The cost is that a session woken from Archived starts on a fresh box with its transcript and loses its working tree. The gain is that storage shrinks to transcripts on its own schedule, every session stays resumable, and no file disappears behind the record that points at it.
