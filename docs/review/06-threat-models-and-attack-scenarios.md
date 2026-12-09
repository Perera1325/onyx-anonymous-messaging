# Threat models and attack scenarios (all four options)

Common assumptions: the relay is untrusted for confidentiality and integrity of content, but its roster and
leader assertions are trusted (H-3, open). No forward secrecy. No claim of anonymity beyond what
`docs/threat-model.md` states. ONYX is not production-ready.

## 1. Attack scenarios

| ID  | Scenario                                              | A (shipped)                                                  | A-Hardened                                                       | B (design)                                       | C (concept)                                         |
| --- | ----------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------- |
| S1  | Relay drops all key updates to one member             | 3 attempts, 6 rotations, 3 ids, then error                   | 3 attempts, 3 rotations, 3 ids, then error                       | Bounded requests, 0 rotations                    | **Not fixed** (relay drops)                         |
| S2  | Relay cuts the connection repeatedly                  | **Unbounded** rejoins, rotations, ids (measured)             | Bounded: budget persists across reconnects (tested)              | Bounded by per-room retry budget                 | Fixes the benign reconnect loss                     |
| S3  | Relay ignores `room:leave`                            | Rejoin refused, stale roster entry (measured)                | Not applicable: no leave in recovery (tested)                    | Not applicable                                   | Not applicable                                      |
| S4  | Churn exhausts leader signal budget                   | Key updates refused (measured)                               | Separate `signal` bucket (tested)                                | Shares leader signal budget; needs its own limit | Shares                                              |
| S5  | Malicious member loops recovery requests              | Join limiter only                                            | `RECOVERY_LIMIT` after 3, refill 1/10 min; churn bucket (tested) | Per-member rate limit at the leader              | n/a                                                 |
| S6  | Many sessions churn the room, burn ids                | Possible                                                     | **Rate-limited, not prevented**                                  | Not made worse                                   | Not made worse                                      |
| S7  | Lost acknowledgement leaves a ghost identity          | Fixed for join (leave after TIMEOUT); recovery path untested | Leave after TIMEOUT (tested)                                     | n/a                                              | n/a                                                 |
| S8  | Old identity or earlier epoch readable after recovery | No (message level)                                           | No (message level, tested)                                       | Current epoch only, roster-hash gated            | **Open question** (stale buffered update)           |
| S9  | Replay of an old key update                           | REPLAY                                                       | REPLAY                                                           | REPLAY                                           | REPLAY (question 3 in [04](04-option-c-concept.md)) |
| S10 | Reflection of a leader ciphertext as a request        | n/a                                                          | n/a                                                              | Needs type byte and length separation            | n/a                                                 |
| S11 | Server fabricates roster or leader                    | H-3                                                          | H-3                                                              | H-3                                              | H-3                                                 |
| S12 | Leader disconnects mid-recovery                       | Member rejoins; leader change rotates                        | Same, bounded                                                    | Requests retried; replacement rotates            | Buffered signal for a gone leader is dropped        |

## 2. What the relay can always do (not introduced by any option)

Drop, delay, reorder or replay any message; cut connections; lie about roster and leader (H-3); observe
metadata (who signals whom, sizes, timing). The options differ only in whether the relay can turn a cheap action
into **amplified** cost to others (roster churn, rotations, id burn).

## 3. Per-option residual risks

- **A:** S2 and S4 (measured). Stale-roster consequences untested.
- **A-Hardened:** S6 (many sessions), refill policy untested over Tor, rejoin moves the member to the back of the
  join order (matters only if a leader used it), new relay request is new server surface.
- **B:** reflection and request parsing; leader RAM counter state; relay rule change; needs its own signal limit.
- **C:** retention of ciphertext in RAM, stale-update semantics, does not address a dropping relay.
