/**
 * Schema guard: the database must never lose data because code was deployed.
 *
 * On 1 Dec 2026 a deploy started the app with `prisma db push
 * --accept-data-loss`. The code on GitHub was older than the code that had
 * built the production database, so the push set out to drop the dealer
 * consignment tables and three stock-move kinds still in use. It only stopped
 * because the first step failed, and the site was down for an hour.
 *
 * This compares the schema in the code with a real database and sorts every
 * change into SAFE (adds something) or DESTRUCTIVE (drops a table or column,
 * removes an enum value, changes a column's type, adds a NOT NULL that rows may
 * not meet). Then:
 *
 *   tsx scripts/schema-guard.ts check     report, exit 1 if anything destructive
 *   tsx scripts/schema-guard.ts apply     apply safe changes; refuse destructive
 *
 * A destructive change is allowed only when it was planned: set
 * ALLOW_DESTRUCTIVE_SCHEMA to the fingerprint this script prints for that exact
 * change (after a backup). A different change has a different fingerprint, so
 * an old approval can never let a new drop through.
 *
 * DATABASE_URL is the database to compare with (SCHEMA_GUARD_URL wins if set,
 * so CI can point it at production read-only while the app uses its own).
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync } from "node:fs"

type Finding = { statement: string; why: string }

const mode = process.argv[2] === "apply" ? "apply" : "check"
const url = process.env.SCHEMA_GUARD_URL || process.env.DATABASE_URL
if (!url) {
  console.error("schema-guard: set DATABASE_URL (or SCHEMA_GUARD_URL) to the database to compare with.")
  process.exit(2)
}

function prisma(args: string[]) {
  return execFileSync("npx", ["prisma", ...args], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  })
}

function statementsOf(sql: string) {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(/;\s*\n/)
    .map((part) => part.trim().replace(/;$/, ""))
    .filter((part) => part && !/^(BEGIN|COMMIT)$/i.test(part))
}

/** Why a statement can lose or break data, or null when it only adds. */
function danger(statement: string, all: string[]): string | null {
  const s = statement.replace(/\s+/g, " ")
  if (/^DROP TABLE/i.test(s)) return "drops a whole table and every row in it"
  if (/DROP COLUMN/i.test(s)) return "drops a column and its data"
  if (/^DROP TYPE/i.test(s)) return "drops an enum type"
  if (/^TRUNCATE|^DELETE FROM/i.test(s)) return "deletes rows"
  if (/ALTER COLUMN .* (SET DATA )?TYPE /i.test(s)) {
    // Prisma removes enum values by rebuilding the type as X_new and casting
    // the column to it: any row holding a removed value makes this fail or lose it.
    const rebuilt = /TYPE "?(\w+)_new"?/i.exec(s)
    if (rebuilt && all.some((other) => new RegExp(`CREATE TYPE "?${rebuilt[1]}_new"?`, "i").test(other))) {
      return `removes values from the ${rebuilt[1]} enum; rows still using them would break`
    }
    return "changes a column's type; existing values may not convert"
  }
  if (/ALTER COLUMN .* SET NOT NULL/i.test(s)) return "makes a column required; existing empty rows would fail"
  if (/^ALTER TYPE .* RENAME/i.test(s)) return "renames an enum type"
  if (/^ALTER TABLE .* RENAME/i.test(s)) return "renames a table or column; code still using the old name breaks"
  return null
}

function summary(markdown: string) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
}

let sql: string
try {
  sql = prisma(["migrate", "diff", "--from-url", url, "--to-schema-datamodel", "prisma/schema.prisma", "--script"])
} catch (error) {
  const err = error as { stderr?: string; message: string }
  console.error("schema-guard: could not compare the schema with the database.\n", err.stderr || err.message)
  process.exit(2)
}

const statements = statementsOf(sql)
const findings: Finding[] = []
const safe: string[] = []
for (const statement of statements) {
  const why = danger(statement, statements)
  if (why) findings.push({ statement, why })
  else safe.push(statement)
}
const fingerprint = createHash("sha256")
  .update(findings.map((row) => row.statement).join("\n"))
  .digest("hex")
  .slice(0, 16)
const approved = findings.length > 0 && process.env.ALLOW_DESTRUCTIVE_SCHEMA === fingerprint

const lines: string[] = []
if (statements.length === 0) {
  lines.push("✅ Schema matches the database. Nothing to change.")
} else {
  lines.push(`Schema changes against the database: ${safe.length} safe, ${findings.length} destructive.`)
  if (safe.length) {
    lines.push("", "Safe (only adds):")
    for (const statement of safe) lines.push(`  + ${statement.split("\n")[0].slice(0, 160)}`)
  }
  if (findings.length) {
    lines.push("", "DESTRUCTIVE:")
    for (const row of findings) lines.push(`  ✗ ${row.statement.split("\n")[0].slice(0, 160)}\n      → ${row.why}`)
    lines.push(
      "",
      approved
        ? `Approved by ALLOW_DESTRUCTIVE_SCHEMA=${fingerprint}.`
        : `Blocked. If this change is planned, take a backup, then set ALLOW_DESTRUCTIVE_SCHEMA=${fingerprint} for that one deploy. ` +
            "If it is not planned, the code is older than the database: bring the missing models back into prisma/schema.prisma."
    )
  }
}
console.log(lines.join("\n"))
summary(
  [
    "### Schema guard",
    statements.length === 0
      ? "✅ The schema matches the database."
      : `**${safe.length} safe · ${findings.length} destructive**${findings.length ? (approved ? " (approved)" : " — **blocked**") : ""}`,
    findings.length
      ? [
          "",
          "| Destructive change | Why |",
          "|---|---|",
          ...findings.map((row) => `| \`${row.statement.split("\n")[0].slice(0, 120).replace(/\|/g, "\\|")}\` | ${row.why} |`),
          "",
          `Fingerprint: \`${fingerprint}\``,
        ].join("\n")
      : "",
  ].join("\n")
)

if (findings.length && !approved) process.exit(1)

if (mode === "apply" && statements.length) {
  // Safe changes only reach here (or approved destructive ones). Without
  // --accept-data-loss Prisma itself refuses anything it thinks loses data.
  const args = ["db", "push", "--skip-generate"]
  if (approved) args.push("--accept-data-loss")
  try {
    console.log(prisma(args))
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message: string }
    console.error("schema-guard: the database refused the change.\n", err.stdout ?? "", err.stderr || err.message)
    process.exit(1)
  }
}
