# Architecture and protocol diagrams

Mermaid diagrams (rendered by GitHub). Trust boundaries: the relay is untrusted for confidentiality; it is trusted
for roster and leader (audit H-3).

## 1. Architecture and trust boundaries

```mermaid
flowchart LR
  subgraph Browser A [Browser: leader A]
    GA[GroupChannel + keys, RAM only]
  end
  subgraph Browser B [Browser: member B]
    GB[GroupChannel + keys, RAM only]
  end
  R[(Relay: sessions, rooms, rosters, ciphertext, RAM only)]
  GA <-- "room:signal, msg:send: ciphertext only" --> R
  GB <-- "room:signal, msg:send: ciphertext only" --> R
  R -. "trusted for: who is in the room, who leads (H-3)" .-> GB
```

## 2. Normal key distribution (all options)

```mermaid
sequenceDiagram
  participant B as Member B
  participant S as Relay
  participant A as Leader A
  B->>S: room:joinPublic(memberId, boxPk, signPk)
  S-->>A: room:members (roster hash changes)
  A->>A: rotate(): new epoch key
  A->>S: room:signal(to B, box(epoch, key, rosterHash))
  S-->>B: room:signal
  B->>B: accept only from roster[0]; epoch > current; hash matches
```

## 3. Failure: the key update is lost (root cause M-8)

```mermaid
sequenceDiagram
  participant B as Member B
  participant S as Relay
  participant A as Leader A
  A->>S: room:signal(to B, key update)
  Note over B,S: B's socket is detached or the relay drops it
  S--xB: lost (server only emits to the current socket)
  B->>S: session:resume
  S-->>B: roster only, signals are never re-sent
  Note over B: B waits forever without recovery
```

## 4. Option A (shipped): leave + join

```mermaid
sequenceDiagram
  participant B as Member B
  participant S as Relay
  participant A as Leader A
  Note over B: key wait expired (20 s / 45 s), attempts from a timer closure
  B->>S: room:leave
  S-->>A: roster without B
  A->>A: rotation 1
  B->>B: new identity and member id
  B->>S: room:joinPublic
  S-->>A: roster with B'
  A->>A: rotation 2
  A->>S: key update for B'
  Note over B,S: reconnect: watchGroupKey(room) restarts at attempts = 0
```

## 5. Option A-Hardened: atomic rejoin with persistent budgets

```mermaid
sequenceDiagram
  participant B as Member B
  participant S as Relay (budget per session and room)
  participant A as Leader A
  Note over B: attempts stored on the room, cleared only when a key arrives
  B->>S: room:rejoinPublic(new identity)
  S->>S: member? id reserve? rejoin budget? churn bucket?
  alt refused (RECOVERY_LIMIT / ROOM_FULL / RATE_LIMITED)
    S-->>B: error, old identity kept
    B->>B: stop, keep room, tell the user
  else accepted
    S->>S: replace old identity with the new one, one step
    S-->>A: roster (one change)
    A->>A: one rotation
    A->>S: key update (separate signal limiter)
    S-->>B: key update
  end
```

## 6. Option B (design only): member-driven request

```mermaid
sequenceDiagram
  participant B as Member B (keyless)
  participant S as Relay
  participant A as Leader A
  B->>S: room:signal(to A, KEY_REQUEST: type 0x02, lastEpoch, rosterHash, counter)
  S-->>A: signal (member to leader needs a relay rule change)
  A->>A: current member? hash == mine? counter newer? rate limit ok?
  A->>S: room:signal(to B, KEY_UPDATE, current epoch only, same format)
  S-->>B: key update
  Note over A,B: no roster change, no rotation, no new member id
```

## 7. Option C (concept only): redelivery on resume

```mermaid
sequenceDiagram
  participant A as Leader A
  participant S as Relay (RAM slot per room and target)
  participant B as Member B
  A->>S: room:signal(to B)
  S--xB: B detached, not delivered
  S->>S: keep latest undelivered signal (RAM only)
  B->>S: session:resume
  S-->>B: roster, then the buffered signal once
  S->>S: erase slot
```
