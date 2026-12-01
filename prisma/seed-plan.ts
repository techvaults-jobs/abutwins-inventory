import type { Edition } from "../src/lib/edition"

/**
 * What prisma/seed-users.ts puts in a database on every boot, for each edition.
 *
 * Abu Twins gets its three Ibadan shops and its own company details, exactly as
 * it always has. A StockVaults company gets no shops at all, because it opens
 * its own on Shops, and company details that are only the edition's
 * placeholders, so Abu Twins' name and phone never print on another company's
 * receipts.
 *
 * Kept apart from the seed so scripts/check-branding.ts can test it without a
 * database.
 */

export type SeedBranch = {
  name: string
  code: string
  address: string
  phone: string
  email: string
  isHq: boolean
}

export type SeedSetting = { key: string; value: string; description: string }

const ABUTWINS_BRANCHES: SeedBranch[] = [
  {
    name: "Iwo Road, Ibadan",
    code: "IWO",
    address: "Iwo Road, Ibadan, Oyo State",
    phone: "07062454854",
    email: "iwo@abutwins.com",
    isHq: true,
  },
  {
    name: "Bodija, Ibadan",
    code: "BOD",
    address: "Bodija, Ibadan, Oyo State",
    phone: "07062454854",
    email: "bodija@abutwins.com",
    isHq: false,
  },
  {
    name: "Challenge, Ibadan",
    code: "CHL",
    address: "Challenge, Ibadan, Oyo State",
    phone: "07062454854",
    email: "challenge@abutwins.com",
    isHq: false,
  },
]

const ABUTWINS_COMPANY: SeedSetting[] = [
  { key: "company.name", value: "Abu Twins", description: "Legal trading name printed on invoices" },
  { key: "company.product", value: "Abu Twins Softskills", description: "Line under the name on invoices" },
  { key: "company.phone", value: "07062454854", description: "Phone on invoices" },
  { key: "company.address", value: "Iwo Road, Ibadan, Oyo State", description: "Address on invoices" },
  { key: "company.email", value: "hello@abutwins.com", description: "Email on invoices" },
  { key: "company.logo", value: "", description: "Logo printed on invoices" },
  { key: "company.footer", value: "Thank you for buying from Abu Twins", description: "Thank-you line at the bottom of invoices" },
]

const RULES: SeedSetting[] = [
  { key: "company.currency", value: "NGN", description: "Default currency" },
  { key: "sales.allow_below_minimum", value: "false", description: "Require approval below min price" },
  {
    key: "incoming.dual_control",
    value: "true",
    description: "Second person must say yes before received goods become sellable",
  },
  { key: "inventory.low_stock_threshold", value: "3", description: "Default low stock" },
]

export function seedPlan(edition: Edition): { branches: SeedBranch[]; settings: SeedSetting[] } {
  if (edition.id === "abutwins") {
    return { branches: ABUTWINS_BRANCHES, settings: [...ABUTWINS_COMPANY, ...RULES] }
  }
  // Same keys and descriptions, so Shop details reads the same, but the values
  // are the edition's own until the company types its details in.
  const company = edition.company
  const values: Record<string, string> = {
    "company.name": company.name,
    "company.product": company.tagline,
    "company.phone": company.phone,
    "company.address": company.address,
    "company.email": company.email,
    "company.logo": "",
    "company.footer": company.footer,
  }
  return {
    branches: [],
    settings: [...ABUTWINS_COMPANY.map((setting) => ({ ...setting, value: values[setting.key] })), ...RULES],
  }
}
