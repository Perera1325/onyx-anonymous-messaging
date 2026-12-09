# Cryptographic design

**Status: unaudited design using standard libsodium primitives. No new primitives are invented.** The
protocols below compose documented libsodium APIs; the composition itself is new to ONYX and has not been
reviewed by an independent cryptographer. Treat it accordingly.

All cryptography runs in the browser (`libsodium-wrappers` 0.8, WASM). The server never imports libsodium
and never receives plaintext, invitation secrets, MAC/PSK subkeys, epoch keys or private keys.

## Primitives

| Purpose                    | libsodium API                                                           |
| -------------------------- | ----------------------------------------------------------------------- |
| Randomness                 | `randombytes_buf` (browser `crypto.getRandomValues` via libsodium)      |
| Key derivation from secret | `crypto_kdf_derive_from_key` (BLAKE2b), context `onyxinv1`, ids 1..4    |
| Handshake authentication   | `crypto_auth` / `crypto_auth_verify` (HMAC-SHA-512-256)                 |
| Ephemeral key agreement    | `crypto_kx_*` (X25519 + BLAKE2b, directional rx/tx keys)                |
| Key binding / hashing      | `crypto_generichash` (BLAKE2b; keyed for binding)                       |
| Message encryption         | `crypto_aead_xchacha20poly1305_ietf_*` (192-bit random nonces)          |
| Group key delivery         | `crypto_box_easy` / `crypto_box_open_easy` (X25519 + XSalsa20-Poly1305) |
| Group message signatures   | `crypto_sign_detached` (Ed25519)                                        |
| Padding                    | `pad` / `unpad` (ISO/IEC 7816-4, 64-byte blocks)                        |
| Zeroization (best effort)  | `memzero`                                                               |

## Envelope format (version 1)

`base64url(binary)` without padding, maximum 12,000 characters. Unknown versions/types are rejected
(no negotiation, so no downgrade path).

```
private: ver(1)=1 | type(1)=1                 | seq(8, BE) | nonce(24) | ciphertext
group:   ver(1)=1 | type(1)=2 | epoch(4, BE)  | seq(8, BE) | nonce(24) | ciphertext | signature(64)
plaintext (before padding): kind(1) | payload     kind 0 = key confirmation, kind 1 = UTF-8 text
```

**Associated data (AAD)** for AEAD, built by `buildAad`:
`"onyx/v1/msg" || 0x00 || ver || type || len|roomId || len|senderId || epoch(4) || seq(8)`.
`roomId` and `senderId` are not in the envelope; they are bound through the AAD, so an envelope replayed
into another room, or attributed to another sender, fails authentication. Group signatures cover
`AAD || nonce || ciphertext`.

**Size bound.** Text <= 2,000 code points <= 8,000 UTF-8 bytes; plus 1 frame byte, padded to a multiple
of 64 (<= 8,064); plus 16-byte tag; plus header (34 private / 38 group) and 64-byte signature (group):
<= 8,182 bytes -> <= 10,910 base64url characters, below the 12,000-character server limit. Padding hides
exact lengths to 64-byte granularity only; lengths remain visible (see threat model).

## Private rooms (1:1)

Inputs: invitation secret `s` (32 random bytes, delivered out of band in the URL **fragment**).

1. `roomId = b64(KDF(s,1,16))`, `joinToken = KDF(s,2,32)`, `macKey = KDF(s,3,32)`, `pskKey = KDF(s,4,32)`.
   The server learns `roomId` and (at join time) `joinToken`; these reveal nothing about `macKey`/`pskKey`
   because they are independent PRF outputs under different ids.
2. Creator registers `BLAKE2b-512(joinToken)`. The server stores only this hash and compares with
   `timingSafeEqual`. Wrong token, unknown room and full room all return the same `JOIN_DENIED`.
3. Each side generates an ephemeral `crypto_kx` key pair and sends
   `ver | role | pk | HMAC(macKey, "onyx/v1/hs" || roomId || role || senderId || pk)`. Receivers verify,
   reject same-role reflection, wrong room/sender, and any later change of the peer key.
4. Directional keys: `K_dir = BLAKE2b-256(key=pskKey, "onyx/v1/priv-key" || roomId || creatorPk || joinerPk || kx_dir)`.
   Creator's send key equals joiner's receive key and vice versa.
5. Each side sends an encrypted **confirm** frame first (key confirmation); sending text is refused until
   the peer's confirm authenticates.
6. Per-direction counters `seq` start at 0; the receiver accepts only strictly increasing `seq`, updating
   the counter only after authentication succeeds.
7. Verification code = first 10 bytes of `BLAKE2b("onyx/v1/priv-code" || creatorPk || joinerPk)` as five hex
   groups. Users should compare it over another channel.

