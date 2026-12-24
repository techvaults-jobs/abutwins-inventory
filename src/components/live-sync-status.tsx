"use client"

import { useEffect, useState } from "react"
import { RefreshCw } from "lucide-react"
import { useLiveSync } from "@/store/live-sync"
import { cn } from "@/lib/utils"

function clock(at: number) {
  return new Date(at).toLocaleTimeString("en-NG", { timeZone: "Africa/Lagos", hour: "numeric", minute: "2-digit", second: "2-digit" })
}

function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 10) return "just now"
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  return m < 60 ? `${m} min ago` : "over an hour ago"
}

/**
 * The small "Live" sign in the top bar. Green and breathing while the screen
 * matches every shop; turning while new figures are drawn in; amber, and a
 * button, when changes are held back because someone is filling a form here.
 */
export function LiveSyncStatus() {
  const status = useLiveSync((state) => state.status)
  const syncedAt = useLiveSync((state) => state.syncedAt)
  const syncNow = useLiveSync((state) => state.syncNow)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000)
    return () => window.clearInterval(timer)
  }, [])

  // The network dot beside it already says the line is down.
  if (status === "offline") return null

  const waiting = status === "waiting"
  const syncing = status === "syncing"
  const title = waiting
    ? "New figures from the shop are ready. They wait while you finish this form. Tap to show them now."
    : syncing
      ? "Bringing in the latest figures"
      : syncedAt
        ? `Up to date with every shop · checked ${clock(syncedAt)}`
        : "Up to date with every shop"

  return (
    <button
      type="button"
      onClick={() => syncNow()}
      title={title}
      aria-label={title}
      className={cn(
        "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-small ease-standard",
        waiting
          ? "border-warning/40 bg-warning-soft text-warning hover:bg-warning/15"
          : "border-success/25 bg-success-soft text-success hover:bg-success/15",
        // On a phone the word is hidden and every button is 44px tall, so the
        // pill would stand as a tall capsule: it becomes a plain icon button
        // with just the dot, like its neighbours in the bar.
        !waiting &&
          "w-10 rounded-lg border-transparent bg-transparent px-0 hover:bg-muted sm:w-auto sm:rounded-full sm:border-success/25 sm:bg-success-soft sm:px-2.5 sm:hover:bg-success/15"
      )}
    >
      {syncing ? (
        <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden />
      ) : (
        <span className="relative flex h-2 w-2" aria-hidden>
          {!waiting ? <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-60 motion-reduce:hidden" /> : null}
          <span className={cn("relative inline-flex h-2 w-2 rounded-full", waiting ? "bg-warning" : "bg-success")} />
        </span>
      )}
      <span className={cn(waiting ? "inline" : "hidden sm:inline")}>
        {waiting ? "New updates" : syncing ? "Updating" : "Live"}
      </span>
      {!waiting && !syncing && syncedAt ? (
        <span className="hidden font-normal text-success/70 lg:inline">· {ago(now - syncedAt)}</span>
      ) : null}
    </button>
  )
}
