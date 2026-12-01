#!/usr/bin/env bash
# Restore drill: prove a backup can be brought back, table by table.
#
#   scripts/verify-backup.sh <backup.dump|backup.dump.gpg> <manifest.json> "<scratch postgres url>"
#
# The scratch database is emptied first: NEVER point this at a shop database.
# It refuses a URL that looks like Railway or one named "railway".
# Encrypted backups need BACKUP_PASSPHRASE. Exit 0 only when every table in the
# manifest is restored with the rows it held when the backup was taken.
set -euo pipefail

FILE="${1:?Give the backup file}"
MANIFEST="${2:?Give its manifest}"
SCRATCH="${3:?Give a throwaway database URL to restore into}"
PG_RESTORE="${PG_RESTORE:-pg_restore}"
PSQL="${PSQL:-psql}"

case "$SCRATCH" in
  *rlwy.net*|*railway.internal*|*/railway|*/railway\?*)
    echo "Refusing: that looks like the shop's own database. Restore drills go to a throwaway database."
    exit 2 ;;
esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
dump="$FILE"
if [[ "$FILE" == *.gpg ]]; then
  : "${BACKUP_PASSPHRASE:?This backup is encrypted: set BACKUP_PASSPHRASE}"
  gpg --batch --quiet --pinentry-mode loopback --passphrase-fd 3 -d -o "$work/backup.dump" "$FILE" 3<<<"$BACKUP_PASSPHRASE"
  dump="$work/backup.dump"
fi

expected_sha=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['sha256'])" "$MANIFEST")
actual_sha=$(sha256sum "$dump" | cut -d' ' -f1)
if [ "$expected_sha" != "$actual_sha" ]; then
  echo "FAILED: the backup does not match its manifest (sha256). It was changed or damaged."
  exit 1
fi

echo "Restoring into the scratch database"
"$PSQL" "$SCRATCH" -qc "drop schema if exists public cascade; create schema public;"
# Railway's Postgres stamps each column with a private setting (pg_attver)
# that standard Postgres does not know. It carries no data, so it is left out;
# everything else must restore without a single error.
"$PG_RESTORE" --no-owner --no-acl -f - "$dump" | grep -v "SET (pg_attver=" | "$PSQL" "$SCRATCH" -q -v ON_ERROR_STOP=1 >/dev/null

echo "Counting every table against the manifest"
python3 - "$MANIFEST" "$SCRATCH" "$PSQL" <<'PY'
import json, subprocess, sys
manifest, url, psql = sys.argv[1], sys.argv[2], sys.argv[3]
m = json.load(open(manifest))
rows = m["rows"]
before = m.get("rowsBefore", rows)
bad = []
for table, after in sorted(rows.items()):
    low, high = sorted([before.get(table, after), after])
    got = int(subprocess.check_output([psql, url, "-Atc", f'select count(*) from public."{table}"']).strip())
    # The dump is one moment between the counts taken before and after it.
    if not low <= got <= high:
        bad.append(f"{table}: expected {low}" + (f"–{high}" if high != low else "") + f", restored {got}")
if bad:
    print("FAILED:\n  " + "\n  ".join(bad))
    sys.exit(1)
print(f"OK: {len(rows)} tables, {sum(rows.values()):,} rows, every count matches the moment of the backup.")
PY
