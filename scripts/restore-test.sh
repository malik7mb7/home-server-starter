#!/bin/sh
# Prove that the backups can be restored, not only that they exist.
#
# For each repository (local, and off-site if it was used) it:
#   1. reads a random 5% of the stored data and checks it (restic check --read-data-subset),
#   2. restores the canary file of the latest snapshot into restore-test/ and
#      compares it with state/canary.txt, which backup.sh wrote for that snapshot,
#   3. for each source folder: compares the number of files in the snapshot with
#      the number backup.sh counted (restic ls --recursive), then restores one
#      file and checks its size.
# Only when every step passes does it write state/last-restore-test.
#
# The restored files are small and go to restore-test/. For the yearly full
# restore drill, see the setup guide: restore to another disk, never to the data disk.
#
# Run it as root, monthly, after a backup. Settings (environment):
#   CHECK_SUBSET   how much data to read and check (default: 5%)
#   COMPOSE        the compose command (default: docker compose)
#   NODE           the node command (default: node)
set -eu

cd "$(dirname "$0")/.."
COMPOSE="${COMPOSE:-docker compose}"
NODE="${NODE:-node}"
CHECK_SUBSET="${CHECK_SUBSET:-5%}"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { log "FAILED: $*"; exit 1; }

# Cron starts jobs with a short PATH, which often does not include node.
command -v "$NODE" >/dev/null 2>&1 ||
  fail "the node command \"$NODE\" was not found. Cron starts jobs with a short PATH: set PATH at the top of the crontab, or NODE to the full path of node."

[ -f .env ] || fail ".env is missing. Run: node bin/home-server.mjs init"
[ -s secrets/restic_password ] || fail "secrets/restic_password is missing. Run: node bin/home-server.mjs init"
[ -s state/canary.txt ] || fail "state/canary.txt is missing. Run scripts/backup.sh first."
[ -s state/backup-counts ] || fail "state/backup-counts is missing. Run scripts/backup.sh first."

restic_in() {
  service="$1"
  shift
  # "docker compose run" keeps standard input open for the container and reads
  # it, so give it none: otherwise it eats the input of a "while read" loop.
  $COMPOSE --profile backup run --rm --no-deps -T "$service" "$@" </dev/null
}

test_repo() {
  service="$1"
  label="$2"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)-$label"
  log "$label: reading and checking $CHECK_SUBSET of the stored data"
  restic_in "$service" check --read-data-subset="$CHECK_SUBSET" || fail "$label: the repository has errors"

  log "$label: restoring the canary file from the latest snapshot"
  restic_in "$service" restore latest --host home-server --target "/restore/$stamp" --include /source/state/canary.txt \
    || fail "$label: restore failed"
  restored="restore-test/$stamp/source/state/canary.txt"
  [ -f "$restored" ] || fail "$label: the restored file is missing ($restored)"
  cmp -s "$restored" state/canary.txt || fail "$label: the restored canary does not match state/canary.txt (is the latest snapshot older than the last canary?)"

  # One file from each source, and the number of files.
  grep '^source ' state/backup-counts > "restore-test/$stamp-sources.txt" || true
  while read -r _ name counted; do
    list="restore-test/$stamp-$name.json"
    restic_in "$service" ls --json --recursive --host home-server latest "/source/$name" > "$list" || fail "$label: cannot list /source/$name"
    info="$($NODE scripts/snapshot-files.mjs "/source/$name" < "$list")" || fail "$label: cannot read the list of /source/$name"
    found="$(printf '%s\n' "$info" | sed -n 1p)"
    size="$(printf '%s\n' "$info" | sed -n 2p)"
    path="$(printf '%s\n' "$info" | sed -n 3p)"
    # Files may change while the backup runs (Syncthing's own database files do),
    # so up to 10% fewer, or up to 2 fewer, is accepted. A source with files must
    # never come back empty.
    missing=$((counted - found))
    if [ "$counted" -gt 0 ] && [ "$found" -eq 0 ]; then
      fail "$label: the snapshot has no files in /source/$name, but backup.sh counted $counted"
    fi
    if [ $((found * 10)) -lt $((counted * 9)) ] && [ "$missing" -gt 2 ]; then
      fail "$label: the snapshot has $found files in /source/$name, but backup.sh counted $counted"
    fi
    if [ "$counted" -eq 0 ]; then
      log "$label: /source/$name is empty on purpose; nothing to restore"
      continue
    fi
    [ -n "$path" ] || fail "$label: no file found in /source/$name"
    restic_in "$service" restore latest --host home-server --target "/restore/$stamp" --include "$path" \
      || fail "$label: restoring a file from /source/$name failed"
    file="restore-test/$stamp$path"
    [ -f "$file" ] || fail "$label: the restored file from /source/$name is missing"
    [ "$(wc -c < "$file" | tr -d ' ')" = "$size" ] || fail "$label: the restored file from /source/$name has the wrong size"
    log "$label: /source/$name: $found files in the snapshot; one restored and checked"
  done < "restore-test/$stamp-sources.txt"

  rm -rf "restore-test/$stamp" restore-test/"$stamp"-* 2>/dev/null || log "$label: could not remove restore-test/$stamp; remove it as root"
  log "$label: restore test passed"
}

mkdir -p restore-test
test_repo backup local
if grep -qx 'offsite=yes' state/backup-counts; then
  test_repo backup-offsite offsite
else
  log "the last backup had no off-site copy: only the local repository was tested"
fi

date -u +%Y-%m-%dT%H:%M:%SZ > state/last-restore-test
log "all restore tests passed"
