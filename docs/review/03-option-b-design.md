# Option B: leader-side key-update retransmission (DESIGN ONLY, not implemented)

Nothing in this file exists in code. Its tests are `it.todo` specifications, **not passing tests**. It must not be
built before the independent review accepts the threat analysis below.

## 1. Goal

Let an authenticated member that lacks the current key obtain it again **without** a roster change and **without**
a new group key.

## 2. Messages (all authenticated by the existing static-static `crypto_box`)

The box is symmetric: a ciphertext leader → member also opens with the reverse key pair. Every new message
type therefore needs domain separation by a distinct leading type byte (not the existing version byte `1`) and a
distinct plaintext length.

- `KEY_REQUEST` (member → leader): `0x02 || nonce || box(u32 lastEpoch || rosterHash[32] || u32 counter)`.
- `KEY_UPDATE` (leader → member): **unchanged format**: `u32 epoch || key || rosterHash`. A resend is the current
  epoch only, byte-identical (cached) or the same plaintext under a fresh nonce.
- `KEY_ACK` (optional, member → leader): `0x03 || nonce || box(u32 epoch || rosterHash[32] || u32 counter)`. Lets
  the leader stop retransmitting and detect stuck members. No secret. Not recommended for a first version
  because stopping on silence achieves the same.

## 3. Leader rules (otherwise ignore silently)

1. Sender is in the leader's **current** roster.
2. `rosterHash` equals the leader's current roster hash (binds room and membership epoch).
3. `counter` greater than the last accepted from that member (replay of old requests ignored).
4. Per-member rate limit and the leader's signal budget.
5. Only the current epoch is ever sent; no old epoch or key is retained for resend.

## 4. Member rules

Receive path unchanged: accept only from `roster[0]`, reject `epoch <= current` (REPLAY), hold keys whose roster
hash does not match yet. A duplicate to an already-keyed member is REPLAY noise. Retries use capped exponential
backoff and a **per-room** budget kept on the room (not per connection).

## 5. Leader disconnect and replacement

Requests lost while the leader is detached are retried. If the leader leaves or is removed, the roster changes,
the next leader rotates and every member gets a key. A silent but connected leader leaves members keyless until
the server removes it (availability only, as today).

## 6. Required server change

`relaySignal` currently allows only leader → member. Option B needs member → leader signals, i.e. a change to the
relay rule (a server and protocol change).

## 7. Threat model

| Threat                       | Mitigation                                | Residual                                                      |
| ---------------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| Unauthorized request         | Must be a valid box from a current member | A member wrongly listed by the server (H-3) already gets keys |
| Removed member obtains a key | Not in roster; only current epoch sent    | None new                                                      |
| Stale or replayed request    | Roster hash and counter                   | Counter state in leader RAM; resets on leader restart         |
| Reflection                   | Type byte and length separation           | **Main new parsing surface; needs cryptographic review**      |
| Request flood                | Rule 4                                    | Leader CPU and signal budget; no roster churn                 |
| Relay drops requests/acks    | Bounded backoff, per-room budget          | Availability only                                             |
| Relay forces reconnect loops | No roster change, no rotation, no id use  | Bounded leader answers                                        |
| Server chooses the leader    | Existing H-3                              | Open by design                                                |

## 8. Specified tests (`it.todo`, in `tests/integration/recovery-hardened.test.ts`)

Dropped update recovers with no roster change; duplicate update is REPLAY; delayed ack and resend rate limit;
non-member and removed-member requests ignored; stale roster hash or epoch ignored; reflection rejected; leader
disconnect and replacement; relay drops requests/acks; replay of an old request after leaving; reconnection keeps
the budget. Plus, when built: a fuzz test of the request parser.
