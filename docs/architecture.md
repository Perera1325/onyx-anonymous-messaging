# Architecture

ONYX has two parts that never trust each other more than necessary: a **browser client** that owns all
keys and performs all cryptography, and a **relay server** that authenticates sessions, enforces room
membership and limits, and stores ciphertext briefly in RAM.

```mermaid
flowchart LR
  subgraph Browser A
    UA[UI: textContent only] --> CA[OnyxClient + libsodium]
  end
  subgraph Browser B
    UB[UI] --> CB[OnyxClient + libsodium]
  end
  CA <-- WebSocket / ciphertext --> S
  CB <-- WebSocket / ciphertext --> S
  subgraph Server process RAM only
    S[Socket.IO handlers<br/>validate, authenticate, rate limit] --> SS[SessionService]
    S --> RS[RoomService<br/>rooms, ciphertext, TTL]
    SW[Sweeper timer] --> SS
    SW --> RS
  end
  T[Tor v3 onion service<br/>or HTTPS reverse proxy] --> S
```

## Source layout

| Path                              | Responsibility                                                           |
| --------------------------------- | ------------------------------------------------------------------------ |
| `src/shared/crypto/`              | KDF, envelopes, `PrivateChannel`, `GroupChannel` (libsodium only)        |
| `src/shared/client/onyxClient.ts` | protocol client used by the UI and by integration tests                  |
| `src/shared/protocol.ts`          | typed Socket.IO events                                                   |
| `src/server/config.ts`            | environment validation (fails closed)                                    |
| `src/server/services/`            | `SessionService`, `RoomService`, `RateLimiter` (no socket code)          |
| `src/server/socket/`              | strict zod schemas and the event handlers                                |
| `src/server/app.ts`, `server.ts`  | HTTP hardening (helmet/CSP), Socket.IO setup, sweeper, graceful shutdown |
| `src/client/`, `public/`          | text-only UI, bundled with esbuild into `dist/public`                    |

## Session lifecycle

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: session:start
  S-->>C: token (256-bit, shown once) + expiry
  Note over S: stores SHA-256(token) only
  C->>S: room events (authorised by server-side session)
  C--xS: network drop
  Note over S: session kept for DISCONNECT_GRACE_MS
  C->>S: session:resume {token}
  S-->>C: rooms + rosters, then msg:sync catches up
  S--xC: session:expired after inactivity / max lifetime
```

Sessions end by: `session:end` (revocation), inactivity (`SESSION_TTL_MS`), absolute lifetime
(`SESSION_MAX_LIFETIME_MS`), or failing to resume within `DISCONNECT_GRACE_MS`. Ending a session removes
the member from every room, which triggers key rotation in public rooms.

## Private room flow

```mermaid
sequenceDiagram
  participant A as Creator
  participant S as Server
  participant B as Joiner
  A->>A: secret (32 B) -> roomId, joinToken, macKey, pskKey (crypto_kdf)
  A->>S: createPrivate(roomId, BLAKE2b(joinToken), memberId)
  A-->>B: invitation link, secret in #fragment (out of band)
  B->>B: derive same subkeys, clear URL fragment
  B->>S: joinPrivate(roomId, joinToken, memberId)
  S->>A: roster (2 members)
  A->>S: signal: ephemeral pk + MAC(macKey)
  B->>S: signal: ephemeral pk + MAC(macKey)
  S->>B: relay
  S->>A: relay
  Note over A,B: both derive directional keys, send encrypted "confirm"
  A->>S: msg:send (XChaCha20-Poly1305 envelope)
  S->>B: msg:new (ciphertext)
```

A private room is a one-shot rendezvous: it is closed when either participant leaves, the room expires,
or too many wrong join tokens are tried (`MAX_FAILED_JOINS`).

## Public room flow

The server publishes a roster of `{memberId, order, boxPk, signPk}`. The member with the lowest `order`
is the leader. On every roster change the leader creates a fresh epoch key and sends it to each member
(`room:signal`, only the leader is authorised to signal). Members accept a key only for the roster hash
they currently see. See [cryptographic-design.md](cryptographic-design.md).

## State and bounds (server RAM)

`MAX_SESSIONS`, `MAX_ROOMS`, `MAX_MESSAGES_PER_ROOM`, `MAX_TOTAL_MESSAGES`, per-room capacity, and
rate-limiter buckets (pruned when refilled) bound memory. The sweeper runs every `SWEEP_INTERVAL_MS`
(default 5 s); reads also ignore expired data lazily so expiry does not depend on timer precision.

## Why single-process

All state is in one Node process by design (no shared store means nothing persistent to leak). Horizontal
scaling would need sticky routing and would add state-sharing risk; it is out of scope.
