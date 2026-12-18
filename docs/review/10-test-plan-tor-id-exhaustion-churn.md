# Test plan: real-Tor recovery, 256 member-id exhaustion, many-session churn

Status: **a plan only. None of these tests exist yet and none has been run.** They are listed so the reviewers and
the operator can see what is still missing. Pass criteria are written before running, so results cannot be
tuned afterwards. Nothing here changes the implementation.

## 1. Real-Tor recovery (A-Hardened)

Why: CI Tor runs covered joins and messaging, not key recovery. Latency, circuit rebuilds and onion-service
reconnects are exactly what trigger recovery.

| ID  | Scenario                                                                                                                                   | Method                                                                                          | Pass criteria                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| T1  | Normal two-member public room over a `.onion` (45 s key wait) with no faults                                                               | Extend `.github/workflows/tor.yml` (manual dispatch, `repeats` input) to read recovery notices  | 20 of 20 runs keyed; 0 "Rejoining" notices                                                                                 |
| T2  | Key update lost to a circuit break: kill the joiner's Tor circuit (control port `SIGNAL NEWNYM` plus closing the circuit) right after join | Tor control port in the runner; Playwright over SOCKS                                           | Member recovers with at most 1 rejoin; room has exactly 2 members; messages flow both ways                                 |
| T3  | Joiner's Tor client restarted during the key wait (connection lost, session resumed)                                                       | Stop and start the client Tor in the runner                                                     | Recovery within the 45 s grace plus request time; attempts do not reset; at most 3 in total                                |
| T4  | Leader unreachable for longer than the grace period                                                                                        | Pause the leader's page (CDP) for 3 × 45 s                                                      | Member ends with the exhausted notice, keeps the room, sends nothing; leader returning then allows a manual leave and join |
| T5  | Measure real recovery timing                                                                                                               | Log (client-side, no message content) time from join to key and number of attempts over 30 runs | Report distribution; decide whether 20 s and 45 s are adequate (currently an untested assumption)                          |
| T6  | Tor Browser (not only Chromium over SOCKS) with two clients                                                                                | Manual, by the operator, using `docs/tor-setup.md`                                              | Same as T1 and T2; record Tor Browser version                                                                              |

Safety: runs only against a throwaway instance in CI; no public deployment; no message content, secrets or full
invitation URLs in logs.

## 2. 256 member-id exhaustion

Current behaviour (mitigated on `hardening/member-id-cap`, not solved): ids are never reused; once the cap
(`MAX_MEMBER_IDS_PER_ROOM`, default 256) is used, every join is refused with `ROOM_RETIRED`, the room leaves the
public list and cannot recover. Unit and socket tests for the bound itself exist (`memberIdCap.test.ts`,
`member-id-cap.test.ts`, run at a cap of 16); the scenarios below at the full 256 scale are still a plan. The 32-id
reserve protects only recovery.

| ID  | Scenario                                                             | Method                                                                     | Pass criteria                                                                                                                                  |
| --- | -------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Fill the room to 256 ids by join and leave cycles from many sessions | Unit test on `RoomService` with a fake clock and a high `ROOM_CHURN_BURST` | The 257th join gets `ROOM_FULL`; existing members still send and receive; recovery is refused at 224 (reserve)                                 |
| E2  | Same through real sockets                                            | Integration test with `ROOM_CHURN_BURST` and `JOIN_BURST` raised           | Same as E1; roster stays consistent; no crash; memory stays bounded                                                                            |
| E3  | One session cannot take more than budget + 1 ids per refill period   | Already covered (unit); repeat at 256 scale                                | Unchanged                                                                                                                                      |
| E4  | Default limits: time for an attacker with N sessions to reach 256    | Calculation validated by a fake-clock test (30 per minute churn bucket)    | Document the minimum time (roughly 8 to 9 minutes with default settings: 30 burst plus 30 per minute, from the bucket alone) and what it costs |
| E5  | Behaviour of the UI when the room refuses all joins                  | Playwright                                                                 | Clear message, no retry storm                                                                                                                  |

Open design question the tests cannot answer: what should recover a room whose ids are exhausted (expiry, forced
close, id recycling with a safe rule)? Listed for the reviewers (08).

## 3. Many-session churn

| ID  | Scenario                                                                    | Method                                                                       | Pass criteria                                                                                                                                 |
| --- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | 50 sessions join and leave in a loop against one room                       | Integration test, fake clock for the server limiters, real sockets           | Churn bucket limits roster changes to the configured rate; legitimate members keep working; leader signals still delivered (separate limiter) |
| C2  | Same with an honest pair messaging at 1 message per second                  | As above                                                                     | No message loss for the pair beyond rate limits; measure added latency                                                                        |
| C3  | Attacker sessions also use `room:rejoinPublic`                              | As above                                                                     | Each session bounded by its own budget; total bounded by the churn bucket                                                                     |
| C4  | Server-wide effect (many rooms, many sessions)                              | Load test on a throwaway instance (k6 or a Node script); not a public target | Report CPU, memory, event-loop lag; compare with `MAX_SESSIONS` and `MAX_CONNECTIONS`                                                         |
| C5  | Edge defences (proof of work, per-IP limits, Tor onion-service DoS options) | Design review only                                                           | Reviewer decision; related to audit M-4                                                                                                       |

## 4. Acceptance and reporting

- Each test records: commit, settings, number of runs, every result (not only passes), and known flakiness.
- Timing-based tests use the same pattern as the fixed `d036328` test: observe server-side events and drive the
  fake clock, not wall-clock sleeps.
- A failing test is reported as a finding, not removed.
- No test is marked passing in the docs until it has run.
