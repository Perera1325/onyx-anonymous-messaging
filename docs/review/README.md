# Independent review package: public-room key recovery (audit M-8 / M-9)

> **Prominent limitations (not solved by any implemented change)**
>
> 1. **Many-session churn.** An attacker using many anonymous sessions can join, leave and rejoin a public room
>    repeatedly. The per-session recovery budget does not apply across sessions. The room churn bucket (30 per
>    minute by default) only slows this down.
> 2. **256-member-ID exhaustion.** Member ids are never reused (this prevents impersonating a departed member), and
>    a room stops admitting anyone after 256 ids. A sustained churn attack can therefore make a public room refuse
>    all joins, and no mechanism here recovers it (the room must expire or be recreated). The 32-id reserve only
>    keeps _recovery_ from consuming the last ids; it does not stop an attacker from using them. This needs an edge,
>    proof-of-work or capacity plan (audit M-4) that does not exist yet.
> 3. **The Dependency Review CI job fails (HTTP 403, dependency graph disabled). It is not a passing check.**
> 4. The server still asserts roster and leader (H-3). Nothing is independently reviewed.

Status: **for independent review. ONYX is not production-ready.** Nothing is merged or deployed. Option B and
Option C are **not implemented**; their tests are `it.todo` specifications only.

| Doc                                                                                          | Contents                                                         |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [01-option-a-baseline.md](01-option-a-baseline.md)                                           | Shipped Option A exactly, measured vs derived vs untested        |
| [02-option-a-hardened.md](02-option-a-hardened.md)                                           | M-9 fixes implemented on the hardening branch, limits            |
| [03-option-b-design.md](03-option-b-design.md)                                               | Leader-side retransmission design and threat model (design only) |
| [04-option-c-concept.md](04-option-c-concept.md)                                             | Server RAM redelivery concept and open security questions        |
| [05-architecture-and-protocol-diagrams.md](05-architecture-and-protocol-diagrams.md)         | Architecture and sequence diagrams                               |
| [06-threat-models-and-attack-scenarios.md](06-threat-models-and-attack-scenarios.md)         | Attack scenarios across all options                              |
| [07-comparison-and-evidence.md](07-comparison-and-evidence.md)                               | Comparison table and test evidence, with gaps                    |
| [08-questions-for-the-independent-reviewer.md](08-questions-for-the-independent-reviewer.md) | Explicit questions                                               |

Earlier combined analysis: [../key-recovery-review.md](../key-recovery-review.md). Audit: [../security-audit.md](../security-audit.md) (M-8, M-9).

## Branches

- `feature/onyx-initial-implementation` @ `8a9951c`: shipped Option A, **untouched**.
- `analysis/key-recovery-options` @ `6ac02f2`: baseline measurements and doc (no source changes).
- `hardening/key-recovery-m9`: A-Hardened plus this package, based on `8a9951c`. Code commits: `298a76f` (fixes),
  `5e44b76` (review-readiness fixes). Use `git log 8a9951c..hardening/key-recovery-m9` for the exact head.

Branch only; **no PR is open.**

No cryptographic primitive, key derivation or key-update format is changed by any branch.

## Implemented tests vs specifications

| Kind                                                  | Where                                                                          | Count | Counts as evidence?                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------ | ----- | ------------------------------------ |
| Implemented, passing (baseline Option A measurements) | `tests/integration/recovery-review.test.ts` on `analysis/key-recovery-options` | 5     | Yes                                  |
| Implemented, passing (hardened, server, fake clock)   | `tests/unit/recovery.test.ts`                                                  | 16    | Yes                                  |
| Implemented, passing (hardened, real sockets)         | `tests/integration/recovery-hardened.test.ts`                                  | 9     | Yes                                  |
| **`it.todo` specification, Option B**                 | `tests/integration/recovery-hardened.test.ts`                                  | 10    | **No: not implemented, not passing** |
| **`it.todo` specification, Option C**                 | `tests/integration/recovery-hardened.test.ts`                                  | 4     | **No: not implemented, not passing** |

Full vitest run on `hardening/key-recovery-m9`: 158 passed, 14 todo (172 total).
