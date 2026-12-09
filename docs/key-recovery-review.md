# Key-recovery review: member rejoin (Option A) vs leader-side retransmission (Option B)

> Superseded as the entry point by [review/README.md](review/README.md), which adds the hardened option (A-Hardened)
> and Option C. This file is kept as the original two-option analysis.

Status: **analysis for independent review. Nothing here changes the cryptographic protocol.** The shipped
behaviour (Option A, audit finding M-8) is left exactly as it is on the feature branch. Option B is a design
only; no Option B code exists. ONYX is not production-ready and this document does not change that.

Evidence: `tests/integration/recovery-review.test.ts` (5 passing tests that measure Option A against a lossy or
hostile relay, 10 `it.todo` entries that specify Option B). "Tested" below means a test in that file or in
`tests/integration/latency.test.ts` exercises it; "derived" means read from the code but not run.

## 1. The problem both options solve

In a public room the leader (lowest join order, as reported by the server) sends each epoch key once, as a
`crypto_box` signal to each member. The server delivers signals only to a member's _current_ socket. A signal
emitted while a member's connection is down, or dropped by the relay, is never re-sent: the member has no key
and waits forever (M-8; root cause: `session:resume` re-publishes rosters but never re-sends signals).

## 2. Option A: current member rejoin (as shipped)

After a grace period (20 s clearnet, 45 s onion) without a key, the member sends `room:leave`, creates a new
identity and member id, and sends `room:joinPublic`. The roster changes, so the leader rotates and sends a
fresh key. At most 3 attempts, then a visible error.

### 2.1 What was verified

| Question                                            | Result                                                                                                                                                                                                                                                                                                                                      | Evidence                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Attempt bound                                       | Exactly 3 rejoins, then the error notice. Worst-case time to give up is about 3 × grace (about 60 s clearnet, about 135 s onion) plus request time. The grace periods are liveness timers only; no security property depends on them.                                                                                                       | tested                    |
| Roster changes and rotations                        | Each attempt is two roster changes (leave, then join) and therefore **2 group-key rotations**. A bystander member saw 1 + 2 × 3 = 7 rotations for one lossy joiner (initial join plus three attempts).                                                                                                                                      | tested                    |
| Member-id consumption                               | Each attempt burns one of the room's 256 member ids; ids are never reused. After 3 attempts the id set grew by 4. At 256 the room returns `ROOM_FULL` for everybody.                                                                                                                                                                        | tested (4), derived (256) |
| Duplicate membership if `room:leave` is lost        | Not possible. `joinPublic` rejects a session that is already a member (`already a member`), the client gives up and drops the room. Side effect: the old identity stays in the roster until that session ends, so the room shows one stale member.                                                                                          | tested                    |
| Stale members regaining earlier epochs              | No old key is ever re-sent; the rejoin gets a fresh key for the new roster only. A member that held no key during earlier traffic never exposes that traffic after recovery.                                                                                                                                                                | tested (message level)    |
| Inconsistent room state                             | Roster on server, leader and bystander agreed (3 members) after exhausting all attempts.                                                                                                                                                                                                                                                    | tested                    |
| **Can a relay force repeated rotations? (finding)** | **Yes, without bound.** The attempt counter is reset by every reconnect (`resume()` calls `watchGroupKey(room)` with attempts 0). A relay that drops the connection after each exhausted budget starts another 3 rejoins, each with 2 rotations. The test pins this as a known limitation.                                                  | tested                    |
| **Leader signal rate limit (finding)**              | The leader's `room:signal` events use the server's `join` limiter (burst 10, 20 per minute per session). A rotation costs n − 1 signals, so rejoin churn exhausts it; later key updates are refused by the server and the member stays keyless. This is independent of Option A (any roster churn does it) and applies equally to Option B. | tested                    |

### 2.2 Threat model, Option A

Assets: confidentiality of earlier epochs, integrity of membership view, availability of key distribution.
Attacker: the relay/server (untrusted for confidentiality, assumed able to drop, delay, reorder and replay
traffic and to disconnect clients), or a network attacker who can only cut connections.

