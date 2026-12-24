"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { cn } from "@/lib/utils"
import { childrenForPath } from "@/components/layout/nav"
import { activeChildHref } from "@/components/layout/nav-active"
import { pathIsAllowed } from "@/lib/access-path"

/**
 * The tab strip for a screen that was split into sections.
 *
 * It reads the same nav table the sidebar reads, so adding a section in one
 * place gives you both the fold-out in the menu and the strip here. Nothing is
 * drawn on screens that were never split, and nothing is drawn when only one
 * section is open to this role.
 */
export function SectionTabs({ allowedHrefs }: { allowedHrefs: string[] }) {
  const pathname = usePathname()
  const area = childrenForPath(pathname)
  if (!area) return null

  const children = area.children.filter((child) => pathIsAllowed(child.href, allowedHrefs))
  if (children.length < 2) return null

  const activeHref = activeChildHref(pathname, children)

  // A segmented control, not a row of buttons: the page's own main action is
  // the one solid blue thing on screen, and the tab you are on is the raised
  // white segment. Each section's hint is its tooltip; the page heading below
  // already says what the screen is for.
  return (
    <div className="pb-1 pt-2.5">
      <div
        className="flex w-fit max-w-full items-center gap-1 overflow-x-auto rounded-xl bg-muted p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="tablist"
        aria-label={`${area.parent.name} sections`}
      >
        {children.map((child) => {
          const isActive = child.href === activeHref
          const Icon = child.icon
          return (
            <Link
              key={child.href}
              href={child.href}
              role="tab"
              aria-selected={isActive}
              title={child.hint}
              className={cn(
                "flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-[background-color,color,box-shadow] duration-small ease-standard focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                isActive
                  ? "bg-card text-foreground shadow-[0_1px_2px_rgb(15_23_42_/_0.08),0_1px_3px_rgb(15_23_42_/_0.06)] dark:bg-secondary"
                  : "text-muted-foreground hover:bg-card/60 hover:text-foreground"
              )}
            >
              {Icon ? <Icon className={cn("h-4 w-4 shrink-0", isActive ? "text-primary" : "opacity-70")} /> : null}
              <span className="whitespace-nowrap">{child.name}</span>
            </Link>
          )
        })}
      </div>
    </div>
  )
}
