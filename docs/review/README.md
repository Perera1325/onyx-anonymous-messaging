# Independent review package: public-room key recovery (audit M-8 / M-9)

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
- `analysis/key-recovery-options`: baseline measurements and doc (no source changes).
- `hardening/key-recovery-m9`: A-Hardened plus this package (based on the feature branch).

No cryptographic primitive, key derivation or key-update format is changed by any branch.
