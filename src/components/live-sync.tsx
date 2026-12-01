"use client"

import { useCallback, useEffect, useRef, useTransition } from "react"
import { useRouter } from "next/navigation"
import { getNetworkMonitor } from "@/lib/network-status"
import { onOtherTabChange, useLiveSync } from "@/store/live-sync"

/** Never redraw more often than this, however busy the shop is. */
const MIN_GAP_MS = 2500
/**
 * A full redraw even when the fingerprint is still, for anything it does not
 * watch. The fingerprint does the real work; this is only a backstop.
 */
const SAFETY_MS = 3 * 60 * 1000

/**
 * Keeps every screen in step with the shop, in real time.
 *
 * Before, each screen asked the server again every 45 seconds, whether or not
 * anything had changed, and skipped the turn whenever the cursor sat in any
 * box, the Sales search box included. On a busy screen with the cursor left
 * in the search box, a sale rung up at the other till or an exchange settled
 * by the manager never showed until someone reloaded the page.
 *
 * Now the alerts poll (every 5 seconds while the app is in view) also brings
 * a fingerprint of the shop's records. When it moves, the screen redraws at
 * once; when it is still, nothing is fetched. Saving in one tab tells this
 * device's other tabs straight away.
 *
 * It only holds back while someone is part-way through a form or a dialog, so
 * a half-typed payment is never disturbed. The header then says that new
 * figures are waiting and redraws when they finish or tap it. Search boxes,
 * filters and the till's cart keep their state across a redraw.
 */
export function LiveSync() {
  const router = useRouter()
  const pulse = useLiveSync((state) => state.pulse)
  const [refreshing, startRefresh] = useTransition()
  const shownPulse = useRef<string | null>(null)
  const wanted = useRef(false)
  const started = useRef(false)
  const lastRun = useRef(0)
  const retryTimer = useRef<number | null>(null)
  // The latest run, for the delayed retry inside run itself.
  const runRef = useRef<(force?: boolean) => void>(() => undefined)

  const run = useCallback(
    (force = false) => {
      const store = useLiveSync.getState()
      if (getNetworkMonitor().getSnapshot().state === "offline") {
        wanted.current = true
        store.setStatus("offline")
        return
      }
      if (!force && isEditing()) {
        wanted.current = true
        store.setStatus("waiting")
        return
      }
      const since = Date.now() - lastRun.current
      if (!force && since < MIN_GAP_MS) {
        wanted.current = true
        if (retryTimer.current == null) {
          retryTimer.current = window.setTimeout(() => {
            retryTimer.current = null
            if (wanted.current) runRef.current()
          }, MIN_GAP_MS - since)
        }
        return
      }
      wanted.current = false
      lastRun.current = Date.now()
      shownPulse.current = useLiveSync.getState().pulse ?? shownPulse.current
      started.current = true
      store.setStatus("syncing")
      startRefresh(() => {
        router.refresh()
      })
    },
    [router]
  )
  useEffect(() => {
    runRef.current = run
  }, [run])

  // The redraw has landed: the screen matches what was heard.
  useEffect(() => {
    if (refreshing || !started.current) return
    started.current = false
    useLiveSync.getState().markSynced()
    // A change heard while drawing: go again.
    const latest = useLiveSync.getState().pulse
    if (wanted.current || (latest && latest !== shownPulse.current)) run()
  }, [refreshing, run])

  // A new fingerprint from the server.
  useEffect(() => {
    if (!pulse) return
    if (shownPulse.current === null) {
      // The first one heard describes the screen just drawn.
      shownPulse.current = pulse
      useLiveSync.getState().markSynced()
      return
    }
    if (pulse !== shownPulse.current) run()
  }, [pulse, run])

  useEffect(() => {
    useLiveSync.getState().setSyncNow(() => run(true))

    // Finished with the form: bring the held changes in.
    const onFocusOut = () => {
      window.setTimeout(() => {
        if (wanted.current && !isEditing()) run()
      }, 400)
    }
    // A dialog closing with Escape or a click outside does not move focus out
    // of a form field first, so look again after any click or key.
    const onSettle = () => {
      if (wanted.current) window.setTimeout(() => wanted.current && !isEditing() && run(), 400)
    }
    document.addEventListener("focusout", onFocusOut)
    document.addEventListener("pointerup", onSettle)
    document.addEventListener("keyup", onSettle)

    const monitor = getNetworkMonitor()
    let last = monitor.getSnapshot().state
    const stopNetwork = monitor.subscribe(() => {
      const now = monitor.getSnapshot().state
      if (now === "offline") useLiveSync.getState().setStatus("offline")
      else if (last === "offline") run()
      last = now
    })

    // Saved in another tab on this device: redraw here too.
    const stopTabs = onOtherTabChange(() => run())

    const safety = window.setInterval(() => {
      if (document.visibilityState !== "visible") return
      if (Date.now() - lastRun.current < SAFETY_MS) return
      run()
    }, 30_000)

    return () => {
      document.removeEventListener("focusout", onFocusOut)
      document.removeEventListener("pointerup", onSettle)
      document.removeEventListener("keyup", onSettle)
      stopNetwork()
      stopTabs()
      window.clearInterval(safety)
      if (retryTimer.current != null) window.clearTimeout(retryTimer.current)
    }
  }, [run])

  return null
}

/**
 * Someone is part-way through a form or a dialog. Search boxes and filters do
 * not count: a redraw keeps what is typed in them, and holding back for them
 * is what left Sales stale.
 */
function isEditing() {
  if (typeof document === "undefined") return false
  // An open dialog holds work in progress (a payment, a return, a correction).
  if (document.querySelector('[role="dialog"][data-state="open"] form, [role="alertdialog"][data-state="open"]')) return true
  const active = document.activeElement as HTMLElement | null
  if (!active || active === document.body) return false
  if (active.closest("[data-live-ok]")) return false
  const tag = active.tagName
  const field = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active.isContentEditable
  if (!field) return false
  if (tag === "INPUT") {
    const input = active as HTMLInputElement
    if (input.type === "search" || input.type === "checkbox" || input.type === "radio") return false
    // A form field still empty holds nothing to lose.
    if (!input.value) return false
  }
  if (tag === "TEXTAREA" && !(active as HTMLTextAreaElement).value) return false
  return Boolean(active.closest("form"))
}
