# Option A baseline: the shipped member-rejoin recovery, exactly as implemented

Source: feature branch `feature/onyx-initial-implementation` at commit `8a9951c` (unchanged). Measured on branch
`analysis/key-recovery-options` by `tests/integration/recovery-review.test.ts` (5 passing tests). This file
describes behaviour; it proposes nothing. Fixes are in [02-option-a-hardened.md](02-option-a-hardened.md).

## 1. What the code does

1. Joining a public room installs a watchdog (`watchGroupKey`, `src/shared/client/onyxClient.ts`): if no group key
   is held after `keyWaitMs` (20 s clearnet, 45 s on `.onion`), it calls `recoverGroupKey`.
2. `recoverGroupKey(roomId, attempts)` stops with an error notice at `attempts >= 3` (`MAX_KEY_ATTEMPTS`). The
   attempt number is a **function argument carried in a timer closure**, not state on the room.
3. Otherwise `rejoinPublic` sends `room:leave`, destroys the old `GroupChannel`, creates a new identity and member
   id, then sends `room:joinPublic`. The leader sees two roster changes and rotates the group key twice.
4. After `session:resume` the client calls `watchGroupKey(room.roomId)` with the default `attempts = 0`.
5. Server: `joinPublic` rejects a session already in the room (`already a member`). Member ids are never reused
   and capped at 256 per room (`MAX_MEMBER_IDS_PER_ROOM`). `room:signal` uses the same per-session `join` rate
   limiter as joins (burst 10, 20 per minute).

## 2. Behaviour table

| Behaviour                                         | Status                             | Evidence                                                                                                                    |
| ------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Three retry attempts, then a visible error        | **Measured**                       | `stops after exactly 3 attempts…`                                                                                           |
| Two group-key rotations per attempt               | **Measured**                       | Bystander saw 1 (join) + 2 × attempts signals. Observed 6, not 7: see the next row                                          |
| Shared join limiter starves leader key signals    | **Measured**                       | With default limits the rotation after the third attempt never reached the relay; member stayed keyless (`…signal budget…`) |
| Retry budget resets on reconnect                  | **Measured**                       | After exhaustion, one connection drop restarted rejoining (`…resets on every reconnect…`)                                   |
| One member id consumed per attempt                | **Measured**                       | Id set grew by 4 for one lossy joiner (initial join plus 3 attempts)                                                        |
| 256-id exhaustion yields `ROOM_FULL` for everyone | **Derived**                        | Read from `addMember`; not run end to end                                                                                   |
| Lost `room:leave` gives no duplicate membership   | **Measured**                       | Join refused (`already a member`), client gives up, old identity stays in the roster until the session ends (stale entry)   |
| Stale-roster consequence is only cosmetic         | **Untested**                       | Assumed from the code; the effect of a stale entry on leadership order and rotation counts was not tested                   |
| Earlier traffic not readable after recovery       | **Measured** (message level)       | `…earlier traffic…`. Cryptographic reasoning about roster-hash binding is **not** independently reviewed                    |
| Server restart                                    | **Derived**                        | Rooms are RAM-only, so rooms and any counters vanish together; not tested with real clients                                 |
| Behaviour over real Tor                           | **Untested** for the recovery path | Tor runs exercised joins, not the recovery path                                                                             |
| Grace periods 20 s / 45 s are adequate            | **Untested**                       | Chosen from latency measurements of joins; no data on recovery timing over Tor                                              |
| Malicious relay can fake the roster               | **Known**                          | Audit H-3 (membership trusted from the server), unchanged                                                                   |

## 3. Why the budget resets (root cause)

The attempt count lives only in the closure of a pending timer. `resume()` creates a fresh watchdog with 0, so any
reconnect (network blip or a relay cutting the connection) restores a full budget of 3. Cost to an attacker: one
disconnect per 3 attempts; cost to the room: 6 rotations, 3 roster changes and 3 member ids per cycle.

## 4. Why the leader is starved (root cause)

`room:signal` is registered with `limit: 'join'`. Rotation sends n − 1 signals. A leader that also served joins
consumed the same bucket, so roster churn exhausts it and later key updates are refused by the server.

## 5. Untested assumptions the reviewers should not rely on

- That the stale roster entry left by a lost `room:leave` is harmless.
- That 3 attempts × grace period is acceptable user experience on Tor.
- That a relay cannot exploit the ordering of leave and join events (the two rotations are separate roster
  states; only the second has the new identity).
- That no other path consumes member ids at a similar rate.
