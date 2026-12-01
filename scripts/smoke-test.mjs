/**
 * Smoke test: is the live shop really working after a deploy?
 *
 *   node scripts/smoke-test.mjs https://abutwinsvault.com [--wait 300]
 *
 * Passes only when, within the wait (default 300 s):
 *   - /api/health answers 200 with the database "ok" (the app is up AND can
 *     read its data; a 502 or a cut-off database fails)
 *   - /login renders the sign-in page
 *   - an API route answers as signed-out (the server code runs, not a cached page)
 * Exit 0 on success, 1 on failure, with what failed.
 */
const base = (process.argv[2] || process.env.SMOKE_URL || "").replace(/\/$/, "")
const waitArg = process.argv.indexOf("--wait")
const waitSeconds = waitArg > 0 ? Number(process.argv[waitArg + 1]) : 300
if (!base) {
  console.error("Give the site address, e.g. node scripts/smoke-test.mjs https://abutwinsvault.com")
  process.exit(2)
}

const checks = [
  {
    name: "Health and database",
    run: async () => {
      const res = await fetch(`${base}/api/health`, { cache: "no-store" })
      const body = await res.json().catch(() => ({}))
      if (res.status !== 200 || body.database !== "ok") throw new Error(`HTTP ${res.status}, database ${body.database ?? "?"}`)
      return `database answered in ${body.dbMs ?? "?"} ms`
    },
  },
  {
    name: "Sign-in page",
    run: async () => {
      const res = await fetch(`${base}/login`, { cache: "no-store", redirect: "follow" })
      const html = await res.text()
      if (res.status !== 200 || !/password/i.test(html)) throw new Error(`HTTP ${res.status}`)
      return "renders"
    },
  },
  {
    name: "Server code runs",
    run: async () => {
      const res = await fetch(`${base}/api/notifications/live`, { cache: "no-store" })
      if (res.status !== 401) throw new Error(`expected 401 when signed out, got HTTP ${res.status}`)
      return "API answers"
    },
  },
]

const deadline = Date.now() + waitSeconds * 1000
let last = []
while (true) {
  last = []
  for (const check of checks) {
    try {
      last.push({ name: check.name, ok: true, note: await check.run() })
    } catch (error) {
      last.push({ name: check.name, ok: false, note: error instanceof Error ? error.message : String(error) })
    }
  }
  if (last.every((row) => row.ok) || Date.now() > deadline) break
  await new Promise((resolve) => setTimeout(resolve, 10_000))
}
for (const row of last) console.log(`${row.ok ? "✅" : "❌"} ${row.name}: ${row.note}`)
process.exit(last.every((row) => row.ok) ? 0 : 1)