| Threat                          | Effect today                                                                                                                        | Residual risk                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Drop key updates to one member  | Victim rejoins 3 times then stops with an error. Other members see 7 rotations and 6 roster changes (visible, fingerprint changes). | Availability only, but amplified: one dropped message causes roster churn.      |
| Cut the connection repeatedly   | Budget resets each reconnect; rotations and id consumption are unbounded.                                                           | **Medium.** Room can be pushed to `ROOM_FULL` (256 ids) and the leader limiter. |
| Ignore `room:leave`             | Rejoin refused, client gives up, stale roster entry.                                                                                | Low (availability, cosmetic roster).                                            |
| Replay of old key update        | Rejected as REPLAY (`epoch <= current`).                                                                                            | None found.                                                                     |
| Old identity reading new epochs | Old identity is destroyed client-side and removed from the roster; new keys are bound to the new roster hash.                       | None found in tests; needs cryptographic review of the roster-hash binding.     |
| Server fabricates a roster      | Existing finding H-3 (membership trusted from server); not made worse by Option A.                                                  | Open, by design.                                                                |

## 3. Option B: leader-side retransmission (design only)

Goal: let a keyless member obtain the **current** epoch key again without changing the roster or rotating.

### 3.1 Messages

All authenticated by the existing static-static `crypto_box` between member and leader. The box is symmetric
(a leader-to-member ciphertext also opens under the reverse key pair), so every new message type needs
**domain separation**: a distinct leading type byte (not the existing version byte 1) and a distinct length, so
a leader-authored key update can never be parsed as a request, and a request can never be parsed as a key
update.

- `KEY_REQUEST` (member → leader): `type=0x02 || nonce || box( u32 lastEpoch || rosterHash(32) || u32 counter )`.
  `lastEpoch` is 0 for a keyless member. `counter` is strictly increasing per member and per connection
  epoch of the member's identity.
- `KEY_UPDATE` (leader → member): **unchanged**. A resend is the same plaintext `u32 epoch || key ||
rosterHash` for the _current_ epoch, either the cached byte-identical ciphertext or the same plaintext under a
  fresh nonce. No new key material is created, so there is no rotation.
- `KEY_ACK` (optional, member → leader): `type=0x03 || nonce || box( u32 epoch || rosterHash )`. It lets the
  leader stop retransmitting and detect stuck members. It carries no secret. It adds state for no security gain
  over simply stopping when requests stop, so it is **not recommended for a first version**; request-only is
  enough. It is specified here because the review asked for an acknowledgement design.

### 3.2 Leader rules (all must hold, otherwise ignore silently)

1. Sender is in the leader's _current_ roster (so removed or kicked members get nothing).
2. `rosterHash` equals the leader's current roster hash (binds to the room and membership epoch; stale
   requests are ignored, never answered with an old key).
3. `counter` greater than the last counter accepted from that member (replay of an old request is ignored).
4. Per-member rate limit (for example one answer per 5 s and at most N per epoch), and the leader's overall
   signal budget is respected (see the limiter finding in 2.1).
5. Only the current epoch is ever sent. Old epochs are never retained for resend.

### 3.3 Member rules

Unchanged receive path: `handleSignal` already accepts a key from `roster[0]`, rejects `epoch <= current`
(REPLAY) and holds keys whose roster hash does not match yet. A duplicate to an already-keyed member is a
harmless REPLAY. The member sends `KEY_REQUEST` instead of rejoining, with capped exponential backoff and a
**per-room, not per-connection** budget.

### 3.4 Leader disconnection and replacement

- Requests sent while the leader is detached are lost for the same reason as M-8, so they are retried with
  backoff. After a reconnect the member re-arms with the _same_ remaining budget.
- If the leader leaves or is removed, the roster changes, the next leader rotates and every member receives a
  key naturally. No special handling.
- A leader that is alive but silent leaves members keyless until the server removes it; this is availability
  only, identical to today.

### 3.5 Threat model, Option B

