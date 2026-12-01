import { edition } from "@/lib/edition"

/**
 * The "track batch and expiry" box on an item. Shown on StockVaults only, so
 * Abu Twins' forms are as they were. The hidden field tells the server this
 * form showed the box; a form without it leaves the setting alone.
 */
export function ExpiryToggle({ defaultChecked = false, disabled = false }: { defaultChecked?: boolean; disabled?: boolean }) {
  if (edition.id !== "stockvaults") return null
  return (
    <label className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-sm">
      <input type="hidden" name="tracksExpiryShown" value="1" />
      <input
        type="checkbox"
        name="tracksExpiry"
        defaultChecked={defaultChecked}
        disabled={disabled}
        className="mt-0.5 h-4 w-4 accent-[rgb(var(--shell-accent))]"
      />
      <span>
        <span className="font-medium">Track batch and expiry</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">
          {disabled
            ? "Only for items counted by pieces (No number)."
            : "Each delivery asks for the batch number and expiry date on the pack. The till sells the soonest expiry first and never sells an expired pack."}
        </span>
      </span>
    </label>
  )
}
