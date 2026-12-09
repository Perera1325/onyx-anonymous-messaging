# Dependency Review job: status and handling

**The Dependency Review check is failing, not passing, and it is not evidence of anything.**

- Job: `dependency-review` in `.github/workflows/security.yml` (uses `actions/dependency-review-action`).
- Failure on PR #7 (commit `d036328`) and earlier on PR #6: `HTTP 403 Forbidden` from the dependency-review
  "diff of dependencies between commits" API.
- Cause: a **repository configuration issue**. The repository's dependency graph is not enabled (checked:
  `GET /repos/Perera1325/onyx-anonymous-messaging/dependency-graph/sbom` returns 404). The workflow file itself says
  the action needs the dependency graph (and, for private repositories, GitHub Advanced Security).
- Not a code or dependency finding: no dependency diff was computed, so **no claim about dependency risk is made
  from this job.** Dependency risk is covered, for now, only by `npm audit` (passing) and the image scan.

## Required operator action

1. Repository Settings, Advanced Security (or Code security): enable **Dependency graph**. A private repository
   may also need GitHub Advanced Security enabled.
2. Re-run the failed job (the CLI form needs the run id of the `Security` workflow for the PR head commit):

   ```bash
   gh run list --workflow Security --branch hardening/key-recovery-m9 --limit 3
   gh run rerun <run-id> --failed
   ```

3. Record the result in the PR; only then may the check be described as passing.

## Handling until then

- Keep the job failing and visible. Do not make it non-blocking, remove it, or skip it to turn the PR green.
- The PR description and the audit state that this check is not a passing security check.
