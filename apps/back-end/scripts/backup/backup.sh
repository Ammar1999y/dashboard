#!/usr/bin/env bash
# The daily backup, run on the SERVER by a systemd timer, not in a container:
#
#   backup.sh run   <settings file>   dump, encrypt, send, copy the files, prune
#   backup.sh check <settings file>   exit 1 when the newest backup is too old
#
# Needs docker, age and rclone. Set-up, restore and rehearsal:
# reports/coolify-deployment.md §10. The settings are backup.env.example.
#
# The dump is encrypted for a key whose private half is never on this server, so
# whoever takes the server or the store cannot read an old backup.
set -euo pipefail
export LC_ALL=C

fail() {
  echo "backup: $*" >&2
  exit 1
}

command=${1:-}
settings=${2:-}
[[ $command == run || $command == check ]] && [[ -n $settings && $# -eq 2 ]] ||
  fail "usage: backup.sh run|check <settings file>"
[[ -r $settings ]] || fail "cannot read $settings"
# shellcheck source=backup.env.example
source "$settings"

for name in PG_CONTAINER PG_USER PG_DATABASE AGE_RECIPIENT DATABASE_TARGET \
  FILES_TARGET FILES_SOURCES WORK_DIR; do
  [[ -n ${!name:-} ]] || fail "$name is not set in $settings"
done
KEEP_DAYS=${KEEP_DAYS:-30}
MAX_AGE_HOURS=${MAX_AGE_HOURS:-26}
MAX_REMOVED_FILES=${MAX_REMOVED_FILES:-2000}
for name in KEEP_DAYS MAX_AGE_HOURS MAX_REMOVED_FILES; do
  [[ ${!name} =~ ^[1-9][0-9]*$ ]] || fail "$name must be a whole number above 0"
done
# A private key here would undo what the encryption is for.
[[ $AGE_RECIPIENT == age1* ]] ||
  fail "AGE_RECIPIENT must be the PUBLIC key, which starts with age1"

STAMP='[0-9]{8}T[0-9]{6}Z'
DUMP="^db-($STAMP)\.dump\.age\$"

# What rclone lists, a missing folder (exit 3) being an empty one.
list() {
  rclone lsf "$@" || [[ $? -eq 3 ]]
}

newest_dump() {
  list --files-only "$DATABASE_TARGET" | { grep -E "$DUMP" || true; } |
    sort | tail -n 1
}

# Named by date, so age is read from the name: a copied object keeps the time of
# its first upload, not of the backup.
check_age() {
  local newest oldest_allowed
  newest=$(newest_dump)
  [[ -n $newest ]] || fail "there is no backup in $DATABASE_TARGET"
  oldest_allowed=$(date -u -d "-$MAX_AGE_HOURS hours" +%Y%m%dT%H%M%SZ)
  [[ $newest =~ $DUMP ]]
  [[ ! ${BASH_REMATCH[1]} < $oldest_allowed ]] ||
    fail "the newest backup, $newest, is older than $MAX_AGE_HOURS hours"
  echo "backup: the newest is $newest"
}

# Read by the application (`lib/maintenance/runs.ts`), whose operations address
# tells the outside monitor where `OPERATIONS_MONITOR` is on.
record() {
  docker exec -i "$PG_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 \
    -v "status=$1" -U "$PG_USER" -d "$PG_DATABASE" <<'SQL'
INSERT INTO job_runs (name, last_run_at, last_status, last_ok_at)
VALUES ('backup', now(), :'status', CASE WHEN :'status' = 'ok' THEN now() END)
ON CONFLICT (name) DO UPDATE SET
  last_run_at = excluded.last_run_at,
  last_status = excluded.last_status,
  last_ok_at = coalesce(excluded.last_ok_at, job_runs.last_ok_at);
SQL
}

if [[ $command == check ]]; then
  check_age
  exit 0
fi

umask 077
mkdir -p "$WORK_DIR"
staging=$(mktemp -d "$WORK_DIR/run.XXXXXX")
finish() {
  local code=$?
  rm -rf "$staging"
  if [[ $code -ne 0 ]]; then
    echo "backup: FAILED" >&2
    record failed || echo "backup: the failure could not be recorded" >&2
  fi
  exit "$code"
}
trap finish EXIT

stamp=$(date -u +%Y%m%dT%H%M%SZ)
dump="db-$stamp.dump.age"

# Encrypted before it touches the disk. Whole before it is sent, so a dump that
# stops half way never looks like a backup.
docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -d "$PG_DATABASE" \
  --format=custom | age --encrypt --recipient "$AGE_RECIPIENT" >"$staging/$dump"
rclone copyto --immutable "$staging/$dump" "$DATABASE_TARGET/$dump"
sent=$(rclone lsf --format s "$DATABASE_TARGET/$dump")
kept=$(stat -c %s "$staging/$dump")
[[ $sent == "$kept" ]] || fail "$dump arrived with $sent bytes of $kept"

# After the dump, so every file it names is copied. What the application deleted
# since the last run moves aside instead of going, for as long as a dump that
# names it is kept. An object never changes under its key, so size tells enough.
for pair in $FILES_SOURCES; do
  label=${pair%%=*}
  source_path=${pair#*=}
  [[ $label =~ ^[a-z]+$ && -n $source_path && $pair == *=* ]] ||
    fail "FILES_SOURCES must read label=remote:bucket, not $pair"
  rclone sync --size-only --fast-list --metadata \
    --max-delete "$MAX_REMOVED_FILES" \
    --backup-dir "$FILES_TARGET/$label/removed/$stamp" \
    "$source_path" "$FILES_TARGET/$label/current"
done

# Only now: a run that failed deletes nothing, so the last good backups stay
# however long the fault lasts.
cutoff=$(date -u -d "-$KEEP_DAYS days" +%Y%m%dT%H%M%SZ)
dumps=$(list --files-only "$DATABASE_TARGET")
for name in $dumps; do
  if [[ $name =~ $DUMP && ${BASH_REMATCH[1]} < $cutoff ]]; then
    rclone deletefile "$DATABASE_TARGET/$name"
  fi
done
for pair in $FILES_SOURCES; do
  removed="$FILES_TARGET/${pair%%=*}/removed"
  folders=$(list --dirs-only "$removed")
  for folder in $folders; do
    folder=${folder%/}
    if [[ $folder =~ ^$STAMP$ && $folder < $cutoff ]]; then
      rclone purge "$removed/$folder"
    fi
  done
done

check_age
record ok
echo "backup: done in $SECONDS s, $kept bytes"
