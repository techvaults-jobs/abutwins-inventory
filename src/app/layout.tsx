import type { Metadata, Viewport } from "next"
import Script from "next/script"
import { Geist, Geist_Mono, Plus_Jakarta_Sans } from "next/font/google"
import { SerwistProvider } from "@serwist/turbopack/react"
import "./globals.css"
import { Providers } from "./providers"
import { edition } from "@/lib/edition"

/** "#bc0004" → "188 0 4", for colours used with an opacity in Tailwind. */
function channels(hex: string) {
  const n = parseInt(hex.slice(1), 16)
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`
}

const jakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  variable: "--font-jakarta",
})

// StockVaults uses the marketing site's faces. Not preloaded, because the
// Abu Twins build never draws them and should not download them.
const geist = Geist({ subsets: ["latin"], variable: "--font-geist", preload: false })
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono", preload: false })

export const metadata: Metadata = {
  title: edition.productName,
  description:
    edition.id === "stockvaults"
      ? "StockVaults by TechVaults: stock, sales and money for every branch."
      : "Shop system for Abu Twins Softskills Investment: phones, laptops, and power.",
  applicationName: edition.productName,
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: edition.shortName,
  },
  formatDetection: { telephone: false },
  icons: {
    icon: [
      ...(edition.iconSvg ? [{ url: edition.iconSvg, type: "image/svg+xml" }] : []),
      { url: `${edition.iconDir}/favicon-32.png`, sizes: "32x32", type: "image/png" },
    ],
    apple: [{ url: `${edition.iconDir}/apple-touch-icon.png`, sizes: "180x180" }],
  },
}

export const viewport: Viewport = {
  // Lets the bottom tab bar and till bar sit clear of the iPhone home bar.
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: edition.themeColor },
    { media: "(prefers-color-scheme: dark)", color: edition.id === "stockvaults" ? "#0A0A0A" : "#0F121A" },
  ],
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      data-edition={edition.id}
      className={`${jakarta.variable} ${geist.variable} ${geistMono.variable}`}
      style={
        {
          "--shell": channels(edition.shell),
          "--shell-accent": channels(edition.shellAccent),
          "--shell-label": channels(edition.shellLabel),
        } as React.CSSProperties
      }
    >
      <body className="font-sans">
        <Script id="theme-boot" strategy="beforeInteractive">
          {`try{if(localStorage.getItem('theme')==='dark')document.documentElement.classList.add('dark')}catch(e){}`}
        </Script>
        <SerwistProvider swUrl="/serwist/sw.js" disable={process.env.NODE_ENV !== "production"} reloadOnOnline={false}>
          <Providers>{children}</Providers>
        </SerwistProvider>
      </body>
    </html>
  )
}
