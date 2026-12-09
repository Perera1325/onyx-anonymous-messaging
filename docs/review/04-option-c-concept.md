# Option C: server-side RAM redelivery (CONCEPT ONLY, not implemented)

Nothing here exists in code. Its tests are `it.todo` specifications, **not passing tests**.

## 1. Idea

The root cause of the original defect is that the server emits `room:signal` only to a session's _current_ socket,
so a signal emitted while the member is detached is lost, and `session:resume` re-publishes rosters but never
signals. Option C: keep the **latest undelivered signal** per (room, target session) in RAM and re-emit it once
when that session resumes. No new cryptographic message, no client protocol change.

## 2. What it would and would not fix

Fixes: loss caused by a reconnect (the common, benign case). Does **not** fix: a relay that simply drops
signals, a leader that never sends, or a member that never receives the roster.

## 3. Unresolved security questions (for the reviewers)

1. **Retention of key ciphertext in server RAM.** The server never holds the key (the box is end to end), but it
   would hold a ciphertext longer. Does that change the "RAM-only, nothing sensitive at rest" claim, e.g. for
   memory dumps or core files? Is erasing on delivery, room close and session end enough?
2. **Staleness.** A buffered update may predate later rotations. The receiver accepts `epoch > current` only
   with a matching roster hash, else holds it. Can a delayed, valid-looking older update ever be installed and
   cause a member to use a key that other members no longer use, or block a newer one? Is "latest only per
   target" safe when two different epochs are both undelivered?
3. **Replay by the relay.** The relay can replay a redelivered signal. Receiver REPLAY handling should make this
   harmless; is the epoch comparison complete (leader change resets epoch ordering)?
4. **Metadata.** The server already sees who signals whom. Buffering adds timing, not new identities. Is that
   acceptable?
5. **Bounds.** One slot per (room, target) is bounded by capacity; what eviction rule, and what happens when a
   target never returns (erase at session end or room close)?
6. **Leader change.** If the leader changes while a signal is buffered, must the slot be discarded? (Receiver
   rejects non-`roster[0]` senders anyway.)
7. **Does it make Option A or B unnecessary?** It does not cover a relay that drops; if malicious drops are in
   scope, a member-driven path (A or B) is still needed.
8. **Interaction with the per-session limiter and `session:resume` ordering** (roster first, then signal).

## 4. Specified tests (`it.todo`)

Redelivery of only the latest undelivered signal, once; no redelivery for a member who left or was replaced;
bounded memory per room and session, erased with the room; replayed redelivery rejected as REPLAY by the receiver.
