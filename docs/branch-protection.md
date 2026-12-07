# Recommended branch protection (not applied automatically)

This repository's settings were **not** changed by the implementation, and branch protection is **not
claimed to be enabled**. A repository admin should configure on `main` (Settings -> Branches -> rule):

- Require a pull request and at least one approval; dismiss stale approvals.
- Require status checks to pass: `Verify (Node 22)`, `Verify (Node 24)`, `Browser smoke tests`, `npm audit`, `Dependency review`,
  `Secret scan (gitleaks)`, `CodeQL (JavaScript/TypeScript)` (confirm the exact names after the first run).
- Require branches up to date; require conversation resolution; block force pushes and deletions.
- Enable secret scanning and push protection, Dependabot alerts and security updates, and private
  vulnerability reporting.
- `.github/CODEOWNERS` currently lists only the repository owner; add real maintainers yourself.
