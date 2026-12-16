import * as React from "react"
import { cn } from "@/lib/utils"
import { fieldBase } from "@/components/ui/field-styles"

const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => (
    <textarea
      className={cn(
        fieldBase,
        "flex min-h-[96px] px-3.5 py-2.5 leading-relaxed",
        className
      )}
      ref={ref}
      {...props}
    />
  )
)
Textarea.displayName = "Textarea"

export { Textarea }
