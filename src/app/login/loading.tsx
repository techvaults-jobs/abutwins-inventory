import { BrandPageBusy } from "@/components/brand-busy-overlay"
import { edition } from "@/lib/edition"

export default function LoginLoading() {
  return (
    <BrandPageBusy
      className="min-h-screen rounded-none"
      title="Opening Sign in"
      detail={`Getting ${edition.id === "stockvaults" ? "StockVaults" : "the Abu Twins shop system"} ready.`}
    />
  )
}
