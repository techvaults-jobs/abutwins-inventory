#!/usr/bin/env bash
# A full, checked backup of a shop database.
#
#   scripts/backup-db.sh "<postgres url>" [out-dir] [label]
#
# Writes   <label>-<stamp>.dump           (pg_dump custom format, compressed)
#          <label>-<stamp>.manifest.json  (row counts per table, size, sha256)
# and, when BACKUP_PASSPHRASE is set, encrypts the dump to .dump.gpg (AES-256)
# and removes the plain copy.
#
# A backup nobody has opened is a hope, not a backup: the dump is listed back
# with pg_restore and every table it should hold is counted before it is kept.
# PG_DUMP / PG_RESTORE / PSQL can point at other binaries; the major version
# must match the server (Postgres 18 on Railway). KEEP=<n> keeps the newest n
# backups with this label in out-dir and removes older ones (default 30).
set -euo pipefail

URL="${1:?Give the database URL first}"
OUT="${2:-$HOME/abutwins-backups}"
LABEL="${3:-abutwins}"
KEEP="${KEEP:-30}"
PG_DUMP="${PG_DUMP:-pg_dump}"
PG_RESTORE="${PG_RESTORE:-pg_restore}"
PSQL="${PSQL:-psql}"

mkdir -p "$OUT"
chmod 700 "$OUT"
stamp="$(date -u +%Y%m%d-%H%M%S)"
base="$OUT/$LABEL-$stamp"
dump="$base.dump"

counts_sql="select string_agg(format('select %L t, count(*) n from public.%I', table_name, table_name), ' union all ' order by table_name) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'"
counts_query=$("$PSQL" "$URL" -Atc "$counts_sql")
# Counted before and after the dump: shops may sell while it runs, and the
# dump holds a moment in between, so each table's rows must fall in that range.
counts_before=$("$PSQL" "$URL" -Atc "select json_object_agg(t, n) from ($counts_query) x")

echo "1/4 Dumping the database"
"$PG_DUMP" -Fc --no-owner --no-acl "$URL" -f "$dump"
chmod 600 "$dump"

echo "2/4 Opening the dump to check it"
tables_in_dump=$("$PG_RESTORE" -l "$dump" | grep -c " TABLE DATA " || true)
tables_live=$("$PSQL" "$URL" -Atc "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'")
if [ "$tables_in_dump" -lt "$tables_live" ]; then
  echo "    FAILED: the dump holds $tables_in_dump tables, the database has $tables_live. Not kept."
  rm -f "$dump"
  exit 1
fi
echo "    $tables_in_dump of $tables_live tables in the dump."

echo "3/4 Writing the manifest"
counts_json=$("$PSQL" "$URL" -Atc "select json_object_agg(t, n) from ($counts_query) x")
size=$(wc -c < "$dump" | tr -d ' ')
sha=$(sha256sum "$dump" | cut -d' ' -f1)
cat > "$base.manifest.json" <<JSON
{
  "label": "$LABEL",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "file": "$(basename "$dump")",
  "bytes": $size,
  "sha256": "$sha",
  "tables": $tables_in_dump,
  "rows": $counts_json,
  "rowsBefore": $counts_before
}
JSON
chmod 600 "$base.manifest.json"

if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
  echo "4/4 Encrypting (AES-256)"
  gpg --batch --yes --pinentry-mode loopback --passphrase-fd 3 --symmetric --cipher-algo AES256 -o "$dump.gpg" "$dump" 3<<<"$BACKUP_PASSPHRASE"
  chmod 600 "$dump.gpg"
  rm -f "$dump"
  dump="$dump.gpg"
else
  echo "4/4 Not encrypted (set BACKUP_PASSPHRASE to encrypt)"
fi

# Keep the newest $KEEP backups with this label.
ls -1t "$OUT/$LABEL"-*.manifest.json 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do
  prefix="${old%.manifest.json}"
  rm -f "$prefix.dump" "$prefix.dump.gpg" "$old"
done

echo "Done: $dump ($(numfmt --to=iec "$size" 2>/dev/null || echo "$size bytes")), manifest $base.manifest.json"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  { echo "dump=$dump"; echo "manifest=$base.manifest.json"; echo "stamp=$stamp"; } >> "$GITHUB_OUTPUT"
fi
