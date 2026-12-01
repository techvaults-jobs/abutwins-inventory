import { NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { edition } from "@/lib/edition"
import { logoVersion, readLogo } from "@/lib/logo"

export const dynamic = "force-dynamic"
export const revalidate = 0

/**
 * The company logo, for every screen that shows it: sign-in, the side bar, the
 * wait screens and the till that keeps selling offline. They all load this one
 * address, so a logo changed on Shop details shows everywhere on the next
 * load, and no screen keeps its own copy to drift out of date.
 *
 * Open without signing in: the logo is on the sign-in page and on every
 * receipt the shop hands out. Nothing else is read here.
 *
 * With no logo saved, or one that is not a real picture, this sends the
 * edition's own mark instead, so a screen never shows a broken image.
 */
export async function GET(request: Request) {
  let saved = ""
  try {
    saved = (await prisma.setting.findUnique({ where: { key: "company.logo" } }))?.value ?? ""
  } catch {
    // Database out of reach: show the default mark rather than nothing.
  }
  const logo = saved ? readLogo(saved) : null
  if (!logo || "error" in logo) {
    // A relative address: behind the host's proxy, request.url is the
    // container's own (https://localhost:8080), which no browser can reach.
    return new NextResponse(null, {
      status: 307,
      headers: { Location: edition.defaultLogo, "Cache-Control": "no-cache" },
    })
  }

  const etag = `"${logoVersion(saved)}"`
  const headers = {
    "Content-Type": logo.mime,
    // Ask again every time, but a logo that has not changed costs a 304.
    "Cache-Control": "no-cache",
    ETag: etag,
    // Shown as a picture only, never read as a page or a script.
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Disposition": "inline",
  }
  if (request.headers.get("if-none-match") === etag) {
    return new NextResponse(null, { status: 304, headers })
  }
  return new NextResponse(Buffer.from(logo.bytes), { status: 200, headers })
}
