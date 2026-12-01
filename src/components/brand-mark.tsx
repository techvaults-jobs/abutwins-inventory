"use client"

import { useEffect, useRef, useState } from "react"
import { edition } from "@/lib/edition"
import { cn } from "@/lib/utils"

/** Where every screen gets the logo saved on Shop details. */
export const LOGO_URL = "/api/brand/logo"

/**
 * The company's logo, as saved on Shop details, or the edition's own mark
 * until one is saved. Sign-in, the side bar and the wait screens all draw it
 * from the same address, so they can never show different logos.
 *
 * A square mark sits in a circle, as Abu Twins' always has. A wide one (a
 * wordmark) keeps its shape on a white plate, so a dark logo still reads on a
 * dark screen. If the image cannot load at all, the default mark is shown.
 */
export function BrandMark({
  className,
  size = 36,
}: {
  className?: string
  size?: number
}) {
  const [src, setSrc] = useState(LOGO_URL)
  const [wide, setWide] = useState(false)
  const ref = useRef<HTMLImageElement>(null)
  const measure = (image: HTMLImageElement) => setWide(image.naturalWidth > image.naturalHeight * 1.25)
  // A cached logo can finish loading, or fail, before React is listening.
  useEffect(() => {
    const image = ref.current
    if (!image?.complete) return
    if (image.naturalWidth) measure(image)
    else setSrc(edition.defaultLogo)
  }, [])
  const plate = wide || edition.id === "stockvaults"
  return (
    <img
      ref={ref}
      src={src}
      alt="Company logo"
      height={size}
      width={wide ? undefined : size}
      onLoad={(event) => measure(event.currentTarget)}
      onError={() => {
        if (src !== edition.defaultLogo) setSrc(edition.defaultLogo)
      }}
      style={wide ? { height: size, width: "auto", maxWidth: size * 4 } : { height: size, width: size }}
      className={cn(
        plate ? "rounded-md bg-white object-contain p-1" : "rounded-full bg-shell object-cover",
        className
      )}
    />
  )
}

export function BrandLockup({
  light = false,
  compact = false,
}: {
  light?: boolean
  compact?: boolean
}) {
  if (edition.id === "stockvaults") {
    return (
      <div className="flex items-center gap-3">
        <BrandMark size={compact ? 36 : 44} />
        <p className={cn("font-semibold tracking-tight", compact ? "text-sm" : "text-base", light ? "text-white" : "text-foreground")}>
          StockVaults
        </p>
      </div>
    )
  }
  return (
    <div className="flex items-center gap-3">
      <BrandMark size={compact ? 36 : 44} />
      <div className="min-w-0">
        <p className={cn("font-semibold tracking-tight", compact ? "text-sm" : "text-base", light ? "text-white" : "text-foreground")}>
          abutwins
          <span className={cn("font-medium", light ? "text-white/80" : "text-primary")}> Softskills</span>
        </p>
        <p className="mt-0.5 inline-flex rounded-[3px] bg-brand px-1.5 py-px text-[9px] font-semibold uppercase tracking-[0.18em] text-brand-foreground">
          Investment
        </p>
      </div>
    </div>
  )
}
