# Explicit questions for the independent cryptographic and protocol reviewer

Please answer or mark "out of scope" for each. Context: `docs/cryptographic-design.md`, `src/shared/crypto/groupChannel.ts`.

## Group key distribution (all options)

1. Is a static-static `crypto_box_easy` with a random 24-byte nonce acceptable for per-member key transport
   given there is no forward secrecy and long-lived per-identity box keys? Is the identity ever reused across
   epochs or rejoins in a way that matters?
2. Is binding the key update to `rosterHash` (BLAKE2b over the sorted roster) sufficient to bind it to
   membership, room and epoch? What must the hash cover that it does not (room id, leader id, protocol version)?
3. Is accepting `epoch > currentEpoch` from `roster[0]` safe if the leader changes? Can an old leader's
   higher-numbered epoch be accepted by a member that joined later?
4. The server asserts the roster and leader (H-3). Which of the option's guarantees survive a malicious server
   and which collapse to "the server decides"?

## Option A and A-Hardened

5. Does replacing an identity atomically (one roster change) leave any window where the old identity's key or
   signature key is still accepted by other members? Are `signers` entries for destroyed identities purged?
6. Does moving a rejoined member to the end of the join order create any attack (for example forcing a
   particular member to become leader by making others rejoin)?
7. Is a per-session refill (1 per 10 min) the right shape of bound, and is relying on the server as the only
   budget authority acceptable when the server is untrusted for availability anyway?
8. Is an id reserve of 32 and a churn bucket of 30 per minute reasonable, or should room capacity and id cap
   be redesigned (ids are never reused to stop impersonation of departed members)?

## Option B

9. Is the proposed `KEY_REQUEST` encoding (type byte `0x02`, distinct length, box with member and leader
   keys) enough to prevent reflection, cross-protocol and cross-room confusion given the symmetric
   static-static box? Should a context label be included in the plaintext or associated data?
10. Is `rosterHash || counter` sufficient replay protection for requests, given the counter lives only in leader
    RAM? What happens to a request replayed after a leader restart or leader change?
11. Is resending the same plaintext under a fresh nonce (or the cached ciphertext) safe, and does either create a
    distinguisher or oracle for the key?
12. Does letting any current member trigger a leader response create an amplification or timing oracle about
    membership or key state? Is `KEY_ACK` worth its state at all?
13. Is a member → leader signal path acceptable on the relay, or does it weaken the property that only the leader
    may signal (H-1 fix)?

## Option C

14. See the eight questions in [04-option-c-concept.md](04-option-c-concept.md); in particular retention of
    ciphertext in RAM and stale-epoch handling.

## Choosing

15. Given the threat model, which is the right shipping design: A-Hardened alone, A-Hardened plus C, or B? Are
    there attacks on any of them that this package missed?
16. Which tests would you require before accepting the choice (beyond those listed in
    [07](07-comparison-and-evidence.md))?
