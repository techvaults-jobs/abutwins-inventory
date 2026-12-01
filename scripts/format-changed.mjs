/**
 * Prettier on the files a change touches, not the whole codebase.
 *
 *   node scripts/format-changed.mjs check [base]   fail if a changed file is not formatted
 *   node scripts/format-changed.mjs write [base]   format the changed files
 *
 * base defaults to origin/main. Formatting everything at once would bury real
 * changes in a sea of spacing, so each file is brought into line the first
 * time someone changes it.
 */
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"

const mode = process.argv[2] === "write" ? "write" : "check"
const base = process.argv[3] || "origin/main"
const FORMATTED = /\.(ts|tsx|js|mjs|cjs|json|css|ya?ml|md)$/

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
const list = (filter) => {
  try {
    return git("diff", "--name-only", `--diff-filter=${filter}`, `${base}...HEAD`).split("\n")
  } catch {
    return git("diff", "--name-only", `--diff-filter=${filter}`, base).split("\n")
  }
}
const keep = (names) =>
  [...new Set(names)].filter((file) => file && FORMATTED.test(file) && existsSync(file) && !file.startsWith("package-lock"))

// New files must be formatted. Edited files get a warning: most of the code
// predates Prettier, and failing every edit would bury real changes in spacing.
const added = keep(list("A"))
const edited = keep([...list("MR"), ...(mode === "write" ? git("diff", "--name-only", "--diff-filter=ACMR").split("\n") : [])]).filter(
  (file) => !added.includes(file)
)

if (mode === "write") {
  const files = [...added, ...edited]
  if (files.length) execFileSync("npx", ["prettier", "--write", ...files], { stdio: "inherit" })
  console.log(files.length ? `Formatted ${files.length} file(s).` : "No changed files to format.")
  process.exit(0)
}

const unformatted = (files) => {
  if (!files.length) return []
  try {
    execFileSync("npx", ["prettier", "--list-different", ...files], { encoding: "utf8" })
    return []
  } catch (error) {
    return String(error.stdout || "")
      .split("\n")
      .filter(Boolean)
  }
}
const badNew = unformatted(added)
const badEdited = unformatted(edited)
for (const file of badEdited) console.log(`::warning file=${file}::Not formatted yet. Run npm run format:changed to tidy it.`)
if (badNew.length) {
  for (const file of badNew) console.log(`::error file=${file}::New file is not formatted.`)
  console.error(`\n${badNew.length} new file(s) are not formatted. Run: npm run format:changed`)
  process.exit(1)
}
console.log(`Formatting: ${added.length} new file(s) OK, ${badEdited.length} edited file(s) could be tidied.`)
