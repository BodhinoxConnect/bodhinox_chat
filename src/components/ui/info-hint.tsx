"use client"

/**
 * Helper text behind a small info button: shown on hover, focus or tap, and read out as the button's
 * name. Page titles, setting groups and setting rows use it for sentence-long explanations, so a
 * screen starts with its controls instead of paragraphs.
 */

import { InfoIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

/** True for plain text longer than `limit`: a description to fold away, not a short status to show. */
export function isLongText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > limit
}

export function InfoHint({ text, slot = "info-hint", className }: { text: string; slot?: string; className?: string }) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-slot={slot}
              data-skip-first-focus=""
              className={cn(
                "text-muted-foreground hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-full normal-case transition-colors focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:size-11",
                className
              )}
            />
          }
        >
          <InfoIcon aria-hidden className="size-4" />
          <span className="sr-only">{text}</span>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start" className="max-w-sm text-[13px] leading-snug font-normal tracking-normal normal-case">
          {text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
