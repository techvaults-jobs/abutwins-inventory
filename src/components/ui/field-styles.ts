/**
 * The one look for every box a person types into or picks from: Input, Select,
 * Textarea and the search pickers all share it, so a form reads as one piece
 * and a fix to focus or error styling lands everywhere at once.
 *
 * `aria-invalid` turns the box red, so a field the server refused can be marked
 * without each form choosing its own colour.
 */
export const fieldBase =
  "w-full min-w-0 rounded-xl border border-input bg-card text-sm text-foreground shadow-[0_1px_2px_rgb(15_23_42_/_0.04)] " +
  "transition-[border-color,box-shadow,background-color] duration-150 placeholder:text-muted-foreground/80 " +
  "hover:border-foreground/25 " +
  "focus-visible:outline-none focus-visible:border-primary focus-visible:ring-4 focus-visible:ring-ring/15 " +
  "aria-[invalid=true]:border-danger aria-[invalid=true]:focus-visible:ring-danger/15 " +
  "disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:opacity-70 " +
  "read-only:bg-muted/50"
