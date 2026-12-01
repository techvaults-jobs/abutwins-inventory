/**
 * Put the last good deployment back on Railway.
 *
 *   node scripts/railway-rollback.mjs [--dry-run] [--to <deployment id>]
 *   node scripts/railway-rollback.mjs --live        print the live deployment id
 *
 * Needs RAILWAY_API_TOKEN (an account or team token; Railway → Account →
 * Tokens) or RAILWAY_TOKEN (a project token), and the service to act on:
 * RAILWAY_PROJECT_ID, RAILWAY_ENVIRONMENT_ID, RAILWAY_SERVICE_ID.
 *
 * Railway marks a crashed deployment REMOVED once another replaces it, the
 * same as a healthy one, so its status cannot say which were good. The
 * post-deploy check records each deployment that passed the smoke test as a
 * git tag railway-good/<id>; KNOWN_GOOD (comma-separated ids, newest first)
 * lists them, and only those are ever chosen. --to names one by hand.
 * --dry-run says what it would do and stops.
 */
const API = "https://backboard.railway.com/graphql/v2"
const dryRun = process.argv.includes("--dry-run")
const toArg = process.argv.indexOf("--to")
const chosen = toArg > 0 ? process.argv[toArg + 1] : null
const knownGood = (process.env.KNOWN_GOOD || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean)
const { RAILWAY_API_TOKEN, RAILWAY_TOKEN, RAILWAY_PROJECT_ID, RAILWAY_ENVIRONMENT_ID, RAILWAY_SERVICE_ID } = process.env
if (!(RAILWAY_API_TOKEN || RAILWAY_TOKEN) || !RAILWAY_PROJECT_ID || !RAILWAY_ENVIRONMENT_ID || !RAILWAY_SERVICE_ID) {
  console.error("Set RAILWAY_API_TOKEN (or RAILWAY_TOKEN), RAILWAY_PROJECT_ID, RAILWAY_ENVIRONMENT_ID and RAILWAY_SERVICE_ID.")
  process.exit(2)
}

async function gql(query, variables) {
  const headers = { "Content-Type": "application/json" }
  if (RAILWAY_API_TOKEN) headers.Authorization = `Bearer ${RAILWAY_API_TOKEN}`
  else headers["Project-Access-Token"] = RAILWAY_TOKEN
  const res = await fetch(API, { method: "POST", headers, body: JSON.stringify({ query, variables }) })
  const body = await res.json()
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "))
  return body.data
}

const data = await gql(
  `query ($input: DeploymentListInput!) {
    deployments(input: $input, first: 20) { edges { node { id status createdAt meta } } }
  }`,
  { input: { projectId: RAILWAY_PROJECT_ID, environmentId: RAILWAY_ENVIRONMENT_ID, serviceId: RAILWAY_SERVICE_ID } }
)
const list = data.deployments.edges.map((edge) => edge.node).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
const live = list.find((row) => row.status === "SUCCESS")
const label = (row) =>
  `${row.id.slice(0, 8)} ${row.status} ${row.createdAt} ${row.meta?.commitHash ? row.meta.commitHash.slice(0, 7) : "(no commit: uploaded by hand)"}`
if (!live) {
  console.error("No live deployment found.")
  process.exit(1)
}
if (process.argv.includes("--live")) {
  console.log(live.id)
  process.exit(0)
}
const target = chosen
  ? list.find((row) => row.id === chosen || row.id.startsWith(chosen))
  : list.find((row) => row.id !== live.id && knownGood.some((id) => row.id === id || row.id.startsWith(id)))
console.log(`Live now:     ${label(live)}`)
if (!target) {
  console.error(
    chosen
      ? `Deployment ${chosen} is not among the last 20.`
      : "No known-good deployment to go back to (none recorded yet). Name one with --to <id> from Railway → Deployments."
  )
  process.exit(1)
}
console.log(`Roll back to: ${label(target)}`)
if (dryRun) {
  console.log("Dry run: nothing changed.")
  process.exit(0)
}
await gql(`mutation ($id: String!) { deploymentRollback(id: $id) }`, { id: target.id })
console.log("Rollback started. Railway is bringing the earlier deployment back.")
