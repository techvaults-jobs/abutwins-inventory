# Release playbook

How a change gets from a laptop to the shops without breaking them, how the
data is kept safe, and what to do when something goes wrong.

## The rules

1. **Production runs only what is on GitHub `main`.** Never deploy from a
   laptop (`railway up`). On 13 Nov 2026 code was uploaded by hand; GitHub fell
   behind production, and on 1 Dec a normal push of older code tried to drop the
   dealer tables and took the site down for an hour.
2. **Nobody pushes straight to `main`.** Work on a branch, open a pull request,
   let the release gate run, merge when it is green.
3. **Railway deploys only after the release gate passes** ("Wait for CI").
4. **The database never loses data because code was deployed.** The schema
   guard blocks any change that drops a table, a column or an enum value in
   use. A planned removal is done on purpose, after a backup, with its
   fingerprint (below).
5. **No release without a fresh backup.** The gate backs production up before
   Railway may deploy; a nightly backup is restored in a drill to prove it works.
6. **Every deploy is checked live and rolled back automatically if broken.**

## What runs, and when

| When                        | Workflow                                  | What it does                                                                                                                                                                                          | Blocks the release? |
| --------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Every pull request and push | **Release gate** (`ci.yml`)               | Types, lint, formatting of changed files, secrets scan, production build, fresh-database install through the schema guard, demo data and every money/stock check, schema compared with **production** | Yes, any red job    |
| Push to `main`              | Release gate → **Backup before deploy**   | Encrypted, checked production backup (90 days)                                                                                                                                                        | Yes                 |
| Railway reports a deploy    | **Post-deploy check** (`post-deploy.yml`) | Smoke test of the live site; healthy → recorded as known-good; broken → automatic rollback + urgent issue                                                                                             | Rolls back          |
| Every 15 minutes            | **Uptime watch** (`uptime.yml`)           | Smoke test; opens one "Site down" issue, closes it when back                                                                                                                                          | —                   |
| 02:00 every night           | **Nightly backup** (`backup.yml`)         | Backup, restore drill into a throwaway database, row counts compared, optional off-site copy; issue on failure                                                                                        | —                   |

At app start on Railway, `scripts/schema-guard.ts apply` replaces the old
`prisma db push --accept-data-loss`. It applies changes that only add and
refuses the rest, so a bad deploy fails its health check and Railway keeps
the version that is running.

## Everyday commands

```bash
npm run hooks:install        # once per laptop: checks before every push, no pushes to main
npm run verify               # types + lint + formatting (what the gate starts with)
npm run format:changed       # format the files you changed
SCHEMA_GUARD_URL="<read-only prod url>" npm run schema:check   # would this release drop data?
npm run release:check        # everything above + a production build
npm run smoke -- https://abutwinsvault.com
npm run db:backup -- "<postgres url>" ~/abutwins-backups       # checked backup + manifest
npm run db:verify-backup -- <file.dump[.gpg]> <file.manifest.json> "<throwaway db url>"
```

## Planned schema removals

When a table, column or enum value really must go:

1. Make sure no code uses it and no row still needs it (move or archive the data).
2. Run `npm run schema:check` against production. It prints a **fingerprint**
   for exactly that change.
3. Take a backup (`npm run db:backup`).
4. Set the GitHub variable `ALLOW_DESTRUCTIVE_SCHEMA` and the Railway variable
   of the same name to that fingerprint, merge, and let it deploy.
5. Remove both variables afterwards. A different change has a different
   fingerprint, so an old approval can never let a new drop through.

## If a deploy goes wrong

The post-deploy check rolls back by itself. If it could not:

1. Railway → _abutwins-inventory_ → **Deployments** → the last good one
   (tags `railway-good/<id>` on GitHub list them) → **⋮ → Rollback**,
   or `npm run deploy:rollback -- --to <deployment id>` with the
   `RAILWAY_*` variables set.
2. `npm run smoke -- https://abutwinsvault.com` until it passes.
3. Revert the bad change on GitHub (`git revert`, pull request) so the next
   push does not deploy it again.

## If the site is down

1. Railway → service logs. Database? `Postgres` service status and volume.
2. App up but database "unreachable": restart the Postgres service.
3. Crash on start: read the start log. "schema-guard … Blocked" means the code
   and database disagree: roll back (above), then fix the schema in a branch.
4. Billing: Railway pauses everything when an invoice is unpaid. Keep a
   working card on the account (this caused the 30 Nov shutdown).

## Restoring a backup

1. Download the artifact (Actions → Nightly backup or Release gate → the run →
   Artifacts) or take the file from off-site storage.
2. Prove it first: `npm run db:verify-backup -- <file> <manifest> "<throwaway url>"`.
3. Restore into the shop database **only with the owner's go-ahead**, after
   backing up what is there now:
   ```bash
   gpg -d backup.dump.gpg > backup.dump      # passphrase: BACKUP_PASSPHRASE
   pg_restore --no-owner --no-acl -f - backup.dump | grep -v "SET (pg_attver=" | psql "<url>" -v ON_ERROR_STOP=1
   ```
   (`pg_attver` is a Railway-only column setting that standard Postgres rejects; it holds no data.)

## One-time setup

**GitHub → Settings → Secrets and variables → Actions**

| Name                                                                 | Kind               | Value                                                                                                 |
| -------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------- |
| `PROD_DATABASE_URL_READONLY`                                         | secret             | Public URL of the production database for a **read-only** user (below)                                |
| `BACKUP_PASSPHRASE`                                                  | secret             | A long random passphrase. Keep a copy offline: without it the backups cannot be opened                |
| `RAILWAY_API_TOKEN`                                                  | secret             | Railway → Account → Tokens (for automatic rollback)                                                   |
| `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID` | variables          | The project, `production` environment and `abutwins-inventory` service ids                            |
| `SITE_URL`                                                           | variable           | `https://abutwinsvault.com`                                                                           |
| `BACKUP_S3_*`                                                        | secrets (optional) | `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `ENDPOINT` for an off-site copy (S3 or Cloudflare R2) |

**Read-only database user** (run once on production, as the owner):

```sql
CREATE ROLE ci_readonly LOGIN PASSWORD '<long random>';
GRANT CONNECT ON DATABASE railway TO ci_readonly;
GRANT USAGE ON SCHEMA public TO ci_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ci_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ci_readonly;
```

**Railway → abutwins-inventory → Settings → Source:** turn on **Wait for CI**
(Railway's "check suites") so a push to `main` deploys only after the release
gate is green.

**GitHub → Settings → Branches → `main`:** require a pull request and the
**Release gate** check before merging; block force pushes.
