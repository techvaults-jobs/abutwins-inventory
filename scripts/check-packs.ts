/**
 * Checks packs ("Carton of 12"): what a typed pack must look like, how a count
 * in packs turns into pieces, and that the database keeps one name per item.
 *
 *   npx tsx scripts/check-packs.ts
 *
 * Part 1 needs no database. Part 2 runs only against a database on this
 * computer, makes its own item and deletes it before it exits.
 */
import { PrismaClient } from "@prisma/client"
import { packPieces, readPack, sortPacks } from "../src/lib/packs"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`) }
}

async function main() {
  console.log("\n1. A typed pack is checked")
  const good = readPack("  Carton   of 12 ", "12")
  check("spaces are tidied", "name" in good && good.name === "Carton of 12" && good.units === 12, JSON.stringify(good))
  check("a pack of 1 is refused", "error" in readPack("Single", 1))
  check("half a piece is refused", "error" in readPack("Box", 2.5))
  check("no name is refused", "error" in readPack("  ", 6))
  check("a name over 40 characters is refused", "error" in readPack("x".repeat(41), 6))
  check("an absurd size is refused", "error" in readPack("Silo", 1_000_000))
  check("20 cartons of 12 are 240 pieces", "name" in good && packPieces(good, 20) === 240)
  check("only whole packs count (1.7 cartons is 1 carton)", "name" in good && packPieces(good, 1.7) === 12)
  check("biggest pack is offered first", sortPacks([{ name: "Pack of 6", units: 6 }, { name: "Carton of 24", units: 24 }])[0].units === 24)

  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
    console.log("\n2. Skipped: the database part only runs against a database on this computer.")
  } else {
    console.log("\n2. The database keeps one name per item")
    const prisma = new PrismaClient()
    const tag = `CHKP${Date.now().toString(36).toUpperCase()}`
    const brand = await prisma.brand.create({ data: { name: `${tag} brand` } })
    const category = await prisma.category.create({ data: { name: `${tag} category` } })
    const product = await prisma.product.create({
      data: {
        sku: `${tag}-OIL`, name: `${tag} oil`, brandId: brand.id, categoryId: category.id, condition: "STANDARD",
        costPrice: "1", minimumPrice: "1", sellingPrice: "2", tracking: "NONE",
      },
    })
    try {
      await prisma.productPack.create({ data: { productId: product.id, name: "Carton of 12", units: 12 } })
      let clash = false
      try {
        await prisma.productPack.create({ data: { productId: product.id, name: "Carton of 12", units: 24 } })
      } catch {
        clash = true
      }
      check("the same pack name twice on one item is refused", clash)
      await prisma.product.delete({ where: { id: product.id } })
      check("removing the item removes its packs", (await prisma.productPack.count({ where: { productId: product.id } })) === 0)
    } finally {
      await prisma.product.deleteMany({ where: { id: product.id } })
      await prisma.category.delete({ where: { id: category.id } })
      await prisma.brand.delete({ where: { id: brand.id } })
      await prisma.$disconnect()
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
