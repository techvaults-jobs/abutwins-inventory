"use client"

import { useEffect, useId, useMemo, useRef, useState } from "react"
import { Check, ChevronDown, Loader2, Search, X } from "lucide-react"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

export type SearchOption = { value: string; label: string }

/** Most rows drawn at once; typing narrows a long list instead of scrolling it. */
const SHOWN = 60

/** Lower case, with underscores, dots and dashes read as spaces, so "brand new" finds BRAND_NEW. */
const fold = (text: string) => text.toLowerCase().replace(/[_·.\-/]+/g, " ")

/**
 * A dropdown you can type into. A shop with hundreds of items on the list
 * could only scroll the plain dropdown; here every word typed narrows it
 * ("hp 60w new" finds "HP TYPE-C CHARGER 60W · Brand New"), arrows move, Enter
 * picks. With `name` it submits the picked value in a form, like a <select>.
 */
export function SearchSelect({
  options,
  value,
  onChange,
  name,
  required,
  placeholder = "Type to search, then pick",
  emptyText = "Nothing matches. Check the spelling or type less.",
  ariaLabel,
  className,
  onSearchAll,
  searchAllLabel = "Search everything for",
}: {
  options: SearchOption[]
  value: string
  onChange: (value: string) => void
  name?: string
  required?: boolean
  placeholder?: string
  emptyText?: string
  ariaLabel?: string
  className?: string
  /**
   * The list holds only the recent rows. When nothing in it matches what was
   * typed, offer to look further (Enter does the same). Resolves when done.
   */
  onSearchAll?: (query: string) => Promise<void> | void
  searchAllLabel?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const [searching, setSearching] = useState(false)
  const selected = options.find((option) => option.value === value)

  useEffect(() => {
    function onDoc(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", onDoc)
    return () => document.removeEventListener("mousedown", onDoc)
  }, [])

  const words = fold(query).split(/\s+/).filter(Boolean)
  const matches = useMemo(() => {
    if (!words.length) return options
    const phrase = words.join(" ")
    // Best first: the whole phrase as typed, then words that start a word
    // ("a" finds "Phone A" before "Brand"), then everything else in list order.
    return options
      .map((option, index) => {
        const label = fold(option.label)
        if (!words.every((word) => label.includes(word))) return null
        const starts = words.filter((word) => ` ${label}`.includes(` ${word}`)).length
        return { option, index, score: (label.includes(phrase) ? 100 : 0) + starts }
      })
      .filter((row): row is { option: SearchOption; index: number; score: number } => row !== null)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((row) => row.option)
    // words is derived from query
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, query])
  const shown = matches.slice(0, SHOWN)

  function pick(option: SearchOption) {
    onChange(option.value)
    setQuery("")
    setOpen(false)
  }

  async function searchAll() {
    const typed = query.trim()
    if (!onSearchAll || !typed || searching) return
    setSearching(true)
    try {
      await onSearchAll(typed)
      setQuery("")
      setOpen(false)
    } finally {
      setSearching(false)
    }
  }

  function openList() {
    setOpen(true)
    setActive(Math.max(0, shown.findIndex((option) => option.value === value)))
  }

  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={inputRef}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={ariaLabel}
          autoComplete="off"
          className="pl-9 pr-16"
          // Closed, the box shows what is picked; open, it is the search.
          value={open ? query : selected?.label ?? ""}
          placeholder={open && selected ? selected.label : placeholder}
          onFocus={openList}
          onClick={() => !open && openList()}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
            setOpen(true)
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault()
              if (!open) openList()
              else setActive((index) => Math.min(index + 1, shown.length - 1))
            } else if (event.key === "ArrowUp") {
              event.preventDefault()
              setActive((index) => Math.max(index - 1, 0))
            } else if (event.key === "Enter") {
              // Enter picks; it never submits the form behind.
              event.preventDefault()
              if (open && shown[active]) pick(shown[active])
              else if (!shown.length) void searchAll()
            } else if (event.key === "Escape") {
              setOpen(false)
              setQuery("")
            } else if (event.key === "Tab") {
              setOpen(false)
            }
          }}
        />
        <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1">
          {value ? (
            <button
              type="button"
              aria-label="Clear the pick"
              className="rounded p-1 text-muted-foreground hover:text-foreground"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onChange("")
                setQuery("")
                inputRef.current?.focus()
              }}
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
          <ChevronDown className="pointer-events-none h-4 w-4 text-muted-foreground" />
        </div>
      </div>
      {name ? (
        // Carries the pick in the form. Not hidden from the browser, so
        // `required` still stops a save with nothing picked.
        <input
          tabIndex={-1}
          aria-hidden
          name={name}
          required={required}
          value={value}
          onChange={() => {}}
          onFocus={() => inputRef.current?.focus()}
          className="pointer-events-none absolute bottom-0 left-1/2 h-px w-px opacity-0"
        />
      ) : null}

      {open ? (
        <div
          id={listId}
          role="listbox"
          className="absolute z-50 mt-1.5 max-h-72 w-full overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-[0_16px_40px_-12px_rgb(15_23_42_/_0.3)] animate-in fade-in-0 zoom-in-95"
        >
          {shown.length ? (
            shown.map((option, index) => (
              <button
                type="button"
                role="option"
                aria-selected={option.value === value}
                key={option.value}
                ref={index === active ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined}
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm transition-colors",
                  index === active ? "bg-primary-soft text-foreground" : "hover:bg-muted",
                  option.value === value && "font-semibold text-primary"
                )}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(option)}
              >
                <span className="min-w-0 flex-1">{option.label}</span>
                {option.value === value ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
              </button>
            ))
          ) : onSearchAll && query.trim() ? (
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-lg bg-primary-soft px-3 py-2.5 text-left text-sm font-medium text-primary hover:bg-primary-soft/70"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void searchAll()}
              disabled={searching}
            >
              {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              {searching ? "Looking" : `${searchAllLabel} “${query.trim()}”`}
            </button>
          ) : (
            <p className="px-3 py-2 text-sm text-muted-foreground">{emptyText}</p>
          )}
          {matches.length > shown.length ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {matches.length - shown.length} more. Keep typing to narrow the list.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
