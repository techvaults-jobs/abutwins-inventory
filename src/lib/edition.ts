/**
 * Which product this build is: Abu Twins' own shop system, or StockVaults,
 * the same software sold by TechVaults to other businesses.
 *
 * Only the defaults differ: the name before a company sets its own, the mark
 * shown before a logo is uploaded, and the colours. Every rule, screen and
 * figure is the same code. A build with no NEXT_PUBLIC_EDITION is Abu Twins,
 * so the live shop never changes because this file exists.
 *
 * The value is read at build time (NEXT_PUBLIC_), so it is the same on the
 * server, in the browser and in the service worker.
 */

export type EditionId = "abutwins" | "stockvaults"

export type Edition = {
  id: EditionId
  /** The software's name: browser tab, installed app, wait screens. */
  productName: string
  shortName: string
  /** Company details printed until the shop fills in Shop details. */
  company: {
    name: string
    tagline: string
    phone: string
    address: string
    email: string
    footer: string
  }
  /** The mark shown until a company uploads its own logo. */
  defaultLogo: string
  /**
   * Browser-tab and home-screen icons: favicon-32, apple-touch-icon, icon-192,
   * icon-512, maskable-192, maskable-512 and shortcut-96, all PNG, in this folder.
   */
  iconDir: string
  /** A scalable tab icon, when the edition has one. */
  iconSvg: string | null
  /** Deep surface behind wait screens, letterheads and the phone banner. */
  shell: string
  /** The one bright colour on that surface: progress bars and rings. */
  shellAccent: string
  /** Small labels on that surface. Kept apart from the accent because red on
   * black is too faint to read at label size. */
  shellLabel: string
  /** The surface and label colours as RGB, for PDFs. */
  shellRgb: [number, number, number]
  shellLabelRgb: [number, number, number]
  /** The thin line under a printed letterhead. */
  ruleRgb: [number, number, number]
  /** Browser and installed-app colour. */
  themeColor: string
  background: string
}

const ABUTWINS: Edition = {
  id: "abutwins",
  productName: "Abu Twins Softskills",
  shortName: "Abu Twins",
  company: {
    name: "Abu Twins",
    tagline: "Abu Twins Softskills",
    phone: "07062454854",
    address: "Iwo Road, Ibadan, Oyo State",
    email: "hello@abutwins.com",
    footer: "Thank you for buying from Abu Twins",
  },
  defaultLogo: "/brand/ab-mark.jpg",
  iconDir: "/icons",
  iconSvg: "/icon.svg",
  shell: "#001BCE",
  shellAccent: "#7CFF86",
  shellLabel: "#7CFF86",
  shellRgb: [0, 27, 206],
  shellLabelRgb: [124, 255, 134],
  ruleRgb: [24, 192, 32],
  themeColor: "#001BCE",
  background: "#F5F7FB",
}

// TechVaults' colours, as on the marketing site: red #bc0004, black, white.
const STOCKVAULTS: Edition = {
  id: "stockvaults",
  productName: "StockVaults",
  shortName: "StockVaults",
  company: {
    name: "Your company",
    tagline: "StockVaults by TechVaults",
    phone: "",
    address: "",
    email: "",
    footer: "Thank you for your custom",
  },
  defaultLogo: "/brand/techvaults.png",
  // The TechVaults mark, as the marketing site's tab icon.
  iconDir: "/brand/stockvaults-icons",
  iconSvg: null,
  shell: "#000000",
  shellAccent: "#bc0004",
  shellLabel: "#FFFFFF",
  shellRgb: [0, 0, 0],
  shellLabelRgb: [255, 255, 255],
  ruleRgb: [188, 0, 4],
  themeColor: "#000000",
  background: "#FFFFFF",
}

export function editionFor(id: string | undefined): Edition {
  return id === "stockvaults" ? STOCKVAULTS : ABUTWINS
}

export const edition: Edition = editionFor(process.env.NEXT_PUBLIC_EDITION)
