import { prisma } from "../../src/lib/prisma"

/** The member of staff the next server action runs as. Set with actAs(). */
let current: { id: string; email: string; name: string | null; role: import("@prisma/client").UserRole; branchId: string | null } | null = null

export async function actAs(email: string) {
  const row = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, name: true, role: true, branchId: true },
  })
  if (!row) throw new Error(`No login ${email}. Seed the demo users first.`)
  current = row
  return row
}

export async function getSession() {
  return current ? { user: { id: current.id } } : null
}

export async function getCurrentUser() {
  return current
}

export async function requireUser() {
  if (!current) throw new Error("Not signed in: call actAs() first.")
  return current
}
