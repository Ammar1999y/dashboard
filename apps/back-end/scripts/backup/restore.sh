#!/usr/bin/env bash
# Brings a backup back, on the server. Never into the database in use:
#
#   restore.sh database <settings> <dump|latest> <new database>  < private key
#   restore.sh files    <settings> <dump> [--dry-run]
#
# `database` reads the private key from its input and never writes it, so it can
# stay on the operator's machine:
#   ssh server restore.sh database /etc/app-backup/clinic.env latest \
#     restore_check < backup-key.txt
# `files` copies into the buckets of FILES_SOURCES what the dump may name and
# they lack, so give it settings whose sources are writable.
# Steps and rehearsal: reports/coolify-deployment.md §10.
set -euo pipefail
export LC_ALL=C

fail() {
  echo "restore: $*" >&2
  exit 1
}

command=${1:-}
settings=${2:-}
wanted=${3:-}
[[ $command == database || $command == files ]] &&
  [[ -n $settings && -n $wanted ]] ||
  fail "usage: restore.sh database <settings> <dump|latest> <new database> < private key
       restore.sh files <settings> <dump> [--dry-run]"
[[ -r $settings ]] || fail "cannot read $settings"
# shellcheck source=backup.env.example
source "$settings"

STAMP='[0-9]{8}T[0-9]{6}Z'
DUMP="^db-($STAMP)\.dump\.age\$"

if [[ $command == files ]]; then
  [[ $wanted =~ $DUMP ]] || fail "$wanted is not the name of a dump"
  since=${BASH_REMATCH[1]}
  dry=()
  [[ $# -eq 3 || (${4:-} == --dry-run && $# -eq 4) ]] ||
    fail "the only option is --dry-run"
  [[ $# -eq 3 ]] || dry=(--dry-run)
  for pair in ${FILES_SOURCES:?}; do
    kept="${FILES_TARGET:?}/${pair%%=*}"
    into=${pair#*=}
    rclone copy "${dry[@]}" --ignore-existing --metadata "$kept/current" "$into"
    # Deleted after the dump was taken, so it still names them.
    folders=$(rclone lsf --dirs-only "$kept/removed" || [[ $? -eq 3 ]])
    for folder in $folders; do
      folder=${folder%/}
      if [[ $folder =~ ^$STAMP$ && ! $folder < $since ]]; then
        rclone copy "${dry[@]}" --ignore-existing --metadata \
          "$kept/removed/$folder" "$into"
      fi
    done
  done
  echo "restore: files done in $SECONDS s"
  exit 0
fi

target=${4:-}
[[ $# -eq 4 && $target =~ ^[a-z][a-z0-9_]{0,62}$ ]] ||
  fail "name the new database: small letters, digits and _"
[[ $target != "${PG_DATABASE:?}" ]] ||
  fail "$target is the database in use; restore beside it, then switch"

# Taken first: the calls below would read the same input. In memory alone.
identity=$(cat)
[[ $identity == *AGE-SECRET-KEY-* ]] ||
  fail "give the private key on the input, as in the example above"

in_database() {
  docker exec -i "${PG_CONTAINER:?}" psql -X -q -t -A -v ON_ERROR_STOP=1 \
    -U "${PG_USER:?}" -d "$@"
}

found=$(in_database postgres -c "SELECT 1 FROM pg_database WHERE datname = '$target'")
[[ -z $found ]] || fail "the database $target exists already; drop it or name another"

if [[ $wanted == latest ]]; then
  wanted=$(rclone lsf --files-only "${DATABASE_TARGET:?}" |
    { grep -E "$DUMP" || true; } | sort | tail -n 1)
  [[ -n $wanted ]] || fail "there is no backup in $DATABASE_TARGET"
fi
[[ $wanted =~ $DUMP ]] || fail "$wanted is not the name of a dump"

umask 077
mkdir -p "${WORK_DIR:?}"
staging=$(mktemp -d "$WORK_DIR/restore.XXXXXX")
trap 'rm -rf "$staging"' EXIT

echo "restore: $wanted into $target"
rclone copyto "$DATABASE_TARGET/$wanted" "$staging/$wanted"
fetched=$SECONDS
in_database postgres -c "CREATE DATABASE $target TEMPLATE template0"
if ! age --decrypt --identity <(printf '%s\n' "$identity") "$staging/$wanted" |
  docker exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" -d "$target" \
    --exit-on-error; then
  fail "it stopped half way; drop $target before trying again"
fi
in_database "$target" -c ANALYZE
restored=$SECONDS

echo "restore: what it holds, to compare with the database in use"
in_database "$target" <<'SQL'
SELECT 'users ' || count(*) FROM users
UNION ALL SELECT 'files ' || count(*) FROM files
UNION ALL SELECT 'audit_logs ' || count(*) FROM audit_logs
UNION ALL SELECT 'newest audit row ' || coalesce(max(created_at)::text, 'none') FROM audit_logs;
SQL
echo "restore: fetched in $fetched s, restored in $((restored - fetched)) s"
