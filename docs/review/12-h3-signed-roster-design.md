# H-3 design: verifiable public-room membership and leadership

**Status: DESIGN ONLY. Nothing here is implemented, tested or independently reviewed. This branch changes no code.**
It is written so a protocol reviewer can accept, reshape or reject it. Any implementation changes the wire
protocol and needs that review first. It uses no new primitive: only Ed25519 signatures (`crypto_sign`) and BLAKE2b
hashing that the code already uses.

## 1. The problem (audit H-3)

In a public room the server tells every client who the members are (ids, X25519 and Ed25519 public keys) and who the
leader is (lowest join order). The leader encrypts each new epoch key to whoever the roster lists. So a malicious
or compromised server can:

1. **Insert a fake member.** The leader encrypts the next epoch key to it; the server reads later messages with no
   visible sign (unless members compare `rosterFingerprint` out of band).
2. **Assert a fake leader.** Receivers accept key updates only from `roster[0]`, and the server decides `roster[0]`.

Public rooms are open to anyone, so confidentiality there is always "to whoever is a member". The defect is that
membership and leadership can be **forged invisibly** by the party that is supposed to be an untrusted relay.

## 2. Goal and non-goals

Goal: a client can detect that a roster entry or a leader was **not** endorsed by a member it already trusts.

Non-goals (stay open, see section 7): server denial of service, metadata, forward secrecy, a malicious or
compromised **leader**, and first-contact trust for a brand-new joiner.

## 3. Design space

### H3-1: leader-endorsed roster chain (smallest change)

- Each roster change is a statement signed by the **current leader's Ed25519 key**:
  `sig = Sign(leaderSignKey, label || roomId || version || prevRosterHash || rosterHash)`.
  `label` is a fixed domain-separation string (for example `onyx/v2/roster-chain`), distinct from every existing
  label, so a signature made for one purpose cannot be replayed for another.
- The leader also signs an **ordered succession list** (the members it endorses, in join order). When the leader
  leaves, the next listed member becomes leader without trusting the server's say-so.
- A client accepts a roster only if the statement verifies under a key already in its verified chain. A member
  the server adds on its own has no endorsement, so it is rejected and the user is warned.
- Cost: one signature per roster change; each client verifies one. Rooms are small (default 10 members).

### H3-2: every-member co-signature (stronger)

- Every current member signs each roster version; a roster is accepted only with signatures from all (or a
  threshold of) members it lists. Removes single-leader trust for the chain, at O(n) signatures per change.
- Adds liveness problems: a silent or slow member blocks a join, and churn costs grow with n.

### H3-3: transcript consistency (detects split views, complements 1 or 2)

- Each message envelope already carries a sender signature. Binding the current roster-chain hash into what is
  signed lets members detect a server that shows different rosters to different people (a "split view"): the first
  cross-delivered message fails verification.

Recommendation to evaluate: **H3-1 + H3-3**. H3-2 only if the reviewer judges leader trust unacceptable.

## 4. Key distribution still follows the roster

The leader's epoch-key distribution is unchanged except that it encrypts only to members in the verified chain. A
server-inserted entry never receives a key.

## 5. Threat model after H3-1 + H3-3

| Attack                                                      | Before                         | After (if designed as above)                             |
| ----------------------------------------------------------- | ------------------------------ | -------------------------------------------------------- |
| Server inserts a fake member mid-room                       | Invisible; later messages leak | Rejected: no leader endorsement                          |
| Server promotes a fake leader after the real one leaves     | Accepted (`roster[0]`)         | Rejected: not on the signed succession list              |
| Server shows two members different rosters                  | Invisible                      | Detected by the first message under the other chain hash |
| Server feeds a **new joiner** a forged chain from the start | Invisible                      | **Still possible** (first-contact trust, see section 7)  |
| Server drops, delays or reorders messages or signals        | Possible                       | Still possible (availability, not confidentiality)       |
| Leader itself is malicious or compromised                   | Full control of membership     | Still full control (leader is a member by design)        |

## 6. Compatibility and rollout

- A new protocol version and a negotiated capability; mixed old/new clients in one room must fail closed (refuse to
  rotate keys) rather than silently downgrade.
- Interaction with the shipped recovery paths (Option A, A-hardened): `room:rejoinPublic` replaces an identity, so a
  rejoin must produce a fresh endorsed chain entry. This needs checking against `docs/review/02` and `03`.
- Interaction with member-id retirement (`hardening/member-id-cap`): endorsements bind an id **and** a key, which
  also removes the reason ids can never be reused (audit M-1), but that follow-up is a separate review item.

## 7. What this does not solve

- **First contact.** A new joiner learns the founder's key from the server. Without an out-of-band check, a
  malicious server can present an entirely fake room. The roster fingerprint stays as the mitigation.
- **Leader compromise or malice,** and anything a member does by design (public rooms admit anyone).
- **Forward secrecy and post-compromise security.** Unchanged (audit): old epoch keys remain in memory.
- **Server denial of service and metadata.**

## 8. Questions for the reviewer

1. Is leader-signed succession adequate, or must succession be agreed by members (H3-2)?
2. What exactly should the signature cover (room id, version, previous hash, full roster, epoch) to rule out replay
   across rooms, versions and protocol versions?
3. How should a client behave on a chain break: freeze, warn and continue read-only, or leave?
4. How should simultaneous leader departure and join be ordered, given the server sequences events?
5. Is binding the chain hash into message signatures enough for split-view detection, or is gossip needed?
6. Does a rejoin (identity replacement) need its own statement type?
7. Is there an existing, reviewed construction (for example the group-membership part of a standard such as MLS)
   that should replace this ad-hoc chain instead of extending the current design?

## 9. Tests that would be required (specifications only)

- A server-inserted member is never sent an epoch key (negative test at the leader).
- A forged leader announcement is rejected by receivers.
- A replayed statement from another room, version or protocol version is rejected.
- A split view is detected on the first cross-delivered message.
- Old/new client mixes fail closed.

None of these exist yet; they would be `it.todo` until the design is accepted.
