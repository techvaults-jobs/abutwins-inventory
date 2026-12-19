"use client"

import { useState, useTransition } from "react"
import { setViewShop } from "@/app/actions/view-shop"

/**
 * The shop a form is working in, kept in step with the shop picked in the header.
 *
 * Head office looking at one shop gets only that shop's stock, phones and
 * buyers on the page. Picking another shop in the form used to change the name
 * only: every figure stayed on the header's shop, so the till read nothing on
 * the shelf (client, 19 Dec 2026). Now picking a shop here moves the header too
 * and the page loads that shop's figures; picking in the header moves the form.
 *
 * `headerShop` is the shop the page's figures were loaded for, or null when
 * they cover every shop (then the form's pick needs nothing loaded).
 * `onFollow` runs when the header moves the form, to clear what belonged to
 * the shop before.
 */
export function useShopPick(defaultShopId: string, headerShop: string | null, onFollow?: () => void) {
  const [shopId, setShopId] = useState(defaultShopId)
  const [followed, setFollowed] = useState(defaultShopId)
  const [moving, startTransition] = useTransition()

  if (defaultShopId !== followed) {
    setFollowed(defaultShopId)
    if (defaultShopId && defaultShopId !== shopId) {
      setShopId(defaultShopId)
      onFollow?.()
    }
  }

  function pick(next: string) {
    setShopId(next)
    if (!headerShop || next === headerShop) return
    startTransition(async () => {
      try {
        await setViewShop(next)
      } catch {
        // No line: the form keeps the pick, and the figures it already has.
      }
    })
  }

  return { shopId, pick, moving, setShopId }
}