| Threat                                       | Mitigation in the design                                       | Residual risk                                                        |
| -------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------- |
| Unauthorized key request                     | Must be a valid box from a current roster member (rule 1).     | A member the server wrongly lists (H-3) already receives keys today. |
| Removed member obtains a key                 | Not in roster, rule 1; only the current epoch is sent, rule 5. | None new.                                                            |
| Stale or replayed request                    | Roster hash and counter, rules 2 and 3.                        | Counter state lives in leader RAM; resets if the leader restarts.    |
| Reflection (leader ciphertext replayed back) | Type byte and length separation (3.1).                         | Needs cryptographic review; this is the main new parsing surface.    |
| Request flood against the leader             | Rule 4, silent ignore.                                         | Leader CPU and the shared signal limiter; no roster churn.           |
| Relay drops requests or answers              | Bounded backoff and per-room budget.                           | Availability only, same as dropping any message.                     |
| Relay forces reconnect loops                 | No roster change, no rotation, no member-id use per attempt.   | Only the leader's bounded answers.                                   |
| Relay changes who the leader is              | Existing H-3.                                                  | Open, by design.                                                     |

Required server change: today `relaySignal` accepts only leader → member. Option B needs member → leader
signals, so the relay rule changes, which is a protocol and server change.

## 4. Comparison

| Criterion                       | A: member rejoin (shipped)                                 | B: leader retransmission (design)            |
| ------------------------------- | ---------------------------------------------------------- | -------------------------------------------- |
| Group-key rotations per attempt | 2                                                          | 0                                            |
| Roster change visible to others | Yes, twice, new fingerprint                                | No                                           |
| Member ids consumed             | 1 per attempt (cap 256)                                    | 0                                            |
| Retry bound                     | 3 per connection, **resets on reconnect** (finding)        | Per room (by design)                         |
| New cryptographic message types | None                                                       | 1 (request), optionally 1 (ack)              |
| Server change                   | None                                                       | Relay must allow member → leader signals     |
| Stale-epoch exposure            | Fresh key only                                             | Current epoch only, gated by roster and hash |
| Resistance to a hostile relay   | Relay can amplify drops into churn and exhaust ids/limiter | Relay can only withhold, as for any message  |
| Protocol complexity             | Lowest (client only)                                       | Higher (new state and rules)                 |
| Review burden                   | Small; mostly liveness and DoS                             | Larger; new message parsing and replay state |

Both options leave the root cause (signals are not re-sent after a resume) in place. A smaller third approach,
**not part of the request and not evaluated further**: let the server hold the last undelivered signal per
(room, target session) in RAM and re-emit it on `session:resume`. It adds no cryptographic message, duplicates
are REPLAY-rejected, and a malicious relay can already withhold anything. It fixes lossy reconnects but not a
relay that simply drops. It should be considered by the reviewers alongside A and B.

## 5. Recommendation

1. **Keep Option A as shipped and send it to independent review as it is**, labelled with the two findings above
   (attempt budget resets on reconnect; leader signals share the `join` limiter). Do not call it complete.
2. **Recommended target architecture: Option B**, because it removes roster churn, extra rotations and id
   consumption and leaves a relay with no amplification, at the cost of one new authenticated request type and a
   relay-rule change. It should not be implemented until the reviewers accept the threat model in 3.5,
   particularly the domain separation.
3. Reviewers should also look at the server-side redelivery idea in section 4 because it may remove the need
   for new message types.
4. After review, regardless of the choice: make the retry budget per room, and give leader key signals a limiter
   that cannot be starved by roster churn.

## 6. Regression tests

Implemented (`tests/integration/recovery-review.test.ts`):

- Attempt bound, 2 rotations and 1 member id per attempt, consistent roster.
- Known limitation: budget resets on reconnect.
- Known limitation: leader signal budget exhausted by churn with default limits.
- Lost `room:leave` cannot create duplicate membership.
- No readable earlier traffic after recovery.

Specified as `it.todo` for Option B: dropped key update with no roster change; duplicate update (REPLAY); delayed
acknowledgement and resend rate limit; non-member and removed-member requests; stale roster hash or epoch;
reflection of a leader ciphertext; leader disconnect and replacement; relay dropping requests or acks; replay of
an old request after leaving; reconnection keeps the same budget.

Still to add whichever option is chosen: 256-id exhaustion end to end (only derived here), a real Tor run of the
recovery path, and a fuzz test of the new message parser if Option B is built.
