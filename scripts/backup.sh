#!/bin/sh
# Back up the server with restic: to the local repository, then a copy to the
# off-site repository if BACKUP_REPO_OFFSITE is set.
#
# Usage: scripts/backup.sh [--init]
#   --init   create the repositories on the first run. Without it, a missing
#            repository is an error, so an unmounted backup disk is never
#            mistaken for a new, empty one.
#
# Run it as root (for example from root's crontab), because restic and Docker
# need it. Before restic starts, "node bin/home-server.mjs preflight" checks that
# the backup disk is mounted and that no source folder is missing or empty.
# Each run also writes a new "canary" file that restore-test.sh restores and
# compares, to prove that a restore works.
#
# Old snapshots are removed only in the local repository, and only after
# "restic check" has passed. The off-site repository should be append-only, so
# its old snapshots are removed on the off-site computer (see the setup guide).
#
# Settings (environment):
#   KEEP_DAILY, KEEP_WEEKLY, KEEP_MONTHLY   how many snapshots to keep (7, 5, 12)
#   COMPOSE                                 the compose command (default: docker compose)
#   NODE                                    the node command (default: node)
set -eu

cd "$(dirname "$0")/.."
COMPOSE="${COMPOSE:-docker compose}"
NODE="${NODE:-node}"
KEEP_DAILY="${KEEP_DAILY:-7}"
KEEP_WEEKLY="${KEEP_WEEKLY:-5}"
KEEP_MONTHLY="${KEEP_MONTHLY:-12}"

INIT=no
for arg in "$@"; do
  case "$arg" in
    --init) INIT=yes ;;
    *) echo "Usage: scripts/backup.sh [--init]" >&2; exit 2 ;;
  esac
done

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { log "FAILED: $*"; exit 1; }

# Cron starts jobs with a short PATH, which often does not include node.
command -v "$NODE" >/dev/null 2>&1 ||
  fail "the node command \"$NODE\" was not found. Cron starts jobs with a short PATH: set PATH at the top of the crontab, or NODE to the full path of node."

[ -f .env ] || fail ".env is missing. Run: node bin/home-server.mjs init"
[ -s secrets/restic_password ] || fail "secrets/restic_password is missing. Run: node bin/home-server.mjs init"

# restic runs in a container; this runs "restic <args>" in the given service.
restic_in() {
  service="$1"
  shift
  # "docker compose run" keeps standard input open for the container and reads
  # it, so give it none: otherwise it eats the input of a "while read" loop.
  $COMPOSE --profile backup run --rm --no-deps -T "$service" "$@" </dev/null
}

mkdir -p state restore-test
rm -f state/preflight.txt

# 1. The backup disk is mounted, and no source folder is missing or empty.
$NODE bin/home-server.mjs preflight || fail "the checks before the backup did not pass (see above); nothing was backed up"
[ -s state/preflight.txt ] || fail "state/preflight.txt was not written"
offsite_set() { grep -qx 'offsite=yes' state/preflight.txt; }

# A repository must exist, unless --init was given.
ensure_repo() {
  service="$1"
  label="$2"
  shift 2
  if restic_in "$service" cat config >/dev/null 2>&1; then
    return 0
  fi
  [ "$INIT" = yes ] || fail "$label: no restic repository found. If this is the first backup, run: scripts/backup.sh --init"
  log "creating the $label repository"
  restic_in "$service" init "$@" || fail "could not create the $label repository"
}

# 2. A new canary: random text that only this backup has.
canary="$(date -u +%Y-%m-%dT%H:%M:%SZ) $(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
printf '%s\n' "$canary" > state/canary.txt

# 3. Local repository: back up, check, then remove old snapshots.
ensure_repo backup local
log "backing up to the local repository"
restic_in backup backup --host home-server /source || fail "backup to the local repository"
restic_in backup check || fail "the local repository has errors; no old snapshots were removed"
restic_in backup forget --host home-server --keep-daily "$KEEP_DAILY" --keep-weekly "$KEEP_WEEKLY" --keep-monthly "$KEEP_MONTHLY" --prune \
  || fail "removing old snapshots from the local repository"

# 4. Off-site repository: copy the snapshots there and check it. Nothing is deleted there.
if offsite_set; then
  ensure_repo backup-offsite off-site --copy-chunker-params
  log "copying snapshots to the off-site repository"
  restic_in backup-offsite copy --no-lock || fail "copy to the off-site repository"
  restic_in backup-offsite check || fail "the off-site repository has errors"
else
  log "BACKUP_REPO_OFFSITE is empty: no off-site copy (see the 3-2-1 rule in the setup guide)"
fi

# The file counts of this backup, for restore-test.sh.
cp state/preflight.txt state/backup-counts
date -u +%Y-%m-%dT%H:%M:%SZ > state/last-backup
log "backup finished"
