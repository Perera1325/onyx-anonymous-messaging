# Independent protocol review package: guide for the reviewer

ONYX is not production-ready. This package supports an independent cryptographic and protocol review of
public-room group-key recovery. Nothing is deployed; PR #7 is a draft.

## 1. Scope

In scope: public-room key distribution and its recovery after a lost key update (`GroupChannel`, the relay's
signal rules, Option A as shipped, A-Hardened, and the Option B and C designs).

Out of scope unless you choose otherwise: private rooms, UI, Tor deployment hardening, the build and supply chain.

## 2. Reading order

1. [README](README.md): limitations and index.
2. [09 reviewer summary](09-reviewer-summary.md).
3. [05 diagrams](05-architecture-and-protocol-diagrams.md), then [01 baseline](01-option-a-baseline.md).
4. [02 hardened](02-option-a-hardened.md), [03 Option B](03-option-b-design.md), [04 Option C](04-option-c-concept.md).
5. [06 threat models](06-threat-models-and-attack-scenarios.md), [07 comparison and evidence](07-comparison-and-evidence.md).
6. [08 questions](08-questions-for-the-independent-reviewer.md) (please answer each).
7. [10 test plan](10-test-plan-tor-id-exhaustion-churn.md) and [11 dependency review status](11-dependency-review-403.md).
8. [12 H-3 signed-roster design](12-h3-signed-roster-design.md) (design only, nothing implemented).
9. Existing design documents: `docs/cryptographic-design.md`, `docs/threat-model.md`, `docs/security-audit.md`.

## 3. Code to read

| Area                  | Files                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------- |
| Group key protocol    | `src/shared/crypto/groupChannel.ts` (not modified by this work)                                 |
| Client recovery       | `src/shared/client/onyxClient.ts` (`watchGroupKey`, `recoverGroupKey`, `rejoinPublic`)          |
| Relay recovery rules  | `src/server/services/roomService.ts` (`rejoinPublic`, `takeRejoin`, `takeChurn`, `relaySignal`) |
| Limiters and handlers | `src/server/socket/handlers.ts`, `src/server/config.ts`                                         |

## 4. Reproducing the evidence

```bash
git clone https://github.com/Perera1325/onyx-anonymous-messaging && cd onyx-anonymous-messaging
git switch hardening/key-recovery-m9
npm ci
npm test                      # vitest: expect all passing plus 14 todo
npx vitest run tests/unit/recovery.test.ts tests/integration/recovery-hardened.test.ts
npx playwright install chromium && npx playwright test
# Baseline measurements of the shipped behaviour (separate branch):
git switch analysis/key-recovery-options && npx vitest run tests/integration/recovery-review.test.ts
```

Branches: `feature/onyx-initial-implementation` (shipped Option A), `analysis/key-recovery-options` (baseline),
`hardening/key-recovery-m9` (A-Hardened and this package). `it.todo` entries are specifications, not tests.

## 5. What we ask of the reviewer

- An answer or "out of scope" for each question in 08.
- A recommendation: A-Hardened alone, A-Hardened plus C, or B, with reasons.
- Findings in the template below; anything that blocks a production claim marked as such.

```text
ID:
Severity (critical / high / medium / low / info):
Component and file:
Description:
Attack scenario (attacker capability and steps):
Evidence (test, code reference, or reasoning):
Suggested fix or required decision:
Blocks production claim (yes / no):
```

## 6. Known gaps in the evidence

See [07](07-comparison-and-evidence.md) and [10](10-test-plan-tor-id-exhaustion-churn.md): no real-Tor recovery run,
no 256-id exhaustion end to end, no many-session churn test, thresholds unverified. (The Dependency Review check failed earlier for a repository-settings reason and now passes; it checks
the dependency diff only, see [11](11-dependency-review-403.md).)
