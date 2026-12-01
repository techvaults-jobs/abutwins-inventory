import { create } from "zustand"

/**
 * Where this screen stands against the shop's records.
 *
 *   live     the screen matches the server
 *   syncing  a change was heard and the screen is being redrawn
 *   waiting  a change was heard while someone is filling a form here; it is
 *            held until they finish, and the header offers to redraw now
 *   offline  the line is down; the screen is the last copy we had
 */
export type LiveStatus = "live" | "syncing" | "waiting" | "offline"

type LiveSyncState = {
  status: LiveStatus
  /** Latest fingerprint heard from the server (see live-pulse). */
  pulse: string | null
  /** When the screen last matched the server, as epoch ms. */
  syncedAt: number | null
  /** Ask LiveSync to redraw now (set by LiveSync when it mounts). */
  syncNow: () => void
  setPulse: (pulse: string | null) => void
  setStatus: (status: LiveStatus) => void
  markSynced: () => void
  setSyncNow: (fn: () => void) => void
}

export const useLiveSync = create<LiveSyncState>((set) => ({
  status: "live",
  pulse: null,
  syncedAt: null,
  syncNow: () => undefined,
  setPulse: (pulse) => set({ pulse }),
  setStatus: (status) => set({ status }),
  markSynced: () => set({ status: "live", syncedAt: Date.now() }),
  setSyncNow: (syncNow) => set({ syncNow }),
}))

const CHANNEL = "abutwins-live"

/**
 * Tell this device's other open tabs that something was just saved here, so
 * they redraw at once instead of on the next poll. Safe to call anywhere.
 */
export function announceChange() {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return
  try {
    const channel = new BroadcastChannel(CHANNEL)
    channel.postMessage({ type: "changed", at: Date.now() })
    channel.close()
  } catch {
    // Old browsers: the poll still brings the other tabs up to date.
  }
}

/** Listen for saves made in this device's other tabs. Returns a stop function. */
export function onOtherTabChange(listener: () => void) {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return () => undefined
  try {
    const channel = new BroadcastChannel(CHANNEL)
    channel.onmessage = (event) => {
      if ((event.data as { type?: string } | null)?.type === "changed") listener()
    }
    return () => channel.close()
  } catch {
    return () => undefined
  }
}
