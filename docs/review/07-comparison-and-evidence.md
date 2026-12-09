# Comparison of the four approaches and test evidence

## 1. Comparison

| Criterion                        | A (shipped)                           | A-Hardened (implemented)                         | B (design only)                     | C (concept only)                 |
| -------------------------------- | ------------------------------------- | ------------------------------------------------ | ----------------------------------- | -------------------------------- |
| Rotations per attempt            | 2                                     | 1                                                | 0                                   | 0                                |
| Roster changes visible to others | 2                                     | 1                                                | 0                                   | 0                                |
| Member ids per attempt           | 1                                     | 1 (capped, reserved)                             | 0                                   | 0                                |
| Retry bound                      | 3 per connection, resets on reconnect | 3 per session and room, persistent, refills      | Per room (design)                   | Not applicable                   |
| Leader signal budget             | Shared with joins (starved)           | Separate                                         | Needs its own limit                 | Needs its own limit              |
| Stale / duplicate membership     | Stale entry if leave lost             | None from recovery                               | None                                | None                             |
| Behaviour at exhaustion          | Error notice, room kept               | Error notice, room kept, old identity kept       | Error notice                        | Not applicable                   |
| Relay that drops key updates     | Amplified to churn                    | Bounded churn                                    | Bounded requests, no churn          | **Not addressed**                |
| Relay cutting connections        | **Unbounded**                         | Bounded                                          | Bounded                             | Fixes the benign case            |
| New crypto message types         | None                                  | None                                             | 1 (+1 optional)                     | None                             |
| Changed protocol surface         | None                                  | 1 relay request, 1 error code                    | Relay rule for member to leader     | Relay `session:resume` behaviour |
| Cryptographic primitive changes  | None                                  | None                                             | None (new parsing)                  | None                             |
| Implementation status            | Shipped                               | On `hardening/key-recovery-m9`, tested           | Specification only                  | Concept only                     |
| Review burden                    | Low                                   | Low to medium (server budgets and relay request) | Highest (new parsing, replay state) | Medium (retention, staleness)    |
| Production readiness             | **Not claimed**                       | **Not claimed**                                  | n/a                                 | n/a                              |

## 2. Test evidence

Commands (from the repository root): `npm test` (vitest), `npx playwright test`, `npm run lint`,
`npx tsc --noEmit -p .`.

| Suite                                                                 | Branch                          | Result                                                         |
| --------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------- |
| `tests/integration/recovery-review.test.ts` (baseline A measurements) | `analysis/key-recovery-options` | 5 passed, 10 `it.todo`; 3 consecutive runs                     |
| `tests/unit/recovery.test.ts`                                         | `hardening/key-recovery-m9`     | 16 passed                                                      |
| `tests/integration/recovery-hardened.test.ts`                         | `hardening/key-recovery-m9`     | 9 passed, 14 `it.todo` (Option B and C specifications); 3 runs |
| Full vitest suite                                                     | `hardening/key-recovery-m9`     | 12 files, 158 passed, 14 todo                                  |
| Browser tests (Playwright, local Chrome)                              | `hardening/key-recovery-m9`     | 5 passed                                                       |
| Lint, typecheck, format                                               | `hardening/key-recovery-m9`     | clean                                                          |
| Mutation: client resets budget on resume                              | local, reverted                 | reconnect-cycle test fails (6 rejoins, expected 3)             |
| Mutation: `room:signal` back on the join limiter                      | local, reverted                 | starvation test fails                                          |

`it.todo` entries (14 on the hardening branch, 10 on the analysis branch) are **specifications for Option B and
Option C, not passing tests**. They do not count as evidence.

## 3. What the evidence does not cover

- **Many-session churn and 256-id exhaustion are documented limitations, not tested and not solved.**
- No real Tor run of the recovery path (neither A nor A-Hardened); CI Tor runs covered joins and messaging.
- No end-to-end 256-id exhaustion test (unit test covers the reserve logic with a lowered threshold).
- No load or soak test; no many-session churn test (S6 is documented, not tested).
- Server-side budgets are unit-tested with a fake clock, not across a real server restart (a restart erases rooms).
- Timer-based integration tests use short key-wait values and real sockets; they passed 3 of 3 runs, which is not
  a flakiness guarantee.
- Nothing here has been independently reviewed.
