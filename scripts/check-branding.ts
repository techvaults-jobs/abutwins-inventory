/**
 * Checks that every screen shows one company logo, the one saved on Shop
 * details, and that a build with no edition set is still Abu Twins.
 *
 *   npx tsx scripts/check-branding.ts
 *
 * Parts 1 to 5 need no database. Part 6 saves test logos through the logo
 * address, so it runs only against a database on this computer, and puts the
 * saved logo back as it found it.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { editionFor } from "../src/lib/edition"
import { LOGO_MAX_BYTES, logoVersion, readLogo } from "../src/lib/logo"
import { seedPlan } from "../prisma/seed-plan"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`) }
}

const root = join(import.meta.dirname, "..")
const dataUrl = (mime: string, bytes: Buffer | Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`
const png = readFileSync(join(root, "public/brand/techvaults.png"))
const jpeg = readFileSync(join(root, "public/brand/ab-mark.jpg"))

console.log("\n1. Editions")
const abu = editionFor(undefined)
const sv = editionFor("stockvaults")
check("no edition set is Abu Twins", abu.id === "abutwins")
check("an unknown edition is Abu Twins", editionFor("acme").id === "abutwins")
check("Abu Twins keeps its own mark", abu.defaultLogo === "/brand/ab-mark.jpg")
check("Abu Twins keeps its blue", abu.shell === "#001BCE" && abu.themeColor === "#001BCE")
check("StockVaults starts on the TechVaults mark", sv.defaultLogo === "/brand/techvaults.png")
check("StockVaults uses TechVaults red, black and white", sv.shellAccent === "#bc0004" && sv.shell === "#000000" && sv.background === "#FFFFFF")
for (const edition of [abu, sv]) {
  check(`${edition.id} default mark is on disk`, existsSync(join(root, "public", edition.defaultLogo)))
  const icons = ["favicon-32", "apple-touch-icon", "icon-192", "icon-512", "maskable-192", "maskable-512", "shortcut-96"]
  const missing = icons.filter((name) => !existsSync(join(root, "public", edition.iconDir, `${name}.png`)))
  check(`${edition.id} has every tab and home-screen icon`, missing.length === 0, missing.join(", "))
}
check("Abu Twins keeps its own tab icons", abu.iconDir === "/icons" && abu.iconSvg === "/icon.svg")
const marketingFavicon = join(root, "../software-marketing/src/app/icon.png")
if (existsSync(marketingFavicon)) {
  check(
    "StockVaults' tab icon is the marketing site's TechVaults favicon",
    readFileSync(join(root, "public", sv.iconDir, "favicon-32.png")).equals(readFileSync(marketingFavicon))
  )
}
const svText = JSON.stringify(sv).toLowerCase()
check("StockVaults defaults never name Abu Twins", !svText.includes("abu") && !svText.includes("ibadan"), svText)

// The seed runs on every boot, so what it writes is what a new company sees first.
const abuSeed = seedPlan(abu)
const svSeed = seedPlan(sv)
const svSeedText = JSON.stringify(svSeed).toLowerCase()
check("Abu Twins still gets its three Ibadan shops", abuSeed.branches.map((b) => b.code).join() === "IWO,BOD,CHL")
check(
  "Abu Twins keeps its own company details",
  abuSeed.settings.find((s) => s.key === "company.name")?.value === "Abu Twins" &&
    abuSeed.settings.find((s) => s.key === "company.phone")?.value === "07062454854"
)
check("a StockVaults company gets no shops it did not open", svSeed.branches.length === 0)
check("a StockVaults seed never names Abu Twins", !/abu|ibadan|iwo road|bodija|07062454854/.test(svSeedText), svSeedText)
check(
  "both editions seed the same setting keys",
  abuSeed.settings.map((s) => s.key).join() === svSeed.settings.map((s) => s.key).join()
)

console.log("\n2. A saved logo is checked by its bytes")
check("a real PNG is accepted", !("error" in readLogo(dataUrl("image/png", png))))
check("a real JPEG is accepted", !("error" in readLogo(dataUrl("image/jpeg", jpeg))))
check("image/jpg is read as JPEG", !("error" in readLogo(dataUrl("image/jpg", jpeg))))
check("a web page called a PNG is refused", "error" in readLogo(dataUrl("image/png", Buffer.from("<html><script>alert(1)</script></html>"))))
check("an SVG is refused", "error" in readLogo(dataUrl("image/svg+xml", Buffer.from("<svg onload='alert(1)'/>"))))
check("a JPEG labelled PNG is refused", "error" in readLogo(dataUrl("image/png", jpeg)))
check("an empty file is refused", "error" in readLogo("data:image/png;base64,"))
check("a file over 150 KB is refused", "error" in readLogo(dataUrl("image/png", Buffer.concat([png, Buffer.alloc(LOGO_MAX_BYTES)]))))
check("text that is not a data URL is refused", "error" in readLogo("/brand/ab-mark.jpg"))

console.log("\n3. A changed logo is fetched again")
check("two logos have two versions", logoVersion(dataUrl("image/png", png)) !== logoVersion(dataUrl("image/jpeg", jpeg)))
check("the same logo keeps its version", logoVersion(dataUrl("image/png", png)) === logoVersion(dataUrl("image/png", png)))

console.log("\n4. Every screen draws the logo from one place")
const files: string[] = []
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path)
    else if (/\.(tsx?|css)$/.test(name)) files.push(path)
  }
}
walk(join(root, "src"))
const source = (relative: string) => readFileSync(join(root, relative), "utf8")
const hardcoded = files.filter((path) => !path.endsWith("lib/edition.ts") && readFileSync(path, "utf8").includes("/brand/ab-mark.jpg"))
check("no screen names the Abu Twins mark itself", hardcoded.length === 0, hardcoded.join(", "))
check("the mark loads the saved logo", source("src/components/brand-mark.tsx").includes('LOGO_URL = "/api/brand/logo"'))
for (const [label, path] of [
  ["sign-in", "src/app/login/page.tsx"],
  ["sign-in banner", "src/components/login-hero.tsx"],
  ["side bar", "src/components/layout/sidebar.tsx"],
  ["wait screens", "src/components/brand-busy-overlay.tsx"],
  ["offline till", "src/components/offline-till.tsx"],
] as const) {
  check(`${label} uses the shared mark`, /<Brand(Mark|Lockup)\b/.test(source(path)))
}
const blue = files.filter((path) => /#001bce/i.test(readFileSync(path, "utf8")) && !path.endsWith("lib/edition.ts") && !path.endsWith("dashboard-charts.tsx"))
check("Abu Twins blue is only set by the edition", blue.length === 0, blue.join(", "))

console.log("\n5. The help book and menu speak for the edition")
// The edition is fixed when a module loads, so each one is printed in its own process.
const copyFor = (id: string) => {
  const run = spawnSync("npx", ["tsx", join(root, "scripts/print-edition-copy.ts")], {
    cwd: root,
    env: { ...process.env, NEXT_PUBLIC_EDITION: id },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  return run.status === 0 ? run.stdout : ""
}
const ABU_WORDS = /abu ?twins|abutwins|iwo road|bodija|challenge|ibadan/gi
const svCopy = copyFor("stockvaults")
const abuCopy = copyFor("")
check("the StockVaults help book and menu were printed", svCopy.length > 10_000)
const svHits = [...new Set(svCopy.match(ABU_WORDS) ?? [])]
check("the StockVaults help book and menu never name Abu Twins or its shops", svCopy.length > 0 && svHits.length === 0, svHits.join(", "))
check("the Abu Twins help book still names its shops", /Iwo Road is head office/.test(abuCopy))

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")
if (!local) {
  console.log("\n6. Skipped: the logo address is only tried against a database on this computer.")
} else {
  console.log("\n6. The logo address")
  const { prisma } = await import("../src/lib/prisma")
  const { GET } = await import("../src/app/api/brand/logo/route")
  const { edition } = await import("../src/lib/edition")
  const before = await prisma.setting.findUnique({ where: { key: "company.logo" } })
  const save = (value: string) =>
    prisma.setting.upsert({ where: { key: "company.logo" }, update: { value }, create: { key: "company.logo", value } })
  const ask = (etag?: string) =>
    GET(new Request("http://localhost/api/brand/logo", { headers: etag ? { "if-none-match": etag } : {} }))
  try {
    await save("")
    let response = await ask()
    check("no logo saved sends the edition's mark", response.status === 307 && (response.headers.get("location") ?? "").endsWith(edition.defaultLogo), `${response.status} ${response.headers.get("location")}`)
    // Behind a proxy the request's own address is the container's, so an absolute one breaks.
    check("the mark's address is relative, so it works behind a proxy", response.headers.get("location") === edition.defaultLogo, `${response.headers.get("location")}`)

    await save(dataUrl("image/png", png))
    response = await ask()
    const first = response.headers.get("etag") ?? ""
    check("a saved logo is served", response.status === 200 && response.headers.get("content-type") === "image/png")
    check("served as a picture only", response.headers.get("x-content-type-options") === "nosniff" && (response.headers.get("content-security-policy") ?? "").includes("sandbox"))
    check("the browser asks again each time", response.headers.get("cache-control") === "no-cache")
    check("the same bytes come back", Buffer.from(await response.arrayBuffer()).equals(png))
    check("an unchanged logo costs a 304", (await ask(first)).status === 304)

    await save(dataUrl("image/jpeg", jpeg))
    response = await ask(first)
    check("a changed logo is sent again, not the old one", response.status === 200 && response.headers.get("content-type") === "image/jpeg" && response.headers.get("etag") !== first)

    await save(dataUrl("image/png", Buffer.from("<html><script>alert(1)</script></html>")))
    response = await ask()
    check("a saved file that is not a picture is never served", response.status === 307 && (response.headers.get("location") ?? "").endsWith(edition.defaultLogo))
  } finally {
    if (before) await prisma.setting.update({ where: { key: "company.logo" }, data: { value: before.value } })
    else await prisma.setting.deleteMany({ where: { key: "company.logo" } })
    await prisma.$disconnect()
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
