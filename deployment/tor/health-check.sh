#!/usr/bin/env bash
# Read-only health check for an ONYX onion deployment. Prints PASS/FAIL lines; exits non-zero on any FAIL.
# It never prints key material. Optional end-to-end check through a Tor SOCKS proxy:
#   TOR_SOCKS=127.0.0.1:9050 ./health-check.sh
set -uo pipefail

HS_DIR="${ONYX_HS_DIR:-/var/lib/tor/onyx}"
APP_URL="${ONYX_APP_URL:-http://127.0.0.1:3000}"
APP_SOCKET="${ONYX_APP_SOCKET:-}"
FAILS=0

pass() { echo "PASS  $*"; }
fail() {
  echo "FAIL  $*"
  FAILS=$((FAILS + 1))
}

# 1. Tor service running
if command -v systemctl > /dev/null 2>&1 && (systemctl is-active --quiet tor || systemctl is-active --quiet tor@default); then
  pass "tor service is active"
else
  fail "tor service is not active (or systemctl unavailable)"
fi

# 2. Hostname file looks like a v3 onion address (56 base32 chars)
HOST_FILE="$HS_DIR/hostname"
if [ -r "$HOST_FILE" ]; then
  host="$(tr -d '\n' < "$HOST_FILE")"
  if printf '%s' "$host" | grep -Eq '^[a-z2-7]{56}\.onion$'; then
    pass "hostname file contains a v3 onion address"
  else
    fail "hostname file does not contain a v3 onion address"
  fi
else
  fail "cannot read $HOST_FILE (run as root or the tor user)"
  host=""
fi

# 3. Service directory permissions
if [ -d "$HS_DIR" ]; then
  mode="$(stat -c '%a' "$HS_DIR")"
  [ "$mode" = "700" ] && pass "$HS_DIR mode is 700" || fail "$HS_DIR mode is $mode (expected 700)"
else
  fail "$HS_DIR does not exist"
fi

# 4. Application answers locally with the minimal health payload
if [ -n "$APP_SOCKET" ]; then
  body="$(curl -fsS --max-time 5 --unix-socket "$APP_SOCKET" http://localhost/healthz 2> /dev/null || true)"
else
  body="$(curl -fsS --max-time 5 "$APP_URL/healthz" 2> /dev/null || true)"
fi
[ "$body" = '{"status":"ok"}' ] && pass "application /healthz ok" || fail "application /healthz did not return {\"status\":\"ok\"}"

# 5. Backend must not listen on a public interface
if command -v ss > /dev/null 2>&1; then
  if ss -ltn 2> /dev/null | awk '{print $4}' | grep -Eq '^(0\.0\.0\.0|\*|\[::\]):3000$'; then
    fail "port 3000 is listening on a public interface"
  else
    pass "port 3000 is not exposed on a public interface"
  fi
fi

# 6. Optional end-to-end through Tor
if [ -n "${TOR_SOCKS:-}" ] && [ -n "$host" ]; then
  if curl -fsS --max-time 60 --socks5-hostname "$TOR_SOCKS" "http://$host/healthz" 2> /dev/null | grep -q '"ok"'; then
    pass "onion service reachable through Tor"
  else
    fail "onion service not reachable through $TOR_SOCKS (it can take minutes to publish)"
  fi
else
  echo "SKIP  end-to-end onion check (set TOR_SOCKS=host:port to enable)"
fi

[ "$FAILS" -eq 0 ] && echo "ALL CHECKS PASSED" || echo "$FAILS CHECK(S) FAILED"
exit "$FAILS"
