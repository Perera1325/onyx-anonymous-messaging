# Reviewer summary: all changes and unresolved risks

ONYX is **not production-ready**. No PR is open; nothing is merged or deployed. The feature branch
(`8a9951c`) is unchanged.

## Prominent limitations

1. **Many-session churn is not prevented**, only rate-limited by a per-room churn bucket.
2. **Member-ID exhaustion is mitigated, not solved** (`hardening/member-id-cap`). Ids are never reused, so a room
   that has burned its ids (256 by default, configurable) refuses every join and cannot recover; it now fails with a
   clear `ROOM_RETIRED` error and leaves the public list. The 32-id reserve protects only recovery attempts.
3. Roster and leader remain server-asserted (H-3). No independent cryptographic review has happened.

## What changed on `hardening/key-recovery-m9` (relative to `8a9951c`)

Source (8 files, no cryptography):

- `src/server/services/roomService.ts`: `rejoinPublic` (member-only, public rooms only, refused for the leader,
  id-reserve check, per-session budget, room churn bucket, atomic replace with rollback), `takeRejoin`, `takeChurn`;
  `joinPublic` also takes a churn token; session end removes the session's budget entry; room close erases budgets
  and id bookkeeping.
- `src/server/socket/handlers.ts`, `schemas.ts`, `server.ts`, `config.ts`: `room:rejoinPublic`, new `signal`
  limiter for `room:signal`, new settings (`SIGNAL_*`, `REJOIN_*`, `ROOM_CHURN_*`, `MEMBER_ID_RESERVE`).
- `src/shared/client/onyxClient.ts`: recovery state on the room (survives resume, cleared when a key arrives),
  recovery via `room:rejoinPublic` instead of leave + join, rollback to the old identity on refusal, leave on a
  timed-out acknowledgement, stop with a visible error at exhaustion.
- `src/shared/protocol.ts`, `constants.ts`: one request, one error code (`RECOVERY_LIMIT`).

Not touched: `src/shared/crypto/**`, `package.json`, lockfile, `docs/cryptographic-design.md`, the feature branch.

Review-readiness findings fixed in `5e44b76`: leader could change identity (now `FORBIDDEN`); a room-wide churn
refusal also spent the member's own budget (refunded); budget entries outlived the session and the room (erased).

## State transition of `room:rejoinPublic`

Checks in order: room exists and is public, caller is a current member, id reserve not reached, caller is not the leader,
member budget has a token, room churn has a token (refund the member token if not), then remove the old
identity and add the new one. If the add fails (reused id, unusable key, ids full) the old identity is restored.
One roster publication follows, so the leader rotates once.

## Budget behaviour summary

| Event                     | Result                                             |
| ------------------------- | -------------------------------------------------- |
| Reconnect                 | Kept                                               |
| Leave then join           | Kept (entry stays until session end or room close) |
| Session end / expiry      | Entry removed; new session is a new identity       |
| Room destruction / expiry | Everything erased                                  |
| Server restart            | Rooms and budgets gone together                    |
| Idle                      | Refills 1 per 10 minutes, capped at 3              |

## Unresolved risks

| Risk                                     | Status                                  |
| ---------------------------------------- | --------------------------------------- |
| Many-session churn                       | Documented, rate-limited, not prevented |
| Member-id exhaustion                     | Mitigated on `hardening/member-id-cap`  |
| Server-asserted roster and leader (H-3)  | Open by design                          |
| Recovery over real Tor                   | Untested                                |
| Refill and churn parameters              | Policy guesses, untested under load     |
| New relay request is new server surface  | Needs review                            |
| Option B (design) and Option C (concept) | Not implemented; `it.todo` only         |
| Independent cryptographic review         | Not done                                |

## Test evidence (verified at head; reproduce with `npm test`, `npx playwright test`)

158 passed + 14 `it.todo` (full vitest), of which the recovery tests are 16 (unit) + 9 (integration); Playwright 5/5;
lint, typecheck and format clean. Baseline Option A measurements (5 passed) are on `analysis/key-recovery-options`.
The 14 `it.todo` entries (10 Option B, 4 Option C) are specifications, not evidence.

## Decision needed from you

Approve or decline opening a draft PR for `hardening/key-recovery-m9` into the feature branch.