**Properties.** Peer authentication holds as long as `s` is known only to the two participants. A relay
that lacks `s` cannot forge a handshake. Ephemeral X25519 gives forward secrecy against a later leak of
`s` (once ephemeral keys are discarded). There is no post-compromise security. **Limitation:** whoever
obtains the invitation link before the intended recipient can join first; the invitation channel must be
trusted, and the verification code is the only detection if it was not. The server also learns `joinToken`
and could occupy the second seat, which can only cause denial of service because it lacks `macKey`.

## Public rooms (small groups)

Each member creates, per room and per session, an X25519 (`crypto_box`) and an Ed25519 key pair, and
publishes the public keys in the roster. Keys are never reused across rooms or sessions.

- **Leader**: the member with the lowest join `order` according to the server.
- **Rotation**: on **every** roster change the leader generates a random 256-bit epoch key (`epoch` =
  previous max + 1) and sends each other member
  `ver | nonce | crypto_box(epoch(4) | key(32) | rosterHash(32))` via `room:signal`. The server only lets
  the leader signal in public rooms, and members additionally verify the sender is the leader of the roster
  they hold, that `epoch` increases (rollback/replay rejected), and that `rosterHash` matches their roster
  (`rosterHash = BLAKE2b-256` over room id and each member's id and public keys, in join order). Keys for a
  roster not yet seen are held (bounded) until that roster arrives.
- **Messages**: XChaCha20-Poly1305 under the epoch key, then signed with the sender's Ed25519 key. The
  receiver checks the signature against the roster's `signPk` for the server-asserted sender, then replay
  (per sender and epoch, strictly increasing `seq`), then AEAD. A member holding the group key still cannot
  forge another member's messages (tested).
- **Leaving/removal**: a removed or departed member never receives later epoch keys, so it cannot
  decrypt later messages (tested). If the leader leaves, the next member becomes leader and rotates.
- **Fingerprint**: `rosterFingerprint` (hash of the roster) is shown to users for out-of-band comparison.
- **Messages for future epochs** are queued (max 32) until the key arrives, then decrypted or discarded.

**Not provided:** forward secrecy for past epochs (members keep up to 16 epoch keys in memory), post-
compromise security, deniability, or protection from a **malicious server or leader**: a malicious server
can insert a fake member into the roster and would then receive the next epoch key. Comparing the roster
fingerprint among members is the mitigation. Members who join later do not receive earlier epochs (they
cannot read earlier messages), which also means no history for newcomers.

## Changes made by the post-implementation review

See [security-audit.md](security-audit.md) for the findings behind each item.

- **Public-key validation (H-1).** The server rejects any public key that is not the canonical unpadded
  base64url encoding of 32 bytes, and any X25519 key that is a low-order point (a Diffie-Hellman with it must
  yield a non-zero secret). Clients additionally tolerate malformed roster entries: such a member can neither
  sign nor receive keys, but can no longer stop the roster, or key rotation, for everyone else. Leaders report
  members they could not deliver a key to (`membersWithoutKey`).
- **Member ids are never reused within a room (M-1)**, so a departed member's id cannot be taken over to
  impersonate them in the same room.
- **Gap reporting in private rooms (L-1).** `decrypt` returns `missed`, the number of peer messages absent from
  the strictly increasing sequence; the client shows a notice. A gap can be a relay dropping messages or
  messages that expired while offline, so it is a warning, not an error. Public rooms have no equivalent yet.

## Key lifecycle

Keys live only in JavaScript memory of the open tab; nothing is written to `localStorage`,
`sessionStorage`, IndexedDB or cookies. Leaving a room, ending the session, or closing the tab discards
them (`memzero` is applied best-effort; JavaScript strings and the garbage collector make true erasure
impossible to guarantee). There is no recovery mechanism in this version.

## Independent test vectors and negative tests

- `tests/unit/crypto.vectors.test.ts`: XChaCha20-Poly1305 against the IETF draft appendix A.3.1 vector
  (re-derived with an independent Python HChaCha20 + `cryptography` ChaCha20-Poly1305 implementation) and
  the invitation KDF against independently computed `hashlib.blake2b(key, salt=id, person=context)` output.
- `tests/unit/privateChannel.test.ts`: wrong secret, altered sender/key, cross-room replay, reflection,
  key change, byte-flip tampering, replay/reorder, wrong sender/room, direction mixing, unknown versions,
  length limits, padding, fail-closed states.
- `tests/unit/groupChannel.test.ts`: key distribution, rotation per change, removed-member exclusion,
  leader handover, non-leader key push rejected, stale key replay rejected, tampering (incl. epoch field),
  message replay, sender forgery, queued future epochs, missing keys.

## Deliberate non-goals

No custom ciphers, no password-derived keys, no persistent key storage, no negotiation of algorithms.
