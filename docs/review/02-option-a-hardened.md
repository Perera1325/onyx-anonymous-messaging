# Option A-Hardened: M-9 fixes (implemented on `hardening/key-recovery-m9`)

> **Limitations first:** many-session churn is rate-limited, not prevented, and a room that has used all 256 member
> ids refuses every join with no recovery. See section 4 and [README](README.md).

Based on feature commit `8a9951c`. The shipped behaviour on the feature branch is unchanged. **No cryptographic
primitive, key derivation, message format or key-update format was changed.** The only protocol surface added is
one relay request, `room:rejoinPublic`, plus one error code, `RECOVERY_LIMIT`.

## 1. Changes

| #   | Problem (baseline)                           | Change                                                                                                                                                                                                                                   | Code                                                          |
| --- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1   | Retry budget resets on reconnect             | Server keeps a **per session, per room** budget (default 3, refilling 1 per 10 min) for the life of the room. The client keeps its attempt count on the room object and clears it only when a key actually arrives.                      | `RoomService.rejoinPublic`/`takeRejoin`; `RoomState.recovery` |
| 2   | Repeated recovery causes unbounded rotations | One rotation per attempt (atomic replace), the budget above, and a **room-wide churn bucket** (burst 30, 30 per minute) shared by joins and rejoins.                                                                                     | `takeChurn`                                                   |
| 3   | Leader key signals share the join limiter    | New `signal` limiter (burst 200, 20 per second per session) used only by `room:signal`.                                                                                                                                                  | `Services.limiters.signal`                                    |
| 4   | Unsafe behaviour at exhaustion               | Client stops, keeps the room, never sends plaintext, shows "Leave the room and join again". A refused attempt restores the previous identity. Server answers `RECOVERY_LIMIT` (budget) or `ROOM_FULL` (id reserve) and changes nothing.  | `stopRecovery`, `rejoinPublic` rollback                       |
| 5   | Stale and duplicate membership               | Recovery no longer uses leave + join. `room:rejoinPublic` removes the old identity and adds the new one in one step, only for a current member. A failed add restores the old member. A timed-out acknowledgement triggers `room:leave`. | `rejoinPublic`, `recoverGroupKey`                             |
| 6   | Member-id exhaustion                         | Per-session cap (budget + 1 ids per refill period), churn bucket, and a **reserve of 32 ids** that recovery may never use, so new members can still join. Ids are still never reused.                                                    | `memberIdReserve`                                             |

## 2. Persistence: what survives what

| Event                     | Budget state                                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client reconnect / resume | Kept: server budget is keyed by session id and lives in the room; client count lives on the room object.                                                                     |
| Client page reload        | Identity and keys are RAM-only, so the room is lost with it; a fresh join starts a new, separately limited membership (see limits).                                          |
| Server restart            | All rooms are RAM-only and vanish with their budgets; there is nothing left to exhaust or resume (tested: `ROOM_NOT_FOUND`). Persisting budgets would contradict "RAM only". |
| Leave then join again     | Not reset: the budget entry stays until the room closes. The join itself is limited by the join limiter, churn bucket and id cap.                                            |
| Long idle                 | Refills to the budget (never above it).                                                                                                                                      |

An in-memory counter is **sufficient only because** the server is the authority, rooms and counters share a
lifetime, and the client cannot reset the server's counter. A malicious _client_ is bounded by the server; a
malicious _server_ is outside this mechanism (it can already withhold or fabricate anything, audit H-3).

## 3. Threat model for A-Hardened

| Attacker                        | Capability                            | Outcome                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network (cuts connections)      | Repeated disconnects                  | At most 3 recoveries; each is one rotation. No more after exhaustion. Member sees the exhausted notice.                                                                                                   |
| Malicious relay (drops signals) | Drops every key update for one member | Same bound; availability loss for that member only, visible to them. Other members see at most 3 extra roster changes.                                                                                    |
| Malicious relay (ignores leave) | `room:leave` never applied            | Irrelevant: recovery does not use leave; no stale entry from recovery.                                                                                                                                    |
| Malicious client in the room    | Sends `room:rejoinPublic` in a loop   | `RECOVERY_LIMIT` after 3, then 1 per 10 minutes; join limiter applies too.                                                                                                                                |
| Malicious client, many sessions | Joins as N sessions and churns        | **Not prevented.** Bounded per minute by the room churn bucket and in total by 256 ids; the room can still be filled or made to refuse joins. Same class as the existing "anyone can join a public room". |
| Leader abuse                    | Floods signals                        | Bounded by the `signal` bucket.                                                                                                                                                                           |

## 4. Known limitations (not solved)

- Many cheap anonymous sessions can still churn a public room and burn its 256 ids (rate-limited, not stopped).
  Needs an edge/proof-of-work/capacity plan (audit M-4); not implemented.
- The refill (1 per 10 min) is a policy choice, untested over Tor.
- Rejoin moves the member to the back of the join order. The server therefore **refuses it for the current leader**
  (`FORBIDDEN`, tested). The next member in line could still become leader if the roster changes for other reasons;
  whether forcing such changes is exploitable is a reviewer question (08, Q6).
- **256-member-ID exhaustion is not solved.** Ids are never reused; at 256 the room refuses all joins. The reserve (32) protects only the recovery path's share.
- **Many-session churn is not solved** (see the threat table).
- `room:rejoinPublic` does not prove the caller is "keyless"; any member can use it. That is intended
  (the server cannot know), and bounded by the budget.
- Roster and leader are still trusted from the server (H-3).
- Stale entries can still arise from a lost `room:leave` in normal leaving; that is unchanged.

## 5. Test evidence (all run; see [07](07-comparison-and-evidence.md))

- `tests/unit/recovery.test.ts`, 16 tests, fake clock: atomic replace (one roster event, same member count), fail
  closed on a failed replace, non-member refused, restart loses room, budget 3 then `RECOVERY_LIMIT`, survives
  reconnect/leave-join, refill and cap, per-session independence, churn bucket and refill, id reserve, per-session id cap, leader refused, private rooms refused, churn refusal does not spend the member's budget,
  session end and room destruction/expiry erase state.
- `tests/integration/recovery-hardened.test.ts`, 9 passing (3 consecutive full runs): 3 attempts across repeated
  reconnect cycles with exactly 1 rotation each; exhaustion keeps the room and refuses to send; server budget
  bounds a client that ignores its own; lost `room:leave` irrelevant; lost acknowledgement leaves no ghost;
  earlier traffic unreadable; leader signals not starved; rate-limited rejoin retried; dropped connection recovers
  with one extra rotation.
- Mutation checks: resetting the client budget on resume fails the reconnect-cycle test (6 rejoins instead of 3);
  moving `room:signal` back to the join limiter fails the starvation test.
