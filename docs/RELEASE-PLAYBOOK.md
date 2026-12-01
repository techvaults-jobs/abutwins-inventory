# Release playbook

How a change gets from a laptop to the shops without breaking them, how the
data is kept safe, and what to do when something goes wrong. Everything here
is free: it runs on Railway's own build, on the database, and on a laptop.
There is no GitHub Actions.

## The rules

1. **Production runs only what is on GitHub `main`.** Never `railway up` from a
   laptop. On 13 Nov 2026 code was uploaded by hand; GitHub fell behind
   production, and on 1 Dec a push of older code tried to drop the dealer
   tables and took the site down for an hour.
2. **`main` is released only with `npm run release`.** The git hook refuses any
   other push to `main`.
3. **The database never loses data because code was deployed.** The schema
   guard blocks any change that drops a table, a column or an enum value in
   use. A planned removal is done on purpose, after a backup, with its
   fingerprint (below).
4. **No release without a fresh, checked backup.**
5. **Every release is checked live and rolled back if broken.**

## The four gates

| Where                                               | What                                                                                                                                                                                       | If it fails                                                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| **Laptop, before any push** (`.githooks/pre-push`)  | Types and lint; refuses direct pushes to `main`                                                                                                                                            | Push refused                                                                                              |
| **`npm run release`** (`scripts/release.sh`)        | On `main` and in step with GitHub · types, lint, formatting · **schema guard against production** · checked production backup · push · waits for Railway · **smoke test of the live site** | Stops before deploying; or, after deploying, **rolls back** to the version that was live and checks again |
| **Railway build** (`npm run deploy:build`)          | Schema valid, types, lint, production build                                                                                                                                                | No deploy: the running version stays live                                                                 |
| **Railway start** (`scripts/schema-guard.ts apply`) | Applies schema changes that only add; refuses any that drop data                                                                                                                           | App does not start, fails its health check: the running version stays live                                |

The old start step `prisma db push --accept-data-loss` is gone: it is what
tried to delete the dealer tables on 1 Dec.

## Releasing

```bash
npm run hooks:install          # once per laptop
git switch main && git pull
git merge --no-ff my-branch     # bring the finished work in
npm run release -- --dry        # every check + a backup, no deploy
npm run release                 # check, back up, deploy, verify (or roll back)
```

Settings live in `~/.abutwins/release.env` (never committed, `chmod 600`):

```bash
SCHEMA_GUARD_URL=postgresql://ci_readonly:…@hopper.proxy.rlwy.net:14045/railway?sslmode=require
BACKUP_PASSPHRASE=…            # keep a copy offline: without it backups cannot be opened
SITE_URL=https://abutwinsvault.com
RAILWAY_SERVICE=abutwins-inventory
```

## Everyday commands

```bash
npm run verify               # types + lint + formatting
npm run format:changed       # format the files you changed
npm run schema:check         # would this release drop data? (uses SCHEMA_GUARD_URL)
npm run release:check        # verify + schema check + production build
npm run smoke -- https://abutwinsvault.com
npm run db:backup -- "<postgres url>" ~/abutwins-backups
npm run db:verify-backup -- <file.dump[.gpg]> <file.manifest.json> "<throwaway db url>"
npm run deploy:rollback -- --to <deployment id>   # needs RAILWAY_* variables, see the script
```

## Backups

- **Before every release**, `npm run release` takes one (`pre-release-<commit>`).
- **Every night at 02:00**, on this Windows computer: `npm run backup:schedule`
  installs a Windows scheduled task (free, no cloud) that runs the backup in
  WSL. The computer must be on; `~/abutwins-backups/backup.log` shows each
  night's OK or FAILED. Remove with `npm run backup:schedule -- remove`.
- Each backup is opened and counted before it is kept, with a manifest of
  every table's rows and a sha256. The newest 60 are kept.
- **Prove a backup restores** (do it monthly): `npm run db:verify-backup` into a
  throwaway database; it fails unless every table comes back with its rows.
- **Off-site copy:** copy `~/abutwins-backups` to Google Drive or OneDrive
  (free), e.g. by pointing the Drive desktop app at that folder through
  `\\wsl$\Ubuntu\home\<you>\abutwins-backups`. Backups are encrypted when
  `BACKUP_PASSPHRASE` is set.

## Uptime

Free external monitors watch the site from outside, even when every laptop is
off: [UptimeRobot](https://uptimerobot.com) or Better Stack, free tier, a
keyword monitor on `https://abutwinsvault.com/api/health` expecting
`"database":"ok"`, every 5 minutes, alerting by email and SMS.

## Planned schema removals

1. Make sure no code uses it and no row still needs it (move or archive the data).
2. `npm run schema:check` prints a **fingerprint** for exactly that change.
3. Take a backup (`npm run db:backup`).
4. Set the Railway variable `ALLOW_DESTRUCTIVE_SCHEMA` to that fingerprint,
   and export it before `npm run release`.
5. Remove it afterwards. A different change has a different fingerprint, so an
   old approval can never let a new drop through.

## If a release goes wrong

`npm run release` rolls back by itself. If it could not:

1. Railway → _abutwins-inventory_ → **Deployments** → the last good one
   (`~/abutwins-backups/known-good-deployments.log` lists them) → **⋮ → Rollback**.
2. `npm run smoke -- https://abutwinsvault.com` until it passes.
3. `git revert` the bad commit on a branch, so the next release does not bring it back.

## If the site is down

1. Railway → service logs. Database? `Postgres` service status and volume.
2. App up but database "unreachable": restart the Postgres service.
3. Crash on start with "schema-guard … Blocked": the code and the database
   disagree. Roll back, then fix the schema on a branch.
4. Billing: Railway pauses everything when an invoice is unpaid. Keep a
   working card on the account (this caused the 30 Nov shutdown).

## Restoring a backup

1. Prove it first: `npm run db:verify-backup -- <file> <manifest> "<throwaway url>"`.
2. Restore into the shop database **only with the owner's go-ahead**, after
   backing up what is there now:
   ```bash
   gpg -d backup.dump.gpg > backup.dump      # passphrase: BACKUP_PASSPHRASE
   pg_restore --no-owner --no-acl -f - backup.dump | grep -v "SET (pg_attver=" | psql "<url>" -v ON_ERROR_STOP=1
   ```
   (`pg_attver` is a Railway-only column setting standard Postgres rejects; it holds no data.)

## One-time setup

**Read-only database user** for the schema check and backups (run once on
production, as the owner):

```sql
CREATE ROLE ci_readonly LOGIN PASSWORD '<long random>';
GRANT CONNECT ON DATABASE railway TO ci_readonly;
GRANT USAGE ON SCHEMA public TO ci_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ci_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ci_readonly;
```
