#!/usr/bin/env bash
# Ship main to the shops, safely. The one way to release.
#
#   npm run release            full release
#   npm run release -- --dry   every check and the backup, but no deploy
#
# 1. The code:      on main, nothing uncommitted, same as GitHub
# 2. The checks:    types, lint, formatting of changed files
# 3. The database:  the schema guard against PRODUCTION (read-only): nothing
#                   may drop data unless approved by its fingerprint
# 4. The backup:    a checked (and, with a passphrase, encrypted) production
#                   backup, kept in ~/abutwins-backups
# 5. The deploy:    push main; Railway builds it, running the same checks
#                   again (a failed build never goes live)
# 6. The proof:     waits for the deploy, smoke-tests the live site
# 7. The way back:  if it is broken, rolls back to the deployment that was
#                   live before, and checks again
#
# Settings come from ~/.abutwins/release.env (never committed):
#   SCHEMA_GUARD_URL=postgresql://…   production, read-only user preferred
#   BACKUP_PASSPHRASE=…               optional, encrypts the backups
#   SITE_URL=https://abutwinsvault.com
#   RAILWAY_SERVICE=abutwins-inventory
# The Railway CLI must be logged in (railway login) and linked to the project.
set -euo pipefail

DRY=0
[ "${1:-}" = "--dry" ] && DRY=1
CONFIG="${RELEASE_ENV:-$HOME/.abutwins/release.env}"
# shellcheck disable=SC1090
[ -f "$CONFIG" ] && set -a && . "$CONFIG" && set +a
SITE_URL="${SITE_URL:-https://abutwinsvault.com}"
RAILWAY_SERVICE="${RAILWAY_SERVICE:-abutwins-inventory}"
BACKUPS="${BACKUP_DIR:-$HOME/abutwins-backups}"
cd "$(dirname "$0")/.."

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[31m✗ %s\033[0m\n' "$*"; exit 1; }
railway_q() { railway "$@" 2>/dev/null | grep -viE "config as code|migrate|keep working" || true; }

say "1/7 The code"
[ "$(git branch --show-current)" = "main" ] || fail "Release from main only (you are on $(git branch --show-current)). Merge your branch into main first."
[ -z "$(git status --porcelain --untracked-files=no)" ] || fail "There are uncommitted changes. Commit or stash them first."
git fetch -q origin main
[ "$(git rev-list --count HEAD..origin/main)" = "0" ] || fail "GitHub main has commits you do not have. git pull first."
SHA=$(git rev-parse HEAD)
echo "   Releasing $(git log -1 --format='%h %s')"

say "2/7 Checks: types, lint, formatting"
npx tsc --noEmit
npx eslint . --quiet
# Formatting is a warning here, never a blocker: an urgent fix must not wait on spacing.
node scripts/format-changed.mjs check origin/main || echo "   (formatting warnings only; run npm run format:changed when convenient)"

say "3/7 Schema against production"
[ -n "${SCHEMA_GUARD_URL:-}" ] || fail "Set SCHEMA_GUARD_URL in $CONFIG (the production database, read-only user)."
node scripts/use-postgres-schema.mjs >/dev/null
npx tsx scripts/schema-guard.ts check || fail "The schema guard blocked this release. Nothing was deployed."

say "4/7 Backup of production"
KEEP="${KEEP:-60}" bash scripts/backup-db.sh "$SCHEMA_GUARD_URL" "$BACKUPS" "pre-release-${SHA:0:7}"

LIVE_BEFORE=$(railway_q deployment list --service "$RAILWAY_SERVICE" --json | python3 -c "import json,sys;d=[x for x in json.load(sys.stdin) if x['status']=='SUCCESS'];print(d[0]['id'] if d else '')")
echo "   Live now: ${LIVE_BEFORE:-unknown} (the way back if this release is broken)"

if [ "$DRY" = "1" ]; then
  say "Dry run: every check passed and a backup was taken. Nothing was deployed."
  exit 0
fi

say "5/7 Deploying"
RELEASE_SCRIPT=1 git push origin main
echo "   Pushed. Railway builds and checks it now (5–10 minutes)."

say "6/7 Waiting for Railway, then checking the live site"
status=""
for _ in $(seq 1 90); do
  sleep 10
  status=$(railway_q deployment list --service "$RAILWAY_SERVICE" --json | python3 -c "
import json,sys
sha=sys.argv[1]
d=[x for x in json.load(sys.stdin) if ((x.get('meta') or {}).get('commitHash') or '')==sha]
print(d[0]['status'] if d else 'WAITING')" "$SHA")
  printf '\r   Railway: %-12s' "$status"
  case "$status" in SUCCESS|FAILED|CRASHED|REMOVED) break ;; esac
done
echo
case "$status" in
  FAILED|CRASHED)
    fail "Railway's build or start failed (checks or schema guard). The earlier version is still live. Read the Railway logs, fix, release again." ;;
  SUCCESS) ;;
  *) fail "Railway did not finish in 15 minutes (status $status). Check Railway before doing anything else." ;;
esac

if node scripts/smoke-test.mjs "$SITE_URL" --wait 300; then
  NEW_LIVE=$(railway_q deployment list --service "$RAILWAY_SERVICE" --json | python3 -c "import json,sys;d=[x for x in json.load(sys.stdin) if x['status']=='SUCCESS'];print(d[0]['id'] if d else '')")
  echo "$(date -u +%FT%TZ) $NEW_LIVE ${SHA:0:7}" >> "$BACKUPS/known-good-deployments.log"
  say "7/7 ✅ Released ${SHA:0:7}. The site is live and healthy."
  exit 0
fi

say "7/7 ✗ The live site failed its check. Rolling back to $LIVE_BEFORE"
[ -n "$LIVE_BEFORE" ] || fail "No earlier deployment recorded. Roll back by hand: Railway → Deployments → last good one → Rollback."
railway_q api "mutation { deploymentRollback(id: \"$LIVE_BEFORE\") }"
node scripts/smoke-test.mjs "$SITE_URL" --wait 300 && fail "Rolled back; the site works again on the earlier version. Fix the change, then release again." \
  || fail "Rolled back, but the site still fails its check. Follow docs/RELEASE-PLAYBOOK.md → If the site is down."
