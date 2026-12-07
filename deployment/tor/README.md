# Tor deployment helpers

- `setup-onion-service.sh`: dry-run by default; `--apply` (root) installs a torrc snippet and creates the
  key directory with mode 0700. Refuses public forward targets.
- `health-check.sh`: local checks only (app `/healthz`, tor service state, hostname file present). It does
  not prove reachability over Tor; use the two-client procedure in [../../docs/tor-setup.md](../../docs/tor-setup.md).

No onion address or key material is stored in this repository.
