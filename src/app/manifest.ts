import type { MetadataRoute } from "next"
import { edition } from "@/lib/edition"

/**
 * What a phone, tablet or computer needs to install the shop as an app: its
 * name, icons, colours, and the screen it opens on. Served at
 * /manifest.webmanifest and linked from every page by Next.
 *
 * Icons come in two shapes. "any" is the mark as drawn. "maskable" keeps the
 * mark inside the middle of a full-bleed square (blue "ab" for Abu Twins, the
 * TechVaults mark on white for StockVaults), so Android can cut it to a
 * circle, squircle or rounded square without clipping it. Each edition's set
 * lives in its own folder, edition.iconDir.
 */
export default function manifest(): MetadataRoute.Manifest {
  const shortcutIcon = `${edition.iconDir}/shortcut-96.png`
  return {
    id: "/",
    name: edition.productName,
    short_name: edition.shortName,
    description:
      edition.id === "stockvaults"
        ? "Sell, stock, transfers and money for every branch."
        : "Sell, stock, swaps, transfers and money for every Abu Twins shop.",
    start_url: "/dashboard",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: edition.background,
    theme_color: edition.themeColor,
    categories: ["business", "finance", "productivity"],
    icons: [
      { src: `${edition.iconDir}/icon-192.png`, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: `${edition.iconDir}/icon-512.png`, sizes: "512x512", type: "image/png", purpose: "any" },
      { src: `${edition.iconDir}/maskable-192.png`, sizes: "192x192", type: "image/png", purpose: "maskable" },
      { src: `${edition.iconDir}/maskable-512.png`, sizes: "512x512", type: "image/png", purpose: "maskable" },
      ...(edition.iconSvg ? [{ src: edition.iconSvg, sizes: "any", type: "image/svg+xml", purpose: "any" as const }] : []),
    ],
    // Long-press the app icon to jump straight to these.
    shortcuts: [
      { name: "Sell now", url: "/pos", icons: [{ src: shortcutIcon, sizes: "96x96", type: "image/png" }] },
      { name: "Find a phone", short_name: "IMEI", url: "/imei", icons: [{ src: shortcutIcon, sizes: "96x96", type: "image/png" }] },
      { name: "Shop stock", short_name: "Stock", url: "/inventory", icons: [{ src: shortcutIcon, sizes: "96x96", type: "image/png" }] },
      { name: "Start a swap", short_name: "Swap", url: "/swaps/new", icons: [{ src: shortcutIcon, sizes: "96x96", type: "image/png" }] },
    ],
  }
}
