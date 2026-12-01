/**
 * The company logo, as saved on Shop details: a data URL in the settings.
 *
 * The browser says what type a file is, and that can be made up. A file named
 * logo.png can hold HTML or a script, so the saved logo is checked by its
 * first bytes as well, and served back only as the image type those bytes
 * prove. SVG is refused: it can carry script.
 */

export const LOGO_MAX_BYTES = 150 * 1024

const KINDS = [
  { mime: "image/png", test: (b: Uint8Array) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a },
  { mime: "image/jpeg", test: (b: Uint8Array) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: "image/webp",
    test: (b: Uint8Array) =>
      b.length > 12 &&
      String.fromCharCode(b[0], b[1], b[2], b[3]) === "RIFF" &&
      String.fromCharCode(b[8], b[9], b[10], b[11]) === "WEBP",
  },
] as const

export type LogoImage = { mime: "image/png" | "image/jpeg" | "image/webp"; bytes: Uint8Array }

/** The image in a saved logo, or why it is not one we will show. */
export function readLogo(dataUrl: string): LogoImage | { error: string } {
  const match = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim())
  if (!match) return { error: "Use a JPEG, PNG or WebP logo." }
  const declared = match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase()
  const bytes = Uint8Array.from(Buffer.from(match[2], "base64"))
  if (!bytes.length) return { error: "That logo file is empty." }
  if (bytes.length > LOGO_MAX_BYTES) return { error: "Use a logo under 150 KB." }
  const kind = KINDS.find((candidate) => candidate.test(bytes))
  if (!kind) return { error: "That file is not a JPEG, PNG or WebP picture. Save it again as one of those." }
  if (kind.mime !== `image/${declared}`) {
    return { error: "That file's name says one picture type but it holds another. Save it again as JPEG, PNG or WebP." }
  }
  return { mime: kind.mime, bytes }
}

/** A short fingerprint of the saved logo, so a changed logo is fetched again. */
export function logoVersion(dataUrl: string) {
  let hash = 0x811c9dc5
  for (let i = 0; i < dataUrl.length; i += 1) {
    hash ^= dataUrl.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}
