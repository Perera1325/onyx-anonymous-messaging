#!/usr/bin/env bash
# Configures a Tor v3 onion service for ONYX on Ubuntu/Debian.
#
# DRY RUN by default: prints what it would do. Pass --apply to make changes (requires root).
# This script never prints or copies private keys, and never touches the repository.
#
# Environment overrides:
#   ONYX_HS_DIR      HiddenServiceDir            (default /var/lib/tor/onyx)
#   ONYX_TARGET      HiddenServicePort target    (default unix:/run/onyx/onyx.sock)
#   TOR_USER         owner of the service dir    (default debian-tor)
#   TORRC            torrc to modify             (default /etc/tor/torrc)
set -euo pipefail

HS_DIR="${ONYX_HS_DIR:-/var/lib/tor/onyx}"
TARGET="${ONYX_TARGET:-unix:/run/onyx/onyx.sock}"
TOR_USER="${TOR_USER:-debian-tor}"
TORRC="${TORRC:-/etc/tor/torrc}"
MARK_BEGIN="# BEGIN ONYX onion service (managed by setup-onion-service.sh)"
MARK_END="# END ONYX onion service"
APPLY=0

for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    -h | --help)
      sed -n '2,13p' "$0"
      exit 0
      ;;
    *)
      echo "unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

die() {
  echo "error: $*" >&2
  exit 1
}
say() { echo "[onyx-tor] $*"; }

# --- validation (runs in dry-run too) --------------------------------------------------------
case "$HS_DIR" in
  /*) ;;
  *) die "ONYX_HS_DIR must be an absolute path" ;;
esac
case "$HS_DIR" in
  *"$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd || echo /nonexistent)"*)
    die "HiddenServiceDir must live outside the repository" ;;
esac
case "$TARGET" in
  unix:/*) ;;
  127.0.0.1:[0-9]* | "[::1]":[0-9]*) ;;
  *) die "ONYX_TARGET must be a unix:/path socket or a loopback host:port (never a public address)" ;;
esac

APPARMOR_PROFILE=/etc/apparmor.d/system_tor
APPARMOR_LOCAL=/etc/apparmor.d/local/system_tor

BLOCK="$MARK_BEGIN
HiddenServiceDir ${HS_DIR}/
HiddenServiceVersion 3
HiddenServicePort 80 ${TARGET}
${MARK_END}"

if [ "$APPLY" -ne 1 ]; then
  say "DRY RUN. With --apply this script would:"
  say "  1. require root and an installed 'tor' (see docs/tor-setup.md for installation)"
  say "  2. create ${HS_DIR} owned by ${TOR_USER}, mode 0700"
  say "  3. back up ${TORRC} and append this block (if not already present):"
  echo "$BLOCK" | sed 's/^/       /'
  case "$TARGET" in
    unix:/*)
      say "  3b. if the AppArmor profile ${APPARMOR_PROFILE} exists, allow Tor to connect to ${TARGET#unix:} via ${APPARMOR_LOCAL}"
      say "      (Debian/Ubuntu confine tor; without this the onion service starts but every stream fails)" ;;
  esac
  say "  4. run 'tor --verify-config', reload Tor, and print the generated .onion hostname"
  exit 0
fi

# --- apply -----------------------------------------------------------------------------------
[ "$(id -u)" -eq 0 ] || die "--apply must run as root"
command -v tor > /dev/null 2>&1 || die "tor is not installed. Install it first (docs/tor-setup.md)"
id "$TOR_USER" > /dev/null 2>&1 || die "user '$TOR_USER' does not exist"
[ -f "$TORRC" ] || die "$TORRC not found"

install -d -m 0700 -o "$TOR_USER" -g "$TOR_USER" "$HS_DIR"
chmod 0700 "$HS_DIR"

if grep -qF "$MARK_BEGIN" "$TORRC"; then
  say "torrc already contains the ONYX block; leaving it unchanged"
else
  backup="${TORRC}.bak.$(date +%Y%m%d%H%M%S)"
  cp -p "$TORRC" "$backup"
  say "backed up torrc to $backup"
  printf '\n%s\n' "$BLOCK" >> "$TORRC"
fi

case "$TARGET" in
  unix:/*)
    if [ -f "$APPARMOR_PROFILE" ] && command -v apparmor_parser > /dev/null 2>&1; then
      sock="${TARGET#unix:}"
      rule="${sock} rw,"
      if grep -qF "$rule" "$APPARMOR_LOCAL" 2> /dev/null; then
        say "AppArmor local override already allows ${sock}"
      else
        say "allowing Tor to connect to ${sock} in the AppArmor profile (${APPARMOR_LOCAL})"
        install -d -m 0755 "$(dirname "$APPARMOR_LOCAL")"
        printf '# ONYX: let Tor reach the ONYX unix socket\n%s\n' "$rule" >> "$APPARMOR_LOCAL"
        apparmor_parser -r "$APPARMOR_PROFILE" || die "could not reload the AppArmor profile"
      fi
    fi ;;
esac

say "verifying configuration"
# Tor refuses to validate a config as root when HiddenServiceDir belongs to the Tor user, so verify as that user.
if ! verify_out="$(runuser -u "$TOR_USER" -- tor --verify-config -f "$TORRC" 2>&1)"; then
  # Tor's configuration messages never contain key material; show them so the operator can fix the cause.
  echo "$verify_out" | sed 's/^/  tor: /' >&2
  die "tor --verify-config failed; restore the backup (${backup:-none}) and review $TORRC"
fi

say "reloading tor"
if command -v systemctl > /dev/null 2>&1; then
  systemctl reload tor@default 2> /dev/null || systemctl reload tor 2> /dev/null || systemctl restart tor
else
  die "systemctl not found; reload Tor manually"
fi

say "waiting for the hostname file (Tor generates the keys on first start)"
for _ in $(seq 1 30); do
  [ -s "$HS_DIR/hostname" ] && break
  sleep 1
done
[ -s "$HS_DIR/hostname" ] || die "no hostname file after 30s; check 'journalctl -u tor'"

say "your onion address is:"
cat "$HS_DIR/hostname"
say "Back up ${HS_DIR}/hs_ed25519_secret_key offline if you want to keep this address. Never commit it."
