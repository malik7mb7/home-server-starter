#!/bin/sh
# Set the user name and password of the Syncthing web interface.
#
# Usage: scripts/syncthing-password.sh USER-NAME
#
# The password is read without showing it when you type it, or from standard
# input when that is not a terminal (one line). It is never put on a command
# line, so it does not appear in "ps", in the shell history or in logs.
#
# How: Syncthing is stopped, then "syncthing generate --gui-user USER-NAME
# --gui-password -" runs once in a new container of the same service, with the
# same folder. It writes the user name and a bcrypt hash of the password into
# config.xml and keeps the device keys. Then Syncthing is started again.
# ("syncthing cli" does not work for this in the official image: STGUIADDRESS
# is set there, so it asks for --gui-address and --gui-apikey.)
#
# Settings (environment):
#   COMPOSE   the compose command (default: docker compose)
set -eu

cd "$(dirname "$0")/.."
COMPOSE="${COMPOSE:-docker compose}"

fail() { printf 'FAILED: %s\n' "$*" >&2; exit 1; }

[ "$#" -eq 1 ] && [ -n "$1" ] || { echo "Usage: scripts/syncthing-password.sh USER-NAME" >&2; exit 2; }
user="$1"
case "$user" in
  -*|*[!A-Za-z0-9._@-]*) fail "use only letters, digits and . _ @ - in the user name" ;;
esac
[ -f .env ] || fail ".env is missing. Run: node bin/home-server.mjs init"

password=""
if [ -t 0 ]; then
  printf 'New password for %s (at least 12 characters): ' "$user" >&2
  stty -echo
  trap 'stty echo' EXIT INT TERM
  IFS= read -r password || true
  stty echo
  trap - EXIT INT TERM
  printf '\n' >&2
else
  IFS= read -r password || true
fi
[ "${#password}" -ge 12 ] || fail "the password must have at least 12 characters; nothing was changed"

$COMPOSE stop syncthing || fail "could not stop Syncthing; nothing was changed"
printf '%s\n' "$password" | $COMPOSE run --rm --no-deps -T syncthing generate --gui-user "$user" --gui-password - \
  || fail "could not set the password; start Syncthing again with: docker compose up -d syncthing"
password=""
$COMPOSE up -d syncthing || fail "the password is set, but Syncthing did not start again"
echo "Syncthing: the web interface now asks for user $user and the new password."
